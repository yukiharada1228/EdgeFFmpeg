// SPDX-License-Identifier: LGPL-2.1-or-later
// The raw DV demuxer, adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavformat/dv.c (dv_probe,
// dv_read_header's DIF header search, dv_read_packet with its reused frame buffer, avpriv_dv_produce_packet and
// avpriv_dv_get_packet, dv_extract_pack, dv_extract_audio_info, dv_extract_audio with the 12-bit nonlinear conversion
// dv_audio_12to16, dv_extract_video_info and the audio/video timestamp resynchronisation) over the profiles of
// ../../../avcodec/src/dv/profile.ts. The timecode metadata of dv_read_timecode and seeking are not ported. See
// ../../NOTICE-DV.
import type {ReadHandle} from '@edge-ffmpeg/core';
import {DV_AUDIO_SOURCE,DV_MAX_FRAME_SIZE,DV_PROFILE_BYTES,DV_TIMESCALE_AUDIO,DV_TIMESCALE_VIDEO,DV_VIDEO_CONTROL,dvFrameProfile} from '@edge-ffmpeg/avcodec';
import type {DvProfile,DvRational} from '@edge-ffmpeg/avcodec';

export type DvDemuxErrorCode='invalid-data'|'resource-limit';
export class DvDemuxError extends Error {constructor(readonly code:DvDemuxErrorCode,message:string){super(message);this.name='DvDemuxError';}}

/** dv_probe: AVPROBE_SCORE_MAX * 3 / 4 (75), AVPROBE_SCORE_MAX / 4 (25) or 0. */
export function dvProbe(buf:Uint8Array):number{
 let markerPos=0,matches=0,firstmatch=false,secondary=0;
 if(buf.length<5)return 0;
 for(let i=0;i<buf.length-4;i++){
  const state=((buf[i]!<<24)|(buf[i+1]!<<16)|(buf[i+2]!<<8)|buf[i+3]!)>>>0;
  if(((state&0x0007f840)>>>0)===0x00070000){
   // Any section header, also with seq/chan num != 0, should appear around every 12000 bytes, at least 10 per frame.
   if(((state&0xff07ff7f)>>>0)===0x1f07003f){
    secondary++;
    if(((state&0xffffff7f)>>>0)===0x1f07003f){matches++;if(!i)firstmatch=true;}
   }
   if(state===0x003f0700||state===0xff3f0700)markerPos=i;
   if(state===0xff3f0701&&i-markerPos===80)matches++;
  }
 }
 if(matches&&Math.trunc(buf.length/matches)<1024*1024){
  // Not the maximum, so that DV in MOV does not match.
  if(matches>4||firstmatch||secondary>=10&&Math.trunc(buf.length/secondary)<24000)return 75;
  return 25;
 }
 return 0;
}

const DV_AUDIO_FREQUENCY=[48000,44100,32000];

/** dv_extract_pack: the offset of the pack of type `t` in the frame, or -1. */
export function dvExtractPack(frame:Uint8Array,t:number):number{
 let offs=0;
 for(let c=0;c<10;c++){
  switch(t){
  case DV_AUDIO_SOURCE:offs=c&1?80*6+80*16*0+3+c*12000:80*6+80*16*3+3+c*12000;break;
  case 0x51:offs=c&1?80*6+80*16*1+3+c*12000:80*6+80*16*4+3+c*12000;break;
  case DV_VIDEO_CONTROL:offs=c&1?80*3+8+c*12000:80*5+48+5+c*12000;break;
  case 0x13:offs=80*1+3+3;break;
  default:return -1;
  }
  if(frame[offs]===t)break;
 }
 return frame[offs]===t?offs:-1;
}

