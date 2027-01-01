// SPDX-License-Identifier: LGPL-2.1-or-later
// EBU R128 loudness normalization adapted from pinned FFmpeg libavfilter/af_loudnorm.c (loudnorm_options, frame_size,
// init_gaussian_filter, gaussian_filter, detect_peak, true_peak_limiter, filter_frame, flush_frame, activate, query_formats,
// config_input, init, uninit), Copyright (c) 2016 Kyle Swanson, with the BS.1770 state of libavfilter/ebur128.c (libebur128.ts).
// Dynamic mode runs at 192 kHz: Native negotiates an automatic aresample in front of the filter, reproduced here with aresample.ts.
// See ../../NOTICE-LOUDNORM.
// Arithmetic follows af_loudnorm.o of the pinned darwin-arm64 reference: its fused multiply-adds are fused here (fma), the Gaussian
// weights are the values the compiler folded, and pow(10, x) is __exp10 (darwin-libm.ts).
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {formatFixed} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {AudioSourceError,parseAudioSourceOptions} from '../audio-source/options.js';
import type {AudioSourceOption} from '../audio-source/options.js';
import type {AudioPadFormat} from '../pad-checkpoint.js';
import {aresampleReservation,parseAudioResample,resampleAudio,resampledAudioSamples} from './aresample.js';
import {darwinExp10,darwinLog10,fma} from './darwin-libm.js';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import type {AudioFilterProcessOptions} from './descriptor.js';
import {EBUR128_DUAL_MONO,EBUR128_MODE_I,EBUR128_MODE_LRA,EBUR128_MODE_S,EBUR128_MODE_SAMPLE_PEAK,Ebur128State} from './libebur128.js';

