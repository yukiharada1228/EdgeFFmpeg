/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavcodec/eac3dec.c adaptation: AHT mantissa
 * decoding (vector quantization, gain adaptive quantization and the 6-point
 * fixed-point IDCT) and spectral extension with the float arithmetic of the
 * pinned arm64 object code. The E-AC-3 frame header (ff_eac3_parse_header)
 * lives in decoder.ts with the rest of the decoder state.
 * See ../../NOTICE-AC3 and ../../COPYING.LGPLv2.1.
 */
import type {BitReader} from './bits.js';
import type {Lfg} from './lfg.js';
import {bitsVsHebap,gaqRemap1,gaqRemap24a,gaqRemap24b,mantissaVq,spxAttenTab} from './eac3-tables.js';
import {ungroup3in5Tab} from './tables.js';
const F=Math.fround;
const EAC3_GAQ_NO=0,EAC3_GAQ_12=1,EAC3_GAQ_14=2,EAC3_GAQ_124=3;
/** lrint(M_SQRT2*cos(k*M_PI/12)*(1<<23)) constants of idct6. */
const COEFF_0=10273905,COEFF_1=11863283,COEFF_2=3070444;
/** (int)((int64_t)a * c >> 23): the products stay below 2^53, so the double product is exact. */
const mul23=(a:number,c:number)=>Math.floor(a*c/8388608)|0;
/** idct6 on pre[at..at+5]: the 24-bit fixed-point 6-point IDCT of the pre-mantissas (int wraparound as in C). */
export function idct6(pre:Int32Array,at:number):void{
 const p0=pre[at]!,p1=pre[at+1]!,p2=pre[at+2]!,p3=pre[at+3]!,p4=pre[at+4]!,p5=pre[at+5]!;
 const odd1=(p1-p3-p5)|0;
 let even2=mul23(p2,COEFF_0);let tmp=mul23(p4,COEFF_1);let odd0=mul23((p1+p5)|0,COEFF_2);
 let even0=(p0+(tmp>>1))|0;const even1=(p0-tmp)|0;
 tmp=even0;even0=(tmp+even2)|0;even2=(tmp-even2)|0;
 tmp=odd0;odd0=(tmp+p1+p3)|0;const odd2=(tmp+p5-p3)|0;
 pre[at]=(even0+odd0)|0;pre[at+1]=(even1+odd1)|0;pre[at+2]=(even2+odd2)|0;
 pre[at+3]=(even2-odd2)|0;pre[at+4]=(even1-odd1)|0;pre[at+5]=(even0-odd0)|0;
}
/** (int64_t)a * b >> 15 for |a*b| < 2^53. */
const mul15=(a:number,b:number)=>Math.floor(a*b/32768);
/**
 * ff_eac3_decode_transform_coeffs_aht_ch: the mantissas of all six blocks of one AHT channel, read in block 0.
 * preMantissa holds bin*6+blk. Returns the av_log warnings it produced.
 */
