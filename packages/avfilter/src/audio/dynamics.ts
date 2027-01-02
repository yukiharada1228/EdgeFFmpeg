import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioConversionOptions,AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {filterOptions} from '../video-syntax.js';
import {darwinExp,darwinLog,fma} from './darwin-libm.js';
import {AudioFilterError} from './descriptor.js';
/** Shared option parsing and per-sample kernels of acompressor/sidechaincompress (af_sidechaincompress.c) and agate/sidechaingate (af_agate.c).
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
    const number=dynamicsOptionValue(filter,option,value);
    if(number===null)throw new AudioFilterError(`Value ${value} for ${filter} option ${key} out of range [${option.min} - ${option.max}]`);
    values[option.key]=number;
  }
  return values;
}
/** One av_opt_set value of a dynamics option: the number, or null when av_opt_set fails with ERANGE (a value outside the AVOption
 * [min, max] doubles). Forms Native would evaluate as expressions are refused with an AudioFilterError.
 */
export function dynamicsOptionValue(filter:string,option:DynamicsOption,value:string):number|null {
  let number:number;
  if(option.kind==='int'){
    if(Object.hasOwn(option.constants,value))number=option.constants[value]!;
    else if(INTEGER.test(value))number=Number(value);
    else throw new AudioFilterError(`Only ${Object.keys(option.constants).join(', ')} or an integer are implemented for ${filter} ${option.name}: ${value}`);
  }else{
    if(!DECIMAL.test(value))throw new AudioFilterError(`Only plain decimal ${filter} ${option.name} values are implemented: ${value}`);
    number=Number(value);
  }
  return number>=option.min&&number<=option.max?number:null;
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
/** Detector input of one interleaved sidechain sample: |x*level_sc| linked by maximum or average, squared for rms detection. */
function detect(data:DataView,offset:number,channels:number,levelSc:number,link:number,detection:number):number {
  let abs=Math.abs(data.getFloat64(offset,true)*levelSc);
  if(link===1)for(let c=1;c<channels;c++){const value=Math.abs(data.getFloat64(offset+c*8,true)*levelSc);abs=value>abs?value:abs;}
  else{for(let c=1;c<channels;c++)abs+=Math.abs(data.getFloat64(offset+c*8,true)*levelSc);abs/=channels;}
  return detection?abs*abs:abs;
}
/** One call of compressor()/gate(): src and dst are interleaved main samples (they may alias), sc the interleaved sidechain. */
export interface DynamicsBlock {readonly src:DataView;readonly dst:DataView;readonly sc:DataView;readonly samples:number;readonly channels:number;readonly scChannels:number;readonly levelIn:number;readonly levelSc:number;readonly signal?:AbortSignal|undefined}
/** The lin_slope of one filter instance, carried across calls from zero. */
export interface DynamicsState {slope:number}
export interface CompressorParameters {readonly levelIn:number;readonly mode:number;readonly threshold:number;readonly ratio:number;readonly attack:number;readonly release:number;readonly makeup:number;readonly knee:number;readonly link:number;readonly detection:number;readonly mix:number}
/** The SidechainCompressContext fields compressor_config_output derives. */
export interface CompressorDerived {readonly thres:number;readonly linKneeStart:number;readonly linKneeStop:number;readonly adjKneeStart:number;readonly adjKneeStop:number;readonly kneeStart:number;readonly kneeStop:number;readonly compressedKneeStart:number;readonly compressedKneeStop:number;readonly attackCoeff:number;readonly releaseCoeff:number}
/** af_sidechaincompress.c compressor_config_output. */
export function compressorConfig(step:CompressorParameters,sampleRate:number):CompressorDerived {
  const {threshold,ratio,knee}=step;
  const thres=darwinLog(threshold),root=Math.sqrt(knee);
  const linKneeStart=threshold/root,linKneeStop=threshold*root,adjKneeStart=linKneeStart*linKneeStart,adjKneeStop=linKneeStop*linKneeStop;
  const kneeStart=darwinLog(linKneeStart),kneeStop=darwinLog(linKneeStop);
  const compressedKneeStart=(kneeStart-thres)/ratio+thres,compressedKneeStop=(kneeStop-thres)/ratio+thres;
  return {thres,linKneeStart,linKneeStop,adjKneeStart,adjKneeStop,kneeStart,kneeStop,compressedKneeStart,compressedKneeStop,attackCoeff:coefficient(step.attack,sampleRate),releaseCoeff:coefficient(step.release,sampleRate)};
}
/** af_sidechaincompress.c compressor() with output_gain, in C order with the reference's fmadd sites. */
export function compressSamples(filter:string,step:CompressorParameters,derived:CompressorDerived,state:DynamicsState,block:DynamicsBlock):void {
  const {mode,ratio,makeup,knee,link,detection,mix}=step,{thres,kneeStart,kneeStop,compressedKneeStart,compressedKneeStop,attackCoeff,releaseCoeff}=derived;
  const {src,dst,sc,samples,channels,scChannels,levelIn,levelSc,signal}=block;
  const detector=mode?(detection?derived.adjKneeStop:derived.linKneeStop):(detection?derived.adjKneeStart:derived.linKneeStart),dry=1.-mix;
  const outputGain=(linSlope:number)=>{
    let slope=darwinLog(linSlope),gain:number,delta:number;
    if(detection)slope*=0.5;
    if(isFakeInfinity(ratio)){gain=thres;delta=0.0;}
    else{gain=(slope-thres)/ratio+thres;delta=1.0/ratio;}
    if(mode){if(knee>1.0&&slope>kneeStart)gain=hermiteInterpolation(slope,kneeStop,kneeStart,kneeStop,compressedKneeStart,1.0,delta);}
    else if(knee>1.0&&slope<kneeStop)gain=hermiteInterpolation(slope,kneeStart,kneeStop,kneeStart,compressedKneeStop,1.0,delta);
    return darwinExp(gain-slope);
  };
  let linSlope=state.slope;
  for(let n=0,offset=0,scOffset=0;n<samples;n++,offset+=channels*8,scOffset+=scChannels*8){
    if((n&2047)===0)signal?.throwIfAborted();
    const abs=detect(sc,scOffset,scChannels,levelSc,link,detection);
    linSlope=fma(abs-linSlope,abs>linSlope?attackCoeff:releaseCoeff,linSlope);
    const detected=mode?linSlope<detector:linSlope>detector;
    const gain=linSlope>0.0&&detected?outputGain(linSlope):1.0;
    const factor=fma(gain*makeup,mix,dry);
    if(!Number.isFinite(factor))throw new AudioFilterError(`${filter} gain is not finite; non-finite output is not implemented`);
    for(let c=0;c<channels;c++)dst.setFloat64(offset+c*8,factor*(src.getFloat64(offset+c*8,true)*levelIn),true);
  }
  state.slope=linSlope;
}
/** af_sidechaincompress.c: compressor_config_output, then compressor() with scsrc = src and level_sc = level_in (acompressor_filter_frame). */
export function compressorKernel(step:CompressorParameters,sampleRate:number):DynamicsKernel {
  const derived=compressorConfig(step,sampleRate);
  const kernel:DynamicsKernel={slope:0,process(data,samples,channels,signal){
    compressSamples('acompressor',step,derived,kernel,{src:data,dst:data,sc:data,samples,channels,scChannels:channels,levelIn:step.levelIn,levelSc:step.levelIn,signal});
  }};
  return kernel;
}
export interface GateParameters {readonly levelIn:number;readonly mode:number;readonly range:number;readonly threshold:number;readonly ratio:number;readonly attack:number;readonly release:number;readonly makeup:number;readonly knee:number;readonly detection:number;readonly link:number}
/** The AudioGateContext fields agate_config_input derives. */
export interface GateDerived {readonly linKneeStart:number;readonly linKneeStop:number;readonly thres:number;readonly kneeStart:number;readonly kneeStop:number;readonly attackCoeff:number;readonly releaseCoeff:number}
/** af_agate.c agate_config_input. */
export function gateConfig(step:GateParameters,sampleRate:number):GateDerived {
  const linThreshold=step.detection?step.threshold*step.threshold:step.threshold,root=Math.sqrt(step.knee);
  const attackCoeff=coefficient(step.attack,sampleRate),releaseCoeff=coefficient(step.release,sampleRate);
  const linKneeStop=linThreshold*root,linKneeStart=linThreshold/root;
  return {linKneeStart,linKneeStop,thres:darwinLog(linThreshold),kneeStart:darwinLog(linKneeStart),kneeStop:darwinLog(linKneeStop),attackCoeff,releaseCoeff};
}
/** af_agate.c gate() with output_gain; ctx->is_disabled never holds (no timeline). */
export function gateSamples(filter:string,step:GateParameters,derived:GateDerived,state:DynamicsState,block:DynamicsBlock):void {
  const {mode,range,ratio,makeup,knee,link,detection}=step,{linKneeStart,linKneeStop,thres,kneeStart,kneeStop,attackCoeff,releaseCoeff}=derived;
  const {src,dst,sc,samples,channels,scChannels,levelIn,levelSc,signal}=block;
  const outputGain=(linSlope:number)=>{
    const slope=darwinLog(linSlope),tratio=isFakeInfinity(ratio)?1000.:ratio;
    let gain=fma(slope-thres,tratio,thres);
    const delta=tratio;
    if(mode){if(knee>1.&&slope<kneeStop)gain=hermiteInterpolation(slope,kneeStop,kneeStart,fma(kneeStop-thres,tratio,thres),kneeStart,delta,1.);}
    else if(knee>1.&&slope>kneeStart)gain=hermiteInterpolation(slope,kneeStart,kneeStop,fma(kneeStart-thres,tratio,thres),kneeStop,delta,1.);
    const value=darwinExp(gain-slope);
    return range>value?range:value;
  };
  let linSlope=state.slope;
  for(let n=0,offset=0,scOffset=0;n<samples;n++,offset+=channels*8,scOffset+=scChannels*8){
    if((n&2047)===0)signal?.throwIfAborted();
    const abs=detect(sc,scOffset,scChannels,levelSc,link,detection);
    linSlope=fma(abs-linSlope,abs>linSlope?attackCoeff:releaseCoeff,linSlope);
    const detected=mode?linSlope>linKneeStart:linSlope<linKneeStop;
    const gain=linSlope>0.0&&detected?outputGain(linSlope):1.0;
    const factor=levelIn*gain*makeup;
    if(!Number.isFinite(factor))throw new AudioFilterError(`${filter} gain is not finite; non-finite output is not implemented`);
    for(let c=0;c<channels;c++)dst.setFloat64(offset+c*8,factor*src.getFloat64(offset+c*8,true),true);
  }
  state.slope=linSlope;
}
/** af_agate.c: agate_config_input, then gate() with scsrc = src and level_sc = level_in (filter_frame). */
export function gateKernel(step:GateParameters,sampleRate:number):DynamicsKernel {
  const derived=gateConfig(step,sampleRate);
  const kernel:DynamicsKernel={slope:0,process(data,samples,channels,signal){
    gateSamples('agate',step,derived,kernel,{src:data,dst:data,sc:data,samples,channels,scChannels:channels,levelIn:step.levelIn,levelSc:step.levelIn,signal});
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
