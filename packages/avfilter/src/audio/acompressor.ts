import {defineAudioFilter} from './descriptor.js';
import {compressorKernel,dynamicsStream,parseDynamicsOptions} from './dynamics.js';
import type {CompressorParameters,DynamicsOption} from './dynamics.js';
/** Parsed acompressor options (af_sidechaincompress.c AVOptions). level_sc is parsed and range-checked but unused: acompressor passes level_in as the sidechain gain. */
export interface AudioCompressorStep extends CompressorParameters {readonly name:'acompressor';readonly levelSc:number}
/** The sidechaincompress_acompressor AVOption table in declaration order (the positional shorthand order), with native defaults and bounds. */
export const acompressorOptions:readonly DynamicsOption[]=Object.freeze([
  {name:'level_in',key:'levelIn',kind:'double',min:0.015625,max:64,defaultValue:1},
  {name:'mode',key:'mode',kind:'int',min:0,max:1,defaultValue:0,constants:{downward:0,upward:1}},
  {name:'threshold',key:'threshold',kind:'double',min:0.000976563,max:1,defaultValue:0.125},
  {name:'ratio',key:'ratio',kind:'double',min:1,max:20,defaultValue:2},
  {name:'attack',key:'attack',kind:'double',min:0.01,max:2000,defaultValue:20},
  {name:'release',key:'release',kind:'double',min:0.01,max:9000,defaultValue:250},
  {name:'makeup',key:'makeup',kind:'double',min:1,max:64,defaultValue:1},
  {name:'knee',key:'knee',kind:'double',min:1,max:8,defaultValue:2.82843},
  {name:'link',key:'link',kind:'int',min:0,max:1,defaultValue:0,constants:{average:0,maximum:1}},
  {name:'detection',key:'detection',kind:'int',min:0,max:1,defaultValue:1,constants:{peak:0,rms:1}},
  {name:'level_sc',key:'levelSc',kind:'double',min:0.015625,max:64,defaultValue:1},
  {name:'mix',key:'mix',kind:'double',min:0,max:1,defaultValue:1}
] as const);
/** Single-input audio compressor in pinned packed dbl (FILTER_SINGLE_SAMPLEFMT). sidechaincompress (two inputs), timeline enable and runtime commands are refused. */
export const acompressor=defineAudioFilter<AudioCompressorStep>({
  name:'acompressor',
  examples:['acompressor','acompressor=threshold=0.05:ratio=8:attack=5:release=100:makeup=2:knee=4','acompressor=2:upward:0.5:4:1:50:1:1:maximum:peak:1:0.5'],
  parse(text){
    return Object.freeze({name:'acompressor',...parseDynamicsOptions('acompressor',text,acompressorOptions)}) as AudioCompressorStep;
  },
  // Cross-frame state (lin_slope): output time selection follows the filter.
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>['dbl'],
  stream:(step,frames,options,_configured,negotiated)=>dynamicsStream('acompressor',rate=>compressorKernel(step,rate),frames,options,negotiated),
  // One output frame plus lin_slope.
  reserve:()=>({frames:1,buffers:[],stateBytes:8n})
});
