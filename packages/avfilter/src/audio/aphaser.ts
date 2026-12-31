// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/af_aphaser.c (Copyright (c) 2013 Paul B Mahol).
// See ../../NOTICE-MODULATION and docs/contributing/modulation.md.
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {defineAudioFilter,packed} from './descriptor.js';
import type {AudioFilterProcessOptions,AudioNativeSampleFormat} from './descriptor.js';
import {fusedMultiplyAddDouble} from './biquads-math.js';
import {checkSampleRate,fail,generateWaveTable,parseModulationOptions,waveTableInteger} from './modulation.js';
import type {WaveType} from './modulation.js';
export interface AudioPhaserStep {readonly name:'aphaser';readonly inGain:number;readonly outGain:number;readonly delay:number;readonly decay:number;readonly speed:number;readonly type:WaveType}
/** enum WaveType: WAVE_SIN 0, WAVE_TRI 1 (the default). */
const options=[{name:'in_gain',min:0,max:1,defaultValue:0.4},{name:'out_gain',min:0,max:1e9,defaultValue:0.74},{name:'delay',min:0,max:5,defaultValue:3},{name:'decay',min:0,max:0.99,defaultValue:0.4},
  {name:'speed',min:0.1,max:2,defaultValue:0.5},{name:'type',min:0,max:1,defaultValue:1,constants:{triangular:1,t:1,sinusoidal:0,s:0}}] as const;
export function parseAudioPhaser(text:string):AudioPhaserStep{
  const values=parseModulationOptions('aphaser',text,options,false);
  return Object.freeze({name:'aphaser',inGain:values.in_gain!,outGain:values.out_gain!,delay:values.delay!,decay:values.decay!,speed:values.speed!,type:values.type===0?'sin':'tri'});
}
/** FILTER_SAMPLEFMTS order. */
const nativeFormats:readonly AudioNativeSampleFormat[]=['dbl','dblp','flt','fltp','s32','s32p','s16','s16p'];
export interface PhaserPlan {readonly delayLength:number;readonly modulation:Int32Array}
const cache=new WeakMap<AudioPhaserStep,Map<number,PhaserPlan>>();
/** fcvtzs to a saturated int32 (NaN to 0). */
const int32=(value:number)=>value!==value?0:value>=2147483647?2147483647:value<=-2147483648?-2147483648:Math.trunc(value);
/**
 * config_output as the darwin-arm64 object code computes it: delay_buffer_length = (int)fma(delay * 0.001, sample_rate, 0.5), refused when not positive
 * ("delay is too small"); modulation_buffer_length = (int)(sample_rate / speed + 0.5); ff_generate_wave_table(type, S32, 1, delay_buffer_length, M_PI_2).
 * A sinusoidal table whose integers depend on the platform libm's rounding is refused.
 */
export function phaserPlan(step:AudioPhaserStep,sampleRate:number):PhaserPlan{
  checkSampleRate('aphaser',sampleRate);
  let rates=cache.get(step);if(!rates)cache.set(step,rates=new Map());
  const known=rates.get(sampleRate);if(known)return known;
  const delayLength=int32(fusedMultiplyAddDouble(step.delay*0.001,sampleRate,0.5));
  if(delayLength<=0)fail('aphaser delay is too small');
  const length=int32(sampleRate/step.speed+0.5);
  if(length<1)fail(`aphaser modulation table size ${length} is not implemented`);
  const modulation=new Int32Array(length);
  generateWaveTable(step.type,length,1,delayLength,1.5707963267948966,(index,values)=>{
    const value=waveTableInteger(values[0]!);
    if(values.some(other=>waveTableInteger(other)!==value))fail(`aphaser sinusoidal modulation at ${sampleRate} Hz depends on the rounding of the platform libm, which is not reproduced`);
    modulation[index]=value;
  });
  const plan=Object.freeze({delayLength,modulation});rates.set(sampleRate,plan);
  return plan;
}
const stateBytes=(plan:PhaserPlan,channels:number)=>BigInt(plan.delayLength)*BigInt(channels)*8n+BigInt(plan.modulation.length)*4n;
/**
 * Packed s16/s32 with 8 or more channels take a vectorised loop in native whenever its runtime alias checks pass; that loop converts through int64,
 * which differs from the scalar int32 saturation once |v * out_gain| reaches 2^31. Refused unless the bound in_gain * full scale * out_gain / (1 - decay)
 * keeps every output below 2^31.
 */
