// Float Layer III DSP of the pinned FFmpeg 9.0.2: libavcodec/dct32_template.c
// (DCT32_FLOAT), mpegaudiodsp_template.c (USE_FLOATS), the float paths of
// mpegaudiodec_template.c and aarch64/mpegaudiodsp_neon.S. LGPL-2.1-or-later.
// Every multiply/add pair the darwin-arm64 reference contracts to FMADD/FMSUB
// (or FMLA/FMLS) uses fmaf; every other operation rounds to binary32 alone.
import {fmaf} from './fmaf.js';
const f=Math.fround;
const MDCT_HALF=20;

const COS0_0=f(0.50060299823519630134/2),COS0_1=f(0.50547095989754365998/2),COS0_2=f(0.51544730992262454697/2),COS0_3=f(0.53104259108978417447/2),
 COS0_4=f(0.55310389603444452782/2),COS0_5=f(0.58293496820613387367/2),COS0_6=f(0.62250412303566481615/2),COS0_7=f(0.67480834145500574602/2),
 COS0_8=f(0.74453627100229844977/2),COS0_9=f(0.83934964541552703873/2),COS0_10=f(0.97256823786196069369/2),COS0_11=f(1.16943993343288495515/4),
 COS0_12=f(1.48416461631416627724/4),COS0_13=f(2.05778100995341155085/8),COS0_14=f(3.40760841846871878570/8),COS0_15=f(10.19000812354805681150/32),
 COS1_0=f(0.50241928618815570551/2),COS1_1=f(0.52249861493968888062/2),COS1_2=f(0.56694403481635770368/2),COS1_3=f(0.64682178335999012954/2),
 COS1_4=f(0.78815462345125022473/2),COS1_5=f(1.06067768599034747134/4),COS1_6=f(1.72244709823833392782/4),COS1_7=f(5.10114861868916385802/16),
 COS2_0=f(0.50979557910415916894/2),COS2_1=f(0.60134488693504528054/2),COS2_2=f(0.89997622313641570463/2),COS2_3=f(2.56291544774150617881/8),
 COS3_0=f(0.54119610014619698439/2),COS3_1=f(1.30656296487637652785/4),COS4_0=f(Math.SQRT1_2/2);

