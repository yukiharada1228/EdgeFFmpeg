/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavcodec/adpcmenc.c adaptation: the ADPCM_IMA_WAV
 * encoder (adpcm_encode_init geometry, adpcm_ima_compress_sample and the
 * non-trellis adpcm_encode_frame path) with libavcodec/adpcm_data.c tables.
 * See ../NOTICE-IMA-WAV-ENCODER and ../COPYING.LGPLv2.1.
 */
import {imaCompressSample} from './adpcm-tables.js';
export class ImaWavEncodeError extends Error {
 constructor(readonly code:'invalid-argument'|'invalid-data'|'resource-limit',message:string){super(message);}
}
/** The block_size AVOption range (AV_OPT_TYPE_INT, default 1024). */
export const IMA_WAV_BLOCK_SIZE_MIN=32,IMA_WAV_BLOCK_SIZE_MAX=8192,IMA_WAV_BLOCK_SIZE_DEFAULT=1024;
export interface ImaWavEncoderGeometry {
 /** avctx->frame_size: samples per channel in one block. */
 readonly frameSize:number;
 /** avctx->block_align: bytes of every packet. */
 readonly blockAlign:number;
 /** avctx->bit_rate: block_align * 8 * sample_rate / frame_size (int64 division). */
 readonly bitRate:bigint;
}
/**
 * adpcm_encode_init for ADPCM_IMA_WAV. The block size must be a power of two (native "block size must be power of 2",
 * AVERROR(EINVAL)); the AVOption range 32..8192 is the caller's option parser's concern but is checked here too.
 */
export function imaWavEncoderGeometry(blockSize:number,channels:number,sampleRate:number):ImaWavEncoderGeometry{
 if(!Number.isSafeInteger(channels)||channels<1||channels>2)throw new ImaWavEncodeError('invalid-argument','adpcm_ima_wav encodes mono or stereo only');
 if(!Number.isSafeInteger(sampleRate)||sampleRate<1||sampleRate>2147483647)throw new ImaWavEncodeError('invalid-argument','Invalid adpcm_ima_wav sample rate');
 if(!Number.isSafeInteger(blockSize)||blockSize<IMA_WAV_BLOCK_SIZE_MIN||blockSize>IMA_WAV_BLOCK_SIZE_MAX)throw new ImaWavEncodeError('invalid-argument','Invalid adpcm_ima_wav block size');
 if(blockSize&(blockSize-1))throw new ImaWavEncodeError('invalid-argument','block size must be power of 2');
 // (block_size - 4 * channels) * 8 / (4 * channels) + 1: one nibble per sample after the 4-byte channel headers.
 const frameSize=Math.trunc((blockSize-4*channels)*8/(4*channels))+1;
 return Object.freeze({frameSize,blockAlign:blockSize,bitRate:BigInt(blockSize)*8n*BigInt(sampleRate)/BigInt(frameSize)});
}
interface ChannelStatus {prevSample:number;stepIndex:number}
/** adpcm_ima_compress_sample (shared with adpcm_swf). */
const compressSample=imaCompressSample;
export interface ImaWavEncoder {
 readonly channels:number;
 readonly geometry:ImaWavEncoderGeometry;
 /**
  * Encodes one frame of exactly frameSize samples per channel (the caller pads a short last frame with silence, as
  * encode.c pad_last_frame does). planes[c] holds the channel's int16 samples. Returns a fresh block_align packet.
  */
 encodeFrame(planes:readonly Int16Array[],signal?:AbortSignal):Uint8Array;
}
/**
 * Stateful ADPCM_IMA_WAV encoder (non-trellis). Each block restarts the predictor from its first sample, but the step index
 * carries over between blocks exactly as ADPCMChannelStatus does (zero-initialised priv_data).
 */
export function createImaWavEncoder(options:{readonly channels:number;readonly sampleRate:number;readonly blockSize?:number}):ImaWavEncoder{
 const channels=options.channels,geometry=imaWavEncoderGeometry(options.blockSize??IMA_WAV_BLOCK_SIZE_DEFAULT,channels,options.sampleRate);
 const status:ChannelStatus[]=Array.from({length:channels},()=>({prevSample:0,stepIndex:0}));
 const {frameSize,blockAlign}=geometry,blocks=Math.trunc((frameSize-1)/8);
 return Object.freeze({channels,geometry,encodeFrame(planes:readonly Int16Array[],signal?:AbortSignal):Uint8Array{
  signal?.throwIfAborted();
  if(!Array.isArray(planes)||planes.length!==channels||planes.some(plane=>!(plane instanceof Int16Array)||plane.length!==frameSize))throw new ImaWavEncodeError('invalid-data','adpcm_ima_wav frames must hold frame_size samples per channel');
  const out=new Uint8Array(blockAlign);
  let dst=0;
  for(let ch=0;ch<channels;ch++){
   const state=status[ch]!,first=planes[ch]![0]!;
   state.prevSample=first;
   out[dst++]=first&255;out[dst++]=(first>>8)&255;
   out[dst++]=state.stepIndex;out[dst++]=0;
  }
  // Stereo: 4 bytes (8 samples) for left, then 4 bytes for right, per group.
  for(let i=0;i<blocks;i++){
   if((i&255)===0)signal?.throwIfAborted();
   for(let ch=0;ch<channels;ch++){
    const state=status[ch]!,plane=planes[ch]!,base=1+i*8;
    for(let j=0;j<8;j+=2){
     const low=compressSample(state,plane[base+j]!);
     out[dst++]=low|(compressSample(state,plane[base+j+1]!)<<4);
    }
   }
  }
  if(dst!==blockAlign)throw new ImaWavEncodeError('invalid-data','adpcm_ima_wav block geometry mismatch');
  return out;
 }});
}
