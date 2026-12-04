// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned libavcodec/pnm_parser.c and parser.c ff_combine_frame, ff_fetch_timestamp and av_parser_parse2.
// Copyright (c) 2002, 2003 Fabrice Bellard; (c) 2003 Michael Niedermayer.
// See ../NOTICE-PBM.
import type {ReadHandle} from '@edge-ffmpeg/core';
import {videoFrameRate} from '@edge-ffmpeg/avutil';
import {PbmHeaderParser,PbmError} from '@edge-ffmpeg/avcodec';
import type {PbmHeader} from '@edge-ffmpeg/avcodec';
import type {PbmStreamOptions,PbmPacketStream} from './pbm-stream.js';
import {PbmStreamError} from './pbm-stream-error.js';
/** Native image2pipe parser receives semantic 4096-byte input packets. Physical
 * range-read sizes must not change resynchronization or EOF packet boundaries. */
export function openNativePbmStream(input:ReadHandle,options:PbmStreamOptions):PbmPacketStream{
 const {signal,maxPacketBytes,maxReadBytes}=options,rate=videoFrameRate(options.frameRate),maxHeaderBytes=options.maxHeaderBytes??4096,maxFrames=options.maxFrames??1048576,size=input.size;
 let width=0,height=0,pixelFormatKnown=false,packetPosition=-1n;
 const header=(data:Uint8Array):{consumed:number;header:PbmHeader|null}=>{
  signal?.throwIfAborted();
  if(data.length<3||data[0]!==80||data[1]!==49&&data[1]!==52){
   if(data.length>=3&&data[0]===80&&[50,51,53,54,55,70,102,72,104].includes(data[1]!))throw new PbmStreamError('Other PNM types in native PBM parsing are not implemented');
   return {consumed:Math.min(2,data.length),header:null};
  }
  pixelFormatKnown=true;const parser=new PbmHeaderParser(maxHeaderBytes,signal);
  for(let at=0;at<data.length;at++)try{const result=parser.push(data[at]!);if(result){if(at+1>=data.length)return {consumed:at+1,header:null};width=result.width;height=result.height;return {consumed:at+1,header:result};}}catch(error){if(!(error instanceof PbmError)||error.message.includes('budget'))throw error;return {consumed:at+1,header:null};}
  return {consumed:data.length,header:null};
 };
 return {get packetPosition(){return packetPosition;},get pixelFormatKnown(){return pixelFormatKnown;},get dimensions(){return Object.freeze({width,height});},async *[Symbol.asyncIterator](){
  let position=0n,index=0n,pending=new Uint8Array(),overread=new Uint8Array(),remaining=0,asciiScan=0;
  const descriptors=Array.from({length:4},()=>({start:0n,end:0n,pos:0n}));let descriptor=0,frameOffset=0n,nextFrameOffset=0n,fetchPosition=true,parserPosition=-1n;
  const join=(a:Uint8Array,b:Uint8Array)=>{if(a.length+b.length>maxPacketBytes)throw new PbmStreamError('Native PBM parser buffer exceeds budget');const data=new Uint8Array(a.length+b.length);data.set(a);data.set(b,a.length);return data;};
  const parse=(buf:Uint8Array):{consumed:number;data:Uint8Array|null;next?:number}=>{
   signal?.throwIfAborted();if(overread.length){pending=join(pending,overread);overread=new Uint8Array();}
   let next:number|null=null,skip=0;
   if(remaining){const amount=Math.min(remaining,buf.length);skip+=amount;remaining-=amount;if(!remaining)next=skip;}
   else for(;;){
    // Preserve the pinned parser's end-minus-skip retry window and original
    // packet prefix: recovered packets can still contain invalid leading bytes.
    const buffered=pending.length>0,start=buffered?0:skip,end=buffered?pending.length:Math.max(start,buf.length-skip),source=buffered?pending:buf,attempt=header(source.subarray(start,end));
    if(!attempt.header){
     if(attempt.consumed<end-start){if(buffered){pending=new Uint8Array();asciiScan=0;}else skip+=Math.max(1,attempt.consumed);continue;}
    }else{
     const info=attempt.header;
     if(info.type===1){
      let at=start+info.headerBytes+(buffered?asciiScan:0),sync=start+info.headerBytes;
      if(at>end)throw new PbmStreamError('Invalid native PBM ASCII scan state');
      while(at<end){signal?.throwIfAborted();sync=at;const value=source[at++]!;if(value===35){let lf=at;while(lf<end&&source[lf]!==10)lf++;if(lf===end)break;at=lf+1;}else if(value===80){next=at-start+skip-1;asciiScan=0;break;}}
      if(next===null)asciiScan=sync-(start+info.headerBytes)+skip;
     }else next=info.headerBytes+info.frameBytes+skip;
     if(next!==null&&buffered)next-=pending.length;
     if(next!==null&&next>buf.length){remaining=next-buf.length;next=null;}
    }
    break;
   }
   if(next===null&&buf.length===0)next=0;
   if(next===null){pending=join(pending,buf);return {consumed:buf.length,data:null};}
   if(next>buf.length||pending.length+next<0)throw new PbmStreamError('Invalid native PBM packet extent');
   const count=pending.length+next;if(count>maxPacketBytes)throw new PbmStreamError('Native PBM packet exceeds budget');
   const data=new Uint8Array(count);data.set(pending.subarray(0,count));if(next>0)data.set(buf.subarray(0,next),pending.length);
   if(next<0)overread=pending.slice(count);pending=new Uint8Array();return {consumed:Math.max(0,next),data:count?data:null,next};
  };
  for(;;){
   signal?.throwIfAborted();const length=Number(size-position>4096n?4096n:size-position),chunk=new Uint8Array(length);let filled=0;
   while(filled<length){signal?.throwIfAborted();const requested=Math.min(maxReadBytes,length-filled),part=await input.readAt(position+BigInt(filled),requested,signal);signal?.throwIfAborted();if(!(part instanceof Uint8Array)||!part.length||part.length>requested)throw new PbmStreamError('Unexpected native PBM range read');chunk.set(part,filled);filled+=part.length;}
   let at=0,flush=true;
   while(at<chunk.length||!chunk.length&&flush){
    signal?.throwIfAborted();flush=false;const current=position+BigInt(at),end=position+BigInt(chunk.length);if(chunk.length&&end!==descriptors[descriptor]!.end){descriptor=(descriptor+1)&3;descriptors[descriptor]={start:current,end,pos:position};}
    if(fetchPosition){fetchPosition=false;parserPosition=-1n;for(const entry of descriptors)if(current>=entry.start&&(frameOffset<entry.start||frameOffset===0n&&nextFrameOffset===0n)){parserPosition=entry.pos;if(current<entry.end)break;}}
    const result=parse(chunk.subarray(at));if(result.data){frameOffset=nextFrameOffset;nextFrameOffset=current+BigInt(result.next!);fetchPosition=true;packetPosition=parserPosition;}at+=result.consumed;
    if(result.data){if(!chunk.length)flush=true;if(index>=BigInt(maxFrames))throw new PbmStreamError('PBM frame count exceeds budget');yield {streamIndex:0,data:result.data,pts:index,dts:index,duration:1n,timeBase:{num:rate.den,den:rate.num},flags:1};index++;}
    else if(!result.consumed)break;
   }
   if(!length)break;position+=BigInt(length);
  }
 }};
}
