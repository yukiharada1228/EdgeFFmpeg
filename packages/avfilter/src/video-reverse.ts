// SPDX-License-Identifier: LGPL-2.1-or-later
// Clip reversal adapted from pinned FFmpeg libavfilter/f_reverse.c (filter_frame, request_frame) and the default activate,
// ff_request_frame and guess_status_pts of libavfilter/avfilter.c. Copyright (c) 2015 Derek Buitenhuis. See ../NOTICE-REVERSE.
import {AVERROR_EOF,NOPTS,createBufferedRateConverter} from './video-frame-buffer.js';
import type {BufferedFrame,BufferedRateConverter} from './video-frame-buffer.js';
import type {VideoRateActivation,VideoRateConverterOptions} from './video-ops/descriptor.js';
/** nb_frames, flush_idx, the input status and its timestamp. The pts and duration arrays are counted per frame. */
export const reverseScalarBytes=32;
/** Per buffered frame: the frame pointer plus its int64 pts and duration entries. */
export const reverseFrameBytes=24;
/**
 * One vf_reverse instance. filter_frame appends every input frame with its pts and duration. After the input EOF,
 * request_frame emits the last buffered frame stamped with the pts and duration of the first, then of the second, and so
 * on (flush_idx); the output EOF follows with guess_status_pts, the input link's current pts (the input EOF timestamp, or
 * the last consumed frame's when EOF carried none). Under the default activate the first frame leaves when the input status
 * is acknowledged (forward_status_change) and each later one when the output wants a frame. A non-EOF input status makes
 * request_frame return it: the output takes that status without flushing.
 */
export function createReverseConverter<F>(options:VideoRateConverterOptions<F>={}):BufferedRateConverter<F>{
 return createBufferedRateConverter<F>('reverse',{...options,bytes:frame=>(options.bytes?.(frame)??0)+reverseFrameBytes},reverseScalarBytes,release=>{
  const frames:BufferedFrame<F>[]=[],pts:bigint[]=[],durations:bigint[]=[];
  let flushIdx=0,status:number|null=null,current:bigint|null=null,flushing=false,forwarded:BufferedFrame<F>|null=null;
  const finish=(code:number):VideoRateActivation<F>=>({kind:'status',status:code,pts:current});
  return {
   held:()=>[...frames,...(forwarded?[forwarded]:[])],
   step(input,wanted){
    if(forwarded){const done=forwarded;forwarded=null;release(done);}
    // Queued frames are consumed first (filter_frame); only then is the input status visible.
    if(status===null)for(let held=input.take();held;held=input.take()){frames.push(held);pts.push(held.pts);durations.push(held.duration);if(held.pts!==NOPTS)current=held.pts;}
    if(status===null){const acknowledged=input.acknowledge();if(acknowledged){status=acknowledged.status;if(acknowledged.pts!==null)current=acknowledged.pts;}}
    if(status===null)return wanted?{kind:'request'}:{kind:'not-ready'};
    if(status!==AVERROR_EOF||!frames.length)return finish(status);
    // forward_status_change requests the first frame itself; later ones follow frame_wanted_out.
    if(flushing&&!wanted)return {kind:'not-ready'};
    flushing=true;
    const out=frames.pop()!,value=pts[flushIdx]!,duration=durations[flushIdx]!;flushIdx++;forwarded=out;
    return {kind:'frame',output:{frame:out.frame,pts:value,duration}};
   }
  };
 });
}
