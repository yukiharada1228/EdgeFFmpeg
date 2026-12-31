// SPDX-License-Identifier: LGPL-2.1-or-later
// Arithmetic support for the af_biquads.c port (src/audio/biquads.ts). See ../../NOTICE-BIQUADS.
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
const scratch=new Float64Array(1),words=new Uint32Array(scratch.buffer),little=new Uint8Array(new Uint16Array([1]).buffer)[0]===1,LOW=little?0:1,HIGH=little?1:0;
/** Moves a nonzero finite double one ulp away from zero (away=true) or towards zero. */
function step(value:number,away:boolean):number{
 scratch[0]=value;
 if(away){if(words[LOW]===0xffffffff){words[LOW]=0;words[HIGH]=words[HIGH]!+1;}else words[LOW]=words[LOW]!+1;}
 else if(words[LOW]===0){words[LOW]=0xffffffff;words[HIGH]=words[HIGH]!-1;}else words[LOW]=words[LOW]!-1;
 return scratch[0]!;
}
/** True when the double is exactly halfway between two adjacent float32 values. */
function floatMidpoint(value:number):boolean{
 const magnitude=Math.abs(value);
 if(magnitude<2**-126){const scaled=magnitude*2**150;return Number.isInteger(scaled)&&scaled%2===1;}
 scratch[0]=value;return (words[LOW]!&0x1fffffff)===0x10000000;
}
/**
 * fmaf(a, b, c) for float32 operands with one float32 rounding, as the arm64 reference's fmadd sN does.
 * The float product is exact in binary64; s = p + c is exact up to the 2Sum error e. Rounding s to float32 differs
 * from rounding p + c only when s sits exactly on a float32 midpoint and e is nonzero; then the true sum lies on e's side.
 */
export function fusedMultiplyAddFloat(a:number,b:number,c:number):number{
 const p=a*b,s=p+c,v=s-p,e=(p-(s-v))+(c-v);
 if(e===0||e!==e||!floatMidpoint(s))return Math.fround(s);
 return Math.fround(step(s,(e>0)===(s>0)));
}
const SPLIT=134217729,SAFE_HIGH=2**900,SAFE_LOW=2**-900;
/**
 * fma(a, b, c) in binary64 with one rounding, as the arm64 reference's fmadd dN does. Dekker's exact product followed by
 * the Boldo-Melquiond correctly rounded sum of three (2Sum, 2Sum, round-to-odd, round-to-nearest); operands outside
 * [2^-900, 2^900] use the exact BigInt fusedMultiplyAdd, and non-finite operands follow IEEE propagation.
 */
