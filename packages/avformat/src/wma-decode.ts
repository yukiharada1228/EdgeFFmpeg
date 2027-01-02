// SPDX-License-Identifier: LGPL-2.1-or-later
// WAV input carrying WMA v1/v2 (format tags 0x160/0x161) decoded by the wmav1/wmav2 decoders to s16le, f32le, WAV,
// framecrc or framemd5. Besides the codec, this models what the pinned FFmpeg 9.0.2 CLI does with its frames:
// libavcodec/decode.c (decode_simple_internal resubmitting the packet remainder, only the first frame of a packet
// carrying its pts, dropping the rest of a packet on error, the initial skip_samples of avctx->delay in
// discard_samples, the EOF drain), fftools/ffmpeg_dec.c (audio_ts_process predicting missing pts, the decode error
// rate check) and libavformat/wavenc.c (the pcm_f32le fact count from the muxed pts). Native arm64 default (NEON)
// arithmetic, including swresample's planar float to s16 conversion, is reproduced; see docs/contributing/wma.md.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {WmaDecoder,WmaDecodeError} from '@edge-ffmpeg/avcodec';
import {WmaWavError,muxFrameCrc,muxFrameMd5,muxRawPcm,muxWav,openWmaWav,readWmaWavPackets,validateWavOutput} from '@edge-ffmpeg/containers';
import type {WmaWavInfo} from '@edge-ffmpeg/containers';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {convertFltpToS16Neon,interleaveFltp} from '@edge-ffmpeg/swresample';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup} from './output-group.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
const AUDIO_MAPS=['0','0:0','0:a','0:a:0','0:a?','0:a:0?'];
const bitexactOption=(name:string,value:string|null)=>name==='-bitexact'||name==='-fflags'&&['bitexact','+bitexact'].includes(value??'');
type OutputFormat='s16le'|'f32le'|'wav'|'framecrc'|'framemd5';
type OutputCodec='pcm_s16le'|'pcm_f32le';
export interface WmaPlan {
 readonly format:OutputFormat;readonly codec:OutputCodec;readonly inputCodec:'wmav1'|'wmav2'|null;
 readonly overwrite:boolean;readonly noOverwrite:boolean;readonly bitexact:boolean;readonly stripMetadata:boolean;
 readonly input:string;readonly output:string;
}
/** Parses and refuses every option before the input is read any further. */
export function planWmaCommand(command:ParsedCommand):WmaPlan{
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('WMA decoding currently requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/'||file.url.split('/').includes('..'))unsupported('WMA decoding requires absolute normalized virtual paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('WMA input/output paths must differ');
 let overwrite=false,noOverwrite=false,bitexact=false,format:string|null=null,codec:string|null=null,inputCodec:string|null=null,stripMetadata=false;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name==='-cpuflags')unsupported('WMA decoding reproduces Native default arm64 NEON arithmetic; -cpuflags is not implemented');
  else if(!['-hide_banner','-loglevel','-v'].includes(option.name))unsupported('Unsupported WMA global option: '+option.name);
 }
 for(const option of input.options){
  if(option.name==='-f'){if(option.value!=='wav')unsupported('WMA input is implemented only through the wav demuxer, not '+option.value);}
  else if(codecOption(option.name))inputCodec=option.value;
  else if(bitexactOption(option.name,option.value))continue;
  else unsupported('Unsupported WMA input option: '+option.name);
 }
 if(inputCodec!==null&&inputCodec!=='wmav1'&&inputCodec!=='wmav2')unsupported(['wmapro','wmavoice','wmalossless'].includes(inputCodec)?`The ${inputCodec} decoder is not implemented`:'Unsupported WMA input decoder: '+inputCodec);
 for(const option of output.options){
  if(codecOption(option.name))codec=option.value;
  else if(option.name==='-f')format=option.value;
  else if(option.name==='-map'){if(!AUDIO_MAPS.includes(option.value??''))unsupported('WMA decoding requires exactly one mapping of the audio stream');}
  else if(option.name==='-map_metadata'){if(!['0','-1'].includes(option.value??''))unsupported('Unsupported WMA metadata mapping');stripMetadata=option.value==='-1';}
  else if(bitexactOption(option.name,option.value))bitexact=true;
  else if(['-vn','-sn','-dn'].includes(option.name))continue;
  else if(option.name==='-an')unsupported('WMA output without its audio stream is not implemented');
  else if(['-ac','-ac:a','-ac:a:0','-ar','-ar:a','-ar:a:0'].includes(option.name))unsupported('WMA channel/rate conversion ('+option.name+') is not implemented');
  else if(['-af','-filter:a','-filter:a:0','-filter','-ss','-t','-to','-frames','-frames:a','-aframes'].includes(option.name))unsupported('WMA decoding with '+option.name+' is not implemented');
  else unsupported('Unsupported WMA output option: '+option.name);
 }
 if(format===null){
  const url=output.url.toLowerCase();
  format=url.endsWith('.wav')?'wav':null;
  if(format===null)unsupported('WMA output requires -f s16le, f32le, wav, framecrc or framemd5');
 }
 if(!['s16le','f32le','wav','framecrc','framemd5'].includes(format!))unsupported('Unsupported WMA output format: '+format);
 const defaults:Record<OutputFormat,OutputCodec>={s16le:'pcm_s16le',f32le:'pcm_f32le',wav:'pcm_s16le',framecrc:'pcm_s16le',framemd5:'pcm_s16le'};
 const selected=codec??defaults[format as OutputFormat];
 if(selected==='copy')unsupported('WMA stream copy is not implemented');
 if(selected==='wmapro')unsupported('The wmapro encoder is not implemented');
 if(selected==='wmav1'||selected==='wmav2')unsupported(`The ${selected} encoder is not implemented for decoded WMA input (transcoding WMA); it encodes PCM WAV input`);
 if(selected!=='pcm_s16le'&&selected!=='pcm_f32le')unsupported('Unsupported WMA output codec: '+selected);
 if(format==='s16le'&&selected!=='pcm_s16le'||format==='f32le'&&selected!=='pcm_f32le')unsupported('Raw PCM mux format must match the selected codec');
 return Object.freeze({format:format as OutputFormat,codec:selected as OutputCodec,inputCodec:inputCodec as 'wmav1'|'wmav2'|null,overwrite,noOverwrite,bitexact,stripMetadata,input:input.url,output:output.url});
}

