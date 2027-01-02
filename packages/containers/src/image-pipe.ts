// SPDX-License-Identifier: LGPL-2.1-or-later
// The sgi_pipe, sunrast_pipe, pcx_pipe and dpx_pipe demuxers adapted from FFmpeg 9.0.2 at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavformat/img2dec.c (sgi_probe, sunrast_probe, pcx_probe, dpx_probe and the
// IMAGEAUTO_DEMUXER pipe demuxers: the pipe branch of ff_img_read_header and ff_img_read_packet). libavcodec has no
// parser for these codecs, so AVSTREAM_PARSE_FULL attaches none and each read takes avio_size(pb) bytes: the whole
// input is one packet (a concatenation of files decodes as its first file), then EOF. The packet is key flagged with
// pts = dts = 0 and duration 1 in 1/framerate. See ../NOTICE-IMAGE-PIPES.
import type {Rational} from '@edge-ffmpeg/avutil';
import type {ReadHandle} from '@edge-ffmpeg/core';
import type {Image2Packet} from './image2-demux.js';

/** The pipe demuxers of this module, by codec. */
export type ImagePipeCodec='sgi'|'sunrast'|'pcx'|'dpx';
export class ImagePipeError extends Error {}
/** AVPROBE_SCORE_EXTENSION. */
const EXTENSION=50;
/** sgi_probe: magic 474, a storage byte of 0/1, 1..3 bytes per channel and a dimension of 1..7. */
export function sgiProbeScore(b:Uint8Array):number{
 if(b.length<6)return 0;
 const dimension=(b[4]!<<8)|b[5]!;
 return ((b[0]!<<8)|b[1]!)===474&&(b[2]!&~1)===0&&(b[3]!&~3)===0&&b[3]!==0&&(dimension&~7)===0&&dimension!==0?EXTENSION+1:0;
}
/** sunrast_probe: the RAS_MAGIC word. */
export function sunrastProbeScore(b:Uint8Array):number{
 return b.length>=4&&b[0]===0x59&&b[1]===0xa6&&b[2]===0x6a&&b[3]===0x95?EXTENSION+1:0;
}
const popcount=(value:number)=>{let count=0;for(let v=value;v;v&=v-1)count++;return count;};
/**
 * pcx_probe over the first bytes (buf_size is what the prober read): the header fields, then
 * AVPROBE_SCORE_EXTENSION + 1, or AVPROBE_SCORE_EXTENSION / 4 when any of bytes 74..127 is set.
 */
export function pcxProbeScore(b:Uint8Array):number{
 const le16=(at:number)=>b[at]!|(b[at+1]!<<8);
 if(b.length<128||b[0]!==10||b[1]!>5||b[2]!>1||popcount(b[3]!)!==1||b[3]!>8||le16(4)>le16(8)||le16(6)>le16(10)||b[64])return 0;
 for(let at=74;at<128;at++)if(b[at])return Math.floor(EXTENSION/4);
 return EXTENSION+1;
}
/**
 * dpx_probe: an "SDPX" (big-endian) or "XPDS" (little-endian) magic with a positive width and height read as signed
 * ints at 0x304 and 0x308; the probe needs 0x304 + 8 bytes.
 */
export function dpxProbeScore(b:Uint8Array):number{
 if(b.length<0x304+8)return 0;
 const big=b[0]===0x53&&b[1]===0x44&&b[2]===0x50&&b[3]===0x58,little=b[0]===0x58&&b[1]===0x50&&b[2]===0x44&&b[3]===0x53;
 const read=(at:number)=>big?(b[at]!<<24)|(b[at+1]!<<16)|(b[at+2]!<<8)|b[at+3]!:(b[at+3]!<<24)|(b[at+2]!<<16)|(b[at+1]!<<8)|b[at]!;
 if(read(0x304)<=0||read(0x308)<=0)return 0;
 return big||little?EXTENSION+1:0;
}
export const imagePipeProbeScore=(codec:ImagePipeCodec,head:Uint8Array)=>codec==='sgi'?sgiProbeScore(head):codec==='sunrast'?sunrastProbeScore(head):codec==='dpx'?dpxProbeScore(head):pcxProbeScore(head);
export interface ImagePipeOptions {
 /** -framerate (default 25/1); the stream time base is its inverse. */
 readonly frameRate:Rational;
 /** Largest packet (the whole input) held in memory. */
 readonly maxPacketBytes:number;
 readonly maxReadBytes:number;
 readonly signal:AbortSignal;
}
/** The packets of one sgi_pipe/sunrast_pipe/pcx_pipe/dpx_pipe input: the whole input as one packet (none for an empty input). */
export async function* imagePipePackets(codec:ImagePipeCodec,url:string,input:ReadHandle,options:ImagePipeOptions):AsyncGenerator<Image2Packet,void,undefined>{
 const {signal}=options,size=input.size,label=`${codec}_pipe`;
 if(typeof size!=='bigint'||size<0n)throw new ImagePipeError(`Invalid ${label} input size`);
 if(options.frameRate.num<=0n||options.frameRate.den<=0n)throw new RangeError(`Invalid ${label} frame rate`);
 // avio_read of 0 bytes returns AVERROR_EOF: an empty input has no packet.
 if(size===0n)return;
 if(size>BigInt(options.maxPacketBytes))throw new ImagePipeError(`${label} input (${size} bytes, read as one packet) exceeds the packet budget`);
 const length=Number(size),data=new Uint8Array(length);
 for(let filled=0;filled<length;){
  signal.throwIfAborted();
  const part=await input.readAt(BigInt(filled),Math.min(options.maxReadBytes,length-filled),signal);
  if(!(part instanceof Uint8Array)||!part.length||part.length>length-filled)throw new ImagePipeError(`Invalid ${label} read`);
  data.set(part,filled);filled+=part.length;
 }
 const timeBase=Object.freeze({num:options.frameRate.den,den:options.frameRate.num});
 yield Object.freeze({streamIndex:0,data,pts:0n,dts:0n,duration:1n,timeBase,flags:1,filename:url,number:0});
}
