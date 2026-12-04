import type {ReadHandle} from '@edge-ffmpeg/core';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {videoFrameRate} from '@edge-ffmpeg/avutil';
export class PngStreamError extends Error {}
export interface PngStreamOptions {readonly frameRate:Rational;readonly maxPacketBytes:number;readonly maxReadBytes:number;readonly maxChunks?:number;readonly maxFrames?:number;readonly signal?:AbortSignal}
const signature=[137,80,78,71,13,10,26,10];
/** Concatenated PNG images; scan headers before allocating one bounded packet.
 * No inflate/CRC/pixel validation is required for encoded stream copy.
 */
export function openPngStream(input:ReadHandle,options:PngStreamOptions):AsyncIterable<MediaPacket>{
 const {signal,maxPacketBytes,maxReadBytes}=options,rate=videoFrameRate(options.frameRate),size=input.size,maxChunks=options.maxChunks??4096,maxFrames=options.maxFrames??1048576;
 for(const n of [maxPacketBytes,maxReadBytes,maxChunks,maxFrames])if(!Number.isSafeInteger(n)||n<1||n>2147483647)throw new PngStreamError('Invalid PNG stream limit');
 if(typeof size!=='bigint'||size<0n||size>(1n<<63n)-1n||maxPacketBytes<20)throw new PngStreamError('Invalid PNG stream size or packet budget');
 const read=async(at:bigint,target:Uint8Array)=>{let filled=0;while(filled<target.length){signal?.throwIfAborted();const length=Math.min(maxReadBytes,target.length-filled),chunk=await input.readAt(at+BigInt(filled),length,signal);signal?.throwIfAborted();if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>length)throw new PngStreamError('Unexpected PNG range read');target.set(chunk,filled);filled+=chunk.length;}};
 return {async *[Symbol.asyncIterator](){
  const header=new Uint8Array(8),chunkHeader=new Uint8Array(8);let start=0n,index=0n;
  while(start<size){
   signal?.throwIfAborted();if(index>=BigInt(maxFrames))throw new PngStreamError('PNG stream frame limit exceeded');if(size-start<8n)throw new PngStreamError('Truncated PNG signature');await read(start,header);if(signature.some((value,i)=>header[i]!==value))throw new PngStreamError('Invalid PNG stream signature');
   let end=start+8n,chunks=0;
   for(;;){
    if(++chunks>maxChunks)throw new PngStreamError('PNG stream chunk limit exceeded');if(size-end<12n)throw new PngStreamError('Truncated PNG chunk framing');await read(end,chunkHeader);const length=new DataView(chunkHeader.buffer).getUint32(0),type=String.fromCharCode(...chunkHeader.subarray(4));if(!/^[A-Za-z]{4}$/.test(type))throw new PngStreamError('Invalid PNG chunk framing');end+=BigInt(length)+12n;if(end>size)throw new PngStreamError('Truncated PNG chunk payload');if(end-start>BigInt(maxPacketBytes))throw new PngStreamError('PNG packet exceeds budget');if(type==='IEND'){if(length)throw new PngStreamError('Invalid PNG end chunk');break;}
   }
   const data=new Uint8Array(Number(end-start));await read(start,data);signal?.throwIfAborted();yield {streamIndex:0,data,pts:index,dts:index,duration:1n,timeBase:{num:rate.den,den:rate.num},flags:1};start=end;index++;
  }
 }};
}
