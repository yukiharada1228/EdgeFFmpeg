// SPDX-License-Identifier: LGPL-2.1-or-later
// The float functions of libsystem_m that avf_showspectrum.o calls on the pinned darwin-arm64 reference host (macOS 26.5,
// Darwin 25.5.0, arm64), followed instruction by instruction: expf, exp2f, log10f, log2f, powf, sinf, cosf,
// __sincosf_stret, atan2f and hypotf. Every one evaluates in binary64 (each fmadd/fmsub/fnmsub/fmla fused once through
// darwin-libm's fma) and rounds once to binary32 at the end; none of them is correctly rounded (expf, exp2f, sinf, cosf and
// powf differ from the correctly rounded result on 0.1% to 0.6% of their arguments), so Math-based versions would not
// reproduce Native. cbrtf is the correctly rounded cube root on [0, 1] (the only domain the filter uses), which
// Math.fround(Math.cbrt(x)) gives there. See docs/contributing/darwin-libm.md and docs/contributing/showspectrum.md.
import {fma} from './audio/darwin-libm.js';
import {ATAN2F_CONSTANTS,ATAN2F_POLY,EXP2_TABLE,EXP2_TAIL,EXPF_CONSTANTS,LOG10F_TABLE,LOG2F_TABLE,POWF_LOG_TABLE,SINCOSF_POLY,SINF_CONSTANTS,SINF_REDUCTION} from './showspectrum-libm-tables.js';

const view=new DataView(new ArrayBuffer(8));
const hex=(word:string)=>{view.setBigUint64(0,BigInt('0x'+word));return view.getFloat64(0);};
const doubles=(words:readonly string[])=>Float64Array.from(words,hex);
const f32bits=(x:number)=>{view.setFloat32(0,x);return view.getUint32(0);};
const bitsf32=(u:number)=>{view.setUint32(0,u>>>0);return view.getFloat32(0);};
const fr=Math.fround;
/** fcvtns/frintn: round to the nearest integer, ties to even (|d| < 2^52). */
function nearestEven(d:number):number {const f=Math.floor(d),r=d-f;return r>0.5||r===0.5&&f%2!==0?f+1:f;}
/** fcvtas/frinta: round to the nearest integer, ties away from zero. */
const nearestAway=(d:number)=>d<0?-Math.floor(-d+0.5):Math.floor(d+0.5);

// ---- the 2^(j/128) table shared by expf, exp2f and powf ----
/** M[j] = asdouble(T[j] + (j << 45)) = 2^(j/128) rounded, so T[j] + (k << 45) is M[k & 127] * 2^(k >> 7) exactly. */
const EXP2_M=Float64Array.from(EXP2_TABLE,(word,j)=>{view.setBigUint64(0,BigInt('0x'+word)+(BigInt(j)<<45n));return view.getFloat64(0);});
const [EXP2F_C0,EXP2F_C1,EXPF_C0,EXPF_C1]=doubles(EXP2_TAIL) as unknown as [number,number,number,number];
const [INV_LN2_N,EXPF_SHIFT]=doubles(EXPF_CONSTANTS) as unknown as [number,number];
const EXP2F_SHIFT=hex('42c8000000000000');
/** The common tail: s = asdouble(T[k & 127] + (k << 45)), then fmadd(fmadd(C0, r, C1) * r, s, s) rounded to binary32. */
function exp2Tail(k:number,r:number,c0:number,c1:number):number {
 const s=EXP2_M[k&127]!*2**Math.floor(k/128);
 return fr(fma(fma(c0,r,c1)*r,s,s));
}
/** expf: |x| >= 128 saturates (x * FLT_MAX above zero, 2^-126 squared below); otherwise kd = fmadd(128/ln2, x, shift) - shift,
 * r = fnmsub(128/ln2, x, kd) and the table tail. */
export function darwinExpf(x:number):number {
 const bits=f32bits(x);
 if(((bits>>>23)&0xff)>=0x86){
  if(Number.isNaN(x))return x;
  if(!(x<0))return fr(x*fr(3.4028234663852886e38));
  return 0;
 }
 const z=fma(INV_LN2_N,x,EXPF_SHIFT),kd=z-EXPF_SHIFT;
 return exp2Tail(kd,fma(INV_LN2_N,x,-kd),EXPF_C0,EXPF_C1);
}
/** exp2f: |x| >= 256 saturates; otherwise kd = (x + 1.5*2^45) - 1.5*2^45 (a multiple of 1/128), r = x - kd and the tail. */
export function darwinExp2f(x:number):number {
 const bits=f32bits(x);
 if(((bits>>>23)&0xff)>=0x87){
  if(Number.isNaN(x))return x;
  if(!(x<0))return fr(x*fr(3.4028234663852886e38));
  return 0;
 }
 const shifted=x+EXP2F_SHIFT,kd=shifted-EXP2F_SHIFT;
 return exp2Tail(kd*128,x-kd,EXP2F_C0,EXP2F_C1);
}

