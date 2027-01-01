// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table, framesync options and configuration adapted from pinned FFmpeg libavfilter/vf_blend.c (blend_options,
// config_params, config_output, blend_frame_for_dualinput, tblend_filter_frame), framesync.c (framesync_options,
// ff_framesync_init_dualinput, ff_framesync_configure) and the AV_OPT_TYPE_INT/DOUBLE rules of libavutil/opt.c
// (set_string_number, write_number). See ../../NOTICE-BLEND.
import {compileExpression,videoStoragePixelFormat} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import type {FilterToken,FilterPads} from '../filter-topology.js';
import {filterBoolean} from './options.js';
import {filterIntegerOption,IntegerOptionRangeError} from '../activation/integer-option.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
import type {VideoJoinSync,VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
import {blendKernels,blendModeConstants,blendModes,blendPixelFormats,blendStorageFormats,blendVideoFrames,copyBlendFrame,VideoBlendError} from '../video-blend.js';
import type {BlendComponent,BlendComponents,BlendKernels} from '../video-blend.js';
import {createTblendConverter} from '../video-tblend.js';
type Name='blend'|'tblend';
/** Parsed blend options: the four components after config_params and, for blend, the framesync options. */
export type BlendSettings={readonly components:BlendComponents};
export type BlendStep={readonly name:'blend';readonly settings:BlendSettings;readonly eofAction:'repeat'|'endall'|'pass';readonly shortest:boolean;readonly repeatlast:boolean};
export type TblendStep={readonly name:'tblend';readonly settings:BlendSettings};
const native=(message:string,exitCode=234)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
const range=(name:string,filter:Name)=>native(`Error applying option '${name}' to filter '${filter}': Result too large`,222);
const unparsable=(name:string,value:string)=>native(`Unable to parse "${name}" option value "${value}"`);
/** blend_options in table order without the constants: ff_filter_opt_parse takes them as the shorthand order. */
const shorthand=['c0_mode','c1_mode','c2_mode','c3_mode','all_mode','c0_expr','c1_expr','c2_expr','c3_expr','all_expr','c0_opacity','c1_opacity','c2_opacity','c3_opacity','all_opacity'] as const;
const generic=['threads','thread_type','extra_hw_frames'];
const maxMode=blendModes.length-1;
/** AV_OPT_TYPE_INT with the "mode" unit: a constant by name or an expression over the constants, range-checked, llrint. */
function mode(value:string,name:string,minimum:number,filter:Name,fallback:number):number{
 try{return filterIntegerOption(value,{min:minimum,max:maxMode,defaultValue:fallback,constants:blendModeConstants});}
 catch(error){if(error instanceof IntegerOptionRangeError&&!error.notANumber)throw range(name,filter);throw unparsable(name,value);}
}
/** AV_OPT_TYPE_DOUBLE in [0, 1]: the expression with default/max/min/none/all; NaN is EINVAL, out of range ERANGE. */
function opacity(value:string,name:string,filter:Name):number{
 const constants={default:1,max:1,min:0,none:0,all:-1};let result:number;
 try{result=compileExpression(value,{numericProfile:'linux-x64',constants:Object.keys(constants)})(Float64Array.from(Object.values(constants)));}
 catch{throw unparsable(name,value);}
 if(Number.isNaN(result))throw unparsable(name,value);
 if(result<0||result>1)throw range(name,filter);
 return result+0;
}
/** ff_filter_opt_parse over blend_options (and, for blend, the framesync child options by name), then config_params:
 * all_mode >= 0 replaces every component mode and all_opacity < 1 every component opacity. */
function parse(options:string|null,filter:Name){
 const modes=[0,0,0,0],opacities=[1,1,1,1];let allMode=-1,allOpacity=1,eofAction=0,shortest=false,repeatlast=true;
 if(options!==null&&/['\\]/.test(options))throw refusal(`Quoted or escaped ${filter} options are not implemented`);
 for(const option of filterOptions(options,shorthand,rest=>native(`No option name near '${rest}'`))){
  const {key,value}=option,component=/^c([0-3])_(mode|opacity|expr)$/.exec(key);
  if(component){const index=Number(component[1]);
   if(component[2]==='mode')modes[index]=mode(value,key,0,filter,0);
   else if(component[2]==='opacity')opacities[index]=opacity(value,key,filter);
   else throw refusal(`${filter} expressions (${key}) are not implemented`);
   continue;
  }
  switch(key){
   case 'all_mode':allMode=mode(value,key,-1,filter,-1);break;
   case 'all_opacity':allOpacity=opacity(value,key,filter);break;
   case 'all_expr':throw refusal(`${filter} expressions (all_expr) are not implemented`);
   case 'enable':throw refusal(`${filter} timeline (enable) is not implemented`);
   default:
    if(filter==='blend'&&key==='eof_action'){
     try{eofAction=filterIntegerOption(value,{min:0,max:2,defaultValue:0,constants:{repeat:0,endall:1,pass:2}});}
     catch(error){if(error instanceof IntegerOptionRangeError&&!error.notANumber)throw range(key,filter);throw unparsable(key,value);}
    }else if(filter==='blend'&&(key==='shortest'||key==='repeatlast')){
     let flag:boolean;try{flag=filterBoolean(value);}catch{throw native(`Unable to parse "${key}" option value "${value}" as boolean`);}
     if(key==='shortest')shortest=flag;else repeatlast=flag;
    }else if(filter==='blend'&&key==='ts_sync_mode'){
     let sync:number;try{sync=filterIntegerOption(value,{min:0,max:1,defaultValue:0,constants:{default:0,nearest:1}});}
     catch(error){if(error instanceof IntegerOptionRangeError&&!error.notANumber)throw range(key,filter);throw unparsable(key,value);}
     if(sync!==0)throw refusal('blend ts_sync_mode=nearest is not implemented');
    }else if(generic.includes(key))throw refusal(`${filter} generic option ${key} is not implemented`);
    else throw native(`Error applying option '${key}' to filter '${filter}': Option not found`,8);
  }
 }
 const components=[0,1,2,3].map(index=>Object.freeze({mode:blendModes[allMode>=0?allMode:modes[index]!]!,opacity:allOpacity<1?allOpacity:opacities[index]!})) as unknown as BlendComponents;
 return {settings:Object.freeze({components:Object.freeze(components)}),eofAction:(['repeat','endall','pass'] as const)[eofAction]!,shortest,repeatlast};
}
export function parseBlendOptions(options:string|null):BlendStep{
 const {settings,eofAction,shortest,repeatlast}=parse(options,'blend');
 return Object.freeze({name:'blend' as const,settings,eofAction,shortest,repeatlast});
}
export function parseTblendOptions(options:string|null):TblendStep{return Object.freeze({name:'tblend' as const,settings:parse(options,'tblend').settings});}
/**
 * ff_framesync_init_dualinput then ff_framesync_configure: top sync 2, EXT_STOP before, EXT_INFINITY after; bottom sync 1,
 * EXT_NULL before, EXT_INFINITY after; repeatlast=0 or eof_action=pass gives the bottom EXT_NULL after and sync 0; shortest=1
 * or eof_action=endall gives every input EXT_STOP after. config_output gives the output the framesync time base, which is
 * top's whenever the bottom is not synchronized or its time base is an integer multiple of top's; other time base pairs
 * are refused (checkJoinClock), so the * output takes top's clock ('first'): top's time base, frame rate and frame durations.
 */
export function blendJoinSync(step:BlendStep):VideoJoinSync{
 let repeatlast=step.repeatlast,eofAction=step.eofAction,shortest=step.shortest;
 if(!repeatlast||eofAction==='pass'){repeatlast=false;eofAction='pass';}
 if(shortest||eofAction==='endall')shortest=true;
 const top={sync:2,before:'stop' as const,after:shortest?'stop' as const:'infinity' as const},bottom={sync:repeatlast?1:0,before:'null' as const,after:shortest?'stop' as const:repeatlast?'infinity' as const:'null' as const};
 return Object.freeze({inputs:Object.freeze([Object.freeze(top),Object.freeze(bottom)]),clock:'first' as const,refuseSyncTimeBase:'blend inputs whose framesync time base differs from the top input time base are not implemented'});
}
const planError=(error:unknown)=>error instanceof VideoBlendError?refusal(error.message):error;
/** The eight-bit storage check both operators run on the negotiated format. */
function storage(pixelFormat:string,filter:Name):void{
 if(!blendStorageFormats.includes(videoStoragePixelFormat(pixelFormat)))throw refusal(`${filter} in pixel format ${pixelFormat} is not implemented`);
}
const kernels=new WeakMap<BlendSettings,BlendKernels>();
const kernelsOf=(settings:BlendSettings)=>{let known=kernels.get(settings);if(!known){known=blendKernels(settings.components);kernels.set(settings,known);}return known;};
function blendPads(token:FilterToken):FilterPads<BlendStep>{return {inputs:2,outputs:1,configuration:parseBlendOptions(token.options)};}
/** Two-input blend through framesync on the graph, stream, actor and timed paths. */
export const blendOperator=defineVideoOperator<BlendStep>({name:'blend',role:'join',paths:['graph','stream','actor','timed'],
 examples:['split,blend=all_mode=average','split[a][b];[b]hflip[c];[a][c]blend=c0_mode=difference:c1_mode=screen:all_opacity=0.5'],
 parse:blendPads,
 formats:()=>blendPixelFormats,
 geometry:(_step,inputs)=>{
  const [top,bottom]=inputs;if(!top||!bottom||inputs.length!==2)throw refusal('blend takes two inputs');
  if(top.width!==bottom.width||top.height!==bottom.height)throw native(`First input link top parameters (size ${top.width}x${top.height}) do not match the corresponding second input link bottom parameters (size ${bottom.width}x${bottom.height})`);
  storage(top.format,'blend');return {width:top.width,height:top.height};
 },
 combine:(frames,step,options)=>{
  const [top,bottom]=frames;if(!top||frames.length!==2)throw new VideoBlendError('blend requires its top frame');
  try{return bottom?blendVideoFrames(top,bottom,kernelsOf(step.settings),options):copyBlendFrame(top,options);}catch(error){throw planError(error);}
 },
 joinSync:step=>blendJoinSync(step),
 refusesCommands:true,stateful:()=>true});
/** tblend keeps its input clock (config_output copies the top link's time base and frame rate). */
function tblendClock(input:VideoRateClock):VideoRateClock{
 if(!(input.timeBase.num>0n&&input.timeBase.den>0n))throw refusal('tblend on a link with an invalid time base is not implemented');
 return Object.freeze({timeBase:Object.freeze({...input.timeBase}),frameRate:Object.freeze({...input.frameRate})});
}
/** tblend on the actor and timed paths of single-input chains: each frame after the first is blended (top) with the
 * previous one (bottom); the first frame only becomes the previous frame. */
export const tblendOperator=defineVideoOperator<never,TblendStep>({name:'tblend',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['tblend','tblend=all_mode=difference','format=gbrp,tblend=c0_mode=multiply:all_opacity=0.5'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:parseTblendOptions(token.options)}),
 formats:()=>blendPixelFormats,
 validate:pixelFormat=>storage(pixelFormat,'tblend'),
 rateClock:(_step,input)=>tblendClock(input),
 rateConverter<F>(step:TblendStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
  const outputClock=tblendClock(input);
  return Object.assign(createTblendConverter<F>(kernelsOf(step.settings),options),{outputClock});
 },
 stateful:()=>true});
export type {BlendComponent};
