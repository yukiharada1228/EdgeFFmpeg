// SPDX-License-Identifier: LGPL-2.1-or-later
// Shared frame plumbing of the keying and alpha-plane ports (pinned libavfilter/vf_chromakey.c, vf_hsvkey.c,
// vf_lumakey.c, vf_despill.c, vf_alphamerge.c, vf_extractplanes.c) and the generic enable= option of avfilter.c.
// See ../../NOTICE-KEYING.
import {compileExpression,pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {VideoFilterParseError} from './descriptor.js';
import {slicePosition} from './quality-metric.js';
export {slicePosition};
export type PixelLayout=ReturnType<typeof pixelLayout>;
/** A validated input frame and an owned tight copy of every plane (AVFILTERPAD_FLAG_NEEDS_WRITABLE filters edit the
 * copy in place, as ff_inlink_make_frame_writable gives them one). */
export interface OwnedFrame {readonly layout:PixelLayout;readonly data:Uint8Array;readonly planes:readonly Uint8Array[];readonly strides:readonly number[]}
/** Checks the frame against its layout, the allowed storage formats and the allocation bound. */
export function checkFrame(frame:VideoFrameData,allowed:readonly string[],maxFrameBytes:number,label:string):PixelLayout{
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);
 if(!allowed.includes(layout.pixelFormat))throw new Error(`${label} pixel format is not supported`);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error(`${label} frame exceeds allocation limit`);
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error(`Invalid ${label} plane count`);
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){
  const data=frame.planes[index],stride=frame.linesizes[index];
  if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(data.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error(`Invalid ${label} plane stride or storage`);
  resident+=BigInt(data.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new Error(`${label} input plane storage exceeds allocation limit`);
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error(`Invalid ${label} timestamp time base`);
 return layout;
}
/** The owned tight copy of a checked frame. */
export function ownedCopy(frame:VideoFrameData,layout:PixelLayout,signal?:AbortSignal):OwnedFrame{
 const data=new Uint8Array(layout.bytes);
 for(const [index,plane]of layout.planes.entries()){
  const source=frame.planes[index]!,stride=frame.linesizes[index]!;
  for(let y=0;y<plane.height;y++){signal?.throwIfAborted();data.set(source.subarray(y*stride,y*stride+plane.rowBytes),plane.offset+y*plane.rowBytes);}
 }
 return {layout,data,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),strides:layout.planes.map(plane=>plane.rowBytes)};
}
/** The output frame of an owned copy: tight planes, the input timestamp and metadata (plus any extra entries). */
export function ownedFrame(frame:VideoFrameData,owned:OwnedFrame,metadata?:Readonly<Record<string,unknown>>):VideoFrameData{
 return {width:frame.width,height:frame.height,pixelFormat:owned.layout.pixelFormat,planes:[...owned.planes],linesizes:[...owned.strides],pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata,...metadata}};
}
/** The slice count of ff_filter_execute(..., FFMIN(frame->height, ff_filter_get_nb_threads(ctx))). */
export const sliceJobs=(height:number,threads:number|undefined)=>{const count=threads===undefined||!Number.isSafeInteger(threads)||threads<1?1:threads;return Math.max(1,Math.min(height,count));};
/** The generic enable= option (AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC): the activation parser validates the expression
 * with the t/n/w/h constants as avfilter_init_dict does; the scoped parsers refuse it. */
export function enableOption(value:string,timeline:boolean,filter:string):string{
 const title=filter[0]!.toUpperCase()+filter.slice(1);
 if(!timeline)throw new VideoFilterParseError(`${title} timeline expressions are only implemented on the activation (actor and producer) schedulers`);
 try{compileExpression(value,{numericProfile:'linux-x64',constants:['t','n','w','h']});}catch(error){throw new VideoFilterParseError(`Invalid ${filter} enable expression: ${(error as Error).message}`);}
 return value;
}
/** The scoped configuration of a step parsed with an enable= expression. */
export function withoutTimeline<S extends {readonly enableExpression?:string}>(step:S):Omit<S,'enableExpression'>{
 if(step.enableExpression===undefined)return step;
 return Object.freeze(Object.fromEntries(Object.entries(step).filter(([key])=>key!=='enableExpression'))) as Omit<S,'enableExpression'>;
}
