// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_colorchannelmixer.c, colorchannelmixer_template.c and preserve_color.h. See ../../NOTICE-COLORCHANNELMIXER.
import {pixelLayout,compileExpression} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterDoubleOption} from './options.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
export type ColorchannelmixerStep={readonly name:'colorchannelmixer';readonly rr:number;readonly rg:number;readonly rb:number;readonly ra:number;readonly gr:number;readonly gg:number;readonly gb:number;readonly ga:number;readonly br:number;readonly bg:number;readonly bb:number;readonly ba:number;readonly ar:number;readonly ag:number;readonly ab:number;readonly aa:number;readonly pc:number;readonly pa:number};
/** The pinned pix_fmts in declared order (native-endian names): packed RGB/RGBA 8/16/64-bit, GBRP family and f32. */
export const colorchannelmixerPixelFormats:readonly string[]=Object.freeze('rgb24 bgr24 rgba bgra argb abgr 0rgb 0bgr rgb0 bgr0 rgb48le bgr48le rgba64le bgra64le gbrp gbrap gbrp9le gbrp10le gbrap10le gbrp12le gbrap12le gbrp14le gbrp16le gbrap16le gbrpf32le gbrapf32le'.split(' '));
/** The eight-bit members with frame storage here. */
const executable:readonly string[]=Object.freeze(colorchannelmixerPixelFormats.filter(executableFormat));
const gainNames=['rr','rg','rb','ra','gr','gg','gb','ga','br','bg','bb','ba','ar','ag','ab','aa'] as const;
const gainRanges={min:-2,max:2} as const;
const defaults:Readonly<Record<(typeof gainNames)[number],number>>=Object.freeze({rr:1,rg:0,rb:0,ra:0,gr:0,gg:1,gb:0,ga:0,br:0,bg:0,bb:1,ba:0,ar:0,ag:0,ab:0,aa:1});
/** The seven AV_OPT_TYPE_CONST names of unit "preserve", in declaration order, with their P_* values. */
const preserveConstNames=['none','lum','max','avg','sum','nrm','pwr'] as const;
const preserveConstValues=[0,1,2,3,4,5,6] as const;
/** pc is AV_OPT_TYPE_INT [0,6]: an exact CONST-unit name resolves first (av_opt_find), otherwise the value is an
 * expression whose constants list keeps the unit consts ahead of default/max/min/none/all — duplicates included,
 * so 'max' still means P_MAX=2 while 'all' is ~0 and fails the range check. */
export function preserveColorOption(value:string,label='colorchannelmixer pc'):number{
 const named=preserveConstNames.indexOf(value as (typeof preserveConstNames)[number]);
 if(named>=0)return preserveConstValues[named]!;
 const names=[...preserveConstNames,'default','max','min','none','all'],values=[...preserveConstValues,0,6,0,0,-1];
 let result:number;
 try{result=compileExpression(value,{numericProfile:'linux-x64',constants:names})(values);if(!Number.isFinite(result))throw new Error('non-finite result');}
 catch(error){throw new VideoFilterParseError(`Invalid ${label}: ${(error as Error).message}`);}
 if(result<0||result>6)throw new VideoFilterParseError(`Invalid ${label}: value out of range`);
 const lower=Math.floor(result),fraction=result-lower;return fraction<0.5?lower:fraction>0.5?lower+1:lower%2===0?lower:lower+1;
}
/** All options are applied in declaration order, which is also the shorthand order (CONST options take no slot). */
export function parseColorchannelmixerOptions(options:string|null):ColorchannelmixerStep{
 const values={...defaults,pc:0,pa:0} as Record<string,number>;
 for(const option of filterOptions(options,[...gainNames,'pc','pa'])){
  if((gainNames as readonly string[]).includes(option.key))values[option.key]=filterDoubleOption(option.value,{...gainRanges,defaultValue:defaults[option.key as (typeof gainNames)[number]]},`colorchannelmixer ${option.key}`);
  else if(option.key==='pc')values.pc=preserveColorOption(option.value);
  else if(option.key==='pa')values.pa=filterDoubleOption(option.value,{min:0,max:1,defaultValue:0},'colorchannelmixer pa');
  else if(option.key==='enable')throw new VideoFilterParseError('Colorchannelmixer timeline expressions are not implemented');
  else throw new VideoFilterParseError('Unsupported colorchannelmixer option');
 }
 return Object.freeze({name:'colorchannelmixer',...(values as Omit<ColorchannelmixerStep,'name'>)});
}
const f=Math.fround;
/** lrint/lrintf: round half to even; NaN has no defined native result and maps to 0 here. */
const lrint=(value:number)=>{if(Number.isNaN(value))return 0;const floor=Math.floor(value),diff=value-floor;return diff>0.5||diff===0.5&&floor%2!==0?floor+1:floor;};
/** av_clip_uintp2 of an integer at depth 8: anything outside 0..255 saturates. */
const clip8=(value:number)=>value<0?0:value>255?255:value;
/** ff_fill_rgba_map for the six packed eight-bit layouts: component byte offsets, alpha last or first. */
const packedMaps:Readonly<Record<string,readonly [number,number,number,number]>>=Object.freeze({rgb24:[0,1,2,-1],bgr24:[2,1,0,-1],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]});
const MAX=255;
/** preserve_color() of preserve_color.h with every C float operation rounded to float32; returns [lin,lout].
 * Shared with colorlevels, whose eight-bit path uses the same max=255 normalization. */
