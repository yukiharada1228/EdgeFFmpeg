// SPDX-License-Identifier: LGPL-2.1-or-later
// GIF input probing and stream parameters. The packet-analysis loop, the
// real-frame-rate estimate and the average-rate fallback are ported from
// pinned libavformat/demux.c (avformat_find_stream_info, ff_rfps_add_frame,
// ff_rfps_calculate, tb_unreliable, get_std_framerate) for the single GIF
// video stream; header fields come from gifdec.c / img2dec.c. See NOTICE-GIF.
import type {ReadHandle} from '@edge-ffmpeg/core';
import type {ExpressionNumericProfile,Rational} from '@edge-ffmpeg/avutil';
import {reduceBoundedRational,rescale} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {probeGifData,readGifHeader,openGifPackets,readGifRange} from '@edge-ffmpeg/containers';
import {isGifSignature} from '@edge-ffmpeg/avcodec';
/** Packets examined for a gif_pipe keyframe header (the find_stream_info max_ts_probe window). */
const GIF_PIPE_HEADER_PACKETS=50;
import type {GifDemuxedPacket} from '@edge-ffmpeg/containers';
export type GifInputFormat='gif'|'gif_pipe';
export interface GifDemuxerOptions {
 readonly format:GifInputFormat;
 /** gif demuxer AVOptions; min_delay and max_gif_delay are accepted but unused by the pinned demuxer. */
 readonly defaultDelay:number;readonly ignoreLoop:boolean;
 /** gif_pipe -framerate (img2dec default 25). */
 readonly frameRate:Rational;
 readonly numericProfile:ExpressionNumericProfile;
 readonly maxPacketBytes:number;readonly maxReadBytes:number;readonly signal?:AbortSignal;
}
export interface GifStreamInfo {
 readonly format:GifInputFormat;readonly width:number;readonly height:number;readonly timeBase:Rational;
 readonly rFrameRate:Rational;readonly avgFrameRate:Rational;
 /** null mirrors AV_NOPTS_VALUE (ffprobe "N/A"). */
 readonly startTime:bigint|null;readonly duration:bigint|null;readonly nbFrames:bigint|null;
 readonly sampleAspectRatio:Rational|null;readonly comment:string|null;readonly loopCount:number;readonly dataOffset:bigint;
 /** Format-level duration in microseconds and bit rate, as ffprobe reports them. */
 readonly formatDuration:bigint|null;readonly bitRate:bigint|null;
}
/** Demuxer packets including -ignore_loop 0 replay: each replay seeks to byte 0 with a fresh parser
 * (the parser is closed at the EOF flush) while cur_dts keeps accumulating. */
export function gifDemuxPackets(input:ReadHandle,options:GifDemuxerOptions,header:{readonly dataOffset:bigint;readonly loopCount:number}):AsyncIterable<GifDemuxedPacket>{
 const timeBase=options.format==='gif'?{num:1n,den:100n}:{num:options.frameRate.den,den:options.frameRate.num};
 const plays=options.format==='gif'&&!options.ignoreLoop&&header.loopCount!==0?header.loopCount<0?Infinity:header.loopCount:1;
 return {async *[Symbol.asyncIterator](){
  let offset=0n;
  for(let play=0;play<plays;play++){
   let last:GifDemuxedPacket|null=null;
   for await(const packet of openGifPackets(input,{format:options.format,dataOffset:play?0n:header.dataOffset,timeBase,maxPacketBytes:options.maxPacketBytes,...(options.signal?{signal:options.signal}:{})})){
    last=packet;yield {...packet,pts:packet.pts!+offset,dts:packet.dts!+offset};
   }
   if(!last)return;offset+=last.pts!+last.duration!;
  }
 }};
}
/** Automatic probing: gif_probe (AVPROBE_SCORE_MAX) on the zero-padded first bytes. */
export async function probeGifInput(input:ReadHandle,signal:AbortSignal):Promise<boolean>{
 signal.throwIfAborted();if(typeof input.size!=='bigint'||input.size<6n)return false;
 // A stalled provider read must still observe cancellation; a late rejection is consumed.
 const length=Number(input.size<10n?input.size:10n);
 const head=await new Promise<Uint8Array>((resolve,reject)=>{
  const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});
  void Promise.resolve().then(()=>{signal.throwIfAborted();return readGifRange(input,0n,length,signal);}).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});
  if(signal.aborted){signal.removeEventListener('abort',abort);abort();}
 });
 signal.throwIfAborted();return probeGifData(head,'gif')>0;
}
const MAX_STD_TIMEBASES=30*12+30+3+6;
function stdFrameRate(i:number):number{
 if(i<30*12)return (i+1)*1001;i-=30*12;
 if(i<30)return (i+31)*1001*12;i-=30;
 if(i<3)return [80,120,240][i]!*1001*12;i-=3;
 return [24,30,60,12,15,48][i]!*1000*12;
}
/** llrint under round-to-nearest-even. */
function llrint(value:number):number{const floor=Math.floor(value),fraction=value-floor;return fraction<0.5?floor:fraction>0.5?floor+1:floor%2===0?floor:floor+1;}
const gcd=(a:bigint,b:bigint)=>{a=a<0n?-a:a;b=b<0n?-b:b;while(b){[a,b]=[b,a%b];}return a;};
/** FFStreamInfo rfps state with the reference build's contraction: darwin-arm64
 * fuses error*error accumulation and the variance subtraction (fmadd/fmsub in demux.o). */
