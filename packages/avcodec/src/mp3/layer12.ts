// MPEG audio Layer I and Layer II decoding after the pinned FFmpeg 9.0.2
// libavcodec/mpegaudiodec_template.c (mp_decode_layer1, mp_decode_layer2,
// l1_unscale, l2_unscale_group, decode_init_static), mpegaudiodata.c,
// mpegaudio.c (ff_mpa_l2_select_table) and mpegaudiodec_common.c (scale
// factor modshift and division tables). LGPL-2.1-or-later.
import type {BitReader} from './bits.js';
import type {MpaHeader} from './header.js';
import {MPA_JSTEREO} from './header.js';

const FRAC_BITS=23,FRAC_ONE=1<<FRAC_BITS,SBLIMIT=32;
/** ff_mpa_sblimit_table */
export const mpaSblimitTable:readonly number[]=[27,30,8,12,30];
/** ff_mpa_quant_steps */
export const mpaQuantSteps:readonly number[]=[3,5,7,9,15,31,63,127,255,511,1023,2047,4095,8191,16383,32767,65535];
/** ff_mpa_quant_bits: negative when three samples are grouped. */
export const mpaQuantBits:readonly number[]=[-5,-7,3,-10,4,5,6,7,8,9,10,11,12,13,14,15,16];
const row=(bits:number,values:readonly number[])=>[bits,...values];
const repeat=(count:number,values:readonly number[])=>Array.from({length:count},()=>values).flat();
const allocTable1=[
 ...repeat(3,row(4,[0,2,4,5,6,7,8,9,10,11,12,13,14,15,16])),
 ...repeat(8,row(4,[0,1,2,3,4,5,6,7,8,9,10,11,12,13,16])),
 ...repeat(12,row(3,[0,1,2,3,4,5,16])),
 ...repeat(7,row(2,[0,1,16]))];
const allocTable3=[...repeat(2,row(4,[0,1,3,4,5,6,7,8,9,10,11,12,13,14,15])),...repeat(10,row(3,[0,1,3,4,5,6,7]))];
const allocTable4=[...repeat(4,row(4,[0,1,2,3,4,5,6,7,8,9,10,11,12,13,14])),...repeat(7,row(3,[0,1,3,4,5,6,7])),...repeat(19,row(2,[0,1,3]))];
/** ff_mpa_alloc_tables */
export const mpaAllocTables:readonly Uint8Array[]=[allocTable1,allocTable1,allocTable3,allocTable3,allocTable4].map(table=>Uint8Array.from(table));
/** ff_mpa_l2_select_table: bitrate in kb/s. */
export function mpaL2SelectTable(bitrate:number,nbChannels:number,freq:number,lsf:number):number{
 const chBitrate=Math.trunc(bitrate/nbChannels);
 if(lsf)return 4;
 if((freq===48000&&chBitrate>=56)||(chBitrate>=56&&chBitrate<=80))return 0;
 if(freq!==48000&&chBitrate>=96)return 1;
 if(freq!==32000&&chBitrate<=48)return 2;
 return 3;
}
/** ff_scale_factor_modshift: mod | shift << 2 for scale factor i (i / 3, i % 3). */
export const scaleFactorModshift:Uint16Array=Uint16Array.from({length:64},(_,i)=>(i%3)|(Math.trunc(i/3)<<2));
/** ff_division_tabs: three grouped values packed as v1 + v2 << 4 + v3 << 8. */
export const divisionTabs:readonly (Int16Array|null)[]=[0,1,2,3].map(i=>{
 const bits=mpaQuantBits[i]!;if(bits>=0)return null;
 const steps=mpaQuantSteps[i]!,table=new Int16Array(1<<(-bits+1));
 for(let j=0;j<table.length;j++){let val=j;const v1=val%steps;val=Math.trunc(val/steps);const v2=val%steps,v3=Math.trunc(val/steps);table[j]=v1+(v2<<4)+(v3<<8);}
 return table;
});
const fixr=(a:number)=>Math.trunc(a*FRAC_ONE+0.5);
/** scale_factor_mult (decode_init_static). The float build multiplies the
 * integer norm by a binary32 FIXR constant and truncates the binary32
 * product to int32; the fixed build uses FIXR rounding and MULL. */