export function fusedMultiplyAddDouble(a:number,b:number,c:number):number{
 const p=a*b;
 if(a===0||b===0||c===0)return p+c;
 const ap=Math.abs(p),ac=Math.abs(c);
 if(!(ap<SAFE_HIGH&&ap>SAFE_LOW&&ac<SAFE_HIGH&&ac>SAFE_LOW&&Math.abs(a)<SAFE_HIGH&&Math.abs(b)<SAFE_HIGH)){
  if(!Number.isFinite(a)||!Number.isFinite(b)||!Number.isFinite(c))return p+c;
  return fusedMultiplyAdd(a,b,c,53);
 }
 let t=SPLIT*a;const ah=t-(t-a),al=a-ah;t=SPLIT*b;const bh=t-(t-b),bl=b-bh;
 const pl=((ah*bh-p)+ah*bl+al*bh)+al*bl;
 // (uh, ul) = 2Sum(pl, c); (th, tl) = 2Sum(p, uh); v = RO(tl + ul); result = RN(th + v).
 const uh=pl+c,u1=uh-pl,ul=(pl-(uh-u1))+(c-u1);
 const th=p+uh,t1=th-p,tl=(p-(th-t1))+(uh-t1);
 let v=tl+ul;const v1=v-tl,ve=(tl-(v-v1))+(ul-v1);
 if(ve!==0&&v!==0){scratch[0]=v;if((words[LOW]!&1)===0)v=step(v,(ve>0)===(v>0));}
 return th+v;
}
// Double-double arithmetic for the reference values of the libm functions config_filter() calls.
type DD=readonly [number,number];
const twoSum=(a:number,b:number):DD=>{const s=a+b,v=s-a;return [s,(a-(s-v))+(b-v)];};
const twoProd=(a:number,b:number):DD=>{const p=a*b;let t=SPLIT*a;const ah=t-(t-a),al=a-ah;t=SPLIT*b;const bh=t-(t-b),bl=b-bh;return [p,((ah*bh-p)+ah*bl+al*bh)+al*bl];};
const add=(x:DD,y:DD):DD=>{const [s,e]=twoSum(x[0],y[0]),[t,f]=twoSum(x[1],y[1]);const [u,g]=twoSum(s,e+t);return twoSum(u,g+f);};
const mul=(x:DD,y:DD):DD=>{const [p,e]=twoProd(x[0],y[0]);return twoSum(p,e+(x[0]*y[1]+x[1]*y[0]));};
const div=(x:DD,y:DD):DD=>{const q1=x[0]/y[0],r1=add(x,mul(y,[-q1,0])),q2=r1[0]/y[0],r2=add(r1,mul(y,[-q2,0])),q3=r2[0]/y[0];return add(twoSum(q1,q2),[q3,0]);};
const neg=(x:DD):DD=>[-x[0],-x[1]];
/** Triple-double pi/2 and ln 2 (400-bit values rounded term by term). */
const PIO2=[1.5707963267948966,6.123233995736766e-17,-1.4973849048591698e-33] as const,LN2=[0.6931471805599453,2.3190468138462996e-17,5.707708438416212e-34] as const;
/** x - k*C for an integer k and a triple-double constant, exact to about 2^-150 relative to C. */
function reduce(x:DD,k:number,constant:readonly [number,number,number]):DD{
 let r=add(x,neg(twoProd(k,constant[0])));r=add(r,neg(twoProd(k,constant[1])));return add(r,[-k*constant[2],0]);
}
/** Taylor series sum_{n>=start, step 2 or 1} sign * r^n / n! in double-double until the term is negligible. */
function series(r:DD,start:number,stride:1|2,alternate:boolean):DD{
 const r2=stride===2?mul(r,r):r;let term:DD=[1,0];for(let n=1;n<=start;n++)term=div(mul(term,r),[n,0]);
 let sum=term,sign=1,n=start;
 for(let i=0;i<60;i++){
  term=mul(term,r2);for(let j=0;j<stride;j++){n++;term=div(term,[n,0]);}
  if(alternate)sign=-sign;sum=add(sum,sign<0?neg(term):term);
  if(Math.abs(term[0])<Math.abs(sum[0])*2**-120)break;
 }
 return sum;
}
function sinCos(x:number):{readonly sin:DD;readonly cos:DD}{
 if(!(Math.abs(x)<1e6))throw new RangeError('libm reference argument out of range');
 const k=Math.round(x/PIO2[0]),r=reduce([x,0],k,PIO2),s=series(r,1,2,true),c=series(r,0,2,true),q=((k%4)+4)%4;
 return q===0?{sin:s,cos:c}:q===1?{sin:c,cos:neg(s)}:q===2?{sin:neg(s),cos:neg(c)}:{sin:neg(c),cos:s};
}
/** e^x for a double-double argument: x = k ln2 + r, |r| <= ln2/2, Taylor series in r, then scaled by 2^k. */
function expScaled(x:DD):{readonly m:DD;readonly k:number}{
 const k=Math.round(x[0]/LN2[0]);if(Math.abs(k)>1060)throw new RangeError('libm reference result out of range');
 return {m:series(reduce(x,k,LN2),0,1,false),k};
}
const scaled=(x:DD,k:number):DD=>[x[0]*2**k,x[1]*2**k];
const expDD=(x:DD):DD=>{const {m,k}=expScaled(x);return scaled(m,k);};
export type LibmFunction='sin'|'cos'|'tan'|'exp'|'exp2'|'sinh';
/** Reference value of a libm function at a double argument, as a double-double accurate far below one ulp. */
export function libmReference(name:LibmFunction,x:number):DD{
 if(!Number.isFinite(x))throw new RangeError('libm reference argument must be finite');
 switch(name){
  case 'sin':return sinCos(x).sin;
  case 'cos':return sinCos(x).cos;
  case 'tan':{const v=sinCos(x);return div(v.sin,v.cos);}
  case 'exp':return expDD([x,0]);
  case 'exp2':{const k=Math.round(x),f=x-k,r=add(twoProd(f,LN2[0]),[f*LN2[1],0]);if(Math.abs(k)>1000)throw new RangeError('libm reference result out of range');const e=expDD(r),scale=2**k;return [e[0]*scale,e[1]*scale];}
  case 'sinh':{
   if(Math.abs(x)<1)return series([x,0],1,2,false);
   // sinh x = 2^(k-1) (m - m^-1 2^-2k) for e^x = m 2^k, kept scaled so no intermediate overflows.
   const {m,k}=expScaled([x,0]),inverse=div([1,0],m);return scaled(add(m,neg(scaled(inverse,-2*k))),k-1);
  }
 }
}
/** Binade spacing of a nonzero finite double (frexp(c) = m * 2^e, m in [0.5, 1): 2^(e-53)), the unit Apple's error bound is measured in. */
function ulp(value:number):number{
 let e=Math.floor(Math.log2(Math.abs(value)));
 if(2**e>Math.abs(value))e--;else if(2**(e+1)<=Math.abs(value))e++;
 return 2**Math.max(e-52,-1074);
}
/**
 * Maximum error of the pinned darwin-arm64 libm (libsystem_m) per function, in ulps, with margin over the probe in
 * docs/contributing/biquads.md (20 million random arguments per function and domain against MPFR).
 * Every double within this distance of the exact value is a possible native result.
 */
