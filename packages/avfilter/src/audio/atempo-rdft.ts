// SPDX-License-Identifier: LGPL-2.1-or-later
// The float RDFT af_atempo runs on the pinned darwin-arm64 reference, adapted from pinned FFmpeg libavutil/tx.c
// (split_radix_permutation, parity_revtab_generator, ff_tx_gen_split_radix_parity_revtab), libavutil/tx_template.c
// (the ff_tx_tab_<len> split-radix tables, ff_tx_rdft_init, the r2c/c2r DECL_RDFT bodies) and
// libavutil/aarch64/tx_float_neon.S (ff_tx_fft_sr_float_neon, Copyright (c) Lynne). See ../../NOTICE-ATEMPO.
import {CSplitRadix,NeonSplitRadix,fmaf,ptwoMap,splitRadixMap} from '@edge-ffmpeg/swresample';
export {fmaf,ptwoMap,splitRadixMap,splitRadixTable} from '@edge-ffmpeg/swresample';
/** One AV_TX_FLOAT_RDFT context of length 2*n and scale 1, as af_atempo initialises it. */
export class FloatRdft {
 private readonly fft:NeonSplitRadix|CSplitRadix;private readonly fact:Float32Array;private readonly tcos:Float32Array;private readonly tsin:Float32Array;
 /** `n` is the sub-FFT length (af_atempo's window); `scalar` selects the -cpuflags 0 C codelets instead of fft_sr_float_neon. */
 constructor(readonly n:number,readonly inverse:boolean,readonly scalar=false){
  if(!Number.isInteger(n)||n<64||n>131072||(n&(n-1))!==0)throw new RangeError(`Unsupported RDFT sub-transform length ${n}`);
  this.fft=scalar?new CSplitRadix(n,ptwoMap(n,inverse?1:0)):new NeonSplitRadix(n,splitRadixMap(n,inverse?1:0));
  const len=2*n,len4=len/4,f=2*Math.PI/len,m=inverse?2:1,inv=inverse?1:0;
  this.fact=Float32Array.of((inverse?0.5:1)*m,inverse?0.5*m:m,m,-m,0.5*m,-0.5*m,(0.5-inv)*m,-(0.5-inv)*m);
  this.tcos=new Float32Array(len4);this.tsin=new Float32Array(len4);
  for(let i=0;i<len4;i++){this.tcos[i]=Math.cos(i*f);this.tsin[i]=Math.fround(Math.cos(((len-i*4)/4)*f))*(inverse?1:-1);}
 }
 /** The AVTXContext.exp table (8 factors, len/4 cosines, len/4 sines) for comparison with the reference. */
 table():Float32Array{const out=new Float32Array(8+this.n);out.set(this.fact);out.set(this.tcos,8);out.set(this.tsin,8+this.n/2);return out;}
 /** The sub-FFT input map for comparison with the reference. */
 map():Int32Array{return this.scalar?ptwoMap(this.n,this.inverse?1:0):splitRadixMap(this.n,this.inverse?1:0);}
 private butterflies(data:Float32Array){
  const len2=this.n,len4=len2/2,fact=this.fact,tcos=this.tcos,tsin=this.tsin;
  for(let i=1;i<len4;i++){
   const a=2*i,b=2*(len2-i);
   const t0re=Math.fround(fact[4]!*Math.fround(data[a]!+data[b]!)),t0im=Math.fround(fact[5]!*Math.fround(data[a+1]!-data[b+1]!));
   const t1re=Math.fround(fact[6]!*Math.fround(data[a+1]!+data[b+1]!)),t1im=Math.fround(Math.fround(data[a]!-data[b]!)*fact[7]!);
   const c=tcos[i]!,s=tsin[i]!;
   const t2re=fmaf(t1re,c,-Math.fround(s*t1im)),t2im=fmaf(t1re,s,Math.fround(t1im*c));
   data[a]=t0re+t2re;data[a+1]=t2im-t0im;data[b]=t0re-t2re;data[b+1]=t0im+t2im;
  }
 }
 /** r2c: `input` holds 2n reals, `output` receives n+1 complex values (2n+2 floats). */
 forward(output:Float32Array,input:Float32Array){
  if(this.inverse)throw new Error('forward() on an inverse RDFT');
  const n=this.n,fact=this.fact;
  this.fft.run(output,input);
  const re=output[0]!,im=output[1]!,sum=Math.fround(re+im),diff=Math.fround(re-im);
  output[0]=sum*fact[0]!;output[1]=diff*fact[1]!;
  output[n]=fact[2]!*output[n]!;output[n+1]=fact[3]!*output[n+1]!;
  this.butterflies(output);
  output[2*n]=output[1]!;output[1]=0;output[2*n+1]=0;
 }
 /** c2r: `input` holds n+1 complex values and is modified like the C code's; `output` receives 2n reals. */
 backward(output:Float32Array,input:Float32Array){
  if(!this.inverse)throw new Error('backward() on a forward RDFT');
  const n=this.n,fact=this.fact;
  const last=input[2*n]!,first=input[0]!,sum=Math.fround(last+first),diff=Math.fround(first-last);
  input[0]=sum*fact[0]!;input[1]=diff*fact[1]!;
  input[n]=fact[2]!*input[n]!;input[n+1]=fact[3]!*input[n+1]!;
  this.butterflies(input);
  this.fft.run(output,input);
 }
}
