// SPDX-License-Identifier: LGPL-2.1-or-later
// The MPEG-TS muxer of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavformat/mpegtsenc.c for its
// default options (VBR muxrate 1, one DVB service, default service/provider names, tables_version 0, m2ts_mode off or on
// (the TP_extra_header, M2TS PIDs, HDMV descriptors, get_m2ts_stream_type, PCM_BLURAY PES and the null padding),
// omit_video_pes_length 1, pes_payload_size 2930, pat_period 0.1 s, sdt_period 0.5 s, pcr_period automatic, no flags):
// mpegts_write_section/mpegts_write_section1, mpegts_write_pat, mpegts_write_pmt (H.264, MPEG-1/2 video (STREAM_TYPE_VIDEO_MPEG2 for both), MPEG audio, AAC and AC-3 streams
// (STREAM_TYPE_ATSC_AUDIO_AC3 with the "AC-3" registration descriptor, PES stream id private_stream_1) with the ISO 639 language descriptor and its audio_type from the stream disposition), mpegts_write_sdt, encode_str8, mpegts_add_service, enable_pcr_generation_for_stream,
// select_pcr_streams, mpegts_init, retransmit_si_info, write_pcr_bits, write_pts, set_af_flag/extend_af/
// get_ts_payload_start, get_pes_stream_id, mpegts_write_pes, check_h26x_startcode, h26x_prefix_aud,
// mpegts_write_packet_internal (the H.264 AUD/extradata insertion and the nested adts muxer for raw AAC),
// mpegts_write_flush and mpegts_check_bitstream; libavcodec/utils.c avpriv_find_start_code. It does no I/O: TS packets
// accumulate until take(). Copyright (c) 2003 Fabrice Bellard. See ../NOTICE-MPEGTS-MUXER.
import {adtsConfigFromExtradata,adtsFrameHeader,AdtsMuxError} from '@edge-ffmpeg/containers';
import type {AdtsConfig} from '@edge-ffmpeg/containers';
import {rescaleRounding,AV_ROUND_UP} from '@edge-ffmpeg/avutil';
import {mpegCrc32} from './mpegts-input-ts.js';

export const TS_PACKET_SIZE=188;
const SYNC_BYTE=0x47,STUFFING_BYTE=0xff,PAT_PID=0x0000,SDT_PID=0x0011;
const PAT_TID=0x00,PMT_TID=0x02,SDT_TID=0x42;
const SERVICE_DESCRIPTOR=0x48,ISO_639_LANGUAGE_DESCRIPTOR=0x0a;
const STREAM_TYPE_PRIVATE_DATA=0x06,STREAM_TYPE_BLURAY_AUDIO_PCM_BLURAY=0x80,STREAM_TYPE_BLURAY_AUDIO_AC3=0x81,NULL_PID=0x1fff,M2TS_PMT_PID=0x0100,M2TS_VIDEO_PID=0x1011,M2TS_AUDIO_START_PID=0x1100;
const STREAM_TYPE_VIDEO_MPEG2=0x02,STREAM_TYPE_AUDIO_MPEG1=0x03,STREAM_TYPE_AUDIO_MPEG2=0x04,STREAM_TYPE_AUDIO_AAC=0x0f,STREAM_TYPE_VIDEO_H264=0x1b,STREAM_TYPE_VIDEO_HEVC=0x24,STREAM_TYPE_ATSC_AUDIO_AC3=0x81;
const STREAM_ID_AUDIO_STREAM_0=0xc0,STREAM_ID_VIDEO_STREAM_0=0xe0,STREAM_ID_PRIVATE_STREAM_1=0xbd;
const REGISTRATION_DESCRIPTOR=0x05;
const PCR_TIME_BASE=27000000n,SYSTEM_CLOCK_FREQUENCY_DIVISOR=300n,AV_TIME_BASE=1000000n;
/** DEFAULT_PES_PAYLOAD_SIZE ((16 - 1) * 184 + 170), rounded as mpegts_init does: (2930 + 14 + 183) / 184 * 184 - 14. */
export const MPEGTS_PES_PAYLOAD_SIZE=Math.floor((((16-1)*184+170)+14+183)/184)*184-14;
/** SECTION_LENGTH: the 12-bit section length minus its two zero bits, capped at 1021 with room for the CRC. */
const SECTION_LENGTH=1020;
const H264_NAL_SLICE=1,H264_NAL_IDR_SLICE=5,H264_NAL_SPS=7,H264_NAL_AUD=9;

/**
 * A muxer failure with the av_log text and the ffmpeg exit status of its AVERROR (AVERROR_INVALIDDATA exits 183,
 * AVERROR(ENOMEM) 244). `logged` is false for a failure the muxer returns without logging anything.
 */
export class MpegTsMuxError extends Error {constructor(message:string,readonly exitCode:number,readonly logged=true){super(message);this.name='MpegTsMuxError';}}
/** AVERROR(ENOMEM) as an ffmpeg exit status: mpegts_init's return value when mpegts_add_service fails. */
export const MPEGTS_ENOMEM_EXIT=244;
const invalidData=(message:string)=>new MpegTsMuxError(message,183);

