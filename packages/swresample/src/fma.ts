/** Exact finite IEEE binary multiply/add followed by one nearest-even rounding.
 * Used to reproduce an explicitly selected scalar compiler contraction profile.
 */
export function fusedMultiplyAdd(a:number,b:number,c:number,precision:24|53):number{
  if(!Number.isFinite(a)||!Number.isFinite(b)||!Number.isFinite(c))throw new RangeError('Finite FMA operands required');
  const view=new DataView(new ArrayBuffer(8));
  const parts=(value:number)=>{view.setFloat64(0,value,false);const bits=view.getBigUint64(0,false),field=Number((bits>>52n)&2047n);return {negative:(bits>>63n)!==0n,mantissa:(bits&((1n<<52n)-1n))|(field?1n<<52n:0n),exponent:field?field-1075:-1074};};
  const x=parts(a),y=parts(b),z=parts(c),negativeProduct=x.negative!==y.negative,product=x.mantissa*y.mantissa;
  if(product===0n){if(z.mantissa===0n)return negativeProduct&&z.negative?-0:0;return precision===24?Math.fround(c):c;}
  const productExponent=x.exponent+y.exponent,exponent=z.mantissa===0n?productExponent:Math.min(productExponent,z.exponent);
  const sum=(negativeProduct?-product:product)<<BigInt(productExponent-exponent);
  const combined=sum+(z.mantissa===0n?0n:(z.negative?-z.mantissa:z.mantissa)<<BigInt(z.exponent-exponent));
  // A zero addend has no significand, so its nominal exponent is immaterial.
  if(combined===0n)return 0;
  const negative=combined<0n,magnitude=negative?-combined:combined,top=exponent+magnitude.toString(2).length-1,minimum=precision===24?-126:-1022,maximum=precision===24?127:1023;
  const step=Math.max(top-(precision-1),minimum-(precision-1)),shift=step-exponent;
  let rounded:bigint;
  if(shift>0){const distance=BigInt(shift),lower=magnitude>>distance,remainder=magnitude-(lower<<distance),half=1n<<(distance-1n);rounded=lower+(remainder>half||(remainder===half&&(lower&1n)!==0n)?1n:0n);}
  else rounded=magnitude<<BigInt(-shift);
  if(rounded===0n)return negative?-0:0;
  const value=step+rounded.toString(2).length-1>maximum?Infinity:Number(rounded)*2**step;
  return negative?-value:value;
}
const fmaView=new DataView(new ArrayBuffer(8)),SPLIT=134217729,FAST_HIGH=2**900,FAST_LOW=2**-900,SPLIT_LIMIT=2**995;
/** Round-to-odd companion of an exact two-term sum: s with its discarded error folded into the last significand bit. */
function roundToOdd(s:number,error:number):number{
  if(error===0)return s;
  fmaView.setFloat64(0,s);let high=fmaView.getUint32(0),low=fmaView.getUint32(4);
  if((low&1)!==0)return s;
  // The bracketing neighbour toward the discarded error has the odd significand.
  if((error>0)===(s>0)){low=(low+1)>>>0;if(low===0)high=(high+1)>>>0;}
  else{if(low===0)high=(high-1)>>>0;low=(low-1)>>>0;}
  fmaView.setUint32(0,high);fmaView.setUint32(4,low);return fmaView.getFloat64(0);
}
/** binary64 fused multiply-add (one rounding), as the arm64 fmadd instruction. Boldo-Melquiond emulation (exact product,
 * TwoSum, round-to-odd) inside its proved exponent range; other finite operands take the exact BigInt path. */
export function fma64(a:number,b:number,c:number):number{
  const p=a*b;
  if(!Number.isFinite(a)||!Number.isFinite(b)||!Number.isFinite(c))return p+c;
  if(p===0&&(a===0||b===0))return p+c;
  const ap=Math.abs(p),ac=Math.abs(c);
  if(!(ap>=FAST_LOW&&ap<=FAST_HIGH&&(c===0||(ac>=FAST_LOW&&ac<=FAST_HIGH))&&Math.abs(a)<SPLIT_LIMIT&&Math.abs(b)<SPLIT_LIMIT))return fusedMultiplyAdd(a,b,c,53);
  let t=SPLIT*a;const ah=t-(t-a),al=a-ah;t=SPLIT*b;const bh=t-(t-b),bl=b-bh;
  const pe=((ah*bh-p)+ah*bl+al*bh)+al*bl;
  const th=c+p,tb=th-c,tl=(c-(th-tb))+(p-tb);
  const s=tl+pe,sb=s-tl,error=(tl-(s-sb))+(pe-sb);
  return th+roundToOdd(s,error);
}
/** binary32 fused multiply-add of float32 operands (one rounding), as the arm64 fmadd/fmla instructions: the product is exact
 * in binary64, the sum is rounded to odd at 53 bits and then to nearest at 24 bits, which cannot double-round. */
export function fma32(a:number,b:number,c:number):number{
  const p=a*b;
  if(!Number.isFinite(p)||!Number.isFinite(c))return Math.fround(p+c);
  const s=p+c;
  if(!Number.isFinite(s))return Math.fround(s);
  const sb=s-p,error=(p-(s-sb))+(c-sb);
  return Math.fround(roundToOdd(s,error));
}
