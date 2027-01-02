// SPDX-License-Identifier: LGPL-2.1-or-later
// Packed 8-bit 4:2:2 (yuyv422, uyvy422, yvyu422) conversion adapted from pinned
// libswscale/input.c (yuy2ToY_c, yuy2ToUV_c, uyvyToY_c, uyvyToUV_c, yvy2ToUV_c),
// output.c (yuv2422_X/_2/_1_c_template and the yuv2yuyv422/yuv2uyvy422/yuv2yvyu422
// wrappers), vscale.c (packed_vscale), hscale_fast_bilinear.c (ff_hyscale_fast_c,
// ff_hcscale_fast_c), utils.c (sws_init_context scaler selection, initFilter),
// swscale_unscaled.c (packedCopyWrapper, yuyvToYuv420Wrapper, yuyvToYuv422Wrapper,
// uyvyToYuv420Wrapper, uyvyToYuv422Wrapper, yuv422pToYuy2Wrapper,
// yuv422pToUyvyWrapper, planarToYuy2Wrapper, planarToUyvyWrapper and their
// ff_get_unscaled_swscale selection), rgb2rgb_template.c (yuvPlanartoyuy2_c,
// yuvPlanartouyvy_c, yuyvtoyuv420_c, yuyvtoyuv422_c, uyvytoyuv420_c,
// uyvytoyuv422_c) and graph.c (slice split, frame_shift) at commit
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8.
// Copyright (C) 2001-2012 Michael Niedermayer <michaelni@gmx.at>
// Copyright (C) 2015 Pedro Arthur <bygrandao@gmail.com>
// Copyright (C) 2024 Niklas Haas
// See ../NOTICE-PACKED-YUV422 and ../LICENSES/LGPL-2.1-or-later.txt.
import {pixelLayout,scaleSampleAspectRatio} from '@edge-ffmpeg/avutil';
import type {PixelLayout,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import type {ChromaAxis} from './chroma-filter.js';
import {bicubicAxis,bicubicAxisBound} from './chroma-filter.js';
import {bilinearAxis,bilinearAxisBound} from './interpolation/bilinear-axis.js';
import {pointAxis,pointAxisBound} from './interpolation/point-axis.js';
import {componentHorizontal,componentResizeSamples,renderComponentResize} from './component-resize.js';
import type {FastBilinearHorizontal,ResizeSample} from './component-resize.js';
import {inverseResizePlan,renderInverseResize} from './inverse-resize.js';
import {convertedColorMetadata} from './inverse-coefficients.js';
import {validateScalerColors} from './color-format.js';
import type {PixelArithmetic} from './inverse.js';

/** The packed 8-bit 4:2:2 layouts with frame storage and conversion here. */
export const packedYuv422Formats:readonly string[]=Object.freeze(['yuyv422','uyvy422','yvyu422']);
export const isPackedYuv422=(format:string)=>packedYuv422Formats.includes(format);
/** The unpacked formats the packed conversions are scoped to (both directions). */
export const packedYuv422Partners:readonly string[]=Object.freeze(['yuv420p','yuv422p','yuv444p','gray','rgb24','rgba']);
/** The -sws_flags scaler algorithms modelled for packed 4:2:2 conversions. */
export type PackedYuvScaler='bicubic'|'bilinear'|'fast_bilinear'|'neighbor';
export const packedYuvScalers:readonly PackedYuvScaler[]=Object.freeze(['bicubic','bilinear','fast_bilinear','neighbor']);
export class PackedYuvConversionError extends Error {}
/** Byte offsets of Y0, U, Y1 and V inside one four-byte macropixel (pixdesc comp offsets). */
const macropixel:Readonly<Record<string,readonly [number,number,number,number]>>=Object.freeze({yuyv422:[0,1,2,3],uyvy422:[1,0,3,2],yvyu422:[0,3,2,1]});
/** Pairs with at least one packed 4:2:2 side; every such pair is answered by this module (supported or refused). */
export const involvesPackedYuv422=(input:string,output:string)=>isPackedYuv422(input)||isPackedYuv422(output);
const partner=(format:string)=>isPackedYuv422(format)||packedYuv422Partners.includes(format);
/** Format-level support; geometry, scaler and arithmetic are checked by packedYuvConversionRefusal. */
export const canConvertPackedYuv422=(input:string,output:string)=>involvesPackedYuv422(input,output)&&partner(input)&&partner(output);
/** sws_init_context: SWS_FAST_BILINEAR becomes SWS_BILINEAR when srcW < 8 or dstW <= 8. */
export function effectivePackedScaler(scaler:PackedYuvScaler,sw:number,dw:number):PackedYuvScaler{return scaler==='fast_bilinear'&&(sw<8||dw<=8)?'bilinear':scaler;}
type Route='copy'|'yuyv-to-yuv420'|'yuyv-to-yuv422'|'yuv422-to-yuyv'|'yuv420-to-yuyv-lq'|'generic';
/** The converter ff_get_unscaled_swscale (or the generic scaler) selects for the pair. */
function route(input:string,output:string,sw:number,sh:number,dw:number,dh:number,scaler:PackedYuvScaler):Route{
 if(sw!==dw||sh!==dh)return 'generic';
 const effective=effectivePackedScaler(scaler,sw,dw);
 if(input===output)return 'copy';
 if(input==='yuv422p'&&(output==='yuyv422'||output==='uyvy422'))return 'yuv422-to-yuyv';
 if(input==='yuv420p'&&(output==='yuyv422'||output==='uyvy422')&&(effective==='fast_bilinear'||effective==='neighbor'))return 'yuv420-to-yuyv-lq';
 if((input==='yuyv422'||input==='uyvy422')&&output==='yuv420p')return 'yuyv-to-yuv420';
 if((input==='yuyv422'||input==='uyvy422')&&output==='yuv422p')return 'yuyv-to-yuv422';
 return 'generic';
}
/** Geometry, scaler and arithmetic Native leaves undefined or that are not modelled here; null when the conversion is supported. */
export function packedYuvConversionRefusal(input:string,output:string,sw:number,sh:number,dw:number,dh:number,scaler:PackedYuvScaler='bicubic',arithmetic:PixelArithmetic='aarch64'):string|null{
 if(!canConvertPackedYuv422(input,output))return `${input} to ${output} conversion is not implemented`;
 if(!packedYuvScalers.includes(scaler))return `The ${String(scaler)} scaler is not implemented for packed 4:2:2 conversion`;
 if(!['aarch64','scalar','x86_64'].includes(arithmetic))return 'Invalid pixel arithmetic profile';
 const selected=route(input,output,sw,sh,dw,dh,scaler);
 // The packed writers emit (dstW + 1) >> 1 macropixels: the odd column takes an intermediate luma sample past dstW that
 // hScale never wrote, and the unscaled interleavers leave that column unwritten.
 if(isPackedYuv422(output)&&selected!=='copy'&&dw%2!==0)return `${input} to ${output} with an odd output width is not implemented (Native fills the odd column from intermediate memory past the output width)`;
 if(selected==='yuyv-to-yuv420'&&sh%2!==0)return `${input} to yuv420p with an odd height is not implemented (Native leaves the last chroma row unwritten)`;
 // x86 builds swap in MMXEXT/SSE2 packed writers and pavgb-rounded yuyvtoyuv420 kernels that the pinned arm64 reference cannot verify.
 if(arithmetic==='x86_64'&&(selected==='generic'||selected==='yuyv-to-yuv420'))return `${input} to ${output} on the x86 arithmetic profile is not implemented`;
 if(arithmetic!=='aarch64'&&selected==='generic'&&scaler!=='bicubic')return `The ${scaler} scaler is modelled for the aarch64 arithmetic profile only`;
 return null;
}
/**
 * planarToYuy2Wrapper/planarToUyvyWrapper advance the chroma row after odd rows of each slice, so a slice that starts on an odd
 * row (odd ceil(h / threads) with several slices) reads other chroma rows than one slice would. From four rows up the
 * result therefore depends on the filter thread count, which defaults to the host CPU count in Native.
 */
export function packedYuvSliceDependent(input:string,output:string,sw:number,sh:number,dw:number,dh:number,scaler:PackedYuvScaler='bicubic'):boolean{
 return canConvertPackedYuv422(input,output)&&route(input,output,sw,sh,dw,dh,scaler)==='yuv420-to-yuyv-lq'&&sh>=4;
}
const readByte=(frame:VideoFrameData,plane:number,row:number,offset:number)=>frame.planes[plane]![row*frame.linesizes[plane]!+offset]!;
/** Validates planes and storage like the other converters; returns the tight input layout. */
function validate(frame:VideoFrameData,width:number,height:number,output:string,maxFrameBytes:number):{input:PixelLayout;target:PixelLayout}{
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1)throw new PackedYuvConversionError('Invalid pixel conversion frame budget');
 const input=pixelLayout(frame.pixelFormat,frame.width,frame.height),target=pixelLayout(output,width,height);
 if(input.bytes>maxFrameBytes||target.bytes>maxFrameBytes)throw new PackedYuvConversionError('Pixel conversion frame exceeds allocation limit');
 if(!Array.isArray(frame.planes)||!Array.isArray(frame.linesizes)||frame.planes.length!==input.planes.length||frame.linesizes.length!==input.planes.length)throw new PackedYuvConversionError('Invalid pixel conversion plane count');
 let resident=0n;
 for(const [index,plane]of input.planes.entries()){
  const data=frame.planes[index],stride=frame.linesizes[index];
  if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||data.length<stride!*(plane.height-1)+plane.rowBytes)throw new PackedYuvConversionError('Invalid pixel conversion plane stride or storage');
  resident+=BigInt(data.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new PackedYuvConversionError('Pixel conversion input planes exceed aggregate frame limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new PackedYuvConversionError('Invalid pixel conversion timestamp time base');
 return {input,target};
}
/** yuy2ToY_c/yuy2ToUV_c, uyvyToY_c/uyvyToUV_c and yuy2ToY_c/yvy2ToUV_c: the input readers copy bytes, so a packed frame
 * reads exactly like its planar yuv422p twin (chroma width AV_CEIL_RSHIFT(w, 1), the padded last macropixel included). */
export function unpackPackedYuv422(frame:VideoFrameData,signal?:AbortSignal):VideoFrameData{
 const order=macropixel[frame.pixelFormat];if(!order)throw new PackedYuvConversionError(`Not a packed 4:2:2 frame: ${frame.pixelFormat}`);
 const layout=pixelLayout('yuv422p',frame.width,frame.height),data=new Uint8Array(layout.bytes),[y0,u,y1,v]=order,[luma,cb,cr]=layout.planes as [PixelLayout['planes'][0],PixelLayout['planes'][0],PixelLayout['planes'][0]];
 for(let y=0;y<frame.height;y++){
  if((y&63)===0)signal?.throwIfAborted();
  for(let x=0;x<cb.width;x++){
   const at=4*x;data[luma.offset+y*luma.rowBytes+2*x]=readByte(frame,0,y,at+y0);if(2*x+1<frame.width)data[luma.offset+y*luma.rowBytes+2*x+1]=readByte(frame,0,y,at+y1);
   data[cb.offset+y*cb.rowBytes+x]=readByte(frame,0,y,at+u);data[cr.offset+y*cr.rowBytes+x]=readByte(frame,0,y,at+v);
  }
 }
 return {...frame,pixelFormat:'yuv422p',planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes)};
}
/** yuyvtoyuv420_c/uyvytoyuv420_c (and the NEON twins): luma copied, chroma the truncating average of each row pair
 * (extract_odd2avg_c/extract_even2avg_c). Slices are even (dst_slice_align 2), so pairs never straddle them. */
function packedToYuv420(frame:VideoFrameData,target:PixelLayout,signal?:AbortSignal):Uint8Array{
 const [y0,u,y1,v]=macropixel[frame.pixelFormat]!,data=new Uint8Array(target.bytes),[luma,cb,cr]=target.planes as [PixelLayout['planes'][0],PixelLayout['planes'][0],PixelLayout['planes'][0]];
 for(let y=0;y<frame.height;y++){
  if((y&63)===0)signal?.throwIfAborted();
  for(let x=0;x<frame.width;x++)data[luma.offset+y*luma.rowBytes+x]=readByte(frame,0,y,4*(x>>1)+(x&1?y1:y0));
  if(!(y&1))continue;
  const c=y>>1;
  for(let x=0;x<cb.width;x++){data[cb.offset+c*cb.rowBytes+x]=(readByte(frame,0,y-1,4*x+u)+readByte(frame,0,y,4*x+u))>>1;data[cr.offset+c*cr.rowBytes+x]=(readByte(frame,0,y-1,4*x+v)+readByte(frame,0,y,4*x+v))>>1;}
 }
 return data;
}
/** yuvPlanartoyuy2_c/yuvPlanartouyvy_c: width >> 1 macropixels per row; with vertLumPerChroma 2 (yv12toyuy2) the chroma row
 * advances after every odd row of the slice, and each slice starts at chroma row sliceY >> 1 (graph.c frame_shift). */
function planarToPacked(frame:VideoFrameData,target:PixelLayout,format:string,vertical:1|2,filterThreads:number,signal?:AbortSignal):Uint8Array{
 const [y0,u,y1,v]=macropixel[format]!,data=new Uint8Array(target.bytes),plane=target.planes[0]!,pairs=frame.width>>1;
 // dst_slice_align is 1 << chrDstVSubSample = 1 for the packed destination; graph.c slices at ceil(h / threads).
 const sliceHeight=Math.max(1,Math.ceil(frame.height/filterThreads));
 for(let y=0;y<frame.height;y++){
  if((y&63)===0)signal?.throwIfAborted();
  const start=y-y%sliceHeight,chroma=vertical===1?y:(start>>1)+((y-start)>>1),row=plane.offset+y*plane.rowBytes;
  for(let x=0;x<pairs;x++){
   data[row+4*x+y0]=readByte(frame,0,y,2*x);data[row+4*x+y1]=readByte(frame,0,y,2*x+1);
   data[row+4*x+u]=readByte(frame,1,chroma,x);data[row+4*x+v]=readByte(frame,2,chroma,x);
  }
 }
 return data;
}
const near=(n:bigint,d:bigint)=>n<0n?-((-n+d/2n)/d):(n+d/2n)/d;
/**
 * initFilter for SWS_FAST_BILINEAR (the "bilinear upscale" two-tap branch at every ratio, or the unscaled identity when
 * |xInc - 0x10000| < 10), followed by the common reduction, alignment, border folding and error-diffusing normalization.
 * Chroma sites are centred, so srcPos == dstPos == 128 on every axis here.
 */
export function fastBilinearAxis(src:number,dst:number,one:number,maxStateBytes:number,signal?:AbortSignal,alignment?:1|2|4):ChromaAxis|null{
 const bound=fastBilinearAxisBound(src,dst,one,alignment);
 if(!Number.isSafeInteger(maxStateBytes)||maxStateBytes<0||bound.bytes>maxStateBytes)throw new RangeError('Fast bilinear filter state exceeds allocation limit');
 signal?.throwIfAborted();
 if(src===dst)return null;
 const inc=(BigInt(src)*65536n+BigInt(dst>>1))/BigInt(dst),fone=1n<<BigInt(54-Math.min(31-Math.clz32(Math.max(1,Math.floor(src/dst))),8));
 const unscaled=inc>65526n&&inc<65546n,size=unscaled?1:2,positions=new Int32Array(dst),filter:bigint[][]=[];
 let position=(inc>>1n)-32768n;
 for(let i=0;i<dst;i++){
  if((i&4095)===0)signal?.throwIfAborted();
  if(unscaled){positions[i]=i;filter.push([fone]);continue;}
  // (xDstInSrc - ((filterSize - 1) << 15) + (1 << 15)) >> 16 is an arithmetic (flooring) shift.
  const xx=position>=0n?position>>16n:-((-position+65535n)>>16n),row:bigint[]=[];positions[i]=Number(xx);
  for(let j=0;j<2;j++){let distance=(xx+BigInt(j))*65536n-position;if(distance<0n)distance=-distance;const coefficient=fone-distance*(fone>>16n);row.push(coefficient<0n?0n:coefficient);}
  filter.push(row);position+=inc;
 }
 // Step 1: shift near-zero leading taps away (monotonic positions) and count the trailing ones.
 let minimum=0;
 for(let i=dst-1;i>=0;i--){
  const row=filter[i]!;let count=size,cutoff=0n;
  for(let j=0;j<size;j++){
   cutoff+=row[0]!<0n?-row[0]!:row[0]!;
   if(cutoff*500n>fone)break;
   if(i<dst-1&&positions[i]!>=positions[i+1]!)break;
   for(let k=1;k<size;k++)row[k-1]=row[k]!;row[size-1]=0n;positions[i]=positions[i]!+1;
  }
  cutoff=0n;
  for(let j=size-1;j>0;j--){cutoff+=row[j]!<0n?-row[j]!:row[j]!;if(cutoff*500n>fone)break;count--;}
  minimum=Math.max(minimum,count);
 }
 // NEON (and MMX) keep unscaled vertical filters at one tap; horizontal filters align to four.
 let align=alignment??(one===16384?4:2);if(align===2&&minimum===1)align=1;
 const taps=Math.ceil(minimum/align)*align,coefficients=new Int16Array(dst*taps);
 for(let i=0;i<dst;i++){
  const row=Array.from({length:taps},(_,j)=>j<size?filter[i]![j]!:0n);
  if(positions[i]!<0){for(let j=1;j<taps;j++){const left=Math.max(j+positions[i]!,0);row[left]=row[left]!+row[j]!;row[j]=0n;}positions[i]=0;}
  if(positions[i]!+taps>src){
   const shift=positions[i]!+Math.min(taps-src,0);let acc=0n;
   for(let j=taps-1;j>=0;j--)if(positions[i]!+j>=src){acc+=row[j]!;row[j]=0n;}
   for(let j=taps-1;j>=0;j--)row[j]=j<shift?0n:row[j-shift]!;
   positions[i]=positions[i]!-shift;row[src-1-positions[i]!]=row[src-1-positions[i]!]!+acc;
  }
  let sum=0n;for(const value of row)sum+=value;sum=(sum+BigInt(one>>1))/BigInt(one);if(sum===0n)sum=1n;
  let error=0n;for(let j=0;j<taps;j++){const value=row[j]!+error,coefficient=near(value,sum);coefficients[i*taps+j]=Number(coefficient);error=value-coefficient*sum;}
 }
 return {size:dst,taps,positions,coefficients};
}
export function fastBilinearAxisBound(src:number,dst:number,one:number,alignment?:1|2|4):{readonly bytes:number;readonly taps:number}{
 if(!Number.isInteger(src)||!Number.isInteger(dst)||src<1||dst<1||src>2147483647||dst>2147483647||![4096,16384].includes(one))throw new RangeError('Unsupported fast bilinear filter axis');
 if(src===dst)return {bytes:0,taps:1};
 const taps=alignment===1?2:one===16384?4:2,bytes=BigInt(dst)*(4n+2n*BigInt(taps))+BigInt(dst)*64n;
 if(bytes>BigInt(Number.MAX_SAFE_INTEGER))throw new RangeError('Fast bilinear filter state exceeds safe size');
 return {bytes:Number(bytes),taps};
}
type Axis=(one:number,src:number,dst:number)=>ChromaAxis|null;
/** sws_init_context: with SWS_FAST_BILINEAR an even-width RGB source always reads paired (the _half readers) chroma. */
function scalerSamples(input:PixelLayout,output:PixelLayout,scaler:PackedYuvScaler):readonly ResizeSample[]{
 const samples=componentResizeSamples(input,output);
 if(scaler!=='fast_bilinear'||!['rgb24','rgba'].includes(input.pixelFormat)||input.width%2!==0)return samples;
 return samples.map(sample=>sample.q6&&(sample.target.name==='U'||sample.target.name==='V')?{...sample,paired:true,width:input.width/2}:sample);
}
/** The vertical and horizontal filters initFilter builds for the chosen scaler (aarch64 alignment; scalar aligns to one). */
function axisFor(scaler:PackedYuvScaler,arithmetic:PixelArithmetic,maxStateBytes:number,signal?:AbortSignal):{axis:Axis;bound:(src:number,dst:number,one:number)=>number}{
 const scalar=arithmetic==='scalar'?1 as const:undefined,cache=new Map<string,ChromaAxis|null>();
 const build=(src:number,dst:number,one:number)=>scaler==='neighbor'?pointAxis(src,dst,one,maxStateBytes,signal):scaler==='bilinear'?bilinearAxis(src,dst,one,maxStateBytes,signal):scaler==='fast_bilinear'?fastBilinearAxis(src,dst,one,maxStateBytes,signal,scalar):bicubicAxis(src,dst,one,maxStateBytes,signal,scalar);
 return {axis:(one,src,dst)=>{const key=`${one}/${src}/${dst}`;if(!cache.has(key))cache.set(key,build(src,dst,one));return cache.get(key)!;},
  bound:(src,dst,one)=>scaler==='neighbor'?pointAxisBound(src,dst,one).bytes:scaler==='bilinear'?bilinearAxisBound(src,dst,one).bytes:scaler==='fast_bilinear'?fastBilinearAxisBound(src,dst,one,scalar).bytes:bicubicAxisBound(src,dst,one,scalar).bytes};
}
/** Typed filter and intermediate row state bound for a supported conversion, before pixel access. */
export function packedYuvConversionStateBytes(input:string,output:string,sw:number,sh:number,dw:number,dh:number,scaler:PackedYuvScaler='bicubic',arithmetic:PixelArithmetic='aarch64'):number{
 pixelLayout(input,sw,sh);pixelLayout(output,dw,dh);
 const refusal=packedYuvConversionRefusal(input,output,sw,sh,dw,dh,scaler,arithmetic);if(refusal)throw new PackedYuvConversionError(refusal);
 const selected=route(input,output,sw,sh,dw,dh,scaler);if(selected!=='generic')return 0;
 const {bound}=axisFor(scaler,arithmetic,Number.MAX_SAFE_INTEGER),unpacked=isPackedYuv422(input)?pixelLayout('yuv422p',sw,sh).bytes:0;
 // Every axis the conversion may build: luma, and the chroma axes of each source/target subsampling pairing (a superset).
 let total=BigInt(unpacked)+BigInt(bound(sw,dw,16384))+BigInt(bound(sh,dh,4096))+BigInt(bound(Math.max(1,Math.ceil(sw/2)),Math.ceil(dw/2),16384))+BigInt(bound(sw,Math.ceil(dw/2),16384))+BigInt(bound(sw,dw,16384))+BigInt(bound(Math.ceil(sh/2),dh,4096))+BigInt(bound(Math.ceil(sw/2),dw,16384));
 // Row caches: at most 65 cached intermediate rows of three components (and the source height), plus the output rows.
 total+=BigInt(Math.min(sh,65)+2)*BigInt(4*(dw+2*Math.ceil(dw/2)))+BigInt(16*dw);
 if(total>BigInt(Number.MAX_SAFE_INTEGER))throw new PackedYuvConversionError('Packed conversion state exceeds safe size');
 return Number(total);
}
/** packed_vscale over yuv2422_1/_2/_X: the vertical stage and writer of the generic scaler into a packed 4:2:2 frame. */
function renderPackedOutput(frame:VideoFrameData,target:PixelLayout,axis:Axis,scaler:PackedYuvScaler,fast:((sample:ResizeSample,width:number)=>FastBilinearHorizontal|undefined)|undefined,signal?:AbortSignal):Uint8Array{
 const [y0,u,y1,v]=macropixel[target.pixelFormat]!,dw=target.width,dh=target.height,planar=pixelLayout('yuv422p',dw,dh),source=pixelLayout(frame.pixelFormat,frame.width,frame.height);
 const samples=scalerSamples(source,planar,scaler),data=new Uint8Array(target.bytes);
 interface Stage {readonly row:(y:number)=>Int32Array;readonly vertical:ChromaAxis|null}
 const stage=(name:'Y'|'U'|'V'):Stage=>{
  const sample=samples.find(candidate=>candidate.target.name===name)!,plane=planar.planes[sample.target.plane]!;
  // Gray sources never run the chroma scaler: fill_ones leaves every chroma intermediate at 1 << 14.
  // The chroma vertical filter still spans chrSrcH = srcH (gray has no vertical subsampling) and selects the writer.
  if(sample.constant!==null)return {row:()=>new Int32Array(plane.width).fill(16384),vertical:axis(4096,frame.height,plane.height)};
  const horizontal=componentHorizontal(frame,'yuv422p',sample,axis(16384,sample.width,plane.width),signal,undefined,fast?.(sample,plane.width)),cache=new Map<number,Int32Array>();
  return {vertical:axis(4096,sample.height,plane.height),row:(y:number)=>{
   let row=cache.get(y);if(row)return row;
   row=new Int32Array(plane.width);for(let x=0;x<plane.width;x++){if((x&4095)===0)signal?.throwIfAborted();row[x]=horizontal(y,x);}
   if(cache.size>64)cache.delete(cache.keys().next().value!);cache.set(y,row);return row;
  }};
 };
 const Y=stage('Y'),U=stage('U'),V=stage('V'),pairs=dw>>1;
 const taps=(axis:ChromaAxis|null)=>axis?.taps??1,first=(axis:ChromaAxis|null,y:number)=>axis?axis.positions[y]!:y,coefficient=(axis:ChromaAxis|null,y:number,j:number)=>axis?axis.coefficients[y*axis.taps+j]!:4096;
 // The two-tap writers run only when the pair sums to 4096 with a second weight within [0, 4096] (unsigned compare).
 const normalized=(axis:ChromaAxis|null,y:number)=>{const a=coefficient(axis,y,0),b=coefficient(axis,y,1);return a+b===4096&&b>=0&&b<=4096;};
 const clip=(value:number)=>value<0?0:value>255?255:value;
 for(let y=0;y<dh;y++){
  if((y&15)===0)signal?.throwIfAborted();
  const lumTaps=taps(Y.vertical),chrTaps=taps(U.vertical),out=y*target.planes[0]!.rowBytes;
  const luma=new Int32Array(dw),cb=new Int32Array(pairs),cr=new Int32Array(pairs);
  if(lumTaps===1&&chrTaps===1||lumTaps===1&&chrTaps===2&&normalized(U.vertical,y)){
   // yuv2422_1: luma rounds (buf0 + 64) >> 7; chroma takes the first line below uvalpha 2048, else the rounded pair average.
   const uvalpha=chrTaps===1?0:coefficient(U.vertical,y,1),l=Y.row(first(Y.vertical,y)),cu=U.row(first(U.vertical,y)),cv=V.row(first(V.vertical,y));
   for(let x=0;x<dw;x++)luma[x]=(l[x]!+64)>>7;
   if(uvalpha<2048)for(let x=0;x<pairs;x++){cb[x]=(cu[x]!+64)>>7;cr[x]=(cv[x]!+64)>>7;}
   else{const nu=U.row(first(U.vertical,y)+1),nv=V.row(first(V.vertical,y)+1);for(let x=0;x<pairs;x++){cb[x]=(cu[x]!+nu[x]!+128)>>8;cr[x]=(cv[x]!+nv[x]!+128)>>8;}}
  }else if(lumTaps===2&&chrTaps===2&&normalized(Y.vertical,y)&&normalized(U.vertical,y)){
   // yuv2422_2: (buf0 * (4096 - alpha) + buf1 * alpha) >> 19 without a rounding term.
   const yalpha=coefficient(Y.vertical,y,1),uvalpha=coefficient(U.vertical,y,1),l0=Y.row(first(Y.vertical,y)),l1=Y.row(first(Y.vertical,y)+1),u0=U.row(first(U.vertical,y)),u1=U.row(first(U.vertical,y)+1),v0=V.row(first(V.vertical,y)),v1=V.row(first(V.vertical,y)+1);
   for(let x=0;x<dw;x++)luma[x]=(l0[x]!*(4096-yalpha)+l1[x]!*yalpha)>>19;
   for(let x=0;x<pairs;x++){cb[x]=(u0[x]!*(4096-uvalpha)+u1[x]!*uvalpha)>>19;cr[x]=(v0[x]!*(4096-uvalpha)+v1[x]!*uvalpha)>>19;}
  }else{
   // yuv2422_X: 1 << 18 rounding, then >> 19 (unsigned coefficient products wrap like int arithmetic).
   luma.fill(262144);cb.fill(262144);cr.fill(262144);
   for(let j=0;j<lumTaps;j++){const c=coefficient(Y.vertical,y,j);if(c===0)continue;const l=Y.row(first(Y.vertical,y)+j);for(let x=0;x<dw;x++)luma[x]=(luma[x]!+l[x]!*c)|0;}
   for(let j=0;j<chrTaps;j++){const c=coefficient(U.vertical,y,j);if(c===0)continue;const cu=U.row(first(U.vertical,y)+j),cv=V.row(first(V.vertical,y)+j);for(let x=0;x<pairs;x++){cb[x]=(cb[x]!+cu[x]!*c)|0;cr[x]=(cr[x]!+cv[x]!*c)|0;}}
   for(let x=0;x<dw;x++)luma[x]=luma[x]!>>19;for(let x=0;x<pairs;x++){cb[x]=cb[x]!>>19;cr[x]=cr[x]!>>19;}
  }
  for(let x=0;x<pairs;x++){
   let a=luma[2*x]!,b=luma[2*x+1]!,c=cb[x]!,d=cr[x]!;
   // av_clip_uint8 on all four only when one of them has bit 8 set.
   if((a|b|c|d)&0x100){a=clip(a);b=clip(b);c=clip(c);d=clip(d);}
   data[out+4*x+y0]=a&255;data[out+4*x+y1]=b&255;data[out+4*x+u]=c&255;data[out+4*x+v]=d&255;
  }
 }
 return data;
}
export interface PackedYuvConversionOptions {readonly maxFrameBytes:number;readonly maxStateBytes?:number;readonly filterThreads?:number;readonly scaler?:PackedYuvScaler;readonly arithmetic?:PixelArithmetic;readonly signal?:AbortSignal}
/** sws_scale_frame for a pair with a packed 4:2:2 side: the unscaled converter ff_get_unscaled_swscale selects, else the generic scaler. */
export function convertPackedYuv422Frame(frame:VideoFrameData,width:number,height:number,outputPixelFormat:string,options:PackedYuvConversionOptions):VideoFrameData{
 const {signal}=options,scaler=options.scaler??'bicubic',arithmetic=options.arithmetic??'aarch64',filterThreads=options.filterThreads??16;signal?.throwIfAborted();
 if(!Number.isInteger(filterThreads)||filterThreads<1||filterThreads>2147483647)throw new PackedYuvConversionError('Invalid packed conversion thread profile');
 const inputFormat=frame.pixelFormat==='gray8'?'gray':frame.pixelFormat;
 const refusal=packedYuvConversionRefusal(inputFormat,outputPixelFormat,frame.width,frame.height,width,height,scaler,arithmetic);if(refusal)throw new PackedYuvConversionError(refusal);
 if(inputFormat!=='gray'&&Number(frame.metadata?.colorRange??0)===2)throw new PackedYuvConversionError(`Full-range ${inputFormat} to ${outputPixelFormat} conversion is not implemented`);
 try{validateScalerColors(frame,outputPixelFormat,width,height);}catch(error){throw new PackedYuvConversionError(error instanceof Error?error.message:String(error));}
 const source={...frame,pixelFormat:inputFormat},{target}=validate(source,width,height,outputPixelFormat,options.maxFrameBytes),selected=route(inputFormat,outputPixelFormat,frame.width,frame.height,width,height,scaler);
 const stateBytes=packedYuvConversionStateBytes(inputFormat,outputPixelFormat,frame.width,frame.height,width,height,scaler,arithmetic),maxStateBytes=options.maxStateBytes??options.maxFrameBytes;
 if(!Number.isSafeInteger(maxStateBytes)||maxStateBytes<0||stateBytes>maxStateBytes)throw new PackedYuvConversionError('Packed conversion state exceeds allocation limit');
 let data:Uint8Array;
 if(selected==='copy'){
  // packedCopyWrapper / planarCopyWrapper: rows copied unchanged.
  data=new Uint8Array(target.bytes);for(const [index,plane]of target.planes.entries())for(let y=0;y<plane.height;y++){if((y&63)===0)signal?.throwIfAborted();data.set(frame.planes[index]!.subarray(y*frame.linesizes[index]!,y*frame.linesizes[index]!+plane.rowBytes),plane.offset+y*plane.rowBytes);}
 }else if(selected==='yuyv-to-yuv420')data=packedToYuv420(source,target,signal);
 else if(selected==='yuyv-to-yuv422'){const unpacked=unpackPackedYuv422(source,signal);data=new Uint8Array(target.bytes);for(const [index,plane]of target.planes.entries())data.set(unpacked.planes[index]!,plane.offset);}
 else if(selected==='yuv422-to-yuyv')data=planarToPacked(source,target,outputPixelFormat,1,filterThreads,signal);
 else if(selected==='yuv420-to-yuyv-lq')data=planarToPacked(source,target,outputPixelFormat,2,filterThreads,signal);
 else{
  const planarSource=isPackedYuv422(inputFormat)?unpackPackedYuv422(source,signal):source,effective=effectivePackedScaler(scaler,frame.width,width),{axis}=axisFor(effective,arithmetic,maxStateBytes,signal);
  // ff_hyscale_fast_c/ff_hcscale_fast_c replace hScale for eight-bit sources (srcBpc 8); RGB sources (srcBpc 16) keep hScale16.
  const fast=effective==='fast_bilinear'?(sample:ResizeSample,targetWidth:number)=>({xInc:Math.floor((sample.width*65536+(targetWidth>>1))/targetWidth),srcW:sample.width}):undefined;
  const inputLayout=pixelLayout(planarSource.pixelFormat,planarSource.width,planarSource.height);
  if(isPackedYuv422(outputPixelFormat))data=renderPackedOutput(planarSource,target,axis,effective,fast,signal);
  else if(outputPixelFormat==='rgb24'||outputPixelFormat==='rgba'){
   data=renderInverseResize(planarSource,inputLayout,target,inverseResizePlan(inputLayout,target),axis,arithmetic,signal,fast!==undefined);
  }else{
   const samples=scalerSamples(inputLayout,target,effective);let rowWidth=0;
   for(const sample of samples)if(sample.constant===null&&sample.height!==target.planes[sample.target.plane]!.height)rowWidth=Math.max(rowWidth,target.planes[sample.target.plane]!.width);
   data=renderComponentResize(planarSource,target,samples,rowWidth,axis,signal,undefined,fast);
  }
 }
 const rgbOut=outputPixelFormat==='rgb24'||outputPixelFormat==='rgba',rgbIn=inputFormat==='rgb24'||inputFormat==='rgba';
 const metadata=convertedColorMetadata(frame.metadata??{},rgbIn,rgbOut,outputPixelFormat==='gray',true);
 if(metadata.sampleAspectRatio!==undefined&&(width!==frame.width||height!==frame.height))metadata.sampleAspectRatio=scaleSampleAspectRatio(metadata.sampleAspectRatio as Rational,frame.width,frame.height,width,height);
 return {width,height,pixelFormat:target.pixelFormat,planes:target.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:target.planes.map(plane=>plane.rowBytes),
  pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata};
}
