import {probeBmpHeader} from '@edge-ffmpeg/avcodec';
import type {BmpDimensions} from '@edge-ffmpeg/avcodec';
import {openBmpStream} from '@edge-ffmpeg/containers';
import type {ReadHandle} from '@edge-ffmpeg/core';
import {rescale} from '@edge-ffmpeg/avutil';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
/** Native's default stream-info byte limit; no decoded pixels or prefix cache. */
const probeBytes=5000000;
export async function probeBmpCopyStream(first:MediaPacket,source:ReadHandle,options:{parserMode?:'strict'|'native';frameRate:Rational;maxReadBytes:number;maxPacketBytes:number;signal:AbortSignal}):Promise<BmpDimensions>{
 const initial=probeBmpHeader(first,options);let dimensions={width:initial.width,height:initial.height},readBytes=first.data.length,headers=1n;
 if(initial.pixelFormatKnown||readBytes>=probeBytes)return dimensions;
 // The output iterator remains at its first packet. A separate bounded range
 // reader inspects the prefix, so copied packets need not be retained in memory.
 const scanner=openBmpStream(source,{...options,maxFrames:1048576})[Symbol.asyncIterator]();
 try{
  const repeated=await scanner.next();if(repeated.done)throw new Error('BMP input disappeared during metadata probing');
  while(readBytes<probeBytes){
   options.signal.throwIfAborted();
   // Stream-info checks the preceding packet count before decoding the next
   // packet. Native rounds the analysis duration to whole microseconds.
   if(headers>1n&&rescale(headers,{num:options.frameRate.den,den:options.frameRate.num},{num:1n,den:1000000n})>=5000000n)break;const next=await scanner.next();if(next.done)break;
   readBytes+=next.value.data.length;headers++;const header=probeBmpHeader(next.value,options);
   if(header.dimensionsUpdated)dimensions={width:header.width,height:header.height};
   if(header.pixelFormatKnown)break;
  }
  return dimensions;
 }finally{await scanner.return?.();}
}
