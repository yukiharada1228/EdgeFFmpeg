// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/af_flanger.c (Copyright (c) 2006 Rob Sykes <robs@users.sourceforge.net>).
// See ../../NOTICE-FLANGER and docs/contributing/chorus-flanger.md.
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {defineAudioFilter} from './descriptor.js';
import type {AudioFilterProcessOptions} from './descriptor.js';
import {fusedMultiplyAddDouble} from './biquads-math.js';
import {darwinSin} from './darwin-libm.js';
import {checkSampleRate,fail,generateWaveTable,parseModulationOptions} from './modulation.js';
import type {WaveType} from './modulation.js';
/** AVOption values after init(): feedback_gain, delay_gain, channel_phase and the delays in seconds, in_gain derived from width. */
export interface AudioFlangerStep {
  readonly name:'flanger';readonly delay:number;readonly depth:number;readonly regen:number;readonly width:number;readonly speed:number;
  readonly shape:WaveType;readonly phase:number;readonly interp:'linear'|'quadratic';
  readonly delayMin:number;readonly delayDepth:number;readonly feedbackGain:number;readonly delayGain:number;readonly inGain:number;readonly channelPhase:number;
}
/** enum WaveType: WAVE_SIN 0 (the default), WAVE_TRI 1; INTERPOLATION_LINEAR 0, INTERPOLATION_QUADRATIC 1. */
const options=[{name:'delay',min:0,max:30,defaultValue:0},{name:'depth',min:0,max:10,defaultValue:2},{name:'regen',min:-95,max:95,defaultValue:0},{name:'width',min:0,max:100,defaultValue:71},
  {name:'speed',min:0.1,max:10,defaultValue:0.5},{name:'shape',min:0,max:1,defaultValue:0,constants:{triangular:1,t:1,sinusoidal:0,s:0}},{name:'phase',min:0,max:100,defaultValue:25},
  {name:'interp',min:0,max:1,defaultValue:0,constants:{linear:0,quadratic:1}}] as const;
/** init(): the percentage and millisecond scalings, in_gain = 1 / (1 + width), delay_gain = width / (1 + width) * (1 - |regen|) in C order. */
export function parseFlanger(text:string):AudioFlangerStep{
  const values=parseModulationOptions('flanger',text,options,false);
  const delay=values.delay!,depth=values.depth!,regen=values.regen!,width=values.width!,speed=values.speed!,phase=values.phase!;
  const feedbackGain=regen/100,gain=width/100,inGain=1/(1+gain),delayGain=(1-Math.abs(feedbackGain))*(gain/(1+gain));
  return Object.freeze({name:'flanger',delay,depth,regen,width,speed,shape:values.shape===1?'tri':'sin',phase,interp:values.interp===1?'quadratic':'linear',
    delayMin:delay/1000,delayDepth:depth/1000,feedbackGain,delayGain,inGain,channelPhase:phase/100});
}
/** config_input for one sample rate: max_samples and the float LFO of lfo_length delays (in samples). */
export interface FlangerPlan {readonly maxSamples:number;readonly lfo:Float32Array}
const THREE_HALF_PI=4.71238898038469,cache=new WeakMap<AudioFlangerStep,Map<number,FlangerPlan>>();
/** fcvtzs to a saturated int32 (NaN to 0). */
const int32=(value:number)=>value!==value?0:value>=2147483647?2147483647:value<=-2147483648?-2147483648:Math.trunc(value);
/** rint() in the default round-to-nearest-even mode (frintx). */
const rint=(value:number)=>{const low=Math.floor(value),fraction=value-low;return fraction<0.5?low:fraction>0.5?low+1:low%2===0?low:low+1;};
/** Largest LFO planned (entries): speed 0.1 at 6.7 MHz. Longer ones are refused as unimplemented before any budget check. */
const lfoLimit=1<<26;
/**
 * config_input as the darwin-arm64 object code computes it: max_samples = (int)fma(delay_min + delay_depth, rate, 2.5); lfo_length = (int)(rate / speed);
 * ff_generate_wave_table(shape, FLT, lfo_length, rint(delay_min * rate), max_samples - 2., 3 * M_PI_2), WAVE_SIN with the reference host's libsystem_m sin
 * (darwinSin), each entry stored as (float). An empty LFO (rates below 10 Hz at speed 10), which native indexes out of bounds, is refused.
 */
