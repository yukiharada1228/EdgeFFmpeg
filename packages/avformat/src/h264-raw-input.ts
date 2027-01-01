// SPDX-License-Identifier: LGPL-2.1-or-later
// Raw H.264 Annex B demuxer adapted from FFmpeg 9.0.2 at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavformat/h264dec.c (h264_probe),
// libavformat/rawdec.c (ff_raw_video_read_header: one video stream,
// AVSTREAM_PARSE_FULL_RAW, avg_frame_rate from the framerate option, time base
// 1/1200000; ff_raw_read_partial_packet with raw_packet_size 1024),
// libavformat/format.c av_probe_input_buffer2 (probe sizes), and the
// libavformat/demux.c layer for a stream without timestamps: parse_packet
// (frame_offset positions, key flags), compute_pkt_fields/compute_frame_duration
// (AVFMT_NOTIMESTAMPS), avformat_find_stream_info (max_ts_probe, the
// codec_info_duration_fields count, max_analyze_duration, extract_extradata,
// r_frame_rate). The H.264 parser is the libavcodec/h264_parser.c port in
// ./mpegts-input-parse.ts. Copyright (c) 2001 Fabrice Bellard, 2003 Michael
// Niedermayer. See ../NOTICE-H264-RAW-DEMUXER.
import type {ReadHandle} from '@edge-ffmpeg/core';
import {rescaleQRounding,rescaleRounding,AV_ROUND_DOWN,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {MpegTsError} from './mpegts-input-ts.js';
import {H264Parser,ParserState,extractH264Extradata,reduce} from './mpegts-input-parse.js';
import type {H264Sps} from './mpegts-input-parse.js';

/** AV_NOPTS_VALUE. */
export const H264_RAW_NOPTS=-(1n<<63n);
/** avpriv_set_pts_info(st, 64, 1, 1200000). */
export const H264_RAW_TIME_BASE:Rational=Object.freeze({num:1n,den:1200000n});
/** raw_options "raw_packet_size" default. */
export const H264_RAW_PACKET_SIZE=1024;
const NOPTS=H264_RAW_NOPTS,TB=H264_RAW_TIME_BASE,US:Rational=Object.freeze({num:1n,den:1000000n});
/** AVPROBE_SCORE_EXTENSION + 1, AVPROBE_SCORE_RETRY, PROBE_BUF_MIN, the default max_probe_size. */
export const H264_PROBE_SCORE=51;
const SCORE_RETRY=25,PROBE_BUF_MIN=2048,PROBE_BUF_MAX=1<<20;
/** FormatContext defaults: probesize, max_analyze_duration (5 s), max_ts_probe; fps_analyze_framecount for a fine, unreliable time base. */
const PROBESIZE=5000000,MAX_ANALYZE_DURATION=5000000n,MAX_TS_PROBE=50,FPS_ANALYZE_FRAMECOUNT=20n;

/** get_bits over a probe buffer: bits past the end read as the zero AVPROBE_PADDING_SIZE padding. */
class ProbeBits {
 private pos=0;
 constructor(private readonly data:Uint8Array,private readonly start:number){}
 private bit(offset:number):number{const p=this.pos+offset,at=this.start+(p>>3);return at<this.data.length?(this.data[at]!>>(7-(p&7)))&1:0;}
 skip(n:number){this.pos+=n;}
 read(n:number):number{let v=0;for(let i=0;i<n;i++)v=v*2+this.bit(i);this.pos+=n;return v;}
 /** get_ue_golomb_long: show_bits_long(32), log = 31 - av_log2(buf), get_bits_long(log + 1) - 1 as uint32. */
 ueLong():number{let zeros=0;while(zeros<31&&this.bit(zeros)===0)zeros++;this.pos+=zeros;return (this.read(zeros+1)-1)>>>0;}
}
const REF_ZERO=[2,0,0,0,0,-1,1,-1,-1,1,1,1,1,-1,2,2,2,2,2,0,2,2,2,2,2,2,2,2,2,2,2,2];
const MAX_SPS_COUNT=32,MAX_PPS_COUNT=256;
/** h264_probe: AVPROBE_SCORE_EXTENSION + 1 for a plausible Annex B stream, else 0. */
export function h264ProbeScore(buf:Uint8Array):number{
 let code=0xffffffff,sps=0,pps=0,idr=0,res=0,sli=0;
 const ppsIds=new Uint8Array(MAX_PPS_COUNT+1),spsIds=new Uint8Array(MAX_SPS_COUNT+1);
 for(let i=0;i+2<buf.length;i++){
  code=((code<<8)+buf[i]!)>>>0;
  if(((code&0xffffff00)>>>0)!==0x100)continue;
  const refIdc=(code>>5)&3,type=code&0x1f;
  if(code&0x80)return 0;
  if(REF_ZERO[type]===1&&refIdc)return 0;
  if(REF_ZERO[type]===-1&&!refIdc)return 0;
  if(REF_ZERO[type]===2&&!(code===0x100&&!buf[i+1]&&!buf[i+2]))res++;
  const gb=new ProbeBits(buf,i+1);
  switch(type){
   case 1:case 5:{
    gb.ueLong();
    if(gb.ueLong()>9)return 0;
    const ppsId=gb.ueLong();
    if(ppsId>MAX_PPS_COUNT)return 0;
    if(!ppsIds[ppsId])break;
    if(type===1)sli++;else idr++;
    break;
   }
   case 7:{
    gb.skip(14);
    if(gb.read(2))return 0;
    gb.skip(8);
    const spsId=gb.ueLong();
    if(spsId>MAX_SPS_COUNT)return 0;
    spsIds[spsId]=1;sps++;
    break;
   }
   case 8:{
    const ppsId=gb.ueLong();
    if(ppsId>MAX_PPS_COUNT)return 0;
    const spsId=gb.ueLong();
    if(spsId>MAX_SPS_COUNT)return 0;
    if(!spsIds[spsId])break;
    ppsIds[ppsId]=1;pps++;
    break;
   }
  }
 }
 return sps&&pps&&(idr||sli>3)&&res<sps+pps+idr?H264_PROBE_SCORE:0;
}
/**
 * av_probe_input_buffer2 restricted to the h264 probe: 2048 bytes, doubled up to 1 MiB (or the end of the input). The
 * score is accepted once it exceeds AVPROBE_SCORE_RETRY; h264_probe only returns 0 or 51, so a zero ends the search.
 */
export async function probeH264RawInput(reader:ReadHandle,signal:AbortSignal,maxReadBytes=65536):Promise<number>{
 const limit=Number(reader.size<BigInt(PROBE_BUF_MAX)?reader.size:BigInt(PROBE_BUF_MAX));
 let buf=new Uint8Array(0);
 for(let size=PROBE_BUF_MIN;;size*=2){
  const want=Math.min(size,limit);
  if(want>buf.length){const next=new Uint8Array(want);next.set(buf);let filled=buf.length;while(filled<want){signal.throwIfAborted();const chunk=await reader.readAt(BigInt(filled),Math.min(maxReadBytes,want-filled),signal);if(!chunk.length)break;next.set(chunk,filled);filled+=chunk.length;}buf=next.subarray(0,filled);}
  const score=h264ProbeScore(buf);
  if(score>SCORE_RETRY)return score;
  if(size>=limit)return 0;
 }
}

/** The stream parameters avformat_find_stream_info leaves (codecpar and AVStream fields). */
export interface H264RawStreamInfo {
 readonly width:number;readonly height:number;readonly codedWidth:number;readonly codedHeight:number;
 /** codecpar->video_delay (the decoder's has_b_frames). */
 readonly hasBFrames:number;
 readonly rFrameRate:Rational;readonly avgFrameRate:Rational;
 /** codecpar->framerate: the SPS timing the parser reported, 0/1 without it. */
 readonly codecFrameRate:Rational;
 /** The extract_extradata SPS/PPS (Annex B, 4-byte start codes). */
 readonly extradata:Uint8Array;
 readonly sps:H264Sps;readonly fieldOrder:number;readonly profile:number;readonly level:number;
 readonly timeBase:Rational;
}
export interface H264RawInputInfo {readonly stream:H264RawStreamInfo;readonly size:bigint;readonly probeScore:number}
/** One demuxed (parsed) access unit: pts and dts stay AV_NOPTS_VALUE, duration is in 1/1200000. */
export interface H264RawPacket {readonly data:Uint8Array;readonly pts:bigint;readonly dts:bigint;readonly duration:bigint;readonly flags:number;readonly pos:number}
export interface H264RawInputOptions {
 /** The demuxer framerate option (av_parse_video_rate result); st->avg_frame_rate. */
 readonly framerate:Rational;
 readonly maxReadBytes:number;readonly signal:AbortSignal;readonly probeScore:number;
 /** Budget for the find_stream_info packet buffer in bytes. */
 readonly maxBufferedBytes?:number;
}

/**
 * A raw H.264 input opened the way avformat_open_input + avformat_find_stream_info leave it: the stream parameters and
 * the buffered packets, then av_read_frame continuing with the same parser (no seek back, as with every raw demuxer).
 */
export class H264RawInput {
 private readonly h264=new H264Parser();private readonly parser=new ParserState(this.h264);
 private offset=0n;private eof=false;private flushed=false;private readonly queue:H264RawPacket[]=[];private buffered:H264RawPacket[]=[];private consumed=false;
 /** sti->avctx fields: has_b_frames, the parser-filled sizes and field order, the codec frame rate. */
 private hasBFrames=0;private width=0;private height=0;private codedWidth=0;private codedHeight=0;private fieldOrder=0;private framerate={num:0,den:1};
 private decoded=false;private extradata:Uint8Array|null=null;private sps:H264Sps|null=null;
 /** st->r_frame_rate: zero until find_stream_info ends. */
 private rFrameRate:Rational={num:0n,den:1n};
 info!:H264RawInputInfo;
 private constructor(private readonly source:ReadHandle,private readonly options:H264RawInputOptions){
  const rate=options.framerate;if(rate.num<=0n||rate.den<=0n||rate.num>2147483647n||rate.den>2147483647n)throw new MpegTsError('unsupported','Invalid raw H.264 framerate');
 }
 static async open(source:ReadHandle,options:H264RawInputOptions):Promise<H264RawInput>{const input=new H264RawInput(source,options);await input.findStreamInfo();return input;}
 /** ff_raw_read_partial_packet: up to raw_packet_size bytes at the current position. */
 private async readRaw():Promise<{data:Uint8Array;pos:number}|null>{
  if(this.eof)return null;
  this.options.signal.throwIfAborted();
  const left=this.source.size-this.offset;if(left<=0n){this.eof=true;return null;}
  const want=Number(left<BigInt(H264_RAW_PACKET_SIZE)?left:BigInt(H264_RAW_PACKET_SIZE)),pos=Number(this.offset);
  const chunk=await this.source.readAt(this.offset,Math.min(want,this.options.maxReadBytes),this.options.signal);
  if(!(chunk instanceof Uint8Array)||chunk.length>want)throw new MpegTsError('invalid-data','Invalid raw H.264 source read');
  if(!chunk.length){this.eof=true;return null;}
  this.offset+=BigInt(chunk.length);
  return {data:chunk,pos};
 }
 /** read_frame_internal: parse raw reads until the parser completes an access unit; flush at the end of the input. */
 private async readFrameInternal():Promise<H264RawPacket|null>{
  while(!this.queue.length){
   if(this.flushed)return null;
   const raw=await this.readRaw();
   if(!raw){this.parse(new Uint8Array(0),-1,true);this.flushed=true;continue;}
   this.parse(raw.data,raw.pos,false);
  }
  return this.queue.shift()!;
 }
 /** parse_packet with AVSTREAM_PARSE_FULL_RAW. */
 private parse(input:Uint8Array,pos:number,flush:boolean){
  let data=input,size=data.length,gotOutput=flush,position=pos;
  while(size>0||flush&&gotOutput){
   const result=this.parser.parse2(data.subarray(0,size),NOPTS,NOPTS,position);
   position=-1;data=data.subarray(result.consumed);size-=result.consumed;gotOutput=!!result.out;
   if(!result.out)continue;
   this.fill();
   const p=this.parser;let flags=0;
   if(p.keyFrame===1||p.keyFrame===-1&&p.pictType==='I')flags|=1;
   this.queue.push(this.computePktFields({data:result.out,pts:p.pts,dts:p.dts,duration:0n,flags,pos:p.frameOffset}));
  }
 }
 /** av_parser_parse2 FILL() of the video fields, and the codec frame rate the parser writes. */
 private fill(){
  const p=this.parser;
  if(p.fieldOrder>0&&this.fieldOrder<=0)this.fieldOrder=p.fieldOrder;
  if(p.codedWidth>0&&this.codedWidth<=0)this.codedWidth=p.codedWidth;if(p.codedHeight>0&&this.codedHeight<=0)this.codedHeight=p.codedHeight;
  if(p.width>0&&this.width<=0)this.width=p.width;if(p.height>0&&this.height<=0)this.height=p.height;
  if(this.h264.framerate.num)this.framerate=this.h264.framerate;
  if(this.h264.activeSps)this.sps??=this.h264.activeSps;
 }
 /** compute_frame_duration for the raw h264 demuxer (AVFMT_NOTIMESTAMPS, a parser, AV_CODEC_PROP_FIELDS). */
 private frameDuration():{num:bigint;den:bigint}|null{
  const codec=this.framerate,avg=this.options.framerate;
  if(this.rFrameRate.num&&!codec.num)return {num:this.rFrameRate.den,den:this.rFrameRate.num};
  if(!codec.num&&avg.num&&avg.den)return {num:avg.den,den:avg.num};
  // time_base 1/1200000 is finer than 1/1000: the codec frame rate branch with ticks_per_frame 2 and the parser's repeat_pict.
  if(BigInt(codec.den)*1000n>BigInt(codec.num)){
   let r=reduce(codec.den,codec.num*2,2147483647);
   if(this.parser.repeatPict)r=reduce(r.num*(1+this.parser.repeatPict),r.den,2147483647);
   return r.num&&r.den?{num:BigInt(r.num),den:BigInt(r.den)}:null;
  }
  return null;
 }
 /**
  * compute_pkt_fields for a packet without timestamps: H.264 is not onein_oneout, so no timestamp is interpolated; a
  * B picture raises has_b_frames to 1 and the duration comes from compute_frame_duration (AV_ROUND_DOWN).
  */
 private computePktFields(packet:H264RawPacket):H264RawPacket{
  if(this.parser.pictType==='B'&&!this.hasBFrames)this.hasBFrames=1;
  let duration=packet.duration;
  if(duration<=0n){const frame=this.frameDuration();if(frame&&frame.num&&frame.den)duration=rescaleRounding(1n,frame.num*TB.den,frame.den*TB.num,AV_ROUND_DOWN);}
  return Object.freeze({...packet,duration});
 }
 /** has_codec_parameters for H.264: a parser-reported size and the decoder's pixel format (set by the first slice). */
 private hasCodecParameters():boolean{return this.width>0&&this.decoded;}
 /** try_decode_frame's effect: the first slice with an active SPS sets the pixel format and the SPS reorder depth. */
 private tryDecode(packet:H264RawPacket){
  const sps=this.h264.activeSps;
  if(sps&&hasSlice(packet.data)){this.decoded=true;if(sps.bitstreamRestriction&&this.hasBFrames<sps.numReorderFrames)this.hasBFrames=sps.numReorderFrames;}
 }
 /** avformat_find_stream_info for the one raw video stream. */
 private async findStreamInfo(){
  let readSize=0,bufferedBytes=0,nbFrames=0,codecInfoDuration=0n,fields=0n;const avg=this.options.framerate,maxBuffered=this.options.maxBufferedBytes??PROBESIZE*4;
  for(;;){
   this.options.signal.throwIfAborted();
   // The stop conditions: codec parameters, 20 frames of codec_info_duration_fields/2 (AVFMT_NOTIMESTAMPS) while r_frame_rate
   // is unset, extradata, and max_ts_probe frames since first_dts never leaves AV_NOPTS_VALUE (AVSTREAM_PARSE_FULL_RAW).
   const done=this.hasCodecParameters()&&fields/2n>=FPS_ANALYZE_FRAMECOUNT&&this.extradata!==null&&nbFrames>=MAX_TS_PROBE;
   if(done)break;
   if(readSize>=PROBESIZE)break;
   const packet=await this.readFrameInternal();
   if(!packet)break;
   this.buffered.push(packet);bufferedBytes+=packet.data.length+64;
   if(bufferedBytes>maxBuffered)throw new MpegTsError('resource-limit','Raw H.264 stream analysis exceeds the buffer budget');
   readSize+=packet.data.length;
   if(nbFrames>1){
    let t=rescaleQRounding(codecInfoDuration,TB,US,AV_ROUND_NEAR_INF);
    const frames=rescaleQRounding(BigInt(nbFrames),{num:avg.den,den:avg.num},US,AV_ROUND_NEAR_INF);if(frames>t)t=frames;
    if(t>=MAX_ANALYZE_DURATION)break;
    if(packet.duration>0n){codecInfoDuration+=packet.duration;fields+=BigInt(this.parser.repeatPict+1);}
   }
   if(!this.extradata)this.extradata=extractH264Extradata(packet.data);
   this.tryDecode(packet);
   nbFrames++;
  }
  if(!this.hasCodecParameters()||!this.sps)throw new MpegTsError('unsupported','Could not find codec parameters for the raw H.264 stream (no decodable slice after an SPS and PPS)');
  if(!this.extradata)throw new MpegTsError('unsupported','Raw H.264 streams whose analysed packets carry no SPS (no extradata) are not supported');
  // r_frame_rate: the codec frame rate times ticks_per_frame when the time base can represent it, else 1/time_base.
  const fr=this.framerate.num?reduceQ(BigInt(this.framerate.num)*2n,BigInt(this.framerate.den)):{num:0n,den:1n};
  this.rFrameRate=fr.num&&fr.den&&TB.num*fr.num<=TB.den*fr.den?fr:{num:TB.den,den:TB.num};
  const sps=this.sps;
  this.info=Object.freeze({size:this.source.size,probeScore:this.options.probeScore,stream:Object.freeze({
   width:this.width,height:this.height,codedWidth:this.codedWidth,codedHeight:this.codedHeight,hasBFrames:this.hasBFrames,rFrameRate:this.rFrameRate,avgFrameRate:reduceQ(avg.num,avg.den),
   codecFrameRate:{num:BigInt(this.framerate.num),den:BigInt(this.framerate.den)},extradata:this.extradata,sps,fieldOrder:this.fieldOrder,profile:this.h264.profile,level:this.h264.level,timeBase:TB,
  })});
 }
 /** av_read_frame from the start: the find_stream_info packets, then the rest of the input. Single pass. */
 async *packets():AsyncGenerator<H264RawPacket>{
  if(this.consumed)throw new MpegTsError('unsupported','Raw H.264 packets can be read once');
  this.consumed=true;
  const buffered=this.buffered;this.buffered=[];
  for(const packet of buffered)yield packet;
  for(;;){const packet=await this.readFrameInternal();if(!packet)return;yield packet;}
 }
}
function reduceQ(num:bigint,den:bigint,max=2147483647n):Rational{const r=reduce(Number(num),Number(den),Number(max));return {num:BigInt(r.num),den:BigInt(r.den)};}
function hasSlice(data:Uint8Array):boolean{for(let i=0;i+3<data.length;i++)if(data[i]===0&&data[i+1]===0&&data[i+2]===1){const type=data[i+3]!&31;if(type===1||type===5)return true;}return false;}
