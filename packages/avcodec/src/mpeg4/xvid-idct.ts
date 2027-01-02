// SPDX-License-Identifier: LGPL-2.1-or-later
// The Xvid IDCT of the pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8), adapted from libavcodec/xvididct.c
// (idct_row with the per-row tables and rounders, idct_col_8/4/3 with the pmulhw-style MULT, ff_xvid_idct) and the C
// ff_put_pixels_clamped_c / ff_add_pixels_clamped_c of libavcodec/idctdsp.c that xvid_idct_put/add call directly.
// ff_mpeg4_workaround_bugs switches the mpeg4 decoder to it (FF_IDCT_XVID, FF_IDCT_PERM_NONE) for Xvid streams with
// idct=auto; no AArch64 version exists, so every pinned build runs this C code. The unsigned row sums wrap at 32 bits.
// Copyright (c) 2006 Pascal Massimino, (c) 2008 Alexander Strange. See ../../NOTICE-MPEG4-DECODER.

const ROW_SHIFT=11,COL_SHIFT=6;
const TAB04=[22725,21407,19266,16384,12873,8867,4520],TAB17=[31521,29692,26722,22725,17855,12299,6270];
const TAB26=[29692,27969,25172,21407,16819,11585,5906],TAB35=[26722,25172,22654,19266,15137,10426,5315];
const TAN1=0x32ec,TAN2=0x6a0a,TAN3=0xab0e,SQRT2=0x5a82;
const mult=(c:number,x:number)=>Math.imul(c,x)>>16;