class RfpsState {
 lastDts:bigint|null=null;durationCount=0;rfpsDurationSum=0n;durationGcd=0n;
 readonly error=[[new Float64Array(MAX_STD_TIMEBASES),new Float64Array(MAX_STD_TIMEBASES)],[new Float64Array(MAX_STD_TIMEBASES),new Float64Array(MAX_STD_TIMEBASES)]] as const;
 private allocated=false;
 constructor(private readonly fused:boolean,private readonly timeBase:Rational){}
 private fma(a:number,b:number,c:number){return this.fused?fusedMultiplyAdd(a,b,c,53):a*b+c;}
 private fms(a:number,b:number,c:number){return this.fused?fusedMultiplyAdd(-a,b,c,53):c-a*b;}
 variance(k:number,j:number,n:number){const a=this.error[k]![0]![j]!/n;return this.fms(a,a,this.error[k]![1]![j]!/n);}
 add(ts:bigint){
  const last=this.lastDts;
  if(last!==null&&ts>last){
   const dts=Number(ts)*(Number(this.timeBase.num)/Number(this.timeBase.den)),duration=ts-last;this.allocated=true;
   for(let i=0;i<MAX_STD_TIMEBASES;i++){
    if(this.error[0][1][i]!<1e10){
     const framerate=stdFrameRate(i),sdts=dts*framerate/(1001*12);
     for(let j=0;j<2;j++){const ticks=llrint(sdts+j*0.5),error=j?sdts-ticks+0.5:sdts-ticks;this.error[j]![0]![i]!+=error;this.error[j]![1]![i]=this.fma(error,error,this.error[j]![1]![i]!);}
    }
   }
   if(this.rfpsDurationSum<=(1n<<63n)-1n-duration){this.durationCount++;this.rfpsDurationSum+=duration;}
   if(this.durationCount%10===0){const n=this.durationCount;for(let i=0;i<MAX_STD_TIMEBASES;i++)if(this.error[0][1][i]!<1e10){const error0=this.variance(0,i,n),error1=this.variance(1,i,n);if(error0>0.04&&error1>0.04){this.error[0][1][i]=2e10;this.error[1][1][i]=2e10;}}}
   // The first four deltas may jitter.
   if(this.durationCount>3)this.durationGcd=gcd(this.durationGcd,duration);
  }
  this.lastDts=ts;
 }
 get hasErrors(){return this.allocated;}
}
const q2d=(q:Rational)=>Number(q.num)/Number(q.den);
/** avformat_find_stream_info over the GIF stream, returning the ffprobe-visible parameters. */
export async function probeGifStreamInfo(input:ReadHandle,options:GifDemuxerOptions):Promise<GifStreamInfo|'EOF'|'INVALIDDATA'>{
 const gif=options.format==='gif';
 const parsed=gif?await readGifHeader(input,{defaultDelay:options.defaultDelay,maxReadBytes:options.maxReadBytes,...(options.signal?{signal:options.signal}:{})}):null;
 if(parsed==='EOF'||parsed==='INVALIDDATA')return parsed;
 const header=parsed;
 const timeBase=gif?{num:1n,den:100n}:{num:options.frameRate.den,den:options.frameRate.num};
 let rFrameRate:Rational=gif?{num:0n,den:1n}:{...options.frameRate},avgFrameRate:Rational=gif?header!.avgFrameRate:{...options.frameRate};
 let width=header?.width??0,height=header?.height??0;
 const dataOffset=header?.dataOffset??0n,loopCount=header?.loopCount??0;
 if(gif){
  const rfps=new RfpsState(options.numericProfile==='darwin-arm64',timeBase);
  const probesize=5000000,maxAnalyze=5000000n,fpsFrames=40,maxTsProbe=50;
  let readSize=0,nbFrames=0,codecInfoDuration=0n,durationFields=0n;
  const packets=gifDemuxPackets(input,options,{dataOffset,loopCount})[Symbol.asyncIterator]();
  try{
   for(;;){
    // First-dts stays unset for relative interpolated timestamps, so max_ts_probe frames are read.
    if(!(rfps.durationCount<fpsFrames||nbFrames<maxTsProbe))break;
    if(readSize>=probesize)break;
    const next=await packets.next();if(next.done)break;const packet=next.value;
    readSize+=packet.data.length;
    if(nbFrames>1){
     let t=rescale(codecInfoDuration,timeBase,{num:1n,den:1000000n});
     if(avgFrameRate.num>0n&&avgFrameRate.den>0n){const byRate=rescale(BigInt(nbFrames),{num:avgFrameRate.den,den:avgFrameRate.num},{num:1n,den:1000000n});if(byRate>t)t=byRate;}
     if(t>=maxAnalyze)break;
     if(packet.duration!>0n){codecInfoDuration+=packet.duration!;durationFields+=2n;}
    }
    rfps.add(packet.dts!);nbFrames++;
   }
  }finally{await packets.return?.();}
  // ff_rfps_calculate (tb_unreliable holds for AV_CODEC_ID_GIF).
  if(rfps.durationCount>15&&rfps.durationGcd>1n&&rFrameRate.num===0n){const reduced=reduceBoundedRational(timeBase.den,timeBase.num*rfps.durationGcd);rFrameRate={num:reduced.num,den:reduced.den};}
  if(rfps.durationCount>1&&rFrameRate.num===0n){
   let num=0,bestError=0.01;const refRate=rFrameRate.num?rFrameRate:{num:timeBase.den,den:timeBase.num};
   for(let j=0;j<MAX_STD_TIMEBASES;j++){
    const std=stdFrameRate(j);
    if(codecInfoDuration&&Number(codecInfoDuration)*q2d(timeBase)<(1001*11.5)/std)continue;
    if(!codecInfoDuration&&std<1001*12)continue;
    if(q2d(timeBase)*Number(rfps.rfpsDurationSum)/rfps.durationCount<(1001*12.0*0.8)/std)continue;
    for(let k=0;k<2;k++){const error=rfps.variance(k,j,rfps.durationCount);if(error<bestError&&bestError>0.000000001){bestError=error;num=std;}}
   }
   if(num&&(!refRate.num||num/(12*1001)<1.01*q2d(refRate))){const reduced=reduceBoundedRational(BigInt(num),12n*1001n);rFrameRate={num:reduced.num,den:reduced.den};}
  }
  if(!avgFrameRate.num&&rFrameRate.num&&rfps.rfpsDurationSum&&codecInfoDuration<=0n&&rfps.durationCount>2&&Math.abs(1.0/(q2d(rFrameRate)*q2d(timeBase))-Number(rfps.rfpsDurationSum)/rfps.durationCount)<=1.0)avgFrameRate=rFrameRate;
  if(durationFields&&!avgFrameRate.num&&codecInfoDuration){
   const estimate=reduceBoundedRational(durationFields*timeBase.den,codecInfoDuration*2n*timeBase.num,60000n);avgFrameRate={num:estimate.num,den:estimate.den};
   let bestFps=0,bestError=0.01;
   for(let j=0;j<MAX_STD_TIMEBASES;j++){const std=stdFrameRate(j),error=Math.abs(q2d(avgFrameRate)/(std/(12*1001))-1);if(error<bestError){bestError=error;bestFps=std;}}
   if(bestFps){const reduced=reduceBoundedRational(BigInt(bestFps),12n*1001n);avgFrameRate={num:reduced.num,den:reduced.den};}
  }
  if(!rFrameRate.num)rFrameRate={num:timeBase.den,den:timeBase.num};
 }
 let sampleAspectRatio=header?.sampleAspectRatio??null;
 if(!gif){
  // gif_pipe has no header: probing decodes until a keyframe header passes gif_read_header1 and ff_set_dimensions.
  let scanned=0;
  for await(const packet of gifDemuxPackets(input,{...options,ignoreLoop:true},{dataOffset:0n,loopCount:0})){
   if(++scanned>GIF_PIPE_HEADER_PACKETS)break;const data=packet.data;
   if(data.length<13||!isGifSignature(data,0))continue;
   const w=data[6]!|(data[7]!<<8),h=data[8]!|(data[9]!<<8),flags=data[10]!;
   if(flags&0x80&&data.length-13<3*(1<<((flags&7)+1)))continue;
   if(!(w>0&&h>0&&(w+128)*(h+128)<Math.floor(2147483647/8)))continue;
   width=w;height=h;if(data[12])sampleAspectRatio={num:BigInt(data[12]!+15),den:64n};break;
  }
 }
 const duration=header?header.duration:null,formatDuration=duration!==null&&duration>0n?rescale(duration,timeBase,{num:1n,den:1000000n}):null;
 const bitRate=formatDuration!==null&&input.size>0n?BigInt(Math.trunc(Number(input.size)*8*1000000/Number(formatDuration))):null;
 return {format:options.format,width,height,timeBase,rFrameRate,avgFrameRate,startTime:gif?0n:null,duration,nbFrames:header?header.nbFrames:null,sampleAspectRatio,comment:header?.comment??null,loopCount,dataOffset,formatDuration,bitRate};
}
