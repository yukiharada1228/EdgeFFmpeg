// SPDX-License-Identifier: LGPL-2.1-or-later
// Scalar v210 packing/unpacking adapted from pinned libavcodec/v210enc.c,
// v210enc_init.h, v210_template.c, v210dec.c and v210dec_init.h. See
// NOTICE-V210 for upstream provenance and the scoped subset.
import {highDepthPixelLayout,pixelLayout} from '@edge-ffmpeg/avutil';
import type {MediaPacket,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {rescale} from '@edge-ffmpeg/avutil';
export class V210Error extends Error {}
export interface PackedVideoCodecOptions {readonly maxFrameBytes:number;readonly signal?:AbortSignal}
const INT_MAX=2147483647;
/** v210_stride(): the line length of a width padded to align pixels. */
export function v210Stride(width:number,align=48):number{
 if(!Number.isSafeInteger(width)||width<1||![6,12,24,48].includes(align))throw new V210Error('Invalid v210 stride parameters');
 return Math.ceil(width/align)*align*8/3;
}
/** GET_PACKET_SIZE() of libavformat/rawvideodec.c: 48-pixel aligned lines. */
export function v210PacketBytes(width:number,height:number):number{
 if(!Number.isSafeInteger(height)||height<1)throw new V210Error('Invalid v210 dimensions');
 return v210Stride(width)*height;
}
function budget(bytes:number,options:PackedVideoCodecOptions,codec:string){
 options.signal?.throwIfAborted();
 if(!Number.isSafeInteger(options.maxFrameBytes)||options.maxFrameBytes<1||!Number.isSafeInteger(bytes)||bytes>options.maxFrameBytes)throw new V210Error(`${codec} frame exceeds allocation limit`);
}
/** Validate a planar frame against its tight layout; positive padded strides are allowed. */
export function checkPlanarFrame(frame:VideoFrameData,planes:readonly {readonly rowBytes:number;readonly height:number}[],options:PackedVideoCodecOptions,codec:string):void{
 if(frame.planes.length!==planes.length||frame.linesizes.length!==planes.length)throw new V210Error(`Invalid ${codec} input plane count`);
 let resident=0;
 for(const [index,plane]of planes.entries()){
  const data=frame.planes[index],stride=frame.linesizes[index];
  if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||data.length<stride!*(plane.height-1)+plane.rowBytes)throw new V210Error(`Invalid ${codec} input plane stride or storage`);
  resident+=data.length;
 }
 if(resident>options.maxFrameBytes)throw new V210Error(`${codec} input planes exceed aggregate frame limit`);
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new V210Error(`Invalid ${codec} timestamp time base`);
}
export function packetTime(frame:VideoFrameData,frameRate:Rational):{pts:bigint|null;timeBase:Rational}{
 if(frameRate.num<=0n||frameRate.den<=0n)throw new V210Error('Invalid packed video frame rate');
 const timeBase={num:frameRate.den,den:frameRate.num};return {pts:frame.pts===null?null:rescale(frame.pts.value,frame.pts.timeBase,timeBase),timeBase};
}
/** encode_init(): v210 refuses odd widths with EINVAL. */
export function v210EncoderInitError(width:number):string|null{return width&1?'v210 needs even width':null;}
/**
 * Scalar v210_enc_8/v210_enc_10. yuv422p samples are clipped to 1..254 and
 * shifted by two; yuv422p10le samples are clipped to 4..1019. Lines are padded
 * to 48-pixel multiples with zero bytes.
 */