function idctRow(b:Int16Array,o:number,tab:readonly number[],rnd:number):boolean{
 const [c1,c2,c3,c4,c5,c6,c7]=tab as [number,number,number,number,number,number,number];
 const i0=b[o]!,i1=b[o+1]!,i2=b[o+2]!,i3=b[o+3]!,i4=b[o+4]!,i5=b[o+5]!,i6=b[o+6]!,i7=b[o+7]!;
 const right=i5|i6|i7,left=i1|i2|i3;
 if(!(right|i4)){
  const k=c4*i0+rnd|0;
  if(left){
   const a0=k+c2*i2|0,a1=k+c6*i2|0,a2=k-c6*i2|0,a3=k-c2*i2|0;
   const b0=c1*i1+c3*i3|0,b1=c3*i1-c7*i3|0,b2=c5*i1-c1*i3|0,b3=c7*i1-c5*i3|0;
   b[o]=(a0+b0|0)>>ROW_SHIFT;b[o+1]=(a1+b1|0)>>ROW_SHIFT;b[o+2]=(a2+b2|0)>>ROW_SHIFT;b[o+3]=(a3+b3|0)>>ROW_SHIFT;
   b[o+4]=(a3-b3|0)>>ROW_SHIFT;b[o+5]=(a2-b2|0)>>ROW_SHIFT;b[o+6]=(a1-b1|0)>>ROW_SHIFT;b[o+7]=(a0-b0|0)>>ROW_SHIFT;
  }else{
   const a0=k>>ROW_SHIFT;
   if(!a0)return false;
   b.fill(a0,o,o+8);
  }
 }else if(!(left|right)){
  const a0=(rnd+c4*(i0+i4)|0)>>ROW_SHIFT,a1=(rnd+c4*(i0-i4)|0)>>ROW_SHIFT;
  b[o]=a0;b[o+3]=a0;b[o+4]=a0;b[o+7]=a0;b[o+1]=a1;b[o+2]=a1;b[o+5]=a1;b[o+6]=a1;
 }else{
  const k=c4*i0+rnd|0;
  const a0=k+c2*i2+c4*i4+c6*i6|0,a1=k+c6*i2-c4*i4-c2*i6|0,a2=k-c6*i2-c4*i4+c2*i6|0,a3=k-c2*i2+c4*i4-c6*i6|0;
  const b0=c1*i1+c3*i3+c5*i5+c7*i7|0,b1=c3*i1-c7*i3-c1*i5-c5*i7|0,b2=c5*i1-c1*i3+c7*i5+c3*i7|0,b3=c7*i1-c5*i3+c3*i5-c1*i7|0;
  b[o]=(a0+b0|0)>>ROW_SHIFT;b[o+1]=(a1+b1|0)>>ROW_SHIFT;b[o+2]=(a2+b2|0)>>ROW_SHIFT;b[o+3]=(a3+b3|0)>>ROW_SHIFT;
  b[o+4]=(a3-b3|0)>>ROW_SHIFT;b[o+5]=(a2-b2|0)>>ROW_SHIFT;b[o+6]=(a1-b1|0)>>ROW_SHIFT;b[o+7]=(a0-b0|0)>>ROW_SHIFT;
 }
 return true;
}
/** The shared even/odd butterflies and stores of idct_col_8/4/3. */
function colStore(b:Int16Array,o:number,m0:number,m1:number,m2:number,m3:number,m4:number,m5:number,m6:number,m7:number):void{
 let t=m0+m3|0;m3=m0-m3|0;m0=t;
 t=m0+m7|0;m7=m0-m7|0;m0=t;
 b[o]=m0>>COL_SHIFT;b[o+56]=m7>>COL_SHIFT;
 t=m3+m4|0;m4=m3-m4|0;m3=t;
 b[o+24]=m3>>COL_SHIFT;b[o+32]=m4>>COL_SHIFT;
 t=m1+m2|0;m2=m1-m2|0;m1=t;
 t=m1+m6|0;m6=m1-m6|0;m1=t;
 b[o+8]=m1>>COL_SHIFT;b[o+48]=m6>>COL_SHIFT;
 t=m2+m5|0;m5=m2-m5|0;m2=t;
 b[o+16]=m2>>COL_SHIFT;b[o+40]=m5>>COL_SHIFT;
}
function idctCol8(b:Int16Array,o:number):void{
 let mm4=b[o+56]!,mm5=b[o+40]!,mm6=b[o+24]!,mm7=b[o+8]!;
 let mm0=mult(TAN1,mm4)+mm7|0,mm1=mult(TAN1,mm7)-mm4|0,mm2=mult(TAN3,mm5)+mm6|0,mm3=mult(TAN3,mm6)-mm5|0;
 mm7=mm0+mm2|0;mm4=mm1-mm3|0;mm0=mm0-mm2|0;mm1=mm1+mm3|0;mm6=mm0+mm1|0;mm5=mm0-mm1|0;
 mm5=2*mult(SQRT2,mm5)|0;mm6=2*mult(SQRT2,mm6)|0;
 mm1=b[o+16]!;mm2=b[o+48]!;
 mm3=mult(TAN2,mm2)+mm1|0;mm2=mult(TAN2,mm1)-mm2|0;
 mm0=b[o]!+b[o+32]!;mm1=b[o]!-b[o+32]!;
 colStore(b,o,mm0,mm1,mm2,mm3,mm4,mm5,mm6,mm7);
}
function idctCol4(b:Int16Array,o:number):void{
 let mm0=b[o+8]!;const mm2a=b[o+24]!;
 let mm1=mult(TAN1,mm0);const mm3a=mult(TAN3,mm2a);
 const mm7=mm0+mm2a|0,mm4=mm1-mm3a|0;mm0=mm0-mm2a|0;mm1=mm1+mm3a|0;
 let mm6=mm0+mm1|0,mm5=mm0-mm1|0;
 mm6=2*mult(SQRT2,mm6)|0;mm5=2*mult(SQRT2,mm5)|0;
 mm0=mm1=b[o]!;const mm3=b[o+16]!,mm2=mult(TAN2,mm3);
 colStore(b,o,mm0,mm1,mm2,mm3,mm4,mm5,mm6,mm7);
}
function idctCol3(b:Int16Array,o:number):void{
 const mm7=b[o+8]!,mm4=mult(TAN1,mm7);
 let mm6=mm7+mm4|0,mm5=mm7-mm4|0;
 mm6=2*mult(SQRT2,mm6)|0;mm5=2*mult(SQRT2,mm5)|0;
 const mm0=b[o]!,mm1=mm0,mm3=b[o+16]!,mm2=mult(TAN2,mm3);
 colStore(b,o,mm0,mm1,mm2,mm3,mm4,mm5,mm6,mm7);
}
/** ff_xvid_idct on an int16 block in natural order. */
export function xvidIdct(b:Int16Array):void{
 let rows=0x07;
 idctRow(b,0,TAB04,65536);idctRow(b,8,TAB17,3597);idctRow(b,16,TAB26,2260);
 if(idctRow(b,24,TAB35,1203))rows|=0x08;
 if(idctRow(b,32,TAB04,0))rows|=0x10;
 if(idctRow(b,40,TAB35,120))rows|=0x20;
 if(idctRow(b,48,TAB26,512))rows|=0x40;
 if(idctRow(b,56,TAB17,512))rows|=0x80;
 if(rows&0xf0)for(let i=0;i<8;i++)idctCol8(b,i);
 else if(rows&0x08)for(let i=0;i<8;i++)idctCol4(b,i);
 else for(let i=0;i<8;i++)idctCol3(b,i);
}
const clip=(v:number)=>v<0?0:v>255?255:v;
/** xvid_idct_put: ff_xvid_idct then ff_put_pixels_clamped_c. */
export function xvidIdctPut(block:Int16Array,dest:Uint8Array,offset:number,stride:number):void{
 xvidIdct(block);
 for(let y=0;y<8;y++)for(let x=0;x<8;x++)dest[offset+y*stride+x]=clip(block[y*8+x]!);
}
/** xvid_idct_add: ff_xvid_idct then ff_add_pixels_clamped_c. */
export function xvidIdctAdd(block:Int16Array,dest:Uint8Array,offset:number,stride:number):void{
 xvidIdct(block);
 for(let y=0;y<8;y++)for(let x=0;x<8;x++){const at=offset+y*stride+x;dest[at]=clip(dest[at]!+block[y*8+x]!);}
}
