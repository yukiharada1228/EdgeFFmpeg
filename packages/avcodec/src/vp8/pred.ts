// SPDX-License-Identifier: LGPL-2.1-or-later
// The intra predictors ff_h264_pred_init installs for AV_CODEC_ID_VP8 at 8 bits, adapted from FFmpeg 9.0.2 at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavcodec/h264pred.c (pred4x4_vertical_vp8, pred4x4_horizontal_vp8,
// pred4x4_vertical_left_vp8, pred4x4_tm_vp8, pred4x4_127_dc/129_dc, pred8x8_tm_vp8, pred16x16_tm_vp8 and the rv40
// 8x8 DC family VP8 uses) and h264pred_template.c (the H.264 4x4, 8x8 and 16x16 modes). The aarch64 NEON overrides
// for VP8 (16x16 vertical/horizontal) are bit-identical copies. See ../../NOTICE-VP8-DECODER.

// h264pred.h mode numbers (4x4).
export const VERT_PRED=0,HOR_PRED=1,DC_PRED=2,DIAG_DOWN_LEFT_PRED=3,DIAG_DOWN_RIGHT_PRED=4,VERT_RIGHT_PRED=5,HOR_DOWN_PRED=6,
  VERT_LEFT_PRED=7,HOR_UP_PRED=8,TM_VP8_PRED=9,VERT_VP8_PRED=10,DC_127_PRED=12,DC_129_PRED=13,HOR_VP8_PRED=14;
// 8x8 / 16x16 mode numbers.
export const DC_PRED8x8=0,HOR_PRED8x8=1,VERT_PRED8x8=2,PLANE_PRED8x8=3,LEFT_DC_PRED8x8=4,TOP_DC_PRED8x8=5,DC_128_PRED8x8=6,DC_127_PRED8x8=7,DC_129_PRED8x8=8;

const clipU8=(v:number)=>v<0?0:v>255?255:v;
function fill(src:Uint8Array,s:number,stride:number,size:number,value:number):void{
  for(let y=0;y<size;y++,s+=stride)src.fill(value,s,s+size);
}

/** pred16x16[mode] (size 16) or pred8x8[mode] (size 8) for the VP8 table. */
export function predBlock(mode:number,size:number,src:Uint8Array,s:number,stride:number):void{
  switch(mode){
    case DC_PRED8x8:{
      let dc=0;
      if(size===16){for(let i=0;i<16;i++)dc+=src[s-1+i*stride]!+src[s+i-stride]!;fill(src,s,stride,16,(dc+16)>>5);}
      // pred8x8_dc_rv40: one DC over the whole 8x8 block.
      else{for(let i=0;i<8;i++)dc+=src[s-1+i*stride]!+src[s+i-stride]!;fill(src,s,stride,8,(dc+8)>>4);}
      return;
    }
    case LEFT_DC_PRED8x8:{let dc=0;for(let i=0;i<size;i++)dc+=src[s-1+i*stride]!;fill(src,s,stride,size,(dc+(size>>1))>>(size===16?4:3));return;}
    case TOP_DC_PRED8x8:{let dc=0;for(let i=0;i<size;i++)dc+=src[s+i-stride]!;fill(src,s,stride,size,(dc+(size>>1))>>(size===16?4:3));return;}
    case DC_128_PRED8x8:fill(src,s,stride,size,128);return;
    case DC_127_PRED8x8:fill(src,s,stride,size,127);return;
    case DC_129_PRED8x8:fill(src,s,stride,size,129);return;
    case VERT_PRED8x8:for(let y=0;y<size;y++)src.copyWithin(s+y*stride,s-stride,s-stride+size);return;
    case HOR_PRED8x8:for(let y=0;y<size;y++)src.fill(src[s-1+y*stride]!,s+y*stride,s+y*stride+size);return;
    case PLANE_PRED8x8:{
      // pred16x16_tm_vp8 / pred8x8_tm_vp8: crop(top[x] + left - topleft).
      const tl=src[s-1-stride]!;
      for(let y=0;y<size;y++){const row=s+y*stride,left=src[row-1]!-tl;for(let x=0;x<size;x++)src[row+x]=clipU8(src[s-stride+x]!+left);}
      return;
    }
  }
  throw new Error(`Unknown VP8 block prediction mode ${mode}`);
}

