// SPDX-License-Identifier: LGPL-2.1-or-later; see ../../NOTICE-FLAC-ENCODER.
/* Scoped port of pinned FFmpeg 946fcce07b6dcd0331c8cc609192aeff5e1924f8 libavcodec/lpc.c (Welch window,
 * autocorrelation, quantize_lpc_coefs, estimate_best_order, ff_lpc_calc_coefs for Levinson-Durbin),
 * lpc_functions.h (compute_lpc_coefs) and flacdsp_lpc_template.c (lpc16/lpc32 residual encoders).
 * Cholesky factorisation (libavutil/lls.c) is not ported; callers refuse it.
 *
 * Floating point follows the darwin-arm64 reference object code (lpc.o, Apple clang, -ffp-contract=on):
 *  - every contracted scalar multiply-add is one fmadd/fmsub (fma below);
 *  - the in-order double reductions the vectorizer splits (the final autocorrelation lag and the Levinson
 *    "r -= lpc[j]*autoc[i-j-1]" sum) run as unfused fmul + fadd over the leading multiple of eight terms and
 *    fused fmadd/fmsub over the remainder;
 *  - lrintf() converts the double to float first (fcvt s,d), then rounds to nearest even (frintx).
 */
import {fma} from './encoder-fma.js';
export const MAX_LPC_ORDER=32;
export const ORDER_METHOD_EST=0,ORDER_METHOD_2LEVEL=1,ORDER_METHOD_4LEVEL=2,ORDER_METHOD_8LEVEL=3,ORDER_METHOD_SEARCH=4,ORDER_METHOD_LOG=5;
/** av_log2 for non-negative 32-bit values (0 for 0). */
export const log2=(value:number):number=>value<=0?0:31-Math.clz32(value);
/** lpc_apply_welch_window_c. */
export function applyWelchWindow(data:Int32Array,len:number,out:Float64Array):void{
 if(len===1){out[0]=0;return;}
 const n2=len>>1,c=2/(len-1);
 if(len&1){
  for(let i=0;i<n2;i++){let w=c-i-1;w=fma(-w,w,1);out[i]=data[i]!*w;out[len-1-i]=data[len-1-i]!*w;}
  out[n2]=0;return;
 }
 const base=c-n2;
 for(let i=0;i<n2;i++){let w=base+i;w=fma(-w,w,1);out[n2-i-1]=data[n2-i-1]!*w;out[n2+i]=data[n2+i]!*w;}
}
/** lpc_compute_autocorr_c over data with `offset` leading zero samples (data[-1] reads the zeroed prefix). */
export function computeAutocorr(data:Float64Array,offset:number,len:number,lag:number,autoc:Float64Array):void{
 const at=(index:number)=>data[offset+index]!;
 let j=0;
 for(;j<lag;j+=2){
  let sum0=1,sum1=1;
  for(let i=j;i<len;i++){const x=at(i);sum0=fma(x,at(i-j),sum0);sum1=fma(x,at(i-j-1),sum1);}
  autoc[j]=sum0;autoc[j+1]=sum1;
 }
 if(j===lag){
  // Vectorized in the reference: eight unfused products per iteration, then the scalar fused tail.
  let sum=1,i=j-1;const blocked=i+Math.floor(Math.max(0,len-i)/8)*8;
  if(len-i>=8)for(;i<blocked;i++)sum+=at(i)*at(i-j);
  for(;i<len;i++)sum=fma(at(i),at(i-j),sum);
  autoc[j]=sum;
 }
}
/** compute_lpc_coefs(autoc, 0, max_order, lpc, MAX_LPC_ORDER, 0, 1, NULL) into row-major lpc[order][MAX_LPC_ORDER]. */
export function computeLpcCoefs(autocIn:Float64Array,maxOrder:number,lpc:Float64Array):void{
 let err=autocIn[0]!;const autoc=(index:number)=>autocIn[index+1]!;
 let last=0;
 for(let i=0;i<maxOrder;i++){
  const row=i*MAX_LPC_ORDER;
  let r=-autoc(i),j=0;
  if(i>=8){const blocked=i-(i%8);for(;j<blocked;j++)r+=-(lpc[last+j]!*autoc(i-j-1));}
  for(;j<i;j++)r=fma(-lpc[last+j]!,autoc(i-j-1),r);
  if(err)r/=err;
  err*=fma(-r,r,1);
  lpc[row+i]=r;
  for(let k=0;k<(i+1)>>1;k++){const f=lpc[last+k]!,b=lpc[last+i-1-k]!;lpc[row+k]=fma(r,b,f);lpc[row+i-1-k]=fma(r,f,b);}
  last=row;
 }
}
/** lrintf(double): round to float, then to the nearest integer, ties to even. */
export function lrintf(value:number):number{
 const x=Math.fround(value),floor=Math.floor(x),diff=x-floor;
 return diff<0.5?floor:diff>0.5?floor+1:(floor%2===0?floor:floor+1);
}
/** quantize_lpc_coefs; lpcIn is modified in place exactly as upstream scales it. */
export function quantizeLpcCoefs(lpcIn:Float64Array,inOffset:number,order:number,precision:number,out:Int32Array,outOffset:number,minShift:number,maxShift:number,zeroShift:number):number{
 const qmax=(1<<(precision-1))-1;
 let cmax=0;for(let i=0;i<order;i++)cmax=Math.max(cmax,Math.abs(lpcIn[inOffset+i]!));
 if(cmax*(1<<maxShift)<1){out.fill(0,outOffset,outOffset+order);return zeroShift;}
 let sh=maxShift;while(cmax*(1<<sh)>qmax&&sh>minShift)sh--;
 if(sh===0&&cmax>qmax){const scale=qmax/cmax;for(let i=0;i<order;i++)lpcIn[inOffset+i]=lpcIn[inOffset+i]!*scale;}
 let error=0;
 for(let i=0;i<order;i++){
  error=fma(-lpcIn[inOffset+i]!,1<<sh,error);
  const q=Math.min(qmax,Math.max(-qmax,lrintf(error)));out[outOffset+i]=q;error-=q;
 }
 return sh;
}
function estimateBestOrder(ref:Float64Array,minOrder:number,maxOrder:number):number{
 let est=minOrder;for(let i=maxOrder-1;i>=minOrder-1;i--)if(ref[i]!>0.10){est=i+1;break;}return est;
}
/** LPCContext for the Levinson path: the windowed buffer keeps FFALIGN(max_order,4) zeroed leading doubles. */
export class LpcContext {
 private windowed=new Float64Array(0);private offset=0;private blocksize=-1;private maxOrder=-1;
 private readonly autoc=new Float64Array(MAX_LPC_ORDER+2);private readonly ref=new Float64Array(MAX_LPC_ORDER);
 readonly lpc=new Float64Array(MAX_LPC_ORDER*MAX_LPC_ORDER);
 static bytes(blocksize:number,maxOrder:number):number{return (blocksize+2+((maxOrder+3)&~3))*8+MAX_LPC_ORDER*MAX_LPC_ORDER*8+1024;}
 private init(blocksize:number,maxOrder:number):void{
  this.offset=(maxOrder+3)&~3;this.windowed=new Float64Array(blocksize+2+this.offset);this.blocksize=blocksize;this.maxOrder=maxOrder;
 }
 /** ff_lpc_calc_coefs(..., FF_LPC_TYPE_LEVINSON, lpc_passes, omethod, MIN_LPC_SHIFT, MAX_LPC_SHIFT, 0). */
 calcCoefs(samples:Int32Array,blocksize:number,minOrder:number,maxOrder:number,precision:number,coefs:Int32Array,shift:Int32Array,omethod:number,minShift:number,maxShift:number,zeroShift:number):number{
  if(blocksize!==this.blocksize||maxOrder!==this.maxOrder)this.init(blocksize,maxOrder);
  const windowed=this.offset?this.windowed.subarray(this.offset):this.windowed;
  applyWelchWindow(samples,blocksize,windowed);
  computeAutocorr(this.windowed,this.offset,blocksize,maxOrder,this.autoc);
  computeLpcCoefs(this.autoc,maxOrder,this.lpc);
  this.ref.fill(0);for(let i=0;i<maxOrder;i++)this.ref[i]=Math.abs(this.lpc[i*MAX_LPC_ORDER+i]!);
  let optOrder=maxOrder;
  if(omethod===ORDER_METHOD_EST){
   optOrder=estimateBestOrder(this.ref,minOrder,maxOrder);const i=optOrder-1;
   shift[i]=quantizeLpcCoefs(this.lpc,i*MAX_LPC_ORDER,i+1,precision,coefs,i*MAX_LPC_ORDER,minShift,maxShift,zeroShift);
  }else for(let i=minOrder-1;i<maxOrder;i++)shift[i]=quantizeLpcCoefs(this.lpc,i*MAX_LPC_ORDER,i+1,precision,coefs,i*MAX_LPC_ORDER,minShift,maxShift,zeroShift);
  return optOrder;
 }
}
/** flac_lpc_encode_c_16: int32 (wrapping) prediction sums. Residuals beyond len are not produced. */
export function lpcEncode16(res:Int32Array,smp:Int32Array,len:number,order:number,coefs:Int32Array,coefOffset:number,shift:number):void{
 for(let i=0;i<order;i++)res[i]=smp[i]!;
 for(let i=order;i<len;i++){
  let p=0;for(let j=0;j<order;j++)p=(p+Math.imul(coefs[coefOffset+j]!,smp[i-1-j]!))|0;
  res[i]=(smp[i]!-(p>>shift))|0;
 }
}
/** flac_lpc_encode_c_32: int64 sums (exact in doubles for |coef|<2^15, |sample|<2^26, order<=32), clipped to int32. */
export function lpcEncode32(res:Int32Array,smp:Int32Array,len:number,order:number,coefs:Int32Array,coefOffset:number,shift:number):void{
 const scale=2**shift;
 for(let i=0;i<order;i++)res[i]=smp[i]!;
 for(let i=order;i<len;i++){
  let p=0;for(let j=0;j<order;j++)p+=coefs[coefOffset+j]!*smp[i-1-j]!;
  const q=Math.floor(p/scale),clipped=q>2147483647?2147483647:q< -2147483648?-2147483648:q;
  res[i]=(smp[i]!-clipped)|0;
 }
}
/** lpc_encode_with_residual_limit: returns true when a residual leaves (INT32_MIN, INT32_MAX]. */
export function lpcEncodeWithLimit(res:Int32Array,smp:Int32Array,len:number,order:number,coefs:Int32Array,coefOffset:number,shift:number):boolean{
 const scale=2**shift;
 for(let i=0;i<order;i++)res[i]=smp[i]!;
 for(let i=order;i<len;i++){
  let p=0;for(let j=0;j<order;j++)p+=coefs[coefOffset+j]!*smp[i-1-j]!;
  const tmp=smp[i]!-Math.floor(p/scale);
  if(tmp<=-2147483648||tmp>2147483647)return true;
  res[i]=tmp;
 }
 return false;
}
