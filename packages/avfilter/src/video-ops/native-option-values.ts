// SPDX-License-Identifier: LGPL-2.1-or-later
// AV_OPT_TYPE_INT, AV_OPT_TYPE_IMAGE_SIZE, AV_OPT_TYPE_BOOL and AV_OPT_TYPE_COLOR rules adapted from pinned FFmpeg
// libavutil/opt.c (set_string_number, write_number, set_string_image_size, set_string_bool, set_string_color) and
// libavutil/parseutils.c (av_parse_video_size, av_parse_color), shared by tile, xstack, thumbnail and framestep.
// AV_OPT_TYPE_FLOAT, AV_OPT_TYPE_DOUBLE, AV_OPT_TYPE_FLAGS and AV_OPT_TYPE_VIDEO_RATE (set_string_video_rate) serve tmix
// and framerate. See ../../NOTICE, ../../NOTICE-TILE and ../../NOTICE-COLORS.
import {compileExpression,parseVideoFrameRate,parseVideoSize} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {scanTrimOptions} from '../trim-options.js';
import {parseAvColor} from './colorkey.js';
import {VideoFilterInitError,VideoFilterParseError} from './descriptor.js';
/** Native statuses: EINVAL 234, ERANGE 222, AVERROR_OPTION_NOT_FOUND 8. Refusals exit 1. */
export const nativeOptionError=(message:string,exitCode:number)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
export const optionRefusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
export const applyingOption=(filter:string,name:string,reason:string)=>`Error applying option '${name}' to filter '${filter}': ${reason}`;
export const invalidOption=(filter:string,name:string)=>nativeOptionError(applyingOption(filter,name,'Invalid argument'),234);
export const rangeOption=(filter:string,name:string)=>nativeOptionError(applyingOption(filter,name,'Result too large'),222);
export const unknownOption=(filter:string,name:string)=>nativeOptionError(applyingOption(filter,name,'Option not found'),8);
/** libavutil/eval.c constants: names Native evaluates instead of failing on them as undefined constants. */
const builtins=['E','PI','PHI','QP2LAMBDA'];
const decimal=/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
/** llrint: round half to even; llrint(-0.0) is the int 0. */
export const llrint=(value:number)=>{const floor=Math.floor(value),diff=value-floor;return (diff>0.5||diff===0.5&&floor%2!==0?floor+1:floor)+0;};
/**
 * set_string_number then write_number for an AV_OPT_TYPE_INT option: a unit constant by exact name, else the expression
 * with the unit constants (which av_expr matches before the generic names) and default/max/min/none/all (all is ~0).
 * Decimal literals, those names and the strtod inf/nan spellings are reproduced; other expressions are refused. The
 * double is range checked against [minimum, maximum], then stored with llrint.
 */
export function nativeIntOption(filter:string,name:string,text:string,minimum:number,maximum:number,fallback:number,constants:ReadonlyMap<string,number>=new Map()):number{
 if(constants.has(text))return constants.get(text)!;
 const compact=text.replace(/[ \t\n\v\f\r]/g,''),words=new Map([...constants,['default',fallback],['max',maximum],['min',minimum],['none',0],['all',-1]]);
 let value:number;
 if(compact==='')throw invalidOption(filter,name);
 if(decimal.test(compact))value=Number(compact);
 else if(words.has(compact))value=words.get(compact)!;
 else if(/^[+-]?inf(?:inity)?$/i.test(compact))value=compact.startsWith('-')?-Infinity:Infinity;
 else if(/^[+-]?nan$/i.test(compact))throw invalidOption(filter,name);
 else if(/^[A-Za-z_]\w*$/.test(compact)&&!builtins.includes(compact))throw invalidOption(filter,name);
 else throw optionRefusal(`Only numeric ${filter} ${name} values are implemented`);
 if(maximum<value||minimum>value)throw rangeOption(filter,name);
 return llrint(value);
}
/** set_string_image_size: av_parse_video_size ('none' stores 0x0, which every caller here refuses). */
export function nativeImageSizeOption(filter:string,name:string,text:string):{readonly width:number;readonly height:number}{
 if(text==='none')throw optionRefusal(`${filter} ${name}=none is not implemented`);
 try{const size=parseVideoSize(text);return Object.freeze({width:size.width,height:size.height});}catch{throw invalidOption(filter,name);}
}
/** set_string_bool: 'auto' (-1), av_match_name (case-insensitive) true/y/yes/enable/enabled/on and
 * false/n/no/disable/disabled/off, else a strtol base-10 integer consuming the whole value; anything outside [0, 1] is EINVAL. */
