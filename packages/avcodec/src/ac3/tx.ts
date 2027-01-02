/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavutil/tx.c, tx_template.c (float) and
 * libavutil/aarch64/tx_float_neon.S adaptation: the inverse MDCT of lengths
 * 128 and 256 as Native arm64 runs it by default, i.e. ff_tx_mdct_inv_float_c
 * (as compiled, with its fused multiply-adds) around ff_tx_fft_sr_ns_float_neon.
 * See ../../NOTICE-AC3 and ../../COPYING.LGPLv2.1.
 */
const F=Math.fround;
/** Exact binary32 fused multiply-add (a*b+c with one rounding to nearest even).
 * The binary32 product is exact in binary64; only a binary64 sum that lands on
 * a binary32 midpoint can round twice, so it is resolved with the exact
 * TwoSum error of that sum. */
export function fmaf(a:number,b:number,c:number):number{
 const p=a*b,s=p+c,f=F(s);
 if(f===s||!Number.isFinite(s))return f;
 const d=s-f,other=f+2*d;
 if(F(other)!==other)return f;
 const bb=s-p,err=(p-(s-bb))+(c-bb);
 if(err===0)return f;
 return (err>0)===(d>0)?other:f;
}
export function splitRadixPermutation(i:number,len:number,inv:number):number{
 len>>=1;if(len<=1)return i&1;
 if(!(i&len))return splitRadixPermutation(i,len,inv)*2;
 len>>=1;return splitRadixPermutation(i,len,inv)*4+1-2*((!(i&len)?1:0)^inv);
}
function parityRevtab(revtab:Int32Array,n:number,inv:number,offset:number,isDual:number,dualHigh:number,len:number,basis:number,dualStride:number,invLookup:boolean):void{
 len>>=1;
 if(len<=basis){
  isDual=isDual&&dualStride?1:0;dualHigh=isDual&dualHigh;
  const stride=isDual?Math.min(dualStride,len):0;
  let even=offset+dualHigh*(stride-2*len),odd=even+len+(isDual&&!dualHigh?1:0)*len+dualHigh*len;
  for(let i=0;i<len;i++){
   const k1=-splitRadixPermutation(offset+i*2,n,inv)&(n-1),k2=-splitRadixPermutation(offset+i*2+1,n,inv)&(n-1);
   if(invLookup){revtab[even++]=k1;revtab[odd++]=k2;}else{revtab[k1]=even++;revtab[k2]=odd++;}
   if(stride&&!((i+1)%stride)){even+=stride;odd+=stride;}
  }
  return;
 }
 parityRevtab(revtab,n,inv,offset,0,0,len,basis,dualStride,invLookup);
 parityRevtab(revtab,n,inv,offset+len,1,0,len>>1,basis,dualStride,invLookup);
 parityRevtab(revtab,n,inv,offset+len+(len>>1),1,1,len>>1,basis,dualStride,invLookup);
}
/** ff_tx_gen_split_radix_parity_revtab(s,len,inv,gather,8,0) as neon_init requests it. */
export function neonFftMap(len:number):Int32Array{const map=new Int32Array(len);parityRevtab(map,len,1,0,0,0,len,4,0,true);return map;}
/** ff_tx_gen_split_radix_parity_revtab(s,len,0,scatter,8,0): the forward sub-FFT map of a forward MDCT (ff_tx_mdct_init
 * requests FF_TX_MAP_SCATTER for !inv). */
export function neonFftScatterMap(len:number):Int32Array{const map=new Int32Array(len);parityRevtab(map,len,0,0,0,0,len,4,0,false);return map;}
/** ff_tx_tab_<len>_float: cos(i*2*pi/len) rounded to binary32, then a zero. */
export function srTable(len:number):Float32Array{const tab=new Float32Array(len/4+1),freq=2*Math.PI/len;for(let i=0;i<len/4;i++)tab[i]=Math.cos(i*freq);return tab;}
const SQRT1_2=F(0.707106781186547524401),COS16_1=F(0.92387950420379638671875),COS16_3=F(0.3826834261417388916015625);
const TAB8=new Float32Array([SQRT1_2,-SQRT1_2,-SQRT1_2,SQRT1_2]);
const TAB16=new Float32Array([-COS16_1,COS16_1,-COS16_3,COS16_3,COS16_3,COS16_3,COS16_1,COS16_1,1,1,SQRT1_2,SQRT1_2]);
/** Register-level emulation of the NEON split-radix FFT: each helper is one
 * instruction on 4x binary32 lanes, reading every source before writing. */
