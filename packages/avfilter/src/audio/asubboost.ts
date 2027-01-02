// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/af_asubboost.c (part of FFmpeg, no individual copyright line).
// See ../../NOTICE-ASUBBOOST and docs/contributing/simple-audio-effects.md.
import {ChannelLayoutUnsupportedError,defaultChannelLayout,describedChannelLayoutMask,parseChannelLayout} from '@edge-ffmpeg/avutil';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {darwinSinCos,fma} from './darwin-libm.js';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import type {AudioFilterProcessOptions} from './descriptor.js';
import {checkEffectFrame,checkEffectRate,doublePlanes,parseEffectOptions,pinnedFrame} from './simple-effects.js';
import type {EffectFormat,EffectOption} from './simple-effects.js';
/** asubboost AVOptions (af_asubboost.c). `channels` is the set of channel ids filtered (null: "all"), from a channel layout string. */
export interface AudioSubBoostStep {
  readonly name:'asubboost';readonly dry:number;readonly wet:number;readonly boost:number;readonly decay:number;readonly feedback:number;
  readonly cutoff:number;readonly slope:number;readonly delay:number;readonly channels:readonly number[]|null;readonly channelsText:string;
}
const options:readonly EffectOption[]=[
  {name:'dry',kind:'double',min:0,max:1,defaultValue:1},{name:'wet',kind:'double',min:0,max:1,defaultValue:1},{name:'boost',kind:'double',min:1,max:12,defaultValue:2},
  {name:'decay',kind:'double',min:0,max:1,defaultValue:0},{name:'feedback',kind:'double',min:0,max:1,defaultValue:0.9},{name:'cutoff',kind:'double',min:50,max:900,defaultValue:100},
  {name:'slope',kind:'double',min:0.0001,max:1,defaultValue:0.5},{name:'delay',kind:'double',min:1,max:100,defaultValue:20},{name:'channels',kind:'string',defaultValue:'all'}];
/** filter_frame calls av_channel_layout_from_string(&s->ch_layout, channels) and ignores its result; only strings it parses into a native or
 * custom order are implemented (their channel ids decide which input channels bypass). An unparsable or unspecified-order string, which
 * native silently turns into "bypass every channel", is refused. */
function channelSet(text:string):readonly number[]|null{
  if(text==='all')return null;
  let parsed;
  try{parsed=parseChannelLayout(text);}catch(error){if(error instanceof ChannelLayoutUnsupportedError)throw new AudioFilterError(`asubboost channels '${text}' is not implemented`);throw error;}
  if(parsed===null||parsed.order==='unspec')throw new AudioFilterError(`asubboost channels '${text}' (which native ignores, bypassing every channel) is not implemented`);
  if(parsed.order==='custom')return Object.freeze([...parsed.ids]);
  const ids:number[]=[];for(let id=0;id<64;id++)if(parsed.mask>>BigInt(id)&1n)ids.push(id);
  return Object.freeze(ids);
}
export function parseSubBoost(text:string):AudioSubBoostStep{
  const v=parseEffectOptions('asubboost',text,options,true),n=(key:string)=>v[key] as number,channelsText=v.channels as string;
  return Object.freeze({name:'asubboost',dry:n('dry'),wet:n('wet'),boost:n('boost'),decay:n('decay'),feedback:n('feedback'),cutoff:n('cutoff'),slope:n('slope'),delay:n('delay'),
    channels:channelSet(channelsText),channelsText});
}
/** The input channel ids, in index order: the stream's layout name ('unspecified' being the guessed default layout for 3+ channels). */
function inputChannelIds(format:{readonly channels:number;readonly channelLayout:string}):readonly number[]|null{
  const mask=format.channelLayout==='unspecified'?defaultChannelLayout(format.channels)?.mask??null:describedChannelLayoutMask(format.channelLayout);
  if(mask===null)return null;
  const ids:number[]=[];for(let id=0;id<64;id++)if(mask>>BigInt(id)&1n)ids.push(id);
  return ids.length===format.channels?ids:null;
}
/** An unspecified-order input layout: the 'N channels' name, or 'unspecified' where no default layout is guessed (9, 11, 13, ... channels). */
function unspecifiedOrder(format:{readonly channels:number;readonly channelLayout:string}):boolean{
  return format.channelLayout===`${format.channels} channels`||format.channelLayout==='unspecified'&&defaultChannelLayout(format.channels)===null;
}
/** Which channels bypass the filter (av_channel_layout_index_from_channel(&s->ch_layout, channel) < 0). On an unspecified-order input
 * av_channel_layout_channel_from_index returns AV_CHAN_NONE for every index, so every channel bypasses whatever `channels` says (including
 * "all", whose s->ch_layout is the copied unspecified input layout). */
export function subBoostBypass(step:AudioSubBoostStep,format:{readonly channels:number;readonly channelLayout:string}):readonly boolean[]{
  if(unspecifiedOrder(format))return Array.from({length:format.channels},()=>true);
  if(step.channels===null)return Array.from({length:format.channels},()=>false);
  const ids=inputChannelIds(format);
  if(ids===null)throw new AudioFilterError(`asubboost channels '${step.channelsText}' on a ${format.channelLayout} input is not implemented`);
  return ids.map(id=>!step.channels!.includes(id));
}
/** get_coeffs() and config_input()'s buffers as af_asubboost.o computes them. */
export interface SubBoostPlan {readonly b0:number;readonly b1:number;readonly b2:number;readonly a1:number;readonly a2:number;readonly bufferSamples:number;readonly bufferLength:number}
const TWO_PI=6.283185307179586;
/** w0 = 2pi * cutoff / rate, sin/cos from one __sincos_stret call, alpha = sin * 0.5 * sqrt(fmadd(1/slope - 1, 2, 2)), the low-pass terms divided by a0;
 * buffer_samples = (int)(delay * rate / 1000) and the rate / 10 sample delay buffer. */
