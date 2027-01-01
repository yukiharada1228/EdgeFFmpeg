// SPDX-License-Identifier: LGPL-2.1-or-later
// Unscaled 10/16-bit planar YUV, gray and P010 conversions adapted from pinned
// libswscale/swscale_unscaled.c (planarCopyWrapper with DITHER_COPY, COPY816 and
// COPY_UP, planarToP01xWrapper, planar8ToP01xleWrapper, the dithers table and the
// ff_get_unscaled_swscale selection), libswscale/utils.c (dst_slice_align) and
// libswscale/format.c (sanitize_fmt gray range) at commit
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8. See ../NOTICE-HIGH-DEPTH.
import {pixelLayout,videoStoragePixelFormat} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
/** The 10/16-bit little-endian layouts with frame storage here. */
export const highDepthPixelFormats:readonly string[]=Object.freeze(['yuv420p10le','yuv422p10le','yuv444p10le','yuv420p16le','gray10le','gray16le','p010le']);
export const isHighDepthPixelFormat=(format:string)=>highDepthPixelFormats.includes(format);
export class HighDepthConversionError extends Error {}
type Family='gray'|'yuv420'|'yuv422'|'yuv444';
interface Descriptor {readonly family:Family;readonly depth:number;readonly semi:boolean}
const descriptors:Readonly<Record<string,Descriptor>>=Object.freeze({
 gray:{family:'gray',depth:8,semi:false},gray10le:{family:'gray',depth:10,semi:false},gray16le:{family:'gray',depth:16,semi:false},
 yuv420p:{family:'yuv420',depth:8,semi:false},yuv420p10le:{family:'yuv420',depth:10,semi:false},yuv420p16le:{family:'yuv420',depth:16,semi:false},
 yuv422p:{family:'yuv422',depth:8,semi:false},yuv422p10le:{family:'yuv422',depth:10,semi:false},
 yuv444p:{family:'yuv444',depth:8,semi:false},yuv444p10le:{family:'yuv444',depth:10,semi:false},
 p010le:{family:'yuv420',depth:10,semi:true},
});
const descriptor=(format:string)=>Object.hasOwn(descriptors,format==='gray8'?'gray':format)?descriptors[format==='gray8'?'gray':format]:undefined;
/** The unscaled converter ff_get_unscaled_swscale selects, or null when Native takes another path. */
type Kernel='planar-copy'|'planar-to-p01x'|'planar8-to-p01xle'|'p01x-scaler';
function kernel(input:string,output:string):Kernel|null{
 const a=descriptor(input),b=descriptor(output);if(!a||!b||input===output)return null;
 if(!isHighDepthPixelFormat(input)&&!isHighDepthPixelFormat(output))return null;
 // yuv420p1x_to_p01x and yuv420p_to_p01xle precede the simple copy.
 if(output==='p010le')return input==='yuv420p10le'||input==='yuv420p16le'?'planar-to-p01x':input==='yuv420p'?'planar8-to-p01xle':null;
 // Simple copy: planar gray to planar gray, or planar YUV with equal chroma subsampling and semi-planarity. Gray links are
 // full range (sanitize_fmt) and regular YUV links limited, so gray/YUV pairs differ in range and take the scaler instead.
 // No unscaled converter reads P010: the scaler runs with identity 1:1 filters (see convertP010Scaled).
 if(input==='p010le')return output==='yuv420p10le'||output==='yuv420p16le'||output==='yuv420p'?'p01x-scaler':null;
 if(a.semi||b.semi)return null;
 return a.family===b.family?'planar-copy':null;
}
/** Format-level support of the unscaled high bit depth converters; geometry is checked by highDepthConversionRefusal. */
export const canConvertHighDepth=(input:string,output:string)=>kernel(input,output)!==null;
/** Pairs with at least one high bit depth side; every such pair is answered by this module (supported or refused). */
export const involvesHighDepth=(input:string,output:string)=>isHighDepthPixelFormat(input)||isHighDepthPixelFormat(output);
/** Geometry Native leaves undefined: the P01x converters write src_w / 2 chroma pairs, leaving the last column of odd widths unwritten. */
export function highDepthConversionRefusal(input:string,output:string,width:number):string|null{
 const selected=kernel(input,output);if(selected===null)return `Unscaled ${input} to ${output} conversion is not implemented`;
 if((selected==='planar-to-p01x'||selected==='planar8-to-p01xle')&&width%2!==0)return `${input} to p010le with an odd width is not implemented (Native leaves the last chroma column unwritten)`;
 return null;
}
/** The geometry refusal of an otherwise supported conversion (null for pairs without a high bit depth side). */
export function pixelConversionRefusal(input:string,output:string,width:number):string|null{
 if(!involvesHighDepth(input,output)||!canConvertHighDepth(input,output))return null;
 return highDepthConversionRefusal(input,output,width);
}
/** libswscale/swscale_unscaled.c dithers[8][8][8]. */
const dithers:readonly (readonly (readonly number[])[])[]=[
 [[0,1,0,1,0,1,0,1],[1,0,1,0,1,0,1,0],[0,1,0,1,0,1,0,1],[1,0,1,0,1,0,1,0],[0,1,0,1,0,1,0,1],[1,0,1,0,1,0,1,0],[0,1,0,1,0,1,0,1],[1,0,1,0,1,0,1,0]],
 [[1,2,1,2,1,2,1,2],[3,0,3,0,3,0,3,0],[1,2,1,2,1,2,1,2],[3,0,3,0,3,0,3,0],[1,2,1,2,1,2,1,2],[3,0,3,0,3,0,3,0],[1,2,1,2,1,2,1,2],[3,0,3,0,3,0,3,0]],
 [[2,4,3,5,2,4,3,5],[6,0,7,1,6,0,7,1],[3,5,2,4,3,5,2,4],[7,1,6,0,7,1,6,0],[2,4,3,5,2,4,3,5],[6,0,7,1,6,0,7,1],[3,5,2,4,3,5,2,4],[7,1,6,0,7,1,6,0]],
 [[4,8,7,11,4,8,7,11],[12,0,15,3,12,0,15,3],[6,10,5,9,6,10,5,9],[14,2,13,1,14,2,13,1],[4,8,7,11,4,8,7,11],[12,0,15,3,12,0,15,3],[6,10,5,9,6,10,5,9],[14,2,13,1,14,2,13,1]],
 [[9,17,15,23,8,16,14,22],[25,1,31,7,24,0,30,6],[13,21,11,19,12,20,10,18],[29,5,27,3,28,4,26,2],[8,16,14,22,9,17,15,23],[24,0,30,6,25,1,31,7],[12,20,10,18,13,21,11,19],[28,4,26,2,29,5,27,3]],
 [[18,34,30,46,17,33,29,45],[50,2,62,14,49,1,61,13],[26,42,22,38,25,41,21,37],[58,10,54,6,57,9,53,5],[16,32,28,44,19,35,31,47],[48,0,60,12,51,3,63,15],[24,40,20,36,27,43,23,39],[56,8,52,4,59,11,55,7]],
 [[18,34,30,46,17,33,29,45],[50,2,62,14,49,1,61,13],[26,42,22,38,25,41,21,37],[58,10,54,6,57,9,53,5],[16,32,28,44,19,35,31,47],[48,0,60,12,51,3,63,15],[24,40,20,36,27,43,23,39],[56,8,52,4,59,11,55,7]],
 [[36,68,60,92,34,66,58,90],[100,4,124,28,98,2,122,26],[52,84,44,76,50,82,42,74],[116,20,108,12,114,18,106,10],[32,64,56,88,38,70,62,94],[96,0,120,24,102,6,126,30],[48,80,40,72,54,86,46,78],[112,16,104,8,118,22,110,14]],
];
/** libswscale/swscale.c ff_dither_8x8_128 (rows 0..7). */
const dither128:readonly (readonly number[])[]=[[36,68,60,92,34,66,58,90],[100,4,124,28,98,2,122,26],[52,84,44,76,50,82,42,74],[116,20,108,12,114,18,106,10],[32,64,56,88,38,70,62,94],[96,0,120,24,102,6,126,30],[48,80,40,72,54,86,46,78],[112,16,104,8,118,22,110,14]];
const read16=(data:Uint8Array,at:number)=>data[at]!|data[at+1]!<<8;
const write16=(data:Uint8Array,at:number,value:number)=>{data[at]=value&255;data[at+1]=value>>>8&255;};
/** Validates planes and storage like the other converters; returns the tight input layout. */
function validate(frame:VideoFrameData,output:string,maxFrameBytes:number){
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1)throw new HighDepthConversionError('Invalid pixel conversion frame budget');
 const input=pixelLayout(frame.pixelFormat,frame.width,frame.height),target=pixelLayout(output,frame.width,frame.height);
 if(input.bytes>maxFrameBytes||target.bytes>maxFrameBytes)throw new HighDepthConversionError('Pixel conversion frame exceeds allocation limit');
 if(!Array.isArray(frame.planes)||!Array.isArray(frame.linesizes)||frame.planes.length!==input.planes.length||frame.linesizes.length!==input.planes.length)throw new HighDepthConversionError('Invalid pixel conversion plane count');
 let resident=0n;
 for(const [index,plane]of input.planes.entries()){
  const data=frame.planes[index],stride=frame.linesizes[index];
  if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||data.length<stride!*(plane.height-1)+plane.rowBytes)throw new HighDepthConversionError('Invalid pixel conversion plane stride or storage');
  resident+=BigInt(data.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new HighDepthConversionError('Pixel conversion input planes exceed aggregate frame limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new HighDepthConversionError('Invalid pixel conversion timestamp time base');
 return {input,target};
}
/**
 * planarCopyWrapper for one plane of the simple-copy pairs. shiftonly is Native's `plane == 1 || plane == 2 || (!src_range &&
 * plane == 0)`. The dither row index restarts per slice, but dst_slice_align (8 << chrDstVSubSample with dithering) makes every
 * slice start a multiple of eight rows on each plane, so the row index equals the absolute row modulo eight.
 */
function copyPlane(source:Uint8Array,stride:number,target:Uint8Array,offset:number,rowBytes:number,length:number,height:number,srcDepth:number,dstDepth:number,shiftonly:boolean,signal?:AbortSignal){
 for(let i=0;i<height;i++){
  if((i&63)===0)signal?.throwIfAborted();
  const src=i*stride,dst=offset+i*rowBytes;
  if(dstDepth===8){
   // DITHER_COPY into uint8_t: the result is truncated to eight bits.
   const shift=srcDepth-8,dither=dithers[shift-1]![i&7]!;
   for(let j=0;j<length;j++){const value=read16(source,src+2*j);let tmp:number;if(shiftonly){tmp=(value+dither[j&7]!)>>>shift;target[dst+j]=(tmp-(tmp>>>8))&255;}else{tmp=value;target[dst+j]=((tmp-(tmp>>>8)+dither[j&7]!)>>>shift)&255;}}
  }else if(srcDepth===8){
   // COPY816 with AV_WL16.
   for(let j=0;j<length;j++){const value=source[src+j]!;write16(target,dst+2*j,shiftonly?value<<(dstDepth-8):(value<<(dstDepth-8))|(value>>>(16-dstDepth)));}
  }else if(srcDepth<=dstDepth){
   const shift=dstDepth-srcDepth;let j=0;
   // HAVE_FAST_64BIT: native-endian shift-only samples move four at a time through one uint64_t, so bits shifted out of a
   // sample carry into the next one of the group (only reachable with samples above the source depth).
   if(shiftonly)for(;j<length-3;j+=4){let carry=0;for(let k=0;k<4;k++){const value=read16(source,src+2*(j+k)),wide=value*2**shift+carry;write16(target,dst+2*(j+k),wide%65536);carry=Math.floor(wide/65536);}}
   for(;j<length;j++){const value=read16(source,src+2*j);write16(target,dst+2*j,shiftonly?value<<shift:(value<<shift)|(value>>>(2*srcDepth-dstDepth)));}
  }else{
   // DITHER_COPY into uint16_t (AV_WL16 truncation).
   const shift=srcDepth-dstDepth,dither=dithers[shift-1]![i&7]!;
   for(let j=0;j<length;j++){const value=read16(source,src+2*j);let tmp:number;if(shiftonly){tmp=(value+dither[j&7]!)>>>shift;write16(target,dst+2*j,tmp-(tmp>>>dstDepth));}else{tmp=value;write16(target,dst+2*j,(tmp-(tmp>>>dstDepth)+dither[j&7]!)>>>shift);}}
  }
 }
}
/**
 * p010le through the generic scaler at unchanged geometry: p010LEToY_c/p010LEToUV_c read AV_RL16 >> 6; initFilter's unscaled
 * branch gives one-tap 1 << 14 horizontal and vertical filters (chroma sites agree), so hScale16To15 (sh = depth - 1 = 9) yields
 * v << 5 and hScale16To19 (sh = 5) v << 9. yuv2plane1_10 rounds (x + 16) >> 5, yuv2plane1_16 (x + 4) >> 3, and yuv2plane1_8
 * (C and NEON) adds ff_dither_8x8_128[dstY & 7] (chroma: [chrDstY & 7], V at offset 3), shifts by 7 and clips to 8 bits;
 * should_dither holds for every >8-bit source. dstY is absolute within slices (ff_swscale's dstSliceY).
 */
function convertP010Scaled(frame:VideoFrameData,target:ReturnType<typeof pixelLayout>,data:Uint8Array,depth:number,signal?:AbortSignal){
 const put=(plane:number,row:number,column:number,value10:number,ditherRow:number,offset:number)=>{
  const p=target.planes[plane]!,at=p.offset+row*p.rowBytes;
  if(depth===10)write16(data,at+2*column,((value10<<5)+16)>>5);
  else if(depth===16)write16(data,at+2*column,Math.min(65535,((value10<<9)+4)>>3));
  else data[at+column]=Math.min(255,((value10<<5)+dither128[ditherRow&7]![(column+offset)&7]!)>>7);
 };
 const luma=target.planes[0]!,chroma=target.planes[1]!;
 for(let y=0;y<luma.height;y++){if((y&63)===0)signal?.throwIfAborted();const row=y*frame.linesizes[0]!;for(let x=0;x<luma.width;x++)put(0,y,x,read16(frame.planes[0]!,row+2*x)>>6,y,0);}
 for(let y=0;y<chroma.height;y++){if((y&63)===0)signal?.throwIfAborted();const row=y*frame.linesizes[1]!;for(let x=0;x<chroma.width;x++){put(1,y,x,read16(frame.planes[1]!,row+4*x)>>6,y,0);put(2,y,x,read16(frame.planes[1]!,row+4*x+2)>>6,y,3);}}
}
/** sws_scale_frame through the unscaled converter ff_get_unscaled_swscale selects for this pair at unchanged geometry. */
export function convertHighDepthFrame(frame:VideoFrameData,outputPixelFormat:string,options:{readonly maxFrameBytes:number;readonly signal?:AbortSignal}):VideoFrameData{
 const {signal}=options;signal?.throwIfAborted();
 const inputFormat=frame.pixelFormat==='gray8'?'gray':videoStoragePixelFormat(frame.pixelFormat),refusal=highDepthConversionRefusal(inputFormat,outputPixelFormat,frame.width);if(refusal)throw new HighDepthConversionError(refusal);
 const selected=kernel(inputFormat,outputPixelFormat)!,source=descriptor(inputFormat)!,destination=descriptor(outputPixelFormat)!;
 // Full-range YUV (a yuvj name or color_range JPEG, e.g. decoded MJPEG): the output link keeps the JPEG range here (the
 // rawvideo, hashing and yuv4mpegpipe consumers accept either range), so src_range == dst_range and sws_init_context still
 // takes ff_get_unscaled_swscale; planarCopyWrapper then treats luma like gray (src_range set, not shift-only). The P01x
 // wrappers and the identity scaler have no range-dependent arithmetic at equal ranges.
 const yuvj=frame.pixelFormat!==inputFormat&&frame.pixelFormat.startsWith('yuvj'),fullRange=source.family==='gray'||yuvj||Number(frame.metadata?.colorRange??0)===2;
 const {target}=validate({...frame,pixelFormat:inputFormat},outputPixelFormat,options.maxFrameBytes),data=new Uint8Array(target.bytes);
 if(selected==='planar-copy'){
  for(const [index,plane]of target.planes.entries()){
   // Gray links are full range (sanitize_fmt), so src_range is set and gray (or full-range YUV) luma is not shift-only.
   const shiftonly=index>0||!fullRange;
   copyPlane(frame.planes[index]!,frame.linesizes[index]!,data,plane.offset,plane.rowBytes,plane.width,plane.height,source.depth,destination.depth,shiftonly,signal);
  }
 }else if(selected==='p01x-scaler'){
  convertP010Scaled(frame,target,data,destination.depth,signal);
 }else{
  // planarToP01xWrapper shifts by the net depth+shift difference (p010 stores ten bits in the high bits); planar8ToP01xleWrapper
  // writes t << 8. Both write src_w / 2 chroma pairs per even row.
  const eight=selected==='planar8-to-p01xle',luma=target.planes[0]!,chroma=target.planes[1]!,lumaShift=eight?8:10+6-source.depth,width=frame.width,pairs=width>>1;
  for(let y=0;y<frame.height;y++){
   if((y&63)===0)signal?.throwIfAborted();
   const row=y*frame.linesizes[0]!;
   for(let x=0;x<width;x++)write16(data,luma.offset+y*luma.rowBytes+2*x,(eight?frame.planes[0]![row+x]!:read16(frame.planes[0]!,row+2*x))<<lumaShift);
   if(y&1)continue;
   const c=y>>1,u=c*frame.linesizes[1]!,v=c*frame.linesizes[2]!,out=chroma.offset+c*chroma.rowBytes;
   for(let x=0;x<pairs;x++){
    write16(data,out+4*x,(eight?frame.planes[1]![u+x]!:read16(frame.planes[1]!,u+2*x))<<lumaShift);
    write16(data,out+4*x+2,(eight?frame.planes[2]![v+x]!:read16(frame.planes[2]!,v+2*x))<<lumaShift);
   }
  }
 }
 return {width:frame.width,height:frame.height,pixelFormat:target.pixelFormat,planes:target.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:target.planes.map(plane=>plane.rowBytes),
  pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:yuvj?{...frame.metadata,colorRange:2}:{...frame.metadata}};
}
