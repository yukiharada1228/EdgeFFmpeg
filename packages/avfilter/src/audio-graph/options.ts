/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Option tables of FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavfilter/af_amix.c, af_amerge.c,
 * af_join.c and split.c, parsed with the process_options shorthand rules of libavfilter/avfilter.c and the
 * set_string_number/set_string_bool value rules of libavutil/opt.c for constant values.
 * See packages/avfilter/NOTICE-AUDIO-GRAPH.
 */
import {filterOptions} from '../video-syntax.js';
import {AudioGraphError} from './frame.js';
import {parseAmixWeights} from './amix.js';
import type {AmixDuration} from './amix.js';
import type {GraphLayout} from './layout.js';
import {parseGraphLayout} from './layout.js';
/** A refusal that mirrors a native option error (native rejects the same text). */
export class AudioGraphOptionError extends AudioGraphError {}
export type AudioGraphFilterName='amix'|'amerge'|'join'|'asplit';
export const audioGraphFilterNames:readonly AudioGraphFilterName[]=Object.freeze(['amix','amerge','join','asplit']);
export interface AmixConfiguration {readonly filter:'amix';readonly inputs:number;readonly duration:AmixDuration;readonly dropoutTransition:number;readonly weights:readonly number[];readonly weightSum:number;readonly normalize:boolean}
export interface AmergeConfiguration {readonly filter:'amerge';readonly inputs:number}
export interface JoinConfiguration {readonly filter:'join';readonly inputs:number;readonly layout:GraphLayout;readonly map:string|null}
export interface AsplitConfiguration {readonly filter:'asplit';readonly outputs:number}
export type AudioGraphConfiguration=AmixConfiguration|AmergeConfiguration|JoinConfiguration|AsplitConfiguration;
const shorthands:Readonly<Record<AudioGraphFilterName,readonly string[]>>=Object.freeze({
  amix:['inputs','duration','dropout_transition','weights','normalize'],amerge:['inputs','layout_mode'],join:['inputs','channel_layout','map'],asplit:['outputs']
});
/** set_string_number for AV_OPT_TYPE_INT: a decimal integer or a named constant of the option's unit. */
function integer(filter:string,key:string,value:string,min:number,max:number,constants:Readonly<Record<string,number>>={}):number{
  let number:number;
  if(Object.hasOwn(constants,value))number=constants[value]!;
  else if(/^[+-]?\d+$/.test(value))number=Number(value);
  else throw new AudioGraphError(`Only integer constants are implemented for ${filter} option ${key}`);
  if(!(number>=min&&number<=max))throw new AudioGraphOptionError(`Value ${number} for parameter '${key}' out of range [${min} - ${max}]`);
  return number;
}
/** set_string_number for AV_OPT_TYPE_FLOAT: a decimal constant, stored as float32. */
function float(filter:string,key:string,value:string,min:number,max:number):number{
  if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value))throw new AudioGraphError(`Only constant decimal values are implemented for ${filter} option ${key}`);
  const number=Number(value);
  if(!(number>=min&&number<=max))throw new AudioGraphOptionError(`Value ${number} for parameter '${key}' out of range [${min} - ${max}]`);
  return Math.fround(number);
}
/** set_string_bool. */
function bool(key:string,value:string):boolean{
  const lower=value.toLowerCase();
  if(['true','y','yes','enable','enabled','on'].includes(lower))return true;
  if(['false','n','no','disable','disabled','off'].includes(lower))return false;
  if(value==='auto'||!/^[+-]?\d+$/.test(value)||(Number(value)!==0&&Number(value)!==1))throw new AudioGraphOptionError(`Unable to parse "${key}" option value "${value}" as boolean`);
  return value.replace(/^[+-]/,'')!=='0'&&Number(value)===1;
}
/** Parses one filter instance's options (process_options: positional values follow the declaration order until a key appears). */
export function parseAudioGraphFilter(name:AudioGraphFilterName,text:string|null):AudioGraphConfiguration{
  const options=filterOptions(text,shorthands[name],rest=>new AudioGraphOptionError(`${name}: no option name near '${rest}'`));
  const values=new Map<string,string>();
  for(const {key,value}of options){
    if(!shorthands[name].includes(key)){
      if(key==='enable')throw new AudioGraphOptionError(`${name} has no timeline support (option 'enable' not found)`);
      throw new AudioGraphOptionError(`Option '${key}' not found`);
    }
    values.set(key,value);
  }
  const get=(key:string)=>values.get(key);
  switch(name){
    case 'amix':{
      const inputs=get('inputs')===undefined?2:integer(name,'inputs',get('inputs')!,1,32767);
      const duration=(['longest','shortest','first'] as const)[get('duration')===undefined?0:integer(name,'duration',get('duration')!,0,2,{longest:0,shortest:1,first:2})]!;
      const dropoutTransition=get('dropout_transition')===undefined?2:float(name,'dropout_transition',get('dropout_transition')!,0,2147483647);
      const normalize=get('normalize')===undefined?true:bool('normalize',get('normalize')!);
      const {weights,sum}=parseAmixWeights(get('weights')??'1 1',inputs);
      return Object.freeze({filter:name,inputs,duration,dropoutTransition,weights:Object.freeze(weights),weightSum:sum,normalize});
    }
    case 'amerge':{
      const inputs=get('inputs')===undefined?2:integer(name,'inputs',get('inputs')!,1,64);
      const mode=get('layout_mode');
      if(mode!==undefined){const value=integer(name,'layout_mode',mode,0,2,{legacy:0,reset:1,normal:2});if(value!==0)throw new AudioGraphError('Only amerge layout_mode=legacy is implemented');}
      return Object.freeze({filter:name,inputs});
    }
    case 'join':{
      const inputs=get('inputs')===undefined?2:integer(name,'inputs',get('inputs')!,1,2147483647);
      const layout=parseGraphLayout(get('channel_layout')??'stereo','join channel_layout');
      return Object.freeze({filter:name,inputs,layout,map:get('map')??null});
    }
    case 'asplit':{
      const outputs=get('outputs')===undefined?2:integer(name,'outputs',get('outputs')!,1,2147483647);
      return Object.freeze({filter:name,outputs});
    }
  }
}
