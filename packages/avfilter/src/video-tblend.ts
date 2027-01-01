// SPDX-License-Identifier: LGPL-2.1-or-later
// Temporal blending adapted from pinned FFmpeg libavfilter/vf_blend.c (tblend_filter_frame, blend_frame) under the
// default activate, ff_request_frame and guess_status_pts of libavfilter/avfilter.c. Copyright (c) 2013 Paul B Mahol.
// See ../NOTICE-BLEND.
import {NOPTS,createBufferedRateConverter} from './video-frame-buffer.js';
import type {BufferedFrame,BufferedRateConverter} from './video-frame-buffer.js';
import type {VideoRateActivation,VideoRateConverterOptions} from './video-ops/descriptor.js';
import {blendVideoFrames} from './video-blend.js';
import type {BlendKernels} from './video-blend.js';
/** The prev_frame pointer and the link's current pts. */
export const tblendScalarBytes=16;
/**
 * One vf_tblend instance. tblend_filter_frame keeps the first frame as prev_frame without output; every later frame is
 * blended as top over prev_frame as bottom into a fresh frame carrying its own properties (pts and duration), then becomes
 * prev_frame. No request_frame: the input status reaches the output unchanged, with guess_status_pts (the input link's
 * current pts: the status timestamp, else the last consumed frame's).
 */
export function createTblendConverter<F>(kernels:BlendKernels,options:VideoRateConverterOptions<F>={}):BufferedRateConverter<F>{
 if(!options.video)throw new Error('tblend converter needs the pixel data of pushed frames');
 const video=options.video,maxFrameBytes=options.maxFrameBytes;
 if(maxFrameBytes===undefined)throw new Error('tblend converter needs a frame allocation bound');
 return createBufferedRateConverter<F>('tblend',options,tblendScalarBytes,release=>{
  let prev:BufferedFrame<F>|null=null,status:number|null=null,current:bigint|null=null;
  return {
   held:()=>prev?[prev]:[],
   step(input,wanted):VideoRateActivation<F>{
    if(status===null)for(let held=input.take();held;held=input.take()){
     if(held.pts!==NOPTS)current=held.pts;
     const old=prev;prev=held;
     if(old){
      let out;try{out=blendVideoFrames(video(held.frame),video(old.frame),kernels,{maxFrameBytes,...(options.signal?{signal:options.signal}:{})});}finally{release(old);}
      return {kind:'frame',output:{generated:out,pts:held.pts,duration:held.duration}};
     }
    }
    if(status===null){const acknowledged=input.acknowledge();if(acknowledged){status=acknowledged.status;if(acknowledged.pts!==null)current=acknowledged.pts;}}
    if(status===null)return wanted?{kind:'request'}:{kind:'not-ready'};
    return {kind:'status',status,pts:current};
   }
  };
 });
}
