import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import type {AudioConversionOptions} from '@edge-ffmpeg/swresample';
export class AudioTrimError extends Error {}
/** Time values are integer microseconds; pts constraints use 1/sampleRate ticks. */
export interface AudioTrimOptions {
 readonly start?:bigint;readonly end?:bigint;readonly duration?:bigint;
 readonly startPts?:bigint;readonly endPts?:bigint;
 readonly startSample?:bigint;readonly endSample?:bigint;
}
const MIN=-(1n<<63n),MAX=(1n<<63n)-1n;
const min=(a:bigint,b:bigint)=>a<b?a:b,max=(a:bigint,b:bigint)=>a>b?a:b;
/** AV_ROUND_NEAR_INF, including negative halfway values. */
function rounded(n:bigint,d:bigint):bigint {return n<0n?-((-n+d/2n)/d):(n+d/2n)/d;}
function signed(value:bigint):bigint {if(value<MIN||value>MAX)throw new AudioTrimError('Audio trim counter exceeds signed64');return value;}
const widths:Readonly<Record<string,number>>={u8:1,s16:2,s32:4,flt:4,dbl:8};
function snapshot(selection:AudioTrimOptions):AudioTrimOptions {
 const settings={...selection};
 for(const [key,value]of Object.entries(settings)){
  if(!['start','end','duration','startPts','endPts','startSample','endSample'].includes(key)||typeof value!=='bigint'||value<MIN||value>MAX||(key==='duration'||key==='endSample')&&value<0n||key==='startSample'&&value< -1n)throw new AudioTrimError('Invalid audio trim selection');
 }
 return settings;
}
function configured(selection:AudioTrimOptions,rate:number){
 if(!Number.isInteger(rate)||rate<1||rate>2147483647)throw new AudioTrimError('Invalid audio trim sample rate');
 let startPts=selection.startPts===MIN?undefined:selection.startPts,endPts=selection.endPts===MIN?undefined:selection.endPts;
 if(selection.start!==undefined&&selection.start!==MAX){const value=signed(rounded(selection.start*BigInt(rate),1000000n));startPts=startPts===undefined?value:min(startPts,value);}
 if(selection.end!==undefined&&selection.end!==MAX){const value=signed(rounded(selection.end*BigInt(rate),1000000n));endPts=endPts===undefined?value:max(endPts,value);}
 return {startPts,endPts,duration:signed(rounded((selection.duration??0n)*BigInt(rate),1000000n))};
}
export interface AudioTrimPlan {readonly start:bigint;readonly samples:bigint;readonly origin:bigint|null}
/** Exact interval for a contiguous sample clock (origin is in 1/rate ticks).
 * Null means every source timestamp is missing; the stream's fallback starts at zero.
 * This plan does not model discontinuous clocks or sample-count overflow.
 */
export function planAudioTrim(selection:AudioTrimOptions,samples:bigint,rate:number,origin:bigint|null):AudioTrimPlan {
 const settings=snapshot(selection),{startPts,endPts,duration}=configured(settings,rate);
 if(typeof samples!=='bigint'||samples<0n||samples>MAX||origin!==null&&(typeof origin!=='bigint'||origin<MIN||origin>MAX))throw new AudioTrimError('Invalid audio trim planning clock');
 const clock=origin??0n;let rawStart:bigint|undefined;
 if((settings.startSample??-1n)>=0n)rawStart=settings.startSample;
 if(startPts!==undefined)rawStart=rawStart===undefined?startPts-clock:min(rawStart,startPts-clock);
 const begin=min(samples,max(0n,rawStart??0n)),firstPts=signed(clock+(rawStart??0n));
 let end:bigint|undefined;
 if(settings.endSample!==undefined&&settings.endSample!==MAX)end=settings.endSample;
 if(endPts!==undefined)end=end===undefined?endPts-clock:max(end,endPts-clock);
 if(duration!==0n)end=end===undefined?firstPts+duration-clock:max(end,firstPts+duration-clock);
 const count=max(0n,min(samples,end??samples)-begin);
 return Object.freeze({start:begin,samples:count,origin:count===0n||origin===null?null:signed(origin+begin)});
}
/** Borrowed packed/planar views: consume each result before advancing its source.
 * No sample allocation or accumulation; the caller retains ownership of input.
 * Mirrors atrim's greedy start/end constraints and its original timestamps.
 */
