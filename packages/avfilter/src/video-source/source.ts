// SPDX-License-Identifier: LGPL-2.1-or-later
// Zero-input video source filters adapted from pinned FFmpeg libavfilter/vsrc_testsrc.c (the shared TestSourceContext:
// init, config_props and activate). See ../../NOTICE-VIDEO-SOURCES and docs/contributing/video-sources.md.
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {parseVideoSourceOptions,VideoSourceError} from './options.js';
import type {VideoSourceOption,VideoSourceRational,VideoSourceValues} from './options.js';
import {colorOptions,colorPixelFormats,colorNativePixelFormats,createColorRenderer} from './color.js';
import {nullsrcPixelFormats,createNullsrcRenderer} from './nullsrc.js';
import {testsrcOptions,createTestsrcRenderer} from './testsrc.js';
import {rgbtestsrcOptions,rgbtestsrcPixelFormats,rgbtestsrcNativePixelFormats,rgbtestsrcAbortingPixelFormats,createRgbtestsrcRenderer} from './rgbtestsrc.js';
import {commonVideoSourceOptions} from './options.js';
import {barsPixelFormats,createBarsRenderer} from './bars.js';
import type {BarsSourceName} from './bars.js';

export type VideoSourceName='color'|'nullsrc'|'testsrc'|'rgbtestsrc'|BarsSourceName;
/** Writes frame `index` (the source's nb_frame, its pts in timeBase units) into a tight pixelLayout buffer of the negotiated format. */
export type VideoSourceRenderer=(index:bigint,output:Uint8Array)=>void;
export interface VideoSourceDefinition {
 readonly name:VideoSourceName;
 readonly width:number;
 readonly height:number;
 /** The rate option as av_parse_video_rate reduced it; the link frame rate. */
 readonly frameRate:VideoSourceRational;
 /** av_inv_q(frame_rate): the link and frame time base. */
 readonly timeBase:VideoSourceRational;
 /** The sar option as written (not reduced): the link and frame sample aspect ratio. */
 readonly sampleAspectRatio:VideoSourceRational;
 /** The duration option in microseconds, or null for an endless source (negative). */
 readonly durationUs:bigint|null;
 /** The query_formats set (in its upstream order), or null when the source accepts every format (nullsrc). */
 readonly nativeFormats:readonly string[]|null;
 /** The members of the negotiable set this port renders. */
 readonly formats:readonly string[];
 /** The format negotiation picks when the sink accepts every format: the first query_formats entry. */
 readonly defaultFormat:string;
 /** draw_once: every frame repeats the first picture. */
 readonly drawOnce:boolean;
 /** Frames before activate signals EOF (the first pts whose av_rescale_q to AV_TIME_BASE_Q reaches the duration), or null when endless. */
 readonly frameCount:bigint|null;
 /** The renderer for a negotiated format; refuses formats outside `formats`. */
 renderer(format:string):VideoSourceRenderer;
 /** Parsed option values, for diagnostics and tests. */
 readonly values:VideoSourceValues;
}
export const videoSourceFilterNames:readonly VideoSourceName[]=Object.freeze(['color','nullsrc','testsrc','rgbtestsrc','smptebars','smptehdbars','pal75bars','pal100bars']);
/** Video sources of the pinned build that are not ported here; named in the refusal instead of a generic unknown-filter error. */
export const unportedVideoSourceNames:readonly string[]=Object.freeze(['allrgb','allyuv','cellauto','colorchart','colorspectrum','gradients','haldclutsrc','life','mandelbrot','sierpinski','testsrc2','yuvtestsrc','zoneplate']);
export function isVideoSource(name:string):name is VideoSourceName {return (videoSourceFilterNames as readonly string[]).includes(name);}
const INT_MAX=2147483647;
/**
 * Frames emitted before EOF: activate stops at the first pts with av_rescale_q(pts, time_base, AV_TIME_BASE_Q) >= duration,
 * i.e. the least i with i*tb.num*1000000 + tb.den/2 >= duration*tb.den (av_rescale_rnd NEAR_INF on non-negative values).
 */
