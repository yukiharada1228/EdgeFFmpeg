import {videoOptionMatches} from './video-output/stream-option.js';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {PngEncodeOptions} from '@edge-ffmpeg/avcodec';
import type {Rational} from '@edge-ffmpeg/avutil';
import type {Option} from '@edge-ffmpeg/cli';
export interface PngBackendConfiguration {/** Trusted build-pinned module, supplied by the runtime loader. */readonly module:WebAssembly.Module;/** Native frame-worker metadata profile; decoding itself remains serial. */readonly defaultDecoderThreads?:number}
export type PngCommandEncoderOptions=Pick<PngEncodeOptions,'prediction'|'compressionLevel'|'interlace'|'dpi'|'dpm'|'sampleAspectRatio'|'bitsPerRawSample'>;
const invalid=(message:string):never=>{throw new ExecutionError('invalid-arguments',message,{exitCode:234});};
/** One declared video stream; reject unsupported numeric expressions explicitly. */
export function pngEncoderOption(option:Option,state:PngCommandEncoderOptions):boolean{
 const base=option.name.split(':')[0]!;
 if(!['-pred','-compression_level','-dpi','-dpm','-bits_per_raw_sample','-aspect','-flags'].includes(base))return false;
 if(!['',':v',':v:0',':0'].includes(option.name.slice(base.length)))invalid('Unsupported PNG encoder stream specifier');
 const value=option.value??'';
 const integer=()=>{if(!/^[+-]?\d+$/.test(value))invalid('Unsupported PNG encoder integer syntax');const number=Number(value);if(!Number.isInteger(number)||number< -2147483648||number>2147483647)invalid('PNG encoder integer out of range');return number;};
 const mutable=state as {-readonly [K in keyof PngCommandEncoderOptions]:PngCommandEncoderOptions[K]};
 if(base==='-pred'){
  const names=['none','sub','up','avg','paeth','mixed'],prediction=names.includes(value)?names.indexOf(value):integer();
  if(prediction<0||prediction>5)invalid('Invalid PNG prediction');mutable.prediction=prediction as 0|1|2|3|4|5;
 }else if(base==='-compression_level')mutable.compressionLevel=integer();
 else if(base==='-dpi'||base==='-dpm'){const density=integer();if(density<0||density>65536)invalid('Invalid PNG physical resolution');mutable[base==='-dpi'?'dpi':'dpm']=density;}
 else if(base==='-bits_per_raw_sample'){const bits=integer();if(bits<0)invalid('Invalid PNG significant sample depth');mutable.bitsPerRawSample=bits;}
 else if(base==='-aspect'){
  const match=/^(\d+)(?:[:/](\d+))?$/.exec(value);if(!match)invalid('Unsupported PNG aspect syntax');const num=BigInt(match![1]!),den=BigInt(match![2]??'1');if(num<1n||num>2147483647n||den<1n||den>2147483647n)invalid('Invalid PNG aspect ratio');
  // Store display aspect until dimensions are known; normalized below.
  mutable.sampleAspectRatio={num,den};
 }else{
  const tokens=value.match(/[+-]?[^+-]+/g);if(!tokens||tokens.join('')!==value)invalid('Unsupported PNG flags');
  let interlace=value.startsWith('+')||value.startsWith('-')?state.interlace??false:false;
  for(const token of tokens!){const flag=token.replace(/^[+-]/,'');if(!['ildct','bitexact'].includes(flag))invalid('Unsupported PNG codec flag');if(flag==='ildct')interlace=!token.startsWith('-');}mutable.interlace=interlace;
 }
 return true;
}
export function pngSampleAspect(options:PngCommandEncoderOptions,width:number,height:number,input:Rational={num:0n,den:1n}){
 const dar=options.sampleAspectRatio;if(!dar)return {...input};
 let num=dar.num*BigInt(height),den=dar.den*BigInt(width),a=num,b=den;while(b){const rest=a%b;a=b;b=rest;}num/=a;den/=a;
 if(num>2147483647n||den>2147483647n)invalid('PNG sample aspect exceeds supported rational bounds');return {num,den};
}
export function pngEncoderPixelFormat(pixel:string):string{
 if(['gray','gray8','gray16be','ya8','ya16be','rgb24','rgb48be','rgba','rgba64be','pal8','monob'].includes(pixel))return pixel==='gray8'?'gray':pixel;
 const alternatives:Record<string,string>={bgr24:'rgb24',bgra:'rgba',argb:'rgba',abgr:'rgba',rgb0:'rgb24',bgr0:'rgb24','0rgb':'rgb24','0bgr':'rgb24',rgb555le:'rgb24',rgb565le:'rgb24',rgb444le:'rgb24',gbrp:'rgb24',yuv420p:'rgb24',yuv422p:'rgb24',yuv444p:'rgb24',yuva420p:'rgba',nv12:'rgb24',nv21:'rgb24',rgb8:'rgb24',bgr8:'rgb24',rgb4_byte:'rgb24',bgr4_byte:'rgb24'};
 if(Object.hasOwn(alternatives,pixel))return alternatives[pixel]!;
 throw new ExecutionError('unsupported-command','PNG encoder format negotiation is not implemented: '+pixel);
}

/** AVOption dictionary insertion/replacement and filter_codec_opts behavior.
 * Adapted from pinned fftools/cmdutils.c and libavutil/dict.c (LGPL); see NOTICE-PNG. */
export function resolvePngEncoderOptions(options:readonly Option[]):Option[]{
 const dictionary:Option[]=[],retained:Option[]=[];
 for(const option of options){
  const base=option.name.split(':')[0]!;if(!['-pred','-compression_level','-dpi','-dpm','-flags'].includes(base)){retained.push(option);continue;}
  if(!['',':v',':v:0',':0'].includes(option.name.slice(base.length)))invalid('Unsupported PNG encoder stream specifier');
  const previous=dictionary.findIndex(entry=>entry.name===option.name),old=previous<0?null:dictionary[previous]!,value=base==='-flags'&&/^[+-]/.test(option.value??'')?(old?.value??'')+(option.value??''):option.value;
  if(previous>=0){dictionary[previous]=dictionary[dictionary.length-1]!;dictionary.pop();}dictionary.push({name:option.name,value});
 }
 const filtered:Option[]=[];
 for(const option of dictionary){const name=option.name.split(':')[0]!,previous=filtered.findIndex(entry=>entry.name===name);if(previous>=0){filtered[previous]=filtered[filtered.length-1]!;filtered.pop();}filtered.push({name,value:option.value});}
 return [...retained,...filtered];
}

export function pngDecoderThreadCount(options:readonly Option[],automatic:number):number{
 const dictionary:Option[]=[];
 for(const option of options)if(option.name.split(':')[0]==='-threads'){const at=dictionary.findIndex(entry=>entry.name===option.name);if(at>=0){dictionary[at]=dictionary[dictionary.length-1]!;dictionary.pop();}dictionary.push(option);}
 let text:string|undefined;try{for(const option of dictionary)if(videoOptionMatches(option.name))text=option.value??'';}catch{invalid('Unsupported PNG decoder thread selector');}
 if(text===undefined)return automatic;
 if(text!=='auto'&&!/^\+?\d+$/.test(text))invalid('Invalid PNG decoder thread count');
 const count=text==='auto'?0:Number(text);if(!Number.isInteger(count)||count<0||count>512)invalid('Invalid PNG decoder thread count');
 return count||automatic;
}
