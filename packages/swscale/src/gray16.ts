// SPDX-License-Identifier: LGPL-2.1-or-later
// Pinned libswscale/swscale.c hScale16To15/19 and output.c yuv2plane1/X,
// commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8. See ../NOTICE.
import {pixelLayout,scaleSampleAspectRatio} from '@edge-ffmpeg/avutil';
import type {VideoFrameData,Rational} from '@edge-ffmpeg/avutil';
import {bicubicAxis,bicubicAxisBound} from './chroma-filter.js';
import {componentResizeSamples,renderComponentResize,gray16Dither} from './component-resize.js';
import {convertedColorMetadata} from './inverse-coefficients.js';
import type {PixelArithmetic} from './inverse.js';
const targets=['gray16be','gray','gray8','ya8','rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'];
export const canResizeGray16=(source:string,destination:string)=>(source==='gray16be'||source==='ya16be')&&(targets.includes(destination)||source==='ya16be'&&destination==='ya16be');
export function gray16StateBytes(width:number,height:number,outWidth:number,outHeight:number,arithmetic:PixelArithmetic='aarch64'):number{
 if(!['scalar','aarch64','x86_64'].includes(arithmetic))throw new RangeError('Invalid gray16 arithmetic');
 const h=bicubicAxisBound(width,outWidth,16384,arithmetic==='scalar'?1:undefined),v=bicubicAxisBound(height,outHeight,4096,arithmetic==='scalar'?1:undefined),bytes=BigInt(h.bytes)+BigInt(v.bytes)+BigInt(height===outHeight?0:4*outWidth);if(bytes>BigInt(Number.MAX_SAFE_INTEGER))throw new RangeError('Gray16 state exceeds safe size');return Number(bytes);
}
export function resizeGray16(frame:VideoFrameData,width:number,height:number,options:{maxFrameBytes:number;maxStateBytes?:number;outputPixelFormat?:string;arithmetic?:PixelArithmetic;signal?:AbortSignal}):VideoFrameData{
 const target=options.outputPixelFormat??frame.pixelFormat,arithmetic=options.arithmetic??'aarch64',signal=options.signal;signal?.throwIfAborted();if(!canResizeGray16(frame.pixelFormat,target))throw new RangeError('Unsupported gray16 target');
 const input=pixelLayout(frame.pixelFormat,frame.width,frame.height),output=pixelLayout(target,width,height),maximum=options.maxFrameBytes,maximumState=options.maxStateBytes??maximum;
 if(!Number.isSafeInteger(maximum)||maximum<1||input.bytes>maximum||output.bytes>maximum)throw new RangeError('Gray16 frame exceeds allocation limit');
 if(frame.planes.length!==1||frame.linesizes.length!==1)throw new RangeError('Invalid gray16 plane count');const data=frame.planes[0],stride=frame.linesizes[0];if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<input.planes[0]!.rowBytes||stride!>2147483647||data.length<stride!*(frame.height-1)+input.planes[0]!.rowBytes||data.length>maximum)throw new RangeError('Invalid gray16 plane storage');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new RangeError('Invalid gray16 timestamp');
 const state=gray16StateBytes(frame.width,frame.height,width,height,arithmetic);if(!Number.isSafeInteger(maximumState)||maximumState<state)throw new RangeError('Gray16 state exceeds allocation limit');
 const h=bicubicAxis(frame.width,width,16384,maximumState,signal,arithmetic==='scalar'?1:undefined),v=bicubicAxis(frame.height,height,4096,maximumState,signal,arithmetic==='scalar'?1:undefined);let bytes:Uint8Array;
 if(frame.pixelFormat==='gray16be'&&width===frame.width&&height===frame.height&&output.pixelFormat==='gray'){bytes=new Uint8Array(output.bytes);for(let y=0;y<height;y++){signal?.throwIfAborted();for(let x=0;x<width;x++){if((x&4095)===0)signal?.throwIfAborted();const at=y*stride!+2*x,value=data[at]!*256+data[at+1]!;bytes[y*width+x]=(value-(value>>8)+gray16Dither[y&7]![x&7]!)>>8;}}}else bytes=renderComponentResize(frame,output,componentResizeSamples(input,output),v?width:0,(one,src,dst)=>src===dst?null:one===16384?h:v,signal);
 const metadata=convertedColorMetadata(frame.metadata,false,['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'].includes(output.pixelFormat),['gray16be','ya16be','gray','ya8'].includes(output.pixelFormat));if(metadata.sampleAspectRatio!==undefined&&(width!==frame.width||height!==frame.height))metadata.sampleAspectRatio=scaleSampleAspectRatio(metadata.sampleAspectRatio as Rational,frame.width,frame.height,width,height);
 return {width,height,pixelFormat:output.pixelFormat,planes:output.planes.map(p=>bytes.subarray(p.offset,p.offset+p.bytes)),linesizes:output.planes.map(p=>p.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata};
}
