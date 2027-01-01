// SPDX-License-Identifier: LGPL-2.1-or-later
// Port of the pinned FFmpeg 9.0.2 libavcodec/alacenc.c (commit 946fcce0): alac_encode_init, alac_encode_frame,
// write_frame/write_element, the stereo decorrelation estimate, the adaptive linear predictor and the Rice entropy
// coder. The Levinson LPC analysis is libavcodec/lpc.c as ../flac/encoder-lpc.ts ports it (darwin-arm64 floating
// point). Copyright (c) 2008 Jaikrishnan Menon. See ../../NOTICE-ALAC.
import {LpcContext,MAX_LPC_ORDER,ORDER_METHOD_EST,log2} from '../flac/encoder-lpc.js';
import {ALAC_CHANNEL_ELEMENTS,ALAC_CHANNEL_LAYOUT_OFFSETS,ALAC_EXTRADATA_SIZE,ALAC_MAX_CHANNELS,ALAC_TYPE_CPE,ALAC_TYPE_END,ALAC_TYPE_SCE} from './data.js';

export const ALAC_DEFAULT_FRAME_SIZE=4096;
export const ALAC_MAX_LPC_ORDER=30;
export const ALAC_DEFAULT_MIN_PREDICTION_ORDER=4;
export const ALAC_DEFAULT_MAX_PREDICTION_ORDER=6;
/** FF_COMPRESSION_DEFAULT: the AVCodecContext compression_level default. */
export const ALAC_COMPRESSION_DEFAULT=-1;
const ALAC_ESCAPE_CODE=0x1ff,ALAC_MAX_LPC_PRECISION=9,ALAC_MIN_LPC_SHIFT=0,ALAC_MAX_LPC_SHIFT=9;
const HISTORY_MULT=40,INITIAL_HISTORY=10,K_MODIFIER=14,RICE_MODIFIER=4;

export class AlacEncodeError extends Error {
 constructor(message:string,readonly code:'invalid-argument'|'unsupported'|'native-abort'='unsupported'){super(message);}
}
/**
 * put_bits.h's MSB-first writer into the ff_alloc_packet buffer. Bits past the buffer are counted, not stored: Native's
 * put_bits logs "Internal error, put_bits buffer too small" and drops the BitBuf words that do not fit, and
 * flush_put_bits asserts (aborts the process) when the pending bits find no room. `state()` reports which happened.
 */
class AlacBitWriter {
 private acc=0;private count=0;private position=0;total=0;
 constructor(readonly buffer:Uint8Array){}
 put(n:number,value:number):void{
  if(n>24){this.put(n-16,Math.floor(value/65536)%65536);this.put(16,value&65535);return;}
  if(n===0)return;
  this.total+=n;this.acc=(this.acc<<n)|(value&((1<<n)-1));this.count+=n;
  while(this.count>=8){this.count-=8;const byte=(this.acc>>>this.count)&255;if(this.position<this.buffer.length)this.buffer[this.position]=byte;this.position++;}
  this.acc&=(1<<this.count)-1;
 }
 putSigned(n:number,value:number):void{this.put(n,n===32?value>>>0:value&(2**n-1));}
 flush():void{if(this.count)this.put(8-this.count,0);}
 /** The packet size put_bytes_output reports, or 'abort' when flush_put_bits' assertion fails, for a BitBuf of `bufBits`. */
 outcome(bufBits:32|64,bitsBeforeFlush:number):number|'abort'{
  const size=this.buffer.length,word=bufBits/8,words=Math.floor(bitsBeforeFlush/bufBits),capacity=Math.floor(size/word);
  if(words<=capacity)return Math.ceil(bitsBeforeFlush/8)>size?'abort':Math.ceil(bitsBeforeFlush/8);
  const stuck=capacity*word,pending=Math.ceil((bitsBeforeFlush%bufBits)/8);
  return pending>size-stuck?'abort':stuck+pending;
 }
}
/** The encoder input: AV_SAMPLE_FMT_S16P (16-bit) or AV_SAMPLE_FMT_S32P (24 significant bits, left justified). */
export type AlacSampleFormat='s16p'|'s32p';
export interface AlacEncoderOptions {
 readonly channels:number;readonly sampleRate:number;readonly sampleFormat:AlacSampleFormat;
 /** AVCodecContext compression_level; FF_COMPRESSION_DEFAULT (-1) selects 2, anything else is clipped to 0..2. */
 readonly compressionLevel?:number;
 /** put_bits.h BitBuf width of the modelled build: 32 bits (darwin-arm64), 64 bits on x86_64. */
 readonly bitBufferBits?:32|64;
 readonly minPredictionOrder?:number;readonly maxPredictionOrder?:number;
}
/** get_max_frame_size. */
export function alacMaxFrameSize(frameSize:number,channels:number,bitsPerSample:number):number{
 const headerBits=23+32*(frameSize<ALAC_DEFAULT_FRAME_SIZE?1:0);
 return Math.floor(((headerBits+bitsPerSample*channels*frameSize+3)+7)/8);
}
/** The magic cookie alac_encode_init writes into extradata (a 36-byte 'alac' atom). */
export function alacEncoderExtradata(channels:number,sampleRate:number,bitsPerSample:16|24,compressionLevel:number):Uint8Array{
 const out=new Uint8Array(ALAC_EXTRADATA_SIZE),view=new DataView(out.buffer);
 view.setUint32(0,ALAC_EXTRADATA_SIZE);out.set([0x61,0x6c,0x61,0x63],4);
 view.setUint32(12,ALAC_DEFAULT_FRAME_SIZE);out[17]=bitsPerSample;out[21]=channels;
 view.setUint32(24,alacMaxFrameSize(ALAC_DEFAULT_FRAME_SIZE,channels,bitsPerSample));
 // avctx->sample_rate * channels * bits_per_raw_sample in int arithmetic, written as an unsigned 32-bit value.
 view.setUint32(28,Math.imul(Math.imul(sampleRate,channels),bitsPerSample)>>>0);
 view.setUint32(32,sampleRate>>>0);
 if(compressionLevel>0){out[18]=HISTORY_MULT;out[19]=INITIAL_HISTORY;out[20]=K_MODIFIER;}
 return out;
}
/** sign_extend(val, bits) of libavcodec/mathops.h. */
const signExtend=(value:number,bits:number)=>{const shift=32-bits;return (value<<shift)>>shift;};

