// SPDX-License-Identifier: LGPL-2.1-or-later
// Option scanning for trim and atrim, adapted from pinned FFmpeg libavfilter/avfilter.c
// ff_filter_opt_parse, libavutil/opt.c av_opt_get_key_value and libavfilter/trim.c COMMON_OPTS.
// See ../NOTICE-ATRIM and ../NOTICE-TRIM.
import {parseTimeDuration,TimeRangeError} from '@edge-ffmpeg/avutil';
export type TrimOptionKind='duration'|'integer';
/** One AVOption of a trim filter: name, target field and kind, in AVOption order. */
export type TrimOptionSpec<F extends string>=readonly [name:string,field:F,kind:TrimOptionKind];
export interface TrimOptionPair {readonly name:string;readonly value:string}
/** Errors of one filter; each filter keeps its own messages and exit codes. */
export interface TrimOptionFailures {
 /** A positional value after the shorthand options or after a key. */
 noName(rest:string):Error;
 /** av_parse_time rejected a duration with EINVAL; its ERANGE goes to range. */
 duration(name:string,text:string):Error;
 /** An empty integer value (av_expr_parse_and_eval fails on it). */
 emptyInteger(name:string):Error;
 /** An integer value that is not a decimal literal: native evaluates it as an expression. */
 nonLiteral(name:string):Error;
 /** An integer literal beyond 2^53, which native's double evaluation does not keep exactly. */
 inexact(name:string):Error;
 /** A value outside the AVOption range, or a duration overflowing int64 microseconds (av_parse_time ERANGE). */
 range(name:string):Error;
}
const WHITESPACE=' \n\t\r',MIN=-(1n<<63n),MAX=(1n<<63n)-1n,EXACT=1n<<53n;
/** libavutil opt.c is_key_char. */
const keyChar=(c:string|undefined)=>c!==undefined&&/^[A-Za-z0-9\-_/.]$/.test(c);
/** Shorthand order: AVOption order with the aliases that share a field skipped, as ff_filter_opt_parse skips equal offsets. */
export function trimShorthand<F extends string>(options:readonly TrimOptionSpec<F>[]):readonly string[]{
 return options.filter(([,field],index)=>index===0||options[index-1]![1]!==field).map(([name])=>name);
}
/**
 * Syntax pass of ff_filter_opt_parse: positional values follow the shorthand order until the first key.
 * Each pair is read like av_opt_get_key_value: get_key skips whitespace around the key, and av_get_token trims
 * whitespace around the value. A separator ending the arguments ends parsing without another option.
 * Quotes and escapes are refused by the caller before this pass.
 */
export function scanTrimOptions(args:string,shorthand:readonly string[],failures:Pick<TrimOptionFailures,'noName'>):TrimOptionPair[]{
 const pairs:TrimOptionPair[]=[];let at=0,index=0,positional=true;
 while(at<args.length){
  const implicit=positional?shorthand[index++]:undefined;
  // get_key: [whitespace] key characters [whitespace] '='; on failure the value starts where the pair does.
  let cursor=at;while(cursor<args.length&&WHITESPACE.includes(args[cursor]!))cursor++;
  const keyStart=cursor;while(keyChar(args[cursor]))cursor++;
  const keyEnd=cursor;while(cursor<args.length&&WHITESPACE.includes(args[cursor]!))cursor++;
  let name:string,valueStart:number;
  if(args[cursor]==='='){positional=false;name=args.slice(keyStart,keyEnd);valueStart=cursor+1;}
  else{if(implicit===undefined)throw failures.noName(args.slice(at));name=implicit;valueStart=at;}
  // av_get_token up to ':', trimmed on both sides.
  const separator=args.indexOf(':',valueStart),valueEnd=separator<0?args.length:separator;
  pairs.push(Object.freeze({name,value:args.slice(valueStart,valueEnd).replace(/^[ \n\t\r]+|[ \n\t\r]+$/g,'')}));
  at=separator<0?args.length:separator+1;
 }
 return pairs;
}
/** AV_OPT_TYPE_DURATION through av_parse_time; AV_OPT_TYPE_INT64 for exact decimal literals only. */
export function trimOptionValue(name:string,kind:TrimOptionKind,text:string,minimum:bigint|undefined,failures:Omit<TrimOptionFailures,'noName'>):bigint{
 let parsed:bigint;
 if(kind==='duration'){
  try{parsed=parseTimeDuration(text);}catch(error){throw error instanceof TimeRangeError?failures.range(name):failures.duration(name,text);}
 }else{
  if(text==='')throw failures.emptyInteger(name);
  if(!/^[+-]?\d+$/.test(text))throw failures.nonLiteral(name);
  parsed=BigInt(text);
  if(parsed< -EXACT||parsed>EXACT)throw failures.inexact(name);
 }
 if(parsed<(minimum??MIN)||parsed>MAX)throw failures.range(name);
 return parsed;
}
