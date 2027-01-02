// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table and frame selection adapted from pinned FFmpeg libavfilter/f_select.c (select_options, init,
// config_input, select_frame, activate) and the ff_filter_opt_parse/av_opt_get_key_value rules of
// libavfilter/avfilter.c and libavutil/opt.c. See ../../NOTICE and ../../NOTICE-SELECT.
import {compileExpression} from '@edge-ffmpeg/avutil';
import {filterToken} from '../video-syntax.js';
import {createVideoSelectSelector,selectVariables} from '../frame-select.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
import {requireFieldFlags} from './field-flags.js';
export type SelectStep={readonly name:'select';readonly expression:string};
export interface VideoSelectOptions {readonly expression:string;readonly outputs:number}
type Field='expression'|'outputs';
/** select_options in AVOption order; aliases share a field, so the shorthand order is expr, outputs. */
const options:readonly (readonly [string,Field])[]=[['expr','expression'],['e','expression'],['outputs','outputs'],['n','outputs']];
const shorthand=['expr','outputs'];
/** AVFilterContext options every filter accepts; select has no timeline and its threading is not implemented. */
const generic=['enable','threads','thread_type','extra_hw_frames'];
// Native statuses: EINVAL 234, ERANGE 222, AVERROR_OPTION_NOT_FOUND 8. Refusals exit 1.
const native=(message:string,exitCode:number)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
const applying=(name:string,reason:string)=>`Error applying option '${name}' to filter 'select': ${reason}`;
const WHITESPACE=' \n\t\r',keyChar=(c:string|undefined)=>c!==undefined&&/^[A-Za-z0-9\-_/.]$/.test(c);
/**
 * Syntax pass of ff_filter_opt_parse: positional values follow the shorthand order until the first key. get_key skips
 * whitespace around the key; the value is av_get_token up to ':', which removes the second quoting level (so
 * `not(mod(n\,10))` reaches the expression as `not(mod(n,10))`) and trims unprotected whitespace.
 */
