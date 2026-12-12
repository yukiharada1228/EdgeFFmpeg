// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_colorbalance.c. See ../../NOTICE-COLORBALANCE.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterFloatOption,filterBoolean} from './options.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
export type ColorbalanceStep={readonly name:'colorbalance';readonly rs:number;readonly gs:number;readonly bs:number;readonly rm:number;readonly gm:number;readonly bm:number;readonly rh:number;readonly gh:number;readonly bh:number;readonly pl:boolean};
/** The pinned pix_fmts in declared order, transcribed with native-endian names: packed RGB/RGBA 8/16/64-bit plus the GBRP family. */
export const colorbalancePixelFormats:readonly string[]=Object.freeze('rgb24 bgr24 rgba bgra abgr argb 0bgr 0rgb rgb0 bgr0 rgb48le bgr48le rgba64le bgra64le gbrp gbrap gbrp9le gbrp10le gbrap10le gbrp12le gbrap12le gbrp14le gbrp16le gbrap16le'.split(' '));
/** The eight-bit members with frame storage here. */
const executable:readonly string[]=Object.freeze(colorbalancePixelFormats.filter(executableFormat));
const optionNames=['rs','gs','bs','rm','gm','bm','rh','gh','bh','pl'] as const;
const floatRange={min:-1,max:1,defaultValue:0} as const;
/** AV_OPT_TYPE_FLOAT options in declaration order, which is also the shorthand order; pl is AV_OPT_TYPE_BOOL. */
export function parseColorbalanceOptions(options:string|null):ColorbalanceStep{
 const values={rs:0,gs:0,bs:0,rm:0,gm:0,bm:0,rh:0,gh:0,bh:0,pl:false};
 for(const option of filterOptions(options,[...optionNames])){
  if(option.key==='pl'){try{values.pl=filterBoolean(option.value);}catch(error){throw new VideoFilterParseError(`Invalid colorbalance pl: ${(error as Error).message}`);}}
  else if((optionNames as readonly string[]).includes(option.key))values[option.key as 'rs']=filterFloatOption(option.value,floatRange,`colorbalance ${option.key}`);
  else if(option.key==='enable')throw new VideoFilterParseError('Colorbalance timeline expressions are not implemented');
  else throw new VideoFilterParseError('Unsupported colorbalance option');
 }
 return Object.freeze({name:'colorbalance',...values});
}
const f=Math.fround;
/** av_clipf: comparisons are false on NaN, so NaN passes through like the C helper. */
const clipf=(v:number,lo:number,hi:number)=>v<lo?lo:v>hi?hi:v;
/** lrintf: round half to even; NaN has no defined native result and maps to 0 here. */
const lrintf=(value:number)=>{if(Number.isNaN(value))return 0;const floor=Math.floor(value),diff=value-floor;return diff>0.5||diff===0.5&&floor%2!==0?floor+1:floor;};
/** av_clip_uint8 of an integer: anything outside 0..255 saturates. */
const clip8=(value:number)=>value<0?0:value>255?255:value;
/** ff_fill_rgba_map for the six packed eight-bit layouts: component byte offsets, alpha last or first. */
const packedMaps:Readonly<Record<string,readonly [number,number,number,number]>>=Object.freeze({rgb24:[0,1,2,-1],bgr24:[2,1,0,-1],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]});
/** get_component() of vf_colorbalance.c with every C float operation rounded to float32. */
const getComponent=(v:number,l:number,s:number,m:number,h:number)=>{
 const a=4,b=f(0.333),scale=f(0.7);
 const sTerm=f(clipf(f(f(f(b-l)*a)+0.5),0,1)*scale),sOut=f(s*sTerm);
 const m1=clipf(f(f(f(l-b)*a)+0.5),0,1),m2=clipf(f(f(f(f(1-l)-b)*a)+0.5),0,1);
 const mTerm=f(f(m1*m2)*scale),mOut=f(m*mTerm);
 const lpb=f(f(l+b)-1),hTerm=f(clipf(f(f(f(lpb*a)+0.5)),0,1)*scale),hOut=f(h*hTerm);
 let out=f(v+sOut);out=f(out+mOut);out=f(out+hOut);
 return clipf(out,0,1);
};
const fmodf=(x:number,y:number)=>x-Math.trunc(x/y)*y;
/** hfun() of vf_colorbalance.c: fmodf is exact on float32 inputs, every other op rounds to float32. */
const hfun=(n:number,h:number,s:number,l:number)=>{
 const a=f(s*Math.min(l,f(1-l))),k=fmodf(f(n+f(h/30)),12);
 const m=Math.max(Math.min(f(k-3),f(9-k),1),-1);
 return clipf(f(l-f(a*m)),0,1);
};
/** preservel() of vf_colorbalance.c: rebuild r/g/b through HSL with the pre-balance lightness l. */
const preservel=(r:number,g:number,b:number,l:number):readonly [number,number,number]=>{
 const max=Math.max(r,Math.max(g,b)),min=Math.min(r,Math.min(g,b)),l2=f(l*0.5);
 let h=0;
 if(r===g&&g===b)h=0;
 else if(max===r)h=f(60*f(f(0+f(f(g-b)/f(max-min)))));
 else if(max===g)h=f(60*f(f(2+f(f(b-r)/f(max-min)))));
 else if(max===b)h=f(60*f(f(4+f(f(r-g)/f(max-min)))));
 else h=0;
 if(h<0)h=f(h+360);
 let s=0;
 if(!(max===1||min===0))s=f(f(max-min)/f(1-Math.abs(f(f(2*l2)-1))));
 return [hfun(0,h,s,l2),hfun(8,h,s,l2),hfun(4,h,s,l2)];
};
/** One pixel's balance: normalize to [0,1], weight shadows/midtones/highlights by l, optional lightness preserve. */
const mix=(ri:number,gi:number,bi:number,rs:number,gs:number,bs:number,rm:number,gm:number,bm:number,rh:number,gh:number,bh:number,pl:boolean):readonly [number,number,number]=>{
 const r=f(ri/255),g=f(gi/255),b=f(bi/255),l=f(Math.max(r,Math.max(g,b))+Math.min(r,Math.min(g,b)));
 let rr=getComponent(r,l,rs,rm,rh),gg=getComponent(g,l,gs,gm,gh),bb=getComponent(b,l,bs,bm,bh);
 if(pl)[rr,gg,bb]=preservel(rr,gg,bb,l);
 return [clip8(lrintf(f(rr*255))),clip8(lrintf(f(gg*255))),clip8(lrintf(f(bb*255)))];
};
export function colorbalanceVideoFrame(frame:VideoFrameData,step:ColorbalanceStep,options:VideoFrameOptions):VideoFrameData{
 const {rs,gs,bs,rm,gm,bm,rh,gh,bh,pl}=step;
 const gains=[rs,gs,bs,rm,gm,bm,rh,gh,bh];
 if(!gains.every(Number.isFinite)||gains.some(gain=>gain<-1||gain>1)||typeof pl!=='boolean')throw new Error('Invalid colorbalance settings');
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);
 if(!executable.includes(layout.pixelFormat))throw new Error('Colorbalance pixel format is not supported');
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Colorbalance frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid colorbalance plane count');
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index];
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(input.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error('Invalid colorbalance plane stride or storage');
  resident+=BigInt(input.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new Error('Colorbalance input plane storage exceeds allocation limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid colorbalance timestamp time base');
 const data=new Uint8Array(layout.bytes),packed=packedMaps[layout.pixelFormat];
 if(packed){
  const [roffset,goffset,boffset,aoffset]=packed,haveAlpha=aoffset>=0,plane=layout.planes[0]!,stride=frame.linesizes[0]!,pixelBytes=plane.rowBytes/frame.width;
  const input=frame.planes[0]!;
  for(let y=0;y<frame.height;y++)for(let x=0;x<frame.width;x++){
   const off=y*stride+x*pixelBytes;
   const [r,g,b]=mix(input[off+roffset]!,input[off+goffset]!,input[off+boffset]!,rs,gs,bs,rm,gm,bm,rh,gh,bh,pl);
   const dst=plane.offset+y*plane.rowBytes+x*pixelBytes;
   data[dst+roffset]=r;data[dst+goffset]=g;data[dst+boffset]=b;
   if(haveAlpha)data[dst+aoffset]=input[off+aoffset]!;
  }
 }else{
  // gbrp: native plane order is G=data[0], B=data[1], R=data[2]; there is no alpha plane here.
  const inG=frame.planes[0]!,strideG=frame.linesizes[0]!,inB=frame.planes[1]!,strideB=frame.linesizes[1]!,inR=frame.planes[2]!,strideR=frame.linesizes[2]!;
  const pG=layout.planes[0]!,pB=layout.planes[1]!,pR=layout.planes[2]!;
  for(let y=0;y<frame.height;y++)for(let x=0;x<frame.width;x++){
   const [r,g,b]=mix(inR[y*strideR+x]!,inG[y*strideG+x]!,inB[y*strideB+x]!,rs,gs,bs,rm,gm,bm,rh,gh,bh,pl);
   data[pR.offset+y*pR.rowBytes+x]=r;data[pG.offset+y*pG.rowBytes+x]=g;data[pB.offset+y*pB.rowBytes+x]=b;
  }
 }
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/** enable= timelines and runtime commands are refused: the descriptor sets neither timeline nor geometryCommands. */
export const colorbalanceOperator=defineVideoOperator<ColorbalanceStep>({name:'colorbalance',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['format=gbrp,colorbalance=rs=0.1:bs=-0.1','format=rgba,colorbalance=rh=0.2:gh=-0.1:bh=0.15:pl=1','format=rgb24,colorbalance=0.1:0:0:0:0:0:0:0:0:1'],
 parse:(token:FilterToken)=>singlePad(parseColorbalanceOptions(token.options)),
 formats:()=>colorbalancePixelFormats,
 frame:(frame,step,options)=>colorbalanceVideoFrame(frame,step,options)});