class Neon {
 readonly v=new Float32Array(32*4);
 private readonly t=new Float32Array(8);
 constructor(){this.v.set([-1,1,-1,1],31*4);}
 fadd(d:number,n:number,m:number){const v=this.v;d*=4;n*=4;m*=4;const a0=v[n]!+v[m]!,a1=v[n+1]!+v[m+1]!,a2=v[n+2]!+v[m+2]!,a3=v[n+3]!+v[m+3]!;v[d]=a0;v[d+1]=a1;v[d+2]=a2;v[d+3]=a3;}
 fsub(d:number,n:number,m:number){const v=this.v;d*=4;n*=4;m*=4;const a0=v[n]!-v[m]!,a1=v[n+1]!-v[m+1]!,a2=v[n+2]!-v[m+2]!,a3=v[n+3]!-v[m+3]!;v[d]=a0;v[d+1]=a1;v[d+2]=a2;v[d+3]=a3;}
 fmul(d:number,n:number,m:number){const v=this.v;d*=4;n*=4;m*=4;const a0=v[n]!*v[m]!,a1=v[n+1]!*v[m+1]!,a2=v[n+2]!*v[m+2]!,a3=v[n+3]!*v[m+3]!;v[d]=a0;v[d+1]=a1;v[d+2]=a2;v[d+3]=a3;}
 fmla(d:number,n:number,m:number){const v=this.v;d*=4;n*=4;m*=4;const a0=fmaf(v[n]!,v[m]!,v[d]!),a1=fmaf(v[n+1]!,v[m+1]!,v[d+1]!),a2=fmaf(v[n+2]!,v[m+2]!,v[d+2]!),a3=fmaf(v[n+3]!,v[m+3]!,v[d+3]!);v[d]=a0;v[d+1]=a1;v[d+2]=a2;v[d+3]=a3;}
 fmls(d:number,n:number,m:number){const v=this.v;d*=4;n*=4;m*=4;const a0=fmaf(-v[n]!,v[m]!,v[d]!),a1=fmaf(-v[n+1]!,v[m+1]!,v[d+1]!),a2=fmaf(-v[n+2]!,v[m+2]!,v[d+2]!),a3=fmaf(-v[n+3]!,v[m+3]!,v[d+3]!);v[d]=a0;v[d+1]=a1;v[d+2]=a2;v[d+3]=a3;}
 fneg(d:number,n:number){const v=this.v;d*=4;n*=4;for(let i=0;i<4;i++)v[d+i]=-v[n+i]!;}
 private set4(d:number,a:number,b:number,c:number,e:number){const v=this.v;d*=4;v[d]=a;v[d+1]=b;v[d+2]=c;v[d+3]=e;}
 rev64(d:number,n:number){const v=this.v,k=n*4;this.set4(d,v[k+1]!,v[k]!,v[k+3]!,v[k+2]!);}
 /** ext by 8 or 12 bytes. */
 ext(d:number,n:number,m:number,bytes:8|12){const v=this.v,a=n*4,b=m*4;if(bytes===8)this.set4(d,v[a+2]!,v[a+3]!,v[b]!,v[b+1]!);else this.set4(d,v[a+3]!,v[b]!,v[b+1]!,v[b+2]!);}
 zip1d(d:number,n:number,m:number){const v=this.v,a=n*4,b=m*4;this.set4(d,v[a]!,v[a+1]!,v[b]!,v[b+1]!);}
 zip2d(d:number,n:number,m:number){const v=this.v,a=n*4,b=m*4;this.set4(d,v[a+2]!,v[a+3]!,v[b+2]!,v[b+3]!);}
 trn1(d:number,n:number,m:number){const v=this.v,a=n*4,b=m*4;this.set4(d,v[a]!,v[b]!,v[a+2]!,v[b+2]!);}
 trn2(d:number,n:number,m:number){const v=this.v,a=n*4,b=m*4;this.set4(d,v[a+1]!,v[b+1]!,v[a+3]!,v[b+3]!);}
 dupd(d:number,n:number,k:number){const v=this.v,a=n*4+k*2;this.set4(d,v[a]!,v[a+1]!,v[a]!,v[a+1]!);}
 movd(d:number,dk:number,n:number,nk:number){const v=this.v,x=v[n*4+nk*2]!,y=v[n*4+nk*2+1]!;v[d*4+dk*2]=x;v[d*4+dk*2+1]=y;}
 movs(d:number,dk:number,n:number,nk:number){this.v[d*4+dk]=this.v[n*4+nk]!;}
 mov(d:number,n:number){this.v.copyWithin(d*4,n*4,n*4+4);}
 zerod0(d:number){this.v[d*4]=0;this.v[d*4+1]=0;}
 ld(d:number,mem:Float32Array,at:number){this.v.set(mem.subarray(at,at+4),d*4);}
 st(d:number,mem:Float32Array,at:number){mem.set(this.v.subarray(d*4,d*4+4),at);}
 save(n:number){this.t.set(this.v.subarray(n*4,n*4+4));}
 restore(n:number){this.v.set(this.t.subarray(0,4),n*4);}
}
interface Recomb {tab:Float32Array;re:number;im:number;x21:number;x22:number}
const V16=16,V17=17,V18=18,V19=19,V20=20,V21=21,V22=22,V23=23,V24=24,V25=25,V26=26,V27=27,V28=28,V29=29,V30=30,V31=31;
/** ff_tx_fft_sr_ns_float_neon for lengths 64 and 128 (ff_tx_fft16_ns_float_neon for 16), in place on interleaved complex binary32. */
export class NeonFft {
 private readonly r=new Neon();
 private readonly tabs:Record<number,Float32Array>;
 private mem:Float32Array=new Float32Array(0);
 private x1=0;private x2=0;private w20=0;
 readonly len:16|64|128;
 constructor(len:16|64|128){this.len=len;this.tabs={32:srTable(32),64:srTable(64),128:srTable(128)};}
 private setup(len:32|64|128):Recomb{return {tab:this.tabs[len]!,re:0,im:(len-28)/4,x21:len>32?2*len/4:0,x22:len>32?6*len/4:0};}
 private load(a:number,b:number,c:number,d:number){const r=this.r,m=this.mem,x=this.x2;r.ld(a,m,x);r.ld(b,m,x+4);r.ld(c,m,x+8);r.ld(d,m,x+12);this.x2+=16;}
 private fft4x2(e0:number,o0:number,e1:number,o1:number,t0=V16,t1=V17,t2=V18,t3=V19,t4=V20,t5=V21){
  const r=this.r;
  r.fadd(t0,e0,o0);r.fadd(t2,e1,o1);r.fsub(e0,e0,o0);r.fsub(e1,e1,o1);
  r.rev64(t4,e0);r.rev64(t5,e1);
  r.zip2d(o0,t0,t4);r.zip2d(o1,t2,t5);
  r.fneg(t3,t4);r.fneg(t4,t5);
  r.movs(o0,3,t3,3);r.movs(o1,3,t4,3);
  r.zip1d(t1,t0,e0);r.zip1d(t3,t2,e1);
  r.fsub(t4,t1,o0);r.fadd(t5,t1,o0);r.fsub(t2,t3,o1);r.fadd(t3,t3,o1);
  r.zip1d(e0,t5,t4);r.zip2d(o0,t5,t4);r.zip1d(e1,t3,t2);r.zip2d(o1,t3,t2);
 }
 private fft8(e0:number,e1:number,o0:number,o1:number,t0=V16,t1=V17,t2=V18,t3=V19,t4=V20,t5=V21,t6=V22){
  const r=this.r;
  r.fsub(t1,e1,o1);r.fadd(o1,e1,o1);r.fsub(t0,e0,o0);r.fadd(o0,e0,o0);
  r.ld(t5,TAB8,0);
  r.ext(t4,o1,o1,12);r.rev64(t4,t4);
  r.ext(t2,o0,t4,8);r.movd(o0,1,t4,1);
  r.fsub(e1,o0,t2);r.fadd(t2,o0,t2);
  r.rev64(t6,V31);r.dupd(o0,t0,0);r.dupd(o1,t0,1);
  r.rev64(t4,e1);r.rev64(o1,o1);
  r.ext(t6,V31,t6,8);r.zip1d(t3,t2,e1);r.zip2d(t2,t2,t4);
  r.fadd(e0,t3,t2);r.fsub(e1,t3,t2);
  r.fmul(t1,t1,t5);r.fmls(o0,o1,t6);
  r.rev64(t4,t1);r.fmla(t1,t4,V31);
  r.rev64(t4,t1);r.ext(t4,t4,t4,8);
  r.fmla(t4,t1,V31);
  r.fadd(o1,o0,t4);r.fsub(o0,o0,t4);
 }
 private fft8x2(e0:number,e1:number,o0:number,o1:number,e2:number,e3:number,o2:number,o3:number){
  const r=this.r;
  r.fadd(V19,e3,o3);r.fadd(V17,e1,o1);r.fadd(V18,e2,o2);r.fadd(V16,e0,o0);
  r.ld(V23,TAB8,0);
  r.ext(V22,V19,V19,12);r.ext(V21,V17,V17,12);
  r.rev64(V22,V22);r.rev64(V21,V21);
  r.ext(V19,V18,V22,8);r.ext(V17,V16,V21,8);
  r.movd(V18,1,V22,1);r.movd(V21,0,V16,0);
  r.fadd(V22,V18,V19);r.fsub(V19,V18,V19);r.fsub(V18,V21,V17);r.fadd(V16,V21,V17);
  r.fsub(e0,e0,o0);r.fsub(V20,e1,o1);r.fsub(e2,e2,o2);r.fsub(V21,e3,o3);
  r.rev64(V24,V31);r.zip1d(V17,V16,V18);r.zip1d(e1,V22,V19);
  r.rev64(V18,V18);r.rev64(V19,V19);
  r.zip2d(V16,V16,V18);r.zip2d(e3,V22,V19);
  r.dupd(o0,e0,0);r.dupd(o1,e0,1);r.dupd(o2,e2,0);r.dupd(o3,e2,1);
  r.fadd(e2,e1,e3);r.fsub(e3,e1,e3);r.fadd(e0,V17,V16);r.fsub(e1,V17,V16);
  r.ext(V24,V31,V24,8);r.rev64(o1,o1);r.rev64(o3,o3);
  r.fmul(V19,V20,V23);r.fmul(V21,V21,V23);
  r.rev64(V20,V19);r.rev64(V18,V21);
  r.fmls(o0,o1,V24);r.fmls(o2,o3,V24);
  r.fmla(V19,V20,V31);r.fmla(V21,V18,V31);
  r.rev64(V20,V19);r.rev64(V18,V21);r.ext(V20,V20,V20,8);r.ext(V18,V18,V18,8);
  r.fmla(V20,V19,V31);r.fmla(V18,V21,V31);
  r.fadd(o1,o0,V20);r.fadd(o3,o2,V18);r.fsub(o0,o0,V20);r.fsub(o2,o2,V18);
 }
 private fft16(e0:number,e1:number,e2:number,e3:number,o0:number,o1:number,o2:number,o3:number,t0=V16,t1=V17,t2=V18,t3=V19,t4=V20,t5=V21,t6=V22){
  const r=this.r;
  this.fft8(e0,e1,e2,e3,t0,t1,t2,t3,t4,t5,t6);
  this.fft4x2(o0,o1,o2,o3,t0,t1,t2,t3,t4,t5);
  r.rev64(t0,o0);r.rev64(t1,o2);r.zerod0(t0);r.zerod0(t1);
  r.ld(t4,TAB16,0);r.ld(t5,TAB16,4);r.ld(t6,TAB16,8);
  r.fmla(o2,t1,V31);r.fmls(o0,t0,V31);
  r.fmul(t2,o1,t4);r.fmul(t3,o3,t4);
  r.rev64(o3,o3);r.rev64(o1,o1);
  r.fmla(t3,o3,t5);r.fmls(t2,o1,t5);
  r.fmul(t1,o2,t6);r.fmul(t0,o0,t6);
  r.mov(o1,t3);r.mov(o2,t1);
  r.fsub(t3,t3,t2);r.fsub(t1,t1,t0);
  r.fadd(t2,t2,o1);r.rev64(t3,t3);r.fadd(t0,t0,o2);r.rev64(t1,t1);
  r.fmul(t2,t2,V31);r.fmul(t1,t1,V31);
  r.fadd(o3,e3,t3);r.fsub(o2,e3,t3);r.fsub(o1,e2,t2);r.fadd(o0,e2,t2);
  r.fsub(e2,e0,t0);r.fadd(e0,e0,t0);r.fsub(e3,e1,t1);r.fadd(e1,e1,t1);
 }
 private srCombine(e:readonly number[],o:readonly number[],c:Recomb,t:readonly number[]=[V16,V17,V18,V19,V20,V21,V22,V23,V24,V25,V26,V27]){
  const r=this.r,[e0,e1,e2,e3,e4,e5,e6,e7]=e as [number,number,number,number,number,number,number,number],[o0,o1,o2,o3,o4,o5,o6,o7]=o as [number,number,number,number,number,number,number,number];
  const [t0,t1,t2,t3,t4,t5,t6,t7,t8,t9,ta,tb]=t as [number,number,number,number,number,number,number,number,number,number,number,number];
  r.ld(t8,c.tab,c.im);r.ld(t9,c.tab,c.im+4);c.im-=8;
  r.ld(t0,c.tab,c.re);r.ld(t1,c.tab,c.re+4);c.re+=8;
  r.ext(t2,t8,t8,8);r.ext(t3,t9,t9,8);
  r.trn1(t4,t0,t0);r.trn2(t0,t0,t0);r.trn1(t5,t1,t1);r.trn2(t1,t1,t1);
  r.rev64(t6,o0);r.rev64(t7,o2);r.rev64(t8,o4);r.rev64(t9,o6);
  r.fmul(t6,t6,t4);r.fmul(t7,t7,t0);r.fmul(t8,t8,t4);r.fmul(t9,t9,t0);
  r.rev64(ta,o1);r.rev64(tb,o3);r.rev64(t4,o5);r.rev64(t0,o7);
  r.fmul(ta,ta,t5);r.fmul(tb,tb,t1);r.fmul(t4,t4,t5);r.fmul(t0,t0,t1);
  r.trn1(t5,t3,t3);r.trn2(t3,t3,t3);r.trn1(t1,t2,t2);r.trn2(t2,t2,t2);
  r.fmul(t5,t5,V31);r.fmul(t3,t3,V31);r.fmul(t1,t1,V31);r.fmul(t2,t2,V31);
  r.fmla(t7,o2,t5);r.fmls(t9,o6,t5);r.fmla(t6,o0,t3);r.fmls(t8,o4,t3);
  r.fmla(ta,o1,t2);r.fmla(tb,o3,t1);r.fmls(t4,o5,t2);r.fmls(t0,o7,t1);
  r.fsub(t2,t7,t9);r.fsub(t1,t8,t6);r.fsub(t3,t4,ta);r.fsub(t5,t0,tb);
  r.fadd(t6,t8,t6);r.fadd(t7,t9,t7);r.fadd(t8,t4,ta);r.fadd(t9,t0,tb);
  r.fmul(t1,t1,V31);r.fmul(t2,t2,V31);r.fmul(t3,t3,V31);r.fmul(t5,t5,V31);
  r.rev64(t6,t6);r.rev64(t8,t8);r.rev64(t7,t7);r.rev64(t9,t9);
  r.fsub(o0,e0,t6);r.fsub(o1,e1,t8);r.fsub(o2,e2,t1);r.fsub(o3,e3,t3);
  r.fsub(o4,e4,t7);r.fsub(o5,e6,t9);r.fadd(o6,e5,t2);r.fsub(o7,e7,t5);
  r.fadd(e0,e0,t6);r.fadd(e1,e1,t8);r.fadd(e2,e2,t1);r.fadd(e3,e3,t3);
  r.fadd(e4,e4,t7);r.fsub(e5,e5,t2);r.fadd(e6,e6,t9);r.fadd(e7,e7,t5);
 }
 private srCombineHalf(e0:number,e1:number,e2:number,e3:number,o0:number,o1:number,o2:number,o3:number,c0:number,c1:number,c2:number,c3:number,t0:number,t1:number,t2:number,t3:number,t4:number,t5:number,part:0|1){
  const r=this.r;
  if(part===0){r.trn1(t4,c0,c0);r.trn1(c1,c1,c1);r.trn2(t5,c2,c2);r.trn2(c3,c3,c3);}
  else{r.trn2(t4,c0,c0);r.trn2(c1,c1,c1);r.trn1(t5,c2,c2);r.trn1(c3,c3,c3);}
  r.fmul(t5,t5,V31);r.fmul(c3,c3,V31);
  r.rev64(t0,o0);r.rev64(t1,o2);r.rev64(t2,o1);r.rev64(t3,o3);
  r.fmul(o0,o0,c3);r.fmul(o1,o1,t5);r.fmla(o0,t0,t4);r.fmla(o1,t2,c1);
  r.fmul(t1,t1,t4);r.fmul(t3,t3,c1);r.fmls(t1,o2,c3);r.fmls(t3,o3,t5);
  r.fsub(t0,t1,o0);r.fadd(t1,t1,o0);r.fadd(t2,t3,o1);r.fsub(t3,t3,o1);
  r.fmul(t0,t0,V31);r.fmul(t3,t3,V31);
  r.rev64(t1,t1);r.rev64(t2,t2);
  if(part===0){r.fsub(o0,e0,t1);r.fsub(o1,e1,t2);r.fsub(o2,e2,t0);r.fsub(o3,e3,t3);}
  else{r.fsub(o0,e0,t1);r.fadd(o2,e1,t2);r.fsub(o1,e2,t0);r.fadd(o3,e3,t3);}
  if(part===0){r.fadd(e0,e0,t1);r.fadd(e1,e1,t2);r.fadd(e2,e2,t0);r.fadd(e3,e3,t3);}
  else{r.fadd(e0,e0,t1);r.fsub(e1,e1,t2);r.fadd(e2,e2,t0);r.fsub(e3,e3,t3);}
 }
 private srCombineLite(e0:number,e1:number,e2:number,e3:number,o0:number,o1:number,o2:number,o3:number,c0:number,c1:number,c2:number,c3:number,t0:number,t1:number,t2:number,part:0|1){
  const r=this.r;
  r.rev64(t0,o0);r.rev64(t1,o2);
  if(part===0)r.trn2(t2,c3,c3);else r.trn1(t2,c3,c3);
  r.fmul(t2,t2,V31);r.fmul(o2,o2,t2);r.fmul(o0,o0,t2);
  if(part===0)r.trn1(t2,c0,c0);else r.trn2(t2,c0,c0);
  r.fmul(t1,t1,t2);r.fmla(o0,t0,t2);r.fsub(t1,t1,o2);
  r.rev64(t2,o1);r.rev64(o2,o3);
  if(part===0)r.trn2(t0,c2,c2);else r.trn1(t0,c2,c2);
  r.fmul(t0,t0,V31);
  r.fmul(o1,o1,t0);r.fmul(o3,o3,t0);
  if(part===0)r.trn1(t0,c1,c1);else r.trn2(t0,c1,c1);
  r.fmul(o2,o2,t0);r.fmla(o1,t2,t0);r.fsub(o2,o2,o3);
  r.fsub(t0,t1,o0);r.fadd(o0,t1,o0);r.fadd(t2,o2,o1);r.fsub(t1,o2,o1);
  r.fmul(t0,t0,V31);r.fmul(t1,t1,V31);
  r.rev64(t2,t2);r.rev64(o0,o0);
  if(part===0){r.fsub(o1,e1,t2);r.fsub(o2,e2,t0);r.fsub(o3,e3,t1);}
  else{r.fadd(o2,e1,t0);r.fsub(o1,e2,t2);r.fadd(o3,e3,t1);}
  if(part===0){r.fadd(e1,e1,t2);r.fadd(e2,e2,t0);r.fadd(e3,e3,t1);}
  else{r.fsub(e1,e1,t0);r.fadd(e2,e2,t2);r.fsub(e3,e3,t1);}
  r.mov(t1,o0);
  r.fsub(o0,e0,t1);r.fadd(e0,e0,t1);
 }
 private stp(a:number,b:number,at:number){this.r.st(a,this.mem,at);this.r.st(b,this.mem,at+4);}
 private ldp(a:number,b:number,at:number){this.r.ld(a,this.mem,at);this.r.ld(b,this.mem,at+4);}
 private st1(a:number,b:number,c:number,d:number,at:number){const r=this.r,m=this.mem;r.st(a,m,at);r.st(b,m,at+4);r.st(c,m,at+8);r.st(d,m,at+12);}
 /** Label 32: returns true when the caller continues at label 64. */
 private block32():boolean{
  const c=this.setup(32),x1=this.x1;
  this.load(0,1,2,3);this.load(4,6,5,7);this.load(8,9,10,11);this.load(12,13,14,15);
  this.fft8x2(8,9,10,11,12,13,14,15);
  this.fft16(0,1,2,3,4,6,5,7);
  this.srCombine([0,1,2,3,4,6,5,7],[8,9,10,11,12,13,14,15],c);
  this.stp(2,3,x1+8);this.stp(6,7,x1+24);this.stp(10,11,x1+40);this.stp(14,15,x1+56);
  if(this.w20>32)return true;
  this.stp(0,1,x1);this.stp(4,5,x1+16);this.stp(8,9,x1+32);this.stp(12,13,x1+48);
  return false;
 }
 private dint2(c:Recomb,part:number){
  const x14=this.x1+c.x21,x15=this.x1+2*c.x21,x16=this.x1+c.x22;
  let x10=this.x1+part*8,x11=x14+part*8,x12=x15+part*8,x13=x16+part*8;
  const r=this.r,E=[0,1,2,3,4,6,5,7],O=[8,9,10,11,12,13,14,15];
  this.ldp(0,1,x10);this.ldp(4,5,x10+16);this.ldp(2,3,x11);this.ldp(6,7,x11+16);
  this.ldp(8,9,x12);this.ldp(10,11,x12+16);this.ldp(12,13,x13);this.ldp(14,15,x13+16);
  this.srCombine(E,O,c);
  r.zip1d(V16,0,4);r.zip2d(V17,0,4);r.zip1d(V18,1,5);r.zip2d(V19,1,5);
  r.zip1d(V20,2,6);r.zip2d(V21,2,6);r.zip1d(V22,3,7);r.zip2d(V23,3,7);
  this.ldp(0,1,x10+8);this.ldp(4,5,x10+24);this.ldp(2,3,x11+8);this.ldp(6,7,x11+24);
  this.st1(V16,V17,V18,V19,x10);x10+=16;this.st1(V20,V21,V22,V23,x11);x11+=16;
  r.zip1d(V20,8,12);r.zip2d(V21,8,12);r.zip1d(V22,9,13);r.zip2d(V23,9,13);
  r.zip1d(V24,10,14);r.zip2d(V25,10,14);r.zip1d(V26,11,15);r.zip2d(V27,11,15);
  this.ldp(8,9,x12+8);this.ldp(10,11,x12+24);this.ldp(12,13,x13+8);this.ldp(14,15,x13+24);
  this.st1(V20,V21,V22,V23,x12);x12+=16;this.st1(V24,V25,V26,V27,x13);x13+=16;
  this.srCombine(E,O,c);
  r.zip1d(V16,0,4);r.zip2d(V17,0,4);r.zip1d(V18,1,5);r.zip2d(V19,1,5);this.st1(V16,V17,V18,V19,x10);
  r.zip1d(V16,2,6);r.zip2d(V17,2,6);r.zip1d(V18,3,7);r.zip2d(V19,3,7);this.st1(V16,V17,V18,V19,x11);
  r.zip1d(V20,8,12);r.zip2d(V21,8,12);r.zip1d(V22,9,13);r.zip2d(V23,9,13);this.st1(V20,V21,V22,V23,x12);
  r.zip1d(V24,10,14);r.zip2d(V25,10,14);r.zip1d(V26,11,15);r.zip2d(V27,11,15);this.st1(V24,V25,V26,V27,x13);
 }
 /** In place: buffer holds len interleaved complex values in the preshuffled order. */
 run(buffer:Float32Array):void{
  if(buffer.length!==this.len*2)throw new RangeError('Invalid FFT buffer');
  if(this.len===16){this.run16(buffer);return;}
  const r=this.r,w19=this.len;this.mem=buffer;this.x1=0;this.x2=0;this.w20=w19;
  this.block32();
  // label 64
  const c=this.setup(64),x1=this.x1;
  this.load(2,3,10,11);this.load(6,14,7,15);
  this.fft16(2,3,10,11,6,14,7,15);
  this.load(16,17,18,19);this.load(20,22,21,23);
  this.fft16(16,17,18,19,20,22,21,23,V24,V25,V26,V27,V28,V29,V30);
  r.ld(V26,c.tab,c.im);r.ld(V27,c.tab,c.im+4);c.im-=8;
  r.ld(V24,c.tab,c.re);r.ld(V25,c.tab,c.re+4);c.re+=8;
  r.ext(V26,V26,V26,8);r.ext(V27,V27,V27,8);
  if(w19===64){
   r.save(V23);
   this.srCombineLite(0,1,8,9,2,3,16,17,V24,V25,V26,V27,V28,V29,V30,0);
   this.srCombineHalf(4,5,12,13,6,7,20,21,V24,V25,V26,V27,V28,V29,V30,V23,V24,V26,1);
   r.zip1d(V23,0,4);r.zip2d(V24,0,4);r.zip1d(V25,1,20);r.zip2d(V26,1,20);
   r.zip1d(V27,8,12);r.zip2d(V28,8,12);r.zip1d(V29,9,21);r.zip2d(V30,9,21);
   r.mov(V20,5);r.mov(V21,7);
   let x12=x1,x13=x1+32,x14=x1+64,x15=x1+96;
   r.zip1d(4,2,6);r.zip2d(5,2,6);r.zip1d(6,3,V20);r.zip2d(7,3,V20);
   r.zip1d(0,16,V21);r.zip2d(1,16,V21);r.zip1d(2,17,13);r.zip2d(3,17,13);
   this.ldp(8,9,x1+8);this.ldp(12,13,x1+40);
   this.st1(V23,V24,V25,V26,x12);x12+=16;this.st1(V27,V28,V29,V30,x13);x13+=16;
   this.st1(4,5,6,7,x14);x14+=16;this.st1(0,1,2,3,x15);x15+=16;
   r.restore(V23);
   this.ldp(6,7,x1+24);this.ldp(16,17,x1+56);
   this.srCombine([8,9,12,13,6,16,7,17],[10,11,14,15,18,19,22,23],c,[V24,V25,V26,V27,V28,V29,V30,4,0,1,5,V20]);
   r.zip1d(0,8,6);r.zip2d(1,8,6);r.zip1d(2,9,7);r.zip2d(3,9,7);this.st1(0,1,2,3,x12);
   r.zip1d(4,12,16);r.zip2d(5,12,16);r.zip1d(6,13,17);r.zip2d(7,13,17);this.st1(4,5,6,7,x13);
   r.zip1d(0,10,18);r.zip2d(1,10,18);r.zip1d(2,11,19);r.zip2d(3,11,19);this.st1(0,1,2,3,x14);
   r.zip1d(4,14,22);r.zip2d(5,14,22);r.zip1d(6,15,23);r.zip2d(7,15,23);this.st1(4,5,6,7,x15);
   return;
  }
  this.srCombineLite(0,1,8,9,2,3,16,17,V24,V25,V26,V27,V28,V29,V30,0);
  this.stp(0,1,x1);this.stp(8,9,x1+32);this.stp(2,3,x1+64);this.stp(16,17,x1+96);
  this.srCombineHalf(4,5,12,13,6,7,20,21,V24,V25,V26,V27,V28,V29,V30,0,1,8,1);
  this.stp(4,V20,x1+16);this.stp(12,V21,x1+48);this.stp(6,5,x1+80);this.stp(7,13,x1+112);
  this.ldp(2,3,x1+8);this.ldp(6,7,x1+24);this.ldp(12,13,x1+40);this.ldp(16,17,x1+56);
  this.srCombine([2,3,12,13,6,16,7,17],[10,11,14,15,18,19,22,23],c,[V24,V25,V26,V27,V28,V29,V30,8,0,1,4,5]);
  this.stp(2,3,x1+8);this.stp(6,7,x1+24);this.stp(12,13,x1+40);this.stp(16,17,x1+56);
  this.stp(10,11,x1+72);this.stp(18,19,x1+88);this.stp(14,15,x1+104);this.stp(22,23,x1+120);
  // label 128 (w20 is 128 here)
  this.w20=32;this.x1+=128;this.block32();this.x1+=64;this.block32();this.x1-=192;
  const c128=this.setup(128);
  // label 0: general deinterleave loop, one pass for 128
  this.dint2(c128,0);this.dint2(c128,4);
 }
 /** ff_tx_fft16_ns_float_neon: LOAD_INPUT without a lookup table, FFT16 v0-v7, then the zip1/zip2 stores. */
 private run16(buffer:Float32Array):void{
  const r=this.r;this.mem=buffer;this.x2=0;
  this.load(0,1,2,3);this.load(4,5,6,7);
  this.fft16(0,1,2,3,4,5,6,7);
  r.zip1d(V20,0,4);r.zip2d(V21,0,4);r.zip1d(V22,1,6);r.zip2d(V23,1,6);this.st1(V20,V21,V22,V23,0);
  r.zip1d(V24,2,5);r.zip2d(V25,2,5);r.zip1d(V26,3,7);r.zip2d(V27,3,7);this.st1(V24,V25,V26,V27,16);
 }
}
/** ff_tx_mdct_inv_float_c with a NEON sub-FFT: len coefficients in (with a
 * stride), len output samples (the half-length inverse Native codecs use). */
