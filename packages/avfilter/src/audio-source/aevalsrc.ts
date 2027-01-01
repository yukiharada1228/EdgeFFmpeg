// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/aeval.c (Copyright (c) 2011 Stefano Sabatini): aevalsrc and the expression list shared
// with aeval. See ../../NOTICE-AEVAL and docs/contributing/aeval.md.
import {AV_ROUND_NEAR_INF,compileExpression,defaultChannelLayout,rescaleRounding} from '@edge-ffmpeg/avutil';
import type {CompiledExpression,ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {AudioSourceError,AUDIO_SOURCE_INT64_MAX,audioSourceChannelMask,parseAudioSourceOptions} from './options.js';
import type {AudioSourceOption} from './options.js';
import {expressionLibm,unportedLibmCall} from '../expression-libm.js';
import type {AudioSourceDefinition,AudioSourceFrameSize,AudioSourceInstance} from './source.js';

const INT_MAX=2147483647;
/** The unset AV_OPT_TYPE_STRING (NULL) of exprs and channel_layout; a CLI value never contains NUL. */
export const AEVAL_UNSET='\0';
/** aevalsrc_options in AVOption order. */
export const aevalsrcOptions:readonly AudioSourceOption[]=Object.freeze([
 {name:'exprs',field:'exprs',type:{kind:'string',defaultValue:AEVAL_UNSET}},
 {name:'nb_samples',field:'nbSamples',type:{kind:'int',min:0,max:INT_MAX,defaultValue:1024}},
 {name:'n',field:'nbSamples',type:{kind:'int',min:0,max:INT_MAX,defaultValue:1024}},
 {name:'sample_rate',field:'sampleRate',type:{kind:'string',defaultValue:'44100'}},
 {name:'s',field:'sampleRate',type:{kind:'string',defaultValue:'44100'}},
 {name:'duration',field:'duration',type:{kind:'duration',min:-1n,max:AUDIO_SOURCE_INT64_MAX,defaultValue:-1n}},
 {name:'d',field:'duration',type:{kind:'duration',min:-1n,max:AUDIO_SOURCE_INT64_MAX,defaultValue:-1n}},
 {name:'channel_layout',field:'channelLayout',type:{kind:'string',defaultValue:AEVAL_UNSET}},
 {name:'c',field:'channelLayout',type:{kind:'string',defaultValue:AEVAL_UNSET}}
] as const);
/** var_names of aeval.c in declaration order; the values array follows it. */
export const aevalVariables:readonly string[]=Object.freeze(['ch','n','nb_in_channels','nb_out_channels','t','s']);
export const AEVAL_VAR={ch:0,n:1,nbIn:2,nbOut:3,t:4,s:5} as const;
const identifiers=(text:string)=>text.match(/(?<![A-Za-z0-9_.])[A-Za-z_][A-Za-z_0-9]*/g)??[];
/** The clock and per-evaluation logging: their values or side effects are not reproducible from the text. */
const refusedCalls=new Set(['time','print']);
/** av_strtok(buf, "|", &buf): the non-empty '|'-separated tokens. */
export const splitChannelExpressions=(text:string):string[]=>text.split('|').filter(token=>token!=='');
/** The parsed expression list of parse_channel_expressions: one text per output channel (the last repeated up to the expected
 * count), each parsed separately by av_expr_parse (so each output channel keeps its own variables and generators). */
export function channelExpressions(filter:'aevalsrc'|'aeval',exprs:string,expected:number,withVal:boolean):readonly string[]{
 if(exprs===AEVAL_UNSET)throw new AudioSourceError('unsupported',`${filter} without exprs is not implemented (Native fails av_strdup(NULL) with ENOMEM)`);
 if(exprs==='')throw new AudioSourceError('invalid','Channels expressions list is empty');
 const texts=splitChannelExpressions(exprs);
 for(const text of texts)checkExpression(filter,text,withVal);
 if(expected>texts.length){
  if(texts.length===0)throw new AudioSourceError('unsupported',`${filter} with a channel layout and no non-empty channel expression is not implemented (Native parses a NULL expression)`);
  while(texts.length<expected)texts.push(texts.at(-1)!);
 }
 if(expected>0&&texts.length!==expected)throw new AudioSourceError('invalid',`Mismatch between the specified number of channel expressions '${texts.length}' and the number of expected output channels '${expected}' for the specified channel layout`);
 return Object.freeze(texts);
}
const placeholderVal={val:(value:number)=>value};
function checkExpression(filter:string,text:string,withVal:boolean):void{
 const call=identifiers(text).find(name=>refusedCalls.has(name));
 if(call!==undefined)throw new AudioSourceError('unsupported',`${filter} expressions using '${call}' (the clock or per-evaluation logging) are not implemented`);
 const libm=unportedLibmCall(text);
 if(libm!==undefined)throw new AudioSourceError('unsupported',`${filter} expressions using '${libm}' are not implemented (no port of the reference libm's ${libm}; V8's differs in the last bit)`);
 try{compileExpression(text,{numericProfile:'darwin-arm64',constants:aevalVariables,...(withVal?{functions1:placeholderVal}:{})});}
 catch(error){
  const message=error instanceof Error?error.message:'';
  if(text.length>256||/limit|bound|budget|Expression length/.test(message))throw new AudioSourceError('unsupported',`${filter} expression '${text}' exceeds the evaluator's bounds (256 characters, 128 operations, 32 nesting levels) and is not implemented`);
  throw new AudioSourceError('invalid',`Invalid ${filter} expression '${text}': ${message}`);
 }
}
/** The compiled expressions of one instance (separate AVExpr state per output channel). */
export function compileChannelExpressions(texts:readonly string[],numericProfile:ExpressionNumericProfile,val?:(channel:number)=>number):CompiledExpression[]{
 const libm=expressionLibm(numericProfile);
 return texts.map(text=>compileExpression(text,{numericProfile,glibcLibm:true,constants:aevalVariables,...(libm?{libm}:{}),...(val?{functions1:{val}}:{})}));
}
/** ff_parse_channel_layout for the forms ported here (av_channel_layout_from_string; unspecified orders are EINVAL there). */
export function aevalChannelLayout(text:string):{readonly channels:number;readonly mask:bigint}{
 let mask:bigint;
 try{mask=audioSourceChannelMask(text);}
 catch(error){if(error instanceof AudioSourceError&&error.failure==='invalid')throw new AudioSourceError('invalid',`Invalid channel layout '${text}'`);throw error;}
 return {channels:mask.toString(2).replaceAll('0','').length,mask};
}
/** ff_parse_sample_rate: av_strtod, then EINVAL unless the whole text converted to an integer in [1, INT_MAX]. Decimal literals are
 * ported; av_strtod's SI suffixes and hexadecimal forms are refused. */
export function aevalSampleRate(text:string):number{
 const compact=text;
 if(/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(compact)){
  const value=Number(compact);
  if(value<1||!Number.isInteger(value)||value>INT_MAX)throw new AudioSourceError('invalid',`Invalid sample rate '${text}'`);
  return value;
 }
 if(/^[+-]?(?:\d|\.\d)/.test(compact)||/^[+-]?(?:inf|nan)/i.test(compact)||/^0[xX]/.test(compact))throw new AudioSourceError('unsupported',`Sample rate '${text}' uses an av_strtod form that is not implemented (implemented: decimal literals)`);
 throw new AudioSourceError('invalid',`Invalid sample rate '${text}'`);
}
export interface AevalsrcStep {readonly expressions:readonly string[];readonly nbSamples:number;readonly sampleRate:number;readonly duration:bigint;readonly channels:number;readonly channelMask:bigint}
/**
 * init: an explicit channel_layout is parsed first, then the expressions with its channel count; otherwise the expressions give
 * the count and av_channel_layout_default the layout. Then ff_parse_sample_rate. Expressions see ch (0: aevalsrc never sets it),
 * n, nb_in_channels (NaN), nb_out_channels, t and s; val() is aeval's only.
 */
export function parseAevalsrc(args:string|null,numericProfile:ExpressionNumericProfile):AudioSourceDefinition {
 const values=parseAudioSourceOptions('aevalsrc',aevalsrcOptions,args,numericProfile);
 const exprs=values.exprs as string,layoutText=values.channelLayout as string;
 let expressions:readonly string[],mask:bigint,channels:number;
 if(layoutText!==AEVAL_UNSET){
  const layout=aevalChannelLayout(layoutText);
  expressions=channelExpressions('aevalsrc',exprs,layout.channels,false);mask=layout.mask;channels=layout.channels;
 }else{
  expressions=channelExpressions('aevalsrc',exprs,-1,false);
  if(expressions.length<=0)throw new AudioSourceError('invalid',`Invalid number of channels '${expressions.length}' provided`);
  const layout=defaultChannelLayout(expressions.length);
  if(!layout)throw new AudioSourceError('unsupported',`aevalsrc with ${expressions.length} channel expressions (an unspecified-order default layout) is not implemented`);
  mask=layout.mask;channels=expressions.length;
 }
 const sampleRate=aevalSampleRate(values.sampleRate as string),nbSamples=values.nbSamples as number;
 if(nbSamples===0)throw new AudioSourceError('unsupported','aevalsrc nb_samples=0 (frames without samples) is not implemented');
 const step:AevalsrcStep=Object.freeze({expressions,nbSamples,sampleRate,duration:values.duration as bigint,channels,channelMask:mask});
 const total=step.duration>=0n?rescaleRounding(step.duration,BigInt(sampleRate),1000000n,AV_ROUND_NEAR_INF):null;
 if(total!==null&&total<0n)throw new AudioSourceError('unsupported','aevalsrc durations whose sample count overflows int64 are not implemented');
 return Object.freeze({
  name:'aevalsrc' as const,sampleRate,channels,channelMask:mask,sampleFormat:'dblp' as const,durationSamples:total,step,
  create:():AudioSourceInstance=>createAevalsrc(step,total,numericProfile)
 });
}
function createAevalsrc(step:AevalsrcStep,total:bigint|null,numericProfile:ExpressionNumericProfile):AudioSourceInstance {
 let expressions:CompiledExpression[]|null=null,n=0n,pts=0n;
 // config_props: s, nb_in_channels = NAN, nb_out_channels; ch stays 0 (the zeroed context).
 const values=new Float64Array(6);values[AEVAL_VAR.s]=step.sampleRate;values[AEVAL_VAR.nbIn]=NaN;values[AEVAL_VAR.nbOut]=step.channels;
 return {
  next():AudioSourceFrameSize|null {
   // activate: t = av_rescale(n, AV_TIME_BASE, sample_rate); EOF once t reaches the duration, then the frame clipped to the rescaled duration.
   if(total!==null){
    const t=rescaleRounding(n,1000000n,BigInt(step.sampleRate),AV_ROUND_NEAR_INF);
    if(t>=step.duration)return null;
    const remaining=total-pts,samples=remaining<BigInt(step.nbSamples)?Number(remaining):step.nbSamples;
    if(samples===0)return null;
    const frame={samples,pts};pts+=BigInt(samples);n+=BigInt(samples);return frame;
   }
   const frame={samples:step.nbSamples,pts};pts+=BigInt(step.nbSamples);n+=BigInt(step.nbSamples);return frame;
  },
  render():void {throw new Error('aevalsrc renders planar doubles');},
  renderPlanar(samples:number,start:bigint,outputs:readonly Float64Array[]):void {
   expressions??=compileChannelExpressions(step.expressions,numericProfile);
   for(let i=0;i<samples;i++){
    const index=Number(start)+i;
    values[AEVAL_VAR.n]=index;values[AEVAL_VAR.t]=index*1/step.sampleRate;
    for(let channel=0;channel<expressions.length;channel++)outputs[channel]![i]=expressions[channel]!(values);
   }
  }
 };
}
