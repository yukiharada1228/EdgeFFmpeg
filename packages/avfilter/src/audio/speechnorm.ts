/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavfilter/af_speechnorm.c
 * (Copyright (c) 2020 Paul B Mahol), its options, get_pi_samples, available_samples, consume_pi, next_gain, next_pi,
 * min_gain, the ANALYZE_CHANNEL, FILTER_CHANNELS and FILTER_LINK_CHANNELS templates, filter_frame, activate and
 * config_input. See packages/avfilter/NOTICE-SPEECHNORM.
 */
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioConversionOptions,AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import {fma,fmaf} from './normalizer-math.js';
import {bypassedChannels,parseNormalizerChannels,parseNormalizerOptions} from './normalizer-options.js';
import type {NormalizerChannels,NormalizerOption} from './normalizer-options.js';
export interface AudioSpeechNormalizerStep {
  readonly name:'speechnorm';
  readonly peak:number;readonly expansion:number;readonly compression:number;readonly threshold:number;
  readonly raise:number;readonly fall:number;readonly channels:NormalizerChannels;readonly invert:boolean;readonly link:boolean;readonly rms:number;
}
const DBL_EPSILON=2.220446049250313e-16,DBL_MIN=2.2250738585072014e-308,MIN_PEAK=1/32768,MAX_ITEMS=882000;
/** speechnorm_options in table order; each field's first name holds its shorthand position. */
const table:readonly NormalizerOption[]=[
  {field:'peak',names:['peak','p'],kind:'double',min:0,max:1},
  {field:'expansion',names:['expansion','e'],kind:'double',min:1,max:50},
  {field:'compression',names:['compression','c'],kind:'double',min:1,max:50},
  {field:'threshold',names:['threshold','t'],kind:'double',min:0,max:1},
  {field:'raise',names:['raise','r'],kind:'double',min:0,max:1},
  {field:'fall',names:['fall','f'],kind:'double',min:0,max:1},
  {field:'channels',names:['channels','h'],kind:'string',min:0,max:0},
  {field:'invert',names:['invert','i'],kind:'bool',min:0,max:1},
  {field:'link',names:['link','l'],kind:'bool',min:0,max:1},
  {field:'rms',names:['rms','m'],kind:'double',min:0,max:1}
];
export function parseSpeechNormalizer(text:string):AudioSpeechNormalizerStep {
  const values=parseNormalizerOptions('speechnorm',text,table);
  const number=(field:string,fallback:number)=>(values[field] as number|undefined)??fallback;
  return Object.freeze({
    name:'speechnorm',peak:number('peak',0.95),expansion:number('expansion',2),compression:number('compression',2),threshold:number('threshold',0),
    raise:number('raise',0.001),fall:number('fall',0.001),channels:parseNormalizerChannels('speechnorm',(values.channels as string|undefined)??'all'),
    invert:number('invert',0)===1,link:number('link',0)===1,rms:number('rms',0)
  });
}
/** FFMIN/FFMAX macros: `a > b ? b : a` and `a > b ? a : b` (a NaN comparison picks the first or second operand as written). */
const ffmin=(a:number,b:number):number=>a>b?b:a,ffmax=(a:number,b:number):number=>a>b?a:b;
interface PeriodItem {size:number;type:number;maxPeak:number;rmsSum:number}
const ZERO_ITEM:Readonly<PeriodItem>=Object.freeze({size:0,type:0,maxPeak:0,rmsSum:0});
/** ChannelContext: the PeriodItem ring as an array indexed from its creation (MAX_ITEMS never wraps within one buffered run). */
interface ChannelState {readonly first:PeriodItem;state:number;bypass:boolean;items:PeriodItem[];base:number;gainState:number;piMaxPeak:number;piRmsSum:number;piStart:number;piEnd:number;piSize:number}
class SpeechNormalizer {
  readonly cc:ChannelState[];prevGain=1;eof=false;readonly maxPeriod:number;readonly float:boolean;
  constructor(readonly step:AudioSpeechNormalizerStep,readonly channels:number,sampleRate:number,format:'fltp'|'dblp',readonly bypass:readonly boolean[]){
    this.maxPeriod=Math.trunc(sampleRate/10);this.float=format==='fltp';
    this.cc=Array.from({length:channels},()=>{const first={size:0,type:0,maxPeak:0,rmsSum:0};return {first,state:-1,bypass:false,items:[first],base:0,gainState:step.expansion,piMaxPeak:0,piRmsSum:0,piStart:0,piEnd:0,piSize:0};});
  }
  /** pi[index]; past pi_end (pi_start after EOF consumed the open period) the C ring still holds its calloc'd zero item. */
  item(cc:ChannelState,index:number):PeriodItem {return cc.items[index-cc.base]??ZERO_ITEM;}
  /** Drops items before pi_start; their values are never read again. */
  trim(cc:ChannelState):void {const drop=cc.piStart-cc.base-1;if(drop>1024){cc.items.splice(0,drop);cc.base+=drop;}}
  piSamples(cc:ChannelState):number {
    let start=cc.piStart;
    if(this.item(cc,start).type===0)return cc.piSize;
    let sum=cc.piSize;
    while(start!==cc.piEnd){start++;const item=this.item(cc,start);if(item.type===0)break;sum+=item.size;}
    return sum;
  }
  available():number {
    let minimum=this.piSamples(this.cc[0]!);
    for(let ch=1;ch<this.channels&&minimum>0;ch++)minimum=Math.min(minimum,this.piSamples(this.cc[ch]!));
    return minimum;
  }
  nextGain(maxPeak:number,bypass:boolean,state:number,rmsSum:number,size:number):number {
    const s=this.step,compression=1/s.compression,type=s.invert?maxPeak<=s.threshold:maxPeak>=s.threshold;
    let expansion=ffmin(s.expansion,s.peak/maxPeak);
    if(s.rms>DBL_EPSILON)expansion=ffmin(expansion,s.rms/Math.sqrt(rmsSum/size));
    if(bypass)return 1;
    if(type)return ffmin(expansion,state+s.raise);
    return ffmin(expansion,ffmax(compression,state-s.fall));
  }
  nextPi(cc:ChannelState,bypass:boolean):void {
    if(cc.piSize!==0)return;
    const item=this.item(cc,cc.piStart);
    if(!(item.type>0||this.eof))throw new AudioFilterError('speechnorm period queue underflow');
    cc.piSize=item.size;cc.piRmsSum=item.rmsSum;cc.piMaxPeak=item.maxPeak;cc.piStart++;
    cc.gainState=this.nextGain(cc.piMaxPeak,bypass,cc.gainState,cc.piRmsSum,cc.piSize);
    this.trim(cc);
  }
  minGain(cc:ChannelState,maxSize:number):number {
    let minimum=this.step.expansion,gainState=cc.gainState,size=cc.piSize,index=cc.piStart;
    minimum=ffmin(minimum,gainState);
    while(size<=maxSize){
      if(index===cc.piEnd)break;
      if(index>cc.piEnd){
        // At EOF pi_start passes pi_end once the open period is consumed, and the C loop reads on through the ring: calloc'd zero
        // items up to MAX_ITEMS-1 (size 0, so the walk continues), then wraps to item 0. The zero items drive gain_state to a fixed point.
        for(let zero=index;zero<MAX_ITEMS;zero++){
          const next=this.nextGain(0,false,gainState,0,0);
          minimum=ffmin(minimum,next);
          if(Object.is(next,gainState))break;
          gainState=next;
        }
        index=0;
        if(index===cc.piEnd)break;
        const item=cc.first;
        gainState=this.nextGain(item.maxPeak,false,gainState,item.rmsSum,item.size);
        minimum=ffmin(minimum,gainState);size+=item.size;index++;
        if(size>maxSize)break;
        throw new AudioFilterError('speechnorm period ring walk beyond its first item is not implemented');
      }
      const item=this.item(cc,index);
      gainState=this.nextGain(item.maxPeak,false,gainState,item.rmsSum,item.size);
      minimum=ffmin(minimum,gainState);size+=item.size;index++;
    }
    return minimum;
  }
  /** ANALYZE_CHANNEL: sign-change periods, closed at a sign change with a peak of at least MIN_PEAK or once longer than max_period.
   * In fltp the running peak and sum of squares are float (sum contracted to fmaf); in dblp they are double (fma). */
  analyze(cc:ChannelState,src:Float32Array|Float64Array,count:number):void {
    const float=this.float,zero=0,minPeak=MIN_PEAK,maxPeriod=this.maxPeriod;
    const round=float?Math.fround:(value:number)=>value,square=float?fmaf:fma;
    let end=cc.piEnd,n=0;
    if(cc.state<0)cc.state=src[0]!>=zero?1:0;
    while(n<count){
      let current=this.item(cc,end);
      if(cc.state!==(src[n]!>=zero?1:0)||current.size>maxPeriod){
        const maxPeak=round(current.maxPeak),rmsSum=round(current.rmsSum),state=cc.state;
        cc.state=src[n]!>=zero?1:0;
        if(maxPeak>=minPeak||current.size>maxPeriod){
          current.type=1;end++;
          const next:PeriodItem=cc.state!==state?{size:0,type:0,maxPeak:DBL_MIN,rmsSum:0}:{size:0,type:0,maxPeak,rmsSum};
          cc.items.push(next);current=next;
          // The C ring holds MAX_ITEMS periods; the EOF walk of the linked mode would read items of an earlier lap after a wrap.
          if(this.step.link&&end>=MAX_ITEMS-1)throw new AudioFilterError(`speechnorm link mode beyond ${MAX_ITEMS-1} periods per channel is not implemented`);
        }
      }
      let peak=round(current.maxPeak),sum=round(current.rmsSum),size=current.size;
      if(cc.state){
        while(src[n]!>=zero){const value=src[n]!;peak=ffmax(peak,value);sum=square(value,value,sum);size++;n++;if(n>=count)break;}
      }else{
        while(src[n]!<zero){const value=src[n]!;peak=ffmax(peak,-value);sum=square(value,value,sum);size++;n++;if(n>=count)break;}
      }
      current.maxPeak=peak;current.rmsSum=sum;current.size=size;
    }
    cc.piEnd=end;
  }
  /** FILTER_CHANNELS: each channel follows its own period gains. */
  filterChannels(src:readonly (Float32Array|Float64Array)[],dst:readonly (Float32Array|Float64Array)[],count:number):void {
    const round=this.float?Math.fround:(value:number)=>value;
    for(let ch=0;ch<this.channels;ch++){
      const cc=this.cc[ch]!,bypass=this.bypass[ch]!,input=src[ch]!,output=dst[ch]!;let n=0;
      while(n<count){
        this.nextPi(cc,bypass);
        const size=Math.min(count-n,cc.piSize),gain=round(cc.gainState);
        cc.piSize-=size;
        for(let i=n;i<n+size;i++)output[i]=input[i]!*gain;
        n+=size;
      }
    }
  }
  /** FILTER_LINK_CHANNELS: the smallest gain of the unbypassed channels, interpolated from the previous gain over each common run. */
  filterLinkChannels(src:readonly (Float32Array|Float64Array)[],dst:readonly (Float32Array|Float64Array)[],count:number):void {
    const float=this.float,round=float?Math.fround:(value:number)=>value;let n=0;
    while(n<count){
      let minSize=count-n,gain=round(this.step.expansion);
      for(let ch=0;ch<this.channels;ch++){const cc=this.cc[ch]!;cc.bypass=this.bypass[ch]!;this.nextPi(cc,cc.bypass);minSize=Math.min(minSize,cc.piSize);}
      for(let ch=0;ch<this.channels;ch++){const cc=this.cc[ch]!;if(cc.bypass)continue;gain=round(ffmin(gain,this.minGain(cc,minSize)));}
      for(let ch=0;ch<this.channels;ch++){
        const cc=this.cc[ch]!;cc.piSize-=minSize;
        if(cc.bypass)continue;
        const input=src[ch]!,output=dst[ch]!;
        if(float){
          const low=Math.fround(this.prevGain),span=Math.fround(gain-low),length=Math.fround(minSize);
          for(let i=n;i<n+minSize;i++){const g=fmaf(span,Math.fround(Math.fround(i-n)/length),low);output[i]=input[i]!*g;}
        }else{
          const low=this.prevGain,span=gain-low;
          for(let i=n;i<n+minSize;i++){const g=fma(span,(i-n)/minSize,low);output[i]=input[i]!*g;}
        }
      }
      this.prevGain=gain;n+=minSize;
    }
  }
  filter(src:readonly (Float32Array|Float64Array)[],dst:readonly (Float32Array|Float64Array)[],count:number):void {
    if(this.step.link)this.filterLinkChannels(src,dst,count);else this.filterChannels(src,dst,count);
  }
}
interface Pending {readonly frame:AudioFrameData;readonly planes:(Float32Array|Float64Array)[]}
const planesOf=(frame:AudioFrameData,float:boolean):(Float32Array|Float64Array)[]=>frame.planes.map(plane=>{
  const width=float?4:8;if(plane.byteOffset%width!==0)throw new AudioFilterError('speechnorm requires aligned planar samples');
  return float?new Float32Array(plane.buffer,plane.byteOffset,frame.samples):new Float64Array(plane.buffer,plane.byteOffset,frame.samples);
});
/** activate()/filter_frame() under the Native push scheduling: each input frame is analysed when it arrives, then every queued frame whose
 * periods are complete (available_samples, or EOF) is filtered in place and emitted, one output frame per input frame. */
