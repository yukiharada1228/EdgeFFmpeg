import {openWholePacketPbmStream} from './pbm-whole-packet.js';
// SPDX-License-Identifier: LGPL-2.1-or-later
// ASCII comment/P-boundary scanning adapts pinned libavcodec/pnm_parser.c.
// Copyright (c) 2002, 2003 Fabrice Bellard. See ../NOTICE-PBM.
import type {ReadHandle} from '@edge-ffmpeg/core';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {videoFrameRate} from '@edge-ffmpeg/avutil';
import {PbmHeaderParser} from '@edge-ffmpeg/avcodec';
import {PbmStreamError} from './pbm-stream-error.js';
export {PbmStreamError} from './pbm-stream-error.js';
import {openNativePbmStream} from './pbm-native-parser.js';
export interface PbmPacketStream extends AsyncIterable<MediaPacket> {/** Current native parser dimensions; absent in strict mode. */readonly dimensions?:Readonly<{width:number;height:number}>;readonly pixelFormatKnown?:boolean;/** Native parser position for the most recently yielded packet; -1 means unknown. */readonly packetPosition?:bigint}
export interface PbmStreamOptions {readonly parserMode?:'strict'|'native';readonly parserPacketMode?:'chunks'|'whole-file';readonly frameRate:Rational;readonly maxPacketBytes:number;readonly maxReadBytes:number;readonly maxHeaderBytes?:number;readonly maxFrames?:number;readonly signal?:AbortSignal}
/** Concatenated P1/P4 packets. P1 scans to the next P outside comments (or EOF),
 * requiring bounded lookahead; P4 uses the exact packed extent. */
export function openPbmStream(input:ReadHandle,options:PbmStreamOptions):PbmPacketStream{
 const {signal,maxPacketBytes,maxReadBytes}=options,rate=videoFrameRate(options.frameRate),size=input.size,maxHeaderBytes=options.maxHeaderBytes??4096,maxFrames=options.maxFrames??1048576,parserMode=options.parserMode,packetMode=options.parserPacketMode,readAt=input.readAt.bind(input);
 for(const n of [maxPacketBytes,maxReadBytes,maxFrames])if(!Number.isSafeInteger(n)||n<1||n>2147483647)throw new PbmStreamError('Invalid PBM stream budget');
 new PbmHeaderParser(maxHeaderBytes,signal);
 if(typeof size!=='bigint'||size<0n||size>(1n<<63n)-1n)throw new PbmStreamError('Invalid PBM stream size');
 if(parserMode!==undefined&&!['strict','native'].includes(parserMode))throw new PbmStreamError('Invalid PBM parser mode');
 if(packetMode!==undefined&&!['chunks','whole-file'].includes(packetMode))throw new PbmStreamError('Invalid native PBM packet mode');
 const captured={frameRate:rate,maxPacketBytes,maxReadBytes,maxHeaderBytes,maxFrames,...(signal?{signal}:{})};
 if(packetMode==='whole-file'){if(parserMode!=='native')throw new PbmStreamError('Whole-file packet mode requires native parsing');return openWholePacketPbmStream({size,readAt},captured);}
 if(parserMode==='native')return openNativePbmStream({size,readAt},captured);
 const read=async(at:bigint,target:Uint8Array)=>{let filled=0;while(filled<target.length){signal?.throwIfAborted();const length=Math.min(maxReadBytes,target.length-filled),chunk=await readAt(at+BigInt(filled),length,signal);signal?.throwIfAborted();if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>length)throw new PbmStreamError('Unexpected PBM range read');target.set(chunk,filled);filled+=chunk.length;}};
 return {async *[Symbol.asyncIterator](){
  let start=0n,index=0n;const byte=new Uint8Array(1);
  while(start<size){
   signal?.throwIfAborted();if(index>=BigInt(maxFrames))throw new PbmStreamError('PBM frame count exceeds budget');const parser=new PbmHeaderParser(maxHeaderBytes,signal);let header;
   for(let offset=0;!header;offset++){
    if(offset>=maxPacketBytes)throw new PbmStreamError('PBM header exceeds packet budget');if(start+BigInt(offset)>=size)throw new PbmStreamError('Truncated PBM stream header');await read(start+BigInt(offset),byte);header=parser.push(byte[0]!);
   }
   let bytes=header.headerBytes+header.frameBytes;
   if(header.type===1){
    // Native ASCII parser boundaries depend on a following P, not pixel count.
    // Scan with constant storage, then allocate/reread only the accepted packet.
    // The read handle must preserve object identity across the two passes.
    let offset=header.headerBytes,comment=false,found=false;
    const scan=new Uint8Array(Math.min(maxReadBytes,4096,maxPacketBytes-header.headerBytes+1));
    while(start+BigInt(offset)<size&&!found){
     if(offset>maxPacketBytes)throw new PbmStreamError('PBM ASCII packet exceeds budget');
     const length=Math.min(scan.length,maxPacketBytes-offset+1,Number(size-(start+BigInt(offset))>BigInt(scan.length)?BigInt(scan.length):size-(start+BigInt(offset))));
     await read(start+BigInt(offset),scan.subarray(0,length));
     for(let at=0;at<length;at++){
      const value=scan[at]!;
      if(!comment&&value===80){found=true;break;}
      if(offset===maxPacketBytes)throw new PbmStreamError('PBM ASCII packet exceeds budget');
      if(comment){if(value===10)comment=false;}else if(value===35)comment=true;
      offset++;
     }
    }
    bytes=offset;
   }
   if(bytes>maxPacketBytes)throw new PbmStreamError('PBM packet exceeds budget');if(BigInt(bytes)>size-start)throw new PbmStreamError('Truncated PBM stream raster');
   const data=new Uint8Array(bytes);await read(start,data);signal?.throwIfAborted();yield {streamIndex:0,data,pts:index,dts:index,duration:1n,timeBase:{num:rate.den,den:rate.num},flags:1};start+=BigInt(bytes);index++;
  }
 }};
}
