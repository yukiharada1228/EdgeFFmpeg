// SPDX-License-Identifier: LGPL-2.1-or-later
// The SGI image decoder and encoder adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8:
// libavcodec/sgidec.c (decode_frame, read_rle_sgi, expand_rle_row8/16, read_uncompressed_sgi), libavcodec/sgienc.c
// (encode_init, encode_frame, sgi_rle_encode and the rle option), libavcodec/sgi.h and libavcodec/rle.c
// (ff_rle_count_pixels). sgidec.c and sgienc.c: Todd Kirby <doubleshot@pacbell.net>; rle.c: Copyright (c) 2007 Bobby
// Bingham. See ../NOTICE-SGI.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {ByteReader,ImageCodecDecodeError,allocateImagePlanes,setDimensions} from './image-codec.js';
import type {ImageCodecContext,ImageCodecDecodeOptions,ImageCodecDecoder} from './image-codec.js';
import {rleCountPixels} from './image-rle.js';

const SGI_MAGIC=474,SGI_HEADER_SIZE=512,SGI_GRAYSCALE=1,SGI_RGB=3,SGI_RGBA=4;
const invalid=(message:string):never=>{throw new ImageCodecDecodeError('INVALIDDATA',message);};

/** sgidec.c decode_frame on one packet, with the codec context it updates. */
export function createSgiDecoder(options:ImageCodecDecodeOptions):ImageCodecDecoder{
 const context:ImageCodecContext={width:0,height:0,pixelFormat:null,sampleAspectRatio:{num:0n,den:1n}};
 const state={paletteWritten:new Uint8Array(256),buffersAllocated:0};
 return {context,get paletteWritten(){return state.paletteWritten;},lastPaletteWritten:new Uint8Array(256),get buffersAllocated(){return state.buffersAllocated;},decode(data){
  options.signal?.throwIfAborted();
  const g=new ByteReader(data);
  if(g.left()<SGI_HEADER_SIZE)invalid(`buf_size too small (${data.length})`);
  if(g.be16()!==SGI_MAGIC)invalid('bad magic number');
  const rle=g.byte(),bytesPerChannel=g.byte(),dimension=g.be16(),width=g.be16(),height=g.be16(),components=g.be16();
  if(bytesPerChannel!==1&&bytesPerChannel!==2)invalid('wrong channel number');
  if(dimension!==2&&dimension!==3)invalid('wrong dimension number');
  const wide=bytesPerChannel===2;
  if(components===SGI_GRAYSCALE)context.pixelFormat=wide?'gray16be':'gray';
  else if(components===SGI_RGB)context.pixelFormat=wide?'gbrp16be':'gbrp';
  else if(components===SGI_RGBA)context.pixelFormat=wide?'gbrap16be':'gbrap';
  else invalid('wrong picture format');
  setDimensions(context,width,height);
  const pixelFormat=context.pixelFormat!;
  const {planes,linesizes}=allocateImagePlanes(pixelFormat,width,height,options.maxFrameBytes,'SGI');
  state.buffersAllocated++;
  // Channel z of the file: grey to plane 0; R, G, B, A to the G, B, R, A planes 2, 0, 1, 3.
  const planeOf=components===SGI_GRAYSCALE?[0]:components===SGI_RGB?[2,0,1]:[2,0,1,3];
  const rowBytes=width*bytesPerChannel;
  g.seek(SGI_HEADER_SIZE);
  if(rle){
   // read_rle_sgi: the offset table from the header end, one row per entry from the bottom row up.
   const len=height*components*4;
   if(len*2>g.left())invalid('Invalid RLE table');
   const table=new ByteReader(data,0,data.length);table.seek(g.tell());
   for(let z=0;z<components;z++){
    const plane=planes[planeOf[z]!]!,stride=linesizes[planeOf[z]!]!;
    for(let row=height-1;row>=0;row--){
     if((row&255)===0)options.signal?.throwIfAborted();
     // start_offset is unsigned, bytestream2_seek takes an int: offsets of 2^31 and above clamp to 0.
     g.seek(table.be32()|0);
     const at=row*stride;let out=0;
     // expand_rle_row8/16: the elements written, which must be the width.
     for(;;){
      if(out>=width)break;
      let count:number;
      if(!wide){
       if(g.left()<1)invalid('Invalid RLE row');
       const pixel=g.byte();count=pixel&0x7f;
       if(!count)break;
       if(width-out<count)invalid('Invalid pixel count.');
       if(pixel&0x80)while(count--)plane[at+out++]=g.byte();
       else{const value=g.byte();while(count--)plane[at+out++]=value;}
      }else{
       if(g.left()<2)invalid('Invalid RLE row');
       const pixel=g.be16();count=pixel&0x7f;
       if(!count)break;
       if(width-out<count)invalid('Invalid pixel count.');
       // bytestream2_get_ne16 stored with AV_WN16A: the two bytes as they are (zero past the end).
       const read=()=>{if(g.left()<2){g.seek(data.length);return [0,0] as const;}return [g.byte(),g.byte()] as const;};
       if(pixel&0x80)while(count--){const [a,b]=read();plane[at+2*out]=a;plane[at+2*out+1]=b;out++;}
       else{const [a,b]=read();while(count--){plane[at+2*out]=a;plane[at+2*out+1]=b;out++;}}
      }
     }
     if(out!==width)invalid('Invalid RLE row length');
    }
   }
  }else{
   // read_uncompressed_sgi.
   if(rowBytes*height*components>g.left())invalid('Not enough data for an uncompressed image');
   for(let z=0;z<components;z++){
    const plane=planes[planeOf[z]!]!,stride=linesizes[planeOf[z]!]!;
    for(let row=height-1;row>=0;row--)g.buffer(plane,row*stride,rowBytes);
   }
  }
  return {width,height,pixelFormat,planes,linesizes,sampleAspectRatio:{...context.sampleAspectRatio},complete:true};
 }};
}

