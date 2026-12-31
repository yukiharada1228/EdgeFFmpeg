// SPDX-License-Identifier: LGPL-2.1-or-later
// Shared support for the tremolo, vibrato and aphaser ports: the AVOption syntax they share, pinned FFmpeg libavfilter/generate_wave_table.c
// (part of FFmpeg, no individual copyright line) and the libm guard. See ../../NOTICE-MODULATION and docs/contributing/modulation.md.
import {compileExpression} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {scanTrimOptions} from '../trim-options.js';
import {AudioFilterError,packed} from './descriptor.js';
import type {AudioValuePath} from './descriptor.js';
import {fusedMultiplyAddDouble,libmOutcomes} from './biquads-math.js';
export const fail=(message:string):never=>{throw new AudioFilterError(message);};
export interface ModulationOption {
  readonly name:string;readonly min:number;readonly max:number;readonly defaultValue:number;
  /** AV_OPT_TYPE_INT with these AV_OPT_TYPE_CONST names; absent: AV_OPT_TYPE_DOUBLE. */
  readonly constants?:Readonly<Record<string,number>>;
  /** AV_OPT_TYPE_STRING: the value is kept as text (parseModulationArguments().strings); min, max and defaultValue are unused and the default is NULL. */
  readonly text?:true;
}
/** AVFilterContext options every filter also accepts by name; none is implemented here. */
const genericOptions=['thread_type','threads','extra_hw_frames'];
/**
 * Parses `name[=options]` like ff_filter_opt_parse: positional values in AVOption order until the first key, then key=value pairs.
 * Doubles go through set_string_number (av_expr with default/max/min, NaN refused, then the range check); ints accept their unit constants
 * and decimal literals. `enable` is refused with native's message when the filter has no timeline support, and as unimplemented otherwise.
 */