function scan(args:string):{readonly name:string;readonly value:string}[]{
 const pairs:{name:string;value:string}[]=[];let at=0,index=0,positional=true;
 while(at<args.length){
  const implicit=positional?shorthand[index++]:undefined;
  let cursor=at;while(cursor<args.length&&WHITESPACE.includes(args[cursor]!))cursor++;
  const keyStart=cursor;while(keyChar(args[cursor]))cursor++;
  const keyEnd=cursor;while(cursor<args.length&&WHITESPACE.includes(args[cursor]!))cursor++;
  let name:string,valueStart:number;
  if(args[cursor]==='='){positional=false;name=args.slice(keyStart,keyEnd);valueStart=cursor+1;}
  else{if(implicit===undefined)throw native(`No option name near '${args.slice(at)}'`,234);name=implicit;valueStart=at;}
  const token=filterToken(args,valueStart,':');
  pairs.push({name,value:token.value});
  at=token.next<args.length?token.next+1:args.length;
 }
 return pairs;
}
/** AV_OPT_TYPE_INT [1, INT_MAX]: decimal literals are range checked as doubles, then rounded with llrint. */
function outputsValue(name:string,text:string):number{
 if(text==='')throw native(applying(name,'Invalid argument'),234);
 if(/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text)){
  const value=Number(text);
  if(!(value>=1&&value<=2147483647))throw native(applying(name,'Result too large'),222);
  // llrint rounds half to even.
  const floor=Math.floor(value),diff=value-floor;return diff>0.5||diff===0.5&&floor%2===1?floor+1:floor;
 }
 // set_string_number adds the constants none (0) and all (~0, -1): both evaluate outside [1, INT_MAX].
 if(text==='none'||text==='all')throw native(applying(name,'Result too large'),222);
 // A bare name that is neither an option constant (default, max, min) nor an eval constant fails av_expr_parse.
 if(/^[A-Za-z_]\w*$/.test(text)&&!['default','max','min','E','PI','PHI','QP2LAMBDA'].includes(text)&&!/^(inf|infinity|nan)$/i.test(text))throw native(applying(name,'Invalid argument'),234);
 throw refusal(`Only numeric select ${name} values are implemented`);
}
/** libavutil/eval.c parse_primary function names. */
const nativeFunctions=new Set(['sinh','cosh','tanh','sin','cos','tan','atan','asin','acos','exp','log','abs','time','realtime','squish','gauss','mod','max','min','eq','gte','gt','lte','lt','ld','isnan','isinf','st','while','taylor','root','floor','ceil','trunc','round','sqrt','not','pow','print','random','randomi','hypot','gcd','if','ifnot','bitand','bitor','between','clip','atan2','lerp','sgn']);
/** av_expr_parse with var_names; parse failures are Native's EINVAL, evaluator limits are refusals. */
function checkExpression(text:string):void{
 const compile=(constants:readonly string[])=>{try{compileExpression(text,{numericProfile:'linux-x64',constants});return null;}catch(error){return error instanceof Error?error.message:'';}};
 const failure=compile(selectVariables);
 if(failure!==null){
  if(failure==='Expression length or NUL'&&text!=='')throw refusal('select expressions longer than 256 characters are not implemented');
  if(/limit|bound|budget/.test(failure))throw refusal('select expression exceeds the implemented evaluator limits');
  if(failure==='Unsupported expression token or function'&&[...text.matchAll(/([A-Za-z_]\w*)\s*\(/g)].some(match=>nativeFunctions.has(match[1]!)))throw refusal(`select expression '${text}' uses a function that is not implemented`);
  throw native(`Error while parsing expression '${text}'`,234);
 }
 // init sets do_scene_detect from strstr(expr, "scene"): it changes query_formats and needs the SAD scene score.
 if(text.includes('scene'))throw refusal('select scene detection is not implemented');
 if(compile(selectVariables.filter(name=>name!=='concatdec_select'))!==null)throw refusal('select concatdec_select is not implemented');
}
/** ff_filter_opt_parse syntax first (syntax errors win), then each option in order, later values overriding earlier ones, then init. */
export function parseVideoSelectOptions(args:string|null):VideoSelectOptions{
 let expression='1',outputs=1;
 if(args!==null)for(const {name,value}of scan(args)){
  const option=options.find(([candidate])=>candidate===name);
  // fftools filter_opt_apply: when the option is not found and the key starts with '/', a known option name after the
  // '/' loads its value from the named file. Reading option files is not implemented; unknown names keep Option not found.
  if(!option&&name.startsWith('/')&&(options.some(([candidate])=>candidate===name.slice(1))||generic.includes(name.slice(1))))throw refusal(`select option ${name} (loading the value from a file) is not implemented`);
  if(!option){if(generic.includes(name))throw refusal(`select generic option ${name} is not implemented`);throw native(applying(name,'Option not found'),8);}
  if(option[1]==='expression')expression=value;else outputs=outputsValue(name,value);
 }
 checkExpression(expression);
 if(outputs!==1)throw refusal('select with several outputs is not implemented');
 return Object.freeze({expression,outputs});
}
export const selectOperator=defineVideoOperator<never,SelectStep>({name:'select',role:'select',paths:['actor','timed'],
 examples:['select=not(mod(n\\,2))','select=e=gte(t\\,0.04)','select=expr=1:n=1,hflip'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:Object.freeze({name:'select' as const,expression:parseVideoSelectOptions(token.options).expression})}),
 // config_input runs per instance with the negotiated link time base.
 selector:(step,timeBase,numericProfile)=>{if(numericProfile===undefined)throw new Error('select needs an explicit expression numericProfile');return createVideoSelectSelector(step.expression,timeBase,numericProfile);},
 // interlace_type reads AV_FRAME_FLAG_INTERLACED and AV_FRAME_FLAG_TOP_FIELD_FIRST of the frames.
 upstreamStep:(step,upstream)=>{requireFieldFlags('select',upstream);return step;},
 refusesCommands:true,stateful:()=>true});
