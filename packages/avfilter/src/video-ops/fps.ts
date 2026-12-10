// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table and configuration adapted from pinned FFmpeg libavfilter/vf_fps.c (fps_options, var_names, config_props),
// the AV_OPT_TYPE_STRING, DOUBLE and INT rules of libavutil/opt.c (set_string_number, write_number), the expression
// grammar of libavutil/eval.c and av_d2q of libavutil/rational.c. See ../../NOTICE and ../../NOTICE-FPS.
import {compileExpression,numberToBoundedRational} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {scanTrimOptions} from '../trim-options.js';
import {createFrameRateConverter} from '../frame-rate.js';
import type {FrameRateEofAction,FrameRateOptions} from '../frame-rate.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
import type {VideoRateClock} from './descriptor.js';
/**
 * fps configuration as the AVOptions store it: the fps string (evaluated in config_props), start_time as a double
 * (DBL_MAX when unset), the AVRounding method and the eof action. expression is the whitespace-free text that eval.c
 * parses; failure, when set, is the Native av_expr_parse error that config_props returns (EINVAL).
 */
export interface FpsSettings {readonly fps:string;readonly startTime:number;readonly rounding:number;readonly eofAction:FrameRateEofAction;readonly failure?:string}
export type FpsStep={readonly name:'fps';readonly settings:FpsSettings};
type Field='fps'|'startTime'|'rounding'|'eofAction';
/** fps_options in AVOption order (no aliases), so the shorthand order is fps, start_time, round, eof_action. */
const options:readonly (readonly [string,Field])[]=[['fps','fps'],['start_time','startTime'],['round','rounding'],['eof_action','eofAction']];
const shorthand=options.map(([name])=>name);
const generic=['enable','threads','thread_type','extra_hw_frames'];
// Native statuses: EINVAL 234, ERANGE 222, AVERROR_OPTION_NOT_FOUND 8. Refusals exit 1.
const native=(message:string,exitCode:number)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
const applying=(name:string,reason:string)=>`Error applying option '${name}' to filter 'fps': ${reason}`;
const invalid=(name:string)=>native(applying(name,'Invalid argument'),234);
const range=(name:string)=>native(applying(name,'Result too large'),222);
const DBL_MAX=Number.MAX_VALUE,NOPTS_DOUBLE=-9223372036854775808;
/** var_names in order, with the values config_props gives them besides source_fps. */
export const fpsVariables=Object.freeze(['source_fps','ntsc','pal','film','ntsc_film']);
const rates=[30000.0/1001.0,25.0,24.0,24000.0/1001.0];
/** libavutil/eval.c constants after the var_names. */
const builtins=['E','PI','PHI','QP2LAMBDA'];
const identifierChar=(c:string|undefined)=>c!==undefined&&/^[A-Za-z0-9_]$/.test(c);
/** A decimal strtod literal; a letter right after it (SI/dB/B postfixes, hex, inf/nan spellings) is not proven here. */
const decimal=/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/;
class Unproven extends Error {}
/**
 * eval.c parse_subexpr/parse_term/parse_factor/parse_primary on the whitespace-free text, restricted to decimal numbers,
 * the fps constants, the eval constants, parentheses, unary signs and + - * /: these evaluate with IEEE double arithmetic
 * only, the same on every numeric profile. Returns the Native av_expr_parse error, or null when the text parses. Anything
 * outside the subset (functions, ^, ';', dB values, postfixed numbers) throws Unproven.
 */
