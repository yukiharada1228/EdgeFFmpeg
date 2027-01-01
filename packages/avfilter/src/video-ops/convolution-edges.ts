// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_convolution.c and convolution.h (sobel, prewitt, roberts, scharr, kirsch).
// See ../../NOTICE-CONVOLUTION-EDGES.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {PixelLayout,VideoFrameData} from '@edge-ffmpeg/avutil';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {filterOptions} from '../video-syntax.js';
import {filterIntegerOption} from '../activation/integer-option.js';
import type {FilterToken} from '../filter-topology.js';
import {filterFloatOption} from './options.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
export type ConvolutionEdgeName='sobel'|'prewitt'|'roberts'|'scharr'|'kirsch';
export const convolutionEdgeNames:readonly ConvolutionEdgeName[]=Object.freeze(['sobel','prewitt','roberts','scharr','kirsch']);
export type ConvolutionEdgeStep={readonly name:ConvolutionEdgeName;readonly planes:number;readonly scale:number;readonly delta:number};
export class VideoConvolutionEdgeError extends Error {}
/** The pinned vf_convolution.c pix_fmts in declared order (native-endian names), shared by the five operators:
 * planar YUV, YUVA, GBR(A)P and gray at every depth. A negotiated format outside the executable table is refused at plan time. */
export const convolutionEdgePixelFormats:readonly string[]=Object.freeze('yuva444p yuv444p yuv440p yuvj444p yuvj440p yuva422p yuv422p yuva420p yuv420p yuvj422p yuvj420p yuvj411p yuv411p yuv410p yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv444p10le yuv420p12le yuv422p12le yuv444p12le yuv440p12le yuv420p14le yuv422p14le yuv444p14le yuv420p16le yuv422p16le yuv444p16le yuva420p9le yuva422p9le yuva444p9le yuva420p10le yuva422p10le yuva444p10le yuva422p12le yuva444p12le yuva420p16le yuva422p16le yuva444p16le gbrp gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gbrap gbrap10le gbrap12le gbrap16le gray gray9le gray10le gray12le gray14le gray16le'.split(' '));
/** The eight-bit planar members with frame storage here; every other member (all 9..16-bit kernels, gbrap) is refused at plan time. */
export const convolutionEdgeExecutableFormats:readonly string[]=Object.freeze(convolutionEdgePixelFormats.filter(executableFormat));
/** common_options (class "kirsch/prewitt/roberts/scharr/sobel") in declaration order, which is also the shorthand order. */
const keys=['planes','scale','delta'] as const;
export function parseConvolutionEdgeOptions(name:ConvolutionEdgeName,options:string|null):ConvolutionEdgeStep{
 if(!convolutionEdgeNames.includes(name))throw new VideoFilterParseError('Unsupported convolution edge operator');
 let planes=15,scale=1,delta=0;
 for(const option of filterOptions(options,keys)){
  if(option.key==='planes'){try{planes=filterIntegerOption(option.value,{min:0,max:15,defaultValue:15});}catch(error){throw new VideoFilterParseError(`Invalid ${name} planes: ${(error as Error).message}`);}}
  else if(option.key==='scale')scale=filterFloatOption(option.value,{min:0,max:65535,defaultValue:1},`${name} scale`);
  else if(option.key==='delta')delta=filterFloatOption(option.value,{min:-65535,max:65535,defaultValue:0},`${name} delta`);
  else if(option.key==='enable')throw new VideoFilterParseError(`${name[0]!.toUpperCase()+name.slice(1)} timeline expressions are not implemented`);
  else throw new VideoFilterParseError(`Unsupported ${name} option`);
 }
 return Object.freeze({name,planes,scale,delta});
}
const f=Math.fround;
const bits=new Float32Array(1),words=new Int32Array(bits.buffer);
/** The float32 neighbour of a finite nonzero float32 one ulp away from zero (up) or towards zero (down). */
const neighbour=(value:number,away:boolean)=>{bits[0]=value;words[0]=words[0]!+(away?1:-1);return bits[0]!;};
/** fmaf(a,b,c) for float32 operands with one rounding: a*b is exact in binary64, the binary64 sum is corrected
 * when it lands exactly on a float32 rounding midpoint with a nonzero TwoSum residual (the only double-rounding case). */
export function fusedMultiplyAddFloat32(a:number,b:number,c:number):number{
 const p=a*b,s=p+c,r=f(s);
 if(r===s||!Number.isFinite(s))return r;
 const bb=s-p,e=(p-(s-bb))+(c-bb);if(e===0)return r;
 const other=Math.abs(r)>Math.abs(s)?neighbour(r,false):neighbour(r,true);
 if((r+other)/2!==s)return r;
 // s is the midpoint of r and other; the exact sum lies on the residual's side of it.
 return (e>0)===(other>r)?other:r;
}
/** av_clip_uint8 of the float -> int conversion: truncation toward zero, negatives to 0, above 255 to 255. The operands are
 * bounded (|result| <= 3825*65535+65535 < 2^31), so the arm64 fcvtzs and x86 cvttss2si saturation rules never apply. */
