/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 adaptation of libavcodec/pcm-blurayenc.c (pcm_bluray_encode_init, pcm_bluray_encode_frame)
 * and libavcodec/pcm-bluray.c (pcm_bluray_parse_header, pcm_bluray_decode_frame): the LPCM audio of Blu-ray M2TS
 * streams (stream type 0x80), with its 4-byte header, the even coded channel count and the channel remapping.
 * See ../NOTICE-PCM-DVD-BLURAY and ../COPYING.LGPLv2.1.
 */
export class PcmBlurayError extends Error {
 constructor(readonly code:'invalid-argument'|'invalid-data'|'unsupported',message:string){super(message);this.name='PcmBlurayError';}
}
/** CODEC_SAMPLERATES of ff_pcm_bluray_encoder. */
export const PCM_BLURAY_ENCODER_SAMPLE_RATES:readonly number[]=Object.freeze([48000,96000,192000]);
/** The AV_CH_LAYOUT_* masks of the header's channel assignment codes 1..11 (0, 2 and 12..15 are reserved). */
const LAYOUT_BY_CODE:readonly number[]=[0,0x4,0,0x3,0x7,0x103,0x107,0x603,0x607,0x60f,0x637,0x63f,0,0,0,0];
/** CODEC_CH_LAYOUTS of ff_pcm_bluray_encoder as channel masks: mono, stereo, 3.0, 2.1 (FL FR BC), 4.0, quad(side) (2_2), 5.0, 5.1, 7.0, 7.1. */
export const PCM_BLURAY_ENCODER_LAYOUTS:readonly number[]=Object.freeze([0x4,0x3,0x7,0x103,0x107,0x603,0x607,0x60f,0x637,0x63f]);
const popcount=(mask:number)=>{let count=0;for(let value=mask;value;value&=value-1)count++;return count;};
/** pcm_bluray_encode_init: the header and frame size for a sample format, channel mask and rate. */
export interface PcmBlurayEncoderGeometry {
 readonly sampleFormat:'s16'|'s32';readonly layoutMask:number;readonly channels:number;readonly sampleRate:number;
 /** avctx->bits_per_coded_sample: 16 or 24. */
 readonly bitsPerCodedSample:16|24;
 /** avctx->frame_size: 240 (s16) or 360 (s32) samples; the encoder has no AV_CODEC_CAP_SMALL_LAST_FRAME, so a short last frame is padded. */
 readonly frameSize:number;
 /** FFALIGN(channels, 2) * bytes per coded sample: the coded bytes of one sample frame. */
 readonly sampleSize:number;
 /** The 16-bit header word: (((ch_layout << 4) | freq) << 8) | (quant << 6). */
 readonly header:number;
}
/** pcm_bluray_encode_init for a layout in PCM_BLURAY_ENCODER_LAYOUTS and a rate in PCM_BLURAY_ENCODER_SAMPLE_RATES (AVERROR_BUG otherwise). */
export function pcmBlurayEncoderGeometry(sampleFormat:'s16'|'s32',layoutMask:number,sampleRate:number):PcmBlurayEncoderGeometry{
 const freq=sampleRate===48000?1:sampleRate===96000?4:sampleRate===192000?5:0;
 if(!freq)throw new PcmBlurayError('unsupported',`pcm_bluray encodes 48000, 96000 or 192000 Hz, not ${sampleRate}`);
 const code=LAYOUT_BY_CODE.indexOf(layoutMask);
 if(code<1||!PCM_BLURAY_ENCODER_LAYOUTS.includes(layoutMask))throw new PcmBlurayError('unsupported',`pcm_bluray does not encode channel layout 0x${layoutMask.toString(16)}`);
 const bits=sampleFormat==='s16'?16:24,quant=sampleFormat==='s16'?1:3,channels=popcount(layoutMask);
 return Object.freeze({sampleFormat,layoutMask,channels,sampleRate,bitsPerCodedSample:bits as 16|24,frameSize:sampleFormat==='s16'?240:360,sampleSize:((channels+1&~1)*bits)>>3,header:((((code<<4)|freq)<<8)|(quant<<6))&0xffff});
}
/**
 * pcm_bluray_encode_frame for one frame of interleaved samples (Int16Array for s16, Int32Array for s32; nbSamples per
 * channel): be16 payload size, be16 header, then the samples in the Blu-ray channel order with a zero pad channel for
 * odd channel counts. The 24-bit 7.1 branch writes the low 24 bits of each s32 sample (no >> 8), as natively.
 */
