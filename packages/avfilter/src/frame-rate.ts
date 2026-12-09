// SPDX-License-Identifier: LGPL-2.1-or-later
// Frame-rate conversion adapted from pinned FFmpeg libavfilter/vf_fps.c (config_props, read_frame, write_frame,
// shift_frame, update_eof_pts and activate), Copyright 2007 Bobby Bingham, 2012 Robert Nagy, 2012 Anton Khirnov,
// 2018 Calvin Walton. See ../NOTICE-FPS.
import {rescaleQRounding,AV_ROUND_PASS_MINMAX,AV_ROUND_UP} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
const MIN=-(1n<<63n),MAX=(1n<<63n)-1n,NOPTS=MIN,TIME_BASE_Q={num:1n,den:1000000n};
const int64=(value:bigint)=>BigInt.asIntN(64,value);
/** EOF_ACTION_ROUND 0, EOF_ACTION_PASS 1. */
export type FrameRateEofAction=0|1;
export interface FrameRateSettings {
 /** Input and output link time bases (outlink->time_base = av_inv_q(frame_rate)). */
 readonly inputTimeBase:Rational;readonly outputTimeBase:Rational;
 /** AVRounding method of the round option (0 to 5; 4 makes every rescale AV_NOPTS_VALUE, as in Native). */
 readonly rounding:number;readonly eofAction:FrameRateEofAction;
 /** (int64_t)(start_time * AV_TIME_BASE) when start_time is set (not DBL_MAX nor AV_NOPTS_VALUE), else null. */
 readonly firstPts:bigint|null;
}
export interface FrameRateOutput<F> {readonly frame:F;readonly pts:bigint}
export interface FrameRateOptions<F> {
 /** Payload bytes of a retained frame, accounted in stateBytes while the converter holds it. */
 bytes?(frame:F):number;
 /** Called once for every frame the converter no longer holds (dropped, discarded, flushed or disposed). */
 release?(frame:F):void;
 /** Checked before every emitted frame, so long duplication runs stop on abort. */
 signal?:AbortSignal;
 /** Bound on retained payload bytes; exceeding it throws before the frame is held. */
 maxStateBytes?:number;
}
/** Scalar state: in/out offsets, status, status_pts, next_pts, two slot pts, counters. */
export const frameRateScalarBytes=96;
export interface FrameRateStatistics {readonly framesIn:number;readonly framesOut:number;readonly dropped:number;readonly duplicated:number}
/**
 * One vf_fps instance. read_frame and write_frame are ported as written: frames are converted to the output time base on
 * arrival (out_pts_off + av_rescale_q_rnd(pts - in_pts_off, ..., rounding | AV_ROUND_PASS_MINMAX)), at most two are
 * buffered, the first one is repeated at next_pts++ with duration 1 until the second one is acceptable or the EOF
 * timestamp is reached, and initial frames without a timestamp are discarded. push and end are the activate loop with an
 * always-wanting output: each yields its frames lazily, one write_frame per item, so duplication never queues copies.
 */