async function* normalizeSpeech(step:AudioSpeechNormalizerStep,frames:AsyncIterable<AudioFrameData>,options:AudioConversionOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData> {
  const {signal}=options;let state:SpeechNormalizer|null=null,first:AudioFrameData|null=null;const queue:Pending[]=[];
  function* drain():Generator<AudioFrameData> {
    while(queue.length>0){
      const head=queue[0]!;
      if(state!.available()<head.frame.samples&&!state!.eof)break;
      queue.shift();state!.filter(head.planes,head.planes,head.frame.samples);
      yield head.frame;
    }
  }
  for await(const input of frames){
    signal?.throwIfAborted();
    const target=negotiated(input.sampleFormat as AudioSampleFormat);
    if(target!=='fltp'&&target!=='dblp')throw new AudioFilterError(`speechnorm cannot run in ${target}`);
    // A converted frame is owned by this step, so the in-place filtering never touches the caller's buffers.
    let frame=convertAudioFrame(input,target,options);
    if(frame===input)frame={...input,planes:input.planes.map(plane=>plane.slice())};
    if(!state){
      first=frame;
      if(!Number.isSafeInteger(frame.sampleRate)||frame.sampleRate<1)throw new AudioFilterError('speechnorm requires a valid sample rate');
      state=new SpeechNormalizer(step,frame.channels,frame.sampleRate,target,bypassedChannels(step.channels,frame.channelLayout,frame.channels));
    }else if(frame.channels!==first!.channels||frame.sampleRate!==first!.sampleRate||frame.channelLayout!==first!.channelLayout||frame.sampleFormat!==first!.sampleFormat)throw new AudioFilterError('speechnorm requires a stable input format');
    if(frame.samples<1)continue;
    const planes=planesOf(frame,target==='fltp');
    for(const plane of planes)for(let i=0;i<frame.samples;i++)if(!Number.isFinite(plane[i]!))throw new AudioFilterError('Non-finite speechnorm input is not yet supported');
    queue.push({frame,planes});
    for(let ch=0;ch<state.channels;ch++)state.analyze(state.cc[ch]!,planes[ch]!,frame.samples);
    yield* drain();
  }
  if(!state)return;
  state.eof=true;
  yield* drain();
}
/** Speech Normalizer (af_speechnorm.c) in fltp or dblp; timeline enable and runtime commands are refused. */
export const speechnorm=defineAudioFilter<AudioSpeechNormalizerStep>({
  name:'speechnorm',
  examples:['speechnorm','speechnorm=e=6.25:r=0.00001:l=1','speechnorm=peak=0.9:expansion=3:compression=4:threshold=0.1:raise=0.01:fall=0.02:channels=FL+FR:invert=1:link=1:rms=0.2'],
  parse:parseSpeechNormalizer,
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  nativeFrames:true,
  formats:()=>['fltp','dblp'],
  constraint:()=>format=>{bypassedChannels('all',format.channelLayout,format.channels);},
  stream:(step,frames,options,_configured,negotiated)=>normalizeSpeech(step,frames,options,negotiated),
  // Frames wait until their periods close: a period ends at a loud sign change or at the first frame start past max_period (rate/10) samples,
  // so the queue holds about max_period samples plus the frame being analysed and the one being emitted.
  reserve:(_step,{sampleRate})=>({frames:3,buffers:[{samples:Math.trunc(sampleRate/10)+1,copies:2}],stateBytes:0n})
});
