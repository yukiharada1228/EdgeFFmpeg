// SPDX-License-Identifier: LGPL-2.1-or-later
// The DV IDCTs, adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavcodec/simple_idct.c
// ff_simple_idct248_put (the 2-4-8 IDCT of interlaced DCT blocks: a field butterfly, idctRowCondDC_int16_8bit on every
// row and a 4-point column IDCT per field, C only on every platform) and the 8x8 idct_put/idct pair idctdsp installs
// (ff_simple_idct_put_neon with the PARTTRANS permutation on the darwin-arm64 reference for -idct auto, the C simple IDCT
// for -idct simple and -cpuflags 0; see ../mjpeg-idct.ts). See ../../NOTICE-DV.
import {simpleIdctPutC,simpleIdctPutNeon,simpleIdctRowCondDc,mjpegIdctPermutation} from '../mjpeg-idct.js';

export type DvIdct='c'|'neon';
const CN_SHIFT=12,C_SHIFT=4+1+12;
/** C_FIX(0.6532814824) and C_FIX(0.2705980501) at CN_SHIFT 12. */
const C1=Math.trunc(0.6532814824*(1<<CN_SHIFT)+0.5),C2=Math.trunc(0.2705980501*(1<<CN_SHIFT)+0.5);
const clip=(value:number)=>value<0?0:value>255?255:value;
const int16=(value:number)=>(value<<16)>>16;

/** idct4col_put: a 4-point IDCT of col[0], col[16], col[32], col[48] written to four lines `lineSize` apart. */
function idct4colPut(dest:Uint8Array,at:number,lineSize:number,block:Int16Array,col:number):void{
 const a0=block[col]!,a1=block[col+16]!,a2=block[col+32]!,a3=block[col+48]!;
 const c0=(((a0+a2)*(1<<(CN_SHIFT-1)))+(1<<(C_SHIFT-1)))|0,c2=(((a0-a2)*(1<<(CN_SHIFT-1)))+(1<<(C_SHIFT-1)))|0;
 const c1=(Math.imul(a1,C1)+Math.imul(a3,C2))|0,c3=(Math.imul(a1,C2)-Math.imul(a3,C1))|0;
 dest[at]=clip(((c0+c1)|0)>>C_SHIFT);
 dest[at+lineSize]=clip(((c2+c3)|0)>>C_SHIFT);
 dest[at+2*lineSize]=clip(((c2-c3)|0)>>C_SHIFT);
 dest[at+3*lineSize]=clip(((c0-c1)|0)>>C_SHIFT);
}

/** ff_simple_idct248_put: the block (ff_dv_zigzag248_direct order, no permutation) is modified in place. */
export function simpleIdct248Put(dest:Uint8Array,offset:number,lineSize:number,block:Int16Array):void{
 // Butterfly between the two fields of each row pair; the sums are stored back as int16.
 for(let i=0;i<4;i++){
  const base=i*16;
  for(let k=0;k<8;k++){const a0=block[base+k]!,a1=block[base+8+k]!;block[base+k]=int16(a0+a1);block[base+8+k]=int16(a0-a1);}
 }
 for(let i=0;i<8;i++)simpleIdctRowCondDc(block,i*8);
 for(let i=0;i<8;i++){
  idct4colPut(dest,offset+i,2*lineSize,block,i);
  idct4colPut(dest,offset+lineSize+i,2*lineSize,block,8+i);
 }
}

/** The 8x8 idct_put of the chosen IDCT, as dvdec.c calls it: (dest, offset, line size, block). */
export function dvIdctPut(idct:DvIdct):(dest:Uint8Array,offset:number,lineSize:number,block:Int16Array)=>void{
 return idct==='neon'?(dest,offset,lineSize,block)=>simpleIdctPutNeon(block,dest,offset,lineSize):(dest,offset,lineSize,block)=>simpleIdctPutC(block,dest,offset,lineSize);
}

/** idct_permutation of the chosen IDCT (FF_IDCT_PERM_PARTTRANS for NEON, FF_IDCT_PERM_NONE for C). */
export const dvIdctPermutation=(idct:DvIdct):Uint8Array=>mjpegIdctPermutation(idct);