export function encodeV210(frame:VideoFrameData,frameRate:Rational,options:PackedVideoCodecOptions):MediaPacket{
 const depth=frame.pixelFormat==='yuv422p10le'?10:frame.pixelFormat==='yuv422p'?8:0;
 if(!depth)throw new V210Error(`v210 encoder does not support pixel format ${frame.pixelFormat}`);
 const layout=depth===10?highDepthPixelLayout('yuv422p10le',frame.width,frame.height):pixelLayout('yuv422p',frame.width,frame.height);
 const initError=v210EncoderInitError(layout.width);if(initError)throw new V210Error(initError);
 checkPlanarFrame(frame,layout.planes,options,'v210');
 const width=layout.width,height=layout.height,stride=v210Stride(width),bytes=stride*height;budget(bytes,options,'v210');
 const {pts,timeBase}=packetTime(frame,frameRate),data=new Uint8Array(bytes),view=new DataView(data.buffer);
 const low=1<<(depth-8),high=(1<<depth)-(1<<(depth-8))-1,shift=10-depth;
 const clip=(value:number)=>(value<low?low:value>high?high:value)<<shift;
 const [yPlane,uPlane,vPlane]=frame.planes as [Uint8Array,Uint8Array,Uint8Array];
 for(let h=0;h<height;h++){
  if((h&63)===0)options.signal?.throwIfAborted();
  let y=h*frame.linesizes[0]!,u=h*frame.linesizes[1]!,v=h*frame.linesizes[2]!,dst=h*stride;
  const read=depth===10?(plane:Uint8Array,offset:number)=>plane[offset]!|plane[offset+1]!<<8:(plane:Uint8Array,offset:number)=>plane[offset]!,step=depth===10?2:1;
  const Y=()=>{const value=clip(read(yPlane,y));y+=step;return value;},U=()=>{const value=clip(read(uPlane,u));u+=step;return value;},V=()=>{const value=clip(read(vPlane,v));v+=step;return value;};
  const write=(value:number)=>{view.setUint32(dst,value>>>0,true);dst+=4;};
  // WRITE_PIXELS(a,b,c): a at bit 0, b at bit 10, c at bit 20 of one word.
  const pixels=(a:()=>number,b:()=>number,c:()=>number)=>{const first=a(),second=b(),third=c();write(first|second<<10|third<<20);};
  let w=0;
  for(;w<width-5;w+=6){pixels(U,Y,V);pixels(Y,U,Y);pixels(V,Y,U);pixels(Y,V,Y);}
  let val=0;
  if(w<width-1){pixels(U,Y,V);val=Y();if(w===width-2)write(val);}
  if(w<width-3){const first=U(),second=Y();val|=first<<10|second<<20;write(val);const third=V(),fourth=Y();write(third|fourth<<10);}
  // memset(dst,0,line_padding): the fresh allocation is already zero.
 }
 return {streamIndex:0,data,pts,dts:pts,duration:1n,timeBase,flags:1};
}
export interface V210DecoderOptions extends PackedVideoCodecOptions {
 readonly width:number;readonly height:number;
 /** The custom_stride AVOption: 0 selects automatic stride, -1 strideless. */
 readonly customStride?:number;
 /** Receives the once-per-decoder "too small padding" warning. */
 readonly onWarning?:(message:string)=>void;
}
export interface V210Decoder {decode(packet:MediaPacket):VideoFrameData}
/** Packets carry AV_INPUT_BUFFER_PADDING_SIZE zero bytes after their payload. */
const inputPadding=64;
/** 32-bit word at a byte offset (unaligned like the C casts); reads past the
 * payload see the zeroed padding, and reads beyond it are refused. */
function wordReader(packet:Uint8Array,littleEndian:boolean,codec:string):(offset:number)=>number{
 const view=new DataView(packet.buffer,packet.byteOffset,packet.byteLength);
 return (offset:number)=>{
  if(offset+4<=packet.length)return view.getUint32(offset,littleEndian);
  if(offset+4>packet.length+inputPadding)throw new V210Error(`${codec} read exceeds the packet padding`);
  let value=0;for(let i=0;i<4;i++)value|=(offset+i<packet.length?packet[offset+i]!:0)<<(littleEndian?8*i:24-8*i);return value>>>0;
 };
}
/** decode_row(): groups of six pixels, then the nested partial-group tail. */
function decodeRow(read:(offset:number)=>number,source:number,y:Uint16Array,yi:number,u:Uint16Array,v:Uint16Array,ci:number,width:number):void{
 let src=source,ui=ci,vi=ci,val=0,w=0;
 const next=()=>{const value=read(src);src+=4;return value;};
 while(w<width-5){
  val=next();u[ui++]=val&0x3ff;y[yi++]=val>>>10&0x3ff;v[vi++]=val>>>20&0x3ff;
  val=next();y[yi++]=val&0x3ff;u[ui++]=val>>>10&0x3ff;y[yi++]=val>>>20&0x3ff;
  val=next();v[vi++]=val&0x3ff;y[yi++]=val>>>10&0x3ff;u[ui++]=val>>>20&0x3ff;
  val=next();y[yi++]=val&0x3ff;v[vi++]=val>>>10&0x3ff;y[yi++]=val>>>20&0x3ff;
  w+=6;
 }
 if(w++<width){
  val=next();u[ui++]=val&0x3ff;y[yi++]=val>>>10&0x3ff;v[vi++]=val>>>20&0x3ff;
  if(w++<width){
   val=next();y[yi++]=val&0x3ff;
   if(w++<width){
    u[ui++]=val>>>10&0x3ff;y[yi++]=val>>>20&0x3ff;val=next();v[vi++]=val&0x3ff;
    if(w++<width){
     y[yi++]=val>>>10&0x3ff;
     if(w++<width){
      u[ui++]=val>>>20&0x3ff;val=next();y[yi++]=val&0x3ff;v[vi++]=val>>>10&0x3ff;
      if(w++<width)y[yi++]=val>>>20&0x3ff;
     }
    }
   }
  }
 }
}
/** Bytes decode_row() reads for one line of width pixels. */
function rowReadBytes(width:number):number{return Math.floor(width/6)*16+[0,4,8,12,12,16][width%6]!;}
/**
 * decode_frame() stride selection and packet checks for one packet size:
 * custom_stride, the 48-pixel default, the 24/12/6 "too small padding"
 * fallback (warningAlign) and strideless decoding (stride 0).
 */
