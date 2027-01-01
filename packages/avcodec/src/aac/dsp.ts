// SPDX-License-Identifier: LGPL-2.1-or-later
// The float transforms and vector kernels the AAC decoder calls on the pinned darwin-arm64 reference: av_tx
// AV_TX_FLOAT_MDCT inverse (libavutil/tx_template.c ff_tx_mdct_init, ff_tx_mdct_gen_exp, ff_tx_mdct_inv) over
// ff_tx_fft_sr_ns_float_neon (libavutil/aarch64/tx_float_neon.S), and the AVFloatDSPContext NEON kernels of
// libavutil/aarch64/float_dsp_neon.S (vector_fmul_window, scalarproduct_float, butterflies_float,
// vector_fmul_scalar). See ../../NOTICE-AAC.
import {NeonSplitRadix,fma32,splitRadixMap} from '@edge-ffmpeg/swresample';

/**
 * One inverse AV_TX_FLOAT_MDCT context of `len` coefficients (len/2 complex points) with a float scale, as av_tx_init
 * selects it on darwin-arm64: ff_tx_mdct_inv_float_c over the preshuffled in-place ff_tx_fft_sr_ns_float_neon
 * (64 <= len/2), ff_tx_fft32_ns_float_neon (len/2 = 32) or ff_tx_fft16_ns_float_neon (len/2 = 16). The C wrapper follows
 * tx_float.o (-ffp-contract=on): every CMUL computes re = fma(a.re, b.re, -(a.im*b.im)) and im = fma(a.re, b.im,
 * a.im*b.re) with the inner products rounded.
 */
export class InverseMdct {
 private readonly fft:NeonSplitRadix;private readonly map:Int32Array;private readonly exp:Float32Array;private readonly z:Float32Array;private readonly copy:Float32Array;
 constructor(readonly len:number,scale:number){
  const half=len>>1;
  if(half<16||(half&(half-1))!==0)throw new RangeError(`Unsupported inverse MDCT length ${len}`);
  const sub=splitRadixMap(half,1),identity=new Int32Array(half);for(let i=0;i<half;i++)identity[i]=i;
  this.fft=new NeonSplitRadix(half,identity);
  // ff_tx_mdct_gen_exp(s, s->map): scale_d is the float scale widened; theta is 1/8, plus len/2 for a negative scale.
  const exp=new Float32Array(4*half),root=Math.sqrt(Math.abs(Math.fround(scale))),theta=(Math.fround(scale)<0?half:0)+1/8;
  for(let i=0;i<half;i++){const alpha=Math.PI/2*(i+theta)/half;exp[2*(half+i)]=Math.cos(alpha)*root;exp[2*(half+i)+1]=Math.sin(alpha)*root;}
  for(let i=0;i<half;i++){exp[2*i]=exp[2*(half+sub[i]!)]!;exp[2*i+1]=exp[2*(half+sub[i]!)+1]!;}
  this.exp=exp;this.map=Int32Array.from(sub,value=>value<<1);this.z=new Float32Array(len);this.copy=new Float32Array(len);
 }
 /** fn(s, dst, src, sizeof(float)): `len` coefficients from src[srcAt] to `len` samples at dst[dstAt]. */
 run(dst:Float32Array,dstAt:number,src:Float32Array,srcAt:number):void{
  const len2=this.len>>1,len4=this.len>>2,map=this.map,exp=this.exp,z=this.z,top=srcAt+2*len2-1;
  for(let i=0;i<len2;i++){
   const k=map[i]!,re=src[top-k]!,im=src[srcAt+k]!,er=exp[2*i]!,ei=exp[2*i+1]!;
   z[2*i]=fma32(re,er,-Math.fround(ei*im));
   z[2*i+1]=fma32(re,ei,Math.fround(im*er));
  }
  this.copy.set(z);
  if(len2<64)this.fft.runSmall(z,this.copy);else this.fft.run(z,this.copy);
  const post=2*len2;
  for(let i=0;i<len4;i++){
   const i0=len4+i,i1=len4-i-1;
   const r1=z[2*i1]!,m1=z[2*i1+1]!,r0=z[2*i0]!,m0=z[2*i0+1]!;
   const e1r=exp[post+2*i1]!,e1i=exp[post+2*i1+1]!,e0r=exp[post+2*i0]!,e0i=exp[post+2*i0+1]!;
   // src1 = {z[i1].im, z[i1].re} times {exp[i1].im, exp[i1].re}; src0 likewise.
   z[2*i1]=fma32(m1,e1i,-Math.fround(r1*e1r));
   z[2*i0+1]=fma32(m1,e1r,Math.fround(r1*e1i));
   z[2*i0]=fma32(m0,e0i,-Math.fround(r0*e0r));
   z[2*i1+1]=fma32(m0,e0r,Math.fround(r0*e0i));
  }
  dst.set(z,dstAt);
 }
}

