// SPDX-License-Identifier: LGPL-2.1-or-later
// The Opus SILK decoder, adapted from FFmpeg 9.0.2 libavcodec/opus/silk.c. Copyright (c) 2012 Andrew D'Addesio,
// (c) 2013-2014 Mozilla Corporation. See ../../NOTICE-OPUS.
//
// The float arithmetic follows silk.o of the pinned darwin-arm64 reference (Apple clang -O3, -ffp-contract=on):
// - the re-whitening and LPC synthesis dot products run vectorized with separately rounded products added in order
//   for the first order & ~3 taps (all 16 wide-band taps, 8 of the 10 narrow/medium-band taps), the remaining taps as
//   fused multiply-adds (fmsub/fmadd);
// - the five LTP taps are fused multiply-adds;
// - silk_unmix_ms contracts as the object code does (see unmixMs).
import {fma32} from '@edge-ffmpeg/swresample';
import type {OpusRangeDecoder} from './rc.js';
import {opusIlog} from './rc.js';
import {
 silkCosine,silkLsfCodebookNbmb,silkLsfCodebookWb,silkLsfMinSpacingNbmb,silkLsfMinSpacingWb,silkLsfOrderingNbmb,silkLsfOrderingWb,
 silkLsfPredWeightsNbmb,silkLsfPredWeightsWb,silkLsfS2ModelSelNbmb,silkLsfS2ModelSelWb,silkLsfWeightSelNbmb,silkLsfWeightSelWb,
 silkLtpFilter0Taps,silkLtpFilter1Taps,silkLtpFilter2Taps,silkLtpScaleFactor,silkModelExcitationLsb,silkModelExcitationSign,
 silkModelExcRate,silkModelFrameTypeActive,silkModelFrameTypeInactive,silkModelGainDelta,silkModelGainHighbits,silkModelGainLowbits,
 silkModelLbrrFlags40,silkModelLbrrFlags60,silkModelLcgSeed,silkModelLsfInterpolationOffset,silkModelLsfS1,silkModelLsfS2,
 silkModelLsfS2Ext,silkModelLsfWeightNbmb,silkModelLsfWeightWb,silkModelLtpFilter,silkModelLtpFilter0Sel,silkModelLtpFilter1Sel,
 silkModelLtpFilter2Sel,silkModelLtpScaleIndex,silkModelMidOnly,silkModelPitchContourMbwb10ms,silkModelPitchContourMbwb20ms,
 silkModelPitchContourNb10ms,silkModelPitchContourNb20ms,silkModelPitchDelta,silkModelPitchHighbits,silkModelPitchLowbitsMb,
 silkModelPulseCount,silkModelPulseLocation,silkModelStereoS1,silkModelStereoS2,silkModelStereoS3,silkPitchMaxLag,silkPitchMinLag,
 silkPitchOffsetMbwb10ms,silkPitchOffsetMbwb20ms,silkPitchOffsetNb10ms,silkPitchOffsetNb20ms,silkPitchScale,silkQuantOffset,
 silkShellBlocks,silkStereoInterpLen,silkStereoWeights,
} from './tables.js';

export const SILK_HISTORY=322;
const LTP_ORDER=5;
const SILK_MAX_LAG=288+(LTP_ORDER>>1);

/** (a*b) >> s for int32 operands, exactly (the 64-bit product of MUL64). */
function mulShr(a:number,b:number,s:number):number{
 const p=a*b;
 if(Math.abs(p)<=Number.MAX_SAFE_INTEGER)return Math.floor(p/2**s);
 return Number((BigInt(a)*BigInt(b))>>BigInt(s));
}
/** ROUND_MULL(a, b, s): (((a*b) >> (s - 1)) + 1) >> 1 in 64 bits. */
const roundMull=(a:number,b:number,s:number):number=>Math.floor((mulShr(a,b,s-1)+1)/2);
/** MULH: the high 32 bits of the 64-bit product. */
const mulh=(a:number,b:number):number=>mulShr(a,b,32)|0;
const toInt16=(value:number):number=>(value<<16)>>16;
const clipInt16=(value:number):number=>value<-32768?-32768:value>32767?32767:value;
const clipUintp2=(value:number,bits:number):number=>value<0?0:value>(1<<bits)-1?(1<<bits)-1:value;
/** av_clipf(a, -1, 1) as fmaxnm/fminnm. */
const clipUnit=(value:number):number=>{const low=value>-1||Number.isNaN(value)?value:-1,v=Number.isNaN(low)?-1:low;return v>1?1:v;};
/** av_sat_sub32 */
const satSub32=(a:number,b:number):number=>{const d=a-b;return d<-2147483648?-2147483648:d>2147483647?2147483647:d;};

