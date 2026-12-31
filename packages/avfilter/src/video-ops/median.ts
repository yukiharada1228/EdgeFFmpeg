// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_median.c, median_template.c and median.h. See ../../NOTICE-MEDIAN.
import {compileExpression,pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterIntegerOption} from '../activation/integer-option.js';
import type {FilterToken} from '../filter-topology.js';
import {filterFloatOption} from './options.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
export type MedianStep={readonly name:'median';readonly radius:number;readonly planes:number;readonly radiusV:number;readonly percentile:number};
/** The activation configuration: the same options plus the generic enable= timeline (AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC). */
export type TimedMedianStep=MedianStep&{readonly enableExpression?:string};
export class VideoMedianError extends Error {}
/** The pinned vf_median.c pix_fmts in declared order (native-endian names). Unlike the vf_neighbor.c list it places gray and
 * gray9 right after gbrp/gbrap and has no yuv440p10, gbrap14 or yuva4xxp12 beyond yuva422p12/yuva444p12. */
export const medianPixelFormats:readonly string[]=Object.freeze('yuva444p yuv444p yuv440p yuvj444p yuvj440p yuva422p yuv422p yuva420p yuv420p yuvj422p yuvj420p yuvj411p yuv411p yuv410p gbrp gbrap gray gray9le yuv420p9le yuv422p9le yuv444p9le gbrp9le yuva420p9le yuva422p9le yuva444p9le yuv420p10le yuv422p10le yuv444p10le yuv420p12le yuv422p12le yuv444p12le yuv440p12le yuv420p14le yuv422p14le yuv444p14le yuv420p16le yuv422p16le yuv444p16le yuva420p10le yuva422p10le yuva444p10le yuva422p12le yuva444p12le yuva420p16le yuva422p16le yuva444p16le gbrp10le gbrp12le gbrp14le gbrp16le gbrap10le gbrap12le gbrap16le gray10le gray12le gray14le gray16le'.split(' '));
/** The eight-bit planar members with frame storage here; every other member (the 9..16-bit filter_plane_N, gbrap, yuva444p,
 * yuva422p, yuv440p, yuv411p, yuv410p) is refused at plan time. */
export const medianExecutableFormats:readonly string[]=Object.freeze(medianPixelFormats.filter(executableFormat));
/** median_options in declaration order, which is also the shorthand order. */
const keys=['radius','planes','radiusV','percentile'] as const;
const ranges={radius:{min:1,max:127,defaultValue:1},planes:{min:0,max:15,defaultValue:15},radiusV:{min:0,max:127,defaultValue:0}} as const;
/** Options as av_opt_set applies them. enable= is accepted only by the activation parser (timeline), which validates the
 * expression with the t/n/w/h constants as avfilter_init_dict does; the scoped parser refuses it. */
export function parseMedianOptions(options:string|null,timeline=false):TimedMedianStep{
 const values={radius:1,planes:15,radiusV:0,percentile:0.5};let enableExpression:string|undefined;
 for(const option of filterOptions(options,keys)){
  if(option.key==='radius'||option.key==='planes'||option.key==='radiusV'){
   try{values[option.key]=filterIntegerOption(option.value,ranges[option.key]);}catch(error){throw new VideoFilterParseError(`Invalid median ${option.key}: ${(error as Error).message}`);}
  }else if(option.key==='percentile')values.percentile=filterFloatOption(option.value,{min:0,max:1,defaultValue:0.5},'median percentile');
  else if(option.key==='enable'){
   if(!timeline)throw new VideoFilterParseError('Median timeline expressions are only implemented on the activation (actor and producer) schedulers');
   try{compileExpression(option.value,{numericProfile:'linux-x64',constants:['t','n','w','h']});}catch(error){throw new VideoFilterParseError(`Invalid median enable expression: ${(error as Error).message}`);}
   enableExpression=option.value;
  }else throw new VideoFilterParseError('Unsupported median option');
 }
 return Object.freeze({name:'median',...values,...(enableExpression===undefined?{}:{enableExpression})});
}
const checkStep=(step:MedianStep)=>{
 if(!step||step.name!=='median'||!Number.isInteger(step.radius)||step.radius<1||step.radius>127||!Number.isInteger(step.planes)||step.planes<0||step.planes>15||!Number.isInteger(step.radiusV)||step.radiusV<0||step.radiusV>127||typeof step.percentile!=='number'||!(step.percentile>=0&&step.percentile<=1)||Math.fround(step.percentile)!==step.percentile)throw new VideoMedianError('Invalid median settings');
};
/** config_input + check_params for one configured shape: radiusV defaults to radius, then both are clipped (persistently, in
 * plane order) against every plane selected by the mask, and t = (2*radius*radiusV + radiusV + radius) * 2.f * percentile in
 * float32, truncated to int. Plane sizes are AV_CEIL_RSHIFT of the frame size, as pixelLayout gives them. */
