// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_lumakey.c. See ../../NOTICE-KEYING.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import type {FilterToken} from '../filter-topology.js';
import {filterDoubleOption} from './options.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
import {checkFrame,enableOption,ownedCopy,ownedFrame,withoutTimeline} from './keying-common.js';
export type LumakeyStep={readonly name:'lumakey';readonly threshold:number;readonly tolerance:number;readonly softness:number};
/** The activation configuration: the same options plus the generic enable= timeline. */
export type TimedLumakeyStep=LumakeyStep&{readonly enableExpression?:string};
/** The pinned pixel_fmts in declared order (native-endian names): planar YUVA at 8 to 16 bits. */
export const lumakeyPixelFormats:readonly string[]=Object.freeze('yuva444p yuva422p yuva420p yuva444p9le yuva422p9le yuva420p9le yuva444p10le yuva422p10le yuva420p10le yuva444p12le yuva422p12le yuva444p16le yuva422p16le yuva420p16le'.split(' '));
/** The eight-bit members with frame storage here (yuva420p); yuva422p, yuva444p and the 9..16-bit do_lumakey_slice16
 * formats are refused at plan time. */
const executable:readonly string[]=Object.freeze(lumakeyPixelFormats.filter(executableFormat));
/** lumakey_options: three AV_OPT_TYPE_DOUBLE values in [0,1] (shorthand order threshold, tolerance, softness). */
export function parseLumakeyOptions(options:string|null,timeline=false):TimedLumakeyStep{
 const values={threshold:0,tolerance:0.01,softness:0};let enableExpression:string|undefined;
 for(const option of filterOptions(options,['threshold','tolerance','softness'])){
  if(option.key==='threshold'||option.key==='tolerance'||option.key==='softness')values[option.key]=filterDoubleOption(option.value,{min:0,max:1,defaultValue:option.key==='tolerance'?0.01:0},`lumakey ${option.key}`);
  else if(option.key==='enable')enableExpression=enableOption(option.value,timeline,'lumakey');
  else throw new VideoFilterParseError('Unsupported lumakey option');
 }
 return Object.freeze({name:'lumakey',...values,...(enableExpression===undefined?{}:{enableExpression})});
}
/** av_clip_uint8 of a double argument: the implicit int conversion truncates toward zero first. */
const clipUint8=(value:number)=>{const truncated=Math.trunc(value);return truncated<0?0:truncated>255?255:truncated;};
/** config_input for depth 8: white/black keys and the integer softness span. */
export function lumakeyKeys(step:LumakeyStep):{readonly white:number;readonly black:number;readonly so:number}{
 return {white:clipUint8((step.threshold+step.tolerance)*255),black:clipUint8((step.threshold-step.tolerance)*255),so:Math.trunc(step.softness*255)};
}
const checkStep=(step:LumakeyStep)=>{
 for(const key of ['threshold','tolerance','softness'] as const)if(typeof step[key]!=='number'||!(step[key]>=0&&step[key]<=1))throw new Error('Invalid lumakey settings');
};
/** do_lumakey_slice8 over the whole frame (the kernel is per pixel, so slices do not change the result): luma inside
 * [black, white] clears alpha, luma inside the softness band ramps it with C integer division, other pixels keep
 * their alpha. */
export function lumakeyVideoFrame(frame:VideoFrameData,step:LumakeyStep,options:VideoFrameOptions):VideoFrameData{
 options.signal?.throwIfAborted();checkStep(step);
 const layout=checkFrame(frame,executable,options.maxFrameBytes,'Lumakey'),owned=ownedCopy(frame,layout,options.signal),{white:w,black:b,so}=lumakeyKeys(step);
 const luma=owned.planes[0]!,alpha=owned.planes[3]!,lumaStride=owned.strides[0]!,alphaStride=owned.strides[3]!;
 for(let y=0;y<frame.height;y++){
  options.signal?.throwIfAborted();
  for(let x=0;x<frame.width;x++){
   const l=luma[y*lumaStride+x]!;
   if(l>=b&&l<=w)alpha[y*alphaStride+x]=0;
   else if(l>b-so&&l<w+so)alpha[y*alphaStride+x]=l<b?255-Math.trunc((l-b+so)*255/so):Math.trunc((l-w)*255/so);
  }
 }
 return ownedFrame(frame,owned);
}
/** A stateless frame operator. enable= (TIMELINE_GENERIC) runs on the activation schedulers, where a disabled frame passes
 * unchanged; the scoped paths and the pull scheduler refuse it before output. Runtime commands (native process_command
 * re-running config_input) are refused. */
export const lumakeyOperator=defineVideoOperator<LumakeyStep,TimedLumakeyStep>({name:'lumakey',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,timeline:true,
 examples:['format=yuva420p,lumakey','format=yuva420p,lumakey=threshold=0.5:tolerance=0.1:softness=0.2','format=yuva420p,lumakey=1:0.3:0.1'],
 parse:(token:FilterToken)=>singlePad(withoutTimeline(parseLumakeyOptions(token.options)) as LumakeyStep),
 parseTimed:(token:FilterToken)=>singlePad(parseLumakeyOptions(token.options,true)),
 formats:()=>lumakeyPixelFormats,
 frame:(frame,step,options)=>lumakeyVideoFrame(frame,step,options),
 actorFrame:(frame,step,context)=>context.enabled(frame)?lumakeyVideoFrame(frame,step,{maxFrameBytes:context.maxFrameBytes}):frame});
