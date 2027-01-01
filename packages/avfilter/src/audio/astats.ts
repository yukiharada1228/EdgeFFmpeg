// SPDX-License-Identifier: LGPL-2.1-or-later
// Time-domain audio statistics adapted from pinned FFmpeg libavfilter/af_astats.c (astats_options, reset_stats, config_output, bit_depth,
// calc_entropy, calc_noise_floor, update_minmax, update_stat, update_float_stat, update_double_stat, set_meta, set_metadata, UPDATE_STATS,
// filter_channel, filter_frame, print_stats, uninit), Copyright (c) 2009 Rob Sykes and Copyright (c) 2013 Paul B Mahol.
// See ../../NOTICE-ASTATS.
// Arithmetic follows af_astats.o of the pinned darwin-arm64 reference: its five fused multiply-adds in update_stat (sigma_x2, avg_sigma_x2,
// diff1_sum_x2, min_runs, max_runs), the one in calc_entropy and the one in config_output are fused here (fma); llrint is its inlined
// frintx + saturating fcvtzs; exp, log2 and log10 are the host libsystem_m reproductions of darwin-libm.ts.
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {formatFixed} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {AudioSourceError,parseAudioSourceOptions,roundHalfEven} from '../audio-source/options.js';
import type {AudioSourceOption} from '../audio-source/options.js';
import {darwinExp,darwinLog10,darwinLog2,fma} from './darwin-libm.js';
import {AudioFilterError,defineAudioFilter,packed} from './descriptor.js';
import type {AudioFilterProcessOptions} from './descriptor.js';
import {dictSet} from './silencedetect.js';

const HISTOGRAM_SIZE=8192,HISTOGRAM_MAX=HISTOGRAM_SIZE-1;
const UINT_MAX=4294967295,INT_MAX=2147483647,DBL_MAX=Number.MAX_VALUE;
export const MEASURE_DC_OFFSET=1<<0,MEASURE_MIN_LEVEL=1<<1,MEASURE_MAX_LEVEL=1<<2,MEASURE_MIN_DIFFERENCE=1<<3,MEASURE_MAX_DIFFERENCE=1<<4,
  MEASURE_MEAN_DIFFERENCE=1<<5,MEASURE_RMS_DIFFERENCE=1<<6,MEASURE_PEAK_LEVEL=1<<7,MEASURE_RMS_LEVEL=1<<8,MEASURE_RMS_PEAK=1<<9,
  MEASURE_RMS_TROUGH=1<<10,MEASURE_CREST_FACTOR=1<<11,MEASURE_FLAT_FACTOR=1<<12,MEASURE_PEAK_COUNT=1<<13,MEASURE_BIT_DEPTH=1<<14,
  MEASURE_DYNAMIC_RANGE=1<<15,MEASURE_ZERO_CROSSINGS=1<<16,MEASURE_ZERO_CROSSINGS_RATE=1<<17,MEASURE_NUMBER_OF_SAMPLES=1<<18,
  MEASURE_NUMBER_OF_NANS=1<<19,MEASURE_NUMBER_OF_INFS=1<<20,MEASURE_NUMBER_OF_DENORMALS=1<<21,MEASURE_NOISE_FLOOR=1<<22,
  MEASURE_NOISE_FLOOR_COUNT=1<<23,MEASURE_ENTROPY=1<<24,MEASURE_ABS_PEAK_COUNT=1<<25;
