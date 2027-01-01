// SPDX-License-Identifier: LGPL-2.1-or-later
// Option handling and configuration adapted from pinned FFmpeg libavfilter/f_reverse.c (ff_vf_reverse: no private options,
// no timeline) and libavfilter/avfilter.c ff_filter_opt_parse. See ../../NOTICE and ../../NOTICE-REVERSE.
import {scanTrimOptions} from '../trim-options.js';
import {createReverseConverter} from '../video-reverse.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
export type ReverseStep={readonly name:'reverse'};
const generic=['threads','thread_type','extra_hw_frames'];
// Native statuses: EINVAL 234, AVERROR_OPTION_NOT_FOUND 8, AVERROR_PATCHWELCOME 176 for enable=. Refusals exit 1.
const native=(message:string,exitCode:number)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
/** ff_filter_opt_parse with no AVClass: every value needs a key, and only the AVFilterContext options exist. */
export function parseReverseOptions(args:string|null):ReverseStep{
 let timeline=false;
 if(args!==null){
  if(/['\\]/.test(args))throw refusal('Quoted or escaped reverse options are not implemented');
  for(const {name}of scanTrimOptions(args,[],{noName:rest=>native(`No option name near '${rest}'`,234)})){
   if(name.startsWith('/')&&[...generic,'enable'].includes(name.slice(1)))throw refusal(`reverse option ${name} (loading the value from a file) is not implemented`);
   if(name==='enable'){timeline=true;continue;}
   if(generic.includes(name))throw refusal(`reverse generic option ${name} is not implemented`);
   throw native(`Error applying option '${name}' to filter 'reverse': Option not found`,8);
  }
 }
 if(timeline)throw native("Timeline ('enable' option) not supported with filter 'reverse'",176);
 return Object.freeze({name:'reverse' as const});
}
const valid=(q:{readonly num:bigint;readonly den:bigint})=>q.num>0n&&q.den>0n;
/** The output link keeps the input clock (no config_props). */
export function reverseClock(input:VideoRateClock):VideoRateClock{
 if(!valid(input.timeBase))throw refusal('reverse on a link with an invalid time base is not implemented');
 return Object.freeze({timeBase:Object.freeze({...input.timeBase}),frameRate:Object.freeze({...input.frameRate})});
}
/**
 * Actor and timed paths of single-input chains only. Every frame is held until the input ends, against the state budget
 * (command planners also refuse, before output, inputs whose decoded frames cannot fit it). Every pixel format passes.
 */
export const reverseOperator=defineVideoOperator<never,ReverseStep>({name:'reverse',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['reverse','reverse='],
 parseTimed:token=>({inputs:1,outputs:1,configuration:parseReverseOptions(token.options)}),
 rateClock:(_step,input)=>reverseClock(input),
 rateConverter<F>(_step:ReverseStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
  const outputClock=reverseClock(input);
  return Object.assign(createReverseConverter<F>(options),{outputClock});
 },
 buffersInput:()=>true,
 stateful:()=>true});
