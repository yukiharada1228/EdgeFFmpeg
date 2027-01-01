import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {atan2Data,sincosData} from './darwin-libm-data.js';
/** exp(), log(), sin(), for compand __sincos_stret(), atan2() and hypot(), for ebur128/loudnorm log10(), __exp10(), exp2() and tan(), and for astats log2(), of the pinned darwin-arm64 Native (libsystem_m),
 * reproduced operation for operation.
 * V8's Math.exp/Math.log (fdlibm) differ from it in the last bit for a few percent of arguments, and it is not
 * correctly rounded either, so neither replaces it where Native feeds a libm result into double output.
 *
 * Provenance: the instruction sequences, the polynomial coefficients and the split constants were read from the
 * reference platform's libsystem_m (macOS 26.5, arm64). The tables are not copied: they are the values of the
 * defining formulas below, generated with 400-bit arithmetic and checked bit for bit against the reference.
 * - exp: T[j] = RD(2^(j/128)) to double, D[j] = RN(128*log2(2^(j/128)/T[j])), j = 0..127.
 * - log: c[j] = 1 + j/128, inv[j] = RN(1/c[j]) to 21 significant bits, L[j] = -ln(inv[j]) (- ln 2 when j >= 64),
 *   hi[j] = RN(L[j]) to 21 significant bits, lo[j] = RN(L[j] - hi[j]), j = 0..128.
 * The log10 and log2 tables are the exception: their reciprocals are not the values of a formula, so they hold the reference's values (below).
 * Every fused operation of the reference is a fused operation here (fma below); every other one is one IEEE double operation.
 */
const view=new DataView(new ArrayBuffer(8));
function fromHex(hex:string):number {view.setUint32(0,Number.parseInt(hex.slice(0,8),16));view.setUint32(4,Number.parseInt(hex.slice(8,16),16));return view.getFloat64(0);}
function hexTable(lines:readonly string[]):Float64Array {
  const words=lines.join(' ').split(' '),values:number[]=[];
  for(const word of words)for(let at=0;at<word.length;at+=16)values.push(fromHex(word.slice(at,at+16)));
  return Float64Array.from(values);
}
const SPLIT=134217729,FAST_HIGH=2**900,FAST_LOW=2**-900,SPLIT_LIMIT=2**995;
/** Round-to-nearest a*b+c with one rounding. Fast path: Boldo-Melquiond emulation (exact product, TwoSum, round-to-odd), proved for
 * binary64 without underflow or overflow; operands outside its safe exponent range take the exact BigInt path.
 */
export function fma(a:number,b:number,c:number):number {
  const p=a*b;
  // A non-finite factor makes the product itself non-finite (IEEE a*b+c agrees); finite factors with an infinite or NaN addend give
  // the addend even when a*b alone would overflow (the exact product is finite).
  if(!Number.isFinite(a)||!Number.isFinite(b))return p+c;
  if(!Number.isFinite(c))return c;
  if(p===0&&(a===0||b===0))return p+c;
  const ap=Math.abs(p),ac=Math.abs(c);
  if(!(ap>=FAST_LOW&&ap<=FAST_HIGH&&(c===0||(ac>=FAST_LOW&&ac<=FAST_HIGH))&&Math.abs(a)<SPLIT_LIMIT&&Math.abs(b)<SPLIT_LIMIT))return fusedMultiplyAdd(a,b,c,53);
  let t=SPLIT*a;const ah=t-(t-a),al=a-ah;t=SPLIT*b;const bh=t-(t-b),bl=b-bh;
  const pe=((ah*bh-p)+ah*bl+al*bh)+al*bl;
  const th=c+p,tb=th-c,tl=(c-(th-tb))+(p-tb);
  let s=tl+pe;const sb=s-tl,error=(tl-(s-sb))+(pe-sb);
  if(error!==0){
    view.setFloat64(0,s);let high=view.getUint32(0),low=view.getUint32(4);
    if((low&1)===0){
      // Round to odd: the bracketing neighbour toward the discarded error has the odd significand.
      if((error>0)===(s>0)){low=(low+1)>>>0;if(low===0)high=(high+1)>>>0;}
      else{if(low===0)high=(high-1)>>>0;low=(low-1)>>>0;}
      view.setUint32(0,high);view.setUint32(4,low);s=view.getFloat64(0);
    }
  }
  return th+s;
}
const EXP_INV_LN2_128=fromHex('40671547652b82fe'),EXP_INV_LN2_128_LO=fromHex('3ce777d0ffda0d24');
const EXP_P0=fromHex('408ef1584af17ecd'),EXP_P1=fromHex('c0513b4d4879e55e'),EXP_P2=fromHex('4114ffde7cc02cf4'),EXP_P3=fromHex('4118b31b87eb8904'),EXP_P4=fromHex('3d25e52272e0eaec');
const EXP_HIGH=fromHex('40862e42fefa39f0'),EXP_LOW=-745.25,DBL_MAX=Number.MAX_VALUE,DBL_MIN=2**-1022;
/** libsystem_m exp(): x*128/ln2 split into floor k and a fraction corrected by the low constant and D[k&127],
 * a factored degree-5 polynomial, T[k&127]*(1+p) by fma and 2^(k>>7); results below 2^-1022 take the subnormal tail.
 */
export function darwinExp(x:number):number {
  if(!(x>EXP_LOW&&x<EXP_HIGH))return x<0?0:x*DBL_MAX;
  return expKernel(x,EXP_INV_LN2_128,EXP_INV_LN2_128_LO);
}
const EXP10_LOG2_10_128=fromHex('407a934f0979a372'),EXP10_LOG2_10_128_LO=fromHex('bd2406db502402ca');
const EXP10_HIGH=fromHex('40734413509f79ff'),EXP10_LOW=fromHex('c07439b746e36b53');
/** libsystem_m __exp10() (what clang emits for pow(10.0, x) on Darwin): exp()'s kernel, tables and polynomial with x*128*log2(10)
 * and its low part in place of x*128/ln2; below about -323.6 it returns 0, from about 308.25 up x*DBL_MAX.
 */
export function darwinExp10(x:number):number {
  if(!(x>EXP10_LOW&&x<EXP10_HIGH))return x<0?0:x*DBL_MAX;
  return expKernel(x,EXP10_LOG2_10_128,EXP10_LOG2_10_128_LO);
}
function expKernel(x:number,scale128:number,scale128Low:number):number {
  const t=x*scale128,k=Math.floor(t),fraction=t-k;
  const error=fma(-x,scale128,t),low=fma(x,scale128Low,-error);
  const j=k&127;
  // The additive factors use the uncorrected fraction: the reference adds before folding in D[j] and the low term.
  return expTail(fraction,fraction+(EXP_TABLE[j*2+1]!+low),k,EXP_P0,EXP_P1,EXP_P2,EXP_P3,EXP_P4);
}
const EXP2_P0=fromHex('401ef1584af17ecd'),EXP2_P1=fromHex('bfe13b4d4879e55e'),EXP2_P2=fromHex('4034ffde7cc02cf4'),EXP2_P3=fromHex('4038b31b87eb8904'),EXP2_P4=fromHex('3f55e52272e0eaec');
/** libsystem_m exp2(): k = trunc(x*128) less one for a negative sign bit (fcvtzs #7), the exact fraction x - k/128, T[k&127] with
 * D[k&127]/128, exp()'s polynomial rescaled to the 1/128 fraction, and exp()'s tail; |x| from 1024 (1088 below zero) saturates. */
