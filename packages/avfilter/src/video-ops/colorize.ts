// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_colorize.c. See ../../NOTICE-COLORIZE.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterFloatOption} from './options.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
export type ColorizeStep={readonly name:'colorize';readonly hue:number;readonly saturation:number;readonly lightness:number;readonly mix:number};
/** The pinned pix_fmts in declared order (native-endian names): planar YUV and YUVA only, no GBRP, no gray, no packed. */
export const colorizePixelFormats:readonly string[]=Object.freeze('yuv410p yuv411p yuv420p yuv422p yuv440p yuv444p yuvj420p yuvj422p yuvj440p yuvj444p yuvj411p yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv444p10le yuv440p10le yuv444p12le yuv422p12le yuv420p12le yuv440p12le yuv444p14le yuv422p14le yuv420p14le yuv420p16le yuv422p16le yuv444p16le yuva420p yuva422p yuva444p yuva444p9le yuva444p10le yuva444p12le yuva444p16le yuva422p9le yuva422p10le yuva422p12le yuva422p16le yuva420p9le yuva420p10le yuva420p16le'.split(' '));
/** The eight-bit members with frame storage here. */
const executable:readonly string[]=Object.freeze(colorizePixelFormats.filter(executableFormat));
const bounds={hue:{min:0,max:360,defaultValue:0},saturation:{min:0,max:1,defaultValue:0.5},lightness:{min:0,max:1,defaultValue:0.5},mix:{min:0,max:1,defaultValue:1}} as const;
/** AV_OPT_TYPE_FLOAT options applied in declaration order, which is also the shorthand order. */
export function parseColorizeOptions(options:string|null):ColorizeStep{
 const values={hue:0,saturation:0.5,lightness:0.5,mix:1};
 for(const option of filterOptions(options,['hue','saturation','lightness','mix'])){
  if(option.key==='hue'||option.key==='saturation'||option.key==='lightness'||option.key==='mix')values[option.key]=filterFloatOption(option.value,bounds[option.key],`colorize ${option.key}`);
  else if(option.key==='enable')throw new VideoFilterParseError('Colorize timeline expressions are not implemented');
  else throw new VideoFilterParseError('Unsupported colorize option');
 }
 return Object.freeze({name:'colorize',...values});
}
const f=Math.fround;
const THIRD=f(1/3),SIXTH=f(1/6),HALF=f(0.5),TWOTHIRD=f(2/3);
/** hue2rgb() of vf_colorize.c with every C float operation rounded to float32. */
const hue2rgb=(p:number,q:number,t:number)=>{
 t=f(t);if(t<0)t=f(t+1);if(t>1)t=f(t-1);
 const d=f(q-p);
 if(t<SIXTH)return f(p+f(f(f(d*6)*t)));
 if(t<HALF)return q;
 if(t<TWOTHIRD)return f(p+f(f(f(d*f(f(TWOTHIRD-t)))*6)));
 return p;
};
/** hsl2rgb(): h is divided by 360.f in float32; s==0 returns l for all channels. */
const hsl2rgb=(h:number,s:number,l:number):readonly [number,number,number]=>{
 h=f(h/360);
 if(s===0)return [l,l,l];
 const q=l<HALF?f(l*f(f(1)+s)):f(f(l+s)-f(l*s)),p=f(f(2*l)-q);
 return [hue2rgb(p,q,f(h+THIRD)),hue2rgb(p,q,h),hue2rgb(p,q,f(h-THIRD))];
};
/** rgb2yuv() of vf_colorize.c: double math throughout, truncated toward zero into int on assignment. */
const rgb2yuv=(r:number,g:number,b:number):readonly [number,number,number]=>{
 const y=((0.21260*219.0/255.0)*r+(0.71520*219.0/255.0)*g+(0.07220*219.0/255.0)*b)*255;
 const u=(-(0.11457*224.0/255.0)*r-(0.38543*224.0/255.0)*g+(0.50000*224.0/255.0)*b+0.5)*255;
 const v=((0.50000*224.0/255.0)*r-(0.45415*224.0/255.0)*g-(0.04585*224.0/255.0)*b+0.5)*255;
 return [Math.trunc(y),Math.trunc(u),Math.trunc(v)];
};
/** lerpf() of vf_colorize.c: v0 + (v1 - v0) * f, every operation float32; the result truncates toward zero into uint8. */
const lerp8=(v0:number,v1:number,mix:number)=>Math.trunc(f(v0+f(f(v1-v0)*mix)));
export function colorizeVideoFrame(frame:VideoFrameData,step:ColorizeStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const {hue,saturation,lightness,mix}=step;
 if(![hue,saturation,lightness,mix].every(Number.isFinite)||hue<0||hue>360||saturation<0||saturation>1||lightness<0||lightness>1||mix<0||mix>1)throw new Error('Invalid colorize settings');
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);
 if(!executable.includes(layout.pixelFormat))throw new Error('Colorize pixel format is not supported');
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Colorize frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid colorize plane count');
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index];
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(input.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error('Invalid colorize plane stride or storage');
  resident+=BigInt(input.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new Error('Colorize input plane storage exceeds allocation limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid colorize timestamp time base');
 const [r,g,b]=hsl2rgb(hue,saturation,lightness),[yv,u,v]=rgb2yuv(r,g,b);
 const data=new Uint8Array(layout.bytes),luma=layout.planes[0]!;
 const yIn=frame.planes[0]!,yStride=frame.linesizes[0]!;
 for(let y=0;y<luma.height;y++){
  signal?.throwIfAborted();
  const yBase=y*yStride,outBase=y*luma.rowBytes;
  for(let x=0;x<luma.width;x++)data[outBase+x]=lerp8(yv,yIn[yBase+x]!,mix);
 }
 // colorize_slice8: both chroma planes are constant-filled with the converted u/v over their whole (subsampled) extent.
 data.fill(u&0xff,layout.planes[1]!.offset,layout.planes[1]!.offset+layout.planes[1]!.bytes);
 data.fill(v&0xff,layout.planes[2]!.offset,layout.planes[2]!.offset+layout.planes[2]!.bytes);
 // The alpha plane is not one of native's two slice jobs and passes through unchanged.
 if(layout.planes.length>3){
  const alpha=layout.planes[3]!,input=frame.planes[3]!,stride=frame.linesizes[3]!;
  for(let y=0;y<alpha.height;y++)data.set(input.subarray(y*stride,y*stride+alpha.rowBytes),alpha.offset+y*alpha.rowBytes);
 }
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/** enable= timelines and runtime commands are refused: the descriptor sets neither timeline nor geometryCommands. */
export const colorizeOperator=defineVideoOperator<ColorizeStep>({name:'colorize',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['format=yuv420p,colorize','format=yuv422p,colorize=hue=120:saturation=0.8','format=yuva420p,colorize=240:0.2:0.8:0.5','format=yuv444p,colorize=lightness=0.2:mix=0.5'],
 parse:(token:FilterToken)=>singlePad(parseColorizeOptions(token.options)),
 formats:()=>colorizePixelFormats,
 frame:(frame,step,options)=>colorizeVideoFrame(frame,step,options)});
