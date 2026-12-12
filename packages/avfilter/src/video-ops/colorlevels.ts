// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_colorlevels.c and preserve_color.h. See ../../NOTICE-COLORLEVELS.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterDoubleOption} from './options.js';
import {preserveColor,preserveColorOption} from './colorchannelmixer.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
export type ColorlevelsRange={readonly inMin:number;readonly inMax:number;readonly outMin:number;readonly outMax:number};
export type ColorlevelsStep={readonly name:'colorlevels';readonly ranges:readonly [ColorlevelsRange,ColorlevelsRange,ColorlevelsRange,ColorlevelsRange];readonly preserve:number};
/** The pinned pix_fmts in declared order (native-endian names): padded and packed RGB/RGBA at 8/16/64-bit plus the GBRP family. */
export const colorlevelsPixelFormats:readonly string[]=Object.freeze('0rgb 0bgr argb abgr rgb0 bgr0 rgb24 bgr24 rgb48le bgr48le rgba64le bgra64le rgba bgra gbrp gbrap gbrp9le gbrp10le gbrap10le gbrp12le gbrap12le gbrp14le gbrp16le gbrap16le gbrpf32le gbrapf32le'.split(' '));
/** The eight-bit members with frame storage here. */
const executable:readonly string[]=Object.freeze(colorlevelsPixelFormats.filter(executableFormat));
const optionNames=['rimin','gimin','bimin','aimin','rimax','gimax','bimax','aimax','romin','gomin','bomin','aomin','romax','gomax','bomax','aomax','preserve'] as const;
/** AV_OPT_TYPE_DOUBLE options in declaration order, which is also the shorthand order; preserve is INT with unit preserve. */
export function parseColorlevelsOptions(options:string|null):ColorlevelsStep{
 const values:Record<string,number>={rimin:0,gimin:0,bimin:0,aimin:0,rimax:1,gimax:1,bimax:1,aimax:1,romin:0,gomin:0,bomin:0,aomin:0,romax:1,gomax:1,bomax:1,aomax:1,preserve:0};
 for(const option of filterOptions(options,[...optionNames])){
  if(option.key==='preserve')values.preserve=preserveColorOption(option.value,'colorlevels preserve');
  else if(option.key==='enable')throw new VideoFilterParseError('Colorlevels timeline expressions are not implemented');
  else if((optionNames as readonly string[]).includes(option.key)){
   // Names are <channel>i<min|max> for inputs ([-1,1]) and <channel>o<min|max> for outputs ([0,1]).
   const input=option.key[1]==='i',values2=input?{min:-1,max:1}:{min:0,max:1};
   values[option.key]=filterDoubleOption(option.value,{...values2,defaultValue:option.key.endsWith('max')?1:0},`colorlevels ${option.key}`);
  }
  else throw new VideoFilterParseError('Unsupported colorlevels option');
 }
 const range=(c:string)=>Object.freeze({inMin:values[c+'imin']!,inMax:values[c+'imax']!,outMin:values[c+'omin']!,outMax:values[c+'omax']!});
 return Object.freeze({name:'colorlevels',ranges:Object.freeze([range('r'),range('g'),range('b'),range('a')]) as ColorlevelsStep['ranges'],preserve:values.preserve!});
}
const f=Math.fround;
/** lrint on a double: round half to even; NaN maps to 0. */
const lrint=(value:number)=>{if(Number.isNaN(value))return 0;const floor=Math.floor(value),diff=value-floor;return diff>0.5||diff===0.5&&floor%2!==0?floor+1:floor;};
/** C float-to-int conversion in the kernel: x86 cvttss2si semantics — truncate toward zero, and NaN, infinities
 * and out-of-int32-range results all produce INT_MIN (which av_clip_uint8 then maps to 0). */
