// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table adapted from pinned FFmpeg libavfilter/vf_fade.c (fade_options), the AV_OPT_TYPE_INT, BOOL, DURATION and
// COLOR rules of libavutil/opt.c and libavutil/parseutils.c. See ../../NOTICE and ../../NOTICE-FADE.
import {parseFillbordersColor} from '../video-fillborders.js';
import {scanTrimOptions,trimOptionValue} from '../trim-options.js';
import {createFadeState,fadeAlphaPixelFormats,fadeExecutableFormats,fadePixelFormats,fadeStateBytes,fadeVideoFrame} from '../video-fade.js';
import type {VideoFadeSettings} from '../video-fade.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
export type FadeStep={readonly name:'fade';readonly settings:VideoFadeSettings};
type Field='type'|'startFrame'|'nbFrames'|'alpha'|'startTime'|'duration'|'color';
/** fade_options in AVOption order; aliases share a field, so the shorthand order is type, start_frame, nb_frames, alpha, start_time, duration, color. */
const options:readonly (readonly [string,Field])[]=[['type','type'],['t','type'],['start_frame','startFrame'],['s','startFrame'],['nb_frames','nbFrames'],['n','nbFrames'],
 ['alpha','alpha'],['start_time','startTime'],['st','startTime'],['duration','duration'],['d','duration'],['color','color'],['c','color']];
const shorthand=options.filter(([,field],index)=>index===0||options[index-1]![1]!==field).map(([name])=>name);
const generic=['enable','threads','thread_type','extra_hw_frames'];
// Native statuses: EINVAL 234, ERANGE 222, AVERROR_OPTION_NOT_FOUND 8. Refusals exit 1.
const native=(message:string,exitCode:number)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
const applying=(name:string,reason:string)=>`Error applying option '${name}' to filter 'fade': ${reason}`;
const invalid=(name:string)=>native(applying(name,'Invalid argument'),234);
const range=(name:string)=>native(applying(name,'Result too large'),222);
const INT_MAX=2147483647;
/**
 * av_strtod's infinity spellings as a whole expression: strtod's inf/infinity in any case, then av_strtod's optional dB or SI
 * (binary with i) postfix and B, all of which keep an infinite value. write_number then fails the range check with ERANGE.
 */
