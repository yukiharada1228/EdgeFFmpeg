import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioConversionOptions,AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {filterOptions} from '../video-syntax.js';
import {darwinExp,darwinLog,fma} from './darwin-libm.js';
import {AudioFilterError} from './descriptor.js';
/** Shared option parsing and per-sample kernels of acompressor (af_sidechaincompress.c) and agate (af_agate.c).
 * Every expression is evaluated in the C order; the multiply-adds the pinned darwin-arm64 build contracts to fmadd
 * (verified in af_sidechaincompress.o and af_agate.o) are fused here, and log/exp are the reference libm (darwin-libm.ts).
 */
export type DynamicsOption =
  |{readonly name:string;readonly key:string;readonly kind:'double';readonly min:number;readonly max:number;readonly defaultValue:number}
  |{readonly name:string;readonly key:string;readonly kind:'int';readonly min:number;readonly max:number;readonly defaultValue:number;readonly constants:Readonly<Record<string,number>>};
const DECIMAL=/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/,INTEGER=/^[+-]?\d+$/;
/** AVOption table order is the positional shorthand order. Values: plain decimals for AV_OPT_TYPE_DOUBLE (strtod, which Number reproduces exactly),
 * the unit's constant names or plain integers for AV_OPT_TYPE_INT. Native also evaluates av_expr expressions, SI/dB suffixes and constants
 * (default/min/max); those are refused, since their libm-dependent results would feed double arithmetic unverified.
 */
