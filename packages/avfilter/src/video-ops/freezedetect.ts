// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_freezedetect.c and scene_sad.c. See ../../NOTICE-FREEZEDETECT.
import {AV_ROUND_NEAR_INF,rescaleQRounding,timestampString} from '@edge-ffmpeg/avutil';
import type {Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {NOPTS} from '../video-frame-buffer.js';
import type {BufferedFrame} from '../video-frame-buffer.js';
import {AV_LOG_INFO,checkedDetectFrame,createDetectConverter,detectClock,parseDetectOptions,sadGeometry,sceneSad} from '../video-detect.js';
import type {DetectOption} from '../video-detect.js';
import {optionRefusal} from './native-option-values.js';
import {defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
export type FreezedetectStep={readonly name:'freezedetect';readonly noise:number;readonly duration:bigint};
/** freezedetect_options: n/noise (AV_OPT_TYPE_DOUBLE 0..1, 0.001) and d/duration (AV_OPT_TYPE_DURATION 0..INT64_MAX microseconds, 2 s). */
const table:readonly DetectOption[]=[
 {name:'n',field:'noise',kind:'double',min:0,max:1,defaultValue:0.001},{name:'noise',field:'noise',kind:'double',min:0,max:1,defaultValue:0.001},
 {name:'d',field:'duration',kind:'duration',min:0,max:Number.MAX_SAFE_INTEGER,defaultValue:2000000},{name:'duration',field:'duration',kind:'duration',min:0,max:Number.MAX_SAFE_INTEGER,defaultValue:2000000},
];
/** The pinned pix_fmts in declared order (native-endian names). */
export const freezedetectPixelFormats:readonly string[]=Object.freeze(('yuv420p yuyv422 rgb24 bgr24 yuv422p yuv444p yuv410p yuv411p gray yuvj420p yuvj422p yuvj444p uyvy422 nv12 nv21 argb rgba abgr bgra gray16le '+
 'yuv440p yuvj440p yuva420p yuv420p16le yuv422p16le yuv444p16le ya8 yuv420p9le yuv420p10le yuv422p10le yuv444p9le yuv444p10le yuv422p9le gbrp gbrp9le gbrp10le gbrp16le yuva422p yuva444p '+
 'yuva420p9le yuva422p9le yuva444p9le yuva420p10le yuva422p10le yuva444p10le yuva420p16le yuva422p16le yuva444p16le nv16 yvyu422 gbrap gbrap16le yuv420p12le yuv420p14le yuv422p12le yuv422p14le '+
 'yuv444p12le yuv444p14le gbrp12le gbrp14le yuvj411p yuv440p10le yuv440p12le gbrap12le gbrap10le gray12le gray10le gray9le gray14le').split(' '));
/** The eight-bit members with frame storage here (ff_scene_sad_c). */
export const freezedetectExecutableFormats:readonly string[]=Object.freeze(freezedetectPixelFormats.filter(executableFormat));
export function parseFreezedetectOptions(args:string|null):FreezedetectStep{
 const values=parseDetectOptions('freezedetect',args,table);
 return Object.freeze({name:'freezedetect' as const,noise:values.noise as number,duration:values.duration as bigint});
}
const MICROSECONDS:Rational=Object.freeze({num:1n,den:1000000n});
/** is_frozen: the SAD over every plane config_input sized, mafd = sad / count / 2^8, frozen when mafd <= noise. */
export function freezeMafd(reference:VideoFrameData,frame:VideoFrameData):number{
 const {widths,heights}=sadGeometry(frame.pixelFormat,frame.width,frame.height);let sad=0,count=0;
 for(let plane=0;plane<4;plane++)if(widths[plane]){sad+=sceneSad(frame.planes[plane]!,frame.linesizes[plane]!,reference.planes[plane]!,reference.linesizes[plane]!,widths[plane]!,heights[plane]!);count+=widths[plane]!*heights[plane]!;}
 return sad/count/256;
}
/**
 * One freezedetect instance (activate): every frame after the first is compared with the reference frame; once the time
 * since the reference reaches duration, freeze_start is set on the first frozen frame and freeze_duration/freeze_end on the
 * frame that ends the freeze, each also logged as "key: value". A frame that is not frozen becomes the reference. The
 * duration is the pts distance in microseconds, or the frame count over the link frame rate across a discontinuity.
 */
export function createFreezedetectConverter<F>(step:FreezedetectStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
 const clock=detectClock('freezedetect',input),{timeBase,frameRate}=clock,video=options.video!,instance=options.instance??'freezedetect',report=options.report;
 let reference:BufferedFrame<F>|null=null,n=0n,referenceN=0n,frozenState=false;
 return createDetectConverter<F>('freezedetect',clock,options,96,release=>({
  held:()=>reference?[reference]:[],
  frame(held){
   let frozen=false,metadata:Record<string,string>|null=null,keep=false;
   try{
    options.signal?.throwIfAborted();
    const frame=checkedDetectFrame('freezedetect',video(held.frame),options.maxFrameBytes,freezedetectExecutableFormats);n++;
    if(reference){
     const referencePts=reference.pts,pts=held.pts;let duration:bigint;
     if(referencePts===NOPTS||pts===NOPTS||pts<referencePts)duration=frameRate.num>0n?rescaleQRounding(n-referenceN,{num:frameRate.den,den:frameRate.num},MICROSECONDS,AV_ROUND_NEAR_INF):0n;
     else duration=rescaleQRounding(BigInt.asIntN(64,pts-referencePts),timeBase,MICROSECONDS,AV_ROUND_NEAR_INF);
     frozen=freezeMafd(video(reference.frame),frame)<=step.noise;
     if(duration>=step.duration){
      const set=(key:string,value:string)=>{report?.log?.(instance,AV_LOG_INFO,`${key}: ${value}\n`);(metadata??={})[key]=value;};
      if(!frozenState)set('lavfi.freezedetect.freeze_start',timestampString(referencePts===NOPTS?null:referencePts,timeBase));
      if(!frozen){set('lavfi.freezedetect.freeze_duration',timestampString(duration,MICROSECONDS));set('lavfi.freezedetect.freeze_end',timestampString(pts===NOPTS?null:pts,timeBase));}
      frozenState=frozen;
     }
    }
    if(!frozen){const old=reference;reference=held;referenceN=n;keep=true;if(old)release(old);}
   }finally{if(!keep)release(held);}
   return {pass:true,metadata};
  }
 }));
}
/** enable= fails like Native (no timeline support); runtime commands are refused. */
export const freezedetectOperator=defineVideoOperator<never,FreezedetectStep>({name:'freezedetect',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,reportsFrames:true,
 examples:['freezedetect','freezedetect=n=0.1:d=0.04','freezedetect=0.5:0,vflip'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:parseFreezedetectOptions(token.options)}),
 formats:()=>freezedetectPixelFormats,
 validate:pixelFormat=>{if(!freezedetectExecutableFormats.includes(pixelFormat))throw optionRefusal(`freezedetect in pixel format ${pixelFormat} is not implemented`);},
 rateClock:(_step,input)=>detectClock('freezedetect',input),
 rateConverter:(step,input,options)=>createFreezedetectConverter(step,input,options),
 stateful:()=>true});
