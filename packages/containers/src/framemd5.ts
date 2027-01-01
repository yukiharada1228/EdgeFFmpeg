// SPDX-License-Identifier: LGPL-2.1-or-later
// Header and row layout of the framemd5 muxer: libavformat/framehash.c (ff_framehash_write_header) and
// libavformat/hashenc.c (framehash_write_packet) at pinned FFmpeg 946fcce0, for one PCM audio stream.
// See ../NOTICE-HASH.
import {muxerSoftware} from './reference-metadata.js';
import type {ReferenceMetadataProfile} from './reference-metadata.js';
import type {WriteHandle} from '@edge-ffmpeg/core';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {createDigest,digestHex} from './hash/digests.js';
import type {FrameCrcAudioFormat} from './framecrc.js';
export interface FrameMd5Options {readonly maxWriteBytes:number;readonly bitexact?:boolean;readonly metadataProfile?:ReferenceMetadataProfile;readonly signal?:AbortSignal}
const minInt64=-(1n<<63n),maxInt64=(1n<<63n)-1n;
const integer=(value:bigint|null)=>{if(value!==null&&(value<minInt64||value>maxInt64))throw new RangeError('Timestamp exceeds signed 64-bit range');return String(value??minInt64);};
/** framemd5 of a single PCM audio stream: every packet is one row with its own timestamps. Owns and commits (or aborts) the output. */
export async function muxFrameMd5(output:WriteHandle,format:FrameCrcAudioFormat,packets:AsyncIterable<MediaPacket>,options:FrameMd5Options):Promise<void>{
  try{
    const {maxWriteBytes,signal}=options;signal?.throwIfAborted();
    if(!Number.isSafeInteger(maxWriteBytes)||maxWriteBytes<1||!Number.isInteger(format.sampleRate)||format.sampleRate<1||format.sampleRate>2147483647||!/^pcm_[a-z0-9]+$/.test(format.codec)||!/^[a-zA-Z0-9 .()+_-]{1,128}$/.test(format.channelLayout))throw new RangeError('Invalid framemd5 audio parameters');
    const encoder=new TextEncoder();
    const write=async(text:string)=>{const bytes=encoder.encode(text);for(let offset=0;offset<bytes.length;offset+=maxWriteBytes){signal?.throwIfAborted();await output.write(bytes.subarray(offset,offset+maxWriteBytes));}};
    await write('#format: frame checksums\n#version: 2\n#hash: MD5\n'+(options.bitexact?'':`#software: ${muxerSoftware(options.metadataProfile)}\n`));
    await write(`#tb 0: 1/${format.sampleRate}\n#media_type 0: audio\n#codec_id 0: ${format.codec}\n#sample_rate 0: ${format.sampleRate}\n#channel_layout_name 0: ${format.channelLayout}\n#stream#, dts,        pts, duration,     size, hash\n`);
    for await(const packet of packets){
      signal?.throwIfAborted();
      const digest=createDigest('MD5')!;digest.update(packet.data,signal);
      await write(`0, ${integer(packet.dts).padStart(10)}, ${integer(packet.pts).padStart(10)}, ${integer(packet.duration??0n).padStart(8)}, ${String(packet.data.byteLength).padStart(8)}, ${digestHex(digest)}\n`);
    }
    signal?.throwIfAborted();await output.commit();
  }catch(error){
    try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'framemd5 mux failed and output abort failed');}
    throw error;
  }
}
