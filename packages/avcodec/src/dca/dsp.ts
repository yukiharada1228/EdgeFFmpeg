/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavcodec/dcadsp.c (sub_qmf32_*, lfe_fir_*, decode_hf, decode_joint), dcadct.c
 * (imdct_half_32), synth_filter.c, dcamath.h and dcaadpcm.h adaptation, with the arithmetic Native arm64 runs by
 * default: ff_synth_filter_float_neon (one fused multiply-add per tap, in the C tap order), the 32-point inverse MDCT
 * as ff_tx_mdct_inv_float_c around ff_tx_fft16_ns_float_neon, and ff_lfe_fir{0,1}_float_neon (fmul/fmla lanes
 * reduced with faddp). The fixed-point path is exact integer arithmetic. See ../../NOTICE-DCA and
 * ../../COPYING.LGPLv2.1.
 */
import {InverseMdct,fmaf} from '../ac3/tx.js';
import {adpcmVb} from './tables.js';
const F=Math.fround;
/** norm__(a, bits): (int32_t)((a + (1 << (bits - 1))) >> bits), or (int32_t)a for bits <= 0; |a| < 2^53. */
export function norm(a:number,bits:number):number{return bits>0?Math.floor((a+2**(bits-1))/2**bits)|0:a|0;}
export const mul15=(a:number,b:number)=>norm(a*b,15);
export const mul16=(a:number,b:number)=>norm(a*b,16);
export const mul17=(a:number,b:number)=>norm(a*b,17);
export const mul22=(a:number,b:number)=>norm(a*b,22);
export const mul23=(a:number,b:number)=>norm(a*b,23);
/** av_clip_intp2(a, 23). */
export const clip23=(a:number)=>a< -8388608?-8388608:a>8388607?8388607:a;
/** ff_dcaadpcm_predict over the four samples before ptr[at]. */
export function adpcmPredict(index:number,ptr:Int32Array,at:number):number{
 const c=index*4;
 return clip23(norm(ptr[at-1]!*adpcmVb[c]!+ptr[at-2]!*adpcmVb[c+1]!+ptr[at-3]!*adpcmVb[c+2]!+ptr[at-4]!*adpcmVb[c+3]!,13));
}
// dcadct.c
function sumA(input:Int32Array,ii:number,output:Int32Array,oo:number,len:number){for(let i=0;i<len;i++)output[oo+i]=input[ii+2*i]!+input[ii+2*i+1]!;}
function sumB(input:Int32Array,ii:number,output:Int32Array,oo:number,len:number){output[oo]=input[ii]!;for(let i=1;i<len;i++)output[oo+i]=input[ii+2*i]!+input[ii+2*i-1]!;}
function sumC(input:Int32Array,ii:number,output:Int32Array,oo:number,len:number){for(let i=0;i<len;i++)output[oo+i]=input[ii+2*i]!;}
function sumD(input:Int32Array,ii:number,output:Int32Array,oo:number,len:number){output[oo]=input[ii+1]!;for(let i=1;i<len;i++)output[oo+i]=input[ii+2*i-1]!+input[ii+2*i+1]!;}
const DCT_A=Int32Array.of(
 8348215,8027397,7398092,6484482,5321677,3954362,2435084,822227,
 8027397,5321677,822227,-3954362,-7398092,-8348215,-6484482,-2435084,
 7398092,822227,-6484482,-8027397,-2435084,5321677,8348215,3954362,
 6484482,-3954362,-8027397,822227,8348215,2435084,-7398092,-5321677,
 5321677,-7398092,-2435084,8348215,-822227,-8027397,3954362,6484482,
 3954362,-8348215,5321677,2435084,-8027397,6484482,822227,-7398092,
 2435084,-6484482,8348215,-7398092,3954362,822227,-5321677,8027397,
 822227,-2435084,3954362,-5321677,6484482,-7398092,8027397,-8348215);