function nativeParse(text:string):string|null{
 let at=0;
 class Failure extends Error {}
 const fail=(message:string):never=>{throw new Failure(message);};
 const primary=()=>{
  const s0=at,rest=text.slice(at);
  if(/^[+-]?0[xX]/.test(rest))throw new Unproven();
  // strtod's infinity and NaN spellings, as whole words.
  const special=/^[+-]?(?:infinity|inf|nan)/i.exec(rest);
  if(special){at+=special[0].length;if(identifierChar(text[at])||text[at]==='(')throw new Unproven();return;}
  const number=decimal.exec(rest);
  if(number){at+=number[0].length;if(identifierChar(text[at])||text[at]==='.')throw new Unproven();return;}
  for(const name of [...fpsVariables,...builtins])if(text.startsWith(name,at)&&!identifierChar(text[at+name.length])){at+=name.length;return;}
  const open=text.indexOf('(',at);
  if(open<0)fail(`Undefined constant or missing '(' in '${text.slice(s0)}'`);
  if(open!==at)throw new Unproven();
  at++;subexpr();
  if(text[at]===';')throw new Unproven();
  if(text[at]!==')')fail(`Missing ')' in '${text.slice(s0)}'`);
  at++;
 };
 const factor=()=>{
  if(text[at]==='-'){const number=decimal.exec(text.slice(at));if(number&&text.startsWith('dB',at+number[0].length))throw new Unproven();}
  if(text[at]==='+'||text[at]==='-')at++;
  primary();
  if(text[at]==='^')throw new Unproven();
 };
 const term=()=>{factor();while(text[at]==='*'||text[at]==='/'){at++;factor();}};
 const subexpr=()=>{term();while(text[at]==='+'||text[at]==='-')term();};
 try{subexpr();if(text[at]===';')throw new Unproven();if(at<text.length)throw new Unproven();return null;}
 catch(error){if(error instanceof Failure)return error.message;throw error;}
}
/** Classifies the fps string at option time; evaluation waits for config_props, where source_fps is known. */
function checkFps(value:string):{readonly failure?:string}{
 if(value.length>256)throw refusal('fps expressions longer than 256 characters are not implemented');
 // av_expr_parse removes every av_isspace character before parsing.
 const text=value.replace(/[ \t\n\v\f\r]/g,'');
 let failure:string|null;
 try{failure=nativeParse(text);}catch(error){if(error instanceof Unproven)throw refusal(`fps expression '${value}' is not implemented`);throw error;}
 if(failure!==null)return {failure};
 try{compileExpression(text,{numericProfile:'linux-x64',constants:fpsVariables});}catch{throw refusal(`fps expression '${value}' is not implemented`);}
 return {};
}
/** llrint: round half to even. */
const llrint=(value:number)=>{const floor=Math.floor(value),diff=value-floor;return diff>0.5||diff===0.5&&floor%2!==0?floor+1:floor;};
/**
 * set_string_number for one numeric option: the option's unit constant by exact name, else av_expr_parse_and_eval with the
 * unit constants and default/max/min/none/all. Decimal literals, those names and the strtod inf/nan spellings are reproduced;
 * other expressions are refused. write_number then range checks the double (NaN fails av_expr_parse_and_eval first).
 */
