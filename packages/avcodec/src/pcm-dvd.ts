/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 adaptation of libavcodec/pcm-dvdenc.c (pcm_dvd_encode_init, pcm_dvd_encode_frame) and
 * libavcodec/pcm-dvd.c (pcm_dvd_parse_header, pcm_dvd_decode_samples, pcm_dvd_decode_frame with its leftover-sample
 * reassembly): the LPCM audio of DVD-Video private stream 1 substreams 0xa0-0xa7.
 * See ../NOTICE-PCM-DVD-BLURAY and ../COPYING.LGPLv2.1.
 */
export class PcmDvdError extends Error {
 constructor(readonly code:'invalid-argument'|'invalid-data'|'unsupported',message:string){super(message);this.name='PcmDvdError';}
}
/** CODEC_SAMPLERATES of ff_pcm_dvd_encoder. */
export const PCM_DVD_ENCODER_SAMPLE_RATES:readonly number[]=Object.freeze([48000,96000]);
/** CODEC_CH_LAYOUTS of ff_pcm_dvd_encoder as channel masks: mono, stereo, 5.1 (FL FR FC LFE SL SR) and 7.1. */
export const PCM_DVD_ENCODER_LAYOUTS:readonly number[]=Object.freeze([0x4,0x3,0x60f,0x63f]);
/** pcm_dvd_encode_init: everything the encoder derives from the sample format, channel count and rate. */
export interface PcmDvdEncoderGeometry {
 readonly sampleFormat:'s16'|'s32';readonly channels:number;readonly sampleRate:number;
 /** avctx->bits_per_coded_sample: 16 for s16, 24 for s32. */
 readonly bitsPerCodedSample:16|24;
 /** avctx->block_align: channels * bits_per_coded_sample / 8. */
 readonly blockAlign:number;
 /** avctx->bit_rate: block_align * 8 * sample_rate. */
 readonly bitRate:number;
 /** avctx->frame_size: 2008 / block_size (16-bit) or FFALIGN(2008 / block_size, samples_per_block). */
 readonly frameSize:number;
 readonly blockSize:number;readonly samplesPerBlock:number;readonly groupsPerBlock:number;
 /** The 3-byte LPCM header written in front of every packet (0x0c, quant/freq/channels, 0x80). */
 readonly header:Uint8Array;
}
/**
 * pcm_dvd_encode_init. The rate, layout and sample format lists are checked by avcodec_open2 before init (the callers
 * negotiate them); init itself fails only with "Too big bitrate: reduce sample rate, bitdepth or channels." (EINVAL).
 */
export function pcmDvdEncoderGeometry(sampleFormat:'s16'|'s32',channels:number,sampleRate:number):PcmDvdEncoderGeometry{
 if(!PCM_DVD_ENCODER_SAMPLE_RATES.includes(sampleRate))throw new PcmDvdError('unsupported',`pcm_dvd encodes 48000 or 96000 Hz, not ${sampleRate}`);
 if(!Number.isInteger(channels)||channels<1||channels>8)throw new PcmDvdError('unsupported',`pcm_dvd encodes 1 to 8 channels, not ${channels}`);
 const freq=sampleRate===48000?0:1,quant=sampleFormat==='s16'?0:2;
 const bitsPerCodedSample=(16+quant*4) as 16|24,blockAlign=channels*bitsPerCodedSample/8,bitRate=blockAlign*8*sampleRate;
 if(bitRate>9800000)throw new PcmDvdError('invalid-argument','Too big bitrate: reduce sample rate, bitdepth or channels.');
 let blockSize:number,samplesPerBlock:number,groupsPerBlock=0,frameSize:number;
 if(sampleFormat==='s16'){samplesPerBlock=1;blockSize=channels*2;frameSize=Math.trunc(2008/blockSize);}
 else{
  if(channels===1||channels===2||channels===4){blockSize=4*bitsPerCodedSample/8;samplesPerBlock=4/channels;groupsPerBlock=1;}
  else if(channels===8){blockSize=8*bitsPerCodedSample/8;samplesPerBlock=1;groupsPerBlock=2;}
  else{blockSize=4*channels*bitsPerCodedSample/8;samplesPerBlock=4;groupsPerBlock=channels;}
  const base=Math.trunc(2008/blockSize);frameSize=Math.ceil(base/samplesPerBlock)*samplesPerBlock;
 }
 const header=Uint8Array.of(0x0c,(quant<<6)|(freq<<4)|(channels-1),0x80);
 return Object.freeze({sampleFormat,channels,sampleRate,bitsPerCodedSample,blockAlign,bitRate,frameSize,blockSize,samplesPerBlock,groupsPerBlock,header});
}
/**
 * pcm_dvd_encode_frame for one frame of interleaved samples (Int16Array for s16, Int32Array for s32; nbSamples per
 * channel). The packet is (nb_samples / samples_per_block) * block_size + 3 bytes: a 24-bit frame that is not a whole
 * number of blocks keeps only its whole blocks (the trailing samples are dropped, as natively).
 */
