// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned libavfilter/setpts.c (asetpts), Copyright (c) 2010 Stefano Sabatini; Copyright (c) 2008 Victor Paesa,
// with the option tokenizers of libavutil/avstring.c av_get_token and libavutil/opt.c av_opt_get_key_value. See ../../NOTICE-ASETPTS.
import {compileExpression} from '@edge-ffmpeg/avutil';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {setptsVariables} from '../setpts/state.js';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';

/** A Native-valid asetpts expression or result that this implementation explicitly does not reproduce. */
export class AudioTimestampRefusal extends AudioFilterError {}
export interface AudioSetPtsStep {readonly name:'asetpts';readonly expression:string}

const WHITESPACE=' \n\t\r';
/** libavutil/avstring.c av_get_token: skips leading whitespace, honours '\\' escapes and '...' quotes, stops at an unquoted term character and trims unquoted trailing whitespace. */
export function nativeToken(text:string,at:number,terms:string):{readonly token:string;readonly end:number} {
  let p=at;while(p<text.length&&WHITESPACE.includes(text[p]!))p++;
  let out='',end=0;
  while(p<text.length&&!terms.includes(text[p]!)){
    const c=text[p++]!;
    if(c==='\\'&&p<text.length){out+=text[p++]!;end=out.length;}
    else if(c==='\''){while(p<text.length&&text[p]!=='\'')out+=text[p++]!;if(p<text.length){p++;end=out.length;}}
    else out+=c;
  }
  let length=out.length;while(length>end&&WHITESPACE.includes(out[length-1]!))length--;
  return {token:out.slice(0,length),end:p};
}
/** libavutil/opt.c is_key_char. */
const keyChar=(c:string|undefined)=>c!==undefined&&/^[A-Za-z0-9\-_/.]$/.test(c);
const INT_MAX=2147483647n;
/**
 * The AVFilterContext options (avfilter.c avfilter_options) that av_opt_set_dict2 with AV_OPT_SEARCH_CHILDREN accepts beside `expr`.
 * asetpts has no slice threading or hardware frames, so threads, thread_type and extra_hw_frames change nothing; values are accepted
 * in their plain forms (decimal integers in the option range, and the `auto`/`slice` constants). Expression or flag-arithmetic values
 * that av_opt_set would also accept are refused, and `enable` fails as in Native (asetpts has no timeline support).
 */
function genericOption(key:string,value:string):void {
  const range:Readonly<Record<string,readonly [bigint,string|null]>>={threads:[0n,'auto'],thread_type:[0n,'slice'],extra_hw_frames:[-1n,null]};
  if(key==='enable')throw new AudioFilterError('Timeline (\'enable\' option) is not supported with filter asetpts');
  const option=range[key];
  if(!option)throw new AudioFilterError(`Unsupported asetpts option: ${key}`);
  const [min,constant]=option;
  if(value===constant)return;
  if(!/^-?\d{1,20}$/.test(value))throw new AudioTimestampRefusal(`asetpts generic option ${key} value '${value}' is not implemented (plain decimal integers${constant?` or ${constant}`:''} only)`);
  const number=BigInt(value);
  if(number<min||number>INT_MAX)throw new AudioFilterError(`Value ${value} for asetpts option ${key} out of range [${min} - ${INT_MAX}]`);
}
/**
 * ff_filter_opt_parse with the single asetpts option: the first value may omit `expr=`; every later one needs it, and the last wins.
 * Each pair is read like av_opt_get_key_value (get_key, then av_get_token up to ':').
 */
