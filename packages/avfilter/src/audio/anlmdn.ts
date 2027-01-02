/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavfilter/af_anlmdn.c
 * (Copyright (c) 2019 Paul B Mahol): anlmdn_options, sqrdiff, compute_distance_ssd_c, compute_cache_c, config_filter,
 * filter_channel, filter_frame and activate. See packages/avfilter/NOTICE-ANLMDN.
 *
 * Arithmetic follows af_anlmdn.o of the pinned darwin-arm64 reference (Apple clang -O3, -ffp-contract=on) with the C DSP
 * functions (ff_anlmdn_init installs assembly only on x86): sqrdiff is its own inline function, so the patch distance and
 * the cache update are plain binary32 products and in-order sums (the vectorised distance keeps the scalar order); the only
 * contraction is P += w * f[...], one fused multiply-add. The weight table calls libsystem_m expf (darwinExpf).
 */
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {AudioSourceError,parseAudioSourceOptions} from '../audio-source/options.js';
import type {AudioSourceOption} from '../audio-source/options.js';
import {reframeAudio} from '../reframe.js';
import {darwinExpf} from '../showspectrum-libm.js';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import type {AudioFilterProcessOptions} from './descriptor.js';
import {fmaf} from './normalizer-math.js';

export interface AudioNlMeansStep {
  readonly name:'anlmdn';
  /** strength/s as the stored binary32, [0.00001, 10000]. */
  readonly strength:number;
  /** patch/p in microseconds, [1000, 100000]. */
  readonly patch:bigint;
  /** research/r in microseconds, [2000, 300000]. */
  readonly research:bigint;
  /** output/o: 0 input, 1 output (denoised), 2 noise. */
  readonly output:0|1|2;
  /** smooth/m as the stored binary32, [1, 1000]. */
  readonly smooth:number;
}
const modes:readonly (readonly [string,number])[]=[['i',0],['o',1],['n',2]];
/** anlmdn_options in AVOption order; AV_OPT_TYPE_FLOAT options range-check the double and store it as binary32. */
const table:readonly AudioSourceOption[]=[
  {name:'strength',field:'strength',type:{kind:'double',min:0.00001,max:10000,defaultValue:0.00001}},
  {name:'s',field:'strength',type:{kind:'double',min:0.00001,max:10000,defaultValue:0.00001}},
  {name:'patch',field:'patch',type:{kind:'duration',min:1000n,max:100000n,defaultValue:2000n}},
  {name:'p',field:'patch',type:{kind:'duration',min:1000n,max:100000n,defaultValue:2000n}},
  {name:'research',field:'research',type:{kind:'duration',min:2000n,max:300000n,defaultValue:6000n}},
  {name:'r',field:'research',type:{kind:'duration',min:2000n,max:300000n,defaultValue:6000n}},
  {name:'output',field:'output',type:{kind:'int',min:0,max:2,defaultValue:1,constants:modes}},
  {name:'o',field:'output',type:{kind:'int',min:0,max:2,defaultValue:1,constants:modes}},
  {name:'smooth',field:'smooth',type:{kind:'double',min:1,max:1000,defaultValue:11}},
  {name:'m',field:'smooth',type:{kind:'double',min:1,max:1000,defaultValue:11}}
];
/** ff_filter_opt_parse over anlmdn_options. The options are runtime parameters natively (process_command re-runs config_filter);
 * the audio chain has no runtime command interface, so they stay constant. */
