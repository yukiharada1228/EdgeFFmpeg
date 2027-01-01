/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavfilter/af_aresample.c (Copyright (c) 2011
 * Stefano Sabatini, (c) 2011 Mina Nagy Zaki): the options with the swr child class (libswresample/options.c), query_formats,
 * config_output, filter_frame, flush_frame and activate. The resampler itself is @edge-ffmpeg/swresample's SwrContext.
 * See packages/avfilter/NOTICE-ARESAMPLE.
 */
import {SwrContext,SwrError,swrDitherScale,swrFilterBankBytes,swrInternalFormat} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat,SwrCpuProfile,SwrDitherMethod,SwrInternalFormat,SwrSampleFormat} from '@edge-ffmpeg/swresample';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {scanTrimOptions} from '../trim-options.js';
import {darwinSin} from './darwin-libm.js';
import {AudioTimestampRefusal} from './asetpts.js';
import {AudioFilterError,defineAudioFilter,nativeSampleFormats,widths} from './descriptor.js';
import type {AudioChannelLayout,AudioFilterProcessOptions,AudioNativeSampleFormat,AudioReservation,AudioReservationContext} from './descriptor.js';
import type {AudioPadFormat} from '../pad-checkpoint.js';
export interface AudioResampleStep {
  readonly name:'aresample';
  /** sample_rate (positional) or osr/out_sample_rate; 0 keeps the negotiated rate. */
  readonly sampleRate:number;readonly outSampleRate:number;
  /** osf/out_sample_fmt; null leaves the output format to negotiation. */
  readonly outSampleFormat:AudioSampleFormat|null;
  /** ochl/out_chlayout: mono or stereo; null keeps the input layout. */
  readonly outLayout:'mono'|'stereo'|null;
  readonly filterSize:number;readonly phaseShift:number;readonly linearInterp:boolean;readonly exactRational:boolean;readonly cutoff:number;
  readonly internalFormat:SwrInternalFormat|null;readonly dither:SwrDitherMethod;
}
const fail=(message:string):never=>{throw new AudioFilterError(message);};
const INT_MAX=2147483647;
/** av_get_sample_fmt names in AVSampleFormat order (the integer form of AV_OPT_TYPE_SAMPLE_FMT indexes it). */
const sampleFormatNames:readonly AudioNativeSampleFormat[]=['u8','s16','s32','flt','dbl','u8p','s16p','s32p','fltp','dblp','s64','s64p'];
/** AV_OPT_TYPE_INT from a decimal literal (native evaluates other forms as expressions, which are not implemented). */
function integer(name:string,text:string,min:number,max:number):number{
  if(!/^[+-]?\d+$/.test(text))fail(`aresample option ${name} value '${text}' is not implemented (decimal integers only)`);
  const value=Number(text);
  if(!Number.isSafeInteger(value)||value<min||value>max)fail(`Value ${text} for parameter '${name}' out of range [${min} - ${max}]`);
  return value;
}
/** AV_OPT_TYPE_BOOL: the set_string_bool names, or 0/1. */
function bool(name:string,text:string):boolean{
  if(['true','y','yes','enable','enabled','on'].includes(text))return true;
  if(['false','n','no','disable','disabled','off'].includes(text))return false;
  return integer(name,text,0,1)===1;
}
/** AV_OPT_TYPE_DOUBLE from a plain decimal literal. */
function double(name:string,text:string,min:number,max:number):number{
  if(!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text))fail(`aresample option ${name} value '${text}' is not implemented (decimal numbers only)`);
  const value=Number(text);
  if(value<min||value>max)fail(`Value ${text} for parameter '${name}' out of range [${min} - ${max}]`);
  return value;
}
/** AV_OPT_TYPE_SAMPLE_FMT: a name, or an integer in [-1, AV_SAMPLE_FMT_NB). */
function sampleFormat(name:string,text:string):AudioNativeSampleFormat|null{
  let format:AudioNativeSampleFormat|null|undefined=sampleFormatNames.find(entry=>entry===text);
  if(format===undefined){
    if(!/^[+-]?\d+$/.test(text))fail(`Unable to parse option value "${text}" as sample format`);
    const index=Number(text);
    if(index<-1||index>=sampleFormatNames.length)fail(`Value ${text} for parameter '${name}' out of range [-1 - ${sampleFormatNames.length-1}]`);
    format=index<0?null:sampleFormatNames[index]!;
  }
  return format;
}
const refused:Readonly<Record<string,string>>={
  isr:'the input sample rate',in_sample_rate:'the input sample rate',isf:'the input sample format',in_sample_fmt:'the input sample format',
  ichl:'the input channel layout',in_chlayout:'the input channel layout',uchl:'the used channel layout',used_chlayout:'the used channel layout',
  clev:'mix levels',center_mix_level:'mix levels',slev:'mix levels',surround_mix_level:'mix levels',lfe_mix_level:'mix levels',
  rmvol:'rematrix volume',rematrix_volume:'rematrix volume',rematrix_maxval:'rematrix maxval',flags:'swr flags',swr_flags:'swr flags',
  dither_scale:'dither scale',output_sample_bits:'output sample bits',kaiser_beta:'a Kaiser beta',
  precision:'soxr precision (the soxr resampler is not in the reference build)',cheby:'soxr Chebyshev mode (the soxr resampler is not in the reference build)',
  min_comp:'timestamp compensation',min_hard_comp:'timestamp compensation',comp_duration:'timestamp compensation',max_soft_comp:'timestamp compensation',async:'timestamp compensation',first_pts:'timestamp compensation',
  threads:'generic filter options',thread_type:'generic filter options',extra_hw_frames:'generic filter options'
};
/** ff_filter_opt_parse with the aresample class (shorthand sample_rate) and its swr child options, last value wins. */
export function parseAudioResample(text:string):AudioResampleStep{
  if(text!=='aresample'&&!text.startsWith('aresample='))fail(`Unsupported audio filter: ${text}`);
  const args=text==='aresample'?'':text.slice(10);
  if(/['"\\]/.test(args))fail('Quoted or escaped aresample options are not implemented');
  let sampleRate=0,outSampleRate=0,outSampleFormat:AudioNativeSampleFormat|null=null,outLayout:'mono'|'stereo'|null=null,filterSize=32,phaseShift=10,linearInterp=true,exactRational=true,cutoff=0,internalFormat:AudioNativeSampleFormat|null=null,dither:SwrDitherMethod='none';
  for(const {name,value}of scanTrimOptions(args,['sample_rate'],{noName:rest=>new AudioFilterError(`No option name near '${rest}'`)})){
    if(name==='enable')fail("Timeline ('enable' option) not supported with filter 'aresample'");
    if(Object.hasOwn(refused,name))fail(`aresample option ${name} (${refused[name]}) is not implemented`);
    switch(name){
      case 'sample_rate':sampleRate=integer(name,value,0,INT_MAX);break;
      case 'osr':case 'out_sample_rate':outSampleRate=integer(name,value,0,INT_MAX);break;
      case 'osf':case 'out_sample_fmt':outSampleFormat=sampleFormat(name,value);break;
      case 'tsf':case 'internal_sample_fmt':internalFormat=sampleFormat(name,value);break;
      case 'ochl':case 'out_chlayout':
        if(value!=='mono'&&value!=='stereo')fail(`aresample output channel layout '${value}' is not implemented (mono or stereo only)`);
        outLayout=value as 'mono'|'stereo';break;
      case 'filter_size':filterSize=integer(name,value,0,INT_MAX);break;
      case 'phase_shift':phaseShift=integer(name,value,0,24);break;
      case 'linear_interp':linearInterp=bool(name,value);break;
      case 'exact_rational':exactRational=bool(name,value);break;
      case 'cutoff':case 'resample_cutoff':cutoff=double(name,value,0,1);break;
      case 'dither_method':{
        const method=value==='rectangular'?1:value==='triangular'?2:['triangular_hp','lipshitz','shibata','low_shibata','high_shibata','f_weighted','modified_e_weighted','improved_e_weighted'].includes(value)?-1:integer(name,value,0,8);
        if(method<0||method>2)fail(`aresample dither_method ${value} is not implemented (rectangular or triangular only)`);
        dither=method===1?'rectangular':method===2?'triangular':'none';break;
      }
      case 'resampler':if(value==='soxr'||value==='1')fail('Requested resampling engine is unavailable (soxr is not in the reference build)');if(value!=='swr'&&integer(name,value,0,1)!==0)fail('Invalid resampler');break;
      case 'matrix_encoding':if(value!=='none'&&value!=='0')fail(`aresample matrix_encoding ${value} is not implemented (none only)`);break;
      case 'filter_type':if(value!=='kaiser'&&value!=='2')fail(`aresample filter_type ${value} is not implemented (kaiser only)`);break;
      default:fail(`Unsupported aresample option: ${name}`);
    }
  }
  if(outSampleFormat==='s64'||outSampleFormat==='s64p')fail(`aresample output sample format ${outSampleFormat} is not implemented`);
  if(internalFormat!==null&&!['s16p','fltp','dblp'].includes(internalFormat))fail(`aresample internal sample format ${internalFormat} is not implemented (s16p, fltp or dblp)`);
  return Object.freeze({name:'aresample',sampleRate,outSampleRate,outSampleFormat:outSampleFormat as AudioSampleFormat|null,outLayout,filterSize,phaseShift,linearInterp,exactRational,cutoff,internalFormat:internalFormat as SwrInternalFormat|null,dither});
}
/** query_formats: sample_rate (when positive) overrides osr. */
export const aresampleOutputRate=(step:AudioResampleStep):number|undefined=>step.sampleRate>0?step.sampleRate:step.outSampleRate>0?step.outSampleRate:undefined;
const layoutMask=(layout:string,channels:number):bigint=>layout==='mono'&&channels===1?4n:layout==='stereo'&&channels===2?3n:-1n;
const int64=(value:bigint)=>value>=-(1n<<63n)&&value<(1n<<63n);
/** av_rescale (AV_ROUND_NEAR_INF) */
function rescale(a:bigint,b:bigint,c:bigint):bigint{const product=a*b,half=c/2n;return product<0n?-((-product+half)/c):(product+half)/c;}
/** ROUNDED_DIV */
const roundedDiv=(a:bigint,b:bigint)=>(a>=0n?a+(b>>1n):a-(b>>1n))/b;
interface Configured {readonly swr:SwrContext;readonly inFormat:string;readonly inRate:number;readonly outRate:number;readonly outFormat:AudioSampleFormat;readonly outChannels:number;readonly outLayout:string;readonly ratio:number;readonly width:number}
function configure(step:AudioResampleStep,format:Pick<AudioPadFormat,'sampleRate'|'channels'|'channelLayout'|'sampleFormat'>,outFormat:AudioSampleFormat,options:AudioFilterProcessOptions):Configured{
  const outRate=aresampleOutputRate(step)??format.sampleRate,outChannels=step.outLayout?step.outLayout==='mono'?1:2:format.channels,outLayout=step.outLayout??format.channelLayout;
  const inMask=layoutMask(format.channelLayout,format.channels),outMask=step.outLayout?layoutMask(step.outLayout,outChannels):inMask;
  if(step.outLayout&&inMask<0n)fail(`aresample from the ${format.channelLayout} layout to ${step.outLayout} is not implemented (mono and stereo only)`);
  const profile:SwrCpuProfile=options.cpuProfile??'aarch64';
  try{
    const swr=new SwrContext({inFormat:format.sampleFormat as SwrSampleFormat,outFormat,inRate:format.sampleRate,outRate,inChannels:format.channels,outChannels,inMask:inMask<0n?0n:inMask,outMask:outMask<0n?0n:outMask,
      filterSize:step.filterSize,phaseShift:step.phaseShift,linearInterp:step.linearInterp,exactRational:step.exactRational,cutoff:step.cutoff,internalFormat:step.internalFormat,dither:step.dither,profile,sin:darwinSin,maxStateBytes:options.maxStateBytes??options.maxFrameBytes},options.signal);
    const packed=outFormat.endsWith('p')?outFormat.slice(0,-1):outFormat;
    return {swr,inFormat:format.sampleFormat,inRate:format.sampleRate,outRate,outFormat,outChannels,outLayout,ratio:outRate/format.sampleRate,width:widths[packed]!};
  }catch(error){if(error instanceof SwrError)fail(`aresample: ${error.message}`);throw error;}
}
/**
 * activate(): each output frame is either filter_frame's for one input frame (n_out = n_in*ratio + 32 plus the buffered delay,
 * capped, with pts = ROUNDED_DIV(swr_next_pts(in pts*out_rate), in_rate)), or a flush_frame of up to 4096 samples: while the last
 * frame filled its whole buffer (more_data), and after the input ends (the reflected tail) until swr returns nothing.
 */
export function resampleAudio(step:AudioResampleStep,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,configured:AudioPadFormat|undefined,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData>{
  const signal=options.signal;
  return (async function*(){
    let state:Configured|undefined,moreData=false;
    const allocate=(samples:number)=>{
      const s=state!,planar=s.outFormat.endsWith('p'),bytes=samples*s.outChannels*s.width;
      if(!Number.isSafeInteger(bytes)||bytes>options.maxFrameBytes)fail('aresample output frame exceeds allocation limit');
      const data=new Uint8Array(bytes),plane=samples*s.width;
      return {data,planes:planar?Array.from({length:s.outChannels},(_,channel)=>data.subarray(channel*plane,(channel+1)*plane)):[data]};
    };
    const emit=(planes:Uint8Array[],count:number,pts:bigint|null):AudioFrameData=>{
      const s=state!,planar=s.outFormat.endsWith('p'),size=count*s.width*(planar?1:s.outChannels);
      return {sampleRate:s.outRate,channels:s.outChannels,channelLayout:s.outLayout,sampleFormat:s.outFormat,samples:count,planes:planes.map(plane=>plane.subarray(0,size)),pts:pts===null?null:{value:pts,timeBase:{num:1n,den:BigInt(s.outRate)}}};
    };
    function* flush(final:boolean):Generator<AudioFrameData,boolean>{
      const s=state!;
      const {planes}=allocate(4096),pts=roundedDiv(s.swr.nextPts(null),BigInt(s.inRate));
      const count=s.swr.convert({planes,offset:0},4096,final?null:{planes:[],offset:0},0);
      if(count<=0)return false;
      yield emit(planes,count,pts);
      return true;
    }
    for await(const frame of frames){
      signal?.throwIfAborted();
      if(!state)state=configure(step,frame,negotiated(frame.sampleFormat as AudioSampleFormat),options);
      const s=state;
      if(frame.sampleRate!==s.inRate||frame.sampleFormat!==s.inFormat||frame.channels!==s.swr.inChannels)fail('Changing aresample input parameters');
      while(moreData){if(!(yield* flush(false)))moreData=false;}
      const nIn=frame.samples;
      let nOut=Math.trunc(nIn*s.ratio+32);
      const delay=s.swr.delay(BigInt(s.outRate));
      if(delay>0n){const cap=BigInt(Math.max(4096,nOut));nOut+=Number(delay<cap?delay:cap);}
      let pts:bigint|null=null;
      if(frame.pts){
        const {value,timeBase:{num,den}}=frame.pts,inpts=rescale(value,num*BigInt(s.outRate)*BigInt(s.inRate),den);
        if(!int64(inpts))throw new AudioTimestampRefusal('aresample timestamps whose rate rescale overflows int64 are not implemented');
        pts=roundedDiv(s.swr.nextPts(inpts),BigInt(s.inRate));
      }
      const {planes}=allocate(nOut);
      let count:number;
      try{count=s.swr.convert({planes,offset:0},nOut,{planes:frame.planes,offset:0},nIn);}
      catch(error){if(error instanceof SwrError)fail(`aresample: ${error.message}`);throw error;}
      if(count<=0)continue;
      moreData=count===nOut;
      yield emit(planes,count,pts);
    }
    if(!state&&configured)state=configure(step,configured,negotiated(configured.sampleFormat as AudioSampleFormat),options);
    if(!state)return;
    while(moreData){if(!(yield* flush(false)))moreData=false;}
    while(yield* flush(true))signal?.throwIfAborted();
  })();
}
/** Output samples of a whole stream: swr's counts never depend on sample values, so a count-only context replays them. */
export function resampledAudioSamples(step:AudioResampleStep,samples:bigint,inputRate:number):bigint{
  const outRate=aresampleOutputRate(step)??inputRate;
  if(outRate===inputRate)return samples;
  const swr=new SwrContext({inFormat:'fltp',outFormat:'fltp',inRate:inputRate,outRate,inChannels:1,outChannels:1,inMask:4n,outMask:4n,filterSize:step.filterSize,phaseShift:step.phaseShift,linearInterp:step.linearInterp,exactRational:step.exactRational,cutoff:step.cutoff,internalFormat:'fltp',profile:'scalar',maxStateBytes:Number.MAX_SAFE_INTEGER,countOnly:true});
  const chunk=65536,input=new Uint8Array(chunk*4);let total=0n;
  let out=new Uint8Array(0);
  const drain=(inCount:number|null)=>{
    const capacity=Math.trunc((inCount??0)*outRate/inputRate)+4096+64;
    if(out.length<capacity*4)out=new Uint8Array(capacity*4);
    return swr.convert({planes:[out],offset:0},capacity,inCount===null?null:{planes:[input],offset:0},inCount??0);
  };
  for(let left=samples;left>0n;){const n=Number(left<BigInt(chunk)?left:BigInt(chunk));total+=BigInt(drain(n));left-=BigInt(n);for(;;){const more=drain(0);if(more<=0)break;total+=BigInt(more);}}
  for(;;){const n=drain(null);if(n<=0)break;total+=BigInt(n);}
  return total;
}
/** aresample: explicit swresample conversion of rate, sample format and (mono/stereo) layout on the default swr engine. */
export const aresample=defineAudioFilter<AudioResampleStep>({
  name:'aresample',
  examples:['aresample=22050','aresample=48000:filter_size=32:phase_shift=8','aresample=osf=s16:ochl=mono','aresample'],
  clock:true,
  retime:true,
  converter:true,
  parse:parseAudioResample,
  // New frames with their own sizes and timestamps; the reflected tail follows the input's end.
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false,flacInput:true}),
  outputRate:aresampleOutputRate,
  count:(step,samples,rate)=>{
    try{return {samples:rate===undefined?samples:resampledAudioSamples(step,samples,rate),buffers:[]};}
    catch(error){if(error instanceof SwrError)fail(`aresample: ${error.message}`);throw error;}
  },
  // The output link: osf, or every format (the input link always takes every format).
  formats:step=>step.outSampleFormat?[step.outSampleFormat]:nativeSampleFormats,
  outputLayout:(step):AudioChannelLayout|undefined=>step.outLayout?{channels:step.outLayout==='mono'?1:2,channelLayout:step.outLayout,mask:step.outLayout==='mono'?4n:3n}:undefined,
  constraint:step=>step.outLayout?format=>{if(layoutMask(format.channelLayout,format.channels)<0n)fail(`aresample from the ${format.channelLayout} layout to ${step.outLayout} is not implemented (mono and stereo only)`);}:null,
  stream:(step,frames,options,configured,negotiated)=>resampleAudio(step,frames,options,configured,negotiated),
  reserve:(step,context)=>aresampleReservation(step,context)
});
/** Resident memory: the output frame and swr's four internal buffers (postin, midbuf, preout, in_buffer, each grown to a frame), plus the
 * filter bank and the dither noise (2 x max(n, 65536) samples per channel), which live for the whole stream. */
export function aresampleReservation(step:AudioResampleStep,context:AudioReservationContext):AudioReservation{
  const outRate=aresampleOutputRate(step)??context.sampleRate,outFormat=(context.workingFormat??context.sampleFormat) as SwrSampleFormat,outChannels=step.outLayout?step.outLayout==='mono'?1:2:context.channels;
  const rematrix=outChannels!==context.channels||(step.outLayout!==null&&layoutMask(step.outLayout,outChannels)!==layoutMask(context.channels===1?'mono':'stereo',context.channels));
  let internal:string=step.internalFormat??swrInternalFormat(context.sampleFormat as SwrSampleFormat,outFormat,outRate!==context.sampleRate,rematrix);
  if(internal==='s32p')internal='fltp';
  const width=internal==='s16p'?2:internal==='fltp'?4:8;
  let state=0;
  try{if(outRate!==context.sampleRate)state+=swrFilterBankBytes({filterSize:step.filterSize,phaseShift:step.phaseShift,exactRational:step.exactRational,cutoff:step.cutoff},outRate,context.sampleRate,internal as SwrInternalFormat);}
  catch(error){if(error instanceof SwrError)fail(`aresample: ${error.message}`);throw error;}
  if(step.dither!=='none'&&swrDitherScale(internal,outFormat)!==0)state+=2*65536*outChannels*width;
  return {frames:5,buffers:[],stateBytes:BigInt(state)};
}
