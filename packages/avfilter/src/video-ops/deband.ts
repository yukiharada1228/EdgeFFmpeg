// SPDX-License-Identifier: MIT AND LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_deband.c (deband_options, query_formats, frand, get_avg, deband_8_c,
// deband_8_coupling_c, config_input, filter_frame). See ../../NOTICE-DEBAND.
import {pixelLayout,videoStoragePixelFormat} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import type {FilterToken} from '../filter-topology.js';
import {darwinSincosf,darwinSinf} from '../showspectrum-libm.js';
import {fmaf} from '../xfade-libm.js';
import {defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat,negotiableDescriptors} from './formats.js';
import {finishNativeOptions,nativeBoolOption,nativeIntOption,nativeRealOption,optionRefusal,scanNativeOptions} from './native-option-values.js';
/** DebandContext options: threshold[4] as float32, range, direction as float32, blur and coupling. */
export type DebandStep={readonly name:'deband';readonly thresholds:readonly [number,number,number,number];readonly range:number;readonly direction:number;readonly blur:boolean;readonly coupling:boolean};
/** query_formats' pix_fmts in declared order (native-endian names). */
export const debandPixelFormats:readonly string[]=Object.freeze('gray gray9le gray10le gray12le gray14le gray16le yuv444p yuv422p yuv420p yuv411p yuv410p yuv440p yuvj444p yuvj422p yuvj420p yuvj411p yuvj440p yuva420p yuva422p yuva444p yuv420p9le yuv422p9le yuv444p9le yuva420p9le yuva422p9le yuva444p9le yuva420p10le yuva422p10le yuva444p10le yuv420p12le yuv422p12le yuv444p12le yuv420p14le yuv422p14le yuv444p14le gbrp gbrap gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gbrap16le yuv420p16le yuv422p16le yuv444p16le yuva420p16le yuva422p16le yuva444p16le'.split(' '));
/** query_formats' cpix_fmts (coupling=1) in declared order. */
export const debandCouplingPixelFormats:readonly string[]=Object.freeze('yuv444p yuvj444p yuva444p yuv444p9le yuva444p9le yuva444p10le yuv444p12le yuv444p14le yuv444p16le yuva444p16le gbrp gbrap gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gbrap16le'.split(' '));
/** The eight-bit members with frame storage here (deband_8_c / deband_8_coupling_c); legacy yuvj links store planar YUV. */
export const debandExecutableFormats:readonly string[]=Object.freeze(debandPixelFormats.filter(format=>executableFormat(videoStoragePixelFormat(format))));
/** deband_options in AVOption order; aliases share a field, so the positional order skips r, d, b and c. */
const positional=['1thr','2thr','3thr','4thr','range','direction','blur','coupling'];
const aliases:Readonly<Record<string,string>>={r:'range',d:'direction',b:'blur',c:'coupling'};
const TWO_PI=2*Math.PI;
/** ff_filter_opt_parse then av_opt_set in order (later values win), then enable= (the timeline is refused here). */
export function parseDebandOptions(args:string|null):DebandStep{
 const scan=scanNativeOptions('deband',args,positional,Object.keys(aliases));
 const thresholds:[number,number,number,number]=[Math.fround(0.02),Math.fround(0.02),Math.fround(0.02),Math.fround(0.02)];let range=16,direction=Math.fround(TWO_PI),blur=true,coupling=false;
 for(const {name,value}of scan.options){
  const key=aliases[name]??name;
  if(key.endsWith('thr'))thresholds[Number(key[0])-1]=nativeRealOption('deband',name,value,0.00003,0.5,0.02,true);
  else if(key==='range')range=nativeIntOption('deband',name,value,-2147483648,2147483647,16);
  else if(key==='direction')direction=nativeRealOption('deband',name,value,-TWO_PI,TWO_PI,TWO_PI,true);
  else if(key==='blur')blur=nativeBoolOption('deband',name,value);
  else coupling=nativeBoolOption('deband',name,value);
 }
 finishNativeOptions('deband',scan,true);
 return Object.freeze({name:'deband' as const,thresholds:Object.freeze(thresholds) as unknown as readonly [number,number,number,number],range,direction,blur,coupling});
}
const f=Math.fround;
/** fcvtzs to int32: saturating, NaN 0 (darwin-arm64; the reference build converts every float here this way). */
const toInt=(value:number)=>Number.isNaN(value)?0:value>=2147483647?2147483647:value<=-2147483648?-2147483648:Math.trunc(value);
/** config_input's per-pixel offset tables for a width x height luma grid. The reference build computes y*78.233f, fuses
 * x*12.9898f into it (fmadd), calls sinf, and evaluates cosf(dir) and sinf(dir) through one __sincosf_stret call; dist is
 * the truncated product kept as float (frintz), and range < 0 reads -range through an unsigned conversion. */
