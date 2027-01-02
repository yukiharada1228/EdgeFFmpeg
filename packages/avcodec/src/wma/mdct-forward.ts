// SPDX-License-Identifier: LGPL-2.1-or-later
// The forward transform the WMA v1/v2 encoders run on the pinned darwin-arm64 reference: av_tx_init(AV_TX_FLOAT_MDCT, 0,
// len, scale 1.0f, 0) (libavcodec/wmaenc.c encode_init) selects ff_tx_mdct_fwd_float_c (libavutil/tx_template.c) whose
// len/2-point sub-FFT is the preshuffled in-place ff_tx_fft_sr_ns_float_neon (libavutil/aarch64/tx_float_neon.S, modelled
// by @edge-ffmpeg/swresample) with the FF_TX_MAP_SCATTER parity map ff_tx_mdct_init requests for a forward transform.
// The C wrapper follows tx_float.o (-ffp-contract=on), as the AC-3 float encoder's 256-point transform does: every CMUL is
// contracted to fnmul + fmadd / fmul + fmadd with the inner product rounded. The WMA encoders use one length per stream,
// 512 to 2048 coefficients (256- to 1024-point sub-FFTs). See ../../NOTICE-WMA-ENCODER.
import {NeonSplitRadix,darwinCos,darwinSin,fma32} from '@edge-ffmpeg/swresample';
import {neonFftScatterMap} from '../ac3/tx.js';

const F=Math.fround;

/** One forward AV_TX_FLOAT_MDCT context: 2*len windowed samples in, len coefficients out. */
export class ForwardMdct {
 private readonly fft:NeonSplitRadix;private readonly map:Int32Array;private readonly expRe:Float32Array;private readonly expIm:Float32Array;private readonly copy:Float32Array;
 constructor(readonly len:number,scale=1){
  const len2=len>>1;
  if(len2<64||len2>1024||(len2&(len2-1))!==0)throw new RangeError(`Unsupported WMA forward MDCT length ${len}`);
  const identity=new Int32Array(len2);for(let i=0;i<len2;i++)identity[i]=i;
  this.fft=new NeonSplitRadix(len2,identity);
  // ff_tx_gen_split_radix_parity_revtab(sub, len2, 0, scatter, 8, 0), copied into s->map by ff_tx_mdct_init.
  this.map=neonFftScatterMap(len2);
  // ff_tx_mdct_gen_exp(s, NULL): len/2 twiddles, theta 1/8 (len/2 + 1/8 for a negative scale), RESCALE to binary32.
  const fscale=F(scale),root=Math.sqrt(Math.abs(fscale)),theta=(fscale<0?len2:0)+1/8;
  this.expRe=new Float32Array(len2);this.expIm=new Float32Array(len2);
  for(let i=0;i<len2;i++){const alpha=Math.PI/2*(i+theta)/len2;this.expRe[i]=darwinCos(alpha)*root;this.expIm[i]=darwinSin(alpha)*root;}
  this.copy=new Float32Array(len);
 }
 /** The twiddles and the scatter map, for the oracle comparison. */
 get tables():{readonly re:Float32Array;readonly im:Float32Array;readonly map:Int32Array}{return {re:this.expRe,im:this.expIm,map:this.map};}
 /** mdct_fn(ctx, dst, src, sizeof(float)): dst receives `len` coefficients of the 2*len samples of src. */
 run(dst:Float32Array,src:Float32Array):void{
  const len=this.len,len2=len>>1,len4=len>>2,len3=len2*3,map=this.map,er=this.expRe,ei=this.expIm,z=dst;
  for(let i=0;i<len2;i++){
   const k=2*i,idx=map[i]!;
   let tre:number,tim:number;
   // FOLD(a, b) is a + b for float.
   if(k<len2){tre=F(-src[len2+k]!+src[len2-1-k]!);tim=F(-src[len3+k]!-src[len3-1-k]!);}
   else{tre=F(-src[len2+k]!-src[5*len2-1-k]!);tim=F(src[-len2+k]!-src[len3-1-k]!);}
   // CMUL(z[idx].im, z[idx].re, tmp.re, tmp.im, exp[i].re, exp[i].im): fnmul + fmadd, fmul + fmadd.
   z[2*idx+1]=fma32(tre,er[i]!,-F(tim*ei[i]!));
   z[2*idx]=fma32(tre,ei[i]!,F(tim*er[i]!));
  }
  this.copy.set(z.subarray(0,len));
  this.fft.run(z,this.copy);
  for(let i=0;i<len4;i++){
   const i0=len4+i,i1=len4-i-1;
   const s1re=z[2*i1]!,s1im=z[2*i1+1]!,s0re=z[2*i0]!,s0im=z[2*i0+1]!;
   // CMUL(dst[2*i1+1], dst[2*i0], src0.re, src0.im, exp[i0].im, exp[i0].re), then src1 with exp[i1].
   z[2*i1+1]=fma32(s0re,ei[i0]!,-F(s0im*er[i0]!));z[2*i0]=fma32(s0re,er[i0]!,F(s0im*ei[i0]!));
   z[2*i0+1]=fma32(s1re,ei[i1]!,-F(s1im*er[i1]!));z[2*i1]=fma32(s1re,er[i1]!,F(s1im*ei[i1]!));
  }
 }
}
