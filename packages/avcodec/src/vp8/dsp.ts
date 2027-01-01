// SPDX-License-Identifier: LGPL-2.1-or-later
// VP8 DSP functions adapted from the C reference of FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8:
// libavcodec/vp8dsp.c (vp8_luma_dc_wht(_dc), vp8_idct_add, vp8_idct_dc_add, the normal and simple loop filters, the
// six-tap/four-tap "epel" and bilinear motion compensation) and videodsp_template.c emulated_edge_mc. int16_t
// intermediates are wrapped like the C stores; pixel clipping is ff_crop_tab. See ../../NOTICE-VP8-DECODER.

const clipU8=(v:number)=>v<0?0:v>255?255:v;
const wrap16=(v:number)=>(v<<16)>>16;
const clipInt8=(v:number)=>v<-128?-128:v>127?127:v;

/** vp8_luma_dc_wht_c: the inverse Walsh-Hadamard transform of the Y2 block into the DC of the 16 luma blocks. */
export function lumaDcWht(block:Int16Array,dc:Int16Array):void{
  for(let i=0;i<4;i++){
    const t0=dc[i]!+dc[12+i]!,t1=dc[4+i]!+dc[8+i]!,t2=dc[4+i]!-dc[8+i]!,t3=dc[i]!-dc[12+i]!;
    dc[i]=t0+t1;dc[4+i]=t3+t2;dc[8+i]=t0-t1;dc[12+i]=t3-t2;
  }
  for(let i=0;i<4;i++){
    const t0=dc[i*4]!+dc[i*4+3]!+3,t1=dc[i*4+1]!+dc[i*4+2]!,t2=dc[i*4+1]!-dc[i*4+2]!,t3=dc[i*4]!-dc[i*4+3]!+3;
    dc[i*4]=0;dc[i*4+1]=0;dc[i*4+2]=0;dc[i*4+3]=0;
    // block[i][j][0]: luma block (row i, column j) of the [4][4][16] array.
    block[(i*4)*16]=(t0+t1)>>3;block[(i*4+1)*16]=(t3+t2)>>3;block[(i*4+2)*16]=(t0-t1)>>3;block[(i*4+3)*16]=(t3-t2)>>3;
  }
}

/** vp8_luma_dc_wht_dc_c: the Y2 block has only its DC. */
export function lumaDcWhtDc(block:Int16Array,dc:Int16Array):void{
  const val=(dc[0]!+3)>>3;dc[0]=0;
  for(let i=0;i<16;i++)block[i*16]=val;
}

const mul20091=(a:number)=>((a*20091)>>16)+a;
const mul35468=(a:number)=>(a*35468)>>16;
const tmp16=new Int16Array(16);

/** vp8_idct_add_c: the 4x4 inverse transform added to dst; the coefficients are cleared. */
export function idctAdd(dst:Uint8Array,d:number,block:Int16Array,b:number,stride:number):void{
  for(let i=0;i<4;i++){
    const t0=block[b+i]!+block[b+8+i]!,t1=block[b+i]!-block[b+8+i]!;
    const t2=mul35468(block[b+4+i]!)-mul20091(block[b+12+i]!),t3=mul20091(block[b+4+i]!)+mul35468(block[b+12+i]!);
    block[b+i]=0;block[b+4+i]=0;block[b+8+i]=0;block[b+12+i]=0;
    tmp16[i*4]=t0+t3;tmp16[i*4+1]=t1+t2;tmp16[i*4+2]=t1-t2;tmp16[i*4+3]=t0-t3;
  }
  for(let i=0;i<4;i++){
    const t0=tmp16[i]!+tmp16[8+i]!,t1=tmp16[i]!-tmp16[8+i]!;
    const t2=mul35468(tmp16[4+i]!)-mul20091(tmp16[12+i]!),t3=mul20091(tmp16[4+i]!)+mul35468(tmp16[12+i]!);
    dst[d]=clipU8(dst[d]!+((t0+t3+4)>>3));
    dst[d+1]=clipU8(dst[d+1]!+((t1+t2+4)>>3));
    dst[d+2]=clipU8(dst[d+2]!+((t1-t2+4)>>3));
    dst[d+3]=clipU8(dst[d+3]!+((t0-t3+4)>>3));
    d+=stride;
  }
}