export function medianParameters(step:MedianStep,planes:readonly {readonly width:number;readonly height:number}[]):{readonly radius:number;readonly radiusV:number;readonly t:number}{
 let radius=step.radius,radiusV=step.radiusV||step.radius;
 for(const [index,plane]of planes.entries()){
  if(!(step.planes&1<<index))continue;
  if(plane.width<radius*2+1)radius=Math.trunc((plane.width-1)/2);
  if(plane.height<radiusV*2+1)radiusV=Math.trunc((plane.height-1)/2);
 }
 const f=Math.fround;
 return Object.freeze({radius,radiusV,t:Math.trunc(f(f(f(2*radius*radiusV+radiusV+radius)*2)*step.percentile))});
}
function medianLayout(pixelFormat:string,width:number,height:number){
 const layout=pixelLayout(pixelFormat,width,height);
 if(!medianExecutableFormats.includes(layout.pixelFormat))throw new VideoMedianError('Median pixel format is not supported');
 return layout;
}
/** The 16-bit luc[] column cursors reach width + radius; native's uint16 arithmetic would wrap (and its rebuild loop never end)
 * past 65535, so such planes are refused instead of guessed. */
const checkColumns=(planes:readonly {readonly width:number}[],selected:number,radius:number)=>{
 for(const [index,plane]of planes.entries())if(selected&1<<index&&plane.width+radius>65535)throw new VideoMedianError('Median plane width exceeds the 16-bit histogram column range');
};
const SHIFT=4,BINS=16,MASK=15;
/** filter_plane_8 of median_template.c as job 0 of one slice: the column histograms (cfine/ccoarse, uint16 bins) start with
 * radiusV+1 copies of row 0 plus rows 0..radiusV-1; each output row drops row max(0,i-radiusV-1) and adds row
 * min(h-1,i+radiusV), then the Perreault-Hebert two-level window walks the columns with replicated edges, keeping the fine
 * histograms of the coarse bins lazily (luc[]). Every bin is a uint16 and every cursor a uint16 exactly as in C. Later slice
 * jobs start from 2*radiusV+1 real rows at least radiusV+1 below the top (nb_threads is bounded by planeheight[1]/(radiusV+1)),
 * which is the same window, so one job gives the bytes of any thread count. */
export function medianPlane8(src:Uint8Array,srcStride:number,dst:Uint8Array,dstOffset:number,dstStride:number,width:number,height:number,radius:number,radiusV:number,t:number,cfine:Uint16Array,ccoarse:Uint16Array,signal?:AbortSignal):void{
 cfine.fill(0,0,BINS*BINS*width);ccoarse.fill(0,0,BINS*width);
 const fineBin=(value:number,column:number)=>BINS*(width*(value>>SHIFT)+column)+(value&MASK),coarseBin=(column:number,value:number)=>BINS*column+(value>>SHIFT);
 for(let i=0;i<width;i++){const v=src[i]!;const fb=fineBin(v,i),cb=coarseBin(i,v);cfine[fb]=cfine[fb]!+radiusV+1;ccoarse[cb]=ccoarse[cb]!+radiusV+1;}
 for(let i=0;i<radiusV;i++){const row=i*srcStride;for(let j=0;j<width;j++){const v=src[row+j]!,fb=fineBin(v,j),cb=coarseBin(j,v);cfine[fb]=cfine[fb]!+1;ccoarse[cb]=ccoarse[cb]!+1;}}
 const coarse=new Uint16Array(BINS),fine=new Uint16Array(BINS*BINS),luc=new Uint16Array(BINS);
 const hadd=(dst:Uint16Array,dstAt:number,from:Uint16Array,at:number)=>{for(let b=0;b<BINS;b++)dst[dstAt+b]=dst[dstAt+b]!+from[at+b]!;};
 const hsub=(dst:Uint16Array,dstAt:number,from:Uint16Array,at:number)=>{for(let b=0;b<BINS;b++)dst[dstAt+b]=dst[dstAt+b]!-from[at+b]!;};
 const hmuladd=(dst:Uint16Array,dstAt:number,from:Uint16Array,at:number,factor:number)=>{for(let b=0;b<BINS;b++)dst[dstAt+b]=dst[dstAt+b]!+factor*from[at+b]!;};
 for(let i=0;i<height;i++){
  signal?.throwIfAborted();
  coarse.fill(0);fine.fill(0);luc.fill(0);
  let p=Math.max(0,i-radiusV-1)*srcStride;
  for(let j=0;j<width;j++){const v=src[p+j]!,fb=fineBin(v,j),cb=coarseBin(j,v);cfine[fb]=cfine[fb]!-1;ccoarse[cb]=ccoarse[cb]!-1;}
  p=Math.min(height-1,i+radiusV)*srcStride;
  for(let j=0;j<width;j++){const v=src[p+j]!,fb=fineBin(v,j),cb=coarseBin(j,v);cfine[fb]=cfine[fb]!+1;ccoarse[cb]=ccoarse[cb]!+1;}
  hmuladd(coarse,0,ccoarse,0,radius);
  for(let j=0;j<radius;j++)hadd(coarse,0,ccoarse,BINS*j);
  for(let k=0;k<BINS;k++)hmuladd(fine,BINS*k,cfine,BINS*width*k,2*radius+1);
  const target=dstOffset+i*dstStride;
  for(let j=0;j<width;j++){
   let sum=0,k:number;
   hadd(coarse,0,ccoarse,BINS*Math.min(j+radius,width-1));
   for(k=0;k<BINS;k++){sum+=coarse[k]!;if(sum>t){sum-=coarse[k]!;break;}}
   if(k>=BINS)throw new VideoMedianError('Median coarse histogram exhausted');
   if(luc[k]!<=j-radius){
    fine.fill(0,BINS*k,BINS*k+BINS);
    for(luc[k]=j-radius;luc[k]!<Math.min(j+radius+1,width);luc[k]=luc[k]!+1)hadd(fine,BINS*k,cfine,BINS*(width*k+luc[k]!));
    if(luc[k]!<j+radius+1){hmuladd(fine,BINS*k,cfine,BINS*(width*k+width-1),j+radius+1-width);luc[k]=j+radius+1;}
   }else{
    for(;luc[k]!<j+radius+1;luc[k]=luc[k]!+1){
     hsub(fine,BINS*k,cfine,BINS*(width*k+Math.max(luc[k]!-2*radius-1,0)));
     hadd(fine,BINS*k,cfine,BINS*(width*k+Math.min(luc[k]!,width-1)));
    }
   }
   hsub(coarse,0,ccoarse,BINS*Math.max(j-radius,0));
   let b:number;
   for(b=0;b<BINS;b++){sum+=fine[BINS*k+b]!;if(sum>t){dst[target+j]=BINS*k+b;break;}}
   if(b>=BINS)throw new VideoMedianError('Median fine histogram exhausted');
  }
 }
}
/** filter_frame + filter_slice: config_input's parameters from the frame shape, then per plane either av_image_copy_plane
 * (planes bit clear) or filter_plane_8 into owned tight planes. */