export function encodePcmDvdFrame(geometry:PcmDvdEncoderGeometry,samples:Int16Array|Int32Array,nbSamples:number):Uint8Array{
 const {channels,blockSize,samplesPerBlock,groupsPerBlock}=geometry;
 if(!Number.isInteger(nbSamples)||nbSamples<1||samples.length<nbSamples*channels)throw new PcmDvdError('invalid-argument','Invalid pcm_dvd frame');
 const blocks=Math.trunc(nbSamples/samplesPerBlock),out=new Uint8Array(blocks*blockSize+3);
 out.set(geometry.header,0);
 let o=3;
 const be16=(value:number)=>{out[o++]=(value>>8)&0xff;out[o++]=value&0xff;};
 if(geometry.sampleFormat==='s16'){
  if(!(samples instanceof Int16Array))throw new PcmDvdError('invalid-argument','pcm_dvd s16 frames carry Int16Array samples');
  for(let i=0,n=nbSamples*channels;i<n;i++)be16(samples[i]!);
  return out;
 }
 if(!(samples instanceof Int32Array))throw new PcmDvdError('invalid-argument','pcm_dvd s32 frames carry Int32Array samples');
 // No whole block: the do/while loop's writes all fall outside the zero-sized PutByteContext (bytestream2_put_* drop
 // them), so the pinned build emits the bare 3-byte header.
 if(blocks===0)return out;
 let s=0;
 if(channels===1){
  for(let b=0;b<blocks;b++)for(let i=2;i;i--){
   be16(samples[s]!>>16);be16(samples[s+1]!>>16);
   out[o++]=(samples[s]!>>8)&0xff;out[o++]=(samples[s+1]!>>8)&0xff;s+=2;
  }
 }else{
  for(let b=0;b<blocks;b++)for(let g=groupsPerBlock;g;g--){
   be16(samples[s]!>>16);be16(samples[s+1]!>>16);be16(samples[s+2]!>>16);be16(samples[s+3]!>>16);
   out[o++]=(samples[s]!>>8)&0xff;out[o++]=(samples[s+1]!>>8)&0xff;out[o++]=(samples[s+2]!>>8)&0xff;out[o++]=(samples[s+3]!>>8)&0xff;s+=4;
  }
 }
 return out;
}
/** The stream parameters pcm_dvd_parse_header derives from the LPCM header. */
export interface PcmDvdStreamParameters {
 readonly bitsPerCodedSample:16|20|24;readonly sampleFormat:'s16'|'s32';readonly sampleRate:number;readonly channels:number;
 /** avctx->bit_rate: channels * sample_rate * bits_per_coded_sample. */
 readonly bitRate:number;
 readonly blockSize:number;readonly samplesPerBlock:number;readonly groupsPerBlock:number;
}
const frequencies=[48000,96000,44100,32000] as const;
/** pcm_dvd_parse_header for header bytes 1..2 (quant/freq/channels); 28-bit samples are AVERROR_INVALIDDATA. */
export function parsePcmDvdHeader(header:Uint8Array,offset=0):PcmDvdStreamParameters{
 const h1=header[offset+1]!;
 const bits=16+((h1>>6)&3)*4;
 if(bits===28)throw new PcmDvdError('invalid-data','PCM DVD unsupported sample depth 28');
 const sampleRate=frequencies[(h1>>4)&3]!,channels=1+(h1&7);
 let blockSize:number,samplesPerBlock:number,groupsPerBlock=0;
 if(bits===16){samplesPerBlock=1;blockSize=channels*2;}
 else if(channels===1||channels===2||channels===4){blockSize=4*bits/8;samplesPerBlock=4/channels;groupsPerBlock=1;}
 else if(channels===8){blockSize=8*bits/8;samplesPerBlock=1;groupsPerBlock=2;}
 else{blockSize=4*channels*bits/8;samplesPerBlock=4;groupsPerBlock=channels;}
 return Object.freeze({bitsPerCodedSample:bits as 16|20|24,sampleFormat:bits===16?'s16':'s32',sampleRate,channels,bitRate:channels*sampleRate*bits,blockSize,samplesPerBlock,groupsPerBlock});
}
/** One decoded frame: interleaved samples (Int16Array for s16, Int32Array for s32), nbSamples per channel. */
export interface PcmDvdDecodedFrame {readonly parameters:PcmDvdStreamParameters;readonly nbSamples:number;readonly samples:Int16Array|Int32Array}
/** pcm_dvd_decode_frame's outcome: the frame and the warnings logged while decoding it. */
export interface PcmDvdDecodeResult {readonly frame:PcmDvdDecodedFrame;readonly warnings:readonly string[]}
/**
 * The pcm_dvd decoder: packets are the 3-byte LPCM header plus sample bytes (as mpeg.c hands them over after its three
 * private stream 1 sub-header bytes). Bytes that do not complete a block are kept and prepended to the next packet's
 * samples, as PCMDVDContext.extra_samples does; a header change (other than the frame number bits) or a block size
 * change discards them.
 */
