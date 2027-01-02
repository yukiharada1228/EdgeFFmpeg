// SPDX-License-Identifier: LGPL-2.1-or-later
// The Truevision Targa decoder and encoder adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8:
// libavcodec/targa.c (decode_frame, targa_decode_rle, advance_line, the horizontal flip), libavcodec/targaenc.c
// (targa_encode_frame, targa_encode_rle, targa_encode_normal, targa_encode_init and the rle option) and
// libavcodec/targa.h. targa.c: Copyright (c) 2006 Konstantin Shishkov; targaenc.c: Copyright (c) 2007 Bobby
// Bingham. See ../NOTICE-TARGA.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {ByteReader,ImageCodecDecodeError,ImageCodecUnsupportedError,allocateImagePlanes,putPaletteEntry,setDimensions} from './image-codec.js';
import type {ImageCodecContext,ImageCodecDecodeOptions,ImageCodecDecoder,ImageCodecPicture} from './image-codec.js';
import {rleEncode} from './image-rle.js';

const TGA_NODATA=0,TGA_PAL=1,TGA_RGB=2,TGA_BW=3,TGA_RLE=8;
const TGA_RIGHTTOLEFT=0x10,TGA_TOPTOBOTTOM=0x20,TGA_INTERLEAVE2=0x40,TGA_INTERLEAVE4=0x80;
const invalid=(message:string):never=>{throw new ImageCodecDecodeError('INVALIDDATA',message);};

