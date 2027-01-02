// SPDX-License-Identifier: LGPL-2.1-or-later
// The inverse transform the WMA v1/v2 decoder runs on the pinned darwin-arm64 reference: av_tx_init(AV_TX_FLOAT_MDCT,
// inv, len, scale 1/32768, AV_TX_FULL_IMDCT) selects ff_tx_mdct_inv_full_float_c (libavutil/tx_template.c) over the
// half-length ff_tx_mdct_inv_float_c (ff_tx_mdct_init, ff_tx_mdct_gen_exp, ff_tx_mdct_inv), whose len/2-point sub-FFT is
// the preshuffled in-place ff_tx_fft_sr_ns_float_neon (libavutil/aarch64/tx_float_neon.S, modelled by @edge-ffmpeg/swresample)
// for every WMA block length (128..2048 coefficients, 64..1024 points). The C wrapper follows tx_float.o (-ffp-contract=on):
// every CMUL computes re = fma(a.re, b.re, -(a.im*b.im)) and im = fma(a.re, b.im, a.im*b.re) with the inner products
// rounded. See ../../NOTICE-WMA.
import {NeonSplitRadix,fma32,splitRadixMap} from '@edge-ffmpeg/swresample';

/** One AV_TX_FULL_IMDCT context of `len` coefficients producing 2*len samples. */
export class FullInverseMdct {
 private readonly fft:NeonSplitRadix;private readonly map:Int32Array;private readonly exp:Float32Array;private readonly z:Float32Array;private readonly copy:Float32Array;
 constructor(readonly len:number,scale:number){
  const half=len>>1;
  if(half<64||half>1024||(half&(half-1))!==0)throw new RangeError(`Unsupported WMA inverse MDCT length ${len}`);
  const sub=splitRadixMap(half,1),identity=new Int32Array(half);for(let i=0;i<half;i++)identity[i]=i;
  this.fft=new NeonSplitRadix(half,identity);
  // ff_tx_mdct_gen_exp(s, s->map): the float scale widened to double; theta is 1/8, plus len/4 for a negative scale.
  const exp=new Float32Array(4*half),fscale=Math.fround(scale),root=Math.sqrt(Math.abs(fscale)),theta=(fscale<0?half:0)+1/8;
  for(let i=0;i<half;i++){const alpha=Math.PI/2*(i+theta)/half;exp[2*(half+i)]=Math.cos(alpha)*root;exp[2*(half+i)+1]=Math.sin(alpha)*root;}
  for(let i=0;i<half;i++){exp[2*i]=exp[2*(half+sub[i]!)]!;exp[2*i+1]=exp[2*(half+sub[i]!)+1]!;}
  this.exp=exp;this.map=Int32Array.from(sub,value=>value<<1);this.z=new Float32Array(len);this.copy=new Float32Array(len);
 }
 /** mdct_fn(ctx, dst, src, sizeof(float)): `len` coefficients from src to 2*len samples in dst. */
 run(dst:Float32Array,src:Float32Array):void{
  const len=this.len,len2=len>>1,len4=len>>2,map=this.map,exp=this.exp,z=this.z,top=2*len2-1;
  // ff_tx_mdct_inv into dst + len/2 (the full wrapper's len4 is a quarter of its 2*len output).
  for(let i=0;i<len2;i++){
   const k=map[i]!,re=src[top-k]!,im=src[k]!,er=exp[2*i]!,ei=exp[2*i+1]!;
   z[2*i]=fma32(re,er,-Math.fround(ei*im));
   z[2*i+1]=fma32(re,ei,Math.fround(im*er));
  }
  this.copy.set(z);
  this.fft.run(z,this.copy);
  const post=2*len2;
  for(let i=0;i<len4;i++){
   const i0=len4+i,i1=len4-i-1;
   const r1=z[2*i1]!,m1=z[2*i1+1]!,r0=z[2*i0]!,m0=z[2*i0+1]!;
   const e1r=exp[post+2*i1]!,e1i=exp[post+2*i1+1]!,e0r=exp[post+2*i0]!,e0i=exp[post+2*i0+1]!;
   z[2*i1]=fma32(m1,e1i,-Math.fround(r1*e1r));
   z[2*i0+1]=fma32(m1,e1r,Math.fround(r1*e1i));
   z[2*i0]=fma32(m0,e0i,-Math.fround(r0*e0r));
   z[2*i1+1]=fma32(m0,e0r,Math.fround(r0*e0i));
  }
  const quarter=len>>1;
  dst.set(z,quarter);
  // ff_tx_mdct_inv_full: mirror the half-length output into the outer quarters.
  for(let i=0;i<quarter;i++){
   dst[i]=-dst[len-i-1]!;
   dst[2*len-i-1]=dst[len+i]!;
  }
 }
}
