// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table and frame selection adapted from pinned FFmpeg libavfilter/trim.c (trim_options, COMMON_OPTS,
// config_input, trim_filter_frame). See ../../NOTICE and ../../NOTICE-TRIM.
import {scanTrimOptions,trimOptionValue,trimShorthand} from '../trim-options.js';
import type {TrimOptionSpec} from '../trim-options.js';
import {configureVideoTrim,createVideoTrimSelector} from '../frame-trim.js';
import type {VideoTrimOptions} from '../frame-trim.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
export type TrimStep={readonly name:'trim';readonly selection:VideoTrimOptions};
type Field=keyof VideoTrimOptions;
/** trim_options: COMMON_OPTS then start_frame/end_frame, in AVOption order. Aliases share a field, so the shorthand
 * order is start, end, start_pts, end_pts, duration, start_frame, end_frame. */
const options:readonly TrimOptionSpec<Field>[]=[
 ['start','start','duration'],['starti','start','duration'],['end','end','duration'],['endi','end','duration'],
 ['start_pts','startPts','integer'],['end_pts','endPts','integer'],['duration','duration','duration'],['durationi','duration','duration'],
 ['start_frame','startFrame','integer'],['end_frame','endFrame','integer']
];
const shorthand=trimShorthand(options),minimum:Partial<Record<Field,bigint>>={duration:0n,startFrame:-1n,endFrame:0n};
/** AVFilterContext options every filter accepts; their timeline and threading effects are not implemented for trim. */
const generic=['enable','threads','thread_type','extra_hw_frames'];
// Native statuses: EINVAL 234, ERANGE 222, AVERROR_OPTION_NOT_FOUND 8. Refusals keep atrim's wording and exit code 1.
const native=(message:string,exitCode:number)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
const applying=(name:string,reason:string)=>`Error applying option '${name}' to filter 'trim': ${reason}`;
const failures={
 noName:(rest:string)=>native(`No option name near '${rest}'`,234),
 duration:(name:string)=>native(applying(name,'Invalid argument'),234),
 emptyInteger:(name:string)=>native(applying(name,'Invalid argument'),234),
 nonLiteral:(name:string)=>refusal(`Only integer trim ${name} values are implemented`),
 inexact:(name:string)=>refusal(`trim ${name} beyond 2^53 is not implemented`),
 range:(name:string)=>native(applying(name,'Result too large'),222)
};
/** ff_filter_opt_parse syntax first (syntax errors win), then each option in order, later values overriding earlier ones. */
export function parseVideoTrimOptions(args:string|null):VideoTrimOptions {
 const selection:Partial<Record<Field,bigint>>={};
 if(args===null)return Object.freeze(selection);
 // The graph parser has already removed one quoting level; a second level would need av_get_token again.
 if(/['\\]/.test(args))throw refusal('Quoted or escaped trim options are not implemented');
 for(const {name,value}of scanTrimOptions(args,shorthand,failures)){
  const option=options.find(([candidate])=>candidate===name);
  if(!option){if(generic.includes(name))throw refusal(`trim generic option ${name} is not implemented`);throw native(applying(name,'Option not found'),8);}
  selection[option[1]]=trimOptionValue(name,option[2],value,minimum[option[1]],failures);
 }
 return Object.freeze(selection);
}
export const trimOperator=defineVideoOperator<never,TrimStep>({name:'trim',role:'select',paths:['actor','timed'],
 examples:['trim=start_frame=1','trim=end_frame=1','trim=start_pts=1:end_pts=2'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:Object.freeze({name:'trim',selection:parseVideoTrimOptions(token.options)})}),
 // config_input runs per instance with the negotiated link time base; the selector holds only counters.
 selector:(step,timeBase)=>createVideoTrimSelector(configureVideoTrim(step.selection,timeBase)),
 stateful:()=>true});
