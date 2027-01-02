/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavfilter/af_adeclick.c
 * (Copyright (c) 2018 Paul B Mahol): adeclick_options, adeclip_options, config_input, autocorrelation, autoregression,
 * isfinite_array, find_index, factorization, do_interpolation, interpolation, detect_clips, detect_clicks, filter_channel,
 * filter_frame, activate and init. See packages/avfilter/NOTICE-ADECLICK.
 *
 * Arithmetic follows af_adeclick.o of the pinned darwin-arm64 reference (Apple clang -O3, -ffp-contract=on):
 *  - every `value += a*b` reduction whose trip count reaches 8 is vectorised without reassociation: the first count&~7
 *    terms are separate products added in order, the scalar remainder is one fused multiply-add per term (dotProduct);
 *  - Levinson-Durbin's alpha updates are -(fma(k, k, -1) * alpha), the reflection updates fma(k[i], a[i-j-1], a[j]);
 *  - factorization's `value -= m[jj]*m[ij]*m[ij]` is fma(-(m[jj]*m[ij]), m[ij], value), the substitutions and the
 *    interpolation right-hand side are fused multiply-subtracts, and the overlap-add is fma(dst, w, buf).
 */
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {AudioSourceError,parseAudioSourceOptions} from '../audio-source/options.js';
import type {AudioSourceOption} from '../audio-source/options.js';
import {reframeAudio} from '../reframe.js';
import {fma as darwinFma} from './darwin-libm.js';
import {declickWindow} from './declick-window.js';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import type {AudioFilterProcessOptions} from './descriptor.js';
/** Bound once: the hot loops call it millions of times. */
const fma=darwinFma;

