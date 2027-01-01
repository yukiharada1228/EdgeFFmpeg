// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_framestep.c (framestep_options, config_output_props, filter_frame) and
// libavutil/rational.c av_div_q. See ../../NOTICE and ../../NOTICE-FRAMESTEP.
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {createLegacyRateConverter} from '../video-legacy-rate.js';
import type {BufferedRateConverter} from '../video-frame-buffer.js';
import {defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
import {finishNativeOptions,nativeIntOption,optionRefusal,scanNativeOptions} from './native-option-values.js';
export type FramestepStep={readonly name:'framestep';readonly step:number};
/** framestep_options: step (AV_OPT_TYPE_INT, default 1, 1 to INT_MAX). enable= (TIMELINE_GENERIC) is refused. */
export function parseFramestepOptions(args:string|null):FramestepStep{
 let step=1;const scan=scanNativeOptions('framestep',args,['step']);
 for(const {name,value}of scan.options)if(name==='step')step=nativeIntOption('framestep',name,value,1,2147483647,1);
 finishNativeOptions('framestep',scan,true);
 return Object.freeze({name:'framestep' as const,step});
}
const valid=(q:{readonly num:bigint;readonly den:bigint})=>q.num>0n&&q.den>0n;
/** config_output_props: the time base is kept and frame_rate = av_div_q(frame_rate, step/1) = av_reduce(num, den * step, INT_MAX). */
export function framestepClock(step:number,input:VideoRateClock):VideoRateClock{
 if(!valid(input.timeBase))throw optionRefusal('framestep on a link with an invalid time base is not implemented');
 const rate=input.frameRate,reduced=reduceBoundedRational(rate.num,rate.den*BigInt(step));
 return Object.freeze({timeBase:Object.freeze({...input.timeBase}),frameRate:Object.freeze({num:reduced.num,den:reduced.den})});
}
/** filter_frame: the frame numbered n (frame_count_out before the frame, from 0) passes unchanged when n % step is 0; others are dropped. */
export function createFramestepConverter<F>(step:number,options:VideoRateConverterOptions<F>):BufferedRateConverter<F>{
 let count=0;
 return createLegacyRateConverter<F>('framestep',options,16,release=>({
  held:()=>[],
  filterFrame(frame){
   const keep=count%step===0;count++;
   if(keep)return {output:{frame:frame.frame,pts:frame.pts,duration:null},owned:frame};
   release(frame);return null;
  },
  flush:()=>({output:null,statusAtOnce:true})
 }));
}
/** Actor and timed paths of single-input chains only; metadata only, every pixel format passes. */
export const framestepOperator=defineVideoOperator<never,FramestepStep>({name:'framestep',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['framestep','framestep=2','framestep=step=3'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:parseFramestepOptions(token.options)}),
 rateClock:(step,input)=>framestepClock(step.step,input),
 rateConverter<F>(step:FramestepStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
  const outputClock=framestepClock(step.step,input);
  return Object.assign(createFramestepConverter<F>(step.step,options),{outputClock});
 },
 stateful:()=>true});
