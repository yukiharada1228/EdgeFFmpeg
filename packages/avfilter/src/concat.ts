// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of pinned FFmpeg 9.0.2 libavfilter/avf_concat.c (946fcce07b6dcd0331c8cc609192aeff5e1924f8): concat_options
// with the AV_OPT_TYPE_INT/BOOL rules of libavutil/opt.c (set_string_number, set_string_bool, write_number) and the
// shorthand rules of libavfilter/avfilter.c ff_filter_opt_parse, init's pad layout, config_output, push_frame,
// find_next_delta_ts, send_silence and flush_segment. See ../NOTICE-CONCAT.
import {AV_ROUND_NEAR_INF,compileExpression,rescaleQRounding,rescaleRounding} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {scanTrimOptions} from './trim-options.js';
import type {FilterMediaType,FilterPads,FilterToken} from './filter-topology.js';
import {filterBoolean} from './video-ops/options.js';

/** exitCode is the Native status (EINVAL 234, ERANGE 222, AVERROR_OPTION_NOT_FOUND 8, AVERROR_PATCHWELCOME 176) for Native
 * errors; explicit refusals of behaviour this port does not reproduce exit 1 with diagnostic unsupported-filter. */
export class ConcatError extends Error {
 constructor(message:string,readonly exitCode=234,readonly diagnostic:'invalid-arguments'|'unsupported-filter'|'resource-budget'='invalid-arguments'){super(message);}
}
export interface ConcatSettings {readonly segments:number;readonly video:number;readonly audio:number;readonly unsafe:boolean}
/** AV_TIME_BASE_Q: every output link's time base ("enhancement: find a common one"). */
export const CONCAT_TIME_BASE:Rational=Object.freeze({num:1n,den:1000000n});
/** Filter pads this port accepts: parseFilterTopology's per-filter and per-graph pad budget. */
export const CONCAT_MAX_INPUTS=32;
const INT_MAX=2147483647,INT64_MIN=-(1n<<63n),INT64_MAX=(1n<<63n)-1n;
const native=(message:string,exitCode=234)=>new ConcatError(message,exitCode);
const refusal=(message:string)=>new ConcatError(message,1,'unsupported-filter');
const applying=(name:string,reason:string)=>`Error applying option '${name}' to filter 'concat': ${reason}`;
const builtins=['E','PI','PHI','QP2LAMBDA'];
/** llrint: round half to even. */
const llrint=(value:number)=>{const floor=Math.floor(value),diff=value-floor;return diff>0.5||diff===0.5&&floor%2!==0?floor+1:floor;};
/** concat_options in AVOption order (the shorthand order). */
const OPTIONS=[['n',2,1,INT_MAX],['v',1,0,INT_MAX],['a',0,0,INT_MAX]] as const;
const SHORTHAND=['n','v','a','unsafe'];
const GENERIC=['threads','thread_type','extra_hw_frames'];
/** set_string_number then write_number for AV_OPT_TYPE_INT: default/max/min/none/all, EINVAL on a parse failure or NaN, the
 * double range check (ERANGE), then llrint. */
function integer(name:string,text:string,fallback:number,minimum:number,maximum:number):number{
 if(text.trim()==='')throw native(applying(name,'Invalid argument'));
 let value:number;
 try{value=compileExpression(text,{numericProfile:'linux-x64',constants:['default','max','min','none','all']})(Float64Array.of(fallback,maximum,minimum,0,-1));}
 catch{if(/^\s*[A-Za-z_]\w*\s*$/.test(text)&&!builtins.includes(text.trim()))throw native(applying(name,'Invalid argument'));throw refusal(`concat ${name} value ${JSON.stringify(text)} is not implemented`);}
 if(Number.isNaN(value))throw native(applying(name,'Invalid argument'));
 if(maximum<value||minimum>value)throw native(applying(name,'Result too large'),222);
 return llrint(value);
}
/** ff_filter_opt_parse: positional values in shorthand order until the first key, each option applied in order (later values
 * override earlier ones). Native's errors come first; enable (concat has no timeline support) fails like Native at init. */