/** dv_audio_12to16 (uint16 arithmetic). */
export function dvAudio12to16(sample:number):number{
 sample=sample<0x800?sample:(sample|0xf000)&0xffff;
 let shift=(sample&0xf00)>>8,result:number;
 if(shift<0x2||shift>0xd)result=sample;
 else if(shift<0x8){shift--;result=((sample-256*shift)<<shift)&0xffff;}
 else{shift=0xe-shift;result=((((sample+(256*shift+1))<<shift)-1))&0xffff;}
 return result;
}

/**
 * dv_extract_audio: the PCM of the frame into `ppcm` (one 8192-byte stereo buffer per audio stream, reused across frames;
 * unwritten bytes keep their old values). Returns the byte size, 0 without audio, or a negative value for unsupported
 * quantizations and rates.
 */
export function dvExtractAudio(frame:Uint8Array,ppcm:readonly (Uint8Array|null)[],sys:DvProfile):number{
 const as=dvExtractPack(frame,DV_AUDIO_SOURCE);
 if(as<0)return 0;
 const smpls=frame[as+1]!&0x3f,freq=(frame[as+4]!>>3)&0x07,quant=frame[as+4]!&0x07;
 if(quant>1)return -1;
 if(freq>=DV_AUDIO_FREQUENCY.length)return -2;
 const size=(sys.audioMinSamples[freq as 0|1|2]+smpls)*4,halfCh=sys.difsegSize>>1;
 // 720p frames are split in half: even frames have channels 0,1 and odd ones 2,3.
 let ipcm=sys.height===720&&!(frame[1]!&0x0c)?2:0;
 if(ipcm+sys.nDifchan>(quant===1?2:4))return -2;
 let at=0;
 for(let chan=0;chan<sys.nDifchan;chan++){
  let pcm=ppcm[ipcm++]??null;
  if(!pcm)break;
  for(let i=0;i<sys.difsegSize;i++){
   at+=6*80;
   if(quant===1&&i===halfCh){
    // The next stereo channel (12-bit mode only).
    pcm=ppcm[ipcm++]??null;
    if(!pcm)break;
   }
   for(let j=0;j<9;j++){
    for(let d=8;d<80;d+=2){
     if(quant===0){
      const of=sys.audioShuffle[i]![j]!+Math.trunc((d-8)/2)*sys.audioStride;
      if(of*2>=size)continue;
      pcm[of*2]=frame[at+d+1]!;
      pcm[of*2+1]=frame[at+d]!;
      if(pcm[of*2+1]===0x80&&pcm[of*2]===0x00)pcm[of*2+1]=0;
     }else{
      let lc=((frame[at+d]!<<4)|(frame[at+d+2]!>>4))&0xffff,rc=((frame[at+d+1]!<<4)|(frame[at+d+2]!&0x0f))&0xffff;
      lc=lc===0x800?0:dvAudio12to16(lc);
      rc=rc===0x800?0:dvAudio12to16(rc);
      let of=sys.audioShuffle[i%halfCh]![j]!+Math.trunc((d-8)/3)*sys.audioStride;
      if(of*2>=size)continue;
      pcm[of*2]=lc&0xff;
      pcm[of*2+1]=lc>>8;
      of=sys.audioShuffle[i%halfCh+halfCh]![j]!+Math.trunc((d-8)/3)*sys.audioStride;
      pcm[of*2]=rc&0xff;
      pcm[of*2+1]=rc>>8;
      ++d;
     }
    }
    // 15 video DIFs + 1 audio DIF.
    at+=16*80;
   }
  }
 }
 return size;
}

