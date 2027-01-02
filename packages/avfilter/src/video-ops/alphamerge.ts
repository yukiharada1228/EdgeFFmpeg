// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_alphamerge.c with the FRAMESYNC_DEFINE_CLASS options and
// ff_framesync_init_dualinput/ff_framesync_configure of framesync.c. See ../../NOTICE-KEYING.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import type {FilterToken,FilterPads} from '../filter-topology.js';
import {filterIntegerOption,IntegerOptionRangeError} from '../activation/integer-option.js';
import {filterBoolean} from './options.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
import type {VideoFrameOptions,VideoJoinSync,VideoShape} from './descriptor.js';
import {executableFormat} from './formats.js';
import {checkFrame,ownedCopy,ownedFrame} from './keying-common.js';
export type AlphamergeStep={readonly name:'alphamerge';readonly eofAction:'repeat'|'endall'|'pass';readonly shortest:boolean;readonly repeatlast:boolean};
/** query_formats' main_fmts in declared order; the alpha pad takes gray only. */
export const alphamergePixelFormats:readonly string[]=Object.freeze(['yuva444p','yuva422p','yuva420p','gbrap','rgba','bgra','argb','abgr']);
export const alphamergeAlphaFormats:readonly string[]=Object.freeze(['gray']);
/** The main formats with frame storage here; yuva444p, yuva422p and gbrap are refused at plan time. */
const executable:readonly string[]=Object.freeze(alphamergePixelFormats.filter(executableFormat));
/** ff_fill_rgba_map's alpha byte offset for the packed layouts (config_input_main's is_packed_rgb). */
const alphaOffsets:Readonly<Record<string,number>>=Object.freeze({rgba:3,bgra:3,argb:0,abgr:0});
const native=(message:string,exitCode=234)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
const range=(name:string)=>native(`Error applying option '${name}' to filter 'alphamerge': Result too large`,222);
const unparsable=(name:string,value:string)=>native(`Unable to parse "${name}" option value "${value}"`);
/** alphamerge_options is empty, so there is no shorthand; the framesync child options are set by name. enable=
 * (TIMELINE_INTERNAL), ts_sync_mode=nearest and the generic thread options are refused. */
export function parseAlphamergeOptions(options:string|null):AlphamergeStep{
 let eofAction=0,shortest=false,repeatlast=true;
 for(const {key,value}of filterOptions(options,[],rest=>native(`No option name near '${rest}'`))){
  if(key==='eof_action'){
   try{eofAction=filterIntegerOption(value,{min:0,max:2,defaultValue:0,constants:{repeat:0,endall:1,pass:2}});}
   catch(error){if(error instanceof IntegerOptionRangeError&&!error.notANumber)throw range(key);throw unparsable(key,value);}
  }else if(key==='shortest'||key==='repeatlast'){
   let flag:boolean;try{flag=filterBoolean(value);}catch{throw native(`Unable to parse "${key}" option value "${value}" as boolean`);}
   if(key==='shortest')shortest=flag;else repeatlast=flag;
  }else if(key==='ts_sync_mode'){
   let sync:number;try{sync=filterIntegerOption(value,{min:0,max:1,defaultValue:0,constants:{default:0,nearest:1}});}
   catch(error){if(error instanceof IntegerOptionRangeError&&!error.notANumber)throw range(key);throw unparsable(key,value);}
   if(sync!==0)throw refusal('alphamerge ts_sync_mode=nearest is not implemented');
  }else if(key==='enable')throw refusal('alphamerge timeline (enable) is not implemented');
  else if(['threads','thread_type','extra_hw_frames'].includes(key))throw refusal(`alphamerge generic option ${key} is not implemented`);
  else throw native(`Error applying option '${key}' to filter 'alphamerge': Option not found`,8);
 }
 return Object.freeze({name:'alphamerge',eofAction:(['repeat','endall','pass'] as const)[eofAction]!,shortest,repeatlast});
}
/** ff_framesync_init_dualinput then ff_framesync_configure: main sync 2, EXT_STOP before, EXT_INFINITY after; alpha sync 1,
 * EXT_NULL before, EXT_INFINITY after; repeatlast=0 or eof_action=pass gives the alpha input EXT_NULL after and sync 0;
 * shortest=1 or eof_action=endall gives every input EXT_STOP after. config_output gives the output the main link's time
 * base, frame rate and aspect; event timestamps are main frame timestamps rescaled from the framesync time base, which
 * the 'first' clock reproduces when the framesync time base is the main one; other time base pairs are refused. */
