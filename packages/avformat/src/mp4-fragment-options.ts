// SPDX-License-Identifier: LGPL-2.1-or-later
// movenc.c fragmentation AVOptions (movflags, frag_duration, frag_size, min_frag_duration, fragment_index) parsed as
// libavutil/opt.c set_string_number and write_number do; see ../containers/NOTICE-MOVENC.
import {ExecutionError} from '@edge-ffmpeg/core';
import {MOV_FLAG_NAMES} from '@edge-ffmpeg/containers';
import type {MovFragmentSettings} from '@edge-ffmpeg/containers';

/** A muxer option failure: the muxer log lines, then "Could not write header" with this reason and exit status. */
export interface Mp4MuxerOptionFailure {readonly logged:readonly string[];readonly reason:string;readonly exitCode:number}
export interface Mp4FragmentOptions {readonly settings:MovFragmentSettings;readonly given:boolean;readonly failure:Mp4MuxerOptionFailure|null}
/** The output options this parser owns (the last occurrence of each wins, as in the ffmpeg option dictionary). */
export const MP4_FRAGMENT_OPTIONS:readonly string[]=['-movflags','-frag_duration','-frag_size','-min_frag_duration','-fragment_index'];
const INT_MIN=-2147483648,INT_MAX=2147483647;
const EVAL_CONSTANTS:Readonly<Record<string,number>>={none:0,all:-1};
class OptionFailure extends Error {constructor(readonly failure:Mp4MuxerOptionFailure){super(failure.logged[0]);}}
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};

/** %g of the option bounds as av_log prints them. */
const bound=(value:number)=>value===INT_MAX?'2.14748e+09':value===INT_MIN?'-2.14748e+09':String(value);
function invalid(name:string,value:string,expression:string,rest:string):never{
 throw new OptionFailure({logged:[`Undefined constant or missing '(' in '${expression}'`,`Unable to parse "${name}" option value "${rest}"`,`Error setting option ${name} to value ${value}.`],reason:'Invalid argument',exitCode:234});
}
/** %f of a double as av_log prints it: every integer digit (no exponent form), six decimals, and inf/nan spelled out. */
export function formatFixed(number:number):string{
 if(Number.isNaN(number))return 'nan';
 if(!Number.isFinite(number))return number<0?'-inf':'inf';
 // A double of magnitude 2^53 or more is an integer; BigInt gives its exact decimal expansion as glibc/Darwin printf does.
 if(Number.isInteger(number))return (Object.is(number,-0)?'-':'')+BigInt(number).toString()+'.000000';
 return number.toFixed(6);
}
/** llrint under the default round-to-nearest-even mode, for the magnitudes write_number's flags test reaches (below 2^53). */
function llrint(number:number):number{
 const rounded=Math.round(number);
 return Math.abs(number%1)===0.5?2*Math.round(number/2):rounded;
}
/** (int64_t)d on arm64 (fcvtzs): truncation toward zero, saturating at INT64_MIN/INT64_MAX, NaN to 0. */
function toInt64(number:number):bigint{
 if(Number.isNaN(number))return 0n;
 if(number>=9223372036854775808)return (1n<<63n)-1n;
 if(number< -9223372036854775808)return -(1n<<63n);
 return BigInt(Math.trunc(number));
}
function range(name:string,value:string,number:number,min:number,max:number):void{
 if(number<min||number>max)throw new OptionFailure({logged:[`Value ${formatFixed(number)} for parameter '${name}' out of range [${bound(min)} - ${bound(max)}]`,`Error setting option ${name} to value ${value}.`],reason:'Result too large',exitCode:222});
}
/**
 * av_expr_parse_and_eval for the forms this port evaluates: an optional sign and a decimal integer or a named constant.
 * An undefined name reproduces the Eval error; any other expression is refused as not implemented.
 */
