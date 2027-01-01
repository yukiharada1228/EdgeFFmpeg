// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_lut3d.c: the lut1d filter (lut1d_options, interp_1d_nearest/linear/cosine/
// cubic/spline, DEFINE_INTERP_FUNC_1D / DEFINE_INTERP_FUNC_PLANAR_1D, config_input_1d and lut1d_init). See
// ../../NOTICE-LUT3D.
import {fma32} from '@edge-ffmpeg/swresample';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import type {FilterToken} from '../filter-topology.js';
import {darwinCosf} from '../showspectrum-libm.js';
import {VideoFilterInitError,VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {checkFrame,ownedCopy,ownedFrame} from './keying-common.js';
import {Lut1dTable,identityLut1d,parseLut1dFile} from './lut-file.js';
import {applyLut,clip8,loadLutFile,lut3dExecutableFormats,lut3dPixelFormats,lutInputFiles,lutIntegerOption} from './lut3d.js';
export type Lut1dInterpolation='nearest'|'linear'|'cosine'|'cubic'|'spline';
export type Lut1dStep={readonly name:'lut1d';readonly file:string|null;readonly interpolation:Lut1dInterpolation;readonly table:Lut1dTable};
/** enum interp_1d_mode order: nearest, linear, cubic, cosine, spline. */
const interpolations:readonly Lut1dInterpolation[]=Object.freeze(['nearest','linear','cubic','cosine','spline']);
const native=(message:string,exitCode=234)=>new VideoFilterInitError(message,exitCode);
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
const tableCache=new WeakMap<Uint8Array,Map<string,Lut1dTable>>();
/** lut1d_options: file and interp (shorthand in that order); the file is read and parsed once per loaded content. */
export function parseLut1dOptions(options:string|null):Lut1dStep{
 let file:string|null=null,interpolation:Lut1dInterpolation='linear';
 for(const {key,value}of filterOptions(options,['file','interp'],rest=>native(`No option name near '${rest}'`))){
  if(key==='file')file=value;
  else if(key==='interp')interpolation=interpolations[lutIntegerOption('lut1d','interp',value,{min:0,max:4,defaultValue:1},{nearest:0,linear:1,cosine:3,cubic:2,spline:4})]!;
  else if(key==='enable')throw refusal('lut1d timeline (enable) is not implemented');
  else if(['threads','thread_type','extra_hw_frames'].includes(key))throw refusal(`lut1d generic option ${key} is not implemented`);
  else throw native(`Error applying option '${key}' to filter 'lut1d': Option not found`,8);
 }
 let table:Lut1dTable;
 if(file===null)table=identityLut1d(32);
 else{
  const data=loadLutFile('lut1d',file),dot=file.lastIndexOf('.'),key=dot<0?'':file.slice(dot+1);
  let cache=tableCache.get(data);const cached=cache?.get(key);
  if(cached)table=cached;else{table=parseLut1dFile(file,data);if(!cache){cache=new Map();tableCache.set(data,cache);}cache.set(key,table);}
 }
 return Object.freeze({name:'lut1d',file,interpolation,table});
}
const f=Math.fround;
type Interp=(lut:Float32Array,last:number,s:number)=>number;
/** NEAR(s) = (int)(s + .5) with the double add. */
const nearest:Interp=(lut,_last,s)=>lut[Math.trunc(s+0.5)]!;
/** lerpf(p, n, d), contracted to fmadd. */
const linear:Interp=(lut,last,s)=>{const prev=Math.trunc(s),next=Math.min(prev+1,last),p=lut[prev]!;return fma32(f(lut[next]!-p),f(s-prev),p);};
/** m = (1 - cosf(d * M_PI)) * .5f with d*M_PI in double rounded to float for libsystem_m's cosf, then lerpf. */
const cosine:Interp=(lut,last,s)=>{const prev=Math.trunc(s),next=Math.min(prev+1,last),p=lut[prev]!,d=f(s-prev),m=f(f(1-darwinCosf(f(d*Math.PI)))*0.5);return fma32(f(lut[next]!-p),m,p);};
/** a0*mu*mu2 + a1*mu2 + a2*mu + a3 as the reference evaluates it: fmadd(a0*mu, mu2, a1*mu2), fmadd(a2, mu, .), then + a3. */
const cubic:Interp=(lut,last,s)=>{
 const prev=Math.trunc(s),next=Math.min(prev+1,last),mu=f(s-prev),mu2=f(mu*mu);
 const y0=lut[Math.max(prev-1,0)]!,y1=lut[prev]!,y2=lut[next]!,y3=lut[Math.min(next+1,last)]!;
 const a0=f(f(f(y3-y2)-y0)+y1),a1=f(f(y0-y1)-a0),a2=f(y2-y0);
 return f(fma32(a2,mu,fma32(f(a0*mu),mu2,f(a1*mu2)))+y1);
};
/** ((c3*x + c2)*x + c1)*x + c0 with every multiply-add fused, c2 = y0 - 2.5y1 + 2y2 - .5y3 and c3 = .5(y3 - y0) + 1.5(y1 - y2) fused. */
const spline:Interp=(lut,last,s)=>{
 const prev=Math.trunc(s),next=Math.min(prev+1,last),x=f(s-prev);
 const y0=lut[Math.max(prev-1,0)]!,y1=lut[prev]!,y2=lut[next]!,y3=lut[Math.min(next+1,last)]!;
 const c1=f(f(y2-y0)*0.5),c2=fma32(y3,-0.5,fma32(y2,2,fma32(y1,-2.5,y0))),c3=fma32(f(y3-y0),0.5,f(f(y1-y2)*1.5));
 return fma32(fma32(fma32(c3,x,c2),x,c1),x,y1);
};
const interpFunctions:Readonly<Record<Lut1dInterpolation,Interp>>={nearest,linear,cosine,cubic,spline};
/** The eight-bit 1D kernels: scale_c = (scale.c / 255) * (lutsize - 1), src * scale_c (no clip), the interpolation of each
 * channel's table, then * 255.0f and the clip. */
export function lut1dVideoFrame(frame:VideoFrameData,table:Lut1dTable,interpolation:Lut1dInterpolation,options:VideoFrameOptions):VideoFrameData{
 options.signal?.throwIfAborted();
 const layout=checkFrame(frame,lut3dExecutableFormats,options.maxFrameBytes,'Lut1d'),owned=ownedCopy(frame,layout,options.signal);
 const interp=interpFunctions[interpolation],last=table.size-1,factor=255,[lr,lg,lb]=table.lut as [Float32Array,Float32Array,Float32Array],[sr,sg,sb]=table.scale;
 const scaleR=f(f(sr/factor)*last),scaleG=f(f(sg/factor)*last),scaleB=f(f(sb/factor)*last);
 applyLut(layout,owned,(r,g,b,out,ro,go,bo)=>{
  out[ro]=clip8(f(interp(lr,last,f(r*scaleR))*factor));out[go]=clip8(f(interp(lg,last,f(g*scaleG))*factor));out[bo]=clip8(f(interp(lb,last,f(b*scaleB))*factor));
 },options.signal);
 return ownedFrame(frame,owned);
}
/** lut1d: one input, one output, lut3d's pix_fmts. enable= timelines and runtime commands (file, interp) are refused. */
export const lut1dOperator=defineVideoOperator<Lut1dStep>({name:'lut1d',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,
 examples:['lut1d','lut1d=interp=cubic','format=gbrp,lut1d=interp=cosine','lut1d=interp=spline,vflip'],
 parse:(token:FilterToken)=>singlePad(parseLut1dOptions(token.options)),
 inputFiles:token=>lutInputFiles(token,['file','interp']),
 formats:()=>lut3dPixelFormats,
 validate:format=>{if(!lut3dExecutableFormats.includes(format))throw refusal(`lut1d pixel format ${format} is not implemented`);},
 frame:(frame,step,options)=>lut1dVideoFrame(frame,step.table,step.interpolation,options)});