const DCT_B=Int32Array.of(
 8227423,7750063,6974873,5931642,4660461,3210181,1636536,
 6974873,3210181,-1636536,-5931642,-8227423,-7750063,-4660461,
 4660461,-3210181,-8227423,-5931642,1636536,7750063,6974873,
 1636536,-7750063,-4660461,5931642,6974873,-3210181,-8227423,
 -1636536,-7750063,4660461,5931642,-6974873,-3210181,8227423,
 -4660461,-3210181,8227423,-5931642,-1636536,7750063,-6974873,
 -6974873,3210181,1636536,-5931642,8227423,-7750063,4660461,
 -8227423,7750063,-6974873,5931642,-4660461,3210181,-1636536);
const MOD_A=Int32Array.of(4199362,4240198,4323885,4454708,4639772,4890013,5221943,5660703,-6245623,-7040975,-8158494,-9809974,-12450076,-17261920,-28585092,-85479984);
const MOD_B=Int32Array.of(4214598,4383036,4755871,5425934,6611520,8897610,14448934,42791536);
const MOD_C=Int32Array.of(1048892,1051425,1056522,1064244,1074689,1087987,1104313,1123884,1146975,1173922,1205139,1241133,1282529,1330095,1384791,1447815,
 -1520688,-1605358,-1704360,-1821051,-1959964,-2127368,-2332183,-2587535,-2913561,-3342802,-3931480,-4785806,-6133390,-8566050,-14253820,-42727120);