function evaluate(name:string,value:string,expression:string,rest:string,constants:Readonly<Record<string,number>>,defaultValue:number,min:number,max:number):number{
 const match=/^([+-]?)(\d+|[A-Za-z_][A-Za-z0-9_]*)$/.exec(expression);
 if(!match){if(/^[+-]?[A-Za-z_][A-Za-z0-9_]*$/.test(expression)||expression===''||expression==='+'||expression==='-')invalid(name,value,expression,rest);return unsupported(`-${name} expression values are not implemented`);}
 const sign=match[1]==='-'?-1:1,token=match[2]!;
 let number:number;
 if(/^\d+$/.test(token))number=Number(token);
 else if(Object.hasOwn(constants,token))number=constants[token]!;
 else if(token==='default')number=defaultValue;
 else if(token==='max')number=max;
 else if(token==='min')number=min;
 else if(Object.hasOwn(EVAL_CONSTANTS,token))number=EVAL_CONSTANTS[token]!;
 else return invalid(name,value,expression,rest);
 return sign*number;
}
/**
 * set_string_number + write_number for AV_OPT_TYPE_FLAGS (movflags, default 0). A flags option skips the INT_MIN..INT_MAX
 * range test: a '+'/'-' token combines with the stored value read as unsigned int in 64-bit arithmetic
 * (intnum | (int64_t)d, intnum & ~(int64_t)d), the result must pass the 32-bit flags test, and llrint(d) is stored
 * through an int (so 2^31..2^32-1 keep their low 32 bits). Returns the stored int.
 */
export function parseMovFlags(value:string):number{
 const name='movflags';let stored=0,rest=value;
 for(;;){
  let command='';
  if(rest[0]==='+'||rest[0]==='-'){command=rest[0];rest=rest.slice(1);}
  let length=0;while(length<255&&length<rest.length&&rest[length]!=='+'&&rest[length]!=='-')length++;
  const token=length?rest.slice(0,length):rest;
  // av_opt_find on the named constants, else the expression evaluator with the unit's constants (min/max are INT_MIN/INT_MAX).
  let number=Object.hasOwn(MOV_FLAG_NAMES,token)?MOV_FLAG_NAMES[token]!:evaluate(name,value,token,rest,MOV_FLAG_NAMES,0,INT_MIN,INT_MAX);
  if(command){const intnum=BigInt(stored>>>0);number=Number(command==='+'?intnum|toInt64(number):intnum&~toInt64(number));}
  if(number< -1.5||number>0xFFFFFFFF+0.5||((llrint(number*256)%256)+256)%256)throw new OptionFailure({logged:[`Value ${formatFixed(number)} for parameter '${name}' is not a valid set of 32bit integer flags`,`Error setting option ${name} to value ${value}.`],reason:'Result too large',exitCode:222});
  stored=Number(BigInt.asIntN(32,BigInt(llrint(number))));
  rest=rest.slice(length);
  if(!length||!rest.length)return stored;
 }
}
/** set_string_number + write_number for an AV_OPT_TYPE_INT option. */
function parseInt32(name:string,value:string,defaultValue:number,min:number,max:number):number{
 const number=evaluate(name,value,value,value,{},defaultValue,min,max);
 range(name,value,number,min,max);
 return number;
}
/** The fragmentation options of one output; a parse failure is kept for avformat_write_header order. */
export function parseMp4FragmentOptions(options:readonly {readonly name:string;readonly value:string|null}[]):Mp4FragmentOptions{
 const values=new Map<string,string>();for(const option of options)if(MP4_FRAGMENT_OPTIONS.includes(option.name))values.set(option.name.slice(1),option.value??'');
 let movflags=0,fragDuration=0,fragSize=0,minFragDuration=0,fragmentIndex=1,failure:Mp4MuxerOptionFailure|null=null;
 // av_opt_set_dict walks the dictionary in insertion order (first occurrence position, last value).
 const order:string[]=[];for(const option of options){const key=option.name.slice(1);if(MP4_FRAGMENT_OPTIONS.includes(option.name)&&!order.includes(key))order.push(key);}
 try{
  for(const key of order){
   const value=values.get(key)!;
   if(key==='movflags')movflags=parseMovFlags(value);
   else if(key==='frag_duration')fragDuration=parseInt32(key,value,0,0,INT_MAX);
   else if(key==='frag_size')fragSize=parseInt32(key,value,0,0,INT_MAX);
   else if(key==='min_frag_duration')minFragDuration=parseInt32(key,value,0,0,INT_MAX);
   else fragmentIndex=parseInt32(key,value,1,1,INT_MAX);
  }
 }catch(error){if(!(error instanceof OptionFailure))throw error;failure=error.failure;}
 return Object.freeze({settings:Object.freeze({movflags,fragDuration,fragSize,minFragDuration,fragmentIndex}),given:order.length>0,failure});
}
