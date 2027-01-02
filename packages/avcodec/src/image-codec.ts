// SPDX-License-Identifier: LGPL-2.1-or-later
// Shared shapes of the ported still-image codecs (targa, sgi, sunrast, pcx, dpx): the libavcodec/bytestream.h reader
// semantics (reads past the end return 0 and clamp, get_buffer copies what is left), ff_set_dimensions with
// av_image_check_size2 (libavcodec/utils.c, libavutil/imgutils.c) and the decoded picture with the facts the image2
// pipeline needs about Native's pooled frame buffers (libavcodec/get_buffer.c: zero-initialised on first allocation,
// reused afterwards). Adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8. See ../NOTICE-TARGA.
import type {Rational} from '@edge-ffmpeg/avutil';

/** A Native decode error: the status the CLI reports for the packet (AVERROR_INVALIDDATA, EINVAL, PATCHWELCOME, EPERM for a bare -1). */
export class ImageCodecDecodeError extends Error {constructor(readonly status:'INVALIDDATA'|'EINVAL'|'PATCHWELCOME'|'EPERM',message:string){super(message);}}
/** A picture whose Native output this port does not reproduce (uninitialised memory, no-frame successes...). */
export class ImageCodecUnsupportedError extends Error {}
export class ImageCodecBudgetError extends Error {}
/** avctx->width/height/pix_fmt/sample_aspect_ratio as the decoder sets them; they persist across packets. */
export interface ImageCodecContext {width:number;height:number;pixelFormat:string|null;sampleAspectRatio:Rational}
export interface ImageCodecPicture {
 readonly width:number;readonly height:number;readonly pixelFormat:string;
 /** Planes in output order (pal8: indices then the 256-entry B, G, R, A palette). */
 readonly planes:readonly Uint8Array[];readonly linesizes:readonly number[];
 readonly sampleAspectRatio:Rational;
 /** False when some visible pixel bytes were never written: they keep the pooled buffer's content (zero when fresh). */
 readonly complete:boolean;
}
export interface ImageCodecDecodeOptions {readonly maxFrameBytes:number;readonly signal?:AbortSignal}
export interface ImageCodecDecoder {
 /** decode_frame for one packet. Throws ImageCodecDecodeError, ImageCodecUnsupportedError or ImageCodecBudgetError. */
 decode(packet:Uint8Array):ImageCodecPicture;
 readonly context:ImageCodecContext;
 /**
  * Palette entries some packet wrote into a pooled palette buffer so far (failed packets included), as a 256-entry
  * mask; a later picture that leaves one of them unwritten would show a reused buffer.
  */
 readonly paletteWritten:Uint8Array;
 /** The palette entries the last successful picture wrote. */
 readonly lastPaletteWritten:Uint8Array;
 /** ff_get_buffer calls so far (the first one gets a freshly zeroed pooled buffer). */
 readonly buffersAllocated:number;
}