// ---- log10f and log2f ----
const LOG10F=doubles(LOG10F_TABLE),LOG2F=doubles(LOG2F_TABLE),LOG10_2=hex('3fd34413509f79ff');
/** The shared argument split: subnormals are rescaled through (x | 1.0f) - 1.0f; k = (ix - 0x3f3f0000) >> 23, the table index
 * (m + 0x10000) >> 17, z = 1.m and r = fnmsub(z, invc, 1) = z*invc - 1. Returns null after writing a special value. */
function logSplit(x:number,table:Float64Array):{k:number;r:number;logc:number;special:number|null} {
 let ix=f32bits(x);
 if(((ix-0x800000)>>>0)>=0x7f000000){
  if(Number.isNaN(x)||x===Infinity)return {k:0,r:0,logc:0,special:x};
  if(x===0)return {k:0,r:0,logc:0,special:-Infinity};
  if(x<0)return {k:0,r:0,logc:0,special:NaN};
  ix=(f32bits(fr(bitsf32(ix|0x3f800000)-1))-0x3f000000)|0;
 }
 const k=((ix+(0xc0c10000|0))|0)>>23,m=ix&0x7fffff,i=(m+0x10000)>>>17,z=bitsf32(m|0x3f800000);
 return {k,r:fma(z,table[4+2*i]!,-1),logc:table[5+2*i]!,special:null};
}
/** log10f: fmadd(r, fmadd(r, fmadd(r, fmadd(r, A0, A1), A2), A3), fmadd(k, log10(2), logc)). */
export function darwinLog10f(x:number):number {
 const {k,r,logc,special}=logSplit(x,LOG10F);
 if(special!==null)return fr(special);
 const t=LOG10F,p=fma(r,fma(r,fma(r,t[0]!,t[1]!),t[2]!),t[3]!);
 return fr(fma(r,p,fma(k,LOG10_2,logc)));
}
/** log2f: k + fmadd(r, fmadd(r, fmadd(r, fmadd(r, A0, A1), A2), A3), logc). */
export function darwinLog2f(x:number):number {
 const {k,r,logc,special}=logSplit(x,LOG2F);
 if(special!==null)return fr(special);
 const t=LOG2F,p=fma(r,fma(r,fma(r,t[0]!,t[1]!),t[2]!),t[3]!);
 return fr(k+fma(r,p,logc));
}

// ---- powf ----
const POWF=doubles(POWF_LOG_TABLE);
/**
 * powf(x, y) for 0 <= x <= FLT_MAX and a normal y other than 1 (the filter's fifth root): 128*log2(x) from the 128-interval
 * table (z*invc - 1 fused, k*128 added to logc), y times it clamped to [-32768, 32768], then expf's tail in units of 1/128 with
 * frinta/fcvtas rounding. Subnormal x is rescaled through (x | 1.0f) - 1.0f as the host does; x = 0 gives 0 for y > 0.
 */
export function darwinPowf(x:number,y:number):number {
 if(x===1)return x;
 const iy=f32bits(y)&0x7fffffff;
 if(y===1||((iy-1)>>>0)>=0x7f7fffff||iy<0x800000)throw new RangeError('darwinPowf exponent outside the reproduced range');
 let ix=f32bits(x);
 if(((ix-0x800000)>>>0)>=0x7f000000){
  if(!(x>=0)||x===Infinity)throw new RangeError('darwinPowf base outside the reproduced range');
  if(x===0){if(y<0)throw new RangeError('darwinPowf base outside the reproduced range');return 0;}
  ix=(f32bits(fr(bitsf32(ix|0x3f800000)-1))-0x3f000000)|0;
 }
 const w2=(ix-0x3f338000)|0,i=(w2>>>16)&0x7f,top=w2&(0xff800000|0),iz=(ix-top)|0,k128=top>>16;
 const t=POWF,r=fma(bitsf32(iz),t[4+2*i]!,-1),y0=t[5+2*i]!+k128,r2=r*r;
 const l=fma(fma(fma(r,t[0]!,t[1]!),r2,fma(r,t[2]!,t[3]!)),r,y0);
 const ylogx=Math.max(Math.min(y*l,32768),-32768),k=nearestAway(ylogx);
 return exp2Tail(k,ylogx-k,EXPF_C0,EXPF_C1);
}

