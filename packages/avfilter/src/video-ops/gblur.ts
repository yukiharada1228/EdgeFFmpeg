// SPDX-License-Identifier: BSD-2-Clause AND LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_gblur.c, vf_gblur_init.h and gblur.h. See ../../NOTICE-GBLUR.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterIntegerOption} from '../activation/integer-option.js';
import type {FilterToken} from '../filter-topology.js';
import {filterFloatOption} from './options.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
import {checkConvolutionFrame,convolutionEdgeContracts,convolutionLayout,convolutionOutputFrame,fusedMultiplyAddFloat32} from './convolution-edges.js';
export type GblurStep={readonly name:'gblur';readonly sigma:number;readonly steps:number;readonly planes:number;readonly sigmaV:number};
export class VideoGblurError extends Error {}
/** The pinned vf_gblur.c pix_fmts in declared order (native-endian names): the vf_convolution.c list plus the float formats. */
export const gblurPixelFormats:readonly string[]=Object.freeze('yuva444p yuv444p yuv440p yuvj444p yuvj440p yuva422p yuv422p yuva420p yuv420p yuvj422p yuvj420p yuvj411p yuv411p yuv410p yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv444p10le yuv420p12le yuv422p12le yuv444p12le yuv440p12le yuv420p14le yuv422p14le yuv444p14le yuv420p16le yuv422p16le yuv444p16le yuva420p9le yuva422p9le yuva444p9le yuva420p10le yuva422p10le yuva444p10le yuva422p12le yuva444p12le yuva420p16le yuva422p16le yuva444p16le gbrp gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gbrap gbrap10le gbrap12le gbrap16le gray gray9le gray10le gray12le gray14le gray16le gbrpf32le gbrapf32le grayf32le'.split(' '));
/** The eight-bit planar members with frame storage here (the vf_convolution.c executable set); every other member
 * (9..16-bit, float, gbrap) is refused at plan time. */
export const gblurExecutableFormats:readonly string[]=Object.freeze(gblurPixelFormats.filter(executableFormat));
/** gblur_options in declaration order, which is also the shorthand order. */
const keys=['sigma','steps','planes','sigmaV'] as const;
export function parseGblurOptions(options:string|null):GblurStep{
 let sigma=0.5,steps=1,planes=15,sigmaV=-1;
 for(const option of filterOptions(options,keys)){
  if(option.key==='sigma')sigma=filterFloatOption(option.value,{min:0,max:1024,defaultValue:0.5},'gblur sigma');
  else if(option.key==='sigmaV')sigmaV=filterFloatOption(option.value,{min:-1,max:1024,defaultValue:-1},'gblur sigmaV');
  else if(option.key==='steps'){try{steps=filterIntegerOption(option.value,{min:1,max:6,defaultValue:1});}catch(error){throw new VideoFilterParseError(`Invalid gblur steps: ${(error as Error).message}`);}}
  else if(option.key==='planes'){try{planes=filterIntegerOption(option.value,{min:0,max:15,defaultValue:15});}catch(error){throw new VideoFilterParseError(`Invalid gblur planes: ${(error as Error).message}`);}}
  else if(option.key==='enable')throw new VideoFilterParseError('Gblur timeline expressions are not implemented');
  else throw new VideoFilterParseError('Unsupported gblur option');
 }
 return Object.freeze({name:'gblur',sigma,steps,planes,sigmaV});
}
const f=Math.fround;
/** isnormal() of a float32 value: finite, nonzero and not subnormal. */
const isNormal=(value:number)=>Number.isFinite(value)&&Math.abs(value)>=2**-126;
export type GblurParams={readonly postscale:number;readonly boundaryscale:number;readonly nu:number};
/** set_params: lambda from the float32 sigma*sigma in binary64, dnu, pow and the reciprocal in binary64, each stored as
 * float32 and replaced when not normal. The reference contracts 1+2*lambda and 1+4*lambda to fmadd; both products are
 * exact (powers of two), so the contraction changes nothing. pow is the platform libm; V8's Math.pow agrees with the
 * darwin-arm64 libm after the float32 store on a 2.4M-point sigma/steps sweep (docs/contributing/gblur.md). */
export function gblurParams(sigma:number,steps:number):GblurParams{
 const lambda=f(sigma*sigma)/(2*steps),dnu=(1+2*lambda-Math.sqrt(1+4*lambda))/(2*lambda);
 let postscale=f(Math.pow(dnu/lambda,steps)),boundaryscale=f(1/(1-dnu)),nu=f(dnu);
 if(!isNormal(postscale))postscale=1;if(!isNormal(boundaryscale))boundaryscale=1;if(!isNormal(nu))nu=0;
 return Object.freeze({postscale,boundaryscale,nu});
}
/** lrintf in the default rounding mode: round half to even. */
const lrint=(value:number)=>{const floor=Math.floor(value),diff=value-floor;return diff>0.5||diff===0.5&&floor%2!==0?floor+1:floor;};
/** horiz_slice_c, verti_slice_c (do_vertical_columns) and postscale_c over one packed width*height float32 plane.
 * `ptr[x] += nu * ptr[x-1]` is one fmadd in the darwin-arm64 vf_gblur.o (scalar loops in both directions; no NEON or
 * aarch64 assembly exists for gblur) and two rounded operations on the linux-x86_64 reference (--disable-x86asm, no FMA).
 * Columns are independent, so the 8-column grouping and the slice split never change bytes. */
