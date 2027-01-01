// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/af_alimiter.c. See ../../NOTICE-ALIMITER.
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {filterBoolean} from '../video-ops/options.js';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import {darwinExp2} from './darwin-libm.js';
import {audioDoubleOption,audioOptionList} from './dynamics-options.js';
/** Option values as stored after init(): attack and release in seconds, asc_coeff as pow(0.5, asc_level - 0.5) * 2 * -1. */
export interface AudioLimiterStep {
  readonly name:'alimiter';readonly levelIn:number;readonly levelOut:number;readonly limit:number;readonly attack:number;readonly release:number;
  readonly asc:boolean;readonly ascLevel:number;readonly ascCoeff:number;readonly level:boolean;readonly latency:boolean;
}
const keys=['level_in','level_out','limit','attack','release','asc','asc_level','level','latency'] as const;
type Key=typeof keys[number];
const ranges:Readonly<Record<Exclude<Key,'asc'|'level'|'latency'>,readonly [number,number,number]>>={level_in:[1,.015625,64],level_out:[1,.015625,64],limit:[1,.0625,1],attack:[5,.1,80],release:[50,1,8000],asc_level:[.5,0,1]};
function invalid(message:string):never{throw new AudioFilterError(message);}
/** ff_filter_opt_parse over the alimiter AVOptions (positional in declaration order), then init(). Expressions, enable= and runtime commands are refused. */
export function parseAudioLimiter(text:string):AudioLimiterStep {
  if(text!=='alimiter'&&!text.startsWith('alimiter='))invalid(`Unsupported audio filter: ${text}`);
  const values:Record<string,number|boolean>={level_in:1,level_out:1,limit:1,attack:5,release:50,asc:false,asc_level:.5,level:true,latency:false};
  for(const {key,value}of audioOptionList('alimiter',text==='alimiter'?null:text.slice(9),keys)){
    if(key==='enable')invalid('alimiter timeline enable is not implemented');
    if(!(keys as readonly string[]).includes(key))invalid(`Unsupported alimiter option: ${key}`);
    if(key==='asc'||key==='level'||key==='latency'){
      try{values[key]=filterBoolean(value);}catch{invalid(`Invalid alimiter ${key} value: ${value}`);}
    }else{const [,min,max]=ranges[key as keyof typeof ranges];values[key]=audioDoubleOption('alimiter',key,value,min,max);}
  }
  const ascLevel=values.asc_level as number;
  return Object.freeze({name:'alimiter',levelIn:values.level_in as number,levelOut:values.level_out as number,limit:values.limit as number,
    attack:(values.attack as number)/1000.,release:(values.release as number)/1000.,asc:values.asc as boolean,ascLevel,
    // The reference build compiles pow(0.5, y) * 2 * -1 to exp2(0.5 - asc_level) * -2.
    ascCoeff:darwinExp2(0.5-ascLevel)*-2,level:values.level as boolean,latency:values.latency as boolean});
}
/** config_input: the lookahead buffer in interleaved samples (sample_rate * attack * channels, truncated and rounded down to whole frames),
 * the allocated obuffer size and the latency trim/pad in frames. */
