// SPDX-License-Identifier: LGPL-2.1-or-later
// Silence detection adapted from pinned FFmpeg libavfilter/af_silencedetect.c (silencedetect_options, set_meta, update,
// SILENCE_DETECT, SILENCE_DETECT_PLANAR, config_input, filter_frame, uninit), Copyright (c) 2012 Clément Bœsch,
// and the AV_OPT_TYPE_DOUBLE/DURATION/BOOL setters of libavutil/opt.c.
// See ../../NOTICE-SILENCEDETECT.
import type {AudioFrameData,Rational} from '@edge-ffmpeg/avutil';
import {AV_ROUND_NEAR_INF,rescaleQRounding,rescaleRounding,timestampString} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {AudioSourceError,parseAudioSourceOptions} from '../audio-source/options.js';
import type {AudioSourceOption} from '../audio-source/options.js';
import {scanTrimOptions} from '../trim-options.js';
import {AudioFilterError,defineAudioFilter,packed} from './descriptor.js';
import type {AudioFilterProcessOptions} from './descriptor.js';
export interface AudioSilenceDetectStep {
  readonly name:'silencedetect';
  /** The noise amplitude ratio (n/noise). */
  readonly noise:number;
  /** For a value with a dB suffix: the doubles one ulp either side too. av_strtod's exp2 is the reference host's libm, which Math.pow
   * matches only to within one ulp, so a working threshold that differs across them is refused instead of guessed. Null: exact. */
  readonly noiseCandidates:readonly number[]|null;
  /** d/duration in microseconds (AV_OPT_TYPE_DURATION). */
  readonly duration:bigint;
  /** m/mono: every channel is checked separately. */
  readonly mono:boolean;
}
/** MAX_DURATION: 24 hours in microseconds. */
const MAX_DURATION=24n*3600n*1000000n;
const DBL_MAX=Number.MAX_VALUE;
/** silencedetect_options in AVOption order: aliases share a field, so the shorthand order is n, d, mono. */
const table:readonly AudioSourceOption[]=[
  {name:'n',field:'noise',type:{kind:'double',min:0,max:DBL_MAX,defaultValue:0.001}},
  {name:'noise',field:'noise',type:{kind:'double',min:0,max:DBL_MAX,defaultValue:0.001}},
  {name:'d',field:'duration',type:{kind:'duration',min:0n,max:MAX_DURATION,defaultValue:2000000n}},
  {name:'duration',field:'duration',type:{kind:'duration',min:0n,max:MAX_DURATION,defaultValue:2000000n}},
  {name:'mono',field:'mono',type:{kind:'bool',defaultValue:0}},
  {name:'m',field:'mono',type:{kind:'bool',defaultValue:0}}
];
const nextDouble=(value:number,direction:1|-1):number=>{
  if(value===0)return direction*Number.MIN_VALUE;
  const view=new DataView(new ArrayBuffer(8));view.setFloat64(0,value);
  view.setBigUint64(0,view.getBigUint64(0)+((value>0)===(direction>0)?1n:-1n));
  return view.getFloat64(0);
};
/** ff_filter_opt_parse with silencedetect_options. Function calls are refused: the evaluator's libm is not the reference's. */
export function parseSilenceDetect(text:string):AudioSilenceDetectStep {
  if(text!=='silencedetect'&&!text.startsWith('silencedetect='))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  const args=text==='silencedetect'?null:text.slice(14);
  if(args!==null&&/[A-Za-z_]\w*\s*\(/.test(args))throw new AudioFilterError(`silencedetect option expressions with function calls are not implemented: ${args}`);
  let values;
  try{values=parseAudioSourceOptions('silencedetect',table,args,'darwin-arm64');}
  catch(error){if(error instanceof AudioSourceError)throw new AudioFilterError(error.message);throw error;}
  // The last n/noise text decides the value; a dB suffix goes through the host exp2.
  let noiseText:string|null=null;
  if(args)for(const {name,value}of scanTrimOptions(args,['n','d','mono'],{noName:rest=>new AudioFilterError(`No option name near '${rest}'`)}))if(name==='n'||name==='noise')noiseText=value;
  const noise=values.noise as number;
  const noiseCandidates=noiseText!==null&&noiseText.includes('dB')&&noise>0&&Number.isFinite(noise)?Object.freeze([nextDouble(noise,-1),noise,nextDouble(noise,1)]):null;
  return Object.freeze({name:'silencedetect',noise,noiseCandidates,duration:values.duration as bigint,mono:values.mono===1});
}
/** fcvtzs to a 32-bit register (the int16_t and int32_t noise of the SILENCE_DETECT macros in af_silencedetect.o): truncation, saturation. */
const fcvtzs=(value:number)=>value>=2147483647?2147483647:value<=-2147483648?-2147483648:Math.trunc(value);
/** config_input's working threshold: noise scaled by INT16_MAX or INT32_MAX and converted for the integer formats, (float) for flt. */
export function silenceThreshold(noise:number,format:AudioSampleFormat):number {
  switch(packed(format)){
    case 's16':return fcvtzs(noise*32767);
    case 's32':return fcvtzs(noise*2147483647);
    case 'flt':return Math.fround(noise);
    case 'dbl':return noise;
    default:throw new AudioFilterError(`silencedetect cannot work in ${format}`);
  }
}
/** Refuses a dB threshold whose working value depends on the last ulp of the host exp2 (integer and float formats). */
function checkThreshold(step:AudioSilenceDetectStep,format:AudioSampleFormat):void {
  if(!step.noiseCandidates||packed(format)==='dbl')return;
  const thresholds=new Set(step.noiseCandidates.map(candidate=>silenceThreshold(candidate,format)));
  if(thresholds.size>1)throw new AudioFilterError(`silencedetect noise ${step.noise} (a dB value) is within one ulp of a ${format} threshold boundary, where the reference exp2 result is not reproduced`);
}
type Reader=(view:DataView,index:number)=>number;
const readers:Readonly<Record<string,Reader>>={
  s16:(view,index)=>view.getInt16(index*2,true),s32:(view,index)=>view.getInt32(index*4,true),
  flt:(view,index)=>view.getFloat32(index*4,true),dbl:(view,index)=>view.getFloat64(index*8,true)
};
/** av_dict_set(&frame->metadata, key, value, 0) on an ordered entry list: an existing key (matched case-insensitively) is removed by
 * moving the last entry into its slot, then the new entry is appended. */
export function dictSet(entries:[string,string][],key:string,value:string):void {
  const upper=key.toUpperCase(),index=entries.findIndex(([name])=>name.toUpperCase()===upper);
  if(index>=0){const last=entries.pop()!;if(index<entries.length)entries[index]=last;}
  entries.push([key,value]);
}
/** The SilenceDetectContext state machine as af_silencedetect.c runs it; int64 fields are bigints, INT64_MIN (no silence) is null. */
export class SilenceDetector {
  private channels=0;private independent=0;private nbNull:bigint[]=[];private start:(bigint|null)[]=[];
  private frameEnd=0n;private lastRate=0;private timeBase:Rational={num:1n,den:1n};private duration:bigint;private configured=false;
  private threshold=0;private entries:[string,string][]|null=null;private frame:AudioFrameData|null=null;
  constructor(readonly step:AudioSilenceDetectStep,private readonly log:(message:string,phase:'frame'|'uninit')=>void){this.duration=step.duration;}
  /** config_input: duration in samples (av_rescale, rounding to nearest), one counter pair per independent channel, the threshold. */
  private configure(frame:AudioFrameData):void {
    const format=frame.sampleFormat as AudioSampleFormat;
    checkThreshold(this.step,format);
    this.channels=frame.channels;this.duration=rescaleRounding(this.step.duration,BigInt(frame.sampleRate),1000000n,AV_ROUND_NEAR_INF);
    this.independent=this.step.mono?this.channels:1;
    this.nbNull=Array<bigint>(this.independent).fill(0n);this.start=Array<bigint|null>(this.independent).fill(null);
    this.threshold=silenceThreshold(this.step.noise,format);this.configured=true;
  }
  private meta(channel:number,key:string,value:string):void {
    this.entries??=Object.entries(this.frame!.metadata??{});
    dictSet(this.entries,channel?`lavfi.${key}.${channel}`:`lavfi.${key}`,value);
  }
  private update(silence:boolean,current:number,notify:bigint,timeBase:Rational):void {
    const channel=current%this.independent,frame=this.frame,prefix=this.step.mono?`channel: ${channel} | `:'',metaChannel=this.step.mono?channel+1:0;
    if(silence){
      if(this.start[channel]===null){
        this.nbNull[channel]!++;
        if(this.nbNull[channel]!>=notify){
          const offset=BigInt(Math.trunc(current/this.channels))+1n-notify*BigInt(this.independent)/BigInt(this.channels);
          const start=frame!.pts!.value+rescaleQRounding(offset,{num:1n,den:BigInt(this.lastRate)},timeBase,AV_ROUND_NEAR_INF);
          this.start[channel]=start;
          this.meta(metaChannel,'silence_start',timestampString(start,timeBase));
          this.log(`${prefix}silence_start: ${timestampString(start,timeBase)}`,'frame');
        }
      }
      return;
    }
    const start=this.start[channel];
    if(start!==null&&start!==undefined){
      const end=frame?frame.pts!.value+rescaleQRounding(BigInt(Math.trunc(current/this.channels)),{num:1n,den:BigInt(this.lastRate)},timeBase,AV_ROUND_NEAR_INF):this.frameEnd;
      const duration=end-start;
      if(frame){this.meta(metaChannel,'silence_end',timestampString(end,timeBase));this.meta(metaChannel,'silence_duration',timestampString(duration,timeBase));}
      this.log(`${prefix}silence_end: ${timestampString(end,timeBase)} | silence_duration: ${timestampString(duration,timeBase)}`,frame?'frame':'uninit');
    }
    this.nbNull[channel]=0n;this.start[channel]=null;
  }
  /** filter_frame: returns the frame with the lavfi.silence_* entries this frame set, or the frame itself. */
  process(frame:AudioFrameData):AudioFrameData {
    if(!this.configured)this.configure(frame);
    if(!frame.pts)throw new AudioFilterError('silencedetect requires frame timestamps');
    if(frame.channels!==this.channels||frame.planes.length!==(frame.sampleFormat.endsWith('p')?this.channels:1))throw new AudioFilterError('silencedetect frame layout changed');
    const channels=this.channels,srate=frame.sampleRate,nbSamples=frame.samples*channels,notify=this.duration*BigInt(this.step.mono?1:channels);
    // Scale the number of null samples to a new sample rate.
    if(this.lastRate&&this.lastRate!==srate)for(let c=0;c<this.independent;c++)this.nbNull[c]=BigInt(srate)*this.nbNull[c]!/BigInt(this.lastRate);
    this.lastRate=srate;this.timeBase=frame.pts.timeBase;
    this.frameEnd=frame.pts.value+rescaleQRounding(BigInt(frame.samples),{num:1n,den:BigInt(srate)},frame.pts.timeBase,AV_ROUND_NEAR_INF);
    this.frame=frame;this.entries=null;
    const format=packed(frame.sampleFormat as AudioSampleFormat),read=readers[format]!,noise=this.threshold,timeBase=frame.pts.timeBase;
    const exact=this.step.noiseCandidates&&format==='dbl'?this.step.noiseCandidates.slice(0,2):null;
    const ambiguous=(x:number)=>{if(exact&&(Math.abs(x)===exact[0]||Math.abs(x)===exact[1]))throw new AudioFilterError(`silencedetect sample ${x} lies within one ulp of the dB noise threshold, where the reference exp2 result is not reproduced`);};
    if(!frame.sampleFormat.endsWith('p')){
      const view=new DataView(frame.planes[0]!.buffer,frame.planes[0]!.byteOffset,frame.planes[0]!.byteLength);
      for(let i=0;i<nbSamples;i++){const x=read(view,i);ambiguous(x);this.update(x<noise&&x> -noise,i,notify,timeBase);}
    }else{
      const views=frame.planes.map(plane=>new DataView(plane.buffer,plane.byteOffset,plane.byteLength));
      for(let i=0;i<frame.samples;i++)for(let ch=0;ch<channels;ch++){const x=read(views[ch]!,i);ambiguous(x);this.update(x<noise&&x> -noise,channels*i+ch,notify,timeBase);}
    }
    this.frame=null;
    const entries=this.entries as [string,string][]|null;
    return entries?{...frame,metadata:Object.freeze(Object.fromEntries(entries))}:frame;
  }
  /** uninit: a silence still open at the end ends at the last frame's end. */
  finish():void {
    for(let c=0;c<this.independent;c++)if(this.start[c]!==null)this.update(false,c,0n,this.timeBase);
  }
}
async function* detectSilence(step:AudioSilenceDetectStep,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData> {
  const detector=new SilenceDetector(step,(message,phase)=>options.stepLog?.(message,phase));let failed=false;
  try{
    for await(const input of frames){
      options.signal?.throwIfAborted();
      const target=negotiated(input.sampleFormat as AudioSampleFormat),frame=input.sampleFormat===target?input:convertAudioFrame(input,target,options);
      // AVFILTER_FLAG_METADATA_ONLY: samples pass on unchanged; only frame metadata is added.
      yield detector.process(frame);
    }
  }catch(error){failed=true;throw error;}
  // uninit, also when the consumer closes the chain after its last sample.
  finally{if(!failed)detector.finish();}
}
/** FILTER_SAMPLEFMTS order. */
export const silencedetectFormats:readonly AudioSampleFormat[]=['dbl','dblp','flt','fltp','s32','s32p','s16','s16p'];
export const silencedetect=defineAudioFilter<AudioSilenceDetectStep>({
  name:'silencedetect',
  examples:['silencedetect','silencedetect=n=-30dB:d=0.5','silencedetect=noise=0.01:duration=1:mono=1','silencedetect=0.02:0.25:1'],
  logs:'frame',
  parse:parseSilenceDetect,
  capabilities:()=>({generatesOutput:false,reframes:false,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>silencedetectFormats,
  valuePreserving:true,
  stream:(step,frames,options,_configured,negotiated)=>detectSilence(step,frames,options,negotiated),
  // A converted frame in flight; nb_null_samples and start per independent channel.
  reserve(step,{channels,workingFormat}){
    if(workingFormat)checkThreshold(step,workingFormat);
    return {frames:1,buffers:[],stateBytes:BigInt((step.mono?channels:1)*16+64)};
  }
});
