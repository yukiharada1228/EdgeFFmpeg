import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
/** Arithmetic the pinned arm64 reference build emits for libavfilter audio kernels: clang contracts `a*b+c` into one
 * fmadd/fmsub (one rounding), which plain JavaScript cannot express. */
const view=new DataView(new ArrayBuffer(8));
const SPLIT=134217729;// 2^27 + 1 (Veltkamp)
/** Inside this magnitude band every intermediate of the error-free emulation below is exact (no overflow, no underflow). */
const LOW=2**-900,HIGH=2**900;
/** Round-to-odd of x + y (Boldo & Melquiond): the rounded sum when exact, otherwise the neighbour whose last significand bit is 1. */
function sumToOdd(x:number,y:number):number{
  const s=x+y,v=s-x,r=(x-(s-v))+(y-v);
  if(r===0)return s;
  view.setFloat64(0,s);
  if((view.getUint32(4)&1)===1)return s;
  // The exact sum lies strictly between s and its neighbour toward r; that neighbour has an odd significand.
  const bits=view.getBigUint64(0);
  view.setBigUint64(0,(s>0)===(r>0)?bits+1n:bits-1n);
  return view.getFloat64(0);
}
/** Binary64 fused multiply-add: a*b+c with a single round-to-nearest-even, as AArch64 fmadd computes it.
 * Finite operands in the normal range use the Boldo-Melquiond emulation (ExactMult, TwoSum, round-to-odd), which is
 * proven correctly rounded without underflow or overflow; every other finite case takes the exact BigInt path.
 * Non-finite operands follow IEEE (the product and sum are then exact up to their special values).
 */
export function fma(a:number,b:number,c:number):number{
  if(!Number.isFinite(a)||!Number.isFinite(b)||!Number.isFinite(c))return a*b+c;
  const p=a*b;
  if(a===0||b===0||c===0&&p===0)return p+c;
  const ap=Math.abs(p),ac=Math.abs(c),aa=Math.abs(a),ab=Math.abs(b);
  if(ap<LOW||ap>HIGH||aa<LOW||aa>HIGH||ab<LOW||ab>HIGH||c!==0&&(ac<LOW||ac>HIGH))return fusedMultiplyAdd(a,b,c,53);
  // ExactMult: p + e === a * b exactly.
  let t=SPLIT*a;const ah=t-(t-a),al=a-ah;t=SPLIT*b;const bh=t-(t-b),bl=b-bh;
  const e=((ah*bh-p)+ah*bl+al*bh)+al*bl;
  // TwoSum(c, p): h + l === c + p exactly.
  const h=c+p,v=h-c,l=(c-(h-v))+(p-v);
  return h+sumToOdd(l,e);
}
/** fmsub d = c - a*b. */
export const fms=(a:number,b:number,c:number):number=>fma(-a,b,c);
/** Binary32 fused multiply-add (fmadd sN): one rounding to float32. */
export function fmaf(a:number,b:number,c:number):number{
  if(!Number.isFinite(a)||!Number.isFinite(b)||!Number.isFinite(c))return Math.fround(a*b+c);
  // float32 operands: the product is exact in binary64, and the binary64 sum of it with a float32 rounds correctly to float32 only
  // when it is exact, so take the exact path.
  return fusedMultiplyAdd(a,b,c,24);
}
