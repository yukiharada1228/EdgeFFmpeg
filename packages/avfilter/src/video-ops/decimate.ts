// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table, init, format list and configuration adapted from pinned FFmpeg libavfilter/vf_decimate.c
// (decimate_options, decimate_init, pix_fmts, config_output). See ../../NOTICE-IVTC.
import {createDecimateConverter,decimateClock} from '../video-ivtc.js';
import type {DecimateSettings} from '../video-ivtc.js';
import {VideoFilterInitError,defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
import {negotiableDescriptor} from './formats.js';
import {finishNativeOptions,nativeBoolOption,nativeIntOption,nativeRealOption,optionRefusal,scanNativeOptions} from './native-option-values.js';
export type DecimateStep={readonly name:'decimate';readonly settings:DecimateSettings};
/** decimate_options in declaration (shorthand) order. */
export const decimateOptionNames=['cycle','dupthresh','scthresh','blockx','blocky','ppsrc','chroma','mixed'] as const;
/**
 * decimate_options with Native's bounds, then decimate_init: 'blockx and blocky settings must be power of two' (EINVAL).
 * ppsrc=1 (the clean source input) and mixed=1 (the variable frame rate output) are refused after Native's own checks.
 */
export function parseDecimateOptions(args:string|null):DecimateStep{
 const scan=scanNativeOptions('decimate',args,decimateOptionNames);
 let cycle=5,dupthresh=1.1,scthresh=15,blockx=32,blocky=32,ppsrc=false,chroma=true,mixed=false;
 for(const {name,value}of scan.options){
  switch(name){
   case 'cycle':cycle=nativeIntOption('decimate',name,value,2,25,5);break;
   case 'dupthresh':dupthresh=nativeRealOption('decimate',name,value,0,100,1.1,false);break;
   case 'scthresh':scthresh=nativeRealOption('decimate',name,value,0,100,15,false);break;
   case 'blockx':blockx=nativeIntOption('decimate',name,value,4,1<<9,32);break;
   case 'blocky':blocky=nativeIntOption('decimate',name,value,4,1<<9,32);break;
   case 'ppsrc':ppsrc=nativeBoolOption('decimate',name,value);break;
   case 'chroma':chroma=nativeBoolOption('decimate',name,value);break;
   default:mixed=nativeBoolOption('decimate',name,value);
  }
 }
 finishNativeOptions('decimate',scan,false);
 if(blockx&(blockx-1)||blocky&(blocky-1))throw new VideoFilterInitError('blockx and blocky settings must be power of two',234);
 if(ppsrc)throw optionRefusal('decimate ppsrc=1 (a second clean source input) is not implemented');
 if(mixed)throw optionRefusal('decimate mixed=1 (variable frame rate output) is not implemented');
 return Object.freeze({name:'decimate' as const,settings:Object.freeze({cycle,dupthresh,scthresh,blockx,blocky,chroma})});
}
/** pix_fmts (FILTER_PIXFMTS_ARRAY) in Native's order, little-endian names. */
export const decimatePixelFormats:readonly string[]=Object.freeze(('yuv420p yuv422p yuv444p yuva420p yuva422p yuva444p yuv420p9le yuv422p9le yuv444p9le yuva420p9le yuva422p9le yuva444p9le '+
 'yuv420p10le yuv422p10le yuv444p10le yuva420p10le yuva422p10le yuva444p10le yuv420p12le yuv422p12le yuv444p12le yuv420p14le yuv422p14le yuv444p14le '+
 'yuv420p16le yuv422p16le yuv444p16le yuva420p16le yuva422p16le yuva444p16le yuv440p10le yuv440p12le yuv440p yuv411p yuv410p yuvj444p yuvj440p yuvj422p yuvj420p yuvj411p '+
 'gray gray9le gray10le gray12le gray14le gray16le').split(' '));
/**
 * Actor and timed paths of single-input chains. One frame of every cycle of `cycle` frames is dropped and the others are
 * restamped in the decimated clock (time base 1/fps * cycle/(cycle-1)). The eight-bit planar layouts with frame storage
 * here run (yuv420p, yuv422p, yuv444p, yuva420p, gray); 9-16 bit layouts are refused by name.
 */
export const decimateOperator=defineVideoOperator<never,DecimateStep>({name:'decimate',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['decimate','decimate=cycle=2','format=yuv420p,decimate=cycle=3:blockx=4:blocky=4','format=gray,decimate=chroma=0'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:parseDecimateOptions(token.options)}),
 formats:()=>decimatePixelFormats,
 validate:(format,step)=>{
  const descriptor=negotiableDescriptor(format);
  if(descriptor&&descriptor.depths[0]!>8)throw optionRefusal(`decimate of ${format} (more than eight bits per component) is not implemented`);
  // config_output's chroma block check (EINVAL) for subsampled layouts.
  if(descriptor&&step.settings.chroma&&descriptor.components>=3&&((step.settings.blockx/2)>>descriptor.log2ChromaW===0||(step.settings.blocky/2)>>descriptor.log2ChromaH===0))throw new VideoFilterInitError('blockx and blocky must be at least one chroma sample',234);
 },
 rateClock:(step,input)=>decimateClock(step.settings,input),
 rateConverter<F>(step:DecimateStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
  return Object.assign(createDecimateConverter<F>(step.settings,input,options),{outputClock:decimateClock(step.settings,input)});
 },
 stateful:()=>true});
