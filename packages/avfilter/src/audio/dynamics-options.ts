// SPDX-License-Identifier: LGPL-2.1-or-later
// AVOption helpers for the alimiter and compand ports (libavutil/opt.c set_string_number range checks). See ../../NOTICE-ALIMITER.
import {filterOptions} from '../video-syntax.js';
import type {FilterOption} from '../video-syntax.js';
import {AudioFilterError} from './descriptor.js';
/** Plain decimal literals, the subset of av_strtod/sscanf("%lf") input whose value is Number(text) exactly. */
export const audioDecimal=/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
/** ff_filter_opt_parse tokenization (av_opt_get_key_value with av_get_token): positional values fill `shorthand` in order until the first key. */
export function audioOptionList(filter:string,options:string|null,shorthand:readonly string[]):readonly FilterOption[] {
  try{return filterOptions(options,shorthand,rest=>new AudioFilterError(`No ${filter} option name near '${rest}'`));}
  catch(error){if(error instanceof AudioFilterError)throw error;throw new AudioFilterError(`Invalid ${filter} options: ${(error as Error).message}`);}
}
/** AV_OPT_TYPE_DOUBLE from a plain decimal: native also evaluates expressions, SI suffixes and constants, which are refused here. Out-of-range values fail as in native. */
export function audioDoubleOption(filter:string,key:string,value:string,min:number,max:number):number {
  if(!audioDecimal.test(value))throw new AudioFilterError(`${filter} ${key} value '${value}' is not implemented (plain decimal numbers only)`);
  const number=Number(value);
  if(!Number.isFinite(number))throw new AudioFilterError(`${filter} ${key} value '${value}' is not implemented (plain decimal numbers only)`);
  if(number<min||number>max)throw new AudioFilterError(`Value ${number.toFixed(6)} for parameter '${key}' out of range [${min} - ${max}]`);
  return number;
}
