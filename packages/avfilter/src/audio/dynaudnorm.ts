/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavfilter/af_dynaudnorm.c
 * (Copyright (c) 2015 LoRd_MuldeR <mulder2@gmx.de>), its options, init, config_input, the cqueue helpers,
 * init_gaussian_filter, analyze_frame, update_gain_history, amplify_channel, filter_frame, flush_buffer, flush and activate.
 * See packages/avfilter/NOTICE-DYNAUDNORM.
 */
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioConversionOptions,AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {reframeAudio} from '../reframe.js';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import {fma,fmax,fmin,lrint,referenceErf,referenceExp} from './normalizer-math.js';
import {bypassedChannels,parseNormalizerChannels,parseNormalizerOptions} from './normalizer-options.js';
import type {NormalizerChannels,NormalizerOption} from './normalizer-options.js';
export interface AudioDynamicNormalizerStep {
  readonly name:'dynaudnorm';
  /** framelen in milliseconds, [10, 8000]. */
  readonly frameLength:number;
  /** gausssize after init()'s `|= 1`. */
  readonly filterSize:number;
  readonly peak:number;readonly maxGain:number;readonly targetRms:number;
  readonly coupling:boolean;readonly correctDc:boolean;readonly altBoundary:boolean;
  readonly compress:number;readonly threshold:number;readonly overlap:number;
  readonly channels:NormalizerChannels;
}
const MAX_FILTER_SIZE=301,DBL_EPSILON=2.220446049250313e-16,DBL_MAX=1.7976931348623157e308;
/** dynaudnorm_options in table order; each field's first name holds its shorthand position. */
const table:readonly NormalizerOption[]=[
  {field:'frameLength',names:['framelen','f'],kind:'int',min:10,max:8000},
  {field:'filterSize',names:['gausssize','g'],kind:'int',min:3,max:301},
  {field:'peak',names:['peak','p'],kind:'double',min:0,max:1},
  {field:'maxGain',names:['maxgain','m'],kind:'double',min:1,max:100},
  {field:'targetRms',names:['targetrms','r'],kind:'double',min:0,max:1},
  {field:'coupling',names:['coupling','n'],kind:'bool',min:0,max:1},
  {field:'correctDc',names:['correctdc','c'],kind:'bool',min:0,max:1},
  {field:'altBoundary',names:['altboundary','b'],kind:'bool',min:0,max:1},
  {field:'compress',names:['compress','s'],kind:'double',min:0,max:30},
  {field:'threshold',names:['threshold','t'],kind:'double',min:0,max:1},
  {field:'channels',names:['channels','h'],kind:'string',min:0,max:0},
  {field:'overlap',names:['overlap','o'],kind:'double',min:0,max:1},
  {field:'curve',names:['curve','v'],kind:'string',min:0,max:0}
];
export function parseDynamicNormalizer(text:string):AudioDynamicNormalizerStep {
  const values=parseNormalizerOptions('dynaudnorm',text,table);
  if(values.curve!==undefined)throw new AudioFilterError('dynaudnorm curve expressions are not implemented');
  const number=(field:string,fallback:number)=>(values[field] as number|undefined)??fallback;
  return Object.freeze({
    name:'dynaudnorm',frameLength:number('frameLength',500),filterSize:number('filterSize',31)|1,
    peak:number('peak',0.95),maxGain:number('maxGain',10),targetRms:number('targetRms',0),
    coupling:number('coupling',1)===1,correctDc:number('correctDc',0)===1,altBoundary:number('altBoundary',0)===1,
    compress:number('compress',0),threshold:number('threshold',0),overlap:number('overlap',0),
    channels:parseNormalizerChannels('dynaudnorm',(values.channels as string|undefined)??'all')
  });
}
/** frame_size(): lrint(rate * (msec / 1000.0)) rounded up to even. */
export function dynaudnormFrameLength(step:Pick<AudioDynamicNormalizerStep,'frameLength'>,sampleRate:number):number {
  const size=lrint(sampleRate*(step.frameLength/1000));
  return size+size%2;
}
/** sample_advance = FFMAX(1, lrint(frame_len * (1. - overlap))): the frames ff_inlink_consume_samples delivers and the filter emits. */
export function dynaudnormSampleAdvance(step:Pick<AudioDynamicNormalizerStep,'frameLength'|'overlap'>,sampleRate:number):number {
  return Math.max(1,lrint(dynaudnormFrameLength(step,sampleRate)*(1-step.overlap)));
}
const rateOf=(rate:number|undefined):number=>{if(rate===undefined||!Number.isSafeInteger(rate)||rate<1)throw new AudioFilterError('dynaudnorm requires a valid sample rate');return rate;};
/** init_gaussian_filter with libsystem_m exp; the weights are summed and scaled without contraction (separate statements). */
export function dynaudnormWeights(filterSize:number):Float64Array {
  const weights=new Float64Array(filterSize);let total=0;
  const sigma=(((filterSize/2)-1)/3)+(1/3),offset=Math.trunc(filterSize/2),c1=1/(sigma*Math.sqrt(2*Math.PI)),c2=2*sigma*sigma;
  for(let i=0;i<filterSize;i++){const x=i-offset;weights[i]=c1*referenceExp(-x*x/c2);total+=weights[i]!;}
  const adjust=1/total;
  for(let i=0;i<filterSize;i++)weights[i]=weights[i]!*adjust;
  return weights;
}
/** fade(): f0 = 1 - step*(pos+1) and f0*prev + f1*next, both contracted to fmadd by the reference compiler. */
const fade=(prev:number,next:number,pos:number,step:number):number=>{const f0=fma(-step,pos+1,1),f1=1-f0;return fma(f0,prev,f1*next);};
/** bound(): erf(sqrt(pi)/2 * (val/threshold)) * threshold. */
const bound=(threshold:number,value:number):number=>referenceErf(0.886226925452758*(value/threshold))*threshold;
/** update_value(): aggressiveness*new + (1-aggressiveness)*old, contracted with the constant-folded (1-aggressiveness). */
const updateValue=(next:number,old:number,aggressiveness:number):number=>fma(aggressiveness,next,(1-aggressiveness)*old);
/** setup_compress_thresh(): bisection on llrint((t+step)*2^63) and bound(t+step, 1). */
function compressThreshold(threshold:number):number {
  if(threshold>DBL_EPSILON&&threshold<1-DBL_EPSILON){
    let current=threshold,step=1;
    while(step>DBL_EPSILON){
      while(lrint((current+step)*2**63)>lrint(current*2**63)&&bound(current+step,1)<=threshold)current+=step;
      step/=2;
    }
    return current;
  }
  return threshold;
}
interface Gain {readonly maxGain:number;readonly threshold:number}
interface Chunk {readonly planes:Float64Array[];readonly samples:number;readonly frame:AudioFrameData}
/** One configured dynaudnorm instance (config_input): every queue is a plain array whose shift() is cqueue_dequeue's memmove. */
class Normalizer {
  readonly frameLength:number;readonly advance:number;readonly filterSize:number;readonly weights:Float64Array;
  readonly prevAmplification:number[];readonly dcCorrection:number[];readonly compressThreshold:number[];
  readonly original:number[][];readonly minimum:number[][];readonly smoothed:number[][];readonly thresholds:number[][];
  readonly window:Float64Array[];readonly queue:Chunk[]=[];
  constructor(readonly step:AudioDynamicNormalizerStep,readonly channels:number,sampleRate:number,readonly bypass:readonly boolean[]){
    this.frameLength=dynaudnormFrameLength(step,sampleRate);this.advance=dynaudnormSampleAdvance(step,sampleRate);this.filterSize=step.filterSize;
    this.weights=dynaudnormWeights(step.filterSize);
    const perChannel=<T>(make:()=>T)=>Array.from({length:channels},make);
    this.prevAmplification=perChannel(()=>1);this.dcCorrection=perChannel(()=>0);this.compressThreshold=perChannel(()=>0);
    this.original=perChannel(()=>[]);this.minimum=perChannel(()=>[]);this.smoothed=perChannel(()=>[]);this.thresholds=perChannel(()=>[]);
    // ff_get_audio_buffer(frame_len * 2): only the first frame_len samples are ever written; the rest stay zero.
    this.window=perChannel(()=>new Float64Array(this.frameLength*2));
  }
  /** find_peak_magnitude and compute_frame_rms over `samples` samples of `planes`; channel -1 is every channel. */
  localGain(planes:readonly Float64Array[],samples:number,channel:number):Gain {
    const step=this.step,list=channel<0?planes:[planes[channel]!];
    let peak=DBL_EPSILON;
    for(const plane of list)for(let i=0;i<samples;i++)peak=fmax(peak,Math.abs(plane[i]!));
    let rmsGain=DBL_MAX;
    if(step.targetRms>DBL_EPSILON){
      // pow_2() is a separate function, so value*value and the sum are not contracted.
      let rms=0;for(const plane of list)for(let i=0;i<samples;i++){const value=plane[i]!;rms+=value*value;}
      rms/=samples*list.length;
      rmsGain=step.targetRms/fmax(Math.sqrt(rms),DBL_EPSILON);
    }
    const maximumGain=step.peak/peak;
    return {threshold:peak>step.threshold?1:0,maxGain:bound(step.maxGain,fmin(DBL_MAX,fmin(maximumGain,rmsGain)))};
  }
  updateGainHistory(channel:number,gain:Gain):void {
    const original=this.original[channel]!,minimum=this.minimum[channel]!,smoothed=this.smoothed[channel]!,thresholds=this.thresholds[channel]!;
    const size=this.filterSize,half=Math.trunc(size/2),alt=this.step.altBoundary;
    if(original.length===0){
      const initial=alt?gain.maxGain:fmin(1,gain.maxGain);
      this.prevAmplification[channel]=initial;
      while(original.length<half){original.push(initial);thresholds.push(gain.threshold);}
    }
    original.push(gain.maxGain);
    while(original.length>=size){
      if(minimum.length===0){
        let initial=alt?original[0]!:1,input=half;
        while(minimum.length<half){input++;initial=fmin(initial,original[input]!);minimum.push(initial);}
      }
      let lowest=DBL_MAX;for(const value of original)lowest=fmin(lowest,value);
      minimum.push(lowest);thresholds.push(gain.threshold);original.shift();
    }
    while(minimum.length>=size){
      // gaussian_filter: the reference vectorises the first size&~7 terms (separate multiplies, in-order adds) and contracts
      // tsum += tq*w and result += tq*w*q to fmadd only in the scalar remainder.
      let result=0,total=0;const count=minimum.length,vector=count>=8?count&~7:0;
      for(let i=0;i<vector;i++){const product=thresholds[i]!*this.weights[i]!;total+=product;result+=product*minimum[i]!;}
      for(let i=vector;i<count;i++){const tq=thresholds[i]!,w=this.weights[i]!;total=fma(tq,w,total);result=fma(tq*w,minimum[i]!,result);}
      if(total===0)result=1;
      smoothed.push(fmin(result,original[0]!));
      minimum.shift();thresholds.shift();
    }
  }
  /** perform_dc_correction on a writable frame; the first frame (empty history) starts from its own average. */
  dcCorrect(chunk:Chunk):void {
    const diff=1/chunk.samples,first=this.original[0]!.length===0;
    for(let c=0;c<this.channels;c++){
      const plane=chunk.planes[c]!;let average=0;
      for(let i=0;i<chunk.samples;i++)average=fma(plane[i]!,diff,average);
      const prev=first?average:this.dcCorrection[c]!;
      this.dcCorrection[c]=first?average:updateValue(average,this.dcCorrection[c]!,0.1);
      if(this.bypass[c])continue;
      const stepSize=1/chunk.samples,current=this.dcCorrection[c]!;
      for(let i=0;i<chunk.samples;i++)plane[i]=plane[i]!-fade(prev,current,i,stepSize);
    }
  }
  /** compute_frame_std_dev: the sum of squares over n-1 (zero mean assumed). */
  standardDeviation(chunk:Chunk,channel:number):number {
    const list=channel<0?chunk.planes:[chunk.planes[channel]!];let variance=0;
    for(const plane of list)for(let i=0;i<chunk.samples;i++){const value=plane[i]!;variance+=value*value;}
    variance/=list.length*chunk.samples-1;
    return fmax(Math.sqrt(variance),DBL_EPSILON);
  }
  compressChannel(chunk:Chunk,channel:number,prev:number,current:number):void {
    const plane=chunk.planes[channel]!,stepSize=1/chunk.samples;
    for(let i=0;i<chunk.samples;i++){
      const local=fade(prev,current,i,stepSize),value=plane[i]!,magnitude=bound(local,Math.abs(value));
      plane[i]=value<0||Object.is(value,-0)?-magnitude:magnitude;
    }
  }
  /** perform_compression: coupled thresholds come from the whole frame; uncoupled ones run setup_compress_thresh on the raw threshold first. */
  compress(chunk:Chunk):void {
    const first=this.original[0]!.length===0,factor=this.step.compress;
    if(this.step.coupling){
      const current=fmin(1,factor*this.standardDeviation(chunk,-1)),prev=first?current:this.compressThreshold[0]!;
      this.compressThreshold[0]=first?current:updateValue(current,this.compressThreshold[0]!,1/3);
      const prevActual=compressThreshold(prev),currentActual=compressThreshold(this.compressThreshold[0]!);
      for(let c=0;c<this.channels;c++)if(!this.bypass[c])this.compressChannel(chunk,c,prevActual,currentActual);
    }else for(let c=0;c<this.channels;c++){
      const current=compressThreshold(fmin(1,factor*this.standardDeviation(chunk,c))),prev=first?current:this.compressThreshold[c]!;
      this.compressThreshold[c]=first?current:updateValue(current,this.compressThreshold[c]!,1/3);
      const prevActual=compressThreshold(prev),currentActual=compressThreshold(this.compressThreshold[c]!);
      if(!this.bypass[c])this.compressChannel(chunk,c,prevActual,currentActual);
    }
  }
  analyze(chunk:Chunk):void {
    const step=this.step;
    if(step.correctDc)this.dcCorrect(chunk);
    if(step.compress>DBL_EPSILON)this.compress(chunk);
    let planes:readonly Float64Array[]=chunk.planes,samples=chunk.samples;
    if(this.frameLength!==this.advance){
      const offset=this.frameLength-this.advance;
      for(let c=0;c<this.channels;c++){
        const window=this.window[c]!;
        window.copyWithin(0,this.advance,this.advance+offset);
        window.set(chunk.planes[c]!.subarray(0,chunk.samples),offset);
        window.fill(0,offset+chunk.samples,offset+this.advance);
      }
      planes=this.window;samples=this.frameLength*2;
    }else for(let c=0;c<this.channels;c++)this.window[c]!.set(chunk.planes[c]!.subarray(0,Math.min(this.frameLength,chunk.samples)));
    if(step.coupling){const gain=this.localGain(planes,samples,-1);for(let c=0;c<this.channels;c++)this.updateGainHistory(c,gain);}
    else for(let c=0;c<this.channels;c++)this.updateGainHistory(c,this.localGain(planes,samples,c));
  }
  /** amplify_channel for every channel of the head of the queue. */
  amplify(chunk:Chunk):void {
    for(let c=0;c<this.channels;c++){
      const current=this.smoothed[c]!.shift()!;
      if(!this.bypass[c]){
        const plane=chunk.planes[c]!,prev=this.prevAmplification[c]!,stepSize=1/chunk.samples;
        for(let i=0;i<chunk.samples;i++)plane[i]=plane[i]!*fade(prev,current,i,stepSize);
      }
      this.prevAmplification[c]=current;
    }
  }
  /** filter_frame: emit queued frames whose smoothed gain is ready, then analyse `chunk` and queue it (dropped at EOF). */
  *filter(chunk:Chunk,eof:boolean):Generator<Chunk> {
    while((this.queue.length>=this.filterSize||eof&&this.queue.length>0)&&this.smoothed[0]!.length>0){
      const head=this.queue.shift()!;this.amplify(head);yield head;
    }
    this.analyze(chunk);
    if(!eof)this.queue.push(chunk);
  }
  /** flush + flush_buffer: complete one smoothed gain per channel, then push a synthetic sample_advance frame through filter_frame. */
  *flush(template:AudioFrameData):Generator<Chunk> {
    while(this.smoothed[0]!.length===0)for(let c=0;c<this.channels;c++)this.updateGainHistory(c,{maxGain:this.original[c]![0]!,threshold:1});
    const step=this.step,base=step.altBoundary?DBL_EPSILON:step.targetRms>DBL_EPSILON?fmin(step.peak,step.targetRms):step.peak;
    const planes=Array.from({length:this.channels},(_,c)=>{
      const plane=new Float64Array(this.advance);
      for(let i=0;i<this.advance;i++){let value=base;if(step.correctDc){value*=i%2===1?-1:1;value+=this.dcCorrection[c]!;}plane[i]=value;}
      return plane;
    });
    yield* this.filter({planes,samples:this.advance,frame:template},true);
  }
}
const planesOf=(frame:AudioFrameData):Float64Array[]=>frame.planes.map(plane=>{
  if(plane.byteOffset%8!==0)throw new AudioFilterError('dynaudnorm requires aligned dblp planes');
  return new Float64Array(plane.buffer,plane.byteOffset,frame.samples);
});
/** activate(): sample_advance frames from the (dblp) input, the fs-1 frame latency of the gain history, and the EOF flush. */
async function* normalizeAudio(step:AudioDynamicNormalizerStep,frames:AsyncIterable<AudioFrameData>,options:AudioConversionOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData> {
  const {signal}=options;let state:Normalizer|null=null,format:AudioFrameData|null=null;
  async function* converted():AsyncIterable<AudioFrameData>{
    for await(const frame of frames){
      signal?.throwIfAborted();
      const target=negotiated(frame.sampleFormat as AudioSampleFormat);
      if(target!=='dblp')throw new AudioFilterError(`dynaudnorm cannot run in ${target}`);
      yield convertAudioFrame(frame,'dblp',options);
    }
  }
  const emit=(chunk:Chunk):AudioFrameData=>{
    const bytes=new Uint8Array(chunk.samples*8*chunk.planes.length),out=chunk.planes.map((plane,c)=>{const view=bytes.subarray(c*chunk.samples*8,(c+1)*chunk.samples*8);new Float64Array(view.buffer,view.byteOffset,chunk.samples).set(plane.subarray(0,chunk.samples));return view;});
    return {...chunk.frame,samples:chunk.samples,planes:out};
  };
  let advance=0;
  const chunks=(async function*():AsyncIterable<AudioFrameData>{
    // The advance depends on the input rate, so the FIFO starts with the first frame.
    const iterator=converted()[Symbol.asyncIterator]();
    const first=await iterator.next();if(first.done)return;
    advance=dynaudnormSampleAdvance(step,rateOf(first.value.sampleRate));
    async function* all():AsyncIterable<AudioFrameData>{yield first.value;for(let next=await iterator.next();!next.done;next=await iterator.next())yield next.value;}
    yield* reframeAudio(all(),advance,false,options);
  })();
  for await(const frame of chunks){
    signal?.throwIfAborted();
    if(!state){
      format=frame;
      const bypass=bypassedChannels(step.channels,frame.channelLayout,frame.channels);
      state=new Normalizer(step,frame.channels,frame.sampleRate,bypass);
      if(state.advance!==advance)throw new AudioFilterError('dynaudnorm frame size changed');
      if(BigInt(state.frameLength)*2n*BigInt(frame.channels)*8n>BigInt(options.maxFrameBytes))throw new AudioFilterError('dynaudnorm analysis window exceeds allocation limit');
    }else if(frame.channels!==state.channels||frame.sampleRate!==format!.sampleRate||frame.channelLayout!==format!.channelLayout)throw new AudioFilterError('dynaudnorm requires a stable input format');
    const planes=planesOf(frame).map(plane=>{const copy=Float64Array.from(plane);for(const value of copy)if(!Number.isFinite(value))throw new AudioFilterError('Non-finite dynaudnorm input is not yet supported');return copy;});
    for(const chunk of state.filter({planes,samples:frame.samples,frame},false))yield emit(chunk);
  }
  if(!state)return;
  const template=format!;
  while(state.queue.length>0){signal?.throwIfAborted();for(const chunk of state.flush(template))yield emit(chunk);}
}
/** Dynamic Audio Normalizer (af_dynaudnorm.c) in pinned dblp; curve expressions, timeline enable and runtime commands are refused. */
export const dynaudnorm=defineAudioFilter<AudioDynamicNormalizerStep>({
  name:'dynaudnorm',
  examples:['dynaudnorm','dynaudnorm=f=100:g=15','dynaudnorm=framelen=200:gausssize=7:peak=0.9:maxgain=20:targetrms=0.2:coupling=0:correctdc=1:altboundary=1:compress=3:threshold=0.01:channels=FL:overlap=0.5'],
  parse:parseDynamicNormalizer,
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  // ff_inlink_consume_samples(sample_advance): full frames, then the remainder; the delayed tail is flushed, so the count is unchanged.
  count(step,samples,rate){const advance=BigInt(dynaudnormSampleAdvance(step,rateOf(rate)));return {samples,buffers:[Number(advance)],packets:{reframe:advance}};},
  packetSpan:(step,rate)=>BigInt(dynaudnormSampleAdvance(step,rateOf(rate))),
  formats:()=>['dblp'],
  constraint:()=>format=>{rateOf(format.sampleRate);bypassedChannels('all',format.channelLayout,format.channels);},
  stream:(step,frames,options,_configured,negotiated)=>normalizeAudio(step,frames,options,negotiated),
  // Up to gausssize queued frames of sample_advance samples, the 2*frame_len window and the four per-channel gain histories.
  reserve(step,{sampleRate,channels}){
    const advance=dynaudnormSampleAdvance(step,sampleRate),length=dynaudnormFrameLength(step,sampleRate);
    return {frames:1,buffers:[{samples:advance,copies:step.filterSize+1},{samples:length*2,copies:1}],stateBytes:BigInt(channels)*BigInt(4*(MAX_FILTER_SIZE+1))*8n};
  }
});
