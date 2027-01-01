// SPDX-License-Identifier: LGPL-2.1-or-later
// FLV output of the finite PCM backend: pcm_s16le and pcm_u8 (encoded or copied) in the flv muxer of pinned FFmpeg
// 9.0.2 libavformat/flvenc.c (946fcce07b6dcd0331c8cc609192aeff5e1924f8), timed as fftools/ffmpeg_mux.c mux_fixup_ts
// does (av_rescale_delta for copied audio, av_packet_rescale_ts for encoded audio, into the 1/1000 stream time base)
// with the encoder metadata libavformat/mux.c sets. See ../../NOTICE-FLV.
import type {AudioOutputCodec,MediaPacket} from '@edge-ffmpeg/avutil';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {WriteHandle} from '@edge-ffmpeg/core';
import {containerRefusal,defineContainer} from '../registry-descriptor.js';
import type {ContainerFraming,ContainerMuxOptions,ContainerOutputStream} from '../registry-descriptor.js';
import {regroupPcmPackets} from '../matroska/pcm.js';
import {FlvMuxer,FlvMuxError,flvAudioFlags} from './mux.js';
import type {FlvMuxStream} from './mux.js';

/** LIBAVFORMAT_IDENT of the pinned reference. */
const LAVF_IDENT='Lavf63.1.102';
export type FlvPcmCodec='pcm_s16le'|'pcm_u8';
export const supportsFlvPcm=(codec:AudioOutputCodec):codec is FlvPcmCodec=>codec==='pcm_s16le'||codec==='pcm_u8';
const bytesPerSample=(codec:FlvPcmCodec)=>codec==='pcm_s16le'?2:1;

/** rescale with AV_ROUND_NEAR_INF (halves away from zero) for non-negative operands. */
function rescaleNear(value:bigint,num:bigint,den:bigint):bigint{
  const product=value*num;if(product<0n)return -rescaleNear(-value,num,den);
  return (product+den/2n)/den;
}
export function validateFlvPcm(stream:ContainerOutputStream,framing?:ContainerFraming):void{
  if(!supportsFlvPcm(stream.codec))throw containerRefusal(`FLV muxer does not support ${stream.codec}`);
  if(stream.retimed)throw containerRefusal('FLV output after asetpts retiming is not implemented: its packet timestamps are not modeled');
  if(!framing)throw containerRefusal('FLV PCM output needs the native packet framing');
  if(stream.channels!==1&&stream.channels!==2)throw containerRefusal('FLV PCM output with more than two channels (a multichannel configuration tag) is not implemented');
  const flags=flvAudioFlags({codec:stream.codec,sampleRate:stream.sampleRate,channels:stream.channels});
  // flv_init logs get_audio_flags' error and "Audio codec ... not compatible with flv", then avformat_write_header fails
  // with AVERROR(ENOSYS).
  if(typeof flags==='string')throw new ExecutionError('invalid-data','Could not write header (incorrect codec parameters ?): Function not implemented',{exitCode:178});
}

/** The Native packets of the selected range with their FLV timestamps and durations in ms (before avoid_negative_ts). */
async function* timedPackets(packets:AsyncIterable<MediaPacket>,stream:ContainerOutputStream&{codec:FlvPcmCodec},framing:ContainerFraming,signal?:AbortSignal):AsyncGenerator<{data:Uint8Array;ts:bigint;duration:bigint}>{
  const sr=BigInt(stream.sampleRate),align=stream.channels*bytesPerSample(stream.codec);
  for await(const packet of regroupPcmPackets(packets,framing,stream.sampleRate,signal)){
    const samples=BigInt(packet.data.length/align);
    // Copy: av_rescale_delta(1/sr, pts, 1/sr, ..., 1/1000) takes its plain av_rescale_q branch because the input time base
    // is not coarser than 1/1000 (sample rates of 1000 Hz and up); encode: av_packet_rescale_ts. Both round to nearest.
    const ts=rescaleNear(packet.pts??0n,1000n,sr);
    yield {data:packet.data,ts,duration:rescaleNear(packet.duration??samples,1000n,sr)};
  }
}
/** Zero-filled contiguous chunks covering the range, so the measuring pass sees the same packet boundaries without reading the input twice. */
async function* silentChunks(framing:ContainerFraming,align:number,sampleRate:number):AsyncGenerator<MediaPacket>{
  const timeBase={num:1n,den:BigInt(sampleRate)},step=BigInt(Math.max(1,Math.floor(65536/align)));
  for(let at=0n;at<framing.sampleCount;){const count=framing.sampleCount-at<step?framing.sampleCount-at:step;yield {streamIndex:0,data:new Uint8Array(Number(count)*align),pts:at,dts:at,duration:count,timeBase,flags:1};at+=count;}
}

