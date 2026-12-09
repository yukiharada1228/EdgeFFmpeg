import {parseTimeDuration} from '@edge-ffmpeg/avutil';
import {planAudioTrim,trimAudio} from '../audio-trim.js';
import type {AudioTrimOptions} from '../audio-trim.js';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
export interface AudioTrimStep {readonly name:'atrim';readonly selection:AudioTrimOptions}
type Field = keyof AudioTrimOptions;
/** libavfilter/trim.c atrim_options: name, field and kind in AVOption order. Aliases share a field, so the shorthand order skips them. */
const options:readonly (readonly [string,Field,'duration'|'integer'])[]=[
  ['start','start','duration'],['starti','start','duration'],['end','end','duration'],['endi','end','duration'],
  ['start_pts','startPts','integer'],['end_pts','endPts','integer'],['duration','duration','duration'],['durationi','duration','duration'],
  ['start_sample','startSample','integer'],['end_sample','endSample','integer']
];
const shorthand:readonly Field[]=options.map(([,field])=>field).filter((field,index,all)=>index===0||all[index-1]!==field);
const minimum:Partial<Record<Field,bigint>>={duration:0n,startSample:-1n,endSample:0n};
const MIN=-(1n<<63n),MAX=(1n<<63n)-1n,EXACT=1n<<53n;
function parseValue(name:string,field:Field,kind:'duration'|'integer',text:string):bigint {
  let parsed:bigint;
  if(kind==='duration'){
    try{parsed=parseTimeDuration(text);}catch{throw new AudioFilterError(`Invalid atrim ${name} duration: ${text}`);}
  }else{
    // Native evaluates an expression into a double; only exactly representable integer literals are implemented.
    if(!/^[+-]?\d+$/.test(text))throw new AudioFilterError(`Only integer atrim ${name} values are implemented`);
    parsed=BigInt(text);
    if(parsed< -EXACT||parsed>EXACT)throw new AudioFilterError(`atrim ${name} beyond 2^53 is not implemented`);
  }
  if(parsed<(minimum[field]??MIN)||parsed>MAX)throw new AudioFilterError(`atrim ${name} is out of range`);
  return parsed;
}
const WHITESPACE=' \n\t\r';
/** libavutil opt.c is_key_char. */
const keyChar=(c:string|undefined)=>c!==undefined&&/^[A-Za-z0-9\-_/.]$/.test(c);
/**
 * Native ff_filter_opt_parse: positional values follow the shorthand order until the first key; later options override earlier ones.
 * Each pair is read like av_opt_get_key_value: get_key skips whitespace around the key, and av_get_token
 * trims whitespace around the value. A separator ending the arguments ends parsing without another option.
 */
export function parseAudioTrim(text:string):AudioTrimStep {
  if(text!=='atrim'&&!text.startsWith('atrim='))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  const selection:Partial<Record<Field,bigint>>={},args=text.slice(6);
  if(/['"\\]/.test(args))throw new AudioFilterError('Quoted or escaped atrim options are not implemented');
  let at=0,index=0,positional=true;
  while(at<args.length){
    const field=positional?shorthand[index++]:undefined;
    // get_key: [whitespace] key characters [whitespace] '='; on failure the value starts where the pair does.
    let cursor=at;while(cursor<args.length&&WHITESPACE.includes(args[cursor]!))cursor++;
    const keyStart=cursor;while(keyChar(args[cursor]))cursor++;
    const keyEnd=cursor;while(cursor<args.length&&WHITESPACE.includes(args[cursor]!))cursor++;
    let name:string,valueStart:number;
    if(args[cursor]==='='){positional=false;name=args.slice(keyStart,keyEnd);valueStart=cursor+1;}
    else{
      if(field===undefined)throw new AudioFilterError(`No atrim option name near '${args.slice(at)}'`);
      name=options.find(([,candidate])=>candidate===field)![0];valueStart=at;
    }
    // av_get_token up to ':' (quotes and escapes are refused above), trimmed on both sides.
    const separator=args.indexOf(':',valueStart),valueEnd=separator<0?args.length:separator;
    const value=args.slice(valueStart,valueEnd).replace(/^[ \n\t\r]+|[ \n\t\r]+$/g,'');
    at=separator<0?args.length:separator+1;
    const option=options.find(([candidate])=>candidate===name);
    if(!option)throw new AudioFilterError(`Unsupported atrim option: ${name}`);
    selection[option[1]]=parseValue(name,option[1],option[2],value);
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