export function trimAudio(frames:AsyncIterable<AudioFrameData>,selection:AudioTrimOptions,options:AudioConversionOptions):AsyncIterable<AudioFrameData> {
 const settings=snapshot(selection),limits={...options};
 if(!Number.isSafeInteger(limits.maxFrameBytes)||limits.maxFrameBytes<1)throw new AudioTrimError('Invalid audio trim frame budget');
 return (async function*(){
  let received=0n,nextPts=0n,firstPts:bigint|undefined,format:string|undefined,startPts:bigint|undefined,endPts:bigint|undefined,duration=0n;
  limits.signal?.throwIfAborted();
  for await(const frame of frames){
   limits.signal?.throwIfAborted();
   const planar=frame.sampleFormat.endsWith('p'),base=planar?frame.sampleFormat.slice(0,-1):frame.sampleFormat,width=widths[base],bytes=frame.samples*frame.channels*(width??0);
   if(!width||!Number.isSafeInteger(frame.samples)||frame.samples<1||frame.samples>2147483647||!Number.isSafeInteger(frame.channels)||frame.channels<1||frame.channels>2147483647||!Number.isInteger(frame.sampleRate)||frame.sampleRate<1||frame.sampleRate>2147483647||!Number.isSafeInteger(bytes)||bytes>limits.maxFrameBytes||frame.planes.length!==(planar?frame.channels:1)||frame.planes.some(plane=>!(plane instanceof Uint8Array)||plane.length!==frame.samples*(planar?1:frame.channels)*width))throw new AudioTrimError('Invalid or oversized audio trim frame');
   const identity=JSON.stringify([frame.sampleRate,frame.channels,frame.channelLayout,frame.sampleFormat]);
   if(format!==undefined&&format!==identity)throw new AudioTrimError('Changing audio trim input format');
   if(format===undefined){
    format=identity;({startPts,endPts,duration}=configured(settings,frame.sampleRate));
   }
   let pts=nextPts;
   if(frame.pts){const {value,timeBase:{num,den}}=frame.pts;if(typeof value!=='bigint'||typeof num!=='bigint'||typeof den!=='bigint'||num<1n||den<1n)throw new AudioTrimError('Invalid audio trim timestamp');signed(value);pts=signed(rounded(value*num*BigInt(frame.sampleRate),den));}
   const size=BigInt(frame.samples);nextPts=signed(pts+size);
   let begin=0n,finish=size;
   const startSample=settings.startSample??-1n,endSample=settings.endSample??MAX;
   if(startSample>=0n||startPts!==undefined){
    let drop=true;begin=size;
    if(startSample>=0n&&received+size>startSample){drop=false;begin=min(begin,startSample-received);}
    if(startPts!==undefined&&pts+size>startPts){drop=false;begin=min(begin,startPts-pts);}
    if(drop){received=signed(received+size);continue;}
   }
   firstPts??=signed(pts+begin);
   if(endSample!==MAX||endPts!==undefined||duration!==0n){
    let drop=true;finish=0n;
    if(endSample!==MAX&&received<endSample){drop=false;finish=max(finish,endSample-received);}
    if(endPts!==undefined&&pts<endPts){drop=false;finish=max(finish,endPts-pts);}
    if(duration!==0n&&pts-firstPts<duration){drop=false;finish=max(finish,firstPts+duration-pts);}
    if(drop)return;
   }
   received=signed(received+size);begin=max(0n,begin);finish=min(size,finish);
   if(begin>=finish){received=signed(received+size);continue;}
   if(begin===0n&&finish===size){yield frame;continue;}
   const from=Number(begin),to=Number(finish),stride=(planar?1:frame.channels)*width;
   const outputPts=frame.pts?{value:signed(frame.pts.value+rounded(begin*frame.pts.timeBase.den,BigInt(frame.sampleRate)*frame.pts.timeBase.num)),timeBase:{...frame.pts.timeBase}}:null;
   yield {...frame,samples:to-from,planes:frame.planes.map(plane=>plane.subarray(from*stride,to*stride)),pts:outputPts};
  }
 })();
}
