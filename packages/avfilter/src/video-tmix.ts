// SPDX-License-Identifier: LGPL-2.1-or-later
// Temporal mixing adapted from pinned FFmpeg libavfilter/vf_mix.c (parse_weights, config_output, mix_frames with
// FAST_TMIX_SLICE and MIX_SLICE at depth 8, tmix_filter_frame) under the default activate of libavfilter/avfilter.c.
// Copyright (c) 2017 Paul B Mahol. See ../NOTICE-TMIX.
import {pixelLayout,videoStoragePixelFormat} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {NOPTS,createBufferedRateConverter} from './video-frame-buffer.js';
import type {BufferedFrame,BufferedRateConverter} from './video-frame-buffer.js';
import type {VideoRateActivation,VideoRateConverterOptions} from './video-ops/descriptor.js';
import {negotiableDescriptors} from './video-ops/formats.js';
export class VideoTmixError extends Error {}
/** The configured mix: frame count, parsed weights (binary32, one per frame), wfactor, the fast flag and the planes mask. */
export interface TmixSettings {readonly frames:number;readonly weights:readonly number[];readonly wfactor:number;readonly fast:boolean;readonly planes:number}
const f=Math.fround;
/**
 * parse_weights after the weights string has been split and scanned: the listed weights are summed in float, the last
 * one fills the remaining frames, fast stays set while every listed weight equals the first, and a nonzero scale replaces
 * wfactor (clearing fast unless it equals 1.f / wfactor); scale 0 makes wfactor 1 / sum in float.
 */
export function tmixSettings(frames:number,listed:readonly number[],scale:number,planes:number):TmixSettings{
 if(!Number.isInteger(frames)||frames<1||frames>1024||listed.some(weight=>f(weight)!==weight)||f(scale)!==scale||!Number.isInteger(planes))throw new VideoTmixError('Invalid tmix settings');
 let fast=true,wfactor=0;const weights:number[]=[];let last=0;
 for(let i=0;i<Math.min(frames,listed.length);i++){weights[i]=listed[i]!;wfactor=f(wfactor+weights[i]!);if(i>0)fast&&=weights[i]===weights[0];last=i;}
 for(let i=weights.length;i<frames;i++){weights[i]=weights[last]??0;wfactor=f(wfactor+weights[i]!);}
 if(scale===0)wfactor=f(1/wfactor);
 else{if(scale!==f(1/wfactor))fast=false;wfactor=scale;}
 return Object.freeze({frames,weights:Object.freeze(weights),wfactor,fast,planes});
}
/** The eight-bit storage layouts whose planes mix_frames processes byte by byte (av_pix_fmt_count_planes planes,
 * av_image_fill_linesizes widths, AV_CEIL_RSHIFT chroma heights); pixelLayout gives the same geometry. */
export const tmixStorageFormats:readonly string[]=Object.freeze(['yuv420p','rgb24','bgr24','yuv422p','yuv444p','gray','nv12','nv21','argb','rgba','abgr','bgra','yuva420p','gbrp','rgb8','bgr8','rgb4_byte','bgr4_byte']);
/** comp[0].depth of a storage layout. */
export function tmixDepth(format:string):number{
 const storage=videoStoragePixelFormat(format),descriptor=negotiableDescriptors.find(entry=>entry.name===storage);
 if(!descriptor||!tmixStorageFormats.includes(storage))throw new VideoTmixError(`tmix in pixel format ${format} is not implemented`);
 return descriptor.depths[0]!;
}
/** fmaf(a, b, c) of the contracted val += src * weights[i] (fmadd in the reference vf_mix.o): the product of a sample and
 * a binary32 weight is exact in binary64, so an exact binary64 sum needs one float rounding, else the software FMA. */
