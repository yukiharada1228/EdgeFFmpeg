// SPDX-License-Identifier: LGPL-2.1-or-later
// The generic demuxing layer above mpegts.c, adapted from FFmpeg 9.0.2
// libavformat/demux.c at 946fcce07b6dcd0331c8cc609192aeff5e1924f8:
// update_wrap_reference/wrap_timestamp (33-bit wrap), probe_codec for the
// 0x04 MPEG audio request, parse_packet, compute_pkt_fields with
// update_initial_timestamps/durations and select_from_pts_buffer,
// avformat_find_stream_info (stop conditions, ff_rfps_add_frame/
// ff_rfps_calculate, the average frame rate rounding, extract_extradata),
// estimate_timings_from_pts and update_stream_timings. Copyright (c) 2000-2002
// Fabrice Bellard. See ../NOTICE-MPEGTS.
import type {ReadHandle} from '@edge-ffmpeg/core';
import {rescaleQRounding,rescaleRounding,AV_ROUND_DOWN,AV_ROUND_NEAR_INF,AV_ROUND_PASS_MINMAX} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {probeAc3Buffer,probeDtsBuffer} from '@edge-ffmpeg/containers';
/** AVPROBE_SCORE_STREAM_RETRY (AVPROBE_SCORE_MAX / 4 - 1). */
const AVPROBE_SCORE_STREAM_RETRY=24;
import {MpegTsDemuxer,MpegTsError,NOPTS_VALUE} from './mpegts-input-ts.js';
import type {TsRawPacket,TsStream} from './mpegts-input-ts.js';
import {H264Parser,MpegAudioParser,ParserState,decodeMpaHeader,extractH264Extradata,reduce} from './mpegts-input-parse.js';
import type {AudioContext,H264Sps} from './mpegts-input-parse.js';
const NOPTS=NOPTS_VALUE,INT64_MAX=(1n<<63n)-1n,INT64_MIN=-(1n<<63n),RELATIVE_TS_BASE=INT64_MAX-(1n<<48n),WRAP_BITS=33n,TB:Rational={num:1n,den:90000n},US:Rational={num:1n,den:1000000n},MAX_REORDER_DELAY=16;
const isRelative=(ts:bigint)=>ts>RELATIVE_TS_BASE-(1n<<48n);
const unsupported=(message:string):never=>{throw new MpegTsError('unsupported',message);};
export type TsPacketCodec='h264'|'mp3'|'mp2'|'mp1';
/** One demuxed (parsed) packet as av_read_frame returns it. */
export interface TsPacket {readonly streamIndex:number;readonly data:Uint8Array;pts:bigint;dts:bigint;duration:bigint;flags:number;readonly pos:number;readonly streamId:number|null}
interface FindInfo {lastDts:bigint;durationCount:number;rfpsDurationSum:bigint;durationGcd:bigint;errors:Float64Array|null;codecInfoDuration:bigint;codecInfoDurationFields:bigint;frameDelayEvidence:boolean;lastDuration:bigint}
interface StreamState {
 readonly ts:TsStream;readonly index:number;
 startTime:bigint;duration:bigint;firstDts:bigint;curDts:bigint;wrapReference:bigint;wrapBehavior:0|1|-1;
 lastIpPts:bigint;lastIpDuration:bigint;ptsBuffer:bigint[];reorderError:bigint[];reorderErrorCount:number[];lastDtsForOrderCheck:bigint;dtsOrdered:number;dtsMisordered:number;updateInitialDurationsDone:boolean;
 hasBFrames:number;parser:ParserState|null;h264:H264Parser|null;audio:AudioContext|null;parseSide:number|null;
 codecInfoFrames:number;decoderOpened:boolean;decoded:boolean;extradata:Uint8Array|null;framerate:{num:number;den:number};
 rFrameRate:Rational;avgFrameRate:Rational;info:FindInfo|null;requestProbe:number;probeData:Uint8Array;probePackets:number;
 sps:H264Sps|null;fieldOrder:number;width:number;height:number;codedWidth:number;codedHeight:number;frameSize:number;
 /** The content probe ended without a decision for an unmapped or private stream type whose payload dts_probe or ac3_eac3_probe claims. */unprobed:boolean
}
export interface TsStreamInfo {
 readonly index:number;readonly pid:number;readonly streamType:number;readonly codec:TsStream['codec'];readonly codecType:TsStream['codecType'];readonly language:string|null;
 /** null for streams outside the decoded/parsed scope (recorded but not analyzed). */
 readonly supported:boolean;
 /** Native would identify this stream as DTS or AC-3/E-AC-3 by its demuxer content probes (dts_probe/ac3_eac3_probe claim the payload): not implemented. */
 readonly unprobed?:boolean;
 readonly startTime:bigint|null;readonly duration:bigint|null;readonly timeBase:Rational;
 readonly video?:{readonly width:number;readonly height:number;readonly codedWidth:number;readonly codedHeight:number;readonly hasBFrames:number;readonly rFrameRate:Rational;readonly avgFrameRate:Rational;readonly codecFrameRate:Rational;readonly extradata:Uint8Array|null;readonly sps:H264Sps;readonly fieldOrder:number;readonly profile:number;readonly level:number};
 readonly audio?:{readonly sampleRate:number;readonly channels:number;readonly bitRate:number;readonly frameSize:number;readonly codec:'mp1'|'mp2'|'mp3'};
}
export interface TsInputInfo {readonly streams:readonly TsStreamInfo[];readonly startTime:bigint|null;readonly duration:bigint|null;readonly bitRate:bigint|null;readonly size:bigint;readonly packetSize:number;readonly transportStreamId:number;readonly programNumber:number|null;readonly pmtPid:number|null;readonly pcrPid:number|null;readonly probeScore:number}
const stdRate=(i:number)=>{if(i<360)return (i+1)*1001;i-=360;if(i<30)return (i+31)*1001*12;i-=30;if(i<3)return [80,120,240][i]!*1001*12;return [24,30,60,12,15,48][i-3]!*1000*12;};
const STD_COUNT=399;
/** llrint with round-half-even (the default rounding mode). */
function llrint(value:number):number{const f=Math.floor(value),r=value-f;return r<0.5?f:r>0.5?f+1:f%2===0?f:f+1;}
const gcd=(a:bigint,b:bigint):bigint=>{if(a<0n)a=-a;if(b<0n)b=-b;while(b){[a,b]=[b,a%b];}return a;};
const q2d=(q:Rational)=>Number(q.num)/Number(q.den);
function rq(value:bigint,source:Rational,target:Rational,rnd=AV_ROUND_NEAR_INF):bigint{return rescaleQRounding(value,source,target,rnd);}
export interface TsInputOptions {readonly maxReadBytes:number;readonly signal:AbortSignal;readonly probeScore:number;readonly maxPackets?:number}
/**
 * One MPEG-TS input opened the way avformat_open_input + avformat_find_stream_info
 * leave it: stream parameters, start times and durations, and a packet reader
 * (av_read_frame) that starts again from the first byte, as the PTS duration
 * estimate leaves the input.
 */
