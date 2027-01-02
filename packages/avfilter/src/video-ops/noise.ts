// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_noise.c and vf_noise.h (noise_options, init, init_noise, query_formats,
// config_input, ff_line_noise_c, ff_line_noise_avg_c, noise, filter_slice, filter_frame). See ../../NOTICE-NOISE.
import {Lfg,pixelLayout,videoStoragePixelFormat} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {darwinFma,darwinLog} from '@edge-ffmpeg/swresample';
import type {FilterToken} from '../filter-topology.js';
import {defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameInstance,VideoFrameOptions} from './descriptor.js';
import {executableFormat,negotiableDescriptors} from './formats.js';
import {finishNativeOptions,nativeFlagsOption,nativeIntOption,optionRefusal,scanNativeOptions} from './native-option-values.js';
export const NOISE_UNIFORM=1,NOISE_TEMPORAL=2,NOISE_AVERAGED=8,NOISE_PATTERN=16;
const MAX_NOISE=5120,MAX_SHIFT=1024,MAX_RES=MAX_NOISE-MAX_SHIFT;
/** One component after init(): the seed (all_seed, or 123457 when it is negative; the per-component seeds are overwritten),
 * and the strength and flags (all_strength and all_flags replace the component's own when non-zero). */
export interface NoiseComponent {readonly seed:number;readonly strength:number;readonly flags:number}
export type NoiseStep={readonly name:'noise';readonly components:readonly [NoiseComponent,NoiseComponent,NoiseComponent,NoiseComponent];readonly scopedRefusal?:string};
/** query_formats: every pixdesc entry with AV_PIX_FMT_FLAG_PLANAR whose first component depth is a multiple of 8, in
 * AVPixelFormat order. */
export const noisePixelFormats:readonly string[]=Object.freeze(negotiableDescriptors.filter(descriptor=>(descriptor.flags&16)!==0&&(descriptor.depths[0]!&7)===0).map(descriptor=>descriptor.name));
/** The eight-bit members with frame storage here (legacy yuvj links store planar YUV). */
export const noiseExecutableFormats:readonly string[]=Object.freeze(noisePixelFormats.filter(format=>executableFormat(videoStoragePixelFormat(format))&&(negotiableDescriptors.find(descriptor=>descriptor.name===format)!.depths[0]===8)));
const flagUnits=new Map([['a',NOISE_AVERAGED],['p',NOISE_PATTERN],['t',NOISE_TEMPORAL],['u',NOISE_UNIFORM]]);
/** noise_options in AVOption order: per group (all, c0..c3) seed, strength, the strength alias, flags, the flags alias. */
const groups=['all','c0','c1','c2','c3'] as const;
const positional=groups.flatMap(group=>[`${group}_seed`,`${group}_strength`,`${group}_flags`]);
const aliases=groups.flatMap(group=>[`${group}s`,`${group}f`]);
/** A configuration whose output depends on earlier frames: temporal noise draws new shifts per frame, averaged noise
 * rewrites its per-row shift pointers on every row it processes. */