/** What dv_extract_audio_info reads from a frame: stereo pairs (ach), rate and the packet byte size. */
export interface DvAudioInfo {readonly ach:number;readonly sampleRate:number;readonly size:number;readonly quant:number;readonly errors:readonly string[]}
export function dvExtractAudioInfo(frame:Uint8Array,sys:DvProfile|null):DvAudioInfo{
 const as=dvExtractPack(frame,DV_AUDIO_SOURCE);
 if(as<0||!sys)return {ach:0,sampleRate:0,size:0,quant:0,errors:[]};
 const smpls=frame[as+1]!&0x3f,freq=(frame[as+4]!>>3)&0x07,stype=frame[as+3]!&0x1f,quant=frame[as+4]!&0x07;
 // Unrecognized rates keep the streams of earlier frames (c->ach is not reset).
 if(freq>=DV_AUDIO_FREQUENCY.length)return {ach:-1,sampleRate:0,size:0,quant,errors:[`Unrecognized audio sample rate index (${freq})`]};
 const sr=DV_AUDIO_FREQUENCY[freq]!;
 if(stype>3)return {ach:0,sampleRate:sr,size:0,quant,errors:[`stype ${stype} is invalid`]};
 // ach counts pairs of channels.
 let ach=[1,0,2,4][stype]!;
 if(ach===1&&quant&&freq===2)ach=2;
 return {ach,sampleRate:sr,size:(sys.audioMinSamples[freq as 0|1|2]+smpls)*4,quant,errors:[]};
}

export interface DvVideoPacket {readonly kind:'video';readonly data:Uint8Array;readonly pts:bigint;readonly duration:bigint;readonly pos:bigint;readonly profile:DvProfile;
 /** st->sample_aspect_ratio after the packet (dv_extract_video_info). */
 readonly sampleAspectRatio:DvRational;
 /** Bytes avio_read returned for the frame (the rest of the buffer is the previous frame's). */
 readonly bytesRead:number}
export interface DvAudioPacket {readonly kind:'audio';readonly stream:number;readonly data:Uint8Array;readonly pts:bigint;readonly duration:bigint;readonly pos:bigint;readonly sampleRate:number;
 /** A sample rate change (ff_add_param_change side data). */
 readonly rateChange:boolean}
export type DvPacket=DvVideoPacket|DvAudioPacket;

export interface DvDemuxOptions {readonly maxReadBytes:number;readonly signal?:AbortSignal}

/** Sequential AVIOContext reads over a ReadHandle (avio_r8 returns 0 and sets EOF past the end). */
class DvIo {
 pos=0n;eof=false;
 private window=new Uint8Array(0);private windowStart=0n;
 constructor(private readonly source:ReadHandle,private readonly options:DvDemuxOptions){
  if(!Number.isSafeInteger(options.maxReadBytes)||options.maxReadBytes<1)throw new DvDemuxError('resource-limit','Invalid DV read budget');
 }
 get size(){return this.source.size;}
 /** Up to `length` bytes at `position` into `out` at `offset`; returns the count (short at the end of the input). */
 async readInto(position:bigint,out:Uint8Array,offset:number,length:number):Promise<number>{
  let filled=0;
  while(filled<length&&position+BigInt(filled)<this.source.size){
   this.options.signal?.throwIfAborted();
   const remaining=this.source.size-position-BigInt(filled);
   const requested=Math.min(length-filled,this.options.maxReadBytes,Number(remaining<BigInt(length)?remaining:BigInt(length)));
   const chunk=await this.source.readAt(position+BigInt(filled),requested,this.options.signal);
   this.options.signal?.throwIfAborted();
   if(!chunk.length||chunk.length>requested)throw new DvDemuxError('invalid-data','Unexpected DV read length');
   out.set(chunk,offset+filled);filled+=chunk.length;
  }
  return filled;
 }
 async r8():Promise<number>{
  if(this.pos>=this.source.size){this.eof=true;return 0;}
  if(this.pos<this.windowStart||this.pos>=this.windowStart+BigInt(this.window.length)){
   const length=Number(this.source.size-this.pos<65536n?this.source.size-this.pos:65536n),bytes=new Uint8Array(length);
   await this.readInto(this.pos,bytes,0,length);
   this.window=bytes;this.windowStart=this.pos;
  }
  const value=this.window[Number(this.pos-this.windowStart)]!;this.pos++;return value;
 }
 async rb32():Promise<number>{let v=0;for(let i=0;i<4;i++)v=((v<<8)|await this.r8())>>>0;return v;}
}