export function nativeBoolOption(filter:string,name:string,text:string):boolean{
 const lower=text.toLowerCase();
 if(text!=='auto'&&['true','y','yes','enable','enabled','on'].includes(lower))return true;
 if(text!=='auto'&&['false','n','no','disable','disabled','off'].includes(lower))return false;
 // strtol of an empty value converts nothing and ends at the terminator: 0.
 if(text==='')return false;
 if(!/^[ \t\n\v\f\r]*[+-]?\d+$/.test(text))throw invalidOption(filter,name);
 const value=Number(text.trim());
 if(value!==0&&value!==1)throw invalidOption(filter,name);
 return value===1;
}
/** set_string_color: av_parse_color with the full name table and '@' alpha; random and bikeshed draw from a random seed and are refused. */
export function nativeColorOption(filter:string,name:string,text:string):readonly [number,number,number,number]{
 const hex=text.startsWith('#')?1:text.startsWith('0x')?2:0,body=text.slice(hex).slice(0,127),at=body.indexOf('@'),colour=(at<0?body:body.slice(0,at)).toLowerCase();
 if(colour==='random'||colour==='bikeshed')throw optionRefusal(`${filter} ${name}=${colour} (a random colour) is not implemented`);
 try{const rgba=parseAvColor(text);return Object.freeze([rgba[0],rgba[1],rgba[2],rgba[3]]) as readonly [number,number,number,number];}
 catch(error){if(error instanceof VideoFilterParseError)throw invalidOption(filter,name);throw error;}
}
const generic=['threads','thread_type','extra_hw_frames'];
/**
 * ff_filter_opt_parse for a filter with an AVClass: positional values follow the shorthand order until the first key,
 * av_opt_get_key_value whitespace and trailing separators, last-wins overrides. Quoting, option files and the generic
 * AVFilterContext options are refused. enable= on a filter without timeline support fails with AVERROR_PATCHWELCOME
 * (176) after every option is applied; on a timeline filter it is refused (the timeline is not implemented here).
 * aliases are further option names that are never positional (AVOptions sharing the previous option's field).
 */
