// SPDX-License-Identifier: LGPL-2.1-or-later
// AVOption parsing for the video source filters, adapted from pinned FFmpeg libavutil/opt.c (set_string_number,
// write_number, double_to_rational, set_string_image_size, set_string_video_rate, set_string_color, set_string_bool and
// the AV_OPT_TYPE_DURATION setter), libavutil/avstring.c av_match_name and libavfilter/avfilter.c process_options.
// See ../../NOTICE-VIDEO-SOURCES.
import {compileExpression,numberToBoundedRational,parseTimeDuration,parseVideoFrameRate,parseVideoSize,TimeRangeError} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {scanTrimOptions} from '../trim-options.js';
import {parseAvColor} from '../video-ops/colorkey.js';

/** How Native reports the failure: the AVERROR the ffmpeg CLI turns into its exit status, or 'unsupported' for an accepted form that is not ported. */
export type VideoSourceFailure='range'|'invalid'|'option-not-found'|'not-implemented-in-ffmpeg'|'unsupported';
/** A refused video source description. `status` is the Native process exit status (AVERROR & 255), or null for a refusal of a Native-valid form. */
export class VideoSourceError extends Error {
 readonly status:number|null;
 constructor(readonly failure:VideoSourceFailure,message:string){
  super(message);
  this.status=failure==='range'?222:failure==='invalid'?234:failure==='option-not-found'?8:failure==='not-implemented-in-ffmpeg'?176:null;
 }
}
export type VideoSourceRational={readonly num:number;readonly den:number};
export type VideoSourceOptionKind=
 |{readonly kind:'image_size';readonly defaultValue:readonly [number,number]}
 |{readonly kind:'video_rate';readonly defaultValue:VideoSourceRational}
 |{readonly kind:'duration';readonly min:bigint;readonly max:bigint;readonly defaultValue:bigint}
 |{readonly kind:'rational';readonly min:number;readonly max:number;readonly defaultValue:VideoSourceRational}
 |{readonly kind:'int';readonly min:number;readonly max:number;readonly defaultValue:number;/** The AV_OPT_TYPE_CONST entries of the option's unit, in AVOption order. */readonly constants?:readonly (readonly [string,number])[]}
 |{readonly kind:'string';readonly defaultValue:string}
 /** AV_OPT_TYPE_FLOAT: an expression over default/max/min/none/all, range-checked in double, stored as binary32. */
 |{readonly kind:'float';readonly min:number;readonly max:number;readonly defaultValue:number}
 |{readonly kind:'bool';readonly min:number;readonly max:number;readonly defaultValue:number}
 |{readonly kind:'color';readonly defaultValue:readonly [number,number,number,number]};
