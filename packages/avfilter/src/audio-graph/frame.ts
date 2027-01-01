/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Sample copies follow FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavutil/samplefmt.c
 * av_samples_copy / av_samples_set_silence. See packages/avfilter/NOTICE-AUDIO-GRAPH.
 */
import {bytesPerSample,isPlanar} from './formats.js';
import type {GraphSampleFormat} from './formats.js';
export class AudioGraphError extends Error {}
/** A frame inside the audio graph. Every link runs at one sample rate with time base 1/sampleRate, so pts counts samples. */
export interface GraphFrame {
  readonly format:GraphSampleFormat;
  readonly channels:number;
  readonly sampleRate:number;
  readonly samples:number;
  /** One plane per channel when planar, else one interleaved plane; each exactly samples*bytes(*channels) long. */
  readonly planes:readonly Uint8Array[];
  readonly pts:bigint|null;
}
export const planeBytes=(format:GraphSampleFormat,channels:number,samples:number)=>samples*bytesPerSample(format)*(isPlanar(format)?1:channels);
export interface FrameBudget {readonly maxFrameBytes:number;readonly signal?:AbortSignal|undefined}
/** ff_get_audio_buffer: a silent frame (av_samples_set_silence: 0x80 for u8/u8p, else zero bytes). */
export function silentFrame(format:GraphSampleFormat,channels:number,sampleRate:number,samples:number,pts:bigint|null,budget:FrameBudget):GraphFrame{
  const bytes=planeBytes(format,channels,samples),planes=isPlanar(format)?channels:1;
  if(!Number.isSafeInteger(bytes*planes)||bytes*planes>budget.maxFrameBytes)throw new AudioGraphError('Audio graph frame exceeds maxFrameBytes');
  const data=new Uint8Array(bytes*planes);if(format==='u8'||format==='u8p')data.fill(0x80);
  return Object.freeze({format,channels,sampleRate,samples,planes:Object.freeze(Array.from({length:planes},(_,plane)=>data.subarray(plane*bytes,(plane+1)*bytes))),pts});
}
/** av_samples_copy of `count` samples from src at srcOffset into dst at dstOffset (same format and channel count). */
export function copySamples(dst:GraphFrame,dstOffset:number,src:GraphFrame,srcOffset:number,count:number):void{
  if(dst.format!==src.format||dst.channels!==src.channels)throw new AudioGraphError('Sample copy between different formats');
  const unit=bytesPerSample(src.format)*(isPlanar(src.format)?1:src.channels);
  for(let plane=0;plane<src.planes.length;plane++)dst.planes[plane]!.set(src.planes[plane]!.subarray(srcOffset*unit,(srcOffset+count)*unit),dstOffset*unit);
}
/** A view of the samples [offset, offset+count) sharing storage (framequeue skip / frame reference semantics). */
export function sliceFrame(frame:GraphFrame,offset:number,count:number,pts:bigint|null):GraphFrame{
  const unit=bytesPerSample(frame.format)*(isPlanar(frame.format)?1:frame.channels);
  return Object.freeze({...frame,samples:count,pts,planes:Object.freeze(frame.planes.map(plane=>plane.subarray(offset*unit,(offset+count)*unit)))});
}
/** Validates caller frames entering the graph. */
export function checkFrame(frame:GraphFrame,format:GraphSampleFormat,channels:number,sampleRate:number):void{
  if(frame.format!==format||frame.channels!==channels||frame.sampleRate!==sampleRate||!Number.isSafeInteger(frame.samples)||frame.samples<1||frame.samples>0x7fffffff)throw new AudioGraphError('Audio graph input frame does not match its declared stream');
  const planes=isPlanar(format)?channels:1,bytes=planeBytes(format,channels,frame.samples);
  if(!Array.isArray(frame.planes)||frame.planes.length!==planes||frame.planes.some(plane=>!(plane instanceof Uint8Array)||plane.length!==bytes))throw new AudioGraphError('Malformed audio graph input planes');
  if(frame.pts!==null&&typeof frame.pts!=='bigint')throw new AudioGraphError('Invalid audio graph input timestamp');
}