const clip8=(value:number)=>{const t=Math.trunc(value);return t<0?0:t>255?255:t;};
/** avpriv_mirror(x, w): reflects x into [0, w] around the edges, 0 when w is 0. */
export function avprivMirror(x:number,w:number):number{
 if(!w)return 0;
 while((x>>>0)>(w>>>0)){x=-x;if(x<0)x+=2*w;}
 return x;
}
/** Whether the reference object code contracts `sqrtf(...) * scale + delta` (and `suma*suma + sumb*sumb`) to fused
 * multiply-adds. The darwin-arm64 build emits fmadd/fmla at both sites in every kernel (scalar and NEON loops alike) and no
 * aarch64 assembly replaces them, so -cpuflags 0 ('scalar') runs the same contracted C. The linux-x86_64 build is configured
 * with --disable-x86asm (no ff_filter_sobel_avx512icl) and targets baseline x86-64 without FMA: every operation rounds. */
export const convolutionEdgeContracts=(arithmetic:PixelArithmetic|undefined)=>arithmetic!=='x86_64';
type Kernel=(c0:number,c1:number,c2:number,c3:number,c4:number,c5:number,c6:number,c7:number,c8:number)=>number;
/** One output sample from the 3x3 neighbourhood c0..c8 (row-major, c4 the centre), as the 8-bit filter_<name> computes it. */
export function convolutionEdgeKernel(name:ConvolutionEdgeName,scale:number,delta:number,contracts:boolean):Kernel{
 const apply=contracts?(value:number)=>clip8(fusedMultiplyAddFloat32(value,scale,delta)):(value:number)=>clip8(f(f(value*scale)+delta));
 // suma/sumb hold integers (or integers/256 for scharr) exactly in float32; the integer kernels' squares and their sum
 // stay below 2^24 and are exact either way, so only scharr depends on which square the contracted code rounds first:
 // the reference rounds sumb*sumb (fmul) and fuses suma*suma into it (fmadd/fmla), in the scalar and NEON loops alike.
 // sqrtf is correctly rounded, so it is the binary64 root of a float32 rounded to float32.
 const magnitude=(suma:number,sumb:number)=>f(Math.sqrt(contracts?fusedMultiplyAddFloat32(suma,suma,f(sumb*sumb)):f(f(suma*suma)+f(sumb*sumb))));
 switch(name){
  case 'sobel':return (c0,c1,c2,c3,_c4,c5,c6,c7,c8)=>apply(magnitude(-c0-2*c1-c2+c6+2*c7+c8,-c0+c2-2*c3+2*c5-c6+c8));
  case 'prewitt':return (c0,c1,c2,c3,_c4,c5,c6,c7,c8)=>apply(magnitude(-c0-c1-c2+c6+c7+c8,-c0+c2-c3+c5-c6+c8));
  case 'roberts':return (c0,c1,_c2,c3,c4)=>apply(magnitude(c0-c1,c4-c3));
  case 'scharr':return (c0,c1,c2,c3,_c4,c5,c6,c7,c8)=>apply(magnitude((-47*c0-162*c1-47*c2+47*c6+162*c7+47*c8)/256,(-47*c0+47*c2-162*c3+162*c5-47*c6+47*c8)/256));
  case 'kirsch':{
   // FFABS(max of the eight compass sums) is an integer in [0, 3825]: one table per frame.
   const table=new Uint8Array(3826);for(let v=0;v<table.length;v++)table[v]=apply(v);
   return (c0,c1,c2,c3,_c4,c5,c6,c7,c8)=>{
    const s0=5*(c0+c1+c2)-3*(c3+c5+c6+c7+c8),s1=5*(c1+c2+c3)-3*(c0+c5+c6+c7+c8),s2=5*(c2+c3+c5)-3*(c0+c1+c6+c7+c8),s3=5*(c3+c5+c6)-3*(c0+c1+c2+c7+c8);
    const s4=5*(c5+c6+c7)-3*(c0+c1+c2+c3+c8),s5=5*(c6+c7+c8)-3*(c0+c1+c2+c3+c5),s6=5*(c0+c7+c8)-3*(c1+c2+c3+c5+c6),s7=5*(c0+c1+c8)-3*(c2+c3+c5+c6+c7);
    return table[Math.abs(Math.max(Math.max(Math.max(s0,s1),Math.max(s2,s3)),Math.max(Math.max(s4,s5),Math.max(s6,s7))))]!;
   };
  }
 }
}
const checkStep=(step:ConvolutionEdgeStep)=>{
 if(!step||!convolutionEdgeNames.includes(step.name)||!Number.isInteger(step.planes)||step.planes<0||step.planes>15||typeof step.scale!=='number'||!(step.scale>=0&&step.scale<=65535)||f(step.scale)!==step.scale||typeof step.delta!=='number'||!(step.delta>=-65535&&step.delta<=65535)||f(step.delta)!==step.delta)throw new VideoConvolutionEdgeError('Invalid convolution edge settings');
};
/** The tight layout of an executable vf_convolution.c format; `noun` names the operator family in the refusal. */
export function convolutionLayout(pixelFormat:string,width:number,height:number,noun='convolution edge',fail:(message:string)=>Error=message=>new VideoConvolutionEdgeError(message)){
 const layout=pixelLayout(pixelFormat,width,height);
 if(!convolutionEdgeExecutableFormats.includes(layout.pixelFormat))throw fail(`${noun[0]!.toUpperCase()+noun.slice(1)} pixel format is not supported`);
 return layout;
}
const edgeLayout=(pixelFormat:string,width:number,height:number)=>convolutionLayout(pixelFormat,width,height);
/** The filter_frame input checks shared by every vf_convolution.c operator: executable layout, frame budget, plane count,
 * strides and storage, resident input bytes and the time base. Returns the tight output layout. */