export function createFrameRateConverter<F>(settings:FrameRateSettings,options:FrameRateOptions<F>={}){
 const {inputTimeBase,outputTimeBase,rounding,eofAction}=settings;
 for(const q of [inputTimeBase,outputTimeBase])if(typeof q.num!=='bigint'||typeof q.den!=='bigint')throw new Error('Invalid frame rate converter time base');
 if(!Number.isInteger(rounding)||rounding<0||rounding>5)throw new Error('Invalid frame rate converter rounding');
 if(eofAction!==0&&eofAction!==1)throw new Error('Invalid frame rate converter eof action');
 let inPtsOffset=0n,outPtsOffset=0n,nextPts=NOPTS;
 if(settings.firstPts!==null){
  if(typeof settings.firstPts!=='bigint'||settings.firstPts<MIN||settings.firstPts>MAX)throw new Error('Invalid frame rate converter start');
  inPtsOffset=rescaleQRounding(settings.firstPts,TIME_BASE_Q,inputTimeBase,rounding|AV_ROUND_PASS_MINMAX);
  outPtsOffset=rescaleQRounding(settings.firstPts,TIME_BASE_Q,outputTimeBase,rounding|AV_ROUND_PASS_MINMAX);
  nextPts=outPtsOffset;
 }
 const frames:{frame:F;pts:bigint;bytes:number}[]=[];
 let status=false,statusPts=NOPTS,curFrameOut=0,framesIn=0,framesOut=0,dropped=0,duplicated=0,retainedBytes=0,peakFrames=0,busy=false,disposed=false;
 const active=()=>{if(disposed)throw new Error('Frame rate converter disposed');if(busy)throw new Error('Frame rate converter output still pending');};
 const shift=()=>{
  const slot=frames.shift()!;retainedBytes-=slot.bytes;
  framesOut+=curFrameOut;if(curFrameOut>1)duplicated+=curFrameOut-1;else if(curFrameOut===0)dropped++;curFrameOut=0;
  options.release?.(slot.frame);
 };
 const read=(frame:F,pts:bigint|null)=>{
  if(frames.length>=2||status)throw new Error('Frame rate converter buffer full');
  const bytes=options.bytes?.(frame)??0;
  if(!Number.isSafeInteger(bytes)||bytes<0||options.maxStateBytes!==undefined&&frameRateScalarBytes+retainedBytes+bytes>options.maxStateBytes)throw new Error('Frame rate converter state budget exceeded');
  const input=pts??NOPTS;if(typeof input!=='bigint'||input<MIN||input>MAX)throw new Error('Invalid frame rate converter timestamp');
  frames.push({frame,pts:int64(outPtsOffset+rescaleQRounding(int64(input-inPtsOffset),inputTimeBase,outputTimeBase,rounding|AV_ROUND_PASS_MINMAX)),bytes});
  retainedBytes+=bytes;framesIn++;peakFrames=Math.max(peakFrames,frames.length);
 };
 /** write_frame: an output, or undefined after a discard or drop (*again with no frame). */
 const write=():FrameRateOutput<F>|undefined=>{
  if(nextPts===NOPTS){
   if(frames[0]!.pts!==NOPTS)nextPts=frames[0]!.pts;
   else{shift();return undefined;}
  }
  if(frames.length===2&&frames[1]!.pts<=nextPts||status&&statusPts<=nextPts){shift();return undefined;}
  const pts=nextPts;nextPts=int64(nextPts+1n);curFrameOut++;
  return {frame:frames[0]!.frame,pts};
 };
 function* run(limit:number):Generator<FrameRateOutput<F>>{
  busy=true;
  try{while(frames.length>limit){const output=write();if(output){options.signal?.throwIfAborted();yield output;}}}
  finally{busy=false;}
 }
 return {
  get stateBytes(){return frameRateScalarBytes+retainedBytes;},
  get retainedFrames(){return frames.length;},get peakRetainedFrames(){return peakFrames;},
  get nextPts():bigint|null{return nextPts===NOPTS?null:nextPts;},
  get statistics():FrameRateStatistics{return Object.freeze({framesIn,framesOut,dropped,duplicated});},
  /** read_frame, then write_frame while two frames are buffered. pts is in the input time base; null is AV_NOPTS_VALUE. */
  push(frame:F,pts:bigint|null):Iterable<FrameRateOutput<F>>{
   active();options.signal?.throwIfAborted();read(frame,pts);return run(1);
  },
  /**
   * ff_inlink_acknowledge_status and update_eof_pts (eof_action pass rounds up), then write_frame until the buffer is
   * empty. statusPts is the input status timestamp (null is AV_NOPTS_VALUE); after the frames are consumed, the
   * returned statusPts is next_pts, the timestamp ff_outlink_set_status forwards.
   */
  end(inputStatusPts:bigint|null){
   active();if(status)throw new Error('Frame rate converter already ended');
   const input=inputStatusPts??NOPTS;if(typeof input!=='bigint'||input<MIN||input>MAX)throw new Error('Invalid frame rate converter timestamp');
   status=true;statusPts=rescaleQRounding(input,inputTimeBase,outputTimeBase,(eofAction===1?AV_ROUND_UP:rounding)|AV_ROUND_PASS_MINMAX);
   const output=run(0);let drained=false;
   return {
    frames:{*[Symbol.iterator](){yield* output;drained=true;}} as Iterable<FrameRateOutput<F>>,
    get statusPts():bigint|null{if(!drained&&frames.length)throw new Error('Frame rate converter end frames not consumed');return nextPts===NOPTS?null:nextPts;}
   };
  },
  dispose(){if(disposed)return;disposed=true;busy=false;const errors:unknown[]=[];while(frames.length)try{shift();}catch(error){errors.push(error);}if(errors.length)throw new AggregateError(errors,'Frame rate converter release failed');}
 };
}
export type FrameRateConverter<F>=ReturnType<typeof createFrameRateConverter<F>>;
