// SPDX-License-Identifier: LGPL-2.1-or-later
// The TIFF encoder adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavcodec/tiffenc.c
// (encode_frame, add_entry/add_entry1/tnput, encode_strip, pack_yuv and the dpi/compression_algo options) with
// libavcodec/rle.c (ff_rle_encode/ff_rle_count_pixels, the PackBits call) and the TIFF mode of libavcodec/lzwenc.c
// (./lzw.ts). tiffenc.c: Copyright (c) 2007 Bartlomiej Wolowiec; rle.c: Copyright (c) 2007 Bobby Bingham.
// See ../../NOTICE-TIFF.
import type {Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {TiffLzwEncoder} from './lzw.js';

export const TIFF_RAW=1,TIFF_LZW=5,TIFF_PACKBITS=0x8005,TIFF_DEFLATE=0x80b2;
/** The compression_algo constants of the pinned encoder (deflate needs zlib, which the reference build lacks). */
export type TiffCompression='raw'|'packbits'|'lzw';
/** CODEC_PIXFMTS of tiffenc.c, in its order. */
export const tiffEncoderPixelFormats:readonly string[]=Object.freeze(['rgb24','rgb48le','pal8','rgba','rgba64le','gray','ya8','gray16le','ya16le','monob','monow','yuv420p','yuv422p','yuv440p','yuv444p','yuv410p','yuv411p']);
/** LIBAVCODEC_IDENT of the pinned build (the Software tag unless AV_CODEC_FLAG_BITEXACT). */
export const tiffEncoderSoftware='Lavc63.1.102';
export class TiffEncodeError extends Error {}
export interface TiffEncodeOptions {
 readonly compression:TiffCompression;
 /** The dpi option (1..65536, default 72). */
 readonly dpi?:number;
 /** avctx->sample_aspect_ratio: a positive value scales the YResolution entry. */
 readonly sampleAspectRatio?:Rational;
 /** AV_CODEC_FLAG_BITEXACT: no Software entry. */
 readonly bitexact:boolean;
 readonly maxPacketBytes:number;
 /**
  * The frame holds the big-endian twin of a 16-bit little-endian encoder format (rgb48be, rgba64be, ya16be,
  * gray16be): samples are byte-swapped first, as the scaler's unscaled bswap conversion does.
  */
 readonly swap16?:boolean;
 readonly signal?:AbortSignal;
}
/** The pixel format descriptor facts encode_frame reads: av_get_bits_per_pixel, nb_components, comp depth, chroma shifts. */
const DESCRIPTORS:Record<string,{bpp:number;depths:readonly number[];shift:readonly [number,number]}>={
 rgb24:{bpp:24,depths:[8,8,8],shift:[0,0]},rgb48le:{bpp:48,depths:[16,16,16],shift:[0,0]},pal8:{bpp:8,depths:[8],shift:[0,0]},
 rgba:{bpp:32,depths:[8,8,8,8],shift:[0,0]},rgba64le:{bpp:64,depths:[16,16,16,16],shift:[0,0]},gray:{bpp:8,depths:[8],shift:[0,0]},
 ya8:{bpp:16,depths:[8,8],shift:[0,0]},gray16le:{bpp:16,depths:[16],shift:[0,0]},ya16le:{bpp:32,depths:[16,16],shift:[0,0]},
 monob:{bpp:1,depths:[1],shift:[0,0]},monow:{bpp:1,depths:[1],shift:[0,0]},
 yuv420p:{bpp:12,depths:[8,8,8],shift:[1,1]},yuv422p:{bpp:16,depths:[8,8,8],shift:[1,0]},yuv440p:{bpp:16,depths:[8,8,8],shift:[0,1]},
 yuv444p:{bpp:24,depths:[8,8,8],shift:[0,0]},yuv410p:{bpp:9,depths:[8,8,8],shift:[2,2]},yuv411p:{bpp:12,depths:[8,8,8],shift:[2,0]},
};
const BE_TWINS:Record<string,string>={rgb48be:'rgb48le',rgba64be:'rgba64le',ya16be:'ya16le',gray16be:'gray16le'};
const FF_INPUT_BUFFER_MIN_SIZE=16384;
// Tag numbers and field types written by encode_frame.
const SUBFILE=0xfe,WIDTH=0x100,HEIGHT=0x101,BPP=0x102,COMPR=0x103,PHOTOMETRIC=0x106,STRIP_OFFS=0x111,SAMPLES_PER_PIXEL=0x115,ROWSPERSTRIP=0x116,STRIP_SIZE=0x117,XRES=0x11a,YRES=0x11b,RES_UNIT=0x128,SOFTWARE=0x131,PAL=0x140,EXTRASAMPLES=0x152,YCBCR_SUBSAMPLING=0x212,REFERENCE_BW=0x214;
const SHORT=3,LONG=4,RATIONAL=5,STRING=2;
/** type_sizes (tiff_common.h, string 100 for the inline test) and type_sizes2 (tiffenc.c, string 1 for the copy). */
const TYPE_SIZES=[0,1,100,2,4,8,1,1,2,4,8,4,8,4],TYPE_SIZES2=[0,1,1,2,4,8,1,1,2,4,8,4,8,4];

/** ff_rle_count_pixels with bpp 1. */
function rleCountPixels(data:Uint8Array,start:number,len:number,same:boolean):number{
 let count=1;const limit=Math.min(127,len);
 for(let pos=start+1;count<limit;pos++,count++){
  if(same!==(data[pos-1]===data[pos])){
   if(!same){
    // A 0 1 1 0 run is cheaper as one raw block for bpp 1; otherwise leave the identical pixels to RLE.
    if(count+1<limit&&data[pos]!==data[pos+1])continue;
    count--;
   }
   break;
  }
 }
 return count;
}
/** ff_rle_encode(dst, out_size, src, 1, n, 2, 0xff, -1, 0): PackBits runs and literals; -1 when the buffer is too small. */
export function packBitsEncode(output:Uint8Array,outOffset:number,outSize:number,data:Uint8Array,start:number,width:number):number{
 let out=outOffset;
 for(let x=0,count=0,ptr=start;x<width;x+=count,ptr+=count){
  if((count=rleCountPixels(data,ptr,width-x,true))>1){
   if(out+2>outOffset+outSize)return -1;
   output[out++]=((count^0xff)+2)&0xff;output[out++]=data[ptr]!;
  }else{
   count=rleCountPixels(data,ptr,width-x,false);
   if(out+count>=outOffset+outSize)return -1;
   output[out++]=(count-1)&0xff;output.set(data.subarray(ptr,ptr+count),out);out+=count;
  }
 }
 return out-outOffset;
}

/**
 * encode_frame for one picture in one of tiffEncoderPixelFormats (or its big-endian twin with swap16). Returns the
 * packet bytes. Throws TiffEncodeError for unsupported formats and budgets.
 */
export function encodeTiff(frame:VideoFrameData,options:TiffEncodeOptions):Uint8Array{
 const signal=options.signal,dpi=options.dpi??72;
 let pixelFormat=frame.pixelFormat;
 if(options.swap16){const twin=BE_TWINS[pixelFormat];if(twin===undefined)throw new TiffEncodeError(`No little-endian TIFF encoder format for ${pixelFormat}`);pixelFormat=twin;}
 const desc=DESCRIPTORS[pixelFormat];
 if(!desc)throw new TiffEncodeError(`The TIFF encoder does not take ${pixelFormat}`);
 if(!Number.isInteger(dpi)||dpi<1||dpi>0x10000)throw new TiffEncodeError('Invalid TIFF dpi');
 const compr=options.compression==='raw'?TIFF_RAW:options.compression==='lzw'?TIFF_LZW:options.compression==='packbits'?TIFF_PACKBITS:(()=>{throw new TiffEncodeError('Invalid TIFF compression');})();
 const width=frame.width,height=frame.height,bpp=desc.bpp,bppTabSize=desc.depths.length;
 const subsampling=[1<<desc.shift[0],1<<desc.shift[1]] as const,isYuv=pixelFormat.startsWith('yuv');
 let photometric:number,alpha=false;
 switch(pixelFormat){
  case 'rgba64le':case 'rgba':alpha=true;photometric=2;break;
  case 'rgb48le':case 'rgb24':photometric=2;break;
  case 'ya8':case 'ya16le':alpha=true;photometric=1;break;
  case 'gray':case 'gray16le':case 'monob':photometric=1;break;
  case 'pal8':photometric=3;break;
  case 'monow':photometric=0;break;
  default:photometric=6;
 }
 // Rows per strip: one strip for LZW, else about 8 KiB, rounded up to the vertical subsampling.
 let rps=compr===TIFF_LZW?height:Math.max(Math.floor(8192/(((width*bpp)>>3)+1)),1);
 rps=(Math.floor((rps-1)/subsampling[1])+1)*subsampling[1];
 const strips=Math.floor((height-1)/rps)+1;
 const bytesPerRow=((Math.floor((width-1)/subsampling[0])+1)*bpp*subsampling[0]*subsampling[1]+7)>>3;
 const packetSize=height*bytesPerRow*2+height*4+FF_INPUT_BUFFER_MIN_SIZE;
 if(!Number.isSafeInteger(packetSize)||packetSize>2147483647||packetSize>options.maxPacketBytes)throw new TiffEncodeError('TIFF packet exceeds the packet budget');
 const packet=new Uint8Array(packetSize);
 let ptr=0;
 const checkSize=(need:number)=>{if(packetSize<ptr+need)throw new TiffEncodeError('Buffer is too small');};
 const le16=(value:number)=>{packet[ptr++]=value&0xff;packet[ptr++]=(value>>>8)&0xff;};
 const le32=(value:number)=>{packet[ptr++]=value&0xff;packet[ptr++]=(value>>>8)&0xff;packet[ptr++]=(value>>>16)&0xff;packet[ptr++]=(value>>>24)&0xff;};
 checkSize(8);
 le16(0x4949);le16(42);
 const offsetAt=ptr;le32(0);
 const stripSizes=new Uint32Array(strips),stripOffsets=new Uint32Array(strips);
 // The source rows (the 16-bit big-endian twin swapped, as the unscaled bswap conversion would deliver them).
 const plane=frame.planes[0]!,stride=frame.linesizes[0]!;
 let swapped:Uint8Array|null=null;
 if(options.swap16)swapped=new Uint8Array(bytesPerRow);
 const row=(y:number):[Uint8Array,number]=>{
  if(!swapped)return [plane,y*stride];
  for(let x=0;x+1<bytesPerRow;x+=2){swapped[x]=plane[y*stride+x+1]!;swapped[x+1]=plane[y*stride+x]!;}
  return [swapped,0];
 };
 let yuvLine:Uint8Array|null=null;
 if(isYuv)yuvLine=new Uint8Array(bytesPerRow);
 // pack_yuv: each subsampled block's luma samples (edge samples repeated) then Cb and Cr.
 const packYuv=(lnum:number)=>{
  const w=Math.floor((width-1)/subsampling[0])+1,dst=yuvLine!;let d=0;
  const y0=frame.planes[0]!,u=frame.planes[1]!,v=frame.planes[2]!,ls0=frame.linesizes[0]!;
  let pu=Math.floor(lnum/subsampling[1])*frame.linesizes[1]!,pv=Math.floor(lnum/subsampling[1])*frame.linesizes[2]!;
  const edge=width%subsampling[0]!==0||height%subsampling[1]!==0;
  for(let i=0;i<w;i++){
   for(let j=0;j<subsampling[1];j++)for(let k=0;k<subsampling[0];k++)
    dst[d++]=edge?y0[Math.min(lnum+j,height-1)*ls0+Math.min(i*subsampling[0]+k,width-1)]!:y0[(lnum+j)*ls0+i*subsampling[0]+k]!;
   dst[d++]=u[pu++]!;dst[d++]=v[pv++]!;
  }
 };
 const lzw=compr===TIFF_LZW?new TiffLzwEncoder():null;
 const encodeStrip=(source:Uint8Array,start:number,n:number):number=>{
  if(compr===TIFF_RAW){checkSize(n);packet.set(source.subarray(start,start+n),ptr);return n;}
  if(compr===TIFF_PACKBITS){const written=packBitsEncode(packet,ptr,packetSize-ptr,source,start,n);if(written<0)throw new TiffEncodeError('Encode strip failed');return written;}
  const written=lzw!.encode(source,start,n);if(written<0)throw new TiffEncodeError('Encode strip failed');return written;
 };
 for(let i=0;i<height;i++){
  if((i&63)===0)signal?.throwIfAborted();
  const strip=Math.floor(i/rps);
  if(stripSizes[strip]===0){
   lzw?.init(packet,ptr,packetSize-ptr);
   stripOffsets[strip]=ptr;
  }
  let written:number;
  if(isYuv){packYuv(i);written=encodeStrip(yuvLine!,0,bytesPerRow);i+=subsampling[1]-1;}
  else{const [source,start]=row(i);written=encodeStrip(source,start,bytesPerRow);}
  stripSizes[strip]=(stripSizes[strip]!+written)>>>0;ptr+=written;
  if(lzw&&(i===height-1||i%rps===rps-1)){const flushed=lzw.flush();stripSizes[Math.floor(i/rps)]=(stripSizes[Math.floor(i/rps)]!+flushed)>>>0;ptr+=flushed;}
 }
 // The directory entries, with out-of-line values appended after the image data in add_entry order.
 const entries:Uint8Array[]=[];
 const addEntry=(tag:number,type:number,count:number,values:Uint8Array)=>{
  const entry=new Uint8Array(12);let e=0;
  entry[e++]=tag&0xff;entry[e++]=tag>>8;entry[e++]=type&0xff;entry[e++]=type>>8;
  entry[e++]=count&0xff;entry[e++]=(count>>>8)&0xff;entry[e++]=(count>>>16)&0xff;entry[e++]=(count>>>24)&0xff;
  const bytes=count*TYPE_SIZES2[type]!;
  if(TYPE_SIZES[type]!*count<=4)entry.set(values.subarray(0,bytes),8);
  else{const at=ptr;entry[8]=at&0xff;entry[9]=(at>>>8)&0xff;entry[10]=(at>>>16)&0xff;entry[11]=(at>>>24)&0xff;checkSize(bytes);packet.set(values.subarray(0,bytes),ptr);ptr+=bytes;}
  if(entries.length>=32)throw new TiffEncodeError('Too many TIFF entries');
  entries.push(entry);
 };
 const shorts=(values:ArrayLike<number>)=>{const out=new Uint8Array(values.length*2);for(let i=0;i<values.length;i++){out[2*i]=values[i]!&0xff;out[2*i+1]=(values[i]!>>>8)&0xff;}return out;};
 const longs=(values:ArrayLike<number>)=>{const out=new Uint8Array(values.length*4);for(let i=0;i<values.length;i++){const v=values[i]!>>>0;out[4*i]=v&0xff;out[4*i+1]=(v>>>8)&0xff;out[4*i+2]=(v>>>16)&0xff;out[4*i+3]=v>>>24;}return out;};
 const addEntry1=(tag:number,type:number,value:number)=>addEntry(tag,type,1,type===SHORT?shorts([value&0xffff]):longs([value]));
 addEntry1(SUBFILE,LONG,0);addEntry1(WIDTH,LONG,width);addEntry1(HEIGHT,LONG,height);
 if(bppTabSize)addEntry(BPP,SHORT,bppTabSize,shorts(desc.depths));
 addEntry1(COMPR,SHORT,compr);addEntry1(PHOTOMETRIC,SHORT,photometric);
 addEntry(STRIP_OFFS,LONG,strips,longs(stripOffsets));
 if(bppTabSize)addEntry1(SAMPLES_PER_PIXEL,SHORT,bppTabSize);
 addEntry1(ROWSPERSTRIP,LONG,rps);
 addEntry(STRIP_SIZE,LONG,strips,longs(stripSizes));
 const res=[dpi,1];
 addEntry(XRES,RATIONAL,1,longs(res));
 const sar=options.sampleAspectRatio;
 if(sar&&sar.num>0n&&sar.den>0n){const y=reduceBoundedRational(BigInt(dpi)*sar.num,sar.den);res[0]=Number(BigInt.asUintN(32,y.num));res[1]=Number(BigInt.asUintN(32,y.den));}
 addEntry(YRES,RATIONAL,1,longs(res));
 addEntry1(RES_UNIT,SHORT,2);
 if(!options.bitexact){const text=new TextEncoder().encode(tiffEncoderSoftware+'\0');addEntry(SOFTWARE,STRING,text.length,text);}
 if(pixelFormat==='pal8'){
  // *(uint32_t *)(data[1] + 4i) on a little-endian host: bytes B, G, R, A; each 8-bit channel times 257.
  const palette=frame.planes[1]!,values=new Array<number>(768);
  for(let i=0;i<256;i++){values[i]=palette[4*i+2]!*257;values[i+256]=palette[4*i+1]!*257;values[i+512]=palette[4*i]!*257;}
  addEntry(PAL,SHORT,768,shorts(values));
 }
 if(alpha)addEntry1(EXTRASAMPLES,SHORT,2);
 if(isYuv){
  addEntry(YCBCR_SUBSAMPLING,SHORT,2,shorts(subsampling));
  addEntry(REFERENCE_BW,RATIONAL,6,longs([15,1,235,1,128,1,240,1,128,1,240,1]));
 }
 const ifd=ptr;
 packet[offsetAt]=ifd&0xff;packet[offsetAt+1]=(ifd>>>8)&0xff;packet[offsetAt+2]=(ifd>>>16)&0xff;packet[offsetAt+3]=ifd>>>24;
 checkSize(6+entries.length*12);
 le16(entries.length);
 for(const entry of entries){packet.set(entry,ptr);ptr+=12;}
 le32(0);
 return packet.slice(0,ptr);
}