export function resolveV210Stride(width:number,height:number,size:number,customStride=0):{readonly stride:number;readonly warningAlign:number|null}{
 if(!Number.isSafeInteger(width)||width<1||!Number.isSafeInteger(height)||height<1||!Number.isSafeInteger(size)||size<0)throw new V210Error('Invalid v210 packet geometry');
 if(!Number.isSafeInteger(customStride)||customStride< -1||customStride>INT_MAX)throw new V210Error('Invalid v210 custom_stride');
 // The C size check multiplies in int; larger products are outside this scope.
 if(customStride*height>INT_MAX)throw new V210Error('v210 custom_stride times height exceeds the signed32 range');
 let stride:number,warningAlign:number|null=null;
 if(customStride)stride=customStride>0?customStride:0;
 else{
  stride=v210Stride(width,48);
  if(size<stride*height){
   for(let align=24;align>=6;align>>=1){
    const small=v210Stride(width,align);
    if(size===small*height){stride=small;warningAlign=align;break;}
   }
  }
 }
 if(stride===0&&((width&1)||width*height>Math.trunc(INT_MAX/6)))throw new V210Error(`Strideless v210 is not supported for size ${width}x${height}`);
 if(stride>0&&size<stride*height||stride===0&&size<v210Stride(width*height,6))throw new V210Error('packet too small');
 // decode_init() sets thread_count=av_clip(threads,1,height/4): below four lines
 // that is zero, execute2() runs no slice and Native returns an unwritten frame.
 if(stride>0&&height<4)throw new V210Error(`Native v210 leaves ${width}x${height} frames undecoded (no slice below four lines)`);
 // A custom stride shorter than a line overlaps the next line; reads beyond the
 // zeroed packet padding would be undefined in Native and are refused.
 if(stride>0&&(height-1)*stride+rowReadBytes(width)>size+inputPadding)throw new V210Error('v210 custom_stride reads beyond the packet padding');
 return {stride,warningAlign};
}
/** A v210 decoder instance; it keeps the once-only stride warning state. */
export function createV210Decoder(options:V210DecoderOptions):V210Decoder{
 const {width,height}=options,customStride=options.customStride??0;
 const layout=highDepthPixelLayout('yuv422p10le',width,height);
 if(!Number.isSafeInteger(customStride)||customStride< -1||customStride>INT_MAX||customStride*height>INT_MAX)throw new V210Error('Invalid v210 custom_stride');
 budget(layout.bytes,options,'v210');
 let warned=false;
 return Object.freeze({decode(packet:MediaPacket):VideoFrameData{
  options.signal?.throwIfAborted();
  if(!(packet.data instanceof Uint8Array)||packet.timeBase.num<=0n||packet.timeBase.den<=0n)throw new V210Error('Invalid v210 packet');
  const resolved=resolveV210Stride(width,height,packet.data.length,customStride),stride=resolved.stride;
  if(resolved.warningAlign!==null){if(!warned)options.onWarning?.(`Broken v210 with too small padding (${resolved.warningAlign*8/3} byte) detected`);warned=true;}
  const samples=new Uint16Array(layout.bytes/2),y=samples.subarray(0,layout.planes[0]!.bytes/2),u=samples.subarray(y.length,y.length+layout.planes[1]!.bytes/2),v=samples.subarray(y.length+u.length);
  const read=wordReader(packet.data,true,'v210'),chroma=layout.planes[1]!.width;
  if(stride)for(let h=0;h<height;h++){if((h&63)===0)options.signal?.throwIfAborted();decodeRow(read,h*stride,y,h*width,u,v,h*chroma,width);}
  else decodeRow(read,0,y,0,u,v,0,width*height);
  return planarFrame(samples,layout,packet);
 }});
}
/** Little-endian 16-bit sample storage as owned tight byte planes. */
export function planarFrame(samples:Uint16Array,layout:ReturnType<typeof highDepthPixelLayout>,packet:MediaPacket):VideoFrameData{
 const data=new Uint8Array(layout.bytes);
 for(let i=0;i<samples.length;i++){const value=samples[i]!;data[2*i]=value&255;data[2*i+1]=value>>>8;}
 return {width:layout.width,height:layout.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:packet.pts===null?null:{value:packet.pts,timeBase:{...packet.timeBase}},metadata:{}};
}
export {wordReader as packedWordReader,budget as packedBudget};