export interface AudioDeclickStep {
  readonly name:'adeclick'|'adeclip';
  /** window/w in milliseconds, [10, 100]. */
  readonly window:number;
  /** overlap/o in percent, [50, 95]. */
  readonly overlap:number;
  /** arorder/a in percent of the window, [0, 25]. */
  readonly arorder:number;
  /** threshold/t, [1, 100]. */
  readonly threshold:number;
  /** burst/b (adeclick only; 2 for adeclip, where it is unused), [0, 10]. */
  readonly burst:number;
  /** hsize/n (adeclip only; 1000 for adeclick, where it is unused), [100, 9999]. */
  readonly histogramSize:number;
  /** method/m: 0 overlap-add, 1 overlap-save. */
  readonly method:0|1;
}
const methods:readonly (readonly [string,number])[]=[['add',0],['a',0],['save',1],['s',1]];
/** adeclick_options in AVOption order (the AV_OPT_TYPE_CONST entries live in the method unit). */
const declickTable:readonly AudioSourceOption[]=[
  {name:'window',field:'window',type:{kind:'double',min:10,max:100,defaultValue:55}},
  {name:'w',field:'window',type:{kind:'double',min:10,max:100,defaultValue:55}},
  {name:'overlap',field:'overlap',type:{kind:'double',min:50,max:95,defaultValue:75}},
  {name:'o',field:'overlap',type:{kind:'double',min:50,max:95,defaultValue:75}},
  {name:'arorder',field:'arorder',type:{kind:'double',min:0,max:25,defaultValue:2}},
  {name:'a',field:'arorder',type:{kind:'double',min:0,max:25,defaultValue:2}},
  {name:'threshold',field:'threshold',type:{kind:'double',min:1,max:100,defaultValue:2}},
  {name:'t',field:'threshold',type:{kind:'double',min:1,max:100,defaultValue:2}},
  {name:'burst',field:'burst',type:{kind:'double',min:0,max:10,defaultValue:2}},
  {name:'b',field:'burst',type:{kind:'double',min:0,max:10,defaultValue:2}},
  {name:'method',field:'method',type:{kind:'int',min:0,max:1,defaultValue:0,constants:methods}},
  {name:'m',field:'method',type:{kind:'int',min:0,max:1,defaultValue:0,constants:methods}}
];
/** adeclip_options: arorder 8 and threshold 10 by default, hsize/n in place of burst. */
const declipTable:readonly AudioSourceOption[]=[
  {name:'window',field:'window',type:{kind:'double',min:10,max:100,defaultValue:55}},
  {name:'w',field:'window',type:{kind:'double',min:10,max:100,defaultValue:55}},
  {name:'overlap',field:'overlap',type:{kind:'double',min:50,max:95,defaultValue:75}},
  {name:'o',field:'overlap',type:{kind:'double',min:50,max:95,defaultValue:75}},
  {name:'arorder',field:'arorder',type:{kind:'double',min:0,max:25,defaultValue:8}},
  {name:'a',field:'arorder',type:{kind:'double',min:0,max:25,defaultValue:8}},
  {name:'threshold',field:'threshold',type:{kind:'double',min:1,max:100,defaultValue:10}},
  {name:'t',field:'threshold',type:{kind:'double',min:1,max:100,defaultValue:10}},
  {name:'hsize',field:'histogramSize',type:{kind:'int',min:100,max:9999,defaultValue:1000}},
  {name:'n',field:'histogramSize',type:{kind:'int',min:100,max:9999,defaultValue:1000}},
  {name:'method',field:'method',type:{kind:'int',min:0,max:1,defaultValue:0,constants:methods}},
  {name:'m',field:'method',type:{kind:'int',min:0,max:1,defaultValue:0,constants:methods}}
];
/** ff_filter_opt_parse over adeclick_options or adeclip_options (av_opt_set semantics, expressions with the reference's numeric profile). */
export function parseDeclick(name:'adeclick'|'adeclip',text:string):AudioDeclickStep {
  if(text!==name&&!text.startsWith(`${name}=`))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  const args=text===name?null:text.slice(name.length+1);
  // Native supports timeline editing (AVFILTER_FLAG_SUPPORT_TIMELINE_INTERNAL); it is not ported, whatever the expression's quoting.
  if(args!==null&&/(?:^|:)enable=/.test(args))throw new AudioFilterError(`${name} timeline enable is not implemented`);
  let values;
  try{values=parseAudioSourceOptions(name,name==='adeclick'?declickTable:declipTable,args,'darwin-arm64');}
  catch(error){
    if(error instanceof AudioSourceError){
      if(error.failure==='not-implemented-in-ffmpeg')throw new AudioFilterError(`${name} timeline enable is not implemented`);
      throw new AudioFilterError(error.message);
    }
    throw error;
  }
  return Object.freeze({
    name,window:values.window as number,overlap:values.overlap as number,arorder:values.arorder as number,threshold:values.threshold as number,
    burst:name==='adeclick'?values.burst as number:2,histogramSize:name==='adeclip'?values.histogramSize as number:1000,method:values.method===1?1:0
  });
}
/** config_input's integer geometry at a sample rate; each double converts to int by truncation (fcvtzs). */
export interface DeclickGeometry {readonly windowSize:number;readonly arOrder:number;readonly burstSamples:number;readonly hopSize:number;readonly overlapSkip:number}
export function declickGeometry(step:AudioDeclickStep,sampleRate:number):DeclickGeometry {
  const windowSize=Math.trunc(Math.max(100,sampleRate*step.window/1000));
  const arOrder=Math.trunc(Math.max(windowSize*step.arorder/100,1));
  const burstSamples=Math.trunc(windowSize*step.burst/1000);
  const hopSize=Math.trunc(Math.max(1,windowSize*(1-(step.overlap/100))));
  return {windowSize,arOrder,burstSamples,hopSize,overlapSkip:step.method===1?Math.trunc((windowSize-hopSize)/2):0};
}
const rateOf=(name:string,rate:number|undefined):number=>{if(rate===undefined||!Number.isSafeInteger(rate)||rate<1)throw new AudioFilterError(`${name} requires a valid sample rate`);return rate;};
/** sum over t < count of x[xi + t*xs] * y[yi + t*ys], as af_adeclick.o evaluates `value += x*y` from `start`: the first count&~7
 * products rounded and added in order, the remainder fused. */
