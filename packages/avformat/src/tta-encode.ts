// SPDX-License-Identifier: LGPL-2.1-or-later
// TTA output: WAV/raw PCM (or decoded TTA) through libavcodec/ttaenc.c into libavformat/ttaenc.c, and TTA stream
// copy into the TTA muxer. See NOTICE-TTA.
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {decodePcm,decodeTtaFrame,encodeTtaFrame,parseTtaExtradata,ttaEncoderParameters} from '@edge-ffmpeg/avcodec';
import type {TtaSampleFormat} from '@edge-ffmpeg/avcodec';
import {ffmpegReferenceMuxerSoftware,muxTta,openRawPcm,openTta,openWav,planTtaMux,rawPcmCodec,TtaMuxError,validateTtaMux} from '@edge-ffmpeg/containers';
import type {TtaDemuxInfo,TtaMuxFrame,TtaMuxParameters} from '@edge-ffmpeg/containers';
import type {MediaPacket,PcmCodec} from '@edge-ffmpeg/avutil';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {ttaCarriesMetadata} from './tta-decode.js';
import {ttaExecutionError} from './tta-frames.js';
const unsupported=(message:string,exitCode?:number):never=>{throw new ExecutionError('unsupported-command',message,exitCode===undefined?{}:{exitCode});};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
/** Whether an output is the TTA muxer: -f tta, or no -f and a .tta name (av_guess_format by extension). */
export function targetsTta(output:{url:string;options:readonly {name:string;value:string|null}[]}):boolean{
 const format=output.options.filter(option=>option.name==='-f').at(-1)?.value;
 return format==='tta'||format===undefined&&/\.tta$/i.test(output.url);
}
/** Whether an output is a Matroska family file (which the pinned muxer accepts TTA into). */
export function targetsMatroska(output:{url:string;options:readonly {name:string;value:string|null}[]}):boolean{
 const format=output.options.filter(option=>option.name==='-f').at(-1)?.value;
 return format==='matroska'||format==='webm'||format===undefined&&/\.(mka|mkv|webm)$/i.test(output.url);
}
// Decoded sample formats of the PCM decoders the encoder takes without conversion (pcm.c, then ttaenc sample_fmts).
const pcmSampleFormats:Readonly<Partial<Record<PcmCodec,TtaSampleFormat>>>={pcm_u8:'u8',pcm_s16le:'s16',pcm_s16be:'s16',pcm_s24le:'s32',pcm_s24be:'s32',pcm_s32le:'s32',pcm_s32be:'s32'};
interface PcmChunks {readonly channels:number;readonly sampleRate:number;readonly sampleFormat:TtaSampleFormat;readonly samples:bigint;chunks():AsyncIterable<{data:Uint8Array;samples:number}>}
interface Parsed {overwrite:boolean;noOverwrite:boolean;bitexact:boolean;copyMetadata:boolean;codec:string|null;inputFormat:string|null;inputRate:number|null;inputChannels:number|null}
function parse(command:ParsedCommand,label:string,allowRawDeclarations:boolean):Parsed{
 const input=command.inputs[0]!,output=command.outputs[0]!;
 for(const option of [...command.global,...input.options,...output.options]){
  const flag=['-y','-n','-hide_banner','-bitexact','-vn','-an','-sn','-dn'].includes(option.name);
  if(flag?option.value!==null:typeof option.value!=='string'||option.value.length===0)throw new ExecutionError('invalid-arguments',`Invalid ${label} option value: ${option.name}`);
 }
 const parsed:Parsed={overwrite:false,noOverwrite:false,bitexact:false,copyMetadata:true,codec:null,inputFormat:null,inputRate:null,inputChannels:null};
 for(const option of command.global){if(option.name==='-y')parsed.overwrite=true;else if(option.name==='-n')parsed.noOverwrite=true;else if(option.name!=='-hide_banner')unsupported(`Unsupported ${label} global option: ${option.name}`);}
 for(const option of input.options){
  if(option.name==='-f')parsed.inputFormat=option.value;
  else if(allowRawDeclarations&&option.name==='-ar'){if(!/^\d+$/.test(option.value??'')||Number(option.value)<1||Number(option.value)>2147483647)throw new ExecutionError('invalid-arguments','Invalid input sample rate');parsed.inputRate=Number(option.value);}
  else if(allowRawDeclarations&&option.name==='-ac'){if(!/^\d+$/.test(option.value??'')||Number(option.value)<1||Number(option.value)>65535)throw new ExecutionError('invalid-arguments','Invalid input channel count');parsed.inputChannels=Number(option.value);}
  else if(option.name==='-password')unsupported('TTA password decoding is not supported');
  else if(!(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported(`Unsupported ${label} input option: ${option.name}`);
 }
 const maps:string[]=[];
 for(const option of output.options){
  if(codecOption(option.name))parsed.codec=option.value;
  else if(option.name==='-f'){if(option.value!=='tta')unsupported(`Unsupported ${label} output format: ${option.value}`);}
  else if(option.name==='-map')maps.push(option.value??'');
  else if(option.name==='-an')unsupported(`${label} output requires the audio stream`);
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))parsed.bitexact=true;
  else if(option.name==='-map_metadata'){if(!['0','-1'].includes(option.value??''))unsupported(`Unsupported ${label} metadata mapping`);parsed.copyMetadata=option.value==='0';}
  else if(!['-vn','-sn','-dn'].includes(option.name))unsupported(`Unsupported ${label} output option: ${option.name}`);
 }
 if(maps.length>1||maps.some(map=>!['0','0:0','0:a','0:a:0','0:a?','0:a:0?'].includes(map)))unsupported(`${label} requires exactly one selected audio stream`);
 return parsed;
}
function checkPaths(command:ParsedCommand,label:string):void{
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported(`${label} currently requires one input and one output`);
 const input=command.inputs[0]!.url,output=command.outputs[0]!.url;
 if([input,output].some(path=>!path.startsWith('/')||path==='/'||path.split('/').includes('..')))unsupported(`${label} requires absolute normalized virtual paths`);
 if(input.replace(/\/{2,}/g,'/')===output.replace(/\/{2,}/g,'/'))unsupported(`${label} input/output paths must differ`);
}
/** RIFF chunks other than fmt/fact/data (and a LIST INFO of ISFT only) can carry tags (LIST INFO, bext, id3) that the pinned CLI copies into the
 * output's APEv2 tag; they are refused unless -map_metadata -1. */
