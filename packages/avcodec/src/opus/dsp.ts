// SPDX-License-Identifier: LGPL-2.1-or-later
// The Opus DSP kernels the pinned darwin-arm64 reference selects: ff_opus_postfilter_neon and ff_opus_deemphasis_neon
// (libavcodec/aarch64/opusdsp_neon.S), adapted from FFmpeg 9.0.2, and the AVFloatDSPContext NEON kernels of
// libavutil/aarch64/float_dsp_neon.S the decoder calls (vector_fmac_scalar, vector_fmul_scalar). See ../../NOTICE-OPUS.
import {fma32} from '@edge-ffmpeg/swresample';

/**
 * ff_opus_postfilter_neon(data, period, gains, len) in place over data[at ... at + len) (len rounded up to 4 lanes):
 * data[i] += fma(g1, x[i-p+1] + x[i-p-1], fma(g0, x[i-p], fma(g2, x[i-p+2], g2*x[i-p-2]))).
 */
export function opusPostfilter(data:Float32Array,at:number,period:number,gains:Float32Array,len:number):void{
 const g0=gains[0]!,g1=gains[1]!,g2=gains[2]!;
 for(let block=0;block<len;block+=4){
  const lanes=new Float32Array(4);
  for(let l=0;l<4;l++){
   const i=at+block+l-period;
   let v=Math.fround(data[i-2]!*g2);
   v=fma32(data[i+2]!,g2,v);
   const pair=Math.fround(data[i+1]!+data[i-1]!);
   v=fma32(data[i]!,g0,v);
   v=fma32(pair,g1,v);
   lanes[l]=v;
  }
  // The four sums of a block are formed from the data before the block is stored (period >= 15).
  for(let l=0;l<4;l++)data[at+block+l]=Math.fround(data[at+block+l]!+lanes[l]!);
 }
}

/**
 * ff_opus_deemphasis_neon(y, x, coeff, weights, len) for len a multiple of 8: eight outputs per step from the
 * weight rows [c, c^2, c^3, c^4], [0, c, c^2, c^3], [0, 0, c, c^2], [0, 0, 0, c] with fused lane updates. Returns y[len-1].
 */
export function opusDeemphasis(y:Float32Array,yAt:number,x:Float32Array,xAt:number,coeff:number,weights:Float32Array,len:number):number{
 const w4=weights.subarray(0,4),w5=weights.subarray(4,8),w6=weights.subarray(8,12),w7=weights.subarray(12,16);
 const v0=new Float32Array(4),v3=new Float32Array(4),v1=new Float32Array(4),v2=new Float32Array(4);
 for(let l=0;l<4;l++)v0[l]=Math.fround(w4[l]!*coeff);
 let last=0;
 for(let n=0;n<len;n+=8){
  for(let l=0;l<4;l++){v1[l]=x[xAt+n+l]!;v2[l]=x[xAt+n+4+l]!;}
  const x0=v1[0]!,x1=v1[1]!,x2=v1[2]!,x4=v2[0]!,x5=v2[1]!,x6=v2[2]!;
  for(let l=0;l<4;l++){
   v0[l]=fma32(w5[l]!,x0,v0[l]!);
   v3[l]=Math.fround(w7[l]!*x6);
   v0[l]=fma32(w6[l]!,x1,v0[l]!);
   v3[l]=fma32(w6[l]!,x5,v3[l]!);
   v0[l]=fma32(w7[l]!,x2,v0[l]!);
   v3[l]=fma32(w5[l]!,x4,v3[l]!);
  }
  for(let l=0;l<4;l++){v1[l]=Math.fround(v1[l]!+v0[l]!);v2[l]=Math.fround(v2[l]!+v3[l]!);}
  const y3=v1[3]!;
  for(let l=0;l<4;l++)v2[l]=fma32(w4[l]!,y3,v2[l]!);
  for(let l=0;l<4;l++){y[yAt+n+l]=v1[l]!;y[yAt+n+4+l]=v2[l]!;}
  const y7=v2[3]!;
  for(let l=0;l<4;l++)v0[l]=Math.fround(w4[l]!*y7);
  last=y7;
 }
 return last;
}

/** ff_vector_fmac_scalar_neon: dst[i] = fma(src[i], mul, dst[i]). */
export function vectorFmacScalar(dst:Float32Array,dstAt:number,src:Float32Array,srcAt:number,mul:number,len:number):void{
 for(let i=0;i<len;i++)dst[dstAt+i]=fma32(src[srcAt+i]!,mul,dst[dstAt+i]!);
}
/** ff_vector_fmul_scalar_neon: dst[i] = src[i] * mul. */
export function vectorFmulScalar(dst:Float32Array,dstAt:number,src:Float32Array,srcAt:number,mul:number,len:number):void{
 for(let i=0;i<len;i++)dst[dstAt+i]=Math.fround(src[srcAt+i]!*mul);
}
