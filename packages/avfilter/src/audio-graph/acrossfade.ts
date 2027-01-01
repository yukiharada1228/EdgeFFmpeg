/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavfilter/af_afade.c (Copyright (c) 2013-2015
 * Paul B Mahol), the acrossfade_options, CROSSFADE/CROSSFADE_PLANAR, fade_samples, pass_frame, pass_samples, pass_crossfade,
 * activate, acrossfade_init and acrossfade_config_output. See packages/avfilter/NOTICE-ACROSSFADE.
 */
import {AV_ROUND_NEAR_INF,rescaleRounding} from '@edge-ffmpeg/avutil';
import {fma64} from '@edge-ffmpeg/swresample';
import {afadeGain} from '../audio/afade.js';
import type {AudioFadeCurve} from '../audio/afade.js';
import {NOT_READY,GraphFilter,acknowledgeStatus,consumeFrame,consumeSamples,filterFrame,forwardStatusBackAll,inlinkRequestFrame,outlinkFrameWanted,outlinkGetStatus,setInStatus,setReady} from './engine.js';
import type {GraphLink} from './engine.js';
import {AudioGraphError,silentFrame} from './frame.js';
import type {GraphFrame} from './frame.js';
import {bytesPerSample,isPlanar,packedOf} from './formats.js';
import type {GraphSampleFormat} from './formats.js';
/** enum CurveType of af_afade.c: NONE = -1, TRI = 0, ... HSIN2 = 22. */
export const acrossfadeCurveNames:readonly string[]=['tri','qsin','esin','hsin','log','ipar','qua','cub','squ','cbr','par','exp','iqsin','ihsin','dese','desi','losi','sinc','isinc','quat','quatr','qsin2','hsin2'];
/** Curves whose fade_gain needs only + - * / and sqrt (the set the afade port implements). */
const implemented:readonly string[]=['nofade','tri','ipar','qua','cub','squ','par','desi','quat'];
/** Sample formats of af_afade.c sample_fmts, in order. */
export const acrossfadeFormats:readonly GraphSampleFormat[]=Object.freeze(['s16','s16p','s32','s32p','flt','fltp','dbl','dblp']);
export interface AcrossfadeSettings {
  readonly inputs:number;
  /** nb_samples (ns), replaced in config_output by a nonzero duration rescaled at the link rate. */
  readonly nbSamples:number;
  /** duration (d) in microseconds. */
  readonly duration:bigint;
  readonly overlap:boolean;
  readonly curve1:AudioFadeCurve;readonly curve2:AudioFadeCurve;
}
/** Resolves a curve option value (a name or its CurveType number) to an implemented curve, refusing the libm curves. */
export function acrossfadeCurve(value:number):AudioFadeCurve{
  const name=value===-1?'nofade':acrossfadeCurveNames[value]!;
  if(!implemented.includes(name))throw new AudioGraphError(`acrossfade curve ${name} requires unimplemented libm functions`);
  return name as AudioFadeCurve;
}
/** config_output: a nonzero duration replaces nb_samples with av_rescale(duration, sample_rate, AV_TIME_BASE). */
export function acrossfadeSamples(settings:AcrossfadeSettings,sampleRate:number):number{
  if(settings.duration===0n)return settings.nbSamples;
  const samples=rescaleRounding(settings.duration,BigInt(sampleRate),1000000n,AV_ROUND_NEAR_INF);
  // A zero-sample crossfade makes pass_crossfade allocate an empty frame, which Native does not survive cleanly.
  if(samples<=0n)throw new AudioGraphError(`acrossfade duration rounds to zero samples at ${sampleRate} Hz`);
  if(samples>0x7fffffffn)throw new AudioGraphError(`acrossfade durations of 2^31 samples or more at ${sampleRate} Hz are not implemented`);
  return Number(samples);
}
/** fade_gain(curve, index, range, 0, 1) as the darwin-arm64 reference computes it: ipar contracts 1 - (1-g)*(1-g) into fmsub; every other
 * implemented curve rounds as afadeGain does, and silence + (unity - silence) * gain with 0 and 1 is exact fused or not. */
export function crossfadeGain(curve:AudioFadeCurve,index:number,range:number):number{
  if(curve!=='ipar')return afadeGain(curve,BigInt(index),BigInt(range),0,1);
  const ratio=index/range,gain=ratio<0?0:ratio>1?1:ratio,rest=1-gain;
  return fma64(-rest,rest,1);
}
type Sample={read:(view:DataView,offset:number)=>number;write:(view:DataView,offset:number,value:number)=>void};
/** Sample access in the working format. Integers convert exactly to double; the stores follow the reference's conversions:
 * float narrowing for flt, fcvtzs plus strh (the low 16 bits of the int32-saturated truncation) for s16, fcvtzs for s32. */