/** One AVOption: its name, the field it writes (aliases share a field) and its type. Tables list them in AVOption order. */
export interface VideoSourceOption {readonly name:string;readonly field:string;readonly type:VideoSourceOptionKind}
export type VideoSourceValue=number|bigint|string|VideoSourceRational|readonly [number,number]|readonly [number,number,number,number];
export type VideoSourceValues=Readonly<Record<string,VideoSourceValue>>;
export const VIDEO_SOURCE_INT64_MAX=(1n<<63n)-1n;
const INT_MAX=2147483647;
/** C printf %g with the default precision of 6. */
export function formatG(value:number):string {
 if(value===0)return '0';
 if(!Number.isFinite(value))return Number.isNaN(value)?'nan':value<0?'-inf':'inf';
 const exponent=Math.floor(Math.log10(Math.abs(Number(value.toPrecision(6)))));
 if(exponent< -4||exponent>=6){
  const [mantissa,power]=value.toExponential(5).split('e') as [string,string];
  const trimmed=mantissa.includes('.')?mantissa.replace(/0+$/,'').replace(/\.$/,''):mantissa,sign=power.startsWith('-')?'-':'+',digits=power.replace(/^[+-]/,'');
  return `${trimmed}e${sign}${digits.padStart(2,'0')}`;
 }
 const fixed=value.toFixed(Math.max(0,5-exponent));
 return fixed.includes('.')?fixed.replace(/0+$/,'').replace(/\.$/,''):fixed;
}
/** C printf %f. */
const formatF=(value:number)=>Number.isNaN(value)?'nan':Number.isFinite(value)?value.toFixed(6):value<0?'-inf':'inf';
/** llrint in the default round-to-nearest-even mode, for values whose magnitude stays below 2^53. */
function roundHalfEven(value:number):number {
 const floor=Math.floor(value),difference=value-floor;
 return difference>0.5||difference===0.5&&floor%2!==0?floor+1:floor;
}
function applying(filter:string,name:string,failure:VideoSourceFailure,detail:string,reason:string):VideoSourceError {
 return new VideoSourceError(failure,`${detail}; Error applying option '${name}' to filter '${filter}': ${reason}`);
}
const invalidValue=(filter:string,name:string,detail:string)=>applying(filter,name,'invalid',detail,'Invalid argument');
/** write_number's range check (min*den <= num*intnum <= max*den, den != 0) and its message. */
function outOfRange(num:number,den:number,intnum:number,min:number,max:number):number|null {
 if(!den||max*den<num*intnum||min*den>num*intnum)return den?num*intnum/den:num&&intnum?Infinity:NaN;
 return null;
}
const rangeError=(filter:string,name:string,value:number,min:number,max:number)=>applying(filter,name,'range',`Value ${formatF(value)} for parameter '${name}' out of range [${formatG(min)} - ${formatG(max)}]`,'Result too large');
/**
 * av_expr_parse_and_eval with set_string_number's constants: the unit's AV_OPT_TYPE_CONST entries, then default/max/min/none/all;
 * NaN results fail with EINVAL.
 */
function evaluateOption(filter:string,name:string,text:string,defaultValue:number,min:number,max:number,numericProfile:ExpressionNumericProfile,unit:readonly (readonly [string,number])[]=[]):number {
 let value:number;
 try{value=compileExpression(text,{numericProfile,constants:[...unit.map(entry=>entry[0]),'default','max','min','none','all']})(Float64Array.from([...unit.map(entry=>entry[1]),defaultValue,max,min,0,-1]));}
 catch{throw invalidValue(filter,name,`Unable to parse "${name}" option value "${text}"`);}
 if(Number.isNaN(value))throw invalidValue(filter,name,`Unable to parse "${name}" option value "${text}"`);
 return value;
}
/** AV_OPT_TYPE_INT through set_string_number: a unit constant named exactly by the value (av_opt_find), else an expression; range check, llrint. */
function intValue(filter:string,name:string,type:{readonly min:number;readonly max:number;readonly defaultValue:number;readonly constants?:readonly (readonly [string,number])[]},text:string,numericProfile:ExpressionNumericProfile):number {
 const named=type.constants?.find(entry=>entry[0]===text);
 const value=named?named[1]:evaluateOption(filter,name,text,type.defaultValue,type.min,type.max,numericProfile,type.constants);
 if(outOfRange(value,1,1,type.min,type.max)!==null)throw rangeError(filter,name,value,type.min,type.max);
 return roundHalfEven(value);
}
/** double_to_rational: av_d2q at 1<<24, retried at INT_MAX when that gives a zero term for a nonzero value. */
function doubleToRational(value:number):VideoSourceRational {
 let r=numberToBoundedRational(value,1<<24);
 if((r.num===0n||r.den===0n)&&value)r=numberToBoundedRational(value,INT_MAX);
 return {num:Number(r.num),den:Number(r.den)};
}
/**
 * AV_OPT_TYPE_RATIONAL through set_string_number: sscanf("%d%*1[:/]%d%c") == 2 writes {num, den} unreduced when write_number accepts
 * it; otherwise the whole text is an expression, written as {d, 1} for integral d and through double_to_rational otherwise.
 */
