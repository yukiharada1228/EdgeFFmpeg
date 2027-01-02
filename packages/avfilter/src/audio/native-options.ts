// SPDX-License-Identifier: LGPL-2.1-or-later
// AVOption parsing adapted from pinned FFmpeg libavutil/opt.c (set_string_number, set_string_bool, write_number) and
// libavfilter/avfilter.c (process_options). See ../../NOTICE.
import {compileExpression} from '@edge-ffmpeg/avutil';
import {filterOptions,VideoFilterSyntaxError} from '../video-syntax.js';
import {filterBoolean} from '../video-ops/options.js';
import {AudioFilterError} from './descriptor.js';
/** One AVOption of an audio filter: DOUBLE, INT (optionally with a CONST unit) or BOOL, with native default and range. */
export type AudioOptionSpec=
  |{readonly kind:'double';readonly min:number;readonly max:number;readonly defaultValue:number}
  |{readonly kind:'int';readonly min:number;readonly max:number;readonly defaultValue:number;readonly constants?:Readonly<Record<string,number>>}
  |{readonly kind:'bool';readonly defaultValue:boolean};
/** Generic AVFilterContext options native accepts on every filter; none is implemented by the audio chain. */
const genericOptions=['enable','threads','thread_type','extra_hw_frames'];
const evaluate=(filter:string,name:string,value:string,constants:Readonly<Record<string,number>>):number=>{
  // set_string_number: unit constant names, then an expression over them and default/max/min/none/all. NaN is EINVAL.
  const names=Object.keys(constants);let result:number;
  try{result=compileExpression(value,{numericProfile:'darwin-arm64',constants:names})(Float64Array.from(Object.values(constants)));}
  catch(error){throw new AudioFilterError(`Unable to parse ${filter} option ${name} value ${value}: ${(error as Error).message}`);}
  if(Number.isNaN(result))throw new AudioFilterError(`Unable to parse ${filter} option ${name} value ${value}: not a number`);
  return result;
};
/** llrint under round-to-nearest-even. */
const llrint=(value:number):number=>{const floor=Math.floor(value),difference=value-floor;return difference>0.5||difference===0.5&&floor%2!==0?floor+1:floor;};
export function audioOptionValue(filter:string,name:string,spec:AudioOptionSpec,value:string):number|boolean{
  if(spec.kind==='bool'){
    // set_string_bool: 'auto' is -1 and outside [0,1]; names and whole base-10 integers otherwise.
    try{if(value==='auto')throw new Error('auto');return filterBoolean(value);}
    catch{throw new AudioFilterError(`Unable to parse ${filter} option ${name} value ${value} as boolean`);}
  }
  const named=spec.kind==='int'&&spec.constants&&Object.hasOwn(spec.constants,value)?spec.constants[value]!:undefined;
  const constants={...(spec.kind==='int'?Object.fromEntries(Object.entries(spec.constants??{}).filter(([key])=>/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))):{}),default:spec.defaultValue,max:spec.max,min:spec.min,none:0,all:-1};
  const result=named??evaluate(filter,name,value,constants);
  // write_number: range check on the double, then llrint for INT.
  if(!(result>=spec.min&&result<=spec.max))throw new AudioFilterError(`Value ${value} for ${filter} option ${name} out of range [${spec.min} - ${spec.max}]`);
  return spec.kind==='int'?llrint(result):result;
}
/** Parses `name` or `name=<options>` like process_options: shorthand values fill `shorthand` in order until the first key, a
 * repeated option keeps its last value, aliases map to their canonical key. Returns the canonical values with defaults filled. */
export function parseAudioOptions(filter:string,text:string,specs:Readonly<Record<string,AudioOptionSpec>>,shorthand:readonly string[],aliases:Readonly<Record<string,string>>={}):Record<string,number|boolean>{
  if(text!==filter&&!text.startsWith(`${filter}=`))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  const values:Record<string,number|boolean>=Object.fromEntries(Object.entries(specs).map(([key,spec])=>[key,spec.defaultValue]));
  if(text===filter)return values;
  let options;
  try{options=filterOptions(text.slice(filter.length+1),shorthand,rest=>new AudioFilterError(`No ${filter} option name near ${rest}`));}
  catch(error){if(error instanceof VideoFilterSyntaxError)throw new AudioFilterError(`Invalid ${filter} options: ${error.message}`);throw error;}
  for(const option of options){
    const key=aliases[option.key]??option.key;
    if(genericOptions.includes(key))throw new AudioFilterError(`${filter} option ${option.key} is not implemented`);
    const spec=specs[key];
    if(!spec||!Object.hasOwn(specs,key))throw new AudioFilterError(`Unsupported ${filter} option: ${option.key}`);
    values[key]=audioOptionValue(filter,option.key,spec,option.value);
  }
  return values;
}