export function darwinExp2(x:number):number {
  const magnitude=Math.abs(x),negative=x<0||Object.is(x,-0);
  if(!(magnitude<(negative?1088:1024)))return negative?0:x*DBL_MAX;
  const k=Math.trunc(x*128)+(negative?-1:0),fraction=x-k/128,j=k&127;
  return expTail(fraction,fraction+EXP_TABLE[j*2+1]!/128,k,EXP2_P0,EXP2_P1,EXP2_P2,EXP2_P3,EXP2_P4);
}
function expTail(fraction:number,r:number,k:number,p0:number,p1:number,p2:number,p3:number,p4:number):number {
  const table=EXP_TABLE[(k&127)*2]!,scale=k>>7;
  const a=fma(r,fraction+p0,p2),b=fma(r,fraction+p1,p3);
  const p=r*p4*a*b;
  if(scale+1022>=0){
    // The reference adds scale to the exponent field; t can round up to 2^17 just below the overflow bound, giving scale 1024 on a value below 1.
    const value=fma(p,table,table);
    return scale>1023?value*2**(scale-1)*2:value*2**scale;
  }
  const scaled=table*2**(scale+1022),sum=scaled+1,tail=fma(scaled,p,scaled-(sum-1));
  return (sum+tail-1)*DBL_MIN;
}
const LOG_C0=fromHex('bfc7b47c30037039'),LOG_C1=fromHex('3fc249449239443d'),LOG_C2=fromHex('3ff9de61616cdf2b'),LOG_C3=fromHex('3ff609d14c7ee9be'),LOG_C4=fromHex('3ffab7d4f0547db7'),LOG_C5=fromHex('bff3f6ab6ec10818');
const LN2_HI=fromHex('3fe62e42f0000000'),LN2_LO=fromHex('3e5df473de6af279');
/** libsystem_m log(): x = 2^k * m/c with the table entry nearest m (k counts from 0.7480 so that |r| stays small), r = fma(m, inv, -1),
 * a factored polynomial in r, and k*ln2 split in two fma; k == 0 rebuilds r from an exact product with a 26-bit head.
 */
export function darwinLog(x:number):number {
  let high:number,low:number;
  if(x>=DBL_MIN&&x<Infinity){view.setFloat64(0,x);high=view.getUint32(0);low=view.getUint32(4);}
  else{
    if(Number.isNaN(x)||x===Infinity)return x;
    if(x===0)return -Infinity;
    if(x<0)return Number.NaN;
    // Positive subnormal: (bits | 1.0) - 1.0 = x*2^1022, then 1022 is taken back off the exponent field as an integer.
    view.setFloat64(0,x*2**1022);high=(view.getUint32(0)-0x3fe00000)|0;low=view.getUint32(4);
  }
  const k=((high+0xc0181000)|0)>>20,mantissa=high&0xfffff,index=(mantissa+4096)>>13;
  view.setUint32(0,mantissa|0x3ff00000);view.setUint32(4,low);const m=view.getFloat64(0);
  const inv=LOG_TABLE[index*3]!,head=LOG_TABLE[index*3+1]!,tail=LOG_TABLE[index*3+2]!;
  const r=fma(m,inv,-1);
  const p=r*r*fma(r,LOG_C1,LOG_C0)*fma(r,r+LOG_C3,LOG_C2)*fma(r,r+LOG_C5,LOG_C4);
  if(k!==0)return fma(k,LN2_HI,head)+(r+(fma(k,LN2_LO,tail)+p));
  const product=inv*m,error=fma(inv,m,-product),shifted=product-1;
  view.setFloat64(0,shifted);view.setUint32(4,view.getUint32(4)&0xf8000000);const top=view.getFloat64(0);
  return (top+head)+(((error+(shifted-top))+tail)+p);
}
const SIN_PIO4=fromHex('3fe921fb54442d18'),SIN_LIMIT=fromHex('412000013be57a40'),SIN_TWO_OVER_PI=fromHex('3fe45f306dc9c883');
const SIN_PIO2_1=fromHex('3ff921fb54440000'),SIN_PIO2_2=fromHex('3d868c234c4c0000'),SIN_PIO2_3=fromHex('3b298a2e03707345');
const SIN_S=hexTable(['3de5d8fd1fd19ccdbe5ae5e5a9291f5d3ec71de3567d48a1bf2a01a019bfdf033f8111111110f7d0bfc5555555555548']);
const SIN_C=hexTable(['bda8fa49a0861a9b3e21ee9d7b4e3f05be927e4f7eac4bc63efa01a019c844f5bf56c16c16c14f913fa555555555554bbfe0000000000000']);
/** frintn: round half to even. */
function nearestEven(value:number):number {const low=Math.floor(value),fraction=value-low;return fraction<0.5?low:fraction>0.5?low+1:low%2===0?low:low+1;}
/** libsystem_m sin() for |x| below its large-argument threshold (2^19 + 2^-11 + ...): |x| <= pi/4 evaluates the odd polynomial at (hi, lo) = (0, x);
 * otherwise n = rint(x * 2/pi), x - n*pi/2 in three unfused products gives (hi, lo), even n takes the sin polynomial hi + fma(r, z*S(z), lo)
 * with r = hi + lo, z = r*r, odd n the cos polynomial fma(z, C(z), 1) with z = fma(hi, hi, 2*hi*lo), and bit 1 of n flips the sign.
 * The Payne-Hanek path beyond the threshold is not reproduced: such arguments throw.
 */
export function darwinSin(x:number):number {
  if(x===0)return x;
  const magnitude=Math.abs(x);
  if(!(magnitude<SIN_LIMIT))throw new RangeError('darwinSin argument outside the reproduced range');
  let hi=0,lo=x,odd=false,negate=false;
  if(magnitude>SIN_PIO4){
    const n=nearestEven(x*SIN_TWO_OVER_PI),head=x-n*SIN_PIO2_1,second=n*SIN_PIO2_2;
    hi=head-second;lo=((head-hi)-second)-n*SIN_PIO2_3;
    // fcvtns gives n as a two's complement integer: tst #1 selects the polynomial, bit 1 (n << 62) the sign.
    odd=((n|0)&1)===1;negate=(((n|0)>>1)&1)===1;
  }
  let result:number;
  if(!odd){
    const r=hi+lo,z=r*r;let p=fma(z,SIN_S[0]!,SIN_S[1]!);
    for(let i=2;i<6;i++)p=fma(z,p,SIN_S[i]!);
    result=fma(r,z*p,lo)+hi;
  }else{
    const product=hi*lo,z=fma(hi,hi,product+product);let p=fma(z,SIN_C[0]!,SIN_C[1]!);
    for(let i=2;i<7;i++)p=fma(z,p,SIN_C[i]!);
    result=fma(z,p,1);
  }
  return negate?-result:result;
}
/** libsystem_m cos() for |x| below sin()'s large-argument threshold, on |x| with sin()'s constants and polynomials: |x| <= pi/4
 * evaluates the even polynomial at (hi, lo) = (|x|, 0); otherwise sin()'s three-part reduction gives (hi, lo) and n, even n takes
 * the cos polynomial fma(z, C(z), 1) with z = fma(hi, hi, 2*hi*lo), odd n the sin polynomial hi + fma(r, z*S(z), lo), and
 * (n ^ (n >> 1)) & 1 flips the sign (an integer add of the sign bit on the cos side, an eor on the sin side). avf_showspectrum.c's
 * window_func.h tables call it. The Payne-Hanek path is not reproduced: larger arguments throw. */
export function darwinCos(x:number):number {
  const magnitude=Math.abs(x);
  if(!(magnitude<SIN_LIMIT)){if(Number.isNaN(x))return x;throw new RangeError('darwinCos argument outside the reproduced range');}
  let hi=magnitude,lo=0,odd=false,negate=false;
  if(magnitude>SIN_PIO4){
    const n=nearestEven(magnitude*SIN_TWO_OVER_PI),head=magnitude-n*SIN_PIO2_1,second=n*SIN_PIO2_2;
    hi=head-second;lo=((head-hi)-second)-n*SIN_PIO2_3;
    odd=(n&1)===1;negate=((n^(n>>1))&1)===1;
  }
  let result:number;
  if(odd){
    const r=hi+lo,z=r*r;let p=fma(z,SIN_S[0]!,SIN_S[1]!);
    for(let i=2;i<6;i++)p=fma(z,p,SIN_S[i]!);
    result=fma(r,z*p,lo)+hi;
  }else{
    const product=hi*lo,z=fma(hi,hi,product+product);let p=fma(z,SIN_C[0]!,SIN_C[1]!);
    for(let i=2;i<7;i++)p=fma(z,p,SIN_C[i]!);
    result=fma(z,p,1);
  }
  return negate?-result:result;
}
/** libsystem_m tan() for |x| below sin()'s large-argument threshold: |x| < pi/4 uses r = x; otherwise n = rint(x*2/pi) and
 * r = hi + lo from sin()'s three-part Cody-Waite reduction (hi = (x - n*p1) - n*p2, lo = ((x - n*p1) - hi - n*p2) - n*p3).
 * Both of sin()'s polynomials run on z = r*r: s = fma(r, z*S(z), r) and c = fma(z, C(z), 1); even n returns s/c, odd n c/(-s).
 * The Payne-Hanek path is not reproduced: larger arguments throw. */
