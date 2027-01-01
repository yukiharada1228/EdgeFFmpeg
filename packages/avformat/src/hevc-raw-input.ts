// SPDX-License-Identifier: LGPL-2.1-or-later
// Raw HEVC Annex B demuxer adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavformat/hevcdec.c
// (hevc_probe), libavformat/rawdec.c (ff_raw_video_read_header: one video stream, AVSTREAM_PARSE_FULL_RAW, avg_frame_rate
// from the framerate option, time base 1/1200000; ff_raw_read_partial_packet with raw_packet_size 1024),
// libavformat/format.c av_probe_input_buffer2 (probe sizes), libavcodec/hevc/parser.c (hevc_parse, hevc_find_frame_end)
// with libavcodec/parser.c ff_combine_frame, the stream parameters libavcodec/hevc/hevcdec.c export_stream_params writes
// when find_stream_info decodes the first picture, and the libavformat/demux.c layer for a stream without timestamps:
// parse_packet (frame_offset positions, key flags), compute_pkt_fields/compute_frame_duration (AVFMT_NOTIMESTAMPS, HEVC
// has no AV_CODEC_PROP_FIELDS), avformat_find_stream_info (tb_unreliable, max_ts_probe, the codec_info_duration_fields
// count, max_analyze_duration, extract_extradata, r_frame_rate). Copyright (c) 2001 Fabrice Bellard, 2003 Michael
// Niedermayer, 2012 Guillaume Martres. See ../NOTICE-HEVC-RAW-DEMUXER.
import type {ReadHandle} from '@edge-ffmpeg/core';
import {rescaleQRounding,rescaleRounding,AV_ROUND_DOWN,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {HevcParserCore,HevcParserRefusal,extractHevcExtradata} from '@edge-ffmpeg/avcodec';
import type {HevcSps} from '@edge-ffmpeg/avcodec';
import {MpegTsError} from './mpegts-input-ts.js';
import {END_NOT_FOUND,ParseContext,ParserState,reduce} from './mpegts-input-parse.js';
import type {CodecParser} from './mpegts-input-parse.js';

/** AV_NOPTS_VALUE. */
export const HEVC_RAW_NOPTS=-(1n<<63n);
/** avpriv_set_pts_info(st, 64, 1, 1200000). */
export const HEVC_RAW_TIME_BASE:Rational=Object.freeze({num:1n,den:1200000n});
const RAW_PACKET_SIZE=1024,NOPTS=HEVC_RAW_NOPTS,TB=HEVC_RAW_TIME_BASE,US:Rational=Object.freeze({num:1n,den:1000000n});
/** AVPROBE_SCORE_EXTENSION + 1. */
export const HEVC_PROBE_SCORE=51;
const SCORE_RETRY=25,PROBE_BUF_MIN=2048,PROBE_BUF_MAX=1<<20;
const PROBESIZE=5000000,MAX_ANALYZE_DURATION=5000000n,MAX_TS_PROBE=50,FPS_ANALYZE_FRAMECOUNT=20n;

/** hevc_probe: AVPROBE_SCORE_EXTENSION + 1 when a VPS, SPS, PPS and IRAP slice start code appear, else 0. */
export function hevcProbeScore(buf:Uint8Array):number{
  let code=0xffffffff,vps=0,sps=0,pps=0,irap=0;
  for(let i=0;i<buf.length-1;i++){
    code=((code<<8)+buf[i]!)>>>0;
    if(((code&0xffffff00)>>>0)!==0x100)continue;
    const nal2=buf[i+1]!,type=(code&0x7e)>>1;
    if(code&0x81)return 0;
    if(nal2&0xf8)return 0;
    if(type===32)vps++;else if(type===33)sps++;else if(type===34)pps++;else if(type>=16&&type<=21)irap++;
  }
  return vps&&sps&&pps&&irap?HEVC_PROBE_SCORE:0;
}
/** av_probe_input_buffer2 restricted to the hevc probe (0 or 51): 2048 bytes doubled up to 1 MiB or the end of the input. */
export async function probeHevcRawInput(reader:ReadHandle,signal:AbortSignal,maxReadBytes=65536):Promise<number>{
  const limit=Number(reader.size<BigInt(PROBE_BUF_MAX)?reader.size:BigInt(PROBE_BUF_MAX));
  let buf=new Uint8Array(0);
  for(let size=PROBE_BUF_MIN;;size*=2){
    const want=Math.min(size,limit);
    if(want>buf.length){const next=new Uint8Array(want);next.set(buf);let filled=buf.length;while(filled<want){signal.throwIfAborted();const chunk=await reader.readAt(BigInt(filled),Math.min(maxReadBytes,want-filled),signal);if(!chunk.length)break;next.set(chunk,filled);filled+=chunk.length;}buf=next.subarray(0,filled);}
    const score=hevcProbeScore(buf);
    if(score>SCORE_RETRY)return score;
    if(size>=limit)return 0;
  }
}

/** The hevc parser (hevc_parse without PARSER_FLAG_COMPLETE_FRAMES) over a ParserState. */
export class HevcParser implements CodecParser {
  readonly pc=new ParseContext();readonly core=new HevcParserCore();
  /** The SPS of the last slice header that passed its PPS check. */
  lastSps:HevcSps|null=null;
  constructor(){this.pc.state64Hi=0;this.pc.state64Lo=0;}
  /** hevc_find_frame_end. */
  findFrameEnd(buf:Uint8Array,size:number):number{
    const pc=this.pc;
    for(let i=0;i<size;i++){
      pc.pushState64(buf[i]!);
      const lo=pc.state64Lo,hi=pc.state64Hi;
      if((((lo>>>24)|(hi<<8))&0xffffff)!==1)continue;
      const nut=(lo>>>17)&0x3f,layer=(lo>>>11)&0x3f;
      if(layer>0)continue;
      const back=((hi>>>16)&0xff)?5:6;
      if(nut>=32&&nut<=37||nut===39||nut>=41&&nut<=44||nut>=48&&nut<=55){
        if(pc.frameStartFound){pc.frameStartFound=false;return i-back;}
      }else if(nut<=9||nut>=16&&nut<=21){
        if(buf[i]!>>7){
          if(!pc.frameStartFound)pc.frameStartFound=true;
          else{pc.frameStartFound=false;return i-back;}
        }
      }
    }
    return END_NOT_FOUND;
  }
  parse(s:ParserState,buf:Uint8Array,size:number):{next:number;out:Uint8Array|null;outSize:number}{
    const dummy=!size,next=this.findFrameEnd(buf,size),combined=this.pc.combine(next,buf,size);
    if(!combined.ok)return {next:size,out:null,outSize:0};
    // is_dummy_buf: a flush with nothing buffered is not parsed.
    if(!(dummy&&combined.buf===buf)){
      s.pictType='I';s.keyFrame=0;
      const picture=this.core.parse(combined.buf.subarray(0,combined.size));
      s.keyFrame=picture.keyFrame?1:0;s.pictType=picture.pictType;
      if(picture.sps){
        this.lastSps=picture.sps;
        s.codedWidth=picture.codedWidth;s.codedHeight=picture.codedHeight;s.width=picture.width;s.height=picture.height;s.format=picture.sps.pixFmt;
      }
    }
    return {next,out:combined.buf,outSize:combined.size};
  }
}

/** The stream parameters avformat_find_stream_info leaves (codecpar and AVStream fields). */
export interface HevcRawStreamInfo {
  readonly width:number;readonly height:number;readonly codedWidth:number;readonly codedHeight:number;
  /** codecpar->video_delay (the decoder's has_b_frames, raised by a parsed B picture). */
  readonly hasBFrames:number;
  readonly rFrameRate:Rational;readonly avgFrameRate:Rational;
  /** codecpar->framerate: the VPS/VUI timing, 0/1 without it. */
  readonly codecFrameRate:Rational;
  /** The extract_extradata VPS/SPS/PPS (Annex B, 4-byte start codes). */
  readonly extradata:Uint8Array;
  /** The SPS the decoder activated on the first picture. */
  readonly sps:HevcSps;
  /** avctx->profile and level after the analysis window: the last write by the decoder or a parsed slice header. */
  readonly profile:number;readonly level:number;readonly timeBase:Rational;
}
export interface HevcRawInputInfo {readonly stream:HevcRawStreamInfo;readonly size:bigint;readonly probeScore:number}
/** One demuxed access unit: pts and dts stay AV_NOPTS_VALUE, duration is in 1/1200000. */
export interface HevcRawPacket {readonly data:Uint8Array;readonly pts:bigint;readonly dts:bigint;readonly duration:bigint;readonly flags:number;readonly pos:number}
export interface HevcRawInputOptions {
  /** The demuxer framerate option (av_parse_video_rate result); st->avg_frame_rate. */
  readonly framerate:Rational;
  readonly maxReadBytes:number;readonly signal:AbortSignal;readonly probeScore:number;
  /** Budget for the find_stream_info packet buffer in bytes. */
  readonly maxBufferedBytes?:number;
}
const refusal=(error:unknown):unknown=>error instanceof HevcParserRefusal?new MpegTsError('unsupported',error.message):error;

/**
 * A raw HEVC input opened the way avformat_open_input + avformat_find_stream_info leave it: the stream parameters and the
 * buffered packets, then av_read_frame continuing with the same parser (no seek back, as with every raw demuxer).
 */
export class HevcRawInput {
  private readonly hevc=new HevcParser();private readonly parser=new ParserState(this.hevc);
  private offset=0n;private eof=false;private flushed=false;private readonly queue:HevcRawPacket[]=[];private buffered:HevcRawPacket[]=[];private consumed=false;
  private hasBFrames=0;private width=0;private height=0;private codedWidth=0;private codedHeight=0;private framerate={num:0,den:1};
  private decodedSps:HevcSps|null=null;private extradata:Uint8Array|null=null;
  private rFrameRate:Rational={num:0n,den:1n};
  /** The SPS each queued access unit's first slice resolved in the parser (what the decoder activates for it). */
  private readonly pictureSps=new WeakMap<HevcRawPacket,HevcSps|null>();
  info!:HevcRawInputInfo;
  private constructor(private readonly source:ReadHandle,private readonly options:HevcRawInputOptions){
    const rate=options.framerate;if(rate.num<=0n||rate.den<=0n||rate.num>2147483647n||rate.den>2147483647n)throw new MpegTsError('unsupported','Invalid raw HEVC framerate');
  }
  static async open(source:ReadHandle,options:HevcRawInputOptions):Promise<HevcRawInput>{
    const input=new HevcRawInput(source,options);
    try{await input.findStreamInfo();}catch(error){throw refusal(error);}
    return input;
  }
  private async readRaw():Promise<{data:Uint8Array;pos:number}|null>{
    if(this.eof)return null;
    this.options.signal.throwIfAborted();
    const left=this.source.size-this.offset;if(left<=0n){this.eof=true;return null;}
    const want=Number(left<BigInt(RAW_PACKET_SIZE)?left:BigInt(RAW_PACKET_SIZE)),pos=Number(this.offset);
    const chunk=await this.source.readAt(this.offset,Math.min(want,this.options.maxReadBytes),this.options.signal);
    if(!(chunk instanceof Uint8Array)||chunk.length>want)throw new MpegTsError('invalid-data','Invalid raw HEVC source read');
    if(!chunk.length){this.eof=true;return null;}
    this.offset+=BigInt(chunk.length);
    return {data:chunk,pos};
  }
  private async readFrameInternal():Promise<HevcRawPacket|null>{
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
      const packet=this.computePktFields({data:result.out,pts:p.pts,dts:p.dts,duration:0n,flags,pos:p.frameOffset});
      this.pictureSps.set(packet,this.hevc.lastSps);this.hevc.lastSps=null;
      this.queue.push(packet);
    }
  }
  /** av_parser_parse2 FILL() of the video fields, and the codec frame rate the parser writes. */
  private fill(){
    const p=this.parser;
    if(p.codedWidth>0&&this.codedWidth<=0)this.codedWidth=p.codedWidth;if(p.codedHeight>0&&this.codedHeight<=0)this.codedHeight=p.codedHeight;
    if(p.width>0&&this.width<=0)this.width=p.width;if(p.height>0&&this.height<=0)this.height=p.height;
    if(this.hevc.core.framerate.num)this.framerate=this.hevc.core.framerate;
  }
  /** compute_frame_duration for the raw hevc demuxer (AVFMT_NOTIMESTAMPS, a parser, ticks_per_frame 1). */
  private frameDuration():{num:bigint;den:bigint}|null{
    const codec=this.framerate,avg=this.options.framerate;
    if(this.rFrameRate.num&&!codec.num)return {num:this.rFrameRate.den,den:this.rFrameRate.num};
    if(!codec.num&&avg.num&&avg.den)return {num:avg.den,den:avg.num};
    if(BigInt(codec.den)*1000n>BigInt(codec.num)){
      let r=reduce(codec.den,codec.num,2147483647);
      if(this.parser.repeatPict)r=reduce(r.num*(1+this.parser.repeatPict),r.den,2147483647);
      return r.num&&r.den?{num:BigInt(r.num),den:BigInt(r.den)}:null;
    }
    return null;
  }
  /** compute_pkt_fields for a packet without timestamps: HEVC is not onein_oneout; a B picture raises has_b_frames to 1. */
  private computePktFields(packet:HevcRawPacket):HevcRawPacket{
    if(this.parser.pictType==='B'&&!this.hasBFrames)this.hasBFrames=1;
    let duration=packet.duration;
    if(duration<=0n){const frame=this.frameDuration();if(frame&&frame.num&&frame.den)duration=rescaleRounding(1n,frame.num*TB.den,frame.den*TB.num,AV_ROUND_DOWN);}
    return Object.freeze({...packet,duration});
  }
  /** has_codec_parameters for HEVC: a size and the decoder's pixel format (set when the first picture activates an SPS). */
  private hasCodecParameters():boolean{return this.width>0&&this.decodedSps!==null;}
  /**
   * try_decode_frame's effect: the first packet whose first slice passes the parser's PPS check activates that SPS in the
   * decoder, whose export_stream_params writes the size, has_b_frames (num_reorder_pics of the highest sub-layer), profile,
   * level and frame rate into the same codec context.
   */
  private tryDecode(packet:HevcRawPacket){
    if(this.decodedSps)return;
    const sps=this.pictureSps.get(packet);if(!sps)return;
    this.decodedSps=sps;
    const ow=sps.outputWindow;
    this.codedWidth=sps.width;this.codedHeight=sps.height;this.width=sps.width-ow.left-ow.right;this.height=sps.height-ow.top-ow.bottom;
    this.hasBFrames=sps.numReorderPics[sps.maxSubLayers-1]!;
    // export_stream_params writes profile and level into the codec context the parser shares (sti->avctx); every later
    // slice header the parser reads overwrites them again (parser.c hevc_parse_slice_header), so codecpar keeps the last
    // write of the analysis window.
    this.hevc.core.profile=sps.ptl.profileIdc;this.hevc.core.level=sps.ptl.levelIdc;
  }
  private async findStreamInfo(){
    let readSize=0,bufferedBytes=0,nbFrames=0,codecInfoDuration=0n,fields=0n;const avg=this.options.framerate,maxBuffered=this.options.maxBufferedBytes??PROBESIZE*4;
    for(;;){
      this.options.signal.throwIfAborted();
      const done=this.hasCodecParameters()&&fields/2n>=FPS_ANALYZE_FRAMECOUNT&&this.extradata!==null&&nbFrames>=MAX_TS_PROBE;
      if(done)break;
      if(readSize>=PROBESIZE)break;
      const packet=await this.readFrameInternal();
      if(!packet)break;
      this.buffered.push(packet);bufferedBytes+=packet.data.length+64;
      if(bufferedBytes>maxBuffered)throw new MpegTsError('resource-limit','Raw HEVC stream analysis exceeds the buffer budget');
      readSize+=packet.data.length;
      if(nbFrames>1){
        let t=rescaleQRounding(codecInfoDuration,TB,US,AV_ROUND_NEAR_INF);
        const frames=rescaleQRounding(BigInt(nbFrames),{num:avg.den,den:avg.num},US,AV_ROUND_NEAR_INF);if(frames>t)t=frames;
        if(t>=MAX_ANALYZE_DURATION)break;
        if(packet.duration>0n){codecInfoDuration+=packet.duration;fields+=2n;}
      }
      if(!this.extradata)this.extradata=extractHevcExtradata(packet.data);
      this.tryDecode(packet);
      nbFrames++;
    }
    if(!this.hasCodecParameters()||!this.decodedSps)throw new MpegTsError('unsupported','Could not find codec parameters for the raw HEVC stream (no slice after a VPS, SPS and PPS)');
    if(!this.extradata)throw new MpegTsError('unsupported','Raw HEVC streams whose analysed packets carry no VPS and SPS (no extradata) are not supported');
    const fr=this.framerate.num?reduceQ(BigInt(this.framerate.num),BigInt(this.framerate.den)):{num:0n,den:1n};
    this.rFrameRate=fr.num&&fr.den&&TB.num*fr.num<=TB.den*fr.den?fr:{num:TB.den,den:TB.num};
    const sps=this.decodedSps;
    this.info=Object.freeze({size:this.source.size,probeScore:this.options.probeScore,stream:Object.freeze({
      width:this.width,height:this.height,codedWidth:this.codedWidth,codedHeight:this.codedHeight,hasBFrames:this.hasBFrames,rFrameRate:this.rFrameRate,avgFrameRate:reduceQ(avg.num,avg.den),
      codecFrameRate:{num:BigInt(this.framerate.num),den:BigInt(this.framerate.den)},extradata:this.extradata,sps,profile:this.hevc.core.profile,level:this.hevc.core.level,timeBase:TB,
    })});
  }
  /** av_read_frame from the start: the find_stream_info packets, then the rest of the input. Single pass. */
  async *packets():AsyncGenerator<HevcRawPacket>{
    if(this.consumed)throw new MpegTsError('unsupported','Raw HEVC packets can be read once');
    this.consumed=true;
    const buffered=this.buffered;this.buffered=[];
    for(const packet of buffered)yield packet;
    try{for(;;){const packet=await this.readFrameInternal();if(!packet)return;yield packet;}}
    catch(error){throw refusal(error);}
  }
}
function reduceQ(num:bigint,den:bigint,max=2147483647n):Rational{const r=reduce(Number(num),Number(den),Number(max));return {num:BigInt(r.num),den:BigInt(r.den)};}