function rationalValue(filter:string,name:string,type:{readonly min:number;readonly max:number;readonly defaultValue:VideoSourceRational},text:string,numericProfile:ExpressionNumericProfile):VideoSourceRational {
 const pair=/^[ \t\n\v\f\r]*([+-]?\d+)[:/][ \t\n\v\f\r]*([+-]?\d+)$/.exec(text);
 if(pair){
  const num=Number(pair[1]),den=Number(pair[2]);
  if(!Number.isSafeInteger(num)||!Number.isSafeInteger(den)||Math.abs(num)>INT_MAX||Math.abs(den)>INT_MAX)throw new VideoSourceError('unsupported',`${filter} ${name} terms beyond 32 bits are not implemented`);
  if(outOfRange(1,den,num,type.min,type.max)===null)return {num,den};
 }
 const value=evaluateOption(filter,name,text,type.defaultValue.num/type.defaultValue.den,type.min,type.max,numericProfile);
 if(outOfRange(value,1,1,type.min,type.max)!==null)throw rangeError(filter,name,value,type.min,type.max);
 return Math.trunc(value)===value?{num:value,den:1}:doubleToRational(value);
}
/** AV_OPT_TYPE_DURATION: av_parse_time(duration=1), then the microsecond range check. */
function durationValue(filter:string,name:string,type:{readonly min:bigint;readonly max:bigint},text:string):bigint {
 let value:bigint;
 try{value=parseTimeDuration(text);}
 catch(error){
  if(error instanceof TimeRangeError)throw applying(filter,name,'range',`Unable to parse "${name}" option value "${text}" as duration`,'Result too large');
  throw invalidValue(filter,name,`Unable to parse "${name}" option value "${text}" as duration`);
 }
 if(value<type.min||value>type.max)throw rangeError(filter,name,Number(value)/1000000,Number(type.min)/1000000,Number(type.max)/1000000);
 return value;
}
/** av_match_name: comma-separated names compared case-insensitively over the longer of the two lengths. */
const matchName=(text:string,names:string)=>names.split(',').some(entry=>entry.toLowerCase()===text.toLowerCase());
/** set_string_bool: auto, the true/false name lists, else a complete strtol base-10 conversion; then the [min, max] check. */
function boolValue(filter:string,name:string,type:{readonly min:number;readonly max:number},text:string):number {
 let n:number;
 if(text==='auto')n=-1;
 else if(matchName(text,'true,y,yes,enable,enabled,on'))n=1;
 else if(matchName(text,'false,n,no,disable,disabled,off'))n=0;
 else{
  // strtol: leading whitespace, optional sign, decimal digits; an empty string converts nothing and ends where it starts, so it is 0.
  const scanned=/^[ \t\n\v\f\r]*([+-]?\d+)$/.exec(text);
  if(text===''){n=0;}
  else if(!scanned)throw invalidValue(filter,name,`Unable to parse "${name}" option value "${text}" as boolean`);
  else n=Math.max(-(2**63),Math.min(2**63,Number(scanned[1])));
 }
 if(n<type.min||n>type.max)throw invalidValue(filter,name,`Unable to parse "${name}" option value "${text}" as boolean`);
 return n;
}
/** set_string_image_size: "none" leaves 0x0 (refused here: every ported source then fails configuration with EINVAL); av_parse_video_size otherwise. */
function imageSizeValue(filter:string,name:string,text:string):readonly [number,number] {
 if(text==='none')throw invalidValue(filter,name,`Video size "none" (0x0) for ${filter} fails link configuration`);
 try{const size=parseVideoSize(text);return [size.width,size.height];}
 catch{throw invalidValue(filter,name,`Unable to parse "${name}" option value "${text}" as image size`);}
}
/** set_string_video_rate: av_parse_video_rate, then write_number(1, den, num) against [0, INT_MAX]. */
function videoRateValue(filter:string,name:string,text:string,numericProfile:ExpressionNumericProfile):VideoSourceRational {
 let rate;
 try{rate=parseVideoFrameRate(text,numericProfile);}
 catch{throw invalidValue(filter,name,`Unable to parse "${name}" option value "${text}" as video rate`);}
 return {num:Number(rate.num),den:Number(rate.den)};
}
/** set_string_color: av_parse_color; random/bikeshed draw from a random seed and are refused, every other failure is EINVAL. */
function colorValue(filter:string,name:string,text:string):readonly [number,number,number,number] {
 const body=(text[0]==='#'?text.slice(1):text.startsWith('0x')?text.slice(2):text).split('@')[0]!.toLowerCase();
 if(body==='random'||body==='bikeshed')throw new VideoSourceError('unsupported',`${filter} random colors are not implemented: Native draws them from a random seed`);
 try{return parseAvColor(text);}
 catch{throw invalidValue(filter,name,`Unable to parse "${name}" option value "${text}" as color`);}
}
/** AVFilterContext options every filter accepts by name. */
const contextOptions=['thread_type','threads','extra_hw_frames'];
/**
 * process_options for one source: positional values follow the shorthand order (aliases sharing a field skipped) until the first
 * key; each value goes through its AVOption setter in order, the last one for a field winning. Quoted or escaped values are refused.
 */
