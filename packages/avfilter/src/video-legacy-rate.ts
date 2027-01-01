// SPDX-License-Identifier: LGPL-2.1-or-later
// The default activate of pinned FFmpeg libavfilter/avfilter.c (ff_filter_activate_default, filter_frame_to_filter,
// forward_status_change, ff_request_frame_to_filter, ff_request_frame and guess_status_pts) for filters that declare
// filter_frame and request_frame instead of activate: vf_framestep.c, vf_thumbnail.c and vf_tile.c. See ../NOTICE-TILE, ../NOTICE-THUMBNAIL and ../NOTICE-FRAMESTEP.
import {createBufferedRateConverter} from './video-frame-buffer.js';
import type {BufferedFrame,BufferedRateConverter} from './video-frame-buffer.js';
import type {VideoRateConverterOptions,VideoRateOutput} from './video-ops/descriptor.js';
/** One ff_filter_frame call: the output and, when it forwards a consumed frame, that frame, whose ownership passes to the driver. */
export interface LegacyRateOutput<F> {readonly output:VideoRateOutput<F>;readonly owned:BufferedFrame<F>|null}
/**
 * One legacy filter instance. filterFrame takes ownership of one consumed input frame (it keeps, forwards or releases
 * it) and may give one output (filter_frame calling ff_filter_frame). flush is request_frame after ff_request_frame
 * returned the input status: an optional output, and whether the output status follows at once (request_frame returned
 * the status) or only at the next request (request_frame returned 0 after ff_filter_frame).
 */
export interface LegacyRateFilter<F> {
 filterFrame(frame:BufferedFrame<F>):LegacyRateOutput<F>|null;
 flush(status:number):{readonly output:LegacyRateOutput<F>|null;readonly statusAtOnce:boolean};
 /** Frames the filter holds (released on dispose). */
 held():Iterable<BufferedFrame<F>>;
}
/**
 * Runs a legacy filter under the default activate. Each activation consumes queued input frames one at a time through
 * filter_frame until one gives an output; with no frame queued, a new input status reaches request_frame through
 * forward_status_change whether or not the output wants a frame, and later activations call request_frame only when the
 * output wants one. The output status carries guess_status_pts: the input link's current pts (the last consumed frame's,
 * replaced by the status timestamp when it has one), null when neither exists. Forwarded frames are released at the
 * next activation.
 */
export function createLegacyRateConverter<F>(name:string,options:VideoRateConverterOptions<F>,scalarBytes:number,build:(release:(frame:BufferedFrame<F>)=>void)=>LegacyRateFilter<F>):BufferedRateConverter<F>{
 return createBufferedRateConverter<F>(name,options,scalarBytes,release=>{
  const filter=build(release);
  let status:number|null=null,current:bigint|null=null,statusNow=false,forwarded:BufferedFrame<F>|null=null;
  const emit=(result:LegacyRateOutput<F>)=>{forwarded=result.owned;return {kind:'frame' as const,output:result.output};};
  return {
   held:()=>[...filter.held(),...(forwarded?[forwarded]:[])],
   step(input,wanted){
    if(forwarded){const done=forwarded;forwarded=null;release(done);}
    if(status===null){
     for(let held=input.take();held;held=input.take()){
      // update_link_current_pts: AV_NOPTS_VALUE leaves the link's current pts unchanged.
      if(held.pts!==-(1n<<63n))current=held.pts;
      const result=filter.filterFrame(held);
      if(result)return emit(result);
     }
     const acknowledged=input.acknowledge();
     if(acknowledged){
      status=acknowledged.status;if(acknowledged.pts!==null)current=acknowledged.pts;
      // forward_status_change: request_frame runs once now, whatever the output wants.
      const flush=filter.flush(status);statusNow=flush.statusAtOnce||flush.output===null;
      if(flush.output)return emit(flush.output);
     }
    }
    if(status!==null)return statusNow||wanted?{kind:'status',status,pts:current}:{kind:'not-ready'};
    return wanted?{kind:'request'}:{kind:'not-ready'};
   }
  };
 });
}