function checkVectorConversion(step:AudioPhaserStep,format:AudioSampleFormat,channels:number):void{
  if((format!=='s16'&&format!=='s32')||channels<8)return;
  const bound=step.inGain*(format==='s16'?32768:2147483648)*step.outGain/(1-step.decay)*1.000001;
  if(!(bound<2147483648))fail(`aphaser in packed ${format} with ${channels} channels may exceed the int32 range, where native's vectorised conversion is not reproduced`);
}
type Kind='dbl'|'flt'|'s16'|'s32';
async function* phaser(step:AudioPhaserStep,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData>{
  const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
  if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1)fail('Invalid aphaser allocation limit');
  let format:{sampleRate:number;channels:number;channelLayout:string;sampleFormat:AudioSampleFormat}|null=null,plan:PhaserPlan|null=null,buffers:Float64Array[]=[],delayPos=0,modulationPos=0;
  const {inGain,outGain,decay}=step;
  for await(const frame of frames){
    signal?.throwIfAborted();
    if(!Number.isSafeInteger(frame.samples)||frame.samples<1||!Number.isSafeInteger(frame.channels)||frame.channels<1)fail('Invalid aphaser input frame');
    const target=negotiated(frame.sampleFormat as AudioSampleFormat);
    if(!nativeFormats.includes(target))fail(`aphaser cannot work in ${target}`);
    if(!format){
      plan=phaserPlan(step,frame.sampleRate);checkVectorConversion(step,target,frame.channels);
      if(stateBytes(plan,frame.channels)>BigInt(maxFrameBytes))fail('aphaser state exceeds allocation limit');
      buffers=Array.from({length:frame.channels},()=>new Float64Array(plan!.delayLength));
      format={sampleRate:frame.sampleRate,channels:frame.channels,channelLayout:frame.channelLayout,sampleFormat:target};
    }else if(frame.sampleRate!==format.sampleRate||frame.channels!==format.channels||frame.channelLayout!==format.channelLayout||target!==format.sampleFormat)fail('aphaser requires a stable input format');
    const output=convertAudioFrame(frame,target,{maxFrameBytes,...(signal?{signal}:{})}),channels=frame.channels,kind=packed(target) as Kind,planar=target.endsWith('p'),width=kind==='dbl'?8:kind==='s16'?2:4;
    const views=output.planes.map(plane=>new DataView(plane.buffer,plane.byteOffset,plane.byteLength));
    const read=kind==='dbl'?(view:DataView,at:number)=>view.getFloat64(at,true):kind==='flt'?(view:DataView,at:number)=>view.getFloat32(at,true):kind==='s32'?(view:DataView,at:number)=>view.getInt32(at,true):(view:DataView,at:number)=>view.getInt16(at,true);
    // *dst = v * out_gain in the sample type: double as is, (float) rounding, and fcvtzs to a saturated int32 (s16 keeps the low 16 bits).
    const write=kind==='dbl'?(view:DataView,at:number,value:number)=>view.setFloat64(at,value,true):kind==='flt'?(view:DataView,at:number,value:number)=>view.setFloat32(at,value,true):kind==='s32'?(view:DataView,at:number,value:number)=>view.setInt32(at,int32(value),true):(view:DataView,at:number,value:number)=>view.setInt16(at,int32(value),true);
    const {delayLength,modulation}=plan!,modulationLength=modulation.length;
    for(let n=0;n<frame.samples;n++){
      // PHASER / PHASER_PLANAR: v = fma(src, in_gain, buffer[(delay_pos + modulation[modulation_pos]) mod len] * decay); delay_pos advances; buffer[delay_pos] = v.
      let read_at=delayPos+modulation[modulationPos]!;if(read_at>=delayLength)read_at-=delayLength;
      if(++delayPos>=delayLength)delayPos-=delayLength;
      if(++modulationPos>=modulationLength)modulationPos-=modulationLength;
      for(let c=0;c<channels;c++){
        const view=views[planar?c:0]!,at=(planar?n:n*channels+c)*width,buffer=buffers[c]!;
        const v=fusedMultiplyAddDouble(read(view,at),inGain,buffer[read_at]!*decay);
        buffer[delayPos]=v;write(view,at,v*outGain);
      }
    }
    yield output;
  }
}
/** Phaser (libavfilter/af_aphaser.c): a modulated feedback delay of up to 5 ms in every native sample format, frame for frame. */
export const aphaser=defineAudioFilter<AudioPhaserStep>({
  name:'aphaser',
  examples:['aphaser','aphaser=type=s:speed=2','aphaser=0.6:0.66:3:0.6:0.5:t','aphaser=in_gain=0.5:out_gain=0.8:delay=1.5:decay=0.2:speed=1.3:type=sinusoidal'],
  parse:parseAudioPhaser,
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>nativeFormats,
  constraint:step=>format=>{phaserPlan(step,format.sampleRate);},
  stream:(step,frames,options,_configured,negotiated)=>phaser(step,frames,options,negotiated),
  // One output frame, delay_buffer_length doubles per channel and the int32 modulation table.
  reserve(step,{sampleRate,channels,workingFormat}){
    const plan=phaserPlan(step,sampleRate);if(workingFormat)checkVectorConversion(step,workingFormat,channels);
    return {frames:1,buffers:[],stateBytes:stateBytes(plan,channels)};
  }
});
