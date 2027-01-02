// SPDX-License-Identifier: LGPL-2.1-or-later
// The PC Paintbrush PCX decoder and encoder adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8:
// libavcodec/pcx.c (pcx_decode_frame, pcx_rle_decode, pcx_palette), libavcodec/pcxenc.c (pcx_encode_frame,
// pcx_rle_encode) and libavutil/imgutils.c (avpriv_set_systematic_pal2). pcx.c: Copyright (c) 2007, 2008 Ivo van
// Poorten; pcxenc.c: Copyright (c) 2009 Daniel Verkamp. See ../NOTICE-PCX.
import type {Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {ByteReader,ImageCodecDecodeError,ImageCodecUnsupportedError,allocateImagePlanes,putPaletteEntry,setDimensions} from './image-codec.js';
import type {ImageCodecContext,ImageCodecDecodeOptions,ImageCodecDecoder} from './image-codec.js';

const PCX_HEADER_SIZE=128;
const invalid=(message:string):never=>{throw new ImageCodecDecodeError('INVALIDDATA',message);};
const uninitialised=():never=>{throw new ImageCodecUnsupportedError('A PCX scanline that reads bytes no row has decoded yet (Native reads its uninitialised scanline buffer) is not implemented');};

/** pcx.c pcx_decode_frame on one packet, with the codec context it updates. */
export function createPcxDecoder(options:ImageCodecDecodeOptions):ImageCodecDecoder{
 const context:ImageCodecContext={width:0,height:0,pixelFormat:null,sampleAspectRatio:{num:0n,den:1n}};
 const state={paletteWritten:new Uint8Array(256),lastPaletteWritten:new Uint8Array(256),buffersAllocated:0};
 return {context,get paletteWritten(){return state.paletteWritten;},get lastPaletteWritten(){return state.lastPaletteWritten;},get buffersAllocated(){return state.buffersAllocated;},decode(data){
  options.signal?.throwIfAborted();
  if(data.length<PCX_HEADER_SIZE)invalid('Packet too small');
  const g=new ByteReader(data);
  if(g.byte()!==0x0a||g.byte()>5)invalid('this is not PCX encoded data');
  const compressed=g.byte(),bitsPerPixel=g.byte(),xmin=g.le16(),ymin=g.le16(),xmax=g.le16(),ymax=g.le16();
  // The DPI fields become the sample aspect ratio as they are, before any check.
  context.sampleAspectRatio={num:BigInt(g.le16()),den:BigInt(g.le16())};
  if(xmax<xmin||ymax<ymin)invalid('invalid image dimensions');
  const w=xmax-xmin+1,h=ymax-ymin+1;
  g.skip(49);
  const nplanes=g.byte(),bytesPerLine=g.le16(),bytesPerScanline=nplanes*bytesPerLine;
  // Unsigned 32-bit arithmetic, as in C.
  const needed=Math.floor(((((w*bitsPerPixel*nplanes)%4294967296)+7)%4294967296)/8);
  if(bytesPerScanline<needed||!compressed&&bytesPerScanline>Math.floor(g.left()/h))invalid('PCX data is corrupted');
  switch((nplanes<<8)+bitsPerPixel){
   case 0x0308:context.pixelFormat='rgb24';break;
   case 0x0108:case 0x0104:case 0x0102:case 0x0101:case 0x0401:case 0x0301:case 0x0201:context.pixelFormat='pal8';break;
   default:invalid('invalid PCX file');
  }
  g.skip(60);
  setDimensions(context,w,h);
  const pixelFormat=context.pixelFormat!;
  const {planes,linesizes}=allocateImagePlanes(pixelFormat,w,h,options.maxFrameBytes,'PCX');
  state.buffersAllocated++;
  const image=planes[0]!,stride=linesizes[0]!;
  // av_malloc'd scanline reused for every row: bytes no row has written yet are uninitialised.
  const scanline=new Uint8Array(bytesPerScanline);let defined=0,undefinedRead=false;
  // A read of an undefined byte only matters when the picture is output (a later failing row discards it).
  const read=(index:number)=>{if(index>=defined)undefinedRead=true;return scanline[index]!;};
  // pcx_rle_decode.
  const decodeRow=()=>{
   if(g.left()<1)invalid('Truncated PCX scanline');
   let i=0;
   if(compressed){
    while(i<bytesPerScanline&&g.left()>0){
     let run=1,value=g.byte();
     if(value>=0xc0&&g.left()>0){run=value&0x3f;value=g.byte();}
     while(i<bytesPerScanline&&run--)scanline[i++]=value;
    }
   }else i=g.buffer(scanline,0,bytesPerScanline);
   defined=Math.max(defined,i);
  };
  if(nplanes===3&&bitsPerPixel===8){
   for(let y=0;y<h;y++){
    if((y&255)===0)options.signal?.throwIfAborted();
    decodeRow();
    for(let x=0;x<w;x++){image[y*stride+3*x]=read(x);image[y*stride+3*x+1]=read(x+bytesPerLine);image[y*stride+3*x+2]=read(x+2*bytesPerLine);}
   }
  }else if(nplanes===1&&bitsPerPixel===8){
   const palstart=data.length-769;
   // "File is too short" and a missing palette marker return the packet size without a picture.
   if(data.length<769)throw new ImageCodecUnsupportedError('A PCX file too short for its 256-colour palette (Native consumes the packet and outputs no frame) is not implemented');
   for(let y=0;y<h;y++){
    if((y&255)===0)options.signal?.throwIfAborted();
    decodeRow();
    for(let x=0;x<w;x++)image[y*stride+x]=read(x);
   }
   if(g.tell()!==palstart)g.seek(palstart);
   if(g.byte()!==12)throw new ImageCodecUnsupportedError('A PCX file without the palette marker after its image data (Native consumes the packet and outputs no frame) is not implemented');
  }else if(nplanes===1){
   // Packed 1, 2 or 4 bits per pixel through get_bits.
   for(let y=0;y<h;y++){
    if((y&255)===0)options.signal?.throwIfAborted();
    decodeRow();
    for(let x=0;x<w;x++){
     const bit=x*bitsPerPixel,byte=read(bit>>3);
     image[y*stride+x]=(byte>>(8-bitsPerPixel-(bit&7)))&((1<<bitsPerPixel)-1);
    }
   }
  }else{
   // Planar, 4, 8 or 16 colours.
   for(let y=0;y<h;y++){
    if((y&255)===0)options.signal?.throwIfAborted();
    decodeRow();
    for(let x=0;x<w;x++){
     const m=0x80>>(x&7);let v=0;
     for(let i=nplanes-1;i>=0;i--){v<<=1;v+=(read(i*bytesPerLine+(x>>3))&m)?1:0;}
     image[y*stride+x]=v;
    }
   }
  }
  if(undefinedRead)uninitialised();
  const written=new Uint8Array(256);
  // pcx_palette: min(pallen, left / 3) entries, the rest of the 256 zeroed.
  const palette=(count:number)=>{
   const entries=Math.min(count,Math.floor(g.left()/3));
   for(let i=0;i<entries;i++)putPaletteEntry(planes[1]!,i,(0xff000000|g.be24())>>>0);
   for(let i=entries;i<256;i++)putPaletteEntry(planes[1]!,i,0);
   written.fill(1);
  };
  if(nplanes===1&&bitsPerPixel===8)palette(256);
  else if(bitsPerPixel*nplanes===1){putPaletteEntry(planes[1]!,0,0xff000000);putPaletteEntry(planes[1]!,1,0xffffffff);written[0]=written[1]=1;}
  else if(bitsPerPixel<8){g.seek(16);palette(16);}
  for(let i=0;i<256;i++)if(written[i])state.paletteWritten[i]=1;
  state.lastPaletteWritten=written;
  return {width:w,height:h,pixelFormat,planes,linesizes,sampleAspectRatio:{...context.sampleAspectRatio},complete:true};
 }};
}

/** pcxenc.c CODEC_PIXFMTS, in its order. */
export const pcxEncoderPixelFormats:readonly string[]=Object.freeze(['rgb24','rgb8','bgr8','rgb4_byte','bgr4_byte','gray','pal8','monob']);
export class PcxEncodeError extends Error {}
export interface PcxEncodeOptions {
 /** avctx->sample_aspect_ratio, written as the DPI fields (reduced to 16 bits when larger). */
 readonly sampleAspectRatio:Rational;
 readonly signal?:AbortSignal;
}
/** avpriv_set_systematic_pal2 entry i of rgb8, bgr8, rgb4_byte, bgr4_byte or gray (unsigned 32-bit arithmetic). */
export function systematicPaletteEntry(pixelFormat:string,i:number):number{
 let r:number,g:number,b:number;
 switch(pixelFormat){
  case 'rgb8':r=(i>>5)*36;g=((i>>2)&7)*36;b=(i&3)*85;break;
  case 'bgr8':b=(i>>6)*85;g=((i>>3)&7)*36;r=(i&7)*36;break;
  case 'rgb4_byte':r=(i>>3)*255;g=((i>>1)&3)*85;b=(i&1)*255;break;
  case 'bgr4_byte':b=(i>>3)*255;g=((i>>1)&3)*85;r=(i&1)*255;break;
  case 'gray':r=b=g=i;break;
  default:throw new PcxEncodeError(`No systematic palette for ${pixelFormat}`);
 }
 return (b+g*256+r*65536+0xff000000)%4294967296;
}
const PCX_FORMATS:Readonly<Record<string,{readonly bpp:number;readonly nplanes:number}>>={rgb24:{bpp:8,nplanes:3},rgb8:{bpp:8,nplanes:1},bgr8:{bpp:8,nplanes:1},rgb4_byte:{bpp:8,nplanes:1},bgr4_byte:{bpp:8,nplanes:1},gray:{bpp:8,nplanes:1},pal8:{bpp:8,nplanes:1},monob:{bpp:1,nplanes:1}};
/** line_bytes of pcx_encode_frame: the row bytes rounded up to even. */
export function pcxLineBytes(pixelFormat:string,width:number):number{
 const format=PCX_FORMATS[pixelFormat];if(!format)return Number.POSITIVE_INFINITY;
 return (((width*format.bpp+7)>>3)+1)&~1;
}
/** The packet pcx_encode_frame allocates. */
export function pcxPacketBytes(pixelFormat:string,width:number,height:number):number{
 const format=PCX_FORMATS[pixelFormat];if(!format)return Number.POSITIVE_INFINITY;
 return 128+height*2*pcxLineBytes(pixelFormat,width)*format.nplanes+(pixelFormat==='rgb24'?0:256*3+1);
}
/**
 * pcx_encode_frame for one picture. Each row is read over line_bytes * nplanes bytes, which for odd row sizes
 * includes bytes past the visible row: the frame planes must hold them (`rowBytes` of the stride).
 */
export function encodePcx(frame:VideoFrameData,options:PcxEncodeOptions):Uint8Array{
 const {width,height,pixelFormat}=frame,format=PCX_FORMATS[pixelFormat];
 if(width>65535||height>65535)throw new PcxEncodeError('image dimensions do not fit in 16 bits');
 if(!format)throw new PcxEncodeError('unsupported pixfmt');
 const {bpp,nplanes}=format,lineBytes=pcxLineBytes(pixelFormat,width),packet=new Uint8Array(pcxPacketBytes(pixelFormat,width,height));
 let pal:((i:number)=>number)|null=null;
 if(pixelFormat==='pal8'){const p=frame.planes[1]!;pal=i=>(p[4*i]!|(p[4*i+1]!<<8)|(p[4*i+2]!<<16)|(p[4*i+3]!<<24))>>>0;}
 else if(pixelFormat==='monob')pal=i=>i===1?0xffffff:0;
 else if(pixelFormat!=='rgb24')pal=i=>systematicPaletteEntry(pixelFormat,i);
 let sw=Number(options.sampleAspectRatio.num),sh=Number(options.sampleAspectRatio.den);
 if(sw>0xffff||sh>0xffff){const reduced=reduceBoundedRational(options.sampleAspectRatio.num,options.sampleAspectRatio.den,0xffffn);sw=Number(reduced.num);sh=Number(reduced.den);}
 const view=new DataView(packet.buffer);
 packet[0]=10;packet[1]=5;packet[2]=1;packet[3]=bpp;
 view.setUint16(4,0,true);view.setUint16(6,0,true);view.setUint16(8,(width-1)&0xffff,true);view.setUint16(10,(height-1)&0xffff,true);
 view.setUint16(12,sw&0xffff,true);view.setUint16(14,sh&0xffff,true);
 for(let i=0;i<16;i++){const v=pal?pal(i):0;packet[16+3*i]=(v>>>16)&255;packet[17+3*i]=(v>>>8)&255;packet[18+3*i]=v&255;}
 packet[65]=nplanes;view.setUint16(66,lineBytes,true);
 let at=128;
 const source=frame.planes[0]!,stride=frame.linesizes[0]!,planeSize=lineBytes;
 for(let y=0;y<height;y++){
  if((y&255)===0)options.signal?.throwIfAborted();
  const row=y*stride;
  if(row+planeSize*nplanes>source.length)throw new PcxEncodeError('PCX row storage is shorter than line_bytes * nplanes');
  // pcx_rle_encode: each plane of the interleaved row as runs of at most 63.
  for(let p=0;p<nplanes;p++){
   const end=row+p+planeSize*nplanes;let s=row+p,count=1,prev=source[s]!;s+=nplanes;
   for(;;s+=nplanes){
    if(s<end&&source[s]===prev&&count<0x3f)++count;
    else{
     if(count!==1||prev>=0xc0)packet[at++]=0xc0|count;
     packet[at++]=prev;
     if(s===end)break;
     count=1;prev=source[s]!;
    }
   }
  }
 }
 if(nplanes===1&&bpp===8){
  packet[at++]=12;
  for(let i=0;i<256;i++){const v=pal!(i);packet[at++]=(v>>>16)&255;packet[at++]=(v>>>8)&255;packet[at++]=v&255;}
 }
 options.signal?.throwIfAborted();
 return packet.subarray(0,at);
}