export function videoSourceFrameCount(durationUs:bigint,timeBase:VideoSourceRational):bigint {
 const a=BigInt(timeBase.num)*1000000n,d=BigInt(timeBase.den),need=durationUs*d-d/2n;
 return need<=0n?0n:(need+a-1n)/a;
}
function definition(name:VideoSourceName,table:readonly VideoSourceOption[],args:string|null,numericProfile:ExpressionNumericProfile):{values:VideoSourceValues;width:number;height:number;frameRate:VideoSourceRational;timeBase:VideoSourceRational;sampleAspectRatio:VideoSourceRational;durationUs:bigint|null;frameCount:bigint|null} {
 const values=parseVideoSourceOptions(name,table,args,numericProfile);
 const [width,height]=values.size as readonly [number,number],frameRate=values.rate as VideoSourceRational,sampleAspectRatio=values.sar as VideoSourceRational,duration=values.duration as bigint;
 // av_image_check_size (color_config_props, and the link setup of every source): positive and (w+128)*(h+128) < INT_MAX/8.
 if(width<=0||height<=0||BigInt(width+128)*BigInt(height+128)>=BigInt(Math.trunc(INT_MAX/8)))throw new VideoSourceError('invalid',`Picture size ${width}x${height} is invalid`);
 const timeBase={num:frameRate.den,den:frameRate.num},durationUs=duration<0n?null:duration;
 return {values,width,height,frameRate,timeBase,sampleAspectRatio,durationUs,frameCount:durationUs===null?null:videoSourceFrameCount(durationUs,timeBase)};
}
const freeze=<T extends object>(value:T):T=>Object.freeze(value);
function refuseFormat(name:string,format:string,formats:readonly string[]):never {
 throw new VideoSourceError('unsupported',`${name} output in pixel format ${format} is not implemented (implemented: ${formats.join(', ')})`);
}
/** Parses one source token (`name` with its option string, as the graph parser splits it). */
export function parseVideoSource(name:string,args:string|null,numericProfile:ExpressionNumericProfile):VideoSourceDefinition {
 switch(name){
  case 'color':{
   const base=definition(name,colorOptions,args,numericProfile),rgba=base.values.color as readonly [number,number,number,number];
   return freeze({...base,name,nativeFormats:colorNativePixelFormats,formats:colorPixelFormats,defaultFormat:'yuv420p',drawOnce:true,
    renderer:(format:string)=>colorPixelFormats.includes(format)?createColorRenderer(format,base.width,base.height,rgba):refuseFormat(name,format,colorPixelFormats)});
  }
  case 'nullsrc':{
   const base=definition(name,commonVideoSourceOptions,args,numericProfile);
   return freeze({...base,name,nativeFormats:null,formats:nullsrcPixelFormats,defaultFormat:'yuv420p',drawOnce:true,
    renderer:(format:string)=>nullsrcPixelFormats.includes(format)?createNullsrcRenderer():refuseFormat(name,format,nullsrcPixelFormats)});
  }
  case 'testsrc':{
   const base=definition(name,testsrcOptions,args,numericProfile),decimals=base.values.decimals as number;
   return freeze({...base,name,nativeFormats:Object.freeze(['rgb24']),formats:Object.freeze(['rgb24']),defaultFormat:'rgb24',drawOnce:false,
    renderer:(format:string)=>format==='rgb24'?createTestsrcRenderer(base.width,base.height,base.timeBase,decimals):refuseFormat(name,format,['rgb24'])});
  }
  case 'rgbtestsrc':{
   const base=definition(name,rgbtestsrcOptions,args,numericProfile),complement=base.values.complement as number;
   return freeze({...base,name,nativeFormats:rgbtestsrcNativePixelFormats,formats:rgbtestsrcPixelFormats,defaultFormat:'rgba',drawOnce:true,
    renderer:(format:string)=>{
     if(rgbtestsrcAbortingPixelFormats.includes(format))throw new VideoSourceError('unsupported',`rgbtestsrc output in ${format} is not implemented: rgbtest_config_props aborts the pinned Native reference (ff_fill_rgba_map assertion)`);
     return rgbtestsrcPixelFormats.includes(format)?createRgbtestsrcRenderer(format,base.width,base.height,complement!==0):refuseFormat(name,format,rgbtestsrcPixelFormats);
    }});
  }
  case 'smptebars':case 'smptehdbars':case 'pal75bars':case 'pal100bars':{
   // The palbars and smptebars classes carry the shared options only; query_formats is smptebars_query_formats for all four.
   const base=definition(name,commonVideoSourceOptions,args,numericProfile);
   return freeze({...base,name,nativeFormats:barsPixelFormats,formats:barsPixelFormats,defaultFormat:'yuv420p',drawOnce:true,
    renderer:(format:string)=>barsPixelFormats.includes(format)?createBarsRenderer(name,format,base.width,base.height):refuseFormat(name,format,barsPixelFormats)});
  }
  default:
   if(unportedVideoSourceNames.includes(name))throw new VideoSourceError('unsupported',`Video source filter ${name} is not implemented (implemented: ${videoSourceFilterNames.join(', ')})`);
   throw new VideoSourceError('unsupported',`Unsupported video source filter: ${name}`);
 }
}
