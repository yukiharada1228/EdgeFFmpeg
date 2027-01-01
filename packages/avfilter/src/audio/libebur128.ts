// SPDX-License-Identifier: LGPL-2.1-or-later
// BS.1770 loudness state adapted from pinned FFmpeg libavfilter/ebur128.c (ebur128_init_filter, ebur128_init_channel_map, init_histogram,
// ff_ebur128_init, ebur128_filter_double, ebur128_calc_gating_block, ebur128_add_frames_planar_double, ebur128_calc_relative_threshold,
// ebur128_gated_loudness, ff_ebur128_relative_threshold, ff_ebur128_loudness_global, ff_ebur128_loudness_shortterm,
// ff_ebur128_loudness_range_multiple, ff_ebur128_sample_peak, ff_ebur128_set_channel), Copyright (c) 2011 Jan Kokemüller, itself based
// on libebur128 (MIT). See ../../NOTICE-LOUDNORM.
// Arithmetic follows ebur128.o of the pinned darwin-arm64 reference: every fused multiply-add of the object code is a fused operation
// here (fma), the vectorised histogram sums multiply and add separately, and libm calls are darwin-libm.ts reproductions.
import {darwinExp10,darwinLog10,darwinTan,fma} from './darwin-libm.js';

/** FF_EBUR128_MODE_* bits. */
export const EBUR128_MODE_M=1,EBUR128_MODE_S=(1<<1)|EBUR128_MODE_M,EBUR128_MODE_I=(1<<2)|EBUR128_MODE_M,EBUR128_MODE_LRA=(1<<3)|EBUR128_MODE_S,EBUR128_MODE_SAMPLE_PEAK=(1<<4)|EBUR128_MODE_M;
/** enum channel values the port uses. */
const UNUSED=0,LEFT=1,RIGHT=2,CENTER=3,LEFT_SURROUND=4,RIGHT_SURROUND=5;
export const EBUR128_DUAL_MONO=6;
const view=new DataView(new ArrayBuffer(8));
const fromHex=(hex:string)=>{view.setBigUint64(0,BigInt(`0x${hex}`));return view.getFloat64(0);};
/** Constants the reference compiler folded: M_PI*f0 of both filters, Q, Vb = pow(Vh, 0.4996667741545416), Vh = pow(10, G/20),
 * pow(10, (-70 + 0.691)/10), RELATIVE_GATE_FACTOR, MINUS_20DB and the 1.41 surround weight. */
