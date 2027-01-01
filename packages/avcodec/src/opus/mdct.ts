// SPDX-License-Identifier: LGPL-2.1-or-later
// The inverse MDCT of the Opus CELT decoder: av_tx AV_TX_FLOAT_MDCT of 15*2^n points with scale -1/32768, as
// av_tx_init selects it on darwin-arm64 (ff_tx_mdct_pfa_15xM_inv_float_c over the preshuffled in-place 4- to 32-point
// NEON FFTs), adapted from FFmpeg 9.0.2 libavutil/tx.c (mulinv, ff_tx_gen_compound_mapping, parity_revtab_generator),
// libavutil/tx_priv.h (TX_EMBED_INPUT_PFA_MAP) and libavutil/tx_template.c (ff_tx_init_tab_53, fft3, DECL_FFT5, fft15,
// ff_tx_mdct_pfa_init, ff_tx_mdct_gen_exp, DECL_COMP_IMDCT). Copyright (c) Lynne. See ../../NOTICE-OPUS.
//
// The C parts follow tx_float.o (Apple clang -O3, -ffp-contract=on): every CMUL/SMUL computes its first product fused
// and the second one rounded (re = fma(a.re, b.re, -(a.im*b.im)), im = fma(a.re, b.im, +/-(a.im*b.re))), the fft3
// twiddle products are separate statements (rounded), and every other operation rounds once to binary32.
import {NeonSplitRadix,fma32,splitRadixMap} from '@edge-ffmpeg/swresample';

const fr=Math.fround;
/** ff_tx_tab_53_float: RESCALE(cos/sin(...)) of the pinned host, rounded to float. */
const TAB53=Float32Array.of(Math.cos(2*Math.PI/5),Math.cos(2*Math.PI/5),Math.cos(2*Math.PI/10),Math.cos(2*Math.PI/10),
 Math.sin(2*Math.PI/5),Math.sin(2*Math.PI/5),Math.sin(2*Math.PI/10),Math.sin(2*Math.PI/10),
 Math.cos(2*Math.PI/12),Math.cos(2*Math.PI/12),Math.cos(2*Math.PI/6),Math.cos(8*Math.PI/6));
/** The fft5 output orders of fft5_m1, fft5_m2 and fft5_m3. */
const FFT5_ORDERS=[[0,6,12,3,9],[10,1,7,13,4],[5,11,2,8,14]] as const;

function mulinv(nIn:number,m:number):number{const n=nIn%m;for(let x=1;x<m;x++)if((n*x)%m===1)return x;throw new RangeError('mulinv');}

