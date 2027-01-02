// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_blackdetect.c and vf_blackdetect.h. See ../../NOTICE-BLACKDETECT.
import {pixelLayout,timestampString} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {NOPTS} from '../video-frame-buffer.js';
import {AV_LOG_INFO,checkedDetectFrame,createDetectConverter,detectClock,parseDetectOptions} from '../video-detect.js';
import type {DetectOption} from '../video-detect.js';
import {optionRefusal} from './native-option-values.js';
import {defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
export type BlackdetectStep={readonly name:'blackdetect';readonly blackMinDuration:number;readonly pictureBlackRatio:number;readonly pixelBlack:number;readonly alpha:boolean};
/** blackdetect_options in AVOption order; d/black_min_duration, picture_black_ratio_th/pic_th and pixel_black_th/pix_th share offsets. */
const table:readonly DetectOption[]=[
 {name:'d',field:'blackMinDuration',kind:'double',min:0,max:Number.MAX_VALUE,defaultValue:2},{name:'black_min_duration',field:'blackMinDuration',kind:'double',min:0,max:Number.MAX_VALUE,defaultValue:2},
 {name:'picture_black_ratio_th',field:'pictureBlackRatio',kind:'double',min:0,max:1,defaultValue:.98},{name:'pic_th',field:'pictureBlackRatio',kind:'double',min:0,max:1,defaultValue:.98},
 {name:'pixel_black_th',field:'pixelBlack',kind:'double',min:0,max:1,defaultValue:.10},{name:'pix_th',field:'pixelBlack',kind:'double',min:0,max:1,defaultValue:.10},
 {name:'alpha',field:'alpha',kind:'bool',min:0,max:1,defaultValue:0},
];
const yuvj='yuvj411p yuvj420p yuvj422p yuvj444p yuvj440p',yuva='yuva420p yuva422p yuva444p yuva444p9le yuva444p10le yuva444p12le yuva444p16le yuva422p9le yuva422p10le yuva422p12le yuva422p16le yuva420p9le yuva420p10le yuva420p16le';
/** query_format's lists (native-endian names): yuva_formats with alpha=1, yuv_formats otherwise. */
export const blackdetectPixelFormats:readonly string[]=Object.freeze(`gray yuv410p yuv411p yuv420p yuv422p yuv440p yuv444p nv12 nv21 ${yuvj} gray10le gray12le gray14le gray16le yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv444p10le yuv440p10le yuv444p12le yuv422p12le yuv420p12le yuv440p12le yuv444p14le yuv422p14le yuv420p14le yuv420p16le yuv422p16le yuv444p16le ${yuva}`.split(' '));
export const blackdetectAlphaPixelFormats:readonly string[]=Object.freeze(yuva.split(' '));
/** The eight-bit members with frame storage here (depth 8: count_pixels8_c). */
export const blackdetectExecutableFormats:readonly string[]=Object.freeze(blackdetectPixelFormats.filter(executableFormat));
export function parseBlackdetectOptions(args:string|null):BlackdetectStep{
 const values=parseDetectOptions('blackdetect',args,table);
 return Object.freeze({name:'blackdetect' as const,blackMinDuration:values.blackMinDuration as number,pictureBlackRatio:values.pictureBlackRatio as number,pixelBlack:values.pixelBlack as number,alpha:values.alpha as boolean});
}
const INT64_MAX=(1n<<63n)-1n,INT64_MIN=-(1n<<63n);
/** config_input: black_min_duration_time / av_q2d(time_base) converted to int64 (truncation; fcvtzs saturates). */
export function blackMinDurationTicks(seconds:number,timeBase:Rational):bigint{
 const value=seconds/(Number(timeBase.num)/Number(timeBase.den));
 if(Number.isNaN(value))return 0n;if(value>=9223372036854775807)return INT64_MAX;if(value<=-9223372036854775808)return INT64_MIN;
 return BigInt(Math.trunc(value));
}
/** filter_frame's pixel_black_th_i (depth 8, factor 1): full range pixel_black_th * 255, else 16 + pixel_black_th * 219, truncated. */
export const blackPixelThreshold=(pixelBlack:number,full:boolean)=>Math.trunc(full?pixelBlack*255:16+pixelBlack*(235-16));
/** count_pixels8_c over one plane. */
export function countBlackPixels(plane:Uint8Array,stride:number,width:number,height:number,threshold:number):number{
 let counter=0;for(let y=0;y<height;y++){const row=y*stride;for(let x=0;x<width;x++)if(plane[row+x]!<=threshold)counter++;}return counter;
}
const ts=(pts:bigint,timeBase:Rational)=>timestampString(pts===NOPTS?null:pts,timeBase);
/**
 * One blackdetect instance: the per-frame black ratio against picture_black_ratio_th, black_start/black_end metadata on
 * the frames that open and close a black interval, check_black_end's log for intervals of at least black_min_duration,
 * and uninit's log for an interval still open at the end (ending at the last frame's pts). Frames pass unchanged.
 * A frame is full range when its format is a yuvj member, when alpha is checked, or for gray (the graph gives non-regular
 * YUV links AVCOL_RANGE_JPEG) or a frame marked JPEG range.
 */
export function createBlackdetectConverter<F>(step:BlackdetectStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
 const clock=detectClock('blackdetect',input),timeBase=clock.timeBase,video=options.video!,instance=options.instance??'blackdetect',report=options.report;
 const minimum=blackMinDurationTicks(step.blackMinDuration,timeBase),formats=step.alpha?blackdetectAlphaPixelFormats.filter(executableFormat):blackdetectExecutableFormats;
 let started=false,blackStart=0n,blackEnd=0n,lastPts=0n;
 const checkEnd=()=>{if(BigInt.asIntN(64,blackEnd-blackStart)>=minimum)report?.log?.(instance,AV_LOG_INFO,`black_start:${ts(blackStart,timeBase)} black_end:${ts(blackEnd,timeBase)} black_duration:${timestampString(BigInt.asIntN(64,blackEnd-blackStart),timeBase)}\n`);};
 return createDetectConverter<F>('blackdetect',clock,options,64,release=>({
  held:()=>[],
  frame(held){
   let metadata:Record<string,string>|null=null;
   try{
    options.signal?.throwIfAborted();
    const frame=checkedDetectFrame('blackdetect',video(held.frame),options.maxFrameBytes,formats),layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);
    const full=frame.metadata.colorRange===2||frame.metadata.colorRange==='pc'||frame.pixelFormat.startsWith('yuvj')||layout.pixelFormat==='gray'||step.alpha,plane=step.alpha?3:0;
    const count=countBlackPixels(frame.planes[plane]!,frame.linesizes[plane]!,frame.width,frame.height,blackPixelThreshold(step.pixelBlack,full));
    const ratio=count/(frame.width*frame.height);
    if(ratio>=step.pictureBlackRatio){if(!started){started=true;blackStart=held.pts;metadata={'lavfi.black_start':ts(blackStart,timeBase)};}}
    else if(started){started=false;blackEnd=held.pts;checkEnd();metadata={'lavfi.black_end':ts(blackEnd,timeBase)};}
    lastPts=held.pts;
   }finally{release(held);}
   return {pass:true,metadata};
  },
  // FIXME upstream: black_end should be last_picref_pts + last_picref_duration.
  uninit(){if(started){blackEnd=lastPts;checkEnd();}}
 }));
}
/** enable= fails like Native (no timeline support); runtime commands are refused. Chain-only rate operator: frames pass
 * through the activation actors and the timed executor, which carry the filter log. */
export const blackdetectOperator=defineVideoOperator<never,BlackdetectStep>({name:'blackdetect',role:'rate',paths:['actor','timed'],readsColorProperties:['range'],chainOnly:true,refusesCommands:true,uninitLog:true,reportsFrames:true,
 examples:['blackdetect','blackdetect=d=0:pic_th=0.5','blackdetect=0.1:0.9:0.2,hflip'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:parseBlackdetectOptions(token.options)}),
 formats:step=>step.alpha?blackdetectAlphaPixelFormats:blackdetectPixelFormats,
 validate:(pixelFormat,step)=>{const formats=step.alpha?blackdetectAlphaPixelFormats.filter(executableFormat):blackdetectExecutableFormats;if(!formats.includes(pixelFormat))throw optionRefusal(`blackdetect in pixel format ${pixelFormat} is not implemented`);},
 rateClock:(_step,input)=>detectClock('blackdetect',input),
 rateConverter:(step,input,options)=>createBlackdetectConverter(step,input,options),
 stateful:()=>true});