export function parseConcatOptions(args:string|null):ConcatSettings{
 const values:Record<string,number>={n:2,v:1,a:0};let unsafe=false,refused:ConcatError|null=null,timeline=false;
 if(args!==null){
  if(/['\\]/.test(args))throw refusal('Quoted or escaped concat options are not implemented');
  for(const {name,value}of scanTrimOptions(args,SHORTHAND,{noName:rest=>native(`No option name near '${rest}'`)})){
   const option=OPTIONS.find(([candidate])=>candidate===name);
   if(option){values[name]=integer(name,value,option[1],option[2],option[3]);continue;}
   if(name==='unsafe'){
    // set_string_bool: the boolean names, else a whole strtol; outside [0,1] is "Unable to parse ... as boolean".
    try{unsafe=filterBoolean(value);}catch{throw native(applying(name,'Invalid argument'));}
    continue;
   }
   if(name==='enable'){timeline=true;continue;}
   if(name.startsWith('/')&&(SHORTHAND.includes(name.slice(1))||GENERIC.includes(name.slice(1))||name==='/enable')){refused??=refusal(`concat option ${name} (loading the value from a file) is not implemented`);continue;}
   if(GENERIC.includes(name)){refused??=refusal(`concat generic option ${name} is not implemented`);continue;}
   throw native(applying(name,'Option not found'),8);
  }
 }
 if(timeline)throw native("Timeline ('enable' option) not supported with filter 'concat'",176);
 if(refused)throw refused;
 const settings=Object.freeze({segments:values.n!,video:values.v!,audio:values.a!,unsafe});
 if(settings.video+settings.audio===0)throw native('A filtergraph has zero outputs, this is not supported',178);
 const streams=settings.video+settings.audio;
 if(settings.segments*streams>CONCAT_MAX_INPUTS||streams>CONCAT_MAX_INPUTS)throw refusal(`concat with more than ${CONCAT_MAX_INPUTS} input pads is not implemented`);
 return settings;
}
export interface ConcatPad {readonly name:string;readonly type:FilterMediaType;readonly stream:number;readonly output:number}
export interface ConcatInputPad extends ConcatPad {readonly segment:number}
/** init: input pads in%d:v%d/in%d:a%d segment by segment (video streams then audio streams), output pads out:v%d/out:a%d. */
export function concatPads(settings:ConcatSettings):{readonly inputs:readonly ConcatInputPad[];readonly outputs:readonly ConcatPad[]}{
 const outputs:ConcatPad[]=[],inputs:ConcatInputPad[]=[];
 for(const [type,count]of [['video',settings.video],['audio',settings.audio]] as const)for(let stream=0;stream<count;stream++)outputs.push(Object.freeze({name:`out:${type[0]}${stream}`,type,stream,output:outputs.length}));
 for(let segment=0;segment<settings.segments;segment++)for(const output of outputs)inputs.push(Object.freeze({name:`in${segment}:${output.type[0]}${output.stream}`,type:output.type,stream:output.stream,output:output.output,segment}));
 return Object.freeze({inputs:Object.freeze(inputs),outputs:Object.freeze(outputs)});
}
/** The topology resolver entry for -filter_complex graphs: pad counts and media types from the options. */
export function concatFilterPads(token:FilterToken):FilterPads<ConcatSettings>{
 const settings=parseConcatOptions(token.options),pads=concatPads(settings);
 return {inputs:pads.inputs.length,outputs:pads.outputs.length,inputTypes:pads.inputs.map(pad=>pad.type),outputTypes:pads.outputs.map(pad=>pad.type),configuration:settings};
}
export interface ConcatVideoLink {readonly width:number;readonly height:number;readonly sampleAspectRatio:Rational;readonly frameRate:Rational}
export interface ConcatVideoOutput extends ConcatVideoLink {readonly timeBase:Rational;readonly variableRate:boolean}
const int32=(value:bigint)=>value>=-2147483648n&&value<=2147483647n;
/** config_output for video output out_no: size, SAR and frame rate of segment 0's link, VFR (1/0) when any segment's rate
 * differs field by field, and the size/SAR check (a missing SAR adopts the first non-zero one). The error names segment 0's
 * pads, as upstream indexes input_pads with in_no and out_no. unsafe=1 with a mismatch, where Native feeds frames of the
 * wrong shape downstream, is refused. */
export function configureConcatVideoOutput(settings:ConcatSettings,output:number,links:readonly ConcatVideoLink[]):ConcatVideoOutput{
 const pads=concatPads(settings),pad=pads.outputs[output];
 if(!pad||pad.type!=='video'||links.length!==settings.segments)throw new RangeError('Invalid concat video configuration');
 for(const link of links)if(!Number.isInteger(link.width)||!Number.isInteger(link.height)||link.width<1||link.height<1||![link.sampleAspectRatio.num,link.sampleAspectRatio.den,link.frameRate.num,link.frameRate.den].every(int32))throw new RangeError('Invalid concat video link');
 const first=links[0]!;let frameRate=first.frameRate,sar=first.sampleAspectRatio;
 for(const link of links.slice(1))if(link.frameRate.num!==frameRate.num||link.frameRate.den!==frameRate.den){frameRate={num:1n,den:0n};break;}
 const inputName=pads.inputs[output]!.name;
 for(const link of links.slice(1)){
  if(!sar.num)sar=link.sampleAspectRatio;
  if(first.width!==link.width||first.height!==link.height||sar.num!==link.sampleAspectRatio.num&&link.sampleAspectRatio.num!==0n||sar.den!==link.sampleAspectRatio.den){
   const message=`Input link ${inputName} parameters (size ${link.width}x${link.height}, SAR ${link.sampleAspectRatio.num}:${link.sampleAspectRatio.den}) do not match the corresponding output link ${inputName} parameters (${first.width}x${first.height}, SAR ${sar.num}:${sar.den})`;
   if(!settings.unsafe)throw native(message);
   throw refusal(`concat unsafe=1 with mismatched segments is not implemented (${message})`);
  }
 }
 return Object.freeze({width:first.width,height:first.height,sampleAspectRatio:Object.freeze({...sar}),frameRate:Object.freeze({...frameRate}),timeBase:CONCAT_TIME_BASE,variableRate:frameRate.den===0n});
}
/** One input link: its time base and, for audio, its sample rate (video links have none, as inlink->sample_rate is 0). */
export interface ConcatInputLink {readonly timeBase:Rational;readonly sampleRate:number}
/** A frame pushed on an input: pts and duration in the input time base (AV_NOPTS_VALUE is refused), samples for audio. */
export interface ConcatInputFrame {readonly pts:bigint;readonly duration:bigint;readonly samples?:number}
/** A frame on output `output`: pts and duration in CONCAT_TIME_BASE (duration is the rescaled input duration). */
export interface ConcatOutputFrame {readonly output:number;readonly pts:bigint;readonly duration:bigint}
/** A silence frame send_silence emits on an audio output after a segment (samples zero-filled, pts in CONCAT_TIME_BASE). */
export interface ConcatSilence {readonly output:number;readonly pts:bigint;readonly samples:number}
const rescaleQ=(value:bigint,from:Rational,to:Rational)=>rescaleQRounding(value,from,to,AV_ROUND_NEAR_INF);
/**
 * The timestamp state of one concat instance (ConcatContext: cur_idx, delta_ts, nb_in_active and each input's pts,
 * nb_frames and eof): frames in the current segment are restamped by push_frame, and the last input to end a segment
 * runs flush_segment (find_next_delta_ts, then send_silence on every audio output unless it was the last segment).
 * Per-output frame sequences do not depend on the order in which the current segment's inputs deliver, so a caller may
 * feed the inputs of a segment in any interleaving.
 */
export class ConcatTimeline {
 readonly #settings:ConcatSettings;readonly #links:readonly ConcatInputLink[];readonly #outputs:number;
 readonly #state:{pts:bigint;frames:bigint;eof:boolean}[];
 #current=0;#delta=0n;#active:number;
 constructor(settings:ConcatSettings,links:readonly ConcatInputLink[]){
  this.#settings=settings;this.#outputs=settings.video+settings.audio;
  if(links.length!==settings.segments*this.#outputs)throw new RangeError('Concat input link count mismatch');
  for(const [index,link]of links.entries()){const audio=index%this.#outputs>=settings.video;if(link.timeBase.num<1n||link.timeBase.den<1n||!int32(link.timeBase.num)||!int32(link.timeBase.den)||(audio?!(Number.isInteger(link.sampleRate)&&link.sampleRate>0&&link.sampleRate<=INT_MAX):link.sampleRate!==0))throw new RangeError('Invalid concat input link');}
  this.#links=Object.freeze(links.map(link=>Object.freeze({timeBase:Object.freeze({...link.timeBase}),sampleRate:link.sampleRate})));
  this.#state=links.map(()=>({pts:0n,frames:0n,eof:false}));this.#active=this.#outputs;
 }
 /** Index of the first input of the current segment (cur_idx). */
 get currentInput():number{return this.#current;}
 get segment():number{return this.#current/this.#outputs;}
 /** The timestamp added to the current segment's frames (delta_ts). */
 get delta():bigint{return this.#delta;}
 get finished():boolean{return this.#current>=this.#links.length;}
 #check(input:number):void{if(!Number.isInteger(input)||input<this.#current||input>=this.#current+this.#outputs||this.finished)throw new Error('Concat input is not in the current segment');if(this.#state[input]!.eof)throw new Error('Concat input already ended');}
 /** push_frame. */
 frame(input:number,frame:ConcatInputFrame):ConcatOutputFrame{
  this.#check(input);if(typeof frame.pts!=='bigint'||frame.pts<=INT64_MIN||frame.pts>INT64_MAX)throw new ConcatError('concat input frames without timestamps are not implemented',1,'unsupported-filter');
  const link=this.#links[input]!,state=this.#state[input]!,output=input%this.#outputs;
  const pts=rescaleQ(frame.pts,link.timeBase,CONCAT_TIME_BASE),duration=rescaleQ(frame.duration,link.timeBase,CONCAT_TIME_BASE);
  state.pts=pts;state.frames++;
  if(link.sampleRate){
   if(!Number.isInteger(frame.samples)||frame.samples!<0)throw new RangeError('Audio concat frames need a sample count');
   state.pts=BigInt.asIntN(64,state.pts+rescaleQ(BigInt(frame.samples!),{num:1n,den:BigInt(link.sampleRate)},CONCAT_TIME_BASE));
  }else if(state.frames>=2n)state.pts=rescaleRounding(state.pts,state.frames,state.frames-1n,AV_ROUND_NEAR_INF);
  return Object.freeze({output,pts:BigInt.asIntN(64,pts+this.#delta),duration});
 }
 /** close_input on an input status, then flush_segment when it was the segment's last active input. */
 end(input:number):readonly ConcatSilence[]{
  this.#check(input);this.#state[input]!.eof=true;this.#active--;
  return this.#active?Object.freeze([]):this.#flush();
 }
 /** find_next_delta_ts and flush_segment's send_silence calls. */
 #flush():readonly ConcatSilence[]{
  const first=this.#current;let segmentDelta=this.#state[first]!.pts;
  for(let index=first+1;index<first+this.#outputs;index++)if(this.#state[index]!.pts>segmentDelta)segmentDelta=this.#state[index]!.pts;
  this.#delta=BigInt.asIntN(64,this.#delta+segmentDelta);this.#current+=this.#outputs;this.#active=this.#outputs;
  const silence:ConcatSilence[]=[];
  if(this.#current<this.#links.length)for(let stream=this.#settings.video;stream<this.#outputs;stream++){
   const input=first+stream,state=this.#state[input]!,rate=this.#links[input]!.sampleRate,rateBase={num:1n,den:BigInt(rate)};
   // Unreachable: segmentDelta is the maximum of the segment's input pts (upstream returns AVERROR_INVALIDDATA).
   if(state.pts<INT64_MIN+segmentDelta||segmentDelta<state.pts)throw new Error('Concat segment end precedes an input end');
   const base=BigInt.asIntN(64,state.pts+this.#delta-segmentDelta);
   let remaining=rescaleQ(segmentDelta-state.pts,CONCAT_TIME_BASE,rateBase),sent=0n,chunk=BigInt(Math.max(9600,Math.trunc(rate/5)));
   while(remaining){
    if(remaining<chunk)chunk=remaining;
    if(chunk>BigInt(INT_MAX))throw new Error('Concat silence frame too large');
    silence.push(Object.freeze({output:stream,pts:BigInt.asIntN(64,base+rescaleQ(sent,rateBase,CONCAT_TIME_BASE)),samples:Number(chunk)}));
    sent+=chunk;remaining-=chunk;
    if(silence.length>1<<20)throw new ConcatError('concat silence padding exceeds the frame budget',1,'resource-budget');
   }
  }
  return Object.freeze(silence);
 }
}