interface LpcState {order:number;quant:number;readonly coeff:Int32Array}

/** One ALAC encoder instance (ff_alac_encoder). Frames hold at most 4096 samples per channel. */
export class AlacEncoder {
 readonly channels:number;readonly sampleRate:number;readonly sampleFormat:AlacSampleFormat;
 /** avctx->bits_per_raw_sample after alac_encode_init. */
 readonly bitsPerSample:16|24;
 readonly compressionLevel:number;readonly minPredictionOrder:number;readonly maxPredictionOrder:number;
 readonly extradata:Uint8Array;readonly frameSize=ALAC_DEFAULT_FRAME_SIZE;readonly maxCodedFrameSize:number;
 private frameSamples=ALAC_DEFAULT_FRAME_SIZE;private verbatim=false;private extraBits=0;private writeSampleSize=0;
 private interlacingShift=0;private interlacingLeftWeight=0;
 private readonly sampleBuf=[new Int32Array(ALAC_DEFAULT_FRAME_SIZE),new Int32Array(ALAC_DEFAULT_FRAME_SIZE)];
 private readonly predictorBuf=[new Int32Array(ALAC_DEFAULT_FRAME_SIZE),new Int32Array(ALAC_DEFAULT_FRAME_SIZE)];
 private readonly lpc:LpcState[]=[{order:0,quant:0,coeff:new Int32Array(ALAC_MAX_LPC_ORDER+1)},{order:0,quant:0,coeff:new Int32Array(ALAC_MAX_LPC_ORDER+1)}];
 private readonly lpcContext=new LpcContext();
 private readonly coefs=new Int32Array(MAX_LPC_ORDER*MAX_LPC_ORDER);private readonly shifts=new Int32Array(MAX_LPC_ORDER);
 private writer=new AlacBitWriter(new Uint8Array(0));private readonly bitBufferBits:32|64;
 /** Working samples of the current frame per channel. */
 private input:readonly ArrayLike<number>[]=[];

