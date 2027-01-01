// Fixed-point Layer III DSP of the pinned FFmpeg 9.0.2: libavcodec/dct32_template.c
// (fixed), mpegaudiodsp_template.c (!USE_FLOATS) and the fixed paths of
// mpegaudiodec_template.c, with libavcodec/mathops.h MULH/MULL. LGPL-2.1-or-later.
// SUINT arithmetic wraps modulo 2^32; results are kept as int32.
const MDCT_HALF=20;
/** MULH(a,b): high 32 bits of the signed 64-bit product. */
export function mulh(a:number,b:number):number{
 const ah=a>>16,al=a&0xffff,bh=b>>16,bl=b&0xffff;
 const mid=ah*bl+al*bh+Math.floor(al*bl/65536);
 return (ah*bh+Math.floor(mid/65536))|0;
}
/** MULL(a,b,s): (int)((int64)a*b >> s) for 0 < s < 32. */
export function mull(a:number,b:number,s:number):number{
 const hi=mulh(a,b),lo=Math.imul(a,b)>>>0;
 return ((hi<<(32-s))|(lo>>>s))|0;
}
const FIXHR=(a:number)=>Math.trunc(a*2**32+0.5)|0;
const FIXR=(a:number)=>Math.trunc(a*(1<<23)+0.5)|0;
/** MULH3(x,y,s) = MULH((s)*(x), y) with the unsigned multiply wrapping. */
const mulh3=(x:number,y:number,s:number)=>mulh(Math.imul(s,x),y);