/** ff_dct32_float: out[0..31] from tab[0..31]; MULH3(x,c,s) = (s*c)*x. */
export function dct32Float(out:Float32Array,outOffset:number,tab:Float32Array,tabOffset:number):void{
 const v=new Float64Array(32);
 const t=(i:number)=>tab[tabOffset+i]!;
 const bf0=(a:number,b:number,c:number,s:number)=>{const x=t(a),y=t(b);v[a]=f(x+y);v[b]=f(f(f(s*c))*f(x-y));};
 const bf=(a:number,b:number,c:number,s:number)=>{const x=v[a]!,y=v[b]!;v[a]=f(x+y);v[b]=f(f(s*c)*f(x-y));};
 const bf1=(a:number,b:number,c:number,d:number)=>{bf(a,b,COS4_0,2);bf(c,d,-COS4_0,2);v[c]=f(v[c]!+v[d]!);};
 const bf2=(a:number,b:number,c:number,d:number)=>{bf(a,b,COS4_0,2);bf(c,d,-COS4_0,2);v[c]=f(v[c]!+v[d]!);v[a]=f(v[a]!+v[c]!);v[c]=f(v[c]!+v[b]!);v[b]=f(v[b]!+v[d]!);};
 const add=(a:number,b:number)=>{v[a]=f(v[a]!+v[b]!);};
 bf0(0,31,COS0_0,2);bf0(15,16,COS0_15,32);bf(0,15,COS1_0,2);bf(16,31,-COS1_0,2);
 bf0(7,24,COS0_7,2);bf0(8,23,COS0_8,2);bf(7,8,COS1_7,16);bf(23,24,-COS1_7,16);
 bf(0,7,COS2_0,2);bf(8,15,-COS2_0,2);bf(16,23,COS2_0,2);bf(24,31,-COS2_0,2);
 bf0(3,28,COS0_3,2);bf0(12,19,COS0_12,4);bf(3,12,COS1_3,2);bf(19,28,-COS1_3,2);
 bf0(4,27,COS0_4,2);bf0(11,20,COS0_11,4);bf(4,11,COS1_4,2);bf(20,27,-COS1_4,2);
 bf(3,4,COS2_3,8);bf(11,12,-COS2_3,8);bf(19,20,COS2_3,8);bf(27,28,-COS2_3,8);
 bf(0,3,COS3_0,2);bf(4,7,-COS3_0,2);bf(8,11,COS3_0,2);bf(12,15,-COS3_0,2);bf(16,19,COS3_0,2);bf(20,23,-COS3_0,2);bf(24,27,COS3_0,2);bf(28,31,-COS3_0,2);
 bf0(1,30,COS0_1,2);bf0(14,17,COS0_14,8);bf(1,14,COS1_1,2);bf(17,30,-COS1_1,2);
 bf0(6,25,COS0_6,2);bf0(9,22,COS0_9,2);bf(6,9,COS1_6,4);bf(22,25,-COS1_6,4);
 bf(1,6,COS2_1,2);bf(9,14,-COS2_1,2);bf(17,22,COS2_1,2);bf(25,30,-COS2_1,2);
 bf0(2,29,COS0_2,2);bf0(13,18,COS0_13,8);bf(2,13,COS1_2,2);bf(18,29,-COS1_2,2);
 bf0(5,26,COS0_5,2);bf0(10,21,COS0_10,2);bf(5,10,COS1_5,4);bf(21,26,-COS1_5,4);
 bf(2,5,COS2_2,2);bf(10,13,-COS2_2,2);bf(18,21,COS2_2,2);bf(26,29,-COS2_2,2);
 bf(1,2,COS3_1,4);bf(5,6,-COS3_1,4);bf(9,10,COS3_1,4);bf(13,14,-COS3_1,4);bf(17,18,COS3_1,4);bf(21,22,-COS3_1,4);bf(25,26,COS3_1,4);bf(29,30,-COS3_1,4);
 bf1(0,1,2,3);bf2(4,5,6,7);bf1(8,9,10,11);bf2(12,13,14,15);bf1(16,17,18,19);bf2(20,21,22,23);bf1(24,25,26,27);bf2(28,29,30,31);
 add(8,12);add(12,10);add(10,14);add(14,9);add(9,13);add(13,11);add(11,15);
 const o=outOffset;
 out[o]=v[0]!;out[o+16]=v[1]!;out[o+8]=v[2]!;out[o+24]=v[3]!;out[o+4]=v[4]!;out[o+20]=v[5]!;out[o+12]=v[6]!;out[o+28]=v[7]!;
 out[o+2]=v[8]!;out[o+18]=v[9]!;out[o+10]=v[10]!;out[o+26]=v[11]!;out[o+6]=v[12]!;out[o+22]=v[13]!;out[o+14]=v[14]!;out[o+30]=v[15]!;
 add(24,28);add(28,26);add(26,30);add(30,25);add(25,29);add(29,27);add(27,31);
 out[o+1]=f(v[16]!+v[24]!);out[o+17]=f(v[17]!+v[25]!);out[o+9]=f(v[18]!+v[26]!);out[o+25]=f(v[19]!+v[27]!);
 out[o+5]=f(v[20]!+v[28]!);out[o+21]=f(v[21]!+v[29]!);out[o+13]=f(v[22]!+v[30]!);out[o+29]=f(v[23]!+v[31]!);
 out[o+3]=f(v[24]!+v[20]!);out[o+19]=f(v[25]!+v[21]!);out[o+11]=f(v[26]!+v[22]!);out[o+27]=f(v[27]!+v[23]!);
 out[o+7]=f(v[28]!+v[18]!);out[o+23]=f(v[29]!+v[19]!);out[o+15]=f(v[30]!+v[17]!);out[o+31]=v[31]!;
}

const C1=f(0.98480775301220805936/2),C2=f(0.93969262078590838405/2),C3=f(0.86602540378443864676/2),C4=f(0.76604444311897803520/2),
 C5=f(0.64278760968653932632/2),C7=f(0.34202014332566873304/2),C8=f(0.17364817766693034885/2);
