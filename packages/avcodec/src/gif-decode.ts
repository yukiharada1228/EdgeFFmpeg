// SPDX-License-Identifier: LGPL-2.1-or-later
// GIF decoding ported from pinned FFmpeg libavcodec/gifdec.c (Fabrice Bellard,
// Baptiste Coudurier, Vitaliy E Sugrobov) and gif.h. See NOTICE-GIF.
import type {MediaPacket,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {GifLzwDecoder} from './lzw-decode.js';
/** Native error identities returned by gif_decode_frame. */
export type GifDecodeErrorCode='INVALIDDATA'|'EOF'|'EINVAL'|'EPERM';
const NATIVE_MESSAGES:Record<GifDecodeErrorCode,string>={INVALIDDATA:'Invalid data found when processing input',EOF:'End of file',EINVAL:'Invalid argument',EPERM:'Operation not permitted'};
export class GifDecodeError extends Error {
 /** The pinned AVERROR the decoder callback returns, and the strerror text ffmpeg prints for it. */
 constructor(readonly code:GifDecodeErrorCode,readonly detail:string){super(detail?`${detail}: ${NATIVE_MESSAGES[code]}`:NATIVE_MESSAGES[code]);}
 get nativeMessage(){return NATIVE_MESSAGES[this.code];}
}
export class GifResourceError extends Error {}
export interface GifDecoderOptions {
 /** gifdec.c trans_color (ARGB), default 0x00ffffff; range [0,0xffffffff]. */
 readonly transColor?:number;
 readonly maxFrameBytes:number;
 readonly signal?:AbortSignal;
 /** av_log warnings/errors that do not change the returned status. */
 readonly onLog?:(level:'warning'|'error',message:string)=>void;
}
export interface GifDecoder {
 /** One gif_decode_frame call: a bgra canvas copy, or GifDecodeError with the Native status. */
 decode(packet:MediaPacket):VideoFrameData;
 readonly width:number;readonly height:number;
 /** avctx->sample_aspect_ratio from the last header with a nonzero aspect byte, else null (0/1). */
 readonly sampleAspectRatio:Rational|null;
 /** AV_FRAME_FLAG_KEY of the last returned frame. */
 readonly keyFrame:boolean;
}
const GIF_TRANSPARENT_COLOR=0x00ffffff;
const GCE_DISPOSAL_NONE=0,GCE_DISPOSAL_BACKGROUND=2,GCE_DISPOSAL_RESTORE=3;
const GIF_TRAILER=0x3b,GIF_EXTENSION_INTRODUCER=0x21,GIF_IMAGE_SEPARATOR=0x2c,GIF_GCE_EXT_LABEL=0xf9;
const littleEndian=new Uint8Array(new Uint32Array([1]).buffer)[0]===1;
/** gif87a_sig / gif89a_sig comparison at an offset. */
export function isGifSignature(data:Uint8Array,offset=0):boolean{
 return data.length-offset>=6&&data[offset]===0x47&&data[offset+1]===0x49&&data[offset+2]===0x46&&data[offset+3]===0x38&&(data[offset+4]===0x37||data[offset+4]===0x39)&&data[offset+5]===0x61;
}
/** av_image_check_size2 with the default max_pixels, as ff_set_dimensions applies it. */
function validDimensions(width:number,height:number){return width>0&&height>0&&(width+128)*(height+128)<Math.floor(2147483647/8);}
export function createGifDecoder(options:GifDecoderOptions):GifDecoder{
 if(!littleEndian)throw new GifResourceError('GIF decoding requires a little-endian host');
 const transColor=options.transColor??GIF_TRANSPARENT_COLOR;
 if(!Number.isInteger(transColor)||transColor<0||transColor>0xffffffff)throw new GifResourceError('Invalid GIF trans_color');
 if(!Number.isSafeInteger(options.maxFrameBytes)||options.maxFrameBytes<4)throw new GifResourceError('Invalid GIF frame budget');
 const lzw=new GifLzwDecoder(),globalPalette=new Uint32Array(256),localPalette=new Uint32Array(256);
 // GifState fields, zero-initialized like priv_data.
 let screenWidth=0,screenHeight=0,hasGlobalPalette=false,bgColor=0,transparentColorIndex=0,keyframe=false,keyframeOk=false;
 let gcePrevDisposal=0,gceDisposal=0,gceL=0,gceT=0,gceW=0,gceH=0,storedBgColor=0;
 let canvas:Uint32Array|null=null,storedImg:Uint32Array|null=null,idxLine=new Uint8Array(0);
 let codedWidth=0,codedHeight=0,sampleAspect:Rational|null=null,lastKey=false;
 let data:Uint8Array=new Uint8Array(0),at=0,end=0;
 const left=()=>end-at;
 const le16=()=>{const value=data[at]!|(data[at+1]!<<8);at+=2;return value;};
 const be24=()=>{const value=(data[at]!<<16)|(data[at+1]!<<8)|data[at+2]!;at+=3;return value;};
 const fail=(code:GifDecodeErrorCode,detail=''):never=>{throw new GifDecodeError(code,detail);};
 const log=(level:'warning'|'error',message:string)=>options.onLog?.(level,message);
 const readPalette=(palette:Uint32Array,count:number)=>{for(let i=0;i<count;i++)palette[i]=(0xff000000|be24())>>>0;};
 const fill=(frame:Uint32Array,color:number)=>frame.fill(color>>>0);
 const fillRect=(frame:Uint32Array,color:number,l:number,t:number,w:number,h:number)=>{for(let y=0;y<h;y++){const row=(t+y)*codedWidth+l;frame.fill(color>>>0,row,row+w);}};
 const copyRect=(source:Uint32Array,target:Uint32Array,l:number,t:number,w:number,h:number)=>{for(let y=0;y<h;y++){const row=(t+y)*codedWidth+l;target.set(source.subarray(row,row+w),row);}};
 function readImage(frame:Uint32Array){
  if(left()<9)fail('INVALIDDATA');
  const imageLeft=le16(),top=le16();let width=le16(),height=le16();const flags=data[at++]!;
  const interleaved=(flags&0x40)!==0,hasLocalPalette=(flags&0x80)!==0,bitsPerPixel=(flags&0x07)+1;
  let palette:Uint32Array;
  if(hasLocalPalette){const size=1<<bitsPerPixel;if(left()<size*3)fail('INVALIDDATA');readPalette(localPalette,size);palette=localPalette;}
  else{if(!hasGlobalPalette){log('error',"picture doesn't have either global or local palette.");fail('INVALIDDATA');}palette=globalPalette;}
  if(keyframe){
   // Transparency set before the first frame fills with trans_color, otherwise the background.
   if(transparentColorIndex===-1&&hasGlobalPalette)fill(frame,bgColor);else fill(frame,transColor);
  }
  if(!width||width>screenWidth){log('warning',`Invalid image width: ${width}, truncating.`);width=screenWidth;}
  if(imageLeft>=screenWidth){log('error',`Invalid left position: ${imageLeft}.`);fail('INVALIDDATA');}
  if(!height||height>screenHeight){log('warning',`Invalid image height: ${height}, truncating.`);height=screenHeight;}
  if(top>=screenHeight){log('error',`Invalid top position: ${top}.`);fail('INVALIDDATA');}
  let pw:number;
  if(imageLeft+width>screenWidth){pw=screenWidth-imageLeft;log('warning',`Image too wide by ${imageLeft+width-screenWidth}, truncating.`);}else pw=width;
  if(top+height>screenHeight){log('warning',`Image too high by ${top+height-screenHeight}, truncating.`);height=screenHeight-top;}
  if(gcePrevDisposal===GCE_DISPOSAL_BACKGROUND)fillRect(frame,storedBgColor,gceL,gceT,gceW,gceH);
  else if(gcePrevDisposal===GCE_DISPOSAL_RESTORE)copyRect(storedImg!,frame,gceL,gceT,gceW,gceH);
  gcePrevDisposal=gceDisposal;
  if(gceDisposal!==GCE_DISPOSAL_NONE){
   gceL=imageLeft;gceT=top;gceW=pw;gceH=height;
   if(gceDisposal===GCE_DISPOSAL_BACKGROUND)storedBgColor=transparentColorIndex>=0?transColor:bgColor;
   else if(gceDisposal===GCE_DISPOSAL_RESTORE){if(!storedImg||storedImg.length<frame.length)storedImg=new Uint32Array(frame.length);copyRect(frame,storedImg,imageLeft,top,pw,height);}
  }
  if(left()<2)fail('INVALIDDATA');
  const codeSize=data[at++]!;
  if(!lzw.init(codeSize,data,at,left())){log('error','LZW init failed');fail('EPERM');}
  const line=codedWidth;
  const origin=top*line+imageLeft;let ptr=origin,pass=0,y1=0;
  if(idxLine.length<width)idxLine=new Uint8Array(width);
  for(let y=0;y<height;y++){
   if((y&255)===0)options.signal?.throwIfAborted();
   const count=lzw.decode(idxLine,width);
   if(count!==width){if(count)log('error','LZW decode failed');break;}
   for(let x=0;x<pw;x++){const index=idxLine[x]!;if(index!==transparentColorIndex)frame[ptr+x]=palette[index]!;}
   if(interleaved){
    // Rows advance in linesize units: passes 0/1 by 8, pass 2 by 4, pass 3 by 2.
    if(pass===2){y1+=4;ptr+=line*4;}else if(pass===3){y1+=2;ptr+=line*2;}else{y1+=8;ptr+=line*8;}
    while(y1>=height){y1=4>>pass;ptr=origin+line*y1;pass++;}
   }else ptr+=line;
  }
  at+=lzw.tail();
  // A Graphic Control Extension applies to one image only.
  transparentColorIndex=-1;gceDisposal=GCE_DISPOSAL_NONE;
 }
 function readExtension(){
  if(left()<2)fail('INVALIDDATA');
  const code=data[at++]!;let length=data[at++]!;
  if(code===GIF_GCE_EXT_LABEL&&length===4){
   if(left()<5)fail('INVALIDDATA');
   const flags=data[at++]!;at+=2;const transparent=data[at++]!;
   transparentColorIndex=flags&0x01?transparent:-1;gceDisposal=(flags>>2)&0x7;
   if(gceDisposal>3)gceDisposal=GCE_DISPOSAL_NONE;
   length=data[at++]!;
  }
  while(length){if(left()<length+1)fail('INVALIDDATA');at+=length;length=data[at++]!;}
 }
 function readHeader(){
  if(left()<13)fail('INVALIDDATA');
  if(!isGifSignature(data,at))fail('INVALIDDATA');at+=6;
  transparentColorIndex=-1;screenWidth=le16();screenHeight=le16();
  const v=data[at++]!;hasGlobalPalette=(v&0x80)!==0;const bitsPerPixel=(v&0x07)+1;const background=data[at++]!;const n=data[at++]!;
  if(n)sampleAspect={num:BigInt(n+15),den:64n};
  if(hasGlobalPalette){const count=1<<bitsPerPixel;if(left()<count*3)fail('INVALIDDATA');readPalette(globalPalette,count);bgColor=globalPalette[background]!;}
 }
 function nextImage(frame:Uint32Array){
  while(left()>0){
   const code=data[at++]!;
   if(code===GIF_IMAGE_SEPARATOR){readImage(frame);return;}
   if(code===GIF_EXTENSION_INTRODUCER)readExtension();
   else if(code===GIF_TRAILER)fail('EOF');
   else fail('INVALIDDATA');
  }
  fail('EOF');
 }
 return {
  get width(){return codedWidth;},get height(){return codedHeight;},get sampleAspectRatio(){return sampleAspect?{...sampleAspect}:null;},get keyFrame(){return lastKey;},
  decode(packet){
   options.signal?.throwIfAborted();
   if(!(packet.data instanceof Uint8Array))throw new GifResourceError('GIF packet data must be a Uint8Array');
   data=packet.data;at=0;end=data.length;
   keyframe=data.length>=6&&isGifSignature(data,0);
   if(keyframe){
    keyframeOk=false;gcePrevDisposal=GCE_DISPOSAL_NONE;readHeader();
    if(!validDimensions(screenWidth,screenHeight)){codedWidth=codedHeight=0;canvas=null;log('error',`Picture size ${screenWidth}x${screenHeight} is invalid`);fail('EINVAL');}
    if(screenWidth*screenHeight*4>options.maxFrameBytes)throw new GifResourceError('GIF canvas exceeds the frame budget');
    codedWidth=screenWidth;codedHeight=screenHeight;canvas=null;
   }else if(!keyframeOk){log('error','cannot decode frame without keyframe');fail('INVALIDDATA');}
   // ff_reget_buffer keeps the previous canvas; a keyframe reallocates it before the fill.
   canvas??=new Uint32Array(codedWidth*codedHeight);
   nextImage(canvas);
   keyframeOk||=keyframe;lastKey=keyframe;
   const planes=[new Uint8Array(canvas.buffer.slice(0))];options.signal?.throwIfAborted();
   return {width:codedWidth,height:codedHeight,pixelFormat:'bgra',planes,linesizes:[codedWidth*4],pts:packet.pts===null?null:{value:packet.pts,timeBase:{...packet.timeBase}},metadata:{}};
  }
 };
}
