// exp2f() and __sincosf_stret() (clang's fused cosf/sinf pair) of the pinned darwin-arm64 Native reference host
// (libsystem_m, macOS 26.5 arm64), which the Opus CELT decoder calls (celt_denormalize, process_anticollapse,
// celt_exp_rotation). Neither is correctly rounded (exp2f differs from RN(2^x) for about two million binary32 arguments,
// sincosf likewise), so V8's Math functions cannot stand in for them. It contains no FFmpeg code; see ../../NOTICE-OPUS.
//
// Provenance: the operation sequences, the polynomial coefficients and the split constants were read from that host's
// libsystem_m. The exp2f table is not copied: T[j] = RN(2^(j/128)) in binary64, computed below with exact integer
// arithmetic, and compared with the host's table. tools/libm-probe/darwin-opus.c compared both functions with the host
// over every binary32 argument (exp2f) and every argument with 2^-12 <= |x| < 120 (sincosf).
import {fma64} from '@edge-ffmpeg/swresample';

const view=new DataView(new ArrayBuffer(8));
const fromBits=(high:number,low:number):number=>{view.setUint32(0,high);view.setUint32(4,low);return view.getFloat64(0);};
const fromHex=(hex:string):number=>fromBits(Number.parseInt(hex.slice(0,8),16),Number.parseInt(hex.slice(8),16));

let exp2Table:Float64Array|null=null;
/** RN(2^(j/128)) for j < 128, as binary64: the nearest m/2^52 with m^128 compared against 2^(j + 52*128) exactly. */
function exp2TableValues():Float64Array{
 if(exp2Table)return exp2Table;
 const table=new Float64Array(128);
 for(let j=0;j<128;j++){
  const target=1n<<BigInt(j+52*128);
  let m=BigInt(Math.round(2**(j/128)*2**52))-2n;
  while((m+1n)**128n<=target)m++;
  // m = floor(2^(j/128) * 2^52); round up when (m + 1/2)^128 <= target.
  if((2n*m+1n)**128n<=target<<128n)m++;
  table[j]=Number(m)/2**52;
 }
 exp2Table=table;
 return table;
}
const EXP2_SHIFT=fromHex('42c8000000000000'),EXP2_C2=fromHex('3fcebfbdff30d656'),EXP2_C1=fromHex('3fe62e4453e10dae');
const FLT_MAX=fromHex('47efffffe0000000');
/**
 * libsystem_m exp2f: |x| >= 256 (and NaN) returns x*FLT_MAX for a positive or NaN x and +0 otherwise; below, x is split
 * with the 1.5*2^45 shifter into k/128 and an exact remainder r, and the result is RN(s + s*((c2*r + c1)*r)) with
 * s = 2^(k>>7) * T[k&127] and the c2*r + c1 and final steps fused.
 */
export function darwinExp2f(x:number):number{
 view.setFloat32(0,x);
 const bits=view.getUint32(0);
 if(((bits>>>23)&0xff)>=0x87){
  if(Number.isNaN(x)||x>=0)return Math.fround(x*FLT_MAX);
  return 0;
 }
 const shifted=x+EXP2_SHIFT,n=shifted-EXP2_SHIFT,r=x-n;
 // The low bits of the shifted value hold k = 128*n in two's complement.
 const k=Math.round(n*128),j=k&127,e=(k-j)/128;
 const scale=exp2TableValues()[j]!*2**e;
 const p=fma64(EXP2_C2,r,EXP2_C1)*r;
 return Math.fround(fma64(p,scale,scale));
}

const TWO_OVER_PI=fromHex('3fe45f306dc9c883');
const SC=['c02c3d3ee4f8713f','c020bc0396540c13','c02ef09ab49e3a5b','c02d6f5ade6c8c37','3f24bc899499342c','3f4d9c364e9721d5','40444921a30f0d80','401d78212789bc11','406e97264e36bd93','4062c6b9c7f88fa0'].map(fromHex) as [number,number,number,number,number,number,number,number,number,number];
const roundHalfEven=(value:number):number=>{const low=Math.floor(value),fraction=value-low;return fraction<0.5?low:fraction>0.5?low+1:low%2===0?low:low+1;};
/**
 * libsystem_m __sincosf_stret for 2^-12 <= |x| < 120, the arguments celt_exp_rotation passes (pi/4 * gain^2 with
 * 1/11 <= gain < 1): f = x*2/pi - q with q = rint(x*2/pi), both results from the same factored polynomials in f^2, then
 * the quadrant of q. Returns [sin, cos].
 */
export function darwinSincosf(x:number):[number,number]{
 const magnitude=Math.abs(x);
 if(!(magnitude>=2**-12&&magnitude<120))throw new RangeError('darwinSincosf is modelled for 2^-12 <= |x| < 120 only');
 const d2=x*TWO_OVER_PI,q=roundHalfEven(d2),f=d2-q,f2=f*f;
 const v50=fma64(f2,f2+SC[0],SC[6]),v51=fma64(f2,f2+SC[1],SC[7]);
 const v60=fma64(f2,f2+SC[2],SC[8]),v61=fma64(f2,f2+SC[3],SC[9]);
 let odd=Math.fround(f*SC[4]*v50*v60),even=Math.fround(SC[5]*v51*v61);
 if(q&2){odd=-odd;even=-even;}
 return q&1?[even,-odd]:[odd,even];
}