async function wavHasAncillaryChunks(source:ReadHandle,signal:AbortSignal,maxReadBytes:number):Promise<boolean>{
 const read=async(offset:bigint,length:number)=>{const out=new Uint8Array(length);let at=0;while(at<length){signal.throwIfAborted();const requested=Math.min(length-at,maxReadBytes),chunk=await source.readAt(offset+BigInt(at),requested,signal);if(!chunk.length||chunk.length>requested)throw new ExecutionError('invalid-data','Invalid WAV read');out.set(chunk,at);at+=chunk.length;}return out;};
 const header=await read(0n,12),end=BigInt(new DataView(header.buffer).getUint32(4,true))+8n,limit=end<source.size?end:source.size;
 let offset=12n;
 for(let count=0;count<4096&&offset+8n<=limit;count++){
  const chunk=await read(offset,8),id=String.fromCharCode(...chunk.subarray(0,4)),length=BigInt(new DataView(chunk.buffer).getUint32(4,true));
  if(id==='LIST'&&length>=4n&&length<=65536n){
   // LIST INFO holding only ISFT becomes the "encoder" tag, which the muxer always replaces or deletes.
   const body=await read(offset+8n,Number(length));let at=4,onlySoftware=String.fromCharCode(...body.subarray(0,4))==='INFO';
   while(onlySoftware&&at+8<=body.length){const sub=String.fromCharCode(...body.subarray(at,at+4)),size=new DataView(body.buffer).getUint32(at+4,true);if(sub!=='ISFT')onlySoftware=false;at+=8+size+(size&1);}
   if(!onlySoftware)return true;
  }else if(!['fmt ','fact','data'].includes(id))return true;
  offset+=8n+length+(length&1n);
 }
 return false;
}
async function openPcmChunks(command:ParsedCommand,context:BackendContext,parsed:Parsed,probed:ReadHandle|undefined,maxReadBytes:number,maxPacketBytes:number):Promise<PcmChunks&{ancillary:boolean}>{
 const input=command.inputs[0]!,signal=context.signal;
 const handle=probed??await context.filesystem.openRead(input.url);signal.throwIfAborted();
 const source:ReadHandle=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)});
 const raw=parsed.inputFormat===null?null:rawPcmCodec(parsed.inputFormat);
 if(parsed.inputFormat!==null&&parsed.inputFormat!=='wav'&&!raw)unsupported(`Unsupported TTA encoder input format: ${parsed.inputFormat}`);
 if(!raw&&(parsed.inputRate!==null||parsed.inputChannels!==null))unsupported('Input rate/channel declarations currently require a raw PCM format');
 let opened:{info:{codec:string;channels:number;sampleRate:number;durationSamples:bigint;blockAlign:number};packets(start?:bigint,max?:number):AsyncIterable<MediaPacket>},ancillary=false;
 try{
  if(raw)opened=await openRawPcm(source,{codec:raw,channels:parsed.inputChannels??1,sampleRate:parsed.inputRate??44100,channelMask:null,maxReadBytes,signal});
  else{
   opened=await openWav(source,{maxReadBytes,signal});
   ancillary=await wavHasAncillaryChunks(source,signal,maxReadBytes);
  }
 }catch(error){if(error instanceof ExecutionError)throw error;throw new ExecutionError('invalid-data',error instanceof Error?error.message:String(error));}
 const {codec,channels,sampleRate,durationSamples}=opened.info;
 const sampleFormat=pcmSampleFormats[codec as PcmCodec];
 if(!sampleFormat)unsupported(`TTA encoding from ${codec} is not supported (u8, s16, s24 and s32 PCM only)`);
 if(channels<1||channels>8)unsupported('TTA encoding supports one to eight channels');
 const packets=opened.packets.bind(opened);
 return {channels,sampleRate,sampleFormat:sampleFormat!,samples:durationSamples,ancillary,
  async *chunks(){
   for await(const packet of packets(0n,maxPacketBytes)){
    signal.throwIfAborted();
    let frame;try{frame=decodePcm(packet,{codec:codec as PcmCodec,channels,sampleRate},{maxFrameBytes:packet.data.length*4+4,signal});}catch(error){throw new ExecutionError('invalid-data',error instanceof Error?error.message:String(error));}
    yield {data:frame.planes[0]!,samples:frame.samples};
   }
  }};
}
function ttaChunks(source:ReadHandle,accepted:TtaDemuxInfo,resources:ResourceContext,signal:AbortSignal,maxReadBytes:number):PcmChunks{
 const config=parseTtaExtradata(accepted.extradata);
 return {channels:config.channels,sampleRate:config.sampleRate,sampleFormat:config.sampleFormat,samples:accepted.durationSamples,
  async *chunks(){
   const opened=await openTta(source,{maxReadBytes,maxTableBytes:resources.budget.maxResidentBytes,signal});
   for await(const packet of opened.packets(0,Math.min(resources.budget.maxResidentBytes,0x3fffffff))){
    const decoded=decodeTtaFrame(config,packet.data,{maxFrameBytes:resources.budget.maxResidentBytes,signal});
    yield {data:decoded.data,samples:decoded.samples};
   }
  }};
}
/** The CLI's buffersink hands the encoder frame_size samples per frame, then the short remainder. */
async function* encodedFrames(input:PcmChunks,resources:ResourceContext,signal:AbortSignal,maxPacketBytes:number,bitBufferBits:32|64):AsyncIterable<{packet:Uint8Array;samples:number}>{
 const {channels,sampleRate,sampleFormat}=input,{frameSize}=ttaEncoderParameters({channels,sampleRate,sampleFormat});
 const width=sampleFormat==='u8'?1:sampleFormat==='s16'?2:4,stride=channels*width,frameBytes=frameSize*stride;
 const release=resources.reserveExternalMemory(frameBytes);
 try{
  const pending=new Uint8Array(frameBytes);let filled=0;
  const encode=(samples:number)=>encodeTtaFrame({channels,sampleRate,sampleFormat},pending.subarray(0,samples*stride),samples,{maxPacketBytes,signal,bitBufferBits});
  for await(const chunk of input.chunks()){
   let at=0;
   while(at<chunk.data.length){
    const take=Math.min(frameBytes-filled,chunk.data.length-at);pending.set(chunk.data.subarray(at,at+take),filled);filled+=take;at+=take;
    if(filled===frameBytes){yield {packet:encode(frameSize),samples:frameSize};filled=0;}
   }
  }
  if(filled)yield {packet:encode(filled/stride),samples:filled/stride};
 }catch(error){throw ttaExecutionError(error);}finally{release();}
}
function muxMetadata(bitexact:boolean):readonly (readonly [string,string])[]{return bitexact?[]:[['encoder',ffmpegReferenceMuxerSoftware]];}
async function publish(context:BackendContext,outputUrl:string,parsed:Parsed,write:(writer:import('@edge-ffmpeg/core').WriteHandle)=>Promise<void>,label:string):Promise<readonly string[]>{
 const signal=context.signal;
 await assertOutputPolicy(context,outputUrl,parsed.overwrite,parsed.noOverwrite);
 const group=await openOutputGroup(context.filesystem,[outputUrl],parsed.overwrite,signal);
 try{await write(group.writers[0]!);await group.commit();signal.throwIfAborted();return [outputUrl];}
 catch(error){
  if(error instanceof OutputGroupError)throw error;
  try{await group.abort(error);}catch(cleanup){if(!signal.aborted)throw new OutputGroupError(`${label} output cleanup failed`,group.effects(),error,[cleanup]);}
  throw error instanceof TtaMuxError?new ExecutionError(error.code==='resource-limit'?'resource-budget':'invalid-data',error.message,{exitCode:error.exitCode}):ttaExecutionError(error);
 }
}
/** WAV or raw PCM (or TTA decoded again) into the TTA encoder and muxer. Two bounded passes: the first sizes the
 * seek table the header precedes, the second writes; Native queues every packet in memory instead. */