class SilkFrame {
 coded=0;logGain=0;readonly nlsf=new Int16Array(16);readonly lpc=new Float32Array(16);
 readonly output=new Float32Array(2*SILK_HISTORY);readonly lpcHistory=new Float32Array(2*SILK_HISTORY);
 primarylag=0;prevVoiced=0;
 /** silk_flush_frame */
 flush():void{
  if(!this.coded)return;
  this.output.fill(0);this.lpcHistory.fill(0);this.lpc.fill(0);this.nlsf.fill(0);
  this.logGain=0;this.primarylag=0;this.prevVoiced=0;this.coded=0;
 }
}

/** silk_stabilize_lsf */
function stabilizeLsf(nlsf:Int16Array,order:number,minDelta:Uint16Array):void{
 for(let pass=0;pass<20;pass++){
  let k=0,minDiff=0;
  for(let i=0;i<order+1;i++){
   const low=i!==0?nlsf[i-1]!:0,high=i!==order?nlsf[i]!:32768,diff=(high-low)-minDelta[i]!;
   if(diff<minDiff){minDiff=diff;k=i;}
  }
  if(minDiff===0)return;
  if(k===0)nlsf[0]=minDelta[0]!;
  else if(k===order)nlsf[order-1]=32768-minDelta[order]!;
  else{
   let minCenter=0,maxCenter=32768;
   for(let i=0;i<k;i++)minCenter+=minDelta[i]!;
   minCenter+=minDelta[k]!>>1;
   for(let i=order;i>k;i--)maxCenter-=minDelta[i]!;
   maxCenter-=minDelta[k]!>>1;
   let center=nlsf[k-1]!+nlsf[k]!;
   center=(center>>1)+(center&1);
   center=Math.min(maxCenter,Math.max(minCenter,center));
   nlsf[k-1]=center-(minDelta[k]!>>1);
   nlsf[k]=nlsf[k-1]!+minDelta[k]!;
  }
 }
 for(let i=1;i<order;i++){
  const value=nlsf[i]!;let j=i-1;
  for(;j>=0&&nlsf[j]!>value;j--)nlsf[j+1]=nlsf[j]!;
  nlsf[j+1]=value;
 }
 if(nlsf[0]!<minDelta[0]!)nlsf[0]=minDelta[0]!;
 for(let i=1;i<order;i++)nlsf[i]=Math.max(nlsf[i]!,Math.min(nlsf[i-1]!+minDelta[i]!,32767));
 if(nlsf[order-1]!>32768-minDelta[order]!)nlsf[order-1]=32768-minDelta[order]!;
 for(let i=order-2;i>=0;i--)if(nlsf[i]!>nlsf[i+1]!-minDelta[i+1]!)nlsf[i]=nlsf[i+1]!-minDelta[i+1]!;
}

/** silk_is_lpc_stable */
function isLpcStable(lpc:Int16Array,order:number):boolean{
 let dcResp=0,totalInvGain=1<<30;
 const rows=[new Int32Array(16),new Int32Array(16)];
 let row=rows[0]!;
 for(let k=0;k<order;k++){dcResp+=lpc[k]!;row[k]=lpc[k]!*4096;}
 if(dcResp>=4096)return false;
 for(let k=order-1;;k--){
  if(Math.abs(row[k]!)>16773022)return false;
  const rc=-(row[k]!*128)|0;
  const gaindiv=((1<<30)-mulh(rc,rc))|0;
  totalInvGain=(mulh(totalInvGain,gaindiv)<<2)|0;
  if(k===0)return totalInvGain>=107374;
  const fbits=opusIlog(gaindiv);
  let gain=Math.trunc(((1<<29)-1)/(gaindiv>>(fbits+1-16)));
  const error=((1<<29)-mulShr((gaindiv<<(15+16-fbits))|0,gain,16))|0;
  gain=((gain<<16)+(Math.imul(error,gain)>>13))|0;
  const prevrow=row;row=rows[k&1]!;
  for(let j=0;j<k;j++){
   const x=satSub32(prevrow[j]!,roundMull(prevrow[k-j-1]!,rc,31)|0);
   const tmp=roundMull(x,gain,fbits);
   if(tmp< -2147483648||tmp>2147483647)return false;
   row[j]=tmp;
  }
 }
}

