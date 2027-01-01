// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_convolution.c (the generic convolution filter). See ../../NOTICE-CONVOLUTION.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterIntegerOption} from '../activation/integer-option.js';
import type {FilterToken} from '../filter-topology.js';
import {filterFloatOption} from './options.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {avprivMirror,checkConvolutionFrame,convolutionEdgeContracts,convolutionEdgePixelFormats,convolutionLayout,convolutionOutputFrame,fusedMultiplyAddFloat32} from './convolution-edges.js';
/** enum MatrixMode. */
export type ConvolutionMode=0|1|2;
export const MATRIX_SQUARE=0,MATRIX_ROW=1,MATRIX_COLUMN=2;
/** One plane after param_init: the parsed matrix (matrix_length entries), the mode, the kernel size (square side 3/5/7, or
 * the tap count for row/column), the float32 rdiv and bias, whether the plane is copied, and whether the square matrix is
 * the identity (same3x3/5x5/7x7). param_init only assigns filter_3x3/5x5/7x7 to non-identity square matrices, so an
 * identity matrix whose copy is cancelled by rdiv != 1 or bias != 0 leaves the eight-bit filter pointer NULL: Native
 * crashes (SIGSEGV) on the first frame. Such a plane is refused when the format has it. */
export type ConvolutionPlane={readonly matrix:readonly number[];readonly mode:ConvolutionMode;readonly size:number;readonly rdiv:number;readonly bias:number;readonly copy:boolean;readonly identity:boolean};
export type ConvolutionStep={readonly name:'convolution';readonly planes:readonly [ConvolutionPlane,ConvolutionPlane,ConvolutionPlane,ConvolutionPlane]};
export class VideoConvolutionError extends Error {}
/** convolution_options in declaration order, which is also the shorthand order. */
const keys=['0m','1m','2m','3m','0rdiv','1rdiv','2rdiv','3rdiv','0bias','1bias','2bias','3bias','0mode','1mode','2mode','3mode'] as const;
const INT_MAX=2147483647;
const f=Math.fround;
const cSpace=(character:string|undefined)=>character===' '||character==='\t'||character==='\n'||character==='\v'||character==='\f'||character==='\r';
/** sscanf(arg, "%d", &value): leading white space, an optional sign and decimal digits, converted as a 64-bit integer that
 * saturates (strtoimax on darwin, strtol on LP64 glibc) and then narrowed to int. No conversion leaves the slot unchanged,
 * which is its zero initial value here (priv is zero-allocated and param_init runs once). */
export function scanMatrixInteger(text:string):number|null{
 let i=0;while(cSpace(text[i]))i++;
 const match=/^[+-]?\d+/.exec(text.slice(i));if(!match)return null;
 let value=BigInt(match[0]);const max=(1n<<63n)-1n;value=value>max?max:value<-max-1n?-max-1n:value;
 return Number(BigInt.asIntN(32,value));
}
/** av_strtok(p, " |", ...) tokens, at most 49. */
export const matrixTokens=(text:string)=>text.split(/[ |]+/).filter(token=>token.length>0).slice(0,49);
const identity=(length:number)=>Array.from({length},(_,index)=>index===length>>1?1:0);
/** param_init for the "convolution" filter name: the matrix tokens, the float32 sum (1 when zero), rdiv = 1/sum when the
 * user rdiv is 0, the size check per mode and the identity-copy shortcut of square matrices. */
