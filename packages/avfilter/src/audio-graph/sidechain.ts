/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavfilter/af_sidechaincompress.c
 * (Copyright (C) 2001-2010 Krzysztof Foltman, Markus Schmidt, Thor Harald Johansen and others; Copyright (c) 2015 Paul B Mahol)
 * sidechaincompress activate, query_formats, config_output and process_command, and libavfilter/af_agate.c (Copyright (C)
 * 2001-2010 Krzysztof Foltman, Markus Schmidt, Thor Harald Johansen, Damien Zammit) sidechaingate activate, scquery_formats,
 * scconfig_output and its ff_filter_process_command. The per-sample compressor()/gate() kernels are the shared ports in
 * ../audio/dynamics.ts. See packages/avfilter/NOTICE-SIDECHAIN.
 */
import {AudioFilterError} from '../audio/descriptor.js';
import {acompressorOptions} from '../audio/acompressor.js';
import {agateOptions} from '../audio/agate.js';
import {compressSamples,compressorConfig,dynamicsOptionValue,gateConfig,gateSamples,parseDynamicsOptions} from '../audio/dynamics.js';
import type {CompressorDerived,CompressorParameters,DynamicsOption,DynamicsState,GateDerived,GateParameters} from '../audio/dynamics.js';
import {GraphFilter,acknowledgeStatus,consumeFrame,filterFrame,forwardStatusBackAll,inlinkRequestFrame,outlinkFrameWanted,setInStatus} from './engine.js';
import type {GraphLink} from './engine.js';
import {SampleFifo} from './fifo.js';
import {AudioGraphError,silentFrame} from './frame.js';
import type {GraphFrame} from './frame.js';
export type SidechainFilterName='sidechaincompress'|'sidechaingate';
export interface SidechainCompressSettings extends CompressorParameters {readonly levelSc:number}
export interface SidechainGateSettings extends GateParameters {readonly levelSc:number}
export type SidechainConfiguration=
  |{readonly filter:'sidechaincompress';readonly settings:SidechainCompressSettings}
  |{readonly filter:'sidechaingate';readonly settings:SidechainGateSettings};
/** The shared AVOption table of each filter (AVFILTER_DEFINE_CLASS_EXT sidechaincompress_acompressor / agate_sidechaingate). */
export const sidechainOptions:Readonly<Record<SidechainFilterName,readonly DynamicsOption[]>>=Object.freeze({sidechaincompress:acompressorOptions,sidechaingate:agateOptions});
const dynamicsError=(error:unknown,optionError?:(message:string)=>Error):never=>{
  if(error instanceof AudioFilterError){
    // Errors Native reports for the same text (range, unknown key, missing key) mirror its option failure; the rest are unimplemented forms.
    if(optionError&&/out of range|^Unsupported \w+ option|option name near/.test(error.message))throw optionError(error.message);
    throw new AudioGraphError(error.message);
  }
  throw error;
};
/** ff_filter_opt_parse over the filter's AVOptions (positional in declaration order), then the refusals of the single-input ports.
 * optionError builds the error for texts Native rejects too. */
export function parseSidechainOptions(filter:SidechainFilterName,text:string|null,optionError:(message:string)=>Error):SidechainConfiguration{
  let values:Record<string,number>;
  try{values=parseDynamicsOptions(filter,text===null?filter:`${filter}=${text}`,sidechainOptions[filter]);}catch(error){return dynamicsError(error,optionError);}
  if(filter==='sidechaincompress')return Object.freeze({filter,settings:Object.freeze(values) as unknown as SidechainCompressSettings});
  const settings=Object.freeze(values) as unknown as SidechainGateSettings;
  // As for agate: log(0) makes thres -inf, and upward detection then computes NaN for every detected sample.
  if(settings.mode===1&&settings.threshold===0)throw new AudioGraphError('sidechaingate upward mode with threshold 0 produces NaN gain; not implemented');
  if(settings.mode===1&&settings.detection===1&&settings.threshold*settings.threshold===0)throw new AudioGraphError('sidechaingate upward mode with an rms threshold that squares to 0 produces NaN gain; not implemented');
  return Object.freeze({filter,settings});
}
/** AVERROR(ENOSYS) and AVERROR(ERANGE) as process_command results. */
export const ENOSYS=-78,ERANGE=-34;
const views=(frame:GraphFrame)=>{const plane=frame.planes[0]!;return new DataView(plane.buffer,plane.byteOffset,plane.byteLength);};
/** SidechainCompressContext / AudioGateContext with the shared sidechain activate(): both inputs buffered in AVAudioFifos and processed in
 * runs of the samples both hold. Links run at 1/sample_rate (outlink->time_base = inputs[0]->time_base), so the pts advance by nb_samples.
 */
