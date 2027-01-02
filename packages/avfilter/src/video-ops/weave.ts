// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table, format query and configuration adapted from pinned FFmpeg libavfilter/vf_weave.c (weave_options,
// query_formats, config_props_output, init of doubleweave). See ../../NOTICE-INTERLACE.
import {createWeaveConverter,weaveClock} from '../video-interlace.js';
import {defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
import {negotiableDescriptors} from './formats.js';
import {finishNativeOptions,nativeIntOption,scanNativeOptions} from './native-option-values.js';
export type WeaveStep={readonly name:'weave'|'doubleweave';readonly firstField:0|1};
/** The "field" unit of weave_options and telecine_options. */
export const fieldConstants:ReadonlyMap<string,number>=new Map([['top',0],['t',0],['bottom',1],['b',1]]);
/** weave_options (shared by doubleweave): first_field (AV_OPT_TYPE_INT 0..1, default top). No timeline support. */
export function parseWeaveOptions(name:'weave'|'doubleweave',args:string|null):WeaveStep{
 const scan=scanNativeOptions(name,args,['first_field']);let firstField=0;
 for(const {value}of scan.options)firstField=nativeIntOption(name,'first_field',value,0,1,0,fieldConstants);
 finishNativeOptions(name,scan,false);
 return Object.freeze({name,firstField:firstField as 0|1});
}
/** query_formats: ff_formats_pixdesc_filter(0, PAL | HWACCEL) in AVPixelFormat order. */
export const weavePixelFormats:readonly string[]=Object.freeze(negotiableDescriptors.filter(descriptor=>!(descriptor.flags&2)).map(descriptor=>descriptor.name));
function weaveOperator(name:'weave'|'doubleweave'){
 const double=name==='doubleweave';
 return defineVideoOperator<never,WeaveStep>({name,role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
  examples:[name,`${name}=first_field=bottom`,`${name}=b`,`format=gbrp,${name}`],
  parseTimed:token=>({inputs:1,outputs:1,configuration:parseWeaveOptions(name,token.options)}),
  formats:()=>weavePixelFormats,
  geometry:(_step,[input])=>Object.freeze({width:input!.width,height:input!.height*2}),
  rateClock:(_step,input)=>weaveClock(input,double),
  rateConverter<F>(step:WeaveStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
   return Object.assign(createWeaveConverter<F>(step.firstField,double,input,options),{outputClock:weaveClock(input,double)});
  },
  stateful:()=>true});
}
/**
 * Actor and timed paths of single-input chains. weave halves the frame rate and doubles the time base, pairing frames;
 * doubleweave keeps the clock and weaves every frame with the previous one. Every non-paletted format with frame storage
 * here runs (line copies). The converter holds one frame.
 */
export const weaveOperatorDescriptor=weaveOperator('weave');
export const doubleweaveOperator=weaveOperator('doubleweave');