// ---- sinf, cosf and __sincosf_stret ----
const SINF=doubles(SINF_CONSTANTS.slice(4)),RED=doubles(SINF_REDUCTION),SC=doubles(SINCOSF_POLY);
const [TWO_OVER_PI,PIO2_HI,PIO2_LO,C0,C1,C2,C3,S0,S1,S2,L0,L1,L2,L3,L4]=SINF as unknown as number[] as [number,number,number,number,number,number,number,number,number,number,number,number,number,number,number];
const THRESHOLD_120=0x42f00000,THRESHOLD_2_26=0x4c800000,THRESHOLD_PIO4=0x3f490fdb,THRESHOLD_2_M12=0x39800000,INF=0x7f800000;
const TWO_26=67108864,TWO_M26=1/67108864;
/** cos(r) around zero: fmadd(x2, fmadd(x2*x2, fmadd(x2, C0, C1), fmadd(x2, C2, C3)), 1). */
function cosPoly(r:number):number {const x2=r*r;return fma(x2,fma(x2*x2,fma(x2,C0,C1),fma(x2,C2,C3)),1);}
/** sin(r) around zero: fmadd(r^5, fmadd(r2, S0, S1), fmadd(r^3, S2, r)). */
function sinPoly(r:number):number {const x2=r*r,x3=r*x2;return fma(x2*x3,fma(x2,S0,S1),fma(x3,S2,r));}
/** The quadrant selection after a pi/2 reduction: bit 0 picks the cosine polynomial, bit 1 the sign. */
function quadrant(n:number,r:number):number {const v=(n&1)?cosPoly(r):sinPoly(r);return fr((n&2)?-v:v);}
/** The large-argument path: t = x*hi (+ 0.5 for cosf) in half turns, r = (t - rint(t)) + x*lo, the sign flipped for odd
 * rint(t), and the product r * fmadd(r2, r2 + L0, L2) * L4 * fmadd(r2, r2 + L1, L3). */
function largeHalfTurns(x:number,bits:number,half:boolean):number {
 const at=2*(((bits&0x7fffffff)>>>24)-0x40),hi=RED[at]!,lo=RED[at+1]!;
 let t=x*hi;if(half)t+=0.5;
 const n=nearestEven(t),r0=(t-n)+x*lo,r=(n&1)?-r0:r0,z=r0*r0;
 return fr((r*fma(z,z+L0,L2))*(L4*fma(z,z+L1,L3)));
}
/** sinf (the host's own algorithm, not musl's): |x| >= 120 takes the 2^k/pi table reduction in half turns; pi/4 <= |x| < 120 one
 * fused step n = rint(x*2/pi), r = fmsub(n, pi/2 hi, x); |x| < 2^-12 returns fmaf(x, 2^26, x) * 2^-26. */
export function darwinSinf(x:number):number {
 const bits=f32bits(x),ax=bits&0x7fffffff;
 if(ax>=THRESHOLD_120){if(ax>=INF)return NaN;return largeHalfTurns(x,bits,false);}
 if(ax<THRESHOLD_PIO4){
  if(ax<THRESHOLD_2_M12)return fr(fr(x*TWO_26+x)*TWO_M26);
  return fr(sinPoly(x));
 }
 const t=x*TWO_OVER_PI,n=nearestEven(t);
 return quadrant(n,fma(-n,PIO2_HI,x));
}
/** cosf: on |x|; |x| >= 2^26 takes the table reduction with t + 0.5; 120 <= |x| < 2^26 two fused steps (pi/2 hi and lo);
 * pi/4 <= |x| < 120 one; the quadrant is n + 1. |x| < 2^-12 returns (2^26 - |x|) * 2^-26. */
export function darwinCosf(x:number):number {
 const ax=f32bits(x)&0x7fffffff,a=bitsf32(ax);
 if(ax>=THRESHOLD_120){
  if(ax>=THRESHOLD_2_26){if(ax>=INF)return NaN;return largeHalfTurns(a,ax,true);}
  const t=a*TWO_OVER_PI,n=nearestEven(t);
  return quadrant(n+1,fma(-n,PIO2_LO,fma(-n,PIO2_HI,a)));
 }
 if(ax<THRESHOLD_PIO4){
  if(ax<THRESHOLD_2_M12)return fr(fr(TWO_26-a)*TWO_M26);
  return fr(cosPoly(a));
 }
 const t=a*TWO_OVER_PI,n=nearestEven(t);
 return quadrant(n+1,fma(-n,PIO2_HI,a));
}
/**
 * __sincosf_stret, which clang calls for sinf(a) and cosf(a) of one argument: r = t - rint(t) in quarter turns (t = x*2/pi, or
 * 2x times the table parts for |x| >= 120), then the paired products [r*B0*fmla(r2, r2 + A0, E0) * fmla(r2, r2 + A2, G0),
 * B1*fmla(r2, r2 + A1, E1) * fmla(r2, r2 + A3, G1)] rounded to binary32, negated for bit 1 of the quadrant and swapped for bit 0.
 * Returns [sin, cos].
 */
