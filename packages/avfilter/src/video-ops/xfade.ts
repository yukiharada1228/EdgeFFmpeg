// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table, format list and configuration adapted from pinned FFmpeg libavfilter/vf_xfade.c (xfade_options,
// pix_fmts, config_output) and the AV_OPT_TYPE_INT unit-constant and DURATION rules of libavutil/opt.c. See
// ../../NOTICE and ../../NOTICE-XFADE.
import {rescale} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {scanTrimOptions,trimOptionValue} from '../trim-options.js';
import {createXfadeActivator,createXfadeContext,xfadeBlend,xfadeImplementedTransitions,xfadeTransitionNames} from '../video-xfade.js';
import type {XfadeTransition} from '../video-xfade.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoShape,VideoTransitionInstance} from './descriptor.js';
/** transition is the Native name; expr the custom expression string (kept for the custom refusal, ignored otherwise). */
export type XfadeStep={readonly name:'xfade';readonly transition:string;readonly duration:bigint;readonly offset:bigint;readonly expression:string|null};
const shorthand=['transition','duration','offset','expr'];
const generic=['threads','thread_type','extra_hw_frames'];
// Native statuses: EINVAL 234, ERANGE 222, AVERROR_OPTION_NOT_FOUND 8, AVERROR_PATCHWELCOME 176. Refusals exit 1.
const native=(message:string,exitCode:number)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
const applying=(name:string,reason:string)=>`Error applying option '${name}' to filter 'xfade': ${reason}`;
const MAX_DURATION=60000000n;
const durationFailures={
 duration:(name:string)=>native(applying(name,'Invalid argument'),234),emptyInteger:(name:string)=>native(applying(name,'Invalid argument'),234),
 nonLiteral:(name:string)=>refusal(`Only duration xfade ${name} values are implemented`),inexact:(name:string)=>refusal(`xfade ${name} beyond 2^53 is not implemented`),
 range:(name:string)=>native(applying(name,'Result too large'),222)
};
/**
 * ff_filter_opt_parse then av_opt_set for each option in order. transition is an AV_OPT_TYPE_INT with 59 unit constants:
 * set_string_number accepts a value only when it names a constant exactly; anything else overflows its 64-entry
 * const_values array ('const_values array too small for transition') and fails with AVERROR_PATCHWELCOME, even numbers.
 * duration (0..60 s) and offset (int64 microseconds) go through av_parse_time.
 */