/** The header dv_read_header finds: where the first frame starts and the profile of its first 480 bytes. */
export interface DvHeader {readonly offset:bigint;readonly profile:DvProfile}

/** dv_read_header: the DIF header search. Throws DvDemuxError with Native's messages. */
export async function readDvHeader(source:ReadHandle,options:DvDemuxOptions):Promise<DvHeader>{
 const io=new DvIo(source,options);
 let markerPos=0n;
 let state=await io.rb32();
 while(((state&0xffffff7f)>>>0)!==0x1f07003f){
  if(io.eof)throw new DvDemuxError('invalid-data','Cannot find DV header.');
  if(state===0x003f0700||state===0xff3f0700)markerPos=io.pos;
  if(state===0xff3f0701&&io.pos-markerPos===80n){
   // avio_seek(-163, SEEK_CUR); a seek before the start fails and leaves the position (the result is not checked).
   if(io.pos>=163n){io.pos-=163n;io.eof=false;}
   state=await io.rb32();
   break;
  }
  state=((state<<8)|await io.r8())>>>0;
 }
 const buf=new Uint8Array(DV_PROFILE_BYTES);
 buf[0]=state>>>24;buf[1]=(state>>16)&0xff;buf[2]=(state>>8)&0xff;buf[3]=state&0xff;
 // ffio_read_size: a short read is AVERROR_INVALIDDATA.
 if(io.pos<0n||await io.readInto(io.pos,buf,4,DV_PROFILE_BYTES-4)<DV_PROFILE_BYTES-4)throw new DvDemuxError('invalid-data','Invalid data found when processing input');
 const offset=io.pos-4n;
 const profile=dvFrameProfile(null,buf,DV_PROFILE_BYTES);
 if(!profile)throw new DvDemuxError('invalid-data','Can\'t determine profile of DV input stream.');
 return {offset,profile};
}

/** The audio stream state of DVDemuxContext (audio_pkt[i], audio_buf[i]). */
interface AudioSlot {readonly buf:Uint8Array;size:number;pts:bigint;duration:bigint;pos:bigint;sampleRate:number;lastSampleRate:number}

/**
 * dv_read_packet from the header's offset: video packets with the audio packets of the same frame queued behind them, in
 * the order av_read_frame returns them. `streams` lists the audio streams created so far (created on first sight, in the
 * order avformat_new_stream numbers them after the video stream).
 */
export class DvDemuxer {
 private readonly io:DvIo;
 private readonly buf=new Uint8Array(DV_MAX_FRAME_SIZE);
 private sys:DvProfile|null;
 private pos:bigint;
 private ach=0;
 private readonly slots:(AudioSlot|null)[]=[null,null,null,null];
 private nextPtsVideo=0n;private nextPtsAudio=0n;
 private ended=false;
 /** Audio streams created so far: their sample rates at creation, in stream order (index 1 + n). */
 readonly audioStreams:number[]=[];
 /** Diagnostics dv_extract_audio_info logs. */
 readonly errors:string[]=[];
 frames=0;
 constructor(source:ReadHandle,header:DvHeader,options:DvDemuxOptions){
  this.io=new DvIo(source,options);this.sys=header.profile;this.pos=header.offset;
 }
 /** av_read_frame: the next packet, or null at the end of the input. */
 async next():Promise<DvPacket|null>{
  // avpriv_dv_get_packet.
  for(let i=0;i<this.ach;i++){
   const slot=this.slots[i];
   if(slot&&slot.size){
    const data=slot.buf.slice(0,slot.size);slot.size=0;
    const rateChange=slot.lastSampleRate!==slot.sampleRate;
    if(rateChange)slot.lastSampleRate=slot.sampleRate;
    return {kind:'audio',stream:i,data,pts:slot.pts,duration:slot.duration,pos:slot.pos,sampleRate:slot.sampleRate,rateChange};
   }
  }
  if(this.ended)return null;
  const pos=this.pos,sys=this.sys!;
  const size=sys.frameSize;
  const read=await this.io.readInto(pos,this.buf,0,size);
  if(!read){this.ended=true;return null;}
  this.pos+=BigInt(read);
  return this.produce(this.buf.subarray(0,size),size,pos,read);
 }

