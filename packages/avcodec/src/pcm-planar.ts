/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 adaptation of the planar entries of libavcodec/pcm.c: pcm_encode_frame's ENCODE_PLANAR and
 * memcpy-per-plane branches and pcm_decode_frame's DECODE_PLANAR branches (with its packet size check) for
 * pcm_s8_planar, pcm_s16le_planar, pcm_s16be_planar, pcm_s24le_planar and pcm_s32le_planar. Each packet holds every
 * sample of channel 0, then of channel 1 and so on, in the byte representation of the packed codec of the same name.
 * See ../NOTICE-PCM-DVD-BLURAY and ../COPYING.LGPLv2.1.
 */
import type {PcmCodec,PlanarPcmCodec} from '@edge-ffmpeg/avutil';
export class PcmPlanarError extends Error {
 constructor(readonly code:'invalid-argument'|'invalid-data',message:string){super(message);this.name='PcmPlanarError';}
}
/** The packed codec whose per-sample bytes each planar codec writes (same sample format, same bias and byte order). */
export const PLANAR_PCM_PACKED:Readonly<Record<PlanarPcmCodec,PcmCodec>>=Object.freeze({pcm_s8_planar:'pcm_s8',pcm_s16le_planar:'pcm_s16le',pcm_s16be_planar:'pcm_s16be',pcm_s24le_planar:'pcm_s24le',pcm_s32le_planar:'pcm_s32le'});
/** Coded bytes per sample (bits_per_coded_sample / 8). */
export const PLANAR_PCM_SAMPLE_BYTES:Readonly<Record<PlanarPcmCodec,number>>=Object.freeze({pcm_s8_planar:1,pcm_s16le_planar:2,pcm_s16be_planar:2,pcm_s24le_planar:3,pcm_s32le_planar:4});
export function isPlanarPcmCodec(codec:string):codec is PlanarPcmCodec{return Object.hasOwn(PLANAR_PCM_PACKED,codec);}
/**
 * pcm_encode_frame for a planar codec, given the same frame encoded by the packed codec: the packet is the packed bytes
 * regrouped by channel (n = nb_samples per channel, channel c at c * n * sample_size).
 */
export function deinterleavePcm(packed:Uint8Array,channels:number,sampleBytes:number):Uint8Array{
 const frameBytes=channels*sampleBytes;
 if(!Number.isInteger(channels)||channels<1||!Number.isInteger(sampleBytes)||sampleBytes<1||packed.length%frameBytes!==0)throw new PcmPlanarError('invalid-argument','Unaligned packed PCM before planar encoding');
 if(channels===1)return packed.slice();
 const samples=packed.length/frameBytes,planeBytes=samples*sampleBytes,out=new Uint8Array(packed.length);
 for(let c=0;c<channels;c++){
  const base=c*planeBytes;
  for(let n=0;n<samples;n++){const from=n*frameBytes+c*sampleBytes,to=base+n*sampleBytes;for(let b=0;b<sampleBytes;b++)out[to+b]=packed[from+b]!;}
 }
 return out;
}
/**
 * pcm_decode_frame for a planar codec, returned as the packed codec's bytes of the decoded frame: a packet that is not a
 * whole number of sample frames is truncated to them, and one shorter than a sample frame is AVERROR_INVALIDDATA with
 * native's message.
 */
export function interleavePlanarPcm(packet:Uint8Array,channels:number,sampleBytes:number):Uint8Array{
 if(!Number.isInteger(channels)||channels<1||!Number.isInteger(sampleBytes)||sampleBytes<1)throw new PcmPlanarError('invalid-argument','Invalid number of channels');
 const frameBytes=channels*sampleBytes;
 let size=packet.length;
 if(size%frameBytes){
  if(size<frameBytes)throw new PcmPlanarError('invalid-data',`Invalid PCM packet, data has size ${size} but at least a size of ${frameBytes} was expected`);
  size-=size%frameBytes;
 }
 const samples=size/frameBytes,planeBytes=samples*sampleBytes,out=new Uint8Array(size);
 for(let c=0;c<channels;c++){
  const base=c*planeBytes;
  for(let n=0;n<samples;n++){const to=n*frameBytes+c*sampleBytes,from=base+n*sampleBytes;for(let b=0;b<sampleBytes;b++)out[to+b]=packet[from+b]!;}
 }
 return out;
}