/** targa.c decode_frame on one packet, with the codec context it updates. */
export function createTargaDecoder(options:ImageCodecDecodeOptions):ImageCodecDecoder{
 const context:ImageCodecContext={width:0,height:0,pixelFormat:null,sampleAspectRatio:{num:0n,den:1n}};
 const state={paletteWritten:new Uint8Array(256),lastPaletteWritten:new Uint8Array(256),buffersAllocated:0};
 return {context,get paletteWritten(){return state.paletteWritten;},get lastPaletteWritten(){return state.lastPaletteWritten;},get buffersAllocated(){return state.buffersAllocated;},decode(data){
  options.signal?.throwIfAborted();
  const g=new ByteReader(data);
  const idlen=g.byte(),pal=g.byte(),compr=g.byte();
  let firstColor=g.le16(),colors=g.le16(),csize=g.byte();
  g.skip(4);
  const w=g.le16(),h=g.le16(),bpp=g.byte(),flags=g.byte();
  // A file without a colormap ignores the colormap fields.
  if(!pal&&(firstColor||colors||csize))firstColor=colors=csize=0;
  if(g.left()<idlen+2*colors)invalid('Not enough data to read header');
  g.skip(idlen);
  switch(bpp){
   case 8:context.pixelFormat=(compr&~TGA_RLE)===TGA_BW?'gray':'pal8';break;
   case 15:case 16:context.pixelFormat='rgb555le';break;
   case 24:context.pixelFormat='bgr24';break;
   case 32:context.pixelFormat='bgra';break;
   default:invalid(`Bit depth ${bpp} is not supported`);
  }
  if(colors&&colors+firstColor>256)invalid(`Incorrect palette: ${colors} colors with offset ${firstColor}`);
  setDimensions(context,w,h);
  // TGA_NODATA returns the packet size without a picture.
  if((compr&~TGA_RLE)===TGA_NODATA)throw new ImageCodecUnsupportedError('A Targa picture without image data (Native consumes the packet and outputs no frame) is not implemented');
  const depth=(bpp+1)>>3,rowBytes=w*depth;
  if(!(compr&TGA_RLE)&&g.left()<rowBytes*h)invalid('Not enough data available for image');
  const pixelFormat=context.pixelFormat!;
  const {planes,linesizes}=allocateImagePlanes(pixelFormat,w,h,options.maxFrameBytes,'Targa');
  state.buffersAllocated++;
  const image=planes[0]!,palette=planes[1],written=new Uint8Array(256);
  const topToBottom=(flags&TGA_TOPTOBOTTOM)!==0,interleave=flags&TGA_INTERLEAVE2?2:flags&TGA_INTERLEAVE4?4:1;
  const row=(y:number)=>topToBottom?y:h-1-y;
  // advance_line: the next line in file order, interleaved passes included; null after the last one.
  let y=0;
  const advance=():number|null=>{
   y+=interleave;
   if(y<h)return row(y);
   y=(y+1)&(interleave-1);
   return y&&y<h?row(y):null;
  };
  const notePalette=()=>{for(let i=0;i<256;i++)if(written[i])state.paletteWritten[i]=1;};
  if(colors){
   const sampleSize=csize===32?4:csize===24?3:csize===16||csize===15?2:0;
   if(!sampleSize)invalid(`Palette entry size ${csize} bits is not supported`);
   const size=colors*sampleSize;
   if(pixelFormat!=='pal8')g.skip(size);
   else{
    if(g.left()<size)invalid('Not enough data to read palette');
    for(let t=0;t<colors;t++){
     let argb:number;
     if(sampleSize===4)argb=g.le32();
     else if(sampleSize===3)argb=(0xff000000+g.le24())>>>0;
     else{
      let v=g.le16();
      v=((v&0x7c00)<<9)|((v&0x03e0)<<6)|((v&0x001f)<<3);
      // Left bit replication.
      v|=(v&0xe0e0e0)>>>5;
      argb=(0xff000000|v)>>>0;
     }
     putPaletteEntry(palette!,firstColor+t,argb);written[firstColor+t]=1;
    }
   }
  }
  let complete=true,stackRepeat=false;
  try{
   if(compr&TGA_RLE){
    // targa_decode_rle.
    let x=0,count=0,line:number|null=row(0),at=line*linesizes[0]!;
    while(line!==null){
     if(g.left()<=0)invalid('Ran ouf of data before end-of-image');
     let type=g.byte();count=(type&0x7f)+1;type&=0x80;
     if(!type){
      do{
       const n=Math.min(count,w-x),copied=g.buffer(image,at,n*depth);
       if(copied<n*depth)complete=false;
       count-=n;at+=n*depth;x+=n;
       if(x===w){x=0;line=advance();if(line!==null)at=line*linesizes[0]!;}
      }while(line!==null&&count>0);
     }else{
      const tmp=new Uint8Array(4);
      // Fewer bytes than a pixel leave stack bytes in tmp; that matters only when the picture is output.
      if(g.buffer(tmp,0,depth)<depth)stackRepeat=true;
      do{
       let n=Math.min(count,w-x);count-=n;x+=n;
       do{image.set(tmp.subarray(0,depth),at);at+=depth;}while(--n>0);
       if(x===w){x=0;line=advance();if(line!==null)at=line*linesizes[0]!;}
      }while(line!==null&&count>0);
     }
     if((at&0xffff)===0)options.signal?.throwIfAborted();
    }
    if(count)invalid('Packet went out of bounds');
   }else{
    if(g.left()<rowBytes*h)invalid('Not enough data available for image');
    let line:number|null=row(0);
    do{g.buffer(image,line*linesizes[0]!,rowBytes);line=advance();}while(line!==null);
   }
  }catch(error){notePalette();throw error;}
  notePalette();
  if(stackRepeat)throw new ImageCodecUnsupportedError('A truncated Targa RLE repeat (Native repeats uninitialised stack bytes) is not implemented');
  state.lastPaletteWritten=written;
  if(flags&TGA_RIGHTTOLEFT){
   // Horizontal flip for 32, 24, 16 and 8 bits per pixel (15 is left as stored).
   const size=bpp===32?4:bpp===24?3:bpp===16?2:bpp===8?1:0;
   if(size)for(let r=0;r<h;r++){
    const base=r*linesizes[0]!;
    for(let x=0;x<w>>1;x++){
     const a=base+x*size,b=base+(w-x-1)*size;
     for(let i=0;i<size;i++){const t=image[a+i]!;image[a+i]=image[b+i]!;image[b+i]=t;}
    }
   }
  }
  const picture:ImageCodecPicture={width:w,height:h,pixelFormat,planes,linesizes,sampleAspectRatio:{...context.sampleAspectRatio},complete};
  return picture;
 }};
}