/**
 * ff_vector_fmul_window_neon(dst, src0, src1, win, len) for len a multiple of 4: dst[i] = fma(-src1[len-1-i], win[i],
 * src0[i]*win[2len-1-i]) and dst[2len-1-i] = fma(src1[len-1-i], win[2len-1-i], src0[i]*win[i]).
 */
export function vectorFmulWindow(dst:Float32Array,dstAt:number,src0:Float32Array,src0At:number,src1:Float32Array,src1At:number,win:Float32Array,len:number):void{
 const last=2*len-1;
 for(let i=0;i<len;i++){
  const s0=src0[src0At+i]!,s1=src1[src1At+len-1-i]!,wi=win[i]!,wj=win[last-i]!;
  const low=fma32(-s1,wi,Math.fround(s0*wj)),high=fma32(s1,wj,Math.fround(s0*wi));
  dst[dstAt+i]=low;dst[dstAt+last-i]=high;
 }
}

/** ff_scalarproduct_float_neon for len a multiple of 4: four 4-lane FMLA accumulators over 16-value blocks, the tail in
 * the first, then (a0+a1)+(a2+a3) lane-wise and the pairwise lane sum (l0+l1)+(l2+l3). */
export function scalarproductFloat(a:Float32Array,aAt:number,b:Float32Array,bAt:number,len:number):number{
 const acc=new Float32Array(16);let at=0;
 for(let blocks=len>>4;blocks>0;blocks--,at+=16)for(let r=0;r<4;r++)for(let l=0;l<4;l++){const k=at+4*r+l;acc[4*r+l]=fma32(a[aAt+k]!,b[bAt+k]!,acc[4*r+l]!);}
 for(let tail=len&12;tail>0;tail-=4,at+=4)for(let l=0;l<4;l++)acc[l]=fma32(a[aAt+at+l]!,b[bAt+at+l]!,acc[l]!);
 const lane=new Float32Array(4);
 for(let l=0;l<4;l++){const x=Math.fround(acc[l]!+acc[4+l]!),y=Math.fround(acc[8+l]!+acc[12+l]!);lane[l]=x+y;}
 return Math.fround(Math.fround(lane[0]!+lane[1]!)+Math.fround(lane[2]!+lane[3]!));
}

/** butterflies_float: v1 = v1 + v2, v2 = v1 - v2 (one rounding each). */
export function butterfliesFloat(v1:Float32Array,v1At:number,v2:Float32Array,v2At:number,len:number):void{
 for(let i=0;i<len;i++){const a=v1[v1At+i]!,b=v2[v2At+i]!;v1[v1At+i]=a+b;v2[v2At+i]=a-b;}
}

/** vector_fmul_scalar: dst = src * mul. */
export function vectorFmulScalar(dst:Float32Array,dstAt:number,src:Float32Array,srcAt:number,mul:number,len:number):void{
 for(let i=0;i<len;i++)dst[dstAt+i]=src[srcAt+i]!*mul;
}