export function debandOffsets(width:number,height:number,range:number,direction:number):{readonly x:Int32Array;readonly y:Int32Array}{
 const x=new Int32Array(width*height),y=new Int32Array(width*height);
 const negativeDirection=f(-direction),negativeRange=f((-range)>>>0),rangeFloat=f(range>>>0);
 for(let row=0;row<height;row++){
  const base=f(row*f(78.233));
  for(let column=0;column<width;column++){
   const r0=f(darwinSinf(fmaf(column,f(12.9898),base))*f(43758.545)),r=f(r0-Math.floor(r0));
   const dir=direction<0?negativeDirection:f(r*direction),dist=Math.trunc(range<0?negativeRange:f(r*rangeFloat));
   const [sin,cos]=darwinSincosf(dir);
   x[row*width+column]=toInt(f(cos*dist));y[row*width+column]=toInt(f(sin*dist));
  }
 }
 return Object.freeze({x,y});
}
/** The offset tables depend only on the configured link size and the options; each table is built once per step and size. */
const tables=new WeakMap<DebandStep,Map<string,ReturnType<typeof debandOffsets>>>();
function offsetsFor(step:DebandStep,width:number,height:number){
 let sized=tables.get(step);if(!sized){sized=new Map();tables.set(step,sized);}
 const key=`${width}x${height}`;let table=sized.get(key);
 if(!table){if(sized.size>=4)sized.clear();table=debandOffsets(width,height,step.range,step.direction);sized.set(key,table);}
 return table;
}
const clip=(value:number,low:number,high:number)=>value<low?low:value>high?high:value;
const abs=(value:number)=>value<0?-value:value;
/** The plan-time refusal of a negotiated format without an eight-bit kernel here. */
export function debandRequireFormat(pixelFormat:string,step?:DebandStep):void{
 if(step?.coupling&&!debandCouplingPixelFormats.includes(pixelFormat))throw optionRefusal(`deband coupling=1 in pixel format ${pixelFormat} is not implemented`);
 if(!debandExecutableFormats.includes(pixelFormat)&&!debandExecutableFormats.includes(videoStoragePixelFormat(pixelFormat)))throw optionRefusal(`deband pixel format ${pixelFormat} is not implemented (only ${debandExecutableFormats.join(', ')} have frame storage here)`);
}
function validate(frame:VideoFrameData,layout:ReturnType<typeof pixelLayout>,maxFrameBytes:number){
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Deband frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid deband plane count');
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index]!;
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride<plane.rowBytes||stride>2147483647||input.length<stride*(plane.height-1)+plane.rowBytes)throw new Error('Invalid deband plane stride or storage');
 }
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid deband timestamp time base');
}
/** pixdesc component depths and chroma shifts of the executable layouts, read from the shared negotiation table. */
const descriptorOf=(format:string)=>negotiableDescriptors.find(descriptor=>descriptor.name===format)!;
/** filter_frame: one fresh output frame, deband_8_c per plane or deband_8_coupling_c across planes (the slice split does not
 * change any pixel: every output reads only the input frame). */