export function darwinTan(x:number):number {
  if(x===0)return x;
  const magnitude=Math.abs(x);
  if(!(magnitude<SIN_LIMIT))throw new RangeError('darwinTan argument outside the reproduced range');
  let r=x,odd=false;
  if(!(SIN_PIO4>magnitude)){
    const n=nearestEven(x*SIN_TWO_OVER_PI),head=x-n*SIN_PIO2_1,second=n*SIN_PIO2_2,hi=head-second;
    r=hi+(((head-hi)-second)-n*SIN_PIO2_3);
    odd=((n|0)&1)===1;
  }
  const z=r*r;
  let s=fma(z,SIN_S[0]!,SIN_S[1]!);
  for(let i=2;i<6;i++)s=fma(z,s,SIN_S[i]!);
  let c=fma(z,SIN_C[0]!,SIN_C[1]!);
  for(let i=2;i<7;i++)c=fma(z,c,SIN_C[i]!);
  const sine=fma(r,z*s,r),cosine=fma(z,c,1);
  return odd?cosine/-sine:sine/cosine;
}
const LOG10_C0=fromHex('bfb49704e9bc168e'),LOG10_C1=fromHex('3fafc431f82b9b9d');
const LOG10_2_HI=fromHex('3fd3441350000000'),LOG10_2_LO=fromHex('3e03ef3fde623e25');
const INV_LN10=fromHex('3fdbcb7b1526e50e'),INV_LN10_HI=fromHex('3fdbcb7b18000000'),INV_LN10_LO=fromHex('be26c8d78e6acaa4');
/** Clears the low 27 bits (the reference's and with 0xfffffffff8000000). */
function head27(value:number):number {view.setFloat64(0,value);view.setUint32(4,view.getUint32(4)&0xf8000000);return view.getFloat64(0);}
/** libsystem_m log10(): log()'s argument split (k counted from 0.7480, the table entry nearest the mantissa m, r = fma(m, inv, -1)) with
 * its own table, the log() polynomial whose two leading coefficients are divided by ln 10, and log10(2) and 1/ln 10 in two parts:
 * k != 0 adds ((k*lo2 + r/ln10) + (tail + p)) + fma(k, hi2, head); k == 0 rebuilds r from the exact product inv*m with a 26-bit head.
 */
export function darwinLog10(x:number):number {
  let high:number,low:number;
  if(x>=DBL_MIN&&x<Infinity){view.setFloat64(0,x);high=view.getUint32(0);low=view.getUint32(4);}
  else{
    if(Number.isNaN(x)||x===Infinity)return x;
    if(x===0)return -Infinity;
    if(x<0)return Number.NaN;
    view.setFloat64(0,x*2**1022);high=(view.getUint32(0)-0x3fe00000)|0;low=view.getUint32(4);
  }
  const k=((high+0xc0181000)|0)>>20,mantissa=high&0xfffff,index=(mantissa+4096)>>13;
  view.setUint32(0,mantissa|0x3ff00000);view.setUint32(4,low);const m=view.getFloat64(0);
  const inv=LOG10_TABLE[index*2]!,entry=LOG10_TABLE[index*2+1]!;
  const r=fma(m,inv,-1);
  const p=r*r*fma(r,LOG10_C1,LOG10_C0)*fma(r,r+LOG_C3,LOG_C2)*fma(r,r+LOG_C5,LOG_C4);
  if(k!==0){
    const head=head27(entry),tail=entry-head;
    return ((k*LOG10_2_LO+r*INV_LN10)+(tail+p))+fma(k,LOG10_2_HI,head);
  }
  const product=inv*m,shifted=product-1,error=fma(inv,m,-product),top=head27(r);
  const sum=entry+top*INV_LN10_HI;
  return ((fma((error+(shifted-top)),INV_LN10_HI,r*INV_LN10_LO)+(top*INV_LN10_HI-(sum-entry)))+p)+sum;
}
/** inv[j], L[j] pairs of libsystem_m log10() for the mantissa 1 + j/128 (j >= 64 stands for half of it, one more in k): L[j] = RN(-log10(inv[j]))
 * (less log10(2) from j = 64). inv[j] lies within 2^16 ulp of 1/c[j] and was chosen by a search that is not reproduced here, so unlike the
 * exp and log tables above the pairs are the reference's own values, recorded on the reference host (tools/libm-probe/darwin-log10.c,
 * tests/fixtures/darwin-libm/README.md); each L[j] was checked against MPFR to be the correctly rounded value within 2^-12 ulp. */