export function convolutionPlane(text:string,userRdiv:number,bias:number,mode:ConvolutionMode,label:string):ConvolutionPlane{
 const matrix=matrixTokens(text).map(token=>scanMatrixInteger(token)??0);
 let sum=0;for(const value of matrix)sum=f(sum+f(value));
 if(!(matrix.length&1))throw new VideoFilterParseError(`Invalid convolution ${label}: number of matrix elements must be odd`);
 let size:number,copy=false;
 if(mode===MATRIX_ROW||mode===MATRIX_COLUMN)size=matrix.length;
 else if(matrix.length===9||matrix.length===25||matrix.length===49){size=Math.sqrt(matrix.length);const same=identity(matrix.length);copy=matrix.every((value,index)=>value===same[index]);}
 // Native returns AVERROR(EINVAL) without a message.
 else throw new VideoFilterParseError(`Invalid convolution ${label}: a square matrix needs 9, 25 or 49 elements`);
 if(sum===0)sum=1;
 let rdiv=userRdiv;if(rdiv===0)rdiv=f(1/sum);
 const identical=copy;
 if(copy&&(rdiv!==1||bias!==0))copy=false;
 return Object.freeze({matrix:Object.freeze(matrix),mode,size,rdiv,bias,copy,identity:identical});
}
export function parseConvolutionOptions(options:string|null):ConvolutionStep{
 const matrices=['0 0 0 0 1 0 0 0 0','0 0 0 0 1 0 0 0 0','0 0 0 0 1 0 0 0 0','0 0 0 0 1 0 0 0 0'],rdivs=[0,0,0,0],biases=[0,0,0,0],modes:ConvolutionMode[]=[0,0,0,0];
 for(const option of filterOptions(options,keys)){
  const match=/^([0-3])(m|rdiv|bias|mode)$/.exec(option.key);
  if(match){
   const plane=Number(match[1]),kind=match[2];
   if(kind==='m')matrices[plane]=option.value;
   else if(kind==='rdiv')rdivs[plane]=filterFloatOption(option.value,{min:0,max:INT_MAX,defaultValue:0},`convolution ${option.key}`);
   else if(kind==='bias')biases[plane]=filterFloatOption(option.value,{min:0,max:INT_MAX,defaultValue:0},`convolution ${option.key}`);
   else{try{modes[plane]=filterIntegerOption(option.value,{min:0,max:2,defaultValue:0,constants:{square:0,row:1,column:2}}) as ConvolutionMode;}catch(error){throw new VideoFilterParseError(`Invalid convolution ${option.key}: ${(error as Error).message}`);}}
  }else if(option.key==='enable')throw new VideoFilterParseError('Convolution timeline expressions are not implemented');
  else throw new VideoFilterParseError('Unsupported convolution option');
 }
 // param_init configures all four planes whatever the format's plane count, so a bad 3m fails a three-plane format too.
 const planes=[0,1,2,3].map(plane=>convolutionPlane(matrices[plane]!,rdivs[plane]!,biases[plane]!,modes[plane]!,`${plane}m`)) as [ConvolutionPlane,ConvolutionPlane,ConvolutionPlane,ConvolutionPlane];
 return Object.freeze({name:'convolution',planes:Object.freeze(planes)});
}
/** The output byte of the eight-bit filter_3x3/5x5/7x7/row/column kernels for the wrapped unsigned sum:
 * av_clip_uint8((int)sum * rdiv + bias + 0.5f). The darwin-arm64 vf_convolution.o converts with scvtf, fuses
 * sum*rdiv+bias (fmadd/fmla in the scalar and NEON loops), adds 0.5f separately and converts with the saturating fcvtzs.
 * The linux-x86_64 reference (--disable-x86asm: no ff_filter_3x3_sse4; no FMA) rounds each operation, and cvttss2si
 * returns INT_MIN for a result outside int, which av_clip_uint8 turns into 0. */
export function convolutionOutput(sum:number,rdiv:number,bias:number,contracts:boolean):number{
 const value=f(sum|0),result=contracts?f(fusedMultiplyAddFloat32(value,rdiv,bias)+0.5):f(f(f(value*rdiv)+bias)+0.5);
 if(!contracts&&!(result<2147483648&&result>=-2147483648))return 0;
 const t=Math.trunc(result);return t<=0?0:t>255?255:t;
}
const checkPlane=(plane:ConvolutionPlane)=>{
 if(!plane||!Array.isArray(plane.matrix)||typeof plane.identity!=='boolean'||!plane.matrix.every(value=>Number.isInteger(value)&&value>=-2147483648&&value<=INT_MAX)||!(plane.mode===0||plane.mode===1||plane.mode===2)||typeof plane.copy!=='boolean')return false;
 if(plane.mode===MATRIX_SQUARE?!([3,5,7].includes(plane.size)&&plane.matrix.length===plane.size*plane.size):!(plane.matrix.length===plane.size&&plane.size%2===1&&plane.size<=49))return false;
 return typeof plane.rdiv==='number'&&plane.rdiv!==0&&Number.isFinite(plane.rdiv)&&f(plane.rdiv)===plane.rdiv&&typeof plane.bias==='number'&&plane.bias>=0&&plane.bias<=2147483648&&f(plane.bias)===plane.bias;
};
const checkStep=(step:ConvolutionStep)=>{if(!step||step.name!=='convolution'||!Array.isArray(step.planes)||step.planes.length!==4||!step.planes.every(checkPlane))throw new VideoConvolutionError('Invalid convolution settings');};
/** Refuses the planes of a `planeCount`-plane format whose eight-bit filter Native leaves NULL (see ConvolutionPlane). */
export function refuseNullConvolutionFilters(step:ConvolutionStep,planeCount:number):void{
 for(let plane=0;plane<planeCount;plane++){const settings=step.planes[plane]!;if(settings.identity&&!settings.copy)throw new VideoConvolutionError(`convolution ${plane}m: an identity ${settings.size}x${settings.size} matrix with ${plane}rdiv != 1 or ${plane}bias != 0 is not implemented (Native calls a NULL eight-bit filter and crashes)`);}
}
/** filter_frame + filter_slice: per plane (copy: av_image_copy_plane) every sample sums its taps read through
 * avpriv_mirror(., w-1) / avpriv_mirror(., h-1): square matrices over the size x size neighbourhood (setup_3x3/5x5/7x7),
 * row matrices along the row (setup_row) and column matrices down the column (setup_column). The unsigned products and sum
 * wrap modulo 2^32. The unmirrored middle runs and the 16-column groups of filter_column compute the same per-sample sums
 * (only columns past the plane width, which are never visible, differ), so slices never change bytes. */
