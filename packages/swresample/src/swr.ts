/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libswresample/swresample.c (swr_init, swr_convert,
 * swr_convert_internal, resample, swr_get_delay, swr_next_pts without compensation), resample.c (build_filter, resample_init,
 * multiple_resample, get_delay, resample_flush, invert_initial_buffer), resample_template.c / resample_dsp.c, aarch64/resample_init.c
 * and resample.S, audioconvert.c with aarch64/audio_convert_init.c and audio_convert_neon.S, rematrix.c / rematrix_template.c
 * (automatic mono/stereo matrices) and dither.c (rectangular and triangular noise), plus av_bessel_i0 (libavutil/mathematics.c)
 * and av_reduce (libavutil/rational.c). Copyright (c) 2004-2013 Michael Niedermayer, (c) 2008 Mans Rullgard, (c) 2014 Janne Grunau,
 * (c) 2017 Matthieu Bouron and the FFmpeg developers.
 * See packages/swresample/NOTICE-SWR.
 */
import {AudioConversionError} from './convert.js';
import {fma32,fma64} from './fma.js';
/** swr sample formats (AVSampleFormat names without the 64-bit integer formats). */
export type SwrSampleFormat='u8'|'s16'|'s32'|'flt'|'dbl'|'u8p'|'s16p'|'s32p'|'fltp'|'dblp';
/** Internal (int_sample_fmt) formats this port resamples, rematrixes and dithers in. */
export type SwrInternalFormat='s16p'|'fltp'|'dblp';
/** 'aarch64': the pinned darwin-arm64 reference with NEON (resample_common_float/s16 and the float-to-s16 converters in assembly);
 * 'scalar': the same reference under -cpuflags 0 (the compiled C). Both reproduce the arm64 object code, including its fused multiply-adds. */
export type SwrCpuProfile='aarch64'|'scalar';
export type SwrDitherMethod='none'|'rectangular'|'triangular';
export interface SwrConfig {
  readonly inFormat:SwrSampleFormat;readonly outFormat:SwrSampleFormat;
  readonly inRate:number;readonly outRate:number;
  /** Channel counts and native-order masks: mono 0x4, stereo 0x3. Only mono and stereo are rematrixed. */
  readonly inChannels:number;readonly outChannels:number;readonly inMask:bigint;readonly outMask:bigint;
  readonly filterSize?:number;readonly phaseShift?:number;readonly linearInterp?:boolean;readonly exactRational?:boolean;readonly cutoff?:number;
  /** tsf: forced internal format. */
  readonly internalFormat?:SwrInternalFormat|null;
  readonly dither?:SwrDitherMethod;
  readonly profile:SwrCpuProfile;
  /** The reference host's libm sin(); build_filter calls it per tap. Default Math.sin. */
  readonly sin?:(x:number)=>number;
  /** Bytes the filter bank may hold. */
  readonly maxStateBytes:number;
  /** Count outputs only: no filter bank is built and every output sample is zero (swr output counts never depend on values). */
  readonly countOnly?:boolean;
}
export class SwrError extends AudioConversionError {}
type Samples=Int16Array|Int32Array|Float32Array|Float64Array;
interface Buf {fmt:SwrInternalFormat;chCount:number;count:number;ch:Samples[]}
interface View {ch:Samples[];off:number}
const bytesPer:Readonly<Record<string,number>>={u8:1,s16:2,s32:4,flt:4,dbl:8};
const base=(format:string)=>format.endsWith('p')?format.slice(0,-1):format;
const enumOrder:readonly string[]=['u8','s16','s32','flt','dbl'];
const INT_MAX=2147483647;
function allocate(fmt:SwrInternalFormat,length:number):Samples{return fmt==='s16p'?new Int16Array(length):fmt==='fltp'?new Float32Array(length):new Float64Array(length);}
/** swri_realloc_audio: grows to twice the request and keeps the first `count` samples of every channel; true when it reallocated. */
function realloc(a:Buf,count:number):boolean{
  if(count<0||count>Math.floor(INT_MAX/2/bytesPer[base(a.fmt)]!/a.chCount))throw new SwrError('Audio buffer request exceeds INT_MAX');
  if(a.count>=count)return false;
  count*=2;
  const old=a.ch;a.ch=Array.from({length:a.chCount},(_,index)=>{const next=allocate(a.fmt,count);if(a.count&&old[index])next.set(old[index]!.subarray(0,a.count));return next;});
  a.count=count;return true;
}
const newBuf=(fmt:SwrInternalFormat,chCount:number):Buf=>({fmt,chCount,count:0,ch:[]});
const viewOf=(a:Buf,off=0):View=>({ch:a.ch,off});
function copyView(out:View,input:View,count:number,channels:number):void{for(let c=0;c<channels;c++)out.ch[c]!.set(input.ch[c]!.subarray(input.off,input.off+count),out.off);}
/** av_reduce with int64 inputs (BigInt), returning whether the reduction is exact. */
export function avReduce(num:bigint,den:bigint,max:bigint):{num:bigint;den:bigint;exact:boolean}{
  const abs=(value:bigint)=>value<0n?-value:value,sign=(num<0n)!==(den<0n);
  let a=abs(num),b=abs(den);while(b){[a,b]=[b,a%b];}
  const gcd=a;if(gcd){num=abs(num)/gcd;den=abs(den)/gcd;}
  let a0n=0n,a0d=1n,a1n=1n,a1d=0n;
  if(num<=max&&den<=max){a1n=num;a1d=den;den=0n;}
  while(den){
    let x=num/den;const next=num-den*x,a2n=x*a1n+a0n,a2d=x*a1d+a0d;
    if(a2n>max||a2d>max){
      if(a1n)x=(max-a0n)/a1n;
      if(a1d){const y=(max-a0d)/a1d;if(y<x)x=y;}
      if(den*(2n*x*a1d+a0d)>num*a1d){a1n=x*a1n+a0n;a1d=x*a1d+a0d;}
      break;
    }
    a0n=a1n;a0d=a1d;a1n=a2n;a1d=a2d;num=den;den=next;
  }
  return {num:sign?-a1n:a1n,den:a1d,exact:den===0n};
}
/** av_rescale_rnd(a, b, c, AV_ROUND_NEAR_INF) for the non-negative c swr uses. */
function rescaleNearInf(a:bigint,b:bigint,c:bigint):bigint{
  const product=a*b,half=c/2n;
  return product<0n?-((-product+half)/c):(product+half)/c;
}
const P1=[-2.2335582639474375249e+15,-5.5050369673018427753e+14,-3.2940087627407749166e+13,-8.4925101247114157499e+11,-1.1912746104985237192e+10,-1.0313066708737980747e+08,-5.9545626019847898221e+05,-2.4125195876041896775e+03,-7.0935347449210549190e+00,-1.5453977791786851041e-02,-2.5172644670688975051e-05,-3.0517226450451067446e-08,-2.6843448573468483278e-11,-1.5982226675653184646e-14,-5.2487866627945699800e-18];
const Q1=[-2.2335582639474375245e+15,7.8858692566751002988e+12,-1.2207067397808979846e+10,1.0377081058062166144e+07,-4.8527560179962773045e+03,1.0];
function evalPoly(coeff:readonly number[],x:number):number{let sum=coeff[coeff.length-1]!;for(let i=coeff.length-2;i>=0;i--){sum*=x;sum+=coeff[i]!;}return sum;}
/** av_bessel_i0 for |x| <= 15 (kaiser_beta 9 keeps every argument there): two unfused Horner polynomials in x*x. */
export function besselI0(x:number):number{
  if(x===0)return 1;
  x=Math.abs(x);
  if(!(x<=15))throw new SwrError('av_bessel_i0 beyond 15 (kaiser_beta above 15) is not implemented');
  const y=x*x;return evalPoly(P1,y)/evalPoly(Q1,y);
}
const lrintf=(value:number)=>{const single=Math.fround(value);return roundHalfEven(single);};
function roundHalfEven(value:number):number{const low=Math.floor(value),fraction=value-low;return fraction<0.5?low:fraction>0.5?low+1:low%2===0?low:low+1;}
const clip16=(value:number)=>value<-32768?-32768:value>32767?32767:value;
/** The resampler state of resample.c (ResampleContext) with its filter bank. */
interface Resampler {
  readonly format:SwrInternalFormat;readonly phaseCount:number;readonly linear:boolean;readonly filterLength:number;readonly filterAlloc:number;
  readonly bank:Samples;readonly countOnly:boolean;readonly srcIncr:number;readonly dstIncr:number;readonly dstIncrDiv:number;readonly dstIncrMod:number;
  index:number;frac:number;
}
/** build_filter for the Kaiser window, as the pinned arm64 object computes it: x = factor*((i-center - ph/phase_count)*pi),
 * y = sin(x)/x (or the alternating sin_lut over x when upsampling), w = (x+x)/((factor*taps)*pi), one fused 1-w*w, then
 * y*I0(beta*sqrt(max(.,0))); norm sums phase zero; coefficients are (y*scale)/norm stored as float, double or lrintf-clipped int16,
 * mirrored in place for even phase counts. */