/** silk_lsp2poly */
function lsp2poly(lsp:Int32Array,at:number,pol:Int32Array,halfOrder:number):void{
 pol[0]=65536;pol[1]=-lsp[at]!;
 for(let i=1;i<halfOrder;i++){
  pol[i+1]=(pol[i-1]!*2-roundMull(lsp[at+2*i]!,pol[i]!,16))|0;
  for(let j=i;j>1;j--)pol[j]=(pol[j]!+pol[j-2]!-roundMull(lsp[at+2*i]!,pol[j-1]!,16))|0;
  pol[1]=(pol[1]!-lsp[at+2*i]!)|0;
 }
}

/** silk_lsf2lpc */
function lsf2lpc(nlsf:Int16Array,lpcf:Float32Array,order:number):void{
 const lsp=new Int32Array(16),p=new Int32Array(9),q=new Int32Array(9),lpc32=new Int32Array(16),lpc=new Int16Array(16);
 for(let k=0;k<order;k++){
  const index=nlsf[k]!>>8,offset=nlsf[k]!&255,k2=order===10?silkLsfOrderingNbmb[k]!:silkLsfOrderingWb[k]!;
  let value=silkCosine[index]!*256;
  value+=(silkCosine[index+1]!-silkCosine[index]!)*offset;
  lsp[k2]=(value+4)>>3;
 }
 lsp2poly(lsp,0,p,order>>1);
 lsp2poly(lsp,1,q,order>>1);
 for(let k=0;k<order>>1;k++){
  const pTmp=(p[k+1]!+p[k]!)|0,qTmp=(q[k+1]!-q[k]!)|0;
  lpc32[k]=(-qTmp-pTmp)|0;
  lpc32[order-k-1]=(qTmp-pTmp)|0;
 }
 let i=0;
 for(;i<10;i++){
  let maxabs=0,k=0;
  for(let j=0;j<order;j++){const x=Math.abs(lpc32[k]!)>>>0;if(x>maxabs){maxabs=x;k=j;}}
  maxabs=(maxabs+16)>>>5;
  if(maxabs>32767){
   maxabs=Math.min(maxabs,163838);
   const chirpBase=(65470-Math.floor((((maxabs-32767)<<14)>>>0)/(((maxabs*(k+1))>>>0)>>>2)))>>>0;
   let chirp=chirpBase;
   for(k=0;k<order;k++){
    lpc32[k]=roundMull(lpc32[k]!,chirp,16)|0;
    chirp=Math.floor(((chirpBase*chirp+32768)%4294967296)/65536);
   }
  }else break;
 }
 if(i===10){
  for(let k=0;k<order;k++){const x=(lpc32[k]!+16)>>5;lpc[k]=clipInt16(x);lpc32[k]=lpc[k]!<<5;}
 }else for(let k=0;k<order;k++)lpc[k]=toInt16((lpc32[k]!+16)>>5);
 for(i=1;i<=16&&!isLpcStable(lpc,order);i++){
  const chirpBase=65536-(1<<i);let chirp=chirpBase;
  for(let k=0;k<order;k++){
   lpc32[k]=roundMull(lpc32[k]!,chirp,16)|0;
   lpc[k]=toInt16((lpc32[k]!+16)>>5);
   chirp=Math.floor(((chirpBase*chirp+32768)%4294967296)/65536);
  }
 }
 for(let k=0;k<order;k++)lpcf[k]=lpc[k]!/4096;
}

