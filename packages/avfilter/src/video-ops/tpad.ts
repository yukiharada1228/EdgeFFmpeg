// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table, format query and configuration adapted from pinned FFmpeg libavfilter/vf_tpad.c (tpad_options,
// query_formats, config_input), the AV_OPT_TYPE_INT, DURATION and COLOR rules of libavutil/opt.c (set_string_number,
// write_number) and libavutil/parseutils.c av_parse_color. See ../../NOTICE and ../../NOTICE-TPAD.
import {scanTrimOptions,trimOptionValue} from '../trim-options.js';
import {padNativePixelFormats,padPixelFormats} from '../video-pad.js';
import {createTpadConverter,tpadCountFits,tpadCounts,tpadNeedsDrawing} from '../video-tpad.js';
import type {TpadMode,TpadSettings,TpadConverterOptions} from '../video-tpad.js';
import {filterColorOption} from './pad.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter} from './descriptor.js';
export type TpadStep={readonly name:'tpad';readonly settings:TpadSettings};
type Field='start'|'stop'|'startMode'|'stopMode'|'startDuration'|'stopDuration'|'color';
/** tpad_options in AVOption order without the mode constants; ff_filter_opt_parse takes the same order as shorthand
 * (start, stop, start_mode, stop_mode, start_duration, stop_duration, color), as the pinned binary confirms. */
const options:readonly (readonly [string,Field])[]=[['start','start'],['stop','stop'],['start_mode','startMode'],['stop_mode','stopMode'],['start_duration','startDuration'],['stop_duration','stopDuration'],['color','color']];
const shorthand=options.map(([name])=>name);
const generic=['enable','threads','thread_type','extra_hw_frames'];
// Native statuses: EINVAL 234, ERANGE 222, AVERROR_OPTION_NOT_FOUND 8. Refusals exit 1.
const native=(message:string,exitCode:number)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
const applying=(name:string,reason:string)=>`Error applying option '${name}' to filter 'tpad': ${reason}`;
const invalid=(name:string)=>native(applying(name,'Invalid argument'),234);
const range=(name:string)=>native(applying(name,'Result too large'),222);
const durationFailures={
 duration:(name:string)=>invalid(name),emptyInteger:(name:string)=>invalid(name),
 nonLiteral:(name:string)=>refusal(`Only duration tpad ${name} values are implemented`),inexact:(name:string)=>refusal(`tpad ${name} beyond 2^53 is not implemented`),
 range:(name:string)=>range(name)
};
/** libavutil/eval.c constants: names Native evaluates instead of failing on them as undefined constants. */
const builtins=['E','PI','PHI','QP2LAMBDA'];
const decimal=/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
/** llrint: round half to even. */
const llrint=(value:number)=>{const floor=Math.floor(value),diff=value-floor;return diff>0.5||diff===0.5&&floor%2!==0?floor+1:floor;};
/**
 * set_string_number then write_number for an AV_OPT_TYPE_INT option: a unit constant by exact name, else the expression
 * with the unit constants and default/max/min/none/all (all is ~0). Decimal literals, those names and the strtod inf/nan
 * spellings are reproduced; other expressions are refused. The double is range checked, then stored with llrint.
 */