export function dotProduct(start:number,x:Float64Array,xi:number,xs:number,y:Float64Array,yi:number,ys:number,count:number):number {
  let value=start;const vector=count&~7;let t=0;
  for(;t<vector;t++)value+=x[xi+t*xs]!*y[yi+t*ys]!;
  for(;t<count;t++)value=fma(x[xi+t*xs]!,y[yi+t*ys]!,value);
  return value;
}
/** autocorrelation(input, order, size, output, scale). */
function autocorrelation(input:Float64Array,order:number,size:number,output:Float64Array,scale:number|null):void {
  for(let i=0;i<=order;i++){
    const value=i<size?dotProduct(0,input,i,1,input,0,1,size-i):0;
    output[i]=scale===null?value:value*scale;
  }
}
/** autoregression: Levinson-Durbin on the scaled autocorrelation; k receives [1, a0 .. a(order-1)], the return is sqrt(alpha). */
export function autoregression(samples:Float64Array,order:number,count:number,k:Float64Array,r:Float64Array,a:Float64Array):number {
  a.fill(0,0,order);
  autocorrelation(samples,order,count,r,1/count);
  k[0]=a[0]=-r[1]!/r[0]!;
  let alpha=-(fma(k[0],k[0],-1)*r[0]!);
  for(let i=1;i<order;i++){
    // epsilon += a[j] * r[i - j] for j < i, then + r[i + 1].
    let epsilon=dotProduct(0,a,0,1,r,i,-1,i);
    epsilon+=r[i+1]!;
    const ki=-epsilon/alpha;k[i]=ki;
    for(let j=i-1;j>=0;j--)k[j]=fma(ki,a[i-j-1]!,a[j]!);
    for(let j=0;j<=i;j++)a[j]=k[j]!;
    alpha=-(fma(ki,ki,-1)*alpha);
  }
  k[0]=1;
  for(let i=1;i<=order;i++)k[i]=a[i-1]!;
  return Math.sqrt(alpha);
}
/** find_index: 1 when `value` is not among the sorted error indices. */
function findIndex(index:Int32Array,value:number,size:number):boolean {
  if(value<index[0]!||value>index[size-1]!)return true;
  let start=0,end=size-1;
  while(start<=end){
    const i=(end+start)>>1;
    if(index[i]===value)return false;
    if(value<index[i]!)end=i-1;
    if(value>index[i]!)start=i+1;
  }
  return true;
}
/** factorization: in-place LDL^T; false when a pivot is exactly zero. */
function factorization(matrix:Float64Array,n:number):boolean {
  for(let i=0;i<n;i++){
    const inRow=i*n;let value=matrix[inRow+i]!;
    for(let j=0;j<i;j++){const mij=matrix[inRow+j]!;value=fma(-(mij*matrix[j*n+j]!),mij,value);}
    if(value===0)return false;
    matrix[inRow+i]=value;
    for(let j=i+1;j<n;j++){
      const jn=j*n;let x=matrix[jn+i]!;
      for(let k=0;k<i;k++)x=fma(-(matrix[inRow+k]!*matrix[k*n+k]!),matrix[jn+k]!,x);
      matrix[jn+i]=x/matrix[inRow+i]!;
    }
  }
  return true;
}
/**
 * factorization() on a matrix whose entries with |i - j| > band are +0 (the error indices are distinct and sorted, so such pairs
 * lie more than ar_order samples apart), with the same result bit for bit, or 'nonfinite' to request the plain loop.
 *
 * Every L entry below the band is +0 / pivot (the running sum starts at +0 and only ever adds signed zeros, and +0 + -0 = +0), so it
 * is stored directly. Inside the band, the terms skipped at the start of each sum multiply by such an entry: they are signed zeros
 * and leave a nonzero or +0 partial sum unchanged, so they are evaluated only when the sum starts at -0. This holds while every
 * product stays finite (inf * 0 is NaN), which the caller checks through the 'nonfinite' result.
 */
