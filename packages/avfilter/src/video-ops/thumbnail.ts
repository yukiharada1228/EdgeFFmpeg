// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table and format query adapted from pinned FFmpeg libavfilter/vf_thumbnail.c (thumbnail_options, init,
// query_formats). See ../../NOTICE and ../../NOTICE-THUMBNAIL.
import {createThumbnailConverter,thumbnailExecutableFormats} from '../video-thumbnail.js';
import {defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
import {negotiableDescriptors} from './formats.js';
import {finishNativeOptions,nativeIntOption,optionRefusal,scanNativeOptions} from './native-option-values.js';
export type ThumbnailStep={readonly name:'thumbnail';readonly n:number;readonly log:number};
/** AV_LOG_QUIET, AV_LOG_INFO and AV_LOG_VERBOSE: the log unit constants. */
const levels:ReadonlyMap<string,number>=new Map([['quiet',-8],['info',32],['verbose',40]]);
/** Batch sizes above this are refused: init's av_calloc of n thumb_frame entries (3080 bytes each) is host-dependent. */
export const thumbnailMaxBatch=65536;
/** thumbnail_options: n (AV_OPT_TYPE_INT, default 100, 2 to INT_MAX) and log (AV_OPT_TYPE_INT with the level unit,
 * default info). log only chooses the level of the selection message, which is not reproduced. enable= (TIMELINE_GENERIC) is refused. */
export function parseThumbnailOptions(args:string|null):ThumbnailStep{
 let n=100,log=32;const scan=scanNativeOptions('thumbnail',args,['n','log']);
 for(const {name,value}of scan.options){
  if(name==='n')n=nativeIntOption('thumbnail',name,value,2,2147483647,100);
  else log=nativeIntOption('thumbnail',name,value,-2147483648,2147483647,32,levels);
 }
 finishNativeOptions('thumbnail',scan,true);
 if(n>thumbnailMaxBatch)throw optionRefusal(`thumbnail batch sizes above ${thumbnailMaxBatch} frames are not implemented`);
 return Object.freeze({name:'thumbnail' as const,n,log});
}
const PLANAR=16,BITSTREAM=4,FLOAT=512,ALPHA=128,BE=1;
/** query_formats: packed_rgb_fmts, then every pixdesc (AVPixelFormat order) with one colour component or planar storage,
 * neither float nor bitstream, eight bits or native-endian (little), separate chroma planes (no NV/P semi-planar
 * layouts) and at most 16 bits. */
export const thumbnailPixelFormats:readonly string[]=Object.freeze([
 'rgb24','bgr24','rgba','bgra','rgb0','bgr0','abgr','argb','0bgr','0rgb',
 ...negotiableDescriptors.filter(d=>{
  const colour=d.components-(d.flags&ALPHA?1:0),depth=d.depths[0]!;
  return (colour===1||(d.flags&PLANAR)!==0)&&!(d.flags&(FLOAT|BITSTREAM))&&(depth<=8||!(d.flags&BE))&&!(d.components>=3&&/^(?:nv\d|p\d{3})/.test(d.name))&&depth<=16;
 }).map(d=>d.name)
]);
const valid=(q:{readonly num:bigint;readonly den:bigint})=>q.num>0n&&q.den>0n;
/** The output link keeps the input clock (no output config_props). */
export function thumbnailClock(input:VideoRateClock):VideoRateClock{
 if(!valid(input.timeBase))throw optionRefusal('thumbnail on a link with an invalid time base is not implemented');
 return Object.freeze({timeBase:Object.freeze({...input.timeBase}),frameRate:Object.freeze({...input.frameRate})});
}
/**
 * Actor and timed paths of single-input chains only. Up to n frames are held against the state budget; the eight-bit
 * packed RGB and planar layouts with frame storage here run, other negotiated formats are refused before output.
 */
export const thumbnailOperator=defineVideoOperator<never,ThumbnailStep>({name:'thumbnail',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['thumbnail','thumbnail=2','thumbnail=n=3:log=quiet'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:parseThumbnailOptions(token.options)}),
 formats:()=>thumbnailPixelFormats,
 validate:pixelFormat=>{if(!thumbnailExecutableFormats.includes(pixelFormat))throw optionRefusal(`thumbnail in pixel format ${pixelFormat} is not implemented`);},
 rateClock:(_step,input)=>thumbnailClock(input),
 rateConverter<F>(step:ThumbnailStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
  const outputClock=thumbnailClock(input);
  return Object.assign(createThumbnailConverter<F>(step.n,options),{outputClock});
 },
 stateful:()=>true});