function buildFilter(format:SwrInternalFormat,bank:Samples,factor:number,tapCount:number,alloc:number,phaseCount:number,scale:number,beta:number,sin:(x:number)=>number,signal?:AbortSignal):void{
  const phNb=phaseCount%2?phaseCount:Math.trunc(phaseCount/2)+1,center=Math.trunc((tapCount-1)/2),tab=new Float64Array(tapCount+1),sinLut=new Float64Array(phNb);
  let norm=0;
  if(factor>1)factor=1;
  if(factor===1)for(let ph=0;ph<phNb;ph++)sinLut[ph]=sin(ph*Math.PI/phaseCount)*(center&1?1:-1);
  const denominator=factor*tapCount*Math.PI;
  for(let ph=0;ph<phNb;ph++){
    signal?.throwIfAborted();
    let s=sinLut[ph]!;const offset=ph/phaseCount;
    for(let i=0;i<tapCount;i++){
      const x=factor*((i-center-offset)*Math.PI);
      let y=x===0?1:factor===1?s/x:sin(x)/x;
      const w=(x+x)/denominator;
      y*=besselI0(beta*Math.sqrt(Math.max(fma64(-w,w,1),0)));
      tab[i]=y;s=-s;
      if(!ph)norm+=y;
    }
    const row=ph*alloc,mirror=(phaseCount-ph)*alloc;
    for(let i=0;i<tapCount;i++){const value=tab[i]!*scale/norm;bank[row+i]=format==='s16p'?clip16(lrintf(value)):value;}
    if(phaseCount%2)continue;
    for(let i=0;i<tapCount;i++)bank[mirror+tapCount-1-i]=bank[row+i]!;
  }
}
export type SwrFilterOptions=Required<Pick<SwrConfig,'filterSize'|'phaseShift'|'exactRational'|'cutoff'>>;
/** resample_init geometry: factor, filter_length (even), filter_alloc and phase_count (the exact rational one when it fits). */
export function swrFilterGeometry(options:SwrFilterOptions,outRate:number,inRate:number):{readonly factor:number;readonly filterLength:number;readonly filterAlloc:number;readonly phaseCount:number}{
  const cutoff=options.cutoff?options.cutoff:0.97,product=outRate*cutoff/inRate,factor=product>1?1:product;
  let phaseCount=2**options.phaseShift;
  const ratio=options.filterSize/factor;
  if(ratio>Math.trunc(INT_MAX/256))throw new SwrError('Filter length too large');
  let filterLength=Math.max(Math.min(Math.ceil(ratio),INT_MAX),1);
  if(filterLength>1)filterLength=(filterLength+1)&~1;
  if(options.exactRational){const exact=avReduce(BigInt(outRate),BigInt(inRate),BigInt(INT_MAX));if(exact.num<=BigInt(phaseCount))phaseCount=Number(exact.num);}
  return {factor,filterLength,filterAlloc:(filterLength+7)&~7,phaseCount};
}
/** The filter bank resample_init allocates (filter_alloc x (phase_count + 1) coefficients), in bytes. */
export function swrFilterBankBytes(options:SwrFilterOptions,outRate:number,inRate:number,format:SwrInternalFormat):number{
  const {filterAlloc,phaseCount}=swrFilterGeometry(options,outRate,inRate);return filterAlloc*(phaseCount+1)*bytesPer[base(format)]!;
}
/** swr_init's int_sample_fmt choice for the default engine (tsf unset). */
export function swrInternalFormat(inFormat:SwrSampleFormat,outFormat:SwrSampleFormat,resample:boolean,rematrix:boolean):SwrInternalFormat|'s32p'{
  const inBytes=bytesPer[base(inFormat)]!,outBytes=bytesPer[base(outFormat)]!;
  if(inBytes<=2&&outBytes<=2&&!resample)return 's16p';
  if(inBytes+outBytes<=3)return 's16p';
  if(inBytes<=2&&!rematrix&&!resample)return 's16p';
  if(base(inFormat)==='s32'&&base(outFormat)==='s32'&&!rematrix&&!resample)return 's32p';
  return inBytes<=4?'fltp':'dblp';
}
/** swri_dither_init's noise scale (0: no dither) for an internal and output format. */
export function swrDitherScale(internal:string,outFormat:string):number{
  const intBase=base(internal),outBase=base(outFormat);let scale=0;
  if(intBase==='flt'||intBase==='dbl'){if(outBase==='s32')scale=2**-31;if(outBase==='s16')scale=2**-15;if(outBase==='u8')scale=2**-7;}
  if(intBase==='s16'&&outBase==='u8')scale=256;
  return scale;
}
function initResampler(config:Required<Pick<SwrConfig,'filterSize'|'phaseShift'|'linearInterp'|'exactRational'|'cutoff'|'maxStateBytes'|'countOnly'>>,outRate:number,inRate:number,format:SwrInternalFormat,sin:(x:number)=>number,signal?:AbortSignal):Resampler{
  const {factor,filterLength,filterAlloc,phaseCount}=swrFilterGeometry(config,outRate,inRate),width=bytesPer[base(format)]!,bankBytes=filterAlloc*(phaseCount+1)*width;
  if(!Number.isSafeInteger(bankBytes)||bankBytes>config.maxStateBytes)throw new SwrError(`Resampler filter bank of ${filterAlloc}x${phaseCount+1} coefficients exceeds the state budget`);
  const bank=allocate(format,config.countOnly?0:filterAlloc*(phaseCount+1));
  if(!config.countOnly)buildFilter(format,bank,factor,filterLength,filterAlloc,phaseCount,format==='s16p'?32768:1,9,sin,signal);
  // The extra row: phase 0 shifted by one tap (linear interpolation reads row phase_count).
  if(!config.countOnly){bank.copyWithin(filterAlloc*phaseCount+1,0,filterAlloc-1);bank[filterAlloc*phaseCount]=bank[filterAlloc-1]!;}
  if(filterLength===1&&phaseCount===1)throw new SwrError('The one-tap nearest-sample resampler (filter_size 0 or 1 at a phase count of 1) is not implemented');
  const incr=avReduce(BigInt(outRate),BigInt(inRate)*BigInt(phaseCount),BigInt(Math.trunc(INT_MAX/2)));
  if(!incr.exact)throw new SwrError('Failed to initialize resampler');
  let srcIncr=Number(incr.num),dstIncr=Number(incr.den);
  while(dstIncr<2**20&&srcIncr<2**20){dstIncr*=2;srcIncr*=2;}
  return {format,phaseCount,linear:config.linearInterp,filterLength,filterAlloc,bank,countOnly:config.countOnly,srcIncr,dstIncr,dstIncrDiv:Math.trunc(dstIncr/srcIncr),dstIncrMod:dstIncr%srcIncr,index:-phaseCount*Math.trunc((filterLength-1)/2),frac:0};
}
/** One output sample of resample_common: the dot product of `length` taps as the reference computes it for the format and profile. */
function dotCommon(c:Resampler,profile:SwrCpuProfile,src:Samples,s:number,f:number):number{
  const bank=c.bank,L=c.filterLength;
  if(c.format==='fltp'){
    if(profile==='aarch64'){
      // ff_resample_common_float_neon: apply_filter_x8 (or x4) keeps four fmla lanes (lane j takes taps j, j+4, ...), two faddp
      // reduce them as (l0+l1)+(l2+l3); the C tail adds the remaining taps with fmadd. Fewer than four taps: fmul, then fmadd.
      const block=L>=8?L&~7:L>=4?L&~3:0;let val:number,i=block;
      if(block){let l0=0,l1=0,l2=0,l3=0;for(let k=0;k<block;k+=4){l0=fma32(src[s+k]!,bank[f+k]!,l0);l1=fma32(src[s+k+1]!,bank[f+k+1]!,l1);l2=fma32(src[s+k+2]!,bank[f+k+2]!,l2);l3=fma32(src[s+k+3]!,bank[f+k+3]!,l3);}val=Math.fround(Math.fround(l0+l1)+Math.fround(l2+l3));}
      else{val=Math.fround(src[s]!*bank[f]!);i=1;}
      for(;i<L;i++)val=fma32(src[s+i]!,bank[f+i]!,val);
      return val;
    }
    // resample_common_float: even/odd accumulators; clang vectorizes the first (pairs & ~3) pairs from 8 taps on with separately
    // rounded products added in order, and contracts the remaining pairs (and an odd last tap) into fmadd.
    if(L===1)return Math.fround(src[s]!*bank[f]!);
    const pairs=L>>1,vector=L>=8?pairs&~3:0;let val=0,val2=0,p=0;
    for(;p<vector;p++){val=Math.fround(val+Math.fround(src[s+2*p]!*bank[f+2*p]!));val2=Math.fround(val2+Math.fround(src[s+2*p+1]!*bank[f+2*p+1]!));}
    for(;p<pairs;p++){val=fma32(src[s+2*p]!,bank[f+2*p]!,val);val2=fma32(src[s+2*p+1]!,bank[f+2*p+1]!,val2);}
    if(L&1)val=fma32(src[s+L-1]!,bank[f+L-1]!,val);
    return Math.fround(val2+val);
  }
  if(c.format==='dblp'){
    // resample_common_double (C on every profile): vectorized unfused pairs in blocks of eight from 16 taps on, then fmadd.
    if(L===1)return src[s]!*bank[f]!;
    const pairs=L>>1,vector=L>=16?pairs&~7:0;let val=0,val2=0,p=0;
    for(;p<vector;p++){val+=src[s+2*p]!*bank[f+2*p]!;val2+=src[s+2*p+1]!*bank[f+2*p+1]!;}
    for(;p<pairs;p++){val=fma64(src[s+2*p]!,bank[f+2*p]!,val);val2=fma64(src[s+2*p+1]!,bank[f+2*p+1]!,val2);}
    if(L&1)val=fma64(src[s+L-1]!,bank[f+L-1]!,val);
    return val2+val;
  }
  if(profile==='aarch64'){
    // ff_resample_common_s16_neon: smlal into 32-bit lanes (wrapping), addp, the C tail, then (v + (1<<14)) >> 15 in 32 bits.
    let val=0;for(let i=0;i<L;i++)val=(val+Math.imul(src[s+i]!,bank[f+i]!))|0;
    return clip16(((val+16384)|0)>>15);
  }
  // resample_common_int16: val starts at 1<<14, both 32-bit accumulators wrap, their int64 sum shifts by 15.
  let val=16384,val2=0,i=0;
  for(;i+1<L;i+=2){val=(val+Math.imul(src[s+i]!,bank[f+i]!))|0;val2=(val2+Math.imul(src[s+i+1]!,bank[f+i+1]!))|0;}
  if(i<L)val=(val+Math.imul(src[s+i]!,bank[f+i]!))|0;
  return clip16(Math.floor((val+val2)/32768));
}
/** One output sample of resample_linear (C on every profile). */
function dotLinear(c:Resampler,src:Samples,s:number,f:number,frac:number,inverse:number):number{
  const bank=c.bank,L=c.filterLength,g=f+c.filterAlloc;
  if(c.format==='fltp'){
    let val:number,v2:number,i:number;
    if(L>=4){
      // Vectorized: the first L & ~3 taps as separately rounded products added in order from +0, then fmadd.
      const vector=L&~3;val=0;v2=0;
      for(i=0;i<vector;i++){val=Math.fround(val+Math.fround(src[s+i]!*bank[f+i]!));v2=Math.fround(v2+Math.fround(src[s+i]!*bank[g+i]!));}
    }else{val=Math.fround(src[s]!*bank[f]!);v2=Math.fround(src[s]!*bank[g]!);i=1;}
    for(;i<L;i++){val=fma32(src[s+i]!,bank[f+i]!,val);v2=fma32(src[s+i]!,bank[g+i]!,v2);}
    // val += (v2 - val) * inv_src_incr * frac: float difference, double product, then one fused add in double.
    return Math.fround(fma64(inverse*Math.fround(v2-val),frac,val));
  }
  if(c.format==='dblp'){
    let val=0,v2=0;
    for(let i=0;i<L;i++){val=fma64(src[s+i]!,bank[f+i]!,val);v2=fma64(src[s+i]!,bank[g+i]!,v2);}
    return fma64(inverse*(v2-val),frac,val);
  }
  // resample_linear_int16: unsigned 32-bit accumulators from 1<<14; (int32)(v2 - val) * frac / src_incr in int64.
  let val=16384,v2=16384;
  for(let i=0;i<L;i++){val=(val+Math.imul(src[s+i]!,bank[f+i]!))|0;v2=(v2+Math.imul(src[s+i]!,bank[g+i]!))|0;}
  const delta=Number(BigInt((v2-val)|0)*BigInt(frac)/BigInt(c.srcIncr));
  val=(val+delta)|0;
  return clip16(val>>15);
}
function resampleRun(c:Resampler,profile:SwrCpuProfile,linear:boolean,dst:Samples,dstOff:number,src:Samples,srcOff:number,n:number,update:boolean):number{
  let index=c.index,frac=c.frac,sampleIndex=0;
  const inverse=1/c.srcIncr;
  while(index>=c.phaseCount){sampleIndex++;index-=c.phaseCount;}
  for(let d=0;d<n;d++){
    const f=c.filterAlloc*index;
    dst[dstOff+d]=c.countOnly?0:linear?dotLinear(c,src,srcOff+sampleIndex,f,frac,inverse):dotCommon(c,profile,src,srcOff+sampleIndex,f);
    frac+=c.dstIncrMod;index+=c.dstIncrDiv;
    if(frac>=c.srcIncr){frac-=c.srcIncr;index++;}
    while(index>=c.phaseCount){sampleIndex++;index-=c.phaseCount;}
  }
  if(update){c.frac=frac;c.index=index;}
  return sampleIndex;
}
/** The dither noise of swri_get_dither for one channel. */
function ditherNoise(method:SwrDitherMethod,fmt:SwrInternalFormat,length:number,seed:number,scale:number):Samples{
  const out=allocate(fmt,length),tmp=new Float64Array(length+2);
  for(let i=0;i<length+2;i++){
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    let v:number;
    if(method==='rectangular')v=seed/4294967295-0.5;
    else{v=seed/4294967295;seed=(Math.imul(seed,1664525)+1013904223)>>>0;v-=seed/4294967295;}
    tmp[i]=v;
  }
  for(let i=0;i<length;i++){const v=tmp[i]!*scale;out[i]=fmt==='s16p'?Math.trunc(v):v;}
  return out;
}
/** Float to s16 after lrintf: C conversions take the long result through int before av_clip_int16. */
function lrintToInt(value:number):number{
  if(Number.isNaN(value))return 0;
  const rounded=roundHalfEven(value);
  // fcvtzs saturates to int64 before the int truncation.
  if(rounded>=2**63)return -1;if(rounded<=-(2**63))return 0;
  return Number(BigInt.asIntN(32,BigInt(rounded)));
}
function rintInt32Clip(value:number):number{if(Number.isNaN(value))return 0;const r=roundHalfEven(value);return r<-2147483648?-2147483648:r>2147483647?2147483647:r;}
/** CONV_FUNC expressions of audioconvert.c, from a read input value to the stored output value. */
function convertValue(out:string,input:string,x:number):number{
  switch(input){
    case 'u8':return out==='u8'?x:out==='s16'?((x-128)<<8)<<16>>16:out==='s32'?((x-128)<<24)|0:out==='flt'?Math.fround((x-128)/128):(x-128)/128;
    case 's16':return out==='u8'?((x>>8)+0x80)&0xff:out==='s16'?x:out==='s32'?x*65536:out==='flt'?x/32768:x/32768;
    case 's32':return out==='u8'?((x>>24)+0x80)&0xff:out==='s16'?x>>16:out==='s32'?x:out==='flt'?Math.fround(x)*2**-31:x*2**-31;
    case 'flt':{
      if(out==='u8'){const v=lrintToInt(Math.fround(x*128))+0x80;return v<0?0:v>255?255:v;}
      if(out==='s16')return clip16(lrintToInt(Math.fround(x*32768)));
      if(out==='s32')return rintInt32Clip(Math.fround(x*2147483648));
      return x;
    }
    default:{
      if(out==='u8'){const v=lrintToInt(x*128)+0x80;return v<0?0:v>255?255:v;}
      if(out==='s16')return clip16(lrintToInt(x*32768));
      if(out==='s32')return rintInt32Clip(x*2147483648);
      return out==='flt'?Math.fround(x):x;
    }
  }
}
const q31=(x:number)=>{if(Number.isNaN(x))return 0;const v=Math.trunc(x*2147483648);return v>2147483647?2147483647:v< -2147483648?-2147483648:v;};
/** A planar or packed sample source/destination: internal typed arrays or caller bytes. */
interface Port {read(channel:number,index:number):number;write(channel:number,index:number,value:number):void;readonly planar:boolean;readonly aligned:boolean}
function viewPort(view:View):Port{return {planar:true,aligned:true,read:(channel,index)=>view.ch[channel]![view.off+index]!,write:(channel,index,value)=>{view.ch[channel]![view.off+index]=value;}};}
/** Caller bytes of `format`; `offset` is in samples. */
export interface SwrBytes {readonly planes:readonly Uint8Array[];readonly offset:number}
function bytesPort(bytes:SwrBytes,format:SwrSampleFormat,channels:number):Port{
  const planar=format.endsWith('p'),b=base(format),width=bytesPer[b]!,views=bytes.planes.map(plane=>new DataView(plane.buffer,plane.byteOffset,plane.byteLength));
  const at=(channel:number,index:number)=>((planar?0:channel)+(bytes.offset+index)*(planar?1:channels))*width;
  const view=(channel:number)=>views[planar?channel:0]!;
  const read=b==='u8'?(c:number,i:number)=>view(c).getUint8(at(c,i)):b==='s16'?(c:number,i:number)=>view(c).getInt16(at(c,i),true):b==='s32'?(c:number,i:number)=>view(c).getInt32(at(c,i),true):b==='flt'?(c:number,i:number)=>view(c).getFloat32(at(c,i),true):(c:number,i:number)=>view(c).getFloat64(at(c,i),true);
  const write=b==='u8'?(c:number,i:number,v:number)=>view(c).setUint8(at(c,i),v):b==='s16'?(c:number,i:number,v:number)=>view(c).setInt16(at(c,i),v,true):b==='s32'?(c:number,i:number,v:number)=>view(c).setInt32(at(c,i),v,true):b==='flt'?(c:number,i:number,v:number)=>view(c).setFloat32(at(c,i),v,true):(c:number,i:number,v:number)=>view(c).setFloat64(at(c,i),v,true);
  return {planar:planar||channels===1,aligned:true,read,write};
}
/** swri_audio_convert: the NEON float-to-s16 kernels take the first len & ~15 samples of aligned buffers (flt->s16 and fltp->s16p
 * round with sqrshrn; fltp->s16 with two channels floors with sri), the C expressions the rest. */
