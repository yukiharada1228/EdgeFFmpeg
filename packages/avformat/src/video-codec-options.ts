// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped AVOption dictionary/selector semantics from cmdutils.c/dict.c; see NOTICE-PNG.
import {ExecutionError} from '@edge-ffmpeg/core';
import {compileExpression} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import type {Option} from '@edge-ffmpeg/cli';
import {videoOptionMatches} from './video-output/stream-option.js';
const invalid=(message:string,exitCode=234):never=>{throw new ExecutionError('invalid-arguments',message,{exitCode});};
function matches(option:Option):boolean{
 const specifier=option.name.slice(option.name.indexOf(':')+1);if(option.name.includes(':')&&specifier.startsWith('m:')){const parts=specifier.split(':');if(parts.length<2||parts.length>3||parts.some(part=>!part))invalid('Invalid video codec stream selector');return false;}
 try{return videoOptionMatches(option.name);}catch{return invalid('Invalid video codec stream selector');}
}
/** Native AVDictionary exact-key replacement swaps the last entry into the
 * removed slot. Filter matching only afterwards; ignored selectors never parse
 * their values. Related codec options share the same dictionary order. */
export function resolveVideoCodecOptions(options:readonly Option[],encoder:boolean):Option[]{
 const dictionary:Option[]=[],retained:Option[]=[];
 for(const option of options){const base=option.name.split(':')[0]!,color=['-color_primaries','-color_trc','-colorspace','-color_range'].includes(base);if(!color&&base!=='-threads'&&!(encoder&&['-pred','-compression_level','-dpi','-dpm','-flags'].includes(base))){retained.push(option);continue;}
  if(!color&&base!=='-threads'&&encoder&&!['',':v',':v:0',':0'].includes(option.name.slice(base.length)))invalid('Unsupported video encoder stream specifier');
  const previous=dictionary.findIndex(entry=>entry.name===option.name),old=previous<0?null:dictionary[previous]!,value=base==='-flags'&&/^[+-]/.test(option.value??'')?(old?.value??'')+(option.value??''):option.value;
  if(previous>=0){dictionary[previous]=dictionary[dictionary.length-1]!;dictionary.pop();}dictionary.push({name:option.name,value});
 }
 const filtered:Option[]=[];for(const option of dictionary){if(!matches(option))continue;const name=option.name.split(':')[0]!,previous=filtered.findIndex(entry=>entry.name===name);if(previous>=0){filtered[previous]=filtered[filtered.length-1]!;filtered.pop();}filtered.push({name,value:option.value});}return [...retained,...filtered];
}

/** AVCodecContext thread_count is an int AVOption, evaluated before rounding.
 * The scoped image engines execute serially; a count does not allocate host threads. */
export function parseVideoThreadCount(text:string,profile:ExpressionNumericProfile,role:'decoder'|'encoder'='decoder'):number{
 let value:number;const constants={auto:0,default:1,min:0,max:2147483647,none:0,all:-1};
 try{value=compileExpression(text,{numericProfile:profile,constants:Object.keys(constants)})(Float64Array.from(Object.values(constants)));}catch{invalid('Invalid '+role+' thread count expression');}
 if(Number.isNaN(value!))invalid('Invalid '+role+' thread count expression');
 if(value!<0||value!>2147483647)invalid(role+' thread count out of range',222);
 const lower=Math.floor(value!),fraction=value!-lower,rounded=fraction<.5?lower:fraction>.5?lower+1:lower%2===0?lower:lower+1;return rounded===0?0:rounded;
}

export const parseVideoDecoderThreads=(text:string,profile:ExpressionNumericProfile)=>parseVideoThreadCount(text,profile,'decoder');

/** frame_thread_encoder.c rejects more than 64 workers before allocation.
 * Copy contexts and the non-frame-threaded bitmap encoders only validate the
 * AVOption value. Execution remains serial in this runtime. */
export function validateVideoEncoderThreads(text:string,profile:ExpressionNumericProfile,codec:string|null):number{
 const count=parseVideoThreadCount(text,profile,'encoder');
 if(codec!==null&&['png','qoi','rawvideo'].includes(codec)&&count>64)invalid('Encoder frame thread count exceeds 64');
 return count;
}