export function gaussianIir2d(buffer:Float32Array,width:number,height:number,step:GblurStep,contracts:boolean,signal?:AbortSignal):void{
 const sigmaV=step.sigmaV<0?step.sigma:step.sigmaV,h=gblurParams(step.sigma,step.steps),v=gblurParams(sigmaV,step.steps),steps=step.steps;
 const madd=contracts?fusedMultiplyAddFloat32:(a:number,b:number,c:number)=>f(f(a*b)+c);
 for(let y=0;y<height;y++){
  if((y&63)===63)signal?.throwIfAborted();const row=y*width;
  for(let s=0;s<steps;s++){
   buffer[row]=buffer[row]!*h.boundaryscale;
   let x:number;for(x=1;x<width;x++)buffer[row+x]=madd(h.nu,buffer[row+x-1]!,buffer[row+x]!);
   x=width-1;buffer[row+x]=buffer[row+x]!*h.boundaryscale;
   for(;x>0;x--)buffer[row+x-1]=madd(h.nu,buffer[row+x]!,buffer[row+x-1]!);
  }
 }
 const pixels=width*height;
 for(let x=0;x<width;x++){
  if((x&63)===63)signal?.throwIfAborted();
  for(let s=0;s<steps;s++){
   buffer[x]=buffer[x]!*v.boundaryscale;
   let i:number;for(i=width;i<pixels;i+=width)buffer[x+i]=madd(v.nu,buffer[x+i-width]!,buffer[x+i]!);
   i=pixels-width;buffer[x+i]=buffer[x+i]!*v.boundaryscale;
   for(;i>0;i-=width)buffer[x+i-width]=madd(v.nu,buffer[x+i]!,buffer[x+i-width]!);
  }
 }
 // postscale_c: the multiply, then av_clipf as compiled (fcsel on a > min, then a > max), so NaN becomes min.
 const postscale=f(h.postscale*v.postscale);
 for(let i=0;i<pixels;i++){let value=f(buffer[i]!*postscale);value=value>0?value:0;buffer[i]=value>255?255:value;}
}
const checkStep=(step:GblurStep)=>{
 if(!step||step.name!=='gblur'||typeof step.sigma!=='number'||!(step.sigma>=0&&step.sigma<=1024)||f(step.sigma)!==step.sigma||!Number.isInteger(step.steps)||step.steps<1||step.steps>6||!Number.isInteger(step.planes)||step.planes<0||step.planes>15||typeof step.sigmaV!=='number'||!(step.sigmaV>=-1&&step.sigmaV<=1024)||f(step.sigmaV)!==step.sigmaV)throw new VideoGblurError('Invalid gblur settings');
};
const gblurLayout=(pixelFormat:string,width:number,height:number)=>convolutionLayout(pixelFormat,width,height,'gblur',message=>new VideoGblurError(message));
/** filter_frame: per plane (planes mask clear: copied) the samples are loaded into the float buffer, gaussianiir2d runs and
 * lrintf stores the clipped result back. */
export function gblurVideoFrame(frame:VideoFrameData,step:GblurStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();checkStep(step);
 const layout=checkConvolutionFrame(frame,maxFrameBytes,'gblur',message=>new VideoGblurError(message));
 // The float32 plane buffer (native s->buffer) is a second allocation bounded like the frame.
 if(4*frame.width*frame.height>maxFrameBytes)throw new VideoGblurError('Gblur workspace exceeds allocation limit');
 const contracts=convolutionEdgeContracts(options.arithmetic),data=new Uint8Array(layout.bytes),buffer=new Float32Array(frame.width*frame.height);
 for(const [index,plane]of layout.planes.entries()){
  signal?.throwIfAborted();
  const src=frame.planes[index]!,stride=frame.linesizes[index]!,{width,height}=plane;
  if(!(step.planes&1<<index)){for(let y=0;y<height;y++)data.set(src.subarray(y*stride,y*stride+width),plane.offset+y*plane.rowBytes);continue;}
  for(let y=0;y<height;y++)for(let x=0;x<width;x++)buffer[y*width+x]=src[y*stride+x]!;
  gaussianIir2d(buffer,width,height,step,contracts,signal);
  for(let y=0;y<height;y++){const target=plane.offset+y*plane.rowBytes;for(let x=0;x<width;x++)data[target+x]=lrint(buffer[y*width+x]!);}
 }
 return convolutionOutputFrame(frame,layout,data);
}
/** Stateless per-frame operator; enable= (native TIMELINE_GENERIC) and runtime commands (native ff_filter_process_command on
 * every option) are refused. */
export const gblurOperator=defineVideoOperator<GblurStep>({name:'gblur',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['gblur','gblur=sigma=2:steps=1','gblur=sigma=5:sigmaV=1:planes=1','format=gbrp,gblur=3:4:5:0.5'],
 parse:(token:FilterToken)=>singlePad(parseGblurOptions(token.options)),
 formats:()=>gblurPixelFormats,
 geometry:(_step,[input])=>{if(!input)throw new VideoGblurError('gblur needs one input');gblurLayout(input.format,input.width,input.height);return {width:input.width,height:input.height};},
 frame:(frame,step,options)=>gblurVideoFrame(frame,step,options)});