/** targaenc.c CODEC_PIXFMTS, in its order. */
export const targaEncoderPixelFormats:readonly string[]=Object.freeze(['bgr24','bgra','rgb555le','gray','pal8']);
export class TargaEncodeError extends Error {constructor(message:string,readonly status:'EINVAL'|'INVALIDDATA'='EINVAL'){super(message);}}
export interface TargaEncodeOptions {readonly rle:boolean;readonly signal?:AbortSignal}
/** targa_encode_init: dimensions above 0xffff fail with EINVAL. */
export function checkTargaEncoderSize(width:number,height:number):void{
 if(width>0xffff||height>0xffff)throw new TargaEncodeError('image dimensions too large');
}
/** The packet targa_encode_frame allocates: av_image_get_buffer_size(align 1) + 45 + 32 * 32. */
export function targaPacketBytes(pixelFormat:string,width:number,height:number):number{
 const bytes:Record<string,number>={bgr24:3*width*height,bgra:4*width*height,rgb555le:2*width*height,gray:width*height,pal8:width*height+1024};
 const picture=bytes[pixelFormat];
 return picture===undefined?Number.POSITIVE_INFINITY:picture+45+1024;
}
/** targa_encode_frame for one picture (bgr24, bgra, rgb555le, gray or pal8 with its 256-entry palette plane). */
export function encodeTarga(frame:VideoFrameData,options:TargaEncodeOptions):Uint8Array{
 const {width,height,pixelFormat}=frame;
 checkTargaEncoderSize(width,height);
 const picsize=targaPacketBytes(pixelFormat,width,height)-45-1024;
 if(!Number.isFinite(picsize))throw new TargaEncodeError(`Pixel format '${pixelFormat}' not supported.`);
 const packet=new Uint8Array(picsize+45+1024);
 packet[12]=width&255;packet[13]=width>>8;packet[14]=height&255;packet[15]=height>>8;
 // Image descriptor: origin always top-left, bits 0-3 the alpha depth.
 packet[17]=0x20|(pixelFormat==='bgra'?8:0);
 let out=18;
 const source=frame.planes[0]!,stride=frame.linesizes[0]!;
 switch(pixelFormat){
  case 'pal8':{
   const palette=frame.planes[1]!;
   // A 32-bit palette only when some entry is not opaque.
   let palBpp=24;for(let i=0;i<256;i++)if(palette[4*i+3]!==0xff){palBpp=32;break;}
   packet[1]=1;packet[2]=TGA_PAL;packet[6]=1;packet[7]=palBpp;packet[16]=8;
   for(let i=0;i<256;i++){
    if(palBpp===32)packet.set(palette.subarray(4*i,4*i+4),18+4*i);
    else packet.set(palette.subarray(4*i,4*i+3),18+3*i);
   }
   out+=32*palBpp;
   break;
  }
  case 'gray':packet[2]=TGA_BW;packet[16]=8;break;
  case 'rgb555le':packet[2]=TGA_RGB;packet[16]=16;break;
  case 'bgr24':packet[2]=TGA_RGB;packet[16]=24;break;
  case 'bgra':packet[2]=TGA_RGB;packet[16]=32;break;
  default:throw new TargaEncodeError(`Pixel format '${pixelFormat}' not supported.`);
 }
 const bpp=packet[16]!>>3;
 let datasize=-1;
 if(options.rle){
  // targa_encode_rle: every row through ff_rle_encode(..., 0x7f, 0, -1, 0) within picsize bytes.
  let at=out,size=picsize;
  for(let y=0;y<height;y++){
   if((y&255)===0)options.signal?.throwIfAborted();
   const written=rleEncode(packet,at,size,source,y*stride,bpp,width,0x7f,0,-1,0);
   if(written===-1){at=-1;break;}
   at+=written;size-=written;
  }
  if(at>=0)datasize=at-out;
 }
 if(datasize>=0)packet[2]|=TGA_RLE;
 else{
  // targa_encode_normal: the rows as they are.
  const n=bpp*width;
  for(let y=0;y<height;y++)packet.set(source.subarray(y*stride,y*stride+n),out+y*n);
  datasize=n*height;
 }
 out+=datasize;
 packet.set(new TextEncoder().encode('\0\0\0\0\0\0\0\0TRUEVISION-XFILE.\0'),out);
 options.signal?.throwIfAborted();
 return packet.subarray(0,out+26);
}