export function scanNativeOptions(filter:string,args:string|null,shorthand:readonly string[],aliases:readonly string[]=[]):{readonly options:readonly {readonly name:string;readonly value:string}[];readonly enable:boolean}{
 if(args===null)return {options:[],enable:false};
 // The graph parser has already removed one quoting level; a second level would need av_get_token again.
 if(/['\\]/.test(args))throw optionRefusal(`Quoted or escaped ${filter} options are not implemented`);
 let enable=false;const result:{readonly name:string;readonly value:string}[]=[];
 for(const pair of scanTrimOptions(args,shorthand,{noName:rest=>nativeOptionError(`No option name near '${rest}'`,234)})){
  const {name}=pair;
  const known=shorthand.includes(name)||aliases.includes(name);
  if(!known&&name.startsWith('/')&&[...shorthand,...aliases,...generic,'enable'].includes(name.slice(1)))throw optionRefusal(`${filter} option ${name} (loading the value from a file) is not implemented`);
  if(name==='enable'){enable=true;continue;}
  if(generic.includes(name))throw optionRefusal(`${filter} generic option ${name} is not implemented`);
  if(!known)throw unknownOption(filter,name);
  result.push(pair);
 }
 return {options:result,enable};
}
/** Runs option parsing and init, giving Native's option and init failures (invalid-arguments) as VideoFilterInitError so
 * every command path, the linear media path included, reports their message and status. Refusals pass unchanged. */
export function nativeInit<T>(run:()=>T):T{
 try{return run();}
 catch(error){if(error instanceof VideoFilterParseError&&!(error instanceof VideoFilterInitError)&&error.diagnostic==='invalid-arguments')throw new VideoFilterInitError(error.message,error.exitCode);throw error;}
}
/** After every option value is applied (so Native's option errors win): enable= fails. */
export function finishNativeOptions(filter:string,scan:{readonly enable:boolean},timeline:boolean):void{
 if(!scan.enable)return;
 if(timeline)throw optionRefusal(`${filter} timeline (enable) is not implemented`);
 throw nativeOptionError(`Timeline ('enable' option) not supported with filter '${filter}'`,176);
}
/** av_expr_parse_and_eval with set_string_number's constants (the unit's AV_OPT_TYPE_CONST entries first, then
 * default/max/min/none/all); a parse failure or a NaN result is EINVAL with Native's message. */
function nativeNumber(filter:string,name:string,text:string,term:string,minimum:number,maximum:number,fallback:number,constants:ReadonlyMap<string,number>):number{
 const names=[...constants.keys(),'default','max','min','none','all'],values=Float64Array.from([...constants.values(),fallback,maximum,minimum,0,-1]);
 const failure=()=>nativeOptionError(`Unable to parse "${name}" option value "${text}": `+applyingOption(filter,name,'Invalid argument'),234);
 let result:number;
 try{result=compileExpression(term,{numericProfile:'linux-x64',constants:names})(values);}catch{throw failure();}
 if(Number.isNaN(result))throw failure();
 return result;
}
/** AV_OPT_TYPE_FLOAT (binary32 store) or AV_OPT_TYPE_DOUBLE through set_string_number and write_number's range check. */
export function nativeRealOption(filter:string,name:string,text:string,minimum:number,maximum:number,fallback:number,binary32:boolean):number{
 const value=nativeNumber(filter,name,text,text,minimum,maximum,fallback,new Map());
 if(maximum<value||minimum>value)throw rangeOption(filter,name);
 return binary32?Math.fround(value):value;
}
/**
 * AV_OPT_TYPE_FLAGS through set_string_number: '+'/'-' prefixed terms of at most 255 characters, each a unit constant by
 * exact name or an expression, or-ed into / cleared from the current value ((int64_t) truncation of the double); then
 * write_number's flag check (flags skip the [min, max] check) and the llrint store narrowed to int.
 */
export function nativeFlagsOption(filter:string,name:string,text:string,current:number,minimum:number,maximum:number,fallback:number,constants:ReadonlyMap<string,number>=new Map()):number{
 let rest=text,value=current;
 for(;;){
  let command='';if(rest[0]==='+'||rest[0]==='-'){command=rest[0];rest=rest.slice(1);}
  let length=0;while(length<255&&length<rest.length&&rest[length]!=='+'&&rest[length]!=='-')length++;
  const term=length?rest.slice(0,length):rest;
  let d=constants.has(term)?constants.get(term)!:nativeNumber(filter,name,text,term,minimum,maximum,fallback,constants);
  if(command){
   if(!Number.isFinite(d)||Math.abs(d)>=2**63)throw optionRefusal(`${filter} ${name} flag terms beyond int64 are not implemented`);
   const intnum=BigInt(value>>>0),bits=BigInt(Math.trunc(d));
   d=Number(command==='+'?intnum|bits:intnum&~bits);
  }
  if(d< -1.5||d>0xFFFFFFFF+0.5||(llrint(d*256)&255))throw nativeOptionError(applyingOption(filter,name,'Result too large'),222);
  value=Number(BigInt.asIntN(32,BigInt(llrint(d))));
  rest=rest.slice(length);
  if(!length||!rest)return value;
 }
}
/** set_string_video_rate: av_parse_video_rate; failures are EINVAL. */
export function nativeVideoRateOption(filter:string,name:string,text:string):Rational{
 try{return parseVideoFrameRate(text,'darwin-arm64');}
 catch{throw nativeOptionError(`Unable to parse "${name}" option value "${text}" as video rate: `+applyingOption(filter,name,'Invalid argument'),234);}
}