export function parseNlMeans(text:string):AudioNlMeansStep {
  if(text!=='anlmdn'&&!text.startsWith('anlmdn='))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  // Native supports timeline editing (AVFILTER_FLAG_SUPPORT_TIMELINE_INTERNAL); it is not ported, whatever the expression's quoting.
  if(/^anlmdn=(?:.*:)?enable=/.test(text))throw new AudioFilterError('anlmdn timeline enable is not implemented');
  let values;
  try{values=parseAudioSourceOptions('anlmdn',table,text==='anlmdn'?null:text.slice(7),'darwin-arm64');}
  catch(error){
    if(error instanceof AudioSourceError){
      if(error.failure==='not-implemented-in-ffmpeg')throw new AudioFilterError('anlmdn timeline enable is not implemented');
      throw new AudioFilterError(error.message);
    }
    throw error;
  }
  const output=values.output as number;
  return Object.freeze({name:'anlmdn',strength:Math.fround(values.strength as number),patch:values.patch as bigint,research:values.research as bigint,
    output:output===0?0:output===2?2:1,smooth:Math.fround(values.smooth as number)});
}
/** av_rescale(a, b, c) with AV_ROUND_NEAR_INF for non-negative operands. */
const rescale=(a:bigint,b:bigint,c:bigint):number=>Number((a*b+c/2n)/c);
export interface NlMeansGeometry {readonly K:number;readonly S:number;readonly H:number;readonly N:number}
/** config_filter: K and S in samples, the H = 2K+1 frame and the N-sample window. */
export function nlMeansGeometry(step:AudioNlMeansStep,sampleRate:number):NlMeansGeometry {
  const K=rescale(step.patch,BigInt(sampleRate),1000000n),S=rescale(step.research,BigInt(sampleRate),1000000n),H=K*2+1;
  return {K,S,H,N:H+(K+S)*2};
}
const WEIGHT_LUT_SIZE=1<<20;
const fr=Math.fround;
/** config_filter's pdiff_lut_scale and weight_lut: expf(-i / scale) for every index. */
export function nlMeansWeights(smooth:number):{readonly scale:number;readonly lut:Float32Array} {
  const scale=fr(fr(1/smooth)*WEIGHT_LUT_SIZE),lut=new Float32Array(WEIGHT_LUT_SIZE);
  for(let i=0;i<WEIGHT_LUT_SIZE;i++)lut[i]=darwinExpf(fr(-i/scale));
  return {scale,lut};
}
const sqrdiff=(x:number,y:number):number=>{const diff=fr(x-y);return fr(diff*diff);};
/** One configured anlmdn instance: per-channel N-sample windows and 2S-entry distance caches (zeroed by ff_get_audio_buffer). */
export class NlMeans {
  readonly geometry:NlMeansGeometry;
  private readonly windows:Float32Array[];private readonly caches:Float32Array[];
  private readonly scale:number;private readonly lut:Float32Array;private readonly sw:number;private readonly smoothLimit:number;
  constructor(readonly step:AudioNlMeansStep,readonly channels:number,sampleRate:number){
    const geometry=nlMeansGeometry(step,sampleRate);this.geometry=geometry;
    this.windows=Array.from({length:channels},()=>new Float32Array(geometry.N));
    this.caches=Array.from({length:channels},()=>new Float32Array(geometry.S*2));
    ({scale:this.scale,lut:this.lut}=nlMeansWeights(step.smooth));
    this.sw=fr(fr(65536/fr(4*geometry.K+2))/fr(Math.sqrt(step.strength)));
    this.smoothLimit=Math.min(step.smooth,fr(WEIGHT_LUT_SIZE/this.scale));
  }
  /** filter_channel: shift the window by H, append `input` (zero padded to H), and write H outputs to `dst`. */
  filterChannel(ch:number,input:Float32Array,samples:number,dst:Float32Array):void {
    const {K,S,N,H}=this.geometry,src=this.windows[ch]!,cache=this.caches[ch]!,offset=N-H,om=this.step.output;
    src.copyWithin(0,H,N);src.set(input.subarray(0,samples),offset);src.fill(0,offset+samples,offset+H);
    const sw=this.sw,scale=this.scale,lut=this.lut,smooth=this.smoothLimit;
    // f = window + K.
    for(let i=S;i<H+S;i++){
      let P=0,Q=0;
      if(i===S){
        let v=0;
        for(let j=i-S;j<=i+S;j++){
          if(i===j)continue;
          // compute_distance_ssd_c(f + i, f + j, K)
          let distance=0;
          for(let k=-K;k<=K;k++)distance=fr(distance+sqrdiff(src[K+i+k]!,src[K+j+k]!));
          cache[v++]=distance;
        }
      }else{
        // compute_cache_c(cache, f, S, K, i, i - S) and compute_cache_c(cache + S, f, S, K, i, i + 1)
        const a=src[i-1]!,b=src[i+2*K]!;
        for(let v=0,j=i-S;v<S;v++,j++)cache[v]=fr(cache[v]!+fr(sqrdiff(b,src[j+2*K]!)-sqrdiff(a,src[j-1]!)));
        for(let v=0,j=i+1;v<S;v++,j++)cache[S+v]=fr(cache[S+v]!+fr(sqrdiff(b,src[j+2*K]!)-sqrdiff(a,src[j-1]!)));
      }
      for(let j=0;j<2*S;j++){
        let distance=cache[j]!;
        if(distance<0)cache[j]=distance=0;
        let w=fr(distance*sw);
        if(w>=smooth)continue;
        // fcvtzu: truncation, NaN to 0.
        const product=fr(w*scale),index=Number.isNaN(product)?0:Math.trunc(product);
        w=lut[index]!;
        P=fmaf(w,src[K+i-S+j+(j>=S?1:0)]!,P);
        Q=fr(Q+w);
      }
      const fi=src[K+i]!;
      P=fr(P+fi);Q=fr(Q+1);
      dst[i-S]=om===0?fi:om===1?fr(P/Q):fr(fi-fr(P/Q));
    }
  }
}
const planesOf=(frame:AudioFrameData):Float32Array[]=>frame.planes.map(plane=>{
  if(plane.byteOffset%4!==0)throw new AudioFilterError('anlmdn requires aligned fltp planes');
  return new Float32Array(plane.buffer,plane.byteOffset,frame.samples);
});
const rateOf=(rate:number|undefined):number=>{if(rate===undefined||!Number.isSafeInteger(rate)||rate<1)throw new AudioFilterError('anlmdn requires a valid sample rate');return rate;};
/** activate(): H-sample frames (ff_inlink_consume_samples(H, H), the remainder at EOF), each filtered in place with its timestamp. */
async function* denoiseAudio(step:AudioNlMeansStep,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData> {
  const {signal}=options;
  const iterator=frames[Symbol.asyncIterator](),first=await iterator.next();
  if(first.done)return;
  const geometry=nlMeansGeometry(step,rateOf(first.value.sampleRate));
  async function* converted():AsyncIterable<AudioFrameData>{
    for(let next:IteratorResult<AudioFrameData>=first;!next.done;next=await iterator.next()){
      signal?.throwIfAborted();
      const target=negotiated(next.value.sampleFormat as AudioSampleFormat);
      if(target!=='fltp')throw new AudioFilterError(`anlmdn cannot run in ${target}`);
      yield convertAudioFrame(next.value,'fltp',options);
    }
  }
  let state:NlMeans|null=null,format:AudioFrameData|null=null;
  for await(const frame of reframeAudio(converted(),geometry.H,false,options)){
    signal?.throwIfAborted();
    if(!state){
      format=frame;
      if(BigInt(geometry.N+geometry.S*2)*BigInt(frame.channels)*4n>BigInt(options.maxFrameBytes))throw new AudioFilterError('anlmdn window exceeds the allocation limit');
      state=new NlMeans(step,frame.channels,frame.sampleRate);
    }else if(frame.channels!==state.channels||frame.sampleRate!==format!.sampleRate||frame.channelLayout!==format!.channelLayout)throw new AudioFilterError('anlmdn requires a stable input format');
    const inputs=planesOf(frame),bytes=new Uint8Array(frame.samples*4*frame.channels),dst=new Float32Array(geometry.H);
    const planes=inputs.map((input,ch)=>{
      state!.filterChannel(ch,input,frame.samples,dst);
      const view=bytes.subarray(ch*frame.samples*4,(ch+1)*frame.samples*4);
      new Float32Array(view.buffer,view.byteOffset,frame.samples).set(dst.subarray(0,frame.samples));
      return view;
    });
    yield {sampleRate:frame.sampleRate,channels:frame.channels,channelLayout:frame.channelLayout,sampleFormat:'fltp',samples:frame.samples,planes,pts:frame.pts};
  }
}
/** Non-Local Means denoiser (af_anlmdn.c) in pinned fltp; timeline enable and runtime commands are refused. */
export const anlmdn=defineAudioFilter<AudioNlMeansStep>({
  name:'anlmdn',
  examples:['anlmdn','anlmdn=s=0.001:p=0.003:r=0.01:o=n:m=20','anlmdn=0.0005:1ms:4ms:o:15'],
  parse:parseNlMeans,
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  // H-sample frames in and out; the K + S sample lag is never flushed, so the count is unchanged.
  count(step,samples,rate){const H=nlMeansGeometry(step,rateOf(rate)).H;return {samples,buffers:[H],packets:{reframe:BigInt(H)}};},
  packetSpan:(step,rate)=>BigInt(nlMeansGeometry(step,rateOf(rate)).H),
  formats:()=>['fltp'],
  constraint:()=>format=>{rateOf(format.sampleRate);},
  stream:(step,frames,options,_configured,negotiated)=>denoiseAudio(step,frames,options,negotiated),
  // The window and distance cache per channel plus the 2^20-entry weight table.
  reserve(step,{sampleRate,channels}){
    const {N,S,H}=nlMeansGeometry(step,sampleRate);
    return {frames:1,buffers:[{samples:H,copies:1}],stateBytes:BigInt(channels)*BigInt(N+2*S)*4n+BigInt(WEIGHT_LUT_SIZE)*4n};
  }
});
