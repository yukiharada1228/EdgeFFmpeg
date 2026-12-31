// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/af_vibrato.c (Copyright (c) 2015 Kyle Swanson).
// See ../../NOTICE-MODULATION and docs/contributing/modulation.md.
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {defineAudioFilter} from './descriptor.js';
import type {AudioFilterProcessOptions,AudioValuePath} from './descriptor.js';
import {fusedMultiplyAddDouble} from './biquads-math.js';
import {LibmGuard,checkSampleRate,fail,refuseUncertain,generateWaveTable,parseModulationOptions,tableSize} from './modulation.js';
export interface AudioVibratoStep {readonly name:'vibrato';readonly frequency:number;readonly depth:number}
const options=[{name:'f',min:0.1,max:20000,defaultValue:5},{name:'d',min:0,max:1,defaultValue:0.5}] as const;
export function parseVibrato(text:string):AudioVibratoStep{
  const values=parseModulationOptions('vibrato',text,options,true);
  return Object.freeze({name:'vibrato',frequency:values.f!,depth:values.d!});
}
/** modf(depth * wave_table[i]) per entry: the integer offset and fraction from the correctly rounded sin, and every other pair native may compute. */
export interface VibratoPlan {
  readonly bufferSize:number;
  readonly offsets:Int32Array;readonly fractions:Float64Array;
  readonly alternatives:readonly (readonly (readonly [number,number])[]|undefined)[];readonly uncertain:number;
}
const THREE_HALF_PI=4.71238898038469,cache=new WeakMap<AudioVibratoStep,Map<number,VibratoPlan>>();
/**
 * config_input as the darwin-arm64 object code computes it: buf_size = lrint(fma(sample_rate, 0.005, 0.5)); wave_table_size = lrint(sample_rate / freq + 0.5);
 * ff_generate_wave_table(WAVE_SIN, DBL, 0, buf_size - 1, 3 * M_PI_2). filter_frame's modf(depth * wave) depends only on the entry, so it is planned here.
 */
