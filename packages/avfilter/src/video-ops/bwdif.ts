// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table, format query and configuration adapted from pinned FFmpeg libavfilter/vf_bwdif.c (bwdif_options,
// pix_fmts, config_props) and libavfilter/yadif_common.c (ff_yadif_config_output_common). See ../../NOTICE and
// ../../NOTICE-BWDIF.
import {bwdifGeometry,bwdifStorageFormats,createBwdifConverter} from '../video-bwdif.js';
import type {BwdifMode,BwdifSettings} from '../video-bwdif.js';
import {yadifClock} from '../video-yadif.js';
import type {YadifConverterOptions,YadifDeint,YadifParity} from '../video-yadif.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter} from './descriptor.js';
import {requireFieldFlags} from './field-flags.js';
import {parseYadifCommonOptions} from './yadif.js';
import type {YadifOptionTable} from './yadif.js';
export type BwdifStep={readonly name:'bwdif';readonly settings:BwdifSettings};
/** bwdif_options in AVOption order (mode defaults to send_field and stops at 1); the shorthand takes the same order. */
const options:YadifOptionTable=[
 ['mode',0,1,1,new Map([['send_frame',0],['send_field',1]])],
 ['parity',-1,1,-1,new Map([['tff',0],['bff',1],['auto',-1]])],
 ['deint',0,1,0,new Map([['all',0],['interlaced',1]])]
];
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
/** ff_filter_opt_parse then the AV_OPT_TYPE_INT rules of libavutil/opt.c, as for yadif (parseYadifCommonOptions). */
export function parseBwdifOptions(args:string|null):BwdifSettings{
 const values=parseYadifCommonOptions('bwdif',options,args);
 return Object.freeze({mode:values.mode as BwdifMode,parity:values.parity as YadifParity,deint:values.deint as YadifDeint});
}
/** vf_bwdif.c pix_fmts in their declared order (AV_PIX_FMT_GRAY16 and the 9 to 16-bit formats are the native-endian le). */
export const bwdifPixelFormats:readonly string[]=Object.freeze([
 'yuv410p','yuv411p','yuv420p','yuv422p','yuv440p','yuv444p','yuvj411p','yuvj420p','yuvj422p','yuvj440p','yuvj444p',
 'yuv420p9le','yuv422p9le','yuv444p9le','yuv420p10le','yuv422p10le','yuv444p10le','yuv420p12le','yuv422p12le','yuv444p12le',
 'yuv420p14le','yuv422p14le','yuv444p14le','yuv420p16le','yuv422p16le','yuv444p16le','yuva420p','yuva422p','yuva444p',
 'yuva420p9le','yuva422p9le','yuva444p9le','yuva420p10le','yuva422p10le','yuva444p10le','yuva420p16le','yuva422p16le','yuva444p16le',
 'gbrp','gbrp9le','gbrp10le','gbrp12le','gbrp14le','gbrp16le','gbrap','gbrap16le','gray','gray16le'
]);
/**
 * Actor and timed paths of single-input chains only, on the yadif converter (video-yadif.ts) with bwdif's filter(). The
 * eight-bit planar formats with storage here run; other negotiated formats are refused before output.
 */
export const bwdifOperator=defineVideoOperator<never,BwdifStep>({name:'bwdif',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['bwdif','bwdif=0','bwdif=mode=send_frame:parity=bff','bwdif=deint=interlaced','format=gbrp,bwdif=1:0'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:Object.freeze({name:'bwdif' as const,settings:parseBwdifOptions(token.options)})}),
 formats:()=>bwdifPixelFormats,
 validate:pixelFormat=>{if(!bwdifStorageFormats.includes(pixelFormat)&&!['yuvj420p','yuvj422p','yuvj444p'].includes(pixelFormat))throw refusal(`bwdif in pixel format ${pixelFormat} is not implemented`);},
 geometry:(_step,[input])=>bwdifGeometry(input!.width,input!.height,input!.format),
 rateClock:(step,input)=>{const {timeBase,frameRate}=yadifClock(step.settings,input,'bwdif');return Object.freeze({timeBase,frameRate});},
 rateConverter<F>(step:BwdifStep,input:VideoRateClock,options:YadifConverterOptions<F>={}):VideoRateConverter<F>{
  const {timeBase,frameRate}=yadifClock(step.settings,input,'bwdif');
  return Object.assign(createBwdifConverter<F>(step.settings,input,options),{outputClock:Object.freeze({timeBase,frameRate})});
 },
 // parity=auto and deint=interlaced read AV_FRAME_FLAG_INTERLACED and AV_FRAME_FLAG_TOP_FIELD_FIRST of the frames.
 upstreamStep:(step,upstream)=>{if(step.settings.parity===-1||step.settings.deint===1)requireFieldFlags('bwdif',upstream);return step;},
 stateful:()=>true});