export class SidechainFilter extends GraphFilter {
  private readonly fifos=[new SampleFifo(),new SampleFifo()];private pts=0n;
  private settings:Record<string,number>;private readonly state:DynamicsState={slope:0};
  private compressor:CompressorDerived|null=null;private gate:GateDerived|null=null;
  constructor(name:string,private readonly configuration:SidechainConfiguration,private readonly main:{channels:number;sampleRate:number},private readonly scChannels:number){
    super(name);
    this.settings={...configuration.settings};
    // config_output: compressor_config_output(outlink) / agate_config_input(ctx->inputs[0]); both pads share the sample rate.
    if(configuration.filter==='sidechaincompress')this.compressor=compressorConfig(this.settings as unknown as CompressorParameters,main.sampleRate);
    else this.gate=gateConfig(this.settings as unknown as GateParameters,main.sampleRate);
  }
  /** Samples held in the two FIFOs (resident-state accounting). */
  heldBytes():number{return this.fifos.reduce((sum,fifo)=>sum+fifo.pending().reduce((bytes,frame)=>bytes+frame.planes.reduce((total,plane)=>total+plane.byteLength,0),0),0);}
  /** process_command: ff_filter_process_command (av_opt_find2 over the runtime options, then av_opt_set), and for sidechaincompress
   * compressor_config_output again on success; sidechaingate keeps its agate_config_input values. Returns ENOSYS for unknown options
   * and ERANGE (no change) for out-of-range values; forms Native would evaluate as expressions throw.
   */
  command(cmd:string,arg:string):number{
    const filter=this.configuration.filter,option=sidechainOptions[filter].find(entry=>entry.name===cmd);
    if(!option)return ENOSYS;
    // av_expr_parse of an empty argument fails (EINVAL) before any change.
    if(arg==='')return -22;
    let value:number|null;
    try{value=dynamicsOptionValue(filter,option,arg);}catch(error){return dynamicsError(error);}
    if(value===null)return ERANGE;
    this.settings[option.key]=value;
    if(filter==='sidechaincompress')this.compressor=compressorConfig(this.settings as unknown as CompressorParameters,this.main.sampleRate);
    return 0;
  }
  private check(frame:GraphFrame):void{
    const view=views(frame);
    for(let offset=0;offset<view.byteLength;offset+=8){
      if((offset&131071)===0)this.graph.budget.signal?.throwIfAborted();
      if(!Number.isFinite(view.getFloat64(offset,true)))throw new AudioGraphError(`Non-finite ${this.configuration.filter} input is not implemented`);
    }
  }
  private consume(index:number):void{
    const link:GraphLink=this.inputs[index]!,frame=consumeFrame(link,this.graph.budget);
    if(frame){this.check(frame);this.fifos[index]!.write(frame);}
  }
  activate():number{
    const outlink=this.outputs[0]!,budget=this.graph.budget;
    if(forwardStatusBackAll(outlink,this))return 0;
    this.consume(0);this.consume(1);
    const samples=Math.min(this.fifos[0]!.size,this.fifos[1]!.size);
    if(samples){
      const {channels,sampleRate}=this.main;
      const out=silentFrame('dbl',channels,sampleRate,samples,this.pts,budget);
      const main=silentFrame('dbl',channels,sampleRate,samples,null,budget),sc=silentFrame('dbl',this.scChannels,sampleRate,samples,null,budget);
      this.fifos[0]!.read(main,samples);this.fifos[1]!.read(sc,samples);
      this.pts+=BigInt(samples);
      const s=this.settings,block={src:views(main),dst:views(out),sc:views(sc),samples,channels,scChannels:this.scChannels,levelIn:s.levelIn!,levelSc:s.levelSc!,signal:budget.signal};
      try{
        if(this.compressor)compressSamples('sidechaincompress',s as unknown as CompressorParameters,this.compressor,this.state,block);
        else gateSamples('sidechaingate',s as unknown as GateParameters,this.gate!,this.state,block);
      }catch(error){if(error instanceof AudioFilterError)throw new AudioGraphError(error.message);throw error;}
      const ret=filterFrame(outlink,out);
      if(ret<0)return ret;
    }
    // FF_FILTER_FORWARD_STATUS for the main input, then the sidechain.
    for(const link of this.inputs){
      const [status,pts]=acknowledgeStatus(link);
      if(status){setInStatus(outlink,status,pts);return 0;}
    }
    if(outlinkFrameWanted(outlink)){
      if(!this.fifos[0]!.size)inlinkRequestFrame(this.inputs[0]!);
      if(!this.fifos[1]!.size)inlinkRequestFrame(this.inputs[1]!);
    }
    return 0;
  }
}