const truncInt=(value:number)=>{const t=Math.trunc(value);return Number.isFinite(t)&&t>=-2147483648&&t<=2147483647?t:-2147483648;};
/** av_clip_uint8 of an integer. */
const clip8=(value:number)=>value<0?0:value>255?255:value;
/** ff_fill_rgba_map for the six packed eight-bit layouts (component byte offsets, alpha last or first). */
const packedMaps:Readonly<Record<string,readonly [number,number,number,number]>>=Object.freeze({rgb24:[0,1,2,-1],bgr24:[2,1,0,-1],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]});
/** ff_fill_rgba_map on planar GBRP yields plane indices: R->2, G->0, B->1, A->3. */
const gbrpMap:readonly [number,number,number,number]=[2,0,1,3];
/** Output plane index for components R,G,B on gbrp: data[2]=R, data[0]=G, data[1]=B. */
const gbrpPlane=[2,0,1] as const;
type LevelTable={imin:number[];omin:number[];coeff:number[]};
/** filter_frame's per-frame level tables: lrint(in_* * 255), auto min/max scans for negative bounds, float32 coeff. */
const levelTable=(step:ColorlevelsStep,nbComp:number,scan:(i:number,want:'min'|'max')=>number):LevelTable=>{
 const table:LevelTable={imin:[],omin:[],coeff:[]};
 for(let i=0;i<4;i++){
  const r=step.ranges[i]!;
  let imin=lrint(r.inMin*255),imax=lrint(r.inMax*255);
  const omin=lrint(r.outMin*255),omax=lrint(r.outMax*255);
  if(i<nbComp){
   if(imin<0)imin=scan(i,'min');
   if(imax<0)imax=scan(i,'max');
   table.imin[i]=imin;table.omin[i]=omin;table.coeff[i]=f((omax-omin)/(imax-imin));
  }
 }
 return table;
};
/** (v - imin) * coeff + omin evaluated in float32 then truncated toward zero like the C assignment to int. */
const levelRaw=(v:number,c:number,imin:number,omin:number)=>truncInt(f(f((v-imin)*c)+omin));
const level=(v:number,c:number,imin:number,omin:number)=>clip8(levelRaw(v,c,imin,omin));
export function colorlevelsVideoFrame(frame:VideoFrameData,step:ColorlevelsStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 for(const range of step.ranges)if(![range.inMin,range.inMax,range.outMin,range.outMax].every(Number.isFinite)||range.inMin<-1||range.inMin>1||range.inMax<-1||range.inMax>1||range.outMin<0||range.outMin>1||range.outMax<0||range.outMax>1||!Number.isInteger(step.preserve)||step.preserve<0||step.preserve>6)throw new Error('Invalid colorlevels settings');
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);
 if(!executable.includes(layout.pixelFormat))throw new Error('Colorlevels pixel format is not supported');
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Colorlevels frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid colorlevels plane count');
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index];
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(input.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error('Invalid colorlevels plane stride or storage');
  resident+=BigInt(input.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new Error('Colorlevels input plane storage exceeds allocation limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid colorlevels timestamp time base');
 const data=new Uint8Array(layout.bytes),packed=packedMaps[layout.pixelFormat],planar=layout.pixelFormat==='gbrp',nbComp=planar||packed![3]<0?3:4;
 if(packed){
  const [roffset,goffset,boffset,aoffset]=packed,haveAlpha=nbComp===4,pixelBytes=layout.planes[0]!.rowBytes/frame.width,stride=frame.linesizes[0]!,input=frame.planes[0]!;
  const offsets=[roffset,goffset,boffset,...(haveAlpha?[aoffset]:[])];
  // config_input/filter_frame auto min/max: each component's bytes are scanned over the packed row.
  const scan=(i:number,want:'min'|'max')=>{
   const off=offsets[i]!,acc={v:want==='min'?255:0};
   for(let y=0;y<frame.height;y++){const base=y*stride;for(let x=0;x<frame.width*pixelBytes;x+=pixelBytes){const v=input[base+x+off];if(v!==undefined)acc.v=want==='min'?Math.min(acc.v,v):Math.max(acc.v,v);}}
   return acc.v;
  };
  const table=levelTable(step,nbComp,scan),plane=layout.planes[0]!;
  for(let y=0;y<frame.height;y++)for(let x=0;x<frame.width;x++){
   const base=y*stride+x*pixelBytes,dst=plane.offset+y*plane.rowBytes+x*pixelBytes;
   const src=[input[base+roffset]!,input[base+goffset]!,input[base+boffset]!];
   const outs=[0,1,2].map(i=>levelRaw(src[i]!,table.coeff[i]!,table.imin[i]!,table.omin[i]!));
   if(step.preserve>0){
    // preserve_color rescales the truncated outputs by icolor/ocolor when ocolor>0; or/og/ob are ints in C.
    const [lin,lout]=preserveColor(step.preserve,src[0]!,src[1]!,src[2]!,outs[0]!,outs[1]!,outs[2]!);
    if(lout>0){const ratio=f(lin/lout);for(let i=0;i<3;i++)outs[i]=truncInt(f(outs[i]!*ratio));}
   }
   for(let i=0;i<3;i++)data[dst+offsets[i]!]=clip8(outs[i]!);
   if(haveAlpha)data[dst+aoffset]=level(input[base+aoffset]!,table.coeff[3]!,table.imin[3]!,table.omin[3]!);
  }
 }else{
  // gbrp: the auto min/max scan reads plane 0 at the rgba_map plane-index byte offset, so components R and B
  // scan G-plane bytes shifted by 2 and 1 — including stride padding or the next row, as native does.
  // Reads past the stored plane are skipped, matching FFMIN/FFMAX ignoring NaN.
  const stride0=frame.linesizes[0]!,plane0=frame.planes[0]!;
  const scan=(i:number,want:'min'|'max')=>{
   const off=gbrpMap[i]!,acc={v:want==='min'?255:0};
   for(let y=0;y<frame.height;y++)for(let x=0;x<frame.width;x++){const v=plane0[y*stride0+x+off];if(v!==undefined)acc.v=want==='min'?Math.min(acc.v,v):Math.max(acc.v,v);}
   return acc.v;
  };
  const table=levelTable(step,nbComp,scan);
  const inPlanes=frame.planes,strides=frame.linesizes,outPlanes=layout.planes;
  if(step.preserve===0){
   for(let c=0;c<3;c++){
    const plane=gbrpPlane[c]!,p=outPlanes[plane]!,stride=strides[plane]!,src=inPlanes[plane]!;
    for(let y=0;y<frame.height;y++)for(let x=0;x<frame.width;x++)data[p.offset+y*p.rowBytes+x]=level(src[y*stride+x]!,table.coeff[c]!,table.imin[c]!,table.omin[c]!);
   }
  }else{
   // The preserve path is per pixel across the three planes, like DO_COMMON's packed and planar variants.
   const [pR,pG,pB]=[outPlanes[2]!,outPlanes[0]!,outPlanes[1]!],[sR,sG,sB]=[strides[2]!,strides[0]!,strides[1]!],[iR,iG,iB]=[inPlanes[2]!,inPlanes[0]!,inPlanes[1]!];
   for(let y=0;y<frame.height;y++)for(let x=0;x<frame.width;x++){
    const ir=iR[y*sR+x]!,ig=iG[y*sG+x]!,ib=iB[y*sB+x]!;
    const outs=[levelRaw(ir,table.coeff[0]!,table.imin[0]!,table.omin[0]!),levelRaw(ig,table.coeff[1]!,table.imin[1]!,table.omin[1]!),levelRaw(ib,table.coeff[2]!,table.imin[2]!,table.omin[2]!)];
    const [lin,lout]=preserveColor(step.preserve,ir,ig,ib,outs[0]!,outs[1]!,outs[2]!);
    if(lout>0){const ratio=f(lin/lout);for(let i=0;i<3;i++)outs[i]=truncInt(f(outs[i]!*ratio));}
    data[pR.offset+y*pR.rowBytes+x]=clip8(outs[0]!);data[pG.offset+y*pG.rowBytes+x]=clip8(outs[1]!);data[pB.offset+y*pB.rowBytes+x]=clip8(outs[2]!);
   }
  }
 }
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/** enable= timelines and runtime commands are refused: the descriptor sets neither timeline nor geometryCommands. */
export const colorlevelsOperator=defineVideoOperator<ColorlevelsStep>({name:'colorlevels',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['format=gbrp,colorlevels=rimin=0.1:rimax=0.9','format=rgba,colorlevels=0.1:0.1:0.1:0:0.9:0.9:0.9:1:0.1:0.1:0.1:0:0.9:0.9:0.9:1:lum','format=rgb24,colorlevels=romin=0.1:romax=0.9:preserve=max'],
 parse:(token:FilterToken)=>singlePad(parseColorlevelsOptions(token.options)),
 formats:()=>colorlevelsPixelFormats,
 frame:(frame,step,options)=>colorlevelsVideoFrame(frame,step,options)});