const PRE_PI_F0=fromHex('40b4a4141dbaf1ba'),PRE_Q=fromHex('3fe6a12df668776c'),PRE_VB=fromHex('3ff423b88ee23b99'),PRE_VH=fromHex('3ff95b9b16bf11c6');
const RLB_PI_F0=fromHex('405df39763fa798b'),RLB_Q=fromHex('3fe002add8d38a3c');
const BOUNDARY_0=fromHex('3e7f791ec6e1d5b7'),RELATIVE_GATE_FACTOR=fromHex('3fb999999999999a'),MINUS_20DB=fromHex('3f847ae147ae147b'),SURROUND=fromHex('3ff68f5c28f5c28f');
const MINUS_69_95=fromHex('c0517ccccccccccd'),PLUS_0_691=fromHex('3fe61cac083126e9'),MINUS_0_691=-PLUS_0_691,DBL_MIN=2**-1022;
/** The BS.1770 pre-filter (high shelf) coefficients as f_ebur128.c config_audio_input and ebur128_init_filter compute them. */
export function preFilter(sampleRate:number):{b0:number;b1:number;b2:number;a1:number;a2:number} {
  const K=darwinTan(PRE_PI_F0/sampleRate),kq=K/PRE_Q,a0=fma(K,K,kq+1),vbkq=(K*PRE_VB)/PRE_Q;
  return {b0:fma(K,K,vbkq+PRE_VH)/a0,b1:(2*fma(K,K,-PRE_VH))/a0,b2:fma(K,K,PRE_VH-vbkq)/a0,a1:(2*fma(K,K,-1))/a0,a2:fma(K,K,1-kq)/a0};
}
/** The RLB high-pass denominator (numerator 1, -2, 1). */
export function rlbFilter(sampleRate:number):{a1:number;a2:number} {
  const K=darwinTan(RLB_PI_F0/sampleRate),kq=K/RLB_Q,a0=fma(K,K,kq+1);
  return {a1:(2*fma(K,K,-1))/a0,a2:fma(K,K,1-kq)/a0};
}
let histogram:{energies:Float64Array;boundaries:Float64Array}|null=null;
/** init_histogram: energies[i] = 10^(((i/10 - 69.95) + 0.691)/10), boundaries[i] = 10^(((i/10 - 70) + 0.691)/10) through __exp10. */
function histogramTables():{energies:Float64Array;boundaries:Float64Array} {
  if(histogram)return histogram;
  const energies=new Float64Array(1000),boundaries=new Float64Array(1001);
  boundaries[0]=BOUNDARY_0;
  for(let i=0;i<1000;i++)energies[i]=darwinExp10(((i/10+MINUS_69_95)+PLUS_0_691)/10);
  for(let i=1;i<1001;i++)boundaries[i]=darwinExp10(((i/10-70)+PLUS_0_691)/10);
  histogram={energies,boundaries};
  return histogram;
}
function findHistogramIndex(energy:number,boundaries:Float64Array):number {
  let min=0,max=1000;
  do{const mid=(min+max)>>>1;if(energy>=boundaries[mid]!)min=mid;else max=mid;}while(max-min!==1);
  return min;
}
/** 10 * log10(energy) - 0.691, contracted to one fma. */
const energyToLoudness=(energy:number)=>fma(darwinLog10(energy),10,MINUS_0_691);
/** FFEBUR128State with FFEBUR128StateInternal; `window` 0 as af_loudnorm.c passes it. */
export class Ebur128State {
  readonly channels:number;readonly sampleRate:number;readonly mode:number;
  private readonly audioData:Float64Array;private readonly audioDataFrames:number;private audioDataIndex=0;private neededFrames:number;
  private readonly channelMap:Int32Array;private readonly samplesIn100ms:number;
  private readonly b=new Float64Array(5);private readonly a=new Float64Array(5);private readonly v:Float64Array[];
  private readonly blockEnergyHistogram=new Float64Array(1000);private readonly shortTermHistogram=new Float64Array(1000);
  private shortTermFrameCounter=0;private readonly samplePeak:Float64Array;
  constructor(channels:number,sampleRate:number,mode:number){
    if(!Number.isSafeInteger(channels)||channels<1||!Number.isSafeInteger(sampleRate)||sampleRate<1)throw new RangeError('Invalid ebur128 state');
    this.channels=channels;this.sampleRate=sampleRate;this.mode=mode;
    this.channelMap=new Int32Array(channels);
    if(channels===4)this.channelMap.set([LEFT,RIGHT,LEFT_SURROUND,RIGHT_SURROUND]);
    else if(channels===5)this.channelMap.set([LEFT,RIGHT,CENTER,LEFT_SURROUND,RIGHT_SURROUND]);
    else for(let i=0;i<channels;i++)this.channelMap[i]=[LEFT,RIGHT,CENTER,UNUSED,LEFT_SURROUND,RIGHT_SURROUND][i]??UNUSED;
    this.samplePeak=new Float64Array(channels);
    this.samplesIn100ms=Math.floor((sampleRate+5)/10);
    let window:number;
    if((mode&EBUR128_MODE_S)===EBUR128_MODE_S)window=3000;
    else if((mode&EBUR128_MODE_M)===EBUR128_MODE_M)window=400;
    else throw new RangeError('Invalid ebur128 mode');
    let frames=Math.floor(sampleRate*window/1000);
    if(frames%this.samplesIn100ms)frames=frames+this.samplesIn100ms-frames%this.samplesIn100ms;
    this.audioDataFrames=frames;
    this.audioData=new Float64Array(frames*channels);
    const pre=preFilter(sampleRate),rlb=rlbFilter(sampleRate);
    // The cascade's products of the (pb, pa) and (rb, ra) polynomials with rb = (1, -2, 1) and ra0 = pa0 = 1, as ebur128.o evaluates them.
    this.b[0]=pre.b0;this.b[1]=fma(pre.b0,-2,pre.b1);this.b[2]=pre.b2+(pre.b0-(pre.b1+pre.b1));this.b[3]=pre.b1-(pre.b2+pre.b2);this.b[4]=pre.b2;
    this.a[0]=1;this.a[1]=rlb.a1+pre.a1;this.a[2]=pre.a2+(rlb.a2+pre.a1*rlb.a1);this.a[3]=fma(pre.a1,rlb.a2,pre.a2*rlb.a1);this.a[4]=pre.a2*rlb.a2;
    this.v=Array.from({length:5},()=>new Float64Array(5));
    this.neededFrames=this.samplesIn100ms*4;
    histogramTables();
  }
  /** Resident bytes of the state's buffers. */
  static stateBytes(channels:number,sampleRate:number):number {
    const samples100=Math.floor((sampleRate+5)/10);let frames=Math.floor(sampleRate*3000/1000);
    if(frames%samples100)frames=frames+samples100-frames%samples100;
    return frames*channels*8+2*8000+channels*16+512;
  }
  setChannel(channel:number,value:number):boolean {
    if(channel>=this.channels)return false;
    if(value===EBUR128_DUAL_MONO&&(this.channels!==1||channel!==0))return false;
    this.channelMap[channel]=value;return true;
  }
  /** ebur128_filter_double on interleaved samples starting at sample `start` of `src`. */
  private filter(src:Float64Array,start:number,frames:number):void {
    const channels=this.channels,data=this.audioData,base=this.audioDataIndex,a=this.a,b=this.b;
    if((this.mode&EBUR128_MODE_SAMPLE_PEAK)===EBUR128_MODE_SAMPLE_PEAK){
      for(let c=0;c<channels;c++){
        let max=0;
        for(let i=0;i<frames;i++){const v=src[(start+i)*channels+c]!;if(v>max)max=v;else if(-v>max)max=-v;}
        if(max>this.samplePeak[c]!)this.samplePeak[c]=max;
      }
    }
    for(let c=0;c<channels;c++){
      let ci=this.channelMap[c]!-1;
      if(ci<0)continue;
      if(ci===EBUR128_DUAL_MONO-1)ci=0;
      const v=this.v[ci]!;
      let v1=v[1]!,v2=v[2]!,v3=v[3]!,v4=v[4]!;
      for(let i=0;i<frames;i++){
        const x=src[(start+i)*channels+c]!;
        const v0=fma(-a[4]!,v4,fma(-a[3]!,v3,fma(-a[2]!,v2,fma(-a[1]!,v1,x))));
        data[base+i*channels+c]=fma(b[4]!,v4,fma(b[3]!,v3,fma(b[2]!,v2,fma(b[0]!,v0,v1*b[1]!))));
        v4=v3;v3=v2;v2=v1;v1=v0;
      }
      v[0]=frames?v1:v[0]!;
      v[4]=Math.abs(v4)<DBL_MIN?0:v4;v[3]=Math.abs(v3)<DBL_MIN?0:v3;v[2]=Math.abs(v2)<DBL_MIN?0:v2;v[1]=Math.abs(v1)<DBL_MIN?0:v1;
    }
  }
  /** ebur128_calc_gating_block: the mean weighted power of the last `framesPerBlock` filtered frames. */
  private gatingBlock(framesPerBlock:number):number {
    const channels=this.channels,data=this.audioData,index=this.audioDataIndex/channels;
    let sum=0;
    for(let c=0;c<channels;c++){
      const map=this.channelMap[c]!;
      if(map===UNUSED)continue;
      let channelSum=0;
      if(this.audioDataIndex<framesPerBlock*channels){
        for(let i=0;i<index;i++){const s=data[i*channels+c]!;channelSum=fma(s,s,channelSum);}
        for(let i=this.audioDataFrames-(framesPerBlock-index);i<this.audioDataFrames;i++){const s=data[i*channels+c]!;channelSum=fma(s,s,channelSum);}
      }else{
        for(let i=index-framesPerBlock;i<index;i++){const s=data[i*channels+c]!;channelSum=fma(s,s,channelSum);}
      }
      // FF_EBUR128_Mp110, Mm110, Mp060, Mm060, Mp090, Mm090.
      if(map===4||map===5||map===9||map===10||map===11||map===12)channelSum*=SURROUND;
      else if(map===EBUR128_DUAL_MONO)channelSum=channelSum+channelSum;
      sum+=channelSum;
    }
    return sum/framesPerBlock;
  }
  /** ff_ebur128_add_frames_double on `frames` interleaved frames of `src`. */
  addFrames(src:Float64Array,frames:number):void {
    const {boundaries}=histogramTables();
    let start=0;
    while(frames>0){
      if(frames>=this.neededFrames){
        const needed=this.neededFrames;
        this.filter(src,start,needed);
        start+=needed;frames-=needed;
        this.audioDataIndex+=needed*this.channels;
        if((this.mode&EBUR128_MODE_I)===EBUR128_MODE_I){
          const energy=this.gatingBlock(this.samplesIn100ms*4);
          if(energy>=boundaries[0]!)this.blockEnergyHistogram[findHistogramIndex(energy,boundaries)]!++;
        }
        if((this.mode&EBUR128_MODE_LRA)===EBUR128_MODE_LRA){
          this.shortTermFrameCounter+=needed;
          if(this.shortTermFrameCounter===this.samplesIn100ms*30){
            const energy=this.energyShortTerm();
            if(energy!==null&&energy>=boundaries[0]!)this.shortTermHistogram[findHistogramIndex(energy,boundaries)]!++;
            this.shortTermFrameCounter=this.samplesIn100ms*20;
          }
        }
        this.neededFrames=this.samplesIn100ms;
        if(this.audioDataIndex===this.audioDataFrames*this.channels)this.audioDataIndex=0;
      }else{
        this.filter(src,start,frames);
        this.audioDataIndex+=frames*this.channels;
        if((this.mode&EBUR128_MODE_LRA)===EBUR128_MODE_LRA)this.shortTermFrameCounter+=frames;
        this.neededFrames-=frames;
        frames=0;
      }
    }
  }
  /** ebur128_energy_shortterm; null for AVERROR(EINVAL) (a 3 s interval longer than the buffer). */
  private energyShortTerm():number|null {
    const interval=this.samplesIn100ms*30;
    return interval>this.audioDataFrames?null:this.gatingBlock(interval);
  }
  /** ebur128_calc_relative_threshold: the vectorised sum of count*energy over all 1000 bins (separate multiply and add), an int counter. */
  private relativeThreshold():{threshold:number;count:number} {
    const {energies}=histogramTables();
    let threshold=0,count=0;
    for(let j=0;j<1000;j++){const n=this.blockEnergyHistogram[j]!;threshold+=n*energies[j]!;count=(count+n)|0;}
    if(count!==0){threshold/=count;threshold*=RELATIVE_GATE_FACTOR;}
    return {threshold,count};
  }
  /** ff_ebur128_relative_threshold */
  relativeThresholdLoudness():number {
    const {threshold,count}=this.relativeThreshold();
    return count===0?-70:energyToLoudness(threshold);
  }
  /** ff_ebur128_loudness_global (ebur128_gated_loudness for one state). */
  loudnessGlobal():number {
    const {energies,boundaries}=histogramTables();
    const {threshold,count}=this.relativeThreshold();
    if(!count)return -Infinity;
    let start:number;
    if(threshold<boundaries[0]!)start=0;
    else{start=findHistogramIndex(threshold,boundaries);if(threshold>energies[start]!)start++;}
    // The loop runs in blocks of eight with separate multiply and add, then one bin at a time with a fused multiply-add.
    const blocked=start>992?0:(1000-start)&~7;
    let gated=0,above=0;
    for(let j=start;j<1000;j++){
      const n=this.blockEnergyHistogram[j]!;
      gated=j<start+blocked?gated+n*energies[j]!:fma(n,energies[j]!,gated);
      above+=n;
    }
    if(!above)return -Infinity;
    return energyToLoudness(gated/above);
  }
  /** ff_ebur128_loudness_shortterm */
  loudnessShortTerm():number {
    const energy=this.energyShortTerm();
    if(energy===null)throw new RangeError('ebur128 short-term interval exceeds the buffer');
    return energy<=0?-Infinity:energyToLoudness(energy);
  }
  /** ff_ebur128_loudness_range (EBU Tech 3342). */
  loudnessRange():number {
    const {energies,boundaries}=histogramTables(),hist=this.shortTermHistogram;
    let size=0,power=0;
    for(let j=0;j<1000;j++){size+=hist[j]!;power+=hist[j]!*energies[j]!;}
    if(!size)return 0;
    power/=size;
    const integrated=MINUS_20DB*power;
    let index:number;
    if(integrated<boundaries[0]!)index=0;
    else{index=findHistogramIndex(integrated,boundaries);if(integrated>energies[index]!)index++;}
    size=0;
    for(let j=index;j<1000;j++)size+=hist[j]!;
    if(!size)return 0;
    const low=Math.trunc(fma(size-1,0.1,0.5)),high=Math.trunc(fma(size-1,fromHex('3fee666666666666'),0.5));
    size=0;let j=index;
    while(size<=low)size+=hist[j++]!;
    const lowEnergy=energies[j-1]!;
    while(size<=high)size+=hist[j++]!;
    const highEnergy=energies[j-1]!;
    return energyToLoudness(highEnergy)-energyToLoudness(lowEnergy);
  }
  samplePeakOf(channel:number):number {return this.samplePeak[channel]!;}
}
