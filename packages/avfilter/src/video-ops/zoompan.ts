// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table, format query and configuration adapted from pinned FFmpeg libavfilter/vf_zoompan.c (zoompan_options,
// pix_fmts, config_output), the AV_OPT_TYPE_IMAGE_SIZE and VIDEO_RATE rules of libavutil/opt.c (set_string_image_size,
// set_string_video_rate) and the ff_filter_opt_parse/av_opt_get_key_value rules of libavfilter/avfilter.c and
// libavutil/opt.c. See ../../NOTICE and ../../NOTICE-ZOOMPAN.
import {compileExpression,parseVideoFrameRate,parseVideoSize} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {filterToken} from '../video-syntax.js';
import {cropUndefinedName} from '../video-crop.js';
import {createZoompanConverter,zoompanExecutableFormats,zoompanPixelFormats,zoompanVariables} from '../video-zoompan.js';
import type {ZoompanSettings,ZoompanConverterOptions} from '../video-zoompan.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
export type ZoompanStep={readonly name:'zoompan';readonly settings:ZoompanSettings};
type Field='zoom'|'x'|'y'|'duration'|'size'|'fps';
/** zoompan_options in AVOption order; z shares zoom's field, so the shorthand order is zoom, x, y, d, s, fps. */
const options:readonly (readonly [string,Field])[]=[['zoom','zoom'],['z','zoom'],['x','x'],['y','y'],['d','duration'],['s','size'],['fps','fps']];
const shorthand=['zoom','x','y','d','s','fps'];
const generic=['enable','threads','thread_type','extra_hw_frames'];
// Native statuses: EINVAL 234, AVERROR_OPTION_NOT_FOUND 8, AVERROR_PATCHWELCOME 176. Refusals exit 1.
const native=(message:string,exitCode:number)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
const applying=(name:string,reason:string)=>`Error applying option '${name}' to filter 'zoompan': ${reason}`;
const WHITESPACE=' \n\t\r',keyChar=(c:string|undefined)=>c!==undefined&&/^[A-Za-z0-9\-_/.]$/.test(c);
/**
 * Syntax pass of ff_filter_opt_parse: positional values follow the shorthand order until the first key. get_key skips
 * whitespace around the key; the value is av_get_token up to ':', which removes the second quoting level (so
 * `min(zoom+0.0015\,1.5)` reaches the expression as `min(zoom+0.0015,1.5)`) and trims unprotected whitespace.
 */
function scan(args:string):{readonly name:string;readonly value:string}[]{
 const pairs:{name:string;value:string}[]=[];let at=0,index=0,positional=true;
 while(at<args.length){
  const implicit=positional?shorthand[index++]:undefined;
  let cursor=at;while(cursor<args.length&&WHITESPACE.includes(args[cursor]!))cursor++;
  const keyStart=cursor;while(keyChar(args[cursor]))cursor++;
  const keyEnd=cursor;while(cursor<args.length&&WHITESPACE.includes(args[cursor]!))cursor++;
  let name:string,valueStart:number;
  if(args[cursor]==='='){positional=false;name=args.slice(keyStart,keyEnd);valueStart=cursor+1;}
  else{if(implicit===undefined)throw native(`No option name near '${args.slice(at)}'`,234);name=implicit;valueStart=at;}
  const token=filterToken(args,valueStart,':');
  pairs.push({name,value:token.value});
  at=token.next<args.length?token.next+1:args.length;
 }
 return pairs;
}
/**
 * av_expr_parse with var_names. Returns the Native parse error for an undefined name or unknown function (the message
 * eval.c logs), null when the expression parses; other parse failures and the evaluator's own limits are refused.
 */
