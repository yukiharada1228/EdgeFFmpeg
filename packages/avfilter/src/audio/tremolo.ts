// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/af_tremolo.c (Copyright (c) 2015 Kyle Swanson).
// See ../../NOTICE-MODULATION and docs/contributing/modulation.md.
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {defineAudioFilter} from './descriptor.js';
import type {AudioFilterProcessOptions,AudioValuePath} from './descriptor.js';
import {fusedMultiplyAddDouble,libmOutcomes} from './biquads-math.js';
import {LibmGuard,checkSampleRate,fail,refuseUncertain,parseModulationOptions,tableSize} from './modulation.js';
export interface AudioTremoloStep {readonly name:'tremolo';readonly frequency:number;readonly depth:number}
const options=[{name:'f',min:0.1,max:20000,defaultValue:5},{name:'d',min:0,max:1,defaultValue:0.5}] as const;
export function parseTremolo(text:string):AudioTremoloStep{
  const values=parseModulationOptions('tremolo',text,options,true);
  return Object.freeze({name:'tremolo',frequency:values.f!,depth:values.d!});
}
/** One period of gains: `values` holds the gain from the correctly rounded sin, `alternatives[i]` every other gain native may hold (absent when none). */
export interface ModulationGains {readonly values:Float64Array;readonly alternatives:readonly (readonly number[]|undefined)[];readonly uncertain:number}
const TWO_PI=6.283185307179586,cache=new WeakMap<AudioTremoloStep,Map<number,ModulationGains>>();
/**
 * config_input as the darwin-arm64 object code computes it: table_size = lrint(sample_rate / freq + 0.5); offset = 1 - depth * 0.5;
 * table[i] = fma(sin(2pi * (env - trunc(env))), 1 - |offset|, offset) with env = freq * i / sample_rate + 0.25 (fmod as x - trunc(x)).
 */
export function tremoloGains(step:AudioTremoloStep,sampleRate:number):ModulationGains{
  checkSampleRate('tremolo',sampleRate);
  let rates=cache.get(step);if(!rates)cache.set(step,rates=new Map());
  const known=rates.get(sampleRate);if(known)return known;
  const size=tableSize('tremolo',sampleRate/step.frequency+0.5),offset=1-step.depth*0.5,scale=1-Math.abs(offset);
  const values=new Float64Array(size),alternatives:(readonly number[]|undefined)[]=[];let uncertain=0;
  for(let i=0;i<size;i++){
    let env=step.frequency*i/sampleRate;env=env+0.25;env=env-Math.trunc(env);
    const {nearest,candidates}=libmOutcomes('sin',env*TWO_PI),value=fusedMultiplyAddDouble(nearest,scale,offset);
    values[i]=value;
    const others=[...new Set(candidates.map(candidate=>fusedMultiplyAddDouble(candidate,scale,offset)))].filter(other=>!Object.is(other,value));
    if(others.length){alternatives[i]=others;uncertain++;}
  }
  const gains=Object.freeze({values,alternatives,uncertain});rates.set(sampleRate,gains);
  return gains;
}
const tableBytes=(gains:ModulationGains)=>BigInt(gains.values.length)*8n+BigInt(gains.uncertain)*16n;
async function* modulate(step:AudioTremoloStep,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat,outputPath?:(input:AudioSampleFormat)=>AudioValuePath):AsyncIterable<AudioFrameData>{
  const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
  if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1)fail('Invalid tremolo allocation limit');
  let format:{sampleRate:number;channels:number;channelLayout:string}|null=null,gains:ModulationGains|null=null,guard:LibmGuard|null=null,index=0;
  for await(const frame of frames){
    signal?.throwIfAborted();
    if(!Number.isSafeInteger(frame.samples)||frame.samples<1||!Number.isSafeInteger(frame.channels)||frame.channels<1)fail('Invalid tremolo input frame');
    const target=negotiated(frame.sampleFormat as AudioSampleFormat);if(target!=='dbl')fail(`tremolo cannot work in ${target}`);
    if(!format){
      gains=tremoloGains(step,frame.sampleRate);
      if(tableBytes(gains)>BigInt(maxFrameBytes))fail('tremolo table exceeds allocation limit');
      const path=outputPath?.(frame.sampleFormat as AudioSampleFormat)??null;refuseUncertain('tremolo',frame.sampleRate,path,gains.uncertain);
      if(gains.uncertain)guard=new LibmGuard('tremolo',path,maxFrameBytes);
      format={sampleRate:frame.sampleRate,channels:frame.channels,channelLayout:frame.channelLayout};
    }else if(frame.sampleRate!==format.sampleRate||frame.channels!==format.channels||frame.channelLayout!==format.channelLayout)fail('tremolo requires a stable input format');
    const output=convertAudioFrame(frame,'dbl',{maxFrameBytes,...(signal?{signal}:{})}),plane=output.planes[0]!,data=new Float64Array(plane.buffer,plane.byteOffset,frame.samples*frame.channels);
    const {values,alternatives}=gains!,size=values.length,channels=frame.channels;
    // filter_frame: dst[c] = src[c] * table[index] for every channel, then index advances and wraps at table_size.
    for(let n=0,at=0;n<frame.samples;n++){
      const gain=values[index]!,others=alternatives[index];
      for(let c=0;c<channels;c++,at++){
        const source=data[at]!,value=source*gain;data[at]=value;
        if(others)for(const other of others)guard!.add(value,source*other);
      }
      if(++index>=size)index=0;
    }
    guard?.flush(signal);
    yield output;
  }
}
/** Tremolo (libavfilter/af_tremolo.c): a sinusoidal gain table of one modulation period in pinned packed dbl, frame for frame. */
export const tremolo=defineAudioFilter<AudioTremoloStep>({
  name:'tremolo',
  // Tables that are libm-independent at the registry tests' 8000 Hz: direct API use leaves uncertain tables unquantized, which reserve() refuses.
  examples:['tremolo=d=0','tremolo=f=20000:d=0.8','tremolo=8000:1'],
  parse:parseTremolo,
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>['dbl'],
  constraint:step=>format=>{tremoloGains(step,format.sampleRate);},
  stream:(step,frames,options,_configured,negotiated,outputPath)=>modulate(step,frames,options,negotiated,outputPath),
  // One output frame plus the gain table (and its uncertain entries); refuses before output when uncertain gains would reach the caller as doubles.
  reserve(step,{sampleRate,outputPath}){
    const gains=tremoloGains(step,sampleRate);refuseUncertain('tremolo',sampleRate,outputPath,gains.uncertain);
    return {frames:1,buffers:[],stateBytes:tableBytes(gains)};
  }
});
