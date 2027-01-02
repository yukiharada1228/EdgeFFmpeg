// SPDX-License-Identifier: LGPL-2.1-or-later
// The pixel kernels the pinned FFmpeg 9.0.2 MPEG-1/2 encoder calls with its default options, restated from the C
// references the AArch64 NEON routines reproduce exactly (checkasm): libavcodec/me_cmp.c (pix_abs16/8 with the x2,
// y2 and xy2 half-pel averages, sse16/8), libavcodec/mpegvideoencdsp.c (pix_sum_c, pix_norm1_c, draw_edges_8_c),
// libavcodec/hpeldsp.c and hpel_template.c (put/avg_pixels16/8 with the rounding x2/y2/xy2 interpolations),
// libavcodec/pixblockdsp.c (get_pixels, diff_pixels), libavcodec/mpegvideo_unquantize.c (the MPEG-1 and MPEG-2
// dequantizers) and libavcodec/videodsp_template.c (emulated_edge_mc). Copyright (c) 2000-2004 Fabrice Bellard,
// Michael Niedermayer. See ../../NOTICE-MPEG12-ENCODER.

/** One 8-bit plane: `data[offset + y * stride + x]`. */
export interface Plane {readonly data:Uint8Array;readonly stride:number;readonly offset:number}

/** pix_abs16/8 (sad): sum of |a - b| over `w` x `h`. */
export function sad(a:Uint8Array,ao:number,b:Uint8Array,bo:number,stride:number,w:number,h:number):number{
 let sum=0;
 for(let y=0;y<h;y++){const ra=ao+y*stride,rb=bo+y*stride;for(let x=0;x<w;x++){const d=a[ra+x]!-b[rb+x]!;sum+=d<0?-d:d;}}
 return sum;
}
/** pix_abs*_x2: |a - avg2(b[x], b[x + 1])|, avg2 = (p + q + 1) >> 1. */
export function sadX2(a:Uint8Array,ao:number,b:Uint8Array,bo:number,stride:number,w:number,h:number):number{
 let sum=0;
 for(let y=0;y<h;y++){const ra=ao+y*stride,rb=bo+y*stride;for(let x=0;x<w;x++){const d=a[ra+x]!-((b[rb+x]!+b[rb+x+1]!+1)>>1);sum+=d<0?-d:d;}}
 return sum;
}
/** pix_abs*_y2: |a - avg2(b[x], b[x + stride])|. */
export function sadY2(a:Uint8Array,ao:number,b:Uint8Array,bo:number,stride:number,w:number,h:number):number{
 let sum=0;
 for(let y=0;y<h;y++){const ra=ao+y*stride,rb=bo+y*stride;for(let x=0;x<w;x++){const d=a[ra+x]!-((b[rb+x]!+b[rb+x+stride]!+1)>>1);sum+=d<0?-d:d;}}
 return sum;
}
/** pix_abs*_xy2: |a - avg4(...)|, avg4 = (p + q + r + s + 2) >> 2. */
export function sadXY2(a:Uint8Array,ao:number,b:Uint8Array,bo:number,stride:number,w:number,h:number):number{
 let sum=0;
 for(let y=0;y<h;y++){const ra=ao+y*stride,rb=bo+y*stride;for(let x=0;x<w;x++){const d=a[ra+x]!-((b[rb+x]!+b[rb+x+1]!+b[rb+x+stride]!+b[rb+x+stride+1]!+2)>>2);sum+=d<0?-d:d;}}
 return sum;
}
/** The four half-pel SAD variants indexed by dxy ((dy << 1) | dx). */
export const sadHalf=[sad,sadX2,sadY2,sadXY2] as const;
/** sse16/sse8: sum of squared differences. */
export function sse(a:Uint8Array,ao:number,b:Uint8Array,bo:number,stride:number,w:number,h:number):number{
 let sum=0;
 for(let y=0;y<h;y++){const ra=ao+y*stride,rb=bo+y*stride;for(let x=0;x<w;x++){const d=a[ra+x]!-b[rb+x]!;sum+=d*d;}}
 return sum;
}
/** pix_sum_c: sum of a 16x16 block. */
export function pixSum(p:Uint8Array,o:number,stride:number):number{
 let sum=0;for(let y=0;y<16;y++){const r=o+y*stride;for(let x=0;x<16;x++)sum+=p[r+x]!;}return sum;
}
/** pix_norm1_c: sum of squares of a 16x16 block. */
export function pixNorm1(p:Uint8Array,o:number,stride:number):number{
 let sum=0;for(let y=0;y<16;y++){const r=o+y*stride;for(let x=0;x<16;x++){const v=p[r+x]!;sum+=v*v;}}return sum;
}
/**
 * put_pixels{16,8}{,_x2,_y2,_xy2}: the rounding half-pel interpolations (hpel_template.c, hpeldsp.c); `dxy` selects the
 * variant. Writes `w` x `h` pixels to dst.
 */
