// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of libavcodec/tta.c (pinned FFmpeg 946fcce0). See NOTICE-TTA.
import {createTtaChannel,ttaDecodeFilter,ttaFilterConfigs,ttaFilterInit,ttaPredict,ttaRiceInit,ttaShift16,ttaShift1At} from './data.js';
import type {TtaChannel} from './data.js';

/** Native decoder failures. `status` is the AVERROR the pinned decoder returns. */
export class TtaError extends Error {
 constructor(readonly code:'invalid-data'|'invalid-argument'|'unsupported'|'resource-limit',message:string){super(message);}
}
export type TtaSampleFormat='u8'|'s16'|'s32';
/** State tta_decode_init derives from the 22-byte TTA1 extradata. */
export interface TtaDecoderConfig {
 readonly format:0|1;readonly channels:number;readonly bitsPerRawSample:number;readonly bytesPerSample:1|2|3;
 readonly sampleRate:number;readonly dataLength:number;readonly frameLength:number;readonly lastFrameLength:number;readonly totalFrames:number;
 readonly sampleFormat:TtaSampleFormat;
 /** tta_channel_layouts for 2-8 channels; null where the decoder leaves the order unspecified (mono, five channels). */
 readonly channelMask:bigint|null;
}
// AV_CH_LAYOUT_STEREO, STEREO|LFE, QUAD, (none), 5POINT1_BACK, 5POINT1_BACK|BACK_CENTER, 7POINT1_WIDE.
const layouts:readonly bigint[]=[0x3n,0xbn,0x33n,0n,0x3fn,0x13fn,0x6cfn];
const rl16=(b:Uint8Array,at:number)=>b[at]!|b[at+1]!<<8,rl32=(b:Uint8Array,at:number)=>(b[at]!|b[at+1]!<<8|b[at+2]!<<16|b[at+3]!<<24)>>>0;
/** tta_decode_init. Format 0 decodes like FORMAT_SIMPLE (only FORMAT_ENCRYPTED changes the filters). Encrypted streams (format 2) are refused with Native's message for a missing password:
 * the -password option (tta_check_crc64 keyed filters) is outside this port. */
export function parseTtaExtradata(extradata:Uint8Array):TtaDecoderConfig{
 if(!(extradata instanceof Uint8Array)||extradata.length<22)throw new TtaError('invalid-data','Invalid data found when processing input');
 if(rl32(extradata,0)!==0x31415454)throw new TtaError('invalid-data','Wrong extradata present');
 const format=rl16(extradata,4);
 if(format>2)throw new TtaError('invalid-data','Invalid format');
 if(format===2)throw new TtaError('invalid-argument','Missing password for encrypted stream. Please use the -password option');
 const channels=rl16(extradata,6),bitsPerRawSample=rl16(extradata,8),bytesPerSample=Math.trunc((bitsPerRawSample+7)/8);
 const sampleRate=rl32(extradata,10)|0,dataLength=rl32(extradata,14);
 if(channels===0||channels>16)throw new TtaError('invalid-data','Invalid number of channels');
 if(sampleRate===0)throw new TtaError('invalid-data','Invalid samplerate');
 if(bytesPerSample<1||bytesPerSample>3)throw new TtaError('invalid-data','Invalid/unsupported sample format.');
 // avctx->sample_rate is an int: a negative rate passes the unsigned 0x7FFFFF test in C only as a huge value.
 if(sampleRate<0||sampleRate>0x7fffff)throw new TtaError('invalid-argument','sample_rate too large');
 const frameLength=Math.trunc(256*sampleRate/245);
 const lastFrameLength=dataLength%frameLength,totalFrames=Math.trunc(dataLength/frameLength)+(lastFrameLength?1:0);
 if(frameLength>=Math.trunc(0xffffffff/(channels*4)))throw new TtaError('invalid-data','frame_length too large');
 const mask=channels>1&&channels<9?layouts[channels-2]!:0n;
 return Object.freeze({format:format as 0|1,channels,bitsPerRawSample,bytesPerSample:bytesPerSample as 1|2|3,sampleRate,dataLength,frameLength,lastFrameLength,totalFrames,sampleFormat:(['u8','s16','s32'] as const)[bytesPerSample-1]!,channelMask:mask===0n?null:mask});
}
export interface TtaDecodeOptions {readonly maxFrameBytes:number;readonly signal?:AbortSignal}
/** One decoded packet: interleaved samples in the decoder's native sample format. */
export interface TtaDecodedFrame {readonly samples:number;readonly sampleFormat:TtaSampleFormat;readonly data:Uint8Array}
/** Maximum interleaved bytes one packet can decode to (frame_length samples). */
export function ttaFrameBytes(config:TtaDecoderConfig):number{return config.frameLength*config.channels*[1,2,4][config.bytesPerSample-1]!;}
/** tta_decode_frame with avctx->err_recognition at its default (no frame CRC check). Every channel state is reset per
 * packet. Bitstream errors fail explicitly (INVALIDDATA); the caller must not invent recovery. */