export function alphamergeJoinSync(step:AlphamergeStep):VideoJoinSync{
 let repeatlast=step.repeatlast,eofAction=step.eofAction,shortest=step.shortest;
 if(!repeatlast||eofAction==='pass'){repeatlast=false;eofAction='pass';}
 if(shortest||eofAction==='endall')shortest=true;
 const main={sync:2,before:'stop' as const,after:shortest?'stop' as const:'infinity' as const},alpha={sync:repeatlast?1:0,before:'null' as const,after:shortest?'stop' as const:repeatlast?'infinity' as const:'null' as const};
 return Object.freeze({inputs:Object.freeze([Object.freeze(main),Object.freeze(alpha)]),clock:'first' as const,refuseSyncTimeBase:'alphamerge inputs whose framesync time base differs from the main input time base are not implemented'});
}
/** config_output: equal main and alpha sizes (EINVAL otherwise). */
export function alphamergeGeometry(inputs:readonly VideoShape[]):{readonly width:number;readonly height:number}{
 const [main,alpha]=inputs;if(!main||!alpha||inputs.length!==2)throw refusal('alphamerge takes two inputs');
 if(main.width!==alpha.width||main.height!==alpha.height)throw native(`Input frame sizes do not match (${main.width}x${main.height} vs ${alpha.width}x${alpha.height}).`,234);
 return {width:main.width,height:main.height};
}
/** do_alphamerge on one framesync event: the writable main frame with the alpha frame's luma in its alpha channel (the
 * packed byte at rgba_map[A], or av_image_copy_plane into plane 3); without an alpha frame (EXT_NULL) the main frame
 * passes unchanged. */
export function alphamergeVideoFrames(main:VideoFrameData,alpha:VideoFrameData|null,options:VideoFrameOptions):VideoFrameData{
 options.signal?.throwIfAborted();
 const layout=checkFrame(main,executable,options.maxFrameBytes,'Alphamerge'),owned=ownedCopy(main,layout,options.signal);
 if(!alpha)return ownedFrame(main,owned);
 checkFrame(alpha,alphamergeAlphaFormats,options.maxFrameBytes,'Alphamerge alpha');
 if(alpha.width!==main.width||alpha.height!==main.height)throw new Error('Alphamerge alpha frame differs from the configured link');
 const source=alpha.planes[0]!,sourceStride=alpha.linesizes[0]!,offset=alphaOffsets[layout.pixelFormat];
 if(offset!==undefined){
  const data=owned.planes[0]!,stride=owned.strides[0]!;
  for(let y=0;y<main.height;y++){options.signal?.throwIfAborted();for(let x=0;x<main.width;x++)data[y*stride+x*4+offset]=source[y*sourceStride+x]!;}
 }else{
  const plane=owned.planes[3]!,stride=owned.strides[3]!;
  for(let y=0;y<main.height;y++){options.signal?.throwIfAborted();plane.set(source.subarray(y*sourceStride,y*sourceStride+main.width),y*stride);}
 }
 return ownedFrame(main,owned);
}
const pads=(token:FilterToken):FilterPads<AlphamergeStep>=>({inputs:2,outputs:1,configuration:parseAlphamergeOptions(token.options)});
/** Two-input alphamerge through framesync on the graph, stream, actor and timed paths (no linear path: two inputs).
 * Runtime commands are refused. */
export const alphamergeOperator=defineVideoOperator<AlphamergeStep>({name:'alphamerge',role:'join',paths:['graph','stream','actor','timed'],readsColorProperties:['range'],refusesCommands:true,
 examples:['split[a][b];[a]format=yuva420p[m];[b]format=gray[k];[m][k]alphamerge','split[a][b];[a]format=rgba[m];[b]hflip,format=gray[k];[m][k]alphamerge=shortest=1'],
 parse:pads,
 formats:()=>alphamergePixelFormats,
 inputFormats:(_step,pad)=>pad===1?alphamergeAlphaFormats:undefined,
 geometry:(_step,inputs)=>alphamergeGeometry(inputs),
 combine:(frames,_step,options)=>{const [main,alpha]=frames;if(!main||frames.length!==2)throw new Error('alphamerge requires its main frame');return alphamergeVideoFrames(main,alpha??null,options);},
 joinSync:step=>alphamergeJoinSync(step),
 stateful:()=>true});
