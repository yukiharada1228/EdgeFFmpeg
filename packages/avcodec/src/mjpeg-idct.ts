// SPDX-License-Identifier: LGPL-2.1-or-later
// The two 8-bit IDCTs the pinned MJPEG decoder selects with idct=auto: the C simple IDCT
// (libavcodec/simple_idct_template.c, ff_simple_idct_put_int16_8bit, FF_IDCT_PERM_NONE) used by the
// linux-x64 reference and by -idct simple / -cpuflags 0, and the AArch64 NEON simple IDCT
// (libavcodec/aarch64/simple_idct_neon.S, ff_simple_idct_put_neon, FF_IDCT_PERM_PARTTRANS) that
// ff_idctdsp_init_aarch64 installs on the darwin-arm64 reference. The NEON routine keeps 16-bit lanes
// between passes, adds the column rounding constant in 16 bits, takes the high halves of the column
// sums (addhn/subhn) and saturates with a truncating shift (sqshrun #4), so its pixels differ from the
// C routine; both are reproduced lane for lane. See ../NOTICE-MJPEG.

/** The coefficient order each IDCT expects: idct_permutation[natural index] from ff_init_scantable_permutation. */
export type MjpegIdct='c'|'neon';
export function mjpegIdctPermutation(idct:MjpegIdct):Uint8Array{
 const permutation=new Uint8Array(64);
 for(let i=0;i<64;i++)permutation[i]=idct==='neon'?(i&0x24)|((i&3)<<3)|((i>>3)&3):i;
 return permutation;
}
const W1=22725,W2=21407,W3=19266,W4=16383,W5=12873,W6=8867,W7=4520;
const int16=(value:number)=>(value<<16)>>16;
const clipUint8=(value:number)=>value<0?0:value>255?255:value;