export function darwinSincosf(x:number):readonly [number,number] {
 const bits=f32bits(x),ax=bits&0x7fffffff;
 let n:number,r:number;
 if(ax>=THRESHOLD_120){
  if(ax>=INF)return [NaN,NaN];
  const at=2*((ax>>>24)-0x40),d=x+x,t=d*RED[at]!,lo=d*RED[at+1]!;
  n=nearestEven(t);r=(t-n)+lo;
 }else if(ax<THRESHOLD_2_M12){
  return [fr(fr(x*TWO_26+x)*TWO_M26),fr(fr(TWO_26-bitsf32(ax))*TWO_M26)];
 }else{
  const t=x*TWO_OVER_PI;n=nearestEven(t);r=t-n;
 }
 const z=r*r;
 const s=fr(((r*SC[4]!)*fma(z,z+SC[0]!,SC[6]!))*fma(z,z+SC[2]!,SC[8]!));
 const c=fr((SC[5]!*fma(z,z+SC[1]!,SC[7]!))*fma(z,z+SC[3]!,SC[9]!));
 const sn=(n&2)?-s:s,cs=(n&2)?-c:c;
 return (n&1)?[cs,-sn]:[sn,cs];
}

// ---- atan2f and hypotf ----
const AP=doubles(ATAN2F_POLY),AC=doubles(ATAN2F_CONSTANTS);
/** The paired product of atan2f for t = num/den: [(fmla(B0, t2+A0, t2) * fmla(D0, t2+C0, t2)) * E, (fmla(B1, ...)*fmla(D1, ...)) * t]
 * multiplied together. */
function atanProduct(t:number):number {
 const t2=t*t;
 const p0=fma(t2+AP[0]!,t2,AP[2]!)*fma(t2+AP[4]!,t2,AP[6]!),p1=fma(t2+AP[1]!,t2,AP[3]!)*fma(t2+AP[5]!,t2,AP[7]!);
 return (p0*AP[8]!)*(p1*t);
}
/** atan2f(y, x) as the host evaluates it: the octant from float comparisons, t = y/x or x/y in binary64, the paired product, then
 * pi/2 - p, -pi/2 - p or +-pi + p; the exact diagonals return the rounded pi fractions, and (+-0, -0) and ratios below 2^-22
 * return +-0x400921fb40080000 (pi rounded down to binary32 precision). */
export function darwinAtan2f(y:number,x:number):number {
 if(Number.isNaN(x)||Number.isNaN(y))return fr(y+x);
 if(y<x){
  if(-x>=y){
   if(-x===y)return fr(AC[9]!);
   return fr(AC[4]!-atanProduct(x/y));
  }
  return fr(atanProduct(y/x));
 }
 if(y===x){
  if(y<0)return fr(AC[7]!);
  if(y===0)return Object.is(x,-0)?fr(Object.is(y,-0)?-AC[5]!:AC[5]!):y;
  return fr(AC[8]!);
 }
 if(!(-x>=y))return fr(AC[3]!-atanProduct(x/y));
 if(-x===y)return fr(AC[6]!);
 const t=y/x,negative=(f32bits(y)>>>31)===1;
 if(Math.abs(t)<AC[0]!)return fr(negative?-AC[5]!:AC[5]!);
 return fr(atanProduct(t)+(negative?AC[2]!:AC[1]!));
}
/** hypotf: sqrt(x*x + y*y) in binary64 (both squares exact), rounded once; an infinite argument gives +inf. */
export function darwinHypotf(x:number,y:number):number {
 if(Math.abs(x)===Infinity||Math.abs(y)===Infinity)return Infinity;
 return fr(Math.sqrt(x*x+y*y));
}
/** cbrtf on [0, 1]: the host returns the correctly rounded root there (tools/libm-probe/darwin-showspectrum.c checks every
 * argument), which no binary64 cbrt within one ulp can miss after rounding. */
export function darwinCbrtfUnit(x:number):number {
 if(!(x>=0&&x<=1))throw new RangeError('darwinCbrtfUnit argument outside [0, 1]');
 return fr(Math.cbrt(x));
}
