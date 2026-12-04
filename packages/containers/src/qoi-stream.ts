// SPDX-License-Identifier: LGPL-2.1-or-later
// Rolling end-marker framing follows pinned libavcodec/qoi_parser.c.
// Copyright (c) 2022 Paul B Mahol. See NOTICE-QOI-STREAM.
import type {ReadHandle} from '@edge-ffmpeg/core';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {videoFrameRate} from '@edge-ffmpeg/avutil';
export class QoiStreamError extends Error {}
export interface QoiStreamOptions {readonly frameRate:Rational;readonly maxPacketBytes:number;readonly maxReadBytes:number;readonly maxFrames?:number;readonly signal?:AbortSignal}
/** Finite paged QOI parser. Framing does not validate the pixel payload.
 * Like Native, an EOF tail is emitted for the decoder to validate. One packet
 * and one bounded scan page are held; all range reads remain backpressured. */
export function openQoiStream(input:ReadHandle,options:QoiStreamOptions):AsyncIterable<MediaPacket>{
 const {maxPacketBytes,maxReadBytes,signal}=options,maxFrames=options.maxFrames??1048576,size=input.size,rate={...videoFrameRate(options.frameRate)};
 signal?.throwIfAborted();for(const limit of [maxPacketBytes,maxReadBytes,maxFrames])if(!Number.isSafeInteger(limit)||limit<1||limit>2147483647)throw new QoiStreamError('Invalid QOI stream resource budget');
 if(typeof size!=='bigint'||size<0n||size>(1n<<63n)-1n)throw new QoiStreamError('Invalid QOI stream size');
 const read=async(offset:bigint,length:number)=>{signal?.throwIfAborted();const chunk=await input.readAt(offset,length,signal);signal?.throwIfAborted();if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>length)throw new QoiStreamError('Invalid QOI stream range read');return chunk;};
 return {async *[Symbol.asyncIterator](){
  let start=0n,index=0n,state=0n;
  while(start<size){
   if(index>=BigInt(maxFrames))throw new QoiStreamError('QOI stream frame budget exceeded');let end=start,found=false;
   while(end<size&&!found){
    const left=maxPacketBytes-Number(end-start);if(left<=0)throw new QoiStreamError('QOI stream packet budget exceeded');const length=Number(size-end<BigInt(Math.min(maxReadBytes,left,65536))?size-end:BigInt(Math.min(maxReadBytes,left,65536))),chunk=await read(end,length);
    for(let i=0;i<chunk.length;i++){if((i&4095)===0)signal?.throwIfAborted();state=BigInt.asUintN(64,(state<<8n)|BigInt(chunk[i]!));end++;if(state===1n){found=true;break;}}
   }
   const data=new Uint8Array(Number(end-start));let filled=0;while(filled<data.length){const chunk=await read(start+BigInt(filled),Math.min(maxReadBytes,65536,data.length-filled));data.set(chunk,filled);filled+=chunk.length;}
   signal?.throwIfAborted();yield {streamIndex:0,data,pts:index,dts:index,duration:1n,timeBase:{num:rate.den,den:rate.num},flags:1};start=end;index++;
  }
 }};
}