export function zoompanExpressionFailure(name:string,text:string):string|null{
 // av_expr_parse removes every av_isspace character before parsing; parse_primary fails on the empty rest.
 const compact=text.replace(/[ \t\n\v\f\r]/g,'');
 if(compact==='')return "Undefined constant or missing '(' in ''";
 try{compileExpression(text,{numericProfile:'linux-x64',constants:zoompanVariables});return null;}
 catch(error){
  const message=error instanceof Error?error.message:'';
  if(/limit|bound|budget|length/i.test(message))throw refusal(`zoompan ${name} expression exceeds the implemented evaluator limits`);
  const undefinedName=cropUndefinedName(compact,zoompanVariables);
  if(undefinedName)return undefinedName.message;
  throw refusal(`zoompan ${name} expression '${text}' is not implemented`);
 }
}
/** ff_filter_opt_parse syntax first (syntax errors win), then each option in order, later values overriding earlier ones. */
export function parseZoompanOptions(args:string|null):ZoompanSettings{
 let zoom='1',x='0',y='0',duration='90',width=1280,height=720,frameRate:Rational={num:25n,den:1n},timeline=false;
 if(args!==null)for(const {name,value}of scan(args)){
  const option=options.find(([candidate])=>candidate===name);
  // fftools filter_opt_apply loads '/<option>' values from files, which is not implemented.
  if(!option&&name.startsWith('/')&&(options.some(([candidate])=>candidate===name.slice(1))||generic.includes(name.slice(1))))throw refusal(`zoompan option ${name} (loading the value from a file) is not implemented`);
  // zoompan has no timeline: filter initialization fails with AVERROR_PATCHWELCOME after every option is applied.
  if(name==='enable'){timeline=true;continue;}
  if(!option){if(generic.includes(name))throw refusal(`zoompan generic option ${name} is not implemented`);throw native(applying(name,'Option not found'),8);}
  switch(option[1]){
   case 'zoom':zoom=value;break;
   case 'x':x=value;break;
   case 'y':y=value;break;
   case 'duration':duration=value;break;
   // set_string_image_size: none stores 0x0, anything else goes through av_parse_video_size.
   case 'size':if(value==='none'){width=0;height=0;break;}try{({width,height}=parseVideoSize(value));}catch{throw native(applying(name,'Invalid argument'),234);}break;
   // set_string_video_rate: av_parse_video_rate accepts only positive rates within INT_MAX.
   case 'fps':try{frameRate=parseVideoFrameRate(value);}catch{throw native(applying(name,'Invalid argument'),234);}break;
  }
 }
 if(timeline)throw native("Timeline ('enable' option) not supported with filter 'zoompan'",176);
 // config_output parses zoom, x and y in that order; the first failure fails the output pad. d is parsed per input frame.
 const failure=zoompanExpressionFailure('zoom',zoom)??zoompanExpressionFailure('x',x)??zoompanExpressionFailure('y',y),durationFailure=zoompanExpressionFailure('d',duration);
 return Object.freeze({zoom,x,y,duration,width,height,frameRate:Object.freeze({...frameRate}),...(failure===null?{}:{failure}),...(durationFailure===null?{}:{durationFailure})});
}
/** config_output: outlink time_base = av_inv_q(framerate) and frame_rate = framerate; zoom, x and y are parsed there. */
export function zoompanClock(settings:ZoompanSettings):VideoRateClock{
 if(settings.failure!==undefined)throw native(settings.failure,234);
 return Object.freeze({timeBase:Object.freeze({num:settings.frameRate.den,den:settings.frameRate.num}),frameRate:Object.freeze({...settings.frameRate})});
}
/**
 * Actor and timed paths of single-input chains only. query_formats is the pix_fmts list; frames run in the eight-bit
 * planar layouts of the shared scaler. The output link takes the s size (the input size after s=none) and keeps the input
 * sample aspect ratio; every input frame gives nb_frames output frames stamped frame_count in 1/fps.
 */
export const zoompanOperator=defineVideoOperator<never,ZoompanStep>({name:'zoompan',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['zoompan=d=2:s=4x4','zoompan=z=1.5:x=1:y=1:d=1:s=6x6:fps=10','zoompan=zoom=zoom+0.1:x=iw/2-(iw/zoom/2):d=3:s=5x3'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:Object.freeze({name:'zoompan' as const,settings:parseZoompanOptions(token.options)})}),
 formats:()=>zoompanPixelFormats,
 validate:pixelFormat=>{if(!zoompanExecutableFormats.includes(pixelFormat))throw refusal(`zoompan in pixel format ${pixelFormat} is not implemented`);},
 geometry:(step,inputs)=>({width:step.settings.width||inputs[0]!.width,height:step.settings.height||inputs[0]!.height}),
 rateClock:step=>zoompanClock(step.settings),
 rateConverter<F>(step:ZoompanStep,input:VideoRateClock,rateOptions:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
  const outputClock=zoompanClock(step.settings),{video:frameData,geometry,maxFrameBytes,numericProfile}=rateOptions;
  if(!frameData||!geometry||maxFrameBytes===undefined||!numericProfile)throw new Error('zoompan converter needs frame data, the link geometry, a frame bound and a numeric profile');
  const converterOptions:ZoompanConverterOptions<F>={frameData,geometry,maxFrameBytes,numericProfile,...(rateOptions.bytes?{bytes:rateOptions.bytes}:{}),...(rateOptions.release?{release:rateOptions.release}:{}),...(rateOptions.signal?{signal:rateOptions.signal}:{}),...(rateOptions.maxStateBytes===undefined?{}:{maxStateBytes:rateOptions.maxStateBytes}),...(rateOptions.arithmetic?{arithmetic:rateOptions.arithmetic}:{})};
  const converter=createZoompanConverter<F>(step.settings,input,converterOptions);
  return Object.assign(converter,{outputClock}) as unknown as VideoRateConverter<F>;
 },
 stateful:()=>true});