function optionExpression(args:string):string {
  let expression='PTS',at=0,shorthand=true;
  while(at<args.length){
    let cursor=at;while(cursor<args.length&&WHITESPACE.includes(args[cursor]!))cursor++;
    const keyStart=cursor;while(keyChar(args[cursor]))cursor++;
    const keyEnd=cursor;while(cursor<args.length&&WHITESPACE.includes(args[cursor]!))cursor++;
    let key:string|null=null,valueStart=at;
    if(args[cursor]==='='){key=args.slice(keyStart,keyEnd);valueStart=cursor+1;}
    else if(!shorthand)throw new AudioFilterError(`No asetpts option name near '${args.slice(at)}'`);
    const {token,end}=nativeToken(args,valueStart,':');
    at=end<args.length?end+1:end;shorthand=false;
    if(key===null||key==='expr')expression=token;
    else genericOption(key,token);
  }
  return expression;
}
const constants=new Set(['E','PI','PHI','QP2LAMBDA']);
/** Functions whose results are exact IEEE operations on every reference (no libm, FMA contraction, integer conversion or hidden state). */
const implemented=new Set(['if','ifnot','between','clip','min','max','eq','gt','gte','lt','lte','not','isnan','isinf','floor','ceil','trunc','round','abs','sqrt','sgn']);
/** Every other libavutil/eval.c function name. */
const refused=new Set(['sinh','cosh','tanh','sin','cos','tan','atan','asin','acos','exp','log','time','squish','gauss','mod','ld','st','while','taylor','root','pow','print','random','randomi','hypot','gcd','bitand','bitor','atan2','lerp']);
const prefixes='yzafpnumcdhkKMGTPEZY';
const variables:readonly string[]=setptsVariables;
/**
 * Lexical gate over the whitespace-free expression: every identifier is a setpts variable, a named constant or an implemented
 * function, and no '^', hexadecimal, dB or non-finite literal appears. The libavutil grammar itself is the shared expression engine.
 */
function checkSubset(expression:string):void {
  const text=expression.replace(/[ \t\n\r\v\f]/g,'');
  if(text.length>256)throw new AudioTimestampRefusal('asetpts expressions longer than 256 characters are not implemented');
  let at=0;
  while(at<text.length){
    const rest=text.slice(at);
    if(/^0[xX]/.test(rest))throw new AudioTimestampRefusal('Hexadecimal asetpts expression numbers are not implemented');
    const number=/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest);
    if(number){
      at+=number[0].length;
      if(text.startsWith('dB',at))throw new AudioTimestampRefusal('dB asetpts expression numbers are not implemented');
      if(prefixes.includes(text[at]??'#'))at+=text[at+1]==='i'?2:1;
      if(text[at]==='B')at++;
      continue;
    }
    const identifier=/^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
    if(identifier){
      const name=identifier[0];at+=name.length;
      if(name==='RTCTIME'||name==='RTCSTART')throw new AudioTimestampRefusal(`The nondeterministic asetpts variable ${name} is not implemented`);
      if(variables.includes(name)||constants.has(name)||implemented.has(name))continue;
      if(refused.has(name))throw new AudioTimestampRefusal(`The asetpts expression function ${name}() is not implemented`);
      if(/^(?:inf|nan)/i.test(name))throw new AudioTimestampRefusal('Non-finite asetpts expression literals are not implemented');
      throw new AudioFilterError(`Undefined constant or unknown function '${name}' in asetpts expression '${expression}'`);
    }
    if(rest[0]==='^')throw new AudioTimestampRefusal('The asetpts expression operator ^ is not implemented');
    at++;
  }
}
function compile(expression:string){
  checkSubset(expression);
  try{return compileExpression(expression,{numericProfile:'darwin-arm64',constants:setptsVariables});}
  catch(error){
    const message=error instanceof Error?error.message:String(error);
    if(/limit|bound/i.test(message))throw new AudioTimestampRefusal(`asetpts expression '${expression}' exceeds the implemented expression size bound`);
    throw new AudioFilterError(`Invalid asetpts expression '${expression}'`);
  }
}
/** Native graph parsing (av_get_token up to "[],;"), then ff_filter_opt_parse, then av_expr_parse. */
export function parseAudioSetPts(text:string):AudioSetPtsStep {
  if(text!=='asetpts'&&!text.startsWith('asetpts='))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  const raw=text.slice(8);
  if(raw.includes('\0'))throw new AudioFilterError('Invalid asetpts arguments');
  const graph=nativeToken(raw,0,'[],;');
  if(graph.end!==raw.length)throw new AudioTimestampRefusal(`asetpts with filter graph syntax near '${raw.slice(graph.end)}' is not implemented`);
  const expression=optionExpression(graph.token);
  compile(expression);
  return Object.freeze({name:'asetpts',expression});
}
const I=Object.fromEntries(setptsVariables.map((name,index)=>[name,index])) as Record<typeof setptsVariables[number],number>;
const MIN=-(1n<<63n),MAX=(1n<<63n)-1n;
/** filters.h D2TS: NaN is AV_NOPTS_VALUE, anything else truncates toward zero. Results without a timestamp or beyond int64 are refused. */
function timestamp(value:number):bigint {
  if(Number.isNaN(value))throw new AudioTimestampRefusal('asetpts results without a timestamp (NaN) are not implemented');
  if(value>=9223372036854775808||value<=-9223372036854775808)throw new AudioTimestampRefusal('asetpts results beyond the signed 64-bit timestamp range are not implemented');
  return BigInt(Math.trunc(value));
}
/**
 * setpts.c filter_frame for audio on the link time base 1/sample_rate: N and NB_CONSUMED_SAMPLES count samples, S/NB_SAMPLES are the
 * frame's samples, STARTPTS/STARTT/T_CHANGE latch the first input timestamp, PREV_* follow each frame, and FRAME_RATE/FR are NaN.
 * Frames keep their samples and boundaries; only the timestamp changes. Callers must feed Native frame boundaries.
 */
