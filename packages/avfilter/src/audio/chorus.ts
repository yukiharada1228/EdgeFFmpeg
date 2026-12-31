// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/af_chorus.c (Copyright (c) 1998 Juergen Mueller And Sundry Contributors,
// Copyright (c) 2015 Paul B Mahol). See ../../NOTICE-CHORUS and docs/contributing/chorus-flanger.md.
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import type {AudioPadFormat} from '../pad-checkpoint.js';
import {defineAudioFilter} from './descriptor.js';
import type {AudioFilterProcessOptions} from './descriptor.js';
import {fusedMultiplyAddFloat} from './biquads-math.js';
import {darwinSin} from './darwin-libm.js';
import {checkSampleRate,fail,generateWaveTable,parseModulationArguments,waveTableInteger} from './modulation.js';
/** Gains are float32 option values; the four lists are float32 sscanf('%f') values in tap order, one entry per voice. */
export interface AudioChorusStep {
  readonly name:'chorus';readonly inGain:number;readonly outGain:number;
  readonly delays:readonly number[];readonly decays:readonly number[];readonly speeds:readonly number[];readonly depths:readonly number[];
}
/** Native tail frames (request_frame) hold at most 2048 samples. */
export const chorusPacketSamples=2048;
const options=[{name:'in_gain',min:0,max:1,defaultValue:0.4},{name:'out_gain',min:0,max:1,defaultValue:0.4},
  {name:'delays',min:0,max:0,defaultValue:0,text:true},{name:'decays',min:0,max:0,defaultValue:0,text:true},{name:'speeds',min:0,max:0,defaultValue:0,text:true},{name:'depths',min:0,max:0,defaultValue:0,text:true}] as const;
const decimal=/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/,scratch=new Float32Array(1),bits=new Uint32Array(scratch.buffer);
/** A double exactly between two adjacent floats, where fround(Number(text)) may differ from sscanf's direct decimal-to-float rounding. */
function midpoint(value:number):boolean{
  const rounded=Math.fround(value);if(rounded===value||!Number.isFinite(rounded))return false;
  scratch[0]=rounded;bits[0]=bits[0]!+(Math.abs(rounded)<Math.abs(value)?1:-1);
  return value*2===rounded+scratch[0]!;
}
/**
 * count_items / fill_items: av_strtok skips empty '|' fields, and each token is read by sscanf("%f"). Only plain decimals (an optional sign, digits
 * and one point) are implemented; exponents, hexadecimal, inf/nan, trailing text and float-midpoint literals are refused.
 */
function list(name:string,text:string):readonly number[]{
  return Object.freeze(text.split('|').filter(item=>item!=='').map(item=>{
    const value=Number(item);
    if(!decimal.test(item)||!Number.isFinite(Math.fround(value))||midpoint(value))fail(`Unsupported chorus ${name} value: ${item}`);
    return Math.fround(value);
  }));
}
/** Parses `chorus=in_gain:out_gain:delays:decays:speeds:depths` (positional or named) with init()'s checks, refusing what native would read out of bounds. */
export function parseChorus(text:string):AudioChorusStep{
  const {numbers,strings}=parseModulationArguments('chorus',text,options,false);
  const {delays:delayText,decays:decayText,speeds:speedText,depths:depthText}=strings;
  if(delayText===undefined||decayText===undefined||speedText===undefined||depthText===undefined)fail('chorus: Both delays & decays & speeds & depths must be set.');
  const delays=list('delays',delayText!),decays=list('decays',decayText!),speeds=list('speeds',speedText!),depths=list('depths',depthText!),count=delays.length;
  // init() fails only when the delay count differs from all three others; any partial mismatch reads past a shorter native array.
  if(count!==decays.length&&count!==speeds.length&&count!==depths.length)fail('chorus: Number of delays & decays & speeds & depths given must be same.');
  if(count!==decays.length||count!==speeds.length||count!==depths.length)fail('chorus with unequal numbers of delays, decays, speeds and depths is not implemented (native reads past the shorter lists)');
  if(count<1)fail('chorus: At least one delay & decay & speed & depth must be set.');
  for(let n=0;n<count;n++){
    if(!(delays[n]!>=0))fail(`chorus delay ${delays[n]} is not implemented: negative delays can read outside the native delay buffer`);
    if(!(depths[n]!>=0))fail(`chorus depth ${depths[n]} is not implemented: negative depths read outside the native delay buffer`);
    if(!(speeds[n]!>0))fail(`chorus speed ${speeds[n]} is not implemented: native cannot allocate its modulation table`);
  }
  return Object.freeze({name:'chorus',inGain:Math.fround(numbers.in_gain!),outGain:Math.fround(numbers.out_gain!),delays,decays,speeds,depths});
}
/** config_output for one sample rate: max_samples, and per voice its int32 modulation table (length = its period in samples). */
export interface ChorusPlan {readonly maxSamples:number;readonly tables:readonly Int32Array[]}
const cache=new WeakMap<AudioChorusStep,Map<number,ChorusPlan>>();
/** fcvtzs to a saturated int32 (NaN to 0). */
const int32=(value:number)=>value!==value?0:value>=2147483647?2147483647:value<=-2147483648?-2147483648:Math.trunc(value);
/** Largest modulation table planned (entries); longer periods are refused as unimplemented before any budget check. */
const tableLimit=1<<26;
/**
 * config_output as the darwin-arm64 object code computes it (float32 operations, with the rate converted to float):
 * length = (int)(rate_f / speed); samples = (int)((double)((delay + depth) * rate_f) / 1000.0); depth_samples = trunc((double)(depth * rate_f) / 1000.0);
 * ff_generate_wave_table(WAVE_SIN, S32, length, 0, depth_samples, 0) with the reference host's libsystem_m sin (darwinSin); max_samples = max(0, samples...).
 * max_samples 0 is refused (native av_samples_alloc fails with EINVAL).
 */