const infinity=/^(?:[iI][nN][fF](?:[iI][nN][iI][tT][yY])?)(?:dB|[yzafpnumcdhkKMGTPEZY]i?)?B?$/;
/** AV_OPT_TYPE_INT from decimal literals, the unit constants of type, and set_string_number's default/max/min/none/all words. */
function integer(name:string,text:string,minimum:number,maximum:number,fallback:number,constants:ReadonlyMap<string,number>=new Map()):number{
 let value:number;
 if(/^[+-]?\d+$/.test(text))value=Number(text);
 else if(constants.has(text))value=constants.get(text)!;
 else if(infinity.test(text))throw range(name);
 else if(text===''||/^[A-Za-z_]\w*$/.test(text)){
  if(['E','PI','PHI','QP2LAMBDA'].includes(text))throw refusal(`Only integer fade ${name} values are implemented`);
  // av_expr_parse_and_eval failed (nan evaluates to NaN, also EINVAL); set_string_number falls back to these words, then EINVAL.
  // A Map, so Object.prototype keys such as constructor or __proto__ are not words.
  const word=new Map([['default',fallback],['max',maximum],['min',minimum],['none',0],['all',-1]]);
  if(!word.has(text))throw invalid(name);value=word.get(text)!;
 }else throw refusal(`Only integer fade ${name} values are implemented`);
 if(value<minimum||value>maximum)throw range(name);
 return value===0?0:value;
}
const typeConstants:ReadonlyMap<string,number>=new Map([['in',0],['out',1]]);
/** set_string_bool: auto, the av_match_name lists (any case), then strtol over the whole string; out of [0, 1] is EINVAL. */
function bool(name:string,text:string):boolean{
 const lower=text.toLowerCase();
 if(['true','y','yes','enable','enabled','on'].includes(lower))return true;
 if(['false','n','no','disable','disabled','off'].includes(lower))return false;
 if(text===''||/^[+-]?0+$/.test(text))return false;
 if(/^[+]?0*1$/.test(text))return true;
 throw invalid(name);
}
/** av_parse_color on the fillborders subset: black (a black fade) is the only implemented colour. Malformed hex strings and alpha values keep Native's status. */
function color(name:string,text:string):void{
 let rgba:readonly number[]|null=null;try{rgba=parseFillbordersColor(text);}catch{/* classified below */}
 if(rgba){if(rgba[0]===0&&rgba[1]===0&&rgba[2]===0&&rgba[3]===255)return;throw refusal('Only black fade colors are implemented');}
 const at=text.indexOf('@'),prefix=text.startsWith('#')?1:text.startsWith('0x')?2:0,body=(at<0?text:text.slice(0,at)).slice(prefix),alpha=at<0?null:text.slice(at+1);
 if(prefix&&!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(body)&&!/^(random|bikeshed)$/i.test(body))throw invalid(name);
 if(alpha!==null&&(body==='black'||/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(body))&&/^[+-]?(\d+\.?\d*|\.\d+)$/.test(alpha)&&(Number(alpha)<0||Number(alpha)>1))throw invalid(name);
 throw refusal('Only black fade colors are implemented');
}
const durationFailures={duration:(name:string)=>invalid(name),emptyInteger:(name:string)=>invalid(name),nonLiteral:(name:string)=>invalid(name),inexact:(name:string)=>invalid(name),range:(name:string)=>range(name)};
/** ff_filter_opt_parse syntax first (syntax errors win), then each option in order, later values overriding earlier ones. */
export function parseFadeOptions(args:string|null):VideoFadeSettings{
 let type:'in'|'out'='in',startFrame=0,nbFrames=25,alpha=false,startTime=0n,duration=0n;
 if(args!==null){
  // The graph parser has already removed one quoting level; a second level would need av_get_token again.
  if(/['\\]/.test(args))throw refusal('Quoted or escaped fade options are not implemented');
  for(const {name,value}of scanTrimOptions(args,shorthand,{noName:rest=>native(`No option name near '${rest}'`,234)})){
   const option=options.find(([candidate])=>candidate===name);
   if(!option){if(generic.includes(name))throw refusal(`fade generic option ${name} is not implemented`);throw native(applying(name,'Option not found'),8);}
   switch(option[1]){
    case 'type':type=integer(name,value,0,1,0,typeConstants)===1?'out':'in';break;
    case 'startFrame':startFrame=integer(name,value,0,INT_MAX,0);break;
    case 'nbFrames':nbFrames=integer(name,value,1,INT_MAX,25);break;
    case 'alpha':alpha=bool(name,value);break;
    case 'startTime':startTime=trimOptionValue(name,'duration',value,0n,durationFailures);break;
    case 'duration':duration=trimOptionValue(name,'duration',value,0n,durationFailures);break;
    case 'color':color(name,value);break;
   }
  }
 }
 return Object.freeze({type,startFrame,nbFrames,alpha,startTime,duration});
}
/**
 * Actor and timed paths of single-input chains only. One fade state per instance counts the frames of its own input link
 * (inl->frame_count_out) and latches the start frame or time; frames are faded on a copy, or passed unchanged at factor 65535.
 */
export const fadeOperator=defineVideoOperator<never,FadeStep>({name:'fade',role:'frame',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['fade=in:0:2','fade=out:1:3','fade=t=in:st=0.04:d=0.12'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:Object.freeze({name:'fade' as const,settings:parseFadeOptions(token.options)})}),
 formats:step=>step.settings.alpha?fadeAlphaPixelFormats:fadePixelFormats,
 validate:pixelFormat=>{if(!fadeExecutableFormats.includes(pixelFormat))throw refusal(`fade pixel format ${pixelFormat} is not implemented`);},
 instance(step,timeBase){
  const state=createFadeState(step.settings,timeBase);
  return {stateBytes:fadeStateBytes,frame(frame,options){
   const factor=state.factor(frame.pts?.value??null);
   // factor == UINT16_MAX: filter_frame skips every kernel and forwards the frame.
   return factor<65535?fadeVideoFrame(frame,factor,step.settings.alpha,options):frame;
  }};
 },
 stateful:()=>true});
