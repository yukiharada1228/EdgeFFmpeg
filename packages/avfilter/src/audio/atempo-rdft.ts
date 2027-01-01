// SPDX-License-Identifier: LGPL-2.1-or-later
// The float RDFT af_atempo runs on the pinned darwin-arm64 reference, adapted from pinned FFmpeg libavutil/tx.c
// (split_radix_permutation, parity_revtab_generator, ff_tx_gen_split_radix_parity_revtab), libavutil/tx_template.c
// (the ff_tx_tab_<len> split-radix tables, ff_tx_rdft_init, the r2c/c2r DECL_RDFT bodies) and
// libavutil/aarch64/tx_float_neon.S (ff_tx_fft_sr_float_neon, Copyright (c) Lynne). See ../../NOTICE-ATEMPO.
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
/**
 * av_tx_init(AV_TX_FLOAT_RDFT, inv, 2*n, scale 1) with the codelets the reference selects on darwin-arm64: rdft_r2c_float_c or
 * rdft_c2r_float_c over fft_sr_float_neon of length n (64 <= n <= 131072, a power of two). The NEON routine is executed
 * instruction by instruction on a 32 x 4 float32 register file: every fadd, fsub and fmul rounds once to binary32, every fmla
 * and fmls is one fused multiply-add, and the lane moves (rev64, zip, trn, ext, dup, ins) are exact. The C wrappers follow
 * the object code of tx_float.o (Apple clang, -ffp-contract=on): CMUL becomes fnmul+fmadd and fmul+fmadd.
 */
const f64=new Float64Array(1),u32=new Uint32Array(f64.buffer),little=new Uint8Array(new Uint16Array([1]).buffer)[0]===1,LOW=little?0:1;
/** fmaf(a, b, c) on binary32 operands: the double product is exact, TwoSum gives the exact error of the double sum, and a double
 * sum lying on a binary32 midpoint is moved toward that error before the single rounding. Subnormal results take the exact path. */