/** The unfused-then-fused dot product of the vectorized reductions: sum + x[k]*c[k] for k < order. */
function reduce(sum:number,order:number,coeff:Float32Array,hist:Float32Array,histAt:number,negate:boolean):number{
 const unfused=order&~3;
 for(let k=0;k<order;k++){
  const c=negate?-coeff[k]!:coeff[k]!,x=hist[histAt-k-1]!;
  sum=k<unfused?Math.fround(sum+Math.fround(c*x)):fma32(c,x,sum);
 }
 return sum;
}

/** SilkContext */
export class SilkDecoder {
 private midonly=0;private subframes=0;private sflength=0;private flength=0;private nlsfInterpFactor=0;
 private bandwidth=0;private wb=false;
 private readonly frames=[new SilkFrame(),new SilkFrame()];
 private readonly prevStereoWeights=new Float32Array(2);private readonly stereoWeights=new Float32Array(2);
 private prevCodedChannels=0;
 private readonly residual=new Float32Array(SILK_MAX_LAG+SILK_HISTORY);
 constructor(readonly outputChannels:number){
  if(outputChannels!==1&&outputChannels!==2)throw new RangeError(`Invalid number of output channels: ${outputChannels}`);
  this.flush();
 }
 /** ff_silk_flush */
 flush():void{this.frames[0]!.flush();this.frames[1]!.flush();this.prevStereoWeights.fill(0);}

 /** silk_decode_lpc */
 private decodeLpc(frame:SilkFrame,rc:OpusRangeDecoder,lpcLeadin:Float32Array,lpc:Float32Array,voiced:number):{order:number;hasLeadin:boolean}{
  const wb=this.wb,order=wb?16:10;
  const lsfI2=new Int8Array(16),lsfRes=new Int16Array(16),nlsf=new Int16Array(16);
  const lsfI1=rc.decCdf(silkModelLsfS1,((wb?1:0)*2+voiced)*33);
  for(let i=0;i<order;i++){
   const index=wb?silkLsfS2ModelSelWb[lsfI1*16+i]!:silkLsfS2ModelSelNbmb[lsfI1*10+i]!;
   lsfI2[i]=rc.decCdf(silkModelLsfS2,index*10)-4;
   if(lsfI2[i]===-4)lsfI2[i]=lsfI2[i]!-rc.decCdf(silkModelLsfS2Ext);
   else if(lsfI2[i]===4)lsfI2[i]=lsfI2[i]!+rc.decCdf(silkModelLsfS2Ext);
  }
  for(let i=order-1;i>=0;i--){
   const qstep=wb?9830:11796;
   lsfRes[i]=lsfI2[i]!*1024;
   if(lsfI2[i]!<0)lsfRes[i]=lsfRes[i]!+102;else if(lsfI2[i]!>0)lsfRes[i]=lsfRes[i]!-102;
   lsfRes[i]=(lsfRes[i]!*qstep)>>16;
   if(i+1<order){
    const weight=wb?silkLsfPredWeightsWb[silkLsfWeightSelWb[lsfI1*15+i]!*15+i]!:silkLsfPredWeightsNbmb[silkLsfWeightSelNbmb[lsfI1*9+i]!*9+i]!;
    lsfRes[i]=lsfRes[i]!+((lsfRes[i+1]!*weight)>>8);
   }
  }
  for(let i=0;i<order;i++){
   const cur=wb?silkLsfCodebookWb[lsfI1*16+i]!:silkLsfCodebookNbmb[lsfI1*10+i]!;
   const weight=wb?silkModelLsfWeightWb[lsfI1*16+i]!:silkModelLsfWeightNbmb[lsfI1*10+i]!;
   const value=cur*128+Math.trunc(lsfRes[i]!*16384/weight);
   nlsf[i]=clipUintp2(value,15);
  }
  stabilizeLsf(nlsf,order,wb?silkLsfMinSpacingWb:silkLsfMinSpacingNbmb);
  let hasLeadin=false;
  if(this.subframes===4){
   let offset=rc.decCdf(silkModelLsfInterpolationOffset);
   if(offset!==4&&frame.coded){
    hasLeadin=true;
    if(offset!==0){
     const leadin=new Int16Array(16);
     for(let i=0;i<order;i++)leadin[i]=frame.nlsf[i]!+(((nlsf[i]!-frame.nlsf[i]!)*offset)>>2);
     lsf2lpc(leadin,lpcLeadin,order);
    }else lpcLeadin.set(frame.lpc);
   }else offset=4;
   this.nlsfInterpFactor=offset;
   lsf2lpc(nlsf,lpc,order);
  }else{
   this.nlsfInterpFactor=4;
   lsf2lpc(nlsf,lpc,order);
  }
  frame.nlsf.set(nlsf.subarray(0,order));
  frame.lpc.set(lpc.subarray(0,order));
  return {order,hasLeadin};
 }

