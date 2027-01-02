// SPDX-License-Identifier: LGPL-2.1-or-later
// Plane shapes follow the pinned libavutil/pixdesc.c descriptors for
// yuv422p10le, yuv422p16le and gbrp10le (two little-endian bytes per sample,
// AV_CEIL_RSHIFT chroma width) and av_image_get_buffer_size(align=1).
import type {PixelPlaneLayout} from './pixel-layout.js';
import {PixelLayoutError} from './pixel-layout.js';
/** Sixteen-bit-container planar formats used by the packed 10-bit codecs
 * (v210/v210x/r210/r10k). They deliberately stay outside pixelLayout: the
 * general 8-bit conversion, filter and rawvideo engines do not store them. */
export type HighDepthPixelFormat='yuv422p10le'|'yuv422p16le'|'gbrp10le';
export interface HighDepthPixelLayout {readonly width:number;readonly height:number;readonly pixelFormat:HighDepthPixelFormat;readonly bits:10|16;readonly bytes:number;readonly planes:readonly PixelPlaneLayout[]}
const formats:readonly HighDepthPixelFormat[]=Object.freeze(['yuv422p10le','yuv422p16le','gbrp10le']);
export function isHighDepthPixelFormat(format:string):format is HighDepthPixelFormat{return (formats as readonly string[]).includes(format);}
/** Tight little-endian plane offsets. Plane order is Y,U,V or G,B,R as in FFmpeg. */
export function highDepthPixelLayout(pixelFormat:string,width:number,height:number):HighDepthPixelLayout{
 if(!Number.isInteger(width)||width<1||width>2147483647||!Number.isInteger(height)||height<1||height>2147483647)throw new PixelLayoutError('Invalid video dimensions');
 if(!isHighDepthPixelFormat(pixelFormat))throw new PixelLayoutError(`Unsupported video pixel format: ${pixelFormat}`);
 const chroma=pixelFormat==='gbrp10le'?width:Math.ceil(width/2);let total=0n;
 const planes=[width,chroma,chroma].map(columns=>{
  const rowBytes=BigInt(columns)*2n,bytes=rowBytes*BigInt(height),offset=total;total+=bytes;
  if(total>2147483647n)throw new PixelLayoutError('Video frame exceeds signed32 packet size');
  return Object.freeze({width:columns,height,rowBytes:Number(rowBytes),bytes:Number(bytes),offset:Number(offset)});
 });
 return Object.freeze({width,height,pixelFormat,bits:pixelFormat==='yuv422p16le'?16:10,bytes:Number(total),planes:Object.freeze(planes)});
}