const icos36=Float32Array.of(0.50190991877167369479,0.51763809020504152469,0.55168895948124587824,0.61038729438072803416,0.70710678118654752439,0.87172339781054900991,1.18310079157624925896,1.93185165257813657349,5.73685662283492756461);
const icos36h=Float32Array.of(0.50190991877167369479/2,0.51763809020504152469/2,0.55168895948124587824/2,0.61038729438072803416/2,0.70710678118654752439/2,0.87172339781054900991/2,1.18310079157624925896/4,1.93185165257813657349/4);
const tmp=new Float64Array(18);
/** imdct36: in[] is modified in place like the C; out stride is SBLIMIT. */
function imdct36(out:Float32Array,o:number,buf:Float32Array,b:number,input:Float32Array,n:number,win:Float32Array):void{
 for(let i=17;i>=1;i--)input[n+i]=f(input[n+i]!+input[n+i-1]!);
 for(let i=17;i>=3;i-=2)input[n+i]=f(input[n+i]!+input[n+i-2]!);
 for(let j=0;j<2;j++){
  const x=(k:number)=>input[n+j+k]!;
  let t2=f(f(x(8)+x(16))-x(4));
  let t3=fmaf(x(12),0.5,x(0));
  let t1=f(x(0)-x(12));
  tmp[j+6]=fmaf(-t2,0.5,t1);
  tmp[j+16]=f(t1+t2);
  let t0=f(f(2*C2)*f(x(4)+x(8)));
  t1=f(f(-2*C8)*f(x(8)-x(16)));
  t2=f(f(-2*C4)*f(x(4)+x(16)));
  tmp[j+10]=f(f(t3-t0)-t2);
  tmp[j+2]=f(f(t3+t0)+t1);
  tmp[j+14]=f(f(t3+t2)-t1);
  tmp[j+4]=f(f(-2*C3)*f(f(x(10)+x(14))-x(2)));
  t2=f(f(2*C1)*f(x(2)+x(10)));
  t3=f(f(-2*C7)*f(x(10)-x(14)));
  t0=f(f(2*C3)*x(6));
  t1=f(f(-2*C5)*f(x(2)+x(14)));
  tmp[j]=f(f(t2+t3)+t0);
  tmp[j+12]=f(f(t2+t1)-t0);
  tmp[j+8]=f(f(t3-t1)-t0);
 }
 let i=0;
 for(let j=0;j<4;j++){
  let t0=tmp[i]!,t1=tmp[i+2]!;
  const s0=f(t1+t0),s2=f(t1-t0);
  const t2=tmp[i+1]!,t3=tmp[i+3]!;
  const s1=f(f(2*icos36h[j]!)*f(t3+t2)),s3=f(icos36[8-j]!*f(t3-t2));
  t0=f(s0+s1);t1=f(s0-s1);
  out[o+(9+j)*32]=fmaf(win[9+j]!,t1,buf[b+4*(9+j)]!);
  out[o+(8-j)*32]=fmaf(win[8-j]!,t1,buf[b+4*(8-j)]!);
  buf[b+4*(9+j)]=f(win[MDCT_HALF+9+j]!*t0);
  buf[b+4*(8-j)]=f(win[MDCT_HALF+8-j]!*t0);
  t0=f(s2+s3);t1=f(s2-s3);
  out[o+(17-j)*32]=fmaf(win[17-j]!,t1,buf[b+4*(17-j)]!);
  out[o+j*32]=fmaf(win[j]!,t1,buf[b+4*j]!);
  buf[b+4*(17-j)]=f(win[MDCT_HALF+17-j]!*t0);
  buf[b+4*j]=f(win[MDCT_HALF+j]!*t0);
  i+=4;
 }
 const s0=tmp[16]!,s1=f(f(2*icos36h[4]!)*tmp[17]!),t0=f(s0+s1),t1=f(s0-s1);
 out[o+13*32]=fmaf(win[13]!,t1,buf[b+4*13]!);
 out[o+4*32]=fmaf(win[4]!,t1,buf[b+4*4]!);
 buf[b+4*13]=f(win[MDCT_HALF+13]!*t0);
 buf[b+4*4]=f(win[MDCT_HALF+4]!*t0);
}
/** ff_imdct36_blocks_float */
export function imdct36BlocksFloat(out:Float32Array,o:number,buf:Float32Array,b:number,input:Float32Array,n:number,count:number,switchPoint:number,blockType:number,windows:readonly Float32Array[]):void{
 for(let j=0;j<count;j++){
  const winIdx=(switchPoint&&j<2)?0:blockType;
  imdct36(out,o,buf,b,input,n,windows[winIdx+(j&1?4:0)]!);
  n+=18;b+=(j&3)!==3?1:72-3;o++;
 }
}