export function encodePcmBlurayFrame(geometry:PcmBlurayEncoderGeometry,samples:Int16Array|Int32Array,nbSamples:number):Uint8Array{
 const {channels,sampleSize,layoutMask}=geometry,s16=geometry.sampleFormat==='s16';
 if(!Number.isInteger(nbSamples)||nbSamples<1||samples.length<nbSamples*channels)throw new PcmBlurayError('invalid-argument','Invalid pcm_bluray frame');
 if(s16!==(samples instanceof Int16Array))throw new PcmBlurayError('invalid-argument','pcm_bluray frames carry Int16Array (s16) or Int32Array (s32) samples');
 const payload=sampleSize*nbSamples,out=new Uint8Array(payload+4);
 out[0]=(payload>>8)&0xff;out[1]=payload&0xff;out[2]=geometry.header>>8;out[3]=geometry.header&0xff;
 let o=4;
 const put=(value:number)=>{if(s16){out[o++]=(value>>8)&0xff;out[o++]=value&0xff;}else{out[o++]=(value>>16)&0xff;out[o++]=(value>>8)&0xff;out[o++]=value&0xff;}};
 const coded=(value:number)=>put(s16?value:value>>8);
 const zero=()=>{o+=s16?2:3;};
 let order:readonly number[]|null=null,pad=false;
 switch(layoutMask){
  case 0x3:case 0x107:case 0x603:order=null;break;
  case 0x4:case 0x7:case 0x103:case 0x607:pad=true;break;
  case 0x60f:order=[0,1,2,4,5,3];break;
  case 0x637:order=[0,1,2,5,3,4,6];pad=true;break;
  case 0x63f:order=[0,1,2,6,4,5,7,3];break;
 }
 for(let n=0,s=0;n<nbSamples;n++,s+=channels){
  if(order){
   // 7.1 24-bit: bytestream2_put_be24u(&pb, src32[i]) without the shift.
   if(layoutMask===0x63f&&!s16)for(const index of order)put(samples[s+index]!);
   else for(const index of order)coded(samples[s+index]!);
  }else for(let c=0;c<channels;c++)coded(samples[s+c]!);
  if(pad)zero();
 }
 return out;
}
/** pcm_bluray_parse_header: the stream parameters of a packet's 4-byte header. */
export interface PcmBlurayStreamParameters {
 readonly bitsPerCodedSample:16|24;readonly sampleFormat:'s16'|'s32';readonly sampleRate:number;readonly layoutMask:number;readonly channels:number;
 /** FFALIGN(channels, 2) * sample_rate * bits_per_coded_sample. */
 readonly bitRate:number;
}
/** pcm_bluray_parse_header (AVERROR_INVALIDDATA with its av_log text for unsupported depths, reserved rates and layouts). */
export function parsePcmBlurayHeader(header:Uint8Array,offset=0):PcmBlurayStreamParameters{
 const bits=[0,16,20,24][header[offset+3]!>>6]!;
 if(bits!==16&&bits!==24)throw new PcmBlurayError('invalid-data',`unsupported sample depth (${bits})`);
 const rateCode=header[offset+2]!&0x0f,sampleRate=rateCode===1?48000:rateCode===4?96000:rateCode===5?192000:0;
 if(!sampleRate)throw new PcmBlurayError('invalid-data',`reserved sample rate (${rateCode})`);
 const code=header[offset+2]!>>4,layoutMask=LAYOUT_BY_CODE[code]!;
 if(!layoutMask)throw new PcmBlurayError('invalid-data',`reserved channel configuration (${code})`);
 const channels=popcount(layoutMask);
 return Object.freeze({bitsPerCodedSample:bits as 16|24,sampleFormat:bits===16?'s16':'s32',sampleRate,layoutMask,channels,bitRate:(channels+1&~1)*sampleRate*bits});
}
/** pcm_bluray_decode_frame: the frame (interleaved, nbSamples per channel) and the bytes the decoder consumed (4 + whole sample frames). */
export interface PcmBlurayDecodedFrame {readonly parameters:PcmBlurayStreamParameters;readonly nbSamples:number;readonly samples:Int16Array|Int32Array;readonly consumed:number}
export function decodePcmBlurayFrame(packet:Uint8Array):PcmBlurayDecodedFrame{
 if(packet.length<4)throw new PcmBlurayError('invalid-data','PCM packet too small');
 const p=parsePcmBlurayHeader(packet);
 const s16=p.sampleFormat==='s16',coded=p.channels+1&~1,sampleSize=(coded*(s16?16:24))>>3,nbSamples=Math.trunc((packet.length-4)/sampleSize);
 // ff_get_buffer fails for a frame without samples.
 if(nbSamples===0)throw new PcmBlurayError('invalid-data','get_buffer() failed');
 const out=s16?new Int16Array(nbSamples*p.channels):new Int32Array(nbSamples*p.channels);
 let at=4;
 const get=()=>{if(s16){const value=((packet[at]!<<8)|packet[at+1]!)<<16>>16;at+=2;return value;}const value=((packet[at]!<<16)|(packet[at+1]!<<8)|packet[at+2]!)<<8;at+=3;return value;};
 let order:readonly number[]|null=null;
 switch(p.layoutMask){case 0x60f:order=[0,1,2,4,5,3];break;case 0x637:order=[0,1,2,5,3,4,6];break;case 0x63f:order=[0,1,2,6,4,5,7,3];break;}
 const pad=p.channels!==coded;
 for(let n=0,d=0;n<nbSamples;n++,d+=p.channels){
  if(order)for(const index of order)out[d+index]=get();
  else for(let c=0;c<p.channels;c++)out[d+c]=get();
  if(pad)at+=s16?2:3;
 }
 return {parameters:p,nbSamples,samples:out,consumed:at};
}
