// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavutil/mathematics.c av_rescale_rnd and av_rescale_q_rnd,
// Copyright (c) 2005-2012 Michael Niedermayer. See ../NOTICE.
import type {Rational} from './rational.js';
/** enum AVRounding: AV_ROUND_ZERO 0, AV_ROUND_INF 1, AV_ROUND_DOWN 2, AV_ROUND_UP 3, AV_ROUND_NEAR_INF 5, ored with AV_ROUND_PASS_MINMAX 8192. */
export const AV_ROUND_ZERO=0,AV_ROUND_INF=1,AV_ROUND_DOWN=2,AV_ROUND_UP=3,AV_ROUND_NEAR_INF=5,AV_ROUND_PASS_MINMAX=8192;
const MIN=-(1n<<63n),MAX=(1n<<63n)-1n,INT_MAX=2147483647n,U64=(1n<<64n)-1n,M32=0xFFFFFFFFn;
const int64=(value:bigint)=>BigInt.asIntN(64,value);
/**
 * av_rescale_rnd(a, b, c, rnd) on int64 operands, with its INT64_MIN results for c <= 0, b < 0, an invalid rounding
 * method or an overflowing quotient, AV_ROUND_PASS_MINMAX passing INT64_MIN and INT64_MAX through, the sign handling
 * through -(uint64_t), the 32-bit branch and the low 64 bits of the 128-bit long division.
 */
export function rescaleRounding(a:bigint,b:bigint,c:bigint,rnd:number):bigint{
 for(const value of [a,b,c])if(typeof value!=='bigint'||value<MIN||value>MAX)throw new RangeError('av_rescale_rnd operands must be int64');
 if(!Number.isInteger(rnd))throw new RangeError('Invalid rounding method');
 const method=rnd&~AV_ROUND_PASS_MINMAX;
 if(c<=0n||b<0n||!(method>=0&&method<=5&&method!==4))return MIN;
 if(rnd&AV_ROUND_PASS_MINMAX){if(a===MIN||a===MAX)return a;rnd-=AV_ROUND_PASS_MINMAX;}
 if(a<0n)return int64(-(rescaleRounding(-(a>-MAX?a:-MAX),b,c,rnd^((rnd>>1)&1))&U64));
 const r=rnd===AV_ROUND_NEAR_INF?c/2n:rnd&1?c-1n:0n;
 if(b<=INT_MAX&&c<=INT_MAX){
  if(a<=INT_MAX)return (a*b+r)/c;
  const ad=a/c,a2=(a%c*b+r)/c;
  if(ad>=INT_MAX&&b!==0n&&ad>(MAX-a2)/b)return MIN;
  return ad*b+a2;
 }
 // The 128-bit branch, step by step in uint64_t: the product in a1:a0 plus r, then 64 shift-and-subtract steps that
 // build the quotient in t1 (a1 not below c on entry, an overflowing product, keeps the upstream result).
 let a0=a&M32,a1=a>>32n,t1=(a0*(b>>32n)+a1*(b&M32))&U64;
 const t1a=(t1<<32n)&U64;
 a0=(a0*(b&M32)+t1a)&U64;
 a1=(a1*(b>>32n)+(t1>>32n)+(a0<t1a?1n:0n))&U64;
 a0=(a0+r)&U64;a1=(a1+(a0<r?1n:0n))&U64;
 for(let i=63n;i>=0n;i--){a1=(a1+a1+((a0>>i)&1n))&U64;t1=(t1+t1)&U64;if(c<=a1){a1-=c;t1=(t1+1n)&U64;}}
 return t1>MAX?MIN:t1;
}
/** av_rescale_q_rnd(a, bq, cq, rnd): b = bq.num * cq.den and c = cq.num * bq.den in int64. */
export function rescaleQRounding(a:bigint,source:Rational,target:Rational,rnd:number):bigint{
 return rescaleRounding(a,int64(source.num*target.den),int64(target.num*source.den),rnd);
}