export function putPixels(dst:Uint8Array,dOff:number,src:Uint8Array,sOff:number,stride:number,w:number,h:number,dxy:number):void{
 for(let y=0;y<h;y++){
  const d=dOff+y*stride,s=sOff+y*stride;
  for(let x=0;x<w;x++){
   let v:number;
   switch(dxy){
    case 0:v=src[s+x]!;break;
    case 1:v=(src[s+x]!+src[s+x+1]!+1)>>1;break;
    case 2:v=(src[s+x]!+src[s+x+stride]!+1)>>1;break;
    default:v=(src[s+x]!+src[s+x+1]!+src[s+x+stride]!+src[s+x+stride+1]!+2)>>2;
   }
   dst[d+x]=v;
  }
 }
}
/**
 * put_no_rnd_pixels{16,8}{,_x2,_y2,_xy2} (hpeldsp.c, hpel_template.c with no_rnd_avg): the truncating half-pel
 * interpolations the H.263-family encoders use when no_rounding is set.
 */
export function putPixelsNoRnd(dst:Uint8Array,dOff:number,src:Uint8Array,sOff:number,stride:number,w:number,h:number,dxy:number):void{
 for(let y=0;y<h;y++){
  const d=dOff+y*stride,s=sOff+y*stride;
  for(let x=0;x<w;x++){
   let v:number;
   switch(dxy){
    case 0:v=src[s+x]!;break;
    case 1:v=(src[s+x]!+src[s+x+1]!)>>1;break;
    case 2:v=(src[s+x]!+src[s+x+stride]!)>>1;break;
    default:v=(src[s+x]!+src[s+x+1]!+src[s+x+stride]!+src[s+x+stride+1]!+1)>>2;
   }
   dst[d+x]=v;
  }
 }
}
/** avg_pixels*: put_pixels' interpolation averaged into dst with rnd_avg ((d + v + 1) >> 1). */
export function avgPixels(dst:Uint8Array,dOff:number,src:Uint8Array,sOff:number,stride:number,w:number,h:number,dxy:number):void{
 for(let y=0;y<h;y++){
  const d=dOff+y*stride,s=sOff+y*stride;
  for(let x=0;x<w;x++){
   let v:number;
   switch(dxy){
    case 0:v=src[s+x]!;break;
    case 1:v=(src[s+x]!+src[s+x+1]!+1)>>1;break;
    case 2:v=(src[s+x]!+src[s+x+stride]!+1)>>1;break;
    default:v=(src[s+x]!+src[s+x+1]!+src[s+x+stride]!+src[s+x+stride+1]!+2)>>2;
   }
   dst[d+x]=(dst[d+x]!+v+1)>>1;
  }
 }
}
/** get_pixels: an 8x8 block of samples widened to int16. */
export function getPixels(block:Int16Array,src:Uint8Array,o:number,stride:number):void{
 for(let y=0;y<8;y++)for(let x=0;x<8;x++)block[y*8+x]=src[o+y*stride+x]!;
}
/** diff_pixels: src1 - src2 over an 8x8 block. */
export function diffPixels(block:Int16Array,a:Uint8Array,ao:number,b:Uint8Array,bo:number,stride:number):void{
 for(let y=0;y<8;y++)for(let x=0;x<8;x++)block[y*8+x]=a[ao+y*stride+x]!-b[bo+y*stride+x]!;
}
/**
 * emulated_edge_mc for a block read at (x, y) of a w x h picture: every sample comes from the nearest position inside the
 * picture. Writes a `bw` x `bh` block with stride `stride` into dst at dOff.
 */
export function emulatedEdge(dst:Uint8Array,dOff:number,stride:number,plane:Plane,bw:number,bh:number,x:number,y:number,w:number,h:number):void{
 for(let j=0;j<bh;j++){
  const sy=Math.min(Math.max(y+j,0),h-1),row=plane.offset+sy*plane.stride;
  for(let i=0;i<bw;i++){const sx=Math.min(Math.max(x+i,0),w-1);dst[dOff+j*stride+i]=plane.data[row+sx]!;}
 }
}
/**
 * draw_edges_8_c with EDGE_BOTTOM for a `width` x `height` picture: the left and right `w` columns replicate the edge samples
 * and the `h` rows below the last one copy it (with its extended columns). Only the columns right of the picture and the rows
 * below it are kept here: the encoder reads the 16-aligned area, never the left or top borders.
 */
export function drawEdgesBottomRight(plane:Plane,width:number,height:number,w:number,h:number):void{
 const {data,stride,offset}=plane;
 for(let y=0;y<height;y++){const row=offset+y*stride,edge=data[row+width-1]!;for(let x=0;x<w;x++)data[row+width+x]=edge;}
 const last=offset+(height-1)*stride;
 for(let i=1;i<=h;i++)data.copyWithin(last+i*stride,last,last+width+w);
}
