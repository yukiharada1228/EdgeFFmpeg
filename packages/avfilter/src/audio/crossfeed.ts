// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/af_crossfeed.c (part of FFmpeg, no individual copyright line).
// See ../../NOTICE-CROSSFEED and docs/contributing/simple-audio-effects.md.
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {darwinExp2,darwinSinCos,fma} from './darwin-libm.js';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import type {AudioFilterProcessOptions} from './descriptor.js';
import {checkEffectFrame,checkEffectRate,doublePlanes,parseEffectOptions,pinnedFrame} from './simple-effects.js';
import type {EffectFormat,EffectOption} from './simple-effects.js';
/** crossfeed AVOptions (af_crossfeed.c). block_size 0 is the only implemented value: its reverse-filtering block path is refused. */
export interface AudioCrossfeedStep {readonly name:'crossfeed';readonly strength:number;readonly range:number;readonly slope:number;readonly levelIn:number;readonly levelOut:number}
const options:readonly EffectOption[]=[
  {name:'strength',kind:'double',min:0,max:1,defaultValue:0.2},{name:'range',kind:'double',min:0,max:1,defaultValue:0.5},
  {name:'slope',kind:'double',min:0.01,max:1,defaultValue:0.5},{name:'level_in',kind:'double',min:0,max:1,defaultValue:0.9},
  {name:'level_out',kind:'double',min:0,max:1,defaultValue:1},{name:'block_size',kind:'int',min:0,max:32768,defaultValue:0}];
export function parseCrossfeed(text:string):AudioCrossfeedStep{
  const v=parseEffectOptions('crossfeed',text,options,true) as Readonly<Record<string,number>>;
  if(v.block_size!==0)throw new AudioFilterError(`crossfeed block_size ${v.block_size} (the reversed block filter with its one-block delay) is not implemented`);
  return Object.freeze({name:'crossfeed',strength:v.strength!,range:v.range!,slope:v.slope!,levelIn:v.level_in!,levelOut:v.level_out!});
}
/** Normalized shelf coefficients [b0, b1, b2, a1, a2] (before the filter's negation of a1/a2). */
export type CrossfeedCoefficients=readonly [number,number,number,number,number];
const LOG2_10=3.321928094887362,TWO_PI=6.283185307179586;
/**
 * config_input as af_crossfeed.o computes it: A = exp2((strength * -30 / 40) * M_LOG2_10) (ff_exp10), w0 = (1 - range) * 2pi * 2100 / rate,
 * sin/cos from one __sincos_stret call, and the shelf terms with the multiply-adds the object code fuses, then divided by a0.
 */
export function crossfeedCoefficients(step:AudioCrossfeedStep,sampleRate:number):CrossfeedCoefficients{
  checkEffectRate('crossfeed',sampleRate);
  const A=darwinExp2(((step.strength*-30)/40)*LOG2_10),w0=(((1-step.range)*TWO_PI)*2100)/sampleRate,[sine,cosine]=darwinSinCos(w0);
  const alpha=(sine*0.5)*Math.sqrt(fma(A+1/A,1/step.slope+-1,2));
  const plus=A+1,minus=A+-1,twoRootAlpha=Math.sqrt(A)+Math.sqrt(A);
  const upper=fma(minus,cosine,plus),lower=fma(-minus,cosine,plus);
  const a0=fma(twoRootAlpha,alpha,upper),a1=fma(plus,cosine,minus)*-2,a2=fma(-twoRootAlpha,alpha,upper);
  const b0=A*fma(twoRootAlpha,alpha,lower),b1=(A+A)*fma(-plus,cosine,minus),b2=A*fma(-twoRootAlpha,alpha,lower);
  return [b0/a0,b1/a0,b2/a0,a1/a0,a2/a0];
}
async function* crossfeedStream(step:AudioCrossfeedStep,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData>{
  const {levelIn,levelOut}=step;
  let format:EffectFormat|null=null,b0=0,b1=0,b2=0,a1=0,a2=0,w1=0,w2=0;
  for await(const frame of frames){
    options.signal?.throwIfAborted();
    if(!format){
      format=checkEffectFrame('crossfeed',frame,null);
      // filter_frame negates a1 and a2 once: w1 = b1*side + w2 + a1*oside with a1 = -s->a1.
      const coefficients=crossfeedCoefficients(step,frame.sampleRate);
      [b0,b1,b2]=coefficients;a1=-coefficients[3];a2=-coefficients[4];
    }else checkEffectFrame('crossfeed',frame,format);
    if(frame.channels!==2||frame.channelLayout!=='stereo')throw new AudioFilterError('crossfeed requires a stereo layout');
    const output=pinnedFrame('crossfeed',frame,'dbl',options,negotiated),data=doublePlanes(output)[0]!;
    for(let n=0;n<frame.samples;n++){
      if((n&4095)===0)options.signal?.throwIfAborted();
      const left=data[2*n]!,right=data[2*n+1]!,mid=(left+right)*levelIn*0.5,side=(left-right)*levelIn*0.5,oside=fma(side,b0,w1);
      w1=fma(a1,oside,fma(b1,side,w2));
      w2=fma(b2,side,oside*a2);
      data[2*n]=levelOut*(mid+oside);data[2*n+1]=levelOut*(mid-oside);
    }
    yield output;
  }
}
/** Headphone crossfeed (libavfilter/af_crossfeed.c) in pinned packed dbl on stereo only, block_size 0; timeline enable and runtime commands are refused. */
export const crossfeed=defineAudioFilter<AudioCrossfeedStep>({
  name:'crossfeed',
  examples:['crossfeed','crossfeed=strength=0.7:range=0.2:slope=0.3:level_in=0.5:level_out=0.8','crossfeed=1:1:0.01:1:1:0'],
  parse:parseCrossfeed,
  // Cross-frame biquad state: output time selection follows the filter.
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>['dbl'],
  // query_formats allows only AV_CHANNEL_LAYOUT_STEREO: native remixes anything else implicitly, which is not implemented.
  constraint:step=>format=>{
    if(format.channels!==2||format.channelLayout!=='stereo')throw new AudioFilterError('crossfeed requires a stereo layout');
    crossfeedCoefficients(step,format.sampleRate);
  },
  stream:(step,frames,options,_configured,negotiated)=>crossfeedStream(step,frames,options,negotiated),
  // One output frame plus w1 and w2.
  reserve:()=>({frames:1,buffers:[],stateBytes:16n})
});
