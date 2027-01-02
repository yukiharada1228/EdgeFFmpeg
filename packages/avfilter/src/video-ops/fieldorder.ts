// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table and format query adapted from pinned FFmpeg libavfilter/vf_fieldorder.c (fieldorder_options, query_formats).
// See ../../NOTICE-INTERLACE.
import {createFieldorderConverter} from '../video-interlace.js';
import {defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
import {fieldOrderFormats} from './formats.js';
import {finishNativeOptions,nativeIntOption,optionRefusal,scanNativeOptions} from './native-option-values.js';
import {fieldorderWritable} from './field-flags.js';
/** writable is the av_frame_is_writable outcome the timed planner derives from the upstream chain (fieldorderWritable). */
export type FieldorderStep={readonly name:'fieldorder';readonly tff:boolean;readonly writable:boolean};
/** fieldorder_options: order (AV_OPT_TYPE_INT 0..1, default tff; bff 0, tff 1). enable= (TIMELINE_GENERIC) is refused. */
export function parseFieldorderOptions(args:string|null):FieldorderStep{
 const scan=scanNativeOptions('fieldorder',args,['order']);let order=1;
 for(const {value}of scan.options)order=nativeIntOption('fieldorder','order',value,0,1,1,new Map([['bff',0],['tff',1]]));
 finishNativeOptions('fieldorder',scan,true);
 return Object.freeze({name:'fieldorder' as const,tff:order===1,writable:true});
}
const clock=(input:VideoRateClock):VideoRateClock=>Object.freeze({timeBase:Object.freeze({...input.timeBase}),frameRate:Object.freeze({...input.frameRate})});
/**
 * Actor and timed paths of single-input chains. Interlaced frames of the other field order move one line up or down
 * (in place when the frame is writable there, else into a fresh frame, whose replacement line differs); every other frame
 * passes unchanged. Formats without vertical chroma subsampling with frame storage here run. A fresh frame of at most two
 * lines, whose other lines Native leaves uninitialised, is refused.
 */
export const fieldorderOperator=defineVideoOperator<never,FieldorderStep>({name:'fieldorder',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['fieldorder','fieldorder=bff','weave,fieldorder=bff','telecine,fieldorder=bff','format=gbrp,fieldorder=order=bff'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:parseFieldorderOptions(token.options)}),
 formats:()=>fieldOrderFormats,
 rateClock:(_step,input)=>clock(input),
 rateConverter<F>(step:FieldorderStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
  return Object.assign(createFieldorderConverter<F>(step.tff,step.writable,options),{outputClock:clock(input)});
 },
 upstreamStep:(step,upstream,input)=>{
  const writable=fieldorderWritable(upstream);
  if(!writable&&input.height<=2)throw optionRefusal('fieldorder of frames at most two lines high that are not writable is not implemented (Native leaves lines uninitialised)');
  return Object.freeze({...step,writable});
 },
 stateful:()=>true});
