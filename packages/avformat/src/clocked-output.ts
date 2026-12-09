import {ExecutionError} from '@edge-ffmpeg/core';
import type {ResourceContext} from '@edge-ffmpeg/core';
import {planAudioTrim,trimAudio} from '@edge-ffmpeg/avfilter';
import type {AudioTrimOptions} from '@edge-ffmpeg/avfilter';
import {clipPacketSections,packetSectionSamplesForFrames} from './packet-sections.js';
import type {AudioFrameData,AudioPacketSection} from '@edge-ffmpeg/avutil';

/** Output -ss (null when absent: Native then inserts no start and shifts nothing) and recording time (-t, or -to minus -ss), in microseconds. */
export interface ClockedOutputTime {readonly seek:bigint|null;readonly duration:bigint|null}
export interface ClockedOutputPlan {
  /** First selected sample of the filtered stream. */
  readonly start:bigint;
  readonly samples:bigint;
  /** Output timestamp of the first selected sample, in 1/rate ticks. */
  readonly pts:bigint;
  readonly sections:readonly AudioPacketSection[];
}
const near=(time:bigint,rate:bigint)=>time<0n?-((-time*rate+500000n)/1000000n):(time*rate+500000n)/1000000n;
const ceil=(time:bigint,rate:bigint)=>time<=0n?-((-time*rate)/1000000n):(time*rate+999999n)/1000000n;
const INT64_MAX=(1n<<63n)-1n;
/**
 * check_recording_time: av_compare_ts(pts, 1/rate, end, AV_TIME_BASE_Q) >= 0. The comparison is exact except that
 * av_rescale_rnd(pts, 1000000, rate, AV_ROUND_DOWN) returns INT64_MIN when floor(pts*1e6/rate) exceeds INT64_MAX, so such a
 * frame compares before every end and is kept (a negative pts rescales through -INT64_MIN, also INT64_MIN, which is exact).
 */
export function reachesRecordingTime(pts:bigint,rate:bigint,end:bigint):boolean {
  if(pts>0n&&pts*1000000n/rate>INT64_MAX)return false;
  return pts*1000000n>=end*rate;
}
function selection(time:ClockedOutputTime):AudioTrimOptions {
  if(time.seek!==null&&typeof time.seek!=='bigint'||time.duration!==null&&(typeof time.duration!=='bigint'||time.duration<0n))throw new ExecutionError('invalid-arguments','Invalid clocked output time');
  return {...(time.seek!==null?{start:time.seek}:{}),...(time.duration!==null?{duration:time.duration}:{})};
}
/** First packet boundary at or after `position` (the section total when none). */
function packetBoundary(sections:readonly AudioPacketSection[],position:bigint):bigint {
  let base=0n;
  for(const section of sections){
    if(position<=base)return base;
    const first=section.firstPacketSamples??section.span;
    if(first<section.samples){
      if(position<=base+first)return base+first;
      const next=base+first+(position-base-first+section.span-1n)/section.span*section.span;
      if(next<base+section.samples)return next;
    }
    base+=section.samples;
  }
  return base;
}
/**
 * Native output time on a filtered stream that keeps its timestamps (fftools insert_trim, the encoder's
 * check_recording_time and the ts_offset shift): atrim(starti=-ss, durationi=recording time) on the filtered clock,
 * then the encoder stops before the first frame whose shifted timestamp reaches the recording time, then -frames.
 * `origin` is the filtered timestamp of the first filtered sample (null: no timestamp, the counter starts at zero).
 */
export function planClockedOutput(sections:readonly AudioPacketSection[],samples:bigint,origin:bigint|null,sampleRate:number,time:ClockedOutputTime,maxFrames:bigint|null):ClockedOutputPlan {
  if(!Number.isSafeInteger(sampleRate)||sampleRate<1||typeof samples!=='bigint'||samples<0n||sections.reduce((sum,section)=>sum+section.samples,0n)!==samples||maxFrames!==null&&(typeof maxFrames!=='bigint'||maxFrames<0n))throw new ExecutionError('invalid-arguments','Invalid clocked output plan');
  const rate=BigInt(sampleRate),trim=planAudioTrim(selection(time),samples,sampleRate,origin);
  let selected=clipPacketSections(sections,trim.start,trim.samples),count=trim.samples;
  const pts=(trim.origin??origin??0n)-(time.seek===null?0n:near(time.seek,rate));
  if(time.duration!==null)count=packetBoundary(selected,ceil(time.duration,rate)-pts);
  if(maxFrames!==null){const limited=packetSectionSamplesForFrames(clipPacketSections(selected,0n,count),maxFrames);if(limited<count)count=limited;}
  selected=clipPacketSections(selected,0n,count);
  return Object.freeze({start:trim.start,samples:count,pts,sections:selected});
}
/** Streaming form for decoded sources: the same Native stages applied to actual frame timestamps. Results borrow input planes. */
export function selectClockedOutput(frames:AsyncIterable<AudioFrameData>,time:ClockedOutputTime,options:{readonly resources:ResourceContext;readonly signal:AbortSignal;readonly maxFrameBytes:number}):AsyncIterable<AudioFrameData> {
  const settings=selection(time),{seek,duration}=time;
  return (async function*(){
    const trimmed=Object.keys(settings).length?trimAudio(frames,settings,{maxFrameBytes:options.maxFrameBytes,signal:options.signal}):frames;
    for await(const frame of trimmed){
      options.signal.throwIfAborted();options.resources.signal.throwIfAborted();
      const rate=BigInt(frame.sampleRate),shift=seek===null?0n:near(seek,rate);
      if(!frame.pts){if(seek!==null||duration!==null)throw new ExecutionError('unsupported-command','Output time selection without filtered timestamps is not implemented');yield frame;continue;}
      const {value,timeBase:{num,den}}=frame.pts,ticks=value*num*rate;
      if(ticks%den!==0n)throw new ExecutionError('unsupported-command','Output time selection on a non-sample timestamp is not implemented');
      const pts=ticks/den-shift;
      if(pts< -INT64_MAX-1n)throw new ExecutionError('unsupported-filter','Output -ss shifting a timestamp below the signed 64-bit range is not implemented');
      if(duration!==null&&reachesRecordingTime(pts,rate,duration))return;
      yield {...frame,pts:{value:pts,timeBase:{num:1n,den:rate}}};
    }
  })();
}
