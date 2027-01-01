// SPDX-License-Identifier: LGPL-2.1-or-later
// Activation driver shared by the frame-buffering rate operators ported from pinned FFmpeg libavfilter/f_reverse.c and
// libavfilter/f_loop.c. See ../NOTICE-REVERSE and ../NOTICE-LOOP.
import {VideoFilterParseError} from './video-ops/descriptor.js';
import type {VideoRateActivation,VideoRateInputPort,VideoRateOutput,VideoRateConverterOptions} from './video-ops/descriptor.js';
const MIN=-(1n<<63n),MAX=(1n<<63n)-1n;
/** AV_NOPTS_VALUE as the int64 the ports compute with. */
export const NOPTS=MIN;
export const AVERROR_EOF=-541478725;
/** A frame the converter owns: its input pts (NOPTS when absent), AVFrame.duration and accounted payload bytes. */
export interface BufferedFrame<F> {readonly frame:F;readonly pts:bigint;readonly duration:bigint;readonly bytes:number}
/** What one activate call may do with the input link: consume a frame into the converter's ownership or acknowledge the
 * input status (pts is the link's current pts, null when unknown). */
export interface BufferedInput<F> {take():BufferedFrame<F>|null;acknowledge():{readonly status:number;readonly pts:bigint|null}|null}
export interface BufferedRateFilter<F> {
 /** One Native activate call after FF_FILTER_FORWARD_STATUS_BACK (the caller's). Frames the filter stops holding go to release. */
 step(input:BufferedInput<F>,wanted:boolean):VideoRateActivation<F>;
 /** Every frame the filter still holds. */
 held():Iterable<BufferedFrame<F>>;
}
export interface BufferedRateConverter<F> {
 readonly ignoresInputErrors:true;readonly stateBytes:number;readonly retainedFrames:number;readonly peakRetainedFrames:number;
 readonly statistics:{readonly framesIn:number;readonly framesOut:number};
 activate(port:VideoRateInputPort<F>,wanted:boolean):VideoRateActivation<F>;
 push(frame:F,pts:bigint|null):Iterable<VideoRateOutput<F>>;
 end(statusPts:bigint|null):{readonly frames:Iterable<VideoRateOutput<F>>;readonly statusPts:bigint|null};
 dispose():void;
}
/**
 * Wraps a literally ported activate into the rate converter contract. activate runs one Native activate call for the
 * activation actors; push and end drive the same call with an always-wanting output for the pull executors, yielding the
 * outputs lazily (an endless loop produces frames only as fast as they are consumed). Every consumed frame is accounted
 * against maxStateBytes (bytes per frame plus scalarBytes); a frame that would exceed it is refused with a resource-budget
 * VideoFilterParseError before the converter holds it. Non-EOF input statuses reach the filter through acknowledge; pull
 * executors pass an error end through without calling end (ignoresInputErrors).
 */
