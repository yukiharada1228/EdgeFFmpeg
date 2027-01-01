// SPDX-License-Identifier: LGPL-2.1-or-later
// AVOption parsing for the audio source filters, adapted from pinned FFmpeg libavutil/opt.c (set_string_number,
// write_number, the AV_OPT_TYPE_DURATION and AV_OPT_TYPE_CHLAYOUT setters), libavutil/channel_layout.c
// av_channel_layout_from_string and libavfilter/avfilter.c process_options. See ../../NOTICE-AUDIO-SOURCES.
import {channelIdFromName,channelLayoutMask,compileExpression,parseTimeDuration,parseVideoSize,TimeRangeError} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {scanTrimOptions} from '../trim-options.js';

/** How Native reports the failure: the AVERROR the ffmpeg CLI turns into its exit status, or 'unsupported' for an accepted form that is not ported. */
export type AudioSourceFailure='range'|'invalid'|'option-not-found'|'not-implemented-in-ffmpeg'|'unsupported';
/** A refused audio source description. `status` is the Native process exit status (AVERROR & 255), or null for a refusal of a Native-valid form. */
export class AudioSourceError extends Error {
 readonly status:number|null;
 constructor(readonly failure:AudioSourceFailure,message:string){
  super(message);
  this.status=failure==='range'?222:failure==='invalid'?234:failure==='option-not-found'?8:failure==='not-implemented-in-ffmpeg'?176:null;
 }
}
export type AudioSourceOptionKind=
 |{readonly kind:'double';readonly min:number;readonly max:number;readonly defaultValue:number}
 /** `constants`: the AV_OPT_TYPE_CONST entries of the option's unit, in AVOption order (av_opt_find by exact name first, then expression constants ahead of default/max/min/none/all). */
 |{readonly kind:'int';readonly min:number;readonly max:number;readonly defaultValue:number;readonly constants?:readonly (readonly [string,number])[]}
 |{readonly kind:'duration';readonly min:bigint;readonly max:bigint;readonly defaultValue:bigint}
 |{readonly kind:'string';readonly defaultValue:string}
 |{readonly kind:'chlayout';readonly defaultValue:string}
 |{readonly kind:'bool';readonly defaultValue:number}
 /** AV_OPT_TYPE_FLAGS: '+'/'-' separated terms, each a unit constant or an expression, or'ed in / masked out of the current value. */
 |{readonly kind:'flags';readonly min:number;readonly max:number;readonly defaultValue:number;readonly constants:readonly (readonly [string,number])[]}
 /** AV_OPT_TYPE_IMAGE_SIZE: av_parse_video_size or 'none'; the value is the 'WxH' text. */
 |{readonly kind:'imagesize';readonly defaultValue:string};
/** One AVOption: its name, the field it writes (aliases share a field) and its type. Tables list them in AVOption order.
 * `readonly`: AV_OPT_FLAG_READONLY (export values), which av_opt_set refuses with EINVAL. */
export interface AudioSourceOption {readonly name:string;readonly field:string;readonly type:AudioSourceOptionKind;readonly readonly?:true}
export type AudioSourceValues=Readonly<Record<string,number|bigint|string>>;
const INT64_MAX=(1n<<63n)-1n;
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
export function roundHalfEven(value:number):number {
 const floor=Math.floor(value),difference=value-floor;
 return difference>0.5||difference===0.5&&floor%2!==0?floor+1:floor;
}
function applying(filter:string,name:string,failure:AudioSourceFailure,detail:string,reason:string):AudioSourceError {
 return new AudioSourceError(failure,`${detail}; Error applying option '${name}' to filter '${filter}': ${reason}`);
}
/** set_string_number: av_expr_parse_and_eval with the default/max/min/none/all constants, then write_number's range check. */
function numberValue(filter:string,name:string,type:{readonly kind:'double'|'int';readonly min:number;readonly max:number;readonly defaultValue:number;readonly constants?:readonly (readonly [string,number])[]},text:string,numericProfile:ExpressionNumericProfile,flags?:{readonly min:number;readonly max:number},whole=text):number {
 let value:number;
 const unit=type.kind==='int'||flags?type.constants??[]:[],named=unit.find(([constant])=>constant===text);
 if(named)value=named[1];
 else{
  // const_names: the unit's constants, then default/max/min/none/all; av_expr takes the first matching name.
  const names:string[]=[],values:number[]=[];
  for(const [constant,number]of [...unit,['default',type.defaultValue],['max',flags?.max??type.max],['min',flags?.min??type.min],['none',0],['all',-1]] as const)if(!names.includes(constant)){names.push(constant);values.push(number);}
  try{value=compileExpression(text,{numericProfile,constants:names})(Float64Array.from(values));}
  catch{throw applying(filter,name,'invalid',`Unable to parse "${name}" option value "${whole}"`,'Invalid argument');}
 }
 // av_expr_parse_and_eval returns AVERROR(EINVAL) for a NaN result.
 if(Number.isNaN(value))throw applying(filter,name,'invalid',`Unable to parse "${name}" option value "${whole}"`,'Invalid argument');
 if(type.max<value||type.min>value)throw applying(filter,name,'range',`Value ${formatF(value)} for parameter '${name}' out of range [${formatG(type.min)} - ${formatG(type.max)}]`,'Result too large');
 return type.kind==='int'?roundHalfEven(value):value;
}
/** set_string_number for AV_OPT_TYPE_FLAGS: each term is a unit constant (by exact name) or an expression over the unit constants and
 * default/max/min/none/all; a leading '+' ors it into the value written so far, '-' masks it out, no sign replaces it; every write is
 * range checked. */
