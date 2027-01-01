// SPDX-License-Identifier: LGPL-2.1-or-later
// Silence removal adapted from pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavfilter/af_silenceremove.c
// (silenceremove_options, init, config_input, config_output, clear_windows, filter_frame, activate) and
// libavfilter/silenceremove_template.c (flush, queue_sample, compute_avg/median/peak/ptp/rms/dev, PEAKS, filter_start, filter_stop),
// Copyright (c) 2001 Heikki Leinonen, (c) 2001 Chris Bagwell, (c) 2003 Donnie Smith, (c) 2014 Paul B Mahol. See ../../NOTICE-SILENCEREMOVE.
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {AV_ROUND_NEAR_INF,rescaleRounding} from '@edge-ffmpeg/avutil';
import {convertAudioFrame,fma32,fma64} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {AudioSourceError,parseAudioSourceOptions} from '../audio-source/options.js';
import type {AudioSourceOption} from '../audio-source/options.js';
import {scanTrimOptions} from '../trim-options.js';
import {AudioTimestampRefusal} from './asetpts.js';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import type {AudioFilterProcessOptions} from './descriptor.js';
export type SilenceRemoveDetection='avg'|'rms'|'peak'|'median'|'ptp'|'dev';
export interface AudioSilenceRemoveStep {
  readonly name:'silenceremove';
  readonly startPeriods:number;
  /** AV_OPT_TYPE_DURATION values in microseconds. */
  readonly startDuration:bigint;readonly startSilence:bigint;
  readonly startThreshold:number;
  /** For a threshold written with a dB suffix: the doubles one ulp either side too (av_strtod's exp2 is the reference host's libm,
   * which Math.pow matches only to within an ulp). A decision that differs across them is refused. Null: exact. */
  readonly startCandidates:readonly number[]|null;
  readonly startMode:'any'|'all';
  /** After init: the magnitude of stop_periods; `restart` records a negative value. */
  readonly stopPeriods:number;readonly restart:boolean;
  readonly stopDuration:bigint;readonly stopSilence:bigint;
  readonly stopThreshold:number;
  readonly stopCandidates:readonly number[]|null;
  readonly stopMode:'any'|'all';
  readonly detection:SilenceRemoveDetection;
  readonly window:bigint;
  readonly timestamp:'write'|'copy';
}
const detections:readonly SilenceRemoveDetection[]=['avg','rms','peak','median','ptp','dev'];
const DBL_MAX=Number.MAX_VALUE,INT32_MAX=2147483647;
const mode:readonly (readonly [string,number])[]=[['any',0],['all',1]];
/** silenceremove_options in AVOption order (no aliases, so the shorthand order is the table order). */
const table:readonly AudioSourceOption[]=[
  {name:'start_periods',field:'start_periods',type:{kind:'int',min:0,max:9000,defaultValue:0}},
  {name:'start_duration',field:'start_duration',type:{kind:'duration',min:0n,max:BigInt(INT32_MAX),defaultValue:0n}},
  {name:'start_threshold',field:'start_threshold',type:{kind:'double',min:0,max:DBL_MAX,defaultValue:0}},
  {name:'start_silence',field:'start_silence',type:{kind:'duration',min:0n,max:BigInt(INT32_MAX),defaultValue:0n}},
  {name:'start_mode',field:'start_mode',type:{kind:'int',min:0,max:1,defaultValue:0,constants:mode}},
  {name:'stop_periods',field:'stop_periods',type:{kind:'int',min:-9000,max:9000,defaultValue:0}},
  {name:'stop_duration',field:'stop_duration',type:{kind:'duration',min:0n,max:BigInt(INT32_MAX),defaultValue:0n}},
  {name:'stop_threshold',field:'stop_threshold',type:{kind:'double',min:0,max:DBL_MAX,defaultValue:0}},
  {name:'stop_silence',field:'stop_silence',type:{kind:'duration',min:0n,max:BigInt(INT32_MAX),defaultValue:0n}},
  {name:'stop_mode',field:'stop_mode',type:{kind:'int',min:0,max:1,defaultValue:1,constants:mode}},
  {name:'detection',field:'detection',type:{kind:'int',min:0,max:5,defaultValue:1,constants:detections.map((name,index)=>[name,index] as const)}},
  {name:'window',field:'window',type:{kind:'duration',min:0n,max:100000000n,defaultValue:20000n}},
  {name:'timestamp',field:'timestamp',type:{kind:'int',min:0,max:1,defaultValue:0,constants:[['write',0],['copy',1]]}}
];
const nextDouble=(value:number,direction:1|-1):number=>{
  if(value===0)return direction*Number.MIN_VALUE;
  const view=new DataView(new ArrayBuffer(8));view.setFloat64(0,value);
  view.setBigUint64(0,view.getBigUint64(0)+((value>0)===(direction>0)?1n:-1n));
  return view.getFloat64(0);
};
const generic=['threads','thread_type','extra_hw_frames'];
/** ff_filter_opt_parse with silenceremove_options, then init (a negative stop_periods sets restart). */
export function parseSilenceRemove(text:string):AudioSilenceRemoveStep {
  if(text!=='silenceremove'&&!text.startsWith('silenceremove='))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  const args=text==='silenceremove'?null:text.slice(14);
  if(args!==null&&/[A-Za-z_]\w*\s*\(/.test(args))throw new AudioFilterError(`silenceremove option expressions with function calls are not implemented: ${args}`);
  // enable is accepted natively (AVFILTER_FLAG_SUPPORT_TIMELINE_INTERNAL: filter_start/filter_stop read ctx->is_disabled).
  const texts=new Map<string,string>();
  if(args&&!/['"\\]/.test(args))for(const {name,value}of scanTrimOptions(args,table.map(option=>option.name),{noName:rest=>new AudioFilterError(`No option name near '${rest}'`)})){
    if(name==='enable')throw new AudioFilterError('silenceremove timeline enable is not implemented');
    if(generic.includes(name))throw new AudioFilterError(`silenceremove generic option ${name} is not implemented`);
    texts.set(name,value);
  }
  let values;
  try{values=parseAudioSourceOptions('silenceremove',table,args,'darwin-arm64');}
  catch(error){if(error instanceof AudioSourceError)throw new AudioFilterError(error.message);throw error;}
  const candidates=(name:string,value:number)=>{const source=texts.get(name);return source!==undefined&&source.includes('dB')&&value>0&&Number.isFinite(value)?Object.freeze([nextDouble(value,-1),value,nextDouble(value,1)]):null;};
  const stopPeriods=values.stop_periods as number,startThreshold=values.start_threshold as number,stopThreshold=values.stop_threshold as number;
  return Object.freeze({
    name:'silenceremove',
    startPeriods:values.start_periods as number,startDuration:values.start_duration as bigint,startSilence:values.start_silence as bigint,
    startThreshold,startCandidates:candidates('start_threshold',startThreshold),startMode:values.start_mode===1?'all':'any',
    stopPeriods:Math.abs(stopPeriods),restart:stopPeriods<0,stopDuration:values.stop_duration as bigint,stopSilence:values.stop_silence as bigint,
    stopThreshold,stopCandidates:candidates('stop_threshold',stopThreshold),stopMode:values.stop_mode===1?'all':'any',
    detection:detections[values.detection as number]!,window:values.window as bigint,timestamp:values.timestamp===1?'copy':'write'
  });
}
/** config_input: av_rescale(x, sample_rate, AV_TIME_BASE), the window at least one sample. */
export function silenceRemoveSizes(step:AudioSilenceRemoveStep,sampleRate:number):{readonly window:number;readonly startDuration:number;readonly startSilence:number;readonly stopDuration:number;readonly stopSilence:number;readonly cacheSize:number} {
  const samples=(value:bigint)=>rescaleRounding(value,BigInt(sampleRate),1000000n,AV_ROUND_NEAR_INF);
  const window=samples(step.window)>1n?samples(step.window):1n,sizes=[window,samples(step.startDuration),samples(step.startSilence),samples(step.stopDuration),samples(step.stopSilence)];
  // start_duration etc. are read into int locals in filter_start/filter_stop; the queues hold silence+1 samples.
  if(sizes.some(size=>size>=BigInt(INT32_MAX)))throw new AudioFilterError(`silenceremove durations of 2^31 samples or more at ${sampleRate} Hz are not implemented`);
  const [w,startDuration,startSilence,stopDuration,stopSilence]=sizes.map(Number) as [number,number,number,number,number];
  const cacheSize=step.detection==='avg'||step.detection==='rms'?1:step.detection==='dev'?2:w;
  return {window:w,startDuration,startSilence,stopDuration,stopSilence,cacheSize};
}
type Floats=Float32Array|Float64Array;
/** One side (start or stop) of SilenceRemoveContext: window, cache, queue, front/back and counters. */
interface Side {
  readonly window:Floats;readonly cache:Floats;readonly queue:Floats;readonly front:Int32Array;readonly back:Int32Array;
  readonly windowSamples:number;readonly queueSamples:number;
  windowPos:number;windowSize:number;queuePos:number;queueSize:number;
}
/** SilenceRemoveContext with the flt or dbl instantiation of silenceremove_template.c. */
export class SilenceRemover {
  readonly bytes:number;
  private readonly double:boolean;private readonly round:(value:number)=>number;private readonly fma:(a:number,b:number,c:number)=>number;
  private readonly start:Side;private readonly stop:Side;
  private readonly sizes:ReturnType<typeof silenceRemoveSizes>;
  private readonly startThreshold:number;private readonly stopThreshold:number;
  private readonly startCandidates:readonly number[]|null;private readonly stopCandidates:readonly number[]|null;
  private readonly tmin:number;
  startFoundPeriods=0;stopFoundPeriods=0;
  private startSampleCount=0;private startSilenceCount=0;private stopSampleCount=0;private stopSilenceCount=0;
  private foundNonsilence=0;
  constructor(readonly step:AudioSilenceRemoveStep,readonly format:'flt'|'dbl',readonly channels:number,sampleRate:number,maxStateBytes=Infinity){
    this.double=format==='dbl';this.round=this.double?(value:number)=>value:Math.fround;this.fma=this.double?fma64:fma32;
    this.sizes=silenceRemoveSizes(step,sampleRate);
    const width=this.double?8:4,{window,cacheSize,startSilence,stopSilence}=this.sizes;
    this.bytes=width*channels*(2*window+2*cacheSize+startSilence+1+stopSilence+1)+16*channels;
    if(this.bytes>maxStateBytes)throw new AudioFilterError(`silenceremove state of ${this.bytes} bytes exceeds the ${maxStateBytes}-byte state budget`);
    const make=(length:number):Floats=>this.double?new Float64Array(length):new Float32Array(length);
    const side=(silence:number):Side=>({window:make(window*channels),cache:make(cacheSize*channels),queue:make((silence+1)*channels),front:new Int32Array(channels),back:new Int32Array(channels),windowSamples:window,queueSamples:silence+1,windowPos:0,windowSize:0,queuePos:0,queueSize:0});
    this.start=side(startSilence);this.stop=side(stopSilence);
    // const ftype start_threshold = s->start_threshold: (float) for flt.
    this.startThreshold=this.round(step.startThreshold);this.stopThreshold=this.round(step.stopThreshold);
    const narrowed=(values:readonly number[]|null,name:string)=>{
      if(!values)return null;
      if(!this.double){if(new Set(values.map(value=>Math.fround(value))).size>1)throw new AudioFilterError(`silenceremove ${name} ${values[1]} (a dB value) is within one ulp of a flt threshold boundary, where the reference exp2 result is not reproduced`);return null;}
      return values;
    };
    this.startCandidates=narrowed(step.startCandidates,'start_threshold');this.stopCandidates=narrowed(step.stopCandidates,'stop_threshold');
    this.tmin=this.double?-DBL_MAX:-3.4028234663852886e38;
  }
  /** FMAX(x, 0): fmaxnm, so a NaN operand gives the other one. */
  private static max0(value:number):number {return value>0?value:0;}
  /** The compute_* callback; `n` is the window size argument (current fill for avg/rms/dev, the full window for peak/median/ptp). */
  private compute(side:Side,ch:number,x:number,px:number,n:number):number {
    const r=this.round,c=side.cache,cacheSize=this.sizes.cacheSize,o=ch*cacheSize;
    switch(this.step.detection){
      case 'avg':{
        // fadd then fsub, fmaxnm with 0, scvtf and fdiv.
        const value=SilenceRemover.max0(r(r(Math.abs(x)+c[o]!)-Math.abs(px)));c[o]=value;
        return r(value/r(n));
      }
      case 'rms':{
        // cache += x*x; cache -= px*px contract to fmadd/fmsub in af_silenceremove.o.
        const value=SilenceRemover.max0(this.fma(-px,px,this.fma(x,x,c[o]!)));c[o]=value;
        return r(Math.sqrt(r(value/r(n))));
      }
      case 'dev':{
        const sum=r(r(x+c[o]!)-px),squares=SilenceRemover.max0(this.fma(-px,px,this.fma(x,x,c[o+1]!)));
        c[o]=sum;c[o+1]=squares;
        const size=r(n),variance=SilenceRemover.max0(r(squares-r(r(sum*sum)/size)));
        return r(Math.sqrt(r(variance/size)));
      }
      case 'peak':return this.peaks(side,ch,o,n,Math.abs(x),Math.abs(px),0,true,'peak');
      case 'median':return this.peaks(side,ch,o,n,Math.abs(x),Math.abs(px),-1,false,'median');
      case 'ptp':return this.peaks(side,ch,o,n,x,px,this.tmin,true,'ptp');
    }
  }
  /** compute_peak, compute_median and compute_ptp around the PEAKS macro (`ge`: the >= comparison; median uses >). */
  private peaks(side:Side,ch:number,o:number,n:number,sample:number,psample:number,emptyValue:number,ge:boolean,kind:'peak'|'median'|'ptp'):number {
    const ss=side.cache,op=ge?(a:number,b:number)=>a>=b:(a:number,b:number)=>a>b;
    let front=side.front[ch]!,back=side.back[ch]!,empty=front===back&&ss[o+front]===emptyValue;
    if(!empty&&psample===ss[o+front]){
      ss[o+front]=emptyValue;
      if(back!==front){front--;if(front<0)front=n-1;}
      empty=front===back;
    }
    if(!empty&&op(sample,ss[o+front]!)){
      for(;;){ss[o+front]=emptyValue;if(back===front){empty=true;break;}front--;if(front<0)front=n-1;}
    }
    while(!empty&&op(sample,ss[o+back]!)){
      ss[o+back]=emptyValue;
      if(back===front){empty=true;break;}
      back++;if(back>=n)back=0;
    }
    if(!empty){back--;if(back<0)back=n-1;}
    ss[o+back]=sample;
    let result:number;
    if(kind==='peak')result=ss[o+front]!;
    else if(kind==='median'){
      let idx=back<=front?back+Math.trunc((front-back+1)/2):back+Math.trunc((n+front-back+1)/2);
      if(idx>=n)idx-=n;
      result=ss[o+idx]!;
    }else{
      const max=ss[o+front]!,min=sample,r=this.round;
      result=r(Math.abs(min)+Math.abs(r(max-min)));
    }
    side.front[ch]=front;side.back[ch]=back;
    return result;
  }
  /** queue_sample: copies src into the queue and advances the queue and window positions. */
  private static queueSample(side:Side,src:Floats,at:number,channels:number):void {
    const pos=side.queuePos*channels;
    for(let ch=0;ch<channels;ch++)side.queue[pos+ch]=src[at+ch]!;
    side.queuePos++;if(side.queuePos>=side.queueSamples)side.queuePos=0;
    if(side.queueSize<side.queueSamples)side.queueSize++;
    if(side.windowSize<side.windowSamples)side.windowSize++;
    side.windowPos++;if(side.windowPos>=side.windowSamples)side.windowPos=0;
  }
  /** tstart > threshold (or tstop <= threshold), refusing a dB decision that depends on the last ulp of the host exp2 (dbl). */
  private static above(value:number,threshold:number,candidates:readonly number[]|null,name:string):boolean {
    const result=value>threshold;
    if(candidates&&candidates.some(candidate=>(value>candidate)!==result))throw new AudioFilterError(`silenceremove detection value ${value} lies within one ulp of the dB ${name}, where the reference exp2 result is not reproduced`);
    return result;
  }
  private detect(side:Side,channels:number,pos:number,wpos:number):number[] {
    const values:number[]=[],periodic=this.step.detection==='peak'||this.step.detection==='median'||this.step.detection==='ptp',n=periodic?side.windowSamples:side.windowSize;
    for(let ch=0;ch<channels;ch++){
      const sample=side.queue[pos+ch]!,old=side.window[wpos+ch]!;
      values.push(this.compute(side,ch,sample,old,n));
      side.window[wpos+ch]=sample;
    }
    return values;
  }
  /** fn(flush): writes `count` queued samples backwards from src_pos into out[*outCount...]. */
  private static flush(out:Floats,src:Floats,srcPos:number,channels:number,count:number,srcSamples:number,outCount:number):number {
    if(count<=0)return outCount;
    let oidx=outCount+count-1,sidx=srcPos,remaining=count;
    while(remaining-->0){
      const spos=sidx*channels,opos=oidx*channels;
      for(let ch=0;ch<channels;ch++)out[opos+ch]=src[spos+ch]!;
      oidx--;sidx--;if(sidx<0)sidx=srcSamples-1;
    }
    return outCount+count;
  }
  /** filter_start for one sample at src[at..]; returns the new output count. */
  filterStart(src:Floats,at:number,out:Floats,outCount:number):number {
    const side=this.start,channels=this.channels,wpos=side.windowPos*channels,pos=side.queuePos*channels;
    SilenceRemover.queueSample(side,src,at,channels);
    if(this.startFoundPeriods>=0){
      const values=this.detect(side,channels,pos,wpos),any=this.step.startMode==='any';
      let thres=any?0:1;
      for(const value of values){const above=SilenceRemover.above(value,this.startThreshold,this.startCandidates,'start_threshold')?1:0;thres=any?thres|above:thres&above;}
      if(this.sizes.startSilence>0){this.startSilenceCount++;if(this.startSilenceCount>this.sizes.startSilence)this.startSilenceCount=this.sizes.startSilence;}
      this.startSampleCount+=thres;
      if(this.startSampleCount>this.sizes.startDuration){
        this.startFoundPeriods++;
        if(this.startFoundPeriods>=this.step.startPeriods){
          outCount=SilenceRemover.flush(out,side.queue,side.queuePos,channels,this.startSilenceCount,side.queueSamples,outCount);
          this.startSilenceCount=0;this.startFoundPeriods=-1;
        }
        this.startSampleCount=0;
      }
    }
    if(this.startFoundPeriods<0){
      const dst=outCount*channels;
      for(let ch=0;ch<channels;ch++)out[dst+ch]=side.queue[pos+ch]!;
      outCount++;
    }
    return outCount;
  }
  /** filter_stop for one sample at src[at..]; returns the new output count. */
  filterStop(src:Floats,at:number,out:Floats,outCount:number):number {
    const side=this.stop,channels=this.channels,wpos=side.windowPos*channels,pos=side.queuePos*channels;
    SilenceRemover.queueSample(side,src,at,channels);
    const values=this.detect(side,channels,pos,wpos),any=this.step.stopMode==='any';
    let thres=any?0:1;
    for(const value of values){const below=SilenceRemover.above(value,this.stopThreshold,this.stopCandidates,'stop_threshold')?0:1;thres=any?thres|below:thres&below;}
    this.foundNonsilence=Math.max(this.foundNonsilence,thres?0:1);
    if(this.step.restart&&!thres)this.stopFoundPeriods=0;
    if(this.stopFoundPeriods>=0){
      if(this.foundNonsilence){this.stopSampleCount+=thres;this.stopSampleCount*=thres;}
    }else if(this.stopSilenceCount>0){
      const dst=outCount*channels;
      for(let ch=0;ch<channels;ch++)out[dst+ch]=side.queue[pos+ch]!;
      this.stopSilenceCount--;outCount++;
    }
    if(this.stopSampleCount>this.sizes.stopDuration){
      this.stopFoundPeriods++;
      if(this.stopFoundPeriods>=this.step.stopPeriods){this.stopFoundPeriods=-1;this.stopSilenceCount=this.sizes.stopSilence;}
      this.stopSampleCount=0;
    }
    if(this.stopFoundPeriods>=0){
      const dst=outCount*channels;
      for(let ch=0;ch<channels;ch++)out[dst+ch]=side.queue[pos+ch]!;
      outCount++;
    }
    return outCount;
  }
  /** The sample loops of filter_frame over one interleaved frame; returns the output samples (possibly none). */
  filterSamples(src:Floats,samples:number,signal?:AbortSignal):Floats {
    const channels=this.channels,{startPeriods,stopPeriods}=this.step;
    const out:Floats=this.double?new Float64Array((samples+this.sizes.startSilence+this.sizes.stopSilence)*channels):new Float32Array((samples+this.sizes.startSilence+this.sizes.stopSilence)*channels);
    let outCount=0;
    if(startPeriods>0&&stopPeriods>0){
      let input=src,count=samples;
      if(this.startFoundPeriods>=0){
        for(let n=0;n<count;n++){if((n&4095)===0)signal?.throwIfAborted();outCount=this.filterStart(input,n*channels,out,outCount);}
        count=outCount;outCount=0;input=out;
      }
      // filter_stop reads and writes dst in place: it copies each sample into its queue before writing at an index no later than it.
      for(let n=0;n<count;n++){if((n&4095)===0)signal?.throwIfAborted();outCount=this.filterStop(input,n*channels,out,outCount);}
    }else if(startPeriods>0){
      for(let n=0;n<samples;n++){if((n&4095)===0)signal?.throwIfAborted();outCount=this.filterStart(src,n*channels,out,outCount);}
    }else if(stopPeriods>0){
      for(let n=0;n<samples;n++){if((n&4095)===0)signal?.throwIfAborted();outCount=this.filterStop(src,n*channels,out,outCount);}
    }
    return out.subarray(0,outCount*channels);
  }
}
const floats=(frame:AudioFrameData,double:boolean):Floats=>{
  const plane=frame.planes[0]!,width=double?8:4,length=frame.samples*frame.channels;
  if(plane.byteLength<length*width)throw new AudioFilterError('Invalid silenceremove frame');
  const copy=plane.slice(0,length*width);
  return double?new Float64Array(copy.buffer,0,length):new Float32Array(copy.buffer,0,length);
};
/** activate and filter_frame on the 1/sample_rate link. EOF flushes nothing: queued samples are dropped, as in Native. */
async function* removeSilence(step:AudioSilenceRemoveStep,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData> {
  const signal=options.signal;let remover:SilenceRemover|null=null,nextPts:bigint|null=null,template:AudioFrameData|null=null;
  for await(const input of frames){
    signal?.throwIfAborted();
    const format=negotiated(input.sampleFormat as AudioSampleFormat);
    if(format!=='flt'&&format!=='dbl')throw new AudioFilterError(`silenceremove cannot work in ${format}`);
    const frame=input.sampleFormat===format?input:convertAudioFrame(input,format,{maxFrameBytes:options.maxFrameBytes??Number.MAX_SAFE_INTEGER,...(signal?{signal}:{})});
    if(!Number.isSafeInteger(frame.samples)||frame.samples<1)throw new AudioFilterError('Invalid silenceremove frame');
    if(!frame.pts)throw new AudioTimestampRefusal('silenceremove of frames without timestamps is not implemented');
    if(frame.pts.timeBase.num!==1n||frame.pts.timeBase.den!==BigInt(frame.sampleRate))throw new AudioTimestampRefusal('silenceremove on a time base other than 1/sample_rate is not implemented');
    if(!remover){remover=new SilenceRemover(step,format,frame.channels,frame.sampleRate,options.maxStateBytes);template=frame;}
    else if(frame.sampleRate!==template!.sampleRate||frame.channels!==template!.channels||format!==remover.format)throw new AudioFilterError('Changing silenceremove input format');
    const timeBase=frame.pts.timeBase,data=floats(frame,remover.format==='dbl');
    for(let i=0;i<data.length;i++)if(!Number.isFinite(data[i]!))throw new AudioFilterError('Non-finite silenceremove input is not implemented');
    if(step.startPeriods===1&&step.stopPeriods===0&&remover.startFoundPeriods<0){
      // activate's shortcut once the start is found: the frame passes whole, restamped under timestamp=write.
      const pts=step.timestamp==='write'?nextPts!:frame.pts.value;nextPts!+=BigInt(frame.samples);
      yield {...frame,pts:{value:pts,timeBase}};continue;
    }
    if(step.startPeriods===0&&step.stopPeriods===0){yield frame;continue;}
    nextPts??=frame.pts.value;
    const pts=step.timestamp==='write'?nextPts:frame.pts.value,out=remover.filterSamples(data,frame.samples,signal),count=out.length/frame.channels;
    if(count<=0)continue;
    if(options.maxFrameBytes!==undefined&&out.byteLength>options.maxFrameBytes)throw new AudioFilterError(`silenceremove output frame of ${count} samples exceeds the frame allocation limit`);
    nextPts+=BigInt(count);
    yield {sampleRate:frame.sampleRate,channels:frame.channels,channelLayout:frame.channelLayout,sampleFormat:format,samples:count,planes:[new Uint8Array(out.buffer,out.byteOffset,out.byteLength)],pts:{value:pts,timeBase}};
  }
}
/** FILTER_SAMPLEFMTS(AV_SAMPLE_FMT_FLT, AV_SAMPLE_FMT_DBL). */
export const silenceremoveFormats:readonly AudioSampleFormat[]=['flt','dbl'];
export const silenceremove=defineAudioFilter<AudioSilenceRemoveStep>({
  name:'silenceremove',
  examples:['silenceremove','silenceremove=start_periods=1:start_threshold=-50dB:stop_periods=-1:stop_threshold=-50dB','silenceremove=1:0.1:0.02:detection=peak','silenceremove=stop_periods=1:stop_duration=0.2:stop_threshold=0.01:timestamp=copy'],
  clock:true,
  retime:true,
  contentTiming:true,
  parse:parseSilenceRemove,
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false,flacInput:true}),
  formats:()=>silenceremoveFormats,
  // An upper bound: every input sample is output at most once, plus each start flush of at most start_silence queued samples.
  count:(step,samples,rate)=>({samples:samples+(rate===undefined?0n:BigInt(silenceRemoveSizes(step,rate).startSilence)),buffers:[]}),
  constraint:step=>format=>{silenceRemoveSizes(step,format.sampleRate);},
  stream:(step,frames,options,_configured,negotiated)=>removeSilence(step,frames,options,negotiated),
  // Windows, caches and queues of both sides at the working width, plus one output frame in flight.
  reserve(step,{sampleRate,channels,sampleFormat,workingFormat}){
    const width=(workingFormat??sampleFormat)==='flt'?4:8,{window,cacheSize,startSilence,stopSilence}=silenceRemoveSizes(step,sampleRate);
    return {frames:2,buffers:[],stateBytes:BigInt(width*channels*(2*window+2*cacheSize+startSilence+stopSilence+2)+16*channels)};
  }
});
