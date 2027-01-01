// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_despill.c. See ../../NOTICE-KEYING.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import type {FilterToken} from '../filter-topology.js';
import {filterIntegerOption} from '../activation/integer-option.js';
import {fmaf} from '../xfade-libm.js';
import {filterBoolean,filterFloatOption} from './options.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {checkFrame,enableOption,ownedCopy,ownedFrame,withoutTimeline} from './keying-common.js';
export type DespillStep={readonly name:'despill';readonly type:0|1;readonly mix:number;readonly expand:number;readonly red:number;readonly green:number;readonly blue:number;readonly brightness:number;readonly alpha:boolean};
/** The activation configuration: the same options plus the generic enable= timeline. */
export type TimedDespillStep=DespillStep&{readonly enableExpression?:string};
/** The pinned pixel_fmts in declared order: the four eight-bit packed RGBA layouts, all with frame storage here. */
export const despillPixelFormats:readonly string[]=Object.freeze(['argb','rgba','abgr','bgra']);
/** config_output's desc->comp[i].offset for R, G, B and A. */
const offsets:Readonly<Record<string,readonly [number,number,number,number]>>=Object.freeze({argb:[1,2,3,0],rgba:[0,1,2,3],abgr:[3,2,1,0],bgra:[2,1,0,3]});
const floats=[['mix',0,1,0.5],['expand',0,1,0],['red',-100,100,0],['green',-100,100,-1],['blue',-100,100,0],['brightness',-10,10,0]] as const;
/** despill_options in declaration order, which is the shorthand order (the type constants are skipped). */
export function parseDespillOptions(options:string|null,timeline=false):TimedDespillStep{
 const values={type:0 as 0|1,mix:Math.fround(0.5),expand:0,red:0,green:-1,blue:0,brightness:0,alpha:false};let enableExpression:string|undefined;
 for(const option of filterOptions(options,['type','mix','expand','red','green','blue','brightness','alpha'])){
  const float=floats.find(([key])=>key===option.key);
  if(float)values[float[0]]=filterFloatOption(option.value,{min:float[1],max:float[2],defaultValue:float[3]},`despill ${option.key}`);
  else if(option.key==='type'){try{values.type=filterIntegerOption(option.value,{min:0,max:1,defaultValue:0,constants:{green:0,blue:1}}) as 0|1;}catch(error){throw new VideoFilterParseError(`Invalid despill type: ${(error as Error).message}`);}}
  else if(option.key==='alpha'){try{values.alpha=filterBoolean(option.value);}catch(error){throw new VideoFilterParseError(`Invalid despill alpha: ${(error as Error).message}`);}}
  else if(option.key==='enable')enableExpression=enableOption(option.value,timeline,'despill');
  else throw new VideoFilterParseError('Unsupported despill option');
 }
 return Object.freeze({name:'despill',...values,...(enableExpression===undefined?{}:{enableExpression})});
}
const f=Math.fround;
/** The float32 -> int conversion (fcvtzs) and av_clip_uint8 of the reference build for a value already known to be positive. */
const store=(value:number)=>{const truncated=Math.trunc(f(value*255));return truncated>255?255:truncated;};
const checkStep=(step:DespillStep)=>{
 if((step.type!==0&&step.type!==1)||typeof step.alpha!=='boolean')throw new Error('Invalid despill settings');
 for(const [key,min,max]of floats)if(typeof step[key]!=='number'||!(step[key]>=min&&step[key]<=max)||f(step[key])!==step[key])throw new Error('Invalid despill settings');
};
/** do_despill_slice in float32. The reference build (vf_despill.o) contracts red*spillmix + other*factor to
 * fmadd(red, spillmix, other*factor) and each channel update to fmadd(brightness, spillmap, fmadd(spillmap, scale, c));
 * FFMAX(c, 0) then av_clip_uint8(c * 255) becomes a float32 product, fcvtzs and a clip, zero unless c > 0. The kernel is
 * per pixel, so slices do not change the result. */
export function despillVideoFrame(frame:VideoFrameData,step:DespillStep,options:VideoFrameOptions):VideoFrameData{
 options.signal?.throwIfAborted();checkStep(step);
 const layout=checkFrame(frame,despillPixelFormats,options.maxFrameBytes,'Despill'),owned=ownedCopy(frame,layout,options.signal),[ro,go,bo,ao]=offsets[layout.pixelFormat]!;
 const data=owned.planes[0]!,stride=owned.strides[0]!,factor=f(f(1-step.mix)*f(1-step.expand)),{mix,red:redscale,green:greenscale,blue:bluescale,brightness}=step;
 for(let y=0;y<frame.height;y++){
  options.signal?.throwIfAborted();
  for(let x=0;x<frame.width;x++){
   const base=y*stride+x*4,red=f(data[base+ro]!/255),green=f(data[base+go]!/255),blue=f(data[base+bo]!/255);
   const key=step.type?blue:green,other=step.type?green:blue,difference=f(key-fmaf(red,mix,f(other*factor))),spillmap=difference>0?difference:0;
   const r=fmaf(brightness,spillmap,fmaf(spillmap,redscale,red)),g=fmaf(brightness,spillmap,fmaf(spillmap,greenscale,green)),b=fmaf(brightness,spillmap,fmaf(spillmap,bluescale,blue));
   data[base+ro]=r>0?store(r):0;data[base+go]=g>0?store(g):0;data[base+bo]=b>0?store(b):0;
   if(step.alpha){const a=f(1-spillmap),truncated=Math.trunc(f(a*255));data[base+ao]=truncated<0?0:truncated>255?255:truncated;}
  }
 }
 return ownedFrame(frame,owned);
}
/** A stateless frame operator. enable= (TIMELINE_GENERIC) runs on the activation schedulers; the scoped paths and the
 * pull scheduler refuse it before output. Runtime commands (native ff_filter_process_command) are refused. */
export const despillOperator=defineVideoOperator<DespillStep,TimedDespillStep>({name:'despill',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,timeline:true,
 examples:['format=rgba,despill','format=argb,despill=type=blue:mix=0.2:expand=0.3:alpha=1','format=bgra,despill=green:0.7:0.1:0.5:-2:0.3:0.2'],
 parse:(token:FilterToken)=>singlePad(withoutTimeline(parseDespillOptions(token.options)) as DespillStep),
 parseTimed:(token:FilterToken)=>singlePad(parseDespillOptions(token.options,true)),
 formats:()=>despillPixelFormats,
 frame:(frame,step,options)=>despillVideoFrame(frame,step,options),
 actorFrame:(frame,step,context)=>context.enabled(frame)?despillVideoFrame(frame,step,{maxFrameBytes:context.maxFrameBytes}):frame});
