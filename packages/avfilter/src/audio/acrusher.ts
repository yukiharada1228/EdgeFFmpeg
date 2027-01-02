// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/af_acrusher.c (Copyright (c) Markus Schmidt and Christian Holschuh).
// See ../../NOTICE-ACRUSHER and docs/contributing/simple-audio-effects.md.
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {darwinExp,darwinExp2,darwinLog,fma} from './darwin-libm.js';
import {defineAudioFilter} from './descriptor.js';
import type {AudioFilterProcessOptions} from './descriptor.js';
import {checkEffectFrame,doublePlanes,hostSin,parseEffectOptions,pinnedFrame} from './simple-effects.js';
import type {EffectFormat,EffectOption} from './simple-effects.js';
/** acrusher AVOptions (af_acrusher.c), in declaration order. */
export interface AudioCrusherStep {
  readonly name:'acrusher';readonly levelIn:number;readonly levelOut:number;readonly bits:number;readonly mix:number;readonly mode:'lin'|'log';
  readonly dc:number;readonly aa:number;readonly samples:number;readonly lfo:boolean;readonly lforange:number;readonly lforate:number;
}
const options:readonly EffectOption[]=[
  {name:'level_in',kind:'double',min:0.015625,max:64,defaultValue:1},{name:'level_out',kind:'double',min:0.015625,max:64,defaultValue:1},
  {name:'bits',kind:'double',min:1,max:64,defaultValue:8},{name:'mix',kind:'double',min:0,max:1,defaultValue:0.5},
  {name:'mode',kind:'int',min:0,max:1,defaultValue:0,constants:{lin:0,log:1}},{name:'dc',kind:'double',min:0.25,max:4,defaultValue:1},
  {name:'aa',kind:'double',min:0,max:1,defaultValue:0.5},{name:'samples',kind:'double',min:1,max:250,defaultValue:1},
  {name:'lfo',kind:'bool',defaultValue:0},{name:'lforange',kind:'double',min:1,max:250,defaultValue:20},{name:'lforate',kind:'double',min:0.01,max:200,defaultValue:0.3}];
export function parseCrusher(text:string):AudioCrusherStep{
  const v=parseEffectOptions('acrusher',text,options,true) as Readonly<Record<string,number>>;
  return Object.freeze({name:'acrusher',levelIn:v.level_in!,levelOut:v.level_out!,bits:v.bits!,mix:v.mix!,mode:v.mode===1?'log':'lin',dc:v.dc!,aa:v.aa!,samples:v.samples!,
    lfo:v.lfo===1,lforange:v.lforange!,lforate:v.lforate!});
}
/** fcvtas to int32: round half away from zero, saturating (NaN to 0). */
const roundAway=(value:number)=>value!==value?0:value>=2147483647?2147483647:value<=-2147483648?-2147483648:value<0?-Math.floor(-value+0.5):Math.floor(value+0.5);
/** roundf(y) of a double y: fcvt to binary32, frinta (ties away from zero, keeping the sign of zero), fcvt back. */
function roundFloat(y:number):number{
  const r=Math.fround(y);
  if(!Number.isFinite(r))return r;
  return r<0||Object.is(r,-0)?-Math.floor(-r+0.5):Math.floor(r+0.5);
}
/** config_input's derived constants. */
export interface CrusherPlan {readonly idc:number;readonly coeff:number;readonly sqr:number;readonly aa1:number;readonly round:number;readonly smin:number;readonly sdiff:number}
/** config_input as af_acrusher.o computes it: coeff = exp2(bits) - 1 with the reference libm exp2, sqr = sqrt(coeff * 0.5), aa1 = (1 - aa) * 0.5, round = lround(samples),
 * and the LFO range clamped to [1, 250] through FFMAX/FFMIN. */