export function checkConvolutionFrame(frame:VideoFrameData,maxFrameBytes:number,noun='convolution edge',fail:(message:string)=>Error=message=>new VideoConvolutionEdgeError(message)){
 const layout=convolutionLayout(frame.pixelFormat,frame.width,frame.height,noun,fail),title=noun[0]!.toUpperCase()+noun.slice(1);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw fail(`${title} frame exceeds allocation limit`);
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw fail(`Invalid ${noun} plane count`);
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index];
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(input.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw fail(`Invalid ${noun} plane stride or storage`);
  resident+=BigInt(input.length);
 }
 if(resident>BigInt(maxFrameBytes))throw fail(`${title} input plane storage exceeds allocation limit`);
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw fail(`Invalid ${noun} timestamp time base`);
 return layout;
}
/** filter_frame + filter_slice: per plane (planes mask clear: av_image_copy_plane) every row runs setup_3x3 with
 * avpriv_mirror borders. Slices split rows and every row reads only the input frame, so the slice count never changes bytes. */
export function convolutionEdgeVideoFrame(frame:VideoFrameData,step:ConvolutionEdgeStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();checkStep(step);
 const layout=checkConvolutionFrame(frame,maxFrameBytes);
 const kernel=convolutionEdgeKernel(step.name,step.scale,step.delta,convolutionEdgeContracts(options.arithmetic)),data=new Uint8Array(layout.bytes);
 for(const [index,plane]of layout.planes.entries()){
  const src=frame.planes[index]!,stride=frame.linesizes[index]!,{width,height}=plane;
  for(let y=0;y<height;y++){
   signal?.throwIfAborted();const row=y*stride,target=plane.offset+y*plane.rowBytes;
   if(!(step.planes&1<<index)){data.set(src.subarray(row,row+width),target);continue;}
   const up=avprivMirror(y-1,height-1)*stride,down=avprivMirror(y+1,height-1)*stride;
   for(let x=0;x<width;x++){
    if((x&16383)===16383)signal?.throwIfAborted();
    const l=avprivMirror(x-1,width-1),r=avprivMirror(x+1,width-1);
    data[target+x]=kernel(src[up+l]!,src[up+x]!,src[up+r]!,src[row+l]!,src[row+x]!,src[row+r]!,src[down+l]!,src[down+x]!,src[down+r]!);
   }
  }
 }
 return convolutionOutputFrame(frame,layout,data);
}
/** The tight output frame over `data`, carrying the input's size, pts and metadata (av_frame_copy_props). */
export function convolutionOutputFrame(frame:VideoFrameData,layout:PixelLayout,data:Uint8Array):VideoFrameData{
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/** Stateless per-frame operators; enable= (native TIMELINE_GENERIC) and runtime commands (native process_command) are refused. */
const edgeOperator=(name:ConvolutionEdgeName,examples:readonly string[])=>defineVideoOperator<ConvolutionEdgeStep>({name,role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples,
 parse:(token:FilterToken)=>singlePad(parseConvolutionEdgeOptions(name,token.options)),
 formats:()=>convolutionEdgePixelFormats,
 geometry:(_step,[input])=>{if(!input)throw new VideoConvolutionEdgeError(`${name} needs one input`);edgeLayout(input.format,input.width,input.height);return {width:input.width,height:input.height};},
 frame:(frame,step,options)=>convolutionEdgeVideoFrame(frame,step,options)});
export const sobelOperator=edgeOperator('sobel',['sobel','sobel=planes=1:scale=2:delta=10','format=yuv444p,sobel=7:0.5:-3']);
export const prewittOperator=edgeOperator('prewitt',['prewitt','prewitt=planes=3:scale=1.5','prewitt=1,hflip']);
export const robertsOperator=edgeOperator('roberts',['roberts','roberts=delta=20','roberts=planes=1:scale=4']);
export const scharrOperator=edgeOperator('scharr',['scharr','scharr=scale=3:delta=-5','format=gbrp,scharr=planes=5']);
export const kirschOperator=edgeOperator('kirsch',['kirsch','kirsch=scale=0.25','kirsch=planes=1:delta=-100']);