export function fmaf(a:number,b:number,c:number):number{
 const p=a*b,s=p+c,r=Math.fround(s);
 if(r===s||!Number.isFinite(s))return r;
 const bb=s-p,err=(p-(s-bb))+(c-bb);
 if(err===0)return r;
 if(Math.abs(s)<2**-125)return fusedMultiplyAdd(a,b,c,24);
 f64[0]=s;
 if((u32[LOW]!&0x1fffffff)!==0x10000000)return r;
 return Math.fround(s+(err>0?1:-1)*Math.abs(s)*2**-40);
}
const SQRT1_2=Math.fround(0.707106781186547524401),COS16_1=Math.fround(0.92387950420379638671875),COS16_3=Math.fround(0.3826834261417388916015625);
const TAB_8PT=Float32Array.of(SQRT1_2,-SQRT1_2,-SQRT1_2,SQRT1_2);
const TAB_16PT=Float32Array.of(-COS16_1,COS16_1,-COS16_3,COS16_3,COS16_3,COS16_3,COS16_1,COS16_1,1,1,SQRT1_2,SQRT1_2);
const SUBADD=Float32Array.of(-1,1,-1,1);
const srTables=new Map<number,Float32Array>();
/** ff_tx_tab_<len>_float: RESCALE(cos(i*2*M_PI/len)) for i < len/4, then a zero. */
export function splitRadixTable(len:number):Float32Array{
 let table=srTables.get(len);
 if(!table){const freq=2*Math.PI/len;table=new Float32Array(len/4+1);for(let i=0;i<len/4;i++)table[i]=Math.cos(i*freq);srTables.set(len,table);}
 return table;
}
function splitRadixPermutation(i:number,len:number,inv:number):number{
 len>>=1;
 if(len<=1)return i&1;
 if(!(i&len))return splitRadixPermutation(i,len,inv)*2;
 len>>=1;
 return splitRadixPermutation(i,len,inv)*4+1-2*((!(i&len)?1:0)^inv);
}
/** ff_tx_gen_split_radix_parity_revtab(s, len, inv, NULL, 8, 0): neon_init's gather map (dual_stride 0, inv_lookup). */
export function splitRadixMap(n:number,inv:number):Int32Array{
 const map=new Int32Array(n);
 const generate=(offset:number,len:number)=>{
  len>>=1;
  if(len<=4){
   let even=offset,odd=even+len;
   for(let i=0;i<len;i++){map[even++]=-splitRadixPermutation(offset+i*2,n,inv)&(n-1);map[odd++]=-splitRadixPermutation(offset+i*2+1,n,inv)&(n-1);}
   return;
  }
  generate(offset,len);generate(offset+len,len>>1);generate(offset+len+(len>>1),len>>1);
 };
 generate(0,n);
 return map;
}
/** One ff_tx_fft_sr_float_neon context: the register file, its sub-FFT length and input map. */
class NeonSplitRadix {
 private readonly v=new Float32Array(32*4);private readonly tmp=new Float32Array(8);
 private dst!:Float32Array;private src!:Float32Array;
 private x1=0;private x4=0;private x7=0;private x8=0;private x21=0;private x22=0;private w19=0;private w20=0;private table!:Float32Array;
 constructor(readonly len:number,private readonly map:Int32Array){
  for(let size=32;size<=len;size*=2)splitRadixTable(size);
 }
 // ---- lane operations (register numbers; every source is read before the destination is written) ----
 private fadd(d:number,a:number,b:number){const v=this.v;for(let l=0;l<4;l++)v[d*4+l]=v[a*4+l]!+v[b*4+l]!;}
 private fsub(d:number,a:number,b:number){const v=this.v;for(let l=0;l<4;l++)v[d*4+l]=v[a*4+l]!-v[b*4+l]!;}
 private fmul(d:number,a:number,b:number){const v=this.v;for(let l=0;l<4;l++)v[d*4+l]=v[a*4+l]!*v[b*4+l]!;}
 private fmla(d:number,a:number,b:number){const v=this.v;for(let l=0;l<4;l++)v[d*4+l]=fmaf(v[a*4+l]!,v[b*4+l]!,v[d*4+l]!);}
 private fmls(d:number,a:number,b:number){const v=this.v;for(let l=0;l<4;l++)v[d*4+l]=fmaf(-v[a*4+l]!,v[b*4+l]!,v[d*4+l]!);}
 private fneg(d:number,a:number){const v=this.v;for(let l=0;l<4;l++)v[d*4+l]=-v[a*4+l]!;}
 private set(d:number,l0:number,l1:number,l2:number,l3:number){const v=this.v;v[d*4]=l0;v[d*4+1]=l1;v[d*4+2]=l2;v[d*4+3]=l3;}
 private lane(r:number,l:number){return this.v[r*4+l]!;}
 private rev64(d:number,a:number){const A=this.lane.bind(this);this.set(d,A(a,1),A(a,0),A(a,3),A(a,2));}
 private zip1(d:number,a:number,b:number){const A=this.lane.bind(this);this.set(d,A(a,0),A(a,1),A(b,0),A(b,1));}
 private zip2(d:number,a:number,b:number){const A=this.lane.bind(this);this.set(d,A(a,2),A(a,3),A(b,2),A(b,3));}
 private trn1(d:number,a:number,b:number){const A=this.lane.bind(this);this.set(d,A(a,0),A(b,0),A(a,2),A(b,2));}
 private trn2(d:number,a:number,b:number){const A=this.lane.bind(this);this.set(d,A(a,1),A(b,1),A(a,3),A(b,3));}
 /** ext .16b by a whole number of lanes. */
 private ext(d:number,a:number,b:number,bytes:number){const k=bytes/4,t=this.tmp;for(let l=0;l<4;l++){t[l]=this.lane(a,l);t[l+4]=this.lane(b,l);}this.set(d,t[k]!,t[k+1]!,t[k+2]!,t[k+3]!);}
 private dupD(d:number,a:number,i:number){const x=this.lane(a,2*i),y=this.lane(a,2*i+1);this.set(d,x,y,x,y);}
 private movD(d:number,i:number,a:number,j:number){const x=this.lane(a,2*j),y=this.lane(a,2*j+1);this.v[d*4+2*i]=x;this.v[d*4+2*i+1]=y;}
 private movS(d:number,i:number,a:number,j:number){this.v[d*4+i]=this.lane(a,j);}
 private mov(d:number,a:number){if(d!==a)this.v.copyWithin(d*4,a*4,a*4+4);}
 private loadConst(d:number,table:Float32Array,at:number){this.set(d,table[at]!,table[at+1]!,table[at+2]!,table[at+3]!);}
 private ldq(d:number,memory:Float32Array,at:number){this.set(d,memory[at]!,memory[at+1]!,memory[at+2]!,memory[at+3]!);}
 private stq(s:number,at:number){const v=this.v,m=this.dst;for(let l=0;l<4;l++)m[at+l]=v[s*4+l]!;}
 private ldp(a:number,b:number,at:number){this.ldq(a,this.dst,at);this.ldq(b,this.dst,at+4);}
 private stp(a:number,b:number,at:number){this.stq(a,at);this.stq(b,at+4);}
 private st1(regs:readonly number[],at:number){for(const [k,r]of regs.entries())this.stq(r,at+4*k);}
 // ---- macros of tx_float_neon.S ----
 /** LOAD_INPUT with the lookup table: eight map entries, two complex values per register. */
 private loadInput(d1:number,d2:number,d3:number,d4:number){
  const map=this.map,src=this.src,at=this.x4;
  for(const [k,d]of [d1,d2,d3,d4].entries()){const i=map[at+2*k]!*2,j=map[at+2*k+1]!*2;this.set(d,src[i]!,src[i+1]!,src[j]!,src[j+1]!);}
  this.x4+=8;
 }
 private fft4x2(e0:number,o0:number,e1:number,o1:number,t0=16,t1=17,t2=18,t3=19,t4=20,t5=21){
  this.fadd(t0,e0,o0);this.fadd(t2,e1,o1);this.fsub(e0,e0,o0);this.fsub(e1,e1,o1);
  this.rev64(t4,e0);this.rev64(t5,e1);
  this.zip2(o0,t0,t4);this.zip2(o1,t2,t5);
  this.fneg(t3,t4);this.fneg(t4,t5);
  this.movS(o0,3,t3,3);this.movS(o1,3,t4,3);
  this.zip1(t1,t0,e0);this.zip1(t3,t2,e1);
  this.fsub(t4,t1,o0);this.fadd(t5,t1,o0);this.fsub(t2,t3,o1);this.fadd(t3,t3,o1);
  this.zip1(e0,t5,t4);this.zip2(o0,t5,t4);this.zip1(e1,t3,t2);this.zip2(o1,t3,t2);
 }
 private fft8(e0:number,e1:number,o0:number,o1:number,t0=16,t1=17,t2=18,t3=19,t4=20,t5=21,t6=22){
  this.fsub(t1,e1,o1);this.fadd(o1,e1,o1);this.fsub(t0,e0,o0);this.fadd(o0,e0,o0);
  this.loadConst(t5,TAB_8PT,0);
  this.ext(t4,o1,o1,12);this.rev64(t4,t4);
  this.ext(t2,o0,t4,8);this.movD(o0,1,t4,1);
  this.fsub(e1,o0,t2);this.fadd(t2,o0,t2);
  this.rev64(t6,31);this.dupD(o0,t0,0);this.dupD(o1,t0,1);
  this.rev64(t4,e1);this.rev64(o1,o1);
  this.ext(t6,31,t6,8);this.zip1(t3,t2,e1);this.zip2(t2,t2,t4);
  this.fadd(e0,t3,t2);this.fsub(e1,t3,t2);
  this.fmul(t1,t1,t5);this.fmls(o0,o1,t6);
  this.rev64(t4,t1);this.fmla(t1,t4,31);
  this.rev64(t4,t1);this.ext(t4,t4,t4,8);
  this.fmla(t4,t1,31);
  this.fadd(o1,o0,t4);this.fsub(o0,o0,t4);
 }
 private fft8x2(e0:number,e1:number,o0:number,o1:number,e2:number,e3:number,o2:number,o3:number){
  this.fadd(19,e3,o3);this.fadd(17,e1,o1);this.fadd(18,e2,o2);this.fadd(16,e0,o0);
  this.loadConst(23,TAB_8PT,0);
  this.ext(22,19,19,12);this.ext(21,17,17,12);
  this.rev64(22,22);this.rev64(21,21);
  this.ext(19,18,22,8);this.ext(17,16,21,8);
  this.movD(18,1,22,1);this.movD(21,0,16,0);
  this.fadd(22,18,19);this.fsub(19,18,19);this.fsub(18,21,17);this.fadd(16,21,17);
  this.fsub(e0,e0,o0);this.fsub(20,e1,o1);this.fsub(e2,e2,o2);this.fsub(21,e3,o3);
  this.rev64(24,31);this.zip1(17,16,18);this.zip1(e1,22,19);
  this.rev64(18,18);this.rev64(19,19);
  this.zip2(16,16,18);this.zip2(e3,22,19);
  this.dupD(o0,e0,0);this.dupD(o1,e0,1);this.dupD(o2,e2,0);this.dupD(o3,e2,1);
  this.fadd(e2,e1,e3);this.fsub(e3,e1,e3);this.fadd(e0,17,16);this.fsub(e1,17,16);
  this.ext(24,31,24,8);this.rev64(o1,o1);this.rev64(o3,o3);
  this.fmul(19,20,23);this.fmul(21,21,23);
  this.rev64(20,19);this.rev64(18,21);
  this.fmls(o0,o1,24);this.fmls(o2,o3,24);
  this.fmla(19,20,31);this.fmla(21,18,31);
  this.rev64(20,19);this.rev64(18,21);this.ext(20,20,20,8);this.ext(18,18,18,8);
  this.fmla(20,19,31);this.fmla(18,21,31);
  this.fadd(o1,o0,20);this.fadd(o3,o2,18);this.fsub(o0,o0,20);this.fsub(o2,o2,18);
 }
 private fft16(e0:number,e1:number,e2:number,e3:number,o0:number,o1:number,o2:number,o3:number,t0=16,t1=17,t2=18,t3=19,t4=20,t5=21,t6=22){
  this.fft8(e0,e1,e2,e3,t0,t1,t2,t3,t4,t5,t6);
  this.fft4x2(o0,o1,o2,o3,t0,t1,t2,t3,t4,t5);
  this.rev64(t0,o0);this.rev64(t1,o2);
  this.v[t0*4]=0;this.v[t0*4+1]=0;this.v[t1*4]=0;this.v[t1*4+1]=0;
  this.loadConst(t4,TAB_16PT,0);this.loadConst(t5,TAB_16PT,4);this.loadConst(t6,TAB_16PT,8);
  this.fmla(o2,t1,31);this.fmls(o0,t0,31);
  this.fmul(t2,o1,t4);this.fmul(t3,o3,t4);
  this.rev64(o3,o3);this.rev64(o1,o1);
  this.fmla(t3,o3,t5);this.fmls(t2,o1,t5);
  this.fmul(t1,o2,t6);this.fmul(t0,o0,t6);
  this.mov(o1,t3);this.mov(o2,t1);
  this.fsub(t3,t3,t2);this.fsub(t1,t1,t0);
  this.fadd(t2,t2,o1);this.rev64(t3,t3);this.fadd(t0,t0,o2);this.rev64(t1,t1);
  this.fmul(t2,t2,31);this.fmul(t1,t1,31);
  this.fadd(o3,e3,t3);this.fsub(o2,e3,t3);this.fsub(o1,e2,t2);this.fadd(o0,e2,t2);
  this.fsub(e2,e0,t0);this.fadd(e0,e0,t0);this.fsub(e3,e1,t1);this.fadd(e1,e1,t1);
 }
 /** SETUP_SR_RECOMB: x7 walks ff_tx_tab_<len> forwards from 0, x8 backwards (32 bytes per load) from len/4 - 7. */
 private setupRecomb(len:number){
  this.table=splitRadixTable(len);this.x7=0;this.x8=len/4-7;
  if(len>32){this.x21=2*len/4;this.x22=3*this.x21;}
 }
 private srCombine(e0:number,e1:number,e2:number,e3:number,e4:number,e5:number,e6:number,e7:number,o0:number,o1:number,o2:number,o3:number,o4:number,o5:number,o6:number,o7:number,
  t0=16,t1=17,t2=18,t3=19,t4=20,t5=21,t6=22,t7=23,t8=24,t9=25,ta=26,tb=27){
  const tab=this.table;
  this.loadConst(t8,tab,this.x8);this.loadConst(t9,tab,this.x8+4);this.x8-=8;
  this.loadConst(t0,tab,this.x7);this.loadConst(t1,tab,this.x7+4);this.x7+=8;
  this.ext(t2,t8,t8,8);this.ext(t3,t9,t9,8);
  this.trn1(t4,t0,t0);this.trn2(t0,t0,t0);this.trn1(t5,t1,t1);this.trn2(t1,t1,t1);
  this.rev64(t6,o0);this.rev64(t7,o2);this.rev64(t8,o4);this.rev64(t9,o6);
  this.fmul(t6,t6,t4);this.fmul(t7,t7,t0);this.fmul(t8,t8,t4);this.fmul(t9,t9,t0);
  this.rev64(ta,o1);this.rev64(tb,o3);this.rev64(t4,o5);this.rev64(t0,o7);
  this.fmul(ta,ta,t5);this.fmul(tb,tb,t1);this.fmul(t4,t4,t5);this.fmul(t0,t0,t1);
  this.trn1(t5,t3,t3);this.trn2(t3,t3,t3);this.trn1(t1,t2,t2);this.trn2(t2,t2,t2);
  this.fmul(t5,t5,31);this.fmul(t3,t3,31);this.fmul(t1,t1,31);this.fmul(t2,t2,31);
  this.fmla(t7,o2,t5);this.fmls(t9,o6,t5);this.fmla(t6,o0,t3);this.fmls(t8,o4,t3);
  this.fmla(ta,o1,t2);this.fmla(tb,o3,t1);this.fmls(t4,o5,t2);this.fmls(t0,o7,t1);
  this.fsub(t2,t7,t9);this.fsub(t1,t8,t6);this.fsub(t3,t4,ta);this.fsub(t5,t0,tb);
  this.fadd(t6,t8,t6);this.fadd(t7,t9,t7);this.fadd(t8,t4,ta);this.fadd(t9,t0,tb);
  this.fmul(t1,t1,31);this.fmul(t2,t2,31);this.fmul(t3,t3,31);this.fmul(t5,t5,31);
  this.rev64(t6,t6);this.rev64(t8,t8);this.rev64(t7,t7);this.rev64(t9,t9);
  this.fsub(o0,e0,t6);this.fsub(o1,e1,t8);this.fsub(o2,e2,t1);this.fsub(o3,e3,t3);
  this.fsub(o4,e4,t7);this.fsub(o5,e6,t9);this.fadd(o6,e5,t2);this.fsub(o7,e7,t5);
  this.fadd(e0,e0,t6);this.fadd(e1,e1,t8);this.fadd(e2,e2,t1);this.fadd(e3,e3,t3);
  this.fadd(e4,e4,t7);this.fsub(e5,e5,t2);this.fadd(e6,e6,t9);this.fadd(e7,e7,t5);
 }
 private srCombineHalf(e0:number,e1:number,e2:number,e3:number,o0:number,o1:number,o2:number,o3:number,c0:number,c1:number,c2:number,c3:number,t0:number,t1:number,t2:number,t3:number,t4:number,t5:number,part:number){
  if(part===0){this.trn1(t4,c0,c0);this.trn1(c1,c1,c1);}else{this.trn2(t4,c0,c0);this.trn2(c1,c1,c1);}
  if(part===0){this.trn2(t5,c2,c2);this.trn2(c3,c3,c3);}else{this.trn1(t5,c2,c2);this.trn1(c3,c3,c3);}
  this.fmul(t5,t5,31);this.fmul(c3,c3,31);
  this.rev64(t0,o0);this.rev64(t1,o2);this.rev64(t2,o1);this.rev64(t3,o3);
  this.fmul(o0,o0,c3);this.fmul(o1,o1,t5);this.fmla(o0,t0,t4);this.fmla(o1,t2,c1);
  this.fmul(t1,t1,t4);this.fmul(t3,t3,c1);this.fmls(t1,o2,c3);this.fmls(t3,o3,t5);
  this.fsub(t0,t1,o0);this.fadd(t1,t1,o0);this.fadd(t2,t3,o1);this.fsub(t3,t3,o1);
  this.fmul(t0,t0,31);this.fmul(t3,t3,31);
  this.rev64(t1,t1);this.rev64(t2,t2);
  if(part===0){this.fsub(o0,e0,t1);this.fsub(o1,e1,t2);this.fsub(o2,e2,t0);this.fsub(o3,e3,t3);}
  else{this.fsub(o0,e0,t1);this.fadd(o2,e1,t2);this.fsub(o1,e2,t0);this.fadd(o3,e3,t3);}
  if(part===0){this.fadd(e0,e0,t1);this.fadd(e1,e1,t2);this.fadd(e2,e2,t0);this.fadd(e3,e3,t3);}
  else{this.fadd(e0,e0,t1);this.fsub(e1,e1,t2);this.fadd(e2,e2,t0);this.fsub(e3,e3,t3);}
 }
 private srCombineLite(e0:number,e1:number,e2:number,e3:number,o0:number,o1:number,o2:number,o3:number,c0:number,c1:number,c2:number,c3:number,t0:number,t1:number,t2:number,part:number){
  this.rev64(t0,o0);this.rev64(t1,o2);
  if(part===0)this.trn2(t2,c3,c3);else this.trn1(t2,c3,c3);
  this.fmul(t2,t2,31);this.fmul(o2,o2,t2);this.fmul(o0,o0,t2);
  if(part===0)this.trn1(t2,c0,c0);else this.trn2(t2,c0,c0);
  this.fmul(t1,t1,t2);this.fmla(o0,t0,t2);this.fsub(t1,t1,o2);
  this.rev64(t2,o1);this.rev64(o2,o3);
  if(part===0)this.trn2(t0,c2,c2);else this.trn1(t0,c2,c2);
  this.fmul(t0,t0,31);
  this.fmul(o1,o1,t0);this.fmul(o3,o3,t0);
  if(part===0)this.trn1(t0,c1,c1);else this.trn2(t0,c1,c1);
  this.fmul(o2,o2,t0);this.fmla(o1,t2,t0);this.fsub(o2,o2,o3);
  this.fsub(t0,t1,o0);this.fadd(o0,t1,o0);this.fadd(t2,o2,o1);this.fsub(t1,o2,o1);
  this.fmul(t0,t0,31);this.fmul(t1,t1,31);
  this.rev64(t2,t2);this.rev64(o0,o0);
  if(part===0){this.fsub(o1,e1,t2);this.fsub(o2,e2,t0);this.fsub(o3,e3,t1);}
  else{this.fadd(o2,e1,t0);this.fsub(o1,e2,t2);this.fadd(o3,e3,t1);}
  if(part===0){this.fadd(e1,e1,t2);this.fadd(e2,e2,t0);this.fadd(e3,e3,t1);}
  else{this.fsub(e1,e1,t0);this.fadd(e2,e2,t2);this.fsub(e3,e3,t1);}
  this.mov(t1,o0);
  this.fsub(o0,e0,t1);this.fadd(e0,e0,t1);
 }
 /** SR_COMBINE_4 at byte offsets (0+part)*32+off and (2+part)*32+off of the four quarters x1, x1+x21, x1+2*x21, x1+x22. */
 private srCombine4(part:number,off:number){
  const x1=this.x1,x10=x1+this.x21,x11=x1+2*this.x21,x12=x1+this.x22,a=(0+part)*8+off,b=(2+part)*8+off;
  this.ldp(0,1,x1+a);this.ldp(4,5,x1+b);this.ldp(2,3,x10+a);this.ldp(6,7,x10+b);
  this.ldp(8,9,x11+a);this.ldp(10,11,x11+b);this.ldp(12,13,x12+a);this.ldp(14,15,x12+b);
  this.srCombine(0,1,2,3,4,6,5,7,8,9,10,11,12,13,14,15);
  this.stp(0,1,x1+a);this.stp(4,5,x1+b);this.stp(2,3,x10+a);this.stp(6,7,x10+b);
  this.stp(8,9,x11+a);this.stp(12,13,x11+b);this.stp(10,11,x12+a);this.stp(14,15,x12+b);
 }
 private srCombineFull(off=0){for(const part of [0,1,4,5])this.srCombine4(part,off);}
 private srCombineD2(part:number,off:number,x14:number,x15:number,x16:number){
  let x10=this.x1+part*8+off,x11=x14+part*8+off;const x12s=x15+part*8+off,x13s=x16+part*8+off;let x12=x12s,x13=x13s;
  this.ldp(0,1,x10);this.ldp(4,5,x10+16);this.ldp(2,3,x11);this.ldp(6,7,x11+16);
  this.ldp(8,9,x12);this.ldp(10,11,x12+16);this.ldp(12,13,x13);this.ldp(14,15,x13+16);
  this.srCombine(0,1,2,3,4,6,5,7,8,9,10,11,12,13,14,15);
  this.zip1(16,0,4);this.zip2(17,0,4);this.zip1(18,1,5);this.zip2(19,1,5);
  this.zip1(20,2,6);this.zip2(21,2,6);this.zip1(22,3,7);this.zip2(23,3,7);
  this.ldp(0,1,x10+8);this.ldp(4,5,x10+24);this.ldp(2,3,x11+8);this.ldp(6,7,x11+24);
  this.st1([16,17,18,19],x10);x10+=16;this.st1([20,21,22,23],x11);x11+=16;
  this.zip1(20,8,12);this.zip2(21,8,12);this.zip1(22,9,13);this.zip2(23,9,13);
  this.zip1(24,10,14);this.zip2(25,10,14);this.zip1(26,11,15);this.zip2(27,11,15);
  this.ldp(8,9,x12+8);this.ldp(10,11,x12+24);this.ldp(12,13,x13+8);this.ldp(14,15,x13+24);
  this.st1([20,21,22,23],x12);x12+=16;this.st1([24,25,26,27],x13);x13+=16;
  this.srCombine(0,1,2,3,4,6,5,7,8,9,10,11,12,13,14,15);
  this.zip1(16,0,4);this.zip2(17,0,4);this.zip1(18,1,5);this.zip2(19,1,5);this.st1([16,17,18,19],x10);
  this.zip1(16,2,6);this.zip2(17,2,6);this.zip1(18,3,7);this.zip2(19,3,7);this.st1([16,17,18,19],x11);
  this.zip1(20,8,12);this.zip2(21,8,12);this.zip1(22,9,13);this.zip2(23,9,13);this.st1([20,21,22,23],x12);
  this.zip1(24,10,14);this.zip2(25,10,14);this.zip1(26,11,15);this.zip2(27,11,15);this.st1([24,25,26,27],x13);
 }
 private srCombineDint(off=0){
  const x14=this.x1+this.x21,x15=this.x1+2*this.x21,x16=this.x1+this.x22;
  this.srCombineD2(0,off,x14,x15,x16);this.srCombineD2(4,off,x14,x15,x16);
 }
 /** Label 0: the general deinterleave loop, len/128 iterations. */
 private deinterleave(){
  do{this.srCombineDint();this.x1+=64;this.w19-=128;}while(this.w19>0);
 }
 /** Label 2: the 64-point deinterleave. */
 private deinterleave64(){
  const x1=this.x1,saved23=this.v.slice(23*4,24*4);
  this.srCombineLite(0,1,8,9,2,3,16,17,24,25,26,27,28,29,30,0);
  this.srCombineHalf(4,5,12,13,6,7,20,21,24,25,26,27,28,29,30,23,24,26,1);
  this.zip1(23,0,4);this.zip2(24,0,4);this.zip1(25,1,20);this.zip2(26,1,20);
  this.zip1(27,8,12);this.zip2(28,8,12);this.zip1(29,9,21);this.zip2(30,9,21);
  this.mov(20,5);this.mov(21,7);
  let x12=x1,x13=x1+32,x14=x1+64,x15=x1+96;
  this.zip1(4,2,6);this.zip2(5,2,6);this.zip1(6,3,20);this.zip2(7,3,20);
  this.zip1(0,16,21);this.zip2(1,16,21);this.zip1(2,17,13);this.zip2(3,17,13);
  this.ldp(8,9,x1+8);this.ldp(12,13,x1+40);
  this.st1([23,24,25,26],x12);x12+=16;this.st1([27,28,29,30],x13);x13+=16;this.st1([4,5,6,7],x14);x14+=16;this.st1([0,1,2,3],x15);x15+=16;
  this.v.set(saved23,23*4);
  this.ldp(6,7,x1+24);this.ldp(16,17,x1+56);
  this.srCombine(8,9,12,13,6,16,7,17,10,11,14,15,18,19,22,23,24,25,26,27,28,29,30,4,0,1,5,20);
  this.zip1(0,8,6);this.zip2(1,8,6);this.zip1(2,9,7);this.zip2(3,9,7);this.st1([0,1,2,3],x12);
  this.zip1(4,12,16);this.zip2(5,12,16);this.zip1(6,13,17);this.zip2(7,13,17);this.st1([4,5,6,7],x13);
  this.zip1(0,10,18);this.zip2(1,10,18);this.zip1(2,11,19);this.zip2(3,11,19);this.st1([0,1,2,3],x14);
  this.zip1(4,14,22);this.zip2(5,14,22);this.zip1(6,15,23);this.zip2(7,15,23);this.st1([4,5,6,7],x15);
 }
 /** Label 32 onwards: returns where the assembly returns. Recursive `bl 32b` calls are recursive calls. */
 private body():void{
  // 32:
  this.setupRecomb(32);
  this.loadInput(0,1,2,3);this.loadInput(4,6,5,7);this.loadInput(8,9,10,11);this.loadInput(12,13,14,15);
  this.fft8x2(8,9,10,11,12,13,14,15);
  this.fft16(0,1,2,3,4,6,5,7);
  this.srCombine(0,1,2,3,4,6,5,7,8,9,10,11,12,13,14,15);
  const x1=this.x1;
  this.stp(2,3,x1+8);this.stp(6,7,x1+24);this.stp(10,11,x1+40);this.stp(14,15,x1+56);
  if(!(this.w20>32)){this.stp(0,1,x1);this.stp(4,5,x1+16);this.stp(8,9,x1+32);this.stp(12,13,x1+48);return;}
  // 64:
  this.setupRecomb(64);
  this.loadInput(2,3,10,11);this.loadInput(6,14,7,15);
  this.fft16(2,3,10,11,6,14,7,15);
  this.loadInput(16,17,18,19);this.loadInput(20,22,21,23);
  this.fft16(16,17,18,19,20,22,21,23,24,25,26,27,28,29,30);
  const tab=this.table;
  this.loadConst(26,tab,this.x8);this.loadConst(27,tab,this.x8+4);this.x8-=8;
  this.loadConst(24,tab,this.x7);this.loadConst(25,tab,this.x7+4);this.x7+=8;
  this.ext(26,26,26,8);this.ext(27,27,27,8);
  if(this.w19===64){this.deinterleave64();return;}
  this.srCombineLite(0,1,8,9,2,3,16,17,24,25,26,27,28,29,30,0);
  this.stp(0,1,x1);this.stp(8,9,x1+32);this.stp(2,3,x1+64);this.stp(16,17,x1+96);
  this.srCombineHalf(4,5,12,13,6,7,20,21,24,25,26,27,28,29,30,0,1,8,1);
  this.stp(4,20,x1+16);this.stp(12,21,x1+48);this.stp(6,5,x1+80);this.stp(7,13,x1+112);
  this.ldp(2,3,x1+8);this.ldp(6,7,x1+24);this.ldp(12,13,x1+40);this.ldp(16,17,x1+56);
  this.srCombine(2,3,12,13,6,16,7,17,10,11,14,15,18,19,22,23,24,25,26,27,28,29,30,8,0,1,4,5);
  this.stp(2,3,x1+8);this.stp(6,7,x1+24);this.stp(12,13,x1+40);this.stp(16,17,x1+56);
  this.stp(10,11,x1+72);this.stp(18,19,x1+88);this.stp(14,15,x1+104);this.stp(22,23,x1+120);
  if(!(this.w20>64))return;
  // 128:
  this.recurse(32,128,64,-192);
  this.setupRecomb(128);
  if(this.w19===128){this.deinterleave();return;}
  this.srCombineFull(0);
  if(!(this.w20>128))return;
  // 256:
  this.recurse(64,256,128,-384);
  this.setupRecomb(256);
  if(this.w19===256){this.deinterleave();return;}
  this.srCombineFull(0);this.srCombineFull(64);
  if(!(this.w20>256))return;
  // 512:
  this.recurse(128,512,256,-768);
  this.setupRecomb(512);
  if(this.w19===512){this.deinterleave();return;}
  for(let w5=4;w5>0;w5--){this.srCombineFull(0);this.x1+=64;}
  if(!(this.w20>512))return;
  // 1024:
  this.recurse(256,768,512,-1536);
  this.setupRecomb(1024);
  if(this.w19===1024){this.deinterleave();return;}
  for(let w5=8;w5>0;w5--){this.srCombineFull(0);this.x1+=64;}
  if(!(this.w20>1024))return;
  // SR_TRANSFORM_DEF 2048 .. 131072
  for(let len=2048;len<=131072;len*=2){
   this.recurse(len/4,(len*4-len)/4,(len*2-len/2)/4,-(len*6+len/2)/4);
   this.setupRecomb(len);
   if(len===131072)break;
   if(this.w19===len){this.deinterleave();return;}
   for(let w5=len/128;w5>0;w5--){this.srCombineFull(0);this.x1+=64;}
   if(!(this.w20>len))return;
  }
  // SR_TRANSFORM_DEF 131072 has no `next`: it falls through into the deinterleave loop.
  this.deinterleave();
 }
 /** stp x20,x30; w20 = quarter; x1 += first; bl 32b; x1 += second; bl 32b; ldp x20,x30; x1 += back (all in floats). */
 private recurse(quarter:number,first:number,second:number,back:number){
  const saved=this.w20;this.w20=quarter;this.x1+=first;this.body();this.x1+=second;this.body();this.w20=saved;this.x1+=back;
 }
 /** fn(s, dst, src, stride): dst and src are interleaved complex floats (len complex values each). */
 run(dst:Float32Array,src:Float32Array){
  this.dst=dst;this.src=src;this.x1=0;this.x4=0;this.w19=this.len;this.w20=this.len;
  this.v.set(SUBADD,31*4);
  this.body();
 }
}
/** ff_tx_gen_ptwo_revtab with a gather map: fft_float_c's input permutation for its fft<n>_ns_float_c sub-transform. */
export function ptwoMap(n:number,inv:number):Int32Array{const map=new Int32Array(n);for(let i=0;i<n;i++)map[i]=-splitRadixPermutation(i,n,inv)&(n-1);return map;}
/**
 * fft_float_c over fft<n>_ns_float_c, the codelets -cpuflags 0 selects: the gather permutation, then the recursive split-radix
 * codelets of tx_template.c in place (fft4/fft8/fft16 and DECL_SR_CODELET with ff_tx_fft_sr_combine). Every TRANSFORM of tx_float.o
 * contracts its CMULs the same way: t1 = fma(a2.re, wre, wim*a2.im), t2 = fma(-a2.re, wim, wre*a2.im), t5 = fma(a3.re, wre, -(wim*a3.im)),
 * t6 = fma(a3.re, wim, wre*a3.im), with the inner products rounded; BF and BUTTERFLIES are single float additions.
 */