export function parseDynamicsOptions(filter:string,text:string,table:readonly DynamicsOption[]):Record<string,number> {
  const values:Record<string,number>=Object.fromEntries(table.map(option=>[option.key,option.defaultValue]));
  if(text===filter)return values;
  if(!text.startsWith(`${filter}=`))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  const body=text.slice(filter.length+1);
  if(/['"\\]/.test(body))throw new AudioFilterError(`Quoted or escaped ${filter} options are not implemented`);
  let options;
  try{options=filterOptions(body,table.map(option=>option.name),rest=>new AudioFilterError(`No ${filter} option name near '${rest}'`));}
  catch(error){throw error instanceof AudioFilterError?error:new AudioFilterError(`Invalid ${filter} options: ${(error as Error).message}`);}
  for(const {key,value}of options){
    if(key==='enable')throw new AudioFilterError(`${filter} timeline enable is not implemented`);
    const option=table.find(entry=>entry.name===key);
    if(!option)throw new AudioFilterError(`Unsupported ${filter} option: ${key}`);
    let number:number;
    if(option.kind==='int'){
      if(Object.hasOwn(option.constants,value))number=option.constants[value]!;
      else if(INTEGER.test(value))number=Number(value);
      else throw new AudioFilterError(`Only ${Object.keys(option.constants).join(', ')} or an integer are implemented for ${filter} ${key}: ${value}`);
    }else{
      if(!DECIMAL.test(value))throw new AudioFilterError(`Only plain decimal ${filter} ${key} values are implemented: ${value}`);
      number=Number(value);
    }
    // av_opt_set: a value outside [min, max] is ERANGE; the bounds are the AVOption doubles.
    if(!(number>=option.min&&number<=option.max))throw new AudioFilterError(`Value ${value} for ${filter} option ${key} out of range [${option.min} - ${option.max}]`);
    values[option.key]=number;
  }
  return values;
}
/** hermite.h hermite_interpolation as the reference build compiles it: m0/m1 scaled by width, ct2 and ct3 as fmadd chains, and
 * ct3*t3 + ct2*t2 + ct1*t + ct0 as fmadd(ct1, t, fmadd(ct3, t3, ct2*t2)) + ct0.
 */
export function hermiteInterpolation(x:number,x0:number,x1:number,p0:number,p1:number,m0:number,m1:number):number {
  const width=x1-x0,t=(x-x0)/width,scaled0=m0*width,scaled1=m1*width,t2=t*t,t3=t*t2;
  const ct2=fma(p1,3,fma(p0,-3,scaled0*-2))-scaled1,ct3=fma(p1,-2,fma(p0,2,scaled0))+scaled1;
  return p0+fma(scaled0,t,fma(ct3,t3,t2*ct2));
}
const FAKE_INFINITY=65536.0*65536.0;
const isFakeInfinity=(value:number)=>Math.abs(value-FAKE_INFINITY)<1.0;
/** FFMIN(1., 1. / (time * sample_rate / 4000.)). */
const coefficient=(time:number,sampleRate:number)=>{const value=1./(time*sampleRate/4000.);return 1.<value?1.:value;};
export interface DynamicsKernel {
  /** Gain-reduction state: lin_slope, carried across frames from zero. */
  slope:number;
  /** One interleaved dbl frame in place. */
  process(data:DataView,samples:number,channels:number,signal?:AbortSignal):void;
}
/** Detector input of one interleaved sample: |x*level_sc| linked by maximum or average, squared for rms detection. */
function detect(data:DataView,offset:number,channels:number,levelSc:number,link:number,detection:number):number {
  let abs=Math.abs(data.getFloat64(offset,true)*levelSc);
  if(link===1)for(let c=1;c<channels;c++){const value=Math.abs(data.getFloat64(offset+c*8,true)*levelSc);abs=value>abs?value:abs;}
  else{for(let c=1;c<channels;c++)abs+=Math.abs(data.getFloat64(offset+c*8,true)*levelSc);abs/=channels;}
  return detection?abs*abs:abs;
}
export interface CompressorParameters {readonly levelIn:number;readonly mode:number;readonly threshold:number;readonly ratio:number;readonly attack:number;readonly release:number;readonly makeup:number;readonly knee:number;readonly link:number;readonly detection:number;readonly mix:number}
/** af_sidechaincompress.c: compressor_config_output, then compressor() with scsrc = src and level_sc = level_in (acompressor_filter_frame). */
export function compressorKernel(step:CompressorParameters,sampleRate:number):DynamicsKernel {
  const {levelIn,mode,threshold,ratio,makeup,knee,link,detection,mix}=step;
  const thres=darwinLog(threshold),root=Math.sqrt(knee);
  const linKneeStart=threshold/root,linKneeStop=threshold*root,adjKneeStart=linKneeStart*linKneeStart,adjKneeStop=linKneeStop*linKneeStop;
  const kneeStart=darwinLog(linKneeStart),kneeStop=darwinLog(linKneeStop);
  const compressedKneeStart=(kneeStart-thres)/ratio+thres,compressedKneeStop=(kneeStop-thres)/ratio+thres;
  const attackCoeff=coefficient(step.attack,sampleRate),releaseCoeff=coefficient(step.release,sampleRate);
  const detector=mode?(detection?adjKneeStop:linKneeStop):(detection?adjKneeStart:linKneeStart),dry=1.-mix;
  const outputGain=(linSlope:number)=>{
    let slope=darwinLog(linSlope),gain:number,delta:number;
    if(detection)slope*=0.5;
    if(isFakeInfinity(ratio)){gain=thres;delta=0.0;}
    else{gain=(slope-thres)/ratio+thres;delta=1.0/ratio;}
    if(mode){if(knee>1.0&&slope>kneeStart)gain=hermiteInterpolation(slope,kneeStop,kneeStart,kneeStop,compressedKneeStart,1.0,delta);}
    else if(knee>1.0&&slope<kneeStop)gain=hermiteInterpolation(slope,kneeStart,kneeStop,kneeStart,compressedKneeStop,1.0,delta);
    return darwinExp(gain-slope);
  };
  const kernel:DynamicsKernel={slope:0,process(data,samples,channels,signal){
    let linSlope=kernel.slope;
    for(let n=0,offset=0;n<samples;n++,offset+=channels*8){
      if((n&2047)===0)signal?.throwIfAborted();
      const abs=detect(data,offset,channels,levelIn,link,detection);
      linSlope=fma(abs-linSlope,abs>linSlope?attackCoeff:releaseCoeff,linSlope);
      const detected=mode?linSlope<detector:linSlope>detector;
      const gain=linSlope>0.0&&detected?outputGain(linSlope):1.0;
      const factor=fma(gain*makeup,mix,dry);
      if(!Number.isFinite(factor))throw new AudioFilterError('acompressor gain is not finite; non-finite output is not implemented');
      for(let c=0;c<channels;c++)data.setFloat64(offset+c*8,factor*(data.getFloat64(offset+c*8,true)*levelIn),true);
    }
    kernel.slope=linSlope;
  }};
  return kernel;
}
export interface GateParameters {readonly levelIn:number;readonly mode:number;readonly range:number;readonly threshold:number;readonly ratio:number;readonly attack:number;readonly release:number;readonly makeup:number;readonly knee:number;readonly detection:number;readonly link:number}
/** af_agate.c: agate_config_input, then gate() with scsrc = src and level_sc = level_in (filter_frame); ctx->is_disabled never holds (no timeline). */
export function gateKernel(step:GateParameters,sampleRate:number):DynamicsKernel {
  const {levelIn,mode,range,ratio,makeup,knee,link,detection}=step;
  const linThreshold=detection?step.threshold*step.threshold:step.threshold,root=Math.sqrt(knee);
  const attackCoeff=coefficient(step.attack,sampleRate),releaseCoeff=coefficient(step.release,sampleRate);
  const linKneeStop=linThreshold*root,linKneeStart=linThreshold/root;
  const thres=darwinLog(linThreshold),kneeStart=darwinLog(linKneeStart),kneeStop=darwinLog(linKneeStop);
  const outputGain=(linSlope:number)=>{
    const slope=darwinLog(linSlope),tratio=isFakeInfinity(ratio)?1000.:ratio;
    let gain=fma(slope-thres,tratio,thres);
    const delta=tratio;
    if(mode){if(knee>1.&&slope<kneeStop)gain=hermiteInterpolation(slope,kneeStop,kneeStart,fma(kneeStop-thres,tratio,thres),kneeStart,delta,1.);}
    else if(knee>1.&&slope>kneeStart)gain=hermiteInterpolation(slope,kneeStart,kneeStop,fma(kneeStart-thres,tratio,thres),kneeStop,delta,1.);
    const value=darwinExp(gain-slope);
    return range>value?range:value;
  };
  const kernel:DynamicsKernel={slope:0,process(data,samples,channels,signal){
    let linSlope=kernel.slope;
    for(let n=0,offset=0;n<samples;n++,offset+=channels*8){
      if((n&2047)===0)signal?.throwIfAborted();
      const abs=detect(data,offset,channels,levelIn,link,detection);
      linSlope=fma(abs-linSlope,abs>linSlope?attackCoeff:releaseCoeff,linSlope);
      const detected=mode?linSlope>linKneeStart:linSlope<linKneeStop;
      const gain=linSlope>0.0&&detected?outputGain(linSlope):1.0;
      const factor=levelIn*gain*makeup;
      if(!Number.isFinite(factor))throw new AudioFilterError('agate gain is not finite; non-finite output is not implemented');
      for(let c=0;c<channels;c++)data.setFloat64(offset+c*8,factor*data.getFloat64(offset+c*8,true),true);
    }
    kernel.slope=linSlope;
  }};
  return kernel;
}
/** filter_frame for either filter: frames are converted to the negotiated packed dbl, processed in place in arrival order, timestamps kept. */
export async function* dynamicsStream(filter:string,create:(sampleRate:number)=>DynamicsKernel,frames:AsyncIterable<AudioFrameData>,options:AudioConversionOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData> {
  let kernel:DynamicsKernel|null=null,rate=0,channels=0;
  for await(const frame of frames){
    options.signal?.throwIfAborted();
    if(kernel===null){kernel=create(frame.sampleRate);rate=frame.sampleRate;channels=frame.channels;}
    else if(frame.sampleRate!==rate||frame.channels!==channels)throw new AudioFilterError(`${filter} requires a stable sample rate and channel count`);
    const output=convertAudioFrame(frame,negotiated(frame.sampleFormat as AudioSampleFormat),options);
    if(output.sampleFormat!=='dbl')throw new AudioFilterError(`${filter} requires dbl samples, not ${output.sampleFormat}`);
    const plane=output.planes[0]!,view=new DataView(plane.buffer,plane.byteOffset,plane.byteLength);
    for(let offset=0;offset<plane.byteLength;offset+=8){
      if((offset&131071)===0)options.signal?.throwIfAborted();
      if(!Number.isFinite(view.getFloat64(offset,true)))throw new AudioFilterError(`Non-finite ${filter} input is not yet supported`);
    }
    kernel.process(view,output.samples,output.channels,options.signal);
    yield output;
  }
}
