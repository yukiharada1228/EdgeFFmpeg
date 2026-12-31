// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped adaptation of the pinned FFmpeg 9.0.2 audio encode framing for adpcm_ima_wav: fftools buffersink frames of
// exactly frame_size samples, libavcodec/encode.c pad_last_frame (silence padding of a short last frame, its
// AV_FRAME_DATA_SKIP_SAMPLES discard count) and encode_set_packet_props (pts, duration from the frame, AV_PKT_DATA_SKIP_SAMPLES).
// See ../../avcodec/NOTICE-IMA-WAV-ENCODER.
import {ExecutionError} from '@edge-ffmpeg/core';
import {createImaWavEncoder,imaWavEncoderGeometry,ImaWavEncodeError} from '@edge-ffmpeg/avcodec';
import type {ImaWavEncoderGeometry} from '@edge-ffmpeg/avcodec';
import type {MediaPacket,PacketSideData} from '@edge-ffmpeg/avutil';
export interface ImaWavPacketOptions {
 readonly channels:number;readonly sampleRate:number;readonly blockSize:number;
 /** Timestamp of the first sample in 1/sampleRate units. */
 readonly startPts:bigint;
 /** Exact number of samples the PCM packets carry; checked at the end. */
 readonly samples:bigint;
 readonly signal?:AbortSignal;
}
/** Native geometry, refusing what adpcm_encode_init refuses (AVERROR(EINVAL), exit 234) before any output exists. */
export function planImaWavEncoder(blockSize:number,channels:number,sampleRate:number):ImaWavEncoderGeometry{
 try{return imaWavEncoderGeometry(blockSize,channels,sampleRate);}
 catch(error){
  if(error instanceof ImaWavEncodeError&&error.message==='block size must be power of 2')throw new ExecutionError('invalid-arguments','adpcm_ima_wav: block size must be power of 2',{exitCode:234});
  throw new ExecutionError('unsupported-command',error instanceof Error?error.message:String(error));
 }
}
/** AV_PKT_DATA_SKIP_SAMPLES payload: le32 skip, le32 discard padding, u8 skip reason, u8 discard reason. */
function skipSamples(discard:number):PacketSideData{
 const data=new Uint8Array(10);new DataView(data.buffer).setUint32(4,discard,true);
 return Object.freeze({type:'skip_samples' as const,data});
}
/**
 * Regroups contiguous packed s16le PCM packets (the pcm_s16le encoding of the converted frames, i.e. the s16p samples the
 * native encoder receives, interleaved) into frame_size blocks and encodes each. Every packet is block_align bytes;
 * pts = dts = startPts + index * frame_size, duration frame_size. The short last frame is padded with silence: its packet
 * keeps the unpadded duration and carries skip-samples side data with discard = frame_size - duration.
 */
export async function* encodeImaWavPackets(pcm:AsyncIterable<MediaPacket>,options:ImaWavPacketOptions):AsyncIterable<MediaPacket>{
 const {channels,sampleRate,blockSize,startPts,samples,signal}=options;
 const encoder=createImaWavEncoder({channels,sampleRate,blockSize}),{frameSize}=encoder.geometry;
 const planes=Array.from({length:channels},()=>new Int16Array(frameSize)),timeBase={num:1n,den:BigInt(sampleRate)};
 let fill=0,emitted=0n,received=0n;
 const packet=(duration:number,sideData?:readonly PacketSideData[]):MediaPacket=>{
  const pts=startPts+emitted;emitted+=BigInt(duration);
  return {streamIndex:0,data:encoder.encodeFrame(planes,signal),pts,dts:pts,duration:BigInt(duration),timeBase:{...timeBase},flags:1,...(sideData?{sideData}:{})};
 };
 for await(const chunk of pcm){
  signal?.throwIfAborted();
  const data=chunk.data,frameBytes=2*channels;
  if(data.length%frameBytes!==0)throw new ExecutionError('execution-failed','Unaligned s16 PCM before adpcm_ima_wav encoding');
  const view=new DataView(data.buffer,data.byteOffset,data.byteLength),count=data.length/frameBytes;
  received+=BigInt(count);
  if(received>samples)throw new ExecutionError('execution-failed','adpcm_ima_wav input exceeds the planned sample count');
  for(let i=0;i<count;){
   const take=Math.min(count-i,frameSize-fill);
   for(let ch=0;ch<channels;ch++){const plane=planes[ch]!;for(let n=0;n<take;n++)plane[fill+n]=view.getInt16(((i+n)*channels+ch)*2,true);}
   fill+=take;i+=take;
   if(fill===frameSize){yield packet(frameSize);fill=0;}
  }
 }
 if(fill>0){
  for(const plane of planes)plane.fill(0,fill);
  yield packet(fill,[skipSamples(frameSize-fill)]);
 }
 if(received!==samples||emitted!==samples)throw new ExecutionError('execution-failed','adpcm_ima_wav output differs from its planned sample count');
}