function sampleAccess(format:GraphSampleFormat):Sample{
  switch(packedOf(format)){
    case 's16':return {read:(view,offset)=>view.getInt16(offset,true),write:(view,offset,value)=>view.setInt16(offset,Math.trunc(value),true)};
    case 's32':return {read:(view,offset)=>view.getInt32(offset,true),write:(view,offset,value)=>{
      const t=Math.trunc(value);
      // Native's scalar loop saturates (fcvtzs w) and its vectorised channel loop wraps (fcvtzs.2d + uzp1): which one runs depends on the
      // channel count and alignment, so results outside int32 are refused instead of guessed.
      if(t>2147483647||t< -2147483648)throw new AudioGraphError('acrossfade s32 results outside the int32 range depend on Native vectorisation, which is not implemented');
      view.setInt32(offset,t,true);
    }};
    case 'flt':return {read:(view,offset)=>view.getFloat32(offset,true),write:(view,offset,value)=>view.setFloat32(offset,value,true)};
    case 'dbl':return {read:(view,offset)=>view.getFloat64(offset,true),write:(view,offset,value)=>view.setFloat64(offset,value,true)};
    default:throw new AudioGraphError(`acrossfade cannot work in ${format}`);
  }
}
const views=(frame:GraphFrame)=>frame.planes.map(plane=>new DataView(plane.buffer,plane.byteOffset,plane.byteLength));
/** AudioFadeContext for acrossfade with its activate callback. Links run at 1/sample_rate, so av_rescale_q of sample counts is the identity. */
export class AcrossfadeFilter extends GraphFilter {
  private pts=0n;private xfadeIdx=0;
  private readonly nbSamples:number;private readonly sample:Sample;private readonly width:number;private readonly planar:boolean;
  constructor(name:string,private readonly settings:AcrossfadeSettings,private readonly format:{format:GraphSampleFormat;channels:number;sampleRate:number}){
    super(name);
    this.sample=sampleAccess(format.format);this.width=bytesPerSample(format.format);this.planar=isPlanar(format.format);
    this.nbSamples=acrossfadeSamples(settings,format.sampleRate);
  }
  private check(frame:GraphFrame):void{
    const {read}=this.sample;
    if(packedOf(this.format.format)!=='flt'&&packedOf(this.format.format)!=='dbl')return;
    for(const view of views(frame))for(let offset=0;offset<view.byteLength;offset+=this.width)if(!Number.isFinite(read(view,offset)))throw new AudioGraphError('Non-finite acrossfade input is not implemented');
  }
  /** pass_frame: the frame keeps its samples and gets the running pts. */
  private passFrame(inlink:GraphLink):number{
    const frame=consumeFrame(inlink,this.graph.budget);
    if(!frame)throw new AudioGraphError('acrossfade pass_frame without a queued frame');
    const out={...frame,pts:this.pts};this.pts+=BigInt(frame.samples);
    return filterFrame(this.outputs[0]!,out);
  }
  /** pass_samples. */
  private passSamples(inlink:GraphLink,samples:number):number{
    const frame=consumeSamples(inlink,samples,samples,this.graph.budget);
    if(!frame)throw new AudioGraphError('acrossfade pass_samples without queued samples');
    const out={...frame,pts:this.pts};this.pts+=BigInt(frame.samples);
    return filterFrame(this.outputs[0]!,out);
  }
  /** crossfade_samples: d = fma(s0, gain0, s1*gain1) in double (the reference contracts the sum), stored in the working format. */
  private crossfade(a:GraphFrame,b:GraphFrame,samples:number):GraphFrame{
    const {format,channels,sampleRate}=this.format,out=silentFrame(format,channels,sampleRate,samples,this.pts,this.graph.budget);
    this.check(a);this.check(b);
    const {read,write}=this.sample,va=views(a),vb=views(b),vo=views(out),width=this.width,{curve1,curve2}=this.settings;
    for(let i=0;i<samples;i++){
      if((i&1023)===0)this.graph.budget.signal?.throwIfAborted();
      const gain0=crossfadeGain(curve1,samples-1-i,samples),gain1=crossfadeGain(curve2,i,samples);
      for(let c=0;c<channels;c++){
        const plane=this.planar?c:0,offset=(this.planar?i:i*channels+c)*width;
        write(vo[plane]!,offset,fma64(read(va[plane]!,offset),gain0,gain1*read(vb[plane]!,offset)));
      }
    }
    return out;
  }
  /** fade_samples with silence 0 and unity 1: d = s * fade_gain(curve, start + i*dir, range). */
  private fade(frame:GraphFrame,direction:1|-1,start:number,range:number,curve:AudioFadeCurve):GraphFrame{
    const {format,channels,sampleRate}=this.format,out=silentFrame(format,channels,sampleRate,frame.samples,this.pts,this.graph.budget);
    this.check(frame);
    const {read,write}=this.sample,vi=views(frame),vo=views(out),width=this.width;
    for(let i=0;i<frame.samples;i++){
      if((i&1023)===0)this.graph.budget.signal?.throwIfAborted();
      const gain=crossfadeGain(curve,start+i*direction,range);
      for(let c=0;c<channels;c++){
        const plane=this.planar?c:0,offset=(this.planar?i:i*channels+c)*width;
        write(vo[plane]!,offset,read(vi[plane]!,offset)*gain);
      }
    }
    return out;
  }
  /** pass_crossfade. The "shorter than crossfade duration" warnings are not reproduced. */
  private passCrossfade(idx0:number,idx1:number):number{
    const outlink=this.outputs[0]!,in0=this.inputs[idx0]!,in1=this.inputs[idx1]!,budget=this.graph.budget,n=this.nbSamples,{inputs,overlap}=this.settings;
    const queued0=in0.queuedSamples;let queued1=in1.queuedSamples;
    if(outlinkGetStatus(in1)&&idx1<inputs-1)queued1=Math.trunc(queued1/2);
    queued1=Math.min(queued1,n);
    if(overlap){
      const samples=Math.min(queued0,queued1);
      if(samples<n){
        if(queued0>samples){const ret=this.passSamples(in0,queued0-samples);if(ret<0)return ret;}
        if(!samples)return 0;
      }
      const a=consumeSamples(in0,samples,samples,budget),b=consumeSamples(in1,samples,samples,budget);
      if(!a||!b)throw new AudioGraphError('acrossfade crossfade without queued samples');
      const out=this.crossfade(a,b,samples);this.pts+=BigInt(samples);
      return filterFrame(outlink,out);
    }
    if(queued0>0){
      const a=consumeSamples(in0,queued0,queued0,budget);
      if(!a)throw new AudioGraphError('acrossfade fade-out without queued samples');
      const out=this.fade(a,-1,a.samples-1,a.samples,this.settings.curve1);this.pts+=BigInt(a.samples);
      const ret=filterFrame(outlink,out);if(ret<0)return ret;
    }
    if(!queued1)return 0;
    const b=consumeSamples(in1,queued1,queued1,budget);
    if(!b)throw new AudioGraphError('acrossfade fade-in without queued samples');
    const out=this.fade(b,1,0,b.samples,this.settings.curve2);this.pts+=BigInt(b.samples);
    return filterFrame(outlink,out);
  }
  activate():number{
    const idx0=this.xfadeIdx,idx1=idx0+1,outlink=this.outputs[0]!,in0=this.inputs[idx0]!,n=this.nbSamples,inputs=this.settings.inputs;
    if(forwardStatusBackAll(outlink,this))return 0;
    if(idx0===inputs-1){
      // Last active input, read until EOF.
      if(in0.fifo.length)return this.passFrame(in0);
      const [status,pts]=acknowledgeStatus(in0);
      if(status){setInStatus(outlink,status,pts);return 0;}
      if(outlinkFrameWanted(outlink)){inlinkRequestFrame(in0);return 0;}
      return NOT_READY;
    }
    const in1=this.inputs[idx1]!,queued0=in0.queuedSamples;
    if(queued0>n){
      const frame=in0.fifo[0]!;
      if(queued0-n>=frame.samples)return this.passFrame(in0);
    }
    // Continue reading until EOF.
    if(outlinkGetStatus(in0)){
      if(queued0>n)return this.passSamples(in0,queued0-n);
    }else{
      if(outlinkFrameWanted(outlink)){inlinkRequestFrame(in0);return 0;}
      return NOT_READY;
    }
    const queued1=in1.queuedSamples,needed=idx1<inputs-1?2*n:n;
    if(queued1>=needed||outlinkGetStatus(in1)){
      this.xfadeIdx++;setReady(this,10);
      return this.passCrossfade(idx0,idx1);
    }
    if(outlinkFrameWanted(outlink)){inlinkRequestFrame(in1);return 0;}
    return NOT_READY;
  }
}