export function audioLimiterGeometry(step:AudioLimiterStep,sampleRate:number,channels:number):{readonly bufferSize:number;readonly allocated:number;readonly latency:number} {
  if(!Number.isSafeInteger(sampleRate)||sampleRate<1||sampleRate>2147483647)invalid('alimiter requires a valid sample rate');
  if(!Number.isSafeInteger(channels)||channels<1||channels>64)invalid('alimiter requires a valid channel count');
  // obuffer_size = int arithmetic sample_rate*channels*100 (wrapping), / 1000. + channels, truncated to int.
  const allocated=Math.trunc((((sampleRate*channels)|0)*100|0)/1000.+channels);
  if(allocated<channels)invalid('alimiter lookahead buffer size is invalid');
  let bufferSize=Math.trunc(sampleRate*step.attack*channels);
  bufferSize-=bufferSize%channels;
  if(bufferSize<=0)invalid('Attack is too small.');
  return Object.freeze({bufferSize,allocated,latency:step.latency?Math.trunc(bufferSize/channels)-1:0});
}
/** The filter_frame sample loop with its lookahead state; process() limits `count` interleaved frames of `samples` in place. */
export function createAudioLimiter(step:AudioLimiterStep,sampleRate:number,channels:number) {
  const {bufferSize,allocated}=audioLimiterGeometry(step,sampleRate,channels);
  const buffer=new Float64Array(allocated),nextdelta=new Float64Array(allocated),nextpos=new Int32Array(allocated).fill(-1);
  const {release,limit,levelOut,levelIn}=step,autoRelease=step.asc,level=step.level?1/limit:1;
  let att=1.,delta=0.,pos=0,nextiter=0,nextlen=0,asc=0.,ascC=0,ascPos=-1;
  const ascChanged=0;
  const rdelta=(patt:number,useAsc:boolean)=>{
    let value=(1.0-patt)/(sampleRate*release);
    if(useAsc&&autoRelease&&ascC>0){
      const aAtt=limit/(step.ascCoeff*asc)*ascC;
      if(aAtt>patt){const candidate=Math.max((aAtt-patt)/(sampleRate*release),value/10);if(candidate<value)value=candidate;}
    }
    return value;
  };
  // FFMAX(a, b) = a > b ? a : b.
  const max=(a:number,b:number)=>a>b?a:b;
  const peakAt=(at:number)=>{if(at<0||at+channels>allocated)invalid('alimiter auto-release lookahead read outside its buffer is not reproducible');let peak=0;for(let c=0;c<channels;c++)peak=max(peak,Math.abs(buffer[at+c]!));return peak;};
  return {
    process(samples:Float64Array,count:number):void {
      let offset=0;
      for(let n=0;n<count;n++,offset+=channels){
        let peak=0;
        for(let c=0;c<channels;c++){const sample=samples[offset+c]!*levelIn;buffer[pos+c]=sample;peak=max(peak,Math.abs(sample));}
        if(autoRelease&&peak>limit){asc+=peak;ascC++;}
        if(peak>limit){
          const patt=Math.min(limit/peak,1.),r=rdelta(patt,false),candidate=(limit/peak-att)/bufferSize*channels;
          if(candidate<delta){delta=candidate;nextpos[0]=pos;nextpos[1]=-1;nextdelta[0]=r;nextlen=1;nextiter=0;}
          else{
            let found=false,i:number;
            for(i=nextiter;i<nextiter+nextlen;i++){
              const j=i%bufferSize;let ppeak=0;
              if(nextpos[j]!>=0)for(let c=0;c<channels;c++)ppeak=max(ppeak,Math.abs(buffer[nextpos[j]!+c]!));
              const pdelta=(limit/peak-limit/ppeak)/Math.trunc(((bufferSize-nextpos[j]!+pos)%bufferSize)/channels);
              if(pdelta<nextdelta[j]!){nextdelta[j]=pdelta;found=true;break;}
            }
            if(found){
              nextlen=i-nextiter+1;
              nextpos[(nextiter+nextlen)%bufferSize]=pos;nextdelta[(nextiter+nextlen)%bufferSize]=r;nextpos[(nextiter+nextlen+1)%bufferSize]=-1;
              nextlen++;
            }
          }
        }
        const at=(pos+channels)%bufferSize;
        peak=0;for(let c=0;c<channels;c++)peak=max(peak,Math.abs(buffer[at+c]!));
        if(pos===ascPos&&!ascChanged)ascPos=-1;
        if(autoRelease&&ascPos===-1&&peak>limit){asc-=peak;ascC--;}
        att+=delta;
        for(let c=0;c<channels;c++)samples[offset+c]=buffer[at+c]!*att;
        if(at===nextpos[nextiter]){
          if(autoRelease){
            delta=rdelta(att,true);
            if(nextlen>1){
              const next=nextpos[(nextiter+1)%bufferSize]!,ppeak=peakAt(next);
              const pdelta=(limit/ppeak-att)/Math.trunc(((bufferSize+next-at)%bufferSize)/channels);
              if(pdelta<delta)delta=pdelta;
            }
          }else{delta=nextdelta[nextiter]!;att=limit/peak;}
          nextlen-=1;nextpos[nextiter]=-1;nextiter=(nextiter+1)%bufferSize;
        }
        if(att>1.){att=1.;delta=0.;nextiter=0;nextlen=0;nextpos[0]=-1;}
        if(att<=0.){att=0.0000000000001;delta=(1.0-att)/(sampleRate*release);}
        if(att!==1.&&(1.-att)<0.0000000000001)att=1.;
        if(delta!==0.&&Math.abs(delta)<0.00000000000001)delta=0.;
        // av_clipd_c is FFMIN(FFMAX(a, -limit), limit): a NaN sample becomes -limit.
        for(let c=0;c<channels;c++){const value=samples[offset+c]!,low=value>-limit?value:-limit,clipped=low>limit?limit:low;samples[offset+c]=clipped*level*levelOut;}
        pos=at;
      }
    }
  };
}
const audioLimiterShortInput='alimiter latency=1 with a first input frame no longer than its lookahead produces Native timestamps that are not reproduced';
/** request_frame's EOF flush frames hold at most 1024 samples. */
export const audioLimiterFlushSamples=1024;
const NOPTS=-(1n<<63n),wrap=(value:bigint)=>BigInt.asIntN(64,value);
const ticks=(pts:AudioFrameData['pts'],rate:number):bigint=>{
  if(!pts)invalid('alimiter requires input timestamps');
  const {num,den}=pts.timeBase;if(typeof pts.value!=='bigint'||typeof num!=='bigint'||typeof den!=='bigint'||num<=0n||den<=0n)invalid('alimiter requires sample-aligned timestamps');
  const value=pts.value*num*BigInt(rate);if(value%den!==0n)invalid('alimiter requires sample-aligned timestamps');return value/den;
};
/** filter_frame and request_frame around the sample loop: in_trim drops the first latency frames, a MetaItem FIFO carries input timestamps to
 * delayed output, and EOF feeds out_pad silent frames of at most 1024 samples (pts next_in_pts) through the same path. */
