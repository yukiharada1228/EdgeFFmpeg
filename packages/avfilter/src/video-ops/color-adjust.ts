// SPDX-License-Identifier: LGPL-2.1-or-later
// Float32 and frame helpers for the arm64 reference build's contracted C float kernels in vf_vibrance.c, vf_colorcontrast.c,
// vf_colorcorrect.c and vf_cas.c. See ../../NOTICE-VIBRANCE, NOTICE-COLORCONTRAST, NOTICE-COLORCORRECT and NOTICE-CAS.
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import type {PixelLayout,VideoFrameData} from '@edge-ffmpeg/avutil';
/** a*b+c with a single binary32 rounding (the arm64 fmadd the reference compiler contracts to) for binary32 operands.
 * The product of two binary32 values is exact in binary64, so the binary64 sum carries one rounding; rounding that to
 * binary32 only differs from the single rounding when the binary64 sum lands exactly on a binary32 midpoint, where the
 * exact integer FMA decides. Non-finite sums (infinite or NaN operands) are returned as IEEE arithmetic gives them. */
export function fma32(a:number,b:number,c:number):number{
 const s=a*b+c,r=Math.fround(s);
 if(r===s||!Number.isFinite(s))return r;
 const other=2*s-r;
 return Math.fround(other)!==other||other===r?r:fusedMultiplyAdd(a,b,c,24);
}
/** fcvtzs then av_clip_uint8: arm64 saturating truncation toward zero (NaN -> 0, +overflow -> INT_MAX), then [0,255]. */
export const clipUint8=(value:number)=>value>=255?255:value>0?Math.trunc(value):0;
/** ff_fill_rgba_map byte offsets [R,G,B,A] of the six packed eight-bit layouts with frame storage here; -1 marks no alpha. */
export const packedRgbaMaps:Readonly<Record<string,readonly [number,number,number,number]>>=Object.freeze({rgb24:[0,1,2,-1],bgr24:[2,1,0,-1],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]});
/** Shared frame checks: byte budget, plane count, per-plane stride and storage, resident input bytes and the time base.
 * `label` starts each message (for example 'Vibrance'). */
export function validateColorFrame(frame:VideoFrameData,layout:PixelLayout,maxFrameBytes:number,label:string):void{
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error(`${label} frame exceeds allocation limit`);
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error(`Invalid ${label.toLowerCase()} plane count`);
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index];
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(input.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error(`Invalid ${label.toLowerCase()} plane stride or storage`);
  resident+=BigInt(input.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new Error(`${label} input plane storage exceeds allocation limit`);
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error(`Invalid ${label.toLowerCase()} timestamp time base`);
}
/** Copies every row of plane `index` from the frame into the tight output planes at the layout offset. */
export function copyPlane(frame:VideoFrameData,layout:PixelLayout,index:number,out:Uint8Array):void{
 const plane=layout.planes[index]!,input=frame.planes[index]!,stride=frame.linesizes[index]!;
 for(let y=0;y<plane.height;y++)out.set(input.subarray(y*stride,y*stride+plane.rowBytes),plane.offset+y*plane.rowBytes);
}
/** The tight output frame over `out`, with the input's timestamp and metadata copied. */
export function colorFrame(frame:VideoFrameData,layout:PixelLayout,out:Uint8Array):VideoFrameData{
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>out.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