function flagsValue(filter:string,name:string,type:{readonly min:number;readonly max:number;readonly defaultValue:number;readonly constants:readonly (readonly [string,number])[]},text:string,numericProfile:ExpressionNumericProfile):number {
 let current=type.defaultValue,rest=text;
 for(;;){
  let command='';
  if(rest.startsWith('+')||rest.startsWith('-')){command=rest[0]!;rest=rest.slice(1);}
  const length=rest.search(/[+-]/),term=length<0?rest:rest.slice(0,length);
  // An empty term evaluates the whole remaining text (av_opt_find and av_expr see `val` when no character was copied).
  let value=numberValue(filter,name,{kind:'double',min:-Infinity,max:Infinity,defaultValue:type.defaultValue,constants:type.constants},term===''?rest:term,numericProfile,type,rest);
  // d = intnum | (int64_t)d / intnum & ~(int64_t)d on the unsigned int already written.
  if(command==='+')value=Number(BigInt(current>>>0)|BigInt.asIntN(64,BigInt(Math.trunc(value))));
  else if(command==='-')value=Number(BigInt(current>>>0)&~BigInt.asIntN(64,BigInt(Math.trunc(value))));
  if(type.max<value||type.min>value)throw applying(filter,name,'range',`Value ${formatF(value)} for parameter '${name}' out of range [${formatG(type.min)} - ${formatG(type.max)}]`,'Result too large');
  // write_number: llrint of the double into the int field.
  current=roundHalfEven(value);
  rest=rest.slice(term.length);
  if(term===''||rest==='')return current;
 }
}
/** AV_OPT_TYPE_DURATION: av_parse_time(duration=1), then the microsecond range check. */
function durationValue(filter:string,name:string,type:{readonly min:bigint;readonly max:bigint},text:string):bigint {
 let value:bigint;
 try{value=parseTimeDuration(text);}
 catch(error){
  if(error instanceof TimeRangeError)throw applying(filter,name,'range',`Unable to parse "${name}" option value "${text}" as duration`,'Result too large');
  throw applying(filter,name,'invalid',`Unable to parse "${name}" option value "${text}" as duration`,'Invalid argument');
 }
 if(value<type.min||value>type.max)throw applying(filter,name,'range',`Value ${formatF(Number(value)/1000000)} for parameter '${name}' out of range [${formatG(Number(type.min)/1000000)} - ${formatG(Number(type.max)/1000000)}]`,'Result too large');
 return value;
}
/** set_string_bool for an AV_OPT_TYPE_BOOL in [0, 1]: "auto" is -1, av_match_name's case-insensitive true/false names, otherwise strtol
 * over the whole value (an empty value is 0; an out-of-range long saturates and the int keeps its low 32 bits), then the range check. */
function boolValue(filter:string,name:string,text:string):number {
 const lower=text.toLowerCase();let n:bigint;
 if(text==='auto')n=-1n;
 else if(['true','y','yes','enable','enabled','on'].includes(lower))n=1n;
 else if(['false','n','no','disable','disabled','off'].includes(lower))n=0n;
 else if(text===''||/^[ \t\n\v\f\r]*[+-]?\d+$/.test(text)){
  const parsed=text===''?0n:BigInt(text.trim()),min=-(1n<<63n);
  n=BigInt.asIntN(32,parsed>INT64_MAX?INT64_MAX:parsed<min?min:parsed);
 }else n=-2n;
 if(n<0n||n>1n)throw applying(filter,name,'invalid',`Unable to parse "${name}" option value "${text}" as boolean`,'Invalid argument');
 return Number(n);
}
/**
 * The native-order channel masks av_channel_layout_from_string returns for the forms ported here: a channel_layout_map name, a '+' list of
 * channel_names entries in ascending channel order (parse_channel_list keeps a native order then), and a nonzero strtoull mask
 * (decimal, 0x hexadecimal or leading-zero octal, below 2^64). Other Native forms ('3c', '3C', 'N channels', custom orders, '@' names,
 * ambisonic, USR/AMBI ids) are refused rather than guessed; strings no form accepts fail with EINVAL as natively.
 */
