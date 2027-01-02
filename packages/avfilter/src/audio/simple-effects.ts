// SPDX-License-Identifier: LGPL-2.1-or-later
// Shared support for the acrusher, acontrast, crossfeed, asubboost and aexciter ports: the AVOption syntax with AV_OPT_TYPE_BOOL
// (libavutil/opt.c set_string_bool), the reference-host sin() on every argument and the packed/planar double frame helpers.
// See ../../NOTICE-SIMPLE-EFFECTS and docs/contributing/simple-audio-effects.md.
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {hostSinAll} from './darwin-sin-large.js';
import {AudioFilterError} from './descriptor.js';
import type {AudioFilterProcessOptions} from './descriptor.js';
import {fail,parseModulationArguments} from './modulation.js';
import type {ModulationOption} from './modulation.js';
/** One AVOption: AV_OPT_TYPE_DOUBLE (or FLOAT, rounded by the caller), AV_OPT_TYPE_INT with unit constants, or AV_OPT_TYPE_BOOL. */
export type EffectOption =
  |{readonly name:string;readonly kind:'double';readonly min:number;readonly max:number;readonly defaultValue:number}
  |{readonly name:string;readonly kind:'int';readonly min:number;readonly max:number;readonly defaultValue:number;readonly constants?:Readonly<Record<string,number>>}
  |{readonly name:string;readonly kind:'bool';readonly defaultValue:0|1}
  |{readonly name:string;readonly kind:'string';readonly defaultValue:string};
const trueNames=['true','y','yes','enable','enabled','on'],falseNames=['false','n','no','disable','disabled','off'];
/** set_string_bool: "auto" is -1 (outside [0, 1]); av_match_name compares the names case-insensitively; otherwise strtol must consume the whole
 * value. strtol's leading whitespace is already trimmed by av_get_token, so a signed decimal (or the empty value) is the whole accepted integer form. */
export function parseEffectBool(filter:string,name:string,value:string):0|1{
  const lower=value.toLowerCase();
  if(value!=='auto'){
    if(trueNames.includes(lower))return 1;
    if(falseNames.includes(lower))return 0;
    // strtol on "" consumes nothing and still ends at val + strlen(val), so the empty value is 0; a decimal saturates to the 64-bit long and
    // `int n = strtol(...)` keeps its low 32 bits.
    if(value==='')return 0;
    if(/^[+-]?\d+$/.test(value)){
      const long=BigInt(value),saturated=long>9223372036854775807n?9223372036854775807n:long<-9223372036854775808n?-9223372036854775808n:long;
      const number=Number(BigInt.asIntN(32,saturated));if(number===0||number===1)return number;
    }
  }
  return fail(`Unable to parse "${name}" option value "${value}" as boolean in ${filter}`);
}
/**
 * ff_filter_opt_parse with av_opt_set for every option in AVOption (shorthand) order: doubles through set_string_number (av_expr with
 * default/max/min), ints as unit constants or decimal literals, bools through set_string_bool and strings kept as text. `enable` is refused as
 * unimplemented where native has timeline support and with native's message where it has none; quoting, escaping and generic options are refused.
 */
export function parseEffectOptions(filter:string,text:string,table:readonly EffectOption[],timeline:boolean):Readonly<Record<string,number|string>>{
  const converted:ModulationOption[]=table.map(option=>option.kind==='double'?{name:option.name,min:option.min,max:option.max,defaultValue:option.defaultValue}
    :option.kind==='int'?{name:option.name,min:option.min,max:option.max,defaultValue:option.defaultValue,constants:option.constants??{}}
    :{name:option.name,min:0,max:0,defaultValue:0,text:true});
  const {numbers,strings}=parseModulationArguments(filter,text,converted,timeline),values:Record<string,number|string>={};
  for(const option of table){
    if(option.kind==='bool'){const value=strings[option.name];values[option.name]=value===undefined?option.defaultValue:parseEffectBool(filter,option.name,value);}
    else if(option.kind==='string')values[option.name]=strings[option.name]??option.defaultValue;
    else values[option.name]=numbers[option.name]!;
  }
  return Object.freeze(values);
}
/** The reference host's sin() on every argument (darwin-sin-large.ts): NaN for NaN and the infinities, darwinSin below 2^19, the
 * Payne-Hanek path above. */
export const hostSin=(x:number):number=>hostSinAll(x);
export function checkEffectRate(filter:string,sampleRate:number):void{
  if(!Number.isSafeInteger(sampleRate)||sampleRate<1||sampleRate>2147483647)fail(`${filter} requires a valid sample rate`);
}
/** The first frame's rate, channel count and layout; later frames must match (native reconfigures nothing mid-stream here). */
export interface EffectFormat {readonly sampleRate:number;readonly channels:number;readonly channelLayout:string}
export function checkEffectFrame(filter:string,frame:AudioFrameData,format:EffectFormat|null):EffectFormat{
  if(!Number.isSafeInteger(frame.samples)||frame.samples<0||!Number.isSafeInteger(frame.channels)||frame.channels<1)fail(`Invalid ${filter} input frame`);
  checkEffectRate(filter,frame.sampleRate);
  if(format&&(frame.sampleRate!==format.sampleRate||frame.channels!==format.channels||frame.channelLayout!==format.channelLayout))fail(`${filter} requires a stable input format`);
  return format??{sampleRate:frame.sampleRate,channels:frame.channels,channelLayout:frame.channelLayout};
}
/** Converts a frame to the step's negotiated format, which must be `pinned` (FILTER_SINGLE_SAMPLEFMT / query_formats with one format). */
export function pinnedFrame(filter:string,frame:AudioFrameData,pinned:AudioSampleFormat,options:AudioFilterProcessOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AudioFrameData{
  const target=negotiated(frame.sampleFormat as AudioSampleFormat);
  if(target!==pinned)throw new AudioFilterError(`${filter} cannot work in ${target}`);
  return convertAudioFrame(frame,pinned,options);
}
/** Float64 views over a converted frame's planes (one interleaved plane for dbl, one per channel for dblp). */
export const doublePlanes=(frame:AudioFrameData):Float64Array[]=>frame.planes.map(plane=>new Float64Array(plane.buffer,plane.byteOffset,plane.byteLength>>3));