export function crusherPlan(step:AudioCrusherStep):CrusherPlan{
  const coeff=darwinExp2(step.bits)-1,rad=step.lforange*0.5;
  let smin=step.samples-rad;smin=smin>1?smin:1;
  const sunder=step.samples-rad-smin,high=step.samples+rad;let smax=high>250?250:high;
  const sover=high-smax;smax-=sunder;smin-=sover;
  return Object.freeze({idc:1/step.dc,coeff,sqr:Math.sqrt(coeff*0.5),aa1:(1-step.aa)*0.5,round:roundAway(step.samples),smin,sdiff:smax-smin});
}
const PI=3.141592653589793,HALF_PI=1.5707963267948966;
/** bitreduction() with add_dc/remove_dc, in the object code's order: every mix and interpolation multiply-add is one fmadd. */
export function crusherBitReduction(step:AudioCrusherStep,plan:CrusherPlan,sample:number):number{
  const {dc,aa,mix}=step,{idc,coeff,sqr,aa1}=plan,input=sample*(sample>0?dc:idc);
  let k:number;
  if(step.mode==='lin'){
    const y=coeff*input;k=roundFloat(y);
    if(k-aa1<=y&&y<=aa1+k)k=k/coeff;
    else{
      const base=k/coeff,next=y>aa1+k?(k+1)/coeff:(k+-1)/coeff;
      const factor=(hostSin(((Math.abs(y-k)-aa1)*PI)/aa+-HALF_PI)+1)*0.5;
      k=fma(next-base,factor,base);
    }
  }else{
    const magnitude=Math.abs(input),logarithm=darwinLog(magnitude);
    if(input===0)k=0;
    else{
      const y=fma(sqr,logarithm,sqr*sqr);k=roundFloat(y);
      const x=darwinExp(k/sqr-sqr);
      if(k-aa1<=y&&y<=aa1+k)k=input/magnitude*x;
      else{
        const factor=()=>(hostSin(((Math.abs(y-k)-aa1)*PI)/aa+-HALF_PI)+1)*0.5;
        if(y>aa1+k){const delta=darwinExp((k+1)/sqr-sqr)-x,f=factor(),value=fma(delta,f,x);k=input>0?value:-value;}
        else{const sign=input/magnitude,delta=darwinExp((k+-1)/sqr-sqr)-x,f=factor();k=sign*fma(delta,f,x);}
      }
    }
  }
  k=fma(input-k,mix,k);
  return k*(k>0?idc:dc);
}
async function* crush(step:AudioCrusherStep,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData>{
  const plan=crusherPlan(step),{levelIn,levelOut,mix}=step,oneMinusMix=1-mix,freq=step.lforate;
  let format:EffectFormat|null=null,sr=new Float64Array(0),samples=step.samples,round=plan.round,phase=0,step1=0;
  for await(const frame of frames){
    options.signal?.throwIfAborted();
    if(!format){
      format=checkEffectFrame('acrusher',frame,null);
      // SRContext per channel: target, real, samples, last (av_calloc'd).
      sr=new Float64Array(frame.channels*4);step1=1/frame.sampleRate;
    }else checkEffectFrame('acrusher',frame,format);
    const output=pinnedFrame('acrusher',frame,'dbl',options,negotiated),data=doublePlanes(output)[0]!,channels=frame.channels;
    for(let n=0,at=0;n<frame.samples;n++){
      if((n&1023)===0)options.signal?.throwIfAborted();
      if(step.lfo){
        // lfo_get with pwidth 1 and offset 0: phs = FFMIN(100, phase / 1 + 0), fmod(phs, 1) as phs - trunc(phs), amount 0.5.
        const x=phase/1+0;let phs=100>x?x:100;
        if(phs>1)phs-=Math.trunc(phs);
        samples=fma(plan.sdiff,0.5*hostSin(((phs*360)*PI)/180)+0.5,plan.smin);
        round=roundAway(samples);
      }
      for(let c=0;c<channels;c++,at++){
        const src=data[at]!,state=c*4;
        // samplereduction(): target, real, samples, last.
        sr[state+2]=sr[state+2]!+1;
        if(sr[state+2]!>=round){
          sr[state]=samples+sr[state]!;sr[state+1]=sr[state+1]!+round;
          if(samples+sr[state]!>=sr[state+1]!+1){sr[state+3]=levelIn*src;sr[state]=0;sr[state+1]=0;}
          sr[state+2]=0;
        }
        const sample=fma(mix,sr[state+3]!,oneMinusMix*src*levelIn);
        data[at]=levelOut*crusherBitReduction(step,plan,sample);
      }
      if(step.lfo){
        // lfo_advance(1): fabs(fmadd(freq, 1 / srate, phase)), then fmod(phase, 1) when it reaches 1.
        phase=Math.abs(fma(freq,step1,phase));
        if(!(phase<1))phase-=Math.trunc(phase);
      }
    }
    yield output;
  }
}
/** Bit crusher (libavfilter/af_acrusher.c) in pinned packed dbl, any layout; timeline enable and runtime commands are refused. */
export const acrusher=defineAudioFilter<AudioCrusherStep>({
  name:'acrusher',
  examples:['acrusher','acrusher=bits=4:mix=0.8:mode=log:aa=0.2:samples=3','acrusher=0.5:2:6:1:lin:1.5:0.7:10:1:30:2'],
  parse:parseCrusher,
  // Cross-frame state (sample reduction, LFO phase): output time selection follows the filter.
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>['dbl'],
  stream:(step,frames,options,_configured,negotiated)=>crush(step,frames,options,negotiated),
  // One output frame plus four doubles of SRContext per channel.
  reserve:(_step,{channels})=>({frames:1,buffers:[],stateBytes:BigInt(channels)*32n})
});
