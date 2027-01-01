// SPDX-License-Identifier: LGPL-2.1-or-later
// Histogram-based frame selection adapted from pinned FFmpeg libavfilter/vf_thumbnail.c (frame_sum_square_err,
// get_best_frame, get_hist8, do_slice, filter_frame, request_frame, config_props).
// Copyright (c) 2011 Smartjog S.A.S, Clément Bœsch. See ../NOTICE-THUMBNAIL.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {createLegacyRateConverter} from './video-legacy-rate.js';
import type {BufferedFrame,BufferedRateConverter} from './video-frame-buffer.js';
import type {VideoRateConverterOptions} from './video-ops/descriptor.js';
/** HIST_SIZE: three 256-bin channel histograms. */
export const THUMBNAIL_HIST_SIZE=3*256;
/** Packed RGB layouts of do_slice: bytes per pixel and the byte offset of the first of the three histogrammed channels
 * (RGB24/BGR24 from byte 0, RGBA/BGRA from 0, ARGB/ABGR from 1). */
const packed:Readonly<Record<string,readonly [step:number,offset:number]>>=Object.freeze({rgb24:[3,0],bgr24:[3,0],rgba:[4,0],bgra:[4,0],argb:[4,1],abgr:[4,1]});
/** The planar eight-bit layouts with frame storage here; s->planes excludes the alpha plane. */
const planar:Readonly<Record<string,number>>=Object.freeze({gray:1,yuv420p:3,yuv422p:3,yuv444p:3,yuvj420p:3,yuvj422p:3,yuvj444p:3,yuva420p:3,gbrp:3});
export const thumbnailExecutableFormats:readonly string[]=Object.freeze([...Object.keys(packed),...Object.keys(planar)]);
/**
 * do_slice over the whole frame (the integer sums do not depend on the slice count): for packed RGB, one histogram per
 * channel from the pixel's first three colour bytes; otherwise get_hist8 over each non-alpha plane into histogram
 * plane*256.
 */
export function thumbnailHistogram(frame:VideoFrameData):Int32Array{
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),hist=new Int32Array(THUMBNAIL_HIST_SIZE),pack=packed[layout.pixelFormat];
 const format=frame.pixelFormat;
 if(pack){
  const [step,offset]=pack,data=frame.planes[0]!,stride=frame.linesizes[0]!;
  for(let y=0;y<frame.height;y++){const row=y*stride+offset;for(let x=0;x<frame.width;x++){const p=row+x*step;hist[data[p]!]!++;hist[256+data[p+1]!]!++;hist[512+data[p+2]!]!++;}}
  return hist;
 }
 const planes=planar[format]??planar[layout.pixelFormat];
 if(planes===undefined)throw new Error(`thumbnail pixel format ${format} is not supported`);
 for(let p=0;p<planes;p++){
  const plane=layout.planes[p]!,data=frame.planes[p]!,stride=frame.linesizes[p]!,base=p*256;
  for(let y=0;y<plane.height;y++){const row=y*stride;for(let x=0;x<plane.rowBytes;x++)hist[base+data[row+x]!]!++;}
 }
 return hist;
}
/**
 * get_best_frame: the binary64 average histogram (each bin summed over the batch in frame order, then divided by the
 * count), then the first frame with the smallest binary64 sum of squared differences (a later frame wins only when
 * strictly smaller).
 */
export function thumbnailBestFrame(histograms:readonly Int32Array[]):number{
 const count=histograms.length,average=new Float64Array(THUMBNAIL_HIST_SIZE);
 for(let j=0;j<THUMBNAIL_HIST_SIZE;j++){let sum=0;for(let i=0;i<count;i++)sum+=histograms[i]![j]!;average[j]=sum/count;}
 let best=0,minimum=-1;
 for(let i=0;i<count;i++){
  let error=0;const hist=histograms[i]!;
  for(let j=0;j<THUMBNAIL_HIST_SIZE;j++){const difference=average[j]!-hist[j]!;error+=difference*difference;}
  if(i===0||error<minimum){best=i;minimum=error;}
 }
 return best;
}
/** Per cached frame: the AVFrame pointer and its int histogram[HIST_SIZE]. */
export const thumbnailFrameBytes=8+4*THUMBNAIL_HIST_SIZE;
/**
 * One vf_thumbnail instance: filter_frame caches each frame with its histogram and, when n frames are cached, forwards
 * the best one unchanged and frees the others; at EOF request_frame forwards the best of a partial batch and the output
 * status follows at once. The converter holds at most n frames against the state budget.
 */
export function createThumbnailConverter<F>(n:number,options:VideoRateConverterOptions<F>):BufferedRateConverter<F>{
 if(!options.video)throw new Error('thumbnail needs the pixel data of pushed frames');
 const video=options.video;
 return createLegacyRateConverter<F>('thumbnail',{...options,bytes:frame=>(options.bytes?.(frame)??0)+thumbnailFrameBytes},24,release=>{
  let frames:BufferedFrame<F>[]=[],histograms:Int32Array[]=[];
  const best=()=>{
   const index=thumbnailBestFrame(histograms),chosen=frames[index]!;
   const others=frames.filter((_,i)=>i!==index);frames=[];histograms=[];
   for(const other of others)release(other);
   return {output:{frame:chosen.frame,pts:chosen.pts,duration:null},owned:chosen};
  };
  return {
   held:()=>frames,
   filterFrame(frame){
    frames.push(frame);
    histograms.push(thumbnailHistogram(video(frame.frame)));
    options.signal?.throwIfAborted();
    return frames.length<n?null:best();
   },
   flush:status=>({output:status===-541478725&&frames.length?best():null,statusAtOnce:true})
  };
 });
}
