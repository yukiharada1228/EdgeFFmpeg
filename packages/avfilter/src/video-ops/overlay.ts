// SPDX-License-Identifier: LGPL-2.1-or-later
// Option semantics adapted from pinned FFmpeg libavfilter/vf_overlay.c and framesync.c. See ../../NOTICE-OVERLAY.
import {filterOptions} from '../video-syntax.js';
import type {FilterToken,FilterPads} from '../filter-topology.js';
import {filterBoolean} from './options.js';
import {filterIntegerOption,IntegerOptionRangeError} from '../activation/integer-option.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
import type {VideoJoinSync} from './descriptor.js';
import {checkOverlayExpression,overlayExpressionReads,overlayFormatModes,overlayMainFormats,overlayOverlayFormats,overlayVideoFrames,validateOverlay,VideoOverlayError} from '../video-overlay.js';
import type {OverlayFormatMode} from '../video-overlay.js';
export type OverlayStep={readonly name:'overlay';readonly x:string;readonly y:string;readonly eofAction:'repeat'|'endall'|'pass';readonly evalMode:'init'|'frame';readonly shortest:boolean;readonly format:OverlayFormatMode;readonly repeatlast:boolean};
const native=(message:string,exitCode=234)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
/** The option table order, which is also the shorthand order. */
const shorthand=['x','y','eof_action','eval','shortest','format','repeatlast','alpha'] as const;
/** Functions whose results differ between evaluations (state registers, generators, the clock, logging). */
const statefulFunction=/(?:^|[^A-Za-z0-9_])(?:st|ld|randomi?|while|root|taylor|print|time)\s*\(/;
/** AV_OPT_TYPE_INT: parse failures and NaN are set_string_number's EINVAL (234); finite or infinite values outside
 * [min, max] fail write_number's range check with ERANGE (222). */
function integer(value:string,name:string,max:number,constants:Readonly<Record<string,number>>,defaultValue:number):number{
 try{return filterIntegerOption(value,{min:0,max,defaultValue,constants});}
 catch(error){
  if(error instanceof IntegerOptionRangeError&&!error.notANumber)throw native(`Error applying option '${name}' to filter 'overlay': Result too large`,222);
  throw native(`Unable to parse "${name}" option value "${value}"`);
 }
}
/** Expression syntax at config (set_expr): av_expr_parse failures are native EINVAL; evaluator limits of this
 * implementation are refusals. */
function expression(text:string,option:'x'|'y'):void{
 try{checkOverlayExpression(text);}
 catch(error){
  const message=error instanceof Error?error.message:'';
  if(/limit|bound|budget|length/i.test(message))throw refusal(`overlay ${option} expression exceeds the implemented evaluator limits`);
  if(message==='Unsupported expression token or function'&&/[A-Za-z_]\w*\s*\(/.test(text))throw refusal(`overlay ${option} expression '${text}' uses a function that is not implemented`);
  throw native(`Error when evaluating the expression '${text}' for ${option}`);
 }
}
export function parseOverlayOptions(options:string|null):OverlayStep{
 let x='0',y='0',eofAction=0,evalMode=1,shortest=false,format=0,repeatlast=true,alpha=0;
 const eofConstants={repeat:0,endall:1,pass:2};
 for(const option of filterOptions(options,shorthand,rest=>native(`No option name near '${rest}'`))){
  const value=option.value;
  switch(option.key){
   case 'x':x=value;break;
   case 'y':y=value;break;
   case 'eof_action':eofAction=integer(value,'eof_action',2,eofConstants,0);break;
   case 'eval':evalMode=integer(value,'eval',1,{init:0,frame:1},1);break;
   case 'shortest':try{shortest=filterBoolean(value);}catch{throw native(`Unable to parse "shortest" option value "${value}" as boolean`);}break;
   case 'format':format=integer(value,'format',overlayFormatModes.length-1,Object.fromEntries(overlayFormatModes.map((mode,index)=>[mode,index])),0);break;
   case 'repeatlast':try{repeatlast=filterBoolean(value);}catch{throw native(`Unable to parse "repeatlast" option value "${value}" as boolean`);}break;
   case 'alpha':alpha=integer(value,'alpha',2,{auto:0,unknown:0,straight:2,premultiplied:1},0);break;
   // framesync child option.
   case 'ts_sync_mode':if(integer(value,'ts_sync_mode',1,{default:0,nearest:1},0)!==0)throw refusal('overlay ts_sync_mode=nearest is not implemented');break;
   case 'enable':throw refusal('overlay timeline (enable) is not implemented');
   default:throw native(`Error applying option '${option.key}' to filter 'overlay': Option not found`,8);
  }
 }
 const mode=overlayFormatModes[format]!;
 if(alpha===1)throw refusal('overlay alpha=premultiplied is not implemented');
 if(mode!=='yuv420'&&mode!=='rgb'&&mode!=='auto')throw refusal(`overlay format=${mode} is not implemented (its ${overlayOverlayFormats(mode)![0]} overlay frames have no storage here)`);
 expression(x,'x');expression(y,'y');
 // Only position expressions that are constant over the stream are implemented: t and n vary per frame (and are NaN
 // and 0 at init), and with eval=frame x, y and stateful functions carry state from one frame to the next.
 for(const [option,text]of [['x',x],['y',y]] as const){
  for(const name of ['t','n'] as const)if(overlayExpressionReads(text,name))throw refusal(`overlay ${option} expressions reading ${name} are not implemented`);
  if(/(?:^|[^A-Za-z0-9_])time\s*\(/.test(text))throw refusal(`overlay ${option} expressions calling time() are not implemented`);
  if(evalMode===1&&(overlayExpressionReads(text,'x')||overlayExpressionReads(text,'y')||statefulFunction.test(text)))throw refusal(`overlay eval=frame ${option} expressions reading x or y or calling stateful functions are not implemented`);
 }
 return Object.freeze({name:'overlay',x,y,eofAction:(['repeat','endall','pass'] as const)[eofAction]!,evalMode:evalMode===0?'init':'frame',shortest,format:mode,repeatlast});
}
/** ff_framesync_init_dualinput then ff_framesync_configure: main sync 2, EXT_STOP before, EXT_INFINITY after; overlay
 * sync 1, EXT_NULL before, EXT_INFINITY after. repeatlast=0 or eof_action=pass gives the overlay EXT_NULL after and sync 0;
 * shortest=1 or eof_action=endall gives every input EXT_STOP after. */
export function overlayJoinSync(step:OverlayStep):VideoJoinSync{
 let repeatlast=step.repeatlast,eofAction=step.eofAction,shortest=step.shortest;
 if(!repeatlast||eofAction==='pass'){repeatlast=false;eofAction='pass';}
 if(shortest||eofAction==='endall')shortest=true;
 const main={sync:2,before:'stop' as const,after:shortest?'stop' as const:'infinity' as const},overlay={sync:repeatlast?1:0,before:'null' as const,after:shortest?'stop' as const:repeatlast?'infinity' as const:'null' as const};
 return Object.freeze({inputs:Object.freeze([Object.freeze(main),Object.freeze(overlay)]),clock:'first' as const});
}
function overlayPads(token:FilterToken):FilterPads<OverlayStep>{return {inputs:2,outputs:1,configuration:parseOverlayOptions(token.options)};}
const planError=(error:unknown)=>error instanceof VideoOverlayError?refusal(error.message):error;
export const overlayOperator=defineVideoOperator<OverlayStep>({name:'overlay',role:'join',paths:['graph','stream','actor','timed'],readsColorProperties:['alphaMode'],
 examples:['split,overlay=2:2','split[a][b];[b]scale=4:4[c];[a][c]overlay=x=W-w:y=H-h:eof_action=pass:format=rgb'],
 parse:overlayPads,
 formats:step=>overlayMainFormats(step.format),
 inputFormats:(step,pad)=>pad===1?overlayOverlayFormats(step.format):undefined,
 geometry:(step,inputs)=>{const [main,overlay]=inputs;if(!main||!overlay||inputs.length!==2)throw new VideoOverlayError('overlay takes two inputs');try{validateOverlay(step,main,overlay);}catch(error){throw planError(error);}return {width:main.width,height:main.height};},
 combine:(frames,step,options)=>{const main=frames[0];if(!main||frames.length!==2)throw new VideoOverlayError('overlay requires its main frame');return overlayVideoFrames(main,frames[1]??null,step,options);},
 joinSync:step=>overlayJoinSync(step),
 refusesCommands:true,stateful:()=>true});