export interface WmaFrame {readonly planes:readonly Float32Array[];readonly samples:number;readonly pts:bigint}
export interface WmaStreamEvent {readonly frame?:WmaFrame;readonly message?:string}
const containerError=(error:unknown):never=>{
 // Failures that mirror a Native demuxer or avcodec_open2 failure carry Native's exit status.
 const status=(exitCode:number|undefined)=>exitCode===undefined?{}:{exitCode};
 if(error instanceof WmaWavError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message,status(error.exitCode));
 if(error instanceof WmaDecodeError)throw new ExecutionError(error.code==='unsupported'?'unsupported-command':'invalid-data',error.message,status(error.exitCode));
 throw error;
};
/** Opens the decoder exactly as avcodec_open2 would for the stream, or refuses it. */
export function openWmaDecoder(info:WmaWavInfo,inputCodec:'wmav1'|'wmav2'|null):WmaDecoder{
 const codec=inputCodec??info.codec;
 try{return new WmaDecoder({version:codec==='wmav1'?1:2,sampleRate:info.sampleRate,channels:info.channels,bitRate:info.bitRate,blockAlign:info.blockAlign,extradata:info.extradata});}
 catch(error){return containerError(error);}
}
/**
 * The frames the CLI decoder hands to its filter graph, with their pts (1/sample_rate), and the decoder's error lines.
 * `counts` receives frames_decoded and decode_errors for the error-rate check.
 */
