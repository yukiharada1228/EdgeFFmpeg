// SPDX-License-Identifier: LGPL-2.1-or-later
// The tiff_pipe demuxer adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavformat/img2dec.c
// (the IMAGEAUTO_DEMUXER(tiff, TIFF) pipe demuxer: the pipe branch of ff_img_read_header and ff_img_read_packet).
// libavcodec has no TIFF parser, so AVSTREAM_PARSE_FULL attaches none and each read takes avio_size(pb) bytes: the
// whole input is one packet (a concatenation of files decodes as its first file), then EOF. The packet is key
// flagged with pts = dts = 0 and duration 1 in 1/framerate. See ../NOTICE-TIFF-PIPE.
import type {Rational} from '@edge-ffmpeg/avutil';
import type {ReadHandle} from '@edge-ffmpeg/core';
import type {Image2Packet} from './image2-demux.js';

export class TiffPipeError extends Error {}
export interface TiffPipeOptions {
 /** -framerate (default 25/1); the stream time base is its inverse. */
 readonly frameRate:Rational;
 /** Largest packet (the whole input) held in memory. */
 readonly maxPacketBytes:number;
 readonly maxReadBytes:number;
 readonly signal:AbortSignal;
}
/** The tiff_pipe packets of one input: the whole input as one packet (none for an empty input). */
export async function* tiffPipePackets(url:string,input:ReadHandle,options:TiffPipeOptions):AsyncGenerator<Image2Packet,void,undefined>{
 const {signal}=options,size=input.size;
 if(typeof size!=='bigint'||size<0n)throw new TiffPipeError('Invalid tiff_pipe input size');
 if(options.frameRate.num<=0n||options.frameRate.den<=0n)throw new RangeError('Invalid tiff_pipe frame rate');
 // avio_read of 0 bytes returns AVERROR_EOF: an empty input has no packet.
 if(size===0n)return;
 if(size>BigInt(options.maxPacketBytes))throw new TiffPipeError(`tiff_pipe input (${size} bytes, read as one packet) exceeds the packet budget`);
 const length=Number(size),data=new Uint8Array(length);
 for(let filled=0;filled<length;){
  signal.throwIfAborted();
  const part=await input.readAt(BigInt(filled),Math.min(options.maxReadBytes,length-filled),signal);
  if(!(part instanceof Uint8Array)||!part.length||part.length>length-filled)throw new TiffPipeError('Invalid tiff_pipe read');
  data.set(part,filled);filled+=part.length;
 }
 const timeBase=Object.freeze({num:options.frameRate.den,den:options.frameRate.num});
 yield Object.freeze({streamIndex:0,data,pts:0n,dts:0n,duration:1n,timeBase,flags:1,filename:url,number:0});
}
