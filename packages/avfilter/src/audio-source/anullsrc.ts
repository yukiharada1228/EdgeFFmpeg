// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/asrc_anullsrc.c (Copyright 2010 S.N. Hemanth Meenakshisundaram, Copyright 2010 Stefano Sabatini).
// See ../../NOTICE-AUDIO-SOURCES and docs/contributing/audio-sources.md.
import {AV_ROUND_NEAR_INF,rescaleRounding} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {AUDIO_SOURCE_INT64_MAX,audioSourceChannelMask,parseAudioSourceOptions} from './options.js';
import type {AudioSourceOption} from './options.js';
import type {AudioSourceDefinition,AudioSourceFrameSize,AudioSourceInstance} from './source.js';

const INT_MAX=2147483647;
/** anullsrc_options in AVOption order. */
export const anullsrcOptions:readonly AudioSourceOption[]=Object.freeze([
 {name:'channel_layout',field:'channelLayout',type:{kind:'chlayout',defaultValue:'stereo'}},
 {name:'cl',field:'channelLayout',type:{kind:'chlayout',defaultValue:'stereo'}},
 {name:'sample_rate',field:'sampleRate',type:{kind:'int',min:1,max:INT_MAX,defaultValue:44100}},
 {name:'r',field:'sampleRate',type:{kind:'int',min:1,max:INT_MAX,defaultValue:44100}},
 {name:'nb_samples',field:'nbSamples',type:{kind:'int',min:1,max:65535,defaultValue:1024}},
 {name:'n',field:'nbSamples',type:{kind:'int',min:1,max:65535,defaultValue:1024}},
 {name:'duration',field:'duration',type:{kind:'duration',min:-1n,max:AUDIO_SOURCE_INT64_MAX,defaultValue:-1n}},
 {name:'d',field:'duration',type:{kind:'duration',min:-1n,max:AUDIO_SOURCE_INT64_MAX,defaultValue:-1n}}
] as const);
export interface AnullsrcStep {readonly channelLayout:string;readonly sampleRate:number;readonly nbSamples:number;readonly duration:bigint}
const popcount=(mask:bigint)=>mask.toString(2).replaceAll('0','').length;
export function parseAnullsrc(args:string|null,numericProfile:ExpressionNumericProfile):AudioSourceDefinition {
 const values=parseAudioSourceOptions('anullsrc',anullsrcOptions,args,numericProfile);
 const step:AnullsrcStep=Object.freeze({channelLayout:values.channelLayout as string,sampleRate:values.sampleRate as number,nbSamples:values.nbSamples as number,duration:values.duration as bigint});
 const mask=audioSourceChannelMask(step.channelLayout);
 // config_props rescales a non-negative duration; activate treats a negative one (the -1 default, or av_rescale's INT64_MIN overflow) as endless.
 const duration=step.duration>=0n?rescaleRounding(step.duration,BigInt(step.sampleRate),1000000n,AV_ROUND_NEAR_INF):step.duration;
 return Object.freeze({
  name:'anullsrc' as const,sampleRate:step.sampleRate,channels:popcount(mask),channelMask:mask,sampleFormat:null,durationSamples:duration>=0n?duration:null,step,
  create:():AudioSourceInstance=>{
   let pts=0n;
   return {
    next():AudioSourceFrameSize|null {
     if(duration>=0n&&pts>=duration)return null;
     const remaining=duration>=0n?duration-pts:null,samples=remaining!==null&&remaining<BigInt(step.nbSamples)?Number(remaining):step.nbSamples;
     const frame={samples,pts};pts+=BigInt(samples);
     return frame;
    },
    render():void {}
   };
  }
 });
}
