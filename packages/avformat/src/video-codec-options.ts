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
 for(const option of options){const base=option.name.split(':')[0]!,color=['-color_primaries','-color_trc','-colorspace','-color_range'].includes(base);if(!color&&!['-threads','-thread_type'].includes(base)&&!(encoder&&['-pred','-compression_level','-dpi','-dpm','-flags'].includes(base))){retained.push(option);continue;}
  if(!color&&!['-threads','-thread_type'].includes(base)&&encoder&&!['',':v',':v:0',':0'].includes(option.name.slice(base.length)))invalid('Unsupported video encoder stream specifier');
  const previous=dictionary.findIndex(entry=>entry.name===option.name),old=previous<0?null:dictionary[previous]!,value=['-flags','-thread_type'].includes(base)&&/^[+-]/.test(option.value??'')?(old?.value??'')+(option.value??''):option.value;
  if(previous>=0){dictionary[previous]=dictionary[dictionary.length-1]!;dictionary.pop();}dictionary.push({name:option.name,value});
 }
 const filtered:Option[]=[];for(const option of dictionary){if(!matches(option))continue;const name=option.name.split(':')[0]!,previous=filtered.findIndex(entry=>entry.name===name);if(previous>=0){filtered[previous]=filtered[filtered.length-1]!;filtered.pop();}filtered.push({name,value:option.value});}return [...retained,...filtered];
}

/** AVCodecContext thread_count is an int AVOption, evaluated before rounding.
 * The scoped engines execute serially; a count does not allocate host threads. */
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
export function validateVideoEncoderThreads(text:string,profile:ExpressionNumericProfile,codec:string|null,threadType=3):number{
 const count=parseVideoThreadCount(text,profile,'encoder');
 if((threadType&1)!==0&&codec!==null&&['png','qoi','rawvideo','mjpeg','tiff'].includes(codec)&&count>64)invalid('Encoder frame thread count exceeds 64');
 return count;
}

export function parseVideoThreadType(text:string,profile:ExpressionNumericProfile):number{
 return parseAvOptionFlags(text,{frame:1,slice:2,default:3,max:2147483647,min:0,none:0,all:-1},3,profile,{syntax:'Invalid thread type expression',range:'Invalid 32bit thread type flags'});
}
/** AV_OPT_TYPE_INT: unit constants plus default/max/min/none/all, the range
 * checked before llrint's round-half-even, ERANGE as exit 222. */
export function parseAvOptionInt(text:string,constants:Readonly<Record<string,number>>,minimum:number,maximum:number,profile:ExpressionNumericProfile,label:string):number{
 let value:number;
 try{value=compileExpression(text,{numericProfile:profile,constants:Object.keys(constants)})(Float64Array.from(Object.values(constants)));}catch{invalid('Invalid '+label+' expression');}
 if(Number.isNaN(value!))invalid('Invalid '+label+' expression');
 if(value!<minimum||value!>maximum)invalid(label+' out of range',222);
 const lower=Math.floor(value!),fraction=value!-lower,rounded=fraction<.5?lower:fraction>.5?lower+1:lower%2===0?lower:lower+1;return rounded===0?0:rounded;
}
/** AV_OPT_TYPE_FLAGS tokenization, expression evaluation and unsigned storage.
 * constants are the option unit plus default/max/min/none/all; initial is the
 * context value a leading +/- term combines with. */
export function parseAvOptionFlags(text:string,constants:Readonly<Record<string,number>>,initial:number,profile:ExpressionNumericProfile,messages:{readonly syntax:string;readonly range:string}):number{
 const signed=(value:number):bigint=>profile==='linux-x64'?(!Number.isFinite(value)||value>=2**63||value<-(2**63)?-(1n<<63n):BigInt(Math.trunc(value))):Number.isNaN(value)?0n:value>=2**63?(1n<<63n)-1n:value<=-(2**63)?-(1n<<63n):BigInt(Math.trunc(value));
 const round=(value:number)=>{const low=Math.floor(value),fraction=value-low;return fraction<.5?low:fraction>.5?low+1:low%2===0?low:low+1;};
 let at=0,current=initial;
 for(;;){let command='';if(text[at]==='+'||text[at]==='-')command=text[at++]!;let end=at;while(end<text.length&&end-at<255&&text[end]!=='+'&&text[end]!=='-')end++;const length=end-at,term=length?text.slice(at,end):text.slice(at);let value:number;
  try{value=compileExpression(term,{numericProfile:profile,constants:Object.keys(constants)})(Float64Array.from(Object.values(constants)));}catch{invalid(messages.syntax);}
  if(Number.isNaN(value!))invalid(messages.syntax);
  if(command)value=Number(command==='+'?BigInt(current)|signed(value!):BigInt(current)&~signed(value!));
  if(value!< -1.5||value!>4294967295.5||(signed(round(value!*256))&255n)!==0n)invalid(messages.range,222);
  current=Number(BigInt.asUintN(32,signed(round(value!))));at=end;if(length===0||at===text.length)return current;
 }
}
