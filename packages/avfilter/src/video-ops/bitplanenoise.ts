// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_bitplanenoise.c. See ../../NOTICE-BITPLANENOISE.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterIntegerOption} from '../activation/integer-option.js';
import {filterBoolean} from './options.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
export type BitplanenoiseStep={readonly name:'bitplanenoise';readonly bitplane:number;readonly filter:boolean};
/** The pinned pixfmts in declared order (native-endian names): planar YUV and GBRP at every depth plus gray; no YUVA, no packed formats. */
export const bitplanenoisePixelFormats:readonly string[]=Object.freeze('yuv444p yuv422p yuv420p yuv411p yuv440p yuvj422p yuvj444p yuvj420p yuvj411p yuvj440p yuv444p9le yuv422p9le yuv420p9le yuv444p10le yuv422p10le yuv420p10le yuv440p10le yuv444p12le yuv422p12le yuv420p12le yuv440p12le yuv444p14le yuv422p14le yuv420p14le yuv444p16le yuv422p16le yuv420p16le gbrp gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gray gray9le gray10le gray12le gray14le gray16le'.split(' '));
/** The eight-bit members with frame storage here. */
const executable:readonly string[]=Object.freeze(bitplanenoisePixelFormats.filter(executableFormat));
/** AV_OPT_TYPE_INT bitplane 1..16 and AV_OPT_TYPE_BOOL filter 0..1, in declaration (shorthand) order. */
export function parseBitplanenoiseOptions(options:string|null):BitplanenoiseStep{
 const values={bitplane:1,filter:false};
 for(const option of filterOptions(options,['bitplane','filter'])){
  if(option.key==='bitplane'){
   try{values.bitplane=filterIntegerOption(option.value,{min:1,max:16,defaultValue:1});}catch(error){throw new VideoFilterParseError(`Invalid bitplanenoise bitplane: ${(error as Error).message}`);}
  }else if(option.key==='filter'){
   try{values.filter=filterBoolean(option.value);}catch(error){throw new VideoFilterParseError(`Invalid bitplanenoise filter: ${(error as Error).message}`);}
  }else if(option.key==='enable')throw new VideoFilterParseError('Bitplanenoise timeline expressions are not implemented');
  else throw new VideoFilterParseError('Unsupported bitplanenoise option');
 }
 return Object.freeze({name:'bitplanenoise',...values});
}
/** CHECK_BIT's three-neighbor masked-bit vote; indices follow the native pointer arithmetic. Native reads its own
 * padding when planeheight is 1 (linesize collapses to 0, so every vertical offset lands on the same row, self-match
 * included) — reproduced via neighborStride=0. For planewidth 1 native's trailing CHECK_BIT reads past the row
 * (undefined behavior); this port applies the left-edge vote once per pixel instead. */
const masked=(input:Uint8Array,index:number,mask:number)=>(input[index]??0)&mask;
/** filter_frame's 8-bit path: every row votes against its right/down (or right/up on the last row) neighbors and,
 * with filter=1, stores factor*bit. stats counts feed the lavfi.bitplanenoise.<plane>.<bitplane> metadata as "%f". */
export function bitplanenoiseVideoFrame(frame:VideoFrameData,step:BitplanenoiseStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const {bitplane,filter}=step;
 if(!Number.isInteger(bitplane)||bitplane<1||bitplane>16||typeof filter!=='boolean')throw new Error('Invalid bitplanenoise settings');
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);if(!executable.includes(layout.pixelFormat))throw new Error('Bitplanenoise pixel format is not supported');
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Bitplanenoise frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid bitplanenoise plane count');
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index];
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(input.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error('Invalid bitplanenoise plane stride or storage');
  resident+=BigInt(input.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new Error('Bitplanenoise input plane storage exceeds allocation limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid bitplanenoise timestamp time base');
 const mask=1<<(bitplane-1),factor=255,metadata:Record<string,unknown>={...frame.metadata},stats=new Array<number>(layout.planes.length).fill(0);
 // filter=0 reuses the input frame natively; metadata is still written, so the adaptation returns a copy with it.
 const data=filter?new Uint8Array(layout.bytes):null;
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index]!,stride=frame.linesizes[index]!,output=data===null?null:data.subarray(plane.offset,plane.offset+plane.bytes);
  const neighborStride=plane.height>1?stride:0,count=plane.width*plane.height;
  const vote=(base:number,x:number,a:number,b:number,c:number)=>{
   const value=masked(input,base+x,mask);
   return (((masked(input,base+x+a,mask)===value?1:0)+(masked(input,base+x+b,mask)===value?1:0)+(masked(input,base+x+c,mask)===value?1:0))>1?1:0);
  };
  // Rows 0..height-2 vote downward; the last row votes upward, matching the two native passes.
  for(let y=0;y<plane.height-1;y++){
   signal?.throwIfAborted();const base=y*stride,outBase=y*plane.rowBytes;
   for(let x=0;x<plane.width;x++){
    const offsets=x===0?[1,1+neighborStride,neighborStride]:x===plane.width-1?[-1,-1+neighborStride,neighborStride]:[-1,1,neighborStride];
    const bit=vote(base,x,offsets[0]!,offsets[1]!,offsets[2]!);stats[index]=stats[index]!+bit;if(output)output[outBase+x]=factor*bit;
   }
  }
  const base=(plane.height-1)*stride,outBase=(plane.height-1)*plane.rowBytes;
  for(let x=0;x<plane.width;x++){
   const offsets=x===0?[1,1-neighborStride,-neighborStride]:x===plane.width-1?[-1,-1-neighborStride,-neighborStride]:[-1,1,-neighborStride];
   const bit=vote(base,x,offsets[0]!,offsets[1]!,offsets[2]!);stats[index]=stats[index]!+bit;if(output)output[outBase+x]=factor*bit;
  }
  // stats is float in native: the count/area division rounds to float32 before the double-precision %f expression.
  const fraction=Math.fround(stats[index]!/count);metadata[`lavfi.bitplanenoise.${index}.${bitplane}`]=(1-2*Math.abs(fraction-0.5)).toFixed(6);
 }
 if(data===null)return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:frame.planes,linesizes:frame.linesizes,pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata};
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata};
}
/** enable= timelines and runtime commands are refused: the descriptor sets neither timeline nor geometryCommands. */
export const bitplanenoiseOperator=defineVideoOperator<BitplanenoiseStep>({name:'bitplanenoise',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['bitplanenoise','bitplanenoise=bitplane=3','bitplanenoise=5:1','bitplanenoise=filter=1,hflip'],
 parse:(token:FilterToken)=>singlePad(parseBitplanenoiseOptions(token.options)),
 formats:()=>bitplanenoisePixelFormats,
 frame:(frame,step,options)=>bitplanenoiseVideoFrame(frame,step,options)});
