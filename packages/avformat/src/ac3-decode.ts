// SPDX-License-Identifier: LGPL-2.1-or-later
// Raw AC-3 input (libavformat/ac3dec.c + the AC-3 parser) decoded by the float
// AC-3 decoder to s16le/f32le/WAV, or stream-copied to the raw ac3 muxer.
// Native arm64 default (NEON) arithmetic is reproduced; see docs/contributing/ac3.md.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {Ac3Decoder,Ac3DecodeError,ac3HeaderFrame,ac3PacketSampleRate,findAc3Syncword} from '@edge-ffmpeg/avcodec';
import type {Ac3DecodedFrame} from '@edge-ffmpeg/avcodec';
import {Ac3ContainerError,muxRawAc3,muxRawPcm,muxWav,readRawAc3Packets,validateWavOutput} from '@edge-ffmpeg/containers';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {convertFltpToS16Neon,interleaveFltp} from '@edge-ffmpeg/swresample';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup} from './output-group.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
const AUDIO_MAPS=['0','0:0','0:a','0:a:0','0:a?','0:a:0?'];
type OutputFormat='s16le'|'f32le'|'wav'|'ac3';
type OutputCodec='pcm_s16le'|'pcm_f32le'|'copy';
interface Ac3Plan {
 readonly format:OutputFormat;readonly codec:OutputCodec;readonly drcScale:0|1;readonly overwrite:boolean;readonly noOverwrite:boolean;readonly bitexact:boolean;
 readonly input:string;readonly output:string;
}
/** Parses and refuses every option before the input is read any further. */
export function planAc3Command(command:ParsedCommand):Ac3Plan{
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('AC-3 currently requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/'||file.url.split('/').includes('..'))unsupported('AC-3 requires absolute normalized virtual paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('AC-3 input/output paths must differ');
 let overwrite=false,noOverwrite=false,bitexact=false,cpuflags:string|null=null,drcScale:0|1=1,format:string|null=null,codec:string|null=null;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name==='-cpuflags')cpuflags=option.value;
  else if(option.name!=='-hide_banner')unsupported('Unsupported AC-3 global option: '+option.name);
 }
 for(const option of input.options){
  if(option.name==='-f'){if(option.value==='eac3')unsupported('E-AC-3 input requires the unimplemented eac3 demuxer and decoder');if(option.value!=='ac3')unsupported('Unsupported AC-3 input format: '+option.value);}
  else if(codecOption(option.name)){
   if(option.value==='ac3_fixed')unsupported('The fixed-point ac3_fixed decoder is not implemented; only the float ac3 decoder is');
   if(option.value==='eac3')unsupported('The eac3 decoder is not implemented');
   if(option.value!=='ac3')unsupported('Unsupported AC-3 input codec: '+option.value);
  }else if(option.name==='-drc_scale'){
   const value=option.value??'',number=Number(value);
   if(!/^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i.test(value)||!Number.isFinite(number))throw new ExecutionError('invalid-arguments','Invalid AC-3 drc_scale: '+value);
   if(number!==0&&number!==1)unsupported('AC-3 drc_scale other than 0 or 1 requires an unported powf profile');
   drcScale=number===0?0:1;
  }else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))continue;
  else unsupported('Unsupported AC-3 input option: '+option.name);
 }
 for(const option of output.options){
  if(codecOption(option.name))codec=option.value;
  else if(option.name==='-f')format=option.value;
  else if(option.name==='-map'){if(!AUDIO_MAPS.includes(option.value??''))unsupported('AC-3 requires exactly one mapping of the audio stream');}
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(['-vn','-sn','-dn'].includes(option.name))continue;
  else if(option.name==='-an')unsupported('AC-3 output without its audio stream is not implemented');
  else if(['-ac','-ac:a','-ac:a:0','-ar','-ar:a','-ar:a:0'].includes(option.name))unsupported('AC-3 channel downmix/rate conversion ('+option.name+') is not implemented');
  else unsupported('Unsupported AC-3 output option: '+option.name);
 }
 if(format===null){
  const url=output.url.toLowerCase();
  format=url.endsWith('.wav')?'wav':url.endsWith('.ac3')?'ac3':null;
  if(format===null)unsupported('AC-3 output requires -f s16le, f32le, wav or ac3');
 }
 if(!['s16le','f32le','wav','ac3'].includes(format!))unsupported('Unsupported AC-3 output format: '+format);
 const defaults:Record<OutputFormat,string>={s16le:'pcm_s16le',f32le:'pcm_f32le',wav:'pcm_s16le',ac3:'ac3'};
 const selected=codec??defaults[format as OutputFormat];
 if(['ac3','ac3_fixed','eac3'].includes(selected))unsupported(`The ${selected} encoder is not implemented; AC-3 output requires -c:a copy`);
 if(selected==='copy'&&format!=='ac3')unsupported('AC-3 stream copy is implemented only into the raw ac3 muxer');
 if(selected!=='copy'&&format==='ac3')unsupported('The ac3 muxer requires AC-3 packets (-c:a copy)');
 if(format==='s16le'&&selected!=='pcm_s16le'||format==='f32le'&&selected!=='pcm_f32le')unsupported('Raw PCM mux format must match the selected codec');
 if(format==='wav'&&!['pcm_s16le','pcm_f32le'].includes(selected))unsupported('Unsupported AC-3 WAV output codec: '+selected);
 // Decoding reproduces the default arm64 NEON transforms and conversions only.
 if(cpuflags!==null&&selected!=='copy')unsupported('AC-3 decoding reproduces Native default arm64 NEON arithmetic; -cpuflags is not implemented');
 if(drcScale!==1&&selected==='copy')unsupported('drc_scale has no effect on stream copy and is refused');
 return Object.freeze({format:format as OutputFormat,codec:selected as OutputCodec,drcScale,overwrite,noOverwrite,bitexact,input:input.url,output:output.url});
}
interface StreamInfo {sampleRate:number;channels:number;channelLayout:number;frames:number;samples:bigint;firstPacket:number;lastPacket:number;lastSamples:number}
const containerError=(error:unknown):never=>{
 if(error instanceof Ac3ContainerError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':'invalid-data',error.message);
 if(error instanceof Ac3DecodeError)throw new ExecutionError(error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);
 throw error;
};
/** Every decoded frame in order; decode errors skip their packet (reported in the output pass), as Native continues. */
async function* decodeAll(reader:ReadHandle,plan:Ac3Plan,context:BackendContext,report:boolean,sampleRate:number|null):AsyncGenerator<{frame:Ac3DecodedFrame;packet:number}>{
 const decoder=new Ac3Decoder({drcScale:plan.drcScale,...(sampleRate?{sampleRate}:{})}),budget=context.budget;let index=-1;
 for await(const packet of readRawAc3Packets(reader,{maxReadBytes:Math.min(65536,budget.maxBufferBytes),maxFrameBytes:budget.maxBufferBytes,signal:context.signal})){
  context.signal.throwIfAborted();index++;
  let data=packet;
  // decode_simple_internal: the rest of a packet is resubmitted until the decoder consumes it.
  while(data.length){
   const result=decoder.decode(data);
   if(result.frame===null){
    if(result.error==='unsupported-eac3')unsupported(result.messages[0]??'E-AC-3 is not implemented');
    if(report)context.reportDiagnostic?.({code:'invalid-data',message:'Error submitting packet to decoder: '+(result.messages.at(-1)??'Invalid data found when processing input')});
    break;
   }
   if(report)for(const message of result.frame.messages)context.reportDiagnostic?.({code:'invalid-data',message});
   yield {frame:result.frame,packet:index};
   data=data.subarray(Math.max(1,result.frame.consumed));
  }
 }
}
export async function executeAc3(command:ParsedCommand,context:BackendContext,probed:ReadHandle):Promise<readonly string[]>{
 const plan=planAc3Command(command),signal=context.signal,budget=Object.freeze({...context.budget});
 const size=probed.size,readAt=probed.readAt.bind(probed),reader:ReadHandle=Object.freeze({size,readAt});
 if(plan.codec==='copy'){
  // Validate the whole stream (AC-3 only) before any output exists.
  let frames=0;
  try{for await(const packet of readRawAc3Packets(reader,{maxReadBytes:Math.min(65536,budget.maxBufferBytes),maxFrameBytes:budget.maxBufferBytes,signal})){frames++;refuseEac3Packet(packet);}}catch(error){containerError(error);}
  if(!frames)throw new ExecutionError('invalid-data','No raw AC-3 packets');
  await assertOutputPolicy(context,plan.output,plan.overwrite,plan.noOverwrite);
  const group=await openOutputGroup(context.filesystem,[plan.output],plan.overwrite,signal),writer=group.writers[0]!;
  try{
   await muxRawAc3(writer,readRawAc3Packets(reader,{maxReadBytes:Math.min(65536,budget.maxBufferBytes),maxFrameBytes:budget.maxBufferBytes,signal}),{maxWriteBytes:budget.maxBufferBytes,signal});
   await group.commit();
  }catch(error){try{await group.abort(error);}catch{}containerError(error);}
  return [plan.output];
 }
 // Pass 1: stream parameters and the exact sample count, before any output.
 let info:StreamInfo|null=null,streamRate:number|null=null;
 try{
  // AVCodecContext.sample_rate as the parser exports it to the stream parameters.
  for await(const packet of readRawAc3Packets(reader,{maxReadBytes:Math.min(65536,budget.maxBufferBytes),maxFrameBytes:budget.maxBufferBytes,signal})){const rate=ac3PacketSampleRate(packet);if(rate){streamRate=rate;break;}}
  for await(const {frame,packet} of decodeAll(reader,plan,context,false,streamRate)){
   if(!info)info={sampleRate:frame.sampleRate,channels:frame.channels,channelLayout:frame.channelLayout,frames:0,samples:0n,firstPacket:packet,lastPacket:packet,lastSamples:0};
   else if(frame.sampleRate!==info.sampleRate||frame.channels!==info.channels||frame.channelLayout!==info.channelLayout)unsupported('AC-3 channel layout or sample rate changes mid-stream are not implemented');
   info.frames++;info.samples+=BigInt(frame.samples);info.lastPacket=packet;info.lastSamples=frame.samples;
  }
 }catch(error){containerError(error);}
 if(!info)throw new ExecutionError('invalid-data','No decodable AC-3 frame');
 const stream:StreamInfo=info,pcmCodec=plan.codec==='pcm_f32le'?'pcm_f32le':'pcm_s16le',width=pcmCodec==='pcm_f32le'?4:2;
 if(1536*stream.channels*Math.max(width,4)>budget.maxBufferBytes)throw new ExecutionError('resource-budget','AC-3 frame exceeds the buffer budget');
 if(plan.format==='wav')try{validateWavOutput({codec:pcmCodec,channels:stream.channels,sampleRate:stream.sampleRate,channelMask:stream.channelLayout},stream.samples,{metadataProfile:'ffmpeg-9.0.2',bitexact:plan.bitexact});}catch(error){throw new ExecutionError('unsupported-command',error instanceof Error?error.message:String(error));}
 await assertOutputPolicy(context,plan.output,plan.overwrite,plan.noOverwrite);
 const group=await openOutputGroup(context.filesystem,[plan.output],plan.overwrite,signal),writer=group.writers[0]!;
 const timeBase={num:1n,den:BigInt(stream.sampleRate)};
 // Raw demuxer packets advance by floor(1536*90000/rate) in 1/90000; the decoder path rescales each frame pts
 // to 1/rate (av_rescale_delta's simple round), and wavenc's fact count is maxpts - minpts + last_duration.
 const tick=BigInt(Math.floor(1536*90000/stream.sampleRate)),rescale=(packet:number)=>(BigInt(packet)*tick*BigInt(stream.sampleRate)+45000n)/90000n;
 const factSamples=rescale(stream.lastPacket)-rescale(stream.firstPacket)+BigInt(stream.lastSamples);
 async function* packets():AsyncGenerator<MediaPacket>{
  let position=0n;
  for await(const {frame} of decodeAll(reader,plan,context,true,streamRate)){
   if(frame.sampleRate!==stream.sampleRate||frame.channels!==stream.channels||frame.channelLayout!==stream.channelLayout)throw new ExecutionError('invalid-data','AC-3 stream changed between passes');
   const data=pcmCodec==='pcm_f32le'?interleaveFltp(frame.planes,frame.samples):convertFltpToS16Neon(frame.planes,frame.samples);
   yield {streamIndex:0,data,pts:position,dts:position,duration:BigInt(frame.samples),timeBase,flags:1};position+=BigInt(frame.samples);
  }
 }
 try{
  if(plan.format==='wav')await muxWav(writer,{codec:pcmCodec,channels:stream.channels,sampleRate:stream.sampleRate,channelMask:stream.channelLayout},packets(),{sampleCount:stream.samples,maxWriteBytes:budget.maxBufferBytes,signal,metadataProfile:'ffmpeg-9.0.2',bitexact:plan.bitexact,factSamples});
  else await muxRawPcm(writer,{codec:pcmCodec,channels:stream.channels,sampleRate:stream.sampleRate,channelMask:stream.channelLayout},packets(),{sampleCount:stream.samples,maxWriteBytes:budget.maxBufferBytes,signal});
  await group.commit();
 }catch(error){try{await group.abort(error);}catch{}containerError(error);}
 return [plan.output];
}
/** A parser packet whose header is E-AC-3 (bsid > 10): the ac3 decoder/muxer pair here refuses it. */
function refuseEac3Packet(packet:Uint8Array){
 const at=findAc3Syncword(packet,0,packet.length);if(at<0)return;
 const swapped=packet[at]===0x77,head=new Uint8Array(8);
 for(let i=0;i<8;i++)head[i]=packet[at+(swapped?i^1:i)]??0;
 const header=ac3HeaderFrame(head);
 if(header&&header.bitstreamId>10)unsupported('E-AC-3 (bsid '+header.bitstreamId+') input is not implemented');
}