 /** silk_count_children: child[0], child[1] into out[at], out[at+1]. */
 private static countChildren(rc:OpusRangeDecoder,model:number,total:number,out:Int32Array,at:number):void{
  if(total!==0){
   out[at]=rc.decCdf(silkModelPulseLocation,model*168+(((total-1+5)*(total-1))>>1));
   out[at+1]=total-out[at]!;
  }else{out[at]=0;out[at+1]=0;}
 }

 /** silk_decode_excitation into excitationf[at ...] */
 private decodeExcitation(rc:OpusRangeDecoder,excitationf:Float32Array,at:number,qoffsetHigh:number,active:number,voiced:number):void{
  const pulsecount=new Uint8Array(20),lsbcount=new Uint8Array(20),excitation=new Int32Array(320);
  let seed=rc.decCdf(silkModelLcgSeed);
  const shellblocks=silkShellBlocks[this.bandwidth*2+(this.subframes>>2)]!;
  const ratelevel=rc.decCdf(silkModelExcRate,voiced*10);
  for(let i=0;i<shellblocks;i++){
   pulsecount[i]=rc.decCdf(silkModelPulseCount,ratelevel*19);
   if(pulsecount[i]===17){
    while(pulsecount[i]===17&&(lsbcount[i]=lsbcount[i]!+1)!==10)pulsecount[i]=rc.decCdf(silkModelPulseCount,9*19);
    if(lsbcount[i]===10)pulsecount[i]=rc.decCdf(silkModelPulseCount,10*19);
   }
  }
  const branch1=new Int32Array(2),branch2=new Int32Array(2),branch3=new Int32Array(2);
  for(let i=0;i<shellblocks;i++){
   if(pulsecount[i]!==0){
    let location=16*i;
    const branch0=pulsecount[i]!;
    SilkDecoder.countChildren(rc,0,branch0,branch1,0);
    for(let b=0;b<2;b++){
     SilkDecoder.countChildren(rc,1,branch1[b]!,branch2,0);
     for(let c=0;c<2;c++){
      SilkDecoder.countChildren(rc,2,branch2[c]!,branch3,0);
      for(let d=0;d<2;d++){SilkDecoder.countChildren(rc,3,branch3[d]!,excitation,location);location+=2;}
     }
    }
   }else excitation.fill(0,16*i,16*i+16);
  }
  for(let i=0;i<shellblocks<<4;i++)
   for(let bit=0;bit<lsbcount[i>>4]!;bit++)excitation[i]=(excitation[i]!<<1)|rc.decCdf(silkModelExcitationLsb);
  for(let i=0;i<shellblocks<<4;i++){
   if(excitation[i]!==0){
    const sign=rc.decCdf(silkModelExcitationSign,(((active+voiced)*2+qoffsetHigh)*7+Math.min(pulsecount[i>>4]!,6))*3);
    if(sign===0)excitation[i]=-excitation[i]!;
   }
  }
  for(let i=0;i<shellblocks<<4;i++){
   const value=excitation[i]!;
   let e=(value*256)|silkQuantOffset[voiced*2+qoffsetHigh]!;
   if(value<0)e+=20;else if(value>0)e-=20;
   seed=(Math.imul(196314165,seed)+907633515)>>>0;
   if(seed&0x80000000)e=-e;
   seed=(seed+value)>>>0;
   excitationf[at+i]=e/8388608;
  }
 }