export const noiseStateful=(step:NoiseStep)=>step.components.some(component=>component.strength!==0&&(component.flags&(NOISE_TEMPORAL|NOISE_AVERAGED))!==0);
/** ff_filter_opt_parse then av_opt_set in order (later values win, aliases share fields), then init's merge of all_*. */
export function parseNoiseOptions(args:string|null,scoped:boolean):NoiseStep{
 const scan=scanNativeOptions('noise',args,positional,aliases);
 const fields=groups.map(()=>({seed:-1,strength:0,flags:0}));
 for(const {name,value}of scan.options){
  const group=groups.findIndex(prefix=>name.startsWith(prefix)),field=fields[group]!,rest=name.slice(groups[group]!.length);
  if(rest==='_seed')field.seed=nativeIntOption('noise',name,value,-1,2147483647,-1);
  else if(rest==='_strength'||rest==='s')field.strength=nativeIntOption('noise',name,value,0,100,0);
  else field.flags=nativeFlagsOption('noise',name,value,field.flags,0,31,0,flagUnits);
 }
 finishNativeOptions('noise',scan,true);
 const all=fields[0]!;
 const components=fields.slice(1).map(field=>Object.freeze({seed:all.seed>=0?all.seed:123457,strength:all.strength||field.strength,flags:(all.flags||field.flags)>>>0})) as unknown as NoiseStep['components'];
 const step:NoiseStep={name:'noise',components:Object.freeze(components) as NoiseStep['components']};
 const scopedRefusal=scoped&&noiseStateful(step)?'noise temporal (t) or averaged (a) flags carry state from frame to frame, which is implemented on the actor and timed paths only':undefined;
 return Object.freeze({...step,...(scopedRefusal?{scopedRefusal}:{})});
}
const patt=[-1,0,1,0] as const;
/** RAND_N(range): (int)((double)range * av_lfg_get / (UINT_MAX + 1.0)); the reference build multiplies by 2^-32 (exact). */
const randN=(lfg:Lfg,range:number)=>Math.trunc(range*lfg.next()*2.3283064365386963e-10);
/** fcvtzs then strb: the low byte of the saturating int32 conversion, as a signed int8. */
const int8=(value:number)=>{const t=Number.isNaN(value)?0:value>=2147483647?2147483647:value<=-2147483648?-2147483648:Math.trunc(value);return (t<<24)>>24;};
/** C integer division truncating toward zero. */
const div=(a:number,b:number)=>Math.trunc(a/b);
/** One component's FilterParams: the noise table, prev_shift (offsets into it), rand_shift and the generator. */
interface NoiseComponentState {readonly lfg:Lfg;readonly noise:Int8Array|null;readonly prevShift:Int32Array;readonly randShift:Int32Array;randShiftInit:boolean}
/**
 * init_noise as the darwin-arm64 reference build computes it: the Gaussian branch forms w = fmadd(x1, x1, x2*x2), multiplies
 * x1*sqrt(-2*log(w)/w) by strength/sqrt(3), fuses the pattern term (fmadd(patt*strength, 0.35, y1/2)), clips through float
 * (fmaxnm/fminnm, so NaN clips to -128) and stores the truncated value. The uniform branches are exact integer and dyadic
 * arithmetic. One RAND_N(6) draw per entry may repeat the pattern phase.
 */
function initComponent(component:NoiseComponent,comp:number):NoiseComponentState{
 const lfg=new Lfg((component.seed+comp*31415)>>>0),prevShift=new Int32Array(MAX_RES*3),randShift=new Int32Array(MAX_RES);
 if(!component.strength)return {lfg,noise:null,prevShift,randShift,randShiftInit:false};
 const noise=new Int8Array(MAX_NOISE),{strength,flags}=component,scale=strength/Math.sqrt(3),half=-div(strength,2);
 for(let i=0,j=0;i<MAX_NOISE;i++,j++){
  const p=patt[j%4]!*strength;
  if(flags&NOISE_UNIFORM){
   const r=randN(lfg,strength)+half;
   if(flags&NOISE_AVERAGED)noise[i]=flags&NOISE_PATTERN?int8(div(r,6)+p*0.25/3):div(r,3);
   else noise[i]=flags&NOISE_PATTERN?int8(darwinFma(p,0.25,div(r,2))):r;
  }else{
   let x1:number,x2:number,w:number;
   do{
    x1=lfg.next()*2*2.3283064365386963e-10-1;
    x2=lfg.next()*2*2.3283064365386963e-10-1;
    w=darwinFma(x1,x1,x2*x2);
   }while(w>=1);
   w=Math.sqrt(-2*darwinLog(w)/w);
   let y1=scale*(x1*w);
   if(flags&NOISE_PATTERN)y1=darwinFma(p,0.35,y1*0.5);
   const clipped=Math.fround(y1),lower=clipped>=-128?clipped:-128;
   y1=lower<=127?lower:127;
   if(flags&NOISE_AVERAGED)y1/=3;
   noise[i]=int8(y1);
  }
  if(randN(lfg,6)===0)j--;
 }
 for(let i=0;i<MAX_RES*3;i++)prevShift[i]=lfg.next()&(MAX_SHIFT-1);
 return {lfg,noise,prevShift,randShift,randShiftInit:false};
}
/** The per-stream NoiseContext: four component states built at init. */
export class NoiseState {
 readonly components:readonly NoiseComponentState[];
 constructor(readonly step:NoiseStep){this.components=step.components.map((component,comp)=>initComponent(component,comp));}
 static readonly stateBytes=4*(MAX_NOISE+MAX_RES*3*4+MAX_RES*4+64*4)+256;
 /** filter_frame's shift draws: on the first frame, then on every frame for temporal components, each with a strength. */
 drawShifts():void{
  for(const [comp,state]of this.components.entries()){
   const {strength,flags}=this.step.components[comp]!;
   if((!state.randShiftInit||(flags&NOISE_TEMPORAL))&&strength){
    for(let i=0;i<MAX_RES;i++)state.randShift[i]=state.lfg.next()&(MAX_SHIFT-1);
    state.randShiftInit=true;
   }
  }
 }
}
/** The plan-time refusal of a negotiated format without an eight-bit kernel here. */
export function noiseRequireFormat(pixelFormat:string):void{
 if(!noiseExecutableFormats.includes(pixelFormat)&&!noiseExecutableFormats.includes(videoStoragePixelFormat(pixelFormat)))throw optionRefusal(`noise pixel format ${pixelFormat} is not implemented (only ${noiseExecutableFormats.join(', ')} have frame storage here)`);
}
function validate(frame:VideoFrameData,layout:ReturnType<typeof pixelLayout>,maxFrameBytes:number){
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Noise frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid noise plane count');
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index]!;
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride<plane.rowBytes||stride>2147483647||input.length<stride*(plane.height-1)+plane.rowBytes)throw new Error('Invalid noise plane stride or storage');
 }
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid noise timestamp time base');
}
/** filter_frame after the shift draws: every plane through noise() with its component's parameters (bytewidth from
 * av_image_fill_linesizes, height[1..2] the chroma height). Rows are processed in order, so the slice split is immaterial. */
