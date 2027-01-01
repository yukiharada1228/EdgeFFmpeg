// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table, format list and configuration adapted from pinned FFmpeg libavfilter/vf_framerate.c (framerate_options,
// pix_fmts, config_input, config_output). See ../../NOTICE-FRAMERATE.
import {VideoFramerateError,checkFramerateShape,createFramerateConverter,framerateClock} from '../video-framerate.js';
import type {FramerateSettings} from '../video-framerate.js';
import {defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
import {finishNativeOptions,nativeFlagsOption,nativeIntOption,nativeRealOption,nativeVideoRateOption,optionRefusal,scanNativeOptions} from './native-option-values.js';
export type FramerateStep={readonly name:'framerate';readonly settings:FramerateSettings};
/** framerate_options in AVOption order: fps (video rate, "50"), interp_start (0..255, 15), interp_end (0..255, 240),
 * scene (double 0..100, 8.2), flags (flags 0..INT_MAX, 1; constants scene_change_detect and scd). */
export function parseFramerateOptions(args:string|null):FramerateStep{
 const scan=scanNativeOptions('framerate',args,['fps','interp_start','interp_end','scene','flags']);
 let fps={num:50n,den:1n},interpStart=15,interpEnd=240,scene=8.2,flags=1;
 for(const {name,value}of scan.options){
  if(name==='fps')fps=nativeVideoRateOption('framerate','fps',value);
  else if(name==='interp_start')interpStart=nativeIntOption('framerate','interp_start',value,0,255,15);
  else if(name==='interp_end')interpEnd=nativeIntOption('framerate','interp_end',value,0,255,240);
  else if(name==='scene')scene=nativeRealOption('framerate','scene',value,0,100,8.2,false);
  else flags=nativeFlagsOption('framerate','flags',value,flags,0,2147483647,1,new Map([['scene_change_detect',1],['scd',1]]));
 }
 finishNativeOptions('framerate',scan,false);
 return Object.freeze({name:'framerate' as const,settings:Object.freeze({fps:Object.freeze({num:fps.num,den:fps.den}),interpStart,interpEnd,scene,flags})});
}
/** The pinned pix_fmts in declared order (native-endian names). */
export const frameratePixelFormats:readonly string[]=Object.freeze('yuv410p yuv411p yuvj411p yuv420p yuvj420p yuv422p yuvj422p yuv440p yuvj440p yuv444p yuvj444p yuv420p9le yuv420p10le yuv420p12le yuv422p9le yuv422p10le yuv422p12le yuv444p9le yuv444p10le yuv444p12le'.split(' '));
const refused=<T>(run:()=>T):T=>{try{return run();}catch(error){if(error instanceof VideoFramerateError)throw optionRefusal(error.message);throw error;}};
/**
 * framerate on the actor and timed paths of single-input chains: the output link takes the fps rate and the reduced time
 * base of config_output; the converter holds f0 and f1. The eight-bit 4:2:0, 4:2:2 and 4:4:4 layouts (and their yuvj
 * siblings) run, 4:2:0 only at even heights; other negotiated formats and shapes are refused before output.
 */
export const framerateOperator=defineVideoOperator<never,FramerateStep>({name:'framerate',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['format=yuv420p,framerate','format=yuv444p,framerate=fps=60','format=yuv422p,framerate=fps=24:scene=0','format=yuv420p,framerate=fps=30:interp_start=0:interp_end=255:flags=0'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:parseFramerateOptions(token.options)}),
 formats:()=>frameratePixelFormats,
 geometry:(_step,[input])=>{refused(()=>checkFramerateShape(input!.format,input!.width,input!.height));return {width:input!.width,height:input!.height};},
 rateClock:(step,input)=>{const {timeBase,frameRate}=refused(()=>framerateClock(step.settings.fps,input));return Object.freeze({timeBase,frameRate});},
 rateConverter<F>(step:FramerateStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
  const {timeBase,frameRate}=refused(()=>framerateClock(step.settings.fps,input));
  return Object.assign(refused(()=>createFramerateConverter<F>(step.settings,input,options)),{outputClock:Object.freeze({timeBase,frameRate})});
 },
 stateful:()=>true});
