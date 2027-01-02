// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_colorcontrast.c. See ../../NOTICE-COLORCONTRAST.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterFloatOption} from './options.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
import {clipUint8,colorFrame,copyPlane,fma32,packedRgbaMaps,validateColorFrame} from './color-adjust.js';
export type ColorcontrastStep={readonly name:'colorcontrast';readonly rc:number;readonly gm:number;readonly by:number;readonly rcw:number;readonly gmw:number;readonly byw:number;readonly preserve:number};
/** The pinned pix_fmts in declared order (native-endian names): the vf_vibrance.c list — packed RGB/RGBA at 8/16/64-bit,
 * padded RGB and the GBRP/GBRAP family at 8-16 bits. No YUV, no gray, no float. */
export const colorcontrastPixelFormats:readonly string[]=Object.freeze('rgb24 bgr24 rgba bgra argb abgr 0rgb 0bgr rgb0 bgr0 gbrp gbrap gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gbrap10le gbrap12le gbrap16le rgb48le bgr48le rgba64le bgra64le'.split(' '));
/** The eight-bit members with frame storage here. */
const executable:readonly string[]=Object.freeze(colorcontrastPixelFormats.filter(executableFormat));
const ranges={rc:{min:-1,max:1,defaultValue:0},gm:{min:-1,max:1,defaultValue:0},by:{min:-1,max:1,defaultValue:0},rcw:{min:0,max:1,defaultValue:0},gmw:{min:0,max:1,defaultValue:0},byw:{min:0,max:1,defaultValue:0},pl:{min:0,max:1,defaultValue:0}} as const;
/** AV_OPT_TYPE_FLOAT options in declaration order, which is also the shorthand order. */
export function parseColorcontrastOptions(options:string|null):ColorcontrastStep{
 const values={rc:0,gm:0,by:0,rcw:0,gmw:0,byw:0,preserve:0};
 for(const option of filterOptions(options,['rc','gm','by','rcw','gmw','byw','pl'])){
  if(option.key in ranges){const key=option.key as keyof typeof ranges,value=filterFloatOption(option.value,ranges[key],`colorcontrast ${key}`);if(key==='pl')values.preserve=value;else values[key]=value;}
  else if(option.key==='enable')throw new VideoFilterParseError('Colorcontrast timeline expressions are not implemented');
  else throw new VideoFilterParseError('Unsupported colorcontrast option');
 }
 return Object.freeze({name:'colorcontrast',...values});
}
const f=Math.fround;
/** FLT_EPSILON. */
const EPSILON=f(1.1920928955078125e-7);
/** lerpf(v0,v1,f) = v0 + (v1 - v0) * f, contracted to fmadd by the reference build. */
const lerp=(v0:number,v1:number,amount:number)=>fma32(f(v1-v0),amount,v0);
/** av_clipf(a,0,max) = FFMIN(FFMAX(a,0),max) (fmaxnm/fminnm on the reference build: NaN clips to 0). */
const clipf=(value:number,max:number)=>value>0?(value>max?max:value):0;
/** The per-frame constants of colorcontrast_slice8/8p: halved contrasts, weights and their float32 reciprocal sum. */
const constants=(step:ColorcontrastStep)=>{
 const sum=f(f(step.gmw+step.byw)+step.rcw);
 return {gm:f(step.gm*0.5),by:f(step.by*0.5),rc:f(step.rc*0.5),gmw:step.gmw,byw:step.byw,rcw:step.rcw,sum,scale:f(1/sum),preserve:step.preserve};
};
type Constants=ReturnType<typeof constants>;
/** PROCESS(255.f) of vf_colorcontrast.c on 0..255 samples, float32 throughout. The reference build contracts each
 * x +/- d*c term and the weighted sums as ng = fma(g2,rcw,fma(g0,gmw,g1*byw)), and lerpf to fmadd. */