export function parseXfadeOptions(args:string|null):XfadeStep{
 let transition='fade',duration=1000000n,offset=0n,expression:string|null=null,timeline=false;
 if(args!==null){
  // The graph parser has already removed one quoting level; a second level would need av_get_token again.
  if(/['\\]/.test(args))throw refusal('Quoted or escaped xfade options are not implemented');
  for(const {name,value}of scanTrimOptions(args,shorthand,{noName:rest=>native(`No option name near '${rest}'`,234)})){
   if(!shorthand.includes(name)&&name.startsWith('/')&&(shorthand.includes(name.slice(1))||generic.includes(name.slice(1))||name==='/enable'))throw refusal(`xfade option ${name} (loading the value from a file) is not implemented`);
   if(name==='enable'){timeline=true;continue;}
   if(name==='transition'){if(value!=='custom'&&!xfadeTransitionNames.includes(value))throw native(applying(name,'Not yet implemented in FFmpeg, patches welcome'),176);transition=value;}
   else if(name==='duration'){duration=trimOptionValue(name,'duration',value,0n,durationFailures);if(duration>MAX_DURATION)throw durationFailures.range(name);}
   else if(name==='offset')offset=trimOptionValue(name,'duration',value,undefined,durationFailures);
   else if(name==='expr')expression=value;
   else if(generic.includes(name))throw refusal(`xfade generic option ${name} is not implemented`);
   else throw native(applying(name,'Option not found'),8);
  }
 }
 // xfade has no timeline: filter initialization fails with AVERROR_PATCHWELCOME after every option is applied.
 if(timeline)throw native("Timeline ('enable' option) not supported with filter 'xfade'",176);
 if(transition==='custom'&&expression!==null)throw refusal('xfade transition=custom (expr) is not implemented');
 if(transition!=='custom'&&!(xfadeImplementedTransitions as readonly string[]).includes(transition))throw refusal(`xfade transition ${transition} is not implemented`);
 return Object.freeze({name:'xfade' as const,transition,duration,offset,expression});
}
/** FILTER_PIXFMTS_ARRAY(pix_fmts) in declared order (native-endian names); every link of the filter shares it. */
export const xfadePixelFormats:readonly string[]=Object.freeze(('yuva444p yuvj444p yuv444p gbrp gbrap gray yuva444p9le gbrp9le yuv444p10le yuva444p10le gbrp10le gbrap10le gray10le '+
 'yuv444p12le yuva444p12le gbrp12le gbrap12le gray12le yuv444p14le gbrp14le yuv444p16le yuva444p16le gbrp16le gbrap16le gray16le').split(' '));
/**
 * Plan-time format check. fadegrays on YUV and gray reads the second input's luma and alpha rows with the first input's
 * linesize (yf1 = b->data[0] + y * a->linesize[0] in vf_xfade.c), so Native's result depends on its frame strides (a
 * decoded frame and a converted frame differ); it is refused. The GBRP branch reads each frame with its own linesize.
 */
export function xfadeValidate(pixelFormat:string,step:XfadeStep):void{
 if(step.transition==='fadegrays'&&pixelFormat!=='gbrp')throw refusal(`xfade fadegrays in pixel format ${pixelFormat} is not implemented`);
}
const sameRational=(a:Rational,b:Rational)=>a.num===b.num&&a.den===b.den;
/** config_output size check, in Native's words (AVERROR(EINVAL)). */
export function xfadeGeometry(inputs:readonly VideoShape[]):{width:number;height:number}{
 const [a,b]=inputs;if(!a||!b||inputs.length!==2)throw new Error('xfade needs two inputs');
 if(a.width!==b.width||a.height!==b.height)throw native(`First input link main parameters (size ${a.width}x${a.height}) do not match the corresponding second input link xfade parameters (size ${b.width}x${b.height})`,234);
 return {width:a.width,height:a.height};
}
/**
 * config_output after the size check: equal time bases, a known first-input frame rate and equal frame rates, in
 * Native's words; the output keeps the first input's clock. transition=custom without expr fails as Native does. The
 * dissolve hash reproduces the darwin-arm64 libm sinf; other numeric profiles are refused.
 */
export function xfadeClock(step:XfadeStep,inputs:readonly VideoRateClock[],instance:string,numericProfile?:ExpressionNumericProfile):VideoRateClock{
 const [a,b]=inputs;if(!a||!b||inputs.length!==2)throw new Error('xfade needs two inputs');
 if(!sameRational(a.timeBase,b.timeBase))throw native(`First input link main timebase (${a.timeBase.num}/${a.timeBase.den}) do not match the corresponding second input link xfade timebase (${b.timeBase.num}/${b.timeBase.den})`,234);
 if(!a.frameRate.num||!a.frameRate.den)throw native(`The inputs needs to be a constant frame rate; current rate of ${a.frameRate.num}/${a.frameRate.den} is invalid`,234);
 if(!sameRational(a.frameRate,b.frameRate))throw native(`First input link main frame rate (${a.frameRate.num}/${a.frameRate.den}) do not match the corresponding second input link xfade frame rate (${b.frameRate.num}/${b.frameRate.den})`,234);
 if(step.transition==='custom')throw native(`Failed to configure output pad on ${instance}`,234);
 if(step.transition==='dissolve'&&numericProfile!==undefined&&numericProfile!=='darwin-arm64')throw refusal(`xfade dissolve depends on the host libm sinf and is implemented for the darwin-arm64 profile only`);
 if(a.timeBase.num<=0n||a.timeBase.den<=0n)throw refusal('xfade on a link with an invalid time base is not implemented');
 return Object.freeze({timeBase:Object.freeze({...a.timeBase}),frameRate:Object.freeze({...a.frameRate})});
}
const MICROSECONDS={num:1n,den:1000000n};
/** One configured instance: the activate state machine and xfade_frame for the negotiated link. */
export function xfadeInstance<F>(step:XfadeStep,clock:VideoRateClock,shape:VideoShape,ptsOf:(frame:F)=>bigint|null):VideoTransitionInstance<F>{
 const context=createXfadeContext(shape),transition=step.transition as XfadeTransition;
 const activator=createXfadeActivator<F>({offsetPts:rescale(step.offset,MICROSECONDS,clock.timeBase),durationPts:step.duration?rescale(step.duration,MICROSECONDS,clock.timeBase):0n},ptsOf);
 return {activate:(ports,wanted)=>activator.activate(ports,wanted),blend:(a:VideoFrameData,b:VideoFrameData,progress:number,options)=>xfadeBlend(transition,a,b,progress,context,options)};
}
/** Actor and timed paths: two inputs, one output, Native's activate (no frame synchronisation). */
export const xfadeOperator=defineVideoOperator<never,XfadeStep>({name:'xfade',role:'transition',paths:['actor','timed'],refusesCommands:true,
 examples:['split[a][b];[a][b]xfade=duration=0.04:offset=0.04','split[a][b];[a]hflip[c];[c][b]xfade=transition=wipeleft:duration=0.04:offset=0'],
 parseTimed:token=>({inputs:2,outputs:1,configuration:parseXfadeOptions(token.options)}),
 formats:()=>xfadePixelFormats,
 validate:(pixelFormat,step)=>xfadeValidate(pixelFormat,step),
 geometry:(_step,inputs)=>xfadeGeometry(inputs),
 transitionClock:(step,inputs,instance,numericProfile)=>xfadeClock(step,inputs,instance,numericProfile),
 transition:(step,clock,shape,ptsOf)=>xfadeInstance(step,clock,shape,ptsOf),
 stateful:()=>true});
