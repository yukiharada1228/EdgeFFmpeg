// SPDX-License-Identifier: LGPL-2.1-or-later
// The large-argument path of the reference host's libsystem_m sin() (macOS 26.5, Darwin 25.5.0, arm64), which darwin-libm.ts's darwinSin
// does not reproduce: |x| at or above 0x412000013be57a40 (about 2^19). Restated instruction by instruction from the disassembly of the loaded
// library; the 1/pi words, the pi/4 fixed-point constant and the polynomial coefficients were read from the same library (they are the binary
// expansion of 1/pi, pi/4 rounded up to 64 fraction bits, and darwinSin's coefficients). See ../../NOTICE-SIMPLE-EFFECTS and
// docs/contributing/simple-audio-effects.md.
import {darwinSin,fma} from './darwin-libm.js';
const MASK=(1n<<64n)-1n,SIGN=1n<<63n;
/** The 1/pi words just before sin(), most significant last: word[i] holds the 64 bits at 0x138 + 8 i (0x1c8 is the integer part, zero). */
const ONE_OVER_PI=[0x35fdafd88fc6ae84n,0x9e839cfbc5294975n,0xba93dd63f5f2f8bdn,0xa7a31fb34f2ff516n,0xb69b3f6793e584dbn,0xf79788c5ad05368fn,0x8ffc4bffef02cc07n,
  0x4e422fc5defc941dn,0x9cc8eb1cc1a99cfan,0x74ce38135a2fbf20n,0x74411afa975da242n,0x7f0ef58e5894d39fn,0x0324977504e8c90en,0xdb92371d2126e970n,0xff28b1d5ef5de2b0n,
  0x6db14acc9e21c820n,0xfe13abe8fa9a6ee0n,0x517cc1b727220a94n,0n];
/** pi/4 in 0.64 fixed point, rounded up (0xc90fdaa22168c235). */
const PIO4=0xc90fdaa22168c235n;
const view=new DataView(new ArrayBuffer(8));
const bitsOf=(x:number)=>{view.setFloat64(0,x);return view.getBigUint64(0);};
const fromHex=(word:bigint)=>{view.setBigUint64(0,word);return view.getFloat64(0);};
const SIN_S=[0x3de5d8fd1fd19ccdn,0xbe5ae5e5a9291f5dn,0x3ec71de3567d48a1n,0xbf2a01a019bfdf03n,0x3f8111111110f7d0n,0xbfc5555555555548n].map(fromHex);
const SIN_C=[0xbda8fa49a0861a9bn,0x3e21ee9d7b4e3f05n,0xbe927e4f7eac4bc6n,0x3efa01a019c844f5n,0xbf56c16c16c14f91n,0x3fa555555555554bn,0xbfe0000000000000n].map(fromHex);
const LIMIT=fromHex(0x412000013be57a40n);
/** umulh: the high 64 bits of a 64 x 64-bit product. */
const umulh=(a:bigint,b:bigint)=>(a*b)>>64n;
/** clz of a nonzero 64-bit value. */
const clz=(value:bigint)=>64-value.toString(2).length;
/** ucvtf: an unsigned 64-bit integer rounded once to binary64 (Number(bigint) rounds to nearest, ties to even). */
const ucvtf=(value:bigint)=>Number(value);
/**
 * libsystem_m sin() for |x| >= 0x412000013be57a40: the 64-bit significand m times a 192-bit window of 1/pi bits (the window starts e >> 6 words
 * further into the expansion and is shifted left by e & 63), keeping the middle 128 bits (x1:x0). Bit 63 of x1 flips the sign, bit 61 reflects
 * the fraction (one's complement of the low 61 bits of x1 and of x0), bits 61 ^ 62 select the cosine polynomial, and the fraction is normalized
 * (shift left by clz). The sine tail scales umulh(pi/4, x1) by 2^-(61 + clz) and evaluates fmadd(r, z * S(z), lo) + hi with hi/lo its top 16 and
 * low 48 bits; the cosine tail squares umulh(pi/4, x1) in fixed point, scales it by 2^-(58 + 2 clz) and evaluates fmadd(z, C(z), 1).
 */
export function darwinSinLarge(x:number):number{
  if(!Number.isFinite(x))return NaN;
  if(Math.abs(x)<LIMIT)throw new RangeError('darwinSinLarge covers |x| >= 0x412000013be57a40 only');
  const bits=bitsOf(x),e=Number((bits>>52n)&0x7ffn)-1023,m=SIGN|((bits<<11n)&MASK);
  const base=18-3-(e>>6),shift=BigInt(e&63),word=(i:number)=>ONE_OVER_PI[i]!;
  let w4:bigint,w5:bigint,w6:bigint;
  if(shift===0n){w4=word(base+1);w5=word(base+2);w6=word(base+3);}
  else{
    const back=64n-shift;
    w6=((word(base+3)<<shift)|(word(base+2)>>back))&MASK;w5=((word(base+2)<<shift)|(word(base+1)>>back))&MASK;w4=((word(base+1)<<shift)|(word(base)>>back))&MASK;
  }
  const low=umulh(w4,m)+((w5*m)&MASK),x0Raw=low&MASK,carry=low>>64n;
  const x1Raw=(umulh(w5,m)+((w6*m)&MASK)+carry)&MASK;
  const negative=((bits^x1Raw)&SIGN)!==0n;
  const reflect=((x1Raw>>61n)&1n)===1n,cosine=(((x1Raw>>61n)^(x1Raw>>62n))&1n)===1n;
  let x1=(reflect?x1Raw^MASK:x1Raw)&((1n<<61n)-1n);const x0=reflect?x0Raw^MASK:x0Raw;
  const leading=clz(x1);
  x1=((x1<<BigInt(leading))|(x0>>BigInt(64-leading)))&MASK;
  if(!cosine){
    const q=umulh(PIO4,x1),scale=2**-(61+leading);
    const r=ucvtf(q)*scale,hi=ucvtf(q&0xffff000000000000n)*scale,lo=ucvtf(q&0xffffffffffffn)*scale,z=r*r;
    let p=fma(z,SIN_S[0]!,SIN_S[1]!);for(let i=2;i<6;i++)p=fma(z,p,SIN_S[i]!);
    const result=fma(r,z*p,lo)+hi;
    return negative?-result:result;
  }
  const q=umulh(PIO4,x1),square=umulh(q,q),z=ucvtf(square)*2**-(58+2*leading);
  let p=fma(z,SIN_C[0]!,SIN_C[1]!);for(let i=2;i<7;i++)p=fma(z,p,SIN_C[i]!);
  const result=fma(z,p,1);
  return negative?-result:result;
}
/** The reference host's sin() on every argument: NaN for NaN and the infinities, darwinSin below the threshold, the large path above. */
export function hostSinAll(x:number):number{
  if(!Number.isFinite(x))return NaN;
  return Math.abs(x)<LIMIT?darwinSin(x):darwinSinLarge(x);
}