 /** silk_decode_frame */
 private decodeFrame(rc:OpusRangeDecoder,frameNum:number,channel:number,codedChannels:number,active:number,active1:number,redundant:boolean):void{
  const frame=this.frames[channel]!,residual=this.residual;
  const lpcLeadin=new Float32Array(16),lpcBody=new Float32Array(16);
  const sfGain=new Float32Array(4),sfPitchlag=new Int32Array(4),sfLtptaps=new Float32Array(20);
  if(codedChannels===2&&channel===0){
   const n=rc.decCdf(silkModelStereoS1),wi=[0,0],ws=[0,0],w=[0,0];
   wi[0]=rc.decCdf(silkModelStereoS2)+3*Math.trunc(n/5);
   ws[0]=rc.decCdf(silkModelStereoS3);
   wi[1]=rc.decCdf(silkModelStereoS2)+3*(n%5);
   ws[1]=rc.decCdf(silkModelStereoS3);
   for(let i=0;i<2;i++)w[i]=silkStereoWeights[wi[i]!]!+(((silkStereoWeights[wi[i]!+1]!-silkStereoWeights[wi[i]!]!)*6554)>>16)*(ws[i]!*2+1);
   this.stereoWeights[0]=(w[0]!-w[1]!)/8192;
   this.stereoWeights[1]=w[1]!/8192;
   this.midonly=active1?0:rc.decCdf(silkModelMidOnly);
  }
  let qoffsetHigh:number,voiced:number;
  if(!active){qoffsetHigh=rc.decCdf(silkModelFrameTypeInactive);voiced=0;}
  else{const type=rc.decCdf(silkModelFrameTypeActive);qoffsetHigh=type&1;voiced=type>>1;}
  for(let i=0;i<this.subframes;i++){
   let logGain:number;
   if(i===0&&(frameNum===0||!frame.coded)){
    const x=rc.decCdf(silkModelGainHighbits,(active+voiced)*9);
    logGain=(x<<3)|rc.decCdf(silkModelGainLowbits);
    if(frame.coded)logGain=Math.max(logGain,frame.logGain-16);
   }else{
    const deltaGain=rc.decCdf(silkModelGainDelta);
    logGain=clipUintp2(Math.max((deltaGain<<1)-16,frame.logGain+deltaGain-4),6);
   }
   frame.logGain=logGain;
   logGain=((logGain*0x1D1C71)>>16)+2090;
   const ipart=logGain>>7,fpart=logGain&127;
   const lingain=((1<<ipart)+((((-174*fpart*(128-fpart))>>16)+fpart)*((1<<ipart)>>7)))|0;
   sfGain[i]=Math.fround(lingain)/65536;
  }
  const {order,hasLeadin}=this.decodeLpc(frame,rc,lpcLeadin,lpcBody,voiced);
  if(voiced){
   let lagAbsolute=!frameNum||!frame.prevVoiced,primarylag=0;
   if(!lagAbsolute){const delta=rc.decCdf(silkModelPitchDelta);if(delta)primarylag=frame.primarylag+delta-9;else lagAbsolute=true;}
   if(lagAbsolute){
    const highbits=rc.decCdf(silkModelPitchHighbits);
    // ff_silk_model_pitch_lowbits_nb is ff_silk_model_lcg_seed, _wb is ff_silk_model_gain_lowbits.
    const lowbits=rc.decCdf(this.bandwidth===0?silkModelLcgSeed:this.bandwidth===1?silkModelPitchLowbitsMb:silkModelGainLowbits);
    primarylag=silkPitchMinLag[this.bandwidth]!+highbits*silkPitchScale[this.bandwidth]!+lowbits;
   }
   frame.primarylag=primarylag;
   let offsets:Int8Array,offsetAt:number;
   if(this.subframes===2){
    if(this.bandwidth===0){offsets=silkPitchOffsetNb10ms;offsetAt=rc.decCdf(silkModelPitchContourNb10ms)*2;}
    else{offsets=silkPitchOffsetMbwb10ms;offsetAt=rc.decCdf(silkModelPitchContourMbwb10ms)*2;}
   }else if(this.bandwidth===0){offsets=silkPitchOffsetNb20ms;offsetAt=rc.decCdf(silkModelPitchContourNb20ms)*4;}
   else{offsets=silkPitchOffsetMbwb20ms;offsetAt=rc.decCdf(silkModelPitchContourMbwb20ms)*4;}
   const minLag=silkPitchMinLag[this.bandwidth]!,maxLag=silkPitchMaxLag[this.bandwidth]!;
   for(let i=0;i<this.subframes;i++){const lag=primarylag+offsets[offsetAt+i]!;sfPitchlag[i]=lag<minLag?minLag:lag>maxLag?maxLag:lag;}
   const ltpfilter=rc.decCdf(silkModelLtpFilter);
   const sel=[silkModelLtpFilter0Sel,silkModelLtpFilter1Sel,silkModelLtpFilter2Sel][ltpfilter]!;
   const taps=[silkLtpFilter0Taps,silkLtpFilter1Taps,silkLtpFilter2Taps][ltpfilter]!;
   for(let i=0;i<this.subframes;i++){
    const index=rc.decCdf(sel);
    for(let j=0;j<5;j++)sfLtptaps[i*5+j]=taps[index*5+j]!/128;
   }
  }
  let ltpscale:number;
  if(voiced&&frameNum===0)ltpscale=Math.fround(silkLtpScaleFactor[rc.decCdf(silkModelLtpScaleIndex)]!/16384);
  else ltpscale=Math.fround(15565/16384);
  this.decodeExcitation(rc,residual,SILK_MAX_LAG,qoffsetHigh,active,voiced);
  if(this.outputChannels===channel||redundant)return;
  const sflength=this.sflength;
  for(let i=0;i<this.subframes;i++){
   const lpcCoeff=i<2&&hasLeadin?lpcLeadin:lpcBody;
   const dst=frame.output,dstAt=SILK_HISTORY+i*sflength;
   const resAt=SILK_MAX_LAG+i*sflength;
   const lpcHist=frame.lpcHistory,lpcAt=SILK_HISTORY+i*sflength;
   const gain=sfGain[i]!;
   if(voiced){
    let outEnd:number,scale:number;
    if(i<2||this.nlsfInterpFactor===4){outEnd=-i*sflength;scale=ltpscale;}
    else{outEnd=-(i-2)*sflength;scale=1;}
    for(let j=-sfPitchlag[i]!-(LTP_ORDER>>1);j<outEnd;j++){
     const sum=reduce(dst[dstAt+j]!,order,lpcCoeff,dst,dstAt+j,true);
     residual[resAt+j]=Math.fround(Math.fround(clipUnit(sum)*scale)/gain);
    }
    if(outEnd){
     const rescale=Math.fround(sfGain[i-1]!/gain);
     for(let j=outEnd;j<0;j++)residual[resAt+j]=Math.fround(residual[resAt+j]!*rescale);
    }
    const lag=sfPitchlag[i]!;
    for(let j=0;j<sflength;j++){
     let sum=residual[resAt+j]!;
     for(let k=0;k<LTP_ORDER;k++)sum=fma32(sfLtptaps[i*5+k]!,residual[resAt+j-lag+(LTP_ORDER>>1)-k]!,sum);
     residual[resAt+j]=sum;
    }
   }
   for(let j=0;j<sflength;j++){
    const sum=reduce(Math.fround(residual[resAt+j]!*gain),order,lpcCoeff,lpcHist,lpcAt+j,false);
    lpcHist[lpcAt+j]=sum;
    dst[dstAt+j]=clipUnit(sum);
   }
  }
  frame.prevVoiced=voiced;
  frame.lpcHistory.copyWithin(0,this.flength,this.flength+SILK_HISTORY);
  frame.output.copyWithin(0,this.flength,this.flength+SILK_HISTORY);
  frame.coded=1;
 }