export function createBufferedRateConverter<F>(name:string,options:VideoRateConverterOptions<F>,scalarBytes:number,build:(release:(frame:BufferedFrame<F>)=>void)=>BufferedRateFilter<F>):BufferedRateConverter<F>{
 if(!options.duration)throw new Error(`${name} converter needs the frame duration accessor`);
 const duration=options.duration;
 let retainedBytes=0,retained=0,peak=0,framesIn=0,framesOut=0,busy=false,disposed=false,ended=false;
 const release=(slot:BufferedFrame<F>)=>{retainedBytes-=slot.bytes;retained--;options.release?.(slot.frame);};
 const filter=build(release);
 const active=()=>{if(disposed)throw new Error(`${name} converter disposed`);if(busy)throw new Error(`${name} converter output still pending`);if(ended)throw new Error(`${name} converter output status already set`);};
 /** Takes ownership of a frame leaving the input queue. */
 const hold=(frame:F,framePts:bigint|null):BufferedFrame<F>=>{
  let bytes:number,frameDuration:bigint;
  try{
   const input=framePts??NOPTS;if(typeof input!=='bigint'||input<MIN||input>MAX)throw new Error(`Invalid ${name} converter timestamp`);
   frameDuration=duration(frame);if(typeof frameDuration!=='bigint'||frameDuration<MIN||frameDuration>MAX)throw new Error(`Invalid ${name} converter frame duration`);
   bytes=options.bytes?.(frame)??0;if(!Number.isSafeInteger(bytes)||bytes<0)throw new Error(`Invalid ${name} converter frame size`);
   if(options.maxStateBytes!==undefined&&scalarBytes+retainedBytes+bytes>options.maxStateBytes)throw new VideoFilterParseError(`${name} buffering ${retained+1} frames exceeds the ${options.maxStateBytes}-byte state budget`,1,'resource-budget');
   retainedBytes+=bytes;retained++;peak=Math.max(peak,retained);framesIn++;
   return {frame,pts:input,duration:frameDuration,bytes};
  }catch(error){options.release?.(frame);throw error;}
 };
 const wrap=(port:VideoRateInputPort<F>):BufferedInput<F>=>({take:()=>{const next=port.consume();return next?hold(next.frame,next.pts):null;},acknowledge:()=>port.acknowledge()});
 const pushed:{frame:F;pts:bigint|null}[]=[];let pushedStatus:{status:number;pts:bigint|null}|null=null,statusPts:bigint|null=null;
 const pushPort=wrap({consume:()=>pushed.shift()??null,acknowledge:()=>pushed.length?null:pushedStatus});
 const step=(input:BufferedInput<F>,wanted:boolean)=>{const next=filter.step(input,wanted);if(next.kind==='frame')framesOut++;else if(next.kind==='status')ended=true;return next;};
 /** activate with an always-wanting output until it needs input (push) or sets the output status (end). */
 function* run(final:boolean):Generator<VideoRateOutput<F>>{
  busy=true;
  try{for(;;){
   const next=step(pushPort,true);
   if(next.kind==='frame'){options.signal?.throwIfAborted();yield next.output;continue;}
   if(next.kind==='status'){if(!final)throw new Error(`${name} converter ended without an input status`);statusPts=next.pts;return;}
   if(final)throw new Error(`${name} converter needs input after its input status`);
   if(pushed.length)throw new Error(`${name} converter stalled with a queued frame`);
   return;
  }}finally{busy=false;}
 }
 return {
  ignoresInputErrors:true as const,
  get stateBytes(){return scalarBytes+retainedBytes;},get retainedFrames(){return retained;},get peakRetainedFrames(){return peak;},
  get statistics(){return Object.freeze({framesIn,framesOut});},
  activate(port,wanted){active();options.signal?.throwIfAborted();return step(wrap(port),wanted);},
  push(frame,framePts){
   try{active();options.signal?.throwIfAborted();if(pushedStatus||pushed.length)throw new Error(`${name} converter input already queued or ended`);}
   catch(error){options.release?.(frame);throw error;}
   pushed.push({frame,pts:framePts});
   return run(false);
  },
  end(inputStatusPts){
   active();if(pushedStatus)throw new Error(`${name} converter already ended`);
   if(inputStatusPts!==null&&(typeof inputStatusPts!=='bigint'||inputStatusPts<MIN||inputStatusPts>MAX))throw new Error(`Invalid ${name} converter timestamp`);
   pushedStatus={status:AVERROR_EOF,pts:inputStatusPts};
   const output=run(true);
   return {
    frames:{*[Symbol.iterator](){yield* output;}} as Iterable<VideoRateOutput<F>>,
    get statusPts():bigint|null{if(!ended)throw new Error(`${name} converter end frames not consumed`);return statusPts;}
   };
  },
  dispose(){
   if(disposed)return;disposed=true;busy=false;
   const errors:unknown[]=[];
   for(const slot of [...filter.held()])try{release(slot);}catch(error){errors.push(error);}
   for(const entry of pushed.splice(0))try{options.release?.(entry.frame);}catch(error){errors.push(error);}
   if(errors.length)throw new AggregateError(errors,`${name} converter release failed`);
  }
 };
}
