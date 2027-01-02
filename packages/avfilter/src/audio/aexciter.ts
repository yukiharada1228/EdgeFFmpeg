// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/af_aexciter.c (Copyright (c) Markus Schmidt and Christian Holschuh).
// See ../../NOTICE-AEXCITER and docs/contributing/simple-audio-effects.md.
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {darwinSinCos,fma} from './darwin-libm.js';
import {defineAudioFilter} from './descriptor.js';
import type {AudioFilterProcessOptions} from './descriptor.js';
import {checkEffectFrame,checkEffectRate,doublePlanes,parseEffectOptions,pinnedFrame} from './simple-effects.js';
import type {EffectFormat,EffectOption} from './simple-effects.js';
/** aexciter AVOptions (af_aexciter.c). */
export interface AudioExciterStep {
  readonly name:'aexciter';readonly levelIn:number;readonly levelOut:number;readonly amount:number;readonly drive:number;readonly blend:number;
  readonly freq:number;readonly ceil:number;readonly listen:boolean;
}
const options:readonly EffectOption[]=[
  {name:'level_in',kind:'double',min:0,max:64,defaultValue:1},{name:'level_out',kind:'double',min:0,max:64,defaultValue:1},{name:'amount',kind:'double',min:0,max:64,defaultValue:1},
  {name:'drive',kind:'double',min:0.1,max:10,defaultValue:8.5},{name:'blend',kind:'double',min:-10,max:10,defaultValue:0},{name:'freq',kind:'double',min:2000,max:12000,defaultValue:7500},
  {name:'ceil',kind:'double',min:9999,max:20000,defaultValue:9999},{name:'listen',kind:'bool',defaultValue:0}];
export function parseExciter(text:string):AudioExciterStep{
  const v=parseEffectOptions('aexciter',text,options,true) as Readonly<Record<string,number>>;
  return Object.freeze({name:'aexciter',levelIn:v.level_in!,levelOut:v.level_out!,amount:v.amount!,drive:v.drive!,blend:v.blend!,freq:v.freq!,ceil:v.ceil!,listen:v.listen===1});
}
/** set_params()'s per-channel constants; hp/lp are [-a1/a0, -a2/a0, b0/a0, b1/a0, b2/a0]. */
export interface ExciterParams {
  readonly rdrive:number;readonly rbdr:number;readonly kpa:number;readonly kpb:number;readonly kna:number;readonly knb:number;readonly ap:number;readonly an:number;
  readonly imr:number;readonly kc:number;readonly srct:number;readonly sq:number;readonly pwrq:number;readonly hp:readonly number[];readonly lp:readonly number[];
}
const THRESHOLD=1e-8,TWO_PI=6.283185307179586,Q2=1.414;
/** D(x): sqrt(|x|) above 1e-8, else 0 (NaN included). */
const D=(x:number)=>{const magnitude=Math.abs(x);return magnitude>THRESHOLD?Math.sqrt(magnitude):0;};
/** The biquad terms of set_params for one corner: alpha = sin / (2 * 0.707), returned already divided by a0 as the object code stores them. */
function corner(frequency:number,srate:number,highpass:boolean):readonly number[]{
  const [sine,cosine]=darwinSinCos((frequency*TWO_PI)/srate),alpha=sine/Q2,a0=alpha+1,c0=(cosine+cosine)/a0,c1=(alpha+-1)/a0;
  if(highpass){const sum=cosine+1;return Object.freeze([c0,c1,(sum*0.5)/a0,-sum/a0,(sum*0.5)/a0]);}
  const difference=1-cosine;return Object.freeze([c0,c1,(difference*0.5)/a0,difference/a0,(difference*0.5)/a0]);
}
/** set_params as af_aexciter.o computes it, including its fused multiply-adds (2 rdrive^2 - 1, the kc denominator, sq, ap, imr) and srct's fused
 * denominator; hp/lp from one __sincos_stret call each. */