const LOG10_TABLE=hexTable([
  '3ff00000000000000000000000000000 3fefc07f01fb38d43f6bafd4727c9364 3fef81f81f81a3e53f7b9476a50f6475 3fef44659e49d2b13f849b085150a16d',
  '3fef07c1f07c31083f8b5e908eaf3398 3feecc07b30176013f910a83a84b1f39 3fee9131abf09b553f945f4f5acd2447 3fee573ac902a11f3f97adc3df306138',
  '3fee1e1e1e1e0ae13f9af5f92b020224 3fede5d6e3f7cbaf3f9e3806acc7e0f9 3fedae6076b8f76b3fa0ba01a81b0d1d 3fed77b654b7b0b13fa25502c0ffd549',
  '3fed41d41d4102883fa3ed1199ac1d02 3fed0cb58f6e27bc3fa58238eeb7e4d6 3fecd8568902fb3f3fa714834281fa6c 3feca4b3055ed9ba3fa8a3fadeb884d0',
  '3fec71c71c70f4813faa30a9d6105e4b 3fec3f8f01c3ce793fabba9a058f4bc9 3fec0e0703826caa3fad41d5164a5b23 3febdd2b89930e8e3faec6647ebd4665',
  '3febacf914c177b93fb02428c1f18d98 3feb7d6c3dd958253fb0e3d29d848db3 3feb4e81b4e7b01f3fb1a2344551cc7e 3feb2036406badd73fb25f5215eeba23',
  '3feaf286bca2397c3fb31b3055c23663 3feac5701ac4d7c03fb3d5d335c7aa31 3fea98ef60696bd73fb48f3ed1e3553a 3fea6d01a6cfc64f3fb547773198a06b',
  '3fea41a41a40b6e93fb5fe80488ee159 3fea16d3f97b18da3fb6b45df6f07593 3fe9ec8e951130113fb769140a20ed4f 3fe9c2d14ee59e3b3fb81ca63d015f6c',
  '3fe99999999922783fb8cf1838884d6e 3fe970e4f80c4ba43fb9806d94167d88 3fe948b0fcd699073fba30a9d60b536d 3fe920fb49d1de513fbadfd074126264',
  '3fe8f9c18f9b4e113fbb8de4d3aec4d9 3fe8d3018d2f1d8b3fbc3aea4a60d466 3fe8acb90f6c68a13fbce6e41e442e9e 3fe886e5f0abeab23fbd91d58669a0d9',
  '3fe861861862484b3fbe3bc1ab0aa46f 3fe83c977ab327e63fbee4aba60f1033 3fe8181818173ae43fbf8c96834a7e48 3fe7f405fd00d9223fc019c2a066360c',
  '3fe7d05f417c07743fc06cbd67a915cd 3fe7ad2208e0dbe03fc0bf3d0937ebc3 3fe78a4c817843973fc11142f081f8db 3fe767dce433bafd3fc162d082aed3fe',
  '3fe745d1745de7ba3fc1b3e71ec75d90 3fe724287f468d6d3fc204881def4ac9 3fe702e05c0c18e33fc254b4d35d0f5f 3fe6e1f76b42428f3fc2a46e8caa0de1',
  '3fe6c16c16c06c9b3fc2f3b691c81020 3fe6a13cd1528b5e3fc3428e2542415b 3fe681681681a1f63fc390f684497c90 3fe661ec6a5049d63fc3def0e6e1face',
  '3fe642c8590aa5ef3fc42c7e7fe5304e 3fe623fa7701094f3fc479a07d3c4360 3fe605816057fe923fc4c65807e96e6b 3fe5e75bb8cfdcfb3fc512a64429fcb4',
  '3fe5c9882b922e813fc55e8c518d5130 3fe5ac056b01183e3fc5aa0b4b0a3393 3fe58ed2308257233fc5f5244722cd0f 3fe571ed3c5148313fc63fd857fa0cf1',
  '3fe555555555be48bfbffbfc2bbe9af4 3fe5390948f33af7bfbf68216c986b90 3fe51d07eae25fe5bfbed50a4a23c997 3fe501501501bd58bfbe42b4c16eed44',
  '3fe4e5e0a72ea8cabfbdb11ed764c030 3fe4cab88726a83cbfbd204698d07526 3fe4afd6a051e80fbfbc902a19e1cbfd 3fe49539e3b27047bfbc00c776701e92',
  '3fe47ae147ad26e5bfbb721cd16c4e1c 3fe460cbc7f6ce28bfbae428550f01d9 3fe446f8656250cabfba56e8325c6c50 3fe42d6625d45a4ebfb9ca5aa16e608d',
  '3fe4141414137fcebfb93e7de0f90978 3fe3fb013fb1102fbfb8b3503651ddb3 3fe3e22cbce5a6b7bfb828cfed2f2caf 3fe3c995a47afe53bfb79efb57ad28ba',
  '3fe3b13b13b04947bfb715d0ce3125d3 3fe3991c2c17b662bfb68d4eaf2263a3 3fe3813813803a55bfb605735ee3df92 3fe3698df3de9d20bfb57e3d47c709af',
  '3fe3521cfb2b1096bfb4f7aad9b97441 3fe33ae45b573065bfb471ba8a7ab790 3fe323e34a2baef3bfb3ec6ad5440f5a 3fe30d190131cd5bbfb367ba3aafd5ee',
  '3fe2f684bda0a126bfb2e3a740b43dff 3fe2e025c04c5430bfb2603072a73dd8 3fe2c9fb4d8060d5bfb1dd5460c3fb8b 3fe2b404ad01d56cbfb15b11a098953a',
  '3fe29e4129e3187dbfb0d966cc5f2b50 3fe288b012898ed6bfb05852837b79c2 3fe27350b881d871bfafafa6d3a047d3 3fe25e22707fbbf8bfaeafd0502b92c7',
  '3fe249249249e9cfbfadb11ed7700a68 3fe23456789bb267bfacb38fcce476e8 3fe21fb781227951bfabb7209d242ce5 3fe20b470c676cacbfaabbcebd80ef57',
  '3fe1f7047dc1c36bbfa9c197abf7fb7a 3fe1e2ef3b3fd2c9bfa8c878eeb197cb 3fe1cf06ada1ee29bfa7d070145824fe 3fe1bb4a4045ee1fbfa6d97ab3addfcf',
  '3fe1a7b961199740bfa5e3966b7356cb 3fe19453808caf9fbfa4eec0e24633c5 3fe181181181a457bfa3faf7c669fbf0 3fe16e0689430a4cbfa30838cdca801e',
  '3fe15b1e5f74ca8fbfa21681b5c42118 3fe1485f0e0bc882bfa125d0433b42f6 3fe135c81135efedbfa0362241e83be8 3fe12358e75dd419bf9e8eeb0a0393c4',
  '3fe1111111104099bf9cb38fccc387a4 3fe0fef010fe3855bf9ada2e8e2b8ccc 3fe0ecf56be75b6ebf9902c31d763f47 3fe0db20a89031a0bf972d4956e25992',
  '3fe0c9714fbdd2a2bf9559bd2420786b 3fe0b7e6ec259ec9bf93881a7b81aa5e 3fe0a6810a68f2a2bf91b85d605c7d78 3fe0953f3900460bbf8fd503c36764ef',
  '3fe084210841501dbf8c3d08374fd2e0 3fe073260a48f47fbf88a8c06be7337e 3fe0624dd2f253e0bf851824c77c8587 3fe05197f7d73005bf818b2dc8d1e1bf',
  '3fe04104104183eebf7c03a80b1c8a49 3fe03091b51e60a3bf74f82051c84636 3fe0204081017ac2bf6be76bd7050239 3fe01010100fc088bf5bd96a1cf3fdd8',
  '3fe00000000000000000000000000000',
]);
const LOG2_C0=fromHex('bfd1197c976768fa'),LOG2_C1=fromHex('3fca61a454f2c198');
const INV_LN2=fromHex('3ff71547652b82fe'),INV_LN2_HI=fromHex('3ff7154760000000'),INV_LN2_LO=fromHex('3e54ae0bf85ddf44');
/** libsystem_m log2() (astats' entropy): log()'s argument split (k counted from 0.7480, the table entry nearest the mantissa m,
 * r = fma(m, inv, -1)) with its own table, the log() polynomial whose two leading coefficients are divided by ln 2, and 1/ln 2 whole and in
 * two parts: k != 0 gives (k + head) + fma(r, 1/ln2, tail + p) with head the table logarithm cut to 27 bits; k == 0 rebuilds r from the exact
 * product inv*m as log10() does.
 */
export function darwinLog2(x:number):number {
  let high:number,low:number;
  if(x>=DBL_MIN&&x<Infinity){view.setFloat64(0,x);high=view.getUint32(0);low=view.getUint32(4);}
  else{
    if(Number.isNaN(x)||x===Infinity)return x;
    if(x===0)return -Infinity;
    if(x<0)return Number.NaN;
    view.setFloat64(0,x*2**1022);high=(view.getUint32(0)-0x3fe00000)|0;low=view.getUint32(4);
  }
  const k=((high+0xc0181000)|0)>>20,mantissa=high&0xfffff,index=(mantissa+4096)>>13;
  view.setUint32(0,mantissa|0x3ff00000);view.setUint32(4,low);const m=view.getFloat64(0);
  const inv=LOG2_TABLE[index*2]!,entry=LOG2_TABLE[index*2+1]!;
  const r=fma(m,inv,-1);
  const p=r*r*fma(r,LOG2_C1,LOG2_C0)*fma(r,r+LOG_C3,LOG_C2)*fma(r,r+LOG_C5,LOG_C4);
  if(k!==0){
    const head=head27(entry),tail=entry-head;
    return (k+head)+fma(r,INV_LN2,tail+p);
  }
  const product=inv*m,shifted=product-1,error=fma(inv,m,-product),top=head27(r);
  const scaled=top*INV_LN2_HI,sum=entry+scaled;
  return ((fma(error+(shifted-top),INV_LN2_HI,r*INV_LN2_LO)+(scaled-(sum-entry)))+p)+sum;
}
/** inv[j], L[j] pairs of libsystem_m log2() for the mantissa 1 + j/128 (j >= 64 stands for half of it, one more in k): L[j] is -log2(inv[j])
 * (less 1 from j = 64). As for log10(), inv[j] is not RN(1/c[j]) (it lies within 2^16 ulp of it), so the pairs are the reference's own values,
 * read from the host's libsystem_m (tools/libm-probe/darwin-log2.c, tests/fixtures/darwin-libm/README.md). */