function integer(name:string,text:string,minimum:number,maximum:number,fallback:number,constants:ReadonlyMap<string,number>):number{
 if(constants.has(text))return constants.get(text)!;
 const compact=text.replace(/[ \t\n\v\f\r]/g,''),words=new Map([...constants,['default',fallback],['max',maximum],['min',minimum],['none',0],['all',-1]]);
 let value:number;
 if(compact==='')throw invalid(name);
 if(decimal.test(compact))value=Number(compact);
 else if(words.has(compact))value=words.get(compact)!;
 else if(/^[+-]?inf(?:inity)?$/i.test(compact))value=compact.startsWith('-')?-Infinity:Infinity;
 else if(/^[+-]?nan$/i.test(compact))throw invalid(name);
 else if(/^[A-Za-z_]\w*$/.test(compact)&&!builtins.includes(compact))throw invalid(name);
 else throw refusal(`Only numeric tpad ${name} values are implemented`);
 if(maximum<value||minimum>value)throw range(name);
 return llrint(value);
}
const modes:ReadonlyMap<string,number>=new Map([['add',0],['clone',1]]);
/** ff_filter_opt_parse syntax first (syntax errors win), then each option in order, later values overriding earlier ones. */
export function parseTpadOptions(args:string|null):TpadSettings{
 let start=0,stop=0,startMode:TpadMode=0,stopMode:TpadMode=0,startDuration=0n,stopDuration=0n,timeline=false;
 let color:readonly [number,number,number,number]=[0,0,0,255];
 if(args!==null){
  // The graph parser has already removed one quoting level; a second level would need av_get_token again.
  if(/['\\]/.test(args))throw refusal('Quoted or escaped tpad options are not implemented');
  for(const {name,value}of scanTrimOptions(args,shorthand,{noName:rest=>native(`No option name near '${rest}'`,234)})){
   const option=options.find(([candidate])=>candidate===name);
   // fftools filter_opt_apply loads '/<option>' values from files, which is not implemented.
   if(!option&&name.startsWith('/')&&(shorthand.includes(name.slice(1))||generic.includes(name.slice(1))))throw refusal(`tpad option ${name} (loading the value from a file) is not implemented`);
   // tpad has no timeline: filter initialization fails with AVERROR_PATCHWELCOME (exit 176) after every option is applied.
   if(name==='enable'){timeline=true;continue;}
   if(!option){if(generic.includes(name))throw refusal(`tpad generic option ${name} is not implemented`);throw native(applying(name,'Option not found'),8);}
   switch(option[1]){
    case 'start':start=integer(name,value,0,2147483647,0,new Map());break;
    case 'stop':stop=integer(name,value,-1,2147483647,0,new Map());break;
    case 'startMode':startMode=integer(name,value,0,1,0,modes) as TpadMode;break;
    case 'stopMode':stopMode=integer(name,value,0,1,0,modes) as TpadMode;break;
    case 'startDuration':startDuration=trimOptionValue(name,'duration',value,0n,durationFailures);break;
    case 'stopDuration':stopDuration=trimOptionValue(name,'duration',value,0n,durationFailures);break;
    case 'color':color=filterColorOption('tpad',name,value);break;
   }
  }
 }
 if(timeline)throw native("Timeline ('enable' option) not supported with filter 'tpad'",176);
 return Object.freeze({start,stop,startMode,stopMode,startDuration,stopDuration,color:Object.freeze([...color]) as unknown as readonly [number,number,number,number]});
}
const positive=(q:{readonly num:bigint;readonly den:bigint})=>q.num>0n&&q.den>0n;
/**
 * config_input: the output link keeps the input clock. The duration counts need a known positive link frame rate
 * (av_rescale_q of an unknown 1/0 or 0/0 rate is not established), and each count must fit the int field Native stores
 * it in; both are refused before output.
 */
export function tpadClock(settings:TpadSettings,input:VideoRateClock):VideoRateClock{
 if(!positive(input.frameRate)||!positive(input.timeBase))throw refusal('tpad on a link with an unknown or invalid frame rate is not implemented');
 const counts=tpadCounts(settings,input.frameRate);
 if(!tpadCountFits(counts.start,0n)||!tpadCountFits(counts.stop,-1n))throw refusal('tpad durations beyond INT_MAX frames are not implemented');
 return Object.freeze({timeBase:Object.freeze({...input.timeBase}),frameRate:Object.freeze({...input.frameRate})});
}
/** pad_stop -1 after config_input: stop padding never ends. */
export function tpadUnbounded(settings:TpadSettings):boolean{return settings.stopDuration===0n&&settings.stop===-1;}
/**
 * Actor and timed paths of single-input chains only. query_formats negotiates ff_draw_supported_pixel_formats(0) when an
 * add mode draws and every format otherwise; drawing runs only in pad's certified eight-bit formats.
 */
export const tpadOperator=defineVideoOperator<never,TpadStep>({name:'tpad',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['tpad=start=2','tpad=stop=1:stop_mode=clone','tpad=start=1:start_mode=clone:stop=1:color=0x4080c0'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:Object.freeze({name:'tpad' as const,settings:parseTpadOptions(token.options)})}),
 formats:step=>tpadNeedsDrawing(step.settings)?padNativePixelFormats:undefined,
 validate:(pixelFormat,step)=>{if(tpadNeedsDrawing(step.settings)&&!padPixelFormats.includes(pixelFormat))throw refusal(`tpad add mode in pixel format ${pixelFormat} is not implemented`);},
 rateClock:(step,input)=>tpadClock(step.settings,input),
 rateConverter<F>(step:TpadStep,input:VideoRateClock,options:TpadConverterOptions<F>={}):VideoRateConverter<F>{
  const outputClock=tpadClock(step.settings,input),converter=createTpadConverter<F>(step.settings,outputClock,options);
  return Object.assign(converter,{outputClock});
 },
 unbounded:step=>tpadUnbounded(step.settings),
 generates:step=>tpadNeedsDrawing(step.settings),
 stateful:()=>true});
