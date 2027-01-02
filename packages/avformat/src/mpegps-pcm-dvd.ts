// SPDX-License-Identifier: LGPL-2.1-or-later
// pcm_dvd decoding of an MPEG program stream input as the pinned FFmpeg 9.0.2 CLI drives it
// (946fcce07b6dcd0331c8cc609192aeff5e1924f8): the mpeg demuxer (./mpegps-input.ts) selected by -f mpeg or by
// mpegps_probe through av_probe_input_buffer's growing window, avformat_find_stream_info's start_time (the stream's first
// pts), fftools/ffmpeg_demux.c's ts_offset (-start_time through AV_TIME_BASE), the pcm_dvd decoder
// (../../avcodec/src/pcm-dvd.ts) with decode.c's frame timestamps, and ffmpeg_dec.c audio_ts_process
// (./vorbis-frames.ts AudioFrameClock) for the framecrc/framemd5 timestamps and the WAV fact count. Programs with other elementary streams,
// packets without a PTS and the time selection, filters and conversions this route has no Native evidence for are
// refused before any output. See ../NOTICE-MPEGPS and ../../avcodec/NOTICE-PCM-DVD-BLURAY.
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parsePcmDvdHeader,PcmDvdDecoder,PcmDvdError} from '@edge-ffmpeg/avcodec';
import {AV_ROUND_NEAR_INF,defaultChannelLayout,rescaleQRounding} from '@edge-ffmpeg/avutil';
import type {AudioFrameData,Rational} from '@edge-ffmpeg/avutil';
import {resolveFlacOutput} from './flac-output.js';
import {compileFlacTransform,executeDecodedAudioTransform} from './flac-transform.js';
import type {DecodedAudioMetadata,DecodedAudioSource,DecodedAudioSourceOptions} from './decoded-audio-source.js';
import {MpegPsInput,MpegPsInputError,mpegPsProbe} from './mpegps-input.js';
import {AudioFrameClock} from './vorbis-frames.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const formatOf=(file:{readonly options:readonly {readonly name:string;readonly value:string|null}[]})=>file.options.filter(option=>option.name==='-f').at(-1)?.value??null;
const TB:Rational={num:1n,den:90000n},US:Rational={num:1n,den:1000000n};
const PS_NAMES=/\.(vob|mpg|mpeg|dvd|svcd|vcd|ps|m2p)$/i;
const translate=(error:unknown):unknown=>error instanceof MpegPsInputError?new ExecutionError(error.code==='unsupported'?'unsupported-command':error.code==='resource-limit'?'resource-budget':'invalid-data',error.message):error instanceof PcmDvdError?new ExecutionError(error.code==='invalid-data'?'invalid-data':'unsupported-command',error.message):error;
/** The output of a decoded-PCM route (raw PCM, WAV, AIFF, AU, framecrc, framemd5), or null for another muxer. */
function decodedOutput(output:ParsedCommand['outputs'][number]):boolean{
 const format=formatOf(output);
 if(format!==null)return ['wav','aiff','au','framecrc','framemd5','s16le','s16be','s24le','s24be','s32le','s32be','u8','s8','f32le','f32be','f64le','f64be','alaw','mulaw','u16le','u16be','u24le','u24be','u32le','u32be'].includes(format);
 return /\.(wav|aiff|aif|aifc|au|snd)$/i.test(output.url);
}
/** -f mpeg, or an undeclared input with a program stream name, into a decoded-PCM output. The content probe decides later. */
export function mpegPsPcmDvdCandidate(command:ParsedCommand):'declared'|'named'|null{
 if(command.inputs.length!==1||command.outputs.length!==1||!decodedOutput(command.outputs[0]!))return null;
 const input=command.inputs[0]!,format=formatOf(input);
 if(format==='mpeg')return 'declared';
 return format===null&&PS_NAMES.test(input.url)&&input.url.startsWith('/')?'named':null;
}
/**
 * av_probe_input_buffer restricted to mpegps_probe: 2048 bytes doubling up to 1 MiB, accepted above AVPROBE_SCORE_RETRY,
 * or above 0 once the window holds the whole file (the read at EOF) or reaches the 1 MiB maximum.
 */
