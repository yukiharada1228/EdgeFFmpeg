// SPDX-License-Identifier: LGPL-2.1-or-later
// The ProRes inverse transform, adapted from the C reference of FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8:
// libavcodec/proresdsp.c (prores_idct_10, prores_idct_12, put_pixel, prores_idct_put_10_c/_12_c) over
// libavcodec/simple_idct_template.c instantiated with IN_IDCT_DEPTH 16 for BIT_DEPTH 10 with EXTRA_SHIFT
// (idctRowCondDC_extrashift_10, idctSparseCol_extrashift_10) and BIT_DEPTH 12 (idctRowCondDC_int16_12bit,
// idctSparseCol_int16_12bit), including the HAVE_FAST_64BIT DC-only row shortcut. The pinned builds run these C functions:
// aarch64 has no ProRes assembly and the linux-x64 pin is built with --disable-x86asm. Sums wrap like the C SUINT
// (unsigned) arithmetic and every int16_t store truncates. See ../../NOTICE-PRORES-DECODER.

/** The constants one simple_idct_template.c instantiation uses. */
interface IdctProfile {
  readonly w1:number;readonly w2:number;readonly w3:number;readonly w4:number;readonly w5:number;readonly w6:number;readonly w7:number;
  readonly rowShift:number;readonly colShift:number;readonly dcShift:number;readonly extraShift:number;
  /** CLIP_MAX_10 or CLIP_MAX_12 of proresdsp.c. */
  readonly clipMax:number;
}
/** BIT_DEPTH 10 with EXTRA_SHIFT (ROW_SHIFT 13, COL_SHIFT 18, DC_SHIFT 1), called with extra_shift 2. */
export const PRORES_IDCT_10:IdctProfile=Object.freeze({w1:22725,w2:21407,w3:19265,w4:16384,w5:12873,w6:8867,w7:4520,rowShift:13,colShift:18,dcShift:1,extraShift:2,clipMax:(1<<10)-4-1});
/** BIT_DEPTH 12 (ROW_SHIFT 16, COL_SHIFT 17, DC_SHIFT -1), called with extra_shift 0. */
export const PRORES_IDCT_12:IdctProfile=Object.freeze({w1:45451,w2:42813,w3:38531,w4:32767,w5:25746,w6:17734,w7:9041,rowShift:16,colShift:17,dcShift:-1,extraShift:0,clipMax:(1<<12)-4-1});
const CLIP_MIN=1<<2;
const imul=Math.imul;

/** idctRowCondDC(_extrashift) on the eight int16 coefficients at `at`. */
function idctRow(row:Int16Array,at:number,p:IdctProfile):void{
  const extra=p.extraShift;
  const r0=row[at]!,r1=row[at+1]!,r2=row[at+2]!,r3=row[at+3]!,r4=row[at+4]!,r5=row[at+5]!,r6=row[at+6]!,r7=row[at+7]!;
  // HAVE_FAST_64BIT: everything but row[0] is zero.
  if(!(r1|r2|r3|r4|r5|r6|r7)){
    const temp=p.dcShift-extra>=0?(r0*(1<<(p.dcShift-extra)))&0xffff:((r0+(1<<(extra-p.dcShift-1)))>>(extra-p.dcShift))&0xffff;
    row.fill(temp,at,at+8);
    return;
  }
  const shift=p.rowShift+extra;
  let a0=(imul(p.w4,r0)+(1<<(shift-1)))|0;
  let a1=a0,a2=a0,a3=a0;
  a0=(a0+imul(p.w2,r2))|0;a1=(a1+imul(p.w6,r2))|0;a2=(a2-imul(p.w6,r2))|0;a3=(a3-imul(p.w2,r2))|0;
  let b0=imul(p.w1,r1);b0=(b0+imul(p.w3,r3))|0;
  let b1=imul(p.w3,r1);b1=(b1+imul(-p.w7,r3))|0;
  let b2=imul(p.w5,r1);b2=(b2+imul(-p.w1,r3))|0;
  let b3=imul(p.w7,r1);b3=(b3+imul(-p.w5,r3))|0;
  if(r4|r5|r6|r7){
    a0=(a0+((imul(p.w4,r4)+imul(p.w6,r6))|0))|0;
    a1=(a1+((imul(-p.w4,r4)-imul(p.w2,r6))|0))|0;
    a2=(a2+((imul(-p.w4,r4)+imul(p.w2,r6))|0))|0;
    a3=(a3+((imul(p.w4,r4)-imul(p.w6,r6))|0))|0;
    b0=(b0+imul(p.w5,r5))|0;b0=(b0+imul(p.w7,r7))|0;
    b1=(b1+imul(-p.w1,r5))|0;b1=(b1+imul(-p.w5,r7))|0;
    b2=(b2+imul(p.w7,r5))|0;b2=(b2+imul(p.w3,r7))|0;
    b3=(b3+imul(p.w3,r5))|0;b3=(b3+imul(-p.w1,r7))|0;
  }
  row[at]=((a0+b0)|0)>>shift;row[at+7]=((a0-b0)|0)>>shift;
  row[at+1]=((a1+b1)|0)>>shift;row[at+6]=((a1-b1)|0)>>shift;
  row[at+2]=((a2+b2)|0)>>shift;row[at+5]=((a2-b2)|0)>>shift;
  row[at+3]=((a3+b3)|0)>>shift;row[at+4]=((a3-b3)|0)>>shift;
}

