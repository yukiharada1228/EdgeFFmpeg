// SPDX-License-Identifier: LGPL-2.1-or-later
// The Sun Rasterfile decoder and encoder adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8:
// libavcodec/sunrast.c (sunrast_decode_frame), libavcodec/sunrastenc.c (sunrast_encode_init, sunrast_encode_frame,
// sunrast_image_write_header/image and the rle option) and libavcodec/sunrast.h. sunrast.c: Copyright (c) 2007,
// 2008 Ivo van Poorten; sunrastenc.c: Copyright (c) 2012 Aneesh Dogra (lionaneesh) <lionaneesh@gmail.com>.
// See ../NOTICE-SUNRAST.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {ImageCodecDecodeError,ImageCodecUnsupportedError,allocateImagePlanes,putPaletteEntry,setDimensions} from './image-codec.js';
import type {ImageCodecContext,ImageCodecDecodeOptions,ImageCodecDecoder} from './image-codec.js';

const RAS_MAGIC=0x59a66a95,RMT_NONE=0,RMT_EQUAL_RGB=1,RMT_RAW=2,RT_STANDARD=1,RT_BYTE_ENCODED=2,RT_FORMAT_RGB=3,RT_FORMAT_TIFF=4,RT_FORMAT_IFF=5,RT_EXPERIMENTAL=0xffff,RLE_TRIGGER=0x80;
const invalid=(message:string):never=>{throw new ImageCodecDecodeError('INVALIDDATA',message);};
const patchWelcome=(message:string):never=>{throw new ImageCodecDecodeError('PATCHWELCOME',message);};
const rb32=(data:Uint8Array,at:number)=>((data[at]!<<24)|(data[at+1]!<<16)|(data[at+2]!<<8)|data[at+3]!)>>>0;

/** sunrast.c sunrast_decode_frame on one packet, with the codec context it updates. */
export function createSunrastDecoder(options:ImageCodecDecodeOptions):ImageCodecDecoder{
 const context:ImageCodecContext={width:0,height:0,pixelFormat:null,sampleAspectRatio:{num:0n,den:1n}};
 const state={paletteWritten:new Uint8Array(256),lastPaletteWritten:new Uint8Array(256),buffersAllocated:0};
 return {context,get paletteWritten(){return state.paletteWritten;},get lastPaletteWritten(){return state.lastPaletteWritten;},get buffersAllocated(){return state.buffersAllocated;},decode(data){
  options.signal?.throwIfAborted();
  if(data.length<32)invalid('Packet too small');
  if(rb32(data,0)!==RAS_MAGIC)invalid('this is not sunras encoded data');
  const w=rb32(data,4),h=rb32(data,8),depth=rb32(data,12),type=rb32(data,20),maptype=rb32(data,24),maplength=rb32(data,28);
  // Bytes past the packet read as the zeroed AV_INPUT_BUFFER_PADDING_SIZE tail.
  const at=(index:number)=>index<data.length?data[index]!:0;
  let buf=32;
  if(type===RT_EXPERIMENTAL)patchWelcome('TIFF/IFF/EXPERIMENTAL (compression) type');
  if(type>RT_FORMAT_IFF)invalid('invalid (compression) type');
  if(maptype===RMT_RAW)patchWelcome('Unknown colormap type');
  if(maptype>RMT_RAW)invalid('invalid colormap type');
  if(type===RT_FORMAT_TIFF||type===RT_FORMAT_IFF)patchWelcome('unsupported (compression) type');
  if(maplength>768)invalid('invalid colormap length');
  switch(depth){
   case 1:context.pixelFormat=maplength?'pal8':'monow';break;
   case 4:context.pixelFormat=maplength?'pal8':null;break;
   case 8:context.pixelFormat=maplength?'pal8':'gray';break;
   case 24:context.pixelFormat=type===RT_FORMAT_RGB?'rgb24':'bgr24';break;
   case 32:context.pixelFormat=type===RT_FORMAT_RGB?'0rgb':'0bgr';break;
   default:invalid('invalid depth');
  }
  // ff_set_dimensions takes int: dimensions of 2^31 and above are negative and fail.
  setDimensions(context,w|0,h|0);
  // Scanlines are aligned on 16-bit boundaries.
  const len=(depth*w+7)>>>3,alen=len+(len&1);
  if(data.length-buf<maplength+Math.floor(len*h*3/256))invalid('Not enough data');
  // ff_get_buffer without a pixel format (4 bits per pixel and no colormap): "image parameters invalid".
  if(context.pixelFormat===null)throw new ImageCodecDecodeError('EINVAL','video_get_buffer: image parameters invalid');
  const pixelFormat=context.pixelFormat;
  const {planes,linesizes}=allocateImagePlanes(pixelFormat,w,h,options.maxFrameBytes,'Sun Raster');
  state.buffersAllocated++;
  const written=new Uint8Array(256);
  if(depth>8&&maplength){
   // A useless colormap: skipped.
  }else if(maplength){
   const entries=Math.floor(maplength/3);
   if(maplength%3){invalid('invalid colormap length');}
   for(let x=0;x<entries;x++){putPaletteEntry(planes[1]!,x,(0xff000000+(data[buf+x]!<<16)+(data[buf+entries+x]!<<8)+data[buf+2*entries+x]!)>>>0);written[x]=1;state.paletteWritten[x]=1;}
  }
  buf+=maplength;
  // 1 and 4 bits per pixel with a colormap go through a temporary (uninitialised) bitmap first.
  const packed=maplength>0&&depth<8,stride=packed?((w+15)>>>3)*depth:linesizes[0]!;
  const target=packed?new Uint8Array(stride*h):planes[0]!;
  let rows=0,complete:boolean;
  if(type===RT_BYTE_ENCODED){
   let x=0;
   while(rows<h&&buf<data.length){
    let run=1,value=at(buf++);
    if(value===RLE_TRIGGER){run=at(buf++)+1;if(run!==1)value=at(buf++);}
    while(run--){
     if(x<len)target[rows*stride+x]=value;
     if(++x>=alen){x=0;rows++;if(rows===h)break;}
    }
    if((buf&0xffff)===0)options.signal?.throwIfAborted();
   }
   complete=rows===h;
  }else{
   for(;rows<h;rows++){
    if(data.length-buf<alen)break;
    target.set(data.subarray(buf,buf+len),rows*stride);buf+=alen;
   }
   complete=rows===h;
  }
  if(packed&&!complete)throw new ImageCodecUnsupportedError('A truncated Sun Raster bitmap with 1 or 4 bits per pixel and a colormap (Native expands uninitialised temporary memory) is not implemented');
  if(pixelFormat==='pal8'&&depth<8){
   const image=planes[0]!,line=linesizes[0]!,bytes=((w+7)>>>3)*depth;
   for(let y=0;y<h;y++)for(let x=0;x<bytes;x++){
    const v=target[y*stride+x]!;
    if(depth===1){for(let bit=0;bit<8;bit++){const p=8*x+bit;if(p<w)image[y*line+p]=(v>>(7-bit))&1;}}
    else{if(2*x<w)image[y*line+2*x]=v>>4;if(2*x+1<w)image[y*line+2*x+1]=v&15;}
   }
  }
  state.lastPaletteWritten=written;
  return {width:w,height:h,pixelFormat,planes,linesizes,sampleAspectRatio:{...context.sampleAspectRatio},complete};
 }};
}

