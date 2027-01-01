// SPDX-License-Identifier: LGPL-2.1-or-later
// The CELT band (de)quantizer of the Opus decoder, adapted from FFmpeg 9.0.2 libavcodec/opus/pvq.c (the decoding
// half of quant_band_template and its helpers). Copyright (c) 2007-2008 CSIRO, (c) 2007-2009 Xiph.Org Foundation,
// (c) 2008-2009 Gregory Maxwell, (c) 2012 Andrew D'Addesio, (c) 2013-2014 Mozilla Corporation, (c) 2017 Rostislav
// Pehlivanov. See ../../NOTICE-OPUS.
//
// The float arithmetic follows pvq.o of the pinned darwin-arm64 reference (Apple clang -O3, -ffp-contract=on): the
// rotations and products contract as clang's fmuladd rule gives (the left product of a sum fused, the right one
// rounded), celt_haar1 multiplies by M_SQRT1_2 in double, and the vectorized energy sums add the first N & ~3
// products rounded and in order before fusing the rest (orderedSquares, stereoMerge).
import {fma32} from '@edge-ffmpeg/swresample';
import {darwinSincosf} from './libm.js';
import type {OpusRangeDecoder} from './rc.js';
import {opusIlog} from './rc.js';
import {celtBitDeinterleave,celtBitInterleave,celtCacheBits,celtCacheIndex,celtHadamardOrder,celtLogFreqRange,celtPvqU,celtPvqURow,celtQnExp2} from './tables.js';

export const CELT_MAX_BANDS=21;
const CELT_QTHETA_OFFSET=4,CELT_QTHETA_OFFSET_TWOPHASE=16;
export const CELT_SPREAD_NONE=0,CELT_SPREAD_AGGRESSIVE=3;
const SQRT1_2=Math.SQRT1_2;

/** The state quant_band reads from and writes to its CeltFrame. */
export interface CeltBandState {
 remaining2:number;seed:number;readonly tfChange:Int32Array;readonly spread:number;readonly intensityStereo:number;readonly applyPhaseInv:boolean;
}
/** celt_rng: the LCG of CeltFrame. */
export const celtRng=(f:CeltBandState):number=>(f.seed=(Math.imul(1664525,f.seed)+1013904223)>>>0);

/** Sum of the squares as the vectorized loops compute it: from `start`, products of the first N & ~3 terms rounded
 * and added in order, the remaining terms fused. */
export function orderedSquares(start:number,x:Float32Array,at:number,n:number):number{
 const unfused=n&~3;let g=start;
 for(let i=0;i<n;i++){const v=x[at+i]!;g=i<unfused?Math.fround(g+Math.fround(v*v)):fma32(v,v,g);}
 return g;
}
/** celt_renormalize_vector */
export function celtRenormalizeVector(x:Float32Array,at:number,n:number,gain:number):void{
 const g=Math.fround(gain/Math.fround(Math.sqrt(orderedSquares(Math.fround(1e-15),x,at,n))));
 for(let i=0;i<n;i++)x[at+i]=Math.fround(x[at+i]!*g);
}

const ROUND_MUL16=(a:number,b:number):number=>(Math.imul(a,b)+16384)>>15;
/** celt_cos (int16 arithmetic). */
function celtCos(xIn:number):number{
 let x=((Math.imul(xIn,xIn)+4096)>>13)<<16>>16;
 x=((32767-x)+ROUND_MUL16(x,(-7651+ROUND_MUL16(x,(8277+ROUND_MUL16(-626,x))))))<<16>>16;
 return (x+1)<<16>>16;
}
function celtLog2tan(isin:number,icos:number):number{
 const lc=opusIlog(icos),ls=opusIlog(isin);
 icos<<=15-lc;isin<<=15-ls;
 return (ls<<11)-(lc<<11)+ROUND_MUL16(isin,ROUND_MUL16(isin,-2597)+7932)-ROUND_MUL16(icos,ROUND_MUL16(icos,-2597)+7932);
}
function celtBits2pulses(cache:number,bits:number):number{
 let low=0,high=celtCacheBits[cache]!;
 bits--;
 for(let i=0;i<6;i++){const center=(low+high+1)>>1;if(celtCacheBits[cache+center]!>=bits)high=center;else low=center;}
 return bits-(low===0?-1:celtCacheBits[cache+low]!)<=celtCacheBits[cache+high]!-bits?low:high;
}
const celtPulses2bits=(cache:number,pulses:number):number=>pulses===0?0:celtCacheBits[cache+pulses]!+1;
const pvqU=(n:number,k:number):number=>celtPvqU[celtPvqURow[Math.min(n,k)]!+Math.max(n,k)]!;
export const pvqV=(n:number,k:number):number=>(pvqU(n,k)+pvqU(n,k+1))>>>0;
const row=(n:number,k:number):number=>celtPvqU[celtPvqURow[n]!+k]!;

