// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_colortemperature.c. See ../../NOTICE-COLORTEMPERATURE.
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterFloatOption} from './options.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
export type ColortemperatureStep={readonly name:'colortemperature';readonly temperature:number;readonly mix:number;readonly preserve:number};
/** The pinned pix_fmts in declared order (native-endian names): packed RGB/RGBA at 8/16/64-bit, the
 * padded-RGB formats, the GBRP/GBRAP family at 8-16 bits plus f32. */
export const colortemperaturePixelFormats:readonly string[]=Object.freeze('rgb24 bgr24 rgba bgra argb abgr 0rgb 0bgr rgb0 bgr0 gbrp gbrap gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gbrap10le gbrap12le gbrap16le gbrpf32le gbrapf32le rgb48le bgr48le rgba64le bgra64le'.split(' '));
/** The eight-bit members with frame storage here. */
const executable:readonly string[]=Object.freeze(colortemperaturePixelFormats.filter(executableFormat));
/** ff_fill_rgba_map byte offsets for the six packed eight-bit layouts: component order, alpha last or first. */
const packedMaps:Readonly<Record<string,readonly [number,number,number,number]>>=Object.freeze({rgb24:[0,1,2,-1],bgr24:[2,1,0,-1],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]});
export function parseColortemperatureOptions(options:string|null):ColortemperatureStep{
 const values={temperature:6500,mix:1,preserve:0};
 for(const option of filterOptions(options,['temperature','mix','pl'])){
  if(option.key==='temperature')values.temperature=filterFloatOption(option.value,{min:1000,max:40000,defaultValue:6500},'colortemperature temperature');
  else if(option.key==='mix')values.mix=filterFloatOption(option.value,{min:0,max:1,defaultValue:1},'colortemperature mix');
  else if(option.key==='pl')values.preserve=filterFloatOption(option.value,{min:0,max:1,defaultValue:0},'colortemperature pl');
  else if(option.key==='enable')throw new VideoFilterParseError('Colortemperature timeline expressions are not implemented');
  else throw new VideoFilterParseError('Unsupported colortemperature option');
 }
 return Object.freeze({name:'colortemperature',...values});
}
const f=Math.fround;
/** FLT_EPSILON, exactly representable in float32. */
const EPSILON=f(1.1920928955078125e-7);
const saturate=(value:number)=>value>1?1:value<0?0:value;
const KELVIN_R=f(0.39008157876901960784),KELVIN_G1=f(0.63184144378862745098);
const KELVIN_R2=f(1.29293618606274509804),KELVIN_R3=f(-0.1332047592),KELVIN_G2=f(1.12989086089529411765),KELVIN_G3=f(-0.0755148492);
const KELVIN_B=f(0.54320678911019607843),KELVIN_B2=f(1.19625408914);
/** kelvin2rgb(): float32 throughout; logf/powf run as double libm then round to float32. The C multiply-
 * subtract pairs contract to fmadd on the reference build (verified in vf_colortemperature.o). */
const kelvin2rgb=(k:number):readonly [number,number,number]=>{
 const kelvin=f(k/100),rgb:[number,number,number]=[0,0,0];
 if(kelvin<=66){rgb[0]=1;rgb[1]=saturate(fusedMultiplyAdd(KELVIN_R,f(Math.log(kelvin)),-KELVIN_G1,24));}
 else{const t=Math.max(f(kelvin-60),0);rgb[0]=saturate(f(KELVIN_R2*f(Math.pow(t,KELVIN_R3))));rgb[1]=saturate(f(KELVIN_G2*f(Math.pow(t,KELVIN_G3))));}
 if(kelvin>=66)rgb[2]=1;else if(kelvin<=19)rgb[2]=0;else rgb[2]=saturate(fusedMultiplyAdd(KELVIN_B,f(Math.log(f(kelvin-10))),-KELVIN_B2,24));
 return rgb;
};
/** lerpf(v0,v1,f) = v0 + (v1-v0)*f — the reference compiler contracts the multiply-add to fmadd. */
const lerp=(v0:number,v1:number,amount:number)=>fusedMultiplyAdd(f(v1-v0),amount,v0,24);
/** PROCESS() of vf_colortemperature.c on 0..255 float samples: tint multiply, mix lerp, lightness-preserving
 * ratio rescale, preserve lerp — every operation float32. */
