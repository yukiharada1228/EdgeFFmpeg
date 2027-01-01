// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_scdet.c and scene_sad.c. See ../../NOTICE-SCDET.
import {formatFixed,timestampString} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {NOPTS} from '../video-frame-buffer.js';
import type {BufferedFrame} from '../video-frame-buffer.js';
import {AV_LOG_INFO,checkedDetectFrame,createDetectConverter,detectClock,parseDetectOptions,sadGeometry,sceneSad} from '../video-detect.js';
import type {DetectOption} from '../video-detect.js';
import {optionRefusal} from './native-option-values.js';
import {defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
export type ScdetStep={readonly name:'scdet';readonly threshold:number;readonly pass:boolean};
/** scdet_options: threshold/t (AV_OPT_TYPE_DOUBLE 0..100, 10) and sc_pass/s (AV_OPT_TYPE_BOOL, 0). */
const table:readonly DetectOption[]=[
 {name:'threshold',field:'threshold',kind:'double',min:0,max:100,defaultValue:10},{name:'t',field:'threshold',kind:'double',min:0,max:100,defaultValue:10},
 {name:'sc_pass',field:'pass',kind:'bool',min:0,max:1,defaultValue:0},{name:'s',field:'pass',kind:'bool',min:0,max:1,defaultValue:0},
];
/** The pinned pix_fmts in declared order (native-endian names). */
export const scdetPixelFormats:readonly string[]=Object.freeze('rgb24 bgr24 rgba abgr bgra gray yuv420p yuvj420p yuv422p yuvj422p yuv440p yuvj440p yuv444p yuvj444p yuv420p9le yuv420p10le yuv420p12le yuv422p9le yuv422p10le yuv422p12le yuv444p9le yuv444p10le yuv444p12le'.split(' '));
/** The eight-bit members with frame storage here (ff_scene_sad_c). */
export const scdetExecutableFormats:readonly string[]=Object.freeze(scdetPixelFormats.filter(executableFormat));
export function parseScdetOptions(args:string|null):ScdetStep{
 const values=parseDetectOptions('scdet',args,table);
 return Object.freeze({name:'scdet' as const,threshold:values.threshold as number,pass:values.pass as boolean});
}
/** config_input's nb_planes: 1 for planar YUV with three or more components, else av_pix_fmt_count_planes (1 for every
 * listed eight-bit format), so only plane 0 is compared. mafd = sad * 100 / count / 2^8. */
export function sceneMafd(previous:VideoFrameData,frame:VideoFrameData):number{
 const {widths,heights}=sadGeometry(frame.pixelFormat,frame.width,frame.height);
 const sad=sceneSad(previous.planes[0]!,previous.linesizes[0]!,frame.planes[0]!,frame.linesizes[0]!,widths[0]!,heights[0]!);
 return sad*100/(widths[0]!*heights[0]!)/256;
}
/** get_scene_score's av_clipf(FFMIN(mafd, diff), 0, 100.): the minimum narrowed to float, clamped in float. */
export const sceneScore=(mafd:number,previousMafd:number)=>{const diff=Math.abs(mafd-previousMafd),value=Math.fround(mafd>diff?diff:mafd);return value<0?0:value>100?100:value;};
/**
 * One scdet instance (activate): each frame is scored against the previous one (the first scores 0), lavfi.scd.mafd and
 * lavfi.scd.score are set as "%0.3f", and a score at or above the threshold is logged and sets lavfi.scd.time. With
 * sc_pass only those frames pass; the others are dropped.
 */
export function createScdetConverter<F>(step:ScdetStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
 const clock=detectClock('scdet',input),{timeBase}=clock,video=options.video!,instance=options.instance??'scdet',report=options.report;
 let previous:BufferedFrame<F>|null=null,previousMafd=0;
 return createDetectConverter<F>('scdet',clock,options,80,release=>({
  held:()=>previous?[previous]:[],
  frame(held){
   let kept=false,score=0;
   try{
    options.signal?.throwIfAborted();
    const frame=checkedDetectFrame('scdet',video(held.frame),options.maxFrameBytes,scdetExecutableFormats);
    if(previous){const before=video(previous.frame);if(before.width===frame.width&&before.height===frame.height){const mafd=sceneMafd(before,frame);score=sceneScore(mafd,previousMafd);previousMafd=mafd;}}
    const old=previous;previous=held;kept=true;if(old)release(old);
   }finally{if(!kept)release(held);}
   const metadata:Record<string,string>={'lavfi.scd.mafd':formatFixed(previousMafd,3),'lavfi.scd.score':formatFixed(score,3)},detected=score>=step.threshold;
   if(detected){const time=timestampString(held.pts===NOPTS?null:held.pts,timeBase);report?.log?.(instance,AV_LOG_INFO,`lavfi.scd.score: ${formatFixed(score,3)}, lavfi.scd.time: ${time}\n`);metadata['lavfi.scd.time']=time;}
   return {pass:!step.pass||detected,metadata};
  }
 }));
}
/** enable= fails like Native (no timeline support); runtime commands are refused. */
export const scdetOperator=defineVideoOperator<never,ScdetStep>({name:'scdet',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,reportsFrames:true,
 examples:['scdet','scdet=t=0','scdet=threshold=5:sc_pass=1,hflip'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:parseScdetOptions(token.options)}),
 formats:()=>scdetPixelFormats,
 validate:pixelFormat=>{if(!scdetExecutableFormats.includes(pixelFormat))throw optionRefusal(`scdet in pixel format ${pixelFormat} is not implemented`);},
 rateClock:(_step,input)=>detectClock('scdet',input),
 rateConverter:(step,input,options)=>createScdetConverter(step,input,options),
 stateful:()=>true});