export function exciterParams(step:AudioExciterStep,sampleRate:number):ExciterParams{
  checkEffectRate('aexciter',sampleRate);
  const srate=sampleRate,srct=(srate*0.1)/fma(srate,0.1,1),rdrive=12/step.drive,rbdr=((rdrive/(10.5-step.blend))*780)/33;
  const root=D(fma(rdrive*rdrive,2,-1)),kpa=root+1,kpb=(2-kpa)*0.5;
  const kc=kpa/D(fma(root,2,-(rdrive*(rdrive+rdrive)))),sq=fma(kc,kc,1),rootSq=D(sq),knb=-rbdr/rootSq,kna=(rbdr*(kc+kc))/rootSq;
  const ap=(fma(rdrive,rdrive,-kpa)+1)*0.5,an=(rbdr*rbdr)/sq,imr=fma(knb,2,D(fma(kna,2,an*4)+-1)),pwrq=2/(imr+1);
  return Object.freeze({rdrive,rbdr,kpa,kpb,kna,knb,ap,an,imr,kc,srct,sq,pwrq,hp:corner(step.freq,srate,true),lp:corner(step.ceil,srate,false)});
}
/** Per-channel state: prev_med, prev_out, hw[4][2] and lw[2][2]. */
const STATE=2+8+4;
async function* excite(step:AudioExciterStep,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData>{
  const {levelIn,levelOut,amount}=step,listen=1-(step.listen?1:0),lowpass=step.ceil>=10000;
  let format:EffectFormat|null=null,p:ExciterParams|null=null,state=new Float64Array(0);
  for await(const frame of frames){
    options.signal?.throwIfAborted();
    if(!format){format=checkEffectFrame('aexciter',frame,null);p=exciterParams(step,frame.sampleRate);state=new Float64Array(frame.channels*STATE);}
    else checkEffectFrame('aexciter',frame,format);
    const output=pinnedFrame('aexciter',frame,'dbl',options,negotiated),data=doublePlanes(output)[0]!,channels=frame.channels;
    const {ap,an,kpa,kpb,kna,knb,pwrq,srct}=p!,[h0,h1,h2,h3,h4]=p!.hp as [number,number,number,number,number],[l0,l1,l2,l3,l4]=p!.lp as [number,number,number,number,number];
    for(let n=0,at=0;n<frame.samples;n++){
      if((n&1023)===0)options.signal?.throwIfAborted();
      for(let c=0;c<channels;c++,at++){
        const src=data[at]!,s=c*STATE;
        // bprocess: out = c2*in + w1; w1 = fmadd(c0, out, fmadd(c3, in, w2)); w2 = fmadd(c4, in, c1*out).
        let x=levelIn*src,out=0;
        for(let stage=0;stage<2;stage++){const w=s+2+stage*2;out=fma(h2,x,state[w]!);state[w]=fma(h0,out,fma(h3,x,state[w+1]!));state[w+1]=fma(h4,x,out*h1);x=out;}
        const med=x>=0?(D(fma(x,kpa-x,ap))+kpb)*pwrq:-(pwrq*(D(fma(-x,x+kna,an))+knb));
        x=srct*((med-state[s]!)+state[s+1]!);
        state[s]=Math.abs(med)>THRESHOLD?med:0;state[s+1]=Math.abs(x)>THRESHOLD?x:0;
        for(let stage=2;stage<4;stage++){const w=s+2+stage*2;out=fma(h2,x,state[w]!);state[w]=fma(h0,out,fma(h3,x,state[w+1]!));state[w+1]=fma(h4,x,out*h1);x=out;}
        if(lowpass)for(let stage=0;stage<2;stage++){const w=s+10+stage*2;out=fma(l2,x,state[w]!);state[w]=fma(l0,out,fma(l3,x,state[w+1]!));state[w+1]=fma(l4,x,out*l1);x=out;}
        data[at]=levelOut*fma(x,amount,listen*src);
      }
    }
    yield output;
  }
}
/** Harmonic exciter (libavfilter/af_aexciter.c) in pinned packed dbl, any layout; timeline enable and runtime commands are refused. */
export const aexciter=defineAudioFilter<AudioExciterStep>({
  name:'aexciter',
  examples:['aexciter','aexciter=level_in=0.8:level_out=1.2:amount=3:drive=2:blend=-4:freq=3000:ceil=16000:listen=1','aexciter=1:1:2:5:3:9000:12000:0'],
  parse:parseExciter,
  // Cross-frame filter and distortion state: output time selection follows the filter.
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>['dbl'],
  constraint:step=>format=>{exciterParams(step,format.sampleRate);},
  stream:(step,frames,options,_configured,negotiated)=>excite(step,frames,options,negotiated),
  // One output frame plus the per-channel ChannelParams state (312 bytes in native; 14 doubles change here).
  reserve:(_step,{channels})=>({frames:1,buffers:[],stateBytes:BigInt(channels)*BigInt(STATE*8)})
});
