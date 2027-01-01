/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Single-rounding multiply-add for the fused vector_fmac_scalar / vector_dmac_scalar loops of FFmpeg 9.0.2
 * (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavutil/float_dsp.c and libavutil/aarch64/float_dsp_neon.S.
 * See packages/avfilter/NOTICE-AMIX.
 */
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
const f32=new Float32Array(1),u32=new Uint32Array(f32.buffer);
/** The float32 neighbour of a finite float32 value r in the direction of `up`. */
function neighbour(r:number,up:boolean):number{
  f32[0]=r;
  if(r===0){u32[0]=1;return up?f32[0]!:-f32[0]!;}
  u32[0]=(r>0)===up?u32[0]!+1:u32[0]!-1;return f32[0]!;
}
/** fmaf(a, b, c) for float32 operands: a*b is exact in binary64, so one binary64 sum plus a tie repair gives the single rounding. */
export function fmaFloat(a:number,b:number,c:number):number{
  const p=a*b,s=p+c,r=Math.fround(s);
  if(!Number.isFinite(s))return Math.fround(s);
  if(r===s)return r;
  // TwoSum: exact = s + error.
  const bb=s-p,error=(p-(s-bb))+(c-bb);
  if(error===0)return r;
  // s lies exactly halfway between two float32 values only when it equals the midpoint with a neighbour of r.
  const up=neighbour(r,true),down=neighbour(r,false);
  if(Number.isFinite(up)&&s===(r+up)/2)return error>0?up:r;
  if(Number.isFinite(down)&&s===(r+down)/2)return error<0?down:r;
  return r;
}
/** fma(a, b, c) in binary64: exact products take one rounding directly; other cases use the exact integer model. */
export function fmaDouble(a:number,b:number,c:number):number{
  if(!Number.isFinite(a)||!Number.isFinite(b)||!Number.isFinite(c))return a*b+c;
  const p=a*b;
  // Veltkamp/Dekker: the product error is zero exactly when a*b is representable.
  const split=(x:number)=>{const t=134217729*x,hi=t-(t-x);return [hi,x-hi] as const;};
  if(Math.abs(p)<1e300&&Math.abs(p)>1e-290){const [ah,al]=split(a),[bh,bl]=split(b);const error=((ah*bh-p)+ah*bl+al*bh)+al*bl;if(error===0)return p+c;}
  return fusedMultiplyAdd(a,b,c,53);
}