const pixel=(r:number,g:number,b:number,k:Constants):readonly [number,number,number]=>{
 const br=f(f(b+r)*0.5),gb=f(f(g+b)*0.5),rg=f(f(r+g)*0.5);
 const gd=f(g-br),bd=f(b-rg),rd=f(r-gb);
 const g0=fma32(gd,k.gm,g),b0=fma32(-gd,k.gm,b),r0=fma32(-gd,k.gm,r);
 const g1=fma32(-bd,k.by,g),b1=fma32(bd,k.by,b),r1=fma32(-bd,k.by,r);
 const g2=fma32(-rd,k.rc,g),b2=fma32(-rd,k.rc,b),r2=fma32(rd,k.rc,r);
 const ng=clipf(f(fma32(g2,k.rcw,fma32(g0,k.gmw,f(g1*k.byw)))*k.scale),255);
 const nb=clipf(f(fma32(b2,k.rcw,fma32(b0,k.gmw,f(b1*k.byw)))*k.scale),255);
 const nr=clipf(f(fma32(r2,k.rcw,fma32(r0,k.gmw,f(r1*k.byw)))*k.scale),255);
 const li=f(Math.max(r,g,b)+Math.min(r,g,b)),lo=f(f(Math.max(nr,ng,nb)+Math.min(nr,ng,nb))+EPSILON),lf=f(li/lo);
 return [lerp(nr,f(nr*lf),k.preserve),lerp(ng,f(ng*lf),k.preserve),lerp(nb,f(nb*lf),k.preserve)];
};
export function colorcontrastVideoFrame(frame:VideoFrameData,step:ColorcontrastStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const {rc,gm,by,rcw,gmw,byw,preserve}=step;
 if(![rc,gm,by,rcw,gmw,byw,preserve].every(Number.isFinite)||[rc,gm,by].some(v=>v<-1||v>1)||[rcw,gmw,byw,preserve].some(v=>v<0||v>1))throw new Error('Invalid colorcontrast settings');
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),packed=packedRgbaMaps[layout.pixelFormat];
 if(!executable.includes(layout.pixelFormat)||(!packed&&layout.pixelFormat!=='gbrp'))throw new Error('Colorcontrast pixel format is not supported');
 validateColorFrame(frame,layout,maxFrameBytes,'Colorcontrast');
 const k=constants(step),out=new Uint8Array(layout.bytes);
 // The slice loop runs only while sum > FLT_EPSILON; otherwise the (writable, in-place) frame passes unchanged.
 const active=k.sum>EPSILON;
 if(!packed){
  // colorcontrast_slice8 on GBRP: data[0]=G, data[1]=B, data[2]=R.
  for(let index=0;index<3;index++)copyPlane(frame,layout,index,out);
  if(active){
   const green=layout.planes[0]!,blue=layout.planes[1]!,red=layout.planes[2]!;
   for(let y=0;y<frame.height;y++){signal?.throwIfAborted();
    for(let x=0;x<frame.width;x++){
     const go=green.offset+y*green.rowBytes+x,bo=blue.offset+y*blue.rowBytes+x,ro=red.offset+y*red.rowBytes+x;
     const [nr,ng,nb]=pixel(out[ro]!,out[go]!,out[bo]!,k);
     out[go]=clipUint8(ng);out[bo]=clipUint8(nb);out[ro]=clipUint8(nr);
    }}
  }
  return colorFrame(frame,layout,out);
 }
 // colorcontrast_slice8p: rgba_map offsets; alpha (and padding) bytes are never written.
 copyPlane(frame,layout,0,out);
 if(active){
  const [ro,go,bo]=packed,plane=layout.planes[0]!,bytes=plane.rowBytes/frame.width;
  for(let y=0;y<frame.height;y++){signal?.throwIfAborted();
   for(let x=0;x<frame.width;x++){
    const o=y*plane.rowBytes+x*bytes,[nr,ng,nb]=pixel(out[o+ro]!,out[o+go]!,out[o+bo]!,k);
    out[o+go]=clipUint8(ng);out[o+bo]=clipUint8(nb);out[o+ro]=clipUint8(nr);
   }}
 }
 return colorFrame(frame,layout,out);
}
/** enable= timelines are refused; native declares TIMELINE_GENERIC with process_command, and runtime commands are refused. */
export const colorcontrastOperator=defineVideoOperator<ColorcontrastStep>({name:'colorcontrast',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['colorcontrast','colorcontrast=rc=0.5:rcw=1','format=gbrp,colorcontrast=gm=-0.3:by=0.4:gmw=0.5:byw=1:pl=0.5'],
 parse:(token:FilterToken)=>singlePad(parseColorcontrastOptions(token.options)),
 formats:()=>colorcontrastPixelFormats,
 frame:(frame,step,options)=>colorcontrastVideoFrame(frame,step,options)});