/** ff_simple_idct_put_int16_8bit: idctRowCondDC on every row, then idctSparseColPut on every column. */
export function simpleIdctPutC(block:Int16Array,dest:Uint8Array,offset:number,stride:number):void{simpleIdctC(block,dest,offset,stride,false);}
/** ff_simple_idct_add_int16_8bit: the same row pass, then idctSparseColAdd (av_clip_uint8(dest + (x >> COL_SHIFT))). */
export function simpleIdctAddC(block:Int16Array,dest:Uint8Array,offset:number,stride:number):void{simpleIdctC(block,dest,offset,stride,true);}
/** idctRowCondDC_int16_8bit (simple_idct_template.c, extra_shift 0) on the row of `block` starting at `o`. */
export function simpleIdctRowCondDc(block:Int16Array,o:number):void{
 if(block[o+1]===0&&block[o+2]===0&&block[o+3]===0&&block[o+4]===0&&block[o+5]===0&&block[o+6]===0&&block[o+7]===0){
  // (row[0] * (1 << DC_SHIFT)) & 0xffff replicated to every coefficient of the row.
  const dc=int16(block[o]!*8);
  for(let c=0;c<8;c++)block[o+c]=dc;
  return;
 }
 const r0=block[o]!,r1=block[o+1]!,r2=block[o+2]!,r3=block[o+3]!,r4=block[o+4]!,r5=block[o+5]!,r6=block[o+6]!,r7=block[o+7]!;
 let a0=(Math.imul(W4,r0)+1024)|0;let a1=a0,a2=a0,a3=a0;
 a0=(a0+Math.imul(W2,r2))|0;a1=(a1+Math.imul(W6,r2))|0;a2=(a2-Math.imul(W6,r2))|0;a3=(a3-Math.imul(W2,r2))|0;
 let b0=(Math.imul(W1,r1)+Math.imul(W3,r3))|0,b1=(Math.imul(W3,r1)-Math.imul(W7,r3))|0,b2=(Math.imul(W5,r1)-Math.imul(W1,r3))|0,b3=(Math.imul(W7,r1)-Math.imul(W5,r3))|0;
 a0=(a0+Math.imul(W4,r4)+Math.imul(W6,r6))|0;a1=(a1-Math.imul(W4,r4)-Math.imul(W2,r6))|0;a2=(a2-Math.imul(W4,r4)+Math.imul(W2,r6))|0;a3=(a3+Math.imul(W4,r4)-Math.imul(W6,r6))|0;
 b0=(b0+Math.imul(W5,r5)+Math.imul(W7,r7))|0;b1=(b1-Math.imul(W1,r5)-Math.imul(W5,r7))|0;b2=(b2+Math.imul(W7,r5)+Math.imul(W3,r7))|0;b3=(b3+Math.imul(W3,r5)-Math.imul(W1,r7))|0;
 block[o]=int16(((a0+b0)|0)>>11);block[o+7]=int16(((a0-b0)|0)>>11);
 block[o+1]=int16(((a1+b1)|0)>>11);block[o+6]=int16(((a1-b1)|0)>>11);
 block[o+2]=int16(((a2+b2)|0)>>11);block[o+5]=int16(((a2-b2)|0)>>11);
 block[o+3]=int16(((a3+b3)|0)>>11);block[o+4]=int16(((a3-b3)|0)>>11);
}
function simpleIdctC(block:Int16Array,dest:Uint8Array,offset:number,stride:number,add:boolean):void{
 for(let r=0;r<8;r++)simpleIdctRowCondDc(block,r*8);
 for(let c=0;c<8;c++){
  const c0=block[c]!,c1=block[8+c]!,c2=block[16+c]!,c3=block[24+c]!,c4=block[32+c]!,c5=block[40+c]!,c6=block[48+c]!,c7=block[56+c]!;
  let a0=Math.imul(W4,c0+32);let a1=a0,a2=a0,a3=a0;
  a0=(a0+Math.imul(W2,c2))|0;a1=(a1+Math.imul(W6,c2))|0;a2=(a2-Math.imul(W6,c2))|0;a3=(a3-Math.imul(W2,c2))|0;
  let b0=(Math.imul(W1,c1)+Math.imul(W3,c3))|0,b1=(Math.imul(W3,c1)-Math.imul(W7,c3))|0,b2=(Math.imul(W5,c1)-Math.imul(W1,c3))|0,b3=(Math.imul(W7,c1)-Math.imul(W5,c3))|0;
  a0=(a0+Math.imul(W4,c4)+Math.imul(W6,c6))|0;a1=(a1-Math.imul(W4,c4)-Math.imul(W2,c6))|0;a2=(a2-Math.imul(W4,c4)+Math.imul(W2,c6))|0;a3=(a3+Math.imul(W4,c4)-Math.imul(W6,c6))|0;
  b0=(b0+Math.imul(W5,c5)+Math.imul(W7,c7))|0;b1=(b1-Math.imul(W1,c5)-Math.imul(W5,c7))|0;b2=(b2+Math.imul(W7,c5)+Math.imul(W3,c7))|0;b3=(b3+Math.imul(W3,c5)-Math.imul(W1,c7))|0;
  const base=offset+c,values=[(a0+b0)|0,(a1+b1)|0,(a2+b2)|0,(a3+b3)|0,(a3-b3)|0,(a2-b2)|0,(a1-b1)|0,(a0-b0)|0];
  for(let r=0;r<8;r++){const at=base+r*stride;dest[at]=clipUint8((add?dest[at]!:0)+(values[r]!>>20));}
 }
}

/** The eight 32-bit lane sums of one idct_col4_top + odd/even stage (a0..a3 even, b0..b3 odd) for inputs x0..x7 and rounding a. */
function butterfly(a:number,x1:number,x2:number,x3:number,x4:number,x5:number,x6:number,x7:number,out:Int32Array):void{
 const e0=(a+Math.imul(W2,x2)+Math.imul(W4,x4)+Math.imul(W6,x6))|0,e1=(a+Math.imul(W6,x2)-Math.imul(W4,x4)-Math.imul(W2,x6))|0;
 const e2=(a-Math.imul(W6,x2)-Math.imul(W4,x4)+Math.imul(W2,x6))|0,e3=(a-Math.imul(W2,x2)+Math.imul(W4,x4)-Math.imul(W6,x6))|0;
 const o0=(Math.imul(W1,x1)+Math.imul(W3,x3)+Math.imul(W5,x5)+Math.imul(W7,x7))|0,o1=(Math.imul(W3,x1)-Math.imul(W7,x3)-Math.imul(W1,x5)-Math.imul(W5,x7))|0;
 const o2=(Math.imul(W5,x1)-Math.imul(W1,x3)+Math.imul(W7,x5)+Math.imul(W3,x7))|0,o3=(Math.imul(W7,x1)-Math.imul(W5,x3)+Math.imul(W3,x5)-Math.imul(W1,x7))|0;
 out[0]=(e0+o0)|0;out[1]=(e1+o1)|0;out[2]=(e2+o2)|0;out[3]=(e3+o3)|0;out[4]=(e3-o3)|0;out[5]=(e2-o2)|0;out[6]=(e1-o1)|0;out[7]=(e0-o0)|0;
}
const trn1h=(a:Int16Array,b:Int16Array)=>Int16Array.of(a[0]!,b[0]!,a[2]!,b[2]!,a[4]!,b[4]!,a[6]!,b[6]!);
const trn2h=(a:Int16Array,b:Int16Array)=>Int16Array.of(a[1]!,b[1]!,a[3]!,b[3]!,a[5]!,b[5]!,a[7]!,b[7]!);
const trn1s=(a:Int16Array,b:Int16Array)=>Int16Array.of(a[0]!,a[1]!,b[0]!,b[1]!,a[4]!,a[5]!,b[4]!,b[5]!);
const trn2s=(a:Int16Array,b:Int16Array)=>Int16Array.of(a[2]!,a[3]!,b[2]!,b[3]!,a[6]!,a[7]!,b[6]!,b[7]!);

