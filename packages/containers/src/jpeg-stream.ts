// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned libavcodec/mjpeg_parser.c (find_frame_end, jpeg_parse) and parser.c ff_combine_frame
// over libavformat/img2dec.c's 4096-byte image2pipe packets (jpeg_pipe, image2pipe -c:v mjpeg), and the
// image2 demuxer's single packet for one named file. See ../NOTICE-MJPEG.
import type {ReadHandle} from '@edge-ffmpeg/core';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {videoFrameRate} from '@edge-ffmpeg/avutil';
export class JpegStreamError extends Error {}
/** A frame boundary this port does not frame like native (a parser overread into the previous packet). */
export class JpegStreamUnsupportedError extends JpegStreamError {}
export interface JpegStreamOptions {
 /** 'pipe': mjpeg_parser over 4096-byte reads; 'image2': the whole file as one packet. */
 readonly mode:'pipe'|'image2';
 readonly frameRate:Rational;readonly maxPacketBytes:number;readonly maxReadBytes:number;readonly maxFrames?:number;readonly signal?:AbortSignal;
}
const END_NOT_FOUND=-100;
/** The MJPEGParserContext (ParseContext state, frame_start_found, size) across parser calls. */
interface ParserState {state:number;frameStartFound:boolean;size:number}
/** find_frame_end on buf: the offset of the next frame start, or END_NOT_FOUND. */
function findFrameEnd(parser:ParserState,buf:Uint8Array):number{
 let found=parser.frameStartFound,state=parser.state,i=0;
 if(!found){
  while(i<buf.length){
   state=((state<<8)|buf[i]!)>>>0;
   if(state>=0xffc00000&&state<=0xfffeffff){
    if(state>=0xffd8ffc0&&state<=0xffd8ffff){i++;found=true;break;}
    else if(state<0xffd00000||state>0xffd9ffff)parser.size=(state&0xffff)-1;
   }
   if(parser.size>0){const size=Math.min(buf.length-i,parser.size);i+=size;parser.size-=size;state=0;continue;}
   i++;
  }
 }
 if(found){
  if(buf.length===0)return 0;
  while(i<buf.length){
   state=((state<<8)|buf[i]!)>>>0;
   if(state>=0xffc00000&&state<=0xfffeffff){
    if(state>=0xffd8ffc0&&state<=0xffd8ffff){parser.frameStartFound=false;parser.state=0;return i-3;}
    else if((state>>>16)===0xffd9&&(state&0xffff)!==0xffd8)state=(0xffd900|(state&0xff))>>>0;
    else if(state<0xffd00000||state>0xffd9ffff)parser.size=(state&0xffff)-1;
   }
   if(parser.size>0){const size=Math.min(buf.length-i,parser.size);i+=size;parser.size-=size;state=0;continue;}
   i++;
  }
 }
 parser.frameStartFound=found;parser.state=state;
 return END_NOT_FOUND;
}
/** Frames of a JPEG input as the demuxer and parser hand them to the decoder, pts = frame index in 1/rate. */
export function openJpegStream(input:ReadHandle,options:JpegStreamOptions):AsyncIterable<MediaPacket>{
 const {signal,maxPacketBytes,maxReadBytes,mode}=options,rate=videoFrameRate(options.frameRate),maxFrames=options.maxFrames??1048576,size=input.size,readAt=input.readAt.bind(input);
 for(const n of [maxPacketBytes,maxReadBytes,maxFrames])if(!Number.isSafeInteger(n)||n<1||n>2147483647)throw new JpegStreamError('Invalid JPEG stream budget');
 if(mode!=='pipe'&&mode!=='image2')throw new JpegStreamError('Invalid JPEG stream mode');
 if(typeof size!=='bigint'||size<0n||size>(1n<<63n)-1n)throw new JpegStreamError('Invalid JPEG stream size');
 const timeBase={num:rate.den,den:rate.num};
 const read=async(position:bigint,length:number)=>{
  const chunk=new Uint8Array(length);let filled=0;
  while(filled<length){signal?.throwIfAborted();const requested=Math.min(maxReadBytes,length-filled),part=await readAt(position+BigInt(filled),requested,signal);signal?.throwIfAborted();if(!(part instanceof Uint8Array)||!part.length||part.length>requested)throw new JpegStreamError('Unexpected JPEG range read');chunk.set(part,filled);filled+=part.length;}
  return chunk;
 };
 return {async *[Symbol.asyncIterator](){
  if(mode==='image2'){
   // img2_read_packet: one packet of avio_size bytes for the single named file.
   if(size>BigInt(maxPacketBytes))throw new JpegStreamError('JPEG packet exceeds budget');
   if(size===0n)return;
   yield {streamIndex:0,data:await read(0n,Number(size)),pts:0n,dts:0n,duration:1n,timeBase,flags:1};
   return;
  }
  const parser:ParserState={state:0,frameStartFound:false,size:0};
  let position=0n,index=0n,pending=new Uint8Array(0);
  const join=(a:Uint8Array,b:Uint8Array)=>{if(a.length+b.length>maxPacketBytes)throw new JpegStreamError('Native MJPEG parser buffer exceeds budget');const data=new Uint8Array(a.length+b.length);data.set(a);data.set(b,a.length);return data;};
  /** jpeg_parse + ff_combine_frame on buf: bytes consumed and the completed frame, if any. */
  const parse=(buf:Uint8Array):{consumed:number;data:Uint8Array|null}=>{
   signal?.throwIfAborted();
   let next=findFrameEnd(parser,buf);
   if(buf.length===0&&next===END_NOT_FOUND)next=0;
   if(next===END_NOT_FOUND){pending=join(pending,buf);return {consumed:buf.length,data:null};}
   if(next<0)throw new JpegStreamUnsupportedError('A JPEG start marker split across 4096-byte image2pipe reads (parser overread) is not implemented');
   const count=pending.length+next;if(count>maxPacketBytes)throw new JpegStreamError('Native MJPEG packet exceeds budget');
   const data=new Uint8Array(count);data.set(pending);data.set(buf.subarray(0,next),pending.length);pending=new Uint8Array(0);
   return {consumed:next,data:count?data:null};
  };
  for(;;){
   signal?.throwIfAborted();
   const length=Number(size-position>4096n?4096n:size-position),chunk=length?await read(position,length):new Uint8Array(0);
   let at=0,flush=true;
   // parse_packet: parse while input remains; at EOF flush with empty input while frames come out.
   while(at<chunk.length||!chunk.length&&flush){
    signal?.throwIfAborted();flush=false;
    const result=parse(chunk.subarray(at));at+=result.consumed;
    if(result.data){
     if(!chunk.length)flush=true;
     if(index>=BigInt(maxFrames))throw new JpegStreamError('JPEG frame count exceeds budget');
     yield {streamIndex:0,data:result.data,pts:index,dts:index,duration:1n,timeBase,flags:1};index++;
    }else if(!result.consumed&&chunk.length)throw new JpegStreamError('MJPEG parser made no progress');
   }
   if(!length)break;position+=BigInt(length);
  }
 }};
}
