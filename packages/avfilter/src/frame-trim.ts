// SPDX-License-Identifier: LGPL-2.1-or-later
// Video frame selection adapted from pinned FFmpeg libavfilter/trim.c (init, config_input,
// trim_filter_frame) and libavutil/mathematics.c av_rescale_rnd. See ../NOTICE-TRIM.
import type {Rational} from '@edge-ffmpeg/avutil';
export class VideoTrimError extends Error {}
/** Option values as AVOptions store them: durations in microseconds, pts in link ticks, frame numbers.
 * Absent fields take the Native defaults (start/end INT64_MAX, start_pts/end_pts AV_NOPTS_VALUE,
 * duration 0, start_frame -1, end_frame INT64_MAX). */
export interface VideoTrimOptions {
 readonly start?:bigint;readonly end?:bigint;readonly duration?:bigint;
 readonly startPts?:bigint;readonly endPts?:bigint;
 readonly startFrame?:bigint;readonly endFrame?:bigint;
}
/** The configured int64 state of one trim instance; AV_NOPTS_VALUE is INT64_MIN. */
export interface VideoTrimConfiguration {readonly startPts:bigint;readonly endPts:bigint;readonly durationTb:bigint;readonly startFrame:bigint;readonly endFrame:bigint}
export type VideoTrimDecision='keep'|'drop'|'eof';
const MIN=-(1n<<63n),MAX=(1n<<63n)-1n,INT_MAX=2147483647n,NOPTS=MIN;
const wrap=(value:bigint)=>BigInt.asIntN(64,value);
/** av_rescale_rnd(a, b, c, AV_ROUND_NEAR_INF) for c > 0 and b >= 0, including its INT64_MIN overflow result. */
function rescaleNearInf(a:bigint,b:bigint,c:bigint):bigint {
 if(a<0n)return wrap(-rescaleNearInf(-(a>-MAX?a:-MAX),b,c));
 const r=c/2n;
 if(b<=INT_MAX&&c<=INT_MAX){
  if(a<=INT_MAX)return (a*b+r)/c;
  const ad=a/c,a2=(a%c*b+r)/c;
  if(ad>=INT_MAX&&b!==0n&&ad>(MAX-a2)/b)return MIN;
  return ad*b+a2;
 }
 // The 128-bit branch: the quotient fits 64 bits for b <= INT_MAX, so only the signed check remains.
 const quotient=(a*b+r)/c;
 return quotient>MAX?MIN:quotient;
}
/** av_rescale_q(value, AV_TIME_BASE_Q, timeBase). */
export function rescaleMicroseconds(value:bigint,timeBase:Rational):bigint {
 if(timeBase.num<=0n||timeBase.den<=0n||timeBase.num>INT_MAX||timeBase.den>INT_MAX)throw new VideoTrimError('Invalid trim link time base');
 return rescaleNearInf(value,timeBase.den,1000000n*timeBase.num);
}
function snapshot(options:VideoTrimOptions):Required<VideoTrimOptions> {
 const settings={start:MAX,end:MAX,duration:0n,startPts:NOPTS,endPts:NOPTS,startFrame:-1n,endFrame:MAX,...options};
 for(const [key,value]of Object.entries(settings)){
  if(!['start','end','duration','startPts','endPts','startFrame','endFrame'].includes(key)||typeof value!=='bigint'||value<MIN||value>MAX||key==='duration'&&value<0n||key==='startFrame'&&value< -1n||key==='endFrame'&&value<0n)throw new VideoTrimError('Invalid video trim selection');
 }
 return settings;
}
/** config_input for a video link: time options are rescaled into the link time base and widen the pts window. */
export function configureVideoTrim(options:VideoTrimOptions,timeBase:Rational):VideoTrimConfiguration {
 const settings=snapshot(options);let {startPts,endPts}=settings;
 if(settings.start!==MAX){const value=rescaleMicroseconds(settings.start,timeBase);if(startPts===NOPTS||value<startPts)startPts=value;}
 if(settings.end!==MAX){const value=rescaleMicroseconds(settings.end,timeBase);if(endPts===NOPTS||value>endPts)endPts=value;}
 const durationTb=settings.duration!==0n?rescaleMicroseconds(settings.duration,timeBase):0n;
 return Object.freeze({startPts,endPts,durationTb,startFrame:settings.startFrame,endFrame:settings.endFrame});
}
/**
 * trim_filter_frame: one decision per arriving frame, with constant state (frame counter, first kept
 * timestamp and the EOF flag). Every arriving frame before EOF advances the counter, dropped ones included.
 * 'eof' drops the frame and ends the selection: the caller closes its input and gives its output the
 * frame's timestamp as EOF status. Later frames are dropped without counting.
 */
export function createVideoTrimSelector(configuration:VideoTrimConfiguration) {
 const {startPts,endPts,durationTb,startFrame,endFrame}=configuration;
 let frames=0n,firstPts=NOPTS,eof=false;
 return {
  get frames(){return frames;},get firstPts():bigint|null{return firstPts===NOPTS?null:firstPts;},get eof(){return eof;},
  /** Bounded constant state: three int64 counters and a flag. */
  stateBytes:32,
  frame(stamp:bigint|null):VideoTrimDecision {
   if(eof)return 'drop';
   const pts=stamp===null?NOPTS:stamp;
   if(typeof pts!=='bigint'||pts<MIN||pts>MAX)throw new VideoTrimError('Trim frame timestamp exceeds signed64');
   if(startFrame>=0n||startPts!==NOPTS){
    let drop=true;
    if(startFrame>=0n&&frames>=startFrame)drop=false;
    if(startPts!==NOPTS&&pts!==NOPTS&&pts>=startPts)drop=false;
    if(drop){frames++;return 'drop';}
   }
   if(firstPts===NOPTS&&pts!==NOPTS)firstPts=pts;
   if(endFrame!==MAX||endPts!==NOPTS||durationTb!==0n){
    let drop=true;
    if(endFrame!==MAX&&frames<endFrame)drop=false;
    if(endPts!==NOPTS&&pts!==NOPTS&&pts<endPts)drop=false;
    if(durationTb!==0n&&pts!==NOPTS&&wrap(pts-firstPts)<durationTb)drop=false;
    if(drop){eof=true;frames++;return 'eof';}
   }
   frames++;
   return 'keep';
  }
 };
}