const process=(r:number,g:number,b:number,color:readonly [number,number,number],mix:number,preserve:number):readonly [number,number,number]=>{
 let nr=f(r*color[0]),ng=f(g*color[1]),nb=f(b*color[2]);
 nr=lerp(r,nr,mix);ng=lerp(g,ng,mix);nb=lerp(b,nb,mix);
 const l0=f(f(Math.max(r,g,b)+Math.min(r,g,b))+EPSILON),l1=f(f(Math.max(nr,ng,nb)+Math.min(nr,ng,nb))+EPSILON),l=f(l0/l1);
 const r2=f(nr*l),g2=f(ng*l),b2=f(nb*l);
 return [lerp(nr,r2,preserve),lerp(ng,g2,preserve),lerp(nb,b2,preserve)];
};
/** x86 cvttss2si float->int semantics: NaN, infinities and out-of-int32-range values yield INT_MIN, which
 * av_clip_uint8 saturates to 0; finite values truncate toward zero. */
const clip8=(value:number)=>{if(!Number.isFinite(value)||value>=2147483648||value<=-2147483649)return 0;const t=Math.trunc(value);return t<0?0:t>255?255:t;};
const validate=(frame:VideoFrameData,layout:Readonly<{bytes:number;planes:readonly {rowBytes:number;height:number}[]}>,maxFrameBytes:number)=>{
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Colortemperature frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid colortemperature plane count');
 const stride=frame.linesizes[0]!;
 if(!(frame.planes[0] instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<layout.planes[0]!.rowBytes||stride!>2147483647||BigInt(frame.planes[0]!.length)<BigInt(stride!)*BigInt(frame.height-1)+BigInt(layout.planes[0]!.rowBytes))throw new Error('Invalid colortemperature plane stride or storage');
 if(BigInt(frame.planes[0]!.length)>BigInt(maxFrameBytes))throw new Error('Colortemperature input plane storage exceeds allocation limit');
 for(let index=1;index<layout.planes.length;index++){const plane=layout.planes[index]!,input=frame.planes[index]!;
  const planeStride=frame.linesizes[index]!;
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(planeStride)||planeStride!<plane.rowBytes||planeStride!>2147483647||BigInt(input.length)<BigInt(planeStride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error('Invalid colortemperature plane stride or storage');}
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid colortemperature timestamp time base');
};
export function colortemperatureVideoFrame(frame:VideoFrameData,step:ColortemperatureStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),packed=packedMaps[layout.pixelFormat];
 const planar=layout.pixelFormat==='gbrp';
 if((!packed&&!planar)||!executable.includes(layout.pixelFormat))throw new Error('Colortemperature pixel format is not supported');
 validate(frame,layout,maxFrameBytes);
 const color=kelvin2rgb(step.temperature);
 if(planar){
  // temperature_slice8 on GBRP: data[0]=G, data[1]=B, data[2]=R planes.
  const out=new Uint8Array(layout.bytes),green=layout.planes[0]!,blue=layout.planes[1]!,red=layout.planes[2]!;
  const gi=frame.planes[0]!,bi=frame.planes[1]!,ri=frame.planes[2]!,gs=frame.linesizes[0]!,bs=frame.linesizes[1]!,rs=frame.linesizes[2]!;
  for(let y=0;y<frame.height;y++){signal?.throwIfAborted();
   for(let x=0;x<frame.width;x++){
    const [nr,ng,nb]=process(ri[y*rs+x]!,gi[y*gs+x]!,bi[y*bs+x]!,color,step.mix,step.preserve);
    out[green.offset+y*green.rowBytes+x]=clip8(ng);out[blue.offset+y*blue.rowBytes+x]=clip8(nb);out[red.offset+y*red.rowBytes+x]=clip8(nr);
   }}
  return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>out.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
 }
 const [ro,go,bo,ao]=packed!,plane=layout.planes[0]!,input=frame.planes[0]!,stride=frame.linesizes[0]!,stepBytes=plane.rowBytes/frame.width,out=new Uint8Array(layout.bytes);
 const hasAlpha=stepBytes===4;
 for(let y=0;y<frame.height;y++){signal?.throwIfAborted();
  const srcBase=y*stride,outBase=y*plane.rowBytes;
  for(let x=0;x<frame.width;x++){
   const base=srcBase+x*stepBytes,o=outBase+x*stepBytes;
   const [nr,ng,nb]=process(input[base+ro]!,input[base+go]!,input[base+bo]!,color,step.mix,step.preserve);
   out[o+ro]=clip8(nr);out[o+go]=clip8(ng);out[o+bo]=clip8(nb);
   if(hasAlpha)out[o+ao]=input[base+ao]!;
  }}
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>out.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/** enable= timelines are refused; native declares TIMELINE_GENERIC with process_command, and runtime commands are refused with the unsupported code. */
export const colortemperatureOperator=defineVideoOperator<ColortemperatureStep>({name:'colortemperature',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['colortemperature','colortemperature=temperature=3200:mix=0.8','format=gbrp,colortemperature=pl=0.5'],
 parse:(token:FilterToken)=>singlePad(parseColortemperatureOptions(token.options)),
 formats:()=>colortemperaturePixelFormats,
 frame:(frame,step,options)=>colortemperatureVideoFrame(frame,step,options)});
