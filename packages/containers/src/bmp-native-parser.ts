// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned libavcodec/bmp_parser.c and parser.c ff_combine_frame.
// See ../NOTICE-BMP-STREAM. Packet storage remains bounded and independently owned.
import type {ReadHandle} from '@edge-ffmpeg/core';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import type {BmpStreamOptions} from './bmp-stream.js';
import {BmpStreamError} from './bmp-stream-error.js';
const MASK=(1n<<64n)-1n;
const swap=(n:number)=>((n>>>24)|((n>>>8)&0xff00)|((n&0xff00)<<8)|((n&255)<<24))>>>0;
/** Semantic input packets are 4096 bytes, or the remaining finite file after a
 * parser flush. Physical short reads must not change parser state transitions.
 * Pending/overread buffers are represented as source ranges, so even whole-file
 * semantic input does not allocate or retain the whole file. */
export function openNativeBmpStream(input:ReadHandle,options:BmpStreamOptions):AsyncIterable<MediaPacket>{
 const {maxPacketBytes,maxReadBytes,maxFrames,signal}=options,size=input.size,readAt=input.readAt.bind(input),rate={...options.frameRate};
 return {async *[Symbol.asyncIterator](){
  let cache=new Uint8Array(),cacheAt=-1n,state=0n,start=0,fsize=0,remaining=0,pending=0,overread=0,position=0n,packetStart=0n,index=0n;
  const byte=async(at:bigint)=>{signal?.throwIfAborted();if(at<cacheAt||at>=cacheAt+BigInt(cache.length)){const length=Number(size-at<BigInt(Math.min(4096,maxReadBytes,maxPacketBytes))?size-at:BigInt(Math.min(4096,maxReadBytes,maxPacketBytes))),part=await readAt(at,length,signal);signal?.throwIfAborted();if(!(part instanceof Uint8Array)||!part.length||part.length>length)throw new BmpStreamError('Invalid native BMP range read');cache=new Uint8Array(part);cacheAt=at;}return cache[Number(at-cacheAt)]!;};
  const copy=async(at:bigint,length:number)=>{if(length<1||length>maxPacketBytes)throw new BmpStreamError('Native BMP packet exceeds budget');const data=new Uint8Array(length);let filled=0;while(filled<length){signal?.throwIfAborted();const count=Math.min(maxReadBytes,length-filled),part=await readAt(at+BigInt(filled),count,signal);signal?.throwIfAborted();if(!(part instanceof Uint8Array)||!part.length||part.length>count)throw new BmpStreamError('Invalid native BMP range read');data.set(part,filled);filled+=part.length;}return data;};
  const parse=async(at:bigint,length:number)=>{
   let i=0,next:number|null=null,local=state;
   scan:for(;;){
    if(start<=10){
     for(;i<length;i++){
      signal?.throwIfAborted();if(pending+i>maxPacketBytes+17)throw new BmpStreamError('Native BMP parser buffer exceeds budget');
      local=((local<<8n)|BigInt(await byte(at+BigInt(i))))&MASK;
      if(start===0){if((local>>48n)===0x424dn){fsize=swap(Number((local>>16n)&0xffffffffn));if(fsize>17)start=1;}}
      else if(start===10){const dib=swap(Number(local&0xffffffffn));if(dib<12||dib>200){start=0;continue;}start++;remaining=(fsize+i-17)>>>0;if(pending+i>17){next=i-17;local=0n;break;}state=0n;continue scan;}
      else start++;
     }
     state=local;break;
    }
    if(remaining){i=Math.min(remaining,length);remaining-=i;if(remaining)break;start=0;continue;}
    break;
   }
   // ff_combine_frame appends deferred overread only after the parser has run.
   pending+=overread;overread=0;
   const original=next;if(next===null&&length===0)next=0;
   if(next===null){pending+=length;if(pending>maxPacketBytes)throw new BmpStreamError('Native BMP parser buffer exceeds budget');return {consumed:length,end:null};}
   if(next>length||pending+next<0)throw new BmpStreamError('Invalid native BMP packet extent');
   const count=pending+next;if(count>maxPacketBytes)throw new BmpStreamError('Native BMP packet exceeds budget');
   if(next<0){overread=-next;for(let j=Math.max(next,-8);j<0;j++)state=((state<<8n)|BigInt(await byte(at+BigInt(j))))&MASK;}
   pending=0;start=original!==null&&original<0?Math.max(start-i-1,0):0;
   return {consumed:Math.max(0,next),end:count?at+BigInt(next):null};
  };
  for(;;){
   signal?.throwIfAborted();const rest=size-position,length=Number(options.parserPacketMode==='whole-file'?rest:rest>4096n?4096n:rest);if(!Number.isSafeInteger(length)||length>2147483647)throw new BmpStreamError('Native BMP semantic packet exceeds supported size');
   let at=0,flush=true;
   while(at<length||length===0&&flush){
    signal?.throwIfAborted();flush=false;if(index>=BigInt(maxFrames)&&packetStart<size)throw new BmpStreamError('BMP stream frame budget exceeded');
    const result=await parse(position+BigInt(at),length-at);at+=result.consumed;
    if(result.end!==null){const bytes=Number(result.end-packetStart);if(index>=BigInt(maxFrames))throw new BmpStreamError('BMP stream frame budget exceeded');const data=await copy(packetStart,bytes);packetStart=result.end;index++;yield {streamIndex:0,data,pts:index-1n,dts:index-1n,duration:1n,timeBase:{num:rate.den,den:rate.num},flags:1};if(length===0)flush=true;}
    else if(!result.consumed)break;
   }
   if(!length)break;position+=BigInt(length);
  }
 }};
}
