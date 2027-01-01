/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavutil/tx.c and tx_template.c adaptation: the forward MDCT of length 256 (512 windowed
 * samples in, 256 coefficients out) the AC-3 encoders request.
 *  - float (ac3_float_mdct_init: AV_TX_FLOAT_MDCT, scale -2/512): ff_tx_mdct_fwd_float_c as the reference object code
 *    computes it (each CMUL contracted to fnmul + fmadd / fmul + fmadd) around ff_tx_fft_sr_ns_float_neon of length 128
 *    with the scatter parity map;
 *  - int32 (ac3_fixed_mdct_init: AV_TX_INT32_MDCT, scale -1.0f): ff_tx_mdct_fwd_int32_c around ff_tx_fft128_ns_int32_c
 *    (the split-radix codelets, their rounded 64-bit CMUL and the wrapping unsigned butterflies) with the power-of-two
 *    scatter map.
 * The selection of both transform trees was read from the pinned reference's av_tx trace (see
 * tools/differential-runner/ac3-tx/fwddump.c). See ../../NOTICE-AC3-ENCODER and ../../COPYING.LGPLv2.1.
 */
import {fmaf,NeonFft,neonFftScatterMap,splitRadixPermutation} from './tx.js';
const F=Math.fround;
const LEN=256,LEN2=128,LEN4=64,LEN3=LEN2*3;
/**
 * (a*b + c*d + 2^30) >> 31 on int32 operands with an exact 64-bit intermediate, then the (int) conversion. b and d are
 * split into 16-bit halves so every partial product and sum stays below 2^53.
 */