const MEASURE_MINMAXPEAK=MEASURE_MIN_LEVEL|MEASURE_MAX_LEVEL|MEASURE_PEAK_LEVEL;
export interface AudioStatsStep {
  readonly name:'astats';
  /** length: the window in seconds (RMS peak/trough time constant and noise-floor window). */
  readonly length:number;
  /** metadata: lavfi.astats.* frame metadata. */
  readonly metadata:boolean;
  /** reset: frames over which the statistics accumulate before they restart; 0 never. */
  readonly reset:number;
  /** measure_perchannel and measure_overall: MEASURE_* bits as the C int fields hold them (UINT_MAX is -1). */
  readonly perChannel:number;
  readonly overall:number;
}
/** The "measure" unit in AVOption order. */
const measureConstants:readonly (readonly [string,number])[]=[
  ['none',0],['all',UINT_MAX],['Bit_depth',MEASURE_BIT_DEPTH],['Crest_factor',MEASURE_CREST_FACTOR],['DC_offset',MEASURE_DC_OFFSET],
  ['Dynamic_range',MEASURE_DYNAMIC_RANGE],['Entropy',MEASURE_ENTROPY],['Flat_factor',MEASURE_FLAT_FACTOR],['Max_difference',MEASURE_MAX_DIFFERENCE],
  ['Max_level',MEASURE_MAX_LEVEL],['Mean_difference',MEASURE_MEAN_DIFFERENCE],['Min_difference',MEASURE_MIN_DIFFERENCE],['Min_level',MEASURE_MIN_LEVEL],
  ['Noise_floor',MEASURE_NOISE_FLOOR],['Noise_floor_count',MEASURE_NOISE_FLOOR_COUNT],['Number_of_Infs',MEASURE_NUMBER_OF_INFS],
  ['Number_of_NaNs',MEASURE_NUMBER_OF_NANS],['Number_of_denormals',MEASURE_NUMBER_OF_DENORMALS],['Number_of_samples',MEASURE_NUMBER_OF_SAMPLES],
  ['Peak_count',MEASURE_PEAK_COUNT],['Peak_level',MEASURE_PEAK_LEVEL],['RMS_difference',MEASURE_RMS_DIFFERENCE],['RMS_level',MEASURE_RMS_LEVEL],
  ['RMS_peak',MEASURE_RMS_PEAK],['RMS_trough',MEASURE_RMS_TROUGH],['Zero_crossings',MEASURE_ZERO_CROSSINGS],
  ['Zero_crossings_rate',MEASURE_ZERO_CROSSINGS_RATE],['Abs_Peak_count',MEASURE_ABS_PEAK_COUNT]
];
/** astats_options in AVOption order (the positional order). */
const table:readonly AudioSourceOption[]=[
  {name:'length',field:'length',type:{kind:'double',min:0,max:10,defaultValue:0.05}},
  {name:'metadata',field:'metadata',type:{kind:'bool',defaultValue:0}},
  {name:'reset',field:'reset',type:{kind:'int',min:0,max:INT_MAX,defaultValue:0}},
  {name:'measure_perchannel',field:'measure_perchannel',type:{kind:'flags',min:0,max:UINT_MAX,defaultValue:UINT_MAX,constants:measureConstants}},
  {name:'measure_overall',field:'measure_overall',type:{kind:'flags',min:0,max:UINT_MAX,defaultValue:UINT_MAX,constants:measureConstants}}
];
/** ff_filter_opt_parse with astats_options. Expressions calling functions are refused (the evaluator's libm is not the host's). */
export function parseAstats(text:string):AudioStatsStep {
  if(text!=='astats'&&!text.startsWith('astats='))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  const args=text==='astats'?null:text.slice(7);
  if(args!==null&&/[A-Za-z_]\w*\s*\(/.test(args))throw new AudioFilterError(`astats option expressions with function calls are not implemented: ${args}`);
  let values;
  try{values=parseAudioSourceOptions('astats',table,args,'darwin-arm64');}
  catch(error){if(error instanceof AudioSourceError)throw new AudioFilterError(error.message);throw error;}
  return Object.freeze({name:'astats',length:values.length as number,metadata:values.metadata===1,reset:values.reset as number,
    perChannel:(values.measure_perchannel as number)|0,overall:(values.measure_overall as number)|0});
}
/** config_output: s->tc_samples = FFMAX(time_constant * sample_rate + .5, 1), one fmadd and a truncating fcvtzu in af_astats.o. */
export const astatsWindowSamples=(length:number,sampleRate:number):number=>Math.trunc(Math.max(fma(length,sampleRate,0.5),1));
const FFMAX=(a:number,b:number)=>a>b?a:b,FFMIN=(a:number,b:number)=>a>b?b:a,FFABS=(a:number)=>a>=0?a:-a;
const LINEAR_TO_DB=(x:number)=>darwinLog10(x)*20;
/** The host printf's %f: round-half-even on the exact binary value, and 'nan' whatever the sign bit. */
const f6=(value:number)=>Number.isNaN(value)?'nan':formatFixed(value,6);
/** set_meta's snprintf into a 128-byte buffer. */
const f6Meta=(value:number)=>f6(value).slice(0,127);
/** uint64 arithmetic converted to double (ucvtf): a difference below zero wraps. */
const u64=(value:number)=>value<0?value+2**64:value;
const TWO32=4294967296;
/** The int64 of one sample as two uint32 halves (the masks are uint64). */
let sampleHigh=0,sampleLow=0;
/** llrint as af_astats.o inlines it: frintx (round half to even) then fcvtzs, which saturates and maps NaN to 0. */
function setRounded(value:number):void {
  const r=roundHalfEven(value);
  if(Number.isNaN(r)){sampleHigh=0;sampleLow=0;}
  else if(r>=2**63){sampleHigh=0x7fffffff;sampleLow=0xffffffff;}
  else if(r< -(2**63)){sampleHigh=0x80000000;sampleLow=0;}
  else{const high=Math.floor(r/TWO32);sampleHigh=high>>>0;sampleLow=(r-high*TWO32)>>>0;}
}
const setInteger=(value:number)=>{sampleHigh=value<0?0xffffffff:0;sampleLow=value>>>0;};
class ChannelStats {
  last=Number.NaN;lastNonZero=0;minNonZero=DBL_MAX;sigmaX=0;sigmaX2=0;avgSigmaX2=0;minSigmaX2=DBL_MAX;maxSigmaX2=-DBL_MAX;
  min=DBL_MAX;max=-DBL_MAX;nmin=DBL_MAX;nmax=-DBL_MAX;minRun=0;maxRun=0;minRuns=0;maxRuns=0;minDiff=DBL_MAX;maxDiff=0;diff1Sum=0;diff1SumX2=0;absPeak=0;
  /** mask[0..3] as (high, low) uint32 pairs. */
  readonly mask=new Uint32Array(8);
  minCount=0;maxCount=0;absPeakCount=0;noiseFloorCount=0;zeroRuns=0;nbSamples=0;nbNans=0;nbInfs=0;nbDenormals=0;
  readonly winSamples:Float64Array;readonly sortedSamples:Float64Array;readonly ehistogram=new Float64Array(HISTOGRAM_SIZE);
  lastiHigh=0;lastiLow=0;sortedFront=0;sortedBack=0;winPos=0;maxIndex=0;noiseFloor=Number.NaN;entropy=0;
  constructor(tcSamples:number){this.winSamples=new Float64Array(tcSamples);this.sortedSamples=new Float64Array(tcSamples);}
  /** reset_stats for one channel (last_non_zero, lasti and max_index survive, as in C). */
  reset():void {
    this.min=this.nmin=this.minSigmaX2=DBL_MAX;this.max=this.nmax=this.maxSigmaX2=-DBL_MAX;this.absPeak=0;this.minNonZero=DBL_MAX;this.minDiff=DBL_MAX;
    this.maxDiff=0;this.sigmaX=0;this.sigmaX2=0;this.avgSigmaX2=0;this.minRun=0;this.maxRun=0;this.minRuns=0;this.maxRuns=0;this.diff1Sum=0;this.diff1SumX2=0;
    this.mask.fill(0);this.mask[4]=0xffffffff;this.mask[5]=0xffffffff;
    this.minCount=0;this.maxCount=0;this.absPeakCount=0;this.zeroRuns=0;this.nbSamples=0;this.nbNans=0;this.nbInfs=0;this.nbDenormals=0;
    this.last=Number.NaN;this.noiseFloor=Number.NaN;this.noiseFloorCount=0;this.entropy=0;this.winPos=0;this.sortedFront=0;this.sortedBack=0;
    this.winSamples.fill(0);this.ehistogram.fill(0);this.sortedSamples.fill(-1);
  }
}
/** bit_depth: set bits of mask[0], mask[1] and mask[3] below maxbitdepth, and maxbitdepth less the trailing zeros of mask[1] & ~mask[2]. */
export function bitDepth(mask:Uint32Array,maxBitDepth:number):[number,number,number,number] {
  const bit=(high:number,low:number,i:number)=>(i<32?low>>>i:high>>>(i-32))&1;
  const depth:[number,number,number,number]=[0,0,maxBitDepth,0];
  for(let i=0;i<maxBitDepth;i++){depth[0]+=bit(mask[0]!,mask[1]!,i);depth[1]+=bit(mask[2]!,mask[3]!,i);depth[3]+=bit(mask[6]!,mask[7]!,i);}
  const high=(mask[2]!&~mask[4]!)>>>0,low=(mask[3]!&~mask[5]!)>>>0;
  for(let i=0;i<maxBitDepth&&!bit(high,low,i);i++)depth[2]--;
  return depth;
}
/** calc_entropy: -sum(entry * log2(entry)) / log2(8192) over the entries above 1e-8, accumulated by fmadd and divided by -13. */
function calcEntropy(p:ChannelStats):number {
  let entropy=0;
  for(let i=0;i<HISTOGRAM_SIZE;i++){
    const entry=p.ehistogram[i]!/p.nbSamples;
    if(entry>1e-8)entropy=fma(entry,darwinLog2(entry),entropy);
  }
  return entropy/-13;
}
/** calc_noise_floor: the running maximum of |x| over the window as a monotonic deque in ss (-1.0 marks a free slot). */
function calcNoiseFloor(ss:Float64Array,x:number,px:number,n:number,p:ChannelStats):number {
  const ax=Math.abs(x);
  let front=p.sortedFront,back=p.sortedBack,empty=front===back&&ss[front]===-1.0;
  if(!empty&&Math.abs(px)===ss[front]){
    ss[front]=-1.0;
    if(back!==front){front--;if(front<0)front=n-1;}
    empty=front===back;
  }
  if(!empty&&ax>=ss[front]!){
    for(;;){
      ss[front]=-1.0;
      if(back===front){empty=true;break;}
      front--;if(front<0)front=n-1;
    }
  }
  while(!empty&&ax>=ss[back]!){
    ss[back]=-1.0;
    if(back===front){empty=true;break;}
    back++;if(back>=n)back=0;
  }
  if(!empty){back--;if(back<0)back=n-1;}
  ss[back]=ax;
  const r=ss[front]!;
  p.sortedFront=front;p.sortedBack=back;
  return r;
}
/**
 * The AudioStatsContext of one configured astats instance: config_output's window, exp() decay and format facts, filter_frame's reset
 * counting, the per-sample update_stat (or update_minmax when only Min/Max/Peak level are measured), set_metadata and print_stats.
 */
export class AudioStatistics {
  private readonly chstats:ChannelStats[];
  private readonly tcSamples:number;private readonly mult:number;private readonly maxBitDepth:number;
  private readonly isFloat:boolean;private readonly isDouble:boolean;private readonly format:AudioSampleFormat;
  private used=false;private nbFrames=0;
  constructor(private readonly step:AudioStatsStep,readonly channels:number,sampleRate:number,format:AudioSampleFormat){
    const base=packed(format);
    if(base!=='s16'&&base!=='s32'&&base!=='flt'&&base!=='dbl')throw new AudioFilterError(`astats cannot work in ${format}`);
    this.format=format;
    this.tcSamples=astatsWindowSamples(step.length,sampleRate);
    this.chstats=Array.from({length:channels},()=>new ChannelStats(this.tcSamples));
    this.mult=darwinExp(-1/step.length/sampleRate);
    this.maxBitDepth=({s16:2,s32:4,flt:4,dbl:8} as const)[base]*8;
    this.isDouble=base==='dbl';this.isFloat=base==='flt';
    for(const p of this.chstats)p.reset();
  }
  private updateStat(p:ChannelStats,d:number,nd:number):void {
    const absD=d>=0?d:-d;
    if(p.absPeak<absD){p.absPeak=absD;p.absPeakCount=1;}
    else if(p.absPeak===absD)p.absPeakCount++;
    if(d<p.min){p.min=d;p.nmin=nd;p.minRun=1;p.minRuns=0;p.minCount=1;}
    else if(d===p.min){p.minCount++;p.minRun=d===p.last?p.minRun+1:1;}
    else if(p.last===p.min)p.minRuns=fma(p.minRun,p.minRun,p.minRuns);
    if(d!==0&&FFABS(d)<p.minNonZero)p.minNonZero=FFABS(d);
    if(d>p.max){p.max=d;p.nmax=nd;p.maxRun=1;p.maxRuns=0;p.maxCount=1;}
    else if(d===p.max){p.maxCount++;p.maxRun=d===p.last?p.maxRun+1:1;}
    else if(p.last===p.max)p.maxRuns=fma(p.maxRun,p.maxRun,p.maxRuns);
    if(d!==0){
      // FFSIGN(x) is (x > 0 ? 1 : -1): a NaN counts as negative.
      if((d>0)!==(p.lastNonZero>0))p.zeroRuns++;
      p.lastNonZero=d;
    }
    p.sigmaX+=nd;
    p.sigmaX2=fma(nd,nd,p.sigmaX2);
    p.avgSigmaX2=fma(p.avgSigmaX2,this.mult,nd*((1.0-this.mult)*nd));
    const mask=p.mask,lastValid=!Number.isNaN(p.last);
    if(lastValid){
      const difference=d-p.last,absolute=Math.abs(difference);
      p.minDiff=FFMIN(p.minDiff,absolute);p.maxDiff=FFMAX(p.maxDiff,absolute);
      p.diff1Sum+=absolute;p.diff1SumX2=fma(difference,difference,p.diff1SumX2);
    }
    let absHigh=sampleHigh,absLow=sampleLow;
    if(sampleHigh&0x80000000){absLow=(~sampleLow+1)>>>0;absHigh=(~sampleHigh+(absLow===0?1:0))>>>0;}
    mask[0]=mask[0]!|absHigh;mask[1]=mask[1]!|absLow;mask[2]=mask[2]!|sampleHigh;mask[3]=mask[3]!|sampleLow;mask[4]=mask[4]!&sampleHigh;mask[5]=mask[5]!&sampleLow;
    if(lastValid){mask[6]=mask[6]!|(sampleHigh^p.lastiHigh);mask[7]=mask[7]!|(sampleLow^p.lastiLow);}
    p.lastiHigh=sampleHigh;p.lastiLow=sampleLow;p.last=d;
    const drop=p.winSamples[p.winPos]!;
    p.winSamples[p.winPos]=nd;
    // av_clipd compiles to fmaxnm/fminnm (a NaN becomes 0); lrint is frintx + fcvtzs.
    const magnitude=Math.min(Math.max(nd>=0?nd:-nd,0)||0,1),index=Math.min(Math.max(roundHalfEven(magnitude*HISTOGRAM_MAX),0),HISTOGRAM_MAX);
    p.maxIndex=FFMAX(p.maxIndex,index);
    p.ehistogram[index]!++;
    p.winPos++;
    if(p.winPos>=this.tcSamples)p.winPos=0;
    if(p.nbSamples>=this.tcSamples){p.maxSigmaX2=FFMAX(p.maxSigmaX2,p.avgSigmaX2);p.minSigmaX2=FFMIN(p.minSigmaX2,p.avgSigmaX2);}
    p.nbSamples++;
    const noiseFloor=calcNoiseFloor(p.sortedSamples,nd,drop,this.tcSamples,p);
    if(p.nbSamples>=this.tcSamples){
      if(Number.isNaN(p.noiseFloor)){p.noiseFloor=noiseFloor;p.noiseFloorCount=1;}
      else if(noiseFloor<p.noiseFloor){p.noiseFloor=noiseFloor;p.noiseFloorCount=1;}
      else if(noiseFloor===p.noiseFloor)p.noiseFloorCount++;
    }
  }
  /** fpclassify counts: update_float_stat sees the float sample, update_double_stat the double one. */
  private classify(p:ChannelStats,d:number,smallest:number):void {
    if(Number.isNaN(d))p.nbNans++;
    else if(!Number.isFinite(d))p.nbInfs++;
    else if(d!==0&&Math.abs(d)<smallest)p.nbDenormals++;
  }
  /** filter_frame: reset counting, `used`, filter_channel over every channel, then set_metadata when metadata=1. Returns the frame's
   * metadata entries (the incoming ones with lavfi.astats.* set in av_dict_set order), or undefined when metadata=0. */
  process(frame:AudioFrameData,incoming:Readonly<Record<string,string>>|undefined):[string,string][]|undefined {
    const step=this.step;
    if(frame.channels!==this.channels)throw new AudioFilterError('astats frame channel count changed');
    if(step.reset>0){
      if(this.nbFrames>=step.reset){for(const p of this.chstats)p.reset();this.nbFrames=0;}
      this.nbFrames++;
    }
    if(!this.used)this.used=frame.samples>0;
    this.filterChannels(frame);
    if(!step.metadata)return undefined;
    const entries=Object.entries(incoming??{});
    this.setMetadata(entries);
    return entries;
  }
  private filterChannels(frame:AudioFrameData):void {
    const base=packed(this.format),planar=this.format!==base,channels=this.channels,samples=frame.samples;
    const width=base==='s16'?2:base==='dbl'?8:4,full=((this.step.overall|this.step.perChannel)&~MEASURE_MINMAXPEAK)!==0;
    for(let c=0;c<channels;c++){
      const p=this.chstats[c]!,plane=planar?frame.planes[c]:frame.planes[0],stride=planar?1:channels,offset=planar?0:c;
      if(!plane||plane.byteLength<(planar?samples:samples*channels)*width)throw new AudioFilterError('astats frame plane is shorter than its samples');
      const view=new DataView(plane.buffer,plane.byteOffset,plane.byteLength);
      for(let n=0;n<samples;n++){
        const at=(offset+n*stride)*width;
        if(base==='s16'){
          const x=view.getInt16(at,true);
          if(full){setInteger(x);this.updateStat(p,x,x/32767);}else this.updateMinMax(p,x);
        }else if(base==='s32'){
          const x=view.getInt32(at,true);
          if(full){setInteger(x);this.updateStat(p,x,x/2147483647);}else this.updateMinMax(p,x);
        }else if(base==='flt'){
          const x=view.getFloat32(at,true);
          if(full){setRounded(Math.fround(x*2147483648));this.updateStat(p,x,x);this.classify(p,x,2**-126);}else this.updateMinMax(p,x);
        }else{
          const x=view.getFloat64(at,true);
          if(full){setRounded(x*2**63);this.updateStat(p,x,x);this.classify(p,x,2**-1022);}else this.updateMinMax(p,x);
        }
      }
      // UPDATE_STATS' channel_func of the min/max-only loop: nmin and nmax follow min and max, normalized for integer formats.
      if(!full){
        const scale=base==='s16'?32767:base==='s32'?2147483647:1;
        p.nmin=scale===1?p.min:p.min/scale;p.nmax=scale===1?p.max:p.max/scale;
      }
    }
  }
  private updateMinMax(p:ChannelStats,d:number):void {
    if(d<p.min)p.min=d;
    if(d>p.max)p.max=d;
  }
  private setMetadata(entries:[string,string][]):void {
    const step=this.step,perChannel=step.perChannel,overall=step.overall,channels=this.channels,floating=this.isFloat||this.isDouble;
    const set=(chan:number,key:string,value:number)=>dictSet(entries,chan?`lavfi.astats.${chan}.${key}`:`lavfi.astats.${key}`,f6Meta(value));
    let minCount=0,maxCount=0,nbSamples=0,noiseFloorCount=0,nbNans=0,nbInfs=0,nbDenormals=0,absPeakCount=0;
    let minRuns=0,maxRuns=0,min=DBL_MAX,max=-DBL_MAX,minDiff=DBL_MAX,maxDiff=0,nmin=DBL_MAX,nmax=-DBL_MAX,maxSigmaX=0,diff1Sum=0,diff1SumX2=0,
      sigmaX2=0,noiseFloor=0,entropy=0,minSigmaX2=DBL_MAX,maxSigmaX2=-DBL_MAX;
    const mask=new Uint32Array(8);mask[4]=0xffffffff;mask[5]=0xffffffff;
    for(let c=0;c<channels;c++){
      const p=this.chstats[c]!;
      if(p.nbSamples<this.tcSamples)p.minSigmaX2=p.maxSigmaX2=p.sigmaX2/p.nbSamples;
      min=FFMIN(min,p.min);max=FFMAX(max,p.max);nmin=FFMIN(nmin,p.nmin);nmax=FFMAX(nmax,p.nmax);
      minDiff=FFMIN(minDiff,p.minDiff);maxDiff=FFMAX(maxDiff,p.maxDiff);
      diff1Sum+=p.diff1Sum;diff1SumX2+=p.diff1SumX2;
      minSigmaX2=FFMIN(minSigmaX2,p.minSigmaX2);maxSigmaX2=FFMAX(maxSigmaX2,p.maxSigmaX2);
      sigmaX2+=p.sigmaX2;noiseFloor=FFMAX(noiseFloor,p.noiseFloor);noiseFloorCount+=p.noiseFloorCount;
      p.entropy=calcEntropy(p);entropy+=p.entropy;
      minCount+=p.minCount;maxCount+=p.maxCount;absPeakCount+=p.absPeakCount;minRuns+=p.minRuns;maxRuns+=p.maxRuns;
      for(let i=0;i<8;i++)mask[i]=i===4||i===5?mask[i]!&p.mask[i]!:mask[i]!|p.mask[i]!;
      nbSamples+=p.nbSamples;nbNans+=p.nbNans;nbInfs+=p.nbInfs;nbDenormals+=p.nbDenormals;
      if(Math.abs(p.sigmaX)>Math.abs(maxSigmaX))maxSigmaX=p.sigmaX;
      const chan=c+1;
      if(perChannel&MEASURE_DC_OFFSET)set(chan,'DC_offset',p.sigmaX/p.nbSamples);
      if(perChannel&MEASURE_MIN_LEVEL)set(chan,'Min_level',p.min);
      if(perChannel&MEASURE_MAX_LEVEL)set(chan,'Max_level',p.max);
      if(perChannel&MEASURE_MIN_DIFFERENCE)set(chan,'Min_difference',p.minDiff);
      if(perChannel&MEASURE_MAX_DIFFERENCE)set(chan,'Max_difference',p.maxDiff);
      if(perChannel&MEASURE_MEAN_DIFFERENCE)set(chan,'Mean_difference',p.diff1Sum/u64(p.nbSamples-1));
      if(perChannel&MEASURE_RMS_DIFFERENCE)set(chan,'RMS_difference',Math.sqrt(p.diff1SumX2/u64(p.nbSamples-1)));
      if(perChannel&MEASURE_PEAK_LEVEL)set(chan,'Peak_level',LINEAR_TO_DB(FFMAX(-p.nmin,p.nmax)));
      if(perChannel&MEASURE_RMS_LEVEL)set(chan,'RMS_level',LINEAR_TO_DB(Math.sqrt(p.sigmaX2/p.nbSamples)));
      if(perChannel&MEASURE_RMS_PEAK)set(chan,'RMS_peak',LINEAR_TO_DB(Math.sqrt(p.maxSigmaX2)));
      if(perChannel&MEASURE_RMS_TROUGH)set(chan,'RMS_trough',LINEAR_TO_DB(Math.sqrt(p.minSigmaX2)));
      // A NaN sigma_x2 is true in C.
      if(perChannel&MEASURE_CREST_FACTOR)set(chan,'Crest_factor',p.sigmaX2!==0?FFMAX(-p.min,p.max)/Math.sqrt(p.sigmaX2/p.nbSamples):1);
      if(perChannel&MEASURE_FLAT_FACTOR)set(chan,'Flat_factor',LINEAR_TO_DB((p.minRuns+p.maxRuns)/(p.minCount+p.maxCount)));
      if(perChannel&MEASURE_PEAK_COUNT)set(chan,'Peak_count',Math.fround(p.minCount+p.maxCount));
      // Upstream writes Abs_Peak_count under the Peak_count key, replacing the value above.
      if(perChannel&MEASURE_ABS_PEAK_COUNT)set(chan,'Peak_count',p.absPeakCount);
      if(perChannel&MEASURE_NOISE_FLOOR)set(chan,'Noise_floor',LINEAR_TO_DB(p.noiseFloor));
      if(perChannel&MEASURE_NOISE_FLOOR_COUNT)set(chan,'Noise_floor_count',p.noiseFloorCount);
      if(perChannel&MEASURE_ENTROPY)set(chan,'Entropy',p.entropy);
      if(perChannel&MEASURE_BIT_DEPTH){
        const depth=bitDepth(p.mask,this.maxBitDepth);
        set(chan,'Bit_depth',depth[0]);set(chan,'Bit_depth2',depth[1]);set(chan,'Bit_depth3',depth[2]);set(chan,'Bit_depth4',depth[3]);
      }
      if(perChannel&MEASURE_DYNAMIC_RANGE)set(chan,'Dynamic_range',LINEAR_TO_DB(2*FFMAX(FFABS(p.min),FFABS(p.max))/p.minNonZero));
      if(perChannel&MEASURE_ZERO_CROSSINGS)set(chan,'Zero_crossings',p.zeroRuns);
      if(perChannel&MEASURE_ZERO_CROSSINGS_RATE)set(chan,'Zero_crossings_rate',p.zeroRuns/p.nbSamples);
      if(floating&&perChannel&MEASURE_NUMBER_OF_NANS)set(chan,'Number of NaNs',p.nbNans);
      if(floating&&perChannel&MEASURE_NUMBER_OF_INFS)set(chan,'Number of Infs',p.nbInfs);
      if(floating&&perChannel&MEASURE_NUMBER_OF_DENORMALS)set(chan,'Number of denormals',p.nbDenormals);
    }
    const perChannelCount=Math.trunc(nbSamples/channels);
    if(overall&MEASURE_DC_OFFSET)set(0,'Overall.DC_offset',maxSigmaX/perChannelCount);
    if(overall&MEASURE_MIN_LEVEL)set(0,'Overall.Min_level',min);
    if(overall&MEASURE_MAX_LEVEL)set(0,'Overall.Max_level',max);
    if(overall&MEASURE_MIN_DIFFERENCE)set(0,'Overall.Min_difference',minDiff);
    if(overall&MEASURE_MAX_DIFFERENCE)set(0,'Overall.Max_difference',maxDiff);
    if(overall&MEASURE_MEAN_DIFFERENCE)set(0,'Overall.Mean_difference',diff1Sum/u64(nbSamples-channels));
    if(overall&MEASURE_RMS_DIFFERENCE)set(0,'Overall.RMS_difference',Math.sqrt(diff1SumX2/u64(nbSamples-channels)));
    if(overall&MEASURE_PEAK_LEVEL)set(0,'Overall.Peak_level',LINEAR_TO_DB(FFMAX(-nmin,nmax)));
    if(overall&MEASURE_RMS_LEVEL)set(0,'Overall.RMS_level',LINEAR_TO_DB(Math.sqrt(sigmaX2/nbSamples)));
    if(overall&MEASURE_RMS_PEAK)set(0,'Overall.RMS_peak',LINEAR_TO_DB(Math.sqrt(maxSigmaX2)));
    if(overall&MEASURE_RMS_TROUGH)set(0,'Overall.RMS_trough',LINEAR_TO_DB(Math.sqrt(minSigmaX2)));
    if(overall&MEASURE_FLAT_FACTOR)set(0,'Overall.Flat_factor',LINEAR_TO_DB((minRuns+maxRuns)/(minCount+maxCount)));
    if(overall&MEASURE_PEAK_COUNT)set(0,'Overall.Peak_count',Math.fround(minCount+maxCount)/channels);
    if(overall&MEASURE_ABS_PEAK_COUNT)set(0,'Overall.Abs_Peak_count',Math.fround(absPeakCount)/channels);
    if(overall&MEASURE_NOISE_FLOOR)set(0,'Overall.Noise_floor',LINEAR_TO_DB(noiseFloor));
    if(overall&MEASURE_NOISE_FLOOR_COUNT)set(0,'Overall.Noise_floor_count',noiseFloorCount/channels);
    if(overall&MEASURE_ENTROPY)set(0,'Overall.Entropy',entropy/channels);
    if(overall&MEASURE_BIT_DEPTH){
      const depth=bitDepth(mask,this.maxBitDepth);
      set(0,'Overall.Bit_depth',depth[0]);set(0,'Overall.Bit_depth2',depth[1]);set(0,'Overall.Bit_depth3',depth[2]);set(0,'Overall.Bit_depth4',depth[3]);
    }
    if(overall&MEASURE_NUMBER_OF_SAMPLES)set(0,'Overall.Number_of_samples',perChannelCount);
    // uint64 / (float) channels divides in float.
    if(floating&&overall&MEASURE_NUMBER_OF_NANS)set(0,'Number of NaNs',Math.fround(Math.fround(nbNans)/channels));
    if(floating&&overall&MEASURE_NUMBER_OF_INFS)set(0,'Number of Infs',Math.fround(Math.fround(nbInfs)/channels));
    if(floating&&overall&MEASURE_NUMBER_OF_DENORMALS)set(0,'Number of denormals',Math.fround(Math.fround(nbDenormals)/channels));
  }
  /** print_stats: the av_log(AV_LOG_INFO) lines without their newline. */
  lines():readonly string[] {
    const step=this.step,perChannel=step.perChannel,overall=step.overall,channels=this.channels,floating=this.isFloat||this.isDouble,lines:string[]=[];
    let minCount=0,maxCount=0,nbSamples=0,noiseFloorCount=0,nbNans=0,nbInfs=0,nbDenormals=0,absPeakCount=0;
    let minRuns=0,maxRuns=0,min=DBL_MAX,max=-DBL_MAX,minDiff=DBL_MAX,maxDiff=0,nmin=DBL_MAX,nmax=-DBL_MAX,maxSigmaX=0,diff1SumX2=0,diff1Sum=0,
      sigmaX2=0,noiseFloor=0,entropy=0,minSigmaX2=DBL_MAX,maxSigmaX2=-DBL_MAX;
    const mask=new Uint32Array(8);mask[4]=0xffffffff;mask[5]=0xffffffff;
    for(let c=0;c<channels;c++){
      const p=this.chstats[c]!;
      if(p.nbSamples===0&&!this.used)continue;
      if(p.nbSamples<this.tcSamples)p.minSigmaX2=p.maxSigmaX2=p.sigmaX2/p.nbSamples;
      min=FFMIN(min,p.min);max=FFMAX(max,p.max);nmin=FFMIN(nmin,p.nmin);nmax=FFMAX(nmax,p.nmax);
      minDiff=FFMIN(minDiff,p.minDiff);maxDiff=FFMAX(maxDiff,p.maxDiff);
      diff1SumX2+=p.diff1SumX2;diff1Sum+=p.diff1Sum;
      minSigmaX2=FFMIN(minSigmaX2,p.minSigmaX2);maxSigmaX2=FFMAX(maxSigmaX2,p.maxSigmaX2);
      sigmaX2+=p.sigmaX2;noiseFloor=FFMAX(noiseFloor,p.noiseFloor);
      p.entropy=calcEntropy(p);entropy+=p.entropy;
      minCount+=p.minCount;maxCount+=p.maxCount;absPeakCount+=p.absPeakCount;noiseFloorCount+=p.noiseFloorCount;minRuns+=p.minRuns;maxRuns+=p.maxRuns;
      for(let i=0;i<8;i++)mask[i]=i===4||i===5?mask[i]!&p.mask[i]!:mask[i]!|p.mask[i]!;
      nbSamples+=p.nbSamples;nbNans+=p.nbNans;nbInfs+=p.nbInfs;nbDenormals+=p.nbDenormals;
      if(Math.abs(p.sigmaX)>Math.abs(maxSigmaX))maxSigmaX=p.sigmaX;
      if(perChannel!==0)lines.push(`Channel: ${c+1}`);
      if(perChannel&MEASURE_DC_OFFSET)lines.push(`DC offset: ${f6(p.sigmaX/p.nbSamples)}`);
      if(perChannel&MEASURE_MIN_LEVEL)lines.push(`Min level: ${f6(p.min)}`);
      if(perChannel&MEASURE_MAX_LEVEL)lines.push(`Max level: ${f6(p.max)}`);
      if(perChannel&MEASURE_MIN_DIFFERENCE)lines.push(`Min difference: ${f6(p.minDiff)}`);
      if(perChannel&MEASURE_MAX_DIFFERENCE)lines.push(`Max difference: ${f6(p.maxDiff)}`);
      if(perChannel&MEASURE_MEAN_DIFFERENCE)lines.push(`Mean difference: ${f6(p.diff1Sum/u64(p.nbSamples-1))}`);
      if(perChannel&MEASURE_RMS_DIFFERENCE)lines.push(`RMS difference: ${f6(Math.sqrt(p.diff1SumX2/u64(p.nbSamples-1)))}`);
      if(perChannel&MEASURE_PEAK_LEVEL)lines.push(`Peak level dB: ${f6(LINEAR_TO_DB(FFMAX(-p.nmin,p.nmax)))}`);
      if(perChannel&MEASURE_RMS_LEVEL)lines.push(`RMS level dB: ${f6(LINEAR_TO_DB(Math.sqrt(p.sigmaX2/p.nbSamples)))}`);
      if(perChannel&MEASURE_RMS_PEAK)lines.push(`RMS peak dB: ${f6(LINEAR_TO_DB(Math.sqrt(p.maxSigmaX2)))}`);
      if(perChannel&MEASURE_RMS_TROUGH&&p.minSigmaX2!==1)lines.push(`RMS through dB: ${f6(LINEAR_TO_DB(Math.sqrt(p.minSigmaX2)))}`);
      if(perChannel&MEASURE_CREST_FACTOR)lines.push(`Crest factor: ${f6(p.sigmaX2!==0?FFMAX(-p.nmin,p.nmax)/Math.sqrt(p.sigmaX2/p.nbSamples):1)}`);
      if(perChannel&MEASURE_FLAT_FACTOR)lines.push(`Flat factor: ${f6(LINEAR_TO_DB((p.minRuns+p.maxRuns)/(p.minCount+p.maxCount)))}`);
      if(perChannel&MEASURE_PEAK_COUNT)lines.push(`Peak count: ${p.minCount+p.maxCount}`);
      if(perChannel&MEASURE_ABS_PEAK_COUNT)lines.push(`Abs Peak count: ${p.absPeakCount}`);
      if(perChannel&MEASURE_NOISE_FLOOR)lines.push(`Noise floor dB: ${f6(LINEAR_TO_DB(p.noiseFloor))}`);
      if(perChannel&MEASURE_NOISE_FLOOR_COUNT)lines.push(`Noise floor count: ${p.noiseFloorCount}`);
      if(perChannel&MEASURE_ENTROPY)lines.push(`Entropy: ${f6(p.entropy)}`);
      if(perChannel&MEASURE_BIT_DEPTH)lines.push(`Bit depth: ${bitDepth(p.mask,this.maxBitDepth).join('/')}`);
      if(perChannel&MEASURE_DYNAMIC_RANGE)lines.push(`Dynamic range: ${f6(LINEAR_TO_DB(2*FFMAX(FFABS(p.min),FFABS(p.max))/p.minNonZero))}`);
      if(perChannel&MEASURE_ZERO_CROSSINGS)lines.push(`Zero crossings: ${p.zeroRuns}`);
      if(perChannel&MEASURE_ZERO_CROSSINGS_RATE)lines.push(`Zero crossings rate: ${f6(p.zeroRuns/p.nbSamples)}`);
      if(floating&&perChannel&MEASURE_NUMBER_OF_NANS)lines.push(`Number of NaNs: ${p.nbNans}`);
      if(floating&&perChannel&MEASURE_NUMBER_OF_INFS)lines.push(`Number of Infs: ${p.nbInfs}`);
      if(floating&&perChannel&MEASURE_NUMBER_OF_DENORMALS)lines.push(`Number of denormals: ${p.nbDenormals}`);
    }
    if(nbSamples===0&&!this.used)return Object.freeze(lines);
    const perChannelCount=Math.trunc(nbSamples/channels);
    if(overall!==0)lines.push('Overall');
    if(overall&MEASURE_DC_OFFSET)lines.push(`DC offset: ${f6(maxSigmaX/perChannelCount)}`);
    if(overall&MEASURE_MIN_LEVEL)lines.push(`Min level: ${f6(min)}`);
    if(overall&MEASURE_MAX_LEVEL)lines.push(`Max level: ${f6(max)}`);
    if(overall&MEASURE_MIN_DIFFERENCE)lines.push(`Min difference: ${f6(minDiff)}`);
    if(overall&MEASURE_MAX_DIFFERENCE)lines.push(`Max difference: ${f6(maxDiff)}`);
    if(overall&MEASURE_MEAN_DIFFERENCE)lines.push(`Mean difference: ${f6(diff1Sum/u64(nbSamples-channels))}`);
    if(overall&MEASURE_RMS_DIFFERENCE)lines.push(`RMS difference: ${f6(Math.sqrt(diff1SumX2/u64(nbSamples-channels)))}`);
    if(overall&MEASURE_PEAK_LEVEL)lines.push(`Peak level dB: ${f6(LINEAR_TO_DB(FFMAX(-nmin,nmax)))}`);
    if(overall&MEASURE_RMS_LEVEL)lines.push(`RMS level dB: ${f6(LINEAR_TO_DB(Math.sqrt(sigmaX2/nbSamples)))}`);
    if(overall&MEASURE_RMS_PEAK)lines.push(`RMS peak dB: ${f6(LINEAR_TO_DB(Math.sqrt(maxSigmaX2)))}`);
    if(overall&MEASURE_RMS_TROUGH&&minSigmaX2!==1)lines.push(`RMS through dB: ${f6(LINEAR_TO_DB(Math.sqrt(minSigmaX2)))}`);
    if(overall&MEASURE_FLAT_FACTOR)lines.push(`Flat factor: ${f6(LINEAR_TO_DB((minRuns+maxRuns)/(minCount+maxCount)))}`);
    if(overall&MEASURE_PEAK_COUNT)lines.push(`Peak count: ${f6((minCount+maxCount)/channels)}`);
    if(overall&MEASURE_ABS_PEAK_COUNT)lines.push(`Abs Peak count: ${f6(absPeakCount/channels)}`);
    if(overall&MEASURE_NOISE_FLOOR)lines.push(`Noise floor dB: ${f6(LINEAR_TO_DB(noiseFloor))}`);
    if(overall&MEASURE_NOISE_FLOOR_COUNT)lines.push(`Noise floor count: ${f6(noiseFloorCount/channels)}`);
    if(overall&MEASURE_ENTROPY)lines.push(`Entropy: ${f6(entropy/channels)}`);
    if(overall&MEASURE_BIT_DEPTH)lines.push(`Bit depth: ${bitDepth(mask,this.maxBitDepth).join('/')}`);
    if(overall&MEASURE_NUMBER_OF_SAMPLES)lines.push(`Number of samples: ${perChannelCount}`);
    if(floating&&overall&MEASURE_NUMBER_OF_NANS)lines.push(`Number of NaNs: ${f6(Math.fround(Math.fround(nbNans)/channels))}`);
    if(floating&&overall&MEASURE_NUMBER_OF_INFS)lines.push(`Number of Infs: ${f6(Math.fround(Math.fround(nbInfs)/channels))}`);
    if(floating&&overall&MEASURE_NUMBER_OF_DENORMALS)lines.push(`Number of denormals: ${f6(Math.fround(Math.fround(nbDenormals)/channels))}`);
    return Object.freeze(lines);
  }
}
async function* measure(step:AudioStatsStep,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData> {
  let statistics:AudioStatistics|null=null,failed=false;
  try{
    for await(const input of frames){
      options.signal?.throwIfAborted();
      const target=negotiated(input.sampleFormat as AudioSampleFormat),frame=input.sampleFormat===target?input:convertAudioFrame(input,target,options);
      // config_output runs once the link is configured: the first frame carries its rate, channels and negotiated format.
      statistics??=new AudioStatistics(step,frame.channels,frame.sampleRate,target);
      const entries=statistics.process(frame,frame.metadata);
      // AVFILTER_FLAG_METADATA_ONLY: samples pass on unchanged; metadata=1 adds lavfi.astats.* to the frame.
      yield entries?{...frame,metadata:Object.freeze(Object.fromEntries(entries))}:frame;
    }
  }catch(error){failed=true;throw error;}
  // uninit prints only for a configured instance (nb_channels > 0), also when the consumer closes the chain after its last sample.
  finally{if(!failed&&statistics)for(const line of statistics.lines())options.stepLog?.(line,'uninit');}
}
/** FILTER_SAMPLEFMTS order; s64/s64p are listed so negotiation merges like Native, and a pick of either fails explicitly. */
export const astatsFormats=['s16','s16p','s32','s32p','s64','s64p','flt','fltp','dbl','dblp'] as const;
export const astats=defineAudioFilter<AudioStatsStep>({
  name:'astats',
  examples:['astats','astats=metadata=1:reset=3','astats=measure_perchannel=none','astats=length=0.1:measure_overall=Peak_level+RMS_level','astats=0.02:1:2:DC_offset'],
  // reset and metadata follow Native's frame boundaries: like ebur128, the step declares clock and retime so the PCM path feeds Native
  // input frames (its timestamps pass through unchanged).
  clock:true,
  retime:true,
  logs:'uninit',
  parse:parseAstats,
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>astatsFormats,
  valuePreserving:true,
  count:(_step,samples)=>({samples,buffers:[]}),
  stream:(step,frames,options,_configured,negotiated)=>measure(step,frames,options,negotiated),
  // A converted frame in flight; per channel the two window arrays, the 8192-entry histogram and the scalar state.
  reserve(step,{sampleRate,channels}){
    const window=astatsWindowSamples(step.length,sampleRate);
    return {frames:1,buffers:[],stateBytes:BigInt(channels)*BigInt(2*window*8+HISTOGRAM_SIZE*8+512)};
  }
});