export const libmErrorBound:Readonly<Record<LibmFunction,number>>=Object.freeze({sin:0.95,cos:0.95,tan:3.5,exp:0.75,exp2:0.75,sinh:0.75});
/**
 * Doubles the native libm may return for name(x). Arguments with an exactly representable result (sin/tan/sinh of 0,
 * cos/exp of 0, exp2 of an integer) return that value alone; for every other finite double argument the result is
 * transcendental or irrational, so the candidates are the doubles within libmErrorBound ulps of the reference value.
 * Results outside the normal range throw.
 */
export function libmCandidates(name:LibmFunction,x:number):readonly number[]{return libmOutcomes(name,x).candidates;}
/** libmCandidates plus the candidate nearest the exact value (the correctly rounded result). */
export function libmOutcomes(name:LibmFunction,x:number):{readonly nearest:number;readonly candidates:readonly number[]}{
 if(x===0){const value=name==='cos'||name==='exp'||name==='exp2'?1:x;return {nearest:value,candidates:[value]};}
 if(name==='exp2'&&Number.isInteger(x)){if(x<-1022||x>1023)throw new RangeError('libm result out of range');return {nearest:2**x,candidates:[2**x]};}
 const [hi,lo]=libmReference(name,x);
 if(!Number.isFinite(hi)||Math.abs(hi)<2**-1021||Math.abs(hi)>2**1022)throw new RangeError('libm result out of range');
 const bound=libmErrorBound[name],within=(c:number)=>Math.abs((c-hi)-lo)<bound*ulp(c),result:number[]=[];
 for(let c=hi;within(c);c=step(c,false))result.unshift(c);
 for(let c=step(hi,true);within(c);c=step(c,true))result.push(c);
 if(!result.length)result.push(hi);
 return {nearest:hi,candidates:result.sort((p,q)=>p-q)};
}
export interface LibmCalls {sin(x:number):number;cos(x:number):number;tan(x:number):number;exp(x:number):number;exp2(x:number):number;sinh(x:number):number}
/**
 * Runs `compute` once for every combination of native libm results it can observe: each call returns one of its
 * candidates, and later calls may depend on earlier choices. Returns every result (at most `limit` runs).
 */
export function everyLibmOutcome<R>(compute:(libm:LibmCalls)=>R,limit=4096):R[]{
 const results:R[]=[],choices:number[]=[];
 for(let run=0;run<limit;run++){
  const counts:number[]=[],seen=new Map<string,number>();let call=0;
  // A repeated call with the same argument returns the same value, as the deterministic native libm does.
  const pick=(name:LibmFunction)=>(x:number)=>{const key=`${name}:${x}`,known=seen.get(key);if(known!==undefined)return known;const candidates=libmCandidates(name,x),index=call++;counts[index]=candidates.length;if(index>=choices.length)choices.push(0);const value=candidates[choices[index]!]!;seen.set(key,value);return value;};
  results.push(compute({sin:pick('sin'),cos:pick('cos'),tan:pick('tan'),exp:pick('exp'),exp2:pick('exp2'),sinh:pick('sinh')}));
  choices.length=call;
  let at=choices.length-1;
  while(at>=0&&choices[at]!+1>=counts[at]!){choices.pop();at--;}
  if(at<0)return results;
  choices[at]=choices[at]!+1;
 }
 throw new RangeError('Too many libm outcomes');
}