/** celt_cwrsi: decodes index i into y[0..N) and returns the squared norm (uint64, below 2^53 here). */
export function celtCwrsi(nIn:number,kIn:number,iIn:number,y:Int32Array):number{
 let n=nIn,k=kIn,i=iIn>>>0,norm=0,at=0,p:number,q:number,s:number,val:number,k0:number;
 while(n>2){
  if(k>=n){
   p=row(n,k+1);s=i>=p?-1:0;i=(i-(s?p:0))>>>0;
   k0=k;q=row(n,n);
   if(q>i){k=n;do p=row(--k,n);while(p>i);}
   else for(p=row(n,k);p>i;p=row(n,k))k--;
   i=(i-p)>>>0;val=(k0-k+s)^s;norm+=val*val;y[at++]=val;
  }else{
   p=row(k,n);q=row(k+1,n);
   if(p<=i&&i<q){i=(i-p)>>>0;y[at++]=0;}
   else{
    s=i>=q?-1:0;i=(i-(s?q:0))>>>0;
    k0=k;do p=row(--k,n);while(p>i);
    i=(i-p)>>>0;val=(k0-k+s)^s;norm+=val*val;y[at++]=val;
   }
  }
  n--;
 }
 p=2*k+1;s=i>=p?-1:0;i=(i-(s?p:0))>>>0;
 k0=k;k=(i+1)>>>1;
 if(k)i=(i-(2*k-1))>>>0;
 val=(k0-k+s)^s;norm+=val*val;y[at++]=val;
 s=-i;val=(k+s)^s;norm+=val*val;y[at]=val;
 return norm;
}

/** celt_exp_rotation_impl: x[i+stride] = fma(c, x2, s*x1), x[i] = fma(c, x1, -(s*x2)). */
function expRotationImpl(x:Float32Array,at:number,len:number,stride:number,c:number,s:number):void{
 for(let i=0;i<len-stride;i++){
  const x1=x[at+i]!,x2=x[at+i+stride]!;
  x[at+i+stride]=fma32(c,x2,Math.fround(s*x1));
  x[at+i]=fma32(c,x1,-Math.fround(s*x2));
 }
 for(let i=len-2*stride-1;i>=0;i--){
  const x1=x[at+i]!,x2=x[at+i+stride]!;
  x[at+i+stride]=fma32(c,x2,Math.fround(s*x1));
  x[at+i]=fma32(c,x1,-Math.fround(s*x2));
 }
}
/** celt_exp_rotation for decoding. */
function expRotation(x:Float32Array,at:number,lenIn:number,stride:number,k:number,spread:number):void{
 let len=lenIn;
 if(2*k>=len||spread===CELT_SPREAD_NONE)return;
 const gain=Math.fround(Math.fround(len)/Math.fround((len+(20-5*spread)*k)>>>0));
 const theta=Math.fround(Math.PI*gain*gain*0.25);
 const [s,c]=darwinSincosf(theta);
 let stride2=0;
 if(len>=stride<<3){stride2=1;while((stride2*stride2+stride2)*stride+(stride>>2)<len)stride2++;}
 len=Math.floor(len/stride);
 for(let i=0;i<stride;i++){
  if(stride2)expRotationImpl(x,at+i*len,len,stride2,s,c);
  expRotationImpl(x,at+i*len,len,1,c,s);
 }
}
function extractCollapseMask(iy:Int32Array,n:number,b:number):number{
 if(b<=1)return 1;
 const n0=Math.floor(n/b);let mask=0;
 for(let i=0;i<b;i++)for(let j=0;j<n0;j++)mask|=(iy[i*n0+j]?1:0)<<i;
 return mask>>>0;
}
/** celt_stereo_merge with the vectorized xp/side sums (rounded products for the first N & ~3 terms). */
function stereoMerge(x:Float32Array,xAt:number,y:Float32Array,yAt:number,mid:number,n:number):void{
 let xp=0,side=0;const unfused=n&~3;
 for(let i=0;i<n;i++){
  const a=x[xAt+i]!,b=y[yAt+i]!;
  if(i<unfused){xp=Math.fround(xp+Math.fround(a*b));side=Math.fround(side+Math.fround(b*b));}
  else{xp=fma32(a,b,xp);side=fma32(b,b,side);}
 }
 xp=Math.fround(xp*mid);
 const base=fma32(mid,mid,side),e0=fma32(xp,-2,base),e1=fma32(xp,2,base);
 if(e0<Math.fround(6e-4)||e1<Math.fround(6e-4)){for(let i=0;i<n;i++)y[yAt+i]=x[xAt+i]!;return;}
 const gain0=Math.fround(1/Math.fround(Math.sqrt(e0))),gain1=Math.fround(1/Math.fround(Math.sqrt(e1)));
 for(let i=0;i<n;i++){
  const v0=Math.fround(mid*x[xAt+i]!),v1=y[yAt+i]!;
  x[xAt+i]=Math.fround(gain0*Math.fround(v0-v1));
  y[yAt+i]=Math.fround(gain1*Math.fround(v0+v1));
 }
}
function interleaveHadamard(tmp:Float32Array,x:Float32Array,at:number,n0:number,stride:number,hadamard:boolean):void{
 const n=n0*stride,order=hadamard?stride-2:30;
 for(let i=0;i<stride;i++)for(let j=0;j<n0;j++)tmp[j*stride+i]=x[at+celtHadamardOrder[order+i]!*n0+j]!;
 x.set(tmp.subarray(0,n),at);
}
function deinterleaveHadamard(tmp:Float32Array,x:Float32Array,at:number,n0:number,stride:number,hadamard:boolean):void{
 const n=n0*stride,order=hadamard?stride-2:30;
 for(let i=0;i<stride;i++)for(let j=0;j<n0;j++)tmp[celtHadamardOrder[order+i]!*n0+j]=x[at+j*stride+i]!;
 x.set(tmp.subarray(0,n),at);
}
/** celt_haar1: the float sum and difference multiplied by M_SQRT1_2 in double. */
function haar1(x:Float32Array,at:number,n0In:number,stride:number):void{
 const n0=n0In>>1;
 for(let i=0;i<stride;i++)for(let j=0;j<n0;j++){
  const p=at+stride*2*j+i,q=at+stride*(2*j+1)+i,x0=x[p]!,x1=x[q]!;
  x[p]=Math.fround(x0+x1)*SQRT1_2;
  x[q]=Math.fround(x0-x1)*SQRT1_2;
 }
}
function computeQn(n:number,b:number,offset:number,pulseCap:number,stereo:boolean):number{
 let n2=2*n-1;
 if(stereo&&n===2)n2--;
 const qb=Math.min(b-pulseCap-(4<<3),Math.trunc((b+n2*offset)/n2),8<<3);
 return qb<(1<<3>>1)?1:(((celtQnExp2[qb&7]!>>(14-(qb>>3)))+1)>>1)<<1;
}