export class MpegTsInput {
 private readonly demux:MpegTsDemuxer;private readonly states:StreamState[]=[];private parseQueue:TsPacket[]=[];private packetBuffer:TsPacket[]=[];private rawBuffer:TsRawPacket[]=[];private rawBufferSize=0;private inFindStreamInfo=false;private programWrapReference=NOPTS;private programWrapBehavior:0|1|-1=0;private packetCount=0;
 info!:TsInputInfo;
 private constructor(private readonly source:ReadHandle,private readonly options:TsInputOptions){this.demux=new MpegTsDemuxer(source,{maxReadBytes:options.maxReadBytes,signal:options.signal});}
 static async open(source:ReadHandle,options:TsInputOptions):Promise<MpegTsInput>{const input=new MpegTsInput(source,options);await input.demux.readHeader();input.createStates();await input.findStreamInfo();return input;}
 private createStates(){for(const ts of this.demux.streams)this.ensureState(ts);}
 private ensureState(ts:TsStream):StreamState{
  let state=this.states[ts.index];if(state)return state;
  state={ts,index:ts.index,startTime:NOPTS,duration:NOPTS,firstDts:NOPTS,curDts:RELATIVE_TS_BASE,wrapReference:NOPTS,wrapBehavior:0,lastIpPts:NOPTS,lastIpDuration:0n,ptsBuffer:new Array<bigint>(MAX_REORDER_DELAY+1).fill(NOPTS),reorderError:new Array<bigint>(MAX_REORDER_DELAY+1).fill(0n),reorderErrorCount:new Array<number>(MAX_REORDER_DELAY+1).fill(0),lastDtsForOrderCheck:NOPTS,dtsOrdered:0,dtsMisordered:0,updateInitialDurationsDone:false,hasBFrames:0,parser:null,h264:null,audio:null,parseSide:null,codecInfoFrames:0,decoderOpened:false,decoded:false,extradata:null,framerate:{num:0,den:1},rFrameRate:{num:0n,den:1n},avgFrameRate:{num:0n,den:1n},info:{lastDts:NOPTS,durationCount:0,rfpsDurationSum:0n,durationGcd:0n,errors:null,codecInfoDuration:0n,codecInfoDurationFields:0n,frameDelayEvidence:false,lastDuration:0n},requestProbe:ts.requestProbe,probeData:new Uint8Array(0),probePackets:2500,sps:null,fieldOrder:0,width:0,height:0,codedWidth:0,codedHeight:0,frameSize:0,unprobed:false};
  this.states[ts.index]=state;return state;
 }
 private parsed(state:StreamState):boolean{return state.ts.codec==='h264'||state.ts.codec==='mp3';}
 /** update_wrap_reference with one program: the first timestamp sets the reference of every stream. */
 private wrap(state:StreamState,packet:TsRawPacket):{dts:bigint;pts:bigint}{
  let ref=packet.dts;if(ref===NOPTS)ref=packet.pts;let first=false;
  if(state.wrapReference===NOPTS&&ref!==NOPTS){
   ref&=(1n<<WRAP_BITS)-1n;const sixty=60n*90000n,reference=ref-sixty,behavior:1|-1=(ref<(1n<<WRAP_BITS)-(1n<<(WRAP_BITS-3n))||ref<(1n<<WRAP_BITS)-sixty)?1:-1;
   let wrapReference=reference,wrapBehavior:0|1|-1=behavior;if(this.programWrapReference!==NOPTS){wrapReference=this.programWrapReference;wrapBehavior=this.programWrapBehavior;}
   if(this.programWrapReference!==wrapReference){for(const other of this.states){other.wrapReference=wrapReference;other.wrapBehavior=wrapBehavior;}this.programWrapReference=wrapReference;this.programWrapBehavior=wrapBehavior;}
   first=true;
  }
  const apply=(ts:bigint)=>{if(state.wrapBehavior!==0&&state.wrapReference!==NOPTS&&ts!==NOPTS){if(state.wrapBehavior===1&&ts<state.wrapReference)return ts+(1n<<WRAP_BITS);if(state.wrapBehavior===-1&&ts>=state.wrapReference)return ts-(1n<<WRAP_BITS);}return ts;};
  if(first&&state.wrapBehavior===-1){if(!isRelative(state.firstDts))state.firstDts=apply(state.firstDts);if(!isRelative(state.startTime))state.startTime=apply(state.startTime);if(!isRelative(state.curDts))state.curDts=apply(state.curDts);}
  return {dts:apply(packet.dts),pts:apply(packet.pts)};
 }
 /** ff_read_packet: the demuxer's packets after wrap correction and the 0x04 probe. */
 private async readRaw():Promise<TsRawPacket|null>{
  for(;;){
   const head=this.rawBuffer[0];
   if(head&&this.states[head.streamIndex]!.requestProbe<=0){this.rawBuffer.shift();this.rawBufferSize-=head.data.length;return head;}
   const packet=await this.demux.readPacket();
   if(!packet){
    if(!head)return null;
    for(const state of this.states)if(state.requestProbe>0)this.probe(state,null);
    continue;
   }
   if(++this.packetCount>(this.options.maxPackets??1<<22))throw new MpegTsError('resource-limit','MPEG-TS packet count exceeds the budget');
   for(const ts of this.demux.streams)this.ensureState(ts);
   const state=this.states[packet.streamIndex]!,stamps=this.wrap(state,packet),wrapped:TsRawPacket={...packet,dts:stamps.dts,pts:stamps.pts};
   // A PES start on an unmapped stream type sets request_probe = 1 (mpegts_push_data) after the stream state exists.
   if(state.requestProbe===0&&state.ts.codec==='unknown'&&state.ts.requestProbe>0)state.requestProbe=state.ts.requestProbe;
   if(state.requestProbe<=0&&!head)return wrapped;
   this.rawBuffer.push(wrapped);this.rawBufferSize+=wrapped.data.length;
   this.probe(state,wrapped);
  }
 }
 /**
  * probe_codec for a stream type 0x04/0x0f/0x06 request: MPEG audio is accepted once
  * mp3_read_probe would find seven consecutive frames (AVPROBE_SCORE_EXTENSION + 2);
  * unmapped/private payloads are probed with dts_probe and ac3_eac3_probe until the probe ends;
  * other contents would need the full set of demuxer probes and stay unanalyzed.
  */
 private probe(state:StreamState,packet:TsRawPacket|null){
  if(state.requestProbe<=0)return;
  state.probePackets--;
  if(packet){const next=new Uint8Array(state.probeData.length+packet.data.length);next.set(state.probeData);next.set(packet.data,state.probeData.length);state.probeData=next;}
  const end=this.rawBufferSize>=5000000||state.probePackets<=0||!packet;
  const size=state.probeData.length,previous=size-(packet?.data.length??0),log2=(v:number)=>v<=0?0:31-Math.clz32(v);
  if(!end&&log2(size)===log2(previous))return;
  const audio=state.ts.streamType===0x04||state.ts.streamType===0x06&&state.ts.codec==='bin_data';
  if(audio&&firstMpegAudioFrames(state.probeData)>=7){state.ts.codec='mp3';state.ts.codecType='audio';state.requestProbe=-1;state.probeData=new Uint8Array(0);return;}
  // dts_probe and ac3_eac3_probe on unmapped or private payloads: Native would identify and select a DTS or AC-3/E-AC-3
  // stream once one of them scores above AVPROBE_SCORE_STREAM_RETRY (any positive score when the probe ends). Such a
  // stream is flagged (refused by the CLI unless -map selects other streams); the other content probes (AAC, H.264, ...)
  // are not implemented, so any other content stays unanalyzed and unselected, as a stream Native leaves as codec 'none'.
  const unknown=state.ts.codec==='unknown'||state.ts.codec==='bin_data';
  const identified=unknown&&state.probeData.length?Math.max(probeDtsBuffer(state.probeData),probeAc3Buffer(state.probeData).score):0;
  if(identified>(end?0:AVPROBE_SCORE_STREAM_RETRY))state.unprobed=true;
  else if(!end&&(audio||unknown))return;
  // 0x04 keeps AV_CODEC_ID_MP3 when no probe wins. Other contents stay unanalyzed and must not be selected; their packets
  // pass through in order, as the FIFO probe buffer keeps them.
  state.requestProbe=-1;state.probeData=new Uint8Array(0);
 }
 private createParser(state:StreamState){
  if(state.ts.codec==='h264'){state.h264=new H264Parser();state.parser=new ParserState(state.h264);}
  else if(state.ts.codec==='mp3'){state.audio??={codec:'mp3',sampleRate:0,channels:0,bitRate:0};state.parser=new ParserState(new MpegAudioParser(state.audio));}
 }
 /** read_frame_internal */
 private async readFrameInternal():Promise<TsPacket|null>{
  while(!this.parseQueue.length){
   const raw=await this.readRaw();
   if(!raw){for(const state of this.states)if(state.parser)this.parsePacket(state,null);break;}
   const state=this.states[raw.streamIndex]!;
   if(!this.parsed(state)){if(this.inFindStreamInfo||!state.ts.discard)this.parseQueue.push({streamIndex:raw.streamIndex,data:raw.data,pts:raw.pts,dts:raw.dts,duration:0n,flags:raw.flags,pos:Number(raw.pos),streamId:raw.streamId});continue;}
   if(!state.parser)this.createParser(state);
   if(!state.ts.discard)this.parsePacket(state,raw);
  }
  return this.parseQueue.shift()??null;
 }
 /** parse_packet */
 private parsePacket(state:StreamState,raw:TsRawPacket|null){
  const parser=state.parser!,flush=raw===null;let data=raw?raw.data:new Uint8Array(0),size=data.length,gotOutput=flush,pts=raw?raw.pts:NOPTS,dts=raw?raw.dts:NOPTS,pos=raw?Number(raw.pos):-1;const sideData=raw?raw.streamId:null,rawFlags=raw?raw.flags:0;
  while(size>0||flush&&gotOutput){
   const nextPts=pts,nextDts=dts,result=parser.parse2(data.subarray(0,size),pts,dts,pos);
   pts=dts=NOPTS;pos=-1;data=data.subarray(result.consumed);size-=result.consumed;gotOutput=!!result.out;
   if(sideData!==null&&state.parseSide===null)state.parseSide=sideData;
   if(!result.out)continue;
   this.copyParserContext(state);
   const out:TsPacket={streamIndex:state.index,data:result.out,pts:parser.pts,dts:parser.dts,duration:0n,flags:rawFlags&6,pos:parser.pos,streamId:state.parseSide};state.parseSide=null;
   if(state.audio&&state.audio.sampleRate>0&&parser.duration>0)out.duration=rescaleQRounding(BigInt(parser.duration),{num:1n,den:BigInt(state.audio.sampleRate)},TB,AV_ROUND_DOWN);
   if(parser.keyFrame===1||parser.keyFrame===-1&&parser.pictType==='I')out.flags|=1;
   if(parser.keyFrame===-1&&parser.pictType==='none'&&rawFlags&1)out.flags|=1;
   this.computePktFields(state,parser,out,nextDts,nextPts);
   this.parseQueue.push(out);
  }
  if(flush)state.parser=null;
 }
 /** av_parser_parse2 FILL() for video and the parser-written codec fields. */
 private copyParserContext(state:StreamState){
  const p=state.parser!;
  if(state.h264){if(p.fieldOrder>0&&state.fieldOrder<=0)state.fieldOrder=p.fieldOrder;if(p.codedWidth>0&&state.codedWidth<=0)state.codedWidth=p.codedWidth;if(p.codedHeight>0&&state.codedHeight<=0)state.codedHeight=p.codedHeight;if(p.width>0&&state.width<=0)state.width=p.width;if(p.height>0&&state.height<=0)state.height=p.height;if(state.h264.framerate.num)state.framerate=state.h264.framerate;if(state.h264.activeSps)state.sps??=state.h264.activeSps;}
 }
 private hasDecodeDelayBeenGuessed(state:StreamState):boolean{
  if(state.ts.codec!=='h264')return true;if(!this.inFindStreamInfo)return true;
  if(state.hasBFrames&&state.decoderOpened&&state.sps?.bitstreamRestriction&&state.sps.numReorderFrames===state.hasBFrames)return true;
  return false;
 }
 private selectFromPtsBuffer(state:StreamState,buffer:bigint[],dts:bigint):bigint{
  if(state.ts.codec==='h264'){
   const delay=state.hasBFrames;
   if(dts===NOPTS){let best=INT64_MAX;for(let i=0;i<delay;i++)if(state.reorderErrorCount[i]){const score=state.reorderError[i]!/BigInt(state.reorderErrorCount[i]!);if(score<best){best=score;dts=buffer[i]!;}}}
   else for(let i=0;i<delay;i++)if(buffer[i]!==NOPTS){const a=buffer[i]!,diff=a<dts?dts-a:a-dts;let total=diff>INT64_MAX-state.reorderError[i]!?INT64_MAX:diff+state.reorderError[i]!;state.reorderError[i]=total;state.reorderErrorCount[i]!++;if(state.reorderErrorCount[i]!>250){total>>=1n;state.reorderError[i]=total;state.reorderErrorCount[i]=state.reorderErrorCount[i]!>>1;}}
  }
  if(dts===NOPTS)dts=buffer[0]!;
  return dts;
 }
 private queued(state:StreamState):TsPacket[]{return [...this.packetBuffer,...this.parseQueue].filter(packet=>packet.streamIndex===state.index);}
 private updateDtsFromPts(state:StreamState,packets:TsPacket[]){
  const delay=state.hasBFrames,buffer=new Array<bigint>(MAX_REORDER_DELAY+1).fill(NOPTS);
  for(const packet of packets)if(packet.pts!==NOPTS&&delay<=MAX_REORDER_DELAY){buffer[0]=packet.pts;for(let i=0;i<delay&&buffer[i]!>buffer[i+1]!;i++)[buffer[i],buffer[i+1]]=[buffer[i+1]!,buffer[i]!];packet.dts=this.selectFromPtsBuffer(state,buffer,packet.dts);}
 }
 private updateInitialTimestamps(state:StreamState,dts:bigint,pts:bigint,packet:TsPacket){
  if(state.firstDts!==NOPTS||dts===NOPTS||state.curDts===NOPTS||state.curDts<-2147483648n+RELATIVE_TS_BASE||dts< -2147483648n+(state.curDts-RELATIVE_TS_BASE)||isRelative(dts))return;
  state.firstDts=dts-(state.curDts-RELATIVE_TS_BASE);state.curDts=dts;const shift=state.firstDts-RELATIVE_TS_BASE;
  if(isRelative(pts))pts+=shift;
  const queue=this.queued(state);
  for(const queued of queue){if(isRelative(queued.pts))queued.pts+=shift;if(isRelative(queued.dts))queued.dts+=shift;if(state.startTime===NOPTS&&queued.pts!==NOPTS)state.startTime=queued.pts;}
  if(this.hasDecodeDelayBeenGuessed(state))this.updateDtsFromPts(state,queue);
  if(state.startTime===NOPTS&&(state.ts.codecType==='audio'||!(packet.flags&4)))state.startTime=pts;
 }
 private updateInitialDurations(state:StreamState,duration:bigint){
  const queue=this.queued(state),start=0;let curDts=RELATIVE_TS_BASE;
  if(state.firstDts!==NOPTS){
   if(state.updateInitialDurationsDone)return;state.updateInitialDurationsDone=true;curDts=state.firstDts;
   let index=0;for(;index<queue.length;index++){const p=queue[index]!;if(p.pts!==p.dts||p.dts!==NOPTS||p.duration)break;curDts-=duration;}
   if(index>=queue.length||queue[index]!.dts!==state.firstDts)return;
   state.firstDts=curDts;
  }else if(state.curDts!==RELATIVE_TS_BASE)return;
  let index=start;
  for(;index<queue.length;index++){const p=queue[index]!;if((p.pts===p.dts||p.pts===NOPTS)&&(p.dts===NOPTS||p.dts===state.firstDts||p.dts===RELATIVE_TS_BASE)&&!p.duration){p.dts=curDts;if(!state.hasBFrames)p.pts=curDts;p.duration=duration;}else break;curDts=p.dts+p.duration;}
  if(index>=queue.length)state.curDts=curDts;
 }
 /** compute_frame_duration for the TS codecs. */
 private frameDuration(state:StreamState,parser:ParserState|null,size:number):{num:bigint;den:bigint}|null{
  if(state.ts.codec==='h264'){
   const codec=state.framerate;
   if(state.rFrameRate.num&&(!parser||!codec.num))return {num:state.rFrameRate.den,den:state.rFrameRate.num};
   // time_base 1/90000 is finer than 1/1000; the codec frame rate branch (ticks_per_frame 2 for H.264).
   if(BigInt(codec.den)*1000n>BigInt(codec.num)){let r=reduce(codec.den,codec.num*2,2147483647);if(parser&&parser.repeatPict)r=reduce(r.num*(1+parser.repeatPict),r.den,2147483647);if(!parser)return null;return r.num&&r.den?{num:BigInt(r.num),den:BigInt(r.den)}:null;}
   return null;
  }
  if(state.audio){
   // av_get_audio_frame_duration: MP1 384, MP2 1152, MP3 576/1152 by sample rate.
   const rate=state.audio.sampleRate;if(rate<=0)return null;const frame=state.audio.codec==='mp1'?384:state.audio.codec==='mp2'?1152:rate<=24000?576:1152;void size;return {num:BigInt(frame),den:BigInt(rate)};
  }
  return null;
 }
 /** compute_pkt_fields */
 private computePktFields(state:StreamState,parser:ParserState,packet:TsPacket,nextDts:bigint,nextPts:bigint){
  const oneInOneOut=state.ts.codec!=='h264',video=state.ts.codecType==='video';
  if(video&&packet.dts!==NOPTS){
   if(packet.dts===packet.pts&&state.lastDtsForOrderCheck!==NOPTS){if(state.lastDtsForOrderCheck<=packet.dts)state.dtsOrdered++;else state.dtsMisordered++;if(state.dtsOrdered+state.dtsMisordered>250){state.dtsOrdered>>=1;state.dtsMisordered>>=1;}}
   state.lastDtsForOrderCheck=packet.dts;if(state.dtsOrdered<8*state.dtsMisordered&&packet.dts===packet.pts)packet.dts=NOPTS;
  }
  if(parser.pictType==='B'&&!state.hasBFrames)state.hasBFrames=1;
  const delay=state.hasBFrames;let presentationDelayed=!!delay&&parser.pictType!=='B';
  if(packet.pts!==NOPTS&&packet.dts!==NOPTS&&packet.dts>INT64_MIN+(1n<<WRAP_BITS)&&packet.dts-(1n<<(WRAP_BITS-1n))>packet.pts){if(isRelative(state.curDts)||packet.dts-(1n<<(WRAP_BITS-1n))>state.curDts)packet.dts-=1n<<WRAP_BITS;else packet.pts+=1n<<WRAP_BITS;}
  if(delay===1&&packet.dts===packet.pts&&packet.dts!==NOPTS&&presentationDelayed)packet.dts=NOPTS;
  let duration:{num:bigint;den:bigint}={num:packet.duration,den:90000n};
  if(packet.duration<=0n){const frame=this.frameDuration(state,parser,packet.data.length);if(frame&&frame.num&&frame.den){duration=frame;packet.duration=rescaleRounding(1n,frame.num*90000n,frame.den,AV_ROUND_DOWN);}}
  if(packet.duration>0n&&(this.packetBuffer.length||this.parseQueue.length))this.updateInitialDurations(state,packet.duration);
  if(packet.dts!==NOPTS&&packet.pts!==NOPTS&&packet.pts>packet.dts)presentationDelayed=true;
  if((delay===0||delay===1)&&oneInOneOut){
   if(presentationDelayed){
    if(packet.dts===NOPTS)packet.dts=state.lastIpPts;
    this.updateInitialTimestamps(state,packet.dts,packet.pts,packet);if(packet.dts===NOPTS)packet.dts=state.curDts;
    if(state.lastIpDuration===0n&&packet.duration<=2147483647n)state.lastIpDuration=packet.duration;
    if(packet.dts!==NOPTS)state.curDts=packet.dts+state.lastIpDuration;
    if(packet.dts!==NOPTS&&packet.pts===NOPTS&&state.lastIpDuration>0n&&BigInt.asUintN(64,state.curDts-nextDts+1n)<=2n&&nextDts!==nextPts&&nextPts!==NOPTS)packet.pts=nextDts;
    if(packet.duration<=2147483647n)state.lastIpDuration=packet.duration;state.lastIpPts=packet.pts;
   }else if(packet.pts!==NOPTS||packet.dts!==NOPTS||packet.duration>0n){
    if(packet.pts===NOPTS)packet.pts=packet.dts;
    this.updateInitialTimestamps(state,packet.pts,packet.pts,packet);if(packet.pts===NOPTS)packet.pts=state.curDts;packet.dts=packet.pts;
    if(packet.pts!==NOPTS&&duration.num>=0n)state.curDts=addStable(packet.pts,duration);
   }
  }
  if(packet.pts!==NOPTS&&delay<=MAX_REORDER_DELAY){const buffer=state.ptsBuffer;buffer[0]=packet.pts;for(let i=0;i<delay&&buffer[i]!>buffer[i+1]!;i++)[buffer[i],buffer[i+1]]=[buffer[i+1]!,buffer[i]!];if(this.hasDecodeDelayBeenGuessed(state))packet.dts=this.selectFromPtsBuffer(state,buffer,packet.dts);}
  if(!oneInOneOut)this.updateInitialTimestamps(state,packet.dts,packet.pts,packet);
  if(packet.dts>state.curDts)state.curDts=packet.dts;
 }
 /** has_codec_parameters for the analyzed streams; unanalyzed streams are assumed to be complete. */
 private hasCodecParameters(state:StreamState):boolean{
  if(!this.parsed(state))return true;
  if(state.audio)return state.decoded&&state.audio.sampleRate>0&&state.audio.channels>0;
  return state.width>0&&state.decoded;
 }
 /** try_decode_frame's effect on the stream: the decoder reads the active SPS. */
 private tryDecode(state:StreamState,packet:TsPacket){
  state.decoderOpened=true;
  if(state.h264){const sps=state.h264.activeSps;if(sps&&hasSlice(packet.data)){state.decoded=true;if(sps.bitstreamRestriction&&state.hasBFrames<sps.numReorderFrames)state.hasBFrames=sps.numReorderFrames;}}
  else if(state.audio&&state.audio.sampleRate>0){
   if(!state.decoded){const header=packet.data.length>=4?decodeMpaHeader(((packet.data[0]!<<24)|(packet.data[1]!<<16)|(packet.data[2]!<<8)|packet.data[3]!)>>>0):null;if(header){state.decoded=true;state.frameSize=header.samples;}}
  }
 }
 private rfpsAddFrame(state:StreamState,ts:bigint){
  const info=state.info!,last=info.lastDts;
  if(ts!==NOPTS&&last!==NOPTS&&ts>last&&ts-last<INT64_MAX){
   const seconds=Number(isRelative(ts)?ts-RELATIVE_TS_BASE:ts)*q2d(TB),duration=ts-last;
   info.errors??=new Float64Array(4*STD_COUNT);const e=info.errors;
   for(let i=0;i<STD_COUNT;i++)if(e[STD_COUNT+i]!<1e10){const sdts=seconds*stdRate(i)/(1001*12);for(let j=0;j<2;j++){const ticks=llrint(sdts+j*0.5),error=sdts-ticks+j*0.5;e[j*2*STD_COUNT+i]=e[j*2*STD_COUNT+i]!+error;e[(j*2+1)*STD_COUNT+i]=e[(j*2+1)*STD_COUNT+i]!+error*error;}}
   if(info.rfpsDurationSum<=INT64_MAX-duration){info.durationCount++;info.rfpsDurationSum+=duration;}
   if(info.durationCount%10===0){const n=info.durationCount;for(let i=0;i<STD_COUNT;i++)if(e[STD_COUNT+i]!<1e10){const a0=e[i]!/n,error0=e[STD_COUNT+i]!/n-a0*a0,a1=e[2*STD_COUNT+i]!/n,error1=e[3*STD_COUNT+i]!/n-a1*a1;if(error0>0.04&&error1>0.04){e[STD_COUNT+i]=2e10;e[3*STD_COUNT+i]=2e10;}}}
   if(info.durationCount>3&&isRelative(ts)===isRelative(last))info.durationGcd=gcd(info.durationGcd,duration);
  }
  if(ts!==NOPTS)info.lastDts=ts;
 }
 private rfpsCalculate(state:StreamState){
  const info=state.info!;
  if(state.ts.codecType!=='video')return;
  // tb_unreliable() is true for H.264.
  const floor=90000n/(500n*1n)>1n?90000n/500n:1n;
  if(info.durationCount>15&&info.durationGcd>floor&&!state.rFrameRate.num&&info.durationGcd<INT64_MAX)state.rFrameRate=reduceQ(90000n,info.durationGcd);
  if(info.durationCount>1&&!state.rFrameRate.num){
   let num=0,best=0.01;const ref=state.rFrameRate.num?state.rFrameRate:{num:90000n,den:1n},e=info.errors!;
   for(let j=0;j<STD_COUNT;j++){
    if(info.codecInfoDuration&&Number(info.codecInfoDuration)*q2d(TB)<(1001*11.5)/stdRate(j))continue;
    if(!info.codecInfoDuration&&stdRate(j)<1001*12)continue;
    if(q2d(TB)*Number(info.rfpsDurationSum)/info.durationCount<(1001*12.0*0.8)/stdRate(j))continue;
    for(let k=0;k<2;k++){const n=info.durationCount,a=e[k*2*STD_COUNT+j]!/n,error=e[(k*2+1)*STD_COUNT+j]!/n-a*a;if(error<best&&best>0.000000001){best=error;num=stdRate(j);}}
   }
   if(num&&(!ref.num||num/(12*1001)<1.01*q2d(ref)))state.rFrameRate=reduceQ(BigInt(num),12n*1001n);
  }
  if(!state.avgFrameRate.num&&state.rFrameRate.num&&info.rfpsDurationSum&&info.codecInfoDuration<=0n&&info.durationCount>2&&Math.abs(1.0/(q2d(state.rFrameRate)*q2d(TB))-Number(info.rfpsDurationSum)/info.durationCount)<=1.0)state.avgFrameRate=state.rFrameRate;
  info.errors=null;info.lastDts=NOPTS;info.durationCount=0;info.rfpsDurationSum=0n;
 }
 /** avformat_find_stream_info */
 private async findStreamInfo(){
  this.inFindStreamInfo=true;let readSize=0,eof=false;const probeSize=5000000;
  for(;;){
   this.options.signal.throwIfAborted();
   let complete=true;
   for(const state of this.states){
    if(!this.hasCodecParameters(state)){complete=false;break;}
    if(!this.parsed(state))continue;
    const count=state.info!.durationCount;
    if(state.ts.codecType==='video'&&!(state.rFrameRate.num&&state.avgFrameRate.num)&&count<20){complete=false;break;}
    if(state.info!.frameDelayEvidence&&count<2&&state.hasBFrames===0){complete=false;break;}
    if(state.h264&&!state.extradata){complete=false;break;}
    if(state.firstDts===NOPTS&&state.codecInfoFrames<50){complete=false;break;}
   }
   const analyzedAll=complete;
   if(complete&&!this.demux.noHeader)break;
   if(readSize>=probeSize)break;
   const packet=await this.readFrameInternal();
   if(!packet){eof=true;break;}
   this.packetBuffer.push(packet);
   for(const ts of this.demux.streams)this.ensureState(ts);
   const state=this.states[packet.streamIndex]!;readSize+=packet.data.length;
   if(!this.parsed(state)){state.codecInfoFrames++;continue;}
   const info=state.info!;
   if(state.codecInfoFrames>1){
    let t=rq(info.codecInfoDuration,TB,US);
    if(state.avgFrameRate.num>0n)t=maxBig(t,rq(BigInt(state.codecInfoFrames),{num:state.avgFrameRate.den,den:state.avgFrameRate.num},US));
    if(t>=(analyzedAll?5000000n:7000000n))break;
    if(packet.duration>0n&&packet.duration<INT64_MAX-info.codecInfoDuration){info.codecInfoDuration+=packet.duration;info.codecInfoDurationFields+=state.h264?BigInt(state.parser?.repeatPict??1)+1n:2n;}
   }
   if(state.ts.codecType==='video'){this.rfpsAddFrame(state,packet.dts);if(packet.dts!==packet.pts&&packet.dts!==NOPTS&&packet.pts!==NOPTS)info.frameDelayEvidence=true;}
   if(state.h264&&!state.extradata)state.extradata=extractH264Extradata(packet.data);
   this.tryDecode(state,packet);
   state.codecInfoFrames++;
  }
  void eof;
  for(const state of this.states){
   if(!this.parsed(state))continue;
   this.rfpsCalculate(state);
   if(state.ts.codecType==='video'){
    const info=state.info!;
    if(info.codecInfoDurationFields&&!state.avgFrameRate.num&&info.codecInfoDuration){
     let avg=reduceQ(info.codecInfoDurationFields*90000n,info.codecInfoDuration*2n,60000n),bestFps=0,bestError=0.01;const codec=state.framerate;
     for(let j=0;j<STD_COUNT;j++){const std=stdRate(j)/(12*1001);let error=Math.abs(q2d(avg)/std-1);if(error<bestError){bestError=error;bestFps=stdRate(j);}if(codec.num>0&&codec.den>0){error=Math.abs(codec.num/codec.den/std-1);if(error<bestError){bestError=error;bestFps=stdRate(j);}}}
     if(bestFps)avg=reduceQ(BigInt(bestFps),12n*1001n);state.avgFrameRate=avg;
    }
    if(!state.rFrameRate.num){const fr=state.framerate.num?reduceQ(BigInt(state.framerate.num)*2n,BigInt(state.framerate.den)):{num:0n,den:1n};if(fr.num&&fr.den&&fr.num<=90000n*fr.den)state.rFrameRate=fr;else state.rFrameRate={num:90000n,den:1n};}
   }
   if(!this.hasCodecParameters(state))unsupported(`Could not find codec parameters for MPEG-TS stream ${state.index}`);
  }
  this.inFindStreamInfo=false;
  await this.estimateTimings();
  for(const state of this.states)state.info=null;
  this.buildInfo();
 }
 /** estimate_timings_from_pts + update_stream_timings */
 private async estimateTimings(){
  this.packetBuffer=[];this.parseQueue=[];this.rawBuffer=[];this.rawBufferSize=0;
  for(const state of this.states)state.parser=null;
  this.demux.setSkipChanges(true);
  const size=this.demux.size;let retry=0,found=false,isEnd:boolean,offset:bigint;
  const lastDuration=new Map<number,bigint>();
  do{
   isEnd=found;offset=size-(250000n<<BigInt(retry));if(offset<0n)offset=0n;
   this.demux.seek(offset);let readSize=0;
   for(;;){
    if(readSize>=250000*2**Math.max(retry-1,0))break;
    const packet=await this.readRaw();if(!packet)break;
    readSize+=packet.data.length;const state=this.states[packet.streamIndex]!;
    if(!this.parsed(state))continue;
    if(packet.pts!==NOPTS&&(state.startTime!==NOPTS||state.firstDts!==NOPTS)){
     let duration=0n;const frame=this.frameDuration(state,null,packet.data.length);if(frame)duration=rescaleRounding(1n,frame.num*90000n,frame.den,AV_ROUND_DOWN);
     let end=packet.pts+duration;found=true;end-=state.startTime!==NOPTS?state.startTime:state.firstDts;
     if(end>0n){const last=lastDuration.get(state.index)??0n;if(state.duration===NOPTS||last<=0n||state.duration<end&&absBig(end-last)<60n*90000n)state.duration=end;lastDuration.set(state.index,end);}
    }
   }
   if(!isEnd){isEnd=true;for(const state of this.states)if(this.parsed(state)&&state.duration===NOPTS)isEnd=false;}
  }while(!isEnd&&offset&&++retry<=6);
  this.demux.setSkipChanges(false);
  // A stream without a PTS in the final window keeps no duration ("no PTS found at end of file").
  this.demux.seek(0n);
  for(const state of this.states){state.curDts=state.firstDts;state.lastIpPts=NOPTS;state.lastDtsForOrderCheck=NOPTS;state.ptsBuffer.fill(NOPTS);}
 }
 private buildInfo(){
  let start=INT64_MAX,startText=INT64_MAX,end=INT64_MIN,endText=INT64_MIN,duration=INT64_MIN,durationText=INT64_MIN;
  const streams:TsStreamInfo[]=[];
  for(const state of this.states){
   const text=state.ts.codecType==='subtitle'||state.ts.codecType==='data',analyzed=this.parsed(state);
   if(analyzed&&state.startTime!==NOPTS){
    const s1=rq(state.startTime,TB,US);if(text)startText=minBig(startText,s1);else start=minBig(start,s1);
    const e1=state.duration===NOPTS?NOPTS:rescaleQRounding(state.duration,TB,US,AV_ROUND_NEAR_INF|AV_ROUND_PASS_MINMAX);
    if(e1!==NOPTS){const e=e1+s1;if(text)endText=maxBig(endText,e);else end=maxBig(end,e);}
   }
   if(analyzed&&state.duration!==NOPTS){const d1=rq(state.duration,TB,US);if(text)durationText=maxBig(durationText,d1);else duration=maxBig(duration,d1);}
   const base={index:state.index,pid:state.ts.pid,streamType:state.ts.streamType,codec:state.ts.codec,codecType:state.ts.codecType,language:state.ts.language,supported:analyzed,...(state.unprobed?{unprobed:true}:{}),startTime:analyzed&&state.startTime!==NOPTS?state.startTime:null,duration:analyzed&&state.duration!==NOPTS?state.duration:null,timeBase:TB};
   if(analyzed&&state.h264)streams.push({...base,video:{width:state.width,height:state.height,codedWidth:state.codedWidth,codedHeight:state.codedHeight,hasBFrames:state.hasBFrames,rFrameRate:state.rFrameRate,avgFrameRate:state.avgFrameRate,codecFrameRate:{num:BigInt(state.framerate.num),den:BigInt(state.framerate.den)},extradata:state.extradata,sps:state.sps!,fieldOrder:state.fieldOrder,profile:state.h264.profile,level:state.h264.level}});
   else if(analyzed&&state.audio)streams.push({...base,codec:state.audio.codec,audio:{sampleRate:state.audio.sampleRate,channels:state.audio.channels,bitRate:state.audio.bitRate,frameSize:state.frameSize,codec:state.audio.codec}});
   else streams.push(base);
  }
  if(start===INT64_MAX||start>startText&&start-startText<1000000n)start=startText;
  if(end===INT64_MIN||end<endText&&endText-end<1000000n)end=endText;
  if(duration===INT64_MIN||duration<durationText&&durationText-duration<1000000n)duration=durationText;
  let formatStart:bigint|null=null,formatDuration:bigint|null=null,bitRate:bigint|null=null;
  if(start!==INT64_MAX){formatStart=start;if(end!==INT64_MIN&&end>=start)duration=maxBig(duration,end-start);}
  if(duration!==INT64_MIN&&duration>0n)formatDuration=duration;
  if(this.source.size>0n&&formatDuration!==null&&formatDuration>0n){const rate=Number(this.source.size)*8.0*1000000/Number(formatDuration);if(rate>=0&&rate<=9.223372036854776e18)bitRate=BigInt(Math.trunc(rate));}
  this.info=Object.freeze({streams:Object.freeze(streams),startTime:formatStart,duration:formatDuration,bitRate,size:this.source.size,packetSize:this.demux.rawPacketSize,transportStreamId:this.demux.transportStreamId,programNumber:this.demux.programNumber,pmtPid:this.demux.pmtPid,pcrPid:this.demux.pcrPid,probeScore:this.options.probeScore});
 }
 /**
  * av_read_frame from the start of the input with the streams outside `selected`
  * discarded (AVDISCARD_ALL), as the ffmpeg CLI leaves them.
  */
 async *packets(selected:ReadonlySet<number>):AsyncGenerator<TsPacket>{
  for(const state of this.states){state.ts.discard=!selected.has(state.index);state.parser=null;state.parseSide=null;}
  this.parseQueue=[];this.packetBuffer=[];
  for(;;){const packet=await this.readFrameInternal();if(!packet)return;if(!selected.has(packet.streamIndex))continue;yield packet;}
 }
}
function addStable(ts:bigint,inc:{num:bigint;den:bigint}):bigint{
 const m=inc.num*TB.den,d=inc.den*TB.num;
 if(m%d===0n&&ts<=INT64_MAX-m/d)return ts+m/d;
 if(m<d)return ts;
 const incTb={num:inc.num,den:inc.den},old=rq(ts,TB,incTb),oldTs=rq(old,incTb,TB);if(old===INT64_MAX||old===NOPTS||oldTs===NOPTS)return ts;
 const next=rq(old+1n,incTb,TB)+(ts-oldTs);return next>INT64_MAX?INT64_MAX:next<INT64_MIN?INT64_MIN:next;
}
const minBig=(a:bigint,b:bigint)=>a<b?a:b,maxBig=(a:bigint,b:bigint)=>a>b?a:b,absBig=(a:bigint)=>a<0n?-a:a;
function reduceQ(num:bigint,den:bigint,max=2147483647n):Rational{const r=reduce(Number(num),Number(den),Number(max));return {num:BigInt(r.num),den:BigInt(r.den)};}
function hasSlice(data:Uint8Array):boolean{for(let i=0;i+3<data.length;i++)if(data[i]===0&&data[i+1]===0&&data[i+2]===1){const type=data[i+3]!&31;if(type===1||type===5)return true;}return false;}
/** mp3_read_probe's first_frames: consecutive MPEG audio frames from the first non-zero byte. */
export function firstMpegAudioFrames(buf:Uint8Array):number{
 const end=buf.length-4;let at=0;while(at<end&&!buf[at])at++;let frames=0;
 while(at<end){
  const header=((buf[at]!<<24)|(buf[at+1]!<<16)|(buf[at+2]!<<8)|buf[at+3]!)>>>0,info=decodeMpaHeader(header);if(!info)break;
  const available=Math.min(info.frameSize,end-at);let emu=0;for(let b=at+4;b<at+available;b++){const next=((buf[b]!<<24)|(buf[b+1]!<<16)|(buf[b+2]!<<8)|(buf[b+3]??0))>>>0;if(((next&0xfffe0ccf)>>>0)===((header&0xfffe0ccf)>>>0))emu++;}
  if(emu>2)break;if(available<info.frameSize){frames++;break;}at+=info.frameSize;frames++;
 }
 return frames;
}
