// SPDX-License-Identifier: LGPL-2.1-or-later
// The raw DV muxer, adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavformat/dvenc.c
// (dv_init_mux's stream checks and messages, dv_audio_frame_size, dv_write_pack for the timecode, AAUX and recording
// date/time packs, dv_inject_audio's shuffled big-endian PCM, dv_inject_metadata, dv_assemble_frame with its per-stream
// FIFOs, and the last frames dropped for want of audio) with the default timecode of dv_write_header
// (av_timecode_init at the profile's ltc_divisor, frame 0, no flags; libavutil/timecode.c's
// av_timecode_get_smpte_from_framenum) and the zero start time of a file without creation_time metadata. The profiles
// come from ../../../avcodec/src/dv/profile.ts. See ../../NOTICE-DV.
import {dvProfileIsHd} from '@edge-ffmpeg/avcodec';
import type {DvProfile} from '@edge-ffmpeg/avcodec';

/** A dv_init_mux/dv_assemble_frame failure, with Native's message. */
export class DvMuxError extends Error {constructor(message:string){super(message);this.name='DvMuxError';}}

export interface DvMuxAudioStream {
 /** codec id name: only pcm_s16le is accepted. */
 readonly codec:string;
 readonly channels:number;
 readonly sampleRate:number;
}
export interface DvMuxVideoStream {readonly codec:string}

const DV_TIMECODE=0x13,DV_AUDIO_SOURCE=0x50,DV_AUDIO_CONTROL=0x51,DV_AUDIO_RECDATE=0x52,DV_AUDIO_RECTIME=0x53;
const DV_VIDEO_RECDATE=0x62,DV_VIDEO_RECTIME=0x63;
/** MAX_AUDIO_FRAME_SIZE * 100: the FIFO capacity of each audio stream. */
const AUDIO_FIFO_BYTES=100*192000;

const AAUX_EVEN=Object.freeze([0xff,0xff,0xff,0x50,0x51,0x52,0x53,0xff,0xff]);
const AAUX_ODD=Object.freeze([0x50,0x51,0x52,0x53,0xff,0xff,0xff,0xff,0xff]);
/** dv_aaux_packs_dist[12][9]. */
export const DV_AAUX_PACKS_DIST:readonly (readonly number[])[]=Object.freeze(Array.from({length:12},(_,i)=>i%2?AAUX_ODD:AAUX_EVEN));

/** dv_audio_frame_size. */
export function dvAudioFrameSize(sys:DvProfile,frame:number,sampleRate:number):number{
 if((sys.timeBase.den===25||sys.timeBase.den===50)&&sys.timeBase.num===1){
  if(sampleRate===32000)return 1280;
  if(sampleRate===44100)return 1764;
  return 1920;
 }
 if(sampleRate!==48000)throw new DvMuxError('dv_audio_frame_size: sample rate must be 48000 for this profile');
 return sys.audioSamplesDist[frame%sys.audioSamplesDist.length]!;
}

/** av_timecode_get_smpte_from_framenum for av_timecode_init(rate = {fps, 1}, flags 0, start 0), fps <= 30. */
export function dvSmpteTimecode(fps:number,framenum:number):number{
 const ff=framenum%fps,ss=Math.floor(framenum/fps)%60,mm=Math.floor(framenum/(fps*60))%60,hh=Math.floor(framenum/(fps*3600))%24;
 let tc=0;
 // av_timecode_get_smpte: rates above 30/1 halve the frame count; the SD profiles' ltc_divisor is 25 or 30.
 let frames=ff;
 if(fps>30){if(frames%2===1)tc|=fps===50?1<<7:1<<23;frames=Math.trunc(frames/2);}
 frames%=40;
 tc|=Math.trunc(frames/10)<<28;tc|=(frames%10)<<24;
 tc|=Math.trunc(ss/10)<<20;tc|=(ss%10)<<16;
 tc|=Math.trunc(mm/10)<<12;tc|=(mm%10)<<8;
 tc|=Math.trunc(hh/10)<<4;tc|=hh%10;
 return tc>>>0;
}

/** brktimegm: gmtime_r with the full year and months from 1. */
function brokenDownTime(seconds:number):{year:number;month:number;day:number;hour:number;minute:number;second:number}{
 const date=new Date(seconds*1000);
 return {year:date.getUTCFullYear(),month:date.getUTCMonth()+1,day:date.getUTCDate(),hour:date.getUTCHours(),minute:date.getUTCMinutes(),second:date.getUTCSeconds()};
}

class ByteFifo {
 private data=new Uint8Array(0);
 private start=0;
 private end=0;
 get length():number{return this.end-this.start;}
 write(bytes:Uint8Array):void{
  if(this.end+bytes.length>this.data.length){
   const next=new Uint8Array(Math.max(this.length+bytes.length,this.data.length*2,4096));
   next.set(this.data.subarray(this.start,this.end));
   this.end-=this.start;this.start=0;this.data=next;
  }
  this.data.set(bytes,this.end);this.end+=bytes.length;
 }
 peek(offset:number):number{return this.data[this.start+offset]!;}
 drain(count:number):void{this.start+=Math.min(count,this.length);if(this.start===this.end)this.start=this.end=0;}
}