export function chorusPlan(step:AudioChorusStep,sampleRate:number):ChorusPlan{
  checkSampleRate('chorus',sampleRate);
  let rates=cache.get(step);if(!rates)cache.set(step,rates=new Map());
  const known=rates.get(sampleRate);if(known)return known;
  const rate=Math.fround(sampleRate),tables:Int32Array[]=[];let maxSamples=0;
  for(let n=0;n<step.delays.length;n++){
    const length=int32(Math.fround(rate/step.speeds[n]!));
    if(length<1)fail(`chorus speed ${step.speeds[n]} at ${sampleRate} Hz gives an empty modulation table, which native reads out of bounds`);
    if(length>tableLimit)fail(`chorus modulation table of ${length} entries is not implemented`);
    const samples=int32(Math.fround(Math.fround(step.delays[n]!+step.depths[n]!)*rate)/1000),depthSamples=Math.trunc(Math.fround(step.depths[n]!*rate)/1000);
    const table=new Int32Array(length);
    generateWaveTable('sin',length,0,depthSamples,0,(index,values)=>{table[index]=waveTableInteger(values[0]!);},darwinSin);
    tables.push(table);if(samples>maxSamples)maxSamples=samples;
  }
  if(maxSamples<=0)fail('chorus delay buffer is empty: delays and depths are shorter than one sample');
  const plan=Object.freeze({maxSamples,tables:Object.freeze(tables)});rates.set(sampleRate,plan);
  return plan;
}
/** Delay buffer (max_samples floats per channel), tables, and per-channel phases. */
const stateBytes=(plan:ChorusPlan,channels:number)=>BigInt(plan.maxSamples)*BigInt(channels)*4n+plan.tables.reduce((sum,table)=>sum+BigInt(table.length)*4n,0n)+BigInt(plan.tables.length)*BigInt(channels)*4n;
/** filter_frame state: one delay buffer, counter and phase set per channel, processed channel by channel. */
function chorusKernel(step:AudioChorusStep,plan:ChorusPlan,channels:number){
  const {maxSamples,tables}=plan,voices=tables.length,lengths=tables.map(table=>table.length),decays=Float32Array.from(step.decays),{inGain,outGain}=step;
  const buffers=Array.from({length:channels},()=>new Float32Array(maxSamples)),counters=new Int32Array(channels),phases=Array.from({length:channels},()=>new Int32Array(voices));
  return (planes:readonly Float32Array[],count:number,signal?:AbortSignal)=>{
    for(let c=0;c<channels;c++){
      signal?.throwIfAborted();
      const plane=planes[c]!,buffer=buffers[c]!,phase=phases[c]!;let counter=counters[c]!;
      for(let i=0;i<count;i++){
        // out = in * in_gain; out = fmaf(chorusbuf[MOD(max + counter - table[phase], max)], decay, out) per voice; out *= out_gain (float32, fused as in af_chorus.o).
        const input=plane[i]!;let out=Math.fround(input*inGain);
        for(let n=0;n<voices;n++){
          let at=maxSamples+counter-tables[n]![phase[n]!]!;if(at>=maxSamples)at-=maxSamples;
          out=fusedMultiplyAddFloat(buffer[at]!,decays[n]!,out);
          const next=phase[n]!+1;phase[n]=next>=lengths[n]!?next-lengths[n]!:next;
        }
        plane[i]=Math.fround(out*outGain);
        buffer[counter]=input;
        if(++counter>=maxSamples)counter-=maxSamples;
      }
      counters[c]=counter;
    }
  };
}
const timestamp=(pts:AudioFrameData['pts'],rate:number):bigint|null=>{
  if(!pts)return null;const {num,den}=pts.timeBase;if(typeof pts.value!=='bigint'||typeof num!=='bigint'||typeof den!=='bigint')fail('chorus requires sample-aligned timestamps');
  const value=pts.value*num*BigInt(rate);if(num<=0n||den<=0n||value%den!==0n)fail('chorus requires sample-aligned timestamps');return value/den;
};
const floats=(planes:readonly Uint8Array[],count:number)=>planes.map(plane=>new Float32Array(plane.buffer,plane.byteOffset,count));
/** Processes each frame in fltp (one owned output frame per input frame), then emits max_samples of tail fed with silence in 2048-sample frames. */
async function* chorusAudio(step:AudioChorusStep,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,configured:AudioPadFormat|undefined,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData>{
  const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
  if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1)fail('Invalid chorus allocation limit');
  let format=null as Omit<AudioPadFormat,'pts'>|null,maximum=0,run:ReturnType<typeof chorusKernel>|null=null,next:bigint|null=null;
  const configure=(input:Omit<AudioPadFormat,'pts'>,target:AudioSampleFormat)=>{
    if(target!=='fltp')fail(`chorus cannot work in ${target}`);
    if(!Number.isSafeInteger(input.channels)||input.channels<1)fail('Invalid chorus input format');
    const plan=chorusPlan(step,input.sampleRate);maximum=plan.maxSamples;
    if(stateBytes(plan,input.channels)>BigInt(maxFrameBytes))fail('chorus state exceeds allocation limit');
    run=chorusKernel(step,plan,input.channels);format={sampleRate:input.sampleRate,channels:input.channels,channelLayout:input.channelLayout,sampleFormat:target};
  };
  for await(const frame of frames){
    signal?.throwIfAborted();
    if(!Number.isSafeInteger(frame.samples)||frame.samples<1||!Number.isSafeInteger(frame.channels)||frame.channels<1||!Number.isSafeInteger(frame.sampleRate)||frame.sampleRate<1)fail('Invalid chorus input frame');
    const target=negotiated(frame.sampleFormat as AudioSampleFormat),active=format as Omit<AudioPadFormat,'pts'>|null;
    if(!active)configure(frame,target);
    else if(frame.sampleRate!==active.sampleRate||frame.channels!==active.channels||frame.channelLayout!==active.channelLayout||target!==active.sampleFormat)fail('chorus requires a stable input format');
    const at=timestamp(frame.pts,frame.sampleRate),output=convertAudioFrame(frame,'fltp',{maxFrameBytes,...(signal?{signal}:{})});
    run!(floats(output.planes,output.samples),output.samples,signal);
    next=at===null?null:at+BigInt(frame.samples);
    yield {...output,pts:at===null?null:{value:at,timeBase:{num:1n,den:BigInt(frame.sampleRate)}}};
  }
  if(!format){
    const empty=configured??fail('chorus requires a configured empty input format');
    configure(empty,negotiated(empty.sampleFormat as AudioSampleFormat));next=timestamp(empty.pts,empty.sampleRate);
  }
  const current=(format as Omit<AudioPadFormat,'pts'>|null)!;
  for(let fade=maximum;fade>0;){
    signal?.throwIfAborted();
    const count=Math.min(fade,chorusPacketSamples),bytes=count*4;fade-=count;
    if(bytes*current.channels>maxFrameBytes)fail('chorus frame exceeds allocation limit');
    const data=new Uint8Array(bytes*current.channels),planes=Array.from({length:current.channels},(_,channel)=>data.subarray(channel*bytes,(channel+1)*bytes));
    run!(floats(planes,count),count,signal);
    yield {...current,samples:count,planes,pts:next===null?null:{value:next,timeBase:{num:1n,den:BigInt(current.sampleRate)}}};
    if(next!==null)next+=BigInt(count);
  }
}
/** Chorus (libavfilter/af_chorus.c): modulated delay voices in pinned fltp, with a max_samples tail after EOF. */
export const chorus=defineAudioFilter<AudioChorusStep>({
  name:'chorus',
  examples:['chorus=0.7:0.9:55:0.4:0.25:2','chorus=0.6:0.9:50|60:0.4|0.32:0.25|0.4:2|1.3','chorus=in_gain=0.5:out_gain=0.9:delays=40|60|50:decays=0.4|0.3|0.3:speeds=0.25|0.4|0.3:depths=2|2.3|1.3'],
  parse:parseChorus,
  capabilities:()=>({generatesOutput:true,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  count(step,samples,rate){
    if(rate===undefined)fail('chorus requires a valid sample rate');
    const tail=BigInt(chorusPlan(step,rate!).maxSamples),chunk=BigInt(chorusPacketSamples);
    return {samples:samples+tail,buffers:[Number(tail<chunk?tail:chunk)],packets:{trailing:{samples:tail,span:chunk}}};
  },
  formats:()=>['fltp'],
  constraint:step=>format=>{chorusPlan(step,format.sampleRate);},
  stream:(step,frames,options,configured,negotiated)=>chorusAudio(step,frames,options,configured,negotiated),
  // One output frame per input or tail frame, plus the delay buffers, modulation tables and phases.
  reserve(step,{sampleRate,channels}){
    return {frames:1,buffers:[],stateBytes:stateBytes(chorusPlan(step,sampleRate),channels)};
  }
});