export async function* decodeWmaStream(reader:ReadHandle,info:WmaWavInfo,inputCodec:'wmav1'|'wmav2'|null,budget:{readonly maxBufferBytes:number},signal:AbortSignal,counts:{frames:number;errors:number}):AsyncGenerator<WmaStreamEvent>{
 const decoder=openWmaDecoder(info,inputCodec);
 for(const warning of decoder.initWarnings)yield {message:warning};
 let skip=decoder.delay,lastPts:bigint|null=null,lastDuration=0n;
 // discard_samples (skip_samples from avctx->delay) and audio_ts_process (pkt_timebase equals 1/sample_rate).
 function* deliver(planes:readonly Float32Array[],samples:number,pts:bigint|null):Generator<WmaStreamEvent>{
  if(skip>0){
   if(samples<=skip){skip-=samples;return;}
   planes=planes.map(plane=>plane.subarray(skip,samples));
   if(pts!==null)pts+=BigInt(skip);
   samples-=skip;skip=0;
  }
  const predicted=lastPts===null?0n:lastPts+lastDuration;
  const stamped=pts??predicted;
  lastPts=stamped;lastDuration=BigInt(samples);counts.frames++;
  yield {frame:{planes,samples,pts:stamped}};
 }
 const readOptions={maxReadBytes:Math.min(65536,budget.maxBufferBytes),signal};
 try{
  for await(const packet of readWmaWavPackets(reader,info,readOptions)){
   signal.throwIfAborted();
   let data=packet.data,pts:bigint|null=packet.pts;
   while(data.length){
    const result=decoder.decode(data);
    for(const warning of result.warnings)yield {message:warning};
    if(result.error!==null){
     counts.errors++;
     yield {message:result.error};
     yield {message:'Decoding error: Invalid data found when processing input'};
     break;
    }
    if(result.frame)yield* deliver(result.frame.planes,result.frame.samples,pts);
    if(result.consumed>=data.length)break;
    data=data.subarray(result.consumed);pts=null;
   }
  }
 }catch(error){containerError(error);}
 const last=decoder.decode(new Uint8Array(0));
 if(last.frame)yield* deliver(last.frame.planes,last.frame.samples,null);
}

/**
 * mux_fixup_ts of fftools/ffmpeg_mux.c for the AVFMT_TS_NONSTRICT muxers (wav, framecrc, framemd5): a packet whose dts
 * is below the last muxed dts is moved up to it (pts with it). The raw PCM muxers (AVFMT_NOTIMESTAMPS) keep every pts.
 */
function muxTimestamps(format:OutputFormat):(pts:bigint)=>bigint{
 if(format==='s16le'||format==='f32le')return pts=>pts;
 let last:bigint|null=null;
 return pts=>{if(last!==null&&pts<last)pts=last;last=pts;return pts;};
}
interface StreamSummary {samples:bigint;frames:number;firstPts:bigint|null;maxPts:bigint|null;lastDuration:bigint;errors:number;decoded:number}
/** decode_error_rate exit: errors / (frames + errors) > 2/3 in binary32, as ffmpeg_dec.c computes it. */
function errorRateExceeded(errors:number,frames:number):boolean{
 if(!frames&&!errors)return false;
 return Math.fround(Math.fround(errors)/Math.fround(frames+errors))>Math.fround(2/3);
}