export function decodeTtaFrame(config:TtaDecoderConfig,data:Uint8Array,options:TtaDecodeOptions):TtaDecodedFrame{
 const {channels,bytesPerSample}=config,signal=options.signal;signal?.throwIfAborted();
 const outputBytes=ttaFrameBytes(config);
 if(!Number.isSafeInteger(options.maxFrameBytes)||options.maxFrameBytes<1||outputBytes>options.maxFrameBytes)throw new TtaError('resource-limit','TTA frame exceeds allocation limit');
 const sizeInBits=data.length*8;let index=0;
 const bit=()=>{const value=(data[index>>3]!>>(index&7))&1;index++;return value;};
 const bits=(n:number)=>{let value=0;for(let i=0;i<n;i++)value+=bit()*2**i;return value;};
 const ctx:TtaChannel[]=Array.from({length:channels},()=>{const c=createTtaChannel();ttaFilterInit(c.filter,ttaFilterConfigs[bytesPerSample-1]!);ttaRiceInit(c.rice,10,10);return c;});
 let framelen=config.frameLength,curChan=0,i=0;
 const buffer=new Int32Array(framelen*channels),end=framelen*channels;
 for(let p=0;p<end;p++){
  if((p&4095)===0)signal?.throwIfAborted();
  const c=ctx[curChan]!,rice=c.rice;
  const left=sizeInBits-index;
  let unary=0;while(unary<left&&bit()!==0)unary++;
  let depth:0|1,k:number;
  if(unary===0){depth=0;k=rice.k0;}else{depth=1;k=rice.k1;unary--;}
  // get_bits_left(&gb) < k compares an int with a uint32: bits left never go negative here.
  if(sizeInBits-index<k)throw new TtaError('invalid-data','Invalid data found when processing input');
  let value:number;
  if(k){
   if(k>25||unary>(0x7fffffff>>>k))throw new TtaError('invalid-data','Invalid data found when processing input');
   value=((unary*2**k)+bits(k))|0;
  }else value=unary;
  if(depth===1){
   rice.sum1=(rice.sum1+((value-(rice.sum1>>>4))>>>0))>>>0;
   if(rice.k1>0&&rice.sum1<ttaShift16(rice.k1))rice.k1--;
   else if(rice.sum1>ttaShift16(rice.k1+1))rice.k1++;
   value=(value+ttaShift1At(rice.k0))|0;
  }
  rice.sum0=(rice.sum0+((value-(rice.sum0>>>4))>>>0))>>>0;
  if(rice.k0>0&&rice.sum0<ttaShift16(rice.k0))rice.k0--;
  else if(rice.sum0>ttaShift16(rice.k0+1))rice.k0++;
  let sample=(1+((value>>1)^((value&1)-1)))|0;
  sample=ttaDecodeFilter(c.filter,sample);
  sample=(sample+ttaPredict(c.predictor,bytesPerSample===1?4:5))|0;
  c.predictor=sample;buffer[p]=sample;
  if(curChan<channels-1)curChan++;
  else{
   if(channels>1){
    buffer[p]=(buffer[p]!+Math.trunc(buffer[p-1]!/2))|0;
    for(let r=p-1;r>p-channels;r--)buffer[r]=(buffer[r+1]!-buffer[r]!)|0;
   }
   curChan=0;i++;
   if(i===config.lastFrameLength&&Math.trunc((sizeInBits-index)/8)===4){framelen=config.lastFrameLength;break;}
  }
 }
 // align_get_bits, then the 32-bit frame CRC must be present (it is not verified by default).
 index=(index+7)&~7;
 if(sizeInBits-index<32)throw new TtaError('invalid-data','Invalid data found when processing input');
 const count=framelen*channels,out=new Uint8Array(count*[1,2,4][bytesPerSample-1]!),view=new DataView(out.buffer);
 if(bytesPerSample===1)for(let n=0;n<count;n++)out[n]=(buffer[n]!+0x80)&255;
 else if(bytesPerSample===2)for(let n=0;n<count;n++)view.setInt16(n*2,buffer[n]!,true);
 else for(let n=0;n<count;n++)view.setInt32(n*4,Math.imul(buffer[n]!,256),true);
 return Object.freeze({samples:framelen,sampleFormat:config.sampleFormat,data:out});
}
