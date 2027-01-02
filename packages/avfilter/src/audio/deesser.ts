// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/af_deesser.c. See ../../NOTICE-DEESSER.
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import {fma,fms} from './native-arithmetic.js';
import {parseAudioOptions} from './native-options.js';
import type {AudioOptionSpec} from './native-options.js';
import {referenceLibm} from './reference-libm.js';
/** Parsed deesser options (af_deesser.c AVOptions, native defaults and ranges). */
export interface AudioDeesserStep {
  readonly name:'deesser';
  readonly intensity:number;readonly max:number;readonly frequency:number;
  /** s: 0 input (i), 1 output (o), 2 ess (e). */
  readonly mode:number;
}
const specs:Readonly<Record<string,AudioOptionSpec>>={
  i:{kind:'double',min:0,max:1,defaultValue:0},m:{kind:'double',min:0,max:1,defaultValue:0.5},f:{kind:'double',min:0,max:1,defaultValue:0.5},
  s:{kind:'int',min:0,max:2,defaultValue:1,constants:{i:0,o:1,e:2}}
};
/** The per-channel constants filter_frame derives before its sample loop. pow(i, 5) and pow(10.0, x) (clang emits __exp10)
 * come from the reference libm; pow(f, 2) is compiled to f * f. */
export function deesserConstants(step:Pick<AudioDeesserStep,'intensity'|'max'|'frequency'>,sampleRate:number):{readonly intensity:number;readonly maxdess:number;readonly iirAmount:number}{
  if(!Number.isSafeInteger(sampleRate)||sampleRate<=0||sampleRate>2147483647)throw new AudioFilterError('Invalid deesser sample rate');
  const overallscale=sampleRate<44100?44100/sampleRate:sampleRate/44100;
  const [power]=referenceLibm('deesser','pow',step.intensity,5) as [number];
  const [exp10]=referenceLibm('deesser','exp10',((step.max-1)*48)/20) as [number];
  return {intensity:power*(8192/overallscale),maxdess:1/exp10,iirAmount:step.frequency*step.frequency/overallscale};
}
function parse(text:string):AudioDeesserStep{
  const v=parseAudioOptions('deesser',text,specs,['i','m','f','s']);
  const step:AudioDeesserStep=Object.freeze({name:'deesser',intensity:v.i as number,max:v.m as number,frequency:v.f as number,mode:v.s as number});
  deesserConstants(step,44100);
  return step;
}
/** One channel's DeesserChannel state. */
interface Channel {s1:number;s2:number;s3:number;m1:number;m2:number;ratioA:number;ratioB:number;iirSampleA:number;iirSampleB:number;flip:boolean}
/** filter_frame's per-channel loop, with the reference build's contractions (af_deesser.o): attackspeed = fma(sense, 1024, 7),
 * sense = fma(intensity*intensity, sense, 1), 1 - offset*iirAmount as fmsub, the IIR update as fma(iir, that, sample*(offset*iirAmount))
 * and the attack ratio as fma(ratio, attackspeed, sense). */
export class DeesserKernel {
  readonly #mode:number;readonly #intensity:number;readonly #intensity2:number;readonly #maxdess:number;readonly #iirAmount:number;readonly #channels:Channel[];
  constructor(step:AudioDeesserStep,sampleRate:number,channels:number){
    const constants=deesserConstants(step,sampleRate);this.#mode=step.mode;
    this.#intensity=constants.intensity;this.#intensity2=constants.intensity*constants.intensity;this.#maxdess=constants.maxdess;this.#iirAmount=constants.iirAmount;
    this.#channels=Array.from({length:channels},()=>({s1:0,s2:0,s3:0,m1:0,m2:0,ratioA:1,ratioB:1,iirSampleA:0,iirSampleB:0,flip:false}));
  }
  static stateBytes(channels:number):number{return channels*80;}
  /** Processes one planar channel in place. */
  process(channel:number,data:Float64Array,signal?:AbortSignal):void{
    const dec=this.#channels[channel]!,intensity=this.#intensity,intensity2=this.#intensity2,maxdess=this.#maxdess,iirAmount=this.#iirAmount,mode=this.#mode;
    for(let i=0;i<data.length;i++){
      if((i&8191)===0)signal?.throwIfAborted();
      const src=data[i]!;let sample=src;
      dec.s3=dec.s2;dec.s2=dec.s1;dec.s1=sample;
      const d1=dec.s1-dec.s2,q=d1/1.3;
      dec.m1=d1*q;dec.m2=(dec.s2-dec.s3)*q;
      const dm=dec.m1-dec.m2;let sense=dm*(dm/1.3);
      const attackspeed=fma(sense,1024,7);
      sense=fma(intensity2,sense,1);
      sense=sense>intensity?intensity:sense;
      const recovery=0.01/sense+1;
      const offset=1-Math.abs(sample),keep=fms(offset,iirAmount,1),take=sample*(iirAmount*offset);
      if(dec.flip){
        dec.iirSampleA=fma(dec.iirSampleA,keep,take);
        dec.ratioA=dec.ratioA<sense?fma(dec.ratioA,attackspeed,sense)/(attackspeed+1):(dec.ratioA-1)/recovery+1;
        dec.ratioA=dec.ratioA>maxdess?maxdess:dec.ratioA;
        sample=dec.iirSampleA+(sample-dec.iirSampleA)/dec.ratioA;
      }else{
        dec.iirSampleB=fma(dec.iirSampleB,keep,take);
        dec.ratioB=dec.ratioB<sense?fma(dec.ratioB,attackspeed,sense)/(attackspeed+1):(dec.ratioB-1)/recovery+1;
        dec.ratioB=dec.ratioB>maxdess?maxdess:dec.ratioB;
        sample=dec.iirSampleB+(sample-dec.iirSampleB)/dec.ratioB;
      }
      dec.flip=!dec.flip;
      data[i]=mode===0?src:mode===1?sample:src-sample;
    }
  }
}
/** De-esser: af_deesser.c on planar doubles (FILTER_SINGLE_SAMPLEFMT dblp), any channel count, state carried across frames. */
export const deesser=defineAudioFilter<AudioDeesserStep>({
  name:'deesser',
  examples:['deesser','deesser=i=0.5:m=0.25:f=0.75:s=e'],
  parse,
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>['dblp'],
  async *stream(step,frames,options,_configured,negotiated){
    let kernel:DeesserKernel|null=null,rate=0,channels=0;
    for await(const frame of frames){
      options.signal?.throwIfAborted();
      if(kernel===null){kernel=new DeesserKernel(step,frame.sampleRate,frame.channels);rate=frame.sampleRate;channels=frame.channels;}
      else if(frame.sampleRate!==rate||frame.channels!==channels)throw new AudioFilterError('deesser input format changed between frames');
      const output=convertAudioFrame(frame,negotiated(frame.sampleFormat as AudioSampleFormat),options);
      if(output.sampleFormat!=='dblp')throw new AudioFilterError(`deesser requires dblp samples, not ${output.sampleFormat}`);
      for(const [channel,plane]of output.planes.entries()){
        if(plane.byteOffset%8!==0)throw new AudioFilterError('deesser requires aligned dblp samples');
        kernel.process(channel,new Float64Array(plane.buffer,plane.byteOffset,plane.byteLength/8),options.signal);
      }
      yield output;
    }
  },
  reserve:(_step,{channels})=>({frames:1,buffers:[],stateBytes:BigInt(DeesserKernel.stateBytes(channels))})
});
