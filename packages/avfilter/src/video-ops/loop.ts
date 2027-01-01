// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table and configuration adapted from pinned FFmpeg libavfilter/f_loop.c (loop_options, init) and the
// AV_OPT_TYPE_INT, INT64 and DURATION rules of libavutil/opt.c. See ../../NOTICE and ../../NOTICE-LOOP.
import {parseLoopOptions} from '../loop-options.js';
import {createLoopConverter,loopUnbounded} from '../video-loop.js';
import type {LoopSettings} from '../video-loop.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
export type LoopStep={readonly name:'loop';readonly settings:LoopSettings};
// Native statuses: EINVAL 234, ERANGE 222, AVERROR_OPTION_NOT_FOUND 8, AVERROR_PATCHWELCOME 176 for enable=. Refusals exit 1.
const native=(message:string,exitCode:number)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
const applying=(name:string,reason:string)=>`Error applying option '${name}' to filter 'loop': ${reason}`;
export function parseVideoLoopOptions(args:string|null):LoopSettings{
 return parseLoopOptions('loop',args,{
  noName:rest=>native(`No option name near '${rest}'`,234),notFound:name=>native(applying(name,'Option not found'),8),
  invalid:name=>native(applying(name,'Invalid argument'),234),range:name=>native(applying(name,'Result too large'),222),
  refusal,timeline:()=>native("Timeline ('enable' option) not supported with filter 'loop'",176)
 });
}
const valid=(q:{readonly num:bigint;readonly den:bigint})=>q.num>0n&&q.den>0n;
/** The output link keeps the input clock (default config_props). */
export function loopClock(input:VideoRateClock):VideoRateClock{
 if(!valid(input.timeBase))throw refusal('loop on a link with an invalid time base is not implemented');
 return Object.freeze({timeBase:Object.freeze({...input.timeBase}),frameRate:Object.freeze({...input.frameRate})});
}
/**
 * Actor and timed paths of single-input chains only. Up to size frames are held against the state budget; loop=-1 with
 * a nonzero size may never end, so command planners require an output -frames:v, -t or -to bound. Every pixel format passes.
 */
export const loopOperator=defineVideoOperator<never,LoopStep>({name:'loop',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['loop=loop=1:size=1','loop=2:1:0','loop'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:Object.freeze({name:'loop' as const,settings:parseVideoLoopOptions(token.options)})}),
 rateClock:(_step,input)=>loopClock(input),
 rateConverter<F>(step:LoopStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
  const outputClock=loopClock(input);
  return Object.assign(createLoopConverter<F>(step.settings,outputClock,options),{outputClock});
 },
 unbounded:step=>loopUnbounded(step.settings),
 unboundedOption:'loop=-1',
 stateful:()=>true});