/** sunrastenc.c CODEC_PIXFMTS, in its order. */
export const sunrastEncoderPixelFormats:readonly string[]=Object.freeze(['bgr24','pal8','gray','monow']);
export class SunrastEncodeError extends Error {}
export interface SunrastEncodeOptions {readonly rle:boolean;readonly signal?:AbortSignal}
const SUNRAST_DEPTH:Readonly<Record<string,number>>={monow:1,pal8:8,gray:8,bgr24:24};
/** The packet sunrast_encode_frame allocates (s->size): 32 + maplength + length * type. */
export function sunrastPacketBytes(pixelFormat:string,width:number,height:number,rle:boolean):number{
 const depth=SUNRAST_DEPTH[pixelFormat];if(depth===undefined)return Number.POSITIVE_INFINITY;
 const length=height*(((width*depth+15)&~15)>>3);
 return 32+(pixelFormat==='pal8'?768:0)+length*(rle?RT_BYTE_ENCODED:RT_STANDARD);
}
/** sunrast_encode_frame for one picture (bgr24, pal8 with its palette plane, gray or monow). */
export function encodeSunrast(frame:VideoFrameData,options:SunrastEncodeOptions):Uint8Array{
 const {width,height,pixelFormat}=frame,depth=SUNRAST_DEPTH[pixelFormat];
 if(depth===undefined)throw new SunrastEncodeError(`Pixel format '${pixelFormat}' not supported.`);
 const type=options.rle?RT_BYTE_ENCODED:RT_STANDARD,maplength=pixelFormat==='pal8'?768:0;
 const size=sunrastPacketBytes(pixelFormat,width,height,options.rle),packet=new Uint8Array(size),view=new DataView(packet.buffer);
 const standardLength=height*(((width*depth+15)&~15)>>3);
 [RAS_MAGIC,width,height,depth,standardLength,type,maplength?RMT_EQUAL_RGB:RMT_NONE,maplength].forEach((value,index)=>view.setUint32(4*index,value>>>0));
 let p=32;
 if(maplength){
  const palette=frame.planes[1]!;
  for(let x=0;x<256;x++){packet[p+x]=palette[4*x+2]!;packet[p+256+x]=palette[4*x+1]!;packet[p+512+x]=palette[4*x]!;}
  p+=768;
 }
 const len=(depth*width+7)>>3,alen=len+(len&1),pixels=frame.planes[0]!,linesize=frame.linesizes[0]!;
 if(type===RT_BYTE_ENCODED){
  let x=0,y=0,row=0;
  const value=()=>y>=height?0:x>=len?pixels[row+len-1]!:pixels[row+x]!;
  const step=()=>{x++;if(x>=alen){x=0;row+=linesize;y++;}};
  let value2=value();
  while(y<height){
   let run=1;const current=value2;
   step();value2=value();
   while(value2===current&&run<256&&y<height){step();run++;value2=value();}
   if(run>2||current===RLE_TRIGGER){packet[p++]=RLE_TRIGGER;packet[p++]=run-1;if(run>1)packet[p++]=current;}
   else if(run===1)packet[p++]=current;
   else{packet[p++]=current;packet[p++]=current;}
   if((p&0xffff)===0)options.signal?.throwIfAborted();
  }
  // The data length in the header is the encoded size.
  view.setUint32(16,p-32-maplength);
 }else{
  for(let r=0;r<height;r++){
   packet.set(pixels.subarray(r*linesize,r*linesize+len),p);p+=len;
   if(len<alen)packet[p++]=0;
  }
 }
 options.signal?.throwIfAborted();
 return packet.subarray(0,p);
}
