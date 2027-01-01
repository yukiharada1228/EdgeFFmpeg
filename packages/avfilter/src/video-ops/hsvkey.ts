// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_hsvkey.c (hsvkey only). See ../../NOTICE-KEYING.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import type {FilterToken} from '../filter-topology.js';
import {fmaf,hostAtan2f,hostCosf} from '../xfade-libm.js';
import {filterFloatOption} from './options.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
import {checkFrame,enableOption,ownedCopy,ownedFrame,withoutTimeline} from './keying-common.js';
export type HsvkeyStep={readonly name:'hsvkey';readonly hue:number;readonly sat:number;readonly val:number;readonly similarity:number;readonly blend:number};
/** The activation configuration: the same options plus the generic enable= timeline. */
export type TimedHsvkeyStep=HsvkeyStep&{readonly enableExpression?:string};
/** The pinned key_pixel_fmts in declared order (native-endian names): planar YUVA at 8 to 16 bits. */
export const hsvkeyPixelFormats:readonly string[]=Object.freeze('yuva420p yuva422p yuva444p yuva420p9le yuva422p9le yuva444p9le yuva420p10le yuva422p10le yuva444p10le yuva422p12le yuva444p12le yuva420p16le yuva422p16le yuva444p16le'.split(' '));
/** The eight-bit members with frame storage here (yuva420p); the others are refused at plan time. */
const executable:readonly string[]=Object.freeze(hsvkeyPixelFormats.filter(executableFormat));
const ranges=[['hue',-360,360,0],['sat',-1,1,0],['val',-1,1,0],['similarity',0.00001,1,0.01],['blend',0,1,0]] as const;
/** hsvkey_options: five AV_OPT_TYPE_FLOAT values (shorthand order hue, sat, val, similarity, blend). */
export function parseHsvkeyOptions(options:string|null,timeline=false):TimedHsvkeyStep{
 const values={hue:0,sat:0,val:0,similarity:Math.fround(0.01),blend:0};let enableExpression:string|undefined;
 for(const option of filterOptions(options,['hue','sat','val','similarity','blend'])){
  const range=ranges.find(([key])=>key===option.key);
  if(range)values[range[0]]=filterFloatOption(option.value,{min:range[1],max:range[2],defaultValue:range[3]},`hsvkey ${option.key}`);
  else if(option.key==='enable')enableExpression=enableOption(option.value,timeline,'hsvkey');
  else throw new VideoFilterParseError('Unsupported hsvkey option');
 }
 return Object.freeze({name:'hsvkey',...values,...(enableExpression===undefined?{}:{enableExpression})});
}
const f=Math.fround;
/** filter_frame's key hue: FFSIGN(hue_opt) (-1 for 0) * M_PI * fmodf(526.f - fabsf(hue_opt), 360.f) / 180.f in double
 * (fmodf is exact), stored as float32. Negative keys (hue_opt <= 0) skip atan2f and use the key itself. */
export const hsvkeyHue=(hue:number)=>f((hue>0?Math.PI:-Math.PI)*(f(526-Math.abs(hue))%360)/180);
const checkStep=(step:HsvkeyStep)=>{
 for(const [key,min,max]of ranges)if(typeof step[key]!=='number'||!(step[key]>=f(min)&&step[key]<=f(max))||f(step[key])!==step[key])throw new Error('Invalid hsvkey settings');
};
/** The float32 constants of config_output for depth 8. */
const HALF=f(0.5*255),SCALE=f(1/255),DENOMINATOR=f(f(HALF*HALF)*2),FLT_MIN=1.1754943508222875e-38;
/** do_hsvkey_pixel as the reference object evaluates it (vf_hsvkey.o): float32 throughout with the host libsystem_m
 * atan2f and cosf, atan2f(uf, vf) + M_PI in double, uf*uf + vf*vf as fmadd(uf, uf, vf*vf), the four-term distance as
 * fmadd(d, d, fmadd(-(2*sat*val*|sat_key|)*|val_key|, cosf(|hue_key| - hue), fmadd(sat^2, val^2, sat_key^2*val_key^2)))
 * and the alpha as the clipped ratio times 255 truncated by fcvtzs. */
