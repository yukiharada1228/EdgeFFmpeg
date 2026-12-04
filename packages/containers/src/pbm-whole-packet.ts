// SPDX-License-Identifier: LGPL-2.1-or-later
// Bounded virtual-buffer adaptation of pinned pnm_parser.c and ff_combine_frame.
// Copyright (c) 2002, 2003 Fabrice Bellard; (c) 2003 Michael Niedermayer.
import {videoFrameRate} from '@edge-ffmpeg/avutil';
import type {ReadHandle} from '@edge-ffmpeg/core';
import {PbmError,PbmHeaderParser} from '@edge-ffmpeg/avcodec';
import type {PbmHeader} from '@edge-ffmpeg/avcodec';
import type {PbmPacketStream,PbmStreamOptions} from './pbm-stream.js';
import {PbmStreamError} from './pbm-stream-error.js';
/** Models one Native post-flush input packet without allocating the whole file. */
export function openWholePacketPbmStream(input:ReadHandle,options:PbmStreamOptions):PbmPacketStream {
 const rate=videoFrameRate(options.frameRate),size=Number(input.size),signal=options.signal,maxHeader=options.maxHeaderBytes??4096,maxRead=options.maxReadBytes,maxPacket=options.maxPacketBytes,maxFrames=options.maxFrames??1048576,readAt=input.readAt.bind(input);
 if(input.size>2147483647n)throw new PbmStreamError('Native whole input packet exceeds signed32 extent');
 let width=0,height=0,known=false,position=-1n;
 return {get dimensions(){return Object.freeze({width,height});},get pixelFormatKnown(){return known;},get packetPosition(){return position;},async *[Symbol.asyncIterator](){
  let pageStart=-1,page=new Uint8Array(),at=0,index=0n;
  const byte=async(offset:number)=>{
   signal?.throwIfAborted();if(offset<0||offset>=size)throw new PbmStreamError('Invalid virtual PBM offset');
   if(offset<pageStart||offset>=pageStart+page.length){pageStart=Math.floor(offset/4096)*4096;page=new Uint8Array(Math.min(4096,size-pageStart));let filled=0;while(filled<page.length){const length=Math.min(maxRead,page.length-filled),part=await readAt(BigInt(pageStart+filled),length,signal);signal?.throwIfAborted();if(!(part instanceof Uint8Array)||!part.length||part.length>length)throw new PbmStreamError('Unexpected whole-packet PBM read');page.set(part,filled);filled+=part.length;}}
   return page[offset-pageStart]!;
  };
  const header=async(start:number,length:number):Promise<{consumed:number;header:PbmHeader|null}>=>{
   if(length<3)return {consumed:Math.min(2,length),header:null};
   const first=await byte(start),kind=await byte(start+1);
   if(first!==80||kind!==49&&kind!==52){if(first===80&&[50,51,53,54,55,70,102,72,104].includes(kind))throw new PbmStreamError('Other PNM types in native PBM parsing are not implemented');return {consumed:2,header:null};}
   known=true;const parser=new PbmHeaderParser(maxHeader,signal);
   for(let n=0;n<length;n++)try{const value=parser.push(await byte(start+n));if(value){if(n+1>=length)return {consumed:n+1,header:null};width=value.width;height=value.height;return {consumed:n+1,header:value};}}catch(error){if(!(error instanceof PbmError)||error.message.includes('budget'))throw error;return {consumed:n+1,header:null};}
   return {consumed:length,header:null};
  };
  while(at<size){
   signal?.throwIfAborted();let skip=0,end=size-at,found:PbmHeader|null=null;
   for(;;){const attempt=await header(at+skip,Math.max(0,end-skip));if(attempt.header){found=attempt.header;break;}if(attempt.consumed<end-skip){skip+=Math.max(1,attempt.consumed);end=size-at-skip;continue;}break;}
   let next=size;
   if(found?.type===4)next=Math.min(size,at+skip+found.headerBytes+found.frameBytes);
   else if(found?.type===1){
    let cursor=at+skip+found.headerBytes;const limit=at+end;let boundary=false;
    while(cursor<limit){const value=await byte(cursor++);if(value===35){while(cursor<limit&&await byte(cursor)!==10)cursor++;if(cursor===limit)break;cursor++;}else if(value===80){next=cursor-1;boundary=true;break;}}
    if(!boundary&&skip){const original=await header(at,size-at);if(!original.header&&original.consumed<size-at)break;}
   }else{const original=await header(at,size-at);if(!original.header&&original.consumed<size-at)break;}
   if(next<=at)throw new PbmStreamError('Invalid virtual PBM packet extent');
   if(next-at>maxPacket)throw new PbmStreamError('Native PBM packet exceeds budget');
   if(index>=BigInt(maxFrames))throw new PbmStreamError('PBM frame count exceeds budget');
   const data=new Uint8Array(next-at);let copied=0;while(copied<data.length){const offset=at+copied;await byte(offset);const length=Math.min(data.length-copied,pageStart+page.length-offset);data.set(page.subarray(offset-pageStart,offset-pageStart+length),copied);copied+=length;}
   position=index===0n?0n:-1n;yield {streamIndex:0,data,pts:index,dts:index,duration:1n,timeBase:{num:rate.den,den:rate.num},flags:1};index++;at=next;
  }
 }};
}