/** idctSparseCol(_extrashift) on column `at` (stride 8). */
function idctColumn(col:Int16Array,at:number,p:IdctProfile):void{
  const shift=p.colShift,bias=Math.trunc((1<<(shift-1))/p.w4);
  const c0=col[at]!,c1=col[at+8]!,c2=col[at+16]!,c3=col[at+24]!,c4=col[at+32]!,c5=col[at+40]!,c6=col[at+48]!,c7=col[at+56]!;
  let a0=imul(p.w4,c0+bias);
  let a1=a0,a2=a0,a3=a0;
  a0=(a0+imul(p.w2,c2))|0;a1=(a1+imul(p.w6,c2))|0;a2=(a2+imul(-p.w6,c2))|0;a3=(a3+imul(-p.w2,c2))|0;
  let b0=imul(p.w1,c1),b1=imul(p.w3,c1),b2=imul(p.w5,c1),b3=imul(p.w7,c1);
  b0=(b0+imul(p.w3,c3))|0;b1=(b1+imul(-p.w7,c3))|0;b2=(b2+imul(-p.w1,c3))|0;b3=(b3+imul(-p.w5,c3))|0;
  if(c4){a0=(a0+imul(p.w4,c4))|0;a1=(a1+imul(-p.w4,c4))|0;a2=(a2+imul(-p.w4,c4))|0;a3=(a3+imul(p.w4,c4))|0;}
  if(c5){b0=(b0+imul(p.w5,c5))|0;b1=(b1+imul(-p.w1,c5))|0;b2=(b2+imul(p.w7,c5))|0;b3=(b3+imul(p.w3,c5))|0;}
  if(c6){a0=(a0+imul(p.w6,c6))|0;a1=(a1+imul(-p.w2,c6))|0;a2=(a2+imul(p.w2,c6))|0;a3=(a3+imul(-p.w6,c6))|0;}
  if(c7){b0=(b0+imul(p.w7,c7))|0;b1=(b1+imul(-p.w5,c7))|0;b2=(b2+imul(p.w3,c7))|0;b3=(b3+imul(-p.w1,c7))|0;}
  col[at]=((a0+b0)|0)>>shift;col[at+8]=((a1+b1)|0)>>shift;col[at+16]=((a2+b2)|0)>>shift;col[at+24]=((a3+b3)|0)>>shift;
  col[at+32]=((a3-b3)|0)>>shift;col[at+40]=((a2-b2)|0)>>shift;col[at+48]=((a1-b1)|0)>>shift;col[at+56]=((a0-b0)|0)>>shift;
}

/**
 * prores_idct_10/12: dequantise in place (int16 products), the eight row passes, the +8192 bias on the first row and the
 * eight column passes. `block` is the 64 coefficients at `offset`; `qmat` the scaled int16 matrix.
 */
export function proresIdct(block:Int16Array,offset:number,qmat:Int16Array,p:IdctProfile):void{
  for(let i=0;i<64;i++)block[offset+i]=block[offset+i]!*qmat[i]!;
  for(let i=0;i<8;i++)idctRow(block,offset+i*8,p);
  for(let i=0;i<8;i++){block[offset+i]=block[offset+i]!+8192;idctColumn(block,offset+i,p);}
}

/**
 * prores_idct_put_10_c/_12_c: the transform, then put_pixel's clip to [4, (1 << depth) - 5] into an 8x8 area of `dst`
 * starting at sample `at` with a row stride of `stride` samples.
 */
export function proresIdctPut(dst:Uint16Array,at:number,stride:number,block:Int16Array,offset:number,qmat:Int16Array,p:IdctProfile):void{
  proresIdct(block,offset,qmat,p);
  const max=p.clipMax;
  for(let y=0;y<8;y++,at+=stride)for(let x=0;x<8;x++){
    const v=block[offset+(y<<3)+x]!;
    dst[at+x]=v<CLIP_MIN?CLIP_MIN:v>max?max:v;
  }
}