function bandedFactorization(matrix:Float64Array,n:number,band:number):'ok'|'zero'|'nonfinite' {
  for(let i=0;i<n;i++){
    const inRow=i*n;let value=matrix[inRow+i]!;
    if(!(value>0)||!Number.isFinite(value))return 'nonfinite';
    for(let k=Math.max(0,i-band);k<i;k++){const mik=matrix[inRow+k]!;value=fma(-(mik*matrix[k*n+k]!),mik,value);}
    if(value===0)return 'zero';
    if(!Number.isFinite(value))return 'nonfinite';
    matrix[inRow+i]=value;
    const last=Math.min(n-1,i+band);
    for(let j=i+1;j<=last;j++){
      const jn=j*n;let x=matrix[jn+i]!;
      for(let k=Object.is(x,-0)?0:Math.max(0,j-band);k<i;k++)x=fma(-(matrix[inRow+k]!*matrix[k*n+k]!),matrix[jn+k]!,x);
      x/=value;
      if(!Number.isFinite(x))return 'nonfinite';
      matrix[jn+i]=x;
    }
    const zero=0/value;
    for(let j=last+1;j<n;j++)matrix[j*n+i]=zero;
  }
  return 'ok';
}
/** do_interpolation: factorization, forward substitution (vectorised prefix of negated products, fused remainder), back substitution.
 * `build` fills the matrix; it runs again for the plain factorization when the banded one reports a non-finite value. */