export async function executeTtaEncode(command:ParsedCommand,context:BackendContext,probed?:ReadHandle,ttaInput?:TtaDemuxInfo,bitBufferBits:32|64=32):Promise<readonly string[]>{
 const label='TTA encode';context={...context,budget:Object.freeze({...context.budget})};context.signal.throwIfAborted();
 checkPaths(command,label);
 const parsed=parse(command,label,ttaInput===undefined),signal=context.signal;
 if(parsed.codec!==null&&parsed.codec!=='tta')unsupported('tta muxer supports only codec tta for type audio',234);
 const resources=new ResourceContext(context.budget,signal),maxReadBytes=Math.min(65536,context.budget.maxBufferBytes);
 const maxPacketBytes=Math.min(context.budget.maxResidentBytes,0x3fffffff);
 let input:PcmChunks&{ancillary?:boolean};
 if(ttaInput){
  if(parsed.inputFormat!==null&&parsed.inputFormat!=='tta')unsupported(`Unsupported TTA encoder input format: ${parsed.inputFormat}`);
  const handle=probed??await context.filesystem.openRead(command.inputs[0]!.url),source:ReadHandle=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)});
  if(ttaCarriesMetadata(ttaInput)&&parsed.copyMetadata)unsupported('TTA tag metadata cannot yet be preserved; use -map_metadata -1');
  try{input=ttaChunks(source,ttaInput,resources,signal,maxReadBytes);}catch(error){throw ttaExecutionError(error);}
  if(input.channels>8)unsupported('TTA encoding supports one to eight channels');
 }else{
  input=await openPcmChunks(command,context,parsed,probed,maxReadBytes,Math.max(maxReadBytes-(maxReadBytes%32),32));
  if(input.ancillary&&parsed.copyMetadata)unsupported('WAV ancillary metadata cannot yet be preserved in TTA output; use -map_metadata -1');
 }
 const encoder=ttaEncoderParameters({channels:input.channels,sampleRate:input.sampleRate,sampleFormat:input.sampleFormat});
 const parameters:TtaMuxParameters={format:1,channels:input.channels,bitsPerRawSample:encoder.bitsPerRawSample,sampleRate:input.sampleRate};
 try{validateTtaMux(parameters);}catch(error){throw error instanceof TtaMuxError?new ExecutionError('invalid-arguments',error.message,{exitCode:error.exitCode}):error;}
 const frames:TtaMuxFrame[]=[];
 try{for await(const frame of encodedFrames(input,resources,signal,maxPacketBytes,bitBufferBits)){frames.push({size:frame.packet.length,duration:frame.samples});if(frames.length*8>context.budget.maxResidentBytes)unsupported('TTA seek table exceeds the memory budget');}}
 catch(error){throw ttaExecutionError(error);}
 try{planTtaMux(parameters,frames);}catch(error){throw error instanceof TtaMuxError?new ExecutionError('invalid-data',error.message,{exitCode:error.exitCode}):error;}
 return publish(context,command.outputs[0]!.url,parsed,writer=>muxTta(writer,parameters,frames,(async function*(){for await(const frame of encodedFrames(input,resources,signal,maxPacketBytes,bitBufferBits))yield frame.packet;})(),{maxWriteBytes:context.budget.maxBufferBytes,signal,metadata:muxMetadata(parsed.bitexact)}),label);
}
/** TTA stream copy into the TTA muxer: the header takes the format field from the extradata, the channel count and
 * the decoder's bits_per_raw_sample; packets and durations come from the seek table unchanged. */
