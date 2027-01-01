/** Binary32 fused multiply-add with one nearest-even rounding (AArch64
 * FMADD Sd). Inputs must be binary32 values. The binary64 product is exact;
 * only a binary64 sum that lands exactly on a binary32 midpoint needs the
 * TwoSum error term to break the tie in the direction of the exact value. */
export function fmaf(a:number,b:number,c:number):number{
 const p=a*b,s=p+c,r=Math.fround(s);
 if(r===s)return r;
 const bb=s-p,e=(p-(s-bb))+(c-bb);
 if(e===0)return r;
 const d=s-r,other=r+2*d;
 // s is a binary32 midpoint only when the opposite neighbour is also binary32.
 if(Math.fround(other)!==other)return r;
 return (e>0)===(d>0)?other:r;
}