const COS0=[0.50060299823519630134/2,0.50547095989754365998/2,0.51544730992262454697/2,0.53104259108978417447/2,0.55310389603444452782/2,0.58293496820613387367/2,0.62250412303566481615/2,0.67480834145500574602/2,0.74453627100229844977/2,0.83934964541552703873/2,0.97256823786196069369/2,1.16943993343288495515/4,1.48416461631416627724/4,2.05778100995341155085/8,3.40760841846871878570/8,10.19000812354805681150/32].map(FIXHR);
const COS1=[0.50241928618815570551/2,0.52249861493968888062/2,0.56694403481635770368/2,0.64682178335999012954/2,0.78815462345125022473/2,1.06067768599034747134/4,1.72244709823833392782/4,5.10114861868916385802/16].map(FIXHR);
const COS2=[0.50979557910415916894/2,0.60134488693504528054/2,0.89997622313641570463/2,2.56291544774150617881/8].map(FIXHR);
const COS3=[0.54119610014619698439/2,1.30656296487637652785/4].map(FIXHR);
const COS4_0=FIXHR(Math.SQRT1_2/2);
const v=new Int32Array(32);
/** ff_dct32_fixed */
export function dct32Fixed(out:Int32Array,outOffset:number,tab:Int32Array,tabOffset:number):void{
 const bf0=(a:number,b:number,c:number,s:number)=>{const x=tab[tabOffset+a]!,y=tab[tabOffset+b]!;v[a]=x+y;v[b]=mulh3((x-y)|0,c,s);};
 const bf=(a:number,b:number,c:number,s:number)=>{const x=v[a]!,y=v[b]!;v[a]=x+y;v[b]=mulh3((x-y)|0,c,s);};
 const bf1=(a:number,b:number,c:number,d:number)=>{bf(a,b,COS4_0,2);bf(c,d,-COS4_0|0,2);v[c]=v[c]!+v[d]!;};
 const bf2=(a:number,b:number,c:number,d:number)=>{bf(a,b,COS4_0,2);bf(c,d,-COS4_0|0,2);v[c]=v[c]!+v[d]!;v[a]=v[a]!+v[c]!;v[c]=v[c]!+v[b]!;v[b]=v[b]!+v[d]!;};
 const add=(a:number,b:number)=>{v[a]=v[a]!+v[b]!;};
 const n=(x:number)=>-x|0;
 bf0(0,31,COS0[0]!,2);bf0(15,16,COS0[15]!,32);bf(0,15,COS1[0]!,2);bf(16,31,n(COS1[0]!),2);
 bf0(7,24,COS0[7]!,2);bf0(8,23,COS0[8]!,2);bf(7,8,COS1[7]!,16);bf(23,24,n(COS1[7]!),16);
 bf(0,7,COS2[0]!,2);bf(8,15,n(COS2[0]!),2);bf(16,23,COS2[0]!,2);bf(24,31,n(COS2[0]!),2);
 bf0(3,28,COS0[3]!,2);bf0(12,19,COS0[12]!,4);bf(3,12,COS1[3]!,2);bf(19,28,n(COS1[3]!),2);
 bf0(4,27,COS0[4]!,2);bf0(11,20,COS0[11]!,4);bf(4,11,COS1[4]!,2);bf(20,27,n(COS1[4]!),2);
 bf(3,4,COS2[3]!,8);bf(11,12,n(COS2[3]!),8);bf(19,20,COS2[3]!,8);bf(27,28,n(COS2[3]!),8);
 bf(0,3,COS3[0]!,2);bf(4,7,n(COS3[0]!),2);bf(8,11,COS3[0]!,2);bf(12,15,n(COS3[0]!),2);bf(16,19,COS3[0]!,2);bf(20,23,n(COS3[0]!),2);bf(24,27,COS3[0]!,2);bf(28,31,n(COS3[0]!),2);
 bf0(1,30,COS0[1]!,2);bf0(14,17,COS0[14]!,8);bf(1,14,COS1[1]!,2);bf(17,30,n(COS1[1]!),2);
 bf0(6,25,COS0[6]!,2);bf0(9,22,COS0[9]!,2);bf(6,9,COS1[6]!,4);bf(22,25,n(COS1[6]!),4);
 bf(1,6,COS2[1]!,2);bf(9,14,n(COS2[1]!),2);bf(17,22,COS2[1]!,2);bf(25,30,n(COS2[1]!),2);
 bf0(2,29,COS0[2]!,2);bf0(13,18,COS0[13]!,8);bf(2,13,COS1[2]!,2);bf(18,29,n(COS1[2]!),2);
 bf0(5,26,COS0[5]!,2);bf0(10,21,COS0[10]!,2);bf(5,10,COS1[5]!,4);bf(21,26,n(COS1[5]!),4);
 bf(2,5,COS2[2]!,2);bf(10,13,n(COS2[2]!),2);bf(18,21,COS2[2]!,2);bf(26,29,n(COS2[2]!),2);
 bf(1,2,COS3[1]!,4);bf(5,6,n(COS3[1]!),4);bf(9,10,COS3[1]!,4);bf(13,14,n(COS3[1]!),4);bf(17,18,COS3[1]!,4);bf(21,22,n(COS3[1]!),4);bf(25,26,COS3[1]!,4);bf(29,30,n(COS3[1]!),4);
 bf1(0,1,2,3);bf2(4,5,6,7);bf1(8,9,10,11);bf2(12,13,14,15);bf1(16,17,18,19);bf2(20,21,22,23);bf1(24,25,26,27);bf2(28,29,30,31);
 add(8,12);add(12,10);add(10,14);add(14,9);add(9,13);add(13,11);add(11,15);
 const o=outOffset;
 out[o]=v[0]!;out[o+16]=v[1]!;out[o+8]=v[2]!;out[o+24]=v[3]!;out[o+4]=v[4]!;out[o+20]=v[5]!;out[o+12]=v[6]!;out[o+28]=v[7]!;
 out[o+2]=v[8]!;out[o+18]=v[9]!;out[o+10]=v[10]!;out[o+26]=v[11]!;out[o+6]=v[12]!;out[o+22]=v[13]!;out[o+14]=v[14]!;out[o+30]=v[15]!;
 add(24,28);add(28,26);add(26,30);add(30,25);add(25,29);add(29,27);add(27,31);
 out[o+1]=v[16]!+v[24]!;out[o+17]=v[17]!+v[25]!;out[o+9]=v[18]!+v[26]!;out[o+25]=v[19]!+v[27]!;
 out[o+5]=v[20]!+v[28]!;out[o+21]=v[21]!+v[29]!;out[o+13]=v[22]!+v[30]!;out[o+29]=v[23]!+v[31]!;
 out[o+3]=v[24]!+v[20]!;out[o+19]=v[25]!+v[21]!;out[o+11]=v[26]!+v[22]!;out[o+27]=v[27]!+v[23]!;
 out[o+7]=v[28]!+v[18]!;out[o+23]=v[29]!+v[19]!;out[o+15]=v[30]!+v[17]!;out[o+31]=v[31]!;
}

