// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table, format query and configuration adapted from pinned FFmpeg libavfilter/yadif_common.c (ff_yadif_options,
// ff_yadif_config_output_common), libavfilter/vf_yadif.c (pix_fmts, config_output) and the AV_OPT_TYPE_INT rules of
// libavutil/opt.c (set_string_number, write_number). See ../../NOTICE and ../../NOTICE-YADIF.
import {scanTrimOptions} from '../trim-options.js';
import {createYadifConverter,yadifClock,yadifGeometry,yadifStorageFormats} from '../video-yadif.js';
import type {YadifConverterOptions,YadifDeint,YadifMode,YadifParity,YadifSettings} from '../video-yadif.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter} from './descriptor.js';
import {requireFieldFlags} from './field-flags.js';
export type YadifStep={readonly name:'yadif';readonly settings:YadifSettings};
type Field='mode'|'parity'|'deint';
/** An AV_OPT_TYPE_INT option of a YADIFContext filter: name, minimum, maximum, default and its unit constants. */
export type YadifOptionTable=readonly (readonly [Field,number,number,number,ReadonlyMap<string,number>])[];
/** ff_yadif_options in AVOption order; ff_filter_opt_parse takes the same order as shorthand (mode, parity, deint). */
const options:YadifOptionTable=[
 ['mode',0,3,0,new Map([['send_frame',0],['send_field',1],['send_frame_nospatial',2],['send_field_nospatial',3]])],
 ['parity',-1,1,-1,new Map([['tff',0],['bff',1],['auto',-1]])],
 ['deint',0,1,0,new Map([['all',0],['interlaced',1]])]
];
const generic=['threads','thread_type','extra_hw_frames'];
// Native statuses: EINVAL 234, ERANGE 222, AVERROR_OPTION_NOT_FOUND 8. Refusals exit 1.
const native=(message:string,exitCode:number)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
/** libavutil/eval.c constants: names Native evaluates instead of failing on them as undefined constants. */
const builtins=['E','PI','PHI','QP2LAMBDA'];
const decimal=/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
/** llrint: round half to even. */
const llrint=(value:number)=>{const floor=Math.floor(value),diff=value-floor;return diff>0.5||diff===0.5&&floor%2!==0?floor+1:floor;};
/**
 * set_string_number then write_number for an AV_OPT_TYPE_INT option: a unit constant by exact name, else the expression
 * with the unit constants and default/max/min/none/all. Decimal literals, those names and the strtod inf/nan spellings
 * are reproduced; other expressions (send_field+1) are refused. The double is range checked, then stored with llrint.
 */