export function scaleFactorMult(float:boolean):readonly Int32Array[]{
 const factors=[1.0*2.0,0.7937005259*2.0,0.6299605249*2.0];
 return Array.from({length:15},(_,i)=>{
  const n=i+2,norm=Number(((1n<<BigInt(n))*BigInt(FRAC_ONE))/BigInt((1<<n)-1));
  return Int32Array.from(factors,factor=>float?Math.trunc(Math.fround(Math.fround(factor)*norm)):Number((BigInt(norm)*BigInt(fixr(factor)))>>BigInt(FRAC_BITS)));
 });
}
/** scale_factor_mult2: FIXR_OLD in both builds. */
export const scaleFactorMult2:readonly Int32Array[]=[4.0/3.0,4.0/5.0,4.0/9.0].map(v=>Int32Array.of(fixr(1.0*v),fixr(0.7937005259*v),fixr(0.6299605249*v)));
const multFloat=scaleFactorMult(true),multFixed=scaleFactorMult(false);
/** l1_unscale of the float or fixed instantiation (n is the mantissa bit count minus one). */
export const l1UnscaleOf=(float:boolean,n:number,mant:number,scaleFactor:number):number=>l1Unscale(float?multFloat:multFixed,n,mant,scaleFactor);
/** l1_unscale: n is the mantissa bit count minus one. */
function l1Unscale(mult:readonly Int32Array[],n:number,mant:number,scaleFactor:number):number{
 let shift=scaleFactorModshift[scaleFactor]!;const mod=shift&3;shift>>=2;
 const val=(mant-2**n+1)*mult[n-1]![mod]!;
 shift+=n;
 return Math.floor((val+2**(shift-1))/2**shift)|0;
}
/** l2_unscale_group (identical in both instantiations) */
export function l2UnscaleGroup(steps:number,mant:number,scaleFactor:number):number{
 let shift=scaleFactorModshift[scaleFactor]!;const mod=shift&3;shift>>=2;
 let val=Math.imul(mant-(steps>>1),scaleFactorMult2[steps>>2]![mod]!);
 if(shift>0)val=(val+(1<<(shift-1)))>>shift;
 return val;
}
/** Shared state of one Layer I/II frame decode. sbSamples are [36][32] per
 * channel; float planes receive the integer values converted to binary32. */