/** One output stream as the muxer sees its AVStream and AVCodecParameters. */
export interface MpegTsMuxStream {
 readonly kind:'video'|'audio';
 /** The scoped codec ids: AV_CODEC_ID_H264, AV_CODEC_ID_MPEG1VIDEO, AV_CODEC_ID_MPEG2VIDEO, AV_CODEC_ID_AAC, AV_CODEC_ID_MP2, AV_CODEC_ID_MP3 and AV_CODEC_ID_AC3. */
 readonly codec:'h264'|'hevc'|'mpeg1video'|'mpeg2video'|'aac'|'mp2'|'mp3'|'ac3'|'pcm_bluray';
 /** codecpar->extradata (the avcC record or Annex B parameter sets for H.264, the AudioSpecificConfig for AAC). */
 readonly extradata:Uint8Array|null;
 /** codecpar->sample_rate for audio. */
 readonly sampleRate?:number;
 /** codecpar->frame_size for audio (av_get_audio_frame_duration2 falls back on it for AAC). */
 readonly frameSize?:number;
 /** st->avg_frame_rate for video. */
 readonly avgFrameRate?:{readonly num:bigint;readonly den:bigint};
 /** The "language" stream metadata value, or null without one. */
 readonly language:string|null;
 /** st->disposition (AV_DISPOSITION_* bits); only CLEAN_EFFECTS, HEARING_IMPAIRED and VISUAL_IMPAIRED reach the PMT. */
 readonly disposition?:number;
 /** codecpar->bit_rate where the input family knows it (null: averaged by the parser, not modelled); the mpegts muxer ignores it. */
 readonly bitRate?:number|null;
}
/** AV_DISPOSITION_HEARING_IMPAIRED, AV_DISPOSITION_VISUAL_IMPAIRED and AV_DISPOSITION_CLEAN_EFFECTS. */
export const AV_DISPOSITION_HEARING_IMPAIRED=0x80,AV_DISPOSITION_VISUAL_IMPAIRED=0x100,AV_DISPOSITION_CLEAN_EFFECTS=0x200;
export interface MpegTsMuxOptions {
 /** AVFormatContext max_delay in AV_TIME_BASE units (the ffmpeg CLI sets 0.7 s from -muxdelay). */
 readonly maxDelay:bigint;
 /** The largest number of bytes that may accumulate before take() (TS packets are 188 bytes each). */
 readonly maxPendingBytes:number;
 /** The "service_name" (or else "title") and "service_provider" global metadata values as C string bytes, if present. */
 readonly serviceName?:Uint8Array|null;
 readonly serviceProvider?:Uint8Array|null;
 /** mpegts_m2ts_mode resolved (true for a .m2ts output or -mpegts_m2ts_mode 1): 192-byte packets with the TP_extra_header,
  * PMT PID 0x0100, Blu-ray PIDs and stream types, the HDMV program descriptors and the 32-packet null padding. */
 readonly m2ts?:boolean;
}
interface SectionState {readonly pid:number;cc:number}
interface StreamState {
 readonly pid:number;cc:number;payloadSize:number;firstTimestampChecked:boolean;prevPayloadKey:boolean;
 payloadPts:bigint|null;payloadDts:bigint|null;payloadKey:boolean;readonly payload:Uint8Array;
 readonly amux:AdtsConfig|null;amuxPce:number;pcrPeriod:bigint;lastPcr:bigint;
}

/** avpriv_find_start_code: the position after the next 00 00 01 xx (or `end`), with `state` holding the last 4 bytes. */
export function findStartCode(buf:Uint8Array,p:number,end:number,state:{value:number}):number{
 if(p>=end)return end;
 for(let i=0;i<3;i++){
  const tmp=(state.value<<8)>>>0;
  state.value=(tmp+buf[p++]!)>>>0;
  if(tmp===0x100||p===end)return p;
 }
 while(p<end){
  if(buf[p-1]!>1)p+=3;
  else if(buf[p-2])p+=2;
  else if(buf[p-3]!|(buf[p-1]!-1))p++;
  else{p++;break;}
 }
 p=Math.min(p,end)-4;
 state.value=((buf[p]!<<24)|(buf[p+1]!<<16)|(buf[p+2]!<<8)|buf[p+3]!)>>>0;
 return p+4;
}

/**
 * mpegts_check_bitstream for H.264: h264_mp4toannexb is inserted when the first packet is at least 5 bytes long and does
 * not start with a 4-byte start code, and either does not start with a 3-byte one or the extradata starts with
 * configurationVersion 1.
 */
export function mpegTsNeedsMp4ToAnnexB(firstPacket:Uint8Array,extradata:Uint8Array|null):boolean{
 if(firstPacket.length<5)return false;
 const rb32=((firstPacket[0]!<<24)|(firstPacket[1]!<<16)|(firstPacket[2]!<<8)|firstPacket[3]!)>>>0,rb24=(firstPacket[0]!<<16)|(firstPacket[1]!<<8)|firstPacket[2]!;
 return rb32!==1&&(rb24!==1||!!extradata&&extradata.length>0&&extradata[0]===0x01);
}

/**
 * encode_str8: a name of at most 255 bytes with its length byte. A valid UTF-8 name with a multibyte character (and a first
 * byte outside 0x01..0x1f) is marked with the 0x15 UTF-8 encoding byte; any other name is stored as is. `name` holds the C
 * string bytes (up to the first NUL). Throws for a name the muxer rejects (mpegts_add_service fails).
 */
export function encodeStr8(name:Uint8Array):Uint8Array{
 const end=name.indexOf(0),str=end<0?name:name.subarray(0,end),length=str.length;
 // (unsigned)str[0] >= 0x20 on a signed char: bytes from 0x80 up pass as well.
 if(length&&str[0]!>=0x20){
  let q=0,valid=true,multibyte=false;
  const get=()=>q<length?str[q++]!:(q++,0);
  while(q<length){
   let value=get();const topStart=(value&128)>>1;let top=topStart;
   if((value&0xc0)===0x80||value>=0xfe){valid=false;break;}
   let bad=false;
   while(value&top){const tmp=(get()-128)>>>0;if(tmp>>>6){bad=true;break;}value=((value<<6)+tmp)>>>0;top=(top<<5)>>>0;}
   if(bad){valid=false;break;}
   value=(value&((top<<1)-1))>>>0;
   if(value>127)multibyte=true;
  }
  if(valid&&multibyte){
   if(length>254)throw new RangeError('Too long service or provider name');
   const out=new Uint8Array(length+2);out[0]=length+1;out[1]=0x15;out.set(str,2);return out;
  }
 }
 if(length>255)throw new RangeError('Too long service or provider name');
 const out=new Uint8Array(length+1);out[0]=length;out.set(str,1);return out;
}
const ascii=(text:string)=>new TextEncoder().encode(text);

