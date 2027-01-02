// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_edgedetect.c, edge_common.c and edge_template.c (DEPTH 8). See ../../NOTICE-EDGEDETECT.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import type {FilterToken} from '../filter-topology.js';
import {defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {applyingError,genericFilterOptions,nativeDoubleOption,nativeFlagsOption,nativeIntOption,nativeOptionError,optionRefusal} from './native-options.js';
export type EdgedetectMode=0|1|2;
export type EdgedetectStep={readonly name:'edgedetect';readonly high:number;readonly low:number;readonly highU8:number;readonly lowU8:number;readonly mode:EdgedetectMode;readonly planes:number};
const MODE_WIRES=0,MODE_COLORMIX=1,MODE_CANNY=2;
/** query_formats: wires_pix_fmts, colormix_pix_fmts and canny_pix_fmts, all of which have frame storage here. */
export const edgedetectPixelFormats:Readonly<Record<EdgedetectMode,readonly string[]>>=Object.freeze({
 [MODE_WIRES]:Object.freeze(['gray']),
 [MODE_COLORMIX]:Object.freeze(['gbrp','gray']),
 [MODE_CANNY]:Object.freeze(['yuv420p','yuv422p','yuv444p','gbrp','gray']),
});
const modeConstants={wires:MODE_WIRES,colormix:MODE_COLORMIX,canny:MODE_CANNY};
/** PLANE_Y/G 0x1, PLANE_U/B 0x2, PLANE_V/R 0x4 (PLANE_A is not an option constant). */
const planeConstants={y:1,u:2,v:4,r:4,g:1,b:2};
/** edgedetect_options in declaration order, which is also the shorthand order; options apply in order, later values win. */
export function parseEdgedetectOptions(options:string|null):EdgedetectStep{
 let high=50/255,low=20/255,mode:EdgedetectMode=MODE_WIRES,planes=7;
 for(const option of filterOptions(options,['high','low','mode','planes'],rest=>nativeOptionError(`No option name near '${rest}'`,234))){
  switch(option.key){
   case 'high':high=nativeDoubleOption('edgedetect','high',option.value,{min:0,max:1,defaultValue:50/255});break;
   case 'low':low=nativeDoubleOption('edgedetect','low',option.value,{min:0,max:1,defaultValue:20/255});break;
   case 'mode':mode=nativeIntOption('edgedetect','mode',option.value,{min:0,max:2,defaultValue:MODE_WIRES,constants:modeConstants}) as EdgedetectMode;break;
   case 'planes':planes=nativeFlagsOption('edgedetect','planes',option.value,planes,{min:1,max:7,defaultValue:7,constants:planeConstants});break;
   case 'enable':throw optionRefusal('Edgedetect timeline expressions are not implemented');
   default:if(genericFilterOptions.includes(option.key))throw optionRefusal(`edgedetect generic option ${option.key} is not implemented`);throw applyingError('edgedetect',option.key,'Option not found');
  }
 }
 // init: low_u8 = low * 255. + .5 and high_u8 likewise, converted to uint8_t by truncation.
 return Object.freeze({name:'edgedetect',high,low,highU8:Math.trunc(high*255+0.5),lowU8:Math.trunc(low*255+0.5),mode,planes});
}
const DIRECTION_45UP=0,DIRECTION_45DOWN=1,DIRECTION_HORIZONTAL=2,DIRECTION_VERTICAL=3;
/** get_rounded_direction: gy scaled by 2^16 against round(tan(pi/8)*2^16)*gx and round(tan(3pi/8)*2^16)*gx. */
function roundedDirection(gx:number,gy:number):number{
 if(gx){
  if(gx<0){gx=-gx;gy=-gy;}
  gy*=65536;const tanpi8gx=27146*gx,tan3pi8gx=158218*gx;
  if(gy> -tan3pi8gx&&gy< -tanpi8gx)return DIRECTION_45UP;
  if(gy> -tanpi8gx&&gy<tanpi8gx)return DIRECTION_HORIZONTAL;
  if(gy>tanpi8gx&&gy<tan3pi8gx)return DIRECTION_45DOWN;
 }
 return DIRECTION_VERTICAL;
}
/** ff_gaussian_blur_8 into a tight w*h buffer: the first two and last two rows and columns are copied, the rest is the 5x5
 * sigma 1.4 mask divided by 159. */
function gaussianBlur(w:number,h:number,dst:Uint8Array,src:Uint8Array,srcOffset:number,stride:number){
 let j=0;
 for(;j<Math.min(h,2);j++)dst.set(src.subarray(srcOffset+j*stride,srcOffset+j*stride+w),j*w);
 for(;j<h-2;j++){
  const s=srcOffset+j*stride,d=j*w;let i=0;
  for(;i<Math.min(w,2);i++)dst[d+i]=src[s+i]!;
  for(;i<w-2;i++){
   const at=(dy:number,dx:number)=>src[s+dy*stride+i+dx]!;
   dst[d+i]=Math.trunc(((at(-2,-2)+at(2,-2))*2+(at(-2,-1)+at(2,-1))*4+(at(-2,0)+at(2,0))*5+(at(-2,1)+at(2,1))*4+(at(-2,2)+at(2,2))*2
    +(at(-1,-2)+at(1,-2))*4+(at(-1,-1)+at(1,-1))*9+(at(-1,0)+at(1,0))*12+(at(-1,1)+at(1,1))*9+(at(-1,2)+at(1,2))*4
    +at(0,-2)*5+at(0,-1)*12+at(0,0)*15+at(0,1)*12+at(0,2)*5)/159);
  }
  for(;i<w;i++)dst[d+i]=src[s+i]!;
 }
 for(;j<h;j++)dst.set(src.subarray(srcOffset+j*stride,srcOffset+j*stride+w),j*w);
}
/** ff_sobel_8 over the interior: 16-bit |gx|+|gy| gradients and rounded directions; the border entries keep their zero
 * (the gradients buffer is av_calloc'd and its border is never written; directions are only read in the interior). */
function sobel(w:number,h:number,gradients:Uint16Array,directions:Int8Array,src:Uint8Array){
 for(let j=1;j<h-1;j++)for(let i=1;i<w-1;i++){
  const at=(dy:number,dx:number)=>src[(j+dy)*w+i+dx]!;
  const gx=-at(-1,-1)+at(-1,1)-2*at(0,-1)+2*at(0,1)-at(1,-1)+at(1,1);
  const gy=-at(-1,-1)+at(1,-1)-2*at(-1,0)+2*at(1,0)-at(-1,1)+at(1,1);
  gradients[j*w+i]=Math.abs(gx)+Math.abs(gy);directions[j*w+i]=roundedDirection(gx,gy);
 }
}
/** ff_non_maximum_suppression into a zeroed buffer: interior gradients larger than both neighbours along the rounded
 * direction are kept, clipped to uint8. */
function nonMaximumSuppression(w:number,h:number,dst:Uint8Array,directions:Int8Array,src:Uint16Array){
 for(let j=1;j<h-1;j++)for(let i=1;i<w-1;i++){
  const index=j*w+i,value=src[index]!;
  const keep=(ay:number,ax:number,by:number,bx:number)=>{if(value>src[index+ay*w+ax]!&&value>src[index+by*w+bx]!)dst[index]=value>255?255:value;};
  switch(directions[index]){
   case DIRECTION_45UP:keep(1,-1,-1,1);break;
   case DIRECTION_45DOWN:keep(-1,-1,1,1);break;
   case DIRECTION_HORIZONTAL:keep(0,-1,0,1);break;
   case DIRECTION_VERTICAL:keep(-1,0,1,0);break;
  }
 }
}
/** ff_double_threshold: values above high pass, values above low pass when any of the eight neighbours is above high
 * (never on the border), everything else is zero. */
function doubleThreshold(low:number,high:number,w:number,h:number,dst:Uint8Array,dstOffset:number,dstStride:number,src:Uint8Array){
 for(let j=0;j<h;j++)for(let i=0;i<w;i++){
  const index=j*w+i,value=src[index]!;
  if(value>high){dst[dstOffset+j*dstStride+i]=value;continue;}
  const inner=!(!i||i===w-1||!j||j===h-1);
  dst[dstOffset+j*dstStride+i]=inner&&value>low&&(src[index-w-1]!>high||src[index-w]!>high||src[index-w+1]!>high||src[index-1]!>high||src[index+1]!>high||src[index+w-1]!>high||src[index+w]!>high||src[index+w+1]!>high)?value:0;
 }
}
type Layout=ReturnType<typeof pixelLayout>;
function validate(frame:VideoFrameData,layout:Layout,maxFrameBytes:number,workspace:number){
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes||workspace>maxFrameBytes)throw new Error('Edgedetect frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid edgedetect plane count');
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index]!;
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride<plane.rowBytes||stride>2147483647||BigInt(input.length)<BigInt(stride)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error('Invalid edgedetect plane stride or storage');
  if(input.length>maxFrameBytes)throw new Error('Edgedetect input plane storage exceeds allocation limit');
 }
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid edgedetect timestamp time base');
}
/** filter_frame on one frame: nb_planes is 1 for gray8 and 3 otherwise; every filtered plane is blurred, differentiated,
 * thinned and thresholded (then averaged with the source in colormix mode); the other planes are copied. */
