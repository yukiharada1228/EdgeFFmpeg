// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of libavcodec/ttaenc.c and the little-endian put_bits.h writer (pinned FFmpeg 946fcce0). See NOTICE-TTA.
import {createTtaChannel,ttaCrc32,ttaEncodeFilter,ttaFilterConfigs,ttaFilterInit,ttaPredict,ttaRiceInit,ttaShift16,ttaShift1At} from './data.js';
import {TtaError} from './decode.js';
import type {TtaSampleFormat} from './decode.js';

export interface TtaEncoderConfig {readonly channels:number;readonly sampleRate:number;readonly sampleFormat:TtaSampleFormat}
export interface TtaEncoderParameters {
 /** avctx->bits_per_raw_sample after tta_encode_init: 8, 16 or 24 (S32 is always encoded as 24 bits). */
 readonly bitsPerRawSample:8|16|24;readonly bytesPerSample:1|2|3;
 /** avctx->frame_size = 256 * sample_rate / 245; the last frame may be shorter (AV_CODEC_CAP_SMALL_LAST_FRAME). */
 readonly frameSize:number;
}
/** tta_encode_init. */
export function ttaEncoderParameters(config:TtaEncoderConfig):TtaEncoderParameters{
 const {channels,sampleRate,sampleFormat}=config;
 if(!Number.isInteger(channels)||channels<1||channels>65535)throw new TtaError('invalid-argument','Invalid TTA encoder channel count');
 if(!Number.isInteger(sampleRate)||sampleRate<1||sampleRate>0x7fffff)throw new TtaError('invalid-argument','Invalid TTA encoder sample rate');
 const bitsPerRawSample=sampleFormat==='u8'?8:sampleFormat==='s16'?16:sampleFormat==='s32'?24:null;
 if(bitsPerRawSample===null)throw new TtaError('unsupported','Unsupported TTA encoder sample format');
 return Object.freeze({bitsPerRawSample,bytesPerSample:(bitsPerRawSample>>3) as 1|2|3,frameSize:Math.trunc(256*sampleRate/245)});
}
export interface TtaEncodeOptions {
 readonly maxPacketBytes:number;readonly signal?:AbortSignal;
 /** PutBitContext BUF_BITS of the reference build: 64 on x86-64, 32 elsewhere (the pinned darwin-arm64 build). It
  * only matters when a tiny frame overruns the encoder's nb_samples * 2 * channels * bps packet allocation. */
 readonly bitBufferBits?:32|64;
}
/** tta_encode_frame: one packet from `samples` interleaved frames in the configured sample format. Every channel state
 * is reset per packet; the packet ends with the IEEE CRC32 of its bitstream bytes. */
