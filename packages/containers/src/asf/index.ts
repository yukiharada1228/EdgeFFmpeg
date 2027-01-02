// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of libavformat/asfdec_f.c (the default `asf` demuxer; pinned FFmpeg 946fcce0). See NOTICE-ASF.
import type {ReadHandle} from '@edge-ffmpeg/core';
import {AsfError,AsfIo} from './io.js';
import {asfGuids,sameGuid} from './guids.js';
import {readAsfHeader} from './header.js';
import type {AsfHeader} from './header.js';
import {AsfPacketReader} from './packets.js';
export {AsfError} from './io.js';
export type {AsfErrorCode} from './io.js';
export type {AsfHeader,AsfStreamHeader,AsfRational,AsfStreamState,AsfPayloadExtension} from './header.js';
export type {AsfRawPacket} from './packets.js';
export {AsfPacketReader} from './packets.js';
export {asfCodecLongNames,audioFrameDuration as asfAudioFrameDuration,bitsPerSample as asfBitsPerSample} from './codecs.js';
export type {AsfCodec,AsfAudioCodec,AsfVideoCodec} from './codecs.js';
export interface AsfOpenOptions {readonly maxReadBytes:number;readonly maxHeaderBytes:number;readonly maxPacketBytes:number;readonly signal?:AbortSignal}
export interface AsfInput {readonly header:AsfHeader;readonly size:bigint;
  /** A fresh asf_read_packet state positioned at the first data packet. */
  packets():AsfPacketReader}
/** asf_probe: AVPROBE_SCORE_MAX when the input starts with the ASF header object GUID, 0 otherwise. Reads at most 16 bytes. */
export async function probeAsf(source:ReadHandle,maxReadBytes:number,signal?:AbortSignal):Promise<boolean>{
  if(source.size<16n)return false;
  const io=new AsfIo(source,maxReadBytes,signal,16);
  return sameGuid(await io.read(16),asfGuids.header);
}
/** Reads and validates the whole header; packet payloads stay in the source until packets() is iterated. */
export async function openAsf(source:ReadHandle,options:AsfOpenOptions):Promise<AsfInput>{
  const {maxReadBytes,maxHeaderBytes,maxPacketBytes,signal}=options;signal?.throwIfAborted();
  for(const [name,value] of [['maxHeaderBytes',maxHeaderBytes],['maxPacketBytes',maxPacketBytes]] as const)if(!Number.isSafeInteger(value)||value<1)throw new AsfError('resource-limit',`Invalid ASF ${name}`);
  const retained=Object.freeze({size:source.size,readAt:source.readAt.bind(source)});
  const header=await readAsfHeader(new AsfIo(retained,maxReadBytes,signal),{maxReadBytes,maxHeaderBytes,...(signal?{signal}:{})});
  return Object.freeze({header,size:retained.size,packets:()=>new AsfPacketReader(new AsfIo(retained,maxReadBytes,signal),header,{maxPacketBytes,...(signal?{signal}:{})})});
}
