// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/aeval.c (Copyright (c) 2011 Stefano Sabatini): the aeval filter.
// See ../../NOTICE-AEVAL and docs/contributing/aeval.md.
import type {AudioFrameData,ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import type {AudioChannelLayout} from './descriptor.js';
import {AudioSourceError} from '../audio-source/options.js';
import {AEVAL_UNSET,AEVAL_VAR,aevalChannelLayout,channelExpressions,compileChannelExpressions} from '../audio-source/aevalsrc.js';
/**
 * EvalContext of aeval after init: the expression list text, the channel_layout mode ('same': the input layout, the expressions
 * parsed at config_output against its channel count) and, otherwise, the parsed expressions, whose count fixes the output layout
 * (FF_COUNT2LAYOUT: an unspecified order, whatever layout was named).
 */
export interface AudioEvalStep {readonly name:'aeval';readonly exprs:string;readonly same:boolean;readonly expressions:readonly string[]|null}
const WHITESPACE=' \n\t\r';
/** av_get_token: leading whitespace skipped, '\\' keeps the next character, '...' keeps its content, trailing unescaped whitespace
 * trimmed; stops at the first character of `term`. Returns the token and the rest (starting at the terminator). */
function getToken(text:string,term:string):{readonly token:string;readonly rest:string}{
 let at=0,out='',end=0;
 while(at<text.length&&WHITESPACE.includes(text[at]!))at++;
 while(at<text.length&&!term.includes(text[at]!)){
  const c=text[at++]!;
  if(c==='\\'&&at<text.length){out+=text[at++];end=out.length;}
  else if(c==='\''){while(at<text.length&&text[at]!=='\'')out+=text[at++];if(at<text.length){at++;end=out.length;}}
  else out+=c;
 }
 let length=out.length;while(length>end&&WHITESPACE.includes(out[length-1]!))length--;
 return {token:out.slice(0,length),rest:text.slice(at)};
}
const keyCharacter=(c:string|undefined)=>c!==undefined&&/[A-Za-z0-9_/.-]/.test(c);
const fail=(message:string):never=>{throw new AudioFilterError(message);};
const sourceFailure=(error:unknown):never=>{if(error instanceof AudioSourceError)throw new AudioFilterError(error.message);throw error;};
/** The graph parser's av_get_token of the arguments (one quoting level), then process_options: positional exprs, channel_layout
 * until the first key, av_opt_get_key_value pairs separated by ':' (each value through av_get_token again), last wins. */
export function parseAeval(text:string):AudioEvalStep{
 if(text!=='aeval'&&!text.startsWith('aeval='))fail(`Unsupported audio filter: ${text}`);
 const raw=text==='aeval'?'':text.slice(6);
 if(/[[\];]/.test(raw.replace(/\\./g,'').replace(/'[^']*'/g,'')))fail('aeval arguments with graph labels or chain separators are not implemented');
 let args=getToken(raw,'').token;
 const values:Record<'exprs'|'channelLayout',string>={exprs:AEVAL_UNSET,channelLayout:AEVAL_UNSET};
 const shorthand=['exprs','channel_layout'];let index=0,positional=true;
 while(args.length>0){
  let cursor=0;while(keyCharacter(args[cursor]))cursor++;
  let name:string;
  if(cursor>0&&args[cursor]==='='){name=args.slice(0,cursor);args=args.slice(cursor+1);positional=false;}
  else{const implicit=positional?shorthand[index]:undefined;if(implicit===undefined)fail(`No option name near '${args}'`);name=implicit!;}
  index++;
  const value=getToken(args,':');args=value.rest.startsWith(':')?value.rest.slice(1):value.rest;
  if(name==='exprs')values.exprs=value.token;
  else if(name==='channel_layout'||name==='c')values.channelLayout=value.token;
  else if(name==='enable')fail('aeval timeline expressions (enable=) are not implemented');
  else if(['threads','thread_type','extra_hw_frames'].includes(name))fail(`aeval generic option ${name} is not implemented`);
  else fail(`Error applying option '${name}' to filter 'aeval': Option not found`);
 }
 const same=values.channelLayout==='same';
 let expressions:readonly string[]|null=null;
 try{
  if(same){
   // init leaves the expressions to config_output; their syntax is still checked here, before any output.
   channelExpressions('aeval',values.exprs,-1,true);
  }else if(values.channelLayout!==AEVAL_UNSET){
   const layout=aevalChannelLayout(values.channelLayout);
   expressions=channelExpressions('aeval',values.exprs,layout.channels,true);
  }else{
   expressions=channelExpressions('aeval',values.exprs,-1,true);
   if(expressions.length<=0)fail(`Invalid number of channels '${expressions.length}' provided`);
  }
 }catch(error){sourceFailure(error);}
 if(expressions&&expressions.length>64)fail(`aeval with ${expressions.length} output channels is not implemented`);
 return Object.freeze({name:'aeval' as const,exprs:values.exprs,same,expressions:expressions?Object.freeze([...expressions]):null});
}
/** config_output's expression list for an input channel count. */
function configuredExpressions(step:AudioEvalStep,inputChannels:number):readonly string[]{
 if(!step.same)return step.expressions!;
 try{return channelExpressions('aeval',step.exprs,inputChannels,true);}catch(error){return sourceFailure(error);}
}
/** The expressions' profile: the darwin-arm64 reference (the audio chains carry no platform selection). */
const profile:ExpressionNumericProfile='darwin-arm64';
/** val(ch): channel_values[FFMIN((int)ch, nb_in_channels - 1)] with the arm64 saturating conversion (NaN to 0). A negative index
 * reads outside the array in Native and is refused. */
const channelIndex=(value:number,inputs:number)=>{
 const index=Number.isNaN(value)?0:value>=2147483647?2147483647:value<=-2147483648?-2147483648:Math.trunc(value);
 const clamped=Math.min(index,inputs-1);
 if(clamped<0)throw new AudioFilterError('aeval val() of a negative channel (an out-of-bounds read in Native) is not implemented');
 return clamped;
};
async function* evaluate(step:AudioEvalStep,frames:AsyncIterable<AudioFrameData>,options:{readonly maxFrameBytes:number;readonly signal?:AbortSignal},negotiated:(input:never)=>string):AsyncIterable<AudioFrameData>{
 const {maxFrameBytes,signal}=options;
 let state:{readonly expressions:((values?:ArrayLike<number>)=>number)[];readonly inputs:number;readonly rate:number;readonly layout:string;readonly channelValues:Float64Array;readonly values:Float64Array;n:number}|null=null;
 for await(const frame of frames){
  signal?.throwIfAborted();
  const target=negotiated(frame.sampleFormat as never);if(target!=='dblp')fail(`aeval cannot work in ${target}`);
  if(!Number.isSafeInteger(frame.samples)||frame.samples<1||!Number.isSafeInteger(frame.channels)||frame.channels<1)fail('Invalid aeval input frame');
  const input=convertAudioFrame(frame,'dblp',{maxFrameBytes,...(signal?{signal}:{})});
  if(!state){
   // config_output: n = 0, nb_in_channels, nb_out_channels, s = the input rate, t = NAN until the first frame.
   const texts=configuredExpressions(step,input.channels),channelValues=new Float64Array(input.channels),inputs=input.channels;
   const expressions=compileChannelExpressions(texts,profile,channel=>channelValues[channelIndex(channel,inputs)]!);
   const values=new Float64Array(6);values[AEVAL_VAR.nbIn]=inputs;values[AEVAL_VAR.nbOut]=texts.length;values[AEVAL_VAR.s]=input.sampleRate;values[AEVAL_VAR.t]=NaN;
   const layout=step.same?input.channelLayout:`${texts.length} channels`;
   state={expressions,inputs,rate:input.sampleRate,layout,channelValues,values,n:0};
  }else if(input.channels!==state.inputs||input.sampleRate!==state.rate)fail('aeval requires a stable input format');
  const outputs=state.expressions.length,samples=input.samples;
  if(outputs*samples*8>maxFrameBytes)fail('aeval output frame exceeds allocation limit');
  const sources=input.planes.map(plane=>new Float64Array(plane.buffer,plane.byteOffset,samples));
  const planes=Array.from({length:outputs},()=>new Float64Array(samples));
  // filter_frame: t0 = TS2T(pts, time_base); per sample n and t = t0 + i * (double)1 / sample_rate, then every output channel with ch.
  const t0=input.pts===null?NaN:Number(input.pts.value)*(Number(input.pts.timeBase.num)/Number(input.pts.timeBase.den));
  const {values,channelValues,expressions}=state;
  for(let i=0;i<samples;i++,state.n++){
   if((i&4095)===4095)signal?.throwIfAborted();
   values[AEVAL_VAR.n]=state.n;values[AEVAL_VAR.t]=t0+i*1/state.rate;
   for(let c=0;c<state.inputs;c++)channelValues[c]=sources[c]![i]!;
   for(let j=0;j<outputs;j++){values[AEVAL_VAR.ch]=j;planes[j]![i]=expressions[j]!(values);}
  }
  yield {sampleRate:input.sampleRate,channels:outputs,channelLayout:state.layout,sampleFormat:'dblp',samples,planes:planes.map(plane=>new Uint8Array(plane.buffer)),pts:input.pts,...(input.metadata?{metadata:input.metadata}:{})};
 }
}
/** aeval (libavfilter/aeval.c): one expression per output channel over the input samples, in pinned planar double. */
export const aeval=defineAudioFilter<AudioEvalStep>({
 name:'aeval',
 examples:['aeval=val(0)*0.5','aeval=val(ch)/2:c=same','aeval=val(0)|-val(0)+n/s*0','aeval=exprs=(val(0)+val(1))/2:channel_layout=mono'],
 parse:parseAeval,
 // t reads each input frame's pts and n counts samples across frames; the expression state persists.
 capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
 // t = t0 + i/sample_rate restarts from each frame's pts, so its doubles follow Native's input frame boundaries.
 nativeFrames:true,
 formats:()=>['dblp'],
 outputLayout:(step):AudioChannelLayout|undefined=>step.same?undefined:Object.freeze({channels:step.expressions!.length,channelLayout:`${step.expressions!.length} channels`,mask:null}),
 constraint:step=>format=>{configuredExpressions(step,format.channels);},
 stream:(step,frames,options,_configured,negotiated)=>evaluate(step,frames,options,negotiated as never),
 // One output frame plus one double per input channel (channel_values).
 reserve:(_step,{channels})=>({frames:1,buffers:[],stateBytes:BigInt(channels*8)})
});