export class InverseMdct {
 private readonly fft:NeonFft;
 private readonly map:Int32Array;
 private readonly exp:Float32Array;
 private readonly z:Float32Array;
 readonly len:32|128|256;
 constructor(len:32|128|256){
  this.len=len;
  const len2=len>>1,len4=len>>1;
  this.fft=new NeonFft(len2 as 16|64|128);
  const sub=neonFftMap(len2);
  // ff_tx_mdct_gen_exp(s, s->map) with scale 1.0: theta 1/8, exp[len4+i], then pre-indexed copies.
  const exp=new Float32Array(4*len4),theta=1/8;
  for(let i=0;i<len4;i++){const alpha=Math.PI/2*(i+theta)/len4;exp[2*(len4+i)]=Math.cos(alpha);exp[2*(len4+i)+1]=Math.sin(alpha);}
  for(let i=0;i<len4;i++){exp[2*i]=exp[2*(len4+sub[i]!)]!;exp[2*i+1]=exp[2*(len4+sub[i]!)+1]!;}
  this.exp=exp;this.map=sub.map(k=>k<<1);this.z=new Float32Array(len);
 }
 /** dst receives len floats at dstOffset; src is read at srcOffset+k*stride. */
 inverse(dst:Float32Array,dstOffset:number,src:Float32Array,srcOffset:number,stride:number):void{
  const len2=this.len>>1,len4=this.len>>2,z=this.z,exp=this.exp,map=this.map,in2=srcOffset+(len2*2-1)*stride;
  for(let i=0;i<len2;i++){
   const k=map[i]!,are=src[in2-k*stride]!,aim=src[srcOffset+k*stride]!,bre=exp[2*i]!,bim=exp[2*i+1]!;
   z[2*i]=fmaf(are,bre,-F(aim*bim));z[2*i+1]=fmaf(are,bim,F(aim*bre));
  }
  this.fft.run(z);
  const e=2*len2;
  for(let i=0;i<len4;i++){
   const i0=len4+i,i1=len4-i-1;
   const s1re=z[2*i1+1]!,s1im=z[2*i1]!,s0re=z[2*i0+1]!,s0im=z[2*i0]!;
   const e1re=exp[e+2*i1]!,e1im=exp[e+2*i1+1]!,e0re=exp[e+2*i0]!,e0im=exp[e+2*i0+1]!;
   // CMUL(d.re,d.im,a.re,a.im,b.re=exp.im,b.im=exp.re)
   z[2*i1]=fmaf(s1re,e1im,-F(s1im*e1re));z[2*i0+1]=fmaf(s1re,e1re,F(s1im*e1im));
   z[2*i0]=fmaf(s0re,e0im,-F(s0im*e0re));z[2*i1+1]=fmaf(s0re,e0re,F(s0im*e0im));
  }
  dst.set(z,dstOffset);
 }
}