/** The dv muxer: dv_write_header's checks in the constructor, then one assembled frame per completed video packet. */
export class DvMuxer {
 readonly sys:DvProfile;
 private readonly audio:readonly DvMuxAudioStream[];
 private readonly fifos:ByteFifo[];
 private readonly frame:Uint8Array;
 private frames=0;
 private hasAudio=0;
 private hasVideo=false;
 /** creation_time in seconds (0: no creation_time metadata). */
 private readonly startTime:number;
 /**
  * dv_init_mux for one video stream and its audio streams in stream order. `sys` is the profile
  * av_dv_codec_profile2 chose for the video stream (null: "Could not find a valid video profile").
  */
 constructor(sys:DvProfile|null,video:DvMuxVideoStream,audio:readonly DvMuxAudioStream[],startTime=0){
  if(1+audio.length>5)throw new DvMuxError(`Invalid number of streams ${1+audio.length}, the muxer supports at most 1 video channel and 4 audio channels.`);
  if(video.codec!=='dvvideo')throw new DvMuxError('Invalid codec for video stream, only DVVIDEO is supported.');
  audio.forEach((stream,index)=>{
   const i=index+1;
   if(index>1)throw new DvMuxError('More than two audio streams found, at most 2 are accepted.');
   if(stream.codec!=='pcm_s16le')throw new DvMuxError(`Invalid codec for stream ${i}, only PCM_S16LE is supported\n.`);
   if(stream.channels!==2)throw new DvMuxError(`Invalid number of audio channels ${stream.channels} for stream ${i}, only 2 channels are supported\n.`);
   if(![48000,44100,32000].includes(stream.sampleRate))throw new DvMuxError(`Invalid audio sample rate ${stream.sampleRate} for stream ${i}, only 32000, 44100, and 48000 are supported.`);
  });
  if(!sys)throw new DvMuxError('Could not find a valid video profile');
  if((sys.timeBase.den!==25&&sys.timeBase.den!==50)||sys.timeBase.num!==1){
   for(let i=0;i<2;i++)if(audio[i]&&audio[i]!.sampleRate!==48000)throw new DvMuxError(`Invalid sample rate ${audio[i]!.sampleRate} for audio stream #${i} for this video profile, must be 48000.`);
  }
  if(audio.length>1&&sys.nDifchan<2)throw new DvMuxError(`Invalid number of channels ${audio.length}, only 1 stereo pairs is allowed in 50Mps mode.`);
  this.sys=sys;this.audio=audio;this.startTime=startTime;
  this.fifos=audio.map(()=>new ByteFifo());
  this.frame=new Uint8Array(sys.frameSize);
 }
 /** Frames written so far. */
 get frameCount():number{return this.frames;}
 /**
  * dv_assemble_frame for a packet of the video stream (stream -1) or of audio stream `stream`: the frame to write, or null
  * while it still lacks video or audio. Throws Native's sync and size errors.
  */
 write(stream:number,data:Uint8Array):Uint8Array|null{
  const sys=this.sys;
  if(stream<0){
   if(this.hasVideo)throw new DvMuxError(`Can't process DV frame #${this.frames}. Insufficient audio data or severe sync problem.`);
   if(data.length!==sys.frameSize)throw new DvMuxError(`Unexpected frame size, ${data.length} != ${sys.frameSize}`);
   this.frame.set(data);
   this.hasVideo=true;
  }else{
   const fifo=this.fifos[stream]!;
   if(AUDIO_FIFO_BYTES-fifo.length<data.length)throw new DvMuxError(`Can't process DV frame #${this.frames}. Insufficient video data or severe sync problem.`);
   fifo.write(data);
   const required=4*dvAudioFrameSize(sys,this.frames,this.audio[stream]!.sampleRate);
   this.hasAudio|=(required<=fifo.length?1:0)<<stream;
  }
  if(this.hasVideo&&this.hasAudio+1===1<<this.audio.length){
   this.injectMetadata();
   this.hasAudio=0;
   for(let i=0;i<this.audio.length;i++){
    this.injectAudio(i);
    const required=4*dvAudioFrameSize(sys,this.frames,this.audio[i]!.sampleRate);
    this.fifos[i]!.drain(required);
    this.hasAudio|=(required<=this.fifos[i]!.length?1:0)<<i;
   }
   this.hasVideo=false;
   this.frames++;
   return this.frame.slice();
  }
  return null;
 }
 /** dvenc.c's dv_write_pack (the muxer's packs). */
 private writePack(packId:number,buf:Uint8Array,at:number,channel:number,seq:number):void{
  const sys=this.sys;
  buf[at]=packId;
  switch(packId){
  case DV_TIMECODE:{
   const timecode=(dvSmpteTimecode(sys.ltcDivisor,this.frames)|1<<23|1<<15|1<<7|1<<6)>>>0;
   buf[at+1]=timecode>>>24;buf[at+2]=(timecode>>>16)&0xff;buf[at+3]=(timecode>>>8)&0xff;buf[at+4]=timecode&0xff;
   break;
  }
  case DV_AUDIO_SOURCE:{
   const rate=this.audio[channel]!.sampleRate,audioType=rate===44100?1:rate===32000?2:0;
   buf[at+1]=(1<<7)|(1<<6)|(dvAudioFrameSize(sys,this.frames,rate)-sys.audioMinSamples[audioType]!);
   buf[at+2]=seq>=sys.difsegSize/2?1:0;
   buf[at+3]=(1<<7)|(1<<6)|(sys.dsf<<5)|(dvProfileIsHd(sys)?0x3:sys.videoStype?2:0);
   buf[at+4]=(1<<7)|(audioType<<3);
   break;
  }
  case DV_AUDIO_CONTROL:
   buf[at+1]=(1<<4)|(3<<2);
   buf[at+2]=(1<<7)|(1<<6)|(1<<3)|7;
   buf[at+3]=(1<<7)|(sys.pixelFormat==='yuv420p'?0x20:sys.ltcDivisor*4);
   buf[at+4]=(1<<7)|0x7f;
   break;
  case DV_AUDIO_RECDATE:case DV_VIDEO_RECDATE:{
   const tc=brokenDownTime(this.startTime+Math.floor(this.frames*sys.timeBase.num/sys.timeBase.den));
   buf[at+1]=0xff;
   buf[at+2]=(3<<6)|(Math.trunc(tc.day/10)<<4)|(tc.day%10);
   buf[at+3]=(Math.trunc(tc.month/10)<<4)|(tc.month%10);
   buf[at+4]=(Math.trunc((tc.year%100)/10)<<4)|(tc.year%10);
   break;
  }
  case DV_AUDIO_RECTIME:case DV_VIDEO_RECTIME:{
   const tc=brokenDownTime(this.startTime+Math.floor(this.frames*sys.timeBase.num/sys.timeBase.den));
   buf[at+1]=(3<<6)|0x3f;
   buf[at+2]=(1<<7)|(Math.trunc(tc.second/10)<<4)|(tc.second%10);
   buf[at+3]=(1<<7)|(Math.trunc(tc.minute/10)<<4)|(tc.minute%10);
   buf[at+4]=(3<<6)|(Math.trunc(tc.hour/10)<<4)|(tc.hour%10);
   break;
  }
  default:
   buf[at+1]=buf[at+2]=buf[at+3]=buf[at+4]=0xff;
  }
 }
 /** dv_inject_audio: the AAUX packs and the shuffled samples of one stereo stream, byte-swapped to big-endian. */
 private injectAudio(channel:number):void{
  const sys=this.sys,frame=this.frame,fifo=this.fifos[channel]!;
  const size=4*dvAudioFrameSize(sys,this.frames,this.audio[channel]!.sampleRate);
  let ptr=channel*sys.difsegSize*150*80;
  for(let i=0;i<sys.difsegSize;i++){
   ptr+=6*80;
   for(let j=0;j<9;j++){
    this.writePack(DV_AAUX_PACKS_DIST[i]![j]!,frame,ptr+3,channel,i);
    for(let d=8;d<80;d+=2){
     const of=sys.audioShuffle[i]![j]!+((d-8)>>1)*sys.audioStride;
     if(of*2>=size)continue;
     frame[ptr+d]=fifo.peek(of*2+1);
     frame[ptr+d+1]=fifo.peek(of*2);
    }
    ptr+=16*80;
   }
  }
 }
 /** dv_inject_metadata: the subcode timecode and recording date/time packs and the VAUX recording date/time. */
 private injectMetadata():void{
  const sys=this.sys,frame=this.frame,segment=sys.frameSize/(sys.difsegSize*sys.nDifchan);
  for(let buf=0,seq=0;buf<sys.frameSize;buf+=150*80,seq++){
   for(let j=80;j<80*3;j+=80){
    for(let k=6;k<6*8;k+=8)this.writePack(DV_TIMECODE,frame,buf+j+k,0,seq);
    if(Math.trunc(buf/segment)%sys.difsegSize>5){
     this.writePack(DV_VIDEO_RECDATE,frame,buf+j+14,0,seq);
     this.writePack(DV_VIDEO_RECTIME,frame,buf+j+22,0,seq);
     this.writePack(DV_VIDEO_RECDATE,frame,buf+j+38,0,seq);
     this.writePack(DV_VIDEO_RECTIME,frame,buf+j+46,0,seq);
    }
   }
   for(let j=80*3+3;j<80*6;j+=80){
    this.writePack(DV_VIDEO_RECDATE,frame,buf+j+5*2,0,seq);
    this.writePack(DV_VIDEO_RECTIME,frame,buf+j+5*3,0,seq);
    this.writePack(DV_VIDEO_RECDATE,frame,buf+j+5*11,0,seq);
    this.writePack(DV_VIDEO_RECTIME,frame,buf+j+5*12,0,seq);
   }
  }
 }
}
