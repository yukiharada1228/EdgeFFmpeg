// SPDX-License-Identifier: LGPL-2.1-or-later
// framemd5 output of one PCM audio stream, following the pinned FFmpeg 9.0.2 libavformat/hashenc.c (framehash_write_header,
// framehash_write_packet with the MD5 hash) and libavformat/framehash.c (ff_framehash_write_header). Packet timestamps and
// durations are written as given: the caller supplies the encoder packets Native would mux. See ../NOTICE-HASH and ../NOTICE-WMA.
import type {WriteHandle} from '@edge-ffmpeg/core';
import type {MediaPacket,PcmCodec} from '@edge-ffmpeg/avutil';
import {createDigest,digestHex} from './hash/digests.js';
import {muxerSoftware} from './reference-metadata.js';
import type {ReferenceMetadataProfile} from './reference-metadata.js';

export class FrameMd5Error extends Error {}
export interface FrameMd5AudioFormat {readonly codec:PcmCodec;readonly sampleRate:number;readonly channelLayout:string}
export interface FrameMd5Options {readonly maxWriteBytes:number;readonly bitexact?:boolean;readonly metadataProfile?:ReferenceMetadataProfile;readonly signal?:AbortSignal}
const minInt64=-(1n<<63n),maxInt64=(1n<<63n)-1n;
const integer=(value:bigint|null)=>{if(value!==null&&(value<minInt64||value>maxInt64))throw new FrameMd5Error('Timestamp exceeds signed 64-bit range');return String(value??minInt64);};

/** framemd5 of a single PCM audio stream: every packet is one row with its own timestamps. Owns and commits (or aborts) the output. */
export async function muxFrameMd5(output:WriteHandle,format:FrameMd5AudioFormat,packets:AsyncIterable<MediaPacket>,options:FrameMd5Options):Promise<void>{
 try{
  const {maxWriteBytes,signal}=options;
  signal?.throwIfAborted();
  if(!Number.isSafeInteger(maxWriteBytes)||maxWriteBytes<1||!Number.isInteger(format.sampleRate)||format.sampleRate<1||format.sampleRate>2147483647||!/^pcm_[a-z0-9]+$/.test(format.codec)||!/^[a-zA-Z0-9 .()+_-]{1,128}$/.test(format.channelLayout))throw new FrameMd5Error('Invalid framemd5 output parameters');
  const software=muxerSoftware(options.metadataProfile),encoder=new TextEncoder();
  const write=async(text:string)=>{const bytes=encoder.encode(text);for(let at=0;at<bytes.length;at+=maxWriteBytes){signal?.throwIfAborted();await output.write(bytes.subarray(at,at+maxWriteBytes));signal?.throwIfAborted();}};
  let head='#format: frame checksums\n#version: 2\n#hash: MD5\n';
  if(!options.bitexact)head+=`#software: ${software}\n`;
  head+=`#tb 0: 1/${format.sampleRate}\n#media_type 0: audio\n#codec_id 0: ${format.codec}\n#sample_rate 0: ${format.sampleRate}\n#channel_layout_name 0: ${format.channelLayout}\n#stream#, dts,        pts, duration,     size, hash\n`;
  await write(head);
  for await(const packet of packets){
   signal?.throwIfAborted();
   if(packet.streamIndex!==0||packet.timeBase.num!==1n||packet.timeBase.den!==BigInt(format.sampleRate)||packet.data.length>0x7fffffff)throw new FrameMd5Error('Invalid framemd5 packet');
   const digest=createDigest('MD5')!;digest.update(packet.data,signal);
   const flags=packet.flags===1?'':`, F=0x${packet.flags.toString(16).toUpperCase()}`;
   await write(`0, ${integer(packet.dts).padStart(10)}, ${integer(packet.pts).padStart(10)}, ${integer(packet.duration??0n).padStart(8)}, ${String(packet.data.length).padStart(8)}, ${digestHex(digest)}${flags}\n`);
  }
  signal?.throwIfAborted();
  await output.commit();
 }catch(error){
  try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'framemd5 output and abort failed');}
  throw error;
 }
}