async function* limitAudio(step:AudioLimiterStep,frames:AsyncIterable<AudioFrameData>,options:{readonly maxFrameBytes:number;readonly signal?:AbortSignal|undefined},negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData> {
  const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
  if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1)invalid('Invalid alimiter allocation limit');
  let format:{sampleRate:number;channels:number;channelLayout:string}|null=null,limiter:ReturnType<typeof createAudioLimiter>|null=null;
  let inTrim=0,outPad=0,nextInPts=NOPTS,nextOutPts=NOPTS;const fifo:{pts:bigint;samples:number}[]=[];
  const configure=(input:{readonly sampleRate:number;readonly channels:number;readonly channelLayout:string})=>{
    const geometry=audioLimiterGeometry(step,input.sampleRate,input.channels);
    if(geometry.allocated*20>maxFrameBytes)invalid('alimiter lookahead buffer exceeds allocation limit');
    limiter=createAudioLimiter(step,input.sampleRate,input.channels);inTrim=outPad=geometry.latency;
    format={sampleRate:input.sampleRate,channels:input.channels,channelLayout:input.channelLayout};
  };
  /** One filter_frame call on an owned interleaved dbl buffer; returns the output frame or null when in_trim swallows it. */
  const filter=(samples:Float64Array,count:number,inPts:bigint):AudioFrameData|null=>{
    const current=format!;limiter!.process(samples,count);
    fifo.push({pts:inPts,samples:count});
    let out=count,start=0;
    if(inTrim>0){const trim=Math.min(out,inTrim);out-=trim;inTrim-=trim;}
    if(out<=0)return null;
    if(out<count){start=count-out;inTrim=0;}
    const meta=fifo.shift()!;
    // The link time base is 1/sample_rate, so both av_rescale_q durations are sample counts.
    let pts=inPts;
    if(nextOutPts!==NOPTS&&pts!==nextOutPts&&nextInPts!==NOPTS&&meta.pts===nextInPts)pts=nextOutPts;else pts=meta.pts;
    nextInPts=wrap(meta.pts+BigInt(meta.samples));nextOutPts=wrap(pts+BigInt(out));
    const bytes=new Uint8Array(samples.buffer,samples.byteOffset+start*current.channels*8,out*current.channels*8);
    return {sampleRate:current.sampleRate,channels:current.channels,channelLayout:current.channelLayout,sampleFormat:'dbl',samples:out,planes:[bytes],pts:{value:pts,timeBase:{num:1n,den:BigInt(current.sampleRate)}}};
  };
  for await(const frame of frames){
    signal?.throwIfAborted();
    if(!Number.isSafeInteger(frame.samples)||frame.samples<1||!Number.isSafeInteger(frame.channels)||frame.channels<1)invalid('Invalid alimiter input frame');
    const target=negotiated(frame.sampleFormat as AudioSampleFormat);if(target!=='dbl')invalid(`alimiter cannot work in ${target}`);
    const active=format as {sampleRate:number;channels:number;channelLayout:string}|null;
    if(!active)configure(frame);
    else if(frame.sampleRate!==active.sampleRate||frame.channels!==active.channels||frame.channelLayout!==active.channelLayout)invalid('alimiter requires a stable input format');
    if(frame.samples*frame.channels*8>maxFrameBytes)invalid('alimiter frame exceeds allocation limit');
    const input=convertAudioFrame(frame,'dbl',{maxFrameBytes,...(signal?{signal}:{})}),plane=input.planes[0]!;
    const samples=new Float64Array(plane.buffer.slice(plane.byteOffset,plane.byteOffset+frame.samples*frame.channels*8));
    const output=filter(samples,frame.samples,ticks(frame.pts,frame.sampleRate));
    if(output)yield output;
  }
  if(!format){
    // A configured empty input: every flush frame is trimmed, so nothing is emitted.
    return;
  }
  if(fifo.length>0&&outPad>0)invalid(audioLimiterShortInput);
  const current=(format as {sampleRate:number;channels:number;channelLayout:string}|null)!;
  while(outPad>0){
    signal?.throwIfAborted();
    const count=Math.min(audioLimiterFlushSamples,outPad);outPad-=count;
    const output=filter(new Float64Array(count*current.channels),count,nextInPts);
    if(output)yield output;
  }
}
/** Lookahead limiter (libavfilter/af_alimiter.c) in pinned packed dbl: same sample count as its input, latency=1 trims the lookahead delay
 * and flushes it at EOF. */