/**
 * ff_vp8_luma_dc_wht_neon (aarch64): the same butterflies as vp8_luma_dc_wht_c, but every sum of the second pass stays
 * in a 16-bit lane (wrapping) before the arithmetic shift, where the C version sums in int.
 */
export function lumaDcWhtNeon(block:Int16Array,dc:Int16Array):void{
  for(let i=0;i<4;i++){
    const t0=dc[i]!+dc[12+i]!,t1=dc[4+i]!+dc[8+i]!,t2=dc[4+i]!-dc[8+i]!,t3=dc[i]!-dc[12+i]!;
    dc[i]=t0+t1;dc[4+i]=t3+t2;dc[8+i]=t0-t1;dc[12+i]=t3-t2;
  }
  for(let i=0;i<4;i++){
    const a0=wrap16(dc[i*4]!+3),a3=dc[i*4+3]!;
    const t0=wrap16(a0+a3),t1=wrap16(dc[i*4+1]!+dc[i*4+2]!),t2=wrap16(dc[i*4+1]!-dc[i*4+2]!),t3=wrap16(a0-a3);
    dc[i*4]=0;dc[i*4+1]=0;dc[i*4+2]=0;dc[i*4+3]=0;
    block[(i*4)*16]=wrap16(t0+t1)>>3;block[(i*4+1)*16]=wrap16(t3+t2)>>3;block[(i*4+2)*16]=wrap16(t0-t1)>>3;block[(i*4+3)*16]=wrap16(t3-t2)>>3;
  }
}

/**
 * ff_vp8_idct_add_neon (aarch64): the first pass equals the C int16 stores; the second pass keeps its sums in 16-bit
 * lanes, rounds with srshr #3 and adds the pixels with uaddw/sqxtun, where the C version sums in int.
 */
export function idctAddNeon(dst:Uint8Array,d:number,block:Int16Array,b:number,stride:number):void{
  for(let i=0;i<4;i++){
    const t0=block[b+i]!+block[b+8+i]!,t1=block[b+i]!-block[b+8+i]!;
    const t2=mul35468(block[b+4+i]!)-mul20091(block[b+12+i]!),t3=mul20091(block[b+4+i]!)+mul35468(block[b+12+i]!);
    block[b+i]=0;block[b+4+i]=0;block[b+8+i]=0;block[b+12+i]=0;
    tmp16[i*4]=t0+t3;tmp16[i*4+1]=t1+t2;tmp16[i*4+2]=t1-t2;tmp16[i*4+3]=t0-t3;
  }
  for(let i=0;i<4;i++){
    const t0=wrap16(tmp16[i]!+tmp16[8+i]!),t1=wrap16(tmp16[i]!-tmp16[8+i]!);
    const t2=wrap16(mul35468(tmp16[4+i]!)-wrap16(mul20091(tmp16[12+i]!))),t3=wrap16(wrap16(mul20091(tmp16[4+i]!))+mul35468(tmp16[12+i]!));
    dst[d]=clipU8(dst[d]!+((wrap16(t0+t3)+4)>>3));
    dst[d+1]=clipU8(dst[d+1]!+((wrap16(t1+t2)+4)>>3));
    dst[d+2]=clipU8(dst[d+2]!+((wrap16(t1-t2)+4)>>3));
    dst[d+3]=clipU8(dst[d+3]!+((wrap16(t0-t3)+4)>>3));
    d+=stride;
  }
}

/** vp8_idct_dc_add_c: a DC-only block. */
export function idctDcAdd(dst:Uint8Array,d:number,block:Int16Array,b:number,stride:number):void{
  const dc=(block[b]!+4)>>3;block[b]=0;
  for(let i=0;i<4;i++){
    dst[d]=clipU8(dst[d]!+dc);dst[d+1]=clipU8(dst[d+1]!+dc);dst[d+2]=clipU8(dst[d+2]!+dc);dst[d+3]=clipU8(dst[d+3]!+dc);
    d+=stride;
  }
}

// ---- loop filters (the p[] offsets of LOAD_PIXELS) ----

