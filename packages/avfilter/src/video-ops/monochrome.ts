// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_monochrome.c. See ../../NOTICE-MONOCHROME.
import {compileExpression,pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
export type MonochromeStep={readonly name:'monochrome';readonly cb:number;readonly cr:number;readonly size:number;readonly high:number};
/** The pinned pix_fmts in declared order (native-endian names): planar YUV and YUVA only — no GBRP, no gray. */
export const monochromePixelFormats:readonly string[]=Object.freeze('yuv410p yuv411p yuv420p yuv422p yuv440p yuv444p yuvj420p yuvj422p yuvj440p yuvj444p yuvj411p yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv444p10le yuv440p10le yuv444p12le yuv422p12le yuv420p12le yuv440p12le yuv444p14le yuv422p14le yuv420p14le yuv420p16le yuv422p16le yuv444p16le yuva420p yuva422p yuva444p yuva444p9le yuva444p10le yuva444p12le yuva444p16le yuva422p9le yuva422p10le yuva422p12le yuva422p16le yuva420p9le yuva420p10le yuva420p16le'.split(' '));
/** The eight-bit members with frame storage here. */
const executable:readonly string[]=Object.freeze(monochromePixelFormats.filter(executableFormat));
const bounds:Readonly<Record<string,{min:number;max:number;defaultValue:number}>>={cb:{min:-1,max:1,defaultValue:0},cr:{min:-1,max:1,defaultValue:0},size:{min:0.1,max:10,defaultValue:1},high:{min:0,max:1,defaultValue:0}};
/** AV_OPT_TYPE_FLOAT: the expression evaluates as a double with default/max/min/none/all constants, the double is
 * range-checked against [min,max] (NaN slips through both comparisons, as in native), then stored as float32. */
const floatOption=(expression:string,key:string)=>{
 const {min,max,defaultValue}=bounds[key]!,constants={default:defaultValue,max,min,none:0,all:-1},names=Object.keys(constants);
 let value:number;
 try{value=compileExpression(expression,{numericProfile:'linux-x64',constants:names})(Float64Array.from(Object.values(constants)));}
 catch(error){throw new VideoFilterParseError(`Invalid monochrome ${key}: ${(error as Error).message}`);}
 if(value<min||value>max)throw new VideoFilterParseError(`Invalid monochrome ${key}: value out of range`);
 return Math.fround(value);
};
/** cb, cr, size and high in AVOption (shorthand) order. */
export function parseMonochromeOptions(options:string|null):MonochromeStep{
 const values={cb:0,cr:0,size:1,high:0};
 for(const option of filterOptions(options,['cb','cr','size','high'])){
  if(option.key==='cb')values.cb=floatOption(option.value,'cb');
  else if(option.key==='cr')values.cr=floatOption(option.value,'cr');
  else if(option.key==='size')values.size=floatOption(option.value,'size');
  else if(option.key==='high')values.high=floatOption(option.value,'high');
  else if(option.key==='enable')throw new VideoFilterParseError('Monochrome timeline expressions are not implemented');
  else throw new VideoFilterParseError('Unsupported monochrome option');
 }
 return Object.freeze({name:'monochrome',...values});
}
const f=Math.fround;
/** envelope() and filter() of vf_monochrome.c with every C float operation rounded to float32. */
const envelope=(x:number,beta:number,omb:number)=>{
 if(x<beta){const t=f(Math.abs(f(f(x/beta)-1)));return f(1-f(t*t));}
 const t=f(f(1-x)/omb);return f(f(t*t)*f(3-f(2*t)));
};
const chromaFilter=(b:number,r:number,u:number,v:number,size:number)=>{
 const db=f(b-u),dr=f(r-v),prod=f(f(f(db*db)+f(dr*dr))*size),clipped=prod>1?1:prod<0?0:prod;
 return f(Math.exp(f(-clipped)));
};
/** lrintf: round half to even; NaN has no defined native result and maps to 0 here. */
const lrintf=(value:number)=>{if(Number.isNaN(value))return 0;const floor=Math.floor(value),diff=value-floor;return diff>0.5||diff===0.5&&floor%2!==0?floor+1:floor;};
/** av_clip_uint8 of an integer: anything outside 0..255 saturates. */
const clip8=(value:number)=>value<0?0:value>255?255:value;
/** log2 chroma subsampling of the four executable layouts, matching pixdesc log2_chroma_w/h. */
const subsampling:Readonly<Record<string,readonly [number,number]>>=Object.freeze({yuv420p:[1,1],yuv422p:[1,0],yuv444p:[0,0],yuva420p:[1,1]});
export function monochromeVideoFrame(frame:VideoFrameData,step:MonochromeStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const {cb,cr,size,high}=step;
 if(![cb,cr,size,high].every(Number.isFinite)||size<0.1||size>10||cb<-1||cb>1||cr<-1||cr>1||high<0||high>1)throw new Error('Invalid monochrome settings');
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),sub=subsampling[layout.pixelFormat];
 if(!sub||!executable.includes(layout.pixelFormat))throw new Error('Monochrome pixel format is not supported');
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Monochrome frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid monochrome plane count');
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index];
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(input.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error('Invalid monochrome plane stride or storage');
  resident+=BigInt(input.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new Error('Monochrome input plane storage exceeds allocation limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid monochrome timestamp time base');
 const [subw,subh]=sub,b=f(cb*.5),r=f(cr*.5),invSize=f(1/size),ihigh=f(1-high),imax=f(1/255),beta=f(.6),omb=f(1-beta);
 const data=new Uint8Array(layout.bytes),luma=layout.planes[0]!;
 const yIn=frame.planes[0]!,yStride=frame.linesizes[0]!,uIn=frame.planes[1]!,uStride=frame.linesizes[1]!,vIn=frame.planes[2]!,vStride=frame.linesizes[2]!;
 for(let y=0;y<frame.height;y++){
  signal?.throwIfAborted();
  const cy=y>>subh,uBase=cy*uStride,vBase=cy*vStride,yBase=y*yStride,outBase=y*luma.rowBytes;
  for(let x=0;x<frame.width;x++){
   const cx=x>>subw;
   const lum=f(yIn[yBase+x]!)*imax;
   const u=f(f(uIn[uBase+cx]!)*imax)-.5,v=f(f(vIn[vBase+cx]!)*imax)-.5;
   let ny=chromaFilter(b,r,u,v,invSize);const tt=envelope(lum,beta,omb),t=f(tt+f(f(1-tt)*ihigh));
   // (1.f - t) * y + t * ny * y evaluates left to right: ((1-t)*y) + ((t*ny)*y).
   ny=f(f(f(1-t)*lum)+f(f(t*ny)*lum));
   data[outBase+x]=clip8(lrintf(f(ny*255)));
  }
 }
 // clear_slice8/16: U and V planes memset to 1<<(depth-1) = 128 over the whole (subsampled) plane.
 data.fill(128,layout.planes[1]!.offset,layout.planes[1]!.offset+layout.planes[1]!.bytes);
 data.fill(128,layout.planes[2]!.offset,layout.planes[2]!.offset+layout.planes[2]!.bytes);
 // Unmasked planes (YUVA alpha, planes bit 3 clear in native's default mask of 15) pass through unchanged.
 if(layout.planes.length>3){
  const alpha=layout.planes[3]!,input=frame.planes[3]!,stride=frame.linesizes[3]!;
  for(let y=0;y<alpha.height;y++)data.set(input.subarray(y*stride,y*stride+alpha.rowBytes),alpha.offset+y*alpha.rowBytes);
 }
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/** enable= timelines and runtime commands are refused: the descriptor sets neither timeline nor geometryCommands. */
export const monochromeOperator=defineVideoOperator<MonochromeStep>({name:'monochrome',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['format=yuv420p,monochrome','format=yuv422p,monochrome=cb=0.5:cr=-0.2','format=yuva420p,monochrome=size=2:high=0.5','format=yuv444p,monochrome=0.1:0.2:3:0.25'],
 parse:(token:FilterToken)=>singlePad(parseMonochromeOptions(token.options)),
 formats:()=>monochromePixelFormats,
 frame:(frame,step,options)=>monochromeVideoFrame(frame,step,options)});
