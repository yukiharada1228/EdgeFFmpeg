import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import {dynamicsStream,gateKernel,parseDynamicsOptions} from './dynamics.js';
import type {DynamicsOption,GateParameters} from './dynamics.js';
/** Parsed agate options (af_agate.c AVOptions). level_sc is parsed and range-checked but unused: agate passes level_in as the sidechain gain. */
export interface AudioGateStep extends GateParameters {readonly name:'agate';readonly levelSc:number}
/** The agate_sidechaingate AVOption table in declaration order (the positional shorthand order; detection precedes link here), with native defaults and bounds. */
export const agateOptions:readonly DynamicsOption[]=Object.freeze([
  {name:'level_in',key:'levelIn',kind:'double',min:0.015625,max:64,defaultValue:1},
  {name:'mode',key:'mode',kind:'int',min:0,max:1,defaultValue:0,constants:{downward:0,upward:1}},
  {name:'range',key:'range',kind:'double',min:0,max:1,defaultValue:0.06125},
  {name:'threshold',key:'threshold',kind:'double',min:0,max:1,defaultValue:0.125},
  {name:'ratio',key:'ratio',kind:'double',min:1,max:9000,defaultValue:2},
  {name:'attack',key:'attack',kind:'double',min:0.01,max:9000,defaultValue:20},
  {name:'release',key:'release',kind:'double',min:0.01,max:9000,defaultValue:250},
  {name:'makeup',key:'makeup',kind:'double',min:1,max:64,defaultValue:1},
  {name:'knee',key:'knee',kind:'double',min:1,max:8,defaultValue:2.828427125},
  {name:'detection',key:'detection',kind:'int',min:0,max:1,defaultValue:1,constants:{peak:0,rms:1}},
  {name:'link',key:'link',kind:'int',min:0,max:1,defaultValue:0,constants:{average:0,maximum:1}},
  {name:'level_sc',key:'levelSc',kind:'double',min:0.015625,max:64,defaultValue:1}
] as const);
/** Single-input audio gate in pinned packed dbl (FILTER_SINGLE_SAMPLEFMT). sidechaingate (two inputs), timeline enable and runtime commands are refused. */
export const agate=defineAudioFilter<AudioGateStep>({
  name:'agate',
  examples:['agate','agate=threshold=0.05:range=0.01:ratio=4:attack=2:release=80:makeup=2:knee=1','agate=2:upward:0.2:0.3:3:1:50:1:1:peak:maximum:1'],
  parse(text){
    const step=Object.freeze({name:'agate',...parseDynamicsOptions('agate',text,agateOptions)}) as AudioGateStep;
    // log(0) makes thres -inf: upward detection then computes (slope - thres) * ratio + thres = NaN for every detected sample.
    // rms detection squares the threshold first (agate_config_input), so any threshold below ~1.5e-162 reaches the same lin_threshold 0.
    if(step.mode===1&&step.threshold===0)throw new AudioFilterError('agate upward mode with threshold 0 produces NaN gain; not implemented');
    if(step.mode===1&&step.detection===1&&step.threshold*step.threshold===0)throw new AudioFilterError('agate upward mode with an rms threshold that squares to 0 produces NaN gain; not implemented');
    return step;
  },
  // Cross-frame state (lin_slope): output time selection follows the filter.
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>['dbl'],
  stream:(step,frames,options,_configured,negotiated)=>dynamicsStream('agate',rate=>gateKernel(step,rate),frames,options,negotiated),
  // One output frame plus lin_slope.
  reserve:()=>({frames:1,buffers:[],stateBytes:8n})
});