const LOG2_TABLE=hexTable([
  '3ff00000000000000000000000000000 3fefc07f01fbf2f83f86fe50b6f6a796 3fef81f81f8271f13f96e79685ac8265 3fef44659e4b066a3fa11cd1d5011e6c',
  '3fef07c1f07d18623fa6bad37577cdd3 3feecc07b30242be3fac4dfab9029ce9 3fee9131abf02f183fb0eb389fa90e92 3fee573ac901370e3fb3aa2fdd303ca7',
  '3fee1e1e1e1ea60d3fb663f6fac29027 3fede5d6e3f7d1fc3fb918a16e4ee9c6 3fedae6076b9258d3fbbc84240b2284b 3fed77b654b875b43fbe72ec117c0c78',
  '3fed41d41d4125753fc08c588cdec84a 3fed0cb58f6fa9f73fc1dcd1974f5f15 3fecd8568902a4843fc32ae9e27ed85b 3feca4b3055e00a53fc476a9f989a162',
  '3fec71c71c70f96e3fc5c01a3a010dd7 3fec3f8f01c4f8e73fc70742d4e87934 3fec0e070382101d3fc84c2bd02cfa24 3febdd2b8994ad733fc98edd077a2186',
  '3febacf914c254af3fcacf5e2db0e9de 3feb7d6c3dda73723fcc0db6cdd7a0ab 3feb4e81b4e7482e3fcd49ee4c37ed36 3feb2036406d4a9f3fce840be7490caf',
  '3feaf286bca1e09f3fcfbc16b9011514 3feac5701ac624ff3fd0790adbadc027 3fea98ef606a9dbf3fd11307dad24218 3fea6d01a6d0cf5b3fd1ac05b28f7844',
  '3fea41a41a41297d3fd24407ab0fb668 3fea16d3f97978e23fd2db10fc508256 3fe9ec8e95105eca3fd37124cea434fc 3fe9c2d14ee3ab1e3fd406463b1e759a',
  '3fe999999998b16f3fd49a784bd060e8 3fe970e4f80d89593fd52dbdfc49a08b 3fe948b0fcd65c4a3fd5c01a39fddb95 3fe920fb49d11a213fd6518fe466ae00',
  '3fe8f9c18f9c4c0f3fd6e221cd9c5005 3fe8d3018d30b20a3fd771d2ba7cc15c 3fe8acb90f6c0b263fd800a56315c472 3fe886e5f0abc0083fd88e9c72e076e1',
  '3fe861861860d3713fd91bba8921bb9c 3fe83c977ab21aaf3fd9a802392094a6 3fe81818181771e63fda33760a81dd34 3fe7f405fd01bdcd3fdabe18797e2e2d',
  '3fe7d05f417dd8093fdb47ebf7355417 3fe7ad2208e1241d3fdbd0f2e9e6b856 3fe78a4c817931673fdc592fad2733c7 3fe767dce4349bad3fdce0a4923a8fc7',
  '3fe745d1745df36f3fdd6753e02f8097 3fe724287f47a28b3fdded3fd43f2908 3fe702e05c0a93283fde726aa1eb10ed 3fe6e1f76b42a6233fdef6d6732b2dca',
  '3fe6c16c16c19bf93fdf7a8568ca4484 3fe6a13cd1531cf13fdffd799a855cf4 3fe68168168170b43fe03fda8b9787d3 3fe661ec6a506afc3fe0809cf280ebbc',
  '3fe642c8590c06b43fe0c10500d45f16 3fe623fa77016a2d3fe10113b153b863 3fe60581605864863fe140c9faa140b1 3fe5e75bb8cf19b13fe18028cf74ab00',
  '3fe5c9882b93331f3fe1bf311e95865b 3fe5ac056b0117523fe1fde3d30f10cb 3fe58ed23081846a3fe23c41d426caa7 3fe571ed3c5098cc3fe27a4c058569dd',
  '3fe55555555565b2bfda8ff97181512f 3fe5390948f399d4bfda152f14277ff1 3fe51d07eae25f1ebfd99b072a9429c1 3fe501501501d17ebfd9218009271615',
  '3fe4e5e0a72eb123bfd8a8980abe49ad 3fe4cab8872698d7bfd8304d90c52c58 3fe4afd6a052aff3bfd7b89f02cee5ec 3fe49539e3b34f8cbfd7418acebe2bea',
  '3fe47ae147ae2fd2bfd6cb0f6866442d 3fe460cbc7f5ccd6bfd6552b499855ef 3fe446f865628c84bfd5dfdcf1ed4d52 3fe42d6625d4b75dbfd56b22e6b39c3c',
  '3fe414141413acbebfd4f6fbb2ccea65 3fe3fb013fb10bf6bfd48365e69a518a 3fe3e22cbce4861ebfd4106017c34a9b 3fe3c995a47bf67dbfd39de8e156fb77',
  '3fe3b13b13b1ac72bfd32bfee37301f7 3fe3991c2c18b343bfd2baa0c34cd651 3fe381381380a51ebfd249cd2b1115be 3fe3698df3ddab8dbfd1d982c9d372bc',
  '3fe3521cfb2c1f3abfd169c053670ce7 3fe33ae45b5824dabfd0fa848046a76c 3fe323e34a2bfc50bfd08bce0d9a6a96 3fe30d1901305e86bfd01d9bbcf83449',
  '3fe2f684bda0ad76bfcf5fd8a9014cc3 3fe2e025c04be197bfce857d3d39c862 3fe2c9fb4d803821bfcdac22d3daded7 3fe2b404ad012844bfccd3c712d2f38f',
  '3fe29e4129e3a3efbfcbfc67a7fbaaf8 3fe288b012885e4bbfcb2602497a2474 3fe27350b88209acbfca5094b55602c6 3fe25e22707fdd29bfc97c1cb1355b29',
  '3fe249249249dbc3bfc8a8980ac6f736 3fe23456789b7d34bfc7d60496d75a4e 3fe21fb781227c5abfc7046031ccc0b5 3fe20b470c6767e7bfc633a8bf3fee9f',
  '3fe1f7047dc01f7dbfc563dc29f565bb 3fe1e2ef3b3ee1dfbfc494f863b037ca 3fe1cf06ada36398bfc3c6fb65160ac7 3fe1bb4a4046540ebfc2f9e32d55c34e',
  '3fe1a7b9611b19bcbfc22dadc2b1aabf 3fe19453808bda4bbfc16259317ea230 3fe181181180a9e7bfc097e38ce17c11 3fe16e068941d23bbfbf9c95dc0fb8bf',
  '3fe15b1e5f74bdc8bfbe0b1ae8ea3d3a 3fe1485f0e0a8a1fbfbc7b528b6b579d 3fe135c811359e80bfbaed391ab2eb45 3fe12358e75c730ebfb960caf99bcba4',
  '3fe111111110e212bfb7d60496cbc247 3fe0fef010ffe27bbfb64ce26c1b0524 3fe0ecf56be648dabfb4c560fe618ce8 3fe0db20a8902fefbfb33f7cde28c840',
  '3fe0c9714fbbf1a4bfb1bb32a5ec5767 3fe0b7e6ec24fe5abfb0387efbbcc4a6 3fe0a6810a681e3abfad6ebd1f224645 3fe0953f3901f778bfaa6f9c37a742a9',
  '3fe0842108426a0dbfa77394c9e8fd24 3fe073260a483935bfa47aa07362ea75 3fe0624dd2f26f2dbfa184b8e4e82535 3fe05197f7d7f0bebf9d23afc4d3f731',
  '3fe0410410417bc2bf9743ee8649b454 3fe03091b51fd99cbf916a21e236104e 3fe0204081026480bf872c7ba2547e55 3fe01010100f7d9fbf7720d9bf98115b',
  '3fe00000000000000000000000000000',
]);
/** T[j], D[j] pairs (see the module comment). */
const EXP_TABLE=hexTable([
  '3ff00000000000000000000000000000 3ff0163da9fb33353d13a4bc88ab6f0b 3ff02c9a3e7780603d25448c4f3a3faa 3ff04315e86e7f843d20cea8d139df85',
  '3ff059b0d31585743d04ca556a1b2fa8 3ff0706b29ddf6dd3d2173b2871f2217 3ff0874518759bc83cd87a10f84f53b7 3ff09e3ecac6f3833d0801b99f4f5b18',
  '3ff0b5586cf9890f3d1106d9ba253401 3ff0cc922b7247f73d06269675ff4e35 3ff0e3ec32d3d1a23cb62d2d983e6844 3ff0fb66affed31a3d24935522e05558',
  '3ff11301d0125b503d1bdebf5fb67959 3ff12abdc06c31cb3d25245852cc8960 3ff1429aaea92ddf3d1df748a567f8da 3ff15a98c8a58e513cf846f8d141b1d0',
  '3ff172b83c7d517a3d224349c9dfc205 3ff18af9388c8de93d1ee14f25e66832 3ff1a35beb6fcb753d03dd2c819e0908 3ff1bbe084045cd33d192b6b9f4c306a',
  '3ff1d4873168b9aa3d136c3949dfc34e 3ff1ed5022fcd91c3d1db25aa6565c95 3ff2063b88628cd63d03118ae698d206 3ff21f49917ddc963cf7c551db68456f',
  '3ff2387a6e7562383d1045c6a6d3eecb 3ff251ce4fb2a63f3d00db2bd14acf32 3ff26b4565e27cdd3cf77bf4b6a48214 3ff284dfe1f563803d177f3dc394bd27',
  '3ff29e9df51fdee13cfb5d8e0885ab1b 3ff2b87fd0dad98f3d2390730108bc38 3ff2d285a6e4030b3d03a1fee8c9225c 3ff2ecafa93e2f563ce5b2c9eff60911',
  '3ff306fe0a31b7153cfbd9046b69ea24 3ff32170fc4cd8313d000e3e54fb7d75 3ff33c08b26416ff3d06fc3180aac683 3ff356c55f929ff03d1e07c0017dfc4a',
  '3ff371a7373aa9ca3d18cb357ddac301 3ff38cae6d05d8653d13ba556658c94d 3ff3a7db34e59ff63d212ee4dbdbae86 3ff3c32dc313a8e43d1345c8212d2278',
  '3ff3dea64c1234223cff31b9fb32e2e4 3ff3fa4504ac801b3d17378cb7144a8a 3ff4160a21f72e293d21d4e28014ce07 3ff431f5d950a8963d1f7ec78b0a541a',
  '3ff44e086061892d3cbbf96ee8afb9fb 3ff46a41ed1d00573d10283b91b051a3 3ff486a2b5c13cd03ce637bd8150db7d 3ff4a32af0d7d3de3d0cd9f521d33a36',
  '3ff4bfdad5362a273cf04715f70da237 3ff4dcb299fddd0d3d0b942d586961a7 3ff4f9b2769d2ca63d17d36cccde36a5 3ff516daa2cf66413d1a6a7e10f26745',
  '3ff5342b569d4f813d1e59e8ae6a99de 3ff551a4ca5d920e3d1ab0010b956f3f 3ff56f4736b527da3d0bb5c29f573dd8 3ff58d12d497c7fd3cf3e81d7478cc39',
  '3ff5ab07dd4854293d07a560f05eeddb 3ff5c9268a5946b73cadfa723ae1bf17 3ff5e76f15ad21483d0d2407ce0f6433 3ff605e1b976dc083d171eb321c101b5',
  '3ff6247eb03a55843d172ffea320da87 3ff6434634ccc31f3d19d919a952ca95 3ff66238825522243d12b620c0998aac 3ff68155d44ca9733cd0a350f225390e',
  '3ff6a09e667f3bcc3d126e8d1ea7de88 3ff6c012750bdabe3d1e1e012931967d 3ff6dfb23c651a2e3d1e8b028d2e51bb 3ff6ff7df95194833d1a098f71bcc9b0',
  '3ff71f75e8ec5f733d1b984227e443e3 3ff73f9a48a581733d17807bd5e512c0 3ff75feb564267c83d17a16a40378bdb 3ff780694fde5d3f3d07f77c42eaf147',
  '3ff7a11473eb01863d1a5b034b27b244 3ff7c1ed0130c1323d0e308095c8fab2 3ff7e2f336cf4e623cdfa03bd08bcda3 3ff80427543e1a113d15df63c009a845',
  '3ff82589994cce123d10964d359847c9 3ff8471a4623c7ac3d18857d98c4418d 3ff868d99b4492ec3d0e78c3e7b184a0 3ff88ac7d98a66993d080f72957b0484',
  '3ff8ace5422aa0db3d056f6cd720fba3 3ff8cf3216b5448b3d1bd0cf46f2f2b2 3ff8f1ae991577363cf42bc69235780f 3ff9145b0b91ffc53d0f715c3d56cd59',
  '3ff93737b0cdc5e43d1bf4d1acf902db 3ff95a44cbc8520e3d1a991ae1b50822 3ff97d829fde4e4f3d0f9bcff58b04aa 3ff9a0f170ca07b93d14f656fe0ffb05',
  '3ff9c49182a3f0903ce984806660caa6 3ff9e86319e323233ce582eb35cac3f3 3ffa0c667b5de5643d13c8ba7b0b1398 3ffa309bec4a2d333d038e88295250ef',
  '3ffa5503b23e255c3d0e84e556f025f4 3ffa799e1330b3583d083bde4707301a 3ffa9e6b5579fdbf3cfd72d3f1e40a93 3ffac36bbfd3f3793d14cacf4c4b05e2',
  '3ffae89f995ad3ad3d0445b6038d7018 3ffb0e07298db6653d0ed34583749cd0 3ffb33a2b84f15fa3d1a2c7497c16670 3ffb59728de559393d0e0244cd9df3b7',
  '3ffb7f76f2fb5e463d189f65d4b96070 3ffba5b030a106493d0b9006b1da3a39 3ffbcc1e904bc1d23cee4bb29d39c3a3 3ffbf2c25bd71e083d0b4338a23cfc57',
  '3ffc199bdd85529c3cec08f260a0042a 3ffc40ab5fffd07a3d0647d6355e9b74 3ffc67f12e57d14b3cfe1e92a1c04f0d 3ffc8f6d9406e7b53cdc920234dbf34d',
  '3ffcb720dcef90693ce0e49a8304ef1f 3ffcdf0b555dc3f93d139e87e388d84e 3ffd072d4a07897b3d0c0ae7070a6c51 3ffd2f87080d89f13d0b7531d7fbf731',
  '3ffd5818dcfba4873cedc682d68358e2 3ffd80e316c983973d1256cea656ebcd 3ffda9e603db32853d05e51917091778 3ffdd321f301b4603cfd2ec7bfc90fd9',
  '3ffdfc97337b9b5e3d11d72cedf8d91c 3ffe264614f5a1283d0ed88162f63e73 3ffe502ee78b3ff63cede1319abb2ae2 3ffe7a51fbc74c833cfc86cfb6cd46e4',
  '3ffea4afa2a490d93d0926f89159b0a1 3ffecf482d8e67f03d0a89ed8a4d4206 3ffefa1bee615a273d063124664aaf80 3fff252b376bba973cfd19790d732ab4',
  '3fff50765b6e45403d0309e68da0499f 3fff7bfdad9cbe133d091ff9e4e92cf9 3fffa7c1819e90d83cf0fa4931906b80 3fffd3c22b8f71f13ccb71923d729650',
]);
/** inv[j], hi[j], lo[j] triples (see the module comment). */
const LOG_TABLE=hexTable([
  '3ff000000000000000000000000000000000000000000000 3fefc07f000000003f7fe02b000000003e1ac419e43f0dda 3fef81f8000000003f8fc0b100000000be23c0fe070c179f',
  '3fef4466000000003f97b90f00000000be3e0a8ed755c02f 3fef07c2000000003f9f8299000000003e0cf0670099f1a3 3feecc08000000003fa39e8300000000be41804f1815c244',
  '3fee9132000000003fa77453000000003e4d8cb9231189c5 3fee573b000000003fab42da00000000be3773457c1ebb72 3fee1e1e000000003faf0a3300000000be3ff74e2ccf4146',
  '3fede5d7000000003fb1653600000000bdf5c84ae979dea4 3fedae60000000003fb341dc00000000be5a79098bdb544a 3fed77b6000000003fb51b0a000000003e3f061c61692f7a',
  '3fed41d4000000003fb6f0d400000000be5d46a50d1906c4 3fed0cb6000000003fb8c34200000000be239cbaba14cd62 3fecd857000000003fba9269000000003e3a4adde564f46d',
  '3feca4b3000000003fbc5e5500000000be50290e2e1a8a7a 3fec71c7000000003fbe2708000000003e5b8abcd97a7ab7 3fec3f8f000000003fbfec91000000003e5076faaeca8b94',
  '3fec0e07000000003fc0d77f00000000be6ccbdc69665a24 3febdd2c000000003fc1b72900000000be62b424f6f5c1b2 3febacf9000000003fc29553000000003e6607fd51d3017c',
  '3feb7d6c000000003fc371fd000000003e6007a42e0ef3df 3feb4e82000000003fc44d2a000000003e3996fe04cfa0c4 3feb2036000000003fc526e7000000003e43a1b5a0a2e63d',
  '3feaf287000000003fc5ff2f000000003e5853cab1e438a4 3feac570000000003fc6d610000000003e69c67497235528 3fea98ef000000003fc7ab8b00000000be56f791d6f20a52',
  '3fea6d02000000003fc87f9f00000000be62b7cd059bf998 3fea41a4000000003fc9525b000000003e4cf456f476415b 3fea16d4000000003fca23bc00000000bdcd4a98e6c8eefa',
  '3fe9ec8f000000003fcaf3c7000000003e5f406219ec6157 3fe9c2d1000000003fcbc28800000000be1e93868cb00b40 3fe9999a000000003fcc8ff600000000be5c32b0ef29f269',
  '3fe970e5000000003fcd5c21000000003e60d3eee5e6e443 3fe948b1000000003fce2707000000003e678abcb9ba7aa2 3fe920fb000000003fcef0af000000003e60f716d7a48746',
  '3fe8f9c2000000003fcfb916000000003e56af219d46a30b 3fe8d302000000003fd04024000000003e7b2d34bb56b68f 3fe8acb9000000003fd0a325000000003e44e721dfbee7fa',
  '3fe886e6000000003fd1058c00000000be6728da8f33b032 3fe86186000000003fd1675d00000000be545459d1fc6323 3fe83c97000000003fd1c89a000000003e35a674bc6f457a',
  '3fe81818000000003fd22942000000003e6de7bcc2d1214d 3fe7f406000000003fd2895a000000003e47bd0d47bd6926 3fe7d05f000000003fd2e8e3000000003e7ab84788a70ba1',
  '3fe7ad22000000003fd347de00000000be7359e0a9aa6ea6 3fe78a4d000000003fd3a64b00000000be24b5b3cdc6edd8 3fe767dd000000003fd40430000000003e6d4354086e85f7',
  '3fe745d1000000003fd4618d000000003e20e30f13e8af2f 3fe72428000000003fd4be6100000000be4511072e494b13 3fe702e0000000003fd51aaf00000000be7e348174bd8c5b',
  '3fe6e1f7000000003fd57678000000003e70d1574add28d3 3fe6c16c000000003fd5d1be00000000be04fec2b5ee4b93 3fe6a13d000000003fd62c82000000003e7bae720753dba9',
  '3fe68168000000003fd686c8000000003e77a6c533b110b5 3fe661ec000000003fd6e09000000000be62ea2da539f1bf 3fe642c8000000003fd739d900000000be42885bf2c630bd',
  '3fe623fa000000003fd792a700000000be7208ad3040f74d 3fe60581000000003fd7eaf9000000003e74e0ac89f92ea8 3fe5e75c000000003fd842d1000000003e443d18d2927070',
  '3fe5c988000000003fd89a34000000003e3b050b6ad69f0d 3fe5ac05000000003fd8f12000000000be6e64cd1630ef47 3fe58ed2000000003fd9479500000000be74f7ba18d16c8c',
  '3fe571ed000000003fd99d96000000003e6a8bf0c3f5d585 3fe5555500000000bfd2696100000000be5134d992783696 3fe5390900000000bfd21445000000003e7bbc5229784364',
  '3fe51d0800000000bfd1bf9a000000003e77296522c89570 3fe5015000000000bfd16b5d000000003e7d14c12b299048 3fe4e5e100000000bfd11790000000003e7b760771887184',
  '3fe4cab900000000bfd0c42f000000003e624f50ab07466e 3fe4afd700000000bfd0713a000000003e7decaa928322d9 3fe4953a00000000bfd01eaf000000003e74764e6ae23044',
  '3fe47ae100000000bfcf991b000000003e64d313e5a09b79 3fe460cc00000000bfcef5af00000000be61373f8077bb84 3fe446f800000000bfce530c00000000be6ff9c2748484a3',
  '3fe42d6600000000bfcdb13d000000003e5f95bbd0655f6f 3fe4141400000000bfcd103700000000be6c99578ed6061e 3fe3fb0100000000bfcc6ffa00000000be577806732e3237',
  '3fe3e22d00000000bfcbd089000000003e47c42a2bf10fed 3fe3c99600000000bfcb31db000000003e66290dc716311b 3fe3b13b00000000bfca93ed000000003e60dd4997243510',
  '3fe3991c00000000bfc9f6c3000000003e48f76adfeca7cd 3fe3813800000000bfc95a5a00000000be673dc04fc8a158 3fe3698e00000000bfc8beb000000000be5d9c7f39955aae',
  '3fe3521d00000000bfc823c2000000003e6eab971091232d 3fe33ae400000000bfc7898b00000000be52a223679ef009 3fe323e300000000bfc6f011000000003e6922a64158e0c6',
  '3fe30d1900000000bfc6574f000000003e625cfb3193a69e 3fe2f68500000000bfc5bf4200000000be55aa1d50fdc4dc 3fe2e02600000000bfc527e8000000003e6ad7935301700f',
  '3fe2c9fb00000000bfc4913b00000000be6cccec47f79263 3fe2b40500000000bfc3fb48000000003e51336e105b0885 3fe29e4100000000bfc365fc000000003e6bfa9c4b741671',
  '3fe288b000000000bfc2d161000000003e6cde5fc18a4cdd 3fe2735100000000bfc23d7300000000be4a49be40a47bad 3fe25e2200000000bfc1aa2800000000be6b88fb7238dab1',
  '3fe2492500000000bfc11792000000003e6f760921086a1d 3fe2345600000000bfc0859500000000be69678bc3621ce2 3fe21fb800000000bfbfe89800000000be4cedde72caa542',
  '3fe20b4700000000bfbec739000000003e467af78e5a2c07 3fe1f70400000000bfbda72000000000be58e10b8893e565 3fe1e2ef00000000bfbc8855000000003e5390ee9645ca3c',
  '3fe1cf0700000000bfbb6acd00000000be46d6a834f00afe 3fe1bb4a00000000bfba4e73000000003e57d3929695b9c2 3fe1a7b900000000bfb93359000000003e415362cba90d0b',
  '3fe1945400000000bfb8198500000000be5bd0326a07078d 3fe1811800000000bfb700d200000000be25d580c1e8d9ef 3fe16e0700000000bfb5e96100000000be3d977a96fd4b35',
  '3fe15b1e00000000bfb4d30c000000003e416fc839d147d2 3fe1485f00000000bfb3bdf5000000003e441708f82856a0 3fe135c800000000bfb2aa04000000003e56ee3a36dd15e9',
  '3fe1235900000000bfb1973d00000000be5051951794557e 3fe1111100000000bfb08598000000003e5298719e5dd716 3fe0fef000000000bfaeea30000000003e3ffca44227ca4e',
  '3fe0ecf500000000bfaccb6700000000be1bbb144f0c5eb6 3fe0db2100000000bfaaaefd00000000be387d7b098d4926 3fe0c97100000000bfa894a1000000003e4ad818d332cbe8',
  '3fe0b7e700000000bfa67c9700000000be44b52e7bd04186 3fe0a68100000000bfa466ae000000003e4af4871e9cdd7a 3fe0953f00000000bfa252ec00000000be43e3431b66b143',
  '3fe0842100000000bfa0415d000000003e4d862efee3fa36 3fe0732600000000bf9c63d000000000be3b052a8a631fbb 3fe0624e00000000bf98493000000000be24645dcf45db83',
  '3fe0519800000000bf9432ab00000000be22cc06204e64b7 3fe0410400000000bf90205200000000be3624d591d27c39 3fe0309200000000bf88246e000000003e271decb9779881',
  '3fe0204100000000bf80105400000000be2d61f9984b78c6 3fe0101000000000bf7007f500000000be165620cd5f950e 3fe000000000000000000000000000000000000000000000',
]);

