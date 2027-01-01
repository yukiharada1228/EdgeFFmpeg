// SPDX-License-Identifier: LGPL-2.1-or-later
// The native opus decoder (libavcodec/opus/dec.c through @edge-ffmpeg/avcodec) behind the shared decode.c discard
// rules of vorbis-frames.ts: avcodec_open2 from the OpusHead extradata, one frame per packet and the
// AV_CODEC_CAP_DELAY drain of the SILK resampler delay after the last packet. See NOTICE-OPUS.
import {ExecutionError} from '@edge-ffmpeg/core';
import {OpusDecoder,OpusError,OpusHeaderError} from '@edge-ffmpeg/avcodec';
import type {PacketAudioCodec,PacketAudioFrame} from './vorbis-frames.js';

/** OPUS_MAX_PACKET_DUR: no packet decodes to more than 120 ms. */
const OPUS_MAX_PACKET_SAMPLES=5760;
/** A frame holds its packet's samples plus the delayed ones: the SILK resampler delay (at most the 16-tap filter's half
 * length at 48 kHz) flushed on a mode or rate switch, and the other streams' sync buffer (below 32 samples). */
const DELAY_BOUND=96;
/** ff_vorbis_ch_layouts (channel mapping family 1). */
const VORBIS_LAYOUTS=[0x4n,0x3n,0x7n,0x33n,0x37n,0x3fn,0x70fn,0x63fn];
/** The opus decoder's channel layout for a parsed OpusHead. */
export function opusChannelMask(family:number,channels:number):bigint{
 if(family===0)return channels===1?0x4n:0x3n;
 return VORBIS_LAYOUTS[channels-1]!;
}
const translate=(error:unknown):unknown=>{
 if(error instanceof OpusHeaderError)return new ExecutionError(error.code==='invalid-data'?'invalid-data':'unsupported-command',error.code==='patch-welcome'?`Opus header not supported by the reference decoder (AVERROR_PATCHWELCOME): ${error.message}`:error.message);
 if(error instanceof OpusError)return new ExecutionError(error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);
 return error;
};
/** The opus decoder with its apply_phase_inv AVOption. */
export function opusPacketCodec(applyPhaseInv:boolean):PacketAudioCodec{
 return {
  label:'Opus',
  open(extradata,maxPacketSamples=OPUS_MAX_PACKET_SAMPLES){
   const decoder=new OpusDecoder(extradata,2,applyPhaseInv),header=decoder.header;
   const maxFrameSamples=Math.min(maxPacketSamples,OPUS_MAX_PACKET_SAMPLES)+DELAY_BOUND;
   const frame=(decoded:ReturnType<OpusDecoder['decode']>):PacketAudioFrame|null=>{
    if(!decoded)return null;
    // The frame bound is what the frame-preserving outputs (framecrc/framemd5, -frames) were admitted with.
    if(decoded.samples>maxFrameSamples)throw new OpusError('unsupported',`Opus frame of ${decoded.samples} samples exceeds the ${maxFrameSamples}-sample bound`);
    return {planes:decoded.planes,samples:decoded.samples};
   };
   return {sampleRate:decoder.sampleRate,channels:decoder.channels,channelMask:opusChannelMask(header.mappingFamily,header.channels),maxFrameSamples,
    decode:data=>frame(decoder.decode(data)),drain:()=>frame(decoder.decode(null))};
  },
  // avcodec_open2 failing in the decoder thread: "Error while opening decoder", AVERROR_INVALIDDATA (status 183).
  openError:error=>error instanceof OpusHeaderError&&error.code==='invalid-data'?new ExecutionError('invalid-data',`Error while opening decoder for input stream #0:0 : Invalid data found when processing input (${error.message.trim()})`,{exitCode:183}):null,
  // opus_decode_packet errors (AVERROR_INVALIDDATA, AVERROR_BUG): "Error submitting packet to decoder".
  isPacketError:error=>error instanceof OpusError&&error.code!=='unsupported',
  translate,
 };
}