 constructor(options:AlacEncoderOptions){
  const {channels,sampleRate,sampleFormat}=options;
  if(!Number.isSafeInteger(channels)||channels<1||channels>ALAC_MAX_CHANNELS)throw new AlacEncodeError(`ALAC encodes 1 to ${ALAC_MAX_CHANNELS} channels`);
  if(!Number.isSafeInteger(sampleRate)||sampleRate<1||sampleRate>0x7fffffff)throw new AlacEncodeError('Invalid ALAC sample rate');
  if(sampleFormat!=='s16p'&&sampleFormat!=='s32p')throw new AlacEncodeError('ALAC encodes s16p or s32p samples');
  const level=options.compressionLevel??ALAC_COMPRESSION_DEFAULT,min=options.minPredictionOrder??ALAC_DEFAULT_MIN_PREDICTION_ORDER,max=options.maxPredictionOrder??ALAC_DEFAULT_MAX_PREDICTION_ORDER;
  if(!Number.isSafeInteger(level))throw new AlacEncodeError('Invalid ALAC compression level');
  for(const order of [min,max])if(!Number.isSafeInteger(order)||order<1||order>ALAC_MAX_LPC_ORDER)throw new AlacEncodeError(`ALAC prediction orders range over 1..${ALAC_MAX_LPC_ORDER}`,'invalid-argument');
  this.channels=channels;this.sampleRate=sampleRate;this.sampleFormat=sampleFormat;
  this.bitsPerSample=sampleFormat==='s32p'?24:16;
  this.compressionLevel=level===ALAC_COMPRESSION_DEFAULT?2:Math.min(2,Math.max(0,level));
  this.maxCodedFrameSize=alacMaxFrameSize(ALAC_DEFAULT_FRAME_SIZE,channels,this.bitsPerSample);
  this.extradata=alacEncoderExtradata(channels,sampleRate,this.bitsPerSample,this.compressionLevel);
  if(max<min)throw new AlacEncodeError(`invalid prediction orders: min=${min} max=${max}`,'invalid-argument');
  this.minPredictionOrder=min;this.maxPredictionOrder=max;this.bitBufferBits=options.bitBufferBits??32;
 }
 /** Bytes the packet buffer of one frame needs (ff_alloc_packet's 4 * max_frame_size). */
 packetBytes(samples:number):number{return 4*(samples<ALAC_DEFAULT_FRAME_SIZE?alacMaxFrameSize(samples,this.channels,this.bitsPerSample):this.maxCodedFrameSize);}
 /**
  * alac_encode_frame for one frame of `samples` (1..4096) per channel. Planes are in the native channel order of the
  * ALAC layout: int16 values for s16p, left-justified 24-bit int32 values for s32p.
  */
 encode(planes:readonly ArrayLike<number>[],samples:number):Uint8Array{
  if(planes.length!==this.channels)throw new AlacEncodeError('ALAC frame channel count mismatch');
  if(!Number.isSafeInteger(samples)||samples<1||samples>ALAC_DEFAULT_FRAME_SIZE)throw new AlacEncodeError('ALAC frames hold 1 to 4096 samples');
  for(const plane of planes)if(plane.length<samples)throw new AlacEncodeError('Short ALAC frame plane');
  this.frameSamples=samples;this.input=planes;
  const maxFrameSize=samples<ALAC_DEFAULT_FRAME_SIZE?alacMaxFrameSize(samples,this.channels,this.bitsPerSample):this.maxCodedFrameSize;
  const buffer=new Uint8Array(4*maxFrameSize);
  if(this.compressionLevel){this.verbatim=false;this.extraBits=this.bitsPerSample-16;}
  else{this.verbatim=true;this.extraBits=0;}
  let outBytes=this.writeFrame(buffer);
  if(outBytes==='abort')throw new AlacEncodeError(`ALAC frame of ${samples} samples overflows the packet buffer (native aborts: Assertion s->buf_ptr < s->buf_end failed)`,'native-abort');
  if(outBytes>maxFrameSize){this.verbatim=true;this.extraBits=0;buffer.fill(0);outBytes=this.writeFrame(buffer);}
  if(outBytes==='abort')throw new AlacEncodeError('ALAC verbatim frame overflows the packet buffer','native-abort');
  return buffer.slice(0,outBytes);
 }
 private writeFrame(buffer:Uint8Array):number|'abort'{
  this.writer=new AlacBitWriter(buffer);
  const elements=ALAC_CHANNEL_ELEMENTS[this.channels-1]!,map=ALAC_CHANNEL_LAYOUT_OFFSETS[this.channels-1]!;
  let ch=0,element=0,sce=0,cpe=0;
  while(ch<this.channels){
   if(elements[element]===ALAC_TYPE_CPE){this.writeElement(ALAC_TYPE_CPE,cpe,[this.input[map[ch]!]!,this.input[map[ch+1]!]!]);cpe++;ch+=2;}
   else{this.writeElement(ALAC_TYPE_SCE,sce,[this.input[map[ch]!]!]);sce++;ch++;}
   element++;
  }
  this.writer.put(3,ALAC_TYPE_END);
  const bits=this.writer.total;this.writer.flush();
  return this.writer.outcome(this.bitBufferBits,bits);
 }
 private writeElementHeader(element:number,instance:number){
  const pb=this.writer,encodeFs=this.frameSamples<ALAC_DEFAULT_FRAME_SIZE?1:0;
  pb.put(3,element);pb.put(4,instance);pb.put(12,0);pb.put(1,encodeFs);pb.put(2,this.extraBits>>3);pb.put(1,this.verbatim?1:0);
  if(encodeFs)pb.put(32,this.frameSamples);
 }
 private writeElement(element:number,instance:number,samples:readonly ArrayLike<number>[]){
  const pb=this.writer,channels=element===ALAC_TYPE_CPE?2:1,n=this.frameSamples,bits=this.bitsPerSample;
  if(this.verbatim){
   this.writeElementHeader(element,instance);
   // Samples are channel-interleaved in verbatim mode.
   const shift=this.sampleFormat==='s32p'?32-bits:0;
   for(let i=0;i<n;i++)for(let j=0;j<channels;j++)pb.putSigned(bits,samples[j]![i]!>>shift);
   return;
  }
  this.writeSampleSize=bits-this.extraBits+channels-1;
  // init_sample_buffers
  const shift=(this.sampleFormat==='s32p'?32:16)-bits;
  for(let ch=0;ch<channels;ch++){const out=this.sampleBuf[ch]!,source=samples[ch]!;for(let i=0;i<n;i++)out[i]=source[i]!>>shift;}
  this.writeElementHeader(element,instance);
  if(this.extraBits){
   const mask=(1<<this.extraBits)-1;
   for(let j=0;j<channels;j++){const extra=this.predictorBuf[j]!,smp=this.sampleBuf[j]!;for(let i=0;i<n;i++){extra[i]=smp[i]!&mask;smp[i]=smp[i]!>>this.extraBits;}}
  }
  if(channels===2)this.stereoDecorrelation();else this.interlacingShift=this.interlacingLeftWeight=0;
  pb.put(8,this.interlacingShift);pb.put(8,this.interlacingLeftWeight);
  const predictionType=0;
  for(let i=0;i<channels;i++){
   this.calcPredictorParams(i);const lpc=this.lpc[i]!;
   pb.put(4,predictionType);pb.put(4,lpc.quant);pb.put(3,RICE_MODIFIER);pb.put(5,lpc.order);
   for(let j=0;j<lpc.order;j++)pb.putSigned(16,lpc.coeff[j]!);
  }
  if(this.extraBits)for(let i=0;i<n;i++)for(let j=0;j<channels;j++)pb.put(this.extraBits,this.predictorBuf[j]![i]!);
  for(let i=0;i<channels;i++){this.linearPredictor(i);this.entropyCoder(i);}
 }
 private calcPredictorParams(ch:number){
  const lpc=this.lpc[ch]!;
  if(this.compressionLevel===1){lpc.order=6;lpc.quant=6;lpc.coeff.set([160,-190,170,-130,80,-25]);return;}
  const order=this.lpcContext.calcCoefs(this.sampleBuf[ch]!,this.frameSamples,this.minPredictionOrder,this.maxPredictionOrder,ALAC_MAX_LPC_PRECISION,this.coefs,this.shifts,ORDER_METHOD_EST,ALAC_MIN_LPC_SHIFT,ALAC_MAX_LPC_SHIFT,1);
  lpc.order=order;lpc.quant=this.shifts[order-1]!;
  for(let j=0;j<order;j++)lpc.coeff[j]=this.coefs[(order-1)*MAX_LPC_ORDER+j]!;
 }
 /** estimate_stereo_mode + alac_stereo_decorrelation. */
 private stereoDecorrelation(){
  const left=this.sampleBuf[0]!,right=this.sampleBuf[1]!,n=this.frameSamples;
  let sum0=0,sum1=0,sum2=0,sum3=0;
  for(let i=2;i<n;i++){
   const lt=(left[i]!-2*left[i-1]!+left[i-2]!)|0,rt=(right[i]!-2*right[i-1]!+right[i-2]!)|0;
   sum2+=Math.abs(((lt+rt)|0)>>1);sum3+=Math.abs((lt-rt)|0);sum0+=Math.abs(lt);sum1+=Math.abs(rt);
  }
  const score=[sum0+sum1,sum0+sum3,sum1+sum3,sum2+sum3];
  let mode=0;for(let i=1;i<4;i++)if(score[i]!<score[mode]!)mode=i;
  switch(mode){
   case 0:this.interlacingLeftWeight=0;this.interlacingShift=0;break;
   case 1:for(let i=0;i<n;i++)right[i]=(left[i]!-right[i]!)|0;this.interlacingLeftWeight=1;this.interlacingShift=0;break;
   case 2:for(let i=0;i<n;i++){const tmp=right[i]!;right[i]=(left[i]!-right[i]!)|0;left[i]=(tmp+(right[i]!>>31))|0;}this.interlacingLeftWeight=1;this.interlacingShift=31;break;
   default:for(let i=0;i<n;i++){const tmp=left[i]!;left[i]=((tmp+right[i]!)|0)>>1;right[i]=(tmp-right[i]!)|0;}this.interlacingLeftWeight=1;this.interlacingShift=1;break;
  }
 }
 /** alac_linear_predictor over a local copy of the coefficients (the adaptation does not persist). */
 private linearPredictor(ch:number){
  const state=this.lpc[ch]!,order=state.order,quant=state.quant,coeff=state.coeff.slice(),residual=this.predictorBuf[ch]!,samples=this.sampleBuf[ch]!,n=this.frameSamples,wss=this.writeSampleSize;
  if(order===31){residual[0]=samples[0]!;for(let i=1;i<n;i++)residual[i]=(samples[i]!-samples[i-1]!)|0;return;}
  if(order<=0)return;
  residual[0]=samples[0]!;
  // The warm-up loop is not bounded by the frame size; residuals past it are never coded.
  for(let i=1;i<=order;i++)residual[i]=signExtend((samples[i]??0)-(samples[i-1]??0),wss);
  let base=0;
  for(let i=order+1;i<n;i++){
   let sum=1<<(quant-1);
   for(let j=0;j<order;j++)sum=(sum+Math.imul((samples[base+order-j]!-samples[base]!)|0,coeff[j]!))|0;
   sum>>=quant;sum=(sum+samples[base]!)|0;
   const value=signExtend((samples[base+order+1]!-sum)|0,wss);residual[i]=value;
   let resVal=value;
   if(resVal){
    let index=order-1;const neg=resVal<0;
    while(index>=0&&(neg?resVal<0:resVal>0)){
     let val=(samples[base]!-samples[base+order-index]!)|0;let sign=val?(val>0?1:-1):0;
     if(neg)sign=-sign;
     coeff[index]=(coeff[index]!-sign)|0;val=Math.imul(val,sign);
     resVal=(resVal-Math.imul(val>>quant,order-index))|0;index--;
    }
   }
   base++;
  }
 }
 private encodeScalar(x:number,kIn:number,writeSampleSize:number){
  const pb=this.writer,k=Math.min(kIn,K_MODIFIER),divisor=(1<<k)-1,q=Math.trunc(x/divisor),r=x-q*divisor;
  if(q>8){pb.put(9,ALAC_ESCAPE_CODE);pb.put(writeSampleSize,x);return;}
  if(q)pb.put(q,(1<<q)-1);
  pb.put(1,0);
  if(k!==1){if(r>0)pb.put(k,r+1);else pb.put(k-1,0);}
 }
 private entropyCoder(ch:number){
  const samples=this.predictorBuf[ch]!,n=this.frameSamples,wss=this.writeSampleSize;
  let history=INITIAL_HISTORY,signModifier=0,i=0,at=0;
  while(i<n){
   let k=log2((history>>>9)+3);
   let x=(-2*samples[at]!-1)|0;x^=x>>31;
   at++;i++;
   this.encodeScalar(x-signModifier,k,wss);
   history=(history+Math.imul(x,HISTORY_MULT)-(Math.imul(history,HISTORY_MULT)>>>9))>>>0;
   signModifier=0;
   if(x>0xffff)history=0xffff;
   if(history<128&&i<n){
    let blockSize=0;
    k=7-log2(history)+((history+16)>>6);
    while(samples[at]===0&&i<n){at++;i++;blockSize++;}
    this.encodeScalar(blockSize,k,16);
    signModifier=blockSize<=0xffff?1:0;history=0;
   }
  }
 }
}