const D3=f(0.86602540378443864676/2),D4=f(0.70710678118654752439/2),D5=f(0.51763809020504152469/2),D6=f(1.93185165257813657349/4);
/** imdct12 (mpegaudiodec_template.c): the only contractions are exact. */
function imdct12(out:Float64Array,input:Float32Array,n:number):void{
 let in0=input[n]!,in1=f(input[n+3]!+input[n]!),in2=f(input[n+6]!+input[n+3]!),in3=f(input[n+9]!+input[n+6]!),in4=f(input[n+12]!+input[n+9]!),in5=f(input[n+15]!+input[n+12]!);
 in5=f(in5+in3);in3=f(in3+in1);
 in2=f(f(2*D3)*in2);in3=f(f(4*D3)*in3);
 const t1=f(in0-in4),t2=f(f(2*D4)*f(in1-in5));
 out[7]=out[10]=f(t1+t2);out[1]=out[4]=f(t1-t2);
 in0=f(in0+in4*0.5);in4=f(in0+in2);in5=f(in5+2*in1);in1=f(D5*f(in5+in3));
 out[8]=out[9]=f(in4+in1);out[2]=out[3]=f(in4-in1);
 in0=f(in0-in2);in5=f(f(2*D6)*f(in5-in3));
 out[0]=out[5]=f(in0-in5);out[6]=out[11]=f(in0+in5);
}
const out2=new Float64Array(12);
/** compute_imdct for one granule. sb is the 576-value hybrid spectrum. */
export function computeImdctFloat(sb:Float32Array,blockType:number,switchPoint:number,sbSamples:Float32Array,so:number,mdctBuf:Float32Array,windows:readonly Float32Array[]):void{
 let ptr=576;
 while(ptr>=36){ptr-=6;if(sb[ptr]!||sb[ptr+1]!||sb[ptr+2]!||sb[ptr+3]!||sb[ptr+4]!||sb[ptr+5]!||hasNegativeZero(sb,ptr))break;}
 const sblimit=Math.trunc(ptr/18)+1;
 const mdctLongEnd=blockType===2?(switchPoint?2:0):sblimit;
 imdct36BlocksFloat(sbSamples,so,mdctBuf,0,sb,0,mdctLongEnd,switchPoint,blockType,windows);
 let buf=4*18*(mdctLongEnd>>2)+(mdctLongEnd&3);ptr=18*mdctLongEnd;
 for(let j=mdctLongEnd;j<sblimit;j++){
  const win=windows[2+(j&1?4:0)]!;let out=so+j;
  for(let i=0;i<6;i++){sbSamples[out]=mdctBuf[buf+4*i]!;out+=32;}
  imdct12(out2,sb,ptr);
  for(let i=0;i<6;i++){sbSamples[out]=fmaf(win[i]!,out2[i]!,mdctBuf[buf+4*(i+6)]!);mdctBuf[buf+4*(i+12)]=f(win[i+6]!*out2[i+6]!);out+=32;}
  imdct12(out2,sb,ptr+1);
  for(let i=0;i<6;i++){sbSamples[out]=fmaf(win[i]!,out2[i]!,mdctBuf[buf+4*(i+12)]!);mdctBuf[buf+4*i]=f(win[i+6]!*out2[i+6]!);out+=32;}
  imdct12(out2,sb,ptr+2);
  for(let i=0;i<6;i++){mdctBuf[buf+4*i]=fmaf(win[i]!,out2[i]!,mdctBuf[buf+4*i]!);mdctBuf[buf+4*(i+6)]=f(win[i+6]!*out2[i+6]!);mdctBuf[buf+4*(i+12)]=0;}
  ptr+=18;buf+=(j&3)!==3?1:4*18-3;
 }
 for(let j=sblimit;j<32;j++){
  let out=so+j;
  for(let i=0;i<18;i++){sbSamples[out]=mdctBuf[buf+4*i]!;mdctBuf[buf+4*i]=0;out+=32;}
  buf+=(j&3)!==3?1:4*18-3;
 }
}
/** The C tests int32 views of the floats: -0.0 is non-zero there. */
function hasNegativeZero(sb:Float32Array,p:number):boolean{
 for(let i=0;i<6;i++)if(Object.is(sb[p+i],-0))return true;
 return false;
}
/** compute_antialias as vectorized by the reference (FMLA over a rounded product). */
export function antialiasFloat(sb:Float32Array,blockType:number,switchPoint:number,csa:readonly Float32Array[]):void{
 let n:number;
 if(blockType===2){if(!switchPoint)return;n=1;}else n=31;
 let ptr=18;
 for(let i=n;i>0;i--){
  for(let j=0;j<8;j++){
   const tmp0=sb[ptr-1-j]!,tmp1=sb[ptr+j]!,c=csa[j]!;
   sb[ptr-1-j]=fmaf(tmp0,c[0]!,f(tmp1*-c[1]!));
   sb[ptr+j]=fmaf(tmp0,c[1]!,f(tmp1*c[0]!));
  }
  ptr+=18;
 }
}
/** C ff_mpadsp_apply_window_float as compiled for the reference: every
 * MACS/MLSS is one FMADD/FMSUB; the compiler starts fresh sums with FMUL and
 * accumulates the second sum negated (FNMADD on its last term). */