export function convolutionVideoFrame(frame:VideoFrameData,step:ConvolutionStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();checkStep(step);
 const layout=checkConvolutionFrame(frame,maxFrameBytes,'convolution',message=>new VideoConvolutionError(message));refuseNullConvolutionFilters(step,layout.planes.length);
 const contracts=convolutionEdgeContracts(options.arithmetic),data=new Uint8Array(layout.bytes);
 for(const [index,plane]of layout.planes.entries()){
  const settings=step.planes[index]!,src=frame.planes[index]!,stride=frame.linesizes[index]!,{width,height}=plane;
  if(settings.copy){for(let y=0;y<height;y++)data.set(src.subarray(y*stride,y*stride+width),plane.offset+y*plane.rowBytes);continue;}
  const {matrix,mode,size,rdiv,bias}=settings,radius=size>>1;
  // Tap offsets: dx/dy per tap index, matching the setup_* pointer order.
  const taps=mode===MATRIX_SQUARE?size*size:size,dx=new Int32Array(taps),dy=new Int32Array(taps);
  for(let i=0;i<taps;i++){if(mode===MATRIX_SQUARE){dx[i]=i%size-radius;dy[i]=Math.floor(i/size)-radius;}else if(mode===MATRIX_ROW)dx[i]=i-radius;else dy[i]=i-radius;}
  const columns=new Int32Array(taps*width),rows=new Int32Array(taps*height);
  for(let x=0;x<width;x++)for(let i=0;i<taps;i++)columns[x*taps+i]=avprivMirror(x+dx[i]!,width-1);
  for(let y=0;y<height;y++)for(let i=0;i<taps;i++)rows[y*taps+i]=avprivMirror(y+dy[i]!,height-1)*stride;
  for(let y=0;y<height;y++){
   signal?.throwIfAborted();const target=plane.offset+y*plane.rowBytes,rowBase=y*taps;
   for(let x=0;x<width;x++){
    const columnBase=x*taps;let sum=0;
    for(let i=0;i<taps;i++)sum=sum+Math.imul(src[rows[rowBase+i]!+columns[columnBase+i]!]!,matrix[i]!)|0;
    data[target+x]=convolutionOutput(sum,rdiv,bias,contracts);
   }
  }
 }
 return convolutionOutputFrame(frame,layout,data);
}
/** Stateless per-frame operator; enable= (native TIMELINE_GENERIC) and runtime commands (native process_command re-running
 * param_init) are refused. formats() is the vf_convolution.c list shared with the edge operators. */
export const convolutionOperator=defineVideoOperator<ConvolutionStep>({name:'convolution',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,
 examples:['convolution','convolution=0 -1 0 -1 5 -1 0 -1 0:0 -1 0 -1 5 -1 0 -1 0:0 -1 0 -1 5 -1 0 -1 0','convolution=0m=1 4 6 4 1:0rdiv=1/16:0mode=row','convolution=0m=1|2|1:0mode=column:0bias=3'],
 parse:(token:FilterToken)=>singlePad(parseConvolutionOptions(token.options)),
 formats:()=>convolutionEdgePixelFormats,
 geometry:(step,[input])=>{if(!input)throw new VideoConvolutionError('convolution needs one input');const layout=convolutionLayout(input.format,input.width,input.height,'convolution',message=>new VideoConvolutionError(message));refuseNullConvolutionFilters(step,layout.planes.length);return {width:input.width,height:input.height};},
 frame:(frame,step,options)=>convolutionVideoFrame(frame,step,options)});
