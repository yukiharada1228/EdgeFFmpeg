// SPDX-License-Identifier: LGPL-2.1-or-later
// Audio clip reversal adapted from pinned FFmpeg libavfilter/f_reverse.c (filter_frame, areverse_request_frame,
// reverse_samples_planar, reverse_samples_packed). Copyright (c) 2015 Derek Buitenhuis. See ../../NOTICE-REVERSE.
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {scanTrimOptions} from '../trim-options.js';
import {AudioTimestampRefusal} from './asetpts.js';
import {AudioFilterError,defineAudioFilter,widths} from './descriptor.js';
import type {AudioReservation} from './descriptor.js';
export interface AudioReverseStep {readonly name:'areverse'}
const generic=['threads','thread_type','extra_hw_frames'];
/** ff_filter_opt_parse with no AVClass: every value needs a key, and only the AVFilterContext options exist. */
export function parseAudioReverse(text:string):AudioReverseStep {
  if(text!=='areverse'&&!text.startsWith('areverse='))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  const args=text==='areverse'?'':text.slice(9).trim();
  if(/['"\\]/.test(args))throw new AudioFilterError('Quoted or escaped areverse options are not implemented');
  for(const {name}of scanTrimOptions(args,[],{noName:rest=>new AudioFilterError(`No areverse option name near '${rest}'`)})){
    if(name==='enable')throw new AudioFilterError("Timeline ('enable' option) not supported with filter 'areverse'");
    if(generic.includes(name))throw new AudioFilterError(`areverse generic option ${name} is not implemented`);
    throw new AudioFilterError(`Unsupported areverse option: ${name}`);
  }
  return Object.freeze({name:'areverse'});
}
/** Samples per reserved buffer: whole-input buffering is declared as this many-sample buffers, each within one frame allocation. */
export const reverseReservationSamples=1024;
/** Per buffered frame: the frame pointer plus its int64 pts and duration entries. */
export const reverseFrameStateBytes=24;
/** The resident reservation of an input of `samples` samples: every sample buffered once, plus the per-frame arrays. */
export function audioReverseReservation(samples:bigint):AudioReservation {
  const unit=BigInt(reverseReservationSamples),whole=samples/unit,rest=samples%unit;
  const buffers=[...(whole?[{samples:reverseReservationSamples,copies:Number(whole)}]:[]),...(rest?[{samples:Number(rest),copies:1}]:[])];
  return {frames:0,buffers,stateBytes:BigInt(reverseFrameStateBytes)*(whole+(rest?1n:0n))};
}
const int64=(value:bigint)=>BigInt.asIntN(64,value);
/** reverse_samples_planar / reverse_samples_packed: swaps whole samples (every channel of a packed sample together) end to end. */
export function reverseAudioSamples(frame:AudioFrameData):Uint8Array[] {
  const planar=frame.sampleFormat.endsWith('p'),width=widths[planar?frame.sampleFormat.slice(0,-1):frame.sampleFormat];
  if(width===undefined)throw new AudioFilterError('Invalid areverse sample format');
  const block=planar?width:width*frame.channels;
  return frame.planes.map(plane=>{
    if(plane.length!==frame.samples*block)throw new AudioFilterError('Invalid areverse plane');
    const out=new Uint8Array(plane.length);
    for(let i=0,j=frame.samples-1;j>=0;i++,j--)out.set(plane.subarray(j*block,(j+1)*block),i*block);
    return out;
  });
}
/**
 * areverse on the link time base 1/sample_rate: filter_frame keeps every frame with its pts. After the input EOF,
 * areverse_request_frame emits the frames last first with reversed samples; frame k (counting from 0) gets
 * pts[k] - nb_samples, where nb_samples accumulates pts[k+1] - pts[k] minus the emitted frame's sample count while more than
 * one frame remains. Frame sizes therefore come out in reverse order and contiguous input stays contiguous from the first
 * input pts. Every frame is copied (AVFILTERPAD_FLAG_NEEDS_WRITABLE) and held until EOF; maxStateBytes bounds the copies.
 */
export function reverseAudio(frames:AsyncIterable<AudioFrameData>,options:{readonly signal?:AbortSignal|undefined;readonly maxStateBytes?:number|undefined}={}):AsyncIterable<AudioFrameData> {
  const signal=options.signal;
  return (async function*(){
    const held:AudioFrameData[]=[],pts:bigint[]=[];let bytes=0,rate:number|undefined;
    for await(const frame of frames){
      signal?.throwIfAborted();
      if(!Number.isSafeInteger(frame.sampleRate)||frame.sampleRate<1||!Number.isSafeInteger(frame.samples)||frame.samples<1)throw new AudioFilterError('Invalid areverse frame');
      if(rate===undefined)rate=frame.sampleRate;else if(frame.sampleRate!==rate)throw new AudioFilterError('Changing areverse input sample rate');
      if(!frame.pts)throw new AudioTimestampRefusal('areverse of frames without timestamps is not implemented');
      const {value,timeBase:{num,den}}=frame.pts;
      if(num!==1n||den!==BigInt(rate))throw new AudioTimestampRefusal('areverse on a time base other than 1/sample_rate is not implemented');
      const copy=reverseAudioSamples(frame),size=copy.reduce((sum,plane)=>sum+plane.length,0)+reverseFrameStateBytes;
      if(options.maxStateBytes!==undefined&&bytes+size>options.maxStateBytes)throw new AudioFilterError(`areverse buffering ${held.length+1} frames exceeds the ${options.maxStateBytes}-byte state budget`);
      bytes+=size;held.push({...frame,planes:copy});pts.push(value);
    }
    let nbSamples=0n,flushIdx=0;
    while(held.length){
      signal?.throwIfAborted();
      const out=held.pop()!,stamp=int64(pts[flushIdx++]!-nbSamples);
      if(held.length>0)nbSamples=int64(nbSamples+pts[flushIdx]!-pts[flushIdx-1]!-BigInt(out.samples));
      yield {...out,pts:{value:stamp,timeBase:{num:1n,den:BigInt(rate!)}}};
    }
  })();
}
/** areverse: buffers the whole input and emits it backwards, frame sizes in reverse order, on rebased timestamps. */
export const areverse=defineAudioFilter<AudioReverseStep>({
  name:'areverse',
  examples:['areverse','areverse='],
  clock:true,
  retime:true,
  buffersInput:true,
  parse:parseAudioReverse,
  // Every frame is copied and held until EOF; the output keeps the sample count but not the frame order or timestamps.
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false,flacInput:false}),
  count:(_step,samples)=>({samples,buffers:[]}),
  stream:(_step,frames,options)=>reverseAudio(frames,options),
  // A planned input is buffered whole. An input of unknown length declares state no buffer budget holds, so planners refuse it.
  reserve:(_step,{samples})=>samples===undefined?{frames:0,buffers:[],stateBytes:BigInt(Number.MAX_SAFE_INTEGER)}:audioReverseReservation(samples)
});