/** pred4x4[mode](src, topright, stride) for the VP8 table; the top-right pixels come from tr[t..t+3]. */
export function pred4x4(mode:number,src:Uint8Array,s:number,tr:Uint8Array,t:number,stride:number):void{
  const top=(i:number)=>src[s+i-stride]!,left=(i:number)=>src[s-1+i*stride]!;
  const put=(x:number,y:number,v:number)=>{src[s+x+y*stride]=v;};
  switch(mode){
    case VERT_PRED:{
      const lt=src[s-1-stride]!,t0=top(0),t1=top(1),t2=top(2),t3=top(3),t4=tr[t]!;
      const v=[(lt+2*t0+t1+2)>>2,(t0+2*t1+t2+2)>>2,(t1+2*t2+t3+2)>>2,(t2+2*t3+t4+2)>>2];
      for(let y=0;y<4;y++)for(let x=0;x<4;x++)put(x,y,v[x]!);
      return;
    }
    case HOR_PRED:{
      const lt=src[s-1-stride]!,l0=left(0),l1=left(1),l2=left(2),l3=left(3);
      const v=[(lt+2*l0+l1+2)>>2,(l0+2*l1+l2+2)>>2,(l1+2*l2+l3+2)>>2,(l2+2*l3+l3+2)>>2];
      for(let y=0;y<4;y++)for(let x=0;x<4;x++)put(x,y,v[y]!);
      return;
    }
    case DC_PRED:{
      const dc=(top(0)+top(1)+top(2)+top(3)+left(0)+left(1)+left(2)+left(3)+4)>>3;
      for(let y=0;y<4;y++)for(let x=0;x<4;x++)put(x,y,dc);
      return;
    }
    case DIAG_DOWN_LEFT_PRED:{
      const t0=top(0),t1=top(1),t2=top(2),t3=top(3),t4=tr[t]!,t5=tr[t+1]!,t6=tr[t+2]!,t7=tr[t+3]!;
      put(0,0,(t0+t2+2*t1+2)>>2);
      {const v=(t1+t3+2*t2+2)>>2;put(1,0,v);put(0,1,v);}
      {const v=(t2+t4+2*t3+2)>>2;put(2,0,v);put(1,1,v);put(0,2,v);}
      {const v=(t3+t5+2*t4+2)>>2;put(3,0,v);put(2,1,v);put(1,2,v);put(0,3,v);}
      {const v=(t4+t6+2*t5+2)>>2;put(3,1,v);put(2,2,v);put(1,3,v);}
      {const v=(t5+t7+2*t6+2)>>2;put(3,2,v);put(2,3,v);}
      put(3,3,(t6+3*t7+2)>>2);
      return;
    }
    case DIAG_DOWN_RIGHT_PRED:{
      const lt=src[s-1-stride]!,t0=top(0),t1=top(1),t2=top(2),t3=top(3),l0=left(0),l1=left(1),l2=left(2),l3=left(3);
      put(0,3,(l3+2*l2+l1+2)>>2);
      {const v=(l2+2*l1+l0+2)>>2;put(0,2,v);put(1,3,v);}
      {const v=(l1+2*l0+lt+2)>>2;put(0,1,v);put(1,2,v);put(2,3,v);}
      {const v=(l0+2*lt+t0+2)>>2;put(0,0,v);put(1,1,v);put(2,2,v);put(3,3,v);}
      {const v=(lt+2*t0+t1+2)>>2;put(1,0,v);put(2,1,v);put(3,2,v);}
      {const v=(t0+2*t1+t2+2)>>2;put(2,0,v);put(3,1,v);}
      put(3,0,(t1+2*t2+t3+2)>>2);
      return;
    }
    case VERT_RIGHT_PRED:{
      const lt=src[s-1-stride]!,t0=top(0),t1=top(1),t2=top(2),t3=top(3),l0=left(0),l1=left(1),l2=left(2);
      {const v=(lt+t0+1)>>1;put(0,0,v);put(1,2,v);}
      {const v=(t0+t1+1)>>1;put(1,0,v);put(2,2,v);}
      {const v=(t1+t2+1)>>1;put(2,0,v);put(3,2,v);}
      put(3,0,(t2+t3+1)>>1);
      {const v=(l0+2*lt+t0+2)>>2;put(0,1,v);put(1,3,v);}
      {const v=(lt+2*t0+t1+2)>>2;put(1,1,v);put(2,3,v);}
      {const v=(t0+2*t1+t2+2)>>2;put(2,1,v);put(3,3,v);}
      put(3,1,(t1+2*t2+t3+2)>>2);
      put(0,2,(lt+2*l0+l1+2)>>2);
      put(0,3,(l0+2*l1+l2+2)>>2);
      return;
    }
    case HOR_DOWN_PRED:{
      const lt=src[s-1-stride]!,t0=top(0),t1=top(1),t2=top(2),l0=left(0),l1=left(1),l2=left(2),l3=left(3);
      {const v=(lt+l0+1)>>1;put(0,0,v);put(2,1,v);}
      {const v=(l0+2*lt+t0+2)>>2;put(1,0,v);put(3,1,v);}
      put(2,0,(lt+2*t0+t1+2)>>2);
      put(3,0,(t0+2*t1+t2+2)>>2);
      {const v=(l0+l1+1)>>1;put(0,1,v);put(2,2,v);}
      {const v=(lt+2*l0+l1+2)>>2;put(1,1,v);put(3,2,v);}
      {const v=(l1+l2+1)>>1;put(0,2,v);put(2,3,v);}
      {const v=(l0+2*l1+l2+2)>>2;put(1,2,v);put(3,3,v);}
      put(0,3,(l2+l3+1)>>1);
      put(1,3,(l1+2*l2+l3+2)>>2);
      return;
    }
    case VERT_LEFT_PRED:{
      // pred4x4_vertical_left_vp8
      const t0=top(0),t1=top(1),t2=top(2),t3=top(3),t4=tr[t]!,t5=tr[t+1]!,t6=tr[t+2]!,t7=tr[t+3]!;
      put(0,0,(t0+t1+1)>>1);
      {const v=(t1+t2+1)>>1;put(1,0,v);put(0,2,v);}
      {const v=(t2+t3+1)>>1;put(2,0,v);put(1,2,v);}
      {const v=(t3+t4+1)>>1;put(3,0,v);put(2,2,v);}
      put(0,1,(t0+2*t1+t2+2)>>2);
      {const v=(t1+2*t2+t3+2)>>2;put(1,1,v);put(0,3,v);}
      {const v=(t2+2*t3+t4+2)>>2;put(2,1,v);put(1,3,v);}
      {const v=(t3+2*t4+t5+2)>>2;put(3,1,v);put(2,3,v);}
      put(3,2,(t4+2*t5+t6+2)>>2);
      put(3,3,(t5+2*t6+t7+2)>>2);
      return;
    }
    case HOR_UP_PRED:{
      const l0=left(0),l1=left(1),l2=left(2),l3=left(3);
      put(0,0,(l0+l1+1)>>1);
      put(1,0,(l0+2*l1+l2+2)>>2);
      {const v=(l1+l2+1)>>1;put(2,0,v);put(0,1,v);}
      {const v=(l1+2*l2+l3+2)>>2;put(3,0,v);put(1,1,v);}
      {const v=(l2+l3+1)>>1;put(2,1,v);put(0,2,v);}
      {const v=(l2+2*l3+l3+2)>>2;put(3,1,v);put(1,2,v);}
      put(3,2,l3);put(1,3,l3);put(0,3,l3);put(2,2,l3);put(2,3,l3);put(3,3,l3);
      return;
    }
    case TM_VP8_PRED:{
      const tl=src[s-1-stride]!;
      const t0=top(0),t1=top(1),t2=top(2),t3=top(3);
      for(let y=0;y<4;y++){const l=src[s-1+y*stride]!-tl;put(0,y,clipU8(t0+l));put(1,y,clipU8(t1+l));put(2,y,clipU8(t2+l));put(3,y,clipU8(t3+l));}
      return;
    }
    case VERT_VP8_PRED:{const t0=top(0),t1=top(1),t2=top(2),t3=top(3);for(let y=0;y<4;y++){put(0,y,t0);put(1,y,t1);put(2,y,t2);put(3,y,t3);}return;}
    case HOR_VP8_PRED:for(let y=0;y<4;y++){const l=left(y);for(let x=0;x<4;x++)put(x,y,l);}return;
    case DC_127_PRED:for(let y=0;y<4;y++)for(let x=0;x<4;x++)put(x,y,127);return;
    case DC_129_PRED:for(let y=0;y<4;y++)for(let x=0;x<4;x++)put(x,y,129);return;
  }
  throw new Error(`Unknown VP8 4x4 prediction mode ${mode}`);
}