export function setAudioPts(step:AudioSetPtsStep,frames:AsyncIterable<AudioFrameData>,options:{readonly signal?:AbortSignal|undefined}={}):AsyncIterable<AudioFrameData> {
  const evaluate=compile(step.expression),signal=options.signal;
  return (async function*(){
    const values=new Float64Array(setptsVariables.length),put=(name:typeof setptsVariables[number],value:number)=>{values[I[name]]=value;};
    for(const name of ['PREV_INPTS','PREV_INT','PREV_OUTPTS','PREV_OUTT','STARTPTS','STARTT','T_CHANGE'] as const)put(name,NaN);
    let rate:number|undefined,tb=NaN;
    signal?.throwIfAborted();
    for await(const frame of frames){
      signal?.throwIfAborted();
      if(!Number.isSafeInteger(frame.sampleRate)||frame.sampleRate<1||frame.sampleRate>2147483647||!Number.isSafeInteger(frame.samples)||frame.samples<1)throw new AudioFilterError('Invalid asetpts frame');
      if(rate===undefined){rate=frame.sampleRate;tb=1/rate;put('TB',tb);put('SR',rate);put('SAMPLE_RATE',rate);put('FR',NaN);put('FRAME_RATE',NaN);}
      else if(frame.sampleRate!==rate)throw new AudioFilterError('Changing asetpts input sample rate');
      let input:bigint|null=null;
      if(frame.pts){
        const {value,timeBase:{num,den}}=frame.pts;
        if(typeof value!=='bigint'||typeof num!=='bigint'||typeof den!=='bigint'||num<1n||den<1n)throw new AudioFilterError('Invalid asetpts timestamp');
        const ticks=value*num*BigInt(rate);
        if(ticks%den!==0n)throw new AudioTimestampRefusal('asetpts on timestamps that are not whole samples is not implemented');
        input=ticks/den;
        if(input<=MIN||input>MAX)throw new AudioFilterError('asetpts input timestamp exceeds signed64');
      }
      const pts=input===null?NaN:Number(input),time=pts*tb;
      if(Number.isNaN(values[I.STARTPTS]!)){put('STARTPTS',pts);put('STARTT',time);}
      if(Number.isNaN(values[I.T_CHANGE]!))put('T_CHANGE',time);
      put('PTS',pts);put('T',time);put('S',frame.samples);put('NB_SAMPLES',frame.samples);
      const output=timestamp(evaluate(values));
      yield {...frame,pts:{value:output,timeBase:{num:1n,den:BigInt(rate)}}};
      put('N',values[I.N]!+frame.samples);
      put('PREV_INPTS',pts);put('PREV_INT',time);put('PREV_OUTPTS',Number(output));put('PREV_OUTT',Number(output)*tb);
      put('NB_CONSUMED_SAMPLES',values[I.NB_CONSUMED_SAMPLES]!+frame.samples);
    }
  })();
}
/** asetpts: rewrites each frame's timestamp from an expression; samples and frame boundaries pass through. */
export const asetpts=defineAudioFilter<AudioSetPtsStep>({
  name:'asetpts',
  examples:['asetpts=PTS-STARTPTS','asetpts=N/SR/TB'],
  clock:true,
  retime:true,
  parse:parseAudioSetPts,
  // Metadata only: frames, boundaries and samples survive; no sample is generated or allocated.
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:false,formatConstraint:false,rateConversion:false,timeSelection:true,flacInput:true}),
  // The sample count is unchanged. The clock origin is not modelled: retiming chains run on Native frames (AudioFilterChain.retimes).
  count:(_step,samples)=>({samples,buffers:[]}),
  stream:(step,frames,options)=>setAudioPts(step,frames,options),
  // Twenty-one variables and ten expression registers; frames are yielded with only their timestamp replaced.
  reserve:()=>({frames:0,buffers:[],stateBytes:256n})
});
