// SPDX-License-Identifier: LGPL-2.1-or-later
// Temporal padding adapted from pinned FFmpeg libavfilter/vf_tpad.c (needs_drawing, activate, config_input),
// Copyright (c) 2018 Paul B Mahol. See ../NOTICE-TPAD.
import {rescaleQRounding,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';
import type {Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {padColorBytes,padFilledFrame} from './video-pad.js';
import {VideoFilterParseError} from './video-ops/descriptor.js';
import type {VideoRateActivation,VideoRateInputPort} from './video-ops/descriptor.js';
/** enum PadMode: MODE_ADD 0 (solid-colour frames), MODE_CLONE 1 (copies of the first or last frame). */
export type TpadMode=0|1;
export const TPAD_MODE_ADD=0,TPAD_MODE_CLONE=1;
/** tpad_options as the AVOptions store them: pad_start, pad_stop (-1 is endless), the two modes, the two durations in
 * microseconds (AV_OPT_TYPE_DURATION) and rgba_color. */
export interface TpadSettings {
 readonly start:number;readonly stop:number;readonly startMode:TpadMode;readonly stopMode:TpadMode;
 readonly startDuration:bigint;readonly stopDuration:bigint;readonly color:readonly [number,number,number,number];
}
const MIN=-(1n<<63n),MAX=(1n<<63n)-1n,NOPTS=MIN,INT_MAX=2147483647n,TIME_BASE_INVERSE:Rational=Object.freeze({num:1000000n,den:1n});
const int64=(value:bigint)=>BigInt.asIntN(64,value);
/** needs_drawing: an add mode with a nonzero count or duration. */
export function tpadNeedsDrawing(settings:TpadSettings):boolean{
 return settings.stopMode===TPAD_MODE_ADD&&(settings.stop!==0||settings.stopDuration!==0n)||settings.startMode===TPAD_MODE_ADD&&(settings.start!==0||settings.startDuration!==0n);
}
/** The int64 results of config_input before they are stored in the int pad_start and pad_stop. */
export interface TpadCounts {readonly start:bigint;readonly stop:bigint}
/**
 * config_input: a nonzero duration replaces its count with av_rescale_q(duration, frame_rate, 1/AV_TIME_BASE). The
 * results are int64; callers refuse counts the int fields cannot hold, which Native truncates.
 */
export function tpadCounts(settings:TpadSettings,frameRate:Rational):TpadCounts{
 const count=(duration:bigint,fallback:number)=>duration?rescaleQRounding(duration,frameRate,TIME_BASE_INVERSE,AV_ROUND_NEAR_INF):BigInt(fallback);
 return Object.freeze({start:count(settings.startDuration,settings.start),stop:count(settings.stopDuration,settings.stop)});
}
/** A count that the int pad_start (0 or more) or pad_stop (-1 or more) holds unchanged. */
export const tpadCountFits=(value:bigint,minimum:bigint)=>value>=minimum&&value<=INT_MAX;
/** av_rescale_q(1, av_inv_q(frame_rate), time_base): the duration of every padded frame. */
export function tpadFrameDuration(frameRate:Rational,timeBase:Rational):bigint{
 return rescaleQRounding(1n,{num:frameRate.den,den:frameRate.num},timeBase,AV_ROUND_NEAR_INF);
}
export interface TpadClock {readonly timeBase:Rational;readonly frameRate:Rational}
export interface TpadConverterOptions<F> {
 /** Payload bytes of a retained frame, accounted in stateBytes while the converter holds it. */
 bytes?(frame:F):number;
 /** Called once for every pushed frame the converter no longer holds. */
 release?(frame:F):void;
 readonly signal?:AbortSignal;readonly maxStateBytes?:number;
 /** The negotiated link shape and the allocation bound of generated frames; required when an add mode draws. */
 readonly geometry?:{readonly format:string;readonly width:number;readonly height:number};readonly maxFrameBytes?:number;
}
export type TpadOutput<F>={readonly frame:F;readonly generated?:undefined;readonly pts:bigint;readonly duration:bigint|null}|{readonly frame?:undefined;readonly generated:VideoFrameData;readonly pts:bigint;readonly duration:bigint};
/** Scalar state: pts, eof, the two counts, the status timestamp and the cache pointers. */
export const tpadScalarBytes=64;
interface Held<F> {readonly frame:F;readonly pts:bigint;readonly bytes:number}
export type TpadInputPort<F>=VideoRateInputPort<F>;
export type TpadActivation<F>={readonly kind:'frame';readonly output:TpadOutput<F>}|Exclude<VideoRateActivation<F>,{readonly kind:'frame'}>;
const AVERROR_EOF=-541478725;
/**
 * One vf_tpad instance on a link whose input and output clocks are equal. activate is ported as written (a non-EOF input
 * status is acknowledged and ignored, as Native does): activate runs one
 * Native activate call with the output's frame_wanted state for the activation actors; push and end drive the same call
 * with an always-wanting output for pull executors and yield their outputs lazily, so an endless stop (pad_stop -1) or a
 * long start produces frames only as fast as they are consumed. The converter holds the peeked input frame (cache_start)
 * and cache_stop, at most two frames; generated frames are allocated per output, as ff_get_video_buffer does.
 */
export function createTpadConverter<F>(settings:TpadSettings,clock:TpadClock,options:TpadConverterOptions<F>={}){
 const {timeBase,frameRate}=clock;
 for(const q of [timeBase,frameRate])if(typeof q.num!=='bigint'||typeof q.den!=='bigint'||q.num<=0n||q.den<=0n)throw new Error('tpad converter needs a positive time base and frame rate');
 const counts=tpadCounts(settings,frameRate);
 if(!tpadCountFits(counts.start,0n)||!tpadCountFits(counts.stop,-1n))throw new Error('tpad converter counts exceed int');
 let padStart=Number(counts.start),padStop=Number(counts.stop);
 const startPadding=settings.startMode===TPAD_MODE_ADD&&padStart>0;
 const drawing=tpadNeedsDrawing(settings),geometry=options.geometry;
 if(drawing&&(!geometry||options.maxFrameBytes===undefined))throw new Error('tpad add mode needs the link geometry and a frame bound');
 const color=drawing?padColorBytes(geometry!.format,settings.color):null;
 const frameDuration=tpadFrameDuration(frameRate,timeBase);
 // queued is the head of the input queue once taken from the port: ff_inlink_peek_frame keeps it there for cache_start.
 let pts=0n,eof=false,queued:Held<F>|null=null,cacheStart:Held<F>|null=null,cacheStop:Held<F>|null=null,forwarded:Held<F>|null=null;
 let retainedBytes=0,peakFrames=0,busy=false,disposed=false,ended=false,framesIn=0,outputs=0,pushedStatus:{status:number;pts:bigint|null}|null=null;
 const held=()=>new Set([queued,cacheStart,cacheStop,forwarded].filter(slot=>slot!==null)).size;
 const drop=(slot:Held<F>|null)=>{if(!slot||slot===queued||slot===cacheStart||slot===cacheStop||slot===forwarded)return;retainedBytes-=slot.bytes;options.release?.(slot.frame);};
 const active=()=>{if(disposed)throw new Error('tpad converter disposed');if(busy)throw new Error('tpad converter output still pending');if(ended)throw new Error('tpad converter output status already set');};
 const fill=()=>padFilledFrame(geometry!.format,geometry!.width,geometry!.height,color!,{maxFrameBytes:options.maxFrameBytes!,...(options.signal?{signal:options.signal}:{})});
 /** Takes ownership of a frame entering the converter. */
 const hold=(frame:F,framePts:bigint|null):Held<F>=>{
  const input=framePts??NOPTS;if(typeof input!=='bigint'||input<MIN||input>MAX)throw new Error('Invalid tpad converter timestamp');
  let bytes:number;try{bytes=options.bytes?.(frame)??0;if(!Number.isSafeInteger(bytes)||bytes<0||options.maxStateBytes!==undefined&&tpadScalarBytes+retainedBytes+bytes>options.maxStateBytes)throw new Error('tpad converter state budget exceeded');}
  catch(error){options.release?.(frame);throw error;}
  retainedBytes+=bytes;framesIn++;return {frame,pts:input,bytes};
 };
 const peek=(port:TpadInputPort<F>)=>{if(!queued){const next=port.consume();if(next){queued=hold(next.frame,next.pts);peakFrames=Math.max(peakFrames,held());}}return queued;};
 const take=(port:TpadInputPort<F>)=>{const head=peek(port);queued=null;return head;};
 /** frame->pts = s->pts; frame->duration = duration; s->pts += duration. */
 const stamp=()=>{const value=pts;pts=int64(pts+frameDuration);return value;};
 const status=(code:number,value:bigint|null):TpadActivation<F>=>{ended=true;return {kind:'status',status:code,pts:value===NOPTS?null:value};};
 /** activate after FF_FILTER_FORWARD_STATUS_BACK, which the caller handles. */
 const step=(port:TpadInputPort<F>,wanted:boolean):TpadActivation<F>=>{
  if(forwarded){const done=forwarded;forwarded=null;drop(done);}
  // ff_inlink_acknowledge_status succeeds only while no input frame is queued (the peeked one included).
  if(!eof&&!queued){
   const acknowledged=port.acknowledge();
   // Native acts only on AVERROR_EOF: any other status is acknowledged and ignored (not forwarded, s->pts unchanged), and
   // activate carries on to the start, consume and FF_FILTER_FORWARD_WANTED branches.
   if(acknowledged&&acknowledged.status===AVERROR_EOF){
    // When the input ends before its first frame, the number of start frames emitted depends on how many activations
    // found the output wanting a frame before the EOF arrived, which follows the CLI's activation order around EOF.
    // That order is not established, so such runs fail; with at least one input frame, all start frames always precede it.
    if(framesIn===0&&startPadding)throw new VideoFilterParseError('tpad start padding of an input that ends before its first frame is not implemented',1,'unsupported-filter');
    const rescaled=rescaleQRounding(acknowledged.pts??NOPTS,timeBase,timeBase,AV_ROUND_NEAR_INF);
    if(!padStop&&!padStart)return status(AVERROR_EOF,rescaled);
    eof=true;pts=int64(pts+rescaled);
   }
  }
  if(settings.startMode===TPAD_MODE_ADD&&padStart>0&&wanted){const value=stamp();padStart--;return {kind:'frame',output:{generated:fill(),pts:value,duration:frameDuration}};}
  if(settings.startMode===TPAD_MODE_CLONE&&padStart>0){
   if(eof)return status(AVERROR_EOF,0n);
   if(!cacheStart&&peek(port))cacheStart=queued;
   else if(!cacheStart){
    if(wanted)return {kind:'request'};
    // Native clones a null cache_start here; an activation without a queued frame, status or request does not occur.
    throw new Error('tpad clone activation without an input frame');
   }
   const source=cacheStart!,value=stamp();padStart--;
   if(padStart===0)cacheStart=null;
   return {kind:'frame',output:{frame:source.frame,pts:value,duration:frameDuration}};
  }
  if(!eof&&!padStart){
   const frame=take(port);
   if(frame){
    if(settings.stopMode===TPAD_MODE_CLONE&&padStop!==0){const previous=cacheStop;cacheStop=frame;drop(previous);}
    else forwarded=frame;
    return {kind:'frame',output:{frame:frame.frame,pts:int64(frame.pts+pts),duration:null}};
   }
  }
  if(eof){
   if(!padStop)return status(AVERROR_EOF,pts);
   let output:TpadOutput<F>;
   if(settings.stopMode===TPAD_MODE_ADD)output={generated:fill(),pts:0n,duration:frameDuration};
   else{if(!cacheStop){padStop=0;return status(AVERROR_EOF,pts);}output={frame:cacheStop.frame,pts:0n,duration:frameDuration};}
   const value=stamp();if(padStop>0)padStop--;
   return {kind:'frame',output:{...output,pts:value}};
  }
  if(!padStart&&wanted)return {kind:'request'};
  return {kind:'not-ready'};
 };
 const pushed:{frame:F;pts:bigint|null}[]=[];
 const pushPort:TpadInputPort<F>={consume:()=>pushed.shift()??null,acknowledge:()=>pushed.length?null:pushedStatus};
 let statusPts:bigint|null=null;
 /** activate with an always-wanting output until it needs input (push) or sets the output status (end). */
 function* run(final:boolean):Generator<TpadOutput<F>>{
  busy=true;
  try{for(;;){
   const next=step(pushPort,true);
   if(next.kind==='frame'){options.signal?.throwIfAborted();outputs++;yield next.output;continue;}
   if(next.kind==='status'){if(!final)throw new Error('tpad converter ended without an input status');statusPts=next.pts;return;}
   if(final)throw new Error('tpad converter needs input after its input status');
   if(queued||pushed.length)throw new Error('tpad converter stalled with a queued frame');
   return;
  }}finally{busy=false;}
 }
 return {
  /** activate ignores a non-EOF input status, so pull executors pass an error end through without calling end. */
  ignoresInputErrors:true as const,
  get stateBytes(){return tpadScalarBytes+retainedBytes;},
  get retainedFrames(){return held();},get peakRetainedFrames(){return peakFrames;},
  get statistics(){return Object.freeze({framesIn,framesOut:outputs});},
  /** One Native activate call for the activation actors: wanted is ff_outlink_frame_wanted(outlink). */
  activate(port:TpadInputPort<F>,wanted:boolean):TpadActivation<F>{
   active();options.signal?.throwIfAborted();
   const next=step(port,wanted);if(next.kind==='frame')outputs++;return next;
  },
  /** Queues one input frame (pts in the link time base, null is AV_NOPTS_VALUE) and yields the outputs of activate. */
  push(frame:F,framePts:bigint|null):Iterable<TpadOutput<F>>{
   try{active();options.signal?.throwIfAborted();if(pushedStatus||queued||pushed.length)throw new Error('tpad converter input already queued or ended');}
   catch(error){options.release?.(frame);throw error;}
   pushed.push({frame,pts:framePts});
   return run(false);
  },
  /** Sets the input EOF status, the only status activate acts on (timestamp in the link time base, null is AV_NOPTS_VALUE); frames yields the remaining
   * outputs, and statusPts is the timestamp ff_outlink_set_status forwards once they are consumed. */
  end(inputStatusPts:bigint|null){
   active();if(pushedStatus)throw new Error('tpad converter already ended');
   if(inputStatusPts!==null&&(typeof inputStatusPts!=='bigint'||inputStatusPts<MIN||inputStatusPts>MAX))throw new Error('Invalid tpad converter timestamp');
   pushedStatus={status:AVERROR_EOF,pts:inputStatusPts};
   const output=run(true);
   return {
    frames:{*[Symbol.iterator](){yield* output;}} as Iterable<TpadOutput<F>>,
    get statusPts():bigint|null{if(!ended)throw new Error('tpad converter end frames not consumed');return statusPts;}
   };
  },
  dispose(){
   if(disposed)return;disposed=true;busy=false;
   const slots=new Set([queued,cacheStart,cacheStop,forwarded].filter((slot):slot is Held<F>=>slot!==null));queued=cacheStart=cacheStop=forwarded=null;
   const errors:unknown[]=[];for(const slot of slots)try{retainedBytes-=slot.bytes;options.release?.(slot.frame);}catch(error){errors.push(error);}
   for(const entry of pushed.splice(0))try{options.release?.(entry.frame);}catch(error){errors.push(error);}
   if(errors.length)throw new AggregateError(errors,'tpad converter release failed');
  }
 };
}
export type TpadConverter<F>=ReturnType<typeof createTpadConverter<F>>;
