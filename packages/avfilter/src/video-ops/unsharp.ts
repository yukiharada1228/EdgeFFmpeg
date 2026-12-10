// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table adapted from pinned FFmpeg libavfilter/vf_unsharp.c (unsharp_options, init, set_filter_param), the
// AV_OPT_TYPE_INT and FLOAT rules of libavutil/opt.c (set_string_number, write_number) and the shorthand rules of
// libavfilter/avfilter.c ff_filter_opt_parse. See ../../NOTICE and ../../NOTICE-UNSHARP.
import {compileExpression,videoStoragePixelFormat} from '@edge-ffmpeg/avutil';
import {scanTrimOptions} from '../trim-options.js';
import {configureUnsharp,unsharpExecutableFormats,unsharpMaxScalebits,unsharpParam,unsharpPixelFormats,unsharpVideoFrame} from '../video-unsharp.js';
import type {UnsharpSettings} from '../video-unsharp.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import {executableFormat} from './formats.js';
export type UnsharpStep={readonly name:'unsharp';readonly settings:UnsharpSettings};
type Field='lx'|'ly'|'la'|'cx'|'cy'|'ca'|'ax'|'ay'|'aa';
/** unsharp_options in AVOption order; each long name is followed by its alias, so the shorthand order is the long names. */
const options:readonly (readonly [string,Field])[]=[['luma_msize_x','lx'],['lx','lx'],['luma_msize_y','ly'],['ly','ly'],['luma_amount','la'],['la','la'],
 ['chroma_msize_x','cx'],['cx','cx'],['chroma_msize_y','cy'],['cy','cy'],['chroma_amount','ca'],['ca','ca'],
 ['alpha_msize_x','ax'],['ax','ax'],['alpha_msize_y','ay'],['ay','ay'],['alpha_amount','aa'],['aa','aa']];
const shorthand=options.filter(([,field],index)=>index===0||options[index-1]![1]!==field).map(([name])=>name);
const generic=['enable','threads','thread_type','extra_hw_frames'];
// Native statuses: EINVAL 234, ERANGE 222, AVERROR_OPTION_NOT_FOUND 8. Refusals exit 1.
const native=(message:string,exitCode=234)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
const applying=(name:string,reason:string)=>`Error applying option '${name}' to filter 'unsharp': ${reason}`;
/** libavutil/eval.c constants: names Native evaluates instead of failing on them as undefined constants. */
const builtins=['E','PI','PHI','QP2LAMBDA'];
/** llrint: round half to even. */
const llrint=(value:number)=>{const floor=Math.floor(value),diff=value-floor;return diff>0.5||diff===0.5&&floor%2!==0?floor+1:floor;};
/**
 * set_string_number then write_number: av_expr_parse_and_eval with default/max/min/none/all (EINVAL on a parse failure or NaN),
 * then the double range check (ERANGE, infinities included). An expression the evaluator here cannot compile is refused unless
 * it is a bare undefined name, which Native fails with EINVAL too.
 */
function number(name:string,text:string,minimum:number,maximum:number,fallback:number):number{
 if(text.trim()==='')throw native(applying(name,'Invalid argument'));
 const names=['default','max','min','none','all'];
 let value:number;
 try{value=compileExpression(text,{numericProfile:'linux-x64',constants:names})(Float64Array.of(fallback,maximum,minimum,0,-1));}
 catch{if(/^\s*[A-Za-z_]\w*\s*$/.test(text)&&!builtins.includes(text.trim()))throw native(applying(name,'Invalid argument'));throw refusal(`unsharp ${name} value ${JSON.stringify(text)} is not implemented`);}
 if(Number.isNaN(value))throw native(applying(name,'Invalid argument'));
 if(maximum<value||minimum>value)throw native(applying(name,'Result too large'),222);
 return value;
}
/** ff_filter_opt_parse syntax first (syntax errors win), then each option in order with later values overriding earlier ones, then
 * init's set_filter_param for luma, chroma and alpha. Generic options (enable among them) are refused after Native's own errors,
 * including config_input's even-size check, which depends only on the options. */