const fmaf=(a:number,b:number,c:number)=>{
 const p=a*b,s=p+c,bv=s-p,error=(p-(s-bv))+(c-bv);
 return error===0||!Number.isFinite(s)?f(s):fusedMultiplyAdd(a,b,c,24);
};
/** lrintf on arm64 (frintx, then fcvtzs to int64 saturating, NaN to 0), narrowed to the int argument of av_clip_uint8. */
export function tmixLrintf(value:number):number{
 if(Number.isNaN(value))return 0;
 if(value>=2**63)return -1;
 if(value< -(2**63))return 0;
 const floor=Math.floor(value),diff=value-floor,rounded=diff>0.5||diff===0.5&&floor%2!==0?floor+1:floor;
 return Math.abs(rounded)<2**31?rounded+0:Number(BigInt.asIntN(32,BigInt(rounded)));
}
const clip8=(value:number)=>value<0?0:value>255?255:value;
/** Per-plane sums of the fast path (uint16 at depth 8, row stride linesizes[p]), kept across frames. */
export type TmixSums=Uint16Array[];
export function tmixSums(format:string,width:number,height:number):TmixSums{
 return pixelLayout(videoStoragePixelFormat(format),width,height).planes.map(plane=>new Uint16Array(plane.bytes));
}
export const tmixSumBytes=(format:string,width:number,height:number)=>2*pixelLayout(videoStoragePixelFormat(format),width,height).bytes;
/**
 * mix_frames over the frames (oldest first) at depth 8. Planes outside the mask copy frames[0]. With tmix's fast flag, each
 * sample adds the newest frame into the running uint16 sum (times frames while only one unique frame has arrived), outputs
 * (sum + frames / 2) / frames and subtracts frames[max(0, frames - unique)]; otherwise the binary32 weighted sum (one fmadd
 * per frame, in frame order) is multiplied by wfactor, lrintf-rounded and clipped to 0..255. Rows are independent, so the
 * slice count changes no byte.
 */
export function tmixVideoFrame(frames:readonly VideoFrameData[],settings:TmixSettings,sums:TmixSums,unique:number,options:{readonly maxFrameBytes:number;readonly signal?:AbortSignal}):VideoFrameData{
 options.signal?.throwIfAborted();
 const n=settings.frames,first=frames[0];
 if(!first||frames.length!==n||!Number.isInteger(unique)||unique<1||unique>n)throw new VideoTmixError('tmix needs one frame per mixed position');
 tmixDepth(first.pixelFormat);
 const layout=pixelLayout(videoStoragePixelFormat(first.pixelFormat),first.width,first.height);
 if(!Number.isSafeInteger(options.maxFrameBytes)||options.maxFrameBytes<1||layout.bytes>options.maxFrameBytes)throw new VideoTmixError('tmix frame exceeds allocation limit');
 if(sums.length!==layout.planes.length||sums.some((sum,index)=>sum.length!==layout.planes[index]!.bytes))throw new VideoTmixError('Invalid tmix sums');
 for(const frame of frames){
  if(frame.pixelFormat!==first.pixelFormat||frame.width!==first.width||frame.height!==first.height)throw new VideoTmixError('tmix input frames differ in format or size');
  if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new VideoTmixError('Invalid tmix plane count');
  for(const [index,plane]of layout.planes.entries()){const data=frame.planes[index],stride=frame.linesizes[index];
   if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||data.length<stride!*(plane.height-1)+plane.rowBytes)throw new VideoTmixError('Invalid tmix plane stride or storage');}
 }
 const data=new Uint8Array(layout.bytes),{weights,wfactor,planes}=settings,idx=Math.max(0,n-unique),mult=idx===n-1?n:1,round=n>>1;
 for(const [p,plane]of layout.planes.entries()){
  const width=plane.rowBytes;
  if(!(1<<p&planes)){const src=frames[0]!.planes[p]!,stride=frames[0]!.linesizes[p]!;for(let y=0;y<plane.height;y++)data.set(src.subarray(y*stride,y*stride+width),plane.offset+y*width);continue;}
  if(settings.fast){
   const sum=sums[p]!,old=frames[idx]!,next=frames[n-1]!,o0=old.planes[p]!,s0=old.linesizes[p]!,o1=next.planes[p]!,s1=next.linesizes[p]!;
   for(let y=0;y<plane.height;y++){
    options.signal?.throwIfAborted();const row=y*width,r0=y*s0,r1=y*s1,out=plane.offset+row;
    for(let x=0;x<width;x++){
     const value=(sum[row+x]!+o1[r1+x]!*mult)&0xffff;
     data[out+x]=Math.trunc((value+round)/n)&255;
     sum[row+x]=value-o0[r0+x]!;
    }
   }
   continue;
  }
  const sources=frames.map(frame=>frame.planes[p]!),strides=frames.map(frame=>frame.linesizes[p]!);
  for(let y=0;y<plane.height;y++){
   options.signal?.throwIfAborted();const out=plane.offset+y*width;
   for(let x=0;x<width;x++){
    let val=0;
    for(let i=0;i<n;i++)val=fmaf(sources[i]![y*strides[i]!+x]!,weights[i]!,val);
    data[out+x]=clip8(tmixLrintf(f(val*wfactor)));
   }
  }
 }
 return {width:first.width,height:first.height,pixelFormat:first.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:null,metadata:{}};
}
/** frames, nb_frames, nb_unique_frames, the link's current pts and the fast-path sums are accounted separately. */
export const tmixScalarBytes=64;
/**
 * One vf_tmix instance under the default activate. frames=1 passes every frame through unchanged. Otherwise the first
 * frame fills every position (av_frame_clone references), later frames shift the window, and each arriving frame yields a
 * fresh ff_get_video_buffer frame (no copied properties: duration 0) with the newest frame's pts. No request_frame: the
 * input status reaches the output unchanged, with the link's current pts.
 */