function solve(build:(matrix:Float64Array)=>void,matrix:Float64Array,vector:Float64Array,n:number,band:number,out:Float64Array):boolean {
  build(matrix);
  const banded=bandedFactorization(matrix,n,band);
  if(banded==='zero')return false;
  if(banded==='nonfinite'){build(matrix);if(!factorization(matrix,n))return false;}
  const y=new Float64Array(n);
  for(let i=0;i<n;i++){
    const inRow=i*n,vectorised=i&~7;let value=vector[i]!,j=0;
    for(;j<vectorised;j++)value+=-(matrix[inRow+j]!*y[j]!);
    for(;j<i;j++)value=fma(-matrix[inRow+j]!,y[j]!,value);
    y[i]=value;
  }
  for(let i=n-1;i>=0;i--){
    let value=y[i]!/matrix[i*n+i]!;
    for(let j=i+1;j<n;j++)value=fma(-matrix[j*n+i]!,out[j]!,value);
    out[i]=value;
  }
  return true;
}
/** Per-channel working arrays (DeclickChannel) and the persistent window buffers (s->in, s->out and s->buffer planes). */
interface Channel {
  readonly input:Float64Array;readonly dst:Float64Array;readonly buffer:Float64Array;
  readonly auxiliary:Float64Array;readonly acoefficients:Float64Array;readonly acorrelation:Float64Array;readonly tmp:Float64Array;
  readonly detection:Float64Array;readonly click:Uint8Array;readonly index:Int32Array;readonly interpolated:Float64Array;
}
/** One configured adeclick/adeclip instance: the sample FIFO (overlap_skip leading zeros), the persistent buffers and activate(). */
export class Declicker {
  readonly geometry:DeclickGeometry;readonly window:Float64Array;
  private readonly channelState:Channel[];private readonly fifo:Float64Array[];private fifoStart=0;private fifoEnd:number;
  /** Samples written to the efifo minus those drained: every one is 1 (timeline enable is refused). */
  private efifo=0;
  /** s->enabled holds 1 below this mark (staged input frames and efifo peeks), 0 above it (never written since config_input). */
  private enabledMark=0;
  private readonly histogram:Uint32Array|null;
  constructor(readonly step:AudioDeclickStep,readonly channels:number,sampleRate:number,private readonly maxMatrixBytes:number){
    const geometry=declickGeometry(step,sampleRate);this.geometry=geometry;
    const {windowSize:w,arOrder:ar,overlapSkip}=geometry;
    this.window=declickWindow(w,geometry.hopSize);
    this.channelState=Array.from({length:channels},()=>({
      input:new Float64Array(w),dst:new Float64Array(w),buffer:new Float64Array(w*2),
      auxiliary:new Float64Array(ar+1),acoefficients:new Float64Array(ar+1),acorrelation:new Float64Array(ar+1),tmp:new Float64Array(Math.max(ar,1)),
      detection:new Float64Array(w),click:new Uint8Array(w),index:new Int32Array(w),interpolated:new Float64Array(w)
    }));
    this.fifo=Array.from({length:channels},()=>new Float64Array(w*3+overlapSkip));
    this.fifoEnd=overlapSkip;
    this.histogram=step.name==='adeclip'?new Uint32Array(step.histogramSize):null;
  }
  get fifoSize():number {return this.fifoEnd-this.fifoStart;}
  /** av_audio_fifo_write of one consumed frame (at most window_size samples) and its staged enabled flags. */
  write(planes:readonly Float64Array[],samples:number):void {
    const w=this.geometry.windowSize;
    if(this.fifoEnd+samples>this.fifo[0]!.length){
      const size=this.fifoSize;
      for(let c=0;c<this.channels;c++){
        const plane=this.fifo[c]!;
        if(size+samples>plane.length){const grown=new Float64Array(size+samples+w);grown.set(plane.subarray(this.fifoStart,this.fifoEnd));this.fifo[c]=grown;}
        else plane.copyWithin(0,this.fifoStart,this.fifoEnd);
      }
      this.fifoStart=0;this.fifoEnd=size;
    }
    for(let c=0;c<this.channels;c++)this.fifo[c]!.set(planes[c]!.subarray(0,samples),this.fifoEnd);
    this.fifoEnd+=samples;this.efifo+=samples;this.enabledMark=Math.max(this.enabledMark,samples);
  }
  private drain(count:number):void {this.fifoStart+=Math.min(count,this.fifoSize);}
  /** detect_clicks. */
  private detectClicks(c:Channel,sigmae:number):number {
    const {windowSize:w,arOrder:ar,burstSamples}=this.geometry,{detection,acoefficients,click,index,input:src,dst}=c,threshold=this.step.threshold;
    detection.fill(0);
    for(let i=ar;i<w;i++)detection[i]=dotProduct(detection[i]!,acoefficients,0,1,src,i,-1,ar+1);
    const limit=sigmae*threshold;
    for(let i=0;i<w;i++){click[i]=Math.abs(detection[i]!)>limit?1:0;dst[i]=src[i]!;}
    let prev=-1;
    for(let i=0;i<w;i++){
      if(!click[i])continue;
      if(prev>=0&&i>prev+1&&i<=burstSamples+prev)click.fill(1,prev+1,i);
      prev=i;
    }
    click.fill(0,0,ar);click.fill(0,w-ar,w);
    let count=0;
    for(let i=ar;i<w-ar;i++)if(click[i])index[count++]=i;
    return count;
  }
  /** detect_clips: a magnitude histogram whose top occupied bin (above bin 1) dominates its neighbour marks every sample at or above it. */
  private detectClips(c:Channel):number {
    const {windowSize:w,arOrder:ar}=this.geometry,{click,index,input:src,dst}=c,histogram=this.histogram!,bins=histogram.length,threshold=this.step.threshold;
    histogram.fill(0);
    for(let i=0;i<w;i++){
      const magnitude=Math.abs(src[i]!),bin=(magnitude<1?magnitude:1)*(bins-1);
      histogram[Math.trunc(bin)]!++;
      dst[i]=src[i]!;click[i]=0;
    }
    let maxAmplitude=0;
    for(let i=bins-1;i>1;i--){
      if(histogram[i]){
        if(histogram[i]!/Math.max(histogram[i-1]!,1)>threshold)maxAmplitude=i/bins;
        break;
      }
    }
    if(maxAmplitude>0)for(let i=0;i<w;i++)click[i]=Math.abs(src[i]!)>=maxAmplitude?1:0;
    click.fill(0,0,ar);click.fill(0,w-ar,w);
    let count=0;
    for(let i=ar;i<w-ar;i++)if(click[i])index[count++]=i;
    return count;
  }
  /** interpolation: the banded AR normal equations over the flagged samples, solved by do_interpolation; false when a pivot vanishes. */
  private interpolate(c:Channel,count:number):boolean {
    const ar=this.geometry.arOrder,{input:src,acoefficients,index,auxiliary,interpolated}=c;
    if(count*count*8>this.maxMatrixBytes)throw new AudioFilterError(`${this.step.name} interpolation of ${count} samples exceeds the allocation limit`);
    const matrix=new Float64Array(count*count),vector=new Float64Array(count);
    autocorrelation(acoefficients,ar,ar+1,auxiliary,null);
    const build=(target:Float64Array)=>{
      for(let i=0;i<count;i++){
        const im=i*count;
        for(let j=i;j<count;j++){
          const distance=Math.abs(index[j]!-index[i]!);
          target[j*count+i]=target[im+j]=distance<=ar?auxiliary[distance]!:0;
        }
      }
    };
    for(let i=0;i<count;i++){
      let value=0;
      for(let j=-ar;j<=ar;j++)if(findIndex(index,index[i]!-j,count))value=fma(-src[index[i]!-j]!,auxiliary[Math.abs(j)]!,value);
      vector[i]=value;
    }
    return solve(build,matrix,vector,count,ar,interpolated);
  }
  /** filter_channel for channel `ch`, writing hop_size samples to `out`. */
  private filterChannel(ch:number,out:Float64Array):void {
    const {windowSize:w,arOrder:ar,hopSize:hop,overlapSkip:skip}=this.geometry,c=this.channelState[ch]!,{input:src,dst,buffer:buf}=c,win=this.window;
    const sigmae=autoregression(src,ar,w,c.acoefficients,c.acorrelation,c.tmp);
    let finite=true;for(let i=0;i<=ar;i++)if(!Number.isFinite(c.acoefficients[i]!)){finite=false;break;}
    if(finite){
      const count=this.histogram?this.detectClips(c):this.detectClicks(c,sigmae);
      if(count>0){
        // A zero pivot makes filter_channel return early: ff_filter_execute ignores the error, so this channel's output stays
        // silent and its overlap buffer is neither accumulated nor shifted for this hop.
        if(!this.interpolate(c,count))return;
        this.enabledMark=Math.max(this.enabledMark,Math.min(w,this.efifo));
        for(let j=0;j<count;j++)if(c.index[j]!<this.enabledMark)dst[c.index[j]!]=c.interpolated[j]!;
      }
    }else dst.set(src);
    if(this.step.method===0)for(let j=0;j<w;j++)buf[j]=fma(dst[j]!,win[j]!,buf[j]!);
    else for(let j=0;j<hop;j++)buf[j]=dst[skip+j]!;
    out.set(buf.subarray(0,hop));
    buf.copyWithin(0,hop,w*2);buf.fill(0,w*2-hop);
  }
  /** filter_frame: peek window_size samples (fewer at the end: the rest of s->in keeps the previous window), filter every channel,
   * drain hop_size. Returns the hop_size output planes. */
  filterFrame():Float64Array[] {
    const {windowSize:w,hopSize:hop}=this.geometry,available=Math.min(w,this.fifoSize);
    const out=Array.from({length:this.channels},()=>new Float64Array(hop));
    for(let ch=0;ch<this.channels;ch++){
      this.channelState[ch]!.input.set(this.fifo[ch]!.subarray(this.fifoStart,this.fifoStart+available));
      this.filterChannel(ch,out[ch]!);
    }
    this.drain(hop);this.efifo=Math.max(0,this.efifo-hop);
    return out;
  }
}
const planesOf=(name:string,frame:AudioFrameData):Float64Array[]=>frame.planes.map(plane=>{
  if(plane.byteOffset%8!==0)throw new AudioFilterError(`${name} requires aligned dblp planes`);
  return new Float64Array(plane.buffer,plane.byteOffset,frame.samples);
});
/** activate(): window_size frames from the dblp input into the FIFO, one hop per full window, then at EOF min(hop, samples_left)
 * frames until the FIFO's input is exhausted. Output timestamps run from the first input timestamp in hop_size steps. */