 /**
  * silk_unmix_ms as silk.o computes it: p0 = (fma(2, mid[i-1], mid[i-2]) + mid[i]) * 0.25;
  * l = fma(interp0, p0, fma(1 + interp1, mid[i-1], side[i-1])); r = -fma(interp0, p0, fma(interp1 - 1, mid[i-1], side[i-1]))
  * during the interpolation, then l = fma(w0, p0, fma(1 + w1, mid, side)) and r = fma(-w0, p0, fma(1 - w1, mid, -side)).
  */
 private unmixMs(l:Float32Array,lAt:number,r:Float32Array,rAt:number):void{
  const mid=this.frames[0]!.output,side=this.frames[1]!.output,base=SILK_HISTORY-this.flength;
  const w0Prev=this.prevStereoWeights[0]!,w1Prev=this.prevStereoWeights[1]!,w0=this.stereoWeights[0]!,w1=this.stereoWeights[1]!;
  const n1=silkStereoInterpLen[this.bandwidth]!;
  const d0=Math.fround(w0-w0Prev),d1=Math.fround(w1-w1Prev);
  let i=0;
  const p0At=(i:number)=>Math.fround(Math.fround(fma32(2,mid[base+i-1]!,mid[base+i-2]!)+mid[base+i]!)*0.25);
  for(;i<n1;i++){
   const interp0=Math.fround(w0Prev+Math.fround(Math.fround(i*d0)/n1));
   const interp1=Math.fround(w1Prev+Math.fround(Math.fround(i*d1)/n1));
   const p0=p0At(i),m=mid[base+i-1]!,s=side[base+i-1]!;
   l[lAt+i]=clipUnit(fma32(interp0,p0,fma32(Math.fround(interp1+1),m,s)));
   r[rAt+i]=clipUnit(-fma32(interp0,p0,fma32(Math.fround(interp1-1),m,s)));
  }
  const onePlus=Math.fround(1+w1),oneMinus=Math.fround(1-w1);
  for(;i<this.flength;i++){
   const p0=p0At(i),m=mid[base+i-1]!,s=side[base+i-1]!;
   l[lAt+i]=clipUnit(fma32(w0,p0,fma32(onePlus,m,s)));
   r[rAt+i]=clipUnit(fma32(-w0,p0,fma32(oneMinus,m,-s)));
  }
  this.prevStereoWeights.set(this.stereoWeights);
 }