export function hsvkeyPixel(y:number,u:number,v:number,hueKey:number,satKey:number,valKey:number,similarity:number,blend:number,keyProduct:number):number{
 const uf=f(u-HALF),vf=f(v-HALF);
 const hue=hueKey<0?-hueKey:f(hostAtan2f(uf,vf)+Math.PI);
 const sat=satKey<0?-satKey:f(Math.sqrt(f(fmaf(uf,uf,f(vf*vf))/DENOMINATOR)));
 const val=valKey<0?-valKey:f(SCALE*y);
 const absHue=Math.abs(hueKey),absSat=Math.abs(satKey),absVal=Math.abs(valKey);
 const first=fmaf(f(sat*sat),f(val*val),keyProduct),product=f(f(f(sat+sat)*val)*absSat),cos=hostCosf(f(absHue-hue));
 const delta=f(val-absVal),sum=fmaf(delta,delta,fmaf(f(product*-absVal),cos,first)),diff=f(Math.sqrt(sum>0?sum:0));
 if(diff<similarity)return 0;
 if(!(blend>FLT_MIN))return 255;
 const ratio=f(f(diff-similarity)/blend);return Math.trunc(f((ratio<0?0:ratio>1?1:ratio)*255));
}
/** The kernel reproduces the darwin-arm64 reference's libsystem_m atan2f and cosf; the linux-x64 reference links glibc's,
 * which are not ported, so that platform is refused at plan time (validate) on every path and again per frame. */
const refuseLinux=():never=>{throw new VideoFilterParseError('hsvkey depends on the host libm atan2f and cosf and is implemented for the darwin-arm64 profile only',1,'unsupported-filter');};
/** do_hsvkey_slice over the whole frame: the kernel is per pixel, so slices do not change the result. */
export function hsvkeyVideoFrame(frame:VideoFrameData,step:HsvkeyStep,options:VideoFrameOptions):VideoFrameData{
 options.signal?.throwIfAborted();checkStep(step);
 if(options.arithmetic==='x86_64')refuseLinux();
 const layout=checkFrame(frame,executable,options.maxFrameBytes,'Hsvkey'),owned=ownedCopy(frame,layout,options.signal);
 const [luma,uPlane,vPlane,alpha]=owned.planes as [Uint8Array,Uint8Array,Uint8Array,Uint8Array],[lumaStride,chromaStride,,alphaStride]=owned.strides as [number,number,number,number];
 const hue=hsvkeyHue(step.hue),keyProduct=f(f(step.sat*step.sat)*f(step.val*step.val));
 for(let y=0;y<frame.height;y++){
  options.signal?.throwIfAborted();
  for(let x=0;x<frame.width;x++){
   const at=(y>>1)*chromaStride+(x>>1);
   alpha[y*alphaStride+x]=hsvkeyPixel(luma[y*lumaStride+x]!,uPlane[at]!,vPlane[at]!,hue,step.sat,step.val,step.similarity,step.blend,keyProduct);
  }
 }
 return ownedFrame(frame,owned);
}
/** A stateless frame operator. enable= (TIMELINE_GENERIC) runs on the activation schedulers; the scoped paths and the pull
 * scheduler refuse it before output. Runtime commands (native ff_filter_process_command) are refused. */
export const hsvkeyOperator=defineVideoOperator<HsvkeyStep,TimedHsvkeyStep>({name:'hsvkey',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,timeline:true,
 examples:['format=yuva420p,hsvkey','format=yuva420p,hsvkey=hue=120:sat=0.5:val=0.5:similarity=0.2:blend=0.1','format=yuva420p,hsvkey=-45:-0.3:0.7:0.4'],
 parse:(token:FilterToken)=>singlePad(withoutTimeline(parseHsvkeyOptions(token.options)) as HsvkeyStep),
 parseTimed:(token:FilterToken)=>singlePad(parseHsvkeyOptions(token.options,true)),
 formats:()=>hsvkeyPixelFormats,
 validate:(_pixelFormat,_step,context)=>{if(context?.numericProfile==='linux-x64')refuseLinux();},
 frame:(frame,step,options)=>hsvkeyVideoFrame(frame,step,options),
 actorFrame:(frame,step,context)=>context.enabled(frame)?hsvkeyVideoFrame(frame,step,{maxFrameBytes:context.maxFrameBytes}):frame});