export function parseVideoSourceOptions(filter:string,table:readonly VideoSourceOption[],args:string|null,numericProfile:ExpressionNumericProfile):VideoSourceValues {
 const values:Record<string,VideoSourceValue>={};
 for(const option of table)if(!Object.hasOwn(values,option.field))values[option.field]=option.type.defaultValue;
 if(args===null||args==='')return Object.freeze(values);
 if(/['"\\]/.test(args))throw new VideoSourceError('unsupported',`Quoted or escaped ${filter} options are not implemented`);
 const shorthand=table.filter((option,index)=>index===0||table[index-1]!.field!==option.field).map(option=>option.name);
 const pairs=scanTrimOptions(args,shorthand,{noName:rest=>new VideoSourceError('invalid',`No option name near '${rest}'`)});
 for(const {name,value}of pairs){
  const option=table.find(entry=>entry.name===name);
  if(!option){
   if(name==='enable')throw new VideoSourceError('not-implemented-in-ffmpeg',`Timeline ('enable' option) not supported with filter '${filter}'`);
   if(contextOptions.includes(name))throw new VideoSourceError('unsupported',`${filter} option ${name} is not implemented`);
   throw new VideoSourceError('option-not-found',`Error applying option '${name}' to filter '${filter}': Option not found`);
  }
  const type=option.type;
  switch(type.kind){
   case 'image_size':values[option.field]=imageSizeValue(filter,name,value);break;
   case 'video_rate':values[option.field]=videoRateValue(filter,name,value,numericProfile);break;
   case 'duration':values[option.field]=durationValue(filter,name,type,value);break;
   case 'rational':values[option.field]=rationalValue(filter,name,type,value,numericProfile);break;
   case 'int':values[option.field]=intValue(filter,name,type,value,numericProfile);break;
   case 'bool':values[option.field]=boolValue(filter,name,type,value);break;
   case 'color':values[option.field]=colorValue(filter,name,value);break;
   case 'string':values[option.field]=value;break;
   case 'float':{
    const number=evaluateOption(filter,name,value,type.defaultValue,type.min,type.max,numericProfile);
    if(outOfRange(number,1,1,type.min,type.max)!==null)throw rangeError(filter,name,number,type.min,type.max);
    values[option.field]=Math.fround(number);break;
   }
  }
 }
 return Object.freeze(values);
}
/** SIZE_OPTIONS and COMMON_OPTIONS_NOSIZE of vsrc_testsrc.c in AVOption order. */
export const commonVideoSourceOptions:readonly VideoSourceOption[]=Object.freeze([
 {name:'size',field:'size',type:{kind:'image_size',defaultValue:[320,240]}},
 {name:'s',field:'size',type:{kind:'image_size',defaultValue:[320,240]}},
 {name:'rate',field:'rate',type:{kind:'video_rate',defaultValue:{num:25,den:1}}},
 {name:'r',field:'rate',type:{kind:'video_rate',defaultValue:{num:25,den:1}}},
 {name:'duration',field:'duration',type:{kind:'duration',min:-1n,max:VIDEO_SOURCE_INT64_MAX,defaultValue:-1n}},
 {name:'d',field:'duration',type:{kind:'duration',min:-1n,max:VIDEO_SOURCE_INT64_MAX,defaultValue:-1n}},
 {name:'sar',field:'sar',type:{kind:'rational',min:0,max:INT_MAX,defaultValue:{num:1,den:1}}}
] as const);
