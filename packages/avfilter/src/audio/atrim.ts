import {planAudioTrim,trimAudio} from '../audio-trim.js';
import type {AudioTrimOptions} from '../audio-trim.js';
import {scanTrimOptions,trimOptionValue,trimShorthand} from '../trim-options.js';
import type {TrimOptionSpec} from '../trim-options.js';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
export interface AudioTrimStep {readonly name:'atrim';readonly selection:AudioTrimOptions}
type Field = keyof AudioTrimOptions;
/** libavfilter/trim.c atrim_options: name, field and kind in AVOption order. Aliases share a field, so the shorthand order skips them. */
const options:readonly TrimOptionSpec<Field>[]=[
  ['start','start','duration'],['starti','start','duration'],['end','end','duration'],['endi','end','duration'],
  ['start_pts','startPts','integer'],['end_pts','endPts','integer'],['duration','duration','duration'],['durationi','duration','duration'],
  ['start_sample','startSample','integer'],['end_sample','endSample','integer']
];
const shorthand=trimShorthand(options);
const minimum:Partial<Record<Field,bigint>>={duration:0n,startSample:-1n,endSample:0n};
const literal=(name:string)=>new AudioFilterError(`Only integer atrim ${name} values are implemented`);
const failures={
  noName:(rest:string)=>new AudioFilterError(`No atrim option name near '${rest}'`),
  duration:(name:string,text:string)=>new AudioFilterError(`Invalid atrim ${name} duration: ${text}`),
  emptyInteger:literal,nonLiteral:literal,
  inexact:(name:string)=>new AudioFilterError(`atrim ${name} beyond 2^53 is not implemented`),
  range:(name:string)=>new AudioFilterError(`atrim ${name} is out of range`)
};
/**
 * Native ff_filter_opt_parse: positional values follow the shorthand order until the first key; later options override earlier ones.
 * The shared scanner (../trim-options.ts) reads each pair like av_opt_get_key_value; syntax errors win over value errors.
 */
export function parseAudioTrim(text:string):AudioTrimStep {
  if(text!=='atrim'&&!text.startsWith('atrim='))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  const selection:Partial<Record<Field,bigint>>={},args=text.slice(6);
  if(/['"\\]/.test(args))throw new AudioFilterError('Quoted or escaped atrim options are not implemented');
  for(const {name,value}of scanTrimOptions(args,shorthand,failures)){
    const option=options.find(([candidate])=>candidate===name);
    if(!option)throw new AudioFilterError(`Unsupported atrim option: ${name}`);
    selection[option[1]]=trimOptionValue(name,option[2],value,minimum[option[1]],failures);
  }
  return Object.freeze({name:'atrim',selection:Object.freeze(selection)});
}
/** Whether the selection reads timestamps (not just the received sample count and the first kept sample). */
export function audioTrimUsesClock(selection:AudioTrimOptions):boolean {
  return [selection.start,selection.end,selection.startPts,selection.endPts].some(value=>value!==undefined);
}
/** atrim: one contiguous interval selected by timestamps and received samples; original timestamps are kept. */
export const atrim=defineAudioFilter<AudioTrimStep>({
  name:'atrim',
  // Sample-count selections: planning them needs no clock origin.
  examples:['atrim=start_sample=3:end_sample=9','atrim=end_sample=5'],
  clock:true,
  parse:parseAudioTrim,
  // Frame boundaries and timestamps survive; no sample is generated or allocated.
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:false,formatConstraint:false,rateConversion:false,timeSelection:true,flacInput:true}),
  count(step,samples,rate,{origin}){
    if(rate===undefined)throw new AudioFilterError('atrim planning requires a known sample rate');
    const clock=audioTrimUsesClock(step.selection);
    if(clock&&origin===undefined)throw new AudioFilterError('atrim timestamp selection requires a known input clock origin');
    const plan=planAudioTrim(step.selection,samples,rate,origin??null);
    return {samples:plan.samples,buffers:[],packets:{selection:{start:plan.start,samples:plan.samples}},...(origin!==undefined?{origin:plan.origin}:{})};
  },
  stream:(step,frames,options)=>trimAudio(frames,step.selection,options),
  // Counters only (received samples, next and first timestamps); output frames borrow the input planes.
  reserve:()=>({frames:0,buffers:[],stateBytes:32n})
});
