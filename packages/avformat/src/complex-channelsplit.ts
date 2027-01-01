/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped -filter_complex binding for a single channelsplit graph, following the output binding and error texts of pinned
 * fftools/ffmpeg_filter.c and ffmpeg_mux_init.c (946fcce07b6dcd0331c8cc609192aeff5e1924f8). See packages/avfilter/NOTICE-CHANNELSPLIT.
 */
import {ExecutionError,PacketQueue} from '@edge-ffmpeg/core';
import type {BackendContext,MediaPacket,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFilterTopology,filterTopologyNames,FilterTopologyError,parseChannelSplit,channelSplitFormat,splitAudioFrame,ChannelSplitError} from '@edge-ffmpeg/avfilter';
import type {ChannelSplitStep} from '@edge-ffmpeg/avfilter';
import {decodePcm,encodePcm,getPcmFormat,isPcmCodec} from '@edge-ffmpeg/avcodec';
import {defaultChannelLayout} from '@edge-ffmpeg/avutil';
import type {PcmCodec} from '@edge-ffmpeg/avutil';
import {containerFormat,detectAudioContainer,outputContainerFor} from '@edge-ffmpeg/containers';
import type {ContainerMuxer,ContainerOutputStream} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {probeRawRead} from './raw-read-probe.js';
import {pcmPacketSpan} from './time-range.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const graphOption=(name:string)=>name==='-filter_complex'||name==='-lavfi';
/** True when the command's complex graph names channelsplit: the backend routes it here ahead of the audio graph and rawvideo complex paths. */
export function wantsComplexChannelSplit(command:ParsedCommand):boolean{
 const description=command.global.find(option=>graphOption(option.name))?.value;
 if(description===undefined||description===null)return false;
 try{return filterTopologyNames(description).includes('channelsplit');}catch{return false;}
}
function path(value:string):string{
 if(!value.startsWith('/')||value==='/'||/[\\\0]/.test(value))unsupported('Complex audio requires absolute virtual file paths');
 return value.replace(/\/{2,}/g,'/');
}
function filterError(error:unknown):never{
 if(error instanceof ChannelSplitError)throw new ExecutionError(error.status===null?'unsupported-filter':'invalid-filter',error.message,error.status===null?{}:{exitCode:error.status});
 if(error instanceof FilterTopologyError)throw new ExecutionError('unsupported-command',error.message);
 throw error;
}
const codecOptions=new Set(['-c','-codec','-c:a','-codec:a','-c:a:0','-codec:a:0','-c:0','-codec:0','-acodec']);
/** `pad` is the channelsplit output pad the file maps. */
interface PlannedOutput {readonly path:string;readonly pad:number;readonly format:string;readonly muxer:ContainerMuxer;readonly codec:PcmCodec;readonly bitexact:boolean}
/** Command validation that needs no I/O: globals, the input declarations, the graph and every output binding. */
function plan(command:ParsedCommand){
 let description:string|null=null,overwrite=false,noOverwrite=false;
 for(const option of command.global){
  if(graphOption(option.name)){if(description!==null)unsupported('Multiple complex graphs are not implemented');description=option.value;}
  else if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name!=='-hide_banner')unsupported(`Unsupported global option: ${option.name}`);
 }
 if(command.inputs.length!==1)unsupported('channelsplit complex graphs require exactly one input');
 if(!command.outputs.length)unsupported('channelsplit complex graphs require at least one output');
 const input=command.inputs[0]!,inputPath=path(input.url);
 let inputFormat:string|null=null,sampleRate:number|null=null,channels:number|null=null,guessLayoutMax=2147483647;
 const positive=(value:string|null,name:string)=>{if(value===null||!/^\d+$/.test(value)||!Number.isSafeInteger(Number(value))||Number(value)<1||Number(value)>2147483647)throw new ExecutionError('invalid-arguments',`Invalid ${name}`);return Number(value);};
 for(const option of input.options){
  if(option.name==='-f')inputFormat=option.value;
  else if(option.name==='-ar')sampleRate=positive(option.value,'input sample rate');
  else if(option.name==='-ac')channels=positive(option.value,'input channel count');
  else if(option.name==='-guess_layout_max'){
   if(!/^\d+$/.test(option.value??'')||!Number.isSafeInteger(Number(option.value))||Number(option.value)>2147483647)throw new ExecutionError('invalid-arguments','Invalid layout guessing threshold');
   guessLayoutMax=Number(option.value);
  }else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))continue;
  else unsupported(`Unsupported complex audio input option: ${option.name}`);
 }
 const declared=inputFormat===null?undefined:containerFormat(inputFormat);
 if(inputFormat!==null&&!declared?.demux)unsupported(`Unsupported input format: ${inputFormat}`);
 if(!declared?.headerless&&(sampleRate!==null||channels!==null))unsupported('Input rate/channel declarations currently require a raw PCM format');
 let step:ChannelSplitStep|undefined;
 let graph:ReturnType<typeof parseFilterTopology<ChannelSplitStep>>;
 try{
  graph=parseFilterTopology<ChannelSplitStep>(description!,token=>{
   if(token.name!=='channelsplit')unsupported(`Complex audio graphs implement only channelsplit; unsupported filter: ${token.name}`);
   if(step!==undefined)unsupported('Complex audio graphs implement exactly one channelsplit filter');
   step=parseChannelSplit(token.options);
   return {inputs:1,outputs:step.outputs.length,inputTypes:['audio'],outputTypes:step.outputs.map(()=>'audio' as const),configuration:step};
  });
 }catch(error){filterError(error);}
 const binding=graph!.inputs[0]!;
 if(binding.label!==null){
  const file=/^(\d+)/.exec(binding.label);
  if(file&&file[1]!=='0')throw new ExecutionError('invalid-arguments',`Invalid file index ${file[1]} in filtergraph description ${description}.`,{exitCode:234});
  if(!['0','0:0','0:a','0:a:0'].includes(binding.label))unsupported('Unsupported complex audio input stream binding');
 }
 const unlabeled=graph!.outputs.find(output=>output.label===null);
 if(unlabeled)unsupported('Unlabeled channelsplit outputs are not implemented: label every output pad and map it with -map');
 const bound=new Set<number>(),destinations=new Set<string>([inputPath]);
 const outputs=command.outputs.map((file,index):PlannedOutput=>{
  const outputPath=path(file.url);
  if(destinations.has(outputPath))unsupported('Input and output paths must differ');destinations.add(outputPath);
  let map:string|null=null,codec:string|null=null,format:string|null=null,bitexact=false;
  for(const option of file.options){
   if(option.name==='-map'){if(map!==null)unsupported('One mapped channelsplit output per file is implemented');map=option.value;}
   else if(codecOptions.has(option.name))codec=option.value;
   else if(option.name==='-f')format=option.value;
   else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
   else if(!['-vn','-sn','-dn'].includes(option.name))unsupported(`Unsupported complex audio output option: ${option.name}`);
  }
  if(map===null||!/^\[[^\0\]]+\]$/.test(map))unsupported('Each complex audio output requires -map of a labeled channelsplit output');
  const label=map!.slice(1,-1),at=graph!.outputs.findIndex((output,at)=>output.label===label&&!bound.has(at));
  if(at<0)throw new ExecutionError('invalid-arguments',`Output with label '${label}' does not exist in any defined filter graph, or was already used elsewhere.`,{exitCode:234});
  bound.add(at);const pad=graph!.outputs[at]!.pad;
  const name=format??outputContainerFor(file.url)?.name??null;
  if(name===null)unsupported(`Output #${index} requires wav, framecrc or an explicit raw PCM format`);
  const descriptor=containerFormat(name!);
  if(!descriptor?.mux||!(name==='wav'||name==='framecrc'||descriptor.headerless))unsupported(`channelsplit output format ${name} is not implemented (wav, framecrc or raw PCM)`);
  const muxer=descriptor!.mux!,selected=codec??muxer.defaultCodec;
  if(selected==='copy')unsupported('Filtering and stream copy cannot be combined');
  if(!isPcmCodec(selected))unsupported(`Unsupported PCM codec: ${selected}`);
  return Object.freeze({path:outputPath,pad,format:name!,muxer,codec:selected as PcmCodec,bitexact});
 });
 for(const [at,output] of graph!.outputs.entries())if(!bound.has(at))throw new ExecutionError('invalid-arguments',`Filter 'channelsplit' has output ${output.pad} (${output.label}) unconnected`,{exitCode:234});
 return {inputPath,declared,sampleRate,channels,guessLayout:(channels??1)<=guessLayoutMax,guessLayoutMax,step:step!,outputs,overwrite,noOverwrite};
}
/**
 * One input, one channelsplit, each output pad mapped to its own wav, framecrc or raw PCM file. Every refusal precedes output creation;
 * all outputs publish together. Each input frame is split into mono planar frames that keep its timestamps; end of input closes every output.
 */
