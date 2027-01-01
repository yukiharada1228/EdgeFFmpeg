// Bit-exact restatements of the macOS arm64 libsystem_m.dylib (Libm-3312.1) exp, exp2, log, __sincos_stret, atan2 and hypot
// entry points that the pinned darwin-arm64 reference ffmpeg calls from af_compand.c and af_alimiter.c. Each function follows
// the host routine instruction by instruction (fmadd/fmsub/fnmsub as single-rounding fused operations, integer adds on
// binary64 bit patterns); the constants are in ./darwin-libm-data.ts. V8's Math.exp/Math.log (fdlibm) differ from these
// routines in roughly 10% / 0.5% of double inputs, so native bytes need this port. See ../../NOTICE-COMPAND.
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {atan2Data,exp2Data,expData,logData,sincosData} from './darwin-libm-data.js';
const view=new DataView(new ArrayBuffer(8));
const bits=(value:number):bigint=>{view.setFloat64(0,value);return view.getBigUint64(0);};
const fromBits=(value:bigint):number=>{view.setBigUint64(0,BigInt.asUintN(64,value));return view.getFloat64(0);};
const decode=(chunks:readonly string[]):Float64Array=>{const text=chunks.join(''),out=new Float64Array(text.length/16);for(let i=0;i<out.length;i++)out[i]=fromBits(BigInt(`0x${text.slice(16*i,16*i+16)}`));return out;};
const EXP=decode(expData),EXP2=decode(exp2Data),LOG=decode(logData),SINCOS=decode(sincosData),ATAN=decode(atan2Data);
/** High half of a Veltkamp split (2^27 + 1): exact for |value| below 2^995. */
const SPLIT=134217729;
/** a*b + c with one rounding. Error-free transforms give the exact sum as h + d; when h cannot be a rounding boundary
 * of h + d the result is h, otherwise (and outside the ranges where the transforms are exact) the exact BigInt FMA decides. */
export function fma(a:number,b:number,c:number):number {
  const p=a*b,aa=Math.abs(a),ab=Math.abs(b),ac=Math.abs(c),ap=Math.abs(p);
  if(aa<1e300&&ab<1e300&&ac<1e300&&ap<1e300&&(aa===0||aa>1e-290)&&(ab===0||ab>1e-290)&&(ap===0||ap>1e-270)&&(ac===0||ac>1e-270)){
    let t=SPLIT*a;const ah=t-(t-a),al=a-ah;t=SPLIT*b;const bh=t-(t-b),bl=b-bh;
    const e=((ah*bh-p)+ah*bl+al*bh)+al*bl;
    const s=p+c,bb=s-p,t2=(p-(s-bb))+(c-bb);
    const r=t2+e,rb=r-t2,r2=(t2-(r-rb))+(e-rb);
    const h=s+r,hb=h-s,l=(s-(h-hb))+(r-hb),d=l+r2;
    if(h!==0&&Number.isFinite(h)&&(d===0||h+2*d===h&&h-2*d===h))return h;
  }
  // Non-finite operands: an infinite or NaN factor makes the product itself non-finite (IEEE a*b+c agrees); finite factors
  // with an infinite or NaN addend give the addend.
  if(!Number.isFinite(a)||!Number.isFinite(b))return a*b+c;
  if(!Number.isFinite(c))return c;
  return fusedMultiplyAdd(a,b,c,53);
}
const expThreshold=0x40862e42fefa39f0n,expUnderflow=0xc0874a0000000000n-(1n<<64n),minNormal=fromBits(0x0010000000000000n),maxFinite=fromBits(0x7fefffffffffffffn);
/** Shared 2^(k/128) reconstruction of exp and exp2: the main path adds k>>7 to the exponent field, the subnormal path
 * rounds (1 + scaled) and rescales by 2^-1022. */
