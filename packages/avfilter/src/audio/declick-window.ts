/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavutil/tx.c (split_radix_permutation,
 * ff_tx_gen_ptwo_revtab), libavutil/tx_template.c (the ff_tx_tab_<len> split-radix tables, ff_tx_fft, the fft<n>_ns codelets,
 * ff_tx_fft_sr_combine, ff_tx_rdft_init and the DECL_RDFT r2c/c2r bodies) built as tx_double.o, and the window_func_lut block of
 * libavfilter/af_adeclick.c config_input. See packages/avfilter/NOTICE-ADECLICK.
 *
 * af_adeclick builds its overlap-add window by convolving two rectangles through AV_TX_DOUBLE_RDFT. Double transforms have no
 * aarch64 assembly, so the pinned reference runs the C codelets: fft_double_c (the ptwo gather) over fft<n>_ns_double_c with the
 * rdft_r2c/rdft_c2r_double_c wrappers. tx_double.o (Apple clang, -ffp-contract=on) contracts every CMUL to one product and one
 * fused multiply-add, exactly as tx_float.o does; every other operation is one IEEE double operation. The cosine tables call
 * libsystem_m cos(), reproduced by darwinCos.
 */
import {darwinCos,darwinFma as fma,ptwoMap} from '@edge-ffmpeg/swresample';
const tables=new Map<number,Float64Array>();
/** ff_tx_tab_<len>_double: cos(i*2*M_PI/len) for i < len/4, then a zero. */
function splitRadixTable(len:number):Float64Array {
  let table=tables.get(len);
  if(!table){const freq=2*Math.PI/len;table=new Float64Array(len/4+1);for(let i=0;i<len/4;i++)table[i]=darwinCos(i*freq);tables.set(len,table);}
  return table;
}
const COMBINE_ORDER:readonly (readonly [number,number])[]=[[0,7],[2,5],[4,3],[6,1],[1,6],[3,4],[5,2],[7,0]];
/** fft_double_c over fft<n>_ns_double_c: the gather permutation, then the split-radix codelets in place on interleaved complex data. */
class DoubleSplitRadix {
  private z:Float64Array=new Float64Array(0);
  private readonly map:Int32Array;
  constructor(readonly len:number,inverse:boolean){this.map=ptwoMap(len,inverse?1:0);for(let size=8;size<=len;size*=2)splitRadixTable(size);}
  run(dst:Float64Array,src:Float64Array):void {
    const map=this.map;
    for(let i=0;i<this.len;i++){const j=map[i]!*2;dst[2*i]=src[j]!;dst[2*i+1]=src[j+1]!;}
    this.z=dst;this.fft(this.len,0);
  }
  private fft(n:number,at:number):void {
    if(n===2)return this.fft2(at);
    if(n===4)return this.fft4(at);
    if(n===8)return this.fft8(at);
    if(n===16)return this.fft16(at);
    this.fft(n/2,at);this.fft(n/4,at+n);this.fft(n/4,at+3*n/2);
    this.combine(at,splitRadixTable(n),n/8);
  }
  /** TRANSFORM: CMUL(t1, t2, a2, wre, -wim) and CMUL(t5, t6, a3, wre, wim) with the contractions of tx_double.o. */
  private transform(a0:number,a1:number,a2:number,a3:number,wre:number,wim:number):void {
    const z=this.z,a2re=z[a2]!,a2im=z[a2+1]!,a3re=z[a3]!,a3im=z[a3+1]!;
    const t1=fma(a2re,wre,wim*a2im),t2=fma(-a2re,wim,wre*a2im);
    const t5=fma(a3re,wre,-(wim*a3im)),t6=fma(a3re,wim,wre*a3im);
    this.butterflies(a0,a1,a2,a3,t1,t2,t5,t6);
  }
  private butterflies(a0:number,a1:number,a2:number,a3:number,t1:number,t2:number,t5:number,t6:number):void {
    const z=this.z,r0=z[a0]!,i0=z[a0+1]!,r1=z[a1]!,i1=z[a1+1]!;
    const t3=t5-t1;t5=t5+t1;
    z[a2]=r0-t5;z[a0]=r0+t5;
    z[a3+1]=i1-t3;z[a1+1]=i1+t3;
    const t4=t2-t6;t6=t2+t6;
    z[a3]=r1-t4;z[a1]=r1+t4;
    z[a2+1]=i0-t6;z[a0+1]=i0+t6;
  }
  private fft2(at:number):void {
    const z=this.z,r0=z[at]!,i0=z[at+1]!,r1=z[at+2]!,i1=z[at+3]!;
    z[at]=r0+r1;z[at+1]=i0+i1;z[at+2]=r0-r1;z[at+3]=i0-i1;
  }
  private fft4(at:number):void {
    const z=this.z,s0re=z[at]!,s0im=z[at+1]!,s1re=z[at+2]!,s1im=z[at+3]!,s2re=z[at+4]!,s2im=z[at+5]!,s3re=z[at+6]!,s3im=z[at+7]!;
    const t3=s0re-s1re,t1=s0re+s1re,t8=s3re-s2re,t6=s3re+s2re;
    z[at+4]=t1-t6;z[at]=t1+t6;
    const t4=s0im-s1im,t2=s0im+s1im,t7=s2im-s3im,t5=s2im+s3im;
    z[at+7]=t4-t8;z[at+3]=t4+t8;
    z[at+6]=t3-t7;z[at+2]=t3+t7;
    z[at+5]=t2-t5;z[at+1]=t2+t5;
  }
  private fft8(at:number):void {
    const z=this.z,c=splitRadixTable(8)[1]!;
    this.fft4(at);
    const s4re=z[at+8]!,s4im=z[at+9]!,s5re=z[at+10]!,s5im=z[at+11]!,s6re=z[at+12]!,s6im=z[at+13]!,s7re=z[at+14]!,s7im=z[at+15]!;
    const t1=s4re+s5re;z[at+10]=s4re-s5re;
    const t2=s4im+s5im;z[at+11]=s4im-s5im;
    const t5=s6re+s7re;z[at+14]=s6re-s7re;
    const t6=s6im+s7im;z[at+15]=s6im-s7im;
    this.butterflies(at,at+4,at+8,at+12,t1,t2,t5,t6);
    this.transform(at+2,at+6,at+10,at+14,c,c);
  }
  private fft16(at:number):void {
    const z=this.z,cos=splitRadixTable(16),c1=cos[1]!,c2=cos[2]!,c3=cos[3]!;
    this.fft8(at);this.fft4(at+16);this.fft4(at+24);
    this.butterflies(at,at+8,at+16,at+24,z[at+16]!,z[at+17]!,z[at+24]!,z[at+25]!);
    this.transform(at+4,at+12,at+20,at+28,c2,c2);
    this.transform(at+2,at+10,at+18,at+26,c1,c3);
    this.transform(at+6,at+14,at+22,at+30,c3,c1);
  }
  /** ff_tx_fft_sr_combine(z, cos, len) on complex z[0 .. 8len-1]. */
  private combine(at:number,cos:Float64Array,len:number):void {
    const o1=4*len,o2=8*len,o3=12*len;let c=0,w=2*len-7,z=at;
    for(let i=0;i<len;i+=4){
      for(const [k,wk]of COMBINE_ORDER)this.transform(z+2*k,z+o1+2*k,z+o2+2*k,z+o3+2*k,cos[c+k]!,cos[w+wk]!);
      z+=16;c+=8;w-=8;
    }
  }
}
/** One AV_TX_DOUBLE_RDFT context (ff_tx_rdft_init) of power-of-two length `len` >= 8 with the given scale. */
export class DoubleRdft {
  private readonly fft:DoubleSplitRadix;private readonly fact:Float64Array;private readonly tcos:Float64Array;private readonly tsin:Float64Array;
  constructor(readonly len:number,readonly inverse:boolean,scale:number){
    if(!Number.isInteger(len)||len<8||len>262144||(len&(len-1))!==0)throw new RangeError(`Unsupported RDFT length ${len}`);
    this.fft=new DoubleSplitRadix(len>>1,inverse);
    const inv=inverse?1:0,m=inverse?2*scale:scale,f=2*Math.PI/len,len4=len/4;
    this.fact=Float64Array.of((inverse?0.5:1)*m,inverse?0.5*m:m,m,-m,0.5*m,-0.5*m,(0.5-inv)*m,-(0.5-inv)*m);
    this.tcos=new Float64Array(len4);this.tsin=new Float64Array(len4);
    for(let i=0;i<len4;i++){this.tcos[i]=darwinCos(i*f);this.tsin[i]=darwinCos(((len-i*4)/4)*f)*(inverse?1:-1);}
  }
  /** The loop shared by both directions, on len/2+1 interleaved complex values. */
  private butterflies(data:Float64Array):void {
    const len2=this.len>>1,len4=this.len>>2,fact=this.fact;
    for(let i=1;i<len4;i++){
      const a=2*i,b=2*(len2-i);
      const t0re=fact[4]!*(data[a]!+data[b]!),t0im=fact[5]!*(data[a+1]!-data[b+1]!);
      const t1re=fact[6]!*(data[a+1]!+data[b+1]!),t1im=(data[a]!-data[b]!)*fact[7]!;
      const c=this.tcos[i]!,s=this.tsin[i]!;
      const t2re=fma(t1re,c,-(s*t1im)),t2im=fma(t1re,s,t1im*c);
      data[a]=t0re+t2re;data[a+1]=t2im-t0im;data[b]=t0re-t2re;data[b+1]=t2im+t0im;
    }
  }
  private edges(data:Float64Array):void {
    const len4=this.len>>2,fact=this.fact,re=data[0]!;
    data[0]=re+data[1]!;data[1]=re-data[1]!;
    data[0]=fact[0]!*data[0]!;data[1]=fact[1]!*data[1]!;
    data[2*len4]=fact[2]!*data[2*len4]!;data[2*len4+1]=fact[3]!*data[2*len4+1]!;
  }
  /** rdft_r2c_double_c: `input` holds len reals; `output` (len+2 doubles) receives len/2+1 complex values. */
  forward(output:Float64Array,input:Float64Array):void {
    if(this.inverse)throw new Error('forward() on an inverse RDFT');
    const len2=this.len>>1;
    this.fft.run(output,input);
    this.edges(output);this.butterflies(output);
    output[2*len2]=output[1]!;output[1]=0;output[2*len2+1]=0;
  }
  /** rdft_c2r_double_c: `input` (len/2+1 complex values) is modified like the C code's; `output` receives len reals. */
  backward(output:Float64Array,input:Float64Array):void {
    if(!this.inverse)throw new Error('backward() on a forward RDFT');
    input[1]=input[this.len]!;
    this.edges(input);this.butterflies(input);
    this.fft.run(output,input);
  }
}
/** config_input's window_func_lut: the circular convolution of a (window - hop)-sample and a hop-sample rectangle through a
 * tx_size-point RDFT pair (tx_size = 1 << (32 - clz(window))), scaled by 1 / (window - hop). The complex products contract as
 * af_adeclick.o does: re = fma(re0, re1, -(im0*im1)), im = fma(re0, im1, im0*re1). */
export function declickWindow(windowSize:number,hopSize:number):Float64Array {
  const txSize=2**(32-Math.clz32(windowSize));
  const forward=new DoubleRdft(txSize,false,1),inverse=new DoubleRdft(txSize,true,1/txSize);
  const in0=new Float64Array(txSize+2),in1=new Float64Array(txSize+2),out0=new Float64Array(txSize+2),out1=new Float64Array(txSize+2);
  in0.fill(1,0,windowSize-hopSize);in1.fill(1,0,hopSize);
  forward.forward(out0,in0);forward.forward(out1,in1);
  for(let n=0;n<=txSize/2;n++){
    const re0=out0[2*n]!,im0=out0[2*n+1]!,re1=out1[2*n]!,im1=out1[2*n+1]!;
    in0[2*n]=fma(re0,re1,-(im0*im1));in0[2*n+1]=fma(re0,im1,im0*re1);
  }
  inverse.backward(out0,in0);
  const scale=1/(windowSize-hopSize),lut=new Float64Array(windowSize);
  for(let n=0;n<windowSize;n++)lut[n]=out0[n]!*scale;
  return lut;
}