/**
 * ff_simple_idct_put_neon over a PARTTRANS-permuted block: idct_row4_neon on block[0..31] and block[32..63]
 * (shrn #11 narrowing and the trn1/trn2 transposes), idct_col4_neon1/2 on the low and high lanes, then sqshrun #4.
 */
export function simpleIdctPutNeon(block:Int16Array,dest:Uint8Array,offset:number,stride:number):void{simpleIdctNeon(block,dest,offset,stride,false);}
/**
 * ff_simple_idct_add_neon: the same passes, then sshr #4 on the high halves, uaddw of the destination bytes into the 16-bit
 * lanes (wrapping) and sqxtun saturation.
 */
export function simpleIdctAddNeon(block:Int16Array,dest:Uint8Array,offset:number,stride:number):void{simpleIdctNeon(block,dest,offset,stride,true);}
function simpleIdctNeon(block:Int16Array,dest:Uint8Array,offset:number,stride:number,add:boolean):void{
 const sums=new Int32Array(8),registers:Int16Array[]=[];
 for(let pass=0;pass<2;pass++){
  const base=pass*32,y=[0,1,2,3].map(n=>block.subarray(base+n*8,base+n*8+8));
  const narrowed=[new Int16Array(8),new Int16Array(8),new Int16Array(8),new Int16Array(8)];
  for(let k=0;k<4;k++){
   // v23 = (1 << (ROW_SHIFT - 1)) + z4 * y1[k]; the even/odd terms follow idct_col4_top and the high-lane block.
   butterfly((1024+Math.imul(W4,y[0]![k]!))|0,y[1]![k]!,y[2]![k]!,y[3]![k]!,y[0]![4+k]!,y[1]![4+k]!,y[2]![4+k]!,y[3]![4+k]!,sums);
   const shrn=(value:number)=>int16(value>>11);
   narrowed[0]![k]=shrn(sums[0]!);narrowed[1]![k]=shrn(sums[1]!);narrowed[2]![k]=shrn(sums[2]!);narrowed[3]![k]=shrn(sums[3]!);
   // shrn2: y1.high = a3-b3, y2.high = a2-b2, y3.high = a1-b1, y4.high = a0-b0.
   narrowed[0]![4+k]=shrn(sums[4]!);narrowed[1]![4+k]=shrn(sums[5]!);narrowed[2]![4+k]=shrn(sums[6]!);narrowed[3]![4+k]=shrn(sums[7]!);
  }
  const t16=trn1h(narrowed[0]!,narrowed[1]!),t17=trn2h(narrowed[0]!,narrowed[1]!),t18=trn1h(narrowed[2]!,narrowed[3]!),t19=trn2h(narrowed[2]!,narrowed[3]!);
  registers.push(trn1s(t16,t18),trn1s(t17,t19),trn2s(t16,t18),trn2s(t17,t19));
 }
 for(let half=0;half<2;half++){
  for(let k=0;k<4;k++){
   const lane=half*4+k,x=(n:number)=>registers[n]![lane]!;
   // dup z4c; add (16-bit); smull by z4.
   butterfly(Math.imul(int16(x(0)+32),W4),x(1),x(2),x(3),x(4),x(5),x(6),x(7),sums);
   for(let r=0;r<8;r++){
    const high=sums[r]!>>16,at=offset+r*stride+lane,pixel=add?int16((high>>4)+dest[at]!):high>>4;
    dest[at]=pixel<0?0:pixel>255?255:pixel;
   }
  }
 }
}