class CSplitRadix {
 private z!:Float32Array;
 constructor(readonly len:number,private readonly map:Int32Array){for(let size=8;size<=len;size*=2)splitRadixTable(size);}
 run(dst:Float32Array,src:Float32Array){
  const map=this.map;
  for(let i=0;i<this.len;i++){const j=map[i]!*2;dst[2*i]=src[j]!;dst[2*i+1]=src[j+1]!;}
  this.z=dst;this.fft(this.len,0);
 }
 /** fft<n>_ns on complex values starting at float offset `at`. */
 private fft(n:number,at:number){
  if(n===4)return this.fft4(at);
  if(n===8)return this.fft8(at);
  if(n===16)return this.fft16(at);
  this.fft(n/2,at);this.fft(n/4,at+n);this.fft(n/4,at+3*n/2);
  this.combine(at,splitRadixTable(n),n/8);
 }
 /** TRANSFORM(a0, a1, a2, a3, wre, wim) on float offsets. */
 private transform(a0:number,a1:number,a2:number,a3:number,wre:number,wim:number){
  const z=this.z,a2re=z[a2]!,a2im=z[a2+1]!,a3re=z[a3]!,a3im=z[a3+1]!;
  const t1=fmaf(a2re,wre,Math.fround(wim*a2im)),t2=fmaf(-a2re,wim,Math.fround(wre*a2im));
  const t5=fmaf(a3re,wre,-Math.fround(wim*a3im)),t6=fmaf(a3re,wim,Math.fround(wre*a3im));
  this.butterflies(a0,a1,a2,a3,t1,t2,t5,t6);
 }
 private butterflies(a0:number,a1:number,a2:number,a3:number,t1:number,t2:number,t5:number,t6:number){
  const z=this.z,r0=z[a0]!,i0=z[a0+1]!,r1=z[a1]!,i1=z[a1+1]!;
  const t3=Math.fround(t5-t1);t5=Math.fround(t5+t1);
  z[a2]=r0-t5;z[a0]=r0+t5;
  z[a3+1]=i1-t3;z[a1+1]=i1+t3;
  const t4=Math.fround(t2-t6);t6=Math.fround(t2+t6);
  z[a3]=r1-t4;z[a1]=r1+t4;
  z[a2+1]=i0-t6;z[a0+1]=i0+t6;
 }
 private fft4(at:number){
  const z=this.z,s0re=z[at]!,s0im=z[at+1]!,s1re=z[at+2]!,s1im=z[at+3]!,s2re=z[at+4]!,s2im=z[at+5]!,s3re=z[at+6]!,s3im=z[at+7]!;
  const t3=Math.fround(s0re-s1re),t1=Math.fround(s0re+s1re),t8=Math.fround(s3re-s2re),t6=Math.fround(s3re+s2re);
  z[at+4]=t1-t6;z[at]=t1+t6;
  const t4=Math.fround(s0im-s1im),t2=Math.fround(s0im+s1im),t7=Math.fround(s2im-s3im),t5=Math.fround(s2im+s3im);
  z[at+7]=t4-t8;z[at+3]=t4+t8;
  z[at+6]=t3-t7;z[at+2]=t3+t7;
  z[at+5]=t2-t5;z[at+1]=t2+t5;
 }
 private fft8(at:number){
  const z=this.z,c=splitRadixTable(8)[1]!;
  this.fft4(at);
  const s4re=z[at+8]!,s4im=z[at+9]!,s5re=z[at+10]!,s5im=z[at+11]!,s6re=z[at+12]!,s6im=z[at+13]!,s7re=z[at+14]!,s7im=z[at+15]!;
  const t1=Math.fround(s4re+s5re);z[at+10]=s4re-s5re;
  const t2=Math.fround(s4im+s5im);z[at+11]=s4im-s5im;
  const t5=Math.fround(s6re+s7re);z[at+14]=s6re-s7re;
  const t6=Math.fround(s6im+s7im);z[at+15]=s6im-s7im;
  this.butterflies(at,at+4,at+8,at+12,t1,t2,t5,t6);
  this.transform(at+2,at+6,at+10,at+14,c,c);
 }
 private fft16(at:number){
  const z=this.z,cos=splitRadixTable(16),c1=cos[1]!,c2=cos[2]!,c3=cos[3]!;
  this.fft8(at);this.fft4(at+16);this.fft4(at+24);
  this.butterflies(at,at+8,at+16,at+24,z[at+16]!,z[at+17]!,z[at+24]!,z[at+25]!);
  this.transform(at+4,at+12,at+20,at+28,c2,c2);
  this.transform(at+2,at+10,at+18,at+26,c1,c3);
  this.transform(at+6,at+14,at+22,at+30,c3,c1);
 }
 /** ff_tx_fft_sr_combine(z, cos, len) on complex z[0 .. 8len-1]: wim starts at cos + 2len - 7 and walks back 8 per iteration. */
 private combine(at:number,cos:Float32Array,len:number){
  const o1=4*len,o2=8*len,o3=12*len;let c=0,w=2*len-7,z=at;
  for(let i=0;i<len;i+=4){
   for(const [k,wk]of COMBINE_ORDER)this.transform(z+2*k,z+o1+2*k,z+o2+2*k,z+o3+2*k,cos[c+k]!,cos[w+wk]!);
   z+=16;c+=8;w-=8;
  }
 }
}
const COMBINE_ORDER:readonly (readonly [number,number])[]=[[0,7],[2,5],[4,3],[6,1],[1,6],[3,4],[5,2],[7,0]];
/** One AV_TX_FLOAT_RDFT context of length 2*n and scale 1, as af_atempo initialises it. */
export class FloatRdft {
 private readonly fft:NeonSplitRadix|CSplitRadix;private readonly fact:Float32Array;private readonly tcos:Float32Array;private readonly tsin:Float32Array;
 /** `n` is the sub-FFT length (af_atempo's window); `scalar` selects the -cpuflags 0 C codelets instead of fft_sr_float_neon. */
 constructor(readonly n:number,readonly inverse:boolean,readonly scalar=false){
  if(!Number.isInteger(n)||n<64||n>131072||(n&(n-1))!==0)throw new RangeError(`Unsupported RDFT sub-transform length ${n}`);
  this.fft=scalar?new CSplitRadix(n,ptwoMap(n,inverse?1:0)):new NeonSplitRadix(n,splitRadixMap(n,inverse?1:0));
  const len=2*n,len4=len/4,f=2*Math.PI/len,m=inverse?2:1,inv=inverse?1:0;
  this.fact=Float32Array.of((inverse?0.5:1)*m,inverse?0.5*m:m,m,-m,0.5*m,-0.5*m,(0.5-inv)*m,-(0.5-inv)*m);
  this.tcos=new Float32Array(len4);this.tsin=new Float32Array(len4);
  for(let i=0;i<len4;i++){this.tcos[i]=Math.cos(i*f);this.tsin[i]=Math.fround(Math.cos(((len-i*4)/4)*f))*(inverse?1:-1);}
 }
 /** The AVTXContext.exp table (8 factors, len/4 cosines, len/4 sines) for comparison with the reference. */
 table():Float32Array{const out=new Float32Array(8+this.n);out.set(this.fact);out.set(this.tcos,8);out.set(this.tsin,8+this.n/2);return out;}
 /** The sub-FFT input map for comparison with the reference. */
 map():Int32Array{return this.scalar?ptwoMap(this.n,this.inverse?1:0):splitRadixMap(this.n,this.inverse?1:0);}
 private butterflies(data:Float32Array){
  const len2=this.n,len4=len2/2,fact=this.fact,tcos=this.tcos,tsin=this.tsin;
  for(let i=1;i<len4;i++){
   const a=2*i,b=2*(len2-i);
   const t0re=Math.fround(fact[4]!*Math.fround(data[a]!+data[b]!)),t0im=Math.fround(fact[5]!*Math.fround(data[a+1]!-data[b+1]!));
   const t1re=Math.fround(fact[6]!*Math.fround(data[a+1]!+data[b+1]!)),t1im=Math.fround(Math.fround(data[a]!-data[b]!)*fact[7]!);
   const c=tcos[i]!,s=tsin[i]!;
   const t2re=fmaf(t1re,c,-Math.fround(s*t1im)),t2im=fmaf(t1re,s,Math.fround(t1im*c));
   data[a]=t0re+t2re;data[a+1]=t2im-t0im;data[b]=t0re-t2re;data[b+1]=t0im+t2im;
  }
 }
 /** r2c: `input` holds 2n reals, `output` receives n+1 complex values (2n+2 floats). */
 forward(output:Float32Array,input:Float32Array){
  if(this.inverse)throw new Error('forward() on an inverse RDFT');
  const n=this.n,fact=this.fact;
  this.fft.run(output,input);
  const re=output[0]!,im=output[1]!,sum=Math.fround(re+im),diff=Math.fround(re-im);
  output[0]=sum*fact[0]!;output[1]=diff*fact[1]!;
  output[n]=fact[2]!*output[n]!;output[n+1]=fact[3]!*output[n+1]!;
  this.butterflies(output);
  output[2*n]=output[1]!;output[1]=0;output[2*n+1]=0;
 }
 /** c2r: `input` holds n+1 complex values and is modified like the C code's; `output` receives 2n reals. */
 backward(output:Float32Array,input:Float32Array){
  if(!this.inverse)throw new Error('backward() on a forward RDFT');
  const n=this.n,fact=this.fact;
  const last=input[2*n]!,first=input[0]!,sum=Math.fround(last+first),diff=Math.fround(first-last);
  input[0]=sum*fact[0]!;input[1]=diff*fact[1]!;
  input[n]=fact[2]!*input[n]!;input[n+1]=fact[3]!*input[n+1]!;
  this.butterflies(input);
  this.fft.run(output,input);
 }
}
