// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table, init, format query and configuration adapted from pinned FFmpeg libavfilter/vf_telecine.c
// (telecine_options, init, query_formats, config_output). See ../../NOTICE-INTERLACE.
import {createTelecineConverter,telecineClock,telecineSettings} from '../video-interlace.js';
import type {TelecineSettings} from '../video-interlace.js';
import {VideoFilterInitError,defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
import {negotiableDescriptors} from './formats.js';
import {finishNativeOptions,nativeIntOption,optionRefusal,scanNativeOptions} from './native-option-values.js';
import {fieldConstants} from './weave.js';
export type TelecineStep={readonly name:'telecine';readonly settings:TelecineSettings};
/**
 * telecine_options: first_field (AV_OPT_TYPE_INT 0..1, default top) and pattern (AV_OPT_TYPE_STRING, default "23"). init
 * fails with AVERROR_INVALIDDATA on an empty pattern and on any character outside 0-9; a pattern of zeros only (pts den 0,
 * which makes the encoder fail in Native) is refused.
 */
export function parseTelecineOptions(args:string|null):TelecineStep{
 const scan=scanNativeOptions('telecine',args,['first_field','pattern']);let firstField=0,pattern='23';
 for(const {name,value}of scan.options){
  if(name==='first_field')firstField=nativeIntOption('telecine',name,value,0,1,0,fieldConstants);
  else pattern=value;
 }
 finishNativeOptions('telecine',scan,false);
 if(!pattern.length)throw new VideoFilterInitError('No pattern provided.',183);
 if(!/^[0-9]+$/.test(pattern))throw new VideoFilterInitError('Provided pattern includes non-numeric characters.',183);
 if(!/[1-9]/.test(pattern))throw optionRefusal('telecine with a pattern of zeros only is not implemented');
 return Object.freeze({name:'telecine' as const,settings:telecineSettings(firstField as 0|1,pattern)});
}
/** query_formats: ff_formats_pixdesc_filter(0, BITSTREAM | HWACCEL | PAL) in AVPixelFormat order. */
export const telecinePixelFormats:readonly string[]=Object.freeze(negotiableDescriptors.filter(descriptor=>!(descriptor.flags&6)).map(descriptor=>descriptor.name));
const clock=(step:TelecineStep,input:VideoRateClock):VideoRateClock=>{const {timeBase,frameRate}=telecineClock(step.settings,input);return Object.freeze({timeBase,frameRate});};
/**
 * Actor and timed paths of single-input chains. Each pattern digit is the number of fields the next frame lasts; frames are
 * restamped in the time base times 2 * digits / sum. Every non-paletted, non-bitstream format with frame storage here runs.
 */
export const telecineOperator=defineVideoOperator<never,TelecineStep>({name:'telecine',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['telecine','telecine=pattern=3222','telecine=first_field=bottom:pattern=2332','format=gbrp,telecine'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:parseTelecineOptions(token.options)}),
 formats:()=>telecinePixelFormats,
 rateClock:(step,input)=>clock(step,input),
 rateConverter<F>(step:TelecineStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
  return Object.assign(createTelecineConverter<F>(step.settings,input,options),{outputClock:clock(step,input)});
 },
 stateful:()=>true});