export async function probeMpegPsInput(reader:ReadHandle,signal:AbortSignal,maxReadBytes:number):Promise<boolean>{
 const limit=Number(reader.size<1048576n?reader.size:1048576n);
 for(let size=2048;;size*=2){
  const want=Math.min(size,limit),buf=new Uint8Array(want);let filled=0;
  while(filled<want){signal.throwIfAborted();const chunk=await reader.readAt(BigInt(filled),Math.min(maxReadBytes,want-filled),signal);if(!chunk.length)break;buf.set(chunk,filled);filled+=chunk.length;}
  const score=mpegPsProbe(buf.subarray(0,filled));
  if(score>25)return true;if(size>=limit)return score>0;
 }
}
/** av_add_stable(st->time_base 1/90000, ts, inc, 1). */
function addStable(ts:bigint,inc:{readonly num:bigint;readonly den:bigint}):bigint{
 const m=inc.num*TB.den,d=inc.den*TB.num;
 if(m%d===0n)return ts+m/d;
 if(m<d)return ts;
 const incTb:Rational={num:inc.num,den:inc.den},old=rescaleQRounding(ts,TB,incTb,AV_ROUND_NEAR_INF),oldTs=rescaleQRounding(old,incTb,TB,AV_ROUND_NEAR_INF);
 return rescaleQRounding(old+1n,incTb,TB,AV_ROUND_NEAR_INF)+(ts-oldTs);
}
interface PsStreamInfo {readonly id:number;readonly firstPts:bigint}
/** A demuxed pcm_dvd packet with the pts compute_pkt_fields leaves on it. */
interface TimedPacket {readonly id:number;readonly data:Uint8Array;readonly pts:bigint}
/**
 * One pass over the demuxed packets with the route's refusals: only pcm_dvd audio (one substream) and DVD navigation
 * packets. compute_pkt_fields gives a packet without a PTS the stream's cur_dts: av_add_stable of the previous pts and its
 * duration, av_get_audio_frame_duration's 2 * ((size - 3) / ((bps * 2 / 8) * channels)) samples over the sample rate. The
 * first packet is read before the decoder sets bits_per_coded_sample, so its duration is 0 and cur_dts stays unset.
 */