function audioConvert(outFmt:string,inFmt:string,channels:number,out:Port,input:Port,len:number,profile:SwrCpuProfile):void{
  const ob=base(outFmt),ib=base(inFmt);
  let off=0;
  if(profile==='aarch64'&&ib==='flt'&&ob==='s16'&&out.aligned&&input.aligned){
    const planarOut=out.planar,planarIn=input.planar;
    let mode:'round'|'floor'|null=null;
    if(planarOut===planarIn)mode='round';
    else if(!planarOut&&planarIn&&channels===2)mode='floor';
    else if(!planarOut&&planarIn&&channels>2)throw new SwrError('NEON fltp to s16 conversion of more than two channels is not implemented');
    if(mode){
      off=len&~15;
      for(let c=0;c<channels;c++)for(let i=0;i<off;i++){const v=q31(input.read(c,i));out.write(c,i,mode==='round'?Math.min(32767,Math.max(-32768,Math.floor((v+32768)/65536))):Math.floor(v/65536));}
    }
  }
  for(let c=0;c<channels;c++)for(let i=off;i<len;i++)out.write(c,i,convertValue(ob,ib,input.read(c,i)));
}
const monoMask=4n,stereoMask=3n;
/** A swr context configured once (swr_alloc_set_opts2 + swr_init) for the default engine. */
export class SwrContext {
  readonly inRate:number;readonly outRate:number;readonly inChannels:number;readonly internal:SwrInternalFormat;readonly resampleFirst:boolean;
  readonly rematrix:boolean;readonly fullConvert:boolean;readonly dither:SwrDitherMethod;
  private readonly config:SwrConfig;private readonly resampler:Resampler|null;
  private readonly inBuffer:Buf;private readonly postin:Buf;private readonly midbuf:Buf;private readonly preout:Buf;private readonly noise:Buf|null;
  private inBufferIndex=0;private inBufferCount=0;private resampleInConstraint=false;private flushed=false;
  private firstpts:bigint|null=null;private outpts=0n;private noisePos=0;private readonly noiseScale:number;
  private readonly matrix:readonly (readonly number[])[];
  constructor(config:SwrConfig,signal?:AbortSignal){
    this.config=config;
    const {inFormat,outFormat,inRate,outRate,inChannels,outChannels,inMask,outMask}=config;
    for(const format of [inFormat,outFormat])if(!Object.hasOwn(bytesPer,base(format))||(format.endsWith('p')&&!Object.hasOwn(bytesPer,format.slice(0,-1))))throw new SwrError(`Unsupported swr sample format ${format}`);
    if(!Number.isSafeInteger(inRate)||inRate<=0||inRate>INT_MAX)throw new SwrError(`Requested input sample rate ${inRate} is invalid`);
    if(!Number.isSafeInteger(outRate)||outRate<=0||outRate>INT_MAX)throw new SwrError(`Requested output sample rate ${outRate} is invalid`);
    if(!Number.isSafeInteger(inChannels)||inChannels<1||inChannels>=64||!Number.isSafeInteger(outChannels)||outChannels<1||outChannels>=64)throw new SwrError('Invalid swr channel count');
    this.inRate=inRate;this.outRate=outRate;this.inChannels=inChannels;
    this.rematrix=inMask!==outMask||inChannels!==outChannels;
    if(this.rematrix&&!((inMask===monoMask||inMask===stereoMask)&&(outMask===monoMask||outMask===stereoMask)&&inChannels===(inMask===monoMask?1:2)&&outChannels===(outMask===monoMask?1:2)))throw new SwrError('Only mono and stereo rematrixing is implemented');
    const resample=outRate!==inRate;
    let internal:string=config.internalFormat??swrInternalFormat(inFormat,outFormat,resample,this.rematrix);
    // s32p is only chosen for an s32 to s32 copy, which swr_init turns into a full conversion (no dither applies to it).
    if(internal==='s32p'&&!resample&&!this.rematrix)internal='fltp';
    if(!['s16p','fltp','dblp'].includes(internal))throw new SwrError(`Unsupported internal sample format ${internal}`);
    this.internal=internal as SwrInternalFormat;
    // swri_dither_init: noise only when reducing float or s32/s16 precision; dither_scale 1.
    const intBase=base(this.internal),outBase=base(outFormat),scale=swrDitherScale(this.internal,outFormat);
    this.dither=scale===0?'none':config.dither??'none';this.noiseScale=scale;
    this.resampler=resample?initResampler({filterSize:config.filterSize??32,phaseShift:config.phaseShift??10,linearInterp:config.linearInterp??true,exactRational:config.exactRational??true,cutoff:config.cutoff??0,maxStateBytes:config.maxStateBytes,countOnly:config.countOnly??false},outRate,inRate,this.internal,config.sin??Math.sin,signal):null;
    this.resampleFirst=Math.trunc(outChannels/inChannels)-1<Math.fround(outRate/inRate)-1;
    this.fullConvert=!resample&&!this.rematrix&&this.dither==='none';
    const bufferChannels=this.resampleFirst?inChannels:outChannels;
    this.inBuffer=newBuf(this.internal,bufferChannels);
    this.postin=newBuf(this.internal,inChannels);this.midbuf=newBuf(this.internal,bufferChannels);this.preout=newBuf(this.internal,outChannels);
    this.noise=this.dither!=='none'?newBuf(this.internal,outChannels):null;
    // auto_matrix: maxval 1 for integer output or internal formats (the coefficients are normalized to sum 1), else INT_MAX.
    const maxval=enumOrder.indexOf(outBase)<3||enumOrder.indexOf(intBase)<3?1:INT_MAX;
    const rows:number[][]=[];
    if(this.rematrix){
      if(inChannels===2){const sum=Math.abs(Math.SQRT1_2)+Math.abs(Math.SQRT1_2);let row=[Math.SQRT1_2,Math.SQRT1_2];if(sum>maxval){const coef=sum/maxval;row=row.map(value=>value/coef);}rows.push(row);}
      else{rows.push([Math.SQRT1_2],[Math.SQRT1_2]);}
    }
    this.matrix=rows;
  }
  /** swr_get_delay */
  delay(base:bigint):bigint{
    const c=this.resampler;
    if(c){
      let num=BigInt(this.inBufferCount-Math.trunc((c.filterLength-1)/2));
      num*=BigInt(c.phaseCount);num-=BigInt(c.index);num*=BigInt(c.srcIncr);num-=BigInt(c.frac);
      return rescaleNearInf(num,base,BigInt(this.inRate)*BigInt(c.srcIncr)*BigInt(c.phaseCount));
    }
    return (BigInt(this.inBufferCount)*base+BigInt(this.inRate>>1))/BigInt(this.inRate);
  }
  /** swr_next_pts without compensation (min_comp FLT_MAX); null is INT64_MIN. */
  nextPts(pts:bigint|null):bigint{
    if(pts===null)return this.outpts;
    if(this.firstpts===null){this.outpts=pts;this.firstpts=pts;}
    this.outpts=pts-this.delay(BigInt(this.inRate)*BigInt(this.outRate));
    return this.outpts;
  }
  /** swr_convert: `input` null flushes (in_arg NULL), an empty SwrBytes drains without input. Writes at most outCount samples of
   * outFormat into `output` and returns the count. */
  convert(output:SwrBytes,outCount:number,input:SwrBytes|null,inCount:number):number{
    if(input===null){
      if(this.resampler){if(!this.flushed)this.flush();this.resampleInConstraint=false;this.flushed=true;}
      else if(!this.inBufferCount)return 0;
      inCount=0;
    }
    const inPort=input?bytesPort(input,this.config.inFormat,this.config.inChannels):null;
    const outPort=bytesPort(output,this.config.outFormat,this.config.outChannels);
    if(this.resampler){
      const ret=this.convertInternal(outPort,outCount,inPort,inCount);
      if(ret>0)this.outpts+=BigInt(ret)*BigInt(this.inRate);
      return ret;
    }
    // Without resampling, aresample always offers more output than input, so nothing is buffered here.
    if(this.inBufferCount)throw new SwrError('Buffered swr input without resampling is not implemented');
    if(!inCount||!inPort)return 0;
    if(inCount>outCount)throw new SwrError('Buffered swr input without resampling is not implemented');
    const ret=this.convertInternal(outPort,inCount,inPort,inCount);
    if(ret>0)this.outpts+=BigInt(ret)*BigInt(this.inRate);
    return ret;
  }
  private flush():void{
    const c=this.resampler!,a=this.inBuffer,reflection=Math.trunc((Math.min(this.inBufferCount,c.filterLength)+1)/2);
    realloc(a,this.inBufferIndex+this.inBufferCount+reflection);
    for(let i=0;i<a.chCount;i++)for(let j=0;j<reflection;j++)a.ch[i]![this.inBufferIndex+this.inBufferCount+j]=a.ch[i]![this.inBufferIndex+this.inBufferCount-j-1]!;
    this.inBufferCount+=reflection;
  }
  private convertInternal(out:Port,outCount:number,input:Port|null,inCount:number):number{
    const cfg=this.config;
    if(this.fullConvert){audioConvert(cfg.outFormat,cfg.inFormat,cfg.inChannels,out,input!,inCount,cfg.profile);return outCount;}
    realloc(this.postin,inCount);
    if(this.resampleFirst)realloc(this.midbuf,outCount);else realloc(this.midbuf,inCount);
    realloc(this.preout,outCount);
    const postin:View=viewOf(this.postin);
    if(input&&inCount)audioConvert(this.internal,cfg.inFormat,cfg.inChannels,viewPort(postin),input,inCount,cfg.profile);
    let midbuf:View=viewOf(this.midbuf),preout:View=viewOf(this.preout);
    if(this.resampleFirst){
      if(this.resampler)outCount=this.resample(midbuf,outCount,postin,inCount);else midbuf=postin;
      if(this.rematrix)this.remix(preout,midbuf,outCount);else preout=midbuf;
    }else{
      if(this.rematrix)this.remix(midbuf,postin,inCount);else midbuf=postin;
      if(this.resampler)outCount=this.resample(preout,outCount,midbuf,inCount);else preout=midbuf;
    }
    if(outCount){
      const convSrc=preout;
      if(this.noise){
        const noise=this.noise,ditherCount=Math.max(outCount,1<<16);
        if(realloc(noise,ditherCount))for(let ch=0;ch<noise.chCount;ch++)noise.ch[ch]=ditherNoise(this.dither,this.internal,noise.count,Number((12345678913579n*BigInt(ch)+3141592n)%2718281828n),this.noiseScale);
        if(this.noisePos+outCount>noise.count)this.noisePos=0;
        // sum2 with native_one: one fused add of the noise (integer formats: exact sums).
        for(let ch=0;ch<cfg.outChannels;ch++){
          const samples=convSrc.ch[ch]!,n=noise.ch[ch]!;
          for(let i=0;i<outCount;i++){const a=samples[convSrc.off+i]!,b=n[this.noisePos+i]!;samples[convSrc.off+i]=this.internal==='fltp'?fma32(1,a,b):this.internal==='dblp'?a+b:(((32768*a+32768*b+16384)|0)>>15);}
        }
        this.noisePos+=outCount;
      }
      audioConvert(cfg.outFormat,this.internal,cfg.outChannels,out,viewPort(convSrc),outCount,cfg.profile);
    }
    return outCount;
  }
  /** swri_rematrix for the automatic mono/stereo matrices: sum2 (stereo to mono) or copy per channel (mono to stereo). */
  private remix(out:View,input:View,len:number):void{
    const fmt=this.internal;
    const row=(index:number)=>this.matrix[index]!;
    if(this.matrix.length===1){
      const [c1,c2]=row(0) as [number,number],o=out.ch[0]!,a=input.ch[0]!,b=input.ch[1]!;
      if(fmt==='fltp'){const f1=Math.fround(c1),f2=Math.fround(c2);for(let i=0;i<len;i++)o[out.off+i]=fma32(f1,a[input.off+i]!,Math.fround(f2*b[input.off+i]!));}
      else if(fmt==='dblp'){for(let i=0;i<len;i++)o[out.off+i]=fma64(c1,a[input.off+i]!,c2*b[input.off+i]!);}
      else{const [n1,n2]=quantize([c1,c2]) as [number,number];for(let i=0;i<len;i++)o[out.off+i]=((Math.imul(n1,a[input.off+i]!)+Math.imul(n2,b[input.off+i]!)+16384)|0)>>15;}
      return;
    }
    for(let ch=0;ch<2;ch++){
      const c=row(ch)[0]!,o=out.ch[ch]!,a=input.ch[0]!;
      if(c===1){o.set(a.subarray(input.off,input.off+len),out.off);continue;}
      if(fmt==='fltp'){const f=Math.fround(c);for(let i=0;i<len;i++)o[out.off+i]=Math.fround(f*a[input.off+i]!);}
      else if(fmt==='dblp'){for(let i=0;i<len;i++)o[out.off+i]=c*a[input.off+i]!;}
      else{const [n]=quantize([c]);for(let i=0;i<len;i++)o[out.off+i]=((Math.imul(n!,a[input.off+i]!)+16384)|0)>>15;}
    }
  }
  /** resample() of swresample.c: the initial reflection, the history buffer and direct processing of the input. */
  private resample(outParam:View,outCount:number,inParam:View,inCount:number):number{
    const c=this.resampler!,profile=this.config.profile,channels=this.inBuffer.chCount;
    let out:View={...outParam},input:View={...inParam},retSum=0;
    let border=this.invertInitialBuffer(input,inCount);
    if(border===INT_MAX)return 0;
    if(border){input={ch:input.ch,off:input.off+border};inCount-=border;this.resampleInConstraint=false;}
    const multiple=(dst:View,dstSize:number,src:View,srcSize:number):{size:number;consumed:number}=>{
      const endIndex=(1n+BigInt(srcSize)-BigInt(c.filterLength))*BigInt(c.phaseCount);
      const deltaFrac=(endIndex-BigInt(c.index))*BigInt(c.srcIncr)-BigInt(c.frac);
      const deltaN=Number((deltaFrac+BigInt(c.dstIncr)-1n)/BigInt(c.dstIncr));
      dstSize=Math.max(Math.min(dstSize,deltaN),0);let consumed=0;
      if(dstSize>0){
        const linear=c.linear&&(c.frac!==0||c.dstIncrMod!==0);
        for(let i=0;i<channels;i++)consumed=resampleRun(c,profile,linear,dst.ch[i]!,dst.off,src.ch[i]!,src.off,dstSize,i+1===channels);
      }
      return {size:dstSize,consumed};
    };
    for(;;){
      if(!this.resampleInConstraint&&this.inBufferCount){
        const {size,consumed}=multiple(out,outCount,viewOf(this.inBuffer,this.inBufferIndex),this.inBufferCount);
        outCount-=size;retSum+=size;out={ch:out.ch,off:out.off+size};
        this.inBufferCount-=consumed;this.inBufferIndex+=consumed;
        if(!inCount)break;
        if(this.inBufferCount<=border){
          input={ch:input.ch,off:input.off-this.inBufferCount};inCount+=this.inBufferCount;
          this.inBufferCount=0;this.inBufferIndex=0;border=0;
        }
      }
      if((this.flushed||inCount>0)&&!this.inBufferCount){
        this.inBufferIndex=0;
        const {size,consumed}=multiple(out,outCount,input,Math.max(inCount,0));
        outCount-=size;retSum+=size;out={ch:out.ch,off:out.off+size};
        inCount-=consumed;input={ch:input.ch,off:input.off+consumed};
      }
      const size=this.inBufferIndex+this.inBufferCount+inCount;
      if(size>this.inBuffer.count&&this.inBufferCount+inCount<=this.inBufferIndex){
        copyView(viewOf(this.inBuffer),viewOf(this.inBuffer,this.inBufferIndex),this.inBufferCount,channels);
        this.inBufferIndex=0;
      }else realloc(this.inBuffer,size);
      if(inCount){
        let count=inCount;
        if(this.inBufferCount&&this.inBufferCount+2<count&&outCount)count=this.inBufferCount+2;
        copyView(viewOf(this.inBuffer,this.inBufferIndex+this.inBufferCount),input,count,channels);
        this.inBufferCount+=count;inCount-=count;border+=count;input={ch:input.ch,off:input.off+count};
        this.resampleInConstraint=false;
        if(this.inBufferCount!==count||inCount)continue;
      }
      break;
    }
    this.resampleInConstraint=outCount!==0;
    return retSum;
  }
  /** invert_initial_buffer: mirrors the first filter_length input samples around sample zero before the first output. */
  private invertInitialBuffer(src:View,inCount:number):number{
    const c=this.resampler!,L=c.filterLength,dst=this.inBuffer,outSz=this.inBufferCount,num=Math.min(inCount+outSz,L+1);
    if(c.index>=0)return 0;
    realloc(dst,L*2+1);
    for(let n=outSz;n<num;n++)for(let ch=0;ch<dst.chCount;ch++)dst.ch[ch]![L+n]=src.ch[ch]![src.off+n-outSz]!;
    if(num<L+1){this.inBufferCount=num;this.inBufferIndex=L;return INT_MAX;}
    for(let n=1;n<=L;n++)for(let ch=0;ch<dst.chCount;ch++)dst.ch[ch]![L-n]=dst.ch[ch]![L+n]!;
    const res=num-outSz;let index=L;
    while(c.index<0){index--;c.index+=c.phaseCount;}
    this.inBufferIndex=index;this.inBufferCount=Math.max(outSz+L,1+L*2)-index;
    return Math.max(res,0);
  }
}
/** swri_rematrix_init for s16p: error-diffused lrintf of matrix*32768. */
function quantize(row:readonly number[]):number[]{let rem=0;return row.map(value=>{const target=value*32768+rem,n=lrintf(target);rem+=target-n;return n;});}