export function edgedetectVideoFrame(frame:VideoFrameData,step:EdgedetectStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);
 if(!edgedetectPixelFormats[step.mode].includes(layout.pixelFormat))throw new Error(`Edgedetect pixel format ${frame.pixelFormat} is not supported in this mode`);
 // tmpbuf (1 byte), gradients (2 bytes) and directions (1 byte) per sample of the largest plane.
 const largest=layout.planes[0]!.width*layout.planes[0]!.height;validate(frame,layout,maxFrameBytes,largest*4);
 const out=new Uint8Array(layout.bytes),tmp=new Uint8Array(largest),gradients=new Uint16Array(largest),directions=new Int8Array(largest);
 const count=layout.pixelFormat==='gray'?1:3;
 for(let p=0;p<count;p++){
  signal?.throwIfAborted();
  const plane=layout.planes[p]!,w=plane.width,h=plane.height,src=frame.planes[p]!,stride=frame.linesizes[p]!;
  if(!((1<<p)&step.planes)){for(let y=0;y<h;y++)out.set(src.subarray(y*stride,y*stride+w),plane.offset+y*w);continue;}
  gaussianBlur(w,h,tmp,src,0,stride);
  gradients.fill(0);directions.fill(0);
  sobel(w,h,gradients,directions,tmp);
  tmp.fill(0,0,w*h);
  nonMaximumSuppression(w,h,tmp,directions,gradients);
  doubleThreshold(step.lowU8,step.highU8,w,h,out,plane.offset,w,tmp);
  // color_mix: (dst + src) >> 1.
  if(step.mode===MODE_COLORMIX)for(let y=0;y<h;y++)for(let x=0;x<w;x++)out[plane.offset+y*w+x]=(out[plane.offset+y*w+x]!+src[y*stride+x]!)>>1;
 }
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>out.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/** enable= timelines are refused (native declares TIMELINE_GENERIC); edgedetect has no runtime commands (refusesCommands). */
export const edgedetectOperator=defineVideoOperator<EdgedetectStep>({name:'edgedetect',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,
 examples:['edgedetect','edgedetect=mode=canny:low=0.1:high=0.4','format=gbrp,edgedetect=mode=colormix:planes=r+g'],
 parse:(token:FilterToken)=>singlePad(parseEdgedetectOptions(token.options)),
 formats:step=>edgedetectPixelFormats[step.mode],
 frame:(frame,step,options)=>edgedetectVideoFrame(frame,step,options)});