export const alimiter=defineAudioFilter<AudioLimiterStep>({
  name:'alimiter',
  examples:['alimiter','alimiter=limit=0.5:attack=2:release=20','alimiter=1:1:0.25:5:50:1:0.5:1:1','alimiter=latency=1:level=0'],
  parse:parseAudioLimiter,
  // latency=1 regroups its output: the first `latency` samples are trimmed and the EOF flush appends 1024-sample frames.
  capabilities:step=>({generatesOutput:step.latency,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  count(step,samples,rate,{channels,span}){
    if(!step.latency)return {samples,buffers:[]};
    if(rate===undefined||channels===undefined)invalid('alimiter latency planning requires a known sample rate and channel count');
    const latency=BigInt(audioLimiterGeometry(step,rate,channels).latency),chunk=BigInt(audioLimiterFlushSamples);
    if(latency===0n||samples===0n)return {samples,buffers:[]};
    // A first input frame no longer than the trim is swallowed whole: its MetaItem stays queued, so the flush frames take
    // next_in_pts from a lagging meta and Native emits non-contiguous (or AV_NOPTS_VALUE-derived) timestamps that this path does not reproduce.
    // packetSections passes the input span, so the PCM path refuses before output; span-less plans still count such inputs.
    if(span!==undefined&&(span<=latency||samples<=latency))invalid(audioLimiterShortInput);
    if(samples>latency)return {samples,buffers:[Number(latency<chunk?latency:chunk)],packets:{selection:{start:latency,samples:samples-latency},trailing:{samples:latency,span:chunk}}};
    // Every input sample is trimmed and the trim continues into the flush frames.
    const skipped=(latency-samples)%chunk,first=samples<chunk-skipped?samples:chunk-skipped,rest=samples-first;
    return {samples,buffers:[Number(first>chunk?chunk:first)],packets:{selection:{start:samples,samples:0n},leading:{samples:first,span:first},...(rest>0n?{trailing:{samples:rest,span:chunk}}:{})}};
  },
  formats:()=>['dbl'],
  constraint:step=>format=>{audioLimiterGeometry(step,format.sampleRate,format.channels);},
  stream:(step,frames,options,_configured,negotiated)=>limitAudio(step,frames,options,negotiated),
  // One output frame plus buffer and nextdelta (doubles) and nextpos (int32) of obuffer_size entries each.
  reserve(step,{sampleRate,channels}){return {frames:1,buffers:[],stateBytes:BigInt(audioLimiterGeometry(step,sampleRate,channels).allocated)*20n};}
});
