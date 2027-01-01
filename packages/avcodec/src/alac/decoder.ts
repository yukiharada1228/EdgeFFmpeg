// SPDX-License-Identifier: LGPL-2.1-or-later
// Port of the pinned FFmpeg 9.0.2 libavcodec/alac.c (commit 946fcce0): alac_set_info, alac_decode_init,
// alac_decode_frame, decode_element, rice_decompress and lpc_prediction, with the C paths of libavcodec/alacdsp.c
// (decorrelate_stereo, append_extra_bits) and the get_bits.h/unary.h readers they use. Copyright (c) 2005 David Hammerton.
// See ../../NOTICE-ALAC.
import {ALAC_CHANNEL_LAYOUTS,ALAC_CHANNEL_LAYOUT_OFFSETS,ALAC_EXTRADATA_SIZE,ALAC_MAX_CHANNELS,ALAC_TYPE_CPE,ALAC_TYPE_END,ALAC_TYPE_LFE} from './data.js';

export class AlacError extends Error {
 constructor(message:string,readonly code:'invalid-data'|'unsupported'='invalid-data'){super(message);}
}
export interface AlacDecoderOptions {
 /** AVCodecParameters.extradata: the 36-byte (or longer) 'alac' atom. */
 readonly extradata:Uint8Array;
 /** AVCodecParameters channel count, used only when the cookie's channel count is 0. */
 readonly channels?:number;
 /** The extra_bits_bug AVOption. */
 readonly extraBitsBug?:boolean;
}
export interface AlacDecodedFrame {
 readonly samples:number;
 /** s16p for 16-bit streams, s32p (left justified) for 20, 24 and 32-bit streams. */
 readonly sampleFormat:'s16p'|'s32p';
 /** One plane per channel in the native order of the ALAC layout. */
 readonly planes:readonly (Int16Array|Int32Array)[];
}

/** GetBitContext with the safe (clamped) reader: bits past the end read as zero. */
class BitReader {
 index=0;readonly sizeInBits:number;private readonly limit:number;
 constructor(private readonly data:Uint8Array){this.sizeInBits=data.length*8;this.limit=this.sizeInBits+8;}
 get left():number{return this.sizeInBits-this.index;}
 private bit(position:number):number{const byte=position>>>3;return byte<this.data.length?(this.data[byte]!>>(7-(position&7)))&1:0;}
 show(n:number):number{let value=0;for(let i=0;i<n;i++)value=value*2+this.bit(this.index+i);return value;}
 skip(n:number):void{this.index=Math.min(this.limit,this.index+n);}
 /** get_bits / get_bits_long: unsigned. */
 read(n:number):number{if(n===0)return 0;const value=this.show(n);this.skip(n);return value;}
 readSigned(n:number):number{const value=this.read(n);return n>=32?value|0:value>=2**(n-1)?value-2**n:value;}
 /** get_unary(gb, 0, 9). */
 unary09():number{let i=0;while(i<9&&this.read(1)!==0)i++;return i;}
}
const signExtend=(value:number,bits:number)=>{const shift=32-bits;return (value<<shift)>>shift;};
const log2=(value:number)=>value<=0?0:31-Math.clz32(value);

interface AlacInfo {maxSamplesPerFrame:number;sampleSize:number;riceHistoryMult:number;riceInitialHistory:number;riceLimit:number;channels:number;sampleRate:number}
/** alac_set_info over the cookie (bytes 12..35 of the extradata). */
export function parseAlacExtradata(extradata:Uint8Array):AlacInfo{
 if(extradata.length<ALAC_EXTRADATA_SIZE)throw new AlacError('extradata is too small');
 const view=new DataView(extradata.buffer,extradata.byteOffset,extradata.byteLength),maxSamplesPerFrame=view.getUint32(12);
 if(!maxSamplesPerFrame||maxSamplesPerFrame>4096*4096)throw new AlacError(`max samples per frame invalid: ${maxSamplesPerFrame}`);
 return {maxSamplesPerFrame,sampleSize:extradata[17]!,riceHistoryMult:extradata[18]!,riceInitialHistory:extradata[19]!,riceLimit:extradata[20]!,channels:extradata[21]!,sampleRate:view.getInt32(32)};
}

