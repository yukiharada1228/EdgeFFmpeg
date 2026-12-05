import {isPackedRgb,packedRgbGeometry,renderPackedRgb} from './packed-rgb.js';
// SPDX-License-Identifier: LGPL-2.1-or-later
// Bounded access to the pinned graph.c RGBA64 color-map intermediary. See ../NOTICE.
import {pixelLayout,scaleSampleAspectRatio} from '@edge-ffmpeg/avutil';
import type {VideoFrameData,Rational} from '@edge-ffmpeg/avutil';
import {bicubicAxis,bicubicAxisBound} from './chroma-filter.js';
import {componentResizeSamples,renderComponentResize} from './component-resize.js';
import {renderWideRgb,wideRgbStateBytes} from './wide-rgb.js';
import {lowColorFormats,lowColorGeometry,pixelDitherStateBytes,renderLowColor,validatePixelDitherState} from './low-color.js';
import type {PixelDitherState} from './low-color.js';
import {convertedColorMetadata} from './inverse-coefficients.js';
import {createMonoColors,monoColorScratchBytes} from './mono-color.js';
import type {PixelArithmetic} from './inverse.js';
const rgb=['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp','rgb48be','rgba64be'];
function plan(sw:number,sh:number,dw:number,dh:number,target:string,arithmetic:PixelArithmetic){
 const input=pixelLayout('rgba64be',sw,sh),output=pixelLayout(target,dw,dh),packed=isPackedRgb(target),low=lowColorFormats.includes(target as 'rgb8'),wide=rgb.includes(target),axes=new Map<string,{one:number;src:number;dst:number}>(),samples=packed||low||wide?[]:componentResizeSamples(input,output);let rowWidth=0;
 const add=(one:number,src:number,dst:number)=>axes.set(`${one}/${src}/${dst}`,{one,src,dst});
 if(packed){const c=packedRgbGeometry(sw,dw,'rgba64be',sh);add(16384,sw,dw);add(4096,sh,dh);add(16384,c.sw,c.cw);}
 else if(low){const c=lowColorGeometry('rgba64be',sw,sh,dw);add(16384,sw,dw);add(4096,sh,dh);add(16384,c.sw,c.cw);add(4096,c.sh,dh);}
 else if(wide){add(16384,sw,dw);add(16384,sw%2===0&&dw<=sw/2?sw/2:sw,dw);add(4096,sh,dh);}
 else for(const sample of samples){if(sample.constant!==null)continue;const p=output.planes[sample.target.plane]!;add(16384,sample.width,p.width);add(4096,sample.height,p.height);if(sample.height!==p.height)rowWidth=Math.max(rowWidth,p.width);}
 const bytes=monoColorScratchBytes+(wide?wideRgbStateBytes('rgba64be',sw,sh,dw,dh,target,arithmetic):[...axes.values()].reduce((sum,a)=>sum+bicubicAxisBound(a.src,a.dst,a.one,arithmetic==='scalar'?1:undefined).bytes,low?pixelDitherStateBytes(dw):4*rowWidth));
 return {output,packed,low,wide,axes,samples,rowWidth,bytes};
}
export function monoMappedStateBytes(sw:number,sh:number,dw:number,dh:number,target:string,arithmetic:PixelArithmetic):number{return plan(sw,sh,dw,dh,target,arithmetic).bytes;}
/** The virtual RGBA64 image reads two computed colors through the original bit
 * plane; it never allocates an expanded source frame or an entire 3D LUT. */
export function resizeMappedMonochrome(frame:VideoFrameData,width:number,height:number,options:{maxFrameBytes:number;maxStateBytes?:number;outputPixelFormat:string;arithmetic?:PixelArithmetic;signal?:AbortSignal;ditherState?:PixelDitherState}):VideoFrameData{
 const arithmetic=options.arithmetic??'aarch64',signal=options.signal;signal?.throwIfAborted();if(!['aarch64','scalar','x86_64'].includes(arithmetic))throw new RangeError('Invalid mapped monochrome arithmetic');const input=pixelLayout(frame.pixelFormat,frame.width,frame.height),p=plan(frame.width,frame.height,width,height,options.outputPixelFormat,arithmetic),max=options.maxFrameBytes,stateMax=options.maxStateBytes??max;
 if(!Number.isSafeInteger(max)||max<1||input.bytes>max||p.output.bytes>max||frame.planes.length!==1||frame.linesizes.length!==1)throw new RangeError('Mapped monochrome frame exceeds allocation limit');const source=frame.planes[0]!,stride=frame.linesizes[0]!;if(!(source instanceof Uint8Array)||source.length>max||!Number.isSafeInteger(stride)||stride<input.planes[0]!.rowBytes||source.length<stride*(frame.height-1)+input.planes[0]!.rowBytes)throw new RangeError('Invalid mapped monochrome storage');if(!Number.isSafeInteger(stateMax)||stateMax<0||p.bytes>stateMax)throw new RangeError('Mapped monochrome state exceeds allocation limit');if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new RangeError('Invalid mapped monochrome time base');
 const colors=createMonoColors(frame,arithmetic,signal),axes=new Map<string,ReturnType<typeof bicubicAxis>>();for(const [key,a]of p.axes)axes.set(key,bicubicAxis(a.src,a.dst,a.one,stateMax,signal,arithmetic==='scalar'?1:undefined));const axis=(one:number,src:number,dst:number)=>{const value=axes.get(`${one}/${src}/${dst}`);if(value===undefined)throw new RangeError('Missing mapped monochrome axis');return value;};validatePixelDitherState(options.ditherState,width);
 const data=p.packed?renderPackedRgb(frame,p.output,axis,signal,arithmetic,colors):p.wide?renderWideRgb(frame,p.output.pixelFormat,width,height,axis,signal,colors):p.low?renderLowColor(frame,p.output,axis,options.ditherState,signal,arithmetic,colors):renderComponentResize(frame,p.output,p.samples,p.rowWidth,axis,signal,colors),metadata=convertedColorMetadata(frame.metadata,true,p.packed||p.wide||p.low,false,true);if(metadata.sampleAspectRatio!==undefined&&(width!==frame.width||height!==frame.height))metadata.sampleAspectRatio=scaleSampleAspectRatio(metadata.sampleAspectRatio as Rational,frame.width,frame.height,width,height);
 return {width,height,pixelFormat:p.output.pixelFormat,planes:p.output.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:p.output.planes.map(plane=>plane.rowBytes),pts:frame.pts?{value:frame.pts.value,timeBase:{...frame.pts.timeBase}}:null,metadata};
}
