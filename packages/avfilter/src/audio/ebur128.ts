// SPDX-License-Identifier: LGPL-2.1-or-later
// EBU R128 scanner adapted from pinned FFmpeg libavfilter/f_ebur128.c (ebur128_options, config_audio_input, config_audio_output,
// get_histogram, init, gate_update, ff_ebur128_filter_channels_c, ff_ebur128_find_peak_c, filter_frame, activate, query_formats, uninit),
// Copyright (c) 2012 Clément Bœsch, audio output only (video=0). True peaks oversample through @edge-ffmpeg/swresample's SwrContext
// as the filter's swr_convert does. See ../../NOTICE-EBUR128.
// Arithmetic follows f_ebur128.o of the pinned darwin-arm64 reference: its fused multiply-adds are fused here (fma), the channel sums
// of eight or more channels multiply and add separately as its vectorised loop does, and log10/exp2/tan are darwin-libm.ts reproductions.
import type {AudioFrameData,Rational} from '@edge-ffmpeg/avutil';
import {AV_ROUND_NEAR_INF,channelLayoutMask,defaultChannelLayout,formatFixed,rescaleQRounding,timestampString} from '@edge-ffmpeg/avutil';
import {convertAudioFrame,SwrContext,SwrError,swrFilterBankBytes} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {AudioSourceError,parseAudioSourceOptions} from '../audio-source/options.js';
import type {AudioSourceOption} from '../audio-source/options.js';
import type {AudioPadFormat} from '../pad-checkpoint.js';
import {darwinExp2,darwinLog10,darwinSin,fma} from './darwin-libm.js';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import type {AudioFilterProcessOptions} from './descriptor.js';
import {preFilter,rlbFilter} from './libebur128.js';
import {dictSet} from './silencedetect.js';