/** vp8 filter_common: is4tap adjusts only p0/q0 with the outer taps; otherwise p1/q1 move too (inner edges without hev). */
function filterCommon(p:Uint8Array,i:number,stride:number,is4tap:boolean):void{
  const p1=p[i-2*stride]!,p0=p[i-stride]!,q0=p[i]!,q1=p[i+stride]!;
  let a=3*(q0-p0);
  if(is4tap)a+=clipInt8(p1-q1);
  a=clipInt8(a);
  const f1=Math.min(a+4,127)>>3,f2=Math.min(a+3,127)>>3;
  p[i-stride]=clipU8(p0+f2);
  p[i]=clipU8(q0-f1);
  if(!is4tap){
    a=(f1+1)>>1;
    p[i-2*stride]=clipU8(p1+a);
    p[i+stride]=clipU8(q1-a);
  }
}
function simpleLimit(p:Uint8Array,i:number,stride:number,flim:number):boolean{
  const p1=p[i-2*stride]!,p0=p[i-stride]!,q0=p[i]!,q1=p[i+stride]!;
  return 2*Math.abs(p0-q0)+(Math.abs(p1-q1)>>1)<=flim;
}
function normalLimit(p:Uint8Array,i:number,stride:number,E:number,I:number):boolean{
  const p3=p[i-4*stride]!,p2=p[i-3*stride]!,p1=p[i-2*stride]!,p0=p[i-stride]!,q0=p[i]!,q1=p[i+stride]!,q2=p[i+2*stride]!,q3=p[i+3*stride]!;
  return simpleLimit(p,i,stride,E)&&Math.abs(p3-p2)<=I&&Math.abs(p2-p1)<=I&&Math.abs(p1-p0)<=I&&Math.abs(q3-q2)<=I&&Math.abs(q2-q1)<=I&&Math.abs(q1-q0)<=I;
}
function hev(p:Uint8Array,i:number,stride:number,thresh:number):boolean{
  return Math.abs(p[i-2*stride]!-p[i-stride]!)>thresh||Math.abs(p[i+stride]!-p[i]!)>thresh;
}
function filterMbedge(p:Uint8Array,i:number,stride:number):void{
  const p2=p[i-3*stride]!,p1=p[i-2*stride]!,p0=p[i-stride]!,q0=p[i]!,q1=p[i+stride]!,q2=p[i+2*stride]!;
  let w=clipInt8(p1-q1);
  w=clipInt8(w+3*(q0-p0));
  const a0=(27*w+63)>>7,a1=(18*w+63)>>7,a2=(9*w+63)>>7;
  p[i-3*stride]=clipU8(p2+a2);p[i-2*stride]=clipU8(p1+a1);p[i-stride]=clipU8(p0+a0);
  p[i]=clipU8(q0-a0);p[i+stride]=clipU8(q1-a1);p[i+2*stride]=clipU8(q2-a2);
}

/**
 * The LOOP_FILTER macro pair: `size` positions stepping by stepA across the edge whose neighbours are stepB apart.
 * Macroblock edges use filter_mbedge without high edge variance; inner edges use filter_common(is4tap=0).
 */
export function loopFilter(dst:Uint8Array,d:number,size:number,stepA:number,stepB:number,E:number,I:number,hevThresh:number,inner:boolean):void{
  for(let k=0;k<size;k++){
    const i=d+k*stepA;
    if(normalLimit(dst,i,stepB,E,I)){
      if(hev(dst,i,stepB,hevThresh))filterCommon(dst,i,stepB,true);
      else if(inner)filterCommon(dst,i,stepB,false);
      else filterMbedge(dst,i,stepB);
    }
  }
}
/** vp8_v_loop_filter_simple_c / vp8_h_loop_filter_simple_c over 16 positions. */
export function loopFilterSimple(dst:Uint8Array,d:number,stepA:number,stepB:number,flim:number):void{
  for(let k=0;k<16;k++){
    const i=d+k*stepA;
    if(simpleLimit(dst,i,stepB,flim))filterCommon(dst,i,stepB,true);
  }
}

// ---- motion compensation ----

export const SUBPEL_FILTERS:readonly (readonly number[])[]=[
  [0,6,123,12,1,0],[2,11,108,36,8,1],[0,9,93,50,6,0],[3,16,77,77,16,3],[0,6,50,93,9,0],[1,8,36,108,11,2],[0,1,12,123,6,0],
];
const filter6=(s:Uint8Array,i:number,F:readonly number[],st:number)=>clipU8((F[2]!*s[i]!-F[1]!*s[i-st]!+F[0]!*s[i-2*st]!+F[3]!*s[i+st]!-F[4]!*s[i+2*st]!+F[5]!*s[i+3*st]!+64)>>7);
const filter4=(s:Uint8Array,i:number,F:readonly number[],st:number)=>clipU8((F[2]!*s[i]!-F[1]!*s[i-st]!+F[3]!*s[i+st]!-F[4]!*s[i+2*st]!+64)>>7);
const hvTmp=new Uint8Array((2*16+5)*16);