export async function executeWma(command:ParsedCommand,context:BackendContext,probed:ReadHandle):Promise<readonly string[]>{
 const plan=planWmaCommand(command),signal=context.signal,budget=Object.freeze({...context.budget});
 const size=probed.size,readAt=probed.readAt.bind(probed),reader:ReadHandle=Object.freeze({size,readAt});
 let info:WmaWavInfo;
 try{info=await openWmaWav(reader,{maxReadBytes:Math.min(65536,budget.maxBufferBytes),signal});}catch(error){return containerError(error);}
 if(plan.format==='wav'&&info.metadata==='other'&&!plan.stripMetadata)unsupported('WAV metadata of WMA input cannot yet be copied to WAV output; use -map_metadata -1');
 // Pass 1: everything the headers and trailers need, before any output exists.
 const counts={frames:0,errors:0},summary:StreamSummary={samples:0n,frames:0,firstPts:null,maxPts:null,lastDuration:0n,errors:0,decoded:0};
 const stamps=muxTimestamps(plan.format);
 for await(const event of decodeWmaStream(reader,info,plan.inputCodec,budget,signal,counts)){
  if(!event.frame)continue;
  const frame=event.frame;
  if(frame.samples*info.channels*4>budget.maxResidentBytes)throw new ExecutionError('resource-budget','WMA frame exceeds the resident memory budget');
  const pts=stamps(frame.pts);
  summary.samples+=BigInt(frame.samples);summary.frames++;
  if(summary.firstPts===null||pts<summary.firstPts)summary.firstPts=pts;
  if(summary.maxPts===null||pts>summary.maxPts)summary.maxPts=pts;
  summary.lastDuration=BigInt(frame.samples);
 }
 // With no frame at all (every packet failed, or the delay swallowed everything) Native still opens the encoder from
 // the decoder parameters at EOF and writes the muxer's header and trailer.
 const channelMask=info.channels===1?4:3,channelLayout=info.channels===1?'mono':'stereo';
 if(plan.format==='wav')try{validateWavOutput({codec:plan.codec,channels:info.channels,sampleRate:info.sampleRate,channelMask},summary.samples,{metadataProfile:'ffmpeg-9.0.2',bitexact:plan.bitexact});}catch(error){throw new ExecutionError('unsupported-command',error instanceof Error?error.message:String(error));}
 await assertOutputPolicy(context,plan.output,plan.overwrite,plan.noOverwrite);
 const group=await openOutputGroup(context.filesystem,[plan.output],plan.overwrite,signal),writer=group.writers[0]!;
 const timeBase={num:1n,den:BigInt(info.sampleRate)};
 const pass2={frames:0,errors:0};
 async function* packets(stamped:boolean):AsyncGenerator<MediaPacket>{
  let position=0n;const stamps=muxTimestamps(plan.format);
  for await(const event of decodeWmaStream(reader,info,plan.inputCodec,budget,signal,pass2)){
   if(event.message!==undefined){context.reportDiagnostic?.({code:'invalid-data',message:event.message});continue;}
   const frame=event.frame!;
   const data=plan.codec==='pcm_f32le'?interleaveFltp(frame.planes,frame.samples):convertFltpToS16Neon(frame.planes,frame.samples);
   const pts=stamped?stamps(frame.pts):position;
   yield {streamIndex:0,data,pts,dts:pts,duration:BigInt(frame.samples),timeBase,flags:1};position+=BigInt(frame.samples);
  }
 }
 try{
  if(plan.format==='wav'){
   // wavenc: number_of_samples = maxpts - minpts + the last packet's duration; without packets INT64_MIN - INT64_MAX
   // wraps to 1.
   const factSamples=plan.codec!=='pcm_f32le'?undefined:summary.frames?summary.maxPts!-summary.firstPts!+summary.lastDuration:1n;
   await muxWav(writer,{codec:plan.codec,channels:info.channels,sampleRate:info.sampleRate,channelMask},packets(false),{sampleCount:summary.samples,maxWriteBytes:budget.maxBufferBytes,signal,metadataProfile:'ffmpeg-9.0.2',bitexact:plan.bitexact,...(factSamples===undefined?{}:{factSamples})});
  }else if(plan.format==='framecrc')await muxFrameCrc(writer,{codec:plan.codec,sampleRate:info.sampleRate,channelLayout},packets(true),{maxWriteBytes:budget.maxBufferBytes,signal,metadataProfile:'ffmpeg-9.0.2',bitexact:plan.bitexact});
  else if(plan.format==='framemd5')await muxFrameMd5(writer,{codec:plan.codec,sampleRate:info.sampleRate,channelLayout},packets(true),{maxWriteBytes:budget.maxBufferBytes,signal,metadataProfile:'ffmpeg-9.0.2',bitexact:plan.bitexact});
  else await muxRawPcm(writer,{codec:plan.codec,channels:info.channels,sampleRate:info.sampleRate,channelMask},packets(false),{sampleCount:summary.samples,maxWriteBytes:budget.maxBufferBytes,signal});
  await group.commit();
 }catch(error){try{await group.abort(error);}catch{}containerError(error);}
 if(errorRateExceeded(counts.errors,counts.frames))throw new ExecutionError('decode-error-rate',`Decode error rate ${Math.fround(counts.errors/(counts.frames+counts.errors))} exceeds maximum 0.666667`,{exitCode:69});
 return [plan.output];
}
