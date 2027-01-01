// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table, format query and configuration adapted from pinned FFmpeg libavfilter/vf_mix.c (tmix_options,
// query_formats, init/parse_weights, config_output), libavutil/avstring.c av_strtok and the "%f" conversion of
// libavutil/avsscanf.c. See ../../NOTICE-TMIX.
import {createTmixConverter,tmixSettings,tmixStorageFormats} from '../video-tmix.js';
import type {TmixSettings} from '../video-tmix.js';
import {defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
import {finishNativeOptions,nativeFlagsOption,nativeIntOption,nativeOptionError,nativeRealOption,optionRefusal,scanNativeOptions} from './native-option-values.js';
import {negotiableDescriptors} from './formats.js';
import {videoStoragePixelFormat} from '@edge-ffmpeg/avutil';
export type TmixStep={readonly name:'tmix';readonly settings:TmixSettings};
const f=Math.fround;
/**
 * av_sscanf(arg, "%f"): leading whitespace, then the longest decimal floating prefix, rounded once to binary32 (musl
 * floatscan at float precision). A token without a decimal prefix fails, and so does an 'e' not followed by exponent digits
 * (scanexp returns LLONG_MIN and vfscanf calls floatscan with pok 0). Hexadecimal, infinity and NaN spellings, and the
 * decimal values whose binary64 rounding lands on a binary32 rounding boundary (where rounding twice could differ from
 * Native's single rounding), are refused.
 */
export function scanTmixWeight(token:string):number|null{
 const body=token.replace(/^[ \t\n\v\f\r]+/,'');
 if(/^[+-]?(?:0[xX]|inf|nan)/i.test(body))throw optionRefusal(`tmix hexadecimal, infinite or NaN weights (${token}) are not implemented`);
 const match=/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(body);
 if(!match||!/[eE]/.test(match[0])&&/^[eE]/.test(body.slice(match[0].length)))return null;
 const double=Number(match[0]),single=f(double);
 if(!Number.isFinite(single)||Math.abs(single)>1e30)throw optionRefusal(`tmix weights beyond 1e30 in magnitude (${token}) are not implemented`);
 if(double!==single&&double!==0){
  const up=f(double+Math.abs(double)*2**-52),down=f(double-Math.abs(double)*2**-52);
  if(up!==down)throw optionRefusal(`tmix weight ${token} lies on a binary32 rounding boundary, which is not implemented`);
 }
 return single;
}
/** parse_weights' scan: av_strtok over " |" for at most frames tokens; an unscannable token is EINVAL. */
export function parseTmixWeights(text:string,frames:number):number[]{
 const tokens=text.split(/[ |]+/).filter(token=>token!==''),weights:number[]=[];
 for(let i=0;i<Math.min(frames,tokens.length);i++){
  const weight=scanTmixWeight(tokens[i]!);
  if(weight===null)throw nativeOptionError(`Invalid syntax for weights[${i}].`,234);
  weights.push(weight);
 }
 return weights;
}
/** tmix_options in AVOption order: frames (1..1024, 3), weights ("1 1 1"), scale (float 0..32767, 0), planes (flags, 15). */
export function parseTmixOptions(args:string|null):TmixStep{
 const scan=scanNativeOptions('tmix',args,['frames','weights','scale','planes']);
 let frames=3,weights='1 1 1',scale=0,planes=15;
 for(const {name,value}of scan.options){
  if(name==='frames')frames=nativeIntOption('tmix','frames',value,1,1024,3);
  else if(name==='weights')weights=value;
  else if(name==='scale')scale=nativeRealOption('tmix','scale',value,0,32767,0,true);
  else planes=nativeFlagsOption('tmix','planes',value,planes,0,15,15);
 }
 finishNativeOptions('tmix',scan,true);
 return Object.freeze({name:'tmix' as const,settings:tmixSettings(frames,parseTmixWeights(weights,frames),scale,planes)});
}
/** query_formats: ff_formats_pixdesc_filter(0, BITSTREAM | HWACCEL | PAL | BE) in AVPixelFormat order. */
export const tmixPixelFormats:readonly string[]=Object.freeze(negotiableDescriptors.filter(descriptor=>!(descriptor.flags&(1|2|4|8))).map(descriptor=>descriptor.name));
/** tmix keeps its input clock: config_output leaves the output link's time base and frame rate at their defaults. */
function tmixClock(input:VideoRateClock):VideoRateClock{
 if(!(input.timeBase.num>0n&&input.timeBase.den>0n))throw optionRefusal('tmix on a link with an invalid time base is not implemented');
 return Object.freeze({timeBase:Object.freeze({...input.timeBase}),frameRate:Object.freeze({...input.frameRate})});
}
/**
 * tmix on the actor and timed paths of single-input chains. Every arriving frame yields one output frame (frames=1 passes
 * frames through); the converter holds the last frames-1 frames. Eight-bit layouts with frame storage run; other
 * negotiated formats are refused before output when frames > 1.
 */
export const tmixOperator=defineVideoOperator<never,TmixStep>({name:'tmix',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['tmix','tmix=frames=2','tmix=frames=3:weights=1 2 1','format=gbrp,tmix=5:1:0:5'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:parseTmixOptions(token.options)}),
 formats:()=>tmixPixelFormats,
 validate:(pixelFormat,step)=>{if(step.settings.frames>1&&!tmixStorageFormats.includes(videoStoragePixelFormat(pixelFormat)))throw optionRefusal(`tmix in pixel format ${pixelFormat} is not implemented`);},
 rateClock:(_step,input)=>tmixClock(input),
 rateConverter<F>(step:TmixStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
  const outputClock=tmixClock(input);
  return Object.assign(createTmixConverter<F>(step.settings,options),{outputClock});
 },
 stateful:()=>true});