export function noiseVideoFrame(frame:VideoFrameData,state:NoiseState,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);
 noiseRequireFormat(layout.pixelFormat);validate(frame,layout,maxFrameBytes);
 state.drawShifts();
 const out=new Uint8Array(layout.bytes);
 for(const [p,plane]of layout.planes.entries()){
  const src=frame.planes[p]!,ls=frame.linesizes[p]!,width=plane.rowBytes,component=state.components[p]!,noise=component.noise,averaged=(state.step.components[p]!.flags&NOISE_AVERAGED)!==0;
  for(let y=0;y<plane.height;y++){
   if((y&63)===0)signal?.throwIfAborted();
   const from=y*ls,to=plane.offset+y*plane.rowBytes;
   if(!noise){out.set(src.subarray(from,from+width),to);continue;}
   const ix=y&(MAX_RES-1),shift=component.randShift[ix]!,slot=ix*3;
   for(let x=0;x<width;x+=MAX_RES){
    const w=Math.min(width-x,MAX_RES);
    if(averaged){
     // ff_line_noise_avg_c: the source byte is read as int8_t; only the low byte of the sum is stored.
     const s0=component.prevShift[slot]!,s1=component.prevShift[slot+1]!,s2=component.prevShift[slot+2]!;
     for(let i=0;i<w;i++){const n=noise[s0+i]!+noise[s1+i]!+noise[s2+i]!,v=(src[from+x+i]!<<24)>>24;out[to+x+i]=(v+((n*v)>>7))&255;}
     component.prevShift[slot+shift%3]=shift;
    }else{
     for(let i=0;i<w;i++){const v=src[from+x+i]!+noise[shift+i]!;out[to+x+i]=v<0?0:v>255?255:v;}
    }
   }
  }
 }
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>out.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/** The scoped paths run frame-invariant configurations only (no temporal or averaged component): the first frame's shifts
 * are then every frame's, so one state per step is reused. */
const scopedStates=new WeakMap<NoiseStep,NoiseState>();
function scopedState(step:NoiseStep):NoiseState{
 if(step.scopedRefusal)throw optionRefusal(step.scopedRefusal);
 let state=scopedStates.get(step);if(!state){state=new NoiseState(step);state.drawShifts();scopedStates.set(step,state);}
 return state;
}
/**
 * Paths: the scoped paths run frame() on frame-invariant configurations; actor and timed run one NoiseState per stream (the
 * generator, the temporal shifts and the averaged shift pointers persist across frames). enable= timelines and runtime
 * commands are refused.
 */
export const noiseOperator=defineVideoOperator<NoiseStep,NoiseStep>({name:'noise',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,
 examples:['format=yuv420p,noise','format=yuv420p,noise=alls=20','format=yuv444p,noise=c0s=30:c0f=u+p:c1s=10','format=gbrp,noise=alls=12:allf=p:all_seed=5'],
 parse:(token:FilterToken)=>singlePad(parseNoiseOptions(token.options,true)),
 parseTimed:(token:FilterToken)=>singlePad(parseNoiseOptions(token.options,false)),
 formats:()=>noisePixelFormats,
 // The scoped planners call geometry before any output opens: stateful configurations are refused there.
 geometry(step,[input]){if(step.scopedRefusal)throw optionRefusal(step.scopedRefusal);return {width:input!.width,height:input!.height};},
 frame:(frame,step,options)=>noiseVideoFrame(frame,scopedState(step),options),
 instance(step):VideoFrameInstance{
  const state=new NoiseState(step);
  return {stateBytes:NoiseState.stateBytes,frame:(frame,options)=>noiseVideoFrame(frame,state,options)};
 },
 stateful:step=>noiseStateful(step)});