export function applyWindowFloatC(synth:Float32Array,s:number,window:Float32Array,samples:Float32Array,so:number,incr:number):void{
 synth.copyWithin(s+512,s,s+32);
 let sum=0;
 for(let k=0;k<8;k++)sum=fmaf(window[k*64]!,synth[s+16+k*64]!,sum);
 for(let k=0;k<8;k++)sum=fmaf(-window[32+k*64]!,synth[s+48+k*64]!,sum);
 samples[so]=sum;
 let out=so+incr,out2=so+31*incr;
 for(let j=1;j<16;j++){
  const p=s+16+j,q=s+48-j,w=j,w2=32-j;
  let a=f(synth[p]!*window[w]!),b=f(synth[p]!*window[w2]!);
  for(let k=1;k<8;k++){a=fmaf(window[w+k*64]!,synth[p+k*64]!,a);b=fmaf(window[w2+k*64]!,synth[p+k*64]!,b);}
  for(let k=0;k<7;k++){a=fmaf(-window[w+32+k*64]!,synth[q+k*64]!,a);b=fmaf(window[w2+32+k*64]!,synth[q+k*64]!,b);}
  a=fmaf(-window[w+32+448]!,synth[q+448]!,a);b=fmaf(-window[w2+32+448]!,synth[q+448]!,-b);
  samples[out]=a;samples[out2]=b;out+=incr;out2-=incr;
 }
 let c=f(window[48]!*synth[s+32]!);
 for(let k=1;k<7;k++)c=fmaf(window[48+k*64]!,synth[s+32+k*64]!,c);
 samples[out]=fmaf(-window[48+448]!,synth[s+32+448]!,-c);
}
/** aarch64 ff_mpadsp_apply_window_float_neon: per output lane, products of
 * the two halves are interleaved (FMLA then FMLS per tap) from +0. */
export function applyWindowFloatNeon(synth:Float32Array,s:number,window:Float32Array,samples:Float32Array,so:number,incr:number):void{
 synth.copyWithin(s+512,s,s+32);
 const first=(j:number)=>{let acc=0;for(let k=0;k<8;k++){acc=fmaf(window[j+k*64]!,synth[s+16+j+k*64]!,acc);acc=fmaf(-window[32+j+k*64]!,synth[s+48-j+k*64]!,acc);}return acc;};
 const second=(j:number)=>{let acc=0;for(let k=0;k<8;k++){acc=fmaf(-window[32-j+k*64]!,synth[s+16+j+k*64]!,acc);acc=fmaf(-window[64-j+k*64]!,synth[s+48-j+k*64]!,acc);}return acc;};
 for(let j=0;j<16;j++)samples[so+j*incr]=first(j);
 for(let j=1;j<16;j++)samples[so+(32-j)*incr]=second(j);
 let acc=0;for(let k=0;k<8;k++)acc=fmaf(-window[48+k*64]!,synth[s+32+k*64]!,acc);
 samples[so+16*incr]=acc;
}
