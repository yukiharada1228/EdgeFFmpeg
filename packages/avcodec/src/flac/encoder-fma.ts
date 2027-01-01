// SPDX-License-Identifier: LGPL-2.1-or-later; see ../../NOTICE-FLAC-ENCODER.
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
/** Double fma(a,b,c) with one nearest-even rounding: the AArch64 fmadd/fmsub/fmla the reference compiler emits
 * for the contracted LPC expressions. Error-free transformations (Veltkamp/Dekker product, Knuth two-sum) give the
 * exact value as r + z with z far below one ulp of r; when z might move the rounding of r, or operands leave the
 * safe exponent range, the exact BigInt fusedMultiplyAdd decides. */
const SPLIT=134217729,LARGE=2**900,SMALL=2**-900,OPERAND=2**500;
const bits=new Float64Array(1),words=new Uint32Array(bits.buffer),high=new Uint8Array(new Uint16Array([1]).buffer)[0]===1?1:0;
export function fma(a:number,b:number,c:number):number{
 const p=a*b,ap=Math.abs(p),ac=Math.abs(c),aa=Math.abs(a),ab=Math.abs(b);
 if(!(aa<OPERAND)||!(ab<OPERAND)||(a!==0&&aa*OPERAND<1)||(b!==0&&ab*OPERAND<1))return fusedMultiplyAdd(a,b,c,53);
 if(!(ap<LARGE)||!(ac<LARGE)||(p!==0&&ap<SMALL)||(c!==0&&ac<SMALL))return fusedMultiplyAdd(a,b,c,53);
 // p+e = a*b exactly.
 let t=SPLIT*a;const ah=t-(t-a),al=a-ah;t=SPLIT*b;const bh=t-(t-b),bl=b-bh;
 const e=((ah*bh-p)+ah*bl+al*bh)+al*bl;
 if(e===0)return p+c;
 // s+f = p+c exactly; u+v = f+e exactly; r+w = s+u exactly; result = round(r+w+v).
 const s=p+c,sb=s-p,f=(p-(s-sb))+(c-sb);
 const u=f+e,ub=u-f,v=(f-(u-ub))+(e-ub);
 const r=s+u,rb=r-s,w=(s-(r-rb))+(u-rb);
 if(v===0)return r;
 if(r===0||Math.abs(r)<SMALL)return fusedMultiplyAdd(a,b,c,53);
 const z=w+v;
 bits[0]=r;const exponent=(words[high]!>>>20)&2047,pow2=(words[high]!&0xfffff)===0&&words[1-high]===0;
 const ulp=2**(exponent-1075),away=(z>0)===(r>0),limit=away||!pow2?ulp/2:ulp/4;
 // z carries its own rounding error (below 2^-52 |z|); stay clear of the rounding boundary by a wide margin.
 if(Math.abs(z)<limit*(1-2**-40))return r;
 return fusedMultiplyAdd(a,b,c,53);
}