/** The PCM backend's encoded (or copied) pcm_s16le/pcm_u8 stream in a one-stream FLV file. */
export async function writeFlvPcm(output:WriteHandle,stream:ContainerOutputStream,packets:AsyncIterable<MediaPacket>,options:ContainerMuxOptions):Promise<void>{
  try{
    if(!supportsFlvPcm(stream.codec)||!options.framing)throw containerRefusal(`FLV muxer does not support ${stream.codec}`);
    const codec=stream.codec,framing=options.framing,align=stream.channels*bytesPerSample(codec);
    const muxStream:FlvMuxStream={kind:'audio',codec,extradata:null,bitRate:BigInt(stream.sampleRate)*BigInt(align)*8n,sampleRate:stream.sampleRate,channels:stream.channels};
    // libavformat/mux.c: the WAV/raw input carries no global metadata but its software tag, which "encoder" replaces.
    const metadata=stream.bitexact?[]:[{key:'encoder',value:LAVF_IDENT}];
    const measure=new FlvMuxer([muxStream],{metadata,final:null});
    measure.header();
    const typed={...stream,codec};
    let first:bigint|null=null;
    for await(const packet of timedPackets(silentChunks(framing,align,stream.sampleRate),typed,framing,options.signal)){
      if(first===null)first=packet.ts<0n?-packet.ts:0n;
      measure.packet(0,packet.data.length,packet.ts+first,packet.ts+first,packet.duration,true);
    }
    measure.trailer();
    const muxer=new FlvMuxer([muxStream],{metadata,final:{duration:measure.duration,fileSize:measure.bytes}});
    const write=async(bytes:Uint8Array)=>{for(let at=0;at<bytes.length;at+=options.maxWriteBytes){options.signal.throwIfAborted();await output.write(bytes.subarray(at,at+options.maxWriteBytes));}};
    await write(muxer.header());
    let offset:bigint|null=null;
    for await(const packet of timedPackets(packets,typed,framing,options.signal)){
      if(offset===null)offset=packet.ts<0n?-packet.ts:0n;
      await write(muxer.packet(0,packet.data,packet.ts+offset,packet.ts+offset,packet.duration,true));
    }
    await write(muxer.trailer());
    if(muxer.bytes!==measure.bytes)throw new FlvMuxError('FLV PCM output changed between passes',234,'packet');
    options.signal.throwIfAborted();await output.commit();
  }catch(error){
    try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'FLV mux failed and output abort failed');}
    throw error;
  }
}

/** Output-only FLV (libavformat/flvenc.c, -f flv or .flv) for pcm_s16le and pcm_u8; see NOTICE-FLV. */
export const flv=defineContainer({
  name:'flv',
  mux:{label:'FLV',extensions:['.flv'],defaultCodec:'pcm_s16le',nativeDefaultCodec:'adpcm_swf',supports:supportsFlvPcm,scratchBytes:1024,
    refuse:codec=>containerRefusal(`FLV muxer does not support ${codec}`),
    validate:validateFlvPcm,
    write:writeFlvPcm}
});