const AV_LOG_QUIET=-8,AV_LOG_INFO=32,AV_LOG_VERBOSE=40;
export const PEAK_MODE_SAMPLES=2,PEAK_MODE_TRUE=4;
export interface AudioEbur128Step {
  readonly name:'ebur128';
  readonly meter:number;
  /** framelog after init(): quiet, info or verbose. Only info lines are printed (the CLI runs at Native's default log level). */
  readonly loglevel:number;
  readonly metadata:boolean;
  /** PEAK_MODE_* bits. */
  readonly peak:number;
  readonly dualMono:boolean;
  readonly panLaw:number;
  readonly target:number;
  /** scale=relative (LU): values are printed relative to the target. */
  readonly relative:boolean;
}
const DBL_MAX=Number.MAX_VALUE,INT_MIN=-2147483648,INT_MAX=2147483647;
/** ebur128_options in AVOption order (the shorthand order). */
const table:readonly AudioSourceOption[]=[
  {name:'video',field:'video',type:{kind:'bool',defaultValue:0}},
  {name:'size',field:'size',type:{kind:'imagesize',defaultValue:'640x480'}},
  {name:'meter',field:'meter',type:{kind:'int',min:9,max:18,defaultValue:9}},
  {name:'framelog',field:'framelog',type:{kind:'int',min:INT_MIN,max:INT_MAX,defaultValue:-1,constants:[['quiet',AV_LOG_QUIET],['info',AV_LOG_INFO],['verbose',AV_LOG_VERBOSE]]}},
  {name:'metadata',field:'metadata',type:{kind:'bool',defaultValue:0}},
  {name:'peak',field:'peak',type:{kind:'flags',min:0,max:INT_MAX,defaultValue:0,constants:[['none',0],['sample',PEAK_MODE_SAMPLES],['true',PEAK_MODE_TRUE]]}},
  {name:'dualmono',field:'dualmono',type:{kind:'bool',defaultValue:0}},
  {name:'panlaw',field:'panlaw',type:{kind:'double',min:-10,max:0,defaultValue:-3.01029995663978}},
  {name:'target',field:'target',type:{kind:'int',min:-23,max:0,defaultValue:-23}},
  {name:'gauge',field:'gauge',type:{kind:'int',min:0,max:1,defaultValue:0,constants:[['momentary',0],['m',0],['shortterm',1],['s',1]]}},
  {name:'scale',field:'scale',type:{kind:'int',min:0,max:1,defaultValue:0,constants:[['absolute',0],['LUFS',0],['relative',1],['LU',1]]}},
  ...['integrated','range','lra_low','lra_high','sample_peak','true_peak'].map((name):AudioSourceOption=>({name,field:name,type:{kind:'double',min:-DBL_MAX,max:DBL_MAX,defaultValue:0},readonly:true}))
];
/** ff_filter_opt_parse with ebur128_options, then init()'s framelog default. video=1 (the drawn graph with its bitmap fonts) is refused. */
export function parseEbur128(text:string):AudioEbur128Step {
  if(text!=='ebur128'&&!text.startsWith('ebur128='))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  const args=text==='ebur128'?null:text.slice(8);
  if(args!==null&&/[A-Za-z_]\w*\s*\(/.test(args))throw new AudioFilterError(`ebur128 option expressions with function calls are not implemented: ${args}`);
  let values;
  try{values=parseAudioSourceOptions('ebur128',table,args,'darwin-arm64');}
  catch(error){if(error instanceof AudioSourceError)throw new AudioFilterError(error.message);throw error;}
  if(values.video===1)throw new AudioFilterError('ebur128 video output (video=1) is not implemented: only the audio-only scanner is ported (Native also needs -filter_complex for its second output)');
  const metadata=values.metadata===1;
  let loglevel=values.framelog as number;
  if(loglevel!==AV_LOG_INFO&&loglevel!==AV_LOG_QUIET&&loglevel!==AV_LOG_VERBOSE)loglevel=metadata?AV_LOG_VERBOSE:AV_LOG_INFO;
  return Object.freeze({name:'ebur128',meter:values.meter as number,loglevel,metadata,peak:values.peak as number,dualMono:values.dualmono===1,panLaw:values.panlaw as number,target:values.target as number,relative:values.scale===1});
}
/** config_audio_input: 100 ms framing for metadata injection and true peaks. */
export const ebur128FrameSamples=(step:AudioEbur128Step,sampleRate:number):number=>step.metadata||(step.peak&PEAK_MODE_TRUE)?Math.max(Math.trunc(sampleRate/10),1):0;
const ABS_THRES=-70,HIST_SIZE=8001;
const view=new DataView(new ArrayBuffer(8));
const fromHex=(hex:string)=>{view.setBigUint64(0,BigInt(`0x${hex}`));return view.getFloat64(0);};
/** -0.691, M_LOG2_10, 1e-12 and the relative thresholds of a zero mean power (LOUDNESS(1e-12) - 10 and - 20), as f_ebur128.o holds them. */
const MINUS_0_691=fromHex('bfe61cac083126e9'),PLUS_0_691=fromHex('3fe61cac083126e9'),M_LOG2_10=fromHex('400a934f0979a371'),POWER_FLOOR=fromHex('3d719799812dea11');
const ZERO_GATE_I=fromHex('c0605c1cac083127'),ZERO_GATE_LRA=fromHex('c061961cac083127'),LRA_PERCENT=fromHex('3f847ae147ae147b');
const loudness=(energy:number)=>fma(darwinLog10(energy),10,MINUS_0_691);
const dbfs=(energy:number)=>darwinLog10(energy)*20;
let histogramTemplate:{readonly loudness:Float64Array;readonly energy:Float64Array}|null=null;
/** get_histogram: loudness = i/100 - 70 and energy = exp2(((loudness + 0.691)/10) * M_LOG2_10) (ff_exp10). */
function histogramValues():{readonly loudness:Float64Array;readonly energy:Float64Array} {
  if(histogramTemplate)return histogramTemplate;
  const values={loudness:new Float64Array(HIST_SIZE),energy:new Float64Array(HIST_SIZE)};
  for(let i=0;i<HIST_SIZE;i++){const l=i/100+ABS_THRES;values.loudness[i]=l;values.energy[i]=darwinExp2(((l+PLUS_0_691)/10)*M_LOG2_10);}
  histogramTemplate=values;
  return values;
}
/** One struct integrator. */
class Integrator {
  readonly cache:Float64Array;cachePos=0;filled=false;relThreshold=0;sumKeptPowers=0;nbKeptPowers=0;
  readonly sum:Float64Array;readonly count=new Uint32Array(HIST_SIZE);
  constructor(readonly cacheSize:number,channels:number){this.cache=new Float64Array(cacheSize*channels);this.sum=new Float64Array(channels);}
  /** gate_update: returns the histogram position of the relative threshold. */
  gateUpdate(power:number,level:number,gate:number,zeroGate:number):number {
    this.count[histPos(level)]!++;
    this.sumKeptPowers=power+this.sumKeptPowers;
    this.nbKeptPowers=(this.nbKeptPowers+1)|0;
    const relative=this.sumKeptPowers/this.nbKeptPowers;
    this.relThreshold=relative!==0?loudness(relative)+gate:zeroGate;
    return histPos(this.relThreshold);
  }
}
/** av_clip(HIST_POS(l), 0, HIST_SIZE - 1) with fcvtzs's saturating truncation. */
function histPos(level:number):number {
  const scaled=(level+70)*100;
  const integer=Number.isNaN(scaled)?0:scaled>=INT_MAX?INT_MAX:scaled<=INT_MIN?INT_MIN:Math.trunc(scaled);
  return integer<0?0:integer>HIST_SIZE-1?HIST_SIZE-1:integer;
}
/** C printf "%<width>.<precision>f" (and "%+..."). */
function fixed(value:number,width:number,precision:number,plus=false):string {
  let text=formatFixed(value,precision);
  if(plus&&!text.startsWith('-'))text=`+${text}`;
  return text.padStart(width);
}
/** Channel ids of a native-order layout for the channel weighting, or null for an unknown channel order. */
function channelIds(layout:string,channels:number):number[]|null {
  const mask=layout==='unspecified'?defaultChannelLayout(channels)?.mask??null:channelLayoutMask(layout);
  if(mask===null)return null;
  const ids:number[]=[];
  for(let bit=0n;bit<64n&&ids.length<channels;bit++)if(mask&(1n<<bit))ids.push(Number(bit));
  return ids.length===channels?ids:null;
}
/** AV_CH_BACK_LEFT|BACK_CENTER|BACK_RIGHT|TOP_BACK_*|SIDE_LEFT|SIDE_RIGHT|SURROUND_DIRECT_LEFT|SURROUND_DIRECT_RIGHT bit numbers. */
const backChannels=new Set([4,8,5,15,16,17,9,10,33,34]);
/** The EBUR128Context of the audio-only filter: configured once, then filter_frame per consumed frame and uninit's summary. */
export class Ebur128Scanner {
  readonly channels:number;readonly sampleRate:number;
  private readonly weighting:Float64Array;private readonly pre:{b0:number;b1:number;b2:number;a1:number;a2:number};private readonly rlb:{a1:number;a2:number};
  private readonly y:Float64Array;private readonly z:Float64Array;
  private readonly i400:Integrator;private readonly i3000:Integrator;private sampleCount=0;
  private integratedLoudness=ABS_THRES;private loudnessRange=0;private lraLow=0;private lraHigh=0;
  private samplePeak=0;private truePeak=0;
  private readonly samplePeaks:Float64Array|null;private readonly truePeaks:Float64Array|null;private readonly truePeaksPerFrame:Float64Array|null;
  private readonly swr:SwrContext|null;private readonly swrBuffer:Uint8Array|null;
  constructor(readonly step:AudioEbur128Step,format:Pick<AudioPadFormat,'sampleRate'|'channels'|'channelLayout'>,private readonly log:(message:string,phase:'frame'|'uninit')=>void,options:Pick<AudioFilterProcessOptions,'cpuProfile'|'maxStateBytes'|'maxFrameBytes'|'signal'>){
    const {sampleRate,channels}=format;
    ebur128Constraint(format);
    this.channels=channels;this.sampleRate=sampleRate;
    this.pre=preFilter(sampleRate);this.rlb=rlbFilter(sampleRate);
    this.y=new Float64Array(3*channels);this.z=new Float64Array(3*channels);
    this.i400=new Integrator(Math.trunc(sampleRate*2/5),channels);this.i3000=new Integrator(sampleRate*3,channels);
    const ids=channelIds(format.channelLayout,channels)!;
    this.weighting=Float64Array.from(ids,id=>id===3||id===35?0:backChannels.has(id)?1.41:1);
    histogramValues();
    if(step.peak&PEAK_MODE_TRUE){
      try{
        this.swr=new SwrContext({inFormat:'dbl',outFormat:'dbl',inRate:sampleRate,outRate:192000,inChannels:channels,outChannels:channels,inMask:0n,outMask:0n,profile:options.cpuProfile??'aarch64',sin:darwinSin,maxStateBytes:options.maxStateBytes??options.maxFrameBytes??Number.MAX_SAFE_INTEGER},options.signal);
      }catch(error){if(error instanceof SwrError)throw new AudioFilterError(`ebur128 true peak: ${error.message}`);throw error;}
      this.swrBuffer=new Uint8Array(19200*channels*8);
      this.truePeaks=new Float64Array(channels);this.truePeaksPerFrame=new Float64Array(channels);
    }else{this.swr=null;this.swrBuffer=null;this.truePeaks=null;this.truePeaksPerFrame=null;}
    this.samplePeaks=step.peak&PEAK_MODE_SAMPLES?new Float64Array(channels):null;
  }
  /** ff_ebur128_find_peak_c over interleaved samples. */
  private findPeak(peaks:Float64Array,samples:Float64Array,count:number):number {
    let max=0;
    for(let ch=0;ch<this.channels;ch++){
      let peak=peaks[ch]!;
      for(let i=0;i<count;i++){const s=Math.abs(samples[i*this.channels+ch]!);peak=peak>s?peak:s;}
      max=max>peak?max:peak;peaks[ch]=peak;
    }
    return max;
  }
  /** COMPUTE_LOUDNESS: the weighted sum (fused, except the first multiple-of-eight channels of a vectorised run) over the window. */
  private power(integrator:Integrator,bins:number):number {
    let power=POWER_FLOOR;
    if(integrator.filled){
      const blocked=this.channels>=8?this.channels&~7:0;
      for(let ch=0;ch<this.channels;ch++)power=ch<blocked?power+this.weighting[ch]!*integrator.sum[ch]!:fma(this.weighting[ch]!,integrator.sum[ch]!,power);
      power/=bins;
    }
    return power;
  }
  /** filter_frame on one packed dbl frame; returns the frame's metadata entries when metadata=1 set any. */
  process(samples:Float64Array,count:number,pts:bigint,timeBase:Rational,metadata:Readonly<Record<string,string>>|undefined):Readonly<Record<string,string>>|undefined {
    const channels=this.channels,step=this.step,pre=this.pre,rlb=this.rlb,y=this.y,z=this.z,i400=this.i400,i3000=this.i3000;
    if(this.swr){
      const produced=this.swr.convert({planes:[this.swrBuffer!],offset:0},19200,{planes:[new Uint8Array(samples.buffer,samples.byteOffset,count*channels*8)],offset:0},count);
      const resampled=new Float64Array(this.swrBuffer!.buffer,0,produced*channels);
      this.truePeaksPerFrame!.fill(0);
      let peak=this.findPeak(this.truePeaksPerFrame!,resampled,produced);
      for(let ch=0;ch<channels;ch++){peak=peak>this.truePeaks![ch]!?peak:this.truePeaks![ch]!;this.truePeaks![ch]=this.truePeaks![ch]!>this.truePeaksPerFrame![ch]!?this.truePeaks![ch]!:this.truePeaksPerFrame![ch]!;}
      this.truePeak=dbfs(peak);
    }
    if(this.samplePeaks)this.samplePeak=dbfs(this.findPeak(this.samplePeaks,samples,count));
    let entries:[string,string][]|null=null;
    const boundary=Math.trunc(this.sampleRate/10);
    for(let index=0;index<count;index++){
      const bin400=i400.cachePos++,bin3000=i3000.cachePos++;
      if(i400.cachePos===i400.cacheSize){i400.filled=true;i400.cachePos=0;}
      if(i3000.cachePos===i3000.cacheSize){i3000.filled=true;i3000.cachePos=0;}
      // ff_ebur128_filter_channels_c: both biquads in transposed direct form II, fused as the object code is.
      for(let ch=0;ch<channels;ch++){
        const x=samples[index*channels+ch]!,o=3*ch;
        const y0=fma(pre.b0,x,y[o+1]!);
        y[o+1]=fma(-pre.a1,y0,fma(pre.b1,x,y[o+2]!));
        y[o+2]=fma(pre.b2,x,-(y0*pre.a2));
        y[o]=y0;
        const z0=y0+z[o+1]!;
        z[o+1]=fma(-rlb.a1,z0,fma(-2,y0,z[o+2]!));
        z[o+2]=fma(1,y0,-(z0*rlb.a2));
        z[o]=z0;
        const bin=z0*z0,c400=bin400*channels+ch,c3000=bin3000*channels+ch;
        i400.sum[ch]=i400.sum[ch]!+(bin-i400.cache[c400]!);
        i3000.sum[ch]=i3000.sum[ch]!+(bin-i3000.cache[c3000]!);
        i400.cache[c400]=bin;i3000.cache[c3000]=bin;
      }
      if(++this.sampleCount!==boundary)continue;
      const when=pts+rescaleQRounding(BigInt(index),{num:1n,den:BigInt(this.sampleRate)},timeBase,AV_ROUND_NEAR_INF);
      this.sampleCount=0;
      const power400=this.power(i400,Math.trunc(this.sampleRate*2/5)),power3000=this.power(i3000,this.sampleRate*3);
      let loudness400=loudness(power400),loudness3000=loudness(power3000);
      const hist=histogramValues();
      if(loudness400>=ABS_THRES){
        const position=i400.gateUpdate(power400,loudness400,-10,ZERO_GATE_I);
        let integratedSum=0,integrated=0;
        for(let i=position;i<HIST_SIZE;i++){const n=i400.count[i]!;integrated+=n;integratedSum=fma(n,hist.energy[i]!,integratedSum);}
        if(integrated){
          this.integratedLoudness=loudness(integratedSum/integrated);
          if(channels===1&&step.dualMono)this.integratedLoudness-=step.panLaw;
        }
      }
      if(loudness3000>=ABS_THRES){
        const position=i3000.gateUpdate(power3000,loudness3000,-20,ZERO_GATE_LRA);
        let powers=0;
        for(let i=position;i<HIST_SIZE;i++)powers+=i3000.count[i]!;
        if(powers){
          // nb_pow = LRA_LOWER_PRC * nb_powers * 0.01 + 0.5: the integer product, then one fma and fcvtzu.
          let n=0,limit=Math.trunc(fma(10*powers,LRA_PERCENT,0.5));
          for(let i=position;i<HIST_SIZE;i++){n+=i3000.count[i]!;if(n>=limit){this.lraLow=hist.loudness[i]!;break;}}
          n=powers;limit=Math.trunc(fma(95*powers,LRA_PERCENT,0.5));
          for(let i=HIST_SIZE-1;i>=0;i--){n-=Math.min(n,i3000.count[i]!);if(n<limit){this.lraHigh=hist.loudness[i]!;break;}}
          this.loudnessRange=this.lraHigh-this.lraLow;
        }
      }
      if(channels===1&&step.dualMono){loudness400-=step.panLaw;loudness3000-=step.panLaw;}
      if(step.metadata){
        entries??=Object.entries(metadata??{});
        const set=(key:string,value:number)=>dictSet(entries!,key,formatFixed(value,3));
        set('lavfi.r128.M',loudness400);set('lavfi.r128.S',loudness3000);set('lavfi.r128.I',this.integratedLoudness);
        set('lavfi.r128.LRA',this.loudnessRange);set('lavfi.r128.LRA.low',this.lraLow);set('lavfi.r128.LRA.high',this.lraHigh);
        for(const [name,peaks]of [['sample',this.samplePeaks],['true',this.truePeaks]] as const){
          if(!peaks)continue;
          let max=0;
          for(let ch=0;ch<channels;ch++){max=fmax(max,peaks[ch]!);set(`lavfi.r128.${name}_peaks_ch${ch}`,peaks[ch]!);}
          set(`lavfi.r128.${name}_peak`,max);
        }
      }
      if(step.loglevel===AV_LOG_INFO){
        const target=step.target,shift=step.relative?target:0;
        let line=`t: ${timestampString(when,timeBase).padEnd(10)} TARGET:${target} LUFS    M:${fixed(loudness400-shift,6,1)} S:${fixed(loudness3000-shift,6,1)}     I:${fixed(this.integratedLoudness-shift,6,1)} ${step.relative?'LU':'LUFS'}       LRA:${fixed(this.loudnessRange,6,1)} LU`;
        for(const [label,peaks]of [['SPK',this.samplePeaks],['FTPK',this.truePeaksPerFrame],['TPK',this.truePeaks]] as const){
          if(!peaks)continue;
          line+=`  ${label}:`;
          for(let ch=0;ch<channels;ch++)line+=` ${fixed(dbfs(peaks[ch]!),5,1)}`;
          line+=' dBFS';
        }
        this.log(line,'frame');
      }
    }
    return entries?Object.freeze(Object.fromEntries(entries)):metadata;
  }
  /** uninit's summary (AV_LOG_INFO), after the dual-mono correction of the thresholds and LRA bounds. */
  finish():void {
    let threshold400=this.i400.relThreshold,threshold3000=this.i3000.relThreshold,low=this.lraLow,high=this.lraHigh;
    if(this.channels===1&&this.step.dualMono){threshold400-=this.step.panLaw;threshold3000-=this.step.panLaw;low-=this.step.panLaw;high-=this.step.panLaw;}
    let text=`Summary:\n\n  Integrated loudness:\n    I:         ${fixed(this.integratedLoudness,5,1)} LUFS\n    Threshold: ${fixed(threshold400,5,1)} LUFS\n\n  Loudness range:\n    LRA:       ${fixed(this.loudnessRange,5,1)} LU\n    Threshold: ${fixed(threshold3000,5,1)} LUFS\n    LRA low:   ${fixed(low,5,1)} LUFS\n    LRA high:  ${fixed(high,5,1)} LUFS`;
    if(this.step.peak&PEAK_MODE_SAMPLES)text+=`\n\n  Sample peak:\n    Peak:      ${fixed(this.samplePeak,5,1)} dBFS`;
    if(this.step.peak&PEAK_MODE_TRUE)text+=`\n\n  True peak:\n    Peak:      ${fixed(this.truePeak,5,1)} dBFS`;
    this.log(text,'uninit');
  }
}
/** fmax (fmaxnm): a NaN operand loses. */
const fmax=(a:number,b:number)=>Number.isNaN(a)?b:Number.isNaN(b)?a:Math.max(a,b);
/** config_audio_output's refusals (AVERROR(EINVAL) natively) and the layouts whose channel weighting is not modelled. */
export function ebur128Constraint(format:Pick<AudioPadFormat,'sampleRate'|'channels'|'channelLayout'>):void {
  if(format.sampleRate>Math.floor(INT_MAX/3)||format.sampleRate<3)throw new AudioFilterError(`ebur128 sample rate ${format.sampleRate} is outside [3, ${Math.floor(INT_MAX/3)}] (Native fails with EINVAL)`);
  if(!channelIds(format.channelLayout,format.channels))throw new AudioFilterError(`ebur128 channel weighting of the ${format.channelLayout} layout is not implemented (native-order layouts only)`);
}
/** Packed dbl samples of a frame as an aligned Float64Array. */
function doubles(frame:AudioFrameData):Float64Array {
  const plane=frame.planes[0]!,length=frame.samples*frame.channels;
  if(plane.byteLength<length*8)throw new AudioFilterError('Invalid ebur128 frame');
  return plane.byteOffset%8===0?new Float64Array(plane.buffer,plane.byteOffset,length):new Float64Array(plane.slice(0,length*8).buffer);
}
/** activate(): ff_inlink_consume_samples(nb, nb) when 100 ms framing is forced, otherwise each frame as it comes; frames pass on unchanged. */
async function* scan(step:AudioEbur128Step,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,configured:AudioPadFormat|undefined,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData> {
  let scanner:Ebur128Scanner|null=null,failed=false;
  const log=(message:string,phase:'frame'|'uninit')=>options.stepLog?.(message,phase);
  const queue:{frame:AudioFrameData;offset:number}[]=[];let queued=0,frameSize=0;
  const run=(frame:AudioFrameData):AudioFrameData=>{
    if(!frame.pts)throw new AudioFilterError('ebur128 requires frame timestamps');
    const metadata=scanner!.process(doubles(frame),frame.samples,frame.pts.value,frame.pts.timeBase,frame.metadata);
    return metadata===frame.metadata?frame:{...frame,...(metadata?{metadata}:{})};
  };
  /** take_samples: a whole head frame passes as it is; otherwise a new frame with the head's properties and its pts advanced past the samples already taken. */
  const take=(count:number):AudioFrameData=>{
    const head=queue[0]!;
    if(head.offset===0&&head.frame.samples===count){queue.shift();queued-=count;return head.frame;}
    const channels=head.frame.channels,data=new Uint8Array(count*channels*8);
    const pts=head.frame.pts?{value:head.frame.pts.value+rescaleQRounding(BigInt(head.offset),{num:1n,den:BigInt(head.frame.sampleRate)},head.frame.pts.timeBase,AV_ROUND_NEAR_INF),timeBase:head.frame.pts.timeBase}:null;
    let filled=0;
    while(filled<count){
      const entry=queue[0]!,available=entry.frame.samples-entry.offset,n=Math.min(available,count-filled);
      data.set(entry.frame.planes[0]!.subarray(entry.offset*channels*8,(entry.offset+n)*channels*8),filled*channels*8);
      filled+=n;entry.offset+=n;
      if(entry.offset===entry.frame.samples)queue.shift();
    }
    queued-=count;
    return {sampleRate:head.frame.sampleRate,channels,channelLayout:head.frame.channelLayout,sampleFormat:'dbl',samples:count,planes:[data],pts,...(head.frame.metadata?{metadata:head.frame.metadata}:{})};
  };
  try{
    for await(const input of frames){
      options.signal?.throwIfAborted();
      const target=negotiated(input.sampleFormat as AudioSampleFormat);
      if(target!=='dbl')throw new AudioFilterError(`ebur128 cannot work in ${target}`);
      const frame=input.sampleFormat==='dbl'?input:convertAudioFrame(input,'dbl',options);
      if(!scanner){scanner=new Ebur128Scanner(step,frame,log,options);frameSize=ebur128FrameSamples(step,frame.sampleRate);}
      else if(frame.sampleRate!==scanner.sampleRate||frame.channels!==scanner.channels)throw new AudioFilterError('Changing ebur128 input format');
      if(!frame.samples)continue;
      if(!frameSize){yield run(frame);continue;}
      queue.push({frame,offset:0});queued+=frame.samples;
      while(queued>=frameSize)yield run(take(frameSize));
    }
    if(!scanner&&configured)scanner=new Ebur128Scanner(step,configured,log,options);
    if(queued>0)yield run(take(queued));
  }catch(error){failed=true;throw error;}
  // uninit (nb_channels > 0: the real graph was configured), also when the consumer closes the chain after its last sample.
  finally{if(!failed&&scanner)scanner.finish();}
}
export const ebur128Formats:readonly AudioSampleFormat[]=['dbl'];
export const ebur128=defineAudioFilter<AudioEbur128Step>({
  name:'ebur128',
  examples:['ebur128','ebur128=peak=true','ebur128=metadata=1:peak=sample+true','ebur128=framelog=quiet:dualmono=1:panlaw=-6','ebur128=target=-16:scale=LU'],
  clock:true,
  retime:true,
  logs:'frame',
  parse:parseEbur128,
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>ebur128Formats,
  valuePreserving:true,
  count:(step,samples,rate)=>{
    const size=rate===undefined?0:ebur128FrameSamples(step,rate);
    return {samples,buffers:size?[size]:[],...(size?{packets:{reframe:BigInt(size)}}:{})};
  },
  constraint:()=>ebur128Constraint,
  stream:(step,frames,options,configured,negotiated)=>scan(step,frames,options,configured,negotiated),
  // The 400 ms and 3 s caches, two histograms, the framing queue and, for true peaks, swr's filter bank and its 19200-sample buffer.
  reserve(step,{sampleRate,channels}){
    let state=(Math.trunc(sampleRate*2/5)+sampleRate*3)*channels*8+2*HIST_SIZE*4+64*channels+2*HIST_SIZE*16;
    const size=ebur128FrameSamples(step,sampleRate);
    if(step.peak&PEAK_MODE_TRUE){
      // swr's bank, its postin (twice the 100 ms input), midbuf and preout (twice the 19,200 outputs each) and the filter's own buffer.
      if(sampleRate!==192000)state+=swrFilterBankBytes({filterSize:32,phaseShift:10,exactRational:true,cutoff:0},192000,sampleRate,'dblp');
      state+=(2*size+5*19200)*channels*8;
    }
    return {frames:2,buffers:size?[{samples:size,copies:2}]:[],stateBytes:BigInt(state)};
  }
});