export function createTmixConverter<F>(settings:TmixSettings,options:VideoRateConverterOptions<F>={}):BufferedRateConverter<F>{
 if(!options.video)throw new Error('tmix converter needs the pixel data of pushed frames');
 const video=options.video,maxFrameBytes=options.maxFrameBytes,geometry=options.geometry;
 if(maxFrameBytes===undefined||!geometry)throw new Error('tmix converter needs the output geometry and a frame allocation bound');
 const passthrough=settings.frames===1;
 if(!passthrough)tmixDepth(geometry.format);
 const sums=passthrough?[]:tmixSums(geometry.format,geometry.width,geometry.height);
 return createBufferedRateConverter<F>('tmix',options,tmixScalarBytes+(passthrough?0:tmixSumBytes(geometry.format,geometry.width,geometry.height)),release=>{
  const window:BufferedFrame<F>[]=[],forwarded:BufferedFrame<F>[]=[];
  let unique=0,status:number|null=null,current:bigint|null=null;
  const drop=()=>{for(const held of forwarded.splice(0))release(held);};
  return {
   held:()=>[...new Set([...window,...forwarded])],
   step(input,wanted):VideoRateActivation<F>{
    drop();
    if(status===null){
     const held=input.take();
     if(held){
      if(held.pts!==NOPTS)current=held.pts;
      if(passthrough){forwarded.push(held);return {kind:'frame',output:{frame:held.frame,pts:held.pts,duration:null}};}
      if(window.length<settings.frames){window.push(held);unique++;while(window.length<settings.frames)window.push(window[window.length-1]!);}
      else{unique=Math.min(unique+1,settings.frames);const old=window.shift()!;window.push(held);if(!window.includes(old))release(old);}
      const out=tmixVideoFrame(window.map(slot=>video(slot.frame)),settings,sums,unique,{maxFrameBytes,...(options.signal?{signal:options.signal}:{})});
      return {kind:'frame',output:{generated:out,pts:held.pts,duration:0n}};
     }
     const acknowledged=input.acknowledge();if(acknowledged){status=acknowledged.status;if(acknowledged.pts!==null)current=acknowledged.pts;}
    }
    if(status===null)return wanted?{kind:'request'}:{kind:'not-ready'};
    return {kind:'status',status,pts:current};
   }
  };
 });
}