export const preserveColor=(pc:number,ir:number,ig:number,ib:number,r:number,g:number,b:number):readonly [number,number]=>{
 switch(pc){
  case 1:return [f(Math.max(ir,Math.max(ig,ib))+Math.min(ir,Math.min(ig,ib))),f(Math.max(r,Math.max(g,b))+Math.min(r,Math.min(g,b)))];
  case 2:return [Math.max(ir,Math.max(ig,ib)),Math.max(r,Math.max(g,b))];
  case 3:return [f(f(f(f(ir+ig)+ib)+1)/3),f(f(f(f(r+g)+b)+1)/3)];
  case 4:return [f(f(ir+ig)+ib),f(f(r+g)+b)];
  case 5:{const n=(x:number,y:number,z:number)=>{const nx=f(x/MAX),ny=f(y/MAX),nz=f(z/MAX);return f(Math.sqrt(f(f(f(nx*nx)+f(ny*ny))+f(nz*nz))));};return [n(ir,ig,ib),n(r,g,b)];}
  case 6:{const p=(x:number,y:number,z:number)=>{const nx=f(x/MAX),ny=f(y/MAX),nz=f(z/MAX),cx=f(f(nx*nx)*nx),cy=f(f(ny*ny)*ny),cz=f(f(nz*nz)*nz);return f(Math.cbrt(f(f(cx+cy)+cz)));};return [p(ir,ig,ib),p(r,g,b)];}
  default:throw new Error('Invalid preserve color mode');
 }
};
/** preservel()+lerpf()+lrintf() of the pc path: scale the clipped floats by lin/lout, blend with the raw sum, round. */
const preserved=(pc:number,pa:number,rin:number,gin:number,bin:number,rout:number,gout:number,bout:number):readonly [number,number,number]=>{
 const frout=clip8(rout),fgout=clip8(gout),fbout=clip8(bout);
 const [lin,lout0]=preserveColor(pc,rin,gin,bin,rout,gout,bout);
 const lout=lout0<=0?f(1/f(MAX*2)):lout0,scale=f(lin/lout);
 const fr=f(frout*scale),fg=f(fgout*scale),fb=f(fbout*scale);
 const lerp=(v0:number,v1:number)=>f(v0+f(f(v1-v0)*pa));
 return [lrint(lerp(rout,fr)),lrint(lerp(gout,fg)),lrint(lerp(bout,fb))];
};
/** One pixel's RGB mix: LUT sums then optional preserve-color; returns clipped-ready ints [r,g,b]. */
const mix=(lut:Int32Array,rin:number,gin:number,bin:number,ain:number,haveAlpha:boolean,pc:number,pa:number):readonly [number,number,number]=>{
 const at=(o:number,i:number,v:number)=>lut[((o*4+i)<<8)+v]!;
 const rout=at(0,0,rin)+at(0,1,gin)+at(0,2,bin)+(haveAlpha?at(0,3,ain):0);
 const gout=at(1,0,rin)+at(1,1,gin)+at(1,2,bin)+(haveAlpha?at(1,3,ain):0);
 const bout=at(2,0,rin)+at(2,1,gin)+at(2,2,bin)+(haveAlpha?at(2,3,ain):0);
 if(pc===0)return [clip8(rout),clip8(gout),clip8(bout)];
 const [r,g,b]=preserved(pc,pa,rin,gin,bin,rout,gout,bout);
 return [clip8(r),clip8(g),clip8(b)];
};
/** config_output LUT build: 16 tables of 256 lrint(i*gain) entries, gains in AVOption declaration order. */
const buildLut=(gains:readonly number[]):Int32Array=>{
 const lut=new Int32Array(16*256);
 for(let k=0;k<16;k++)for(let i=0;i<256;i++)lut[(k<<8)+i]=lrint(i*gains[k]!);
 return lut;
};
export function colorchannelmixerVideoFrame(frame:VideoFrameData,step:ColorchannelmixerStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const {rr,rg,rb,ra,gr,gg,gb,ga,br,bg,bb,ba,ar,ag,ab,aa,pc,pa}=step;
 const gains=[rr,rg,rb,ra,gr,gg,gb,ga,br,bg,bb,ba,ar,ag,ab,aa];
 if(!gains.every(Number.isFinite)||gains.some(gain=>gain<-2||gain>2)||!Number.isInteger(pc)||pc<0||pc>6||!Number.isFinite(pa)||pa<0||pa>1)throw new Error('Invalid colorchannelmixer settings');
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);
 if(!executable.includes(layout.pixelFormat))throw new Error('Colorchannelmixer pixel format is not supported');
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Colorchannelmixer frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid colorchannelmixer plane count');
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index];
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(input.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error('Invalid colorchannelmixer plane stride or storage');
  resident+=BigInt(input.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new Error('Colorchannelmixer input plane storage exceeds allocation limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid colorchannelmixer timestamp time base');
 const lut=buildLut(gains),data=new Uint8Array(layout.bytes),pa32=f(pa),packed=packedMaps[layout.pixelFormat];
 if(packed){
  const [roffset,goffset,boffset,aoffset]=packed,haveAlpha=aoffset>=0,stepBytes=layout.planes[0]!.rowBytes/frame.width;
  const input=frame.planes[0]!,stride=frame.linesizes[0]!,target=data;
  for(let y=0;y<frame.height;y++){
   const src=y*stride;
   for(let x=0;x<frame.width;x++){
    const j=x*stepBytes+src;
    const rin=input[j+roffset]!,gin=input[j+goffset]!,bin=input[j+boffset]!,ain=haveAlpha?input[j+aoffset]!:0;
    const [r,g,b]=mix(lut,rin,gin,bin,ain,haveAlpha,pc,pa32);
    const out=y*layout.planes[0]!.rowBytes+x*stepBytes;
    target[out+roffset]=r;target[out+goffset]=g;target[out+boffset]=b;
    if(haveAlpha)target[out+aoffset]=clip8(lut[((3*4+0)<<8)+rin]!+lut[((3*4+1)<<8)+gin]!+lut[((3*4+2)<<8)+bin]!+lut[((3*4+3)<<8)+ain]!);
   }
  }
 }else{
  // gbrp: native plane order is G=data[0], B=data[1], R=data[2]; outputs land back on the same planes.
  const planeG=frame.planes[0]!,strideG=frame.linesizes[0]!,planeB=frame.planes[1]!,strideB=frame.linesizes[1]!,planeR=frame.planes[2]!,strideR=frame.linesizes[2]!;
  const outG=data.subarray(0,layout.planes[0]!.bytes),outB=data.subarray(layout.planes[1]!.offset,layout.planes[1]!.offset+layout.planes[1]!.bytes),outR=data.subarray(layout.planes[2]!.offset,layout.planes[2]!.offset+layout.planes[2]!.bytes);
  for(let y=0;y<frame.height;y++)for(let x=0;x<frame.width;x++){
   const rin=planeR[y*strideR+x]!,gin=planeG[y*strideG+x]!,bin=planeB[y*strideB+x]!;
   const [r,g,b]=mix(lut,rin,gin,bin,0,false,pc,pa32);
   outR[y*frame.width+x]=r;outG[y*frame.width+x]=g;outB[y*frame.width+x]=b;
  }
 }
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/** enable= timelines and runtime commands are refused: the descriptor sets neither timeline nor geometryCommands. */
export const colorchannelmixerOperator=defineVideoOperator<ColorchannelmixerStep>({name:'colorchannelmixer',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['format=gbrp,colorchannelmixer=rr=0.5:gg=1.2','format=rgba,colorchannelmixer=0.9:0:0:0:0:1:0:0:0:0:1:0:0:0:0:1:0:1','format=rgb24,colorchannelmixer=bb=0.5:pc=lum:pa=0.5'],
 parse:(token:FilterToken)=>singlePad(parseColorchannelmixerOptions(token.options)),
 formats:()=>colorchannelmixerPixelFormats,
 frame:(frame,step,options)=>colorchannelmixerVideoFrame(frame,step,options)});
