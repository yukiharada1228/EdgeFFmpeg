// SPDX-License-Identifier: LGPL-2.1-or-later
// Option tables of pinned FFmpeg libavfilter/f_loop.c (loop_options, aloop_options) read through ff_filter_opt_parse and
// the AV_OPT_TYPE_INT, INT64 and DURATION rules of libavutil/opt.c (set_string_number, write_number). See ../NOTICE-LOOP.
import {scanTrimOptions,trimOptionValue} from './trim-options.js';
/** loop_options / aloop_options as stored: loop (INT), size (INT64), start (INT64), time (DURATION, INT64_MAX when unset). */
export interface LoopOptionValues {readonly loop:number;readonly size:number;readonly start:bigint;readonly time:bigint}
export interface LoopOptionFailures {
 /** ff_filter_opt_parse: a value after the four shorthand options or after a key. */
 noName(rest:string):Error;
 /** AVERROR_OPTION_NOT_FOUND for an unknown option name. */
 notFound(name:string):Error;
 /** EINVAL: an unparsable value. */
 invalid(name:string):Error;
 /** ERANGE: a value outside the AVOption range. */
 range(name:string):Error;
 /** A form Native accepts that is not implemented here (expressions, quoting, generic options, files). */
 refusal(message:string):Error;
 /** The timeline option, which both filters reject after their options are applied. */
 timeline():Error;
}
const INT64_MAX=(1n<<63n)-1n,INT64_MAX_DOUBLE=2**63;
const shorthand=['loop','size','start','time'] as const;
const generic=['threads','thread_type','extra_hw_frames'];
/** libavutil/eval.c constants: names Native evaluates instead of failing on them as undefined constants. */
const builtins=['E','PI','PHI','QP2LAMBDA'];
const decimal=/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
/** llrint: round half to even. */
function llrint(value:number):bigint{const floor=Math.floor(value),diff=value-floor;return BigInt(diff>0.5||diff===0.5&&floor%2!==0?floor+1:floor);}
/**
 * set_string_number then write_number for an INT or INT64 option without unit constants: the expression with
 * default/max/min/none/all (all is ~0). Decimal literals, those names and the strtod inf/nan spellings are reproduced;
 * other expressions are refused. The double is range checked, then stored with llrint (an INT64 equal to (double)INT64_MAX
 * stores INT64_MAX).
 */
function integer(filter:string,name:string,text:string,minimum:number,maximum:number,fallback:number,int64:boolean,failures:LoopOptionFailures):bigint{
 const compact=text.replace(/[ \t\n\v\f\r]/g,''),words=new Map([['default',fallback],['max',maximum],['min',minimum],['none',0],['all',-1]]);
 let value:number;
 if(compact==='')throw failures.invalid(name);
 if(decimal.test(compact))value=Number(compact);
 else if(words.has(compact))value=words.get(compact)!;
 else if(/^[+-]?inf(?:inity)?$/i.test(compact))value=compact.startsWith('-')?-Infinity:Infinity;
 else if(/^[+-]?nan$/i.test(compact))throw failures.invalid(name);
 else if(/^[A-Za-z_]\w*$/.test(compact)&&!builtins.includes(compact))throw failures.invalid(name);
 else throw failures.refusal(`Only numeric ${filter} ${name} values are implemented`);
 if(maximum<value||minimum>value)throw failures.range(name);
 if(int64&&value===INT64_MAX_DOUBLE)return INT64_MAX;
 return llrint(value);
}
/**
 * ff_filter_opt_parse syntax first (syntax errors win), then each option in order, later values overriding earlier ones;
 * shorthand follows the AVOption order loop, size, start, time. size is limited to INT16_MAX frames (loop) or INT32_MAX
 * samples (aloop).
 */
export function parseLoopOptions(filter:'loop'|'aloop',args:string|null,failures:LoopOptionFailures):LoopOptionValues{
 const sizeMax=filter==='loop'?32767:2147483647;
 let loop=0,size=0,start=0n,time=INT64_MAX,timeline=false;
 if(args!==null){
  // The graph parser has already removed one quoting level; a second level would need av_get_token again.
  if(/['\\]/.test(args))throw failures.refusal(`Quoted or escaped ${filter} options are not implemented`);
  for(const {name,value}of scanTrimOptions(args,shorthand,{noName:failures.noName})){
   // fftools filter_opt_apply loads '/<option>' values from files, which is not implemented.
   if(name.startsWith('/')&&([...shorthand,...generic,'enable'] as string[]).includes(name.slice(1)))throw failures.refusal(`${filter} option ${name} (loading the value from a file) is not implemented`);
   if(name==='enable'){timeline=true;continue;}
   if(generic.includes(name))throw failures.refusal(`${filter} generic option ${name} is not implemented`);
   switch(name){
    case 'loop':loop=Number(integer(filter,name,value,-1,2147483647,0,false,failures));break;
    case 'size':size=Number(integer(filter,name,value,0,sizeMax,0,true,failures));break;
    case 'start':start=integer(filter,name,value,-1,INT64_MAX_DOUBLE,0,true,failures);break;
    case 'time':time=trimOptionValue(name,'duration',value,undefined,{duration:()=>failures.invalid(name),emptyInteger:()=>failures.invalid(name),nonLiteral:()=>failures.invalid(name),inexact:()=>failures.invalid(name),range:()=>failures.range(name)});break;
    default:throw failures.notFound(name);
   }
  }
 }
 // Neither filter supports the timeline: initialization fails with AVERROR_PATCHWELCOME after every option is applied.
 if(timeline)throw failures.timeline();
 return Object.freeze({loop,size,start,time});
}
