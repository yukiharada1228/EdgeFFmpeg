// SPDX-License-Identifier: LGPL-2.1-or-later
// Raw v210/v210x demuxing follows pinned libavformat/rawvideodec.c
// (rawvideo_read_header GET_PACKET_SIZE, rawvideo_read_packet av_get_packet
// with pts = pos / packet_size). See NOTICE-V210-STREAM.
import {videoFrameRate} from '@edge-ffmpeg/avutil';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import type {ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import {frameCrcChecksum} from './framecrc.js';
import {ffmpegReferenceMuxerSoftware} from './reference-metadata.js';
export class PackedVideoStreamError extends Error {}
/** GET_PACKET_SIZE(w, h): v210 and v210x demuxers pad lines to 48 pixels. */
export function v210DemuxPacketBytes(width:number,height:number):number{
 if(!Number.isSafeInteger(width)||width<1||!Number.isSafeInteger(height)||height<1)throw new PackedVideoStreamError('Invalid v210 demuxer dimensions');
 const bytes=Math.ceil(width/48)*48*height*8/3;
 if(!Number.isSafeInteger(bytes)||bytes>2147483647)throw new PackedVideoStreamError('v210 packet exceeds signed32 size');
 return Math.floor(bytes);
}
export interface FixedPacketVideoOptions {readonly packetBytes:number;readonly frameRate:Rational;readonly maxReadBytes:number;readonly maxFrameBytes:number;readonly signal?:AbortSignal}
export interface FixedPacketVideoInfo {readonly packetBytes:number;readonly timeBase:Rational;readonly fullPackets:bigint;readonly tailBytes:number;readonly dataBytes:bigint}
export interface FixedPacketVideoInput {readonly info:FixedPacketVideoInfo;packets(start?:bigint,count?:bigint,includeTail?:boolean):AsyncIterable<MediaPacket>}
/** Headerless fixed-size packets. A short final packet is returned once, flagged corrupt (0x3), as av_get_packet does. */
export async function openFixedPacketVideo(input:ReadHandle,options:FixedPacketVideoOptions):Promise<FixedPacketVideoInput>{
 const {packetBytes,maxReadBytes,maxFrameBytes,signal}=options,rate=videoFrameRate(options.frameRate),timeBase=Object.freeze({num:rate.den,den:rate.num});signal?.throwIfAborted();
 if(!Number.isSafeInteger(packetBytes)||packetBytes<1||packetBytes>2147483647)throw new PackedVideoStreamError('Invalid fixed video packet size');
 if(!Number.isSafeInteger(maxReadBytes)||maxReadBytes<1||!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<packetBytes)throw new PackedVideoStreamError('Video packet or read exceeds allocation limit');
 const size=input.size;if(typeof size!=='bigint'||size<0n||size>(1n<<63n)-1n)throw new PackedVideoStreamError('Invalid video input size');
 const info:FixedPacketVideoInfo=Object.freeze({packetBytes,timeBase,fullPackets:size/BigInt(packetBytes),tailBytes:Number(size%BigInt(packetBytes)),dataBytes:size});
 return Object.freeze({info,async *packets(start=0n,count=info.fullPackets+1n,includeTail=true):AsyncIterable<MediaPacket>{
  signal?.throwIfAborted();const total=info.fullPackets+(includeTail&&info.tailBytes>0?1n:0n);
  if(typeof start!=='bigint'||start<0n||typeof count!=='bigint'||count<0n)throw new PackedVideoStreamError('Invalid video packet range');
  const end=start+count<total?start+count:total;
  for(let index=start;index<end;index++){
   signal?.throwIfAborted();const full=index<info.fullPackets,data=new Uint8Array(full?packetBytes:info.tailBytes);let filled=0;
   while(filled<data.length){
    signal?.throwIfAborted();const length=Math.min(maxReadBytes,data.length-filled),chunk=await input.readAt(index*BigInt(packetBytes)+BigInt(filled),length,signal);signal?.throwIfAborted();
    if(!(chunk instanceof Uint8Array)||chunk.length<1||chunk.length>length)throw new PackedVideoStreamError('Unexpected video read length');data.set(chunk,filled);filled+=chunk.length;
   }
   yield {streamIndex:0,data,pts:index,dts:index,duration:1n,timeBase:{...timeBase},flags:full?1:3};
  }
 }});
}
export interface PackedVideoMuxOptions {readonly codecId:string;readonly width:number;readonly height:number;readonly timeBase:Rational;readonly framecrc:boolean;readonly bitexact:boolean;readonly maxPacketBytes:number;readonly maxWriteBytes:number;readonly signal?:AbortSignal}
/** rawvideo muxer (payload concatenation) or framecrc (Adler-32 per packet) for one video stream. */
export async function muxPackedVideo(output:WriteHandle,packets:AsyncIterable<MediaPacket>,options:PackedVideoMuxOptions):Promise<bigint>{
 const {signal,timeBase}=options;let count=0n,previous:bigint|null=null;
 try{
  if(!/^[a-z0-9_]{1,32}$/.test(options.codecId)||!Number.isSafeInteger(options.width)||options.width<1||!Number.isSafeInteger(options.height)||options.height<1||!Number.isSafeInteger(options.maxPacketBytes)||options.maxPacketBytes<1||!Number.isSafeInteger(options.maxWriteBytes)||options.maxWriteBytes<1||timeBase.num<=0n||timeBase.den<=0n)throw new PackedVideoStreamError('Invalid packed video mux configuration');
  const text=new TextEncoder(),write=async(data:Uint8Array)=>{for(let offset=0;offset<data.length;offset+=options.maxWriteBytes){signal?.throwIfAborted();await output.write(data.subarray(offset,offset+options.maxWriteBytes));signal?.throwIfAborted();}};
  if(options.framecrc){if(!options.bitexact)await write(text.encode('#software: '+ffmpegReferenceMuxerSoftware+'\n'));await write(text.encode(`#tb 0: ${timeBase.num}/${timeBase.den}\n#media_type 0: video\n#codec_id 0: ${options.codecId}\n#dimensions 0: ${options.width}x${options.height}\n#sar 0: 0/1\n`));}
  for await(const packet of packets){
   signal?.throwIfAborted();
   if(packet.streamIndex!==0||!(packet.data instanceof Uint8Array)||packet.data.length<1||packet.data.length>options.maxPacketBytes||packet.flags!==1&&packet.flags!==3||packet.timeBase.num!==timeBase.num||packet.timeBase.den!==timeBase.den||packet.pts===null||packet.dts!==packet.pts||packet.duration===null||packet.duration<0n||previous!==null&&packet.pts<=previous)throw new PackedVideoStreamError('Invalid packed video output packet');
   previous=packet.pts;
   if(options.framecrc){const pts=String(packet.pts).padStart(10),checksum=frameCrcChecksum(packet.data,signal).toString(16).padStart(8,'0');await write(text.encode(`0, ${pts}, ${pts}, ${String(packet.duration).padStart(8)}, ${String(packet.data.length).padStart(8)}, 0x${checksum}${packet.flags===3?', F=0x3':''}\n`));}
   else await write(packet.data);
   count++;
  }
  signal?.throwIfAborted();await output.commit();return count;
 }catch(error){try{await output.abort(error);}catch(cleanup){throw new AggregateError([error,cleanup],'Packed video mux and cleanup failed');}throw error;}
}