 /** ff_silk_decode_superframe: returns the number of samples per channel written to output[0..]. */
 decodeSuperframe(rc:OpusRangeDecoder,output:readonly Float32Array[],bandwidth:number,codedChannels:number,durationMs:number):number{
  if(bandwidth>2||codedChannels>2||durationMs>60)throw new RangeError('Invalid parameters passed to the SILK decoder.');
  const nbFrames=1+(durationMs>20?1:0)+(durationMs>40?1:0);
  this.subframes=Math.trunc(Math.trunc(durationMs/nbFrames)/5);
  this.sflength=20*(bandwidth+2);
  this.flength=this.sflength*this.subframes;
  this.bandwidth=bandwidth;this.wb=bandwidth===2;
  if(codedChannels>this.prevCodedChannels)this.frames[1]!.flush();
  this.prevCodedChannels=codedChannels;
  const active=[[0,0,0],[0,0,0]],redundancy=[0,0];
  for(let i=0;i<codedChannels;i++){
   for(let j=0;j<nbFrames;j++)active[i]![j]=rc.decLog(1);
   redundancy[i]=rc.decLog(1);
  }
  for(let i=0;i<codedChannels;i++)
   if(redundancy[i]&&durationMs>20)redundancy[i]=rc.decCdf(durationMs===40?silkModelLbrrFlags40:silkModelLbrrFlags60);
  for(let i=0;i<nbFrames;i++){
   for(let j=0;j<codedChannels;j++)
    if(redundancy[j]!&(1<<i)){
     const active1=j===0&&!(redundancy[1]!&(1<<i))?0:1;
     this.decodeFrame(rc,i,j,codedChannels,1,active1,true);
    }
   this.midonly=0;
  }
  for(let i=0;i<nbFrames;i++){
   for(let j=0;j<codedChannels&&!this.midonly;j++){
    const active1=codedChannels>1?active[1]![i]!:0;
    this.decodeFrame(rc,i,j,codedChannels,active[j]![i]!,active1,false);
   }
   if(this.midonly&&this.frames[1]!.coded)this.frames[1]!.flush();
   if(codedChannels===1||this.outputChannels===1){
    const from=SILK_HISTORY-this.flength-2;
    for(let j=0;j<this.outputChannels;j++)output[j]!.set(this.frames[0]!.output.subarray(from,from+this.flength),i*this.flength);
   }else this.unmixMs(output[0]!,i*this.flength,output[1]!,i*this.flength);
   this.midonly=0;
  }
  return nbFrames*this.flength;
 }
}