async function* pcmDvdPackets(input:MpegPsInput,signal:AbortSignal):AsyncGenerator<TimedPacket>{
 let id:number|null=null,curDts:bigint|null=null,index=0,header:ReturnType<typeof parsePcmDvdHeader>|null=null;
 for(;;){
  signal.throwIfAborted();
  const packet=await input.readPacket();if(!packet)return;
  if(packet.codec==='dvd_nav_packet')continue;
  if(packet.codec!=='pcm_dvd')unsupported(`MPEG program stream input with a ${packet.codec} stream (id 0x${packet.id.toString(16)}) is not implemented: only pcm_dvd audio is decoded`);
  if(id===null)id=packet.id;
  else if(packet.id!==id)unsupported('MPEG program stream input with several pcm_dvd substreams is not implemented');
  let pts=packet.pts;
  if(pts===null){
   if(curDts===null)unsupported('A pcm_dvd packet without a PTS before the stream has a timestamp is not implemented');
   pts=curDts;
  }
  if(packet.data.length>=3&&index>0){
   header??=parsePcmDvdHeader(packet.data);
   const samples=2*Math.trunc((packet.data.length-3)/((header.bitsPerCodedSample*2/8)*header.channels));
   if(samples>0)curDts=addStable(pts!,{num:BigInt(samples),den:BigInt(header.sampleRate)});
  }
  index++;
  yield {id:packet.id,data:packet.data,pts:pts!};
 }
}
/** The pcm_dvd frames of the program stream, with audio_ts_process timestamps when `decoderTimestamps`. */
function decodePsPcmDvdFrames(reader:ReadHandle,configuration:{decoderTimestamps:boolean;maxBlockSamples:number},options:DecodedAudioSourceOptions):DecodedAudioSource{
 const {resources,signal}=options;let metadata:DecodedAudioMetadata|null=null,packets:AsyncGenerator<TimedPacket>|undefined,decoder:PcmDvdDecoder|undefined,clock:AudioFrameClock|undefined,pending:TimedPacket|undefined,offset=0n,position=0n,closed=false,release:(()=>void)|undefined,stream:PsStreamInfo|undefined;
 const drop=()=>{release?.();release=undefined;};
 const open=async()=>MpegPsInput.open(reader,{maxReadBytes:Math.min(65536,resources.budget.maxBufferBytes),maxPacketBytes:65536,signal});
 const prepare=async():Promise<DecodedAudioMetadata>=>{
  if(metadata)return metadata;
  try{
   packets=pcmDvdPackets(await open(),signal);
   const first=await packets.next();
   if(first.done)unsupported('MPEG program stream input without pcm_dvd packets is not implemented');
   const head=first.value;pending=head;stream={id:head.id,firstPts:head.pts};
   // ts_offset = -ic->start_time (AV_TIME_BASE), applied in the stream time base.
   offset=rescaleQRounding(rescaleQRounding(stream.firstPts,TB,US,AV_ROUND_NEAR_INF),US,TB,AV_ROUND_NEAR_INF);
   decoder=new PcmDvdDecoder();
   const {frame}=decoder.decode(head.data.slice());
   const p=frame.parameters,layout=defaultChannelLayout(p.channels);
   if(!layout)unsupported(`pcm_dvd with ${p.channels} channels has no default layout`);
   decoder=new PcmDvdDecoder();
   clock=new AudioFrameClock(p.sampleRate);
   const maxBlockSamples=configuration.maxBlockSamples;
   metadata=Object.freeze({channels:p.channels,sampleRate:p.sampleRate,bitsPerSample:p.sampleFormat==='s16'?16:32,totalSamples:0n,maxBlockSamples,channelMask:layout!.mask,channelLayout:layout!.name,sampleFormat:p.sampleFormat,timeBase:Object.freeze({num:1n,den:BigInt(p.sampleRate)}),sourceStartUs:0n});
   return metadata;
  }catch(error){throw translate(error);}
 };
 const next=async():Promise<IteratorResult<AudioFrameData>>=>{
  if(closed)return {done:true,value:undefined};
  const meta=await prepare();drop();
  try{
   let packet=pending;pending=undefined;
   if(!packet){const item=await packets!.next();if(item.done){closed=true;return {done:true,value:undefined};}packet=item.value;}
   const result=decoder!.decode(packet.data.slice());
   // A header change (decoder.c reconfigures the filter graph) is outside this route.
   const p=result.frame.parameters;
   if(p.sampleRate!==meta.sampleRate||p.channels!==meta.channels||p.sampleFormat!==meta.sampleFormat)unsupported('pcm_dvd stream parameters that change between packets are not implemented');
   if(result.warnings.length)unsupported(`pcm_dvd decoding that logs "${result.warnings[0]}" is not implemented`);
   const width=p.sampleFormat==='s16'?2:4,frame=result.frame,bytes=new Uint8Array(frame.samples.buffer,frame.samples.byteOffset,frame.samples.byteLength);
   if(bytes.length>resources.budget.maxBufferBytes)throw new ExecutionError('resource-budget','pcm_dvd frame exceeds the buffer budget');
   release=resources.reserveExternalMemory(frame.nbSamples*meta.channels*width);
   const pts=configuration.decoderTimestamps?clock!.process(packet.pts-offset,TB,frame.nbSamples):position;
   position+=BigInt(frame.nbSamples);
   return {done:false,value:{sampleRate:meta.sampleRate,channels:meta.channels,channelLayout:meta.channelLayout,sampleFormat:p.sampleFormat,samples:frame.nbSamples,planes:[bytes],pts:{value:pts,timeBase:meta.timeBase}}};
  }catch(error){throw translate(error);}
 };
 const close=async()=>{closed=true;drop();await packets?.return(undefined);};
 return {[Symbol.asyncIterator](){return this;},get metadata(){return metadata;},prepare,next,close,async return(){await close();return {done:true,value:undefined};},async throw(reason?:unknown){await close();throw reason;}};
}
/**
 * -f mpeg (or a probed program stream) with pcm_dvd audio to raw PCM, WAV, AIFF, AU, framecrc or framemd5. Returns null
 * for an undeclared input the program stream probe does not claim, so other routes can take it.
 */