/** The pinned mpegts muxer with its default options for H.264, AAC and MPEG audio streams. */
export class MpegTsMuxer {
 readonly #streams:readonly MpegTsMuxStream[];
 readonly #state:StreamState[]=[];
 readonly #pat:SectionState={pid:PAT_PID,cc:15};
 readonly #sdt:SectionState={pid:SDT_PID,cc:15};
 readonly #pmt:SectionState;
 readonly #m2ts:boolean;
 /** ts->total_size: bytes of the 188-byte TS packets written (get_pcr for the m2ts TP_extra_header). */
 #totalSize=0n;
 readonly #serviceName:Uint8Array;
 readonly #providerName:Uint8Array;
 readonly #pcrPid:number;
 readonly #maxDelay:bigint;
 readonly #maxPendingBytes:number;
 readonly #patPeriod:bigint;
 readonly #sdtPeriod:bigint;
 #firstPcr:bigint;
 #firstDtsChecked=false;
 #lastPatTs:bigint|null=null;
 #lastSdtTs:bigint|null=null;
 #pending:Uint8Array[]=[];
 #pendingBytes=0;
 /** The av_log warnings and errors the muxer logged while continuing, in order. */
 readonly warnings:string[]=[];

 /** mpegts_init: PIDs from start_pid 0x100, PMT PID 0x1000, the adts muxer for AAC with extradata, PCR stream and periods. */
 constructor(streams:readonly MpegTsMuxStream[],options:MpegTsMuxOptions){
  if(!streams.length||streams.length>0x1fff-0x100)throw new RangeError('Invalid MPEG-TS stream count');
  if(typeof options.maxDelay!=='bigint'||options.maxDelay<0n||options.maxDelay>2147483647n)throw new RangeError('Invalid MPEG-TS max_delay');
  if(!Number.isSafeInteger(options.maxPendingBytes)||options.maxPendingBytes<TS_PACKET_SIZE*64)throw new RangeError('Invalid MPEG-TS pending byte budget');
  this.#streams=streams;this.#maxDelay=options.maxDelay;this.#maxPendingBytes=options.maxPendingBytes;
  this.#m2ts=options.m2ts??false;
  this.#pmt={pid:this.#m2ts?M2TS_PMT_PID:0x1000,cc:15};
  let m2tsVideoPid=M2TS_VIDEO_PID,m2tsAudioPid=M2TS_AUDIO_START_PID;
  // mpegts_add_service: "Service01" and "FFmpeg" by default. A name encode_str8 rejects logs its error; names that overflow
  // the SDT fail silently. mpegts_init returns AVERROR(ENOMEM) for both.
  try{
   this.#providerName=encodeStr8(options.serviceProvider??ascii('FFmpeg'));
   this.#serviceName=encodeStr8(options.serviceName??ascii('Service01'));
  }catch{throw new MpegTsMuxError('Too long service or provider name',MPEGTS_ENOMEM_EXIT);}
  if(SECTION_LENGTH-3-(10+this.#providerName[0]!+this.#serviceName[0]!)<0)throw new MpegTsMuxError('MPEG-TS SDT overflow',MPEGTS_ENOMEM_EXIT,false);
  for(const [index,stream] of streams.entries()){
   let amux:AdtsConfig|null=null;
   // The nested adts muxer's avformat_write_header (adts_init) fails mpegts_init on extradata it cannot read.
   if(stream.codec==='aac'&&stream.extradata&&stream.extradata.length>0){
    try{amux=adtsConfigFromExtradata(stream.extradata);}
    catch(error){if(error instanceof AdtsMuxError)throw new MpegTsMuxError(error.message,error.exitCode);throw error;}
   }
   let pid=0x100+index;
   if(this.#m2ts){
    pid=stream.kind==='video'?m2tsVideoPid++:m2tsAudioPid++;
    if(m2tsVideoPid>M2TS_VIDEO_PID+1||m2tsAudioPid>M2TS_AUDIO_START_PID+32)throw new MpegTsMuxError(`Cannot automatically assign PID for stream ${index}`,234);
   }
   if(stream.codec==='pcm_bluray'&&!this.#m2ts)this.warnings.push(`Stream ${index}, codec pcm_bluray, is muxed as a private data stream and may not be recognized upon reading.`);
   this.#state.push({pid,cc:15,payloadSize:0,firstTimestampChecked:false,prevPayloadKey:false,payloadPts:null,payloadDts:null,payloadKey:false,payload:new Uint8Array(MPEGTS_PES_PAYLOAD_SIZE),amux,amuxPce:amux?.pce.length??0,pcrPeriod:0n,lastPcr:0n});
  }
  // copyts < 1: first_pcr starts at max_delay in the 27 MHz clock.
  this.#firstPcr=rescaleRounding(options.maxDelay,PCR_TIME_BASE,AV_TIME_BASE,5);
  // select_pcr_streams: the first stream, or the first video stream when there is one.
  let pcr=0;for(let i=0;i<streams.length;i++)if(streams[pcr]!.kind!=='video'&&streams[i]!.kind==='video')pcr=i;
  this.#pcrPid=this.#state[pcr]!.pid;
  this.#enablePcr(pcr);
  this.#patPeriod=rescaleRounding(100000n,PCR_TIME_BASE,AV_TIME_BASE,5);
  this.#sdtPeriod=rescaleRounding(500000n,PCR_TIME_BASE,AV_TIME_BASE,5);
 }
 /** PCR period of the PCR stream in the 27 MHz clock (for diagnostics and tests). */
 get pcrPeriod():bigint{return this.#state.find(state=>state.pid===this.#pcrPid)!.pcrPeriod;}

 /** enable_pcr_generation_for_stream for VBR without pcr_period: the largest multiple of the frame duration below 100 ms. */
 #enablePcr(index:number):void{
  const stream=this.#streams[index]!,state=this.#state[index]!;
  let framePeriod=0n;
  if(stream.kind==='audio'){
   let frameSize=audioFrameDuration(stream,0);
   if(!frameSize){this.warnings.push('frame size not set');frameSize=512;}
   framePeriod=rescaleRounding(BigInt(frameSize),PCR_TIME_BASE,BigInt(stream.sampleRate??0),AV_ROUND_UP);
  }else if(stream.avgFrameRate&&stream.avgFrameRate.num){
   framePeriod=rescaleRounding(stream.avgFrameRate.den,PCR_TIME_BASE,stream.avgFrameRate.num,AV_ROUND_UP);
  }
  const tenth=PCR_TIME_BASE/10n;
  state.pcrPeriod=framePeriod>0n&&framePeriod<=tenth?framePeriod*(tenth/framePeriod):1n;
  // Output a PCR as soon as possible.
  state.lastPcr=this.#firstPcr-state.pcrPeriod;
 }

 /** The TS packets written since the last call. */
 take():Uint8Array{
  const out=new Uint8Array(this.#pendingBytes);let at=0;
  for(const chunk of this.#pending){out.set(chunk,at);at+=chunk.length;}
  this.#pending=[];this.#pendingBytes=0;return out;
 }
 get pendingBytes():number{return this.#pendingBytes;}

 #writePacket(packet:Uint8Array):void{
  if(this.#pendingBytes+TS_PACKET_SIZE+4>this.#maxPendingBytes)throw new RangeError('MPEG-TS pending output exceeds its budget');
  if(this.#m2ts){
   // write_packet: the TP_extra_header is get_pcr() % 0x3fffffff as a big-endian 32-bit word; with the VBR mux_rate of 1,
   // get_pcr is av_rescale(total_size + 11, 8 * PCR_TIME_BASE, 1) + first_pcr.
   const pcr=(this.#totalSize+11n)*8n*PCR_TIME_BASE+this.#firstPcr,extra=Number(BigInt.asUintN(32,pcr%0x3fffffffn));
   this.#pending.push(Uint8Array.of(extra>>>24&0xff,extra>>>16&0xff,extra>>>8&0xff,extra&0xff));this.#pendingBytes+=4;
  }
  this.#pending.push(packet.slice(0,TS_PACKET_SIZE));this.#pendingBytes+=TS_PACKET_SIZE;
  this.#totalSize+=BigInt(TS_PACKET_SIZE);
 }

 /** mpegts_write_section: the CRC, then the section split over TS packets with 0xff padding. */
 #writeSection(section:SectionState,buf:Uint8Array,len:number):void{
  const crc=mpegCrc32(buf,0,len-4);
  buf[len-4]=crc>>>24&0xff;buf[len-3]=crc>>>16&0xff;buf[len-2]=crc>>>8&0xff;buf[len-1]=crc&0xff;
  let offset=0;
  while(len>0){
   const first=offset===0,packet=new Uint8Array(TS_PACKET_SIZE);let q=0;
   packet[q++]=SYNC_BYTE;
   packet[q++]=section.pid>>8|(first?0x40:0);
   packet[q++]=section.pid&0xff;
   section.cc=(section.cc+1)&0xf;
   packet[q++]=0x10|section.cc;
   if(first)packet[q++]=0;
   const len1=Math.min(TS_PACKET_SIZE-q,len);
   packet.set(buf.subarray(offset,offset+len1),q);q+=len1;
   packet.fill(STUFFING_BYTE,q);
   this.#writePacket(packet);
   offset+=len1;len-=len1;
  }
 }
 /** mpegts_write_section1: the long section header (current_next_indicator 1, version 0) around `data`. */
 #writeSection1(section:SectionState,tid:number,id:number,data:Uint8Array):void{
  const len=data.length,total=3+5+len+4;
  if(total>1024)throw invalidData('MPEG-TS section too large');
  const flags=tid===SDT_TID?0xf000:0xb000,buf=new Uint8Array(1024);let q=0;
  buf[q++]=tid;
  const length=flags|(len+5+4);buf[q++]=length>>8&0xff;buf[q++]=length&0xff;
  buf[q++]=id>>8&0xff;buf[q++]=id&0xff;
  buf[q++]=0xc1;// version 0, current_next_indicator 1
  buf[q++]=0;buf[q++]=0;// section_number, last_section_number
  buf.set(data,q);
  this.#writeSection(section,buf,total);
 }
 /** mpegts_write_pat: transport_stream_id 1, one service (sid 1) with its PMT PID. */
 #writePat():void{
  this.#writeSection1(this.#pat,PAT_TID,0x0001,Uint8Array.of(0x00,0x01,0xe0|this.#pmt.pid>>8,this.#pmt.pid&0xff));
 }
 /** mpegts_write_pmt for service 1. */
 #writePmt():void{
  const data=new Uint8Array(SECTION_LENGTH);let q=0;
  const put16=(value:number)=>{data[q++]=value>>8&0xff;data[q++]=value&0xff;};
  put16(0xe000|this.#pcrPid);
  if(this.#m2ts){
   // put_registration_descriptor 'HDMV', then the hdmv_copy_control_descriptor (CA_System_ID 0x0fff, two 0xfc bytes).
   put16(0xf000|12);
   data.set([REGISTRATION_DESCRIPTOR,4,0x48,0x44,0x4d,0x56,0x88,0x04,0x0f,0xff,0xfc,0xfc],q);q+=12;
  }else put16(0xf000);// program_info_length 0 (no program descriptors outside m2ts mode)
  for(const [index,stream] of this.#streams.entries()){
   if(q>SECTION_LENGTH-32){this.warnings.push(`The PMT section cannot fit stream ${index} and all following streams.\nTry reducing the number of languages in the audio streams or the total number of streams.`);break;}
   data[q++]=this.#m2ts?m2tsStreamType(stream):streamType(stream);
   put16(0xe000|this.#state[index]!.pid);
   const descriptorLength=q;q+=2;
   // put_registration_descriptor(&q, MKTAG('A', 'C', '-', '3')); the DVB AC-3 descriptor needs MPEGTS_FLAG_SYSTEM_B.
   if(stream.codec==='ac3'){data[q++]=REGISTRATION_DESCRIPTOR;data[q++]=4;data[q++]=0x41;data[q++]=0x43;data[q++]=0x2d;data[q++]=0x33;}
   // put_registration_descriptor(&q, MKTAG('H', 'E', 'V', 'C')) at the default strict_std_compliance (FF_COMPLIANCE_NORMAL).
   if(stream.codec==='hevc'){data[q++]=REGISTRATION_DESCRIPTOR;data[q++]=4;data[q++]=0x48;data[q++]=0x45;data[q++]=0x56;data[q++]=0x43;}
   if(stream.kind==='audio'){
    // A language value of three or more characters is written even when it is "und": the muxer compares the pointer with
    // its own "und" default, and also writes that default for a clean effects, hearing or visual impaired disposition.
    // Several comma-separated codes share one descriptor.
    const disposition=stream.disposition??0,impaired=disposition&(AV_DISPOSITION_CLEAN_EFFECTS|AV_DISPOSITION_HEARING_IMPAIRED|AV_DISPOSITION_VISUAL_IMPAIRED);
    const language=stream.language!==null&&stream.language.length>=3?stream.language:impaired?'und':null;
    // audio_type: clean effects 1, hearing impaired 2, visual impaired commentary 3, else undefined (0).
    const audioType=disposition&AV_DISPOSITION_CLEAN_EFFECTS?0x01:disposition&AV_DISPOSITION_HEARING_IMPAIRED?0x02:disposition&AV_DISPOSITION_VISUAL_IMPAIRED?0x03:0;
    if(language!==null){
     data[q++]=ISO_639_LANGUAGE_DESCRIPTOR;
     const lengthAt=q++;data[lengthAt]=0;
     const bytes=new TextEncoder().encode(language);let p=0,overflow=false;
     for(let next:number|null=0;next!==null&&data[lengthAt]!<Math.floor(255/4)*4;){
      if(q>SECTION_LENGTH-4){overflow=true;break;}
      const comma=bytes.indexOf(0x2c,p);next=comma<0?null:comma;
      const rest=bytes.length-p;
      if(rest!==3&&(next===null||next!==p+3)){p=(next??bytes.length)+1;continue;}
      data[q++]=bytes[p]!;data[q++]=bytes[p+1]!;data[q++]=bytes[p+2]!;
      data[q++]=audioType;
      data[lengthAt]=data[lengthAt]!+4;
      p=(next??bytes.length)+1;
     }
     if(overflow)this.warnings.push(`The PMT section cannot fit stream ${index} and all following streams.\nTry reducing the number of languages in the audio streams or the total number of streams.`);
     if(data[lengthAt]===0)q-=2;
    }
   }
   const value=0xf000|(q-descriptorLength-2);data[descriptorLength]=value>>8&0xff;data[descriptorLength+1]=value&0xff;
  }
  this.#writeSection1(this.#pmt,PMT_TID,0x0001,data.subarray(0,q));
 }
 /** mpegts_write_sdt: original_network_id 0xff01, one digital TV service with the default provider and service names. */
 #writeSdt():void{
  const data=new Uint8Array(SECTION_LENGTH);let q=0;
  data[q++]=0xff;data[q++]=0x01;data[q++]=0xff;
  data[q++]=0x00;data[q++]=0x01;// service_id
  data[q++]=0xfc;// no EIT
  const listLength=q;q+=2;
  data[q++]=SERVICE_DESCRIPTOR;
  const descriptorLength=q++;
  data[q++]=0x01;// service_type digital_tv
  data.set(this.#providerName,q);q+=this.#providerName.length;
  data.set(this.#serviceName,q);q+=this.#serviceName.length;
  data[descriptorLength]=q-descriptorLength-1;
  const value=(4<<13)|(0<<12)|(q-listLength-2);data[listLength]=value>>8&0xff;data[listLength+1]=value&0xff;
  this.#writeSection1(this.#sdt,SDT_TID,0x0001,data.subarray(0,q));
 }
 /** retransmit_si_info without NIT. */
 #retransmit(forcePat:boolean,pcr:bigint|null):void{
  if(pcr!==null&&this.#lastSdtTs===null||pcr!==null&&this.#lastSdtTs!==null&&pcr-this.#lastSdtTs>=this.#sdtPeriod){
   if(pcr!==null)this.#lastSdtTs=this.#lastSdtTs===null||pcr>this.#lastSdtTs?pcr:this.#lastSdtTs;
   this.#writeSdt();
  }
  if(pcr!==null&&this.#lastPatTs===null||pcr!==null&&this.#lastPatTs!==null&&pcr-this.#lastPatTs>=this.#patPeriod||forcePat){
   if(pcr!==null)this.#lastPatTs=this.#lastPatTs===null||pcr>this.#lastPatTs?pcr:this.#lastPatTs;
   this.#writePat();
   this.#writePmt();
  }
 }

 /** mpegts_write_pes (VBR): one PES packet split over TS packets, the last one padded through its adaptation field. */
 #writePes(index:number,payload:Uint8Array,pts:bigint|null,dts:bigint|null,key:boolean):void{
  const stream=this.#streams[index]!,state=this.#state[index]!,video=stream.kind==='video';
  const delay=rescaleRounding(this.#maxDelay,90000n,AV_TIME_BASE,5);
  let forcePat=video&&key&&!state.prevPayloadKey,isStart=true,offset=0,payloadSize=payload.length;
  const buf=new Uint8Array(TS_PACKET_SIZE);
  while(payloadSize>0){
   buf.fill(0);
   const pcr=dts!==null?(dts-delay)*SYSTEM_CLOCK_FREQUENCY_DIVISOR:null;
   this.#retransmit(forcePat,pcr);
   forcePat=false;
   let writePcr=false;
   if(state.pcrPeriod&&pcr!==null){
    if(pcr-state.lastPcr>=state.pcrPeriod&&isStart){
     const a=pcr-state.pcrPeriod,b=state.lastPcr+state.pcrPeriod;
     state.lastPcr=a>b?a:b;
     writePcr=true;
    }
   }
   let q=0;
   buf[q++]=SYNC_BYTE;
   buf[q++]=state.pid>>8|(isStart?0x40:0);
   buf[q++]=state.pid&0xff;
   state.cc=(state.cc+1)&0xf;
   buf[q++]=0x10|state.cc;
   if(key&&isStart&&pts!==null){
    // Random access indicator for key frames.
    if(state.pcrPeriod)writePcr=true;
    setAfFlag(buf,0x40);q=payloadStart(buf);
   }
   if(writePcr){
    setAfFlag(buf,0x10);q=payloadStart(buf);
    if(dts!==null&&pcr!==null&&dts<pcr/SYSTEM_CLOCK_FREQUENCY_DIVISOR)this.warnings.push('dts < pcr, TS is invalid');
    buf[4]=buf[4]!+writePcrBits(buf,q,pcr!);q=payloadStart(buf);
   }
   if(isStart){
    buf[q++]=0x00;buf[q++]=0x00;buf[q++]=0x01;
    // get_pes_stream_id: AC-3 outside m2ts_mode is private_stream_1.
    buf[q++]=video?STREAM_ID_VIDEO_STREAM_0:stream.codec==='ac3'||stream.codec==='pcm_bluray'?STREAM_ID_PRIVATE_STREAM_1:STREAM_ID_AUDIO_STREAM_0;
    let headerLen=0,flags=0;
    if(pts!==null){headerLen+=5;flags|=0x80;}
    if(dts!==null&&pts!==null&&dts!==pts){headerLen+=5;flags|=0x40;}
    let len=payloadSize+headerLen+3;
    if(len>0xffff)len=0;
    // omit_video_pes_length defaults to 1.
    if(video)len=0;
    buf[q++]=len>>8&0xff;buf[q++]=len&0xff;
    buf[q++]=0x80;
    buf[q++]=flags;
    buf[q++]=headerLen;
    if(pts!==null){writePts(buf,q,flags>>6,pts);q+=5;}
    if(dts!==null&&pts!==null&&dts!==pts){writePts(buf,q,1,dts);q+=5;}
    isStart=false;
   }
   const headerLen=q,len=Math.min(TS_PACKET_SIZE-headerLen,payloadSize),stuffingLen=TS_PACKET_SIZE-headerLen-len;
   if(stuffingLen>0){
    if(buf[3]!&0x20){
     // Stuffing already present: grow the adaptation field.
     const afcLen=buf[4]!+1;
     buf.copyWithin(4+afcLen+stuffingLen,4+afcLen,headerLen);
     buf[4]=buf[4]!+stuffingLen;
     buf.fill(STUFFING_BYTE,4+afcLen,4+afcLen+stuffingLen);
    }else{
     buf.copyWithin(4+stuffingLen,4,headerLen);
     buf[3]=buf[3]!|0x20;
     buf[4]=stuffingLen-1;
     if(stuffingLen>=2){buf[5]=0x00;buf.fill(STUFFING_BYTE,6,6+stuffingLen-2);}
    }
   }
   buf.set(payload.subarray(offset,offset+len),TS_PACKET_SIZE-len);
   offset+=len;payloadSize-=len;
   this.#writePacket(buf);
  }
  state.prevPayloadKey=key;
 }

 /**
  * mpegts_write_packet_internal for one packet after mux.c's avoid_negative_ts shift: `dts` and `pts` in 1/90000, `key`
  * the AV_PKT_FLAG_KEY of the packet as it reaches the muxer.
  */
 writePacket(index:number,data:Uint8Array,pts:bigint|null,dts:bigint|null,key:boolean):void{
  const stream=this.#streams[index],state=this.#state[index];
  if(!stream||!state)throw new RangeError('Invalid MPEG-TS stream index');
  const base=rescaleRounding(this.#maxDelay,90000n,AV_TIME_BASE,5),delay=base*2n,maxAudioDelay=base/2n;
  if(!this.#firstDtsChecked&&dts!==null){this.#firstPcr+=dts*SYSTEM_CLOCK_FREQUENCY_DIVISOR;this.#firstDtsChecked=true;}
  if(pts!==null)pts+=delay;
  if(dts!==null)dts+=delay;
  if(!state.firstTimestampChecked&&(pts===null||dts===null))throw invalidData('first pts and dts value must be set');
  state.firstTimestampChecked=true;
  let buf=data;
  if(stream.codec==='h264'){
   // check_h26x_startcode: only the first packet of the stream fails; later ones log a warning.
   if(data.length<5||(((data[0]!<<24)|(data[1]!<<16)|(data[2]!<<8)|data[3]!)>>>0)!==1&&((data[0]!<<16)|(data[1]!<<8)|data[2]!)!==1){
    if(!this.#written[index])throw invalidData("h264 bitstream malformed, no startcode found, use the video bitstream filter 'h264_mp4toannexb' to fix it ('-bsf:v h264_mp4toannexb' option with ffmpeg)");
    this.warnings.push(`h264 bitstream error, startcode missing, size ${data.length}`+(data.length?` data ${(((data[0]??0)<<24|(data[1]??0)<<16|(data[2]??0)<<8|(data[3]??0))>>>0).toString(16).toUpperCase().padStart(8,'0')}`:''));
   }
   buf=h264WithAud(data,stream.extradata,key);
  }else if(stream.codec==='hevc'){
   if(data.length<5||(((data[0]!<<24)|(data[1]!<<16)|(data[2]!<<8)|data[3]!)>>>0)!==1&&((data[0]!<<16)|(data[1]!<<8)|data[2]!)!==1){
    if(!this.#written[index])throw invalidData("hevc bitstream malformed, no startcode found, use the video bitstream filter 'hevc_mp4toannexb' to fix it ('-bsf:v hevc_mp4toannexb' option with ffmpeg)");
    this.warnings.push(`hevc bitstream error, startcode missing, size ${data.length}`+(data.length?` data ${(((data[0]??0)<<24|(data[1]??0)<<16|(data[2]??0)<<8|(data[3]??0))>>>0).toString(16).toUpperCase().padStart(8,'0')}`:''));
   }
   buf=hevcWithAud(data,stream.extradata,key);
  }else if(stream.codec==='aac'){
   if(data.length<2)throw invalidData('AAC packet too short');
   if((((data[0]!<<8)|data[1]!)&0xfff0)!==0xfff0){
    if(!state.amux)this.warnings.push('AAC bitstream not in ADTS format and extradata missing');
    else{
     let header:Uint8Array;
     try{header=adtsFrameHeader(state.amux,data.length,state.amuxPce,0);}
     catch(error){if(error instanceof AdtsMuxError)throw new MpegTsMuxError(error.message,error.exitCode);throw error;}
     const frame=new Uint8Array(header.length+state.amuxPce+data.length);
     frame.set(header,0);
     if(state.amuxPce){frame.set(state.amux.pce,header.length);}
     frame.set(data,header.length+state.amuxPce);
     state.amuxPce=0;
     buf=frame;
    }
   }
  }
  if(stream.codec==='pcm_bluray'&&this.#m2ts){
   // m2ts mode writes every pcm_bluray packet as its own PES packet, bypassing the audio payload grouping.
   this.#writePes(index,buf,pts,dts,key);
   this.#written[index]=(this.#written[index]??0)+1;
   return;
  }
  const size=buf.length;
  if(state.payloadSize&&(state.payloadSize+size>MPEGTS_PES_PAYLOAD_SIZE||dts!==null&&state.payloadDts!==null&&dts-state.payloadDts>=maxAudioDelay)){
   this.#writePes(index,state.payload.subarray(0,state.payloadSize),state.payloadPts,state.payloadDts,state.payloadKey);
   state.payloadSize=0;
  }
  if(stream.kind!=='audio'||size>MPEGTS_PES_PAYLOAD_SIZE){
   // Video (and oversized audio) goes out as a single PES packet.
   this.#writePes(index,buf,pts,dts,key);
  }else{
   if(!state.payloadSize){state.payloadPts=pts;state.payloadDts=dts;state.payloadKey=key;}
   state.payload.set(buf,state.payloadSize);
   state.payloadSize+=size;
  }
  // write_packet: st->nb_frames counts the packets the muxer accepted.
  this.#written[index]=(this.#written[index]??0)+1;
 }
 /** st->nb_frames per stream. */
 readonly #written:number[]=[];

 /** mpegts_write_flush: the queued audio payloads in stream order (write_trailer). */
 flush():void{
  for(const [index,state] of this.#state.entries()){
   if(state.payloadSize>0){
    this.#writePes(index,state.payload.subarray(0,state.payloadSize),state.payloadPts,state.payloadDts,state.payloadKey);
    state.payloadSize=0;
   }
  }
  if(this.#m2ts){
   // mpegts_insert_null_packet up to the next multiple of 32 packets (32 more when already aligned).
   let packets=Number(this.#totalSize/BigInt(TS_PACKET_SIZE))%32;
   const nul=new Uint8Array(TS_PACKET_SIZE).fill(STUFFING_BYTE);nul[0]=SYNC_BYTE;nul[1]=NULL_PID>>8;nul[2]=NULL_PID&0xff;nul[3]=0x10;
   while(packets++<32)this.#writePacket(nul);
  }
 }
}
/** get_m2ts_stream_type for the scoped codecs. */
function m2tsStreamType(stream:MpegTsMuxStream):number{
 switch(stream.codec){
  case 'h264':return STREAM_TYPE_VIDEO_H264;
  case 'hevc':return STREAM_TYPE_VIDEO_HEVC;
  case 'mpeg2video':return STREAM_TYPE_VIDEO_MPEG2;
  case 'pcm_bluray':return STREAM_TYPE_BLURAY_AUDIO_PCM_BLURAY;
  case 'ac3':return STREAM_TYPE_BLURAY_AUDIO_AC3;
  default:return STREAM_TYPE_PRIVATE_DATA;
 }
}

/** get_dvb_stream_type for the scoped codecs (MPEG-1 video is also 0x02; MPEG audio below 32 kHz is MPEG-2 audio). */
function streamType(stream:MpegTsMuxStream):number{
 switch(stream.codec){
  case 'h264':return STREAM_TYPE_VIDEO_H264;
  case 'hevc':return STREAM_TYPE_VIDEO_HEVC;
  case 'mpeg1video':case 'mpeg2video':return STREAM_TYPE_VIDEO_MPEG2;
  case 'aac':return STREAM_TYPE_AUDIO_AAC;
  case 'ac3':return STREAM_TYPE_ATSC_AUDIO_AC3;
  case 'pcm_bluray':return STREAM_TYPE_PRIVATE_DATA;
  default:return (stream.sampleRate??0)>0&&(stream.sampleRate??0)<32000?STREAM_TYPE_AUDIO_MPEG2:STREAM_TYPE_AUDIO_MPEG1;
 }
}
/** av_get_audio_frame_duration2(par, frame_bytes) for the scoped audio codecs. */
export function audioFrameDuration(stream:Pick<MpegTsMuxStream,'codec'|'sampleRate'|'frameSize'>,frameBytes:number):number{
 switch(stream.codec){
  case 'mp2':return 1152;
  case 'ac3':return 1536;
  case 'mp3':return (stream.sampleRate??0)>0?((stream.sampleRate??0)<=24000?576:1152):0;
  case 'aac':return (stream.frameSize??0)>1&&frameBytes>0?stream.frameSize!:0;
  default:return 0;
 }
}
/** set_af_flag: create a one-byte adaptation field when there is none, then set `flag`. */
function setAfFlag(pkt:Uint8Array,flag:number):void{
 if((pkt[3]!&0x20)===0){pkt[3]=pkt[3]!|0x20;pkt[4]=1;pkt[5]=0;}
 pkt[5]=pkt[5]!|flag;
}
/** get_ts_payload_start */
function payloadStart(pkt:Uint8Array):number{return pkt[3]!&0x20?5+pkt[4]!:4;}
/** write_pcr_bits: 33-bit base, 6 reserved bits, 9-bit extension. */
function writePcrBits(buf:Uint8Array,at:number,pcr:bigint):number{
 const low=Number(pcr%SYSTEM_CLOCK_FREQUENCY_DIVISOR),high=pcr/SYSTEM_CLOCK_FREQUENCY_DIVISOR;
 buf[at]=Number(high>>25n&0xffn);
 buf[at+1]=Number(high>>17n&0xffn);
 buf[at+2]=Number(high>>9n&0xffn);
 buf[at+3]=Number(high>>1n&0xffn);
 buf[at+4]=(Number(high&1n)<<7|low>>8|0x7e)&0xff;
 buf[at+5]=low&0xff;
 return 6;
}
/** write_pts: the 4-bit prefix and 33 bits with marker bits (int truncation of the value as in C). */
function writePts(buf:Uint8Array,at:number,fourbits:number,pts:bigint):void{
 const value=BigInt.asUintN(64,pts);
 buf[at]=(fourbits<<4|Number(value>>30n&7n)<<1|1)&0xff;
 const mid=Number(value>>15n&0x7fffn)<<1|1;buf[at+1]=mid>>8&0xff;buf[at+2]=mid&0xff;
 const low=Number(value&0x7fffn)<<1|1;buf[at+3]=low>>8&0xff;buf[at+4]=low&0xff;
}
/**
 * The H.264 branch of mpegts_write_packet_internal: every picture gets an access unit delimiter (00 00 00 01 09 f0) unless
 * it has one, and a key IDR picture without an SPS also gets the extradata (only when it is Annex B, AV_RB24 <= 1) after
 * the delimiter; an AUD found later in the packet is moved to the front when extradata is inserted.
 */
/**
 * The HEVC branch of mpegts_write_packet_internal: the NAL walk stops at the first AUD or VCL unit; without an AUD the
 * packet gets 00 00 00 01 46 01 50, followed by the Annex B extradata for a key IRAP picture whose packet carries no VPS
 * (h26x_prefix_aud).
 */
export function hevcWithAud(pkt:Uint8Array,extradata:Uint8Array|null,key:boolean):Uint8Array{
 const extra=extradata??new Uint8Array(0),end=pkt.length;
 let extradd=key?extra.length:0;
 if(extradd&&((extra[0]??0)<<16|(extra[1]??0)<<8|(extra[2]??0))>1)extradd=0;
 const state={value:0xffffffff};let p=0,nalType=0;
 do{
  p=findStartCode(pkt,p,end,state);
  nalType=(state.value&0x7e)>>1;
  if(nalType===32)extradd=0;
 }while(p<end&&nalType!==35&&nalType>=32);
 if(nalType<16||nalType>=24)extradd=0;
 if(nalType===35)return pkt;
 const out=new Uint8Array(4+3+extradd+pkt.length);
 out.set([0,0,0,1,35<<1,0x01,0x50],0);
 out.set(extra.subarray(0,extradd),7);
 out.set(pkt,7+extradd);
 return out;
}
export function h264WithAud(pkt:Uint8Array,extradata:Uint8Array|null,key:boolean):Uint8Array{
 const extra=extradata??new Uint8Array(0),end=pkt.length;
 let extradd=key?extra.length:0;
 if(extradd&&((extra[0]??0)<<16|(extra[1]??0)<<8|(extra[2]??0))>1)extradd=0;
 const state={value:0xffffffff};let p=0,nalType=0,foundAud=-1,foundAudEnd=-1;
 do{
  p=findStartCode(pkt,p,end,state);
  nalType=state.value&0x1f;
  if(nalType===H264_NAL_SPS)extradd=0;
  if(nalType===H264_NAL_AUD){
   foundAud=p-4;foundAudEnd=p+1;
   if(foundAud<0)foundAud=0;
   if(end<foundAudEnd)foundAudEnd=end;
  }
 }while(p<end&&nalType!==H264_NAL_IDR_SLICE&&nalType!==H264_NAL_SLICE&&(extradd>0||foundAud<0));
 if(nalType!==H264_NAL_IDR_SLICE)extradd=0;
 if(foundAud<0){
  const out=new Uint8Array(4+2+extradd+pkt.length);
  out.set([0,0,0,1,H264_NAL_AUD,0xf0],0);
  out.set(extra.subarray(0,extradd),6);
  out.set(pkt,6+extradd);
  return out;
 }
 if(extradd!==0){
  const out=new Uint8Array(pkt.length+1+extradd);let at=0;
  out[at++]=0x00;
  out.set(pkt.subarray(foundAud,foundAudEnd),at);at+=foundAudEnd-foundAud;
  out.set(extra.subarray(0,extradd),at);at+=extradd;
  out.set(pkt.subarray(0,foundAud),at);at+=foundAud;
  out.set(pkt.subarray(foundAudEnd),at);at+=end-foundAudEnd;
  if(at!==out.length)throw new RangeError('MPEG-TS AUD move size mismatch');
  return out;
 }
 return pkt;
}