export function flangerPlan(step:AudioFlangerStep,sampleRate:number):FlangerPlan{
  checkSampleRate('flanger',sampleRate);
  let rates=cache.get(step);if(!rates)cache.set(step,rates=new Map());
  const known=rates.get(sampleRate);if(known)return known;
  const maxSamples=int32(fusedMultiplyAddDouble(step.delayMin+step.delayDepth,sampleRate,2.5)),length=int32(sampleRate/step.speed);
  if(length<1)fail(`flanger speed ${step.speed} at ${sampleRate} Hz gives an empty LFO, which native reads out of bounds`);
  if(length>lfoLimit)fail(`flanger LFO of ${length} entries is not implemented`);
  const lfo=new Float32Array(length);
  generateWaveTable(step.shape,length,rint(step.delayMin*sampleRate),maxSamples-2,THREE_HALF_PI,(index,values)=>{lfo[index]=values[0]!;},darwinSin);
  const plan=Object.freeze({maxSamples,lfo});rates.set(sampleRate,plan);
  return plan;
}
/** LFO, delay_last and max_samples doubles of delay buffer per channel. */
const stateBytes=(plan:FlangerPlan,channels:number)=>BigInt(plan.lfo.length)*4n+BigInt(channels)*8n+BigInt(plan.maxSamples)*BigInt(channels)*8n;
/** int channel_phase = chan * lfo_length * channel_phase + .5 must stay inside int32 arithmetic, as every compared native run does. */
function checkPhases(plan:FlangerPlan,channels:number):void{
  if((channels-1)*plan.lfo.length>2147483647-plan.lfo.length)fail(`flanger with ${channels} channels and a ${plan.lfo.length}-entry LFO overflows native int arithmetic, which is not reproduced`);
}
async function* flange(step:AudioFlangerStep,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData>{
  const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
  if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1)fail('Invalid flanger allocation limit');
  let format:{sampleRate:number;channels:number;channelLayout:string}|null=null,plan:FlangerPlan|null=null,buffers:Float64Array[]=[],last=new Float64Array(0),offsets=new Int32Array(0),position=0,lfoPosition=0;
  const {feedbackGain,delayGain,inGain}=step,quadratic=step.interp==='quadratic';
  for await(const frame of frames){
    signal?.throwIfAborted();
    if(!Number.isSafeInteger(frame.samples)||frame.samples<1||!Number.isSafeInteger(frame.channels)||frame.channels<1)fail('Invalid flanger input frame');
    const target=negotiated(frame.sampleFormat as AudioSampleFormat);if(target!=='dblp')fail(`flanger cannot work in ${target}`);
    if(!format){
      plan=flangerPlan(step,frame.sampleRate);checkPhases(plan,frame.channels);
      if(stateBytes(plan,frame.channels)>BigInt(maxFrameBytes))fail('flanger state exceeds allocation limit');
      // av_samples_alloc_array_and_samples sets the delay buffer to silence; delay_last is av_calloc'd.
      buffers=Array.from({length:frame.channels},()=>new Float64Array(plan!.maxSamples));last=new Float64Array(frame.channels);
      // channel_phase = (int)fma((double)(chan * lfo_length), channel_phase, 0.5) per channel, constant across frames.
      offsets=Int32Array.from({length:frame.channels},(_,chan)=>int32(fusedMultiplyAddDouble(chan*plan!.lfo.length,step.channelPhase,0.5)));
      format={sampleRate:frame.sampleRate,channels:frame.channels,channelLayout:frame.channelLayout};
    }else if(frame.sampleRate!==format.sampleRate||frame.channels!==format.channels||frame.channelLayout!==format.channelLayout)fail('flanger requires a stable input format');
    const output=convertAudioFrame(frame,'dblp',{maxFrameBytes,...(signal?{signal}:{})}),channels=frame.channels;
    const planes=output.planes.map(plane=>new Float64Array(plane.buffer,plane.byteOffset,frame.samples));
    const {maxSamples,lfo}=plan!,length=lfo.length;
    for(let i=0;i<frame.samples;i++){
      position=(position+maxSamples-1)%maxSamples;
      for(let chan=0;chan<channels;chan++){
        // delay = lfo[(lfo_pos + channel_phase) % lfo_length]; int_delay = (int)(float); frac_delay = modf((double)delay).
        const delay=lfo[(lfoPosition+offsets[chan]!)%length]!,whole=Math.trunc(delay),fraction=delay-whole,buffer=buffers[chan]!,plane=planes[chan]!,input=plane[i]!;
        buffer[position]=fusedMultiplyAddDouble(last[chan]!,feedbackGain,input);
        const delayed0=buffer[(position+whole)%maxSamples]!,delayed1=buffer[(position+whole+1)%maxSamples]!-delayed0;
        let delayed:number;
        if(!quadratic)delayed=fusedMultiplyAddDouble(delayed1,fraction,delayed0);
        else{
          // a = delayed_2 * .5 - delayed_1 and b = delayed_1 * 2 - delayed_2 * .5 (fmadd d5 / fmadd d3, negated), then fnmadd and fmadd with frac_delay.
          const delayed2=buffer[(position+whole+2)%maxSamples]!-delayed0,a=-fusedMultiplyAddDouble(delayed2,-0.5,delayed1),b=-fusedMultiplyAddDouble(delayed1,-2,delayed2*0.5);
          delayed=fusedMultiplyAddDouble(fusedMultiplyAddDouble(a,fraction,b),fraction,delayed0);
        }
        last[chan]=delayed;
        plane[i]=fusedMultiplyAddDouble(input,inGain,delayed*delayGain);
      }
      if(++lfoPosition>=length)lfoPosition=0;
    }
    yield output;
  }
}
/** Flanger (libavfilter/af_flanger.c): a swept, interpolated feedback delay of up to 40 ms in pinned dblp, frame for frame. */
export const flanger=defineAudioFilter<AudioFlangerStep>({
  name:'flanger',
  examples:['flanger','flanger=delay=5:depth=4:regen=-30:width=60:speed=2:shape=t:phase=50:interp=quadratic','flanger=1:3:10:80:0.7:s:10:linear'],
  parse:parseFlanger,
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>['dblp'],
  constraint:step=>format=>{const plan=flangerPlan(step,format.sampleRate);checkPhases(plan,format.channels);},
  stream:(step,frames,options,_configured,negotiated)=>flange(step,frames,options,negotiated),
  // One output frame, the float LFO, delay_last and the delay buffers.
  reserve(step,{sampleRate,channels}){
    const plan=flangerPlan(step,sampleRate);checkPhases(plan,channels);
    return {frames:1,buffers:[],stateBytes:stateBytes(plan,channels)};
  }
});