export async function executeMpegPsPcmDvd(command:ParsedCommand,context:BackendContext):Promise<readonly string[]|null>{
 const candidate=mpegPsPcmDvdCandidate(command)!,input=command.inputs[0]!,output=command.outputs[0]!;
 if(!input.url.startsWith('/')||input.url==='/'||!output.url.startsWith('/')||output.url==='/')unsupported('MPEG program stream input requires absolute virtual file paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
 context.signal.throwIfAborted();
 const opened=await context.filesystem.openRead(input.url),reader:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)});
 if(candidate==='named'&&!await probeMpegPsInput(reader,context.signal,Math.min(65536,context.budget.maxBufferBytes)))return null;
 let overwrite=false,noOverwrite=false,bitexact=false;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name!=='-hide_banner'&&!(option.name==='-cpuflags'&&option.value==='0'))unsupported(`Unsupported global option for MPEG program stream input: ${option.name}`);
 }
 for(const option of input.options)if(option.name!=='-f')unsupported(`Unsupported MPEG program stream input option: ${option.name}`);
 let codec:string|null=null,format:string|null=null;
 for(const option of output.options){
  if(/^-(?:c|codec)(?::(?:a(?::0)?|0))?$/.test(option.name)||option.name==='-acodec')codec=option.value;
  else if(option.name==='-f')format=option.value;
  else if(option.name==='-map'){if(!['0','0:a','0:a:0','0:a?','0:a:0?'].includes(option.value??''))unsupported('Only the audio stream of an MPEG program stream input can be mapped');}
  else if(['-vn','-sn','-dn','-bitexact'].includes(option.name))bitexact||=option.name==='-bitexact';
  else if(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(option.name==='-map_metadata'&&['0','-1'].includes(option.value??''))continue;
  else unsupported(`${option.name} with decoded MPEG program stream pcm_dvd audio is not implemented`);
 }
 if(codec==='copy')unsupported('Stream copy from an MPEG program stream input is not implemented');
 const label='MPEG program stream pcm_dvd',outputConfiguration=resolveFlacOutput(format,codec,output.url,label,{frameMd5:true});
 const filtered:ParsedCommand={global:command.global,inputs:[{url:input.url,options:[]}],outputs:[{url:output.url,options:output.options.filter(option=>!['-map','-vn','-sn','-dn','-map_metadata'].includes(option.name))}]};
 const transform=compileFlacTransform(filtered,outputConfiguration,true,label)!;
 const decoderTimestamps=outputConfiguration.format==='framecrc'||outputConfiguration.format==='framemd5';
 const resources=new ResourceContext(Object.freeze({...context.budget}),context.signal);
 // A first pass finds every refusal and the largest decoded frame (the frame boundary budget) before any output. It also
 // runs audio_ts_process over the packet timestamps for wavenc.c's fact chunk: every WAV codec tag but WAVE_FORMAT_PCM
 // (pcm_f32le, pcm_f64le, pcm_alaw, pcm_mulaw) writes maxpts - minpts + last_duration of the encoded packets, whose pts
 // are these frame timestamps in 1/sample_rate (maxpts starts at 0, minpts at INT64_MAX).
 let maxBlockSamples=0,minPts:bigint|null=null,maxPts=0n,lastDuration=0n;
 try{
  const decoder=new PcmDvdDecoder();let clock:AudioFrameClock|undefined,offset=0n;
  for await(const packet of pcmDvdPackets(await MpegPsInput.open(reader,{maxReadBytes:Math.min(65536,context.budget.maxBufferBytes),maxPacketBytes:65536,signal:context.signal}),context.signal)){
   const {frame}=decoder.decode(packet.data.slice());if(frame.nbSamples>maxBlockSamples)maxBlockSamples=frame.nbSamples;
   if(!clock){clock=new AudioFrameClock(frame.parameters.sampleRate);offset=rescaleQRounding(rescaleQRounding(packet.pts,TB,US,AV_ROUND_NEAR_INF),US,TB,AV_ROUND_NEAR_INF);}
   const pts=clock.process(packet.pts-offset,TB,frame.nbSamples);
   if(minPts===null||pts<minPts)minPts=pts;if(pts>maxPts)maxPts=pts;lastDuration=BigInt(frame.nbSamples);
  }
 }catch(error){throw translate(error);}
 if(!maxBlockSamples)unsupported('MPEG program stream input without pcm_dvd packets is not implemented');
 const factSamples=maxPts-minPts!+lastDuration;
 if(outputConfiguration.format==='wav'&&(factSamples<0n||factSamples>0xffffffffn))unsupported('A WAV fact sample count outside 32 bits from the pcm_dvd packet timestamps is not implemented');
 const fact=outputConfiguration.format==='wav'?{factSamples}:{};
 return executeDecodedAudioTransform(reader,context,resources,{label,maxReadBytes:65536,maxFrameBytes:4194304,...(decoderTimestamps?{preserveTimestamps:true}:{}),...fact,createSource:limits=>decodePsPcmDvdFrames(reader,{decoderTimestamps,maxBlockSamples},limits)},transform,outputConfiguration,{input:input.url,output:output.url},{frameLimit:null,overwrite,noOverwrite,bitexact});
}