async function* declickAudio(step:AudioDeclickStep,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData> {
  const {signal}=options,name=step.name;
  const iterator=frames[Symbol.asyncIterator](),first=await iterator.next();
  if(first.done)return;
  const rate=rateOf(name,first.value.sampleRate),geometry=declickGeometry(step,rate);
  async function* converted():AsyncIterable<AudioFrameData>{
    for(let next:IteratorResult<AudioFrameData>=first;!next.done;next=await iterator.next()){
      signal?.throwIfAborted();
      const target=negotiated(next.value.sampleFormat as AudioSampleFormat);
      if(target!=='dblp')throw new AudioFilterError(`${name} cannot run in ${target}`);
      yield convertAudioFrame(next.value,'dblp',options);
    }
  }
  let state:Declicker|null=null,template:AudioFrameData|null=null,origin:bigint|null=null,emitted=0n;
  const maxMatrix=Math.max(options.maxStateBytes??0,options.maxFrameBytes);
  const emit=(planes:readonly Float64Array[],samples:number):AudioFrameData=>{
    const bytes=new Uint8Array(samples*8*planes.length),out=planes.map((plane,c)=>{const view=bytes.subarray(c*samples*8,(c+1)*samples*8);new Float64Array(view.buffer,view.byteOffset,samples).set(plane.subarray(0,samples));return view;});
    const pts=origin===null?null:{value:origin+emitted,timeBase:{num:1n,den:BigInt(template!.sampleRate)}};
    emitted+=BigInt(geometry.hopSize);
    const {sampleRate,channels,channelLayout}=template!;
    return {sampleRate,channels,channelLayout,sampleFormat:'dblp',samples,planes:out,pts};
  };
  for await(const frame of reframeAudio(converted(),geometry.windowSize,false,options)){
    signal?.throwIfAborted();
    if(!state){
      template=frame;
      if(frame.pts!==null){const {value,timeBase:{num,den}}=frame.pts;origin=value*num*BigInt(frame.sampleRate)/den;}
      if(BigInt(geometry.windowSize)*2n*BigInt(frame.channels)*8n>BigInt(options.maxFrameBytes))throw new AudioFilterError(`${name} window buffers exceed the allocation limit`);
      state=new Declicker(step,frame.channels,frame.sampleRate,maxMatrix);
    }else if(frame.channels!==state.channels||frame.sampleRate!==template!.sampleRate||frame.channelLayout!==template!.channelLayout)throw new AudioFilterError(`${name} requires a stable input format`);
    const planes=planesOf(name,frame);
    for(const plane of planes)for(let i=0;i<frame.samples;i++)if(!Number.isFinite(plane[i]!))throw new AudioFilterError(`Non-finite ${name} input is not yet supported`);
    state.write(planes,frame.samples);
    while(state.fifoSize>=geometry.windowSize){signal?.throwIfAborted();yield emit(state.filterFrame(),geometry.hopSize);}
  }
  if(!state)return;
  let left=state.fifoSize-geometry.overlapSkip;
  while(left>0){signal?.throwIfAborted();yield emit(state.filterFrame(),Math.min(geometry.hopSize,left));left-=geometry.hopSize;}
}
function declickDescriptor(name:'adeclick'|'adeclip',examples:readonly string[]){
  return defineAudioFilter<AudioDeclickStep>({
    name,examples,
    parse:text=>parseDeclick(name,text),
    capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
    // Every input sample comes out once, in hop_size frames (the last one shorter).
    count(step,samples,rate){const hop=BigInt(declickGeometry(step,rateOf(name,rate)).hopSize);return {samples,buffers:[declickGeometry(step,rateOf(name,rate)).windowSize],packets:{reframe:hop}};},
    packetSpan:(step,rate)=>BigInt(declickGeometry(step,rateOf(name,rate)).hopSize),
    formats:()=>['dblp'],
    constraint:()=>format=>{rateOf(name,format.sampleRate);},
    stream:(step,frames,options,_configured,negotiated)=>declickAudio(step,frames,options,negotiated),
    // The FIFO (up to three windows), s->in/out/buffer(x2)/detection/interpolated per channel and the small AR arrays.
    reserve(step,{sampleRate,channels}){
      const {windowSize:w,arOrder:ar}=declickGeometry(step,sampleRate);
      return {frames:1,buffers:[{samples:w,copies:3}],stateBytes:BigInt(channels)*(BigInt(w)*(8n*6n+5n)+BigInt(ar+1)*32n)};
    }
  });
}
/** Impulsive noise removal (af_adeclick.c adeclick) in pinned dblp; timeline enable is refused, and the filter has no runtime commands. */
export const adeclick=declickDescriptor('adeclick',['adeclick','adeclick=w=20:o=50:a=5:t=3:b=4:m=s','adeclick=40:60:3:5:1:save']);
/** Clipping removal (af_adeclick.c adeclip) in pinned dblp; timeline enable is refused, and the filter has no runtime commands. */
export const adeclip=declickDescriptor('adeclip',['adeclip','adeclip=w=30:o=60:a=10:t=5:n=500:m=a','adeclip=55:75:8:10:2000:1']);