export function audioSourceChannelMask(text:string):bigint {
 const named=channelLayoutMask(text);
 if(named!==null)return named;
 if(/^[A-Z][A-Z0-9]*(\+[A-Z][A-Z0-9]*)*$/.test(text)&&text.split('+').every(part=>channelIdFromName(part)!==null)){
  const ids=text.split('+').map(part=>channelIdFromName(part)!);
  if(ids.every((id,index)=>index===0||id>ids[index-1]!))return ids.reduce((mask,id)=>mask|1n<<BigInt(id),0n);
  throw new AudioSourceError('unsupported',`Channel layout '${text}' is a custom channel order, which is not implemented`);
 }
 let mask:bigint|null=null;
 if(/^0[xX][0-9a-fA-F]+$/.test(text))mask=BigInt(text);
 else if(/^0[0-7]*$/.test(text))mask=text.length>1?BigInt('0o'+text.slice(1)):0n;
 else if(/^[1-9][0-9]*$/.test(text))mask=BigInt(text);
 if(mask!==null&&mask>0n&&mask<1n<<64n)return mask;
 if(/^[0-9]+[cC]$|^[0-9]+ channels|^ambisonic |@|^[+\s]|USR|AMBI|\+/.test(text)||mask!==null)throw new AudioSourceError('unsupported',`Channel layout '${text}' uses a form that is not implemented (implemented: layout names, ascending '+' channel lists and nonzero masks)`);
 throw new AudioSourceError('invalid',`Unable to parse "channel_layout" option value "${text}" as channel layout`);
}
/** AVFilterContext options every filter accepts by name. */
const contextOptions=['thread_type','enable','threads','extra_hw_frames'];
/**
 * process_options for one source: positional values follow the shorthand order (aliases sharing a field skipped) until the first
 * key; each value goes through its AVOption setter. Quoted or escaped values are refused before scanning.
 */
export function parseAudioSourceOptions(filter:string,table:readonly AudioSourceOption[],args:string|null,numericProfile:ExpressionNumericProfile):AudioSourceValues {
 const values:Record<string,number|bigint|string>={};
 for(const option of table)if(!Object.hasOwn(values,option.field))values[option.field]=option.type.defaultValue;
 if(args===null||args==='')return Object.freeze(values);
 if(/['"\\]/.test(args))throw new AudioSourceError('unsupported',`Quoted or escaped ${filter} options are not implemented`);
 const shorthand=table.filter((option,index)=>index===0||table[index-1]!.field!==option.field).map(option=>option.name);
 const pairs=scanTrimOptions(args,shorthand,{noName:rest=>new AudioSourceError('invalid',`No option name near '${rest}'`)});
 for(const {name,value}of pairs){
  const option=table.find(entry=>entry.name===name);
  if(!option){
   if(name==='enable')throw new AudioSourceError('not-implemented-in-ffmpeg',`Timeline ('enable' option) not supported with filter '${filter}'`);
   if(contextOptions.includes(name))throw new AudioSourceError('unsupported',`${filter} option ${name} is not implemented`);
   throw new AudioSourceError('option-not-found',`Error applying option '${name}' to filter '${filter}': Option not found`);
  }
  const type=option.type;
  if(option.readonly)throw new AudioSourceError('invalid',`Error applying option '${name}' to filter '${filter}': Invalid argument`);
  if(type.kind==='double'||type.kind==='int')values[option.field]=numberValue(filter,name,type,value,numericProfile);
  else if(type.kind==='flags')values[option.field]=flagsValue(filter,name,type,value,numericProfile);
  else if(type.kind==='imagesize'){
   if(value!=='none'){
    try{const {width,height}=parseVideoSize(value);values[option.field]=`${width}x${height}`;}
    catch{throw applying(filter,name,'invalid',`Unable to parse "${name}" option value "${value}" as image size`,'Invalid argument');}
   }else values[option.field]='0x0';
  }
  else if(type.kind==='duration')values[option.field]=durationValue(filter,name,type,value);
  else if(type.kind==='bool')values[option.field]=boolValue(filter,name,value);
  else if(type.kind==='chlayout'){audioSourceChannelMask(value);values[option.field]=value;}
  else values[option.field]=value;
 }
 return Object.freeze(values);
}
export {INT64_MAX as AUDIO_SOURCE_INT64_MAX};
