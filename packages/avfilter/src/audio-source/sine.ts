// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/asrc_sine.c (Copyright (c) 2013 Nicolas George).
// See ../../NOTICE-AUDIO-SOURCES and docs/contributing/audio-sources.md.
import {AV_ROUND_NEAR_INF,compileExpression,numberToBoundedRational,rescaleRounding} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {AudioSourceError,AUDIO_SOURCE_INT64_MAX,parseAudioSourceOptions,roundHalfEven} from './options.js';
import type {AudioSourceOption} from './options.js';
import type {AudioSourceDefinition,AudioSourceFrameSize,AudioSourceInstance} from './source.js';

const DBL_MAX=Number.MAX_VALUE,INT_MAX=2147483647;
/** sine_options in AVOption order. */
export const sineOptions:readonly AudioSourceOption[]=Object.freeze([
 {name:'frequency',field:'frequency',type:{kind:'double',min:0,max:DBL_MAX,defaultValue:440}},
 {name:'f',field:'frequency',type:{kind:'double',min:0,max:DBL_MAX,defaultValue:440}},
 {name:'beep_factor',field:'beepFactor',type:{kind:'double',min:0,max:DBL_MAX,defaultValue:0}},
 {name:'b',field:'beepFactor',type:{kind:'double',min:0,max:DBL_MAX,defaultValue:0}},
 {name:'sample_rate',field:'sampleRate',type:{kind:'int',min:1,max:INT_MAX,defaultValue:44100}},
 {name:'r',field:'sampleRate',type:{kind:'int',min:1,max:INT_MAX,defaultValue:44100}},
 {name:'duration',field:'duration',type:{kind:'duration',min:0n,max:AUDIO_SOURCE_INT64_MAX,defaultValue:0n}},
 {name:'d',field:'duration',type:{kind:'duration',min:0n,max:AUDIO_SOURCE_INT64_MAX,defaultValue:0n}},
 {name:'samples_per_frame',field:'samplesPerFrame',type:{kind:'string',defaultValue:'1024'}}
] as const);
const LOG_PERIOD=15,AMPLITUDE=4095,AMPLITUDE_SHIFT=3;
let table:Int16Array|undefined;
/** make_sin_table: the fixed-point quarter wave by repeated normalised bisection (Newton iterations on k), then the symmetries. */
export function sineTable():Int16Array {
 if(table)return table;
 const sin=new Int16Array(1<<LOG_PERIOD),halfPi=1<<(LOG_PERIOD-2),ampls=AMPLITUDE<<AMPLITUDE_SHIFT;
 const unit2=BigInt(ampls*ampls)<<32n;
 sin[0]=0;sin[halfPi]=ampls;
 for(let step=halfPi;step>1;step=step>>>1){
  let k=0x10000;
  for(let i=0;i<halfPi/2;i+=step){
   const s=sin[i]!+sin[i+step]!,c=sin[halfPi-i]!+sin[halfPi-i-step]!;
   // unsigned n2 = s*s + c*c (below 2^32 for these magnitudes).
   const n2=BigInt(s*s+c*c);
   for(;;){
    const next=Number((BigInt(k)+unit2/(BigInt(k)*n2)+1n)>>1n)>>>0;
    if(k===next)break;
    k=next;
   }
   sin[i+step/2]=Number((BigInt(k)*BigInt(s)+0x7FFFn)>>16n);
   sin[halfPi-i-step/2]=Number((BigInt(k)*BigInt(c)+0x8000n)>>16n);
  }
 }
 for(let i=0;i<=halfPi;i++)sin[i]=(sin[i]!+(1<<(AMPLITUDE_SHIFT-1)))>>AMPLITUDE_SHIFT;
 for(let i=0;i<halfPi;i++)sin[halfPi*2-i]=sin[i]!;
 for(let i=0;i<2*halfPi;i++)sin[i+2*halfPi]=-sin[i]!;
 table=sin;
 return sin;
}
/** SamplingContext: phi in 1/2^32 turns plus a fractional remainder in 1/dphi_den subfractions. */
export interface SineSampling {phi:number;dphi:number;phiRem:number;dphiRem:number;dphiDen:number}
/** sampling_init in binary64, with the uint32 and int conversions of the C assignments. */
export function sineSampling(frequency:number,sampleRate:number):SineSampling {
 const maxRDen=Math.trunc(INT_MAX/sampleRate);
 frequency=frequency%sampleRate;
 const r=numberToBoundedRational(frequency%1,maxRDen),rDen=Math.min(Number(r.den),maxRDen);
 const scaled=frequency*4294967296/sampleRate;
 // (uint32_t) of a value below 2^32 truncates; the reference's fcvtzu saturates a rounded 2^32.
 let dphi=Math.min(Math.trunc(scaled),0xFFFFFFFF);
 const dphiDen=rDen*sampleRate;
 // C round(): half away from zero; the operand is never negative.
 const remainder=(scaled-dphi)*dphiDen,whole=Math.trunc(remainder);
 let dphiRem=remainder-whole>=0.5?whole+1:whole;
 if(dphiRem>=dphiDen){dphi=(dphi+1)>>>0;dphiRem=0;}
 return {phi:0,dphi,phiRem:Math.trunc((-dphiDen-1)/2),dphiRem,dphiDen};
}
function advance(c:SineSampling):void {
 c.phi=(c.phi+c.dphi)>>>0;
 c.phiRem+=c.dphiRem;
 if(c.phiRem>=0){c.phiRem-=c.dphiDen;c.phi=(c.phi+1)>>>0;}
}
export interface SineStep {readonly frequency:number;readonly beepFactor:number;readonly sampleRate:number;readonly duration:bigint;readonly samplesPerFrame:string}
/** Expressions whose evaluation changes state kept across evaluations: Native evaluates samples_per_frame on every activation, not once per frame. */
const stateful=/(^|[^A-Za-z0-9_])(st|random|randomi)\s*\(/;
export function parseSine(args:string|null,numericProfile:ExpressionNumericProfile):AudioSourceDefinition {
 const values=parseAudioSourceOptions('sine',sineOptions,args,numericProfile);
 const step:SineStep=Object.freeze({frequency:values.frequency as number,beepFactor:values.beepFactor as number,sampleRate:values.sampleRate as number,duration:values.duration as bigint,samplesPerFrame:values.samplesPerFrame as string});
 // init: av_expr_parse with the n, pts, t and TB variables.
 const variables=['n','pts','t','TB'];
 try{compileExpression(step.samplesPerFrame,{numericProfile,constants:variables});}
 catch(error){throw new AudioSourceError('invalid',`Invalid samples_per_frame expression '${step.samplesPerFrame}': ${(error as Error).message}`);}
 if(stateful.test(step.samplesPerFrame))throw new AudioSourceError('unsupported','sine samples_per_frame expressions using st(), random() or randomi() are not implemented: Native evaluates them once per filter activation');
 // config_props: av_rescale(duration, sample_rate, AV_TIME_BASE); zero means endless.
 const duration=rescaleRounding(step.duration,BigInt(step.sampleRate),1000000n,AV_ROUND_NEAR_INF);
 if(duration<0n)throw new AudioSourceError('unsupported','sine durations whose sample count overflows int64 are not implemented');
 return Object.freeze({
  name:'sine' as const,sampleRate:step.sampleRate,channels:1,channelMask:4n,sampleFormat:'s16' as const,durationSamples:duration===0n?null:duration,step,
  create:(onWarning?:(message:string)=>void):AudioSourceInstance=>createSine(step,duration,numericProfile,onWarning)
 });
}
function createSine(step:SineStep,duration:bigint,numericProfile:ExpressionNumericProfile,onWarning?:(message:string)=>void):AudioSourceInstance {
 const sin=sineTable(),expression=compileExpression(step.samplesPerFrame,{numericProfile,constants:['n','pts','t','TB']});
 const signal=sineSampling(step.frequency,step.sampleRate),beepPeriod=step.beepFactor?step.sampleRate:0,beepLength=step.beepFactor?Math.trunc(step.sampleRate/25):0;
 const beep=step.beepFactor?sineSampling(step.beepFactor*step.frequency,step.sampleRate):null;
 const timeBase=1/step.sampleRate;
 let pts=0n,frames=0,beepIndex=0,ended=false;
 return {
  next():AudioSourceFrameSize|null {
   if(ended)return null;
   // activate: values from frame_count_in, pts, pts * av_q2d(time_base) and av_q2d(time_base); lrint, then the int assignment.
   const value=expression(Float64Array.from([frames,Number(pts),Number(pts)*timeBase,timeBase]));
   let samples:number;
   // lrint of NaN or a value beyond int64: fcvtns saturates on darwin-arm64 (INT64_MAX keeps -1), x86-64 cvtsd2si returns INT64_MIN.
   if(Number.isNaN(value))samples=0;
   else if(Math.abs(value)>=2**63)samples=value>0&&numericProfile==='darwin-arm64'?-1:0;
   else{const rounded=Math.abs(value)<2**52?roundHalfEven(value):value;samples=Number(BigInt.asIntN(32,BigInt(rounded)));}
   if(samples<=0){onWarning?.(`nb samples expression evaluated to ${samples}, defaulting to 1024`);samples=1024;}
   if(duration){
    const remaining=duration-pts;
    if(remaining<BigInt(samples))samples=Number(remaining);
    if(!samples){ended=true;return null;}
   }
   const frame={samples,pts};
   pts+=BigInt(samples);frames++;
   return frame;
  },
  render(samples:number,output:Int16Array):void {
   for(let i=0;i<samples;i++){
    let sample=sin[signal.phi>>>(32-LOG_PERIOD)]!;
    advance(signal);
    if(beep&&beepIndex<beepLength){sample+=sin[beep.phi>>>(32-LOG_PERIOD)]!*2;advance(beep);}
    output[i]=sample;
    if(++beepIndex===beepPeriod)beepIndex=0;
   }
  }
 };
}