export function debandVideoFrame(frame:VideoFrameData,step:DebandStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);
 debandRequireFormat(layout.pixelFormat,step);validate(frame,layout,maxFrameBytes);
 const W=frame.width,H=frame.height,desc=descriptorOf(layout.pixelFormat),components=desc.components;
 // planewidth/planeheight: AV_CEIL_RSHIFT of the link size for planes 1 and 2; eight-bit planes hold one byte per sample.
 const widths=layout.planes.map(plane=>plane.rowBytes),heights=layout.planes.map(plane=>plane.height);
 // thr[p] = ((1 << depth) - 1) * threshold[p]: a float32 product truncated by fcvtzs; a missing component has depth 0.
 const thr=[0,1,2,3].map(p=>toInt(f(f(p<components?(1<<desc.depths[p]!)-1:0)*step.thresholds[p]!)));
 const {x:xPos,y:yPos}=offsetsFor(step,W,H),out=new Uint8Array(layout.bytes);
 if(!step.coupling){
  for(let p=0;p<components;p++){
   const src=frame.planes[p]!,ls=frame.linesizes[p]!,dst=layout.planes[p]!,w=widths[p]!-1,h=heights[p]!-1,t=thr[p]!;
   for(let y=0;y<=h;y++){
    if((y&63)===0)signal?.throwIfAborted();
    const pos=y*W,row=dst.offset+y*dst.rowBytes;
    for(let x=0;x<=w;x++){
     const xp=xPos[pos+x]!,yp=yPos[pos+x]!,yA=clip((y+yp)|0,0,h)*ls,yB=clip((y-yp)|0,0,h)*ls,xA=clip((x+xp)|0,0,w),xB=clip((x-xp)|0,0,w);
     const ref0=src[yA+xA]!,ref1=src[yB+xA]!,ref2=src[yB+xB]!,ref3=src[yA+xB]!,src0=src[y*ls+x]!;
     let value:number;
     if(step.blur){const avg=(ref0+ref1+ref2+ref3)>>2;value=abs(src0-avg)<t?avg:src0;}
     else value=abs(src0-ref0)<t&&abs(src0-ref1)<t&&abs(src0-ref2)<t&&abs(src0-ref3)<t?(ref0+ref1+ref2+ref3)>>2:src0;
     out[row+x]=value;
    }
   }
  }
 }else{
  // Coupling runs on the equal-size planes of cpix_fmts only: every component uses the luma geometry.
  const avg=[0,0,0,0],source=[0,0,0,0],h=H-1,w=W-1;
  for(let y=0;y<H;y++){
   if((y&63)===0)signal?.throwIfAborted();
   const pos=y*W;
   for(let x=0;x<W;x++){
    const xp=xPos[pos+x]!,yp=yPos[pos+x]!,yA=clip((y+yp)|0,0,h),yB=clip((y-yp)|0,0,h),xA=clip((x+xp)|0,0,w),xB=clip((x-xp)|0,0,w);
    let all=true;
    for(let p=0;p<components;p++){
     const src=frame.planes[p]!,ls=frame.linesizes[p]!,t=thr[p]!;
     const ref0=src[yA*ls+xA]!,ref1=src[yB*ls+xA]!,ref2=src[yB*ls+xB]!,ref3=src[yA*ls+xB]!,src0=src[y*ls+x]!;
     source[p]=src0;avg[p]=(ref0+ref1+ref2+ref3)>>2;
     const ok=step.blur?abs(src0-avg[p]!)<t:abs(src0-ref0)<t&&abs(src0-ref1)<t&&abs(src0-ref2)<t&&abs(src0-ref3)<t;
     if(!ok)all=false;
    }
    for(let p=0;p<components;p++){const dst=layout.planes[p]!;out[dst.offset+y*dst.rowBytes+x]=all?avg[p]!:source[p]!;}
   }
  }
 }
 return {width:W,height:H,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>out.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/**
 * Stateless on every path: the offset tables depend only on the link size and the options. enable= timelines and runtime
 * commands (Native's process_command re-runs config_input) are refused.
 */
export const debandOperator=defineVideoOperator<DebandStep>({name:'deband',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,
 examples:['deband','deband=1thr=0.05:2thr=0.1:range=8','deband=blur=0:range=-4:direction=-1.5','format=yuv444p,deband=coupling=1:b=0'],
 parse:(token:FilterToken)=>singlePad(parseDebandOptions(token.options)),
 formats:step=>step.coupling?debandCouplingPixelFormats:debandPixelFormats,
 frame:(frame,step,options)=>debandVideoFrame(frame,step,options)});