/** One ff_alac_decoder instance. */
export class AlacDecoder {
 readonly channels:number;readonly sampleRate:number;readonly sampleSize:number;readonly sampleFormat:'s16p'|'s32p';
 readonly maxSamplesPerFrame:number;readonly channelMask:number;readonly channelLayout:string;
 private readonly info:AlacInfo;private readonly extraBitsBug:boolean;
 private readonly predictError:Int32Array[];private readonly output:Int32Array[];private readonly extra:Int32Array[];
 private gb=new BitReader(new Uint8Array(0));private nbSamples=0;private extraBits=0;private frame:Int32Array[]=[];

 constructor(options:AlacDecoderOptions){
  const info=parseAlacExtradata(options.extradata);
  if(![16,20,24,32].includes(info.sampleSize))throw new AlacError(`Sample depth ${info.sampleSize} is not supported`,'unsupported');
  if(info.channels<1){
   if(!options.channels||options.channels<1)throw new AlacError('Invalid channel count');
   info.channels=options.channels;
  }
  if(info.channels>ALAC_MAX_CHANNELS)throw new AlacError(`Channel count ${info.channels} is not supported`,'unsupported');
  this.info=info;this.channels=info.channels;this.sampleRate=info.sampleRate;this.sampleSize=info.sampleSize;
  this.sampleFormat=info.sampleSize===16?'s16p':'s32p';this.maxSamplesPerFrame=info.maxSamplesPerFrame;
  const layout=ALAC_CHANNEL_LAYOUTS[info.channels-1]!;this.channelMask=layout.mask;this.channelLayout=layout.name;
  this.extraBitsBug=options.extraBitsBug??false;
  const count=Math.min(info.channels,2),size=info.maxSamplesPerFrame;
  this.predictError=Array.from({length:count},()=>new Int32Array(size));
  this.output=Array.from({length:count},()=>new Int32Array(size));
  this.extra=Array.from({length:count},()=>new Int32Array(size));
 }
 /** alac_decode_frame: null when the packet decodes no complete frame (Native warns and returns no frame). */
 decode(packet:Uint8Array):AlacDecodedFrame|null{
  this.gb=new BitReader(packet);const gb=this.gb,channels=this.channels;
  let gotEnd=false,ch=0;this.nbSamples=0;this.frame=[];
  while(gb.left>=3){
   const element=gb.read(3);
   if(element===ALAC_TYPE_END){gotEnd=true;break;}
   if(element>ALAC_TYPE_CPE&&element!==ALAC_TYPE_LFE)throw new AlacError(`Syntax element ${element} is not supported`,'unsupported');
   const count=element===ALAC_TYPE_CPE?2:1,offsets=ALAC_CHANNEL_LAYOUT_OFFSETS[channels-1]!;
   if(ch+count>channels||offsets[ch]!+count>channels)throw new AlacError('invalid element channel count');
   try{this.decodeElement(offsets[ch]!,count);}
   catch(error){if(gb.left)throw error;}
   ch+=count;
  }
  if(!gotEnd)throw new AlacError('no end tag found. incomplete packet.');
  if(channels!==ch||!this.nbSamples)return null;
  const n=this.nbSamples;
  if(this.sampleFormat==='s16p')return {samples:n,sampleFormat:'s16p',planes:this.frame.map(plane=>Int16Array.from(plane.subarray(0,n)))};
  return {samples:n,sampleFormat:'s32p',planes:this.frame.map(plane=>plane.slice(0,n))};
 }
 private decodeElement(chIndex:number,channels:number){
  const gb=this.gb,info=this.info;
  gb.skip(4);gb.skip(12);
  const hasSize=gb.read(1);
  this.extraBits=gb.read(2)<<3;
  const bps=info.sampleSize-this.extraBits+channels-1;
  if(bps>32)throw new AlacError(`bps ${bps} is not supported`,'unsupported');
  if(bps<1)throw new AlacError('Invalid ALAC bits per sample');
  const isCompressed=!gb.read(1);
  const outputSamples=hasSize?gb.read(32):info.maxSamplesPerFrame;
  if(!outputSamples||outputSamples>info.maxSamplesPerFrame)throw new AlacError(`invalid samples per frame: ${outputSamples}`);
  if(!this.nbSamples){this.frame=Array.from({length:this.channels},()=>new Int32Array(outputSamples));}
  else if(outputSamples!==this.nbSamples)throw new AlacError(`sample count mismatch: ${outputSamples} != ${this.nbSamples}`);
  this.nbSamples=outputSamples;const n=outputSamples;
  // direct_output (sample_size > 16) decodes into the frame planes; 16-bit streams use the internal buffers.
  const out=Array.from({length:channels},(_,ch)=>info.sampleSize>16?this.frame[chIndex+ch]!:this.output[ch]!);
  let decorrShift=0,decorrLeftWeight=0;
  if(isCompressed){
   const lpcCoefs=[new Int16Array(32),new Int16Array(32)],lpcOrder=[0,0],predictionType=[0,0],lpcQuant=[0,0],riceHistoryMult=[0,0];
   if(!info.riceLimit)throw new AlacError('Compression with rice limit 0 is not supported','unsupported');
   decorrShift=gb.read(8);decorrLeftWeight=gb.read(8);
   if(channels===2&&decorrLeftWeight&&decorrShift>31)throw new AlacError('Invalid ALAC decorrelation shift');
   for(let ch=0;ch<channels;ch++){
    predictionType[ch]=gb.read(4);lpcQuant[ch]=gb.read(4);riceHistoryMult[ch]=gb.read(3);lpcOrder[ch]=gb.read(5);
    if(lpcOrder[ch]!>=info.maxSamplesPerFrame||!lpcQuant[ch])throw new AlacError('Invalid ALAC predictor');
    for(let i=lpcOrder[ch]!-1;i>=0;i--)lpcCoefs[ch]![i]=gb.readSigned(16);
   }
   if(this.extraBits){
    const extraBits=this.extraBits;
    if(gb.left<n*channels*extraBits)throw new AlacError('Truncated ALAC extra bits');
    for(let i=0;i<n;i++)for(let ch=0;ch<channels;ch++)this.extra[ch]![i]=gb.read(extraBits);
   }
   for(let ch=0;ch<channels;ch++){
    this.riceDecompress(this.predictError[ch]!,n,bps,(riceHistoryMult[ch]!*info.riceHistoryMult)>>2);
    if(predictionType[ch]===15)lpcPrediction(this.predictError[ch]!,this.predictError[ch]!,n,bps,null,31,0);
    lpcPrediction(this.predictError[ch]!,out[ch]!,n,bps,lpcCoefs[ch]!,lpcOrder[ch]!,lpcQuant[ch]!);
   }
  }else{
   const sampleSize=info.sampleSize;
   if(gb.left<n*channels*sampleSize)throw new AlacError('Truncated ALAC verbatim frame');
   for(let i=0;i<n;i++)for(let ch=0;ch<channels;ch++)out[ch]![i]=gb.readSigned(sampleSize);
   this.extraBits=0;decorrShift=0;decorrLeftWeight=0;
  }
  if(channels===2){
   if(this.extraBits&&this.extraBitsBug)this.appendExtraBits(out,channels,n);
   if(decorrLeftWeight)decorrelateStereo(out,n,decorrShift,decorrLeftWeight);
   if(this.extraBits&&!this.extraBitsBug)this.appendExtraBits(out,channels,n);
  }else if(this.extraBits)this.appendExtraBits(out,channels,n);
  switch(info.sampleSize){
   case 16:for(let ch=0;ch<channels;ch++){const plane=this.frame[chIndex+ch]!,source=out[ch]!;for(let i=0;i<n;i++)plane[i]=(source[i]!<<16)>>16;}break;
   case 20:for(let ch=0;ch<channels;ch++){const plane=out[ch]!;for(let i=0;i<n;i++)plane[i]=plane[i]!<<12;}break;
   case 24:for(let ch=0;ch<channels;ch++){const plane=out[ch]!;for(let i=0;i<n;i++)plane[i]=plane[i]!<<8;}break;
  }
 }
 private appendExtraBits(buffer:Int32Array[],channels:number,n:number){
  const extraBits=this.extraBits;
  for(let ch=0;ch<channels;ch++){const plane=buffer[ch]!,extra=this.extra[ch]!;for(let i=0;i<n;i++)plane[i]=(plane[i]!<<extraBits)|extra[i]!;}
 }
 private riceDecompress(output:Int32Array,n:number,bps:number,riceHistoryMult:number){
  const gb=this.gb,info=this.info;
  let history=info.riceInitialHistory,signModifier=0;
  for(let i=0;i<n;i++){
   if(gb.left<=0)throw new AlacError('Truncated ALAC residual');
   let k=log2((history>>>9)+3);k=Math.min(k,info.riceLimit);
   let x=decodeScalar(gb,k,bps);
   x=(x+signModifier)>>>0;signModifier=0;
   output[i]=(x>>>1)^-(x&1);
   if(x>0xffff)history=0xffff;
   else history=(history+Math.imul(x,riceHistoryMult)-(Math.imul(history,riceHistoryMult)>>>9))>>>0;
   if(history<128&&i+1<n){
    k=7-log2(history)+((history+16)>>6);k=Math.min(k,info.riceLimit);
    let blockSize=decodeScalar(gb,k,16);
    if(blockSize>0){
     if(blockSize>=n-i)blockSize=n-i-1;
     output.fill(0,i+1,i+1+blockSize);i+=blockSize;
    }
    if(blockSize<=0xffff)signModifier=1;
    history=0;
   }
  }
 }
}
/** decode_scalar: unsigned result. */
function decodeScalar(gb:BitReader,k:number,bps:number):number{
 let x=gb.unary09();
 if(x>8)return gb.read(bps);
 if(k!==1){
  const extraBits=gb.show(k);
  x=(x<<k)-x;
  if(extraBits>1){x+=extraBits-1;gb.skip(k);}else gb.skip(k-1);
 }
 return x>>>0;
}
const signOnly=(value:number)=>(value>0?1:0)-(value<0?1:0);
/** lpc_prediction: uint32 arithmetic on the output, int coefficients adapted in place. */
function lpcPrediction(error:Int32Array,out:Int32Array,n:number,bps:number,coefs:Int16Array|null,order:number,quant:number){
 out[0]=error[0]!;
 if(n<=1)return;
 if(!order){out.set(error.subarray(1,n),1);return;}
 if(order===31){for(let i=1;i<n;i++)out[i]=signExtend((out[i-1]!+error[i]!)|0,bps);return;}
 let i=1;
 for(;i<=order&&i<n;i++)out[i]=signExtend((out[i-1]!+error[i]!)|0,bps);
 const c=coefs!;let pred=0;
 for(;i<n;i++){
  let val=0,errorVal=error[i]!>>>0;
  const d=out[pred++]!;
  for(let j=0;j<order;j++)val=(val+Math.imul((out[pred+j]!-d)|0,c[j]!))|0;
  // (val + (1LL << (lpc_quant - 1))) >> lpc_quant in 64 bits, truncated back to int.
  // Exact in doubles: |val| < 2^31 and quant <= 15, so the shifted sum fits an int.
  val=Math.floor((val+2**(quant-1))/2**quant)|0;
  val=(val+d+errorVal)|0;
  out[i]=signExtend(val,bps);
  const errorSign=signOnly(errorVal|0);
  if(errorSign){
   for(let j=0;j<order&&Math.imul(errorVal|0,errorSign)>0;j++){
    let v=(d-out[pred+j]!)|0;const sign=signOnly(v)*errorSign;
    c[j]=c[j]!-sign;
    v=Math.imul(v,sign);
    errorVal=(errorVal-Math.imul(v>>quant,j+1))>>>0;
   }
  }
 }
}
/** decorrelate_stereo (alacdsp.c C path). */
function decorrelateStereo(buffer:Int32Array[],n:number,shift:number,leftWeight:number){
 const left=buffer[0]!,right=buffer[1]!;
 for(let i=0;i<n;i++){
  let a=left[i]!;let b=right[i]!;
  a=(a-(Math.imul(b,leftWeight)>>shift))|0;b=(b+a)|0;
  left[i]=b;right[i]=a;
 }
}