function integer(filter:string,name:string,text:string,minimum:number,maximum:number,fallback:number,constants:ReadonlyMap<string,number>):number{
 const applying=(reason:string)=>`Error applying option '${name}' to filter '${filter}': ${reason}`;
 if(constants.has(text))return constants.get(text)!;
 const compact=text.replace(/[ \t\n\v\f\r]/g,''),words=new Map([['default',fallback],['max',maximum],['min',minimum],['none',0],['all',-1],...constants]); // av_expr takes the first const_names match and the unit constants come first, so they shadow the generic names
 let value:number;
 if(compact==='')throw native(applying('Invalid argument'),234);
 if(decimal.test(compact))value=Number(compact);
 else if(words.has(compact))value=words.get(compact)!;
 else if(/^[+-]?inf(?:inity)?$/i.test(compact))value=compact.startsWith('-')?-Infinity:Infinity;
 else if(/^[+-]?nan$/i.test(compact))throw native(applying('Invalid argument'),234);
 else if(/^[A-Za-z_]\w*$/.test(compact)&&!builtins.includes(compact))throw native(applying('Invalid argument'),234);
 else throw refusal(`Only numeric or named ${filter} ${name} values are implemented`);
 if(maximum<value||minimum>value)throw native(applying('Result too large'),222);
 // llrint(-0.0) is the int 0.
 return llrint(value)+0;
}
/** ff_filter_opt_parse syntax first (syntax errors win), then each option in order, later values overriding earlier ones. */
export function parseYadifOptions(args:string|null):YadifSettings{
 const values=parseYadifCommonOptions('yadif',options,args);
 return Object.freeze({mode:values.mode as YadifMode,parity:values.parity as YadifParity,deint:values.deint as YadifDeint});
}
/** The option parsing of parseYadifOptions for any filter on YADIFContext with its own table (vf_bwdif.c bwdif_options). */
export function parseYadifCommonOptions(filter:string,table:YadifOptionTable,args:string|null):Readonly<Record<Field,number>>{
 const shorthand=table.map(([name])=>name);
 const values=Object.fromEntries(table.map(([name,,,fallback])=>[name,fallback])) as Record<Field,number>;
 if(args!==null){
  // The graph parser has already removed one quoting level; a second level would need av_get_token again.
  if(/['\\]/.test(args))throw refusal(`Quoted or escaped ${filter} options are not implemented`);
  for(const {name,value}of scanTrimOptions(args,shorthand,{noName:rest=>native(`No option name near '${rest}'`,234)})){
   const option=table.find(([candidate])=>candidate===name);
   // fftools filter_opt_apply loads '/<option>' values from files, which is not implemented.
   if(!option&&name.startsWith('/')&&[...shorthand,...generic,'enable'].includes(name.slice(1)))throw refusal(`${filter} option ${name} (loading the value from a file) is not implemented`);
   // AVFILTER_FLAG_SUPPORT_TIMELINE_INTERNAL: a disabled filter passes cur through; the timeline is not implemented here.
   if(name==='enable')throw refusal(`${filter} timeline (enable) is not implemented`);
   if(!option){if(generic.includes(name))throw refusal(`${filter} generic option ${name} is not implemented`);throw native(`Error applying option '${name}' to filter '${filter}': Option not found`,8);}
   const [field,minimum,maximum,fallback,constants]=option;
   values[field]=integer(filter,field,value,minimum,maximum,fallback,constants);
  }
 }
 return values;
}
/** vf_yadif.c pix_fmts in their declared order (AV_PIX_FMT_GRAY16 and the 9 to 16-bit formats are the native-endian le). */
export const yadifPixelFormats:readonly string[]=Object.freeze([
 'yuv420p','yuv422p','yuv444p','yuv410p','yuv411p','yuv440p','gray','gray16le','yuvj420p','yuvj422p','yuvj444p','yuvj440p',
 'yuv420p9le','yuv422p9le','yuv444p9le','yuv420p10le','yuv422p10le','yuv444p10le','yuv420p12le','yuv422p12le','yuv444p12le',
 'yuv420p14le','yuv422p14le','yuv444p14le','yuv420p16le','yuv422p16le','yuv444p16le','yuva420p','yuva422p','yuva444p',
 'gbrp','gbrp9le','gbrp10le','gbrp12le','gbrp14le','gbrp16le','gbrap'
]);
/**
 * Actor and timed paths of single-input chains only. The converter holds prev, cur and next (at most three frames) and
 * allocates every deinterlaced frame; the eight-bit planar formats with storage here run, other negotiated formats are
 * refused before output.
 */
export const yadifOperator=defineVideoOperator<never,YadifStep>({name:'yadif',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['yadif','yadif=1','yadif=mode=send_field:parity=bff','yadif=deint=interlaced','format=gbrp,yadif=2:0'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:Object.freeze({name:'yadif' as const,settings:parseYadifOptions(token.options)})}),
 formats:()=>yadifPixelFormats,
 validate:pixelFormat=>{if(!yadifStorageFormats.includes(pixelFormat)&&!['yuvj420p','yuvj422p','yuvj444p'].includes(pixelFormat))throw refusal(`yadif in pixel format ${pixelFormat} is not implemented`);},
 geometry:(_step,[input])=>yadifGeometry(input!.width,input!.height),
 rateClock:(step,input)=>{const {timeBase,frameRate}=yadifClock(step.settings,input);return Object.freeze({timeBase,frameRate});},
 rateConverter<F>(step:YadifStep,input:VideoRateClock,options:YadifConverterOptions<F>={}):VideoRateConverter<F>{
  const {timeBase,frameRate}=yadifClock(step.settings,input);
  return Object.assign(createYadifConverter<F>(step.settings,input,options),{outputClock:Object.freeze({timeBase,frameRate})});
 },
 // parity=auto and deint=interlaced read AV_FRAME_FLAG_INTERLACED and AV_FRAME_FLAG_TOP_FIELD_FIRST of the frames.
 upstreamStep:(step,upstream)=>{if(step.settings.parity===-1||step.settings.deint===1)requireFieldFlags('yadif',upstream);return step;},
 stateful:()=>true});