export async function executeTtaCopy(command:ParsedCommand,context:BackendContext,probed:ReadHandle,accepted:TtaDemuxInfo):Promise<readonly string[]>{
 const label='TTA copy';context={...context,budget:Object.freeze({...context.budget})};context.signal.throwIfAborted();
 checkPaths(command,label);
 const output=command.outputs[0]!;
 if(targetsMatroska(output))unsupported('TTA stream copy into Matroska is not supported (no Matroska muxer)');
 if(!targetsTta(output))unsupported('TTA stream copy currently requires TTA output');
 const parsed=parse(command,label,false),signal=context.signal;
 if(parsed.inputFormat!==null&&parsed.inputFormat!=='tta')unsupported(`Unsupported TTA copy input format: ${parsed.inputFormat}`);
 if(ttaCarriesMetadata(accepted)&&parsed.copyMetadata)unsupported('TTA tag metadata cannot yet be preserved; use -map_metadata -1');
 if(accepted.channels<1||accepted.channels>8)unsupported('TTA stream copy supports one to eight channels');
 // avformat_find_stream_info copies the opened decoder's bits_per_raw_sample into codecpar. When tta_decode_init
 // fails (encrypted without -password, invalid format) the stream is still copied and the field stays 0.
 let bitsPerRawSample=0;try{bitsPerRawSample=parseTtaExtradata(accepted.extradata).bitsPerRawSample;}catch{bitsPerRawSample=0;}
 const parameters:TtaMuxParameters={format:accepted.format,channels:accepted.channels,bitsPerRawSample,sampleRate:accepted.sampleRate};
 const frames=Array.from(accepted.frameSizes,(size,index)=>({size,duration:index===accepted.totalFrames-1?accepted.lastFrameSize:accepted.frameSize}));
 try{validateTtaMux(parameters,accepted.extradata.length);planTtaMux(parameters,frames);}catch(error){throw error instanceof TtaMuxError?new ExecutionError('invalid-data',error.message,{exitCode:error.exitCode}):error;}
 const resources=new ResourceContext(context.budget,signal),maxReadBytes=Math.min(65536,context.budget.maxBufferBytes),source:ReadHandle=Object.freeze({size:probed.size,readAt:probed.readAt.bind(probed)});
 return publish(context,output.url,parsed,async writer=>{
  let opened;try{opened=await openTta(source,{maxReadBytes,maxTableBytes:resources.budget.maxResidentBytes,signal});}catch(error){throw ttaExecutionError(error);}
  if(opened.info.frameSizes.length!==frames.length||opened.info.frameSizes.some((size,index)=>size!==frames[index]!.size))throw new ExecutionError('invalid-data','TTA metadata changed between passes');
  await muxTta(writer,parameters,frames,(async function*(){for await(const packet of opened.packets(0,Math.min(resources.budget.maxResidentBytes,0x3fffffff)))yield packet.data;})(),{maxWriteBytes:context.budget.maxBufferBytes,signal,metadata:muxMetadata(parsed.bitexact)});
 },label);
}