function dctA(input:Int32Array,ii:number,output:Int32Array,oo:number){
 for(let i=0;i<8;i++){let res=0;for(let j=0;j<8;j++)res+=DCT_A[i*8+j]!*input[ii+j]!;output[oo+i]=norm(res,23);}
}
function dctB(input:Int32Array,ii:number,output:Int32Array,oo:number){
 for(let i=0;i<8;i++){let res=input[ii]!*8388608;for(let j=0;j<7;j++)res+=DCT_B[i*7+j]!*input[ii+1+j]!;output[oo+i]=norm(res,23);}
}
function modA(input:Int32Array,ii:number,output:Int32Array,oo:number){
 for(let i=0;i<8;i++)output[oo+i]=mul23(MOD_A[i]!,(input[ii+i]!+input[ii+8+i]!)|0);
 for(let i=8,k=7;i<16;i++,k--)output[oo+i]=mul23(MOD_A[i]!,(input[ii+k]!-input[ii+8+k]!)|0);
}
function modB(input:Int32Array,ii:number,output:Int32Array,oo:number){
 for(let i=0;i<8;i++)input[ii+8+i]=mul23(MOD_B[i]!,input[ii+8+i]!);
 for(let i=0;i<8;i++)output[oo+i]=input[ii+i]!+input[ii+8+i]!;
 for(let i=8,k=7;i<16;i++,k--)output[oo+i]=input[ii+k]!-input[ii+8+k]!;
}
function modC(input:Int32Array,output:Int32Array){
 for(let i=0;i<16;i++)output[i]=mul23(MOD_C[i]!,(input[i]!+input[16+i]!)|0);
 for(let i=16,k=15;i<32;i++,k--)output[i]=mul23(MOD_C[i]!,(input[k]!-input[16+k]!)|0);
}
function clpV(input:Int32Array,len:number){for(let i=0;i<len;i++)input[i]=clip23(input[i]!);}
const bufA=new Int32Array(32),bufB=new Int32Array(32);
/** imdct_half_32: 32 fixed-point subband samples to 32 outputs at output[oo]. */
export function imdctHalf32(output:Int32Array,oo:number,input:Int32Array){
 let mag=0;for(let i=0;i<32;i++)mag+=Math.abs(input[i]!);
 const shift=mag>0x400000?2:0,round=shift>0?1<<(shift-1):0;
 for(let i=0;i<32;i++)bufA[i]=(input[i]!+round)>>shift;
 sumA(bufA,0,bufB,0,16);sumB(bufA,0,bufB,16,16);clpV(bufB,32);
 sumA(bufB,0,bufA,0,8);sumB(bufB,0,bufA,8,8);sumC(bufB,16,bufA,16,8);sumD(bufB,16,bufA,24,8);clpV(bufA,32);
 dctA(bufA,0,bufB,0);dctB(bufA,8,bufB,8);dctB(bufA,16,bufB,16);dctB(bufA,24,bufB,24);clpV(bufB,32);
 modA(bufB,0,bufA,0);modB(bufB,16,bufA,16);clpV(bufA,32);
 modC(bufA,bufB);
 for(let i=0;i<32;i++)bufB[i]=clip23(bufB[i]!*(1<<shift));
 for(let i=0,k=31;i<16;i++,k--){output[oo+i]=clip23(bufB[i]!-bufB[k]!);output[oo+16+i]=clip23(bufB[i]!+bufB[k]!);}
}
/** Per-channel filter bank state (the dcadsp_data union): hist1[1024], hist2[64] and the offset. */
export class SynthState {
 readonly fixHist1=new Int32Array(1024);readonly fixHist2=new Int32Array(64);
 readonly fltHist1=new Float32Array(1024);readonly fltHist2=new Float32Array(64);
 offset=0;
 erase(){this.fixHist1.fill(0);this.fixHist2.fill(0);this.fltHist1.fill(0);this.fltHist2.fill(0);this.offset=0;}
}
/** synth_filter_fixed. */
function synthFilterFixed(state:SynthState,window:Int32Array,out:Int32Array,oo:number,input:Int32Array){
 const buf=state.fixHist1,hist2=state.fixHist2,offset=state.offset;
 imdctHalf32(buf,offset,input);
 for(let i=0;i<16;i++){
  let a=hist2[i]!*2097152,b=hist2[i+16]!*2097152,c=0,d=0,j=0;
  for(;j<512-offset;j+=64){
   a+=window[i+j]!*buf[offset+i+j]!;b+=window[i+j+16]!*buf[offset+15-i+j]!;
   c+=window[i+j+32]!*buf[offset+16+i+j]!;d+=window[i+j+48]!*buf[offset+31-i+j]!;
  }
  for(;j<512;j+=64){
   a+=window[i+j]!*buf[offset+i+j-512]!;b+=window[i+j+16]!*buf[offset+15-i+j-512]!;
   c+=window[i+j+32]!*buf[offset+16+i+j-512]!;d+=window[i+j+48]!*buf[offset+31-i+j-512]!;
  }
  out[oo+i]=clip23(norm(a,21));out[oo+i+16]=clip23(norm(b,21));
  hist2[i]=norm(c,21);hist2[i+16]=norm(d,21);
 }
 state.offset=(offset-32)&511;
}
const fixedInput=new Int32Array(32);
/** sub_qmf32_fixed_c: npcmblocks subband sample rows (bands[i] read at base[i] + j) to 32 * npcmblocks samples. */
export function subQmf32Fixed(pcm:Int32Array,pcmAt:number,samples:Int32Array,bases:readonly number[],state:SynthState,window:Int32Array,npcmblocks:number){
 for(let j=0;j<npcmblocks;j++){
  for(let i=0;i<32;i++)fixedInput[i]=samples[bases[i]!+j]!;
  synthFilterFixed(state,window,pcm,pcmAt+32*j,fixedInput);
 }
}
/** lfe_fir_fixed_c: lfe[lfeAt - 7 ..] history, 64 outputs per decimated sample. */
export function lfeFirFixed(pcm:Int32Array,pcmAt:number,lfe:Int32Array,lfeAt:number,coeff:Int32Array,npcmblocks:number){
 const n=npcmblocks>>1;
 for(let i=0;i<n;i++,lfeAt++,pcmAt+=64){
  for(let j=0;j<32;j++){
   let a=0,b=0;
   for(let k=0;k<8;k++){a+=coeff[j*8+k]!*lfe[lfeAt-k]!;b+=coeff[255-j*8-k]!*lfe[lfeAt-k]!;}
   pcm[pcmAt+j]=clip23(norm(a,23));pcm[pcmAt+32+j]=clip23(norm(b,23));
  }
 }
}
const imdct32=new InverseMdct(32);
/** ff_synth_filter_float_neon (C order, fused taps). */
function synthFilterFloat(state:SynthState,window:Float32Array,out:Float32Array,oo:number,input:Float32Array,scale:number){
 const buf=state.fltHist1,hist2=state.fltHist2,offset=state.offset;
 imdct32.inverse(buf,offset,input,0,1);
 for(let i=0;i<16;i++){
  let a=hist2[i]!,b=hist2[i+16]!,c=0,d=0,j=0;
  for(;j<512-offset;j+=64){
   a=fmaf(-window[i+j]!,buf[offset+15-i+j]!,a);b=fmaf(window[i+j+16]!,buf[offset+i+j]!,b);
   c=fmaf(window[i+j+32]!,buf[offset+16+i+j]!,c);d=fmaf(window[i+j+48]!,buf[offset+31-i+j]!,d);
  }
  for(;j<512;j+=64){
   a=fmaf(-window[i+j]!,buf[offset+15-i+j-512]!,a);b=fmaf(window[i+j+16]!,buf[offset+i+j-512]!,b);
   c=fmaf(window[i+j+32]!,buf[offset+16+i+j-512]!,c);d=fmaf(window[i+j+48]!,buf[offset+31-i+j-512]!,d);
  }
  out[oo+i]=F(a*scale);out[oo+i+16]=F(b*scale);hist2[i]=c;hist2[i+16]=d;
 }
 state.offset=(offset-32)&511;
}
const floatInput=new Float32Array(32);
/** sub_qmf32_float_c around the NEON synthesis filter. */
export function subQmf32Float(pcm:Float32Array,pcmAt:number,samples:Int32Array,bases:readonly number[],state:SynthState,window:Float32Array,npcmblocks:number,scale:number){
 for(let j=0;j<npcmblocks;j++){
  for(let i=0;i<32;i++){const v=samples[bases[i]!+j]!;floatInput[i]=(i-1)&2?-v:v;}
  synthFilterFloat(state,window,pcm,pcmAt+32*j,floatInput,scale);
 }
}
/** ff_lfe_fir0_float_neon (decimation 64) and ff_lfe_fir1_float_neon (128). */
export function lfeFirFloat(pcm:Float32Array,pcmAt:number,lfe:Int32Array,lfeAt:number,coeff:Float32Array,npcmblocks:number,decSelect:0|1){
 if(decSelect===0){
  const n=npcmblocks>>1;
  for(let i=0;i<n;i++,lfeAt++,pcmAt+=64){
   // v4 = lfe[-7..-4], v5 = lfe[-3..0]; v6/v7 reversed.
   const v4=[lfe[lfeAt-7]!,lfe[lfeAt-6]!,lfe[lfeAt-5]!,lfe[lfeAt-4]!],v5=[lfe[lfeAt-3]!,lfe[lfeAt-2]!,lfe[lfeAt-1]!,lfe[lfeAt]!];
   const v6=[v5[3]!,v5[2]!,v5[1]!,v5[0]!],v7=[v4[3]!,v4[2]!,v4[1]!,v4[0]!];
   for(let j=0;j<32;j++){
    const p=[0,0,0,0],q=[0,0,0,0],x4=8*j,x5=248-8*j;
    for(let k=0;k<4;k++){
     p[k]=fmaf(coeff[x4+4+k]!,F(v7[k]!),F(coeff[x4+k]!*F(v6[k]!)));
     q[k]=fmaf(coeff[x5+4+k]!,F(v5[k]!),F(coeff[x5+k]!*F(v4[k]!)));
    }
    pcm[pcmAt+j]=F(F(p[0]!+p[1]!)+F(p[2]!+p[3]!));pcm[pcmAt+32+j]=F(F(q[0]!+q[1]!)+F(q[2]!+q[3]!));
   }
  }
  return;
 }
 const n=npcmblocks>>2;
 for(let i=0;i<n;i++,lfeAt++,pcmAt+=128){
  const v4=[lfe[lfeAt-3]!,lfe[lfeAt-2]!,lfe[lfeAt-1]!,lfe[lfeAt]!],v5=[v4[3]!,v4[2]!,v4[1]!,v4[0]!];
  for(let j=0;j<64;j++){
   const p=[0,0,0,0],q=[0,0,0,0],x4=4*j,x5=252-4*j;
   for(let k=0;k<4;k++){p[k]=F(coeff[x4+k]!*F(v5[k]!));q[k]=F(coeff[x5+k]!*F(v4[k]!));}
   pcm[pcmAt+j]=F(F(p[0]!+p[1]!)+F(p[2]!+p[3]!));pcm[pcmAt+64+j]=F(F(q[0]!+q[1]!)+F(q[2]!+q[3]!));
  }
 }
}