/** GetByteContext (libavcodec/bytestream.h). */
export class ByteReader {
 at=0;
 constructor(readonly data:Uint8Array,readonly start=0,readonly end=data.length){this.at=start;}
 left():number{return this.end-this.at;}
 tell():number{return this.at-this.start;}
 byte():number{if(this.at>=this.end)return 0;return this.data[this.at++]!;}
 /** The *u readers: bounds were checked by the caller. */
 private multi(size:number,big:boolean):number{if(this.end-this.at<size){this.at=this.end;return 0;}let value=0;for(let i=0;i<size;i++)value+=this.data[this.at+(big?i:size-1-i)]!*2**(8*(size-1-i));this.at+=size;return value;}
 le16():number{return this.multi(2,false);}
 le24():number{return this.multi(3,false);}
 le32():number{return this.multi(4,false);}
 be16():number{return this.multi(2,true);}
 be24():number{return this.multi(3,true);}
 be32():number{return this.multi(4,true);}
 skip(size:number):void{this.at+=Math.min(Math.max(size,0),this.end-this.at);}
 /** bytestream2_seek(SEEK_SET) clamped to [0, size]. */
 seek(offset:number):void{this.at=this.start+Math.min(Math.max(offset,0),this.end-this.start);}
 /** bytestream2_get_buffer: copies min(size, left) bytes; returns the count. */
 buffer(target:Uint8Array,offset:number,size:number):number{const n=Math.min(size,this.end-this.at);if(n>0){target.set(this.data.subarray(this.at,this.at+n),offset);this.at+=n;}return Math.max(n,0);}
}
/** av_image_check_size2 with the default max_pixels and no pixel format (stride 8 * w + 1024). */
export function imageSizeValid(width:number,height:number):boolean{
 if(!Number.isInteger(width)||!Number.isInteger(height)||width<=0||height<=0||width>2147483647||height>2147483647)return false;
 const stride=8*width+1024;
 return stride<2147483647&&BigInt(stride)*BigInt(height+128)<2147483647n;
}
/** ff_set_dimensions: zero on failure, then EINVAL. */
export function setDimensions(context:ImageCodecContext,width:number,height:number):void{
 if(!imageSizeValid(width,height)){context.width=0;context.height=0;throw new ImageCodecDecodeError('EINVAL',`Picture size ${width>>>0}x${height>>>0} is invalid`);}
 context.width=width;context.height=height;
}
/** The budget check before a frame is allocated. */
export function checkFrameBudget(bytes:number,maxFrameBytes:number,label:string):void{
 if(!Number.isSafeInteger(bytes)||bytes>maxFrameBytes)throw new ImageCodecBudgetError(`${label} frame (${bytes} bytes) exceeds the frame budget`);
}
/** Output rows per plane ([row bytes, rows]), av_image_copy_to_buffer with align 1, for the formats these codecs produce and take. */
export function imageCodecPlaneRows(pixelFormat:string,width:number,height:number):readonly (readonly [number,number])[]{
 switch(pixelFormat){
  case 'monow':case 'monob':return [[(width+7)>>3,height]];
  case 'pal8':return [[width,height],[1024,1]];
  case 'gray':case 'rgb8':case 'bgr8':case 'rgb4_byte':case 'bgr4_byte':return [[width,height]];
  case 'gray16be':case 'gray16le':case 'rgb555le':return [[2*width,height]];
  case 'rgb24':case 'bgr24':return [[3*width,height]];
  case 'bgra':case 'rgba':case 'abgr':case '0rgb':case '0bgr':return [[4*width,height]];
  case 'rgb48be':return [[6*width,height]];
  case 'rgba64be':return [[8*width,height]];
  case 'gbrp':return [[width,height],[width,height],[width,height]];
  case 'gbrap':return [[width,height],[width,height],[width,height],[width,height]];
  case 'gbrp10le':case 'gbrp16be':return [[2*width,height],[2*width,height],[2*width,height]];
  case 'gbrap16be':return [[2*width,height],[2*width,height],[2*width,height],[2*width,height]];
  default:throw new RangeError(`No plane layout for ${pixelFormat}`);
 }
}
/** A zeroed frame (a fresh pooled buffer) with tight linesizes. */
export function allocateImagePlanes(pixelFormat:string,width:number,height:number,maxFrameBytes:number,label:string):{planes:Uint8Array[];linesizes:number[]}{
 const rows=imageCodecPlaneRows(pixelFormat,width,height);
 checkFrameBudget(rows.reduce((sum,[bytes,count])=>sum+bytes*count,0),maxFrameBytes,label);
 return {planes:rows.map(([bytes,count])=>new Uint8Array(bytes*count)),linesizes:rows.map(([bytes])=>bytes)};
}
/** Writes one palette entry as the native-endian uint32 0xAARRGGBB (B, G, R, A bytes). */
export function putPaletteEntry(palette:Uint8Array,index:number,argb:number):void{
 palette[4*index]=argb&255;palette[4*index+1]=(argb>>>8)&255;palette[4*index+2]=(argb>>>16)&255;palette[4*index+3]=(argb>>>24)&255;
}