export function subBoostPlan(step:AudioSubBoostStep,sampleRate:number):SubBoostPlan{
  checkEffectRate('asubboost',sampleRate);
  const w0=(step.cutoff*TWO_PI)/sampleRate,[sine,cosine]=darwinSinCos(w0),alpha=(sine*0.5)*Math.sqrt(fma(1/step.slope+-1,2,2));
  const a0=alpha+1,a1=cosine*-2,a2=1-alpha,b1=1-cosine,b0=b1*0.5;
  const bufferLength=Math.trunc(sampleRate/10);
  if(bufferLength<1)throw new AudioFilterError(`asubboost at ${sampleRate} Hz allocates an empty delay buffer, which native writes out of bounds`);
  return Object.freeze({b0:b0/a0,b1:b1/a0,b2:b0/a0,a1:a1/a0,a2:a2/a0,bufferSamples:Math.trunc((step.delay*sampleRate)/1000),bufferLength});
}
async function* subBoost(step:AudioSubBoostStep,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData>{
  const {dry,wet,feedback,decay,boost:maxBoost}=step,A=0.00001,B=1-A;
  let format:EffectFormat|null=null,plan:SubBoostPlan|null=null,buffers:Float64Array[]=[],w:Float64Array[]=[],positions=new Int32Array(0),bypass:readonly boolean[]=[];
  for await(const frame of frames){
    options.signal?.throwIfAborted();
    if(!format){
      format=checkEffectFrame('asubboost',frame,null);plan=subBoostPlan(step,frame.sampleRate);bypass=subBoostBypass(step,format);
      if(BigInt(plan.bufferLength)*8n*BigInt(frame.channels)>BigInt(options.maxFrameBytes))throw new AudioFilterError('asubboost delay buffer exceeds allocation limit');
      // ff_get_audio_buffer's pool allocates zeroed planes; write_pos is av_calloc'd.
      buffers=Array.from({length:frame.channels},()=>new Float64Array(plan!.bufferLength));w=Array.from({length:frame.channels},()=>new Float64Array(3));positions=new Int32Array(frame.channels);
    }else checkEffectFrame('asubboost',frame,format);
    const output=pinnedFrame('asubboost',frame,'dblp',options,negotiated),planes=doublePlanes(output),{b0,b1,b2,bufferSamples}=plan!,a1=-plan!.a1,a2=-plan!.a2;
    for(let ch=0;ch<frame.channels;ch++){
      if(bypass[ch])continue;
      const samples=planes[ch]!,buffer=buffers[ch]!,state=w[ch]!;let position=positions[ch]!;
      for(let n=0;n<frame.samples;n++){
        if((n&4095)===0)options.signal?.throwIfAborted();
        const src=samples[n]!,out=fma(src,b0,state[0]!);
        state[0]=fma(a1,out,fma(b1,src,state[1]!));
        state[1]=fma(b2,src,out*a2);
        const held=fma(buffer[position]!,decay,feedback*out);buffer[position]=held;
        // av_clipd(x, 0, max) is FFMIN(FFMAX(x, 0), max): fmaxnm then a compare, so NaN clips to 0.
        let gain=(1-Math.abs(dry*src))/Math.abs(held);gain=gain>0?gain:0;gain=gain>maxBoost?maxBoost:gain;
        let smooth=gain>state[2]!?fma(state[2]!,B,gain*A):fma(state[2]!,A,gain*B);smooth=smooth>0?smooth:0;smooth=smooth>maxBoost?maxBoost:smooth;state[2]=smooth;
        samples[n]=wet*fma(src,dry,held*smooth);
        if(++position>=bufferSamples)position=0;
      }
      positions[ch]=position;
    }
    yield output;
  }
}
/** Subwoofer boost (libavfilter/af_asubboost.c) in pinned dblp, any layout; timeline enable and runtime commands are refused. */
export const asubboost=defineAudioFilter<AudioSubBoostStep>({
  name:'asubboost',
  examples:['asubboost','asubboost=dry=0.7:wet=0.9:boost=6:decay=0.4:feedback=0.5:cutoff=300:slope=0.2:delay=60','asubboost=1:1:2:0:0.9:100:0.5:20:FL+LFE'],
  parse:parseSubBoost,
  // Cross-frame biquad, smoothing and delay-buffer state: output time selection follows the filter.
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>['dblp'],
  constraint:step=>format=>{subBoostPlan(step,format.sampleRate);subBoostBypass(step,format);},
  stream:(step,frames,options,_configured,negotiated)=>subBoost(step,frames,options,negotiated),
  // One output frame plus, per channel, the rate / 10 delay buffer, three biquad/smoothing doubles and write_pos.
  reserve:(step,{sampleRate,channels})=>({frames:1,buffers:[],stateBytes:BigInt(channels)*(BigInt(subBoostPlan(step,sampleRate).bufferLength)*8n+28n)})
});