 /** avpriv_dv_produce_packet with a packet wanted. */
 private produce(buf:Uint8Array,bufSize:number,pos:bigint,read:number):DvPacket{
  const sys=bufSize<DV_PROFILE_BYTES?null:dvFrameProfile(this.sys,buf,bufSize);
  if(!sys||bufSize<sys.frameSize)throw new DvDemuxError('invalid-data','Invalid data found when processing input');
  this.sys=sys;
  // Queueing the audio packets.
  const info=dvExtractAudioInfo(buf,sys);
  this.errors.push(...info.errors);
  if(info.ach>=0){
   this.ach=0;
   for(let i=0;i<info.ach;i++){
    if(!this.slots[i]){
     this.slots[i]={buf:new Uint8Array(8192),size:0,pts:0n,duration:0n,pos:-1n,sampleRate:info.sampleRate,lastSampleRate:info.sampleRate};
     this.audioStreams.push(info.sampleRate);
    }
    this.slots[i]!.sampleRate=info.sampleRate;
   }
   this.ach=info.ach;
  }
  let pts=0n,duration=0n;
  if(this.ach){
   const audioTb=BigInt(DV_TIMESCALE_AUDIO),videoTb=BigInt(DV_TIMESCALE_VIDEO);
   // av_rescale_q (AV_ROUND_NEAR_INF) of next_pts_video from 1/60000 and of size/4 samples into 1/14112000.
   const nextVideo=rescaleNearInf(this.nextPtsVideo*audioTb,videoTb);
   const sampleRate=BigInt(this.slots[0]!.sampleRate);
   duration=rescaleNearInf(BigInt(info.size>>2)*audioTb,sampleRate);
   // Audio more than one frame away from the video is resynchronised to it.
   const gap=nextVideo-this.nextPtsAudio;
   pts=(gap<0n?-gap:gap)>=duration?nextVideo:this.nextPtsAudio;
   this.nextPtsAudio=pts+duration;
  }
  const ppcm:(Uint8Array|null)[]=[null,null,null,null,null];
  for(let i=0;i<this.ach;i++){
   const slot=this.slots[i]!;
   slot.pos=pos;slot.size=info.size;slot.pts=pts;slot.duration=duration;
   ppcm[i]=slot.buf;
  }
  if(this.ach)dvExtractAudio(buf,ppcm,sys);
  if(sys.height===720){
   if(buf[1]!&0x0c){if(this.slots[2])this.slots[2].size=0;if(this.slots[3])this.slots[3].size=0;}
   else{if(this.slots[0])this.slots[0].size=0;if(this.slots[1])this.slots[1].size=0;}
  }
  // dv_extract_video_info.
  const vsc=dvExtractPack(buf,DV_VIDEO_CONTROL),apt=buf[4]!&0x07;
  const is169=vsc>=0&&((buf[vsc+2]!&0x07)===0x02||(!apt&&(buf[vsc+2]!&0x07)===0x07));
  const videoDuration=BigInt(sys.timeBase.num)*BigInt(DV_TIMESCALE_VIDEO)/BigInt(sys.timeBase.den);
  const packet:DvVideoPacket={kind:'video',data:buf.slice(0,sys.frameSize),pts:this.nextPtsVideo,duration:videoDuration,pos,profile:sys,sampleAspectRatio:sys.sar[is169?1:0],bytesRead:read};
  this.nextPtsVideo+=videoDuration;
  this.frames++;
  return packet;
 }
}

/** av_rescale_rnd(a, 1, b, AV_ROUND_NEAR_INF) for non-negative a. */
function rescaleNearInf(a:bigint,b:bigint):bigint{return (a+b/2n)/b;}