export function parseModulationOptions(filter:string,text:string,table:readonly ModulationOption[],timeline:boolean):Readonly<Record<string,number>>{
  return parseModulationArguments(filter,text,table,timeline).numbers;
}
/** parseModulationOptions with AV_OPT_TYPE_STRING options: `strings` holds each string option that was set (unset ones stay NULL, absent), unescaped text being refused. */
export function parseModulationArguments(filter:string,text:string,table:readonly ModulationOption[],timeline:boolean):{readonly numbers:Readonly<Record<string,number>>;readonly strings:Readonly<Record<string,string>>}{
  if(text!==filter&&!text.startsWith(`${filter}=`))fail(`Unsupported audio filter: ${text}`);
  const values:Record<string,number>={},strings:Record<string,string>={};
  for(const option of table)if(!option.text)values[option.name]=option.defaultValue;
  if(text===filter)return Object.freeze({numbers:Object.freeze(values),strings:Object.freeze(strings)});
  const args=text.slice(filter.length+1);
  if(/['"\\[\];]/.test(args))fail(`Quoted or escaped ${filter} options are not implemented`);
  for(const {name,value}of scanTrimOptions(args,table.map(option=>option.name),{noName:rest=>new AudioFilterError(`No option name near '${rest}' in ${filter}`)})){
    if(name==='enable')fail(timeline?`${filter} timeline enable is not implemented`:`Timeline ('enable' option) is not supported with filter ${filter}`);
    if(genericOptions.includes(name))fail(`${filter} option ${name} is not implemented`);
    const option=table.find(entry=>entry.name===name)??fail(`Unsupported ${filter} option: ${name}`);
    if(option.text){strings[name]=value;continue;}
    let parsed:number;
    if(option.constants){
      const constant=Object.hasOwn(option.constants,value)?option.constants[value]:undefined;
      if(constant===undefined&&!/^[+-]?\d{1,9}$/.test(value))fail(`Only constants and decimal integers are implemented for ${filter} ${name}: '${value}'`);
      parsed=constant??Number(value);
    }else{
      try{parsed=compileExpression(value,{numericProfile:'darwin-arm64',constants:['default','max','min']})(Float64Array.from([option.defaultValue,option.max,option.min]));}
      catch(error){return fail(`Invalid ${filter} ${name} value '${value}': ${(error as Error).message}`);}
      if(Number.isNaN(parsed))fail(`Invalid ${filter} ${name} value '${value}': nan result`);
    }
    if(parsed<option.min||parsed>option.max)fail(`Value ${value} for ${filter} ${name} is out of range [${option.min} - ${option.max}]`);
    values[name]=parsed;
  }
  return Object.freeze({numbers:Object.freeze(values),strings:Object.freeze(strings)});
}
export function checkSampleRate(filter:string,sampleRate:number):void{
  if(!Number.isSafeInteger(sampleRate)||sampleRate<1||sampleRate>2147483647)fail(`${filter} requires a valid sample rate`);
}
/** lrint() in the default round-to-nearest-even mode (frintx then fcvtzs to 64 bits), stored into an int as native does; sizes outside (0, 2^31) are refused. */
export function tableSize(filter:string,value:number):number{
  const low=Math.floor(value),fraction=value-low,rounded=fraction<0.5?low:fraction>0.5?low+1:low%2===0?low:low+1;
  if(!(rounded>=1&&rounded<=2147483647))fail(`${filter} table size ${rounded} is not implemented`);
  return rounded;
}
export type WaveType='sin'|'tri';
const PI=3.141592653589793;
/**
 * ff_generate_wave_table as the pinned darwin-arm64 object code computes it, for every value native may store: `visit(i, values)` receives each
 * entry's admissible doubles d * (max - min) + min (one fused rounding), ascending and distinct, before the caller's sample-format conversion.
 * phase_offset = (uint32)fma(phase / M_PI * 0.5, table_size, 0.5); point = (i + phase_offset) % table_size in uint32; WAVE_SIN reads
 * sin(((point / size) + (point / size)) * M_PI), whose platform-libm result is any double within libmErrorBound of the exact value.
 * WAVE_TRI is exact: d = 2 point / size, then the quarter selected by the uint32 quotient 4 point / size.
 * Passing `sin` (darwinSin) evaluates WAVE_SIN with the reproduced reference-host libm instead: one value per entry, `nearest` being that value.
 */
export function generateWaveTable(type:WaveType,size:number,min:number,max:number,phase:number,visit:(index:number,values:readonly number[],nearest:number)=>void,sin?:(x:number)=>number):void{
  const offset=fusedMultiplyAddDouble(phase/PI*0.5,size,0.5),phaseOffset=offset>=4294967295?4294967295:offset>0?Math.trunc(offset):0,range=max-min;
  for(let i=0;i<size;i++){
    const point=((i+phaseOffset)>>>0)%size;
    if(type==='sin'){
      // With `sin` (the reproduced reference-host libm, darwin-libm.ts) the entry has exactly one value.
      const q=point/size,{nearest,candidates}=sin?{nearest:sin((q+q)*PI),candidates:null}:libmOutcomes('sin',(q+q)*PI),finish=(value:number)=>fusedMultiplyAddDouble((value+1)*0.5,range,min);
      if(!candidates){const value=finish(nearest);visit(i,[value],value);continue;}
      const values=[...new Set(candidates.map(finish))].sort((a,b)=>a-b);
      visit(i,values,finish(nearest));
    }else{
      let d=(point+point)/size;
      const quarter=Math.floor((Math.imul(point,4)>>>0)/size);
      if(quarter===0)d=d+0.5;else if(quarter===1||quarter===2)d=1.5-d;else if(quarter===3)d=d+-1.5;
      const value=fusedMultiplyAddDouble(d,range,min);
      visit(i,[value],value);
    }
  }
}
/** The S16/S32 tail of ff_generate_wave_table: d += d < 0 ? -0.5 : 0.5, then fcvtzs to a saturated int32 (S16 keeps its low 16 bits). */
export function waveTableInteger(value:number):number{
  const shifted=value+(value<0?-0.5:0.5);
  return shifted!==shifted?0:shifted>=2147483647?2147483647:shifted<=-2147483648?-2147483648:Math.trunc(shifted);
}
/** Encoder formats coarse enough that a one-ulp libm difference practically never changes a converted sample (docs/contributing/modulation.md). */
const coarse:readonly string[]=['u8','s16'];
/**
 * Refuses, before output, a filter whose table holds `uncertain` entries unless its output only passes through conversions to a coarse encoder format
 * (the LibmGuard then proves every converted sample). Float, double and s32 outputs, later arithmetic, channel conversion and direct API use are refused.
 */
export function refuseUncertain(filter:string,sampleRate:number,path:AudioValuePath|undefined,uncertain:number):void{
  const last=path?.at(-1);
  if(uncertain&&(last===undefined||!coarse.includes(packed(last))))fail(`${filter} at ${sampleRate} Hz depends on the rounding of the platform libm, which is not reproduced, unless its output is only converted to u8 or s16`);
}
/**
 * Checks values the platform libm leaves uncertain at the place they become exact: `alternatives[i]` is an admissible native value for the sample
 * whose emitted value is `emitted[i]`. Both are converted along the step's value path (AudioValuePath) with the chain's own conversions and must
 * produce the same encoder bytes, or the run fails: the emitted output is then not proven equal to native's.
 */
export class LibmGuard {
  readonly #filter:string;readonly #path:readonly AudioSampleFormat[];readonly #limit:number;
  #emitted=new Float64Array(64);#alternatives=new Float64Array(64);#count=0;
  constructor(filter:string,path:AudioValuePath,maxFrameBytes:number){
    if(!path?.length)fail(`${filter} guard requires a value path`);
    this.#filter=filter;this.#path=path!.map(format=>packed(format));this.#limit=maxFrameBytes;
  }
  /** Queues one uncertain sample; flush() checks the queue. */
  add(emitted:number,alternative:number):void{
    if(Object.is(emitted,alternative))return;
    if(this.#count===this.#emitted.length){
      const grow=(array:Float64Array)=>{const next=new Float64Array(array.length*2);next.set(array);return next;};
      this.#emitted=grow(this.#emitted);this.#alternatives=grow(this.#alternatives);
    }
    this.#emitted[this.#count]=emitted;this.#alternatives[this.#count++]=alternative;
  }
  flush(signal?:AbortSignal):void{
    for(let start=0;start<this.#count;){
      const count=Math.min(this.#count-start,Math.max(1,Math.floor(this.#limit/8)));
      const left=this.#convert(this.#emitted.subarray(start,start+count),signal),right=this.#convert(this.#alternatives.subarray(start,start+count),signal);
      for(let index=0;index<left.length;index++)if(left[index]!==right[index])fail(`${this.#filter} output depends on the rounding of the platform libm, which is not reproduced`);
      start+=count;
    }
    this.#count=0;
  }
  #convert(values:Float64Array,signal?:AbortSignal):Uint8Array{
    let frame={sampleRate:1,channels:1,channelLayout:'mono',sampleFormat:'dbl' as AudioSampleFormat,samples:values.length,planes:[new Uint8Array(Float64Array.from(values).buffer)],pts:null};
    for(const format of this.#path)if(format!==frame.sampleFormat)frame=convertAudioFrame(frame,format,{maxFrameBytes:Math.max(this.#limit,values.length*8),...(signal?{signal}:{})}) as typeof frame;
    return frame.planes[0]!;
  }
}