export function parseUnsharpOptions(args:string|null):UnsharpSettings{
 const sizes:Record<Field,number>={lx:5,ly:5,la:1,cx:5,cy:5,ca:0,ax:5,ay:5,aa:0};let refused:VideoFilterParseError|null=null,fromFile=false;
 if(args!==null){
  // The graph parser has already removed one quoting level; a second level would need av_get_token again.
  if(/['\\]/.test(args))throw refusal('Quoted or escaped unsharp options are not implemented');
  for(const {name,value}of scanTrimOptions(args,shorthand,{noName:rest=>native(`No option name near '${rest}'`)})){
   const option=options.find(([candidate])=>candidate===name);
   // fftools filter_opt_apply loads '/<option>' values from files, which is not implemented.
   if(!option&&name.startsWith('/')&&(options.some(([candidate])=>candidate===name.slice(1))||generic.includes(name.slice(1)))){refused??=refusal(`unsharp option ${name} (loading the value from a file) is not implemented`);fromFile=true;continue;}
   if(!option){if(generic.includes(name)){refused??=refusal(name==='enable'?'unsharp timeline (enable) is not implemented':`unsharp generic option ${name} is not implemented`);continue;}throw native(applying(name,'Option not found'),8);}
   const field=option[1];
   // AV_OPT_TYPE_INT stores llrint of the checked double; AV_OPT_TYPE_FLOAT stores the checked double as a float.
   sizes[field]=field.endsWith('a')?Math.fround(number(name,value,-2,5,field==='la'?1:0)):llrint(number(name,value,3,23,5));
  }
 }
 const param=(type:string,short:string,x:number,y:number,amount:number)=>{
  const result=unsharpParam(x,y,amount);
  if(result.scalebits>unsharpMaxScalebits)throw native(`${type} matrix size (${short}x/2+${short}y/2)*2=${result.scalebits} greater than maximum value ${unsharpMaxScalebits}`);
  return result;
 };
 const settings=Object.freeze({luma:param('luma','l',sizes.lx,sizes.ly,sizes.la),chroma:param('chroma','c',sizes.cx,sizes.cy,sizes.ca),alpha:param('alpha','a',sizes.ax,sizes.ay,sizes.aa)});
 if(refused){
  // config_input's init_filter_param fails on an even luma, then chroma, size whatever the format; a value loaded from a file
  // could still change the sizes, so that refusal stays.
  if(!fromFile)for(const [type,param]of [['luma',settings.luma],['chroma',settings.chroma]] as const)if(!(param.msizeX&param.msizeY&1))throw native(`Invalid even size for ${type} matrix size ${param.msizeX}x${param.msizeY}`);
  throw refused;
 }
 return settings;
}
const failures={native:(message:string)=>native(message),refusal};
/**
 * A stateless frame operator on every path: each frame is filtered into owned tight planes with a fresh sc/sr workspace.
 * Native-only behaviour that is not reproduced (timeline, runtime commands, threads options, short inputs, alpha amounts,
 * uncertified formats) is refused before any output opens.
 */
export const unsharpOperator=defineVideoOperator<UnsharpStep>({name:'unsharp',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,
 examples:['format=yuv420p,unsharp','format=yuv444p,unsharp=3:3:-2,hflip','format=yuva420p,unsharp=lx=3:ly=5:la=2.5:cx=3:cy=3:ca=-1.5'],
 parse:token=>singlePad(Object.freeze({name:'unsharp' as const,settings:parseUnsharpOptions(token.options)})),
 formats:()=>unsharpPixelFormats,
 // Formats without frame storage are refused by the shared negotiation ('negotiates <format>, which is not implemented').
 validate:pixelFormat=>{const storage=videoStoragePixelFormat(pixelFormat);if(executableFormat(storage)&&!unsharpExecutableFormats.includes(storage))throw refusal(`unsharp pixel format ${pixelFormat} is not implemented`);},
 geometry:(step,[input])=>{configureUnsharp(step.settings,input!.format,input!.width,input!.height,failures);return {width:input!.width,height:input!.height};},
 frame:(frame,step,options)=>unsharpVideoFrame(frame,step.settings,options)});
