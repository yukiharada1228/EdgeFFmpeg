// SPDX-License-Identifier: LGPL-2.1-or-later
// Raw MPEG audio Layer II muxer adapted from the pinned FFmpeg 9.0.2 libavformat/rawenc.c (ff_mp2_muxer: ff_raw_write_packet,
// AVFMT_NOTIMESTAMPS, FF_OFMT_FLAG_MAX_ONE_OF_EACH | FF_OFMT_FLAG_ONLY_DEFAULT_CODECS) and the codec check of
// libavformat/mux.c init_muxer. See ../NOTICE-MP2-MUXER.
import type {WriteHandle} from '@edge-ffmpeg/core';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {containerRefusal,defineContainer} from './registry-descriptor.js';
import type {CodedAudioTotals} from './registry-descriptor.js';
export class Mp2MuxError extends Error {}
/** AVERROR(EINVAL): init_muxer's "%s muxer supports only codec %s for type %s" check of FF_OFMT_FLAG_ONLY_DEFAULT_CODECS. */
const einval=234;
export interface Mp2MuxOptions {readonly maxWriteBytes:number;readonly signal?:AbortSignal;
  /** The encoder's packet totals; the written byte count must equal dataBytes and the packet count packets. */
  readonly totals:CodedAudioTotals}
/**
 * ff_raw_write_packet: every packet's payload, in order, with no header, trailer or timestamps. Owns the output transaction:
 * commits after the last packet or aborts once on any failure.
 */
export async function muxMp2(output:WriteHandle,packets:AsyncIterable<MediaPacket>,options:Mp2MuxOptions):Promise<void>{
  try{
    const {maxWriteBytes,signal}=options,{packets:expectedPackets,dataBytes}={...options.totals};
    signal?.throwIfAborted();
    if(!Number.isSafeInteger(maxWriteBytes)||maxWriteBytes<1)throw new Mp2MuxError('Invalid mp2 write budget');
    if(typeof expectedPackets!=='bigint'||typeof dataBytes!=='bigint'||expectedPackets<0n||dataBytes<0n)throw new Mp2MuxError('Invalid mp2 stream totals');
    let written=0n,count=0n;
    for await(const packet of packets){
      signal?.throwIfAborted();
      if(packet.streamIndex!==0||!(packet.data instanceof Uint8Array)||!packet.data.length)throw new Mp2MuxError('Invalid mp2 packet');
      written+=BigInt(packet.data.length);count++;
      if(written>dataBytes||count>expectedPackets)throw new Mp2MuxError('mp2 packets exceed the planned stream');
      for(let offset=0;offset<packet.data.length;offset+=maxWriteBytes){signal?.throwIfAborted();await output.write(packet.data.subarray(offset,offset+maxWriteBytes));signal?.throwIfAborted();}
    }
    if(written!==dataBytes||count!==expectedPackets)throw new Mp2MuxError('mp2 packets differ from the planned stream');
    signal?.throwIfAborted();
    await output.commit();
  }catch(error){
    try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'mp2 output and abort failed');}
    throw error;
  }
}
/** Output-only raw mp2 (-f mp2, .mp2/.m2a/.mpa). Its default and only codec is mp2 (the mp2 encoder without -c:a). */
export const mp2=defineContainer({
  name:'mp2',
  mux:{label:'mp2',extensions:['.mp2','.m2a','.mpa'],defaultCodec:'mp2',supports:codec=>codec==='mp2',scratchBytes:0,dropsMetadata:true,
    refuse:()=>containerRefusal('mp2 muxer supports only codec mp2 for type audio',einval),
    validate:({coded})=>{if(!coded?.variable)throw containerRefusal('mp2 output requires the mp2 encoder');},
    write:(output,{coded},packets,{maxWriteBytes,signal})=>muxMp2(output,packets,{maxWriteBytes,signal,totals:coded!.variable!})}
});
