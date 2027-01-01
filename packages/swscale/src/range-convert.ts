// SPDX-License-Identifier: LGPL-2.1-or-later
// Limited-to-full range conversion of 8-bit planar YUV at the same size, as the legacy scaler runs it when only
// the range changes (libswscale/utils.c keeps the generic path when src_range != dst_range): hScale8To15 with the
// one-tap unscaled filter (sample << 7), lumRangeToJpeg/chrRangeToJpeg with the coefficients
// init_range_convert_constants/solve_range_convert derive for 8-bit output (libswscale/swscale.c; the AArch64
// ff_lumRangeToJpeg8_neon/ff_chrRangeToJpeg8_neon of libswscale/aarch64/range_convert_neon.S saturate with
// sqshrn, which gives the same result for 15-bit input), then yuv2plane1_8 with the flat 64 rounding
// (libswscale/output.c). See ../NOTICE.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
export class RangeConversionError extends Error {}
const storage:Readonly<Record<string,string>>={yuv420p:'yuv420p',yuv422p:'yuv422p',yuv444p:'yuv444p',yuvj420p:'yuv420p',yuvj422p:'yuv422p',yuvj444p:'yuv444p'};
/** solve_range_convert for src [min, max] -> [0, 255] with 15-bit intermediates (src_shift 7, mult_shift 14). */
function rangeConstants(min:number,max:number):{coeff:number;offset:number}{
 const srcRange=max-min,dstRange=255,totalShift=21;
 const coeff=Math.ceil(Math.floor(dstRange*2**totalShift/srcRange)/128);
 return {coeff,offset:255*2**totalShift-(max<<7)*coeff+(1<<13)};
}
const luma=rangeConstants(16,235),chroma=rangeConstants(16,240);
/** One output sample: (min(((v << 7) * coeff + offset) >> 14, 32767) + 64) >> 7, clipped to 8 bits. */
export function rangeToJpegSample(value:number,plane:'luma'|'chroma'):number{
 const {coeff,offset}=plane==='luma'?luma:chroma;
 const scaled=Math.min(Math.floor(((value<<7)*coeff+offset)/16384),32767),out=(scaled+64)>>7;
 return out<0?0:out>255?255:out;
}
/** True for the pixel formats convertYuvRangeToJpeg accepts. */
export function canConvertYuvRangeToJpeg(input:string,output:string):boolean{
 return Object.hasOwn(storage,input)&&Object.hasOwn(storage,output)&&storage[input]===storage[output]&&!input.startsWith('yuvj');
}
/**
 * Converts a limited-range (or unspecified-range) 8-bit planar YUV frame to full range in the same storage:
 * the yuv420p/422p/444p output keeps its name with color_range JPEG, a yuvj* output name implies it.
 */
export function convertYuvRangeToJpeg(frame:VideoFrameData,outputPixelFormat:string,options:{readonly maxFrameBytes:number;readonly signal?:AbortSignal}):VideoFrameData{
 options.signal?.throwIfAborted();
 if(!canConvertYuvRangeToJpeg(frame.pixelFormat,outputPixelFormat))throw new RangeConversionError('Unsupported range conversion');
 if(frame.metadata.colorRange===2)throw new RangeConversionError('The input is already full range');
 const layout=pixelLayout(storage[frame.pixelFormat]!,frame.width,frame.height);
 if(!Number.isSafeInteger(options.maxFrameBytes)||layout.bytes>options.maxFrameBytes)throw new RangeConversionError('Range conversion frame exceeds allocation limit');
 if(frame.planes.length!==3||frame.linesizes.length!==3)throw new RangeConversionError('Invalid range conversion plane count');
 const data=new Uint8Array(layout.bytes),tables=[new Uint8Array(256),new Uint8Array(256)];
 for(let v=0;v<256;v++){tables[0]![v]=rangeToJpegSample(v,'luma');tables[1]![v]=rangeToJpegSample(v,'chroma');}
 layout.planes.forEach((plane,index)=>{
  const source=frame.planes[index]!,stride=frame.linesizes[index]!,table=tables[index?1:0]!;
  if(!Number.isSafeInteger(stride)||stride<plane.width||source.length<stride*(plane.height-1)+plane.width)throw new RangeConversionError('Invalid range conversion stride or storage');
  for(let y=0;y<plane.height;y++){
   if((y&63)===0)options.signal?.throwIfAborted();
   const from=y*stride,to=plane.offset+y*plane.rowBytes;
   for(let x=0;x<plane.width;x++)data[to+x]=table[source[from+x]!]!;
  }
 });
 return {width:frame.width,height:frame.height,pixelFormat:outputPixelFormat,planes:layout.planes.map(p=>data.subarray(p.offset,p.offset+p.bytes)),linesizes:layout.planes.map(p=>p.rowBytes),pts:frame.pts,metadata:{...frame.metadata,colorRange:2}};
}