/**
 * One entry of put_vp8_epel_pixels_tab[size][yIdx][xIdx] (idx 0: copy, 1: four taps, 2: six taps) or of
 * put_vp8_bilinear_pixels_tab (any non-zero idx filters), writing a size-wide, h-tall block.
 */
export function mcPut(bilinear:boolean,size:number,yIdx:number,xIdx:number,dst:Uint8Array,d:number,dstStride:number,src:Uint8Array,s:number,srcStride:number,h:number,mx:number,my:number):void{
  if(!xIdx&&!yIdx){
    for(let y=0;y<h;y++,d+=dstStride,s+=srcStride)for(let x=0;x<size;x++)dst[d+x]=src[s+x]!;
    return;
  }
  if(bilinear){
    if(!yIdx){
      const a=8-mx,b=mx;
      for(let y=0;y<h;y++,d+=dstStride,s+=srcStride)for(let x=0;x<size;x++)dst[d+x]=(a*src[s+x]!+b*src[s+x+1]!+4)>>3;
    }else if(!xIdx){
      const c=8-my,e=my;
      for(let y=0;y<h;y++,d+=dstStride,s+=srcStride)for(let x=0;x<size;x++)dst[d+x]=(c*src[s+x]!+e*src[s+x+srcStride]!+4)>>3;
    }else{
      const a=8-mx,b=mx,c=8-my,e=my;let t=0;
      for(let y=0;y<h+1;y++,t+=size,s+=srcStride)for(let x=0;x<size;x++)hvTmp[t+x]=(a*src[s+x]!+b*src[s+x+1]!+4)>>3;
      t=0;
      for(let y=0;y<h;y++,d+=dstStride,t+=size)for(let x=0;x<size;x++)dst[d+x]=(c*hvTmp[t+x]!+e*hvTmp[t+x+size]!+4)>>3;
    }
    return;
  }
  if(!yIdx){
    const F=SUBPEL_FILTERS[mx-1]!,f=xIdx===2?filter6:filter4;
    for(let y=0;y<h;y++,d+=dstStride,s+=srcStride)for(let x=0;x<size;x++)dst[d+x]=f(src,s+x,F,1);
    return;
  }
  if(!xIdx){
    const F=SUBPEL_FILTERS[my-1]!,f=yIdx===2?filter6:filter4;
    for(let y=0;y<h;y++,d+=dstStride,s+=srcStride)for(let x=0;x<size;x++)dst[d+x]=f(src,s+x,F,srcStride);
    return;
  }
  // VP8_EPEL_HV: the horizontal pass covers h + VTAPS - 1 rows starting (2 - (VTAPS == 4)) rows above.
  const vtaps=yIdx===2?6:4,above=vtaps===4?1:2,fh=xIdx===2?filter6:filter4,fv=yIdx===2?filter6:filter4;
  let F=SUBPEL_FILTERS[mx-1]!,t=0;
  s-=above*srcStride;
  for(let y=0;y<h+vtaps-1;y++,t+=size,s+=srcStride)for(let x=0;x<size;x++)hvTmp[t+x]=fh(src,s+x,F,1);
  t=above*size;F=SUBPEL_FILTERS[my-1]!;
  for(let y=0;y<h;y++,d+=dstStride,t+=size)for(let x=0;x<size;x++)dst[d+x]=fv(hvTmp,t+x,F,size);
}

/**
 * emulated_edge_mc (videodsp_template.c): copies a blockW x blockH window whose top-left is (srcX, srcY) of a w x h
 * plane into buf (bufStride apart), replicating the nearest edge pixels outside the plane. `origin` is plane index of (0, 0).
 */
export function emulatedEdgeMc(buf:Uint8Array,bufStride:number,plane:Uint8Array,origin:number,srcStride:number,blockW:number,blockH:number,srcX:number,srcY:number,w:number,h:number):void{
  for(let y=0;y<blockH;y++){
    const sy=Math.min(Math.max(srcY+y,0),h-1),row=origin+sy*srcStride;
    for(let x=0;x<blockW;x++){const sx=Math.min(Math.max(srcX+x,0),w-1);buf[y*bufStride+x]=plane[row+sx]!;}
  }
}

export {wrap16};
