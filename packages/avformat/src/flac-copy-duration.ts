/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped packet-copy recording-time checks from fftools/ffmpeg_demux.c and
 * fftools/ffmpeg_mux.c. Native compares microsecond DTS estimates, not samples.
 */
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import type {FlacDemuxPacket} from '@edge-ffmpeg/containers';
import {ExecutionError} from '@edge-ffmpeg/core';
import {compileFlacTimePolicy} from './flac-wave-time.js';

/** Legacy duration-only helper; seeked routes use compileFlacCopyTiming. */
export function compileFlacCopyDuration(command:ParsedCommand):bigint|null {
 const policy=compileFlacTimePolicy(command);
 if(policy.copyTimestamps||policy.startAtZero)throw new ExecutionError('unsupported-command','FLAC duration-only helper cannot resolve timestamp preservation');
 if(policy.input.seek!==0n)throw new ExecutionError('unsupported-command','FLAC compressed copy does not implement input seeking');
 if(policy.output.seek!==0n)throw new ExecutionError('unsupported-command','FLAC compressed copy does not implement output seeking');
 const input=policy.input.duration,output=policy.output.duration;
 return input===null?output:output===null?input:input<output?input:output;
}

/** av_rescale_q: nearest, with exact half cases rounded away from zero. */
function microseconds(value:bigint,num:bigint,den:bigint):bigint {
 const scaled=value*num*1000000n,negative=scaled<0n,magnitude=negative?-scaled:scaled;
 const result=(magnitude+den/2n)/den;
 return negative?-result:result;
}

/** Retain whole packets strictly before the Native microsecond cutoff.
 * No payload is acquired for the first excluded packet. Closing this iterator
 * closes upstream; the demuxer retains ownership of its bounded range buffers.
 */
export async function* limitFlacCopyDuration(packets:AsyncIterable<FlacDemuxPacket>,duration:bigint|null,signal:AbortSignal):AsyncGenerator<FlacDemuxPacket,void,unknown> {
 signal.throwIfAborted();
 if(duration!==null&&duration<0n)throw new ExecutionError('invalid-time','FLAC copy duration must be non-negative');
 if(duration===0n)return;
 for await(const packet of packets){
  signal.throwIfAborted();
  if(duration!==null){
   const timeBase=packet.timeBase;
   if(packet.dts===null||!timeBase||timeBase.num<=0n||timeBase.den<=0n)throw new ExecutionError('unsupported-command','Finite FLAC copy requires known packet DTS and time base');
   if(microseconds(packet.dts,timeBase.num,timeBase.den)>=duration)return;
  }
  yield packet;
 }
}

export interface FlacCopyTimingPolicy {
 readonly inputSeekUs:bigint|null;readonly outputSeekUs:bigint|null;
 readonly copyTimestamps?:boolean;readonly startAtZero?:boolean;readonly sourceStartUs?:bigint;
 readonly inputDurationUs:bigint|null;readonly outputDurationUs:bigint|null;
}
/** Packet copy uses demux seek and mux start/deadline gates, never decoded atrim. */
export function compileFlacCopyTiming(command:ParsedCommand):Readonly<FlacCopyTimingPolicy>{
 let copyTimestamps=false,startAtZero=false;
 for(const option of command.global){if(option.name==='-copyts')copyTimestamps=true;else if(option.name==='-nocopyts')copyTimestamps=false;else if(option.name==='-start_at_zero')startAtZero=true;else if(option.name==='-nostart_at_zero')startAtZero=false;}
 const policy=compileFlacTimePolicy({...command,global:command.global.filter(option=>!['-copyts','-nocopyts','-start_at_zero','-nostart_at_zero'].includes(option.name))});
 // The demux probe supplies the original format clock before input seeking.
 return Object.freeze({...(copyTimestamps?{copyTimestamps:true}:{}),...(startAtZero?{startAtZero:true}:{}),inputSeekUs:policy.input.seekSpecified?policy.input.seek:null,outputSeekUs:policy.output.seekSpecified?policy.output.seek:null,inputDurationUs:policy.input.duration,outputDurationUs:policy.output.duration});
}
export async function* timeFlacCopyPackets(packets:AsyncIterable<FlacDemuxPacket>,policy:FlacCopyTimingPolicy,signal:AbortSignal):AsyncGenerator<FlacDemuxPacket,void,unknown>{
 const {inputSeekUs,outputSeekUs,inputDurationUs,outputDurationUs,copyTimestamps,startAtZero,sourceStartUs=0n}=policy;let started=false;
 for await(const packet of packets){
  signal.throwIfAborted();const tb=packet.timeBase,needsClock=sourceStartUs!==0n||inputSeekUs!==null||outputSeekUs!==null||inputDurationUs!==null||outputDurationUs!==null;
  if(!needsClock){yield packet;continue;}
  if(!tb||tb.num<=0n||tb.den<=0n||packet.dts===null)throw new ExecutionError('unsupported-command','Timed FLAC copy requires known packet DTS and time base');
  const ticks=(us:bigint)=>{const n=us*tb.den,d=1000000n*tb.num;return n<0n?-((-n+d/2n)/d):(n+d/2n)/d;};
  const shiftedDts=packet.dts-ticks(copyTimestamps?(startAtZero?sourceStartUs:0n):(inputSeekUs??0n)+sourceStartUs),estimated=microseconds(shiftedDts,tb.num,tb.den),start=outputSeekUs??0n;
  if(inputDurationUs!==null&&estimated>=inputDurationUs+(copyTimestamps?(inputSeekUs??0n)+(startAtZero?0n:sourceStartUs):0n)||outputDurationUs!==null&&estimated>=start+outputDurationUs)return;
  if(!started&&outputSeekUs!==null&&estimated<outputSeekUs){for await(const chunk of packet.chunks)try{signal.throwIfAborted();}finally{chunk.release();}continue;}
  const dts=shiftedDts-ticks(start);started=true;yield {...packet,pts:dts,dts};
 }
}
