// SPDX-License-Identifier: LGPL-2.1-or-later
// The DPX image decoder and encoder adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8:
// libavcodec/dpx.c (decode_frame, read16/read32, read10in32, unpack_frame for 8-bit and 10-bit packed samples),
// libavcodec/dpxenc.c (encode_init, encode_frame, encode_gbrp10) and libavcodec/dpx.h (the transfer and colorimetric
// codes). dpx.c: Copyright (c) 2009 Jimmy Christensen; dpxenc.c: Copyright (c) 2011 Peter Ross <pross@xvid.org>. The
// pixel formats this port stores are decoded (gray, rgb24, rgba, abgr, gbrp10le); every other picture dpx.c decodes
// is refused before any output, and its header errors keep Native's statuses. See ../NOTICE-DPX.
import type {Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {ImageCodecDecodeError,ImageCodecUnsupportedError,allocateImagePlanes,setDimensions} from './image-codec.js';
import type {ImageCodecContext,ImageCodecDecodeOptions,ImageCodecDecoder} from './image-codec.js';

/** HEADER_SIZE of dpxenc.c: the generic file, image and orientation headers. */
export const DPX_HEADER_SIZE=1664;
/** LIBAVCODEC_IDENT of the pinned build, written into the creator field unless AV_CODEC_FLAG_BITEXACT is set. */
export const dpxEncoderIdent='Lavc63.1.102';
const invalid=(message:string):never=>{throw new ImageCodecDecodeError('INVALIDDATA',message);};
const patchWelcome=(message:string):never=>{throw new ImageCodecDecodeError('PATCHWELCOME',message);};
const rb32=(b:Uint8Array,at:number)=>((b[at]!<<24)|(b[at+1]!<<16)|(b[at+2]!<<8)|b[at+3]!)>>>0;
const rl32=(b:Uint8Array,at:number)=>((b[at+3]!<<24)|(b[at+2]!<<16)|(b[at+1]!<<8)|b[at]!)>>>0;
const align4=(value:number)=>(value+3)&~3;

/** The pixel format dpx.c selects for 1000 * descriptor + 10 * bits + endian (the cases of its switch). */
function nativePixelFormat(key:number):string|null{
 switch(key){
  case 1081:case 1080:case 2081:case 2080:case 3081:case 3080:case 4081:case 4080:case 6081:case 6080:return 'gray';
  case 6121:case 6120:return 'gray12le';
  case 1320:case 2320:case 3320:case 4320:case 6320:return 'grayf32le';
  case 1321:case 2321:case 3321:case 4321:case 6321:return 'grayf32be';
  case 50081:case 50080:return 'rgb24';
  case 52081:case 52080:return 'abgr';
  case 51081:case 51080:return 'rgba';
  case 50100:case 50101:return 'gbrp10le';
  case 51100:case 51101:return 'gbrap10le';
  case 50120:case 50121:return 'gbrp12le';
  case 51120:case 51121:return 'gbrap12le';
  case 6100:case 6101:return 'gray10le';
  case 6161:return 'gray16be';
  case 6160:return 'gray16le';
  case 50161:return 'rgb48be';
  case 50160:return 'rgb48le';
  case 51161:return 'rgba64be';
  case 51160:return 'rgba64le';
  case 50320:return 'gbrpf32le';
  case 50321:return 'gbrpf32be';
  case 51320:return 'gbrapf32le';
  case 51321:return 'gbrapf32be';
  case 100081:return 'uyvy422';
  case 102081:return 'yuv444p';
  case 103081:return 'yuva444p';
  default:return null;
 }
}
/** The decoded formats this port stores (AV_PIX_FMT_GBRP10 is gbrp10le on the little-endian hosts Native runs on). */
export const dpxDecoderPixelFormats:readonly string[]=Object.freeze(['gray','rgb24','rgba','abgr','gbrp10le']);

/** av_image_check_sar (libavutil/imgutils.c) for ff_set_sar. */
function sarValid(width:number,height:number,num:number,den:number):boolean{
 if(den<=0||num<0)return false;
 if(!num||num===den)return true;
 const scaled=num<den?Math.floor(width*num/den):Math.floor(height*den/num);
 return scaled>0;
}

/** dpx.c decode_frame on one packet, with the codec context it updates. */
export function createDpxDecoder(options:ImageCodecDecodeOptions):ImageCodecDecoder{
 const context:ImageCodecContext={width:0,height:0,pixelFormat:null,sampleAspectRatio:{num:0n,den:1n}};
 const state={buffersAllocated:0};
 return {context,paletteWritten:new Uint8Array(256),lastPaletteWritten:new Uint8Array(256),get buffersAllocated(){return state.buffersAllocated;},decode(data){
  options.signal?.throwIfAborted();
  const size=data.length;
  if(size<=1634)invalid('Packet too small for DPX header');
  // The magic read as big-endian: "SDPX" is a big-endian file, "XPDS" a little-endian one.
  const magic=rb32(data,0);let big:boolean;
  if(magic===0x58504453)big=false;else if(magic===0x53445058)big=true;else return invalid('DPX marker not found');
  const read32=(at:number)=>big?rb32(data,at):rl32(data,at),read16=(at:number)=>big?(data[at]!<<8)|data[at+1]!:data[at]!|(data[at+1]!<<8);
  const offset=read32(4);
  if(size<=offset)invalid('Invalid data start offset');
  // Unknown header versions and encryption keys other than 0xFFFFFFFF are warnings only.
  const width=read32(0x304)|0,height=read32(0x308)|0;
  setDimensions(context,width,height);
  const descriptor=data[0x320]!,bits=data[0x323]!,packing=read16(0x324),encoding=read16(0x326);
  if(encoding)patchWelcome(`Encoding ${encoding}`);
  if(bits>31)invalid('bits_per_raw_sample above 31');
  // The image source header's aspect ratio (signed ints), reduced to 16 bits when both are positive.
  let sarNum=read32(1628)|0,sarDen=read32(1632)|0;
  if(sarNum>0&&sarDen>0){const reduced=reduceBoundedRational(BigInt(sarNum),BigInt(sarDen),0x10000n);sarNum=Number(reduced.num);sarDen=Number(reduced.den);}
  else{sarNum=0;sarDen=1;}
  context.sampleAspectRatio={num:BigInt(sarNum),den:BigInt(sarDen)};
  // The frame rates (film and television headers), the SMPTE time code, the colour range and the transfer,
  // primaries and colour space codes only annotate the frame and the codec context.
  let components:number;
  switch(descriptor){
   case 1:case 2:case 3:case 4:case 6:components=1;break;
   case 50:components=3;break;
   case 51:case 52:components=4;break;
   case 100:components=2;break;
   case 102:components=3;break;
   case 103:components=4;break;
   default:return patchWelcome(`Descriptor ${descriptor}`);
  }
  let stride:number;
  switch(bits){
   case 8:stride=width*components;break;
   case 10:
    if(!packing)throw new ImageCodecDecodeError('EPERM','Packing to 32bit required');
    stride=Math.trunc((width*components+2)/3)*4;break;
   case 12:
    stride=width*components;
    if(packing)stride*=2;
    else{stride*=3;if(stride%8){stride=Math.trunc(stride/8);stride++;stride*=8;}stride=Math.trunc(stride/2);}
    break;
   case 16:stride=2*width*components;break;
   case 32:stride=4*width*components;break;
   case 1:case 64:return patchWelcome(`Depth ${bits}`);
   default:return invalid(`Unsupported bits per sample ${bits}`);
  }
  // Rows of 10-bit samples run on across scan lines for these two writers.
  const creator=data.subarray(160,160+18),device=data.subarray(1556,1556+7);
  const startsWith=(field:Uint8Array,text:string)=>[...text].every((char,index)=>field[index]===char.charCodeAt(0));
  const unpadded10=bits===10&&(startsWith(device,'Scanity')||startsWith(creator,'Lasergraphics Inc.'));
  // Table 3c scan-line alignment, or none for the old encoder's files, or the unpadded variant.
  let needAlign=align4(stride);
  if(needAlign*height+offset>size&&(!unpadded10||Math.trunc((width*height*components+2)/3)*4+offset>size)){
   if(stride*height+offset>size||unpadded10)invalid('Overread buffer. Invalid header?');
   needAlign=0;
  }else{needAlign-=stride;stride=align4(stride);}
  const key=1000*descriptor+10*bits+(big?1:0),nativeFormat=nativePixelFormat(key);
  if(nativeFormat===null)return patchWelcome(`Unsupported format ${key}`);
  if(!dpxDecoderPixelFormats.includes(nativeFormat))throw new ImageCodecUnsupportedError(`DPX pictures decoded as ${nativeFormat} (descriptor ${descriptor}, ${bits}-bit) are not implemented; implemented: ${dpxDecoderPixelFormats.join(', ')}`);
  context.pixelFormat=nativeFormat;
  // ff_set_sar.
  if(!sarValid(width,height,sarNum,sarDen))context.sampleAspectRatio={num:0n,den:1n};
  const {planes,linesizes}=allocateImagePlanes(nativeFormat,width,height,options.maxFrameBytes,'DPX');
  state.buffersAllocated++;
  let at=offset;
  if(bits===8){
   // av_image_copy_plane of elements * width bytes per row from the (aligned) stride.
   const rowBytes=components*width,plane=planes[0]!,line=linesizes[0]!;
   for(let row=0;row<height;row++,at+=stride){
    if((row&255)===0)options.signal?.throwIfAborted();
    plane.set(data.subarray(at,at+rowBytes),row*line);
   }
  }else{
   // read10in32 of three elements: R, G, B into the planes 2, 0, 1; method A (packing 1) fills from bit 31 down to bit
   // 2, method B from bit 29 down to bit 0.
   const shift=packing===1?22:20;let buffer=0,datum=0;
   const next=()=>{
    if(datum)datum--;else{buffer=read32(at);at+=4;datum=2;}
    buffer=((buffer<<10)|((buffer>>>shift)&0x3fffff))>>>0;
    return buffer&0x3ff;
   };
   const [g,b,r]=planes as [Uint8Array,Uint8Array,Uint8Array];
   for(let row=0;row<height;row++){
    if((row&255)===0)options.signal?.throwIfAborted();
    const base=row*linesizes[0]!;
    for(let x=0;x<width;x++){
     const o=base+2*x;
     let v=next();r[o]=v&255;r[o+1]=v>>8;
     v=next();g[o]=v&255;g[o+1]=v>>8;
     v=next();b[o]=v&255;b[o+1]=v>>8;
    }
    if(!unpadded10)datum=0;
   }
  }
  return {width,height,pixelFormat:nativeFormat,planes,linesizes,sampleAspectRatio:{...context.sampleAspectRatio},complete:true};
 }};
}

/** dpxenc.c CODEC_PIXFMTS, in its order. */
export const dpxEncoderPixelFormats:readonly string[]=Object.freeze(['gray','rgb24','rgba','abgr','gray16le','gray16be','rgb48le','rgb48be','rgba64le','rgba64be','gbrp10le','gbrp10be','gbrp12le','gbrp12be']);
/** The encoder formats this port writes (little-endian headers: none of them carries AV_PIX_FMT_FLAG_BE). */
const DPX_FORMATS:Readonly<Record<string,{readonly descriptor:number;readonly bits:number;readonly components:number}>>={
 gray:{descriptor:6,bits:8,components:1},rgb24:{descriptor:50,bits:8,components:3},rgba:{descriptor:51,bits:8,components:4},
 abgr:{descriptor:52,bits:8,components:4},gbrp10le:{descriptor:50,bits:10,components:3},
};
export const dpxEncoderStoredPixelFormats:readonly string[]=Object.freeze(Object.keys(DPX_FORMATS));
export class DpxEncodeError extends Error {}
export interface DpxEncodeOptions {
 /** AV_CODEC_FLAG_BITEXACT: leaves the creator field empty. */
 readonly bitexact:boolean;
 /** avctx->sample_aspect_ratio, written as the image source header's aspect ratio. */
 readonly sampleAspectRatio:Rational;
 /** avctx->color_trc and color_primaries (AVColorTransferCharacteristic / AVColorPrimaries codes); 2 (unspecified) by default. */
 readonly colorTransfer?:number;
 readonly colorPrimaries?:number;
 readonly signal?:AbortSignal;
}
/** The packet encode_frame allocates: the header plus the (row-aligned) payload. */
export function dpxPacketBytes(pixelFormat:string,width:number,height:number):number{
 const format=DPX_FORMATS[pixelFormat];if(!format)return Number.POSITIVE_INFINITY;
 return DPX_HEADER_SIZE+(format.bits===10?height*width*4:align4(width*format.components)*height);
}
/** encode_frame's transfer mapping: BT709, unspecified, GAMMA28, SMPTE170M and LINEAR; others warn and write 4. */
function dpxTransfer(trc:number):number{
 switch(trc){case 1:return 6;case 5:return 10;case 6:return 9;case 8:return 2;default:return 4;}
}
/** encode_frame's colorimetric mapping: BT709, unspecified, BT470BG and SMPTE170M; others warn and write 4. */
function dpxColorimetric(primaries:number):number{
 switch(primaries){case 1:return 6;case 5:return 10;case 6:return 9;default:return 4;}
}
/** encode_frame for one picture: the 1664-byte little-endian header, then rows padded to 32 bits or 10-bit words. */
export function encodeDpx(frame:VideoFrameData,options:DpxEncodeOptions):Uint8Array{
 const {width,height,pixelFormat}=frame,format=DPX_FORMATS[pixelFormat];
 if(!format)throw new DpxEncodeError(`DPX encoding from ${pixelFormat} is not implemented; implemented: ${dpxEncoderStoredPixelFormats.join(', ')}`);
 const size=dpxPacketBytes(pixelFormat,width,height),packet=new Uint8Array(size),view=new DataView(packet.buffer);
 const put32=(at:number,value:number)=>view.setUint32(at,value>>>0,true),put16=(at:number,value:number)=>view.setUint16(at,value&0xffff,true);
 // File information header.
 put32(0,0x53445058);put32(4,DPX_HEADER_SIZE);packet.set([0x56,0x31,0x2e,0x30],8);put32(20,1);put32(24,DPX_HEADER_SIZE);
 if(!options.bitexact)for(let i=0;i<dpxEncoderIdent.length;i++)packet[160+i]=dpxEncoderIdent.charCodeAt(i);
 put32(660,0xffffffff);
 // Image information header.
 put16(768,0);put16(770,1);put32(772,width);put32(776,height);packet[800]=format.descriptor;
 packet[801]=dpxTransfer(options.colorTransfer??2);packet[802]=dpxColorimetric(options.colorPrimaries??2);
 packet[803]=format.bits;put16(804,format.bits===10?1:0);put32(808,DPX_HEADER_SIZE);
 // Image source information header.
 put32(1628,Number(options.sampleAspectRatio.num));put32(1632,Number(options.sampleAspectRatio.den));
 let at=DPX_HEADER_SIZE;
 if(format.bits===8){
  // Rows of width * components bytes, zero padded to 32 bits (av_image_copy_to_buffer when already aligned).
  const rowBytes=width*format.components,padded=align4(rowBytes),source=frame.planes[0]!,stride=frame.linesizes[0]!;
  for(let row=0;row<height;row++,at+=padded){
   if((row&255)===0)options.signal?.throwIfAborted();
   packet.set(source.subarray(row*stride,row*stride+rowBytes),at);
  }
 }else{
  // encode_gbrp10: G << 12 | B << 2 | R << 22 from the little-endian samples, as a 32-bit little-endian word.
  const [g,b,r]=frame.planes as [Uint8Array,Uint8Array,Uint8Array],[gs,bs,rs]=frame.linesizes as [number,number,number];
  for(let row=0;row<height;row++){
   if((row&255)===0)options.signal?.throwIfAborted();
   for(let x=0;x<width;x++,at+=4){
    const gv=g[row*gs+2*x]!|(g[row*gs+2*x+1]!<<8),bv=b[row*bs+2*x]!|(b[row*bs+2*x+1]!<<8),rv=r[row*rs+2*x]!|(r[row*rs+2*x+1]!<<8);
    put32(at,(gv<<12)|(bv<<2)|(rv<<22));
   }
  }
 }
 put32(16,size);
 options.signal?.throwIfAborted();
 return packet;
}