export function vibratoPlan(step:AudioVibratoStep,sampleRate:number):VibratoPlan{
  checkSampleRate('vibrato',sampleRate);
  let rates=cache.get(step);if(!rates)cache.set(step,rates=new Map());
  const known=rates.get(sampleRate);if(known)return known;
  const bufferSize=tableSize('vibrato',fusedMultiplyAddDouble(sampleRate,0.005,0.5)),size=tableSize('vibrato',sampleRate/step.frequency+0.5);
  const offsets=new Int32Array(size),fractions=new Float64Array(size),alternatives:(readonly (readonly [number,number])[]|undefined)[]=[];let uncertain=0;
  generateWaveTable('sin',size,0,bufferSize-1,THREE_HALF_PI,(index,values,nearest)=>{
    const split=(wave:number):readonly [number,number]=>{const x=step.depth*wave,integer=Math.trunc(x);return [integer,x-integer];};
    const [offset,fraction]=split(nearest);offsets[index]=offset;fractions[index]=fraction;
    const others=values.map(split).filter(([o,f])=>o!==offset||!Object.is(f,fraction));
    const distinct=others.filter((pair,at)=>others.findIndex(other=>other[0]===pair[0]&&Object.is(other[1],pair[1]))===at);
    if(distinct.length){alternatives[index]=distinct;uncertain++;}
  });
  const plan=Object.freeze({bufferSize,offsets,fractions,alternatives,uncertain});rates.set(sampleRate,plan);
  return plan;
}
const stateBytes=(plan:VibratoPlan,channels:number)=>BigInt(plan.offsets.length)*12n+BigInt(plan.uncertain)*32n+BigInt(plan.bufferSize)*BigInt(channels)*8n;
async function* modulate(step:AudioVibratoStep,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat,outputPath?:(input:AudioSampleFormat)=>AudioValuePath):AsyncIterable<AudioFrameData>{
  const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
  if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1)fail('Invalid vibrato allocation limit');
  let format:{sampleRate:number;channels:number;channelLayout:string}|null=null,plan:VibratoPlan|null=null,guard:LibmGuard|null=null,buffers:Float64Array[]=[],bufferIndex=0,waveIndex=0;
  for await(const frame of frames){
    signal?.throwIfAborted();
    if(!Number.isSafeInteger(frame.samples)||frame.samples<1||!Number.isSafeInteger(frame.channels)||frame.channels<1)fail('Invalid vibrato input frame');
    const target=negotiated(frame.sampleFormat as AudioSampleFormat);if(target!=='dblp')fail(`vibrato cannot work in ${target}`);
    if(!format){
      plan=vibratoPlan(step,frame.sampleRate);
      if(stateBytes(plan,frame.channels)>BigInt(maxFrameBytes))fail('vibrato state exceeds allocation limit');
      const path=outputPath?.(frame.sampleFormat as AudioSampleFormat)??null;refuseUncertain('vibrato',frame.sampleRate,path,plan.uncertain);
      if(plan.uncertain)guard=new LibmGuard('vibrato',path,maxFrameBytes);
      // Native's av_malloc_array buffers are uninitialised; every compared native run reads zeros there.
      buffers=Array.from({length:frame.channels},()=>new Float64Array(plan!.bufferSize));
      format={sampleRate:frame.sampleRate,channels:frame.channels,channelLayout:frame.channelLayout};
    }else if(frame.sampleRate!==format.sampleRate||frame.channels!==format.channels||frame.channelLayout!==format.channelLayout)fail('vibrato requires a stable input format');
    const output=convertAudioFrame(frame,'dblp',{maxFrameBytes,...(signal?{signal}:{})}),channels=frame.channels;
    const planes=output.planes.map(plane=>new Float64Array(plane.buffer,plane.byteOffset,frame.samples));
    const {bufferSize,offsets,fractions,alternatives}=plan!,size=offsets.length;
    const at=(offset:number)=>{let first=bufferIndex+offset;if(first>=bufferSize)first-=bufferSize;let second=first+1;if(second>=bufferSize)second-=bufferSize;return [first,second] as const;};
    for(let n=0;n<frame.samples;n++){
      // filter_frame: samp1 = buf_index + integer (one wrap), samp2 = samp1 + 1 (one wrap); dst = fma(decimal, buf[samp2] - buf[samp1], buf[samp1]); then buf[buf_index] = src.
      const fraction=fractions[waveIndex]!,[first,second]=at(offsets[waveIndex]!),others=alternatives[waveIndex];
      for(let c=0;c<channels;c++){
        const plane=planes[c]!,buffer=buffers[c]!,source=plane[n]!,low=buffer[first]!,value=fusedMultiplyAddDouble(fraction,buffer[second]!-low,low);
        if(others)for(const [offset,decimal]of others){const [p,q]=at(offset),base=buffer[p]!;guard!.add(value,fusedMultiplyAddDouble(decimal,buffer[q]!-base,base));}
        plane[n]=value;buffer[bufferIndex]=source;
      }
      if(++waveIndex>=size)waveIndex-=size;
      if(++bufferIndex>=bufferSize)bufferIndex-=bufferSize;
    }
    guard?.flush(signal);
    yield output;
  }
}
/** Vibrato (libavfilter/af_vibrato.c): a delay line of buf_size samples read at a sinusoidally modulated, linearly interpolated position, in pinned dblp. */
export const vibrato=defineAudioFilter<AudioVibratoStep>({
  name:'vibrato',
  // Tables that are libm-independent at the registry tests' 8000 Hz: direct API use leaves uncertain tables unquantized, which reserve() refuses.
  examples:['vibrato=d=0','vibrato=f=20000','vibrato=8000:0.9'],
  parse:parseVibrato,
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>['dblp'],
  constraint:step=>format=>{vibratoPlan(step,format.sampleRate);},
  stream:(step,frames,options,_configured,negotiated,outputPath)=>modulate(step,frames,options,negotiated,outputPath),
  // One output frame, the planned wave table (and its uncertain entries) and buf_size doubles of delay line per channel.
  reserve(step,{sampleRate,channels,outputPath}){
    const plan=vibratoPlan(step,sampleRate);refuseUncertain('vibrato',sampleRate,outputPath,plan.uncertain);
    return {frames:1,buffers:[],stateBytes:stateBytes(plan,channels)};
  }
});