// compand's configuration-time __sincos_stret, hypot and atan2 (libsystem_m Libm-3312.1), restated instruction by instruction with
// the constants read from the host library in ./darwin-libm-data.ts (see ../../NOTICE-COMPAND). They share fma above.
const bits=(value:number):bigint=>{view.setFloat64(0,value);return view.getBigUint64(0);};
const fromBits=(value:bigint):number=>{view.setBigUint64(0,BigInt.asUintN(64,value));return view.getFloat64(0);};
const decode=(chunks:readonly string[]):Float64Array=>{const text=chunks.join(''),out=new Float64Array(text.length/16);for(let i=0;i<out.length;i++)out[i]=fromBits(BigInt(`0x${text.slice(16*i,16*i+16)}`));return out;};
const SINCOS=decode(sincosData),ATAN=decode(atan2Data);
/** ___sincos_stret for |x| below its Payne-Hanek bound: round-to-nearest quadrant of x*2/pi, three-part Cody-Waite
 * reduction to hi + lo, and the odd/even kernels with sign flips on the bit pattern. Returns [sin, cos]. */
export function darwinSinCos(x:number):readonly [number,number] {
  const t=SINCOS;
  if(x===0)return [x,1];
  const magnitude=Math.abs(x);
  if(!(magnitude<t[18]!))throw new RangeError('darwinSinCos arguments beyond the Cody-Waite range are not implemented');
  let hi:number,lo:number,quadrant:number;
  if(magnitude<=t[17]!){hi=x;lo=0;quadrant=0;}
  else{
    // frintn/fcvtns: round half to even.
    const scaled=x*t[13]!;let n=Math.round(scaled);if(n-scaled===0.5&&n%2!==0)n-=1;
    quadrant=n;const a=x-n*t[14]!,b=n*t[15]!;hi=a-b;lo=((a-hi)-b)-n*t[16]!;
  }
  const sinKernel=()=>{const v=hi+lo,z=v*v;let q=fma(z,t[0]!,t[1]!);q=fma(z,q,t[2]!);q=fma(z,q,t[3]!);q=fma(z,q,t[4]!);q=fma(z,q,t[5]!);return fma(v,z*q,lo)+hi;};
  const cosKernel=()=>{const z=fma(hi,hi,2*(hi*lo));let q=fma(z,t[6]!,t[7]!);q=fma(z,q,t[8]!);q=fma(z,q,t[9]!);q=fma(z,q,t[10]!);q=fma(z,q,t[11]!);q=fma(z,q,t[12]!);return fma(z,q,1);};
  const flip=(value:number,negate:boolean)=>negate?-value:value;
  if((quadrant&1)===0){const negate=(quadrant&2)!==0;return [flip(sinKernel(),negate),flip(cosKernel(),negate)];}
  // Odd quadrants: sin = +-cos(r) with sign (n ^ n>>1) bit 0 inverted, cos = +-sin(r) with sign (n ^ n>>1) bit 0.
  const sign=((quadrant^(quadrant>>1))&1)!==0;
  return [flip(cosKernel(),!sign),flip(sinKernel(),sign)];
}
const hypotScaleUp=fromBits(0x6ff0000000000000n),hypotScaleDown=fromBits(0x0ff0000000000000n);
/** _hypot: sqrt(fma(min, min, max*max)), min dropped when the exponents differ by more than 27, scaled outside [0x21b, 0x5fe). */
export function darwinHypot(a:number,b:number):number {
  const x=Math.abs(a),y=Math.abs(b);let large=Math.max(x,y);
  if(Number.isNaN(large))large=Number.isNaN(x)?y:x;
  const top=Number(bits(large)>>52n)&0x7ff;
  if(top===0x7ff)return large+large;
  let small=Math.min(x,y);
  if(small===0)return large;
  if(Number.isNaN(small))return small+small;
  if(top-(Number(bits(small)>>52n)&0x7ff)>0x1b)small=0;
  let unscale=1;
  if(top>=0x5fe){large*=hypotScaleDown;small*=hypotScaleDown;unscale=hypotScaleUp;}
  else if(top<0x21b){large*=hypotScaleUp;small*=hypotScaleUp;unscale=hypotScaleDown;}
  return Math.sqrt(fma(small,small,large*large))*unscale;
}
const exponent=(value:number)=>Number(bits(value)>>52n)&0x7ff;
/** _atan2(y, x): quadrant offsets carried as (high, low) pairs through fused multiply-adds, argument halving steps by
 * atan(1/2), atan(1/4), atan(1/8), then a quotient with a fused remainder and a short rational kernel. */