export function encodeTtaFrame(config:TtaEncoderConfig,data:Uint8Array,samples:number,options:TtaEncodeOptions):Uint8Array{
 const {channels,sampleFormat}=config,{bytesPerSample}=ttaEncoderParameters(config),signal=options.signal,bufferBits=options.bitBufferBits??32;signal?.throwIfAborted();
 const width=sampleFormat==='u8'?1:sampleFormat==='s16'?2:4,count=samples*channels;
 if(!Number.isSafeInteger(samples)||samples<1||data.length!==count*width)throw new TtaError('invalid-argument','Invalid TTA encoder frame');
 if(!Number.isSafeInteger(options.maxPacketBytes)||options.maxPacketBytes<1)throw new TtaError('resource-limit','Invalid TTA packet budget');
 if(bufferBits!==32&&bufferBits!==64)throw new TtaError('invalid-argument','Invalid TTA bit buffer width');
 const view=new DataView(data.buffer,data.byteOffset,data.byteLength),wordBytes=bufferBits>>3;
 const sample=(n:number)=>width===1?data[n]!-0x80:width===2?view.getInt16(n*2,true):view.getInt32(n*4,true)>>8;
 /** One pass of the encoder loop with a fixed allocation, or null when it asks for a larger packet. The little-endian
  * PutBitContext is modelled bit-serially: a BUF_BITS word is stored when complete (and dropped when fewer than
  * BUF_BITS/8 bytes remain, where put_bits logs "buffer too small"); flush_put_bits stores the rest bytewise. */
 function attempt(pktSize:number):Uint8Array|null{
  const out=new Uint8Array(pktSize+wordBytes+8);let bufPtr=0,fill=0;
  const put=(n:number,value:number)=>{
   for(let b=0;b<n;b++){
    if(Math.floor(value/2**b)%2){const at=bufPtr*8+fill;out[at>>3]!|=1<<(at&7);}
    if(++fill===bufferBits){if(pktSize-bufPtr>=wordBytes)bufPtr+=wordBytes;else out.fill(0,bufPtr,bufPtr+wordBytes);fill=0;}
   }
  };
  const flush=()=>{for(let bytes=(fill+7)>>3;bytes>0;bytes--){if(bufPtr>=pktSize)throw new TtaError('unsupported','TTA frame overruns the Native packet allocation (flush_put_bits asserts)');bufPtr++;}fill=0;};
  const ctx=Array.from({length:channels},()=>{const c=createTtaChannel();ttaFilterInit(c.filter,ttaFilterConfigs[bytesPerSample-1]!);ttaRiceInit(c.rice,10,10);return c;});
  let curChan=0,res=0,next=0;
  for(let i=0;i<count;i++){
   if((i&4095)===0)signal?.throwIfAborted();
   const c=ctx[curChan]!,rice=c.rice;
   let value=sample(next++);
   if(channels>1){
    if(curChan<channels-1)value=res=(sample(next)-value)|0;
    else value=(value-Math.trunc(res/2))|0;
   }
   const temp=value;
   if(bytesPerSample===1)value=(value-ttaPredict(c.predictor,4))|0;
   else value=(value-ttaPredict(c.predictor,5))|0;
   c.predictor=temp;
   value=ttaEncodeFilter(c.filter,value);
   let outval=(value>0?((value<<1)-1):(-value<<1))>>>0;
   let k=rice.k0;
   rice.sum0=(rice.sum0+((outval-(rice.sum0>>>4))>>>0))>>>0;
   if(rice.k0>0&&rice.sum0<ttaShift16(rice.k0))rice.k0--;
   else if(rice.sum0>ttaShift16(rice.k0+1))rice.k0++;
   if(outval>=ttaShift1At(k)){
    outval=(outval-ttaShift1At(k))>>>0;
    k=rice.k1;
    rice.sum1=(rice.sum1+((outval-(rice.sum1>>>4))>>>0))>>>0;
    if(rice.k1>0&&rice.sum1<ttaShift16(rice.k1))rice.k1--;
    else if(rice.sum1>ttaShift16(rice.k1+1))rice.k1++;
    // outval >> k on a 32-bit register (the shift count is taken modulo 32).
    let unary=(1+(outval>>>(k&31)))>>>0;
    // put_bits_left = (buf_end - buf_ptr) * 8 - BUF_BITS + bit_left.
    if(unary+100>(pktSize-bufPtr)*8-fill)return null;
    do{
     if(unary>31){put(31,0x7fffffff);unary-=31;}
     else{put(unary,2**unary-1);unary=0;}
    }while(unary);
   }
   put(1,0);
   if(k)put(k,(outval&((ttaShift1At(k)-1)>>>0))>>>0);
   curChan=curChan<channels-1?curChan+1:0;
  }
  flush();
  const outBytes=bufPtr,crc=ttaCrc32(out,0,outBytes);
  put(32,crc);
  // put_bits32 completes a word on a 32-bit buffer; a 64-bit buffer keeps it pending until flush_put_bits.
  let crcStored:boolean;
  if(bufferBits===32)crcStored=bufPtr>outBytes;else{flush();crcStored=true;}
  if(!crcStored&&outBytes<pktSize)throw new TtaError('unsupported','TTA frame leaves uninitialized Native packet bytes (the CRC does not fit the allocation)');
  // A CRC dropped exactly at the end of the allocation leaves the zeroed AV_INPUT_BUFFER_PADDING_SIZE bytes.
  const packet=new Uint8Array(outBytes+4);packet.set(out.subarray(0,outBytes));
  if(crcStored){packet[outBytes]=crc&255;packet[outBytes+1]=(crc>>>8)&255;packet[outBytes+2]=(crc>>>16)&255;packet[outBytes+3]=crc>>>24;}
  return packet;
 }
 // int64_t pkt_size = nb_samples * 2LL * channels * bps, doubled (restarting the frame) while an escape code would
 // leave fewer than unary + 100 bits; ff_alloc_packet fails beyond INT_MAX / 2.
 let pktSize=samples*2*channels*bytesPerSample;
 for(;;){
  if(pktSize+wordBytes+8>options.maxPacketBytes)throw new TtaError('resource-limit','TTA packet exceeds allocation limit');
  const packet=attempt(pktSize);
  if(packet)return packet;
  if(pktSize>=Math.trunc(0x7fffffff/2))throw new TtaError('resource-limit','TTA packet exceeds allocation limit');
  pktSize*=2;
 }
}