export interface Layer12Context {
 readonly header:MpaHeader;readonly gb:BitReader;readonly float:boolean;
 readonly sbSamples:readonly (Float32Array|Int32Array)[];
 handleCrc(secLen:number):void;
}
/** mp_decode_layer1: returns the number of 32-sample sub-frames (12). */
export function decodeLayer1(ctx:Layer12Context):number{
 const s=ctx.header,gb=ctx.gb,mult=ctx.float?multFloat:multFixed,sb=ctx.sbSamples;
 const allocation=[new Uint8Array(SBLIMIT),new Uint8Array(SBLIMIT)],scaleFactors=[new Uint8Array(SBLIMIT),new Uint8Array(SBLIMIT)];
 ctx.handleCrc(s.nbChannels===1?8*16:8*32);
 const bound=s.mode===MPA_JSTEREO?(s.modeExt+1)*4:SBLIMIT;
 for(let i=0;i<bound;i++)for(let ch=0;ch<s.nbChannels;ch++)allocation[ch]![i]=gb.getBits(4);
 for(let i=bound;i<SBLIMIT;i++)allocation[0]![i]=gb.getBits(4);
 for(let i=0;i<bound;i++)for(let ch=0;ch<s.nbChannels;ch++)if(allocation[ch]![i])scaleFactors[ch]![i]=gb.getBits(6);
 for(let i=bound;i<SBLIMIT;i++)if(allocation[0]![i]){scaleFactors[0]![i]=gb.getBits(6);scaleFactors[1]![i]=gb.getBits(6);}
 for(let j=0;j<12;j++){
  for(let i=0;i<bound;i++)for(let ch=0;ch<s.nbChannels;ch++){
   const n=allocation[ch]![i]!;
   sb[ch]![j*32+i]=n?l1Unscale(mult,n,gb.getBits(n+1),scaleFactors[ch]![i]!):0;
  }
  for(let i=bound;i<SBLIMIT;i++){
   const n=allocation[0]![i]!;
   if(n){const mant=gb.getBits(n+1);sb[0]![j*32+i]=l1Unscale(mult,n,mant,scaleFactors[0]![i]!);sb[1]![j*32+i]=l1Unscale(mult,n,mant,scaleFactors[1]![i]!);}
   else{sb[0]![j*32+i]=0;sb[1]![j*32+i]=0;}
  }
 }
 return 12;
}
/** mp_decode_layer2: returns the number of 32-sample sub-frames (36). */
export function decodeLayer2(ctx:Layer12Context):number{
 const s=ctx.header,gb=ctx.gb,mult=ctx.float?multFloat:multFixed,sb=ctx.sbSamples;
 const table=mpaL2SelectTable(Math.trunc(s.bitRate/1000),s.nbChannels,s.sampleRate,s.lsf);
 const sblimit=mpaSblimitTable[table]!,allocTable=mpaAllocTables[table]!;
 let bound=s.mode===MPA_JSTEREO?(s.modeExt+1)*4:sblimit;
 if(bound>sblimit)bound=sblimit;
 const bitAlloc=[new Uint8Array(SBLIMIT),new Uint8Array(SBLIMIT)],scaleCode=[new Uint8Array(SBLIMIT),new Uint8Array(SBLIMIT)];
 const scaleFactors=[new Uint8Array(SBLIMIT*3),new Uint8Array(SBLIMIT*3)];
 let j=0;
 for(let i=0;i<bound;i++){const bits=allocTable[j]!;for(let ch=0;ch<s.nbChannels;ch++)bitAlloc[ch]![i]=gb.getBits(bits);j+=1<<bits;}
 for(let i=bound;i<sblimit;i++){const bits=allocTable[j]!,v=gb.getBits(bits);bitAlloc[0]![i]=v;bitAlloc[1]![i]=v;j+=1<<bits;}
 for(let i=0;i<sblimit;i++)for(let ch=0;ch<s.nbChannels;ch++)if(bitAlloc[ch]![i])scaleCode[ch]![i]=gb.getBits(2);
 ctx.handleCrc(gb.count-16);
 for(let i=0;i<sblimit;i++)for(let ch=0;ch<s.nbChannels;ch++){
  if(!bitAlloc[ch]![i])continue;
  const sf=scaleFactors[ch]!,at=i*3;
  switch(scaleCode[ch]![i]){
   case 2:sf[at]=gb.getBits(6);sf[at+1]=sf[at]!;sf[at+2]=sf[at]!;break;
   case 1:sf[at]=gb.getBits(6);sf[at+2]=gb.getBits(6);sf[at+1]=sf[at]!;break;
   case 3:sf[at]=gb.getBits(6);sf[at+2]=gb.getBits(6);sf[at+1]=sf[at+2]!;break;
   default:sf[at]=gb.getBits(6);sf[at+1]=gb.getBits(6);sf[at+2]=gb.getBits(6);
  }
 }
 for(let k=0;k<3;k++)for(let l=0;l<12;l+=3){
  const base=(k*12+l)*32;
  j=0;
  for(let i=0;i<bound;i++){
   const bits0=allocTable[j]!;
   for(let ch=0;ch<s.nbChannels;ch++){
    const b=bitAlloc[ch]![i]!,out=sb[ch]!;
    if(b){
     const scale=scaleFactors[ch]![i*3+k]!,qindex=allocTable[j+b]!,bits=mpaQuantBits[qindex]!;
     if(bits<0){
      const v=gb.getBits(-bits),v2=divisionTabs[qindex]![v]!,steps=mpaQuantSteps[qindex]!;
      out[base+i]=l2UnscaleGroup(steps,v2&15,scale);out[base+32+i]=l2UnscaleGroup(steps,(v2>>4)&15,scale);out[base+64+i]=l2UnscaleGroup(steps,v2>>8,scale);
     }else for(let m=0;m<3;m++)out[base+m*32+i]=l1Unscale(mult,bits-1,gb.getBits(bits),scale);
    }else{out[base+i]=0;out[base+32+i]=0;out[base+64+i]=0;}
   }
   j+=1<<bits0;
  }
  for(let i=bound;i<sblimit;i++){
   const bits0=allocTable[j]!,b=bitAlloc[0]![i]!,out0=sb[0]!,out1=sb[1]!;
   if(b){
    const scale0=scaleFactors[0]![i*3+k]!,scale1=scaleFactors[1]![i*3+k]!,qindex=allocTable[j+b]!,bits=mpaQuantBits[qindex]!;
    if(bits<0){
     let v=gb.getBits(-bits);const steps=mpaQuantSteps[qindex]!;
     for(let m=0;m<2;m++){const mant=v%steps;v=Math.trunc(v/steps);out0[base+m*32+i]=l2UnscaleGroup(steps,mant,scale0);out1[base+m*32+i]=l2UnscaleGroup(steps,mant,scale1);}
     out0[base+64+i]=l2UnscaleGroup(steps,v,scale0);out1[base+64+i]=l2UnscaleGroup(steps,v,scale1);
    }else for(let m=0;m<3;m++){const mant=gb.getBits(bits);out0[base+m*32+i]=l1Unscale(mult,bits-1,mant,scale0);out1[base+m*32+i]=l1Unscale(mult,bits-1,mant,scale1);}
   }else for(let m=0;m<3;m++){out0[base+m*32+i]=0;out1[base+m*32+i]=0;}
   j+=1<<bits0;
  }
  for(let i=sblimit;i<SBLIMIT;i++)for(let ch=0;ch<s.nbChannels;ch++)for(let m=0;m<3;m++)sb[ch]![base+m*32+i]=0;
 }
 return 36;
}