export function darwinAtan2(y:number,x:number):number {
  const t=ATAN;
  if(Number.isNaN(x)||Number.isNaN(y))return y+x;
  const positive=BigInt.asIntN(64,bits(y))>-1n;
  const ay=Math.abs(y);let sign=positive?1:-1,high=positive?0:-0,low:number,ax:number;
  if(bits(x)>>63n===0n){low=high;ax=x;}
  else{low=fma(sign,t[0]!,high);high=fma(sign,t[1]!,high);sign=-sign;ax=Math.abs(x);}
  // low carries the large offset (d0), high its correction (d2), as in the routine's register use.
  if(ax===ay){
    if(ay!==0){low=fma(sign,t[13]!,low);high=fma(sign,t[14]!,high);}
    return high+low;
  }
  let big:number,small:number;
  if(ax>ay){big=ax;small=ay;}
  else{low=fma(sign,t[2]!,low);high=fma(sign,t[3]!,high);sign=-sign;big=ay;small=ax;}
  let carry=0,reduce=true;
  const top=exponent(big);
  if(!(top>0x1ff&&top<=0x5fe)){
    let scale:number|null;
    if(top<=0x1ff)scale=fromBits(0x4ff0000000000000n);
    else if(exponent(small)<0x5fb){scale=null;reduce=false;}
    else scale=fromBits(0x2ff0000000000000n);
    if(scale!==null){big*=scale;small*=scale;}
  }
  if(reduce)for(const [step,offset]of [[0.5,4],[0.25,6],[0.125,8]] as const){
    if(small<big*step)continue;
    const next=fma(small,step,big),error=fma(small,step,big-next);
    small=fma(big,-step,small);carry=step===0.5?error+0:carry+error;
    low=fma(sign,t[offset]!,low);high=fma(sign,t[offset+1]!,high);big=next;
  }
  const gap=exponent(big)-exponent(small);
  if(gap>30||gap<0){
    if(!(gap>>>0<0x3d)&&low!==0)return high+low;
    const q=sign*small/big*2**128,adjusted=fma(fma(q,-(2**-64),q),2**-128,high);
    return (q!==0?adjusted:high)+low;
  }
  const numerator=sign*small,q=numerator/big,q2=q*q;
  let rest=fma(-q,big,numerator);rest=fma(-carry,q,rest);rest/=big;
  let a=q2*t[10]!;const one=a+1;a=(a+(1-one))+t[11]!;
  const head=q*one,tail=fma(q,a,fma(q,one,-head)),correction=fma(rest,one,tail);
  const lane0=fma(q2+t[16]!,q2,t[18]!)*q2,lane1=fma(q2+t[17]!,q2,t[19]!)*q2;
  const kernel=q*t[12]!*lane1*lane0;
  const sum=low+head,lead=head+(low-sum);
  return sum+(lead+((high+kernel)+correction));
}