/** One inverse MDCT context (AVTXContext with its sub-transform). */
export class Mdct15 {
 /** L: the av_tx length (output samples); len2 = L/2 complex points = 15*m. */
 readonly len:number;private readonly m:number;
 private readonly inMap:Int32Array;private readonly outMap:Int32Array;private readonly subMap:Int32Array;
 private readonly exp:Float32Array;private readonly tmp:Float32Array;private readonly fft:NeonSplitRadix;
 private readonly row:Float32Array;private readonly fftIn=new Float32Array(30);private readonly fftTmp=new Float32Array(30);
 constructor(len:number,scale:number){
  this.len=len;
  const len2=len>>1,m=len2/15;
  if(!Number.isInteger(m)||![4,8,16,32].includes(m))throw new RangeError(`Unsupported 15xM inverse MDCT length ${len}`);
  this.m=m;
  // The sub-transform: ff_tx_gen_split_radix_parity_revtab(inv 1, basis 8, no dual stride) with a scatter map.
  const gather=splitRadixMap(m,1),scatter=new Int32Array(m);
  for(let i=0;i<m;i++)scatter[gather[i]!]=i;
  this.subMap=scatter;
  const identity=new Int32Array(m);for(let i=0;i<m;i++)identity[i]=i;
  this.fft=new NeonSplitRadix(m,identity);
  // ff_tx_gen_compound_mapping(s, NULL, inv 1, 15, m): the Ruritanian input map and the CRT output map.
  const n=15,total=n*m,mInv=mulinv(m,n),nInv=mulinv(n,m);
  const inMap=new Int32Array(total),outMap=new Int32Array(total);
  for(let j=0;j<m;j++)for(let i=0;i<n;i++){
   inMap[j*n+i]=(i*m+j*n)%total;
   outMap[(i*m*mInv+j*n*nInv)%total]=i*m+j;
  }
  for(let i=0;i<m;i++){const at=i*n+1;for(let j=0;j<(n-1)>>1;j++){const a=inMap[at+j]!;inMap[at+j]=inMap[at+n-j-2]!;inMap[at+n-j-2]=a;}}
  // TX_EMBED_INPUT_PFA_MAP(map, 15m, 3, 5)
  const block=new Int32Array(15);
  for(let k=0;k<total;k+=15){
   block.set(inMap.subarray(k,k+15));
   for(let mm=0;mm<5;mm++)for(let nn=0;nn<3;nn++)inMap[k+mm*3+nn]=block[(mm*3+nn*5)%15]!;
  }
  // ff_tx_mdct_gen_exp(s, map): theta = len2 + 1/8 for the negative scale, |scale| square-rooted in double.
  const exp=new Float32Array(4*len2),root=Math.sqrt(Math.abs(fr(scale))),theta=(fr(scale)<0?len2:0)+1/8;
  for(let i=0;i<len2;i++){const alpha=Math.PI/2*(i+theta)/len2;exp[2*(len2+i)]=Math.cos(alpha)*root;exp[2*(len2+i)+1]=Math.sin(alpha)*root;}
  for(let i=0;i<len2;i++){exp[2*i]=exp[2*(len2+inMap[i]!)]!;exp[2*i+1]=exp[2*(len2+inMap[i]!)+1]!;}
  this.exp=exp;
  for(let i=0;i<total;i++)inMap[i]=inMap[i]!<<1;
  this.inMap=inMap;this.outMap=outMap;
  this.tmp=new Float32Array(2*total);this.row=new Float32Array(2*m);
 }
 /** fft3(out, in, stride): in/out are complex indices into `input` and `output`. */
 private static fft3(output:Float32Array,outAt:number,input:Float32Array,inAt:number,stride:number):void{
  const i0r=input[2*inAt]!,i0i=input[2*inAt+1]!,i1r=input[2*inAt+2]!,i1i=input[2*inAt+3]!,i2r=input[2*inAt+4]!,i2i=input[2*inAt+5]!;
  let t1r=fr(i1i-i2i),t2i=fr(i1i+i2i),t1i=fr(i1r-i2r),t2r=fr(i1r+i2r);
  output[2*outAt]=fr(i0r+t2r);output[2*outAt+1]=fr(i0i+t2i);
  t1r=fr(TAB53[8]!*t1r);t1i=fr(TAB53[9]!*t1i);t2r=fr(TAB53[10]!*t2r);t2i=fr(TAB53[10]!*t2i);
  const o1=2*(outAt+stride),o2=2*(outAt+2*stride);
  output[o1]=fr(fr(i0r-t2r)+t1r);output[o1+1]=fr(fr(i0i-t2i)-t1i);
  output[o2]=fr(fr(i0r-t2r)-t1r);output[o2+1]=fr(fr(i0i-t2i)+t1i);
 }
 /** DECL_FFT5 with the output order d: writes out[d[k]*stride] (complex) from in[0..4] at inAt. */
 private static fft5(output:Float32Array,outAt:number,input:Float32Array,inAt:number,stride:number,d:readonly number[]):void{
  const at=2*inAt,dcr=input[at]!,dci=input[at+1]!;
  const i1r=input[at+2]!,i1i=input[at+3]!,i2r=input[at+4]!,i2i=input[at+5]!,i3r=input[at+6]!,i3i=input[at+7]!,i4r=input[at+8]!,i4i=input[at+9]!;
  const t1i=fr(i1r-i4r),t0r=fr(i1r+i4r),t1r=fr(i1i-i4i),t0i=fr(i1i+i4i);
  const t3i=fr(i2r-i3r),t2r=fr(i2r+i3r),t3r=fr(i2i-i3i),t2i=fr(i2i+i3i);
  const put=(k:number,re:number,im:number)=>{const o=2*(outAt+d[k]!*stride);output[o]=re;output[o+1]=im;};
  put(0,fr(fr(dcr+t0r)+t2r),fr(fr(dci+t0i)+t2i));
  const c0=TAB53[0]!,c2=TAB53[2]!,s4=TAB53[4]!,s6=TAB53[6]!;
  // SMUL(t4, t0, tab0, tab2, t2, t0) and CMUL(t5, t1, tab4, tab6, t3, t1).
  const t4r=fma32(c0,t2r,-fr(c2*t0r)),u0r=fma32(c0,t0r,-fr(c2*t2r));
  const t4i=fma32(c0,t2i,-fr(c2*t0i)),u0i=fma32(c0,t0i,-fr(c2*t2i));
  const t5r=fma32(s4,t3r,-fr(s6*t1r)),u1r=fma32(s4,t1r,fr(s6*t3r));
  const t5i=fma32(s4,t3i,-fr(s6*t1i)),u1i=fma32(s4,t1i,fr(s6*t3i));
  const z0r=fr(u0r-u1r),z3r=fr(u0r+u1r),z0i=fr(u0i-u1i),z3i=fr(u0i+u1i);
  const z2r=fr(t4r-t5r),z1r=fr(t4r+t5r),z2i=fr(t4i-t5i),z1i=fr(t4i+t5i);
  put(1,fr(dcr+z3r),fr(dci+z0i));
  put(2,fr(dcr+z2r),fr(dci+z1i));
  put(3,fr(dcr+z1r),fr(dci+z2i));
  put(4,fr(dcr+z0r),fr(dci+z3i));
 }
 /** imdct_fn(s, dst + dstAt, src + srcAt, stride * sizeof(float)): `len` samples from `len` coefficients read every `stride`. */
 run(dst:Float32Array,dstAt:number,src:Float32Array,srcAt:number,stride:number):void{
  const len2=this.len>>1,len4=this.len>>2,m=this.m,exp=this.exp,tmp=this.tmp,inMap=this.inMap,outMap=this.outMap,subMap=this.subMap;
  const in2=srcAt+(15*m*2-1)*stride,fftIn=this.fftIn,fftTmp=this.fftTmp;
  for(let i=0,g=0;i<len2;i+=15,g++){
   for(let j=0;j<15;j++){
    const k=inMap[i+j]!,re=src[in2-k*stride]!,im=src[srcAt+k*stride]!,er=exp[2*(i+j)]!,ei=exp[2*(i+j)+1]!;
    fftIn[2*j]=fma32(re,er,-fr(im*ei));
    fftIn[2*j+1]=fma32(re,ei,fr(im*er));
   }
   // fft15: five fft3 into tmp[i + 5*k], then fft5_m1/m2/m3 to s->tmp + sub_map[g] with stride m.
   for(let q=0;q<5;q++)Mdct15.fft3(fftTmp,q,fftIn,q*3,5);
   const base=subMap[g]!;
   for(let q=0;q<3;q++)Mdct15.fft5(tmp,base,fftTmp,q*5,m,FFT5_ORDERS[q]!);
  }
  const row=this.row;
  for(let i=0;i<15;i++){
   const view=tmp.subarray(2*m*i,2*m*(i+1));
   row.set(view);
   this.fft.runSmall(view,row);
  }
  const post=2*len2;
  for(let i=0;i<len4;i++){
   const i0=len4+i,i1=len4-i-1,s0=outMap[i0]!,s1=outMap[i1]!;
   const a1r=tmp[2*s1+1]!,a1i=tmp[2*s1]!,a0r=tmp[2*s0+1]!,a0i=tmp[2*s0]!;
   const e1r=exp[post+2*i1]!,e1i=exp[post+2*i1+1]!,e0r=exp[post+2*i0]!,e0i=exp[post+2*i0+1]!;
   // CMUL(z[i1].re, z[i0].im, src1.re, src1.im, exp[i1].im, exp[i1].re) and the same for i0.
   dst[dstAt+2*i1]=fma32(a1r,e1i,-fr(a1i*e1r));
   dst[dstAt+2*i0+1]=fma32(a1r,e1r,fr(a1i*e1i));
   dst[dstAt+2*i0]=fma32(a0r,e0i,-fr(a0i*e0r));
   dst[dstAt+2*i1+1]=fma32(a0r,e0r,fr(a0i*e0i));
  }
 }
}