export function medianVideoFrame(frame:VideoFrameData,step:MedianStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();checkStep(step);
 const layout=medianLayout(frame.pixelFormat,frame.width,frame.height);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new VideoMedianError('Median frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new VideoMedianError('Invalid median plane count');
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index];
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(input.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new VideoMedianError('Invalid median plane stride or storage');
  resident+=BigInt(input.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new VideoMedianError('Median input plane storage exceeds allocation limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new VideoMedianError('Invalid median timestamp time base');
 const {radius,radiusV,t}=medianParameters(step,layout.planes);checkColumns(layout.planes,step.planes,radius);
 const data=new Uint8Array(layout.bytes),filtered=layout.planes.filter((_,index)=>step.planes&1<<index),widest=Math.max(0,...filtered.map(plane=>plane.width));
 // s->fine_size and s->coarse_size: BINS*BINS*w and BINS*w uint16 bins, sized by the widest filtered plane.
 const cfine=new Uint16Array(BINS*BINS*widest),ccoarse=new Uint16Array(BINS*widest);
 for(const [index,plane]of layout.planes.entries()){
  const src=frame.planes[index]!,stride=frame.linesizes[index]!;
  if(!(step.planes&1<<index)){for(let y=0;y<plane.height;y++){signal?.throwIfAborted();data.set(src.subarray(y*stride,y*stride+plane.width),plane.offset+y*plane.rowBytes);}continue;}
  medianPlane8(src,stride,data,plane.offset,plane.rowBytes,plane.width,plane.height,radius,radiusV,t,cfine,ccoarse,signal);
 }
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
const scoped=(step:TimedMedianStep):MedianStep=>step.enableExpression===undefined?step:Object.freeze({name:step.name,radius:step.radius,planes:step.planes,radiusV:step.radiusV,percentile:step.percentile});
/** A stateless frame operator. enable= (TIMELINE_GENERIC) runs on the activation schedulers, where a disabled frame passes
 * through unchanged as ff_filter_frame_framed does; the scoped paths and the pull scheduler refuse it before output. Runtime
 * commands (native process_command re-running check_params) are refused. */
export const medianOperator=defineVideoOperator<MedianStep,TimedMedianStep>({name:'median',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,timeline:true,examples:['median','median=radius=2:percentile=0.25','median=3:1:1:0.9','format=gbrp,median=planes=5,hflip'],
 parse:(token:FilterToken)=>singlePad(scoped(parseMedianOptions(token.options))),
 parseTimed:(token:FilterToken)=>singlePad(parseMedianOptions(token.options,true)),
 formats:()=>medianPixelFormats,
 geometry:(step,[input])=>{if(!input)throw new VideoMedianError('median needs one input');const layout=medianLayout(input.format,input.width,input.height);checkColumns(layout.planes,step.planes,medianParameters(step,layout.planes).radius);return {width:input.width,height:input.height};},
 frame:(frame,step,options)=>medianVideoFrame(frame,scoped(step),options),
 actorFrame:(frame,step,context)=>context.enabled(frame)?medianVideoFrame(frame,scoped(step),{maxFrameBytes:context.maxFrameBytes}):frame});