export function mulAdd31(a:number,b:number,c:number,d:number):number{
 const high=a*(b>>16)+c*(d>>16),low=a*(b&0xffff)+c*(d&0xffff)+0x40000000;
 return Math.floor((high+Math.floor(low/65536))/32768)|0;
}
/** av_clip64(llrintf((x) * 2147483648.0), INT32_MIN, INT32_MAX): the double product is rounded to binary32 first. */
export function rescaleInt32(x:number):number{
 const f=F(x*2147483648.0),lower=Math.floor(f),fraction=f-lower;
 const rounded=fraction<0.5?lower:fraction>0.5?lower+1:lower%2===0?lower:lower+1;
 return Math.max(-2147483648,Math.min(2147483647,rounded));
}
/** ff_tx_mdct_gen_exp for a forward transform (no pre_tab): 128 complex twiddles, theta = 128 + 1/8 for a negative scale. */
function mdctExp(scale:number,rescale:(value:number)=>number):{re:number[];im:number[]}{
 const len4=LEN>>1,theta=(scale<0?len4:0)+1/8,factor=Math.sqrt(Math.abs(scale)),re:number[]=[],im:number[]=[];
 for(let i=0;i<len4;i++){const alpha=Math.PI/2*(i+theta)/len4;re.push(rescale(Math.cos(alpha)*factor));im.push(rescale(Math.sin(alpha)*factor));}
 return {re,im};
}
/** ff_tx_mdct_fwd_float_c with the NEON length-128 split-radix FFT; the windowed input has 512 samples. */
export class ForwardMdctFloat {
 private readonly fft=new NeonFft(128);
 private readonly map=neonFftScatterMap(LEN2);
 private readonly expRe:Float32Array;private readonly expIm:Float32Array;
 constructor(){
  // ac3_float_mdct_init: const float scale = -2.0 / AC3_WINDOW_SIZE, widened to double in s->scale_d.
  const exp=mdctExp(F(-2.0/512),F);this.expRe=Float32Array.from(exp.re);this.expIm=Float32Array.from(exp.im);
 }
 /** Twiddle tables (for the oracle comparison). */
 get exp():{readonly re:Float32Array;readonly im:Float32Array;readonly map:Int32Array}{return {re:this.expRe,im:this.expIm,map:this.map};}
 /** dst (256 floats at dstOffset) receives the coefficients of src (512 floats). */
 forward(dst:Float32Array,dstOffset:number,src:Float32Array):void{
  const z=dst.subarray(dstOffset,dstOffset+LEN),map=this.map,er=this.expRe,ei=this.expIm;
  for(let i=0;i<LEN2;i++){
   const k=2*i,idx=map[i]!;
   let tre:number,tim:number;
   if(k<LEN2){tre=F(src[LEN2-1-k]!-src[LEN2+k]!);tim=-F(src[LEN3+k]!+src[LEN3-1-k]!);}
   else{tre=-F(src[LEN2+k]!+src[5*LEN2-1-k]!);tim=F(src[-LEN2+k]!-src[LEN3-1-k]!);}
   // CMUL(z[idx].im, z[idx].re, tmp.re, tmp.im, exp.re, exp.im) as compiled: fnmul + fmadd, fmul + fmadd.
   z[2*idx+1]=fmaf(tre,er[i]!,-F(tim*ei[i]!));
   z[2*idx]=fmaf(tre,ei[i]!,F(tim*er[i]!));
  }
  this.fft.run(z);
  for(let i=0;i<LEN4;i++){
   const i0=LEN4+i,i1=LEN4-i-1;
   const s1re=z[2*i1]!,s1im=z[2*i1+1]!,s0re=z[2*i0]!,s0im=z[2*i0+1]!;
   // CMUL(dst[2*i1+1], dst[2*i0], src0.re, src0.im, exp[i0].im, exp[i0].re), then the same for src1 and exp[i1].
   z[2*i1+1]=fmaf(s0re,ei[i0]!,-F(s0im*er[i0]!));z[2*i0]=fmaf(s0re,er[i0]!,F(s0im*ei[i0]!));
   z[2*i0+1]=fmaf(s1re,ei[i1]!,-F(s1im*er[i1]!));z[2*i1]=fmaf(s1re,er[i1]!,F(s1im*ei[i1]!));
  }
 }
}
/** ff_tx_tab_<len>_int32: RESCALE(cos(i * 2pi / len)) for i < len/4. */
function intTable(len:number):Int32Array{const tab=new Int32Array(len/4+1),freq=2*Math.PI/len;for(let i=0;i<len/4;i++)tab[i]=rescaleInt32(Math.cos(i*freq));return tab;}
const TAB8=intTable(8),TAB16=intTable(16),TAB32=intTable(32),TAB64=intTable(64),TAB128=intTable(128);
/** ff_tx_fft128_ns_int32_c and the codelets it calls, in place on 128 interleaved int32 complex values. */
class Int32Fft128 {
 private z:Int32Array=new Int32Array(0);
 private t1=0;private t2=0;private t5=0;private t6=0;
 run(z:Int32Array){this.z=z;this.fft128(0);}
 /** CMUL(t?, t?, are, aim, bre, bim) with the rounded 64-bit accumulations; returns [dre, dim] through the fields. */
 private cmulRe(are:number,aim:number,bre:number,bim:number){return mulAdd31(bre,are,-bim,aim);}
 private cmulIm(are:number,aim:number,bre:number,bim:number){return mulAdd31(bim,are,bre,aim);}
 /** BUTTERFLIES(a0, a1, a2, a3) on complex indices (t1, t2, t5, t6 preset; all arithmetic modulo 2^32). */
 private butterflies(a0:number,a1:number,a2:number,a3:number){
  const z=this.z,r0=z[2*a0]!,i0=z[2*a0+1]!,r1=z[2*a1]!,i1=z[2*a1+1]!;
  const t3=(this.t5-this.t1)|0,t5=(this.t5+this.t1)|0;
  z[2*a2]=r0-t5;z[2*a0]=r0+t5;
  z[2*a3+1]=i1-t3;z[2*a1+1]=i1+t3;
  const t4=(this.t2-this.t6)|0,t6=(this.t2+this.t6)|0;
  z[2*a3]=r1-t4;z[2*a1]=r1+t4;
  z[2*a2+1]=i0-t6;z[2*a0+1]=i0+t6;
 }
 private transform(a0:number,a1:number,a2:number,a3:number,wre:number,wim:number){
  const z=this.z,a2re=z[2*a2]!,a2im=z[2*a2+1]!,a3re=z[2*a3]!,a3im=z[2*a3+1]!;
  this.t1=this.cmulRe(a2re,a2im,wre,-wim);this.t2=this.cmulIm(a2re,a2im,wre,-wim);
  this.t5=this.cmulRe(a3re,a3im,wre,wim);this.t6=this.cmulIm(a3re,a3im,wre,wim);
  this.butterflies(a0,a1,a2,a3);
 }
 private fft4(o:number){
  const z=this.z,b=2*o;
  const s0re=z[b]!,s0im=z[b+1]!,s1re=z[b+2]!,s1im=z[b+3]!,s2re=z[b+4]!,s2im=z[b+5]!,s3re=z[b+6]!,s3im=z[b+7]!;
  const t3=(s0re-s1re)|0,t1=(s0re+s1re)|0,t8=(s3re-s2re)|0,t6=(s3re+s2re)|0;
  z[b+4]=t1-t6;z[b]=t1+t6;
  const t4=(s0im-s1im)|0,t2=(s0im+s1im)|0,t7=(s2im-s3im)|0,t5=(s2im+s3im)|0;
  z[b+7]=t4-t8;z[b+3]=t4+t8;
  z[b+6]=t3-t7;z[b+2]=t3+t7;
  z[b+5]=t2-t5;z[b+1]=t2+t5;
 }
 private fft8(o:number){
  const z=this.z,b=2*o,cos=TAB8[1]!;
  this.fft4(o);
  const s4re=z[b+8]!,s4im=z[b+9]!,s5re=z[b+10]!,s5im=z[b+11]!,s6re=z[b+12]!,s6im=z[b+13]!,s7re=z[b+14]!,s7im=z[b+15]!;
  // BF(t1, dst[5].re, src[4].re, -src[5].re): t1 = src4 + src5, dst5 = src4 - src5.
  this.t1=(s4re+s5re)|0;z[b+10]=s4re-s5re;
  this.t2=(s4im+s5im)|0;z[b+11]=s4im-s5im;
  this.t5=(s6re+s7re)|0;z[b+14]=s6re-s7re;
  this.t6=(s6im+s7im)|0;z[b+15]=s6im-s7im;
  this.butterflies(o,o+2,o+4,o+6);
  this.transform(o+1,o+3,o+5,o+7,cos,cos);
 }
 private fft16(o:number){
  const z=this.z,c1=TAB16[1]!,c2=TAB16[2]!,c3=TAB16[3]!;
  this.fft8(o);this.fft4(o+8);this.fft4(o+12);
  this.t1=z[2*(o+8)]!;this.t2=z[2*(o+8)+1]!;this.t5=z[2*(o+12)]!;this.t6=z[2*(o+12)+1]!;
  this.butterflies(o,o+4,o+8,o+12);
  this.transform(o+2,o+6,o+10,o+14,c2,c2);
  this.transform(o+1,o+5,o+9,o+13,c1,c3);
  this.transform(o+3,o+7,o+11,o+15,c3,c1);
 }
 /** ff_tx_fft_sr_combine(z + o, cos, len). */
 private combine(o:number,cos:Int32Array,len:number){
  const o1=2*len,o2=4*len,o3=6*len;
  let z=o,c=0,w=o1-7;
  for(let i=0;i<len;i+=4){
   this.transform(z,z+o1,z+o2,z+o3,cos[c]!,cos[w+7]!);
   this.transform(z+2,z+o1+2,z+o2+2,z+o3+2,cos[c+2]!,cos[w+5]!);
   this.transform(z+4,z+o1+4,z+o2+4,z+o3+4,cos[c+4]!,cos[w+3]!);
   this.transform(z+6,z+o1+6,z+o2+6,z+o3+6,cos[c+6]!,cos[w+1]!);
   this.transform(z+1,z+o1+1,z+o2+1,z+o3+1,cos[c+1]!,cos[w+6]!);
   this.transform(z+3,z+o1+3,z+o2+3,z+o3+3,cos[c+3]!,cos[w+4]!);
   this.transform(z+5,z+o1+5,z+o2+5,z+o3+5,cos[c+5]!,cos[w+2]!);
   this.transform(z+7,z+o1+7,z+o2+7,z+o3+7,cos[c+7]!,cos[w]!);
   z+=8;c+=8;w-=8;
  }
 }
 private fft32(o:number){this.fft16(o);this.fft8(o+16);this.fft8(o+24);this.combine(o,TAB32,4);}
 private fft64(o:number){this.fft32(o);this.fft16(o+32);this.fft16(o+48);this.combine(o,TAB64,8);}
 private fft128(o:number){this.fft64(o);this.fft32(o+64);this.fft32(o+96);this.combine(o,TAB128,16);}
}
/** ff_tx_mdct_fwd_int32_c; the windowed input has 512 int32 samples. */
export class ForwardMdctInt32 {
 private readonly fft=new Int32Fft128();
 private readonly map=new Int32Array(LEN2);
 private readonly expRe:Int32Array;private readonly expIm:Int32Array;
 constructor(){
  // ff_tx_gen_ptwo_revtab with FF_TX_MAP_SCATTER (inv = 0).
  for(let i=0;i<LEN2;i++)this.map[-splitRadixPermutation(i,LEN2,0)&(LEN2-1)]=i;
  const exp=mdctExp(-1,rescaleInt32);this.expRe=Int32Array.from(exp.re);this.expIm=Int32Array.from(exp.im);
 }
 get exp():{readonly re:Int32Array;readonly im:Int32Array;readonly map:Int32Array}{return {re:this.expRe,im:this.expIm,map:this.map};}
 forward(dst:Int32Array,dstOffset:number,src:Int32Array):void{
  const z=dst.subarray(dstOffset,dstOffset+LEN),map=this.map,er=this.expRe,ei=this.expIm;
  // FOLD(x, y) = ((int32_t)((x) + (unsigned)(y) + 32)) >> 6
  const fold=(x:number,y:number)=>((x+y+32)|0)>>6;
  for(let i=0;i<LEN2;i++){
   const k=2*i,idx=map[i]!;
   let tre:number,tim:number;
   if(k<LEN2){tre=fold(-src[LEN2+k]!,src[LEN2-1-k]!);tim=fold(-src[LEN3+k]!,-src[LEN3-1-k]!);}
   else{tre=fold(-src[LEN2+k]!,-src[5*LEN2-1-k]!);tim=fold(src[-LEN2+k]!,-src[LEN3-1-k]!);}
   // CMUL(z[idx].im, z[idx].re, tmp.re, tmp.im, exp.re, exp.im)
   z[2*idx+1]=mulAdd31(er[i]!,tre,-ei[i]!,tim);
   z[2*idx]=mulAdd31(ei[i]!,tre,er[i]!,tim);
  }
  this.fft.run(z);
  for(let i=0;i<LEN4;i++){
   const i0=LEN4+i,i1=LEN4-i-1;
   const s1re=z[2*i1]!,s1im=z[2*i1+1]!,s0re=z[2*i0]!,s0im=z[2*i0+1]!;
   // CMUL(dre, dim, are, aim, bre = exp.im, bim = exp.re): dre = bre*are - bim*aim, dim = bim*are + bre*aim.
   z[2*i1+1]=mulAdd31(ei[i0]!,s0re,-er[i0]!,s0im);z[2*i0]=mulAdd31(er[i0]!,s0re,ei[i0]!,s0im);
   z[2*i0+1]=mulAdd31(ei[i1]!,s1re,-er[i1]!,s1im);z[2*i1]=mulAdd31(er[i1]!,s1re,ei[i1]!,s1im);
  }
 }
}