function numeric(name:string,text:string,minimum:number,maximum:number,fallback:number,constants:ReadonlyMap<string,number>):number{
 if(constants.has(text))return constants.get(text)!;
 let value:number;
 // Whitespace inside the value is removed by av_expr_parse; values are already trimmed by the scanner.
 const compact=text.replace(/[ \t\n\v\f\r]/g,'');
 const words=new Map([...constants,['default',fallback],['max',maximum],['min',minimum],['none',0],['all',-1]]);
 if(compact==='')throw invalid(name);
 const literal=decimal.exec(compact);
 if(literal&&literal[0]===compact)value=Number(compact);
 else if(words.has(compact))value=words.get(compact)!;
 else if(/^[+-]?inf(?:inity)?$/i.test(compact))value=compact.startsWith('-')?-Infinity:Infinity;
 else if(/^[+-]?nan$/i.test(compact))throw invalid(name);
 else if(/^[A-Za-z_]\w*$/.test(compact)&&!builtins.includes(compact))throw invalid(name);
 else throw refusal(`Only numeric fps ${name} values are implemented`);
 if(maximum<value||minimum>value)throw range(name);
 return value;
}
const roundConstants:ReadonlyMap<string,number>=new Map([['zero',0],['inf',1],['down',2],['up',3],['near',5]]);
const eofConstants:ReadonlyMap<string,number>=new Map([['round',0],['pass',1]]);
/** ff_filter_opt_parse syntax first (syntax errors win), then each option in order, later values overriding earlier ones. */
export function parseFpsOptions(args:string|null):FpsSettings{
 let fps='25',startTime=DBL_MAX,rounding=5,eofAction:FrameRateEofAction=0,timeline=false;
 if(args!==null){
  // The graph parser has already removed one quoting level; a second level would need av_get_token again.
  if(/['\\]/.test(args))throw refusal('Quoted or escaped fps options are not implemented');
  for(const {name,value}of scanTrimOptions(args,shorthand,{noName:rest=>native(`No option name near '${rest}'`,234)})){
   const option=options.find(([candidate])=>candidate===name);
   // fftools filter_opt_apply loads '/<option>' values from files, which is not implemented.
   if(!option&&name.startsWith('/')&&(shorthand.includes(name.slice(1))||generic.includes(name.slice(1))))throw refusal(`fps option ${name} (loading the value from a file) is not implemented`);
   // fps has no timeline: filter initialization fails with AVERROR_PATCHWELCOME (exit 176) after every option is applied.
   if(name==='enable'){timeline=true;continue;}
   if(!option){if(generic.includes(name))throw refusal(`fps generic option ${name} is not implemented`);throw native(applying(name,'Option not found'),8);}
   switch(option[1]){
    case 'fps':fps=value;break;
    case 'startTime':startTime=numeric(name,value,-DBL_MAX,DBL_MAX,DBL_MAX,new Map());break;
    case 'rounding':rounding=llrint(numeric(name,value,0,5,5,roundConstants));break;
    case 'eofAction':eofAction=llrint(numeric(name,value,0,1,0,eofConstants)) as FrameRateEofAction;break;
   }
  }
 }
 if(timeline)throw native("Timeline ('enable' option) not supported with filter 'fps'",176);
 // config_props skips start_time when it is DBL_MAX or AV_NOPTS_VALUE; first_pts = start_time * AV_TIME_BASE is then
 // converted to int64_t by truncation. A product of exactly 2^63 passes Native's range check but has no int64 value.
 if(startTime!==DBL_MAX&&startTime!==NOPTS_DOUBLE){
  const first=startTime*1000000;
  if(first===9223372036854775808)throw refusal('fps start_time of exactly 2^63 microseconds is not implemented');
  // A negative first_pts gives negative output timestamps, which the timed output stages do not reproduce yet. Values
  // outside int64 keep Native's configuration error.
  if(first>=-9223372036854775808&&Math.trunc(first)<0)throw refusal('Negative fps start_time values are not implemented');
 }
 const checked=checkFps(fps);
 return Object.freeze({fps,startTime:startTime===0?0:startTime,rounding,eofAction,...checked});
}
/** printf %f: six decimals, exact for every double. */
function printFixed(value:number):string{
 if(!Number.isFinite(value))return value>0?'inf':value<0?'-inf':'nan';
 if(Math.abs(value)<1e21)return value.toFixed(6);
 return (value<0?'-':'')+BigInt(Math.abs(value)).toString()+'.000000';
}
/** av_q2d. */
const q2d=(q:Rational)=>Number(q.num)/Number(q.den);
/** The int64 first_pts of a set start_time, or null; the out-of-range check of config_props fails with EINVAL. */
export function fpsFirstPts(settings:FpsSettings):bigint|null{
 const {startTime}=settings;
 if(startTime===DBL_MAX||startTime===NOPTS_DOUBLE)return null;
 const first=startTime*1000000;
 if(first< -9223372036854775808||first>9223372036854775808)throw new VideoFilterParseError(`Start time ${printFixed(startTime)} cannot be represented in internal time base`,234,'invalid-arguments');
 return BigInt(Math.trunc(first));
}
/**
 * config_props: av_expr_parse_and_eval of fps with source_fps = av_q2d(inlink frame_rate), then frame_rate = av_d2q(res,
 * INT_MAX) and time_base = av_inv_q(frame_rate). A parse error or a NaN result is the EINVAL of config_props ('Failed to
 * configure output pad'). The clock may be invalid (a zero, negative or infinite rate): the encoder rejects it later.
 */
export function fpsClock(settings:FpsSettings,input:VideoRateClock,instance:string):VideoRateClock{
 if(settings.failure!==undefined)throw new VideoFilterParseError(settings.failure,234,'invalid-arguments');
 const text=settings.fps.replace(/[ \t\n\v\f\r]/g,''),result=compileExpression(text,{numericProfile:'linux-x64',constants:fpsVariables})([q2d(input.frameRate),...rates]);
 if(Number.isNaN(result))throw new VideoFilterParseError(`Failed to configure output pad on ${instance}`,234,'invalid-arguments');
 const frameRate=numberToBoundedRational(result,2147483647);
 // The start_time range check follows the rate in config_props.
 fpsFirstPts(settings);
 return Object.freeze({frameRate:Object.freeze({...frameRate}),timeBase:Object.freeze({num:frameRate.den,den:frameRate.num})});
}
/** A clock the encoder and av_rescale_q_rnd accept: positive time base and frame rate. */
export const validRateClock=(clock:VideoRateClock)=>clock.timeBase.num>0n&&clock.timeBase.den>0n&&clock.frameRate.num>0n&&clock.frameRate.den>0n;
/**
 * Actor and timed paths of single-input chains only. One converter per instance holds at most two frames; output frames
 * are the buffered input frames, repeated or dropped, with pts next_pts++ in the output time base and duration 1.
 */
export const fpsOperator=defineVideoOperator<never,FpsStep>({name:'fps',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['fps=10','fps=fps=50:round=up','fps=source_fps*2/3:eof_action=pass'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:Object.freeze({name:'fps' as const,settings:parseFpsOptions(token.options)})}),
 rateClock:(step,input,instance)=>fpsClock(step.settings,input,instance),
 rateConverter<F>(step:FpsStep,input:VideoRateClock,options:FrameRateOptions<F>&{readonly instance?:string}={}){
  const instance=options.instance??'Parsed_fps',outputClock=fpsClock(step.settings,input,instance);
  // vf_fps reads the input frame rate only for source_fps; a stripped 1/0 input rate converts normally.
  if(!(input.timeBase.num>0n&&input.timeBase.den>0n)||!validRateClock(outputClock))throw new Error('fps converter needs a positive input time base and output clock');
  const converter=createFrameRateConverter<F>({inputTimeBase:input.timeBase,outputTimeBase:outputClock.timeBase,rounding:step.settings.rounding,eofAction:step.settings.eofAction,firstPts:fpsFirstPts(step.settings)},options);
  return Object.assign(converter,{outputClock});
 },
 stateful:()=>true});
