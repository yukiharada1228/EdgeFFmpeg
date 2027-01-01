// SPDX-License-Identifier: LGPL-2.1-or-later
// cbrt() of the pinned darwin-arm64 reference host's libsystem_m over the integers avf_showwaves.c passes it (|sample| in
// 0 .. 32768 and INT16_MAX). The host's cbrt is not correctly rounded: it returns the double just above the correctly rounded
// cube root at 2829 of these integers and the double just below it at 51. Both lists were derived from
// tools/libm-probe/darwin-showwaves.c, which records the host's result for every argument; tests/unit/showwaves.test.ts checks
// the reconstruction against tests/fixtures/darwin-libm/showwaves.json. See docs/contributing/showwaves.md.

/** Base-36 gaps between successive integers whose host cbrt is one ulp above the correctly rounded value. */
const ABOVE=
 '89,m,a,1q,i,6,6,2,14,a,2,4,c,2,6,16,k,12,a,8,g,14,t,17,1c,10,g,k,p,3,4,d,3,g,1,4,3,5,3,4,m,i,p,8,3,e,b,f,2,4,2,1,4,b,2,'+
 '6,6,z,5,3,5,2,6,8,j,7,q,v,1e,6,a,6,21,8,e,g,2,e,r,g,v,a,s,b,5,2,a,8,f,5,x,1c,16,7,2,c,b,g,9,g,t,3,7,m,3,7,f,1,i,5,1,9,'+
 '5,3,d,8,1,9,7,1,8,7,1,6,o,f,1,1,8,f,q,6,3,g,p,1,5,3,e,d,3,7,a,e,3,5,5,1,w,3,1,15,4,1,1,a,2,2,3,h,7,5,3,i,12,8,v,1,14,n,'+
 '1,f,1,f,3,t,8,7,j,c,5,9,2,2,9,6,1,2,d,h,c,4,1,1,m,7,g,1,2,c,j,d,c,6,e,e,h,1,4,s,2,4,9,j,s,4,d,3,f,1,1,g,f,1,d,3,d,2,2,'+
 'e,2,3,a,i,e,3,1,d,f,2,s,7,c,2,y,c,1,i,d,z,s,k,g,1,e,g,1a,1d,5,9,2,f,2,g,c,3,1,c,7,p,1,1,4,2,8,3,1,5,9,4,b,1,6,9,k,d,6,'+
 '7,5,d,1,7,p,1,2,9,4,3,1,c,h,2,d,8,7,1,2,d,j,2,c,h,2,b,2,3,1,b,2,g,h,1,2,16,2,4,a,j,r,9,1l,m,1,8,2,6,n,2,6,d,c,1,x,5,g,'+
 'e,1,l,8,1,2,3,1,p,1i,18,5,1,1i,2,1,1q,12,x,g,b,4,25,1e,1,i,5,6,1,j,b,2,2,h,6,2,1,2,1,7,1k,v,k,5,4,2,3,1,m,16,1i,7,1i,3,'+
 'b,z,2j,1,3k,i,e,4,k,3,1,p,9,9,r,q,9,w,f,n,j,4,1r,1,1,t,l,d,2,1,k,12,1p,1,t,8,u,14,o,6,q,8,p,t,1n,5,a,n,5,q,2,r,2,3,y,w,'+
 '1,1q,x,3,n,c,n,x,t,1u,4,1,v,z,n,d,1h,6,v,2,o,1a,k,e,l,2,m,c,2,m,3,4,p,q,4,6,1,a,1g,3,1,1,n,1,2,1,3,3,p,v,4,1,1,3,p,q,3,'+
 '8,w,1,n,1,4,z,5,f,4,d,j,4,2r,t,2,4,p,2,6,5,k,1,o,8,2,m,1,1,13,4,m,6,1,2,s,1,3,6,e,i,i,6,1r,3,3,j,6,3,x,3,n,3,2,n,1,3,2,'+
 '6,6,1c,1,3,f,p,1,1,1,3,f,v,b,s,2,v,k,2,3,d,3,s,g,2,3,d,m,5,1,3,1,d,3,7,1,w,p,4,4,2,z,7,b,9,3,4,10,c,6,u,9,3,1,4,e,1,1,'+
 'h,k,a,3,j,5,w,k,9,3,u,4,6,e,6,2,w,1,1,c,8,5,7,4,r,2,6,h,1,4,v,5,1,f,1,3,9,z,c,2,7,d,r,3,e,c,a,1,15,8,17,3,j,1,3,1e,3,4,'+
 '6,v,e,d,1,5,18,j,z,i,5,6,3,4,3,1d,b,7,t,4,d,2,5,4,u,7,m,w,s,2,3,13,2,f,1,5,6,11,m,7,5,1,w,b,5,1a,k,16,2,g,4,2,3,3,u,6,'+
 '8,r,z,d,3,1o,3,1,9,4,k,q,2,1,6,5,1d,6,2,1,1,1j,3,2,6,6,s,4,3,1g,7,l,7,1h,8,4,19,5,1,8,4,1f,1,1,3,1k,1,2,5,1x,2,18,b,3,'+
 '6,7,1f,9,4,5,u,6,1r,8,c,6,q,9,4,3,2,1,a,3,7,r,1,b,6,c,19,3,a,i,v,3,3,7,3,1,10,6,g,2,1,6,b,18,2,4,7,2,12,c,2,1p,1,3,7,4,'+
 '3,15,q,z,8,5,e,1,14,1,5,7,9,4,12,1,a,18,7,b,1,h,x,8,1,5,i,1a,2,2,8,14,6,6,4,3,16,c,1,1,4,2,b,18,d,11,3,1,2,7,6,5,16,b,'+
 '3,c,7,z,3,5,4,2,3,c,3,w,6,1,8,5,3,a,w,3,3,3,8,3,10,4,d,8,13,5,a,3,5,1o,3,1c,8,8,1,2,8,13,4,b,8,1,z,b,3,4,h,w,9,2,5,3,9,'+
 '7,w,i,18,2,2,2,4,d,1f,1,4,1i,6,4,4,1f,a,3,9,y,c,6,b,12,f,3,9,16,1,4,8,1,4,1,15,1,1,5,6,1,5,16,3,7,4,2,d,1,v,2,1,1,3,1,'+
 '3,8,c,3,v,k,2,5,14,j,1,1,16,4,e,1f,2,5,a,1f,2,5,4,6,1,2,1,4,u,3,8,5,g,o,c,3,1,3,2,a,7,y,7,b,19,g,6,c,3,z,2,3,5,1,f,1,x,'+
 '3,9,f,5,6,12,7,5,1,10,4,7,1,3,3,2,m,n,i,l,u,o,2,10,4,5,3,6,3,15,5,9,1c,c,2,3,3,2,b,14,g,7,3,m,g,1,5,1,8,2,6,2,4,v,9,8,'+
 '5,15,3,5,i,13,1,1,2,3,7,2,7,2,11,9,1,b,3,7,n,3,6,4,b,1,1a,5,1,3,5,2,1,2,5,4,19,2,7,2,2,k,o,6,5,1,3,5,5,8,q,a,f,2,1,6,2,'+
 'z,6,2,2,8,7,3,4,3,1,2,n,4,1,9,3,6,b,16,r,7,e,a,6,5,8,5,8,t,1,1,5,4,4,5,5,2,r,o,1,5,y,2,2,8,6,2,1f,d,h,17,6,h,v,3,3,4,a,'+
 '3,1,l,11,b,3,1,u,c,4,2,b,c,15,5,6,1,3,1,h,b,7,2,5,1,d,5,2,2,1j,8,1,3,6,4,2,j,7,2,3,3,b,1,1,1,1,3,5,13,a,o,m,2,t,17,c,7,'+
 '3,5,5,8,g,5,4,2,1,3,6,4,5,1,4,19,9,9,5,1,m,8,4,2,5,2,2,17,2,4,c,3,a,6,2,8,3,8,1,3,8,4,3,2,4,3,4,1d,18,l,1,2,1,b,1i,b,a,'+
 '4,g,2,8,7,2,2,5,2,d,12,2,f,i,5,2,1,7,d,4,2,7,2,3,13,j,a,9,1,e,c,s,1q,t,2,i,6,3,5,4,7,17,e,b,3,9,9,a,1,6,5,2,1q,a,o,a,8,'+
 '3,d,1k,3,c,3,6,q,1,1,6,1,5,2,e,4,z,5,8,9,5,1,3,1,a,1,2,5,5,2,2,i,6,1,3,19,5,n,2,m,4,4,1,9,h,1k,b,t,9,2,3,7,2,1,1,1g,9,'+
 '7,o,5,8,3,e,b,a,s,e,7,6,3,v,4,i,5,3,b,1b,6,5,1,1a,3,1h,1,c,1,1,c,p,4,6,1,8,6,i,1k,1,2,v,e,1,3,3,1,1c,l,3,4,b,9,1,8,2,b,'+
 '8,2,2,5,1c,1,c,6,2,1,a,c,6,e,5,6,1k,3,4,4,14,4,8,4,6,1n,1,4,5,x,1,d,2,4,7,3,6,16,6,6,2,4,2,1,k,f,7,7,1,1,1,c,11,c,f,1,'+
 'i,2,3,d,5,2,6,7,1e,b,2,9,5,1,4,3,1,a,3,7,7,4,5,f,18,i,1,4,h,7,3,8,6,5,4,1t,3,3,3,3,f,5,6,6,2,4,6,1,c,19,a,1,1,2,4,2,l,'+
 'b,1,2,1,7,c,1,7,1g,5,n,8,f,1,3,i,6,1p,1,2,q,1,4,1,3,b,1,7,c,11,9,g,a,1,f,c,4,4,2,d,2,1f,c,a,c,5,8,1,3,3,2,a,6,1r,2,1,4,'+
 'e,a,8,2,1,1,5,3,h,1e,o,g,4,6,3,2,1,3,1,a,1z,d,1,b,l,6,2,2,1,5,5,1,1t,i,9,7,3,2,7,4,5,1,6,17,2,1,6,5,8,j,4,1,1,2,5,2,2,'+
 '9,2,4,4,8,1g,2,9,10,3,5,3,1,3,9,h,17,5,3,o,4,3,2,6,8,6,1,2,1,8,1,7,24,4,2,3,5,7,1,9,5,1u,u,3,2,5,2,3,1,4,27,e,7,8,a,2,'+
 '7,2,4,k,d,13,g,9,9,4,6,2,b,6,g,5,1q,h,1,2,8,1,a,3,3,h,1f,4,j,7,1,1,5,3,1,2,3,3,5,2,6,1,4,1,7,2,1v,4,1,1,b,9,2,2,6,7,2h,'+
 '4,4,1,2,5,2,9,4,5,i,5,20,2,2,2,h,2,1,1,9,g,2,4,1k,n,f,k,1,7,2b,2,4,4,1,5,3,1,2,5,5,4,7,1y,h,f,1,5,25,3,i,5,c,1,4,2,1,3,'+
 '2,4,4,8,1,2,6,5,1u,6,2,3,7,7,1,1,1,1,1,1,3,a,28,b,5,4,4,1,7,3,3,j,21,1,4,5,3,1,d,1,4,1,3,4,2,4,1,1,6,27,3,4,1,9,a,4,c,'+
 'b,1k,d,1,b,a,5,1,d,1,2,3,2,5,5,1s,5,2,f,6,3,2,5,2,4,2,3,3,6,2,3,1,9,1,16,3,b,m,1,2,3,4,j,5,5,h,13,5,1,i,5,4,3,3,6,1,4,'+
 '7,g,2,1t,h,3,2,a,2,2,4,6,8,4,20,d,3,3,2,4,2,1,a,1,2,6,4,3,c,1x,7,4,2,1,3,2,6,3,1,9,4,d,a,1i,3,5,g,7,3,d,a,e,1r,2,f,d,1,'+
 '8,2,1,2,c,1z,2,d,3,7,3,7,4,2,5,1,5,h,1m,g,3,5,b,5,h,1y,2,3,4,8,c,7,2,1,6,e,4,8,1q,8,3,2,3,4,2,4,2,2,1,2,2,6,h,1t,7,a,1,'+
 '5,3,a,1,3,a,1,4,6,j,19,d,7,a,1,1,1,4,b,2,2,3,1,21,3,d,f,3,1,5,1,3,2,5,27,g,k,5,a,1t,j,e,1,3,9,d,5,2,28,8,5,6,8,8,2j,6,'+
 '3,9,7,d,2,1,6,1,6,8,1p,2,4,l,3,4,g,2,8,1,8,d,19,q,8,8,1,1,1,1,r,21,6,2,8,b,c,1,5,g,5,1e,d,4,1,2,6,2,4,9,3,2m,2,c,9,1,3,'+
 'd,2,6,6,1n,3,b,c,2,1,5,n,28,e,7,1,1,1,4,5,4,5,5,5,1,4,1x,1,2,c,b,6,4,4,8,1,26,u,f,2,m,1,6,1b,4,3,1,1,7,1,2,1,1,7,7,a,c,'+
 '2b,b,3,1,g,7,2,2,6,3,i,1d,b,3,5,4,7,6,5,k,24,d,1,1,9,2,3,2,1,1,h,21,5,a,3,1,9,5,3,4,1,a,3,7,d,1c,7,3,3,a,d,2,7,8,5,3,2,'+
 '3,2,1o,1,a,3,5,8,2,2,1,2,4,6,8,7,3,a,3,6,6,14,c,1,2,2,4,4,1,5,3,2,1,4,2,1,h,c,2,2,7,5,14,1,9,e,1,1,1,4,8,d,7,3,2d,8,b,'+
 'e,1,a,c,a,1l,3,2,a,a,1,a,5,1,1,1,4,1,2g,1,6,4,2,4,4,5,2,3,k,1u,1,1,d,4,5,3,2,m,c,5,8,x,a,z,2,3,1,6,a,2f,4,4,2,2,6,1,h,'+
 '9,j,1g,1,7,2,8,c,d,3,5,j,1p,2,6,9,7,1,1,4,b,6,1,4,b,3,1b,c,2,i,f,8,1,4,1,3,4,6,9,1,1f,4,3,7,6,5,6,1,7,b,a,9,3,1j,1,l,2,'+
 '4,2,1,1,2,3,3,5,2,1,2,2,2,1,2,b,1,1l,r,1,k,1,1,4,8,2,1,k,7,1,1e,5,6,2,9,6,1,2,9,6,8,5,3,1s,2,2,3,3,2,k,3,1,1,c,2,2,e,1,'+
 '5,1,1a,8,4,6,3,8,9,1,g,4,1,6,7,1,4,11,i,9,3,5,1,3,3,4,3,6,4,7,4,9,3,b,1,x,1,6,d,6,4,3,1,7,2,2,4,c,6,3,4,1,5,3,8,1k,2,5,'+
 '5,6,1,3,3,2,8,2,2,3,1,1,3,3,2,1,3,1y,b,1,1,2,1,c,5,1,3,1,1,3,g,1,7,1,1r,b,3,3,9,3,1,5,a,4,3,4,4,2,e,1e,g,2,6,1,4,1,6,1,'+
 '7,5,6,4,1,e,3,1e,1,1,2,6,1,1,5,h,4,1,5,2,6,2,1,5,6,1l,8,5,e,5,4,3,y,g,12,1,9,9,5,1,5,1,4,1,1,u,2,a,a,z,6,6,5,1,5,1,5,1,'+
 '4,4,i,1,1,2,a,z,14,2,1,8,1,3,1,3,2,2,7,1,1,1,9,2,3,1,1,b,5,6,3,3,z,7,5,e,9,5,7,4,7,2,6';
