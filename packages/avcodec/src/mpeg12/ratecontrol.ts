// SPDX-License-Identifier: LGPL-2.1-or-later
// One-pass rate control of the pinned FFmpeg 9.0.2 libavcodec/ratecontrol.c for the default options (rc_eq "tex^qComp",
// qcompress 0.5, qblur 0.5, i_qfactor -0.8, i_qoffset 0, b_qfactor 1.25, b_qoffset 1.25, max_qdiff 3, no VBV buffer, no
// qsquish, no modulation, no overrides, no adaptive quantization): ff_rate_control_init, ff_rate_estimate_qscale,
// get_qscale, get_diff_limited_q, modify_qscale, get_qminmax, predict_size and update_predictor. The float (binary32)
// stores of RateControlEntry.qscale, the AVCodecContext quant factors and ff_rate_estimate_qscale's q and br_compensation
// are reproduced with Math.fround. Copyright (c) 2002-2004 Michael Niedermayer. See ../../NOTICE-MPEG12-ENCODER.

const FF_QP2LAMBDA=118,FF_LAMBDA_MAX=256*128-1;
const PICT_I=1,PICT_P=2,PICT_B=3;
const f32=Math.fround;
/** The AVCodecContext rate-control fields the one-pass path reads, with their AVOption defaults. */
export interface RateControlSettings {
 /** avctx->bit_rate (b, default 200000). */
 readonly bitRate:number;
 /** avctx->bit_rate_tolerance after ff_mpv_encode_init's override. */
 readonly bitRateTolerance:number;
 /** get_fps: avctx->framerate. */
 readonly fps:{readonly num:number;readonly den:number};
 /** avctx->qmin and qmax clip the final qscale in update_qscale; lmin/lmax bound the lambda here. */
 readonly lmin:number;readonly lmax:number;
 readonly mbNum:number;
 /** m->intra_only (gop size 0 or 1). */
 readonly intraOnly:boolean;
}
interface Predictor {coeff:number;count:number;decay:number}
/** The statistics of the picture being rate controlled. */
export interface RatePicture {
 readonly pictType:number;
 /** s->picture_number: the display number of the picture. */
 readonly pictureNumber:number;
 /** The pts of dts_pic (the picture itself for B-frames, else the previous reference), or null without one. */
 readonly dtsPicturePts:number|null;
 readonly mbVarSum:number;readonly mcMbVarSum:number;
 readonly fCode:number;readonly bCode:number;
}
/** RateControlContext and the MPVMainEncContext fields the one-pass estimate reads and updates. */
export class RateControl {
 private readonly pred:Predictor[]=[];
 private shortTermQsum=0.001;private shortTermQcount=0.001;
 private pass1RcEqOutputSum=0.001;private pass1WantedBits=0.001;
 private lastQscale=0;private readonly lastQscaleFor:number[]=[];
 private lastMcMbVarSum=0;private lastMbVarSum=0;private lastNonBPictType=0;
 /** m->total_bits, m->frame_bits, m->stuffing_bits and m->last_pict_type (frame_end). */
 totalBits=0;frameBits=0;lastPictType=0;
 private readonly qcompress=f32(0.5);private readonly qblur=f32(0.5);
 private readonly iQuantFactor=f32(-0.8);private readonly iQuantOffset=f32(0);
 private readonly bQuantFactor=f32(1.25);private readonly bQuantOffset=f32(1.25);
 private readonly maxQdiff=3;
 constructor(private readonly settings:RateControlSettings){
  for(let i=0;i<5;i++){this.pred.push({coeff:FF_QP2LAMBDA*7.0,count:1.0,decay:0.4});this.lastQscaleFor.push(FF_QP2LAMBDA*5);}
 }
 private get fpsValue():number{return this.settings.fps.num/this.settings.fps.den;}
 /** get_qminmax in lambda units. */
 private qminmax(pictType:number):[number,number]{
  let qmin=this.settings.lmin,qmax=this.settings.lmax;
  // (int)(q * FFABS(factor) + offset + 0.5): int * float and + float are binary32 operations, + 0.5 is binary64.
  const scaled=(value:number,factor:number,offset:number)=>Math.trunc(f32(f32(value*Math.abs(factor))+offset)+0.5);
  if(pictType===PICT_B){qmin=scaled(qmin,this.bQuantFactor,this.bQuantOffset);qmax=scaled(qmax,this.bQuantFactor,this.bQuantOffset);}
  else if(pictType===PICT_I){qmin=scaled(qmin,this.iQuantFactor,this.iQuantOffset);qmax=scaled(qmax,this.iQuantFactor,this.iQuantOffset);}
  qmin=Math.min(Math.max(qmin,1),FF_LAMBDA_MAX);qmax=Math.min(Math.max(qmax,1),FF_LAMBDA_MAX);
  if(qmax<qmin)qmax=qmin;
  return [qmin,qmax];
 }
 /** get_qscale with the default rc_eq "tex^qComp" (pow(tex, 0.5) is sqrt for every non-negative tex). */
 private qscaleOf(pictType:number,iTexBits:number,pTexBits:number,rceQscale:number,rateFactor:number):number{
  const tex=(iTexBits+pTexBits)*rceQscale;
  let bits=this.qcompress===0.5?Math.sqrt(tex):Math.pow(tex,this.qcompress);
  if(Number.isNaN(bits))throw new RangeError('Error evaluating rc_eq "tex^qComp"');
  this.pass1RcEqOutputSum+=bits;
  bits*=rateFactor;
  if(bits<0)bits=0;
  bits+=1.0;
  let q=rceQscale*(iTexBits+pTexBits+1)/bits;
  if(pictType===PICT_I&&this.iQuantFactor<0)q=-q*this.iQuantFactor+this.iQuantOffset;
  else if(pictType===PICT_B&&this.bQuantFactor<0)q=-q*this.bQuantFactor+this.bQuantOffset;
  if(q<1)q=1;
  return q;
 }
 /** get_diff_limited_q. */
 private diffLimited(pictType:number,q:number):number{
  const lastPQ=this.lastQscaleFor[PICT_P]!,lastNonBQ=this.lastQscaleFor[this.lastNonBPictType]!;
  if(pictType===PICT_I&&(this.iQuantFactor>0||this.lastNonBPictType===PICT_P))q=lastPQ*Math.abs(this.iQuantFactor)+this.iQuantOffset;
  else if(pictType===PICT_B&&this.bQuantFactor>0)q=lastNonBQ*this.bQuantFactor+this.bQuantOffset;
  if(q<1)q=1;
  if(this.lastNonBPictType===pictType||pictType!==PICT_I){
   const lastQ=this.lastQscaleFor[pictType]!,maxdiff=FF_QP2LAMBDA*this.maxQdiff;
   if(q>lastQ+maxdiff)q=lastQ+maxdiff;
   else if(q<lastQ-maxdiff)q=lastQ-maxdiff;
  }
  this.lastQscaleFor[pictType]=q;
  if(pictType!==PICT_B)this.lastNonBPictType=pictType;
  return q;
 }
 /** ff_rate_estimate_qscale(m, 0): the picture's quality (lambda) as the float the encoder truncates. */
 estimate(picture:RatePicture):number{
  const pictType=picture.pictType,[qmin,qmax]=this.qminmax(pictType),fps=this.fpsValue,{bitRate}=this.settings;
  if(picture.pictureNumber>2){
   const lastVar=this.lastPictType===PICT_I?this.lastMbVarSum:this.lastMcMbVarSum;
   const p=this.pred[this.lastPictType]!,var_=Math.sqrt(lastVar),size=this.frameBits,newCoeff=size*this.lastQscale/(var_+1);
   if(var_>=10){p.count*=p.decay;p.coeff*=p.decay;p.count++;p.coeff+=newCoeff;}
  }
  const wantedDouble=bitRate*(picture.dtsPicturePts===null?picture.pictureNumber:picture.dtsPicturePts)/fps;
  if(wantedDouble>9223372036854775807)throw new RangeError('Bits exceed 64bit range');
  const wantedBits=Math.trunc(wantedDouble),diff=this.totalBits-wantedBits;
  let brCompensation=f32((this.settings.bitRateTolerance-diff)/this.settings.bitRateTolerance);
  if(brCompensation<=0)brCompensation=f32(0.001);
  const var_=pictType===PICT_I?picture.mbVarSum:picture.mcMbVarSum;
  const rceQscale=FF_QP2LAMBDA*2,p=this.pred[pictType]!,bits=p.coeff*Math.sqrt(var_)/(rceQscale*p.count);
  let iTex=0,pTex=0;
  if(pictType===PICT_I)iTex=Math.trunc(bits);
  else pTex=Math.trunc(bits*0.9);
  const rateFactor=this.pass1WantedBits/this.pass1RcEqOutputSum*brCompensation;
  let q=f32(this.qscaleOf(pictType,iTex,pTex,rceQscale,rateFactor));
  q=f32(this.diffLimited(pictType,q));
  if(pictType===PICT_P||this.settings.intraOnly){
   this.shortTermQsum*=this.qblur;this.shortTermQcount*=this.qblur;
   this.shortTermQsum+=q;this.shortTermQcount++;
   q=f32(this.shortTermQsum/this.shortTermQcount);
  }
  // modify_qscale without a buffer, modulation or qsquish: clip to the type's lambda range.
  let m=q;if(m<qmin)m=qmin;else if(m>qmax)m=qmax;q=f32(m);
  this.pass1WantedBits+=bitRate/fps;
  if(q<qmin)q=qmin;else if(q>qmax)q=qmax;
  q=f32(Math.trunc(q+0.5));
  this.lastQscale=q;this.lastMcMbVarSum=picture.mcMbVarSum;this.lastMbVarSum=picture.mbVarSum;
  return q;
 }
}
