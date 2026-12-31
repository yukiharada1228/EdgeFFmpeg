// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of libavformat/nullenc.c (pinned FFmpeg 946fcce0). See ../../NOTICE-HASH.
import type {WriteHandle} from '@edge-ffmpeg/core';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {defineContainer} from '../registry-descriptor.js';
import type {ContainerMuxer} from '../registry-descriptor.js';
class NullMuxError extends Error {}
/**
 * null_write_packet discards every packet. The muxer is AVFMT_NOFILE, so the backend never opens the output URL; the packets
 * are still drained so decode, filter and encode failures surface as they do natively. The handle is never written.
 */
export async function muxNull(output:WriteHandle,packets:AsyncIterable<MediaPacket>,signal?:AbortSignal):Promise<void>{
  try{
    signal?.throwIfAborted();
    for await(const packet of packets){signal?.throwIfAborted();if(packet.streamIndex!==0)throw new NullMuxError('Invalid null muxer packet');}
    signal?.throwIfAborted();
    await output.commit();
  }catch(error){
    try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'Null muxer output and abort failed');}
    throw error;
  }
}
/** Registered by `export {nullMuxer as null} from './hash/null-mux.js';` in registry.ts. Audio default AV_NE(PCM_S16BE, PCM_S16LE): little-endian hosts. */
const mux:ContainerMuxer={label:'null',defaultCodec:'pcm_s16le',supports:()=>true,scratchBytes:0,dropsMetadata:true,noFile:true,
  write:(output,_stream,packets,{signal})=>muxNull(output,packets,signal)};
export const nullMuxer=defineContainer({name:'null',mux});
