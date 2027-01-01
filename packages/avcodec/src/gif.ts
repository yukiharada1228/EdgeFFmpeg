// SPDX-License-Identifier: LGPL-2.1-or-later
// GIF encoder adapted from pinned libavcodec/gif.c (gif_encode_init, gif_encode_frame,
// gif_image_write_image with its palette shrinking, transparency detection and
// offsetting crops), libavcodec/gif.h and libavutil/imgutils.c
// avpriv_set_systematic_pal2. Copyright (c) 2000 Fabrice Bellard, (c) 2002 Francois
// Revol, (c) 2006 Baptiste Coudurier, (c) 2018 Bjorn Roche, (c) 2018 Paul B Mahol.
// See NOTICE-GIF.
import {LzwEncoder} from './lzw-encode.js';

/** CODEC_PIXFMTS of ff_gif_encoder, in AVPixelFormat declaration order. */
export const gifEncoderPixelFormats=Object.freeze(['rgb8','bgr8','rgb4_byte','bgr4_byte','gray','pal8'] as const);
export type GifPixelFormat=typeof gifEncoderPixelFormats[number];
/** gifflags constants. */
export const gifFlagOffsetting=1,gifFlagTransdiff=2;
export class GifEncoderError extends Error {}
export interface GifEncoderOptions {
 readonly width:number;readonly height:number;readonly pixelFormat:string;
 /** gifflags (default offsetting+transdiff). */
 readonly flags:number;
 /** gifimage: every packet is a complete GIF image (header included, no inter-frame state). */
 readonly image:boolean;
 /** global_palette (default true). */
 readonly globalPalette:boolean;
 /** AVCodecContext sample_aspect_ratio. */
 readonly sampleAspectRatio:{readonly num:bigint;readonly den:bigint};
}
export interface GifPacket {readonly data:Uint8Array;readonly key:boolean}
const defaultTransparencyIndex=0x1f,gceDisposalInplace=1,gceDisposalBackground=2;
const extensionIntroducer=0x21,gceLabel=0xf9,imageSeparator=0x2c;
const signature=[0x47,0x49,0x46,0x38,0x39,0x61];
/** FF_INPUT_BUFFER_MIN_SIZE: the slack ff_alloc_packet's size estimate adds. */
const inputBufferMinSize=16384;
/** avpriv_set_systematic_pal2, with its unsigned 32-bit wrap for the indices past rgb4_byte/bgr4_byte's 16 colours. */
export function gifSystematicPalette(pixelFormat:string):Uint32Array|null{
 const palette=new Uint32Array(256);
 for(let i=0;i<256;i++){
  let r:number,g:number,b:number;
  switch(pixelFormat){
   case 'rgb8':r=(i>>5)*36;g=((i>>2)&7)*36;b=(i&3)*85;break;
   case 'bgr8':b=(i>>6)*85;g=((i>>3)&7)*36;r=(i&7)*36;break;
   case 'rgb4_byte':r=(i>>3)*255;g=((i>>1)&3)*85;b=(i&1)*255;break;
   case 'bgr4_byte':b=(i>>3)*255;g=((i>>1)&3)*85;r=(i&1)*255;break;
   case 'gray':r=b=g=i;break;
   default:return null;
  }
  palette[i]=(b+(g<<8)+(r<<16)+0xff000000)>>>0;
 }
 return palette;
}
/** get_palette_transparency_index: the first entry with the smallest alpha, if that alpha is below 128. */
function paletteTransparencyIndex(palette:Uint32Array|null):number{
 if(!palette)return -1;
 let index=-1,smallest=0xff;
 for(let i=0;i<256;i++){const alpha=palette[i]!>>>24;if(alpha<smallest){smallest=alpha;index=i;}}
 return smallest<128?index:-1;
}
/** ff_gif_encoder: one encoder instance for a stream of tightly packed frames (pal8 frames carry their 1024-byte palette after the indices). */
export class GifEncoder {
 readonly width:number;readonly height:number;readonly pixelFormat:GifPixelFormat;
 private readonly flags:number;private readonly image:boolean;private readonly useGlobalPalette:boolean;
 private readonly sar:{readonly num:bigint;readonly den:bigint};
 private readonly lzw=new LzwEncoder();private readonly buffer:Uint8Array;private readonly line:Uint8Array;
 private shrunk:Uint8Array|null=null;
 private readonly palette:Uint32Array;private paletteLoaded=false;private transparentIndex=-1;
 private lastFrame:Uint8Array|null=null;private frameNumber=0;
 constructor(options:GifEncoderOptions){
  const {width,height}=options;
  if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1)throw new GifEncoderError('Invalid GIF dimensions');
  if(width>65535||height>65535)throw new GifEncoderError('GIF does not support resolutions above 65535x65535');
  if(!(gifEncoderPixelFormats as readonly string[]).includes(options.pixelFormat))throw new GifEncoderError(`The gif encoder does not take ${options.pixelFormat}`);
  this.width=width;this.height=height;this.pixelFormat=options.pixelFormat as GifPixelFormat;
  this.flags=options.flags;this.image=options.image;this.useGlobalPalette=options.globalPalette;this.sar=options.sampleAspectRatio;
  this.buffer=new Uint8Array(width*height*2+1000);this.line=new Uint8Array(width);
  this.palette=gifSystematicPalette(this.pixelFormat)??new Uint32Array(256);
 }
 /** Bytes of one tightly packed input frame. */
 get frameBytes():number{return this.width*this.height+(this.pixelFormat==='pal8'?1024:0);}
 /** The packet size ff_alloc_packet reserves: width*height*7/5 + FF_INPUT_BUFFER_MIN_SIZE. */
 get packetBytes():number{return Math.trunc(this.width*this.height*7/5)+inputBufferMinSize;}
 /** gif_encode_frame. */
 encode(frame:Uint8Array,signal?:AbortSignal):GifPacket{
  if(frame.length!==this.frameBytes)throw new GifEncoderError('Invalid GIF encoder frame size');
  signal?.throwIfAborted();
  let palette:Uint32Array|null=null;
  if(this.pixelFormat==='pal8'){
   const view=new DataView(frame.buffer,frame.byteOffset+this.width*this.height,1024);palette=new Uint32Array(256);
   for(let i=0;i<256;i++)palette[i]=view.getUint32(i*4,true);
   if(!this.paletteLoaded){
    this.palette.set(palette);this.transparentIndex=paletteTransparencyIndex(palette);this.paletteLoaded=true;
    if(this.useGlobalPalette)palette=null;
   }else if(this.palette.every((value,index)=>value===palette![index]))palette=null;
  }
  const out=new Uint8Array(this.packetBytes),size=this.writeImage(out,palette,frame,signal);
  if(!this.image)this.lastFrame=frame.slice(0,this.width*this.height);
  const key=this.image||this.frameNumber===0;this.frameNumber++;
  return {data:out.slice(0,size),key};
 }
 private isTranslucent(buf:Uint8Array):boolean{
  const trans=this.transparentIndex;if(trans<0)return false;
  for(let i=0;i<this.width*this.height;i++)if(buf[i]===trans)return true;
  return false;
 }
 private cropTranslucent(buf:Uint8Array,box:{width:number;height:number;x:number;y:number}):void{
  const trans=this.transparentIndex,w=this.width,h=this.height;
  if(!(this.flags&gifFlagOffsetting)||trans<0)return;
  let xEnd=w-1,yEnd=h-1;
  const rowTransparent=(y:number)=>{for(let i=0;i<w;i++)if(buf[w*y+i]!==trans)return false;return true;};
  const columnTransparent=(x:number)=>{for(let i=box.y;i<yEnd;i++)if(buf[w*i+x]!==trans)return false;return true;};
  while(box.y<yEnd&&rowTransparent(box.y))box.y++;
  while(yEnd>box.y&&rowTransparent(yEnd))yEnd--;
  while(box.x<xEnd&&columnTransparent(box.x))box.x++;
  while(xEnd>box.x&&columnTransparent(xEnd))xEnd--;
  box.height=yEnd+1-box.y;box.width=xEnd+1-box.x;
 }
 private cropOpaque(palette:Uint32Array|null,buf:Uint8Array,box:{width:number;height:number;x:number;y:number}):void{
  const ref=this.lastFrame,w=this.width;
  if(!(this.flags&gifFlagOffsetting)||!ref||palette)return;
  let xEnd=w-1,yEnd=this.height-1;
  const sameRow=(y:number)=>{for(let i=0;i<box.width;i++)if(ref[y*w+i]!==buf[y*w+i])return false;return true;};
  while(box.y<yEnd&&sameRow(box.y))box.y++;
  while(yEnd>box.y&&sameRow(yEnd))yEnd--;
  box.height=yEnd+1-box.y;
  const sameColumn=(x:number)=>{for(let y=box.y;y<=yEnd;y++)if(ref[y*w+x]!==buf[y*w+x])return false;return true;};
  while(box.x<xEnd&&sameColumn(box.x))box.x++;
  while(xEnd>box.x&&sameColumn(xEnd))xEnd--;
  box.width=xEnd+1-box.x;
 }
 /** gif_image_write_image; returns the bytes written, stopping where native's bounded sub-block loop stops. */
 private writeImage(out:Uint8Array,palette:Uint32Array|null,buf:Uint8Array,signal?:AbortSignal):number{
  const w=this.width,h=this.height,end=out.length;let p=0;
  const byte=(value:number)=>{if(p>=end)throw new GifEncoderError('GIF packet overflows the encoder allocation');out[p++]=value&255;};
  const le16=(value:number)=>{byte(value);byte(value>>8);};
  const be24=(value:number)=>{byte(value>>16);byte(value>>8);byte(value);};
  const box={width:w,height:h,x:0,y:0};let trans=this.transparentIndex,disposal:number;
  let honorTransparency=(this.flags&gifFlagTransdiff)!==0&&this.lastFrame!==null&&!palette;
  const shrunkPalette=new Uint32Array(256).fill(0xffffffff),map=new Uint8Array(256);let shrunkCount=0;
  if(!this.image&&this.isTranslucent(buf)){this.cropTranslucent(buf,box);honorTransparency=false;disposal=gceDisposalBackground;}
  else{this.cropOpaque(palette,buf,box);disposal=gceDisposalInplace;}
  if(this.image||this.frameNumber===0){
   const globalPalette=palette??this.palette,{num,den}=this.sar;let aspect=0n;
   if(num>0n&&den>0n){aspect=num*64n/den-15n;if(aspect<0n||aspect>255n)aspect=0n;}
   for(const value of signature)byte(value);
   le16(w);le16(h);
   const bcid=paletteTransparencyIndex(globalPalette);
   byte((this.useGlobalPalette?1<<7:0)|0x70|(this.useGlobalPalette?7:0));
   byte(bcid<0?defaultTransparencyIndex:bcid);
   byte(Number(aspect));
   if(this.useGlobalPalette)for(let i=0;i<256;i++)be24(globalPalette[i]!&0xffffff);
  }
  if(honorTransparency&&trans<0){
   const histogram=new Int32Array(256);
   for(let y=0;y<box.height;y++)for(let x=0;x<box.width;x++)histogram[buf[(box.y+y)*w+box.x+x]!]!++;
   trans=histogram.indexOf(0);
  }
  if(trans<0)honorTransparency=false;
  if(palette||!this.useGlobalPalette){
   // shrink_palette: first occurrences in index order; later duplicates keep map entry 0.
   const source=palette??this.palette;
   for(let i=0;i<256;i++){let seen=false;for(let c=0;c<shrunkCount;c++)if(source[i]===shrunkPalette[c]){seen=true;break;}if(!seen){shrunkPalette[shrunkCount]=source[i]!;map[i]=shrunkCount;shrunkCount++;}}
  }
  const bcid=honorTransparency||disposal===gceDisposalBackground?trans:paletteTransparencyIndex(palette);
  byte(extensionIntroducer);byte(gceLabel);byte(0x04);
  byte(disposal<<2|(bcid>=0?1:0));
  le16(5);
  byte(bcid<0?defaultTransparencyIndex:shrunkCount?map[bcid]!:bcid);
  byte(0x00);
  byte(imageSeparator);le16(box.x);le16(box.y);le16(box.width);le16(box.height);
  if(palette||!this.useGlobalPalette){
   // av_log2(shrunk_palette_count - 1), with av_log2(0) == 0.
   const log2=shrunkCount<=1?0:31-Math.clz32(shrunkCount-1);
   byte(1<<7|log2);
   for(let i=0;i<1<<(log2+1);i++)be24(shrunkPalette[i]!);
  }else byte(0x00);
  byte(0x08);
  this.lzw.init(this.buffer);
  let source=buf;
  if(shrunkCount){
   this.shrunk??=new Uint8Array(w*h);
   for(let i=0;i<w*h;i++)this.shrunk[i]=map[buf[i]!]!;
   source=this.shrunk;
  }
  let len=0;
  if(honorTransparency){
   const ref=this.lastFrame!,line=this.line;
   for(let y=0;y<box.height;y++){
    signal?.throwIfAborted();
    const row=(box.y+y)*w+box.x;
    for(let x=0;x<box.width;x++){const value=source[row+x]!;line[x]=ref[row+x]===value?trans:value;}
    len+=this.lzw.encode(line,0,box.width);
   }
  }else for(let y=0;y<box.height;y++){signal?.throwIfAborted();len+=this.lzw.encode(source,(box.y+y)*w+box.x,box.width);}
  len+=this.lzw.flush();
  let at=0;
  while(len>0){
   const size=Math.min(255,len);
   byte(size);
   if(end-p<size)return p;
   out.set(this.buffer.subarray(at,at+size),p);p+=size;at+=size;len-=size;
  }
  byte(0x00);
  return p;
 }
}