/** Base-36 gaps between successive integers whose host cbrt is one ulp below the correctly rounded value. */
const BELOW='10t,3l,1td,no,ub,w6,ar,3k,v,3l,1aj,55,cm,5e,e5,ju,76,1o,73,8y,lk,1p,93,jd,20,lc,ow,3k,sn,2ks,az,hs,dy,3m,7m,vs,75,wa,1ai,ab,75,43,hb,7q,6t,7,ow,3l,l6,3q,3g';
const decode=(text:string)=>{const values:number[]=[];let at=0;for(const gap of text.split(','))values.push(at+=parseInt(gap,36));return values;};
const bits=new DataView(new ArrayBuffer(8));
const step=(value:number,ulps:number)=>{bits.setFloat64(0,value);bits.setBigUint64(0,bits.getBigUint64(0)+BigInt(ulps));return bits.getFloat64(0);};
/** Sign of ((y + next(y)) / 2)^3 - x for a positive normal double y below 2^52 and an integer x, computed exactly. */
function midpointCube(y:number,x:number):number {
 bits.setFloat64(0,y);const word=bits.getBigUint64(0),exponent=Number(word>>52n)-1075,mantissa=(word&0xfffffffffffffn)|0x10000000000000n;
 // y = mantissa * 2^exponent, the midpoint is (2 mantissa + 1) * 2^(exponent - 1).
 const cube=(2n*mantissa+1n)**3n,scale=3-3*exponent,target=scale>=0?BigInt(x)<<BigInt(scale):BigInt(x)>>BigInt(-scale);
 if(scale<0)throw new RangeError('Unsupported cube root argument');
 return cube===target?0:cube>target?1:-1;
}
/** The correctly rounded cube root of a small positive integer (round half to even never arises: cubes of midpoints are not integers). */
function roundedCbrt(x:number):number {
 let y=Math.cbrt(x);
 for(let guard=0;guard<8;guard++){
  if(midpointCube(y,x)<0)y=step(y,1);
  else if(midpointCube(step(y,-1),x)>0)y=step(y,-1);
  else return y;
 }
 throw new RangeError('Cube root did not converge');
}
let table:Float64Array|null=null;
/** Host cbrt(k) for an integer k in [0, 32768]. */
export function darwinCbrtInteger(k:number):number {
 if(!Number.isInteger(k)||k<0||k>32768)throw new RangeError('darwinCbrtInteger covers the integers 0 .. 32768');
 if(!table){
  const built=new Float64Array(32769);
  for(let x=1;x<=32768;x++)built[x]=roundedCbrt(x);
  for(const x of decode(ABOVE))built[x]=step(built[x]!,1);
  for(const x of decode(BELOW))built[x]=step(built[x]!,-1);
  table=built;
 }
 return table[k]!;
}