export function decodeAhtChannel(gbc:BitReader,bap:Uint8Array,start:number,end:number,preMantissa:Int32Array,dith:Lfg,messages:string[]):void{
 const gaqMode=gbc.bits(2),endBap=gaqMode<2?12:17,gaqGain:number[]=[];
 if(gaqMode===EAC3_GAQ_12||gaqMode===EAC3_GAQ_14){
  for(let bin=start;bin<end;bin++)if(bap[bin]!>7&&bap[bin]!<endBap)gaqGain.push(gbc.bit()<<(gaqMode-1));
 }else if(gaqMode===EAC3_GAQ_124){
  let gc=2;
  for(let bin=start;bin<end;bin++)if(bap[bin]!>7&&bap[bin]!<17){
   if(gc++===2){
    let groupCode=gbc.bits(5);
    if(groupCode>26){messages.push('GAQ gain group code out-of-range');groupCode=26;}
    const g=ungroup3in5Tab[groupCode]!;gaqGain.push(g[0],g[1],g[2]);gc=0;
   }
  }
 }
 let gs=0;
 for(let bin=start;bin<end;bin++){
  const hebap=bap[bin]!,bits=bitsVsHebap[hebap]!,at=bin*6;
  if(!hebap){
   for(let blk=0;blk<6;blk++)preMantissa[at+blk]=(dith.next()&0x7fffff)-0x400000;
  }else if(hebap<8){
   const v=gbc.bits(bits),vq=mantissaVq[hebap]!;
   for(let blk=0;blk<6;blk++)preMantissa[at+blk]=vq[v*6+blk]!*256;
  }else{
   const logGain=gaqMode!==EAC3_GAQ_NO&&hebap<endBap?gaqGain[gs++]!:0,gbits=bits-logGain;
   for(let blk=0;blk<6;blk++){
    let mant=gbc.sbits(gbits);
    if(logGain&&mant===-(1<<(gbits-1))){
     const mbits=bits-(2-logGain);
     mant=gbc.sbits(mbits);
     mant=(mant<<(23-(mbits-1)))|0;
     const b=mant>=0?1<<(23-logGain):gaqRemap24b[hebap-8]![logGain-1]!*256;
     mant=(mant+mul15(gaqRemap24a[hebap-8]![logGain-1]!,mant)+b)|0;
    }else{
     mant=(mant*(1<<(24-bits)))|0;
     if(!logGain)mant=(mant+mul15(gaqRemap1[hebap-8]!,mant))|0;
    }
    preMantissa[at+blk]=mant;
   }
  }
  idct6(preMantissa,at);
 }
}
export interface SpectralExtensionState {
 readonly fbwChannels:number;readonly dstStartFreq:number;readonly srcStartFreq:number;readonly numBands:number;
 readonly bandSizes:Uint8Array;readonly channelUsesSpx:Int32Array;readonly attenCode:Int32Array;
 readonly noiseBlend:readonly Float32Array[];readonly signalBlend:readonly Float32Array[];
 readonly transformCoeffs:readonly Float32Array[];readonly dith:Lfg;
}
/**
 * ff_eac3_apply_spectral_extension. The pinned arm64 object code keeps every operation in binary32 without
 * contraction: the band energy sums rounded squares in order (NEON fmul then scalar fadd), sqrtf(accum /
 * (float)bandsize), the notch multiplies, nscale = noise_blend * rms * (1/INT32_MIN), and
 * coeff = round(coeff * sscale) + round(nscale * (float)(int32_t)av_lfg_get()).
 */
export function applySpectralExtension(s:SpectralExtensionState):void{
 const wrapflag=new Uint8Array(17),copySizes:number[]=[],rms=new Float32Array(17);wrapflag[0]=1;
 let bin=s.dstStartFreq;
 for(let bnd=0;bnd<s.numBands;bnd++){
  const bandsize=s.bandSizes[bnd]!;
  if(bin+bandsize>s.srcStartFreq){copySizes.push(bin-s.dstStartFreq);bin=s.dstStartFreq;wrapflag[bnd]=1;}
  for(let i=0,copysize=0;i<bandsize;i+=copysize){
   if(bin===s.srcStartFreq){copySizes.push(bin-s.dstStartFreq);bin=s.dstStartFreq;}
   copysize=Math.min(bandsize-i,s.srcStartFreq-bin);bin+=copysize;
  }
 }
 copySizes.push(bin-s.dstStartFreq);
 for(let ch=1;ch<=s.fbwChannels;ch++){
  if(!s.channelUsesSpx[ch])continue;
  const coeffs=s.transformCoeffs[ch]!;
  bin=s.srcStartFreq;
  for(const size of copySizes){coeffs.copyWithin(bin,s.dstStartFreq,s.dstStartFreq+size);bin+=size;}
  bin=s.srcStartFreq;
  for(let bnd=0;bnd<s.numBands;bnd++){
   const bandsize=s.bandSizes[bnd]!;let accum=0;
   for(let i=0;i<bandsize;i++){const c=coeffs[bin++]!;accum=F(accum+F(c*c));}
   rms[bnd]=Math.sqrt(F(accum/bandsize));
  }
  const code=s.attenCode[ch]!;
  if(code>=0){
   const atten=spxAttenTab[code]!;bin=s.srcStartFreq-2;
   for(let bnd=0;bnd<s.numBands;bnd++){
    if(wrapflag[bnd]){
     coeffs[bin]=F(coeffs[bin]!*atten[0]);coeffs[bin+1]=F(coeffs[bin+1]!*atten[1]);coeffs[bin+2]=F(coeffs[bin+2]!*atten[2]);
     coeffs[bin+3]=F(coeffs[bin+3]!*atten[1]);coeffs[bin+4]=F(coeffs[bin+4]!*atten[0]);
    }
    bin+=s.bandSizes[bnd]!;
   }
  }
  bin=s.srcStartFreq;
  for(let bnd=0;bnd<s.numBands;bnd++){
   const nscale=F(F(s.noiseBlend[ch]![bnd]!*rms[bnd]!)*(1/-2147483648)),sscale=s.signalBlend[ch]![bnd]!;
   for(let i=0;i<s.bandSizes[bnd]!;i++){
    const noise=F(nscale*F(s.dith.next()|0));
    coeffs[bin]=F(F(coeffs[bin]!*sscale)+noise);bin++;
   }
  }
 }
}
