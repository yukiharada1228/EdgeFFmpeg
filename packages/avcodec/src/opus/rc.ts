// SPDX-License-Identifier: LGPL-2.1-or-later
// The Opus range decoder, adapted from FFmpeg 9.0.2 libavcodec/opus/rc.c and rc.h (decoder half) with the checked
// big-endian get_bits reader of libavcodec/get_bits.h. Copyright (c) 2012 Andrew D'Addesio, (c) 2013-2014 Mozilla
// Corporation, (c) 2016 Rostislav Pehlivanov. See ../../NOTICE-OPUS.

/** av_log2 of a positive 32-bit value (31 - clz). */
export const log2u=(value:number):number=>31-Math.clz32(value);
/** opus_ilog: av_log2(i) + !!i. */
export const opusIlog=(value:number):number=>value?32-Math.clz32(value):0;

/**
 * OpusRangeCoder for decoding. `buf` is the whole packet followed by the AV_INPUT_BUFFER_PADDING_SIZE zero bytes: the
 * reference's bit reader reads the bytes that follow a frame (the next frame of the packet, then the padding) until its
 * index stops at size_in_bits + 8.
 */
export class OpusRangeDecoder {
 private buf:Uint8Array=new Uint8Array(0);private start=0;private index=0;private sizePlus8=0;
 range=0;value=0;totalBits=0;
 // RawBitsContext: position counts down from the right end of the frame.
 private rbPosition=0;private rbBytes=0;private cacheLen=0;private cacheVal=0;
 /** init_get_bits8: at most INT_MAX/8 - AV_INPUT_BUFFER_PADDING_SIZE bytes. */
 private getBits8():number{
  const i=this.index,at=this.start+(i>>>3),b=this.buf;
  const word=((b[at]!<<24)|(b[at+1]!<<16)|(b[at+2]!<<8)|b[at+3]!)>>>0;
  const value=((word<<(i&7))>>>24)&0xff;
  this.index=Math.min(this.sizePlus8,i+8);
  return value;
 }
 private getBits7():number{
  const i=this.index,at=this.start+(i>>>3),b=this.buf;
  const word=((b[at]!<<24)|(b[at+1]!<<16)|(b[at+2]!<<8)|b[at+3]!)>>>0;
  const value=((word<<(i&7))>>>25)&0x7f;
  this.index=Math.min(this.sizePlus8,i+7);
  return value;
 }
 private normalize():void{
  while(this.range<=0x800000){
   this.value=(((this.value<<8)|(this.getBits8()^0xff))&0x7fffffff)>>>0;
   this.range=(this.range<<8)>>>0;
   this.totalBits+=8;
  }
 }
 private update(scale:number,low:number,high:number,total:number):void{
  this.value=(this.value-Math.imul(scale,total-high))>>>0;
  this.range=low?Math.imul(scale,high-low)>>>0:(this.range-Math.imul(scale,total-high))>>>0;
  this.normalize();
 }
 /** ff_opus_rc_dec_init over `size` bytes of `buf` from `start`. */
 init(buf:Uint8Array,start:number,size:number):void{
  if(size<0||size>=0x0fffffff)throw new RangeError('Invalid Opus range coder size');
  this.buf=buf;this.start=start;this.index=0;this.sizePlus8=size*8+8;
  this.range=128;this.value=127-this.getBits7();this.totalBits=9;
  this.normalize();
 }
 /** rb.bytes: the raw bytes not yet read (ff_celt_decode_frame takes framebits from it). */
 get rawBytes():number{return this.rbBytes;}
 /** ff_opus_rc_dec_raw_init: raw bits are read backwards from `rightEnd` (an index into the packet buffer). */
 rawInit(rightEnd:number,bytes:number):void{this.rbPosition=rightEnd;this.rbBytes=bytes>>>0;this.cacheLen=0;this.cacheVal=0;}
 /** opus_rc_tell */
 tell():number{return (this.totalBits-log2u(this.range)-1)>>>0;}
 /** opus_rc_tell_frac */
 tellFrac():number{
  const totalBits=(this.totalBits<<3)>>>0;
  let rcbuffer=log2u(this.range)+1,range=this.range>>>(rcbuffer-16);
  for(let i=0;i<3;i++){
   range=Math.floor(range*range/32768);
   const bit=range>>>16;
   rcbuffer=(rcbuffer<<1)|bit;
   range>>>=bit;
  }
  return (totalBits-rcbuffer)>>>0;
 }
 /** ff_opus_rc_dec_cdf: cdf[0] is the total, cdf[1..] the cumulative frequencies. */
 decCdf(cdf:ArrayLike<number>,at=0):number{
  const total=cdf[at]!,scale=Math.floor(this.range/total);
  let symbol=Math.floor(this.value/scale)+1;
  symbol=total-Math.min(symbol,total);
  let k=0;
  while(cdf[at+1+k]!<=symbol)k++;
  const high=cdf[at+1+k]!,low=k?cdf[at+k]!:0;
  this.update(scale,low,high,total);
  return k;
 }
 /** ff_opus_rc_dec_log */
 decLog(bits:number):number{
  const scale=this.range>>>bits;let k:number;
  if(this.value>=scale){this.value=(this.value-scale)>>>0;this.range=(this.range-scale)>>>0;k=0;}
  else{this.range=scale;k=1;}
  this.normalize();
  return k;
 }
 /** ff_opus_rc_get_raw: 0 to 25 raw bits read backwards byte-wise from the end of the frame. */
 getRaw(count:number):number{
  while(this.rbBytes&&this.cacheLen<count){
   this.rbPosition--;
   this.cacheVal=(this.cacheVal|(this.buf[this.rbPosition]!<<this.cacheLen))>>>0;
   this.cacheLen+=8;this.rbBytes--;
  }
  const value=count>=32?this.cacheVal:(this.cacheVal&((2**count)-1))>>>0;
  this.cacheVal=count>=32?0:this.cacheVal>>>count;
  this.cacheLen=(this.cacheLen-count)>>>0;
  this.totalBits=(this.totalBits+count)>>>0;
  return value;
 }
 /** ff_opus_rc_dec_uint: a uniform value below `size`. */
 decUint(size:number):number{
  const bits=opusIlog((size-1)>>>0),total=bits>8?((size-1)>>>(bits-8))+1:size;
  const scale=Math.floor(this.range/total);
  let k=Math.floor(this.value/scale)+1;
  k=total-Math.min(k,total);
  this.update(scale,k,k+1,total);
  if(bits>8){k=((k<<(bits-8))|this.getRaw(bits-8))>>>0;return Math.min(k,size-1);}
  return k;
 }
 /** ff_opus_rc_dec_uint_step */
 decUintStep(k0:number):number{
  const total=(k0+1)*3+k0,scale=Math.floor(this.range/total);
  let symbol=Math.floor(this.value/scale)+1;
  symbol=total-Math.min(symbol,total);
  const k=symbol<(k0+1)*3?Math.floor(symbol/3):symbol-(k0+1)*2;
  this.update(scale,k<=k0?3*k:(k-1-k0)+3*(k0+1),k<=k0?3*(k+1):(k-k0)+3*(k0+1),total);
  return k;
 }
 /** ff_opus_rc_dec_uint_tri */
 decUintTri(qn:number):number{
  const half=(qn>>1)+1,total=half*half,scale=Math.floor(this.range/total);
  let center=Math.floor(this.value/scale)+1;
  center=total-Math.min(center,total);
  let k:number,low:number,symbol:number;
  if(center<total>>>1){
   k=(ffSqrt(8*center+1)-1)>>1;
   low=(k*(k+1))>>>1;symbol=k+1;
  }else{
   k=(2*(qn+1)-ffSqrt(8*(total-center-1)+1))>>1;
   low=total-(((qn+1-k)*(qn+2-k))>>>1);symbol=qn+1-k;
  }
  this.update(scale,low,low+symbol,total);
  return k;
 }
 /** ff_opus_rc_dec_laplace */
 decLaplace(symbolIn:number,decay:number):number{
  let value=0,low=0,symbol=symbolIn;
  const scale=this.range>>>15;
  let center=Math.floor(this.value/scale)+1;
  center=32768-Math.min(center,32768);
  if(center>=symbol){
   value++;low=symbol;
   symbol=1+(((32768-32-symbol)*(16384-decay))>>>15);
   while(symbol>1&&center>=low+2*symbol){
    value++;symbol*=2;low+=symbol;
    symbol=(((symbol-2)*decay)>>>15)+1;
   }
   if(symbol<=1){const distance=(center-low)>>>1;value+=distance;low+=2*distance;}
   if(center<low+symbol)value=-value;else low+=symbol;
  }
  this.update(scale,low,Math.min(low+symbol,32768),32768);
  return value;
 }
}

/** ff_sqrt (libavcodec/mathops.h): the integer square root, floor(sqrt(a)). */
export function ffSqrt(a:number):number{
 let r=Math.floor(Math.sqrt(a));
 while(r*r>a)r--;
 while((r+1)*(r+1)<=a)r++;
 return r;
}