export async function executeComplexChannelSplit(command:ParsedCommand,context:BackendContext):Promise<readonly string[]>{
 const planned=plan(command),{step,outputs}=planned;
 const budget=context.budget;
 context.signal.throwIfAborted();
 const accepted:ReadHandle=await context.filesystem.openRead(command.inputs[0]!.url);
 const rawProbe=planned.declared?.headerless?await probeRawRead(accepted,context.signal):{input:accepted,failure:null};
 if(rawProbe.failure)throw rawProbe.failure;
 const source=rawProbe.input;
 const demuxer=planned.declared?.demux??containerFormat(await detectAudioContainer(source,budget.maxBufferBytes,context.signal,planned.inputPath))!.demux!;
 const audio=await demuxer.open(source,{maxReadBytes:budget.maxBufferBytes,signal:context.signal,declared:{channels:planned.channels??1,sampleRate:planned.sampleRate??44100,guessLayout:planned.guessLayout},seek:0n});
 const info=audio.info;
 if(!isPcmCodec(info.codec))unsupported(`channelsplit complex graphs require PCM input, not ${info.codec}`);
 const inputCodec=info.codec as PcmCodec,inputFormat=getPcmFormat(inputCodec);
 const guessLayout=info.channels<=planned.guessLayoutMax;
 const inputMask=info.channelMask?BigInt(info.channelMask):guessLayout?defaultChannelLayout(info.channels)?.mask??null:null;
 try{channelSplitFormat(step,{channels:info.channels,mask:inputMask,sampleFormat:inputFormat.sampleFormat});}catch(error){filterError(error);}
 const streams=outputs.map((output):ContainerOutputStream=>{
  const selected=step.outputs[output.pad]!,format=getPcmFormat(output.codec);
  if(format.sampleFormat!==inputFormat.sampleFormat)unsupported(`channelsplit output codec ${output.codec} converts ${inputFormat.sampleFormat} to ${format.sampleFormat}, which is not implemented`);
  if(!output.muxer.supports(output.codec))throw output.muxer.refuse?.(output.codec)??new ExecutionError('unsupported-command',`${output.muxer.label} muxer does not support ${output.codec}`);
  if(info.metadata&&!output.muxer.dropsMetadata)unsupported(`Input metadata for the ${output.muxer.label} muxer is not implemented`);
  return Object.freeze({codec:output.codec,channels:1,sampleRate:info.sampleRate,channelMask:selected.mask<=0xffffffffn?Number(selected.mask):null,layoutMask:selected.mask,channelLayout:selected.layout,samples:info.durationSamples,bitexact:output.bitexact,options:Object.freeze([])});
 });
 // Memory: one input packet, its decoded and planar copies, and per output one queued plus one muxing packet (and a copied plane).
 const inputSpan=demuxer.packetSpan?.(info)??pcmPacketSpan(info.sampleRate);
 const frameBytes=info.channels*inputFormat.frameBytesPerSample,maxSamples=Math.min(Number(inputSpan),Math.floor(budget.maxBufferBytes/Math.max(frameBytes,info.blockAlign)));
 if(maxSamples<1)throw new ExecutionError('resource-budget','A channelsplit input sample frame exceeds the buffer budget');
 const outputBytes=outputs.reduce((sum,output)=>sum+getPcmFormat(output.codec).bytesPerSample+inputFormat.frameBytesPerSample,0);
 const required=BigInt(maxSamples)*BigInt(info.blockAlign+2*frameBytes+2*outputBytes)+outputs.reduce((sum,output)=>sum+BigInt(output.muxer.scratchBytes),0n);
 if(outputs.length>budget.maxPendingPackets||required>BigInt(budget.maxResidentBytes))throw new ExecutionError('resource-budget','channelsplit buffers and output queues exceed the resident-byte budget');
 for(const output of outputs)output.muxer.validate?.(streams[outputs.indexOf(output)]!);
 for(const output of outputs)await assertOutputPolicy(context,output.path,planned.overwrite,planned.noOverwrite);
 const controller=new AbortController(),onAbort=()=>controller.abort(context.signal.reason);
 context.signal.addEventListener('abort',onAbort,{once:true});if(context.signal.aborted)onAbort();
 const signal=controller.signal,queues:PacketQueue<MediaPacket>[]=[],tasks:Promise<unknown>[]=[];
 let group:Awaited<ReturnType<typeof openOutputGroup>>|undefined;
 const stop=(error:unknown):never=>{if(!signal.aborted)controller.abort(error);throw error;};
 try{
  group=await openOutputGroup(context.filesystem,outputs.map(output=>output.path),planned.overwrite,signal);
  for(const [index,output] of outputs.entries()){
   const queue=new PacketQueue<MediaPacket>(1,()=>{},signal);queues.push(queue);
   const blockAlign=getPcmFormat(output.codec).bytesPerSample;
   tasks.push(output.muxer.write(group.writers[index]!,streams[index]!,queue,{maxWriteBytes:budget.maxBufferBytes,signal,
    framing:{blockAlign,samplesPerPacket:inputSpan,firstPacketSamples:inputSpan,sampleCount:info.durationSamples,startPts:0n}}).catch(stop));
  }
  const options={maxFrameBytes:budget.maxBufferBytes,signal};
  const produce=async()=>{
   let emitted=0n;
   for await(const packet of audio.packets(0n,maxSamples*info.blockAlign)){
    signal.throwIfAborted();
    const remaining=info.durationSamples-emitted;if(remaining<=0n)break;
    const duration=packet.duration!<remaining?packet.duration!:remaining;
    const selected={...packet,data:packet.data.subarray(0,Number(duration)*info.blockAlign),pts:emitted,dts:emitted,duration};
    const frame=decodePcm(selected,{codec:inputCodec,channels:info.channels,sampleRate:info.sampleRate},options);
    const split=splitAudioFrame(step,frame,options);
    for(const [index,output] of outputs.entries()){
     const reservation=await queues[index]!.reserve();
     try{signal.throwIfAborted();reservation.publish(encodePcm(split[output.pad]!,output.codec,options));}finally{reservation.release();}
    }
    emitted+=duration;
   }
   if(emitted!==info.durationSamples)throw new ExecutionError('execution-failed','channelsplit input ended before its declared duration');
   for(const queue of queues)queue.close();
  };
  tasks.push(produce().catch(stop));
  await Promise.all(tasks);signal.throwIfAborted();
  await group.commit();
  return Object.freeze(outputs.map(output=>output.path));
 }catch(error){
  if(!signal.aborted)controller.abort(error);
  await Promise.allSettled(tasks);
  if(error instanceof OutputGroupError)throw error;
  if(group)await group.abort(error);
  throw error;
 }finally{
  context.signal.removeEventListener('abort',onAbort);
  for(const queue of queues)queue.cancel(signal.aborted?signal.reason:new Error('channelsplit graph finished'));
 }
}
