// SPDX-License-Identifier: LGPL-2.1-or-later
// The two forward DCTs the pinned MJPEG encoder can select for 8-bit input: ff_jpeg_fdct_islow_8 of
// libavcodec/jfdctint_template.c (BITS_IN_JSAMPLE 8: CONST_BITS 13, PASS1_BITS 4, OUT_SHIFT 4, wrapping
// 32-bit MULTIPLY, int16 stores) and ff_fdct_neon of libavcodec/aarch64/fdctdsp_neon.S (the libjpeg-turbo
// jsimd_fdct_islow_neon with PASS1_BITS 1: 16-bit lane adds, smull/smlal 32-bit products, rshrn narrowing
// and srshr for the second-pass DC/4 terms). Both leave the coefficients scaled up by 8 in natural order.
// See ../NOTICE-MJPEG.
const s16=(value:number)=>(value<<16)>>16;
/** rshrn #n: rounding right shift of a 32-bit lane (the rounding add is exact), narrowed to 16 bits. */
const rshrn=(value:number,shift:number)=>s16(Math.floor((value+2**(shift-1))/2**shift));
/** (int)(x) + (1 << (n - 1)) >> n with 32-bit wrapping, as DESCALE compiles. */
const descale=(value:number,shift:number)=>(((value|0)+(1<<(shift-1)))|0)>>shift;
const mul=(a:number,b:number)=>Math.imul(a,b);
/** ff_jpeg_fdct_islow_8 in place. */
export function jpegFdctIslow8(block:Int16Array):void{
 for(let row=0;row<64;row+=8){
  const d=(i:number)=>block[row+i]!;
  const tmp0=d(0)+d(7),tmp7=d(0)-d(7),tmp1=d(1)+d(6),tmp6=d(1)-d(6),tmp2=d(2)+d(5),tmp5=d(2)-d(5),tmp3=d(3)+d(4),tmp4=d(3)-d(4);
  const tmp10=tmp0+tmp3,tmp13=tmp0-tmp3,tmp11=tmp1+tmp2,tmp12=tmp1-tmp2;
  block[row]=s16((tmp10+tmp11)*16);block[row+4]=s16((tmp10-tmp11)*16);
  const z1=mul(tmp12+tmp13,4433);
  block[row+2]=s16(descale(z1+mul(tmp13,6270),9));block[row+6]=s16(descale(z1+mul(tmp12,-15137),9));
  odd(tmp4,tmp5,tmp6,tmp7,9,(index,value)=>{block[row+index]=s16(value);});
 }
 for(let column=0;column<8;column++){
  const d=(i:number)=>block[column+8*i]!;
  const tmp0=d(0)+d(7),tmp7=d(0)-d(7),tmp1=d(1)+d(6),tmp6=d(1)-d(6),tmp2=d(2)+d(5),tmp5=d(2)-d(5),tmp3=d(3)+d(4),tmp4=d(3)-d(4);
  const tmp10=tmp0+tmp3,tmp13=tmp0-tmp3,tmp11=tmp1+tmp2,tmp12=tmp1-tmp2;
  block[column]=s16(descale(tmp10+tmp11,4));block[column+32]=s16(descale(tmp10-tmp11,4));
  const z1=mul(tmp12+tmp13,4433);
  block[column+16]=s16(descale(z1+mul(tmp13,6270),17));block[column+48]=s16(descale(z1+mul(tmp12,-15137),17));
  odd(tmp4,tmp5,tmp6,tmp7,17,(index,value)=>{block[column+8*index]=s16(value);});
 }
}
function odd(tmp4:number,tmp5:number,tmp6:number,tmp7:number,shift:number,store:(index:number,value:number)=>void):void{
 let z1=tmp4+tmp7,z2=tmp5+tmp6,z3=tmp4+tmp6,z4=tmp5+tmp7;
 const z5=mul(z3+z4,9633);
 const t4=mul(tmp4,2446),t5=mul(tmp5,16819),t6=mul(tmp6,25172),t7=mul(tmp7,12299);
 z1=mul(z1,-7373);z2=mul(z2,-20995);z3=mul(z3,-16069);z4=mul(z4,-3196);
 z3=(z3+z5)|0;z4=(z4+z5)|0;
 store(7,descale(t4+z1+z3,shift));store(5,descale(t5+z2+z4,shift));store(3,descale(t6+z2+z3,shift));store(1,descale(t7+z1+z4,shift));
}
/** One 1-D pass of ff_fdct_neon over eight lanes: `get(k)` reads input element k of a lane, results go to `set(k, value)`. */
function neonPass(get:(k:number)=>number,set:(k:number,value:number)=>void,second:boolean):void{
 const shift=second?14:12;
 const d0=get(0),d1=get(1),d2=get(2),d3=get(3),d4=get(4),d5=get(5),d6=get(6),d7=get(7);
 const tmp0=s16(d0+d7),tmp7=s16(d0-d7),tmp1=s16(d1+d6),tmp6=s16(d1-d6),tmp2=s16(d2+d5),tmp5=s16(d2-d5),tmp3=s16(d3+d4),tmp4=s16(d3-d4);
 const tmp10=s16(tmp0+tmp3),tmp13=s16(tmp0-tmp3),tmp11=s16(tmp1+tmp2),tmp12=s16(tmp1-tmp2);
 const sum=s16(tmp10+tmp11),difference=s16(tmp10-tmp11);
 // shl #1 (first pass) or srshr #1 (second pass, rounding on the widened lane).
 set(0,second?(sum+1)>>1:s16(sum*2));set(4,second?(difference+1)>>1:s16(difference*2));
 const z1=mul(s16(tmp12+tmp13),4433);
 set(2,rshrn((z1+mul(tmp13,6270))|0,shift));set(6,rshrn((z1+mul(tmp12,-15137))|0,shift));
 const o1=s16(tmp4+tmp7),o2=s16(tmp5+tmp6),o3=s16(tmp4+tmp6),o4=s16(tmp5+tmp7);
 const z5=(mul(o3,9633)+mul(o4,9633))|0;
 const z3=(mul(o3,-16069)+z5)|0,z4=(mul(o4,-3196)+z5)|0,z1o=mul(o1,-7373),z2=mul(o2,-20995);
 set(7,rshrn((mul(tmp4,2446)+z1o+z3)|0,shift));set(5,rshrn((mul(tmp5,16819)+z2+z4)|0,shift));
 set(3,rshrn((mul(tmp6,25172)+z2+z3)|0,shift));set(1,rshrn((mul(tmp7,12299)+z1o+z4)|0,shift));
}
/** ff_fdct_neon in place: the row pass (lanes are rows after the first transpose), then the column pass. */
export function fdctNeon(block:Int16Array):void{
 const rows=new Int16Array(64);
 for(let row=0;row<8;row++)neonPass(k=>block[row*8+k]!,(k,value)=>{rows[row*8+k]=value;},false);
 for(let column=0;column<8;column++)neonPass(k=>rows[k*8+column]!,(k,value)=>{block[k*8+column]=value;},true);
}