/** A float array with an offset: the pointers quant_band passes around. */
export interface FloatRef {readonly a:Float32Array;readonly at:number}

/** CeltPVQ (decoder): the scratch buffers of pvq_decode_band. */
export class CeltPvq {
 private readonly qcoeff=new Int32Array(256);private readonly hadamardTmp=new Float32Array(256);
 /** celt_alg_unquant */
 private algUnquant(rc:OpusRangeDecoder,x:Float32Array,at:number,n:number,k:number,spread:number,blocks:number,gainIn:number):number{
  const y=this.qcoeff;
  const index=rc.decUint(pvqV(n,k));
  const norm=celtCwrsi(n,k,index,y);
  const gain=Math.fround(gainIn/Math.fround(Math.sqrt(Math.fround(norm))));
  for(let i=0;i<n;i++)x[at+i]=Math.fround(gain*Math.fround(y[i]!));
  expRotation(x,at,n,blocks,k,spread);
  return extractCollapseMask(y,n,blocks);
 }

 /** quant_band_template(..., quant = 0): pvq_decode_band. `y` null is the mono case. */
 quantBand(f:CeltBandState,rc:OpusRangeDecoder,band:number,X:FloatRef,Y:FloatRef|null,nIn:number,bIn:number,blocksIn:number,lowbandIn:FloatRef|null,durationIn:number,lowbandOut:FloatRef|null,level:number,gain:number,lowbandScratch:FloatRef|null,fillIn:number):number{
  let n=nIn,b=bIn,blocks=blocksIn,lowband=lowbandIn,duration=durationIn,fill=fillIn,y=Y;
  const stereo=!!Y;let split=stereo;
  let imid=0,iside=0;
  const n0=n;let nB=Math.floor(n/blocks),nB0=nB,b0=blocks,timeDivide=0,recombine=0,inv=0,mid=0,side=0,cm=0;
  const longblocks=b0===1;
  const xa=X.a,xat=X.at;
  if(n===1){
   let target=X;
   for(let i=0;i<=(stereo?1:0);i++){
    let sign=0;
    if(f.remaining2>=1<<3){sign=rc.getRaw(1);f.remaining2-=1<<3;}
    target.a[target.at]=fma32(sign,-2,1);
    target=Y!;
   }
   if(lowbandOut)lowbandOut.a[lowbandOut.at]=xa[xat]!;
   return 1;
  }
  if(!stereo&&level===0){
   let tfChange=f.tfChange[band]!;
   if(tfChange>0)recombine=tfChange;
   if(lowband&&(recombine||((nB&1)===0&&tfChange<0)||b0>1)){
    for(let i=0;i<n;i++)lowbandScratch!.a[lowbandScratch!.at+i]=lowband.a[lowband.at+i]!;
    lowband=lowbandScratch;
   }
   for(let k=0;k<recombine;k++){
    if(lowband)haar1(lowband.a,lowband.at,n>>k,1<<k);
    fill=celtBitInterleave[fill&0xf]!|(celtBitInterleave[fill>>4]!<<2);
   }
   blocks>>=recombine;nB<<=recombine;
   while((nB&1)===0&&tfChange<0){
    if(lowband)haar1(lowband.a,lowband.at,nB,blocks);
    fill|=fill<<blocks;blocks<<=1;nB>>=1;timeDivide++;tfChange++;
   }
   b0=blocks;nB0=nB;
   if(b0>1&&lowband)deinterleaveHadamard(this.hadamardTmp,lowband.a,lowband.at,nB>>recombine,b0<<recombine,longblocks);
  }
  const cache=celtCacheIndex[(duration+1)*CELT_MAX_BANDS+band]!;
  if(!stereo&&duration>=0&&b>celtCacheBits[cache+celtCacheBits[cache]!]!+12&&n>2){
   n>>=1;y={a:xa,at:xat+n};split=true;duration-=1;
   if(blocks===1)fill=(fill&1)|(fill<<1);
   blocks=(blocks+1)>>1;
  }
  if(split){
   let itheta=0,mbits:number,sbits:number,delta=0;
   const pulseCap=celtLogFreqRange[band]!+duration*8;
   const offset=(pulseCap>>1)-(stereo&&n===2?CELT_QTHETA_OFFSET_TWOPHASE:CELT_QTHETA_OFFSET);
   const qn=stereo&&band>=f.intensityStereo?1:computeQn(n,b,offset,pulseCap,stereo);
   const tell=rc.tellFrac();
   if(qn!==1){
    if(stereo&&n>2)itheta=rc.decUintStep(qn>>1);
    else if(stereo||b0>1)itheta=rc.decUint(qn+1);
    else itheta=rc.decUintTri(qn);
    itheta=Math.trunc(itheta*16384/qn);
   }else if(stereo){
    inv=b>2<<3&&f.remaining2>2<<3?rc.decLog(2):0;
    inv=f.applyPhaseInv?inv:0;
    itheta=0;
   }
   const qalloc=rc.tellFrac()-tell;
   b-=qalloc;
   const origFill=fill;
   if(itheta===0){imid=32767;iside=0;fill=blocks>=32?fill:fill&((1<<blocks)-1);delta=-16384;}
   else if(itheta===16384){imid=0;iside=32767;fill&=((1<<blocks)-1)<<blocks;delta=16384;}
   else{
    imid=celtCos(itheta);iside=celtCos(16384-itheta);
    delta=ROUND_MUL16((n-1)<<7,celtLog2tan(iside,imid));
   }
   mid=imid/32768;side=iside/32768;
   const ya=y!.a,yat=y!.at;
   if(n===2&&stereo){
    let sign=0;
    mbits=b;sbits=itheta!==0&&itheta!==16384?1<<3:0;mbits-=sbits;
    const c=itheta>8192;
    f.remaining2-=qalloc+sbits;
    const x2=c?y!:X,y2=c?X:y!;
    if(sbits)sign=rc.getRaw(1);
    sign=1-2*sign;
    cm=this.quantBand(f,rc,band,x2,null,n,mbits,blocks,lowband,duration,lowbandOut,level,gain,lowbandScratch,origFill);
    y2.a[y2.at]=Math.fround(-sign*x2.a[x2.at+1]!);
    y2.a[y2.at+1]=Math.fround(sign*x2.a[x2.at]!);
    xa[xat]=Math.fround(xa[xat]!*mid);xa[xat+1]=Math.fround(xa[xat+1]!*mid);
    ya[yat]=Math.fround(ya[yat]!*side);ya[yat+1]=Math.fround(ya[yat+1]!*side);
    let tmp=xa[xat]!;xa[xat]=Math.fround(tmp-ya[yat]!);ya[yat]=Math.fround(tmp+ya[yat]!);
    tmp=xa[xat+1]!;xa[xat+1]=Math.fround(tmp-ya[yat+1]!);ya[yat+1]=Math.fround(tmp+ya[yat+1]!);
   }else{
    let nextLowband2:FloatRef|null=null,nextLowbandOut1:FloatRef|null=null,nextLevel=0;
    if(b0>1&&!stereo&&(itheta&0x3fff)){
     if(itheta>8192)delta-=delta>>(4-duration);
     else delta=Math.min(0,delta+((n<<3)>>(5-duration)));
    }
    const half=Math.trunc((b-delta)/2);
    mbits=half<0?0:half>b?b:half;
    sbits=b-mbits;
    f.remaining2-=qalloc;
    if(lowband&&!stereo)nextLowband2={a:lowband.a,at:lowband.at+n};
    if(stereo)nextLowbandOut1=lowbandOut;else nextLevel=level+1;
    let rebalance=f.remaining2;
    const sideShift=(b0>>1)&(stereo?0:-1);
    if(mbits>=sbits){
     cm=this.quantBand(f,rc,band,X,null,n,mbits,blocks,lowband,duration,nextLowbandOut1,nextLevel,stereo?1:Math.fround(gain*mid),lowbandScratch,fill);
     rebalance=mbits-(rebalance-f.remaining2);
     if(rebalance>3<<3&&itheta!==0)sbits+=rebalance-(3<<3);
     const cmt=this.quantBand(f,rc,band,y!,null,n,sbits,blocks,nextLowband2,duration,null,nextLevel,Math.fround(gain*side),null,fill>>blocks);
     cm|=cmt<<sideShift;
    }else{
     cm=this.quantBand(f,rc,band,y!,null,n,sbits,blocks,nextLowband2,duration,null,nextLevel,Math.fround(gain*side),null,fill>>blocks);
     cm<<=sideShift;
     rebalance=sbits-(rebalance-f.remaining2);
     if(rebalance>3<<3&&itheta!==16384)mbits+=rebalance-(3<<3);
     cm|=this.quantBand(f,rc,band,X,null,n,mbits,blocks,lowband,duration,nextLowbandOut1,nextLevel,stereo?1:Math.fround(gain*mid),lowbandScratch,fill);
    }
   }
  }else{
   let q=celtBits2pulses(cache,b),currBits=celtPulses2bits(cache,q);
   f.remaining2-=currBits;
   while(f.remaining2<0&&q>0){f.remaining2+=currBits;currBits=celtPulses2bits(cache,--q);f.remaining2-=currBits;}
   if(q!==0){
    cm=this.algUnquant(rc,xa,xat,n,q<8?q:(8+(q&7))<<((q>>3)-1),f.spread,blocks,gain);
   }else{
    const cmMask=((1<<blocks)-1)>>>0;
    fill&=cmMask;
    if(fill){
     if(!lowband){
      for(let i=0;i<n;i++)xa[xat+i]=celtRng(f)>>20;
      cm=cmMask;
     }else{
      for(let i=0;i<n;i++)xa[xat+i]=Math.fround(lowband.a[lowband.at+i]!+(celtRng(f)&0x8000?1/256:-1/256));
      cm=fill;
     }
     celtRenormalizeVector(xa,xat,n,gain);
    }else xa.fill(0,xat,xat+n);
   }
  }
  if(stereo){
   if(n>2)stereoMerge(xa,xat,y!.a,y!.at,mid,n);
   if(inv){const ya=y!.a,yat=y!.at;for(let i=0;i<n;i++)ya[yat+i]=-ya[yat+i]!;}
  }else if(level===0){
   if(b0>1)interleaveHadamard(this.hadamardTmp,xa,xat,nB>>recombine,b0<<recombine,longblocks);
   nB=nB0;blocks=b0;
   for(let k=0;k<timeDivide;k++){blocks>>=1;nB<<=1;cm|=cm>>>blocks;haar1(xa,xat,nB,blocks);}
   for(let k=0;k<recombine;k++){cm=celtBitDeinterleave[cm]!;haar1(xa,xat,n0>>k,1<<k);}
   blocks<<=recombine;
   if(lowbandOut){
    const scale=Math.fround(Math.sqrt(n0));
    for(let i=0;i<n0;i++)lowbandOut.a[lowbandOut.at+i]=Math.fround(scale*xa[xat+i]!);
   }
   cm=blocks>=32?cm>>>0:(cm&((1<<blocks)-1))>>>0;
  }
  return cm>>>0;
 }
}