function reconstruct(table:Float64Array,offset:number,k:number,p:number):number {
  const index=offset+2*(((k%128)+128)%128),scale=table[index]!,n=Math.floor(k/128),biased=n+0x3fe;
  if(biased>=0)return fromBits(bits(fma(p,scale,scale))+(BigInt(n)<<52n));
  const y=fromBits(bits(scale)+(BigInt(biased)<<52n)),h=y+1,w=fma(y,p,y-(h-1));
  return ((h+w)-1)*minNormal;
}
function overflowOrUnderflow(x:number,x0:bigint):number {
  if(!(x<0))return x*maxFinite;
  const tiny=(1n<<52n)+x0>=(1n<<64n)?0:minNormal;return tiny*tiny;
}
/** _exp: x*128/ln2 split into floor k and fraction f with a fused low-order correction, a degree-3 product kernel and the 128-entry table. */
export function darwinExp(x:number):number {
  const x0=bits(x);
  if(x0>=expThreshold&&BigInt.asIntN(64,x0)>=expUnderflow)return overflowOrUnderflow(x,x0);
  const t=EXP,z=x*t[0]!,k=Math.floor(z),f=z-k,error=fma(-x,t[0]!,z),low=fma(x,t[1]!,-error);
  const index=7+2*(((k%128)+128)%128),g=f+(t[index+1]!+low);
  const p=g*t[6]!*fma(g,f+t[2]!,t[4]!)*fma(g,f+t[3]!,t[5]!);
  return reconstruct(t,7,k,p);
}
/** _exp2: fcvtzs(x*128) (toward zero, minus one for negative x), the same kernel shape and table layout as exp. */
export function darwinExp2(x:number):number {
  const x0=bits(x),negative=x0>>63n!==0n,magnitude=x0&0x7fffffffffffffffn;
  if(magnitude>=(negative?0x4091000000000000n:0x4090000000000000n)||Number.isNaN(x))return overflowOrUnderflow(x,x0);
  const scaled=x*128,k=(Math.abs(scaled)>=2**63?Math.sign(scaled)*2**63:Math.trunc(scaled))-(negative?1:0),f=x-k/128;
  const t=EXP2,index=5+2*(((k%128)+128)%128),g=f+t[index+1]!;
  const p=g*t[4]!*fma(g,f+t[0]!,t[2]!)*fma(g,f+t[1]!,t[3]!);
  return reconstruct(t,5,k,p);
}
const logOffset=0xc018100000000000n,logMask=0xfffffffff8000000n,ln2High=fromBits(0x3fe62e42f0000000n),ln2Low=fromBits(0x3e5df473de6af279n);
/** _log: k from the biased exponent (rounded at mantissa 0x7f00...), m in [1,2), r = m*c - 1 fused, a product kernel, and
 * for k = 0 an exact split of c*m - 1 into a 26-bit head and the remainder. */
export function darwinLog(x:number):number {
  let x0=bits(x);
  if(BigInt.asUintN(64,x0-(1n<<52n))>=0x7fe0000000000000n){
    if(Number.isNaN(x))return x;
    if(x===0)return -Infinity;
    if(x<0)return NaN;
    if(x===Infinity)return x;
    x0=BigInt.asUintN(64,bits(fromBits(x0|0x3ff0000000000000n)-1)-0x3fe0000000000000n);
  }
  const k=Number(BigInt.asIntN(64,x0+logOffset)>>52n),mantissa=x0&0xfffffffffffffn,entry=6+3*Number((mantissa+(1n<<44n))>>45n),m=fromBits(mantissa|0x3ff0000000000000n);
  const t=LOG,c=t[entry]!,high=t[entry+1]!,low=t[entry+2]!,r=fma(m,c,-1);
  const p=r*r*fma(r,t[1]!,t[0]!)*fma(r,r+t[3]!,t[2]!)*fma(r,r+t[5]!,t[4]!);
  if(k!==0)return fma(k,ln2High,high)+(r+(fma(k,ln2Low,low)+p));
  const product=c*m,shifted=product-1,error=fma(c,m,-product),head=fromBits(bits(shifted)&logMask);
  return (head+high)+(((error+(shifted-head))+low)+p);
}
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