/** sgienc.c CODEC_PIXFMTS, in its order. */
export const sgiEncoderPixelFormats:readonly string[]=Object.freeze(['rgb24','rgba','rgb48le','rgb48be','rgba64le','rgba64be','gray16le','gray16be','gray']);
export class SgiEncodeError extends Error {}
export interface SgiEncodeOptions {readonly rle:boolean;readonly signal?:AbortSignal}
/** encode_init: dimensions above 65535 fail with AVERROR_INVALIDDATA. */
export function checkSgiEncoderSize(width:number,height:number):void{
 if(width>65535||height>65535)throw new SgiEncodeError(`Unsupported resolution ${width}x${height}. SGI does not support resolutions above 65535x65535`);
}
const SGI_FORMATS:Readonly<Record<string,{readonly bytes:number;readonly depth:number;readonly little:boolean}>>={
 gray:{bytes:1,depth:1,little:false},rgb24:{bytes:1,depth:3,little:false},rgba:{bytes:1,depth:4,little:false},
 gray16le:{bytes:2,depth:1,little:true},gray16be:{bytes:2,depth:1,little:false},rgb48le:{bytes:2,depth:3,little:true},
 rgb48be:{bytes:2,depth:3,little:false},rgba64le:{bytes:2,depth:4,little:true},rgba64be:{bytes:2,depth:4,little:false},
};
/** The packet encode_frame allocates: bytes_per_channel * (512 + the raw or worst-case RLE payload). */
export function sgiPacketBytes(pixelFormat:string,width:number,height:number,rle:boolean):number{
 const format=SGI_FORMATS[pixelFormat];if(!format)return Number.POSITIVE_INFINITY;
 const tablesize=format.depth*height*4;
 return format.bytes*(SGI_HEADER_SIZE+(rle?tablesize*2+format.depth*height*(2*width+1):format.depth*height*width));
}
/** encode_frame for one packed picture: every channel as its own bottom-up plane, verbatim or RLE with offset tables. */
export function encodeSgi(frame:VideoFrameData,options:SgiEncodeOptions):Uint8Array{
 const {width,height,pixelFormat}=frame,format=SGI_FORMATS[pixelFormat];
 checkSgiEncoderSize(width,height);
 if(!format)throw new SgiEncodeError(`Pixel format '${pixelFormat}' not supported.`);
 const {bytes,depth,little}=format,size=sgiPacketBytes(pixelFormat,width,height,options.rle);
 const packet=new Uint8Array(size),view=new DataView(packet.buffer);
 view.setUint16(0,SGI_MAGIC);packet[2]=options.rle?1:0;packet[3]=bytes;
 view.setUint16(4,depth===1?2:3);view.setUint16(6,width);view.setUint16(8,height);view.setUint16(10,depth);
 view.setUint32(12,0);view.setUint32(16,bytes===2?0xffff:0xff);
 const source=frame.planes[0]!,stride=frame.linesizes[0]!;
 let at=SGI_HEADER_SIZE;
 // The big-endian sample bytes of channel z of pixel x in row y.
 const sample=(y:number,x:number,z:number,target:Uint8Array,offset:number)=>{
  const base=y*stride+(x*depth+z)*bytes;
  if(bytes===1)target[offset]=source[base]!;
  else if(little){target[offset]=source[base+1]!;target[offset+1]=source[base]!;}
  else{target[offset]=source[base]!;target[offset+1]=source[base+1]!;}
 };
 if(options.rle){
  const tablesize=depth*height*4,offsets=at,lengths=at+tablesize;at+=2*tablesize;
  const line=new Uint8Array(width*bytes);let entry=0;
  const put=(value:number)=>{if(bytes===1)packet[at++]=value&255;else{packet[at++]=(value>>8)&255;packet[at++]=value&255;}};
  for(let z=0;z<depth;z++)for(let y=height-1;y>=0;y--,entry++){
   if((y&255)===0)options.signal?.throwIfAborted();
   view.setUint32(offsets+4*entry,at);
   for(let x=0;x<width;x++)sample(y,x,z,line,x*bytes);
   // sgi_rle_encode.
   const start=at;let count:number;
   for(let x=0,ptr=0;x<width;x+=count,ptr+=count*bytes){
    count=rleCountPixels(line,ptr,width-x,bytes,true);
    const value=(i:number)=>bytes===1?line[ptr+i]!:(line[ptr+2*i]!<<8)|line[ptr+2*i+1]!;
    if(count>1){
     if(size-at<bytes*2)throw new SgiEncodeError('SGI RLE row exceeds the packet');
     put(count);put(value(0));
    }else{
     count=rleCountPixels(line,ptr,width-x,bytes,false);
     if(size-at<bytes*(count+1))throw new SgiEncodeError('SGI RLE row exceeds the packet');
     put(count+0x80);for(let i=0;i<count;i++)put(value(i));
    }
   }
   const length=at-start;
   if(length<1)throw new SgiEncodeError('Empty SGI RLE row');
   view.setUint32(lengths+4*entry,length);
  }
 }else{
  for(let z=0;z<depth;z++)for(let y=height-1;y>=0;y--){
   if((y&255)===0)options.signal?.throwIfAborted();
   for(let x=0;x<width;x++,at+=bytes)sample(y,x,z,packet,at);
  }
 }
 options.signal?.throwIfAborted();
 return packet.subarray(0,at);
}