const C1=FIXHR(0.98480775301220805936/2),C2=FIXHR(0.93969262078590838405/2),C3=FIXHR(0.86602540378443864676/2),C4=FIXHR(0.76604444311897803520/2),
 C5=FIXHR(0.64278760968653932632/2),C7=FIXHR(0.34202014332566873304/2),C8=FIXHR(0.17364817766693034885/2);
const icos36=[0.50190991877167369479,0.51763809020504152469,0.55168895948124587824,0.61038729438072803416,0.70710678118654752439,0.87172339781054900991,1.18310079157624925896,1.93185165257813657349,5.73685662283492756461].map(FIXR);
const icos36h=[0.50190991877167369479/2,0.51763809020504152469/2,0.55168895948124587824/2,0.61038729438072803416/2,0.70710678118654752439/2,0.87172339781054900991/2,1.18310079157624925896/4,1.93185165257813657349/4].map(FIXHR);
const tmp=new Int32Array(18);
function imdct36(out:Int32Array,o:number,buf:Int32Array,b:number,input:Int32Array,n:number,win:Int32Array):void{
 for(let i=17;i>=1;i--)input[n+i]=input[n+i]!+input[n+i-1]!;
 for(let i=17;i>=3;i-=2)input[n+i]=input[n+i]!+input[n+i-2]!;
 for(let j=0;j<2;j++){
  const x=(k:number)=>input[n+j+k]!;
  let t2=(x(8)+x(16)-x(4))|0;
  let t3=(x(0)+(x(12)>>1))|0;
  let t1=(x(0)-x(12))|0;
  tmp[j+6]=t1-(t2>>1);
  tmp[j+16]=t1+t2;
  let t0=mulh3((x(4)+x(8))|0,C2,2);
  t1=mulh3((x(8)-x(16))|0,-2*C8|0,1);
  t2=mulh3((x(4)+x(16))|0,-C4|0,2);
  tmp[j+10]=t3-t0-t2;
  tmp[j+2]=t3+t0+t1;
  tmp[j+14]=t3+t2-t1;
  tmp[j+4]=mulh3((x(10)+x(14)-x(2))|0,-C3|0,2);
  t2=mulh3((x(2)+x(10))|0,C1,2);
  t3=mulh3((x(10)-x(14))|0,-2*C7|0,1);
  t0=mulh3(x(6),C3,2);
  t1=mulh3((x(2)+x(14))|0,-C5|0,2);
  tmp[j]=t2+t3+t0;
  tmp[j+12]=t2+t1-t0;
  tmp[j+8]=t3-t1-t0;
 }
 let i=0;
 for(let j=0;j<4;j++){
  let t0=tmp[i]!,t1=tmp[i+2]!;
  const s0=(t1+t0)|0,s2=(t1-t0)|0;
  const t2=tmp[i+1]!,t3=tmp[i+3]!;
  const s1=mulh3((t3+t2)|0,icos36h[j]!,2),s3=mull((t3-t2)|0,icos36[8-j]!,23);
  t0=(s0+s1)|0;t1=(s0-s1)|0;
  out[o+(9+j)*32]=mulh3(t1,win[9+j]!,1)+buf[b+4*(9+j)]!;
  out[o+(8-j)*32]=mulh3(t1,win[8-j]!,1)+buf[b+4*(8-j)]!;
  buf[b+4*(9+j)]=mulh3(t0,win[MDCT_HALF+9+j]!,1);
  buf[b+4*(8-j)]=mulh3(t0,win[MDCT_HALF+8-j]!,1);
  t0=(s2+s3)|0;t1=(s2-s3)|0;
  out[o+(17-j)*32]=mulh3(t1,win[17-j]!,1)+buf[b+4*(17-j)]!;
  out[o+j*32]=mulh3(t1,win[j]!,1)+buf[b+4*j]!;
  buf[b+4*(17-j)]=mulh3(t0,win[MDCT_HALF+17-j]!,1);
  buf[b+4*j]=mulh3(t0,win[MDCT_HALF+j]!,1);
  i+=4;
 }
 const s0=tmp[16]!,s1=mulh3(tmp[17]!,icos36h[4]!,2),t0=(s0+s1)|0,t1=(s0-s1)|0;
 out[o+13*32]=mulh3(t1,win[13]!,1)+buf[b+4*13]!;
 out[o+4*32]=mulh3(t1,win[4]!,1)+buf[b+4*4]!;
 buf[b+4*13]=mulh3(t0,win[MDCT_HALF+13]!,1);
 buf[b+4*4]=mulh3(t0,win[MDCT_HALF+4]!,1);
}
export function imdct36BlocksFixed(out:Int32Array,o:number,buf:Int32Array,b:number,input:Int32Array,n:number,count:number,switchPoint:number,blockType:number,windows:readonly Int32Array[]):void{
 for(let j=0;j<count;j++){
  const winIdx=(switchPoint&&j<2)?0:blockType;
  imdct36(out,o,buf,b,input,n,windows[winIdx+(j&1?4:0)]!);
  n+=18;b+=(j&3)!==3?1:72-3;o++;
 }
}
const D3=FIXHR(0.86602540378443864676/2),D4=FIXHR(0.70710678118654752439/2),D5=FIXHR(0.51763809020504152469/2),D6=FIXHR(1.93185165257813657349/4);
function imdct12(out:Int32Array,input:Int32Array,n:number):void{
 let in0=input[n]!,in1=(input[n+3]!+input[n]!)|0,in2=(input[n+6]!+input[n+3]!)|0,in3=(input[n+9]!+input[n+6]!)|0,in4=(input[n+12]!+input[n+9]!)|0,in5=(input[n+15]!+input[n+12]!)|0;
 in5=(in5+in3)|0;in3=(in3+in1)|0;
 in2=mulh3(in2,D3,2);in3=mulh3(in3,D3,4);
 const t1=(in0-in4)|0,t2=mulh3((in1-in5)|0,D4,2);
 out[7]=out[10]=t1+t2;out[1]=out[4]=t1-t2;
 in0=(in0+(in4>>1))|0;in4=(in0+in2)|0;in5=(in5+Math.imul(2,in1))|0;in1=mulh3((in5+in3)|0,D5,1);
 out[8]=out[9]=in4+in1;out[2]=out[3]=in4-in1;
 in0=(in0-in2)|0;in5=mulh3((in5-in3)|0,D6,2);
 out[0]=out[5]=in0-in5;out[6]=out[11]=in0+in5;
}
const out2=new Int32Array(12);
export function computeImdctFixed(sb:Int32Array,blockType:number,switchPoint:number,sbSamples:Int32Array,so:number,mdctBuf:Int32Array,windows:readonly Int32Array[]):void{
 let ptr=576;
 while(ptr>=36){ptr-=6;if(sb[ptr]!|sb[ptr+1]!|sb[ptr+2]!|sb[ptr+3]!|sb[ptr+4]!|sb[ptr+5]!)break;}
 const sblimit=Math.trunc(ptr/18)+1;
 const mdctLongEnd=blockType===2?(switchPoint?2:0):sblimit;
 imdct36BlocksFixed(sbSamples,so,mdctBuf,0,sb,0,mdctLongEnd,switchPoint,blockType,windows);
 let buf=4*18*(mdctLongEnd>>2)+(mdctLongEnd&3);ptr=18*mdctLongEnd;
 for(let j=mdctLongEnd;j<sblimit;j++){
  const win=windows[2+(j&1?4:0)]!;let out=so+j;
  for(let i=0;i<6;i++){sbSamples[out]=mdctBuf[buf+4*i]!;out+=32;}
  imdct12(out2,sb,ptr);
  for(let i=0;i<6;i++){sbSamples[out]=mulh3(out2[i]!,win[i]!,1)+mdctBuf[buf+4*(i+6)]!;mdctBuf[buf+4*(i+12)]=mulh3(out2[i+6]!,win[i+6]!,1);out+=32;}
  imdct12(out2,sb,ptr+1);
  for(let i=0;i<6;i++){sbSamples[out]=mulh3(out2[i]!,win[i]!,1)+mdctBuf[buf+4*(i+12)]!;mdctBuf[buf+4*i]=mulh3(out2[i+6]!,win[i+6]!,1);out+=32;}
  imdct12(out2,sb,ptr+2);
  for(let i=0;i<6;i++){mdctBuf[buf+4*i]=mulh3(out2[i]!,win[i]!,1)+mdctBuf[buf+4*i]!;mdctBuf[buf+4*(i+6)]=mulh3(out2[i+6]!,win[i+6]!,1);mdctBuf[buf+4*(i+12)]=0;}
  ptr+=18;buf+=(j&3)!==3?1:4*18-3;
 }
 for(let j=sblimit;j<32;j++){
  let out=so+j;
  for(let i=0;i<18;i++){sbSamples[out]=mdctBuf[buf+4*i]!;mdctBuf[buf+4*i]=0;out+=32;}
  buf+=(j&3)!==3?1:4*18-3;
 }
}
export function antialiasFixed(sb:Int32Array,blockType:number,switchPoint:number,csa:readonly Int32Array[]):void{
 let n:number;
 if(blockType===2){if(!switchPoint)return;n=1;}else n=31;
 let ptr=18;
 for(let i=n;i>0;i--){
  for(let j=0;j<8;j++){
   const tmp0=sb[ptr-1-j]!,tmp1=sb[ptr+j]!,c=csa[j]!;
   const tmp2=mulh((tmp0+tmp1)|0,c[0]!);
   sb[ptr-1-j]=Math.imul(4,(tmp2-mulh(tmp1,c[2]!))|0);
   sb[ptr+j]=Math.imul(4,(tmp2+mulh(tmp0,c[3]!))|0);
  }
  ptr+=18;
 }
}
const OUT_SHIFT=24,OUT_SCALE=2**OUT_SHIFT;
/** round_sample: (int)(sum >> 24) clipped to int16; sum keeps its low bits.
 * Sums stay below 2^53 in magnitude (|window| < 2^17, 16 int32 terms). */
