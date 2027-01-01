// SPDX-License-Identifier: LGPL-2.1-or-later
// Frame looping adapted from pinned FFmpeg libavfilter/f_loop.c (loop_options, update_time, push_frame, filter_frame,
// activate). Copyright (c) 2016 Paul B Mahol. See ../NOTICE-LOOP.
import {rescaleQRounding,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {AVERROR_EOF,NOPTS,createBufferedRateConverter} from './video-frame-buffer.js';
import type {BufferedFrame,BufferedRateConverter} from './video-frame-buffer.js';
import {VideoFilterParseError} from './video-ops/descriptor.js';
import type {VideoRateActivation,VideoRateConverterOptions} from './video-ops/descriptor.js';
/** loop_options as the AVOptions store them: loop (INT, -1 is endless), size (INT64 frames, at most INT16_MAX), start (INT64
 * frame index, -1 disables it) and time (AV_OPT_TYPE_DURATION microseconds; INT64_MAX, the default, disables it). */
export interface LoopSettings {readonly loop:number;readonly size:number;readonly start:bigint;readonly time:bigint}
const INT64_MAX=(1n<<63n)-1n,TIME_BASE:Rational=Object.freeze({num:1n,den:1000000n});
const int64=(value:bigint)=>BigInt.asIntN(64,value);
/** Scalar LoopContext state: counters, pts offsets, the time threshold and the status timestamp. */
export const loopScalarBytes=96;
/** The frames array entry of each looped frame. */
export const loopFrameBytes=8;
/** update_time: av_rescale_q(time, AV_TIME_BASE_Q, tb) when time is set, else AV_NOPTS_VALUE. time is constant, so the
 * minimum update_time keeps is the first value. */
export function loopTimePts(time:bigint,timeBase:Rational):bigint{return time===INT64_MAX?NOPTS:rescaleQRounding(time,TIME_BASE,timeBase,AV_ROUND_NEAR_INF);}
/** loop=-1 with a nonzero size can loop without end. */
export const loopUnbounded=(settings:LoopSettings)=>settings.loop===-1&&settings.size>0;
export interface LoopClock {readonly timeBase:Rational;readonly frameRate:Rational}
/**
 * One vf_loop instance on a link whose input and output clocks are equal, activate ported as written. Frames from the
 * start point (frame_count_out, which already counts the consumed frame, reaches start, or the frame pts reaches the time
 * threshold) are stored and forwarded until size frames are held; each adds its duration (or one frame at the link rate
 * when it has none) to the loop duration. While loops remain, activate emits the stored frames again with the pts offset
 * growing by the loop duration per pass, consuming no input; afterwards input frames pass with pts + pts_offset - duration.
 * The input EOF sets size to the frames held, replays what remains, and ends with the EOF pts plus pts_offset. A non-EOF
 * input status is acknowledged and ignored, as Native does. The converter holds at most size frames (the clones in frames)
 * plus the last forwarded one.
 */
export function createLoopConverter<F>(settings:LoopSettings,clock:LoopClock,options:VideoRateConverterOptions<F>={}):BufferedRateConverter<F>{
 const {timeBase,frameRate}=clock;
 if(typeof timeBase.num!=='bigint'||typeof timeBase.den!=='bigint'||timeBase.num<=0n||timeBase.den<=0n)throw new Error('loop converter needs a positive time base');
 if(!Number.isSafeInteger(settings.loop)||settings.loop<-1||!Number.isSafeInteger(settings.size)||settings.size<0||settings.size>32767||settings.start< -1n||settings.start>INT64_MAX)throw new Error('Invalid loop converter settings');
 const knownRate=frameRate.num>0n&&frameRate.den>0n;
 return createBufferedRateConverter<F>('loop',{...options,bytes:frame=>(options.bytes?.(frame)??0)+loopFrameBytes},loopScalarBytes,release=>{
  let loop=settings.loop,size=settings.size,eof=false,nbFrames=0,currentFrame=0,duration=0n,ptsOffset=0n,eofPts=NOPTS,frameCountOut=0n,current:bigint|null=null,timePts=NOPTS,freed=false;
  const start=settings.start,frames:BufferedFrame<F>[]=[],forwarded:BufferedFrame<F>[]=[];
  const drop=()=>{for(const held of forwarded.splice(0))release(held);};
  /** free_frames: releases the stored clones; nb_frames keeps its value, as in Native. */
  const freeFrames=()=>{if(freed)return;freed=true;for(const held of frames.splice(0))if(!forwarded.includes(held))release(held);};
  const output=(held:BufferedFrame<F>,pts:bigint):VideoRateActivation<F>=>({kind:'frame',output:{frame:held.frame,pts,duration:null}});
  const pushFrame=():VideoRateActivation<F>=>{
   const held=frames[currentFrame]!,result=output(held,int64(held.pts+ptsOffset));
   currentFrame++;
   if(currentFrame>=nbFrames){
    currentFrame=0;ptsOffset=int64(ptsOffset+duration);
    if(loop>0)loop--;
    if(loop===0){forwarded.push(held);frames.splice(frames.indexOf(held),1);freeFrames();}
   }
   return result;
  };
  const filterFrame=(held:BufferedFrame<F>):VideoRateActivation<F>=>{
   frameCountOut++;
   if(((start>=0n&&frameCountOut>=start)||(timePts!==NOPTS&&held.pts>=timePts))&&size>0&&loop!==0){
    frames.push(held);nbFrames++;
    let frameDuration=held.duration;
    if(!frameDuration){
     // av_rescale_q(1, av_inv_q(frame_rate), time_base) of an unknown rate is not established.
     if(!knownRate){release(frames.pop()!);nbFrames--;throw new VideoFilterParseError('loop of frames without a duration on a link with an unknown frame rate is not implemented',1,'unsupported-filter');}
     frameDuration=rescaleQRounding(1n,{num:frameRate.den,den:frameRate.num},timeBase,AV_ROUND_NEAR_INF);
    }
    duration=int64(duration+frameDuration);ptsOffset=duration;
    return output(held,held.pts);
   }
   forwarded.push(held);
   return output(held,int64(held.pts+ptsOffset-duration));
  };
  return {
   held:()=>[...frames,...forwarded.filter(held=>!frames.includes(held))],
   step(input,wanted){
    drop();
    // update_time with the input link time base.
    if(timePts===NOPTS)timePts=loopTimePts(settings.time,timeBase);
    if(!eof&&(nbFrames<size||!loop||!size)){const held=input.take();if(held){if(held.pts!==NOPTS)current=held.pts;return filterFrame(held);}}
    if(!eof){const acknowledged=input.acknowledge();if(acknowledged){if(acknowledged.pts!==null)current=acknowledged.pts;eofPts=current??NOPTS;if(acknowledged.status===AVERROR_EOF){size=nbFrames;eof=true;}}}
    if(eof&&(!loop||!size)){freeFrames();const value=int64(eofPts+ptsOffset);return {kind:'status',status:AVERROR_EOF,pts:value===NOPTS?null:value};}
    if(!eof&&(!size||nbFrames<size||nbFrames>=size&&loop===0)){if(wanted)return {kind:'request'};}
    else if(loop&&nbFrames===size)return pushFrame();
    return {kind:'not-ready'};
   }
  };
 });
}