export type LoudnormPrintFormat='none'|'json'|'summary';
export interface AudioLoudnormStep {
  readonly name:'loudnorm';
  readonly targetI:number;readonly targetLra:number;readonly targetTp:number;
  readonly measuredI:number;readonly measuredLra:number;readonly measuredTp:number;readonly measuredThresh:number;
  /** init()'s offset in dB: the option, or target_i - measured_i when init() chose linear mode. */
  readonly offset:number;
  /** init() chose LINEAR_MODE from the measured_* values; otherwise FIRST_FRAME (dynamic mode at 192 kHz). */
  readonly linear:boolean;
  readonly dualMono:boolean;
  readonly printFormat:LoudnormPrintFormat;
}
const MODE=EBUR128_MODE_I|EBUR128_MODE_S|EBUR128_MODE_LRA|EBUR128_MODE_SAMPLE_PEAK;
/** loudnorm_options in AVOption order: the upper/lower-case aliases share a field, so the shorthand order is I, LRA, TP, measured_I, ... */
const table:readonly AudioSourceOption[]=[
  {name:'I',field:'targetI',type:{kind:'double',min:-70,max:-5,defaultValue:-24}},
  {name:'i',field:'targetI',type:{kind:'double',min:-70,max:-5,defaultValue:-24}},
  {name:'LRA',field:'targetLra',type:{kind:'double',min:1,max:50,defaultValue:7}},
  {name:'lra',field:'targetLra',type:{kind:'double',min:1,max:50,defaultValue:7}},
  {name:'TP',field:'targetTp',type:{kind:'double',min:-9,max:0,defaultValue:-2}},
  {name:'tp',field:'targetTp',type:{kind:'double',min:-9,max:0,defaultValue:-2}},
  {name:'measured_I',field:'measuredI',type:{kind:'double',min:-99,max:0,defaultValue:0}},
  {name:'measured_i',field:'measuredI',type:{kind:'double',min:-99,max:0,defaultValue:0}},
  {name:'measured_LRA',field:'measuredLra',type:{kind:'double',min:0,max:99,defaultValue:0}},
  {name:'measured_lra',field:'measuredLra',type:{kind:'double',min:0,max:99,defaultValue:0}},
  {name:'measured_TP',field:'measuredTp',type:{kind:'double',min:-99,max:99,defaultValue:99}},
  {name:'measured_tp',field:'measuredTp',type:{kind:'double',min:-99,max:99,defaultValue:99}},
  {name:'measured_thresh',field:'measuredThresh',type:{kind:'double',min:-99,max:0,defaultValue:-70}},
  {name:'offset',field:'offset',type:{kind:'double',min:-99,max:99,defaultValue:0}},
  {name:'linear',field:'linear',type:{kind:'bool',defaultValue:1}},
  {name:'dual_mono',field:'dualMono',type:{kind:'bool',defaultValue:0}},
  {name:'print_format',field:'printFormat',type:{kind:'int',min:0,max:2,defaultValue:0,constants:[['none',0],['json',1],['summary',2]]}},
  {name:'stats_file',field:'statsFile',type:{kind:'string',defaultValue:''}}
];
/** ff_filter_opt_parse with loudnorm_options, then init(). stats_file (a host file or stdout) is refused. */
export function parseLoudnorm(text:string):AudioLoudnormStep {
  if(text!=='loudnorm'&&!text.startsWith('loudnorm='))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  const args=text==='loudnorm'?null:text.slice(9);
  if(args!==null&&/[A-Za-z_]\w*\s*\(/.test(args))throw new AudioFilterError(`loudnorm option expressions with function calls are not implemented: ${args}`);
  let values;
  try{values=parseAudioSourceOptions('loudnorm',table,args,'darwin-arm64');}
  catch(error){if(error instanceof AudioSourceError)throw new AudioFilterError(error.message);throw error;}
  const printFormat=(['none','json','summary'] as const)[values.printFormat as number]!;
  const statsFile=args!==null&&/(^|:)stats_file=/.test(args);
  if(statsFile&&printFormat==='none')throw new AudioFilterError('stats_file requested but print_format not specified (Native fails with EINVAL)');
  if(statsFile)throw new AudioFilterError('loudnorm stats_file (writing the statistics to a host file or stdout) is not implemented');
  const targetI=values.targetI as number,targetTp=values.targetTp as number,targetLra=values.targetLra as number;
  const measuredI=values.measuredI as number,measuredLra=values.measuredLra as number,measuredTp=values.measuredTp as number,measuredThresh=values.measuredThresh as number;
  let offset=values.offset as number,linear=false;
  if(values.linear===1){
    const gain=targetI-measuredI,gainTp=measuredTp+gain;
    if(measuredTp!==99&&measuredThresh!==-70&&measuredLra!==0&&measuredI!==0&&gainTp<=targetTp&&measuredLra<=targetLra){linear=true;offset=gain;}
  }
  return Object.freeze({name:'loudnorm',targetI,targetLra,targetTp,measuredI,measuredLra,measuredTp,measuredThresh,offset,linear,dualMono:values.dualMono===1,printFormat});
}
/** frame_size: round(rate * ms/1000) made even, with the quotient the compiler folded. */
export function loudnormFrameSize(sampleRate:number,ms:3000|210|100|10):number {
  const scale={3000:3,210:0.21,100:0.1,10:0.01}[ms],size=Math.sign(sampleRate*scale)*Math.round(Math.abs(sampleRate*scale));
  return size+size%2;
}
const view=new DataView(new ArrayBuffer(8));
const fromHex=(hex:string)=>{view.setBigUint64(0,BigInt(`0x${hex}`));return view.getFloat64(0);};
/** init_gaussian_filter's 21 weights (sigma 3.5, normalised) as af_loudnorm.o stores them: the compiler folded the whole computation. */
const WEIGHTS=['3f5f9b153fc15b39','3f7128d9d79a663e','3f812c0f7eac007e','3f8facd4b62e23b8','3f9aec655ccf5b59','3fa51733bb1fca28','3fae73e6b99f23ac',
  '3fb4430cea9d97e8','3fb8d963c175abeb','3fbc1608953dc51c','3fbd4193680f71f3','3fbc1608953dc51c','3fb8d963c175abeb','3fb4430cea9d97e8',
  '3fae73e6b99f23ac','3fa51733bb1fca28','3f9aec655ccf5b59','3f8facd4b62e23b8','3f812c0f7eac007e','3f7128d9d79a663e','3f5f9b153fc15b39'].map(fromHex);
const FIRST_FRAME=0,INNER_FRAME=1,FINAL_FRAME=2,LINEAR_MODE=3;
const OUT=0,ATTACK=1,SUSTAIN=2,RELEASE=3;
/** The LoudNormContext after config_input, driving filter_frame/flush_frame on packed dbl samples. */
export class LoudnormProcessor {
  readonly channels:number;readonly sampleRate:number;
  private readonly rIn:Ebur128State;private readonly rOut:Ebur128State;
  private readonly buf:Float64Array;private readonly bufSize:number;private bufIndex=0;private prevBufIndex=0;
  private readonly delta=new Float64Array(30);private prevDelta=0;private index=1;
  private readonly gainReduction=new Float64Array(2);private readonly limiterBuf:Float64Array;private readonly prevSmp:Float64Array;
  private limiterBufIndex=0;private readonly limiterBufSize:number;private limiterState=OUT;private peakIndex=0;private envIndex=0;private envCnt=0;
  private attackLength:number;private readonly releaseLength:number;
  private readonly pts:(bigint|null)[]=Array<bigint|null>(30).fill(0n);private frameType:number;private aboveThreshold=0;private prevNbSamples=0;
  private offset:number;private readonly targetTp:number;
  constructor(readonly step:AudioLoudnormStep,channels:number,sampleRate:number){
    this.channels=channels;this.sampleRate=sampleRate;this.frameType=step.linear?LINEAR_MODE:FIRST_FRAME;
    this.rIn=new Ebur128State(channels,sampleRate,MODE);this.rOut=new Ebur128State(channels,sampleRate,MODE);
    if(channels===1&&step.dualMono){this.rIn.setChannel(0,EBUR128_DUAL_MONO);this.rOut.setChannel(0,EBUR128_DUAL_MONO);}
    this.bufSize=loudnormFrameSize(sampleRate,3000)*channels;this.buf=new Float64Array(this.bufSize);
    this.limiterBufSize=loudnormFrameSize(sampleRate,210)*channels;this.limiterBuf=new Float64Array(this.limiterBufSize);
    this.prevSmp=new Float64Array(channels);
    this.offset=darwinExp10(step.offset/20);this.targetTp=darwinExp10(step.targetTp/20);
    this.attackLength=loudnormFrameSize(sampleRate,10);this.releaseLength=loudnormFrameSize(sampleRate,100);
  }
  static stateBytes(channels:number,sampleRate:number):number {
    return (loudnormFrameSize(sampleRate,3000)+loudnormFrameSize(sampleRate,210)+1)*channels*8+2*Ebur128State.stateBytes(channels,sampleRate)+1024;
  }
  /** The ff_inlink_consume_samples size activate() asks for next, or 0 for whole frames (LINEAR_MODE). */
  wanted():number {return this.frameType===LINEAR_MODE?0:loudnormFrameSize(this.sampleRate,this.frameType===FIRST_FRAME?3000:100);}
  /** activate()'s timestamp bookkeeping before filter_frame. */
  stamp(pts:bigint|null):void {
    if(this.frameType===FIRST_FRAME){const n=BigInt(loudnormFrameSize(this.sampleRate,100));for(let i=0;i<30;i++)this.pts[i]=pts===null?null:pts+BigInt(i)*n;}
    else if(this.frameType===LINEAR_MODE)this.pts[0]=pts;
    else this.pts[29]=pts;
  }
  private gaussian(index:number):number {
    index=index-10>0?index-10:index+20;
    let result=this.delta[index<30?index:index-30]!*WEIGHTS[0]!;
    for(let i=1;i<21;i++)result=fma(this.delta[index+i<30?index+i:index+i-30]!,WEIGHTS[i]!,result);
    return result;
  }
  private at(index:number):number {
    if(index<0||index>=this.limiterBufSize)throw new AudioFilterError('loudnorm limiter read outside its buffer (undefined behaviour in Native) is not reproduced');
    return this.limiterBuf[index]!;
  }
  private scale(index:number,env:number):void {this.at(index);this.limiterBuf[index]!*=env;}
  private detectPeak(offset:number,nbSamples:number,channels:number):{delta:number;value:number} {
    const buf=this.limiterBuf,size=this.limiterBufSize,ceiling=this.targetTp,wrap=(i:number)=>i<size?i:i-size;
    let index=this.limiterBufIndex+offset*channels+1920*channels;
    if(index>=size)index-=size;
    if(this.frameType===FIRST_FRAME)for(let c=0;c<channels;c++)this.prevSmp[c]=Math.abs(this.at(index+c-channels));
    for(let n=0;n<nbSamples;n++){
      for(let c=0;c<channels;c++){
        const current=Math.abs(buf[wrap(index+c)]!);
        let next=Math.abs(buf[wrap(index+c+channels)]!);
        if(this.prevSmp[c]!<=current&&next<=current&&current>ceiling&&n>0){
          let detected=true;
          for(let i=2;i<12;i++){next=Math.abs(buf[wrap(index+c+i*channels)]!);if(next>current){detected=false;break;}}
          if(!detected)continue;
          let max=0;
          for(let k=0;k<channels;k++){
            const value=Math.abs(this.at(index+k));
            if(k===0||value>max)max=value;
            this.prevSmp[k]=Math.abs(buf[wrap(index+k)]!);
          }
          this.peakIndex=index;
          return {delta:n,value:max};
        }
        this.prevSmp[c]=current;
      }
      index+=channels;
      if(index>=size)index-=size;
    }
    return {delta:-1,value:0};
  }
  private truePeakLimiter(out:Float64Array,outOffset:number,nbSamples:number,channels:number):void {
    const size=this.limiterBufSize,ceiling=this.targetTp;
    let index=this.limiterBufIndex,smpCnt=0;
    if(this.frameType===FIRST_FRAME){
      let max=0;
      for(let n=0;n<1920;n++)for(let c=0;c<channels;c++){const value=Math.abs(this.at(n*channels+c));max=value>max?value:max;}
      if(max>ceiling){
        this.gainReduction[1]=ceiling/max;this.limiterState=SUSTAIN;
        for(let n=0;n<1920;n++)for(let c=0;c<channels;c++)this.scale(n*channels+c,this.gainReduction[1]!);
      }
    }
    do{
      switch(this.limiterState){
        case OUT:{
          const peak=this.detectPeak(smpCnt,nbSamples-smpCnt,channels);
          if(peak.delta!==-1){
            this.envCnt=0;smpCnt+=peak.delta-this.attackLength;
            this.gainReduction[0]=1;this.gainReduction[1]=ceiling/peak.value;this.limiterState=ATTACK;
            this.envIndex=this.peakIndex-this.attackLength*channels;
            if(this.envIndex<0)this.envIndex+=size;
            this.envIndex+=this.envCnt*channels;
            if(this.envIndex>size)this.envIndex-=size;
          }else smpCnt=nbSamples;
          break;
        }
        case ATTACK:{
          for(;this.envCnt<this.attackLength;this.envCnt++){
            // env = gr0 - (env_cnt / (attack_length - 1)) * (gr0 - gr1), one fused multiply-subtract.
            const env=fma(-this.envCnt/(this.attackLength-1),this.gainReduction[0]!-this.gainReduction[1]!,this.gainReduction[0]!);
            for(let c=0;c<channels;c++)this.scale(this.envIndex+c,env);
            this.envIndex+=channels;
            if(this.envIndex>=size)this.envIndex-=size;
            smpCnt++;
            if(smpCnt>=nbSamples){this.envCnt++;break;}
          }
          if(smpCnt<nbSamples){this.envCnt=0;this.attackLength=1920;this.limiterState=SUSTAIN;}
          break;
        }
        case SUSTAIN:{
          const peak=this.detectPeak(smpCnt,nbSamples,channels);
          if(peak.delta===-1){
            this.limiterState=RELEASE;this.gainReduction[0]=this.gainReduction[1]!;this.gainReduction[1]=1;this.envCnt=0;
            break;
          }
          const reduction=ceiling/peak.value;
          if(reduction<this.gainReduction[1]!){
            this.limiterState=ATTACK;
            this.attackLength=peak.delta;
            if(this.attackLength<=1)this.attackLength=2;
            this.gainReduction[0]=this.gainReduction[1]!;this.gainReduction[1]=reduction;this.envCnt=0;
            break;
          }
          for(this.envCnt=0;this.envCnt<peak.delta;this.envCnt++){
            for(let c=0;c<channels;c++)this.scale(this.envIndex+c,this.gainReduction[1]!);
            this.envIndex+=channels;
            if(this.envIndex>=size)this.envIndex-=size;
            smpCnt++;
            if(smpCnt>=nbSamples){this.envCnt++;break;}
          }
          break;
        }
        case RELEASE:{
          for(;this.envCnt<this.releaseLength;this.envCnt++){
            const env=fma(this.envCnt/(this.releaseLength-1),this.gainReduction[1]!-this.gainReduction[0]!,this.gainReduction[0]!);
            for(let c=0;c<channels;c++)this.scale(this.envIndex+c,env);
            this.envIndex+=channels;
            if(this.envIndex>=size)this.envIndex-=size;
            smpCnt++;
            if(smpCnt>=nbSamples){this.envCnt++;break;}
          }
          if(smpCnt<nbSamples){this.envCnt=0;this.limiterState=OUT;}
          break;
        }
      }
    }while(smpCnt<nbSamples);
    for(let n=0;n<nbSamples;n++){
      for(let c=0;c<channels;c++){
        let value=this.at(index+c);
        if(Math.abs(value)>ceiling)value=value<0?-ceiling:ceiling;
        out[outOffset+n*channels+c]=value;
      }
      index+=channels;
      if(index>=size)index-=size;
    }
  }
  /** filter_frame: `data` holds `count` packed samples and is written in place (out = in); returns the output sample count. */
  filterFrame(data:Float64Array,count:number):{samples:number;pts:bigint|null} {
    const channels=this.channels,buf=this.buf,limiterBuf=this.limiterBuf,rate=this.sampleRate;
    const pts=this.pts[0]!;
    this.pts.copyWithin(0,1);
    this.rIn.addFrames(data,count);
    if(this.frameType===FIRST_FRAME&&count<loudnormFrameSize(rate,3000)){
      const global=this.rIn.loudnessGlobal();
      let truePeak=0;
      for(let c=0;c<channels;c++){const value=this.rIn.samplePeakOf(c);if(c===0||value>truePeak)truePeak=value;}
      const offset=darwinExp10((this.step.targetI-global)/20),offsetTp=truePeak*offset;
      this.offset=offsetTp<this.targetTp?offset:this.targetTp/truePeak;
      this.frameType=LINEAR_MODE;
    }
    let samples=count;
    switch(this.frameType){
      case FIRST_FRAME:{
        for(let n=0;n<count;n++){for(let c=0;c<channels;c++)buf[this.bufIndex+c]=data[n*channels+c]!;this.bufIndex+=channels;}
        const shortterm=this.rIn.loudnessShortTerm();
        let envShortterm:number;
        if(shortterm<this.step.measuredThresh){this.aboveThreshold=0;envShortterm=shortterm<=-70?0:this.step.targetI-this.step.measuredI;}
        else{this.aboveThreshold=1;envShortterm=shortterm<=-70?0:this.step.targetI-shortterm;}
        const gain=darwinExp10(envShortterm/20);
        this.delta.fill(gain);
        this.prevDelta=this.delta[this.index]!;
        this.bufIndex=0;this.limiterBufIndex=0;
        for(let n=0;n<this.limiterBufSize/channels;n++){
          for(let c=0;c<channels;c++)limiterBuf[this.limiterBufIndex+c]=buf[this.bufIndex+c]!*this.delta[this.index]!*this.offset;
          this.limiterBufIndex+=channels;
          if(this.limiterBufIndex>=this.limiterBufSize)this.limiterBufIndex-=this.limiterBufSize;
          this.bufIndex+=channels;
        }
        samples=loudnormFrameSize(rate,100);
        this.truePeakLimiter(data,0,samples,channels);
        this.rOut.addFrames(data,samples);
        this.frameType=INNER_FRAME;
        break;
      }
      case INNER_FRAME:{
        const gain=this.gaussian(this.index+10<30?this.index+10:this.index+10-30),gainNext=this.gaussian(this.index+11<30?this.index+11:this.index+11-30);
        for(let n=0;n<count;n++){
          const g=fma(n/count,gainNext-gain,gain);
          for(let c=0;c<channels;c++){
            buf[this.prevBufIndex+c]=data[n*channels+c]!;
            limiterBuf[this.limiterBufIndex+c]=buf[this.bufIndex+c]!*g*this.offset;
          }
          this.limiterBufIndex+=channels;
          if(this.limiterBufIndex>=this.limiterBufSize)this.limiterBufIndex-=this.limiterBufSize;
          this.prevBufIndex+=channels;
          if(this.prevBufIndex>=this.bufSize)this.prevBufIndex-=this.bufSize;
          this.bufIndex+=channels;
          if(this.bufIndex>=this.bufSize)this.bufIndex-=this.bufSize;
        }
        const subframe=(loudnormFrameSize(rate,100)-count)*channels;
        this.limiterBufIndex=this.limiterBufIndex+subframe<this.limiterBufSize?this.limiterBufIndex+subframe:this.limiterBufIndex+subframe-this.limiterBufSize;
        this.truePeakLimiter(data,0,count,channels);
        this.rOut.addFrames(data,count);
        this.rIn.loudnessRange();
        const global=this.rIn.loudnessGlobal(),shortterm=this.rIn.loudnessShortTerm(),relative=this.rIn.relativeThresholdLoudness();
        if(this.aboveThreshold===0){
          if(shortterm>this.step.measuredThresh)this.prevDelta*=1.0058;
          if(this.rOut.loudnessShortTerm()>=this.step.targetI)this.aboveThreshold=1;
        }
        if(shortterm<relative||shortterm<=-70||this.aboveThreshold===0)this.delta[this.index]=this.prevDelta;
        else{
          const half=this.step.targetLra*0.5,difference=shortterm-global;
          const envGlobal=Math.abs(difference)<half?difference:difference<0?-half:half;
          this.delta[this.index]=darwinExp10(((this.step.targetI-shortterm)+envGlobal)/20);
        }
        this.prevDelta=this.delta[this.index]!;
        this.index++;
        if(this.index>=30)this.index-=30;
        this.prevNbSamples=count;
        break;
      }
      case FINAL_FRAME:{
        const gain=this.gaussian(this.index+10<30?this.index+10:this.index+10-30);
        this.limiterBufIndex=0;let srcIndex=0;
        for(let n=0;n<this.limiterBufSize/channels;n++){
          for(let c=0;c<channels;c++)limiterBuf[this.limiterBufIndex+c]=data[srcIndex+c]!*gain*this.offset;
          srcIndex+=channels;
          this.limiterBufIndex+=channels;
          if(this.limiterBufIndex>=this.limiterBufSize)this.limiterBufIndex-=this.limiterBufSize;
        }
        const subframe=loudnormFrameSize(rate,100);let dst=0;
        for(let i=0;i<Math.trunc(count/subframe);i++){
          this.truePeakLimiter(data,dst,subframe,channels);
          for(let n=0;n<subframe;n++){
            for(let c=0;c<channels;c++)limiterBuf[this.limiterBufIndex+c]=srcIndex<count*channels?data[srcIndex+c]!*gain*this.offset:0;
            if(srcIndex<count*channels)srcIndex+=channels;
            this.limiterBufIndex+=channels;
            if(this.limiterBufIndex>=this.limiterBufSize)this.limiterBufIndex-=this.limiterBufSize;
          }
          dst+=subframe*channels;
        }
        this.rOut.addFrames(data,count);
        break;
      }
      case LINEAR_MODE:{
        for(let i=0;i<count*channels;i++)data[i]=data[i]!*this.offset;
        this.rOut.addFrames(data,count);
        break;
      }
    }
    return {samples,pts};
  }
  /** flush_frame: after the input ends in INNER_FRAME, the buffered 2.9 s pass through FINAL_FRAME. */
  flush():{data:Float64Array;samples:number;pts:bigint|null}|null {
    if(this.frameType!==INNER_FRAME)return null;
    const channels=this.channels,f100=loudnormFrameSize(this.sampleRate,100);
    let samples=this.bufSize/channels-this.prevNbSamples;
    samples-=f100-this.prevNbSamples;
    const data=new Float64Array(samples*channels);
    let offset=(this.limiterBufSize/channels-this.prevNbSamples)*channels;
    offset-=(f100-this.prevNbSamples)*channels;
    this.bufIndex=this.bufIndex-offset<0?this.bufIndex-offset+this.bufSize:this.bufIndex-offset;
    for(let n=0;n<samples;n++){
      for(let c=0;c<channels;c++)data[n*channels+c]=this.buf[this.bufIndex+c]!;
      this.bufIndex+=channels;
      if(this.bufIndex>=this.bufSize)this.bufIndex-=this.bufSize;
    }
    this.frameType=FINAL_FRAME;
    const result=this.filterFrame(data,samples);
    return {data,samples:result.samples,pts:result.pts};
  }
  get linear():boolean {return this.frameType===LINEAR_MODE;}
  /** uninit's statistics text (print_format json or summary), without av_log's leading newline. */
  statistics(format:'json'|'summary'):string {
    const lraIn=this.rIn.loudnessRange(),iIn=this.rIn.loudnessGlobal(),threshIn=this.rIn.relativeThresholdLoudness();
    let tpIn=0;for(let c=0;c<this.channels;c++){const v=this.rIn.samplePeakOf(c);if(c===0||v>tpIn)tpIn=v;}
    const lraOut=this.rOut.loudnessRange(),iOut=this.rOut.loudnessGlobal(),threshOut=this.rOut.relativeThresholdLoudness();
    let tpOut=0;for(let c=0;c<this.channels;c++){const v=this.rOut.samplePeakOf(c);if(c===0||v>tpOut)tpOut=v;}
    const f=(value:number,precision:number,width=0,plus=false)=>{let text=formatFixed(value,precision);if(plus&&!text.startsWith('-'))text=`+${text}`;return text.padStart(width);};
    const dbIn=darwinLog10(tpIn)*20,dbOut=darwinLog10(tpOut)*20,offset=this.step.targetI-iOut,linear=this.frameType===LINEAR_MODE;
    if(format==='json')return `{\n\t"input_i" : "${f(iIn,2)}",\n\t"input_tp" : "${f(dbIn,2)}",\n\t"input_lra" : "${f(lraIn,2)}",\n\t"input_thresh" : "${f(threshIn,2)}",\n\t"output_i" : "${f(iOut,2)}",\n\t"output_tp" : "${f(dbOut,2,0,true)}",\n\t"output_lra" : "${f(lraOut,2)}",\n\t"output_thresh" : "${f(threshOut,2)}",\n\t"normalization_type" : "${linear?'linear':'dynamic'}",\n\t"target_offset" : "${f(offset,2)}"\n}\n`;
    return `Input Integrated:   ${f(iIn,1,6,true)} LUFS\nInput True Peak:    ${f(dbIn,1,6,true)} dBTP\nInput LRA:          ${f(lraIn,1,6)} LU\nInput Threshold:    ${f(threshIn,1,6,true)} LUFS\n\nOutput Integrated:  ${f(iOut,1,6,true)} LUFS\nOutput True Peak:   ${f(dbOut,1,6,true)} dBTP\nOutput LRA:         ${f(lraOut,1,6)} LU\nOutput Threshold:   ${f(threshOut,1,6,true)} LUFS\n\nNormalization Type:   ${linear?'Linear':'Dynamic'}\nTarget Offset:      ${f(offset,1,6,true)} LU\n`;
  }
}
/** The automatic aresample Native negotiates in front of dynamic-mode loudnorm (default swr options, output rate 192000). */
const automaticResample=parseAudioResample('aresample=192000');
const dynamicRate=(step:AudioLoudnormStep,rate:number)=>!step.linear&&rate!==192000;
/** Packed dbl samples of a frame, copied (filter_frame writes in place). */
function doubles(frame:AudioFrameData):Float64Array {
  const plane=frame.planes[0]!,length=frame.samples*frame.channels;
  if(plane.byteLength<length*8)throw new AudioFilterError('Invalid loudnorm frame');
  return new Float64Array(plane.slice(0,length*8).buffer);
}
const frameOf=(template:Pick<AudioFrameData,'sampleRate'|'channels'|'channelLayout'>,data:Float64Array,samples:number,pts:bigint|null,timeBase:AudioFrameData['pts']):AudioFrameData=>({
  sampleRate:template.sampleRate,channels:template.channels,channelLayout:template.channelLayout,sampleFormat:'dbl',samples,
  planes:[new Uint8Array(data.buffer,data.byteOffset,samples*template.channels*8)],pts:pts===null||!timeBase?null:{value:pts,timeBase:timeBase.timeBase}
});
/** activate(): consume_samples(3 s), then 100 ms at a time (whole frames in LINEAR_MODE), then flush_frame at EOF; uninit's statistics. */
async function* normalize(step:AudioLoudnormStep,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,configured:AudioPadFormat|undefined):AsyncIterable<AudioFrameData> {
  let processor:LoudnormProcessor|null=null,template:AudioFrameData|null=null,failed=false;
  const queue:{frame:AudioFrameData;data:Float64Array;offset:number}[]=[];let queued=0;
  const take=(count:number):{data:Float64Array;pts:bigint|null}=>{
    const head=queue[0]!,channels=head.frame.channels,data=new Float64Array(count*channels);
    const pts=head.frame.pts?head.frame.pts.value+BigInt(head.offset):null;
    let filled=0;
    while(filled<count){
      const entry=queue[0]!,n=Math.min(entry.frame.samples-entry.offset,count-filled);
      data.set(entry.data.subarray(entry.offset*channels,(entry.offset+n)*channels),filled*channels);
      filled+=n;entry.offset+=n;
      if(entry.offset===entry.frame.samples)queue.shift();
    }
    queued-=count;
    return {data,pts};
  };
  function* run(input:{data:Float64Array;pts:bigint|null},count:number):Generator<AudioFrameData> {
    processor!.stamp(input.pts);
    const {samples,pts}=processor!.filterFrame(input.data,count);
    if(samples>0)yield frameOf(template!,input.data,samples,pts,template!.pts);
  }
  try{
    for await(const frame of frames){
      options.signal?.throwIfAborted();
      if(frame.sampleFormat!=='dbl')throw new AudioFilterError(`loudnorm cannot work in ${frame.sampleFormat}`);
      if(!processor){
        if(!step.linear&&frame.sampleRate!==192000)throw new AudioFilterError('loudnorm dynamic mode requires its 192 kHz input conversion');
        if(frame.pts&&(frame.pts.timeBase.num!==1n||frame.pts.timeBase.den!==BigInt(frame.sampleRate)))throw new AudioFilterError('loudnorm on a time base other than 1/sample_rate is not implemented');
        processor=new LoudnormProcessor(step,frame.channels,frame.sampleRate);template=frame;
      }else if(frame.sampleRate!==processor.sampleRate||frame.channels!==processor.channels)throw new AudioFilterError('Changing loudnorm input format');
      if(!frame.samples)continue;
      queue.push({frame,data:doubles(frame),offset:0});queued+=frame.samples;
      for(let wanted=processor.wanted();;wanted=processor.wanted()){
        if(wanted===0){while(queue.length){const entry=queue[0]!,count=entry.frame.samples-entry.offset;yield* run(take(count),count);}break;}
        if(queued<wanted)break;
        yield* run(take(wanted),wanted);
      }
    }
    if(!processor&&configured)processor=new LoudnormProcessor(step,configured.channels,configured.sampleRate);
    if(processor&&queued>0){
      if(processor.wanted()===0)while(queue.length){const entry=queue[0]!,count=entry.frame.samples-entry.offset;yield* run(take(count),count);}
      else{const count=queued;yield* run(take(count),count);}
    }
    const tail=processor?.flush();
    if(tail&&tail.samples>0)yield frameOf(template!,tail.data,tail.samples,tail.pts,template!.pts);
  }catch(error){failed=true;throw error;}
  finally{if(!failed&&processor&&step.printFormat!=='none')options.stepLog?.(`\n${processor.statistics(step.printFormat)}`.replace(/\n$/,''),'uninit');}
}
async function* toDouble(frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions):AsyncIterable<AudioFrameData> {
  for await(const frame of frames)yield frame.sampleFormat==='dbl'?frame:convertAudioFrame(frame,'dbl',options);
}
export const loudnormFormats:readonly AudioSampleFormat[]=['dbl'];
export const loudnorm=defineAudioFilter<AudioLoudnormStep>({
  name:'loudnorm',
  examples:['loudnorm','loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json','loudnorm=I=-23:LRA=7:TP=-2:measured_I=-30:measured_LRA=5:measured_TP=-10:measured_thresh=-40','loudnorm=print_format=summary:dual_mono=1'],
  clock:true,
  retime:true,
  logs:'uninit',
  parse:parseLoudnorm,
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  outputRate:step=>step.linear?undefined:192000,
  automaticInputRate:step=>step.linear?undefined:192000,
  formats:()=>loudnormFormats,
  count:(step,samples,rate)=>({samples:rate!==undefined&&dynamicRate(step,rate)?resampledAudioSamples(automaticResample,samples,rate):samples,buffers:[]}),
  stream(step,frames,options,configured){
    const rate=configured?.sampleRate;
    // The conversion runs at the first frame's rate; a configured empty input decides it up front.
    const converted:AsyncIterable<AudioFrameData>={async *[Symbol.asyncIterator](){
      const upstream=frames[Symbol.asyncIterator](),head=await upstream.next();
      const all=(async function*(){
        if(head.done)return;
        yield head.value;
        for(let next=await upstream.next();!next.done;next=await upstream.next())yield next.value;
      })();
      const resampling=head.done?rate!==undefined&&dynamicRate(step,rate):dynamicRate(step,head.value.sampleRate);
      yield* resampling?resampleAudio(automaticResample,all,options,configured,()=>'dbl'):toDouble(all,options);
    }};
    const next=configured?{...configured,sampleFormat:'dbl',...(dynamicRate(step,configured.sampleRate)?{sampleRate:192000,pts:configured.pts?{value:0n,timeBase:{num:1n,den:192000n}}:null}:{})}:undefined;
    return normalize(step,converted,options,next);
  },
  // The 3 s buffer, the 210 ms limiter buffer, two BS.1770 states at 192 kHz (or the input rate in linear mode) and the automatic aresample.
  reserve(step,context){
    const rate=step.linear?context.sampleRate:192000;
    let state=BigInt(LoudnormProcessor.stateBytes(context.channels,rate));
    if(dynamicRate(step,context.sampleRate))state+=aresampleReservation(automaticResample,{...context,workingFormat:'dbl'}).stateBytes;
    return {frames:6,buffers:[],stateBytes:state};
  }
});