function round(sum:number):[number,number]{const high=Math.floor(sum/OUT_SCALE);const sample=high|0;return [sample<-32768?-32768:sample>32767?32767:sample,sum-high*OUT_SCALE];}
/** ff_mpadsp_apply_window_fixed (C; the NEON build is equivalent). Returns the new dither state. */
export function applyWindowFixed(synth:Int32Array,s:number,window:Int32Array,dither:number,samples:Int16Array,so:number,incr:number):number{
 synth.copyWithin(s+512,s,s+32);
 let sum=dither;
 for(let k=0;k<8;k++)sum+=window[k*64]!*synth[s+16+k*64]!;
 for(let k=0;k<8;k++)sum-=window[32+k*64]!*synth[s+48+k*64]!;
 let r=round(sum);samples[so]=r[0];sum=r[1];
 let out=so+incr,out2=so+31*incr;
 for(let j=1;j<16;j++){
  let sum2=0;const p=s+16+j,q=s+48-j,w=j,w2=32-j;
  for(let k=0;k<8;k++){const t=synth[p+k*64]!;sum+=window[w+k*64]!*t;sum2-=window[w2+k*64]!*t;}
  for(let k=0;k<8;k++){const t=synth[q+k*64]!;sum-=window[w+32+k*64]!*t;sum2-=window[w2+32+k*64]!*t;}
  r=round(sum);samples[out]=r[0];sum=r[1];out+=incr;
  sum+=sum2;r=round(sum);samples[out2]=r[0];sum=r[1];out2-=incr;
 }
 for(let k=0;k<8;k++)sum-=window[48+k*64]!*synth[s+32+k*64]!;
 r=round(sum);samples[out]=r[0];
 return r[1]|0;
}