export class PcmDvdDecoder {
 private lastHeader=-1;private parameters:PcmDvdStreamParameters|null=null;private lastBlockSize=0;
 private readonly extra=new Uint8Array(8*3*4);private extraCount=0;
 decode(packet:Uint8Array):PcmDvdDecodeResult{
  if(packet.length<3)throw new PcmDvdError('invalid-data','PCM packet too small');
  const warnings:string[]=[];
  const headerInt=(packet[0]!&0xe0)|(packet[1]!<<8)|(packet[2]!<<16);
  if(this.lastHeader!==headerInt){
   this.lastHeader=-1;this.extraCount=0;
   this.parameters=parsePcmDvdHeader(packet);
   this.lastHeader=headerInt;
  }
  const p=this.parameters!;
  if(this.lastBlockSize&&this.lastBlockSize!==p.blockSize){warnings.push(`block_size has changed ${this.lastBlockSize} != ${p.blockSize}`);this.extraCount=0;}
  this.lastBlockSize=p.blockSize;
  let src=3,size=packet.length-3;
  let blocks=Math.trunc((size+this.extraCount)/p.blockSize);
  const nbSamples=blocks*p.samplesPerBlock;
  // ff_get_buffer fails for a frame without samples (av_samples_get_buffer_size rejects nb_samples 0), before the leftover
  // bytes are touched; with at least one block the packet always completes a pending block.
  if(nbSamples===0)throw new PcmDvdError('invalid-data','get_buffer() failed');
  const out=p.sampleFormat==='s16'?new Int16Array(nbSamples*p.channels):new Int32Array(nbSamples*p.channels);
  let dst=0;
  if(this.extraCount){
   const missing=p.blockSize-this.extraCount;
   this.extra.set(packet.subarray(src,src+missing),this.extraCount);
   dst=decodeBlocks(p,this.extra,0,out,dst,1);
   src+=missing;size-=missing;this.extraCount=0;blocks--;
  }
  if(blocks){decodeBlocks(p,packet,src,out,dst,blocks);size-=blocks*p.blockSize;}
  if(size){
   src+=blocks*p.blockSize;
   this.extra.set(packet.subarray(src,src+size),0);
   this.extraCount=size;
  }
  return {frame:{parameters:p,nbSamples,samples:out},warnings};
 }
}
/** pcm_dvd_decode_samples: `blocks` whole blocks from src[at] into dst[index]; returns the next dst index. */
function decodeBlocks(p:PcmDvdStreamParameters,src:Uint8Array,at:number,dst:Int16Array|Int32Array,index:number,blocks:number):number{
 const be16=()=>{const value=(src[at]!<<8)|src[at+1]!;at+=2;return value;};
 if(p.bitsPerCodedSample===16){
  for(let n=blocks*p.channels;n>0;n--)dst[index++]=(be16()<<16)>>16;
  return index;
 }
 const twenty=p.bitsPerCodedSample===20;
 const low=(byte:number,second:boolean)=>twenty?(second?(byte&0x0f)<<12:(byte&0xf0)<<8):byte<<8;
 if(p.channels===1){
  for(let b=0;b<blocks;b++)for(let i=2;i;i--){
   const a=be16()<<16,c=be16()<<16;
   if(twenty){const t=src[at++]!;dst[index++]=(a+low(t,false))|0;dst[index++]=(c+low(t,true))|0;}
   else{dst[index++]=(a+low(src[at++]!,false))|0;dst[index++]=(c+low(src[at++]!,false))|0;}
  }
  return index;
 }
 for(let b=0;b<blocks;b++)for(let g=p.groupsPerBlock;g;g--){
  const s0=be16()<<16,s1=be16()<<16,s2=be16()<<16,s3=be16()<<16;
  if(twenty){
   let t=src[at++]!;dst[index++]=(s0+low(t,false))|0;dst[index++]=(s1+low(t,true))|0;
   t=src[at++]!;dst[index++]=(s2+low(t,false))|0;dst[index++]=(s3+low(t,true))|0;
  }else{
   dst[index++]=(s0+(src[at++]!<<8))|0;dst[index++]=(s1+(src[at++]!<<8))|0;dst[index++]=(s2+(src[at++]!<<8))|0;dst[index++]=(s3+(src[at++]!<<8))|0;
  }
 }
 return index;
}
