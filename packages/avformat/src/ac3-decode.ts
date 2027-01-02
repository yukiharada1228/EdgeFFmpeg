// SPDX-License-Identifier: LGPL-2.1-or-later
// Raw AC-3 and E-AC-3 input (libavformat/ac3dec.c ac3/eac3 demuxers + the AC-3
// parser) decoded by the float AC-3/E-AC-3 decoder to s16le/f32le/WAV/framemd5,
// or stream-copied to the raw ac3 or eac3 muxer. Native arm64 default (NEON)
// arithmetic is reproduced; see docs/contributing/ac3.md and docs/contributing/eac3.md.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {Ac3Decoder,Ac3DecodeError,ac3HeaderFrame,ac3PacketSampleRate,ac3PacketTiming,findAc3Syncword} from '@edge-ffmpeg/avcodec';
import type {Ac3DecodedFrame} from '@edge-ffmpeg/avcodec';
import {Ac3ContainerError,frameHashListing,muxFrameCrc,muxRawAc3,muxRawPcm,muxWav,readRawAc3Packets,validateWavOutput} from '@edge-ffmpeg/containers';
import {channelLayoutName} from '@edge-ffmpeg/avutil';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {convertFltpToS16Neon,interleaveFltp} from '@edge-ffmpeg/swresample';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup} from './output-group.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
const AUDIO_MAPS=['0','0:0','0:a','0:a:0','0:a?','0:a:0?'];
type OutputFormat='s16le'|'f32le'|'wav'|'framemd5'|'ac3'|'eac3';
type OutputCodec='pcm_s16le'|'pcm_f32le'|'copy';
/** The raw demuxer in use: ac3 (AC-3 frames only here) or eac3 (the eac3 demuxer and decoder, which also decode AC-3 frames). */
export type Ac3InputMode='ac3'|'eac3';
interface Ac3Plan {
 readonly mode:Ac3InputMode;
 readonly format:OutputFormat;readonly codec:OutputCodec;readonly drcScale:0|1;readonly overwrite:boolean;readonly noOverwrite:boolean;readonly bitexact:boolean;
 readonly input:string;readonly output:string;
}
/** Parses and refuses every option before the input is read any further. mode is the demuxer: declared
 * -f ac3/eac3, or what the ac3_eac3_probe found for an undeclared input. */
export function planAc3Command(command:ParsedCommand,mode:Ac3InputMode='ac3'):Ac3Plan{
 const eac3=mode==='eac3';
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
  if(option.name==='-f'){if(option.value!==mode)unsupported(option.value==='eac3'||option.value==='ac3'?`${option.value==='eac3'?'E-AC-3':'AC-3'} input format (-f ${option.value}) does not match the ${mode} demuxer planned for this input`:'Unsupported AC-3 input format: '+option.value);}
  else if(codecOption(option.name)){
   if(option.value==='ac3_fixed')unsupported('The fixed-point ac3_fixed decoder is not implemented; only the float ac3 decoder is');
   if(option.value==='eac3'&&!eac3)unsupported('The eac3 decoder on a raw ac3 demuxer stream is not implemented; use -f eac3');
   if(option.value==='ac3'&&eac3)unsupported('The ac3 decoder on an E-AC-3 stream is not implemented; the eac3 decoder is');
   if(option.value!==mode)unsupported('Unsupported AC-3 input codec: '+option.value);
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
  format=url.endsWith('.wav')?'wav':url.endsWith('.ac3')?'ac3':url.endsWith('.eac3')||url.endsWith('.ec3')?'eac3':null;
  if(format===null)unsupported('AC-3 output requires -f s16le, f32le, wav, framemd5, ac3 or eac3');
 }
 if(!['s16le','f32le','wav','framemd5','ac3','eac3'].includes(format!))unsupported('Unsupported AC-3 output format: '+format);
 const defaults:Record<OutputFormat,string>={s16le:'pcm_s16le',f32le:'pcm_f32le',wav:'pcm_s16le',framemd5:'pcm_s16le',ac3:'ac3',eac3:'eac3'};
 const selected=codec??defaults[format as OutputFormat];
 if(['ac3','ac3_fixed','eac3'].includes(selected))unsupported(`Transcoding AC-3/E-AC-3 input with the ${selected} encoder is not implemented (it encodes only WAV input); ${format==='eac3'?'E-AC-3':'AC-3'} output from this input requires -c:a copy`);
 const muxer=eac3?'eac3':'ac3';
 // FF_OFMT_FLAG_ONLY_DEFAULT_CODECS: the ac3 muxer takes only ac3 streams and the eac3 muxer only eac3 streams.
 if(selected==='copy'&&format!==muxer)unsupported(format==='ac3'||format==='eac3'?`The ${format} muxer supports only codec ${format}; this ${muxer} stream is copied only into the raw ${muxer} muxer`:`${eac3?'E-AC-3':'AC-3'} stream copy is implemented only into the raw ${muxer} muxer`);
 if(selected!=='copy'&&(format==='ac3'||format==='eac3'))unsupported(`The ${format} muxer requires ${format==='eac3'?'E-AC-3':'AC-3'} packets (-c:a copy)`);
 if(format==='s16le'&&selected!=='pcm_s16le'||format==='f32le'&&selected!=='pcm_f32le')unsupported('Raw PCM mux format must match the selected codec');
 if(format==='wav'&&!['pcm_s16le','pcm_f32le'].includes(selected))unsupported('Unsupported AC-3 WAV output codec: '+selected);
 if(format==='framemd5'&&selected!=='pcm_s16le')unsupported('AC-3 framemd5 output is implemented for pcm_s16le only');
 // Decoding reproduces the default arm64 NEON transforms and conversions only.
 if(cpuflags!==null&&selected!=='copy')unsupported('AC-3 decoding reproduces Native default arm64 NEON arithmetic; -cpuflags is not implemented');
 if(drcScale!==1&&selected==='copy')unsupported('drc_scale has no effect on stream copy and is refused');
 return Object.freeze({mode,format:format as OutputFormat,codec:selected as OutputCodec,drcScale,overwrite,noOverwrite,bitexact,input:input.url,output:output.url});
}
interface StreamInfo {sampleRate:number;channels:number;channelLayout:number;frames:number;samples:bigint;firstPacket:number;lastPacket:number;lastSamples:number;
 /** Samples per frame when constant, else null; the packet index of every frame while each packet yields one. */
 frameSamples:number|null;framePackets:number[]|null}
const containerError=(error:unknown):never=>{
 if(error instanceof Ac3ContainerError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':'invalid-data',error.message);
 if(error instanceof Ac3DecodeError)throw new ExecutionError(error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);
 throw error;
};
/** Every decoded frame in order; decode errors skip their packet (reported in the output pass), as Native continues. */
async function* decodeAll(reader:ReadHandle,plan:Ac3Plan,context:BackendContext,report:boolean,sampleRate:number|null):AsyncGenerator<{frame:Ac3DecodedFrame;packet:number}>{
 const decoder=new Ac3Decoder({drcScale:plan.drcScale,eac3:plan.mode==='eac3',...(sampleRate?{sampleRate}:{})}),budget=context.budget;let index=-1;
 for await(const packet of readRawAc3Packets(reader,{maxReadBytes:Math.min(65536,budget.maxBufferBytes),maxFrameBytes:budget.maxBufferBytes,signal:context.signal})){
  context.signal.throwIfAborted();index++;
  let data=packet;
  // decode_simple_internal: the rest of a packet is resubmitted until the decoder consumes it.
  while(data.length){
   const result=decoder.decode(data);
   if(result.frame===null){
    if(result.error==='unsupported-eac3')unsupported(result.messages.at(-1)??'E-AC-3 is not implemented');
    if(result.error==='patch-welcome')unsupported('E-AC-3 reduced sample rates (fscod 3) are not implemented; Native rejects them with AVERROR_PATCHWELCOME');
    if(result.error==='no-frame'){
     if(report)for(const message of result.messages)context.reportDiagnostic?.({code:'invalid-data',message});
     data=data.subarray(Math.max(1,result.consumed));continue;
    }
    if(report)context.reportDiagnostic?.({code:'invalid-data',message:'Error submitting packet to decoder: '+(result.messages.at(-1)??'Invalid data found when processing input')});
    break;
   }
   if(report)for(const message of result.frame.messages)context.reportDiagnostic?.({code:'invalid-data',message});
   yield {frame:result.frame,packet:index};
   data=data.subarray(Math.max(1,result.frame.consumed));
  }
 }
}
/**
 * The stream bytes this port requires the copied stream's sample rate to be known within: well inside
 * avformat_find_stream_info's probesize (5 MB), which ends its search for codec parameters.
 */
const COPY_PARAMETER_WINDOW=1<<20;
/**
 * Stream copy under the eac3 demuxer needs AVCodecParameters.sample_rate, which only the parser (a packet it
 * times) or avformat_find_stream_info decoding a frame sets. When the parser times no packet (frames of another
 * independent substream end every packet, or the stream is byte-swapped), the decoder must produce a frame;
 * a stream it never decodes fails in Native's muxer ("sample rate not set", then "Could not write header"),
 * and this port fails the same way before opening the output.
 */
async function requireCopySampleRate(reader:ReadHandle,plan:Ac3Plan,context:BackendContext,timedAt:number):Promise<void>{
 let decodedAt=-1;
 try{
  // Byte offset of every packet that starts inside the window; the first decoded frame's packet locates it.
  const starts:number[]=[];let offset=0;
  for await(const packet of readRawAc3Packets(reader,{maxReadBytes:Math.min(65536,context.budget.maxBufferBytes),maxFrameBytes:context.budget.maxBufferBytes,signal:context.signal})){
   if(offset>=COPY_PARAMETER_WINDOW)break;starts.push(offset);offset+=packet.length;
  }
  for await(const {packet} of decodeAll(reader,plan,context,false,null)){decodedAt=starts[packet]??COPY_PARAMETER_WINDOW;break;}
 }catch(error){containerError(error);}
 const known=[timedAt,decodedAt].filter(at=>at>=0);
 if(!known.length)throw new ExecutionError('invalid-arguments','sample rate not set; Could not write header (incorrect codec parameters ?): Invalid argument',{exitCode:234});
 if(Math.min(...known)>=COPY_PARAMETER_WINDOW)unsupported('E-AC-3 stream copy of a stream whose sample rate neither the parser nor the decoder finds in its first MiB is not implemented (Native depends on avformat_find_stream_info limits)');
}
export async function executeAc3(command:ParsedCommand,context:BackendContext,probed:ReadHandle,mode:Ac3InputMode='ac3'):Promise<readonly string[]>{
 const plan=planAc3Command(command,mode),signal=context.signal,budget=Object.freeze({...context.budget});
 const size=probed.size,readAt=probed.readAt.bind(probed),reader:ReadHandle=Object.freeze({size,readAt});
 if(plan.codec==='copy'){
  // Validate the whole stream (AC-3 only) before any output exists.
  let frames=0,offset=0,timedAt=-1;
  try{for await(const packet of readRawAc3Packets(reader,{maxReadBytes:Math.min(65536,budget.maxBufferBytes),maxFrameBytes:budget.maxBufferBytes,signal})){frames++;if(plan.mode==='ac3')refuseEac3Packet(packet);else if(timedAt<0&&ac3PacketTiming(packet)!==null)timedAt=offset;offset+=packet.length;}}catch(error){containerError(error);}
  if(!frames)throw new ExecutionError('invalid-data',`No raw ${plan.mode==='eac3'?'E-AC-3':'AC-3'} packets`);
  if(plan.mode==='eac3'&&(timedAt<0||timedAt>=COPY_PARAMETER_WINDOW))await requireCopySampleRate(reader,plan,context,timedAt);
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
   if(!info)info={sampleRate:frame.sampleRate,channels:frame.channels,channelLayout:frame.channelLayout,frames:0,samples:0n,firstPacket:packet,lastPacket:packet,lastSamples:0,frameSamples:frame.samples,framePackets:plan.format==='framemd5'?[]:null};
   else if(frame.sampleRate!==info.sampleRate||frame.channels!==info.channels||frame.channelLayout!==info.channelLayout)unsupported('AC-3 channel layout or sample rate changes mid-stream are not implemented');
   if(info.frameSamples!==frame.samples)info.frameSamples=null;
   if(info.framePackets){
    if(info.frames&&packet===info.lastPacket)unsupported('AC-3 framemd5 timestamps for packets that decode to several frames are not implemented');
    if((info.framePackets.length+1)*16>budget.maxResidentBytes)throw new ExecutionError('resource-budget','AC-3 framemd5 timestamp table exceeds the resident budget');
    info.framePackets.push(packet);
   }
   info.frames++;info.samples+=BigInt(frame.samples);info.lastPacket=packet;info.lastSamples=frame.samples;
  }
 }catch(error){containerError(error);}
 if(!info)throw new ExecutionError('invalid-data','No decodable AC-3 frame');
 const stream:StreamInfo=info,pcmCodec=plan.codec==='pcm_f32le'?'pcm_f32le':'pcm_s16le',width=pcmCodec==='pcm_f32le'?4:2;
 if(1536*stream.channels*Math.max(width,4)>budget.maxBufferBytes)throw new ExecutionError('resource-budget','AC-3 frame exceeds the buffer budget');
 if(plan.format==='wav')try{validateWavOutput({codec:pcmCodec,channels:stream.channels,sampleRate:stream.sampleRate,channelMask:stream.channelLayout},stream.samples,{metadataProfile:'ffmpeg-9.0.2',bitexact:plan.bitexact});}catch(error){throw new ExecutionError('unsupported-command',error instanceof Error?error.message:String(error));}
 const timeBase={num:1n,den:BigInt(stream.sampleRate)};
 // The decoder path rescales each packet pts (1/90000) to 1/rate (av_rescale_delta's simple round), and
 // wavenc's fact count is maxpts - minpts + last_duration; packet pts follow the demuxer model below.
 let factSamples:bigint|undefined,framePts:bigint[]|null=null;
 const rescale=(pts:bigint)=>(pts*BigInt(stream.sampleRate)+45000n)/90000n;
 const stampsFor=async(wanted:readonly number[],label:string):Promise<bigint[]>=>{
  let stamps:bigint[]|null=null;
  try{stamps=await rawAc3PacketPts(reader,budget,signal,stream.sampleRate,stream.firstPacket,wanted,stream.frameSamples??0);}catch(error){containerError(error);}
  if(!stamps)unsupported(`AC-3 ${label} timestamps for this stream (no sample rate known before the first timestamped packet, a sample rate change, or untimed packets of frames other than 1536 samples) are not implemented`);
  return stamps!;
 };
 // Under the eac3 demuxer a packet the parser does not time has no timestamp at all (no compute_frame_duration
 // fallback as for ac3), so a stream the parser never times (byte-swapped) gets the CLI's generated timestamps:
 // the decoded sample count. Streams timed from their first packet use the parser model; mixtures are refused.
 let generated=false;
 if(plan.mode==='eac3'&&(plan.format==='framemd5'||plan.format==='wav'&&pcmCodec==='pcm_f32le')){
  let index=0,timed=0,firstTimed=false;
  try{for await(const packet of readRawAc3Packets(reader,{maxReadBytes:Math.min(65536,budget.maxBufferBytes),maxFrameBytes:budget.maxBufferBytes,signal})){const hit=ac3PacketTiming(packet)!==null;if(hit){timed++;if(!index)firstTimed=true;}index++;if(timed&&!firstTimed)break;}}catch(error){containerError(error);}
  if(timed&&!firstTimed)unsupported('E-AC-3 timestamps for streams whose first packets the parser does not time (untimed packets before timed ones) are not implemented');
  generated=!timed;
 }
 if(plan.format==='wav'&&pcmCodec==='pcm_f32le'){
  if(generated)factSamples=stream.samples;
  else{
   const stamps=await stampsFor([stream.firstPacket,stream.lastPacket],'WAV fact');
   factSamples=rescale(stamps[1]!)-rescale(stamps[0]!)+BigInt(stream.lastSamples);
  }
 }
 // framemd5 rows carry each decoded frame's pts: its packet pts (1/90000) rescaled to 1/rate with round-to-nearest,
 // or the running sample count for generated timestamps.
 if(plan.format==='framemd5'&&!generated)framePts=(await stampsFor(stream.framePackets!,'framemd5')).map(rescale);
 // Every timestamp refusal above runs before the output exists.
 await assertOutputPolicy(context,plan.output,plan.overwrite,plan.noOverwrite);
 const group=await openOutputGroup(context.filesystem,[plan.output],plan.overwrite,signal),writer=group.writers[0]!;
 async function* packets():AsyncGenerator<MediaPacket>{
  let position=0n,index=0;
  for await(const {frame} of decodeAll(reader,plan,context,true,streamRate)){
   if(frame.sampleRate!==stream.sampleRate||frame.channels!==stream.channels||frame.channelLayout!==stream.channelLayout)throw new ExecutionError('invalid-data','AC-3 stream changed between passes');
   const data=pcmCodec==='pcm_f32le'?interleaveFltp(frame.planes,frame.samples):convertFltpToS16Neon(frame.planes,frame.samples);
   const pts=framePts?framePts[index]!:position;index++;
   yield {streamIndex:0,data,pts,dts:pts,duration:BigInt(frame.samples),timeBase,flags:1};position+=BigInt(frame.samples);
  }
 }
 try{
  if(plan.format==='framemd5')await muxFrameCrc(writer,{codec:'pcm_s16le',sampleRate:stream.sampleRate,channelLayout:channelLayoutName(BigInt(stream.channelLayout))},packets(),{maxWriteBytes:budget.maxBufferBytes,signal,bitexact:plan.bitexact,metadataProfile:'ffmpeg-9.0.2',listing:frameHashListing('md5')});
  else if(plan.format==='wav')await muxWav(writer,{codec:pcmCodec,channels:stream.channels,sampleRate:stream.sampleRate,channelMask:stream.channelLayout},packets(),{sampleCount:stream.samples,maxWriteBytes:budget.maxBufferBytes,signal,metadataProfile:'ffmpeg-9.0.2',bitexact:plan.bitexact,...(factSamples===undefined?{}:{factSamples})});
  else await muxRawPcm(writer,{codec:pcmCodec,channels:stream.channels,sampleRate:stream.sampleRate,channelMask:stream.channelLayout},packets(),{sampleCount:stream.samples,maxWriteBytes:budget.maxBufferBytes,signal});
  await group.commit();
 }catch(error){try{await group.abort(error);}catch{}containerError(error);}
 return [plan.output];
}
const RELATIVE_TS_BASE=(1n<<63n)-1n-(1n<<48n);
/** av_rescale_rnd(a, b, c, AV_ROUND_NEAR_INF) for a >= 0 (the 64-bit split paths are exact). */
const rescaleNear=(a:bigint,b:bigint,c:bigint)=>(a*b+c/2n)/c;
/**
 * Packet pts (1/90000, relative to the first packet) the raw ac3 demuxer gives the requested packet indices
 * (libavformat/demux.c parse_packet + compute_pkt_fields + update_initial_durations):
 * - the first packet the AC-3 parser times (got_frame header parse and CRC succeed; never byte-swapped 77 0B
 *   frames) sets the stream sample rate and the parser duration (num_blocks * 256 of the packet's last frame),
 *   which later parser-timed packets update and nothing resets: from then on every packet lasts
 *   av_rescale_q_rnd(duration, 1/rate, 1/90000, AV_ROUND_DOWN);
 * - packets before it get compute_frame_duration's exact 1536/rate, and cur_dts advances by
 *   av_add_stable(1/90000, pts, 1536/rate, 1) from RELATIVE_TS_BASE, so their pts carry the fraction
 *   (modeled for streams of 1536-sample frames only: frameSamples, 0 when the decoded frames vary);
 * - before any sample rate is known (only set by the parser or by avformat_find_stream_info decoding the
 *   packets of the first read that yields any), packets are untimed and are later backfilled with the first
 *   positive duration.
 * Returns null where that model needs a sample rate it cannot know, or the rate changes.
 */
export async function rawAc3PacketPts(reader:ReadHandle,budget:{readonly maxBufferBytes:number},signal:AbortSignal,rate:number,firstDecoded:number,wanted:readonly number[],frameSamples=1536):Promise<bigint[]|null>{
 const sampleRate=BigInt(rate),frameTicks=BigInt(frameSamples)*90000n,tick=frameTicks/sampleRate,stamps=new Map<number,bigint>(),wantedSet=new Set(wanted);
 let reads=0,firstRead=-1,firstReadPackets=0,index=-1,cur=RELATIVE_TS_BASE,known=false,parserTimed=false,parserTicks=0n,untimed:number[]=[];
 let last=-1;for(const packet of wanted)last=Math.max(last,packet);
 const stamp=(packet:number,pts:bigint)=>{if(wantedSet.has(packet))stamps.set(packet,pts-RELATIVE_TS_BASE);};
 for await(const packet of readRawAc3Packets(reader,{maxReadBytes:Math.min(65536,budget.maxBufferBytes),maxFrameBytes:budget.maxBufferBytes,signal,onReadEnd:()=>{reads++;}})){
  index++;
  if(firstRead<0)firstRead=reads;
  if(reads===firstRead)firstReadPackets++;
  // avformat_find_stream_info decodes the first read's packets after their fields were computed.
  else if(!known){if(firstDecoded>=firstReadPackets)return null;known=true;}
  // The parser sets the duration from the packet's last frame (num_blocks * 256; an E-AC-3 dependent frame's count when one ends it).
  const timing=ac3PacketTiming(packet);
  if(timing!==null){if(timing.sampleRate!==rate)return null;known=true;parserTimed=true;parserTicks=BigInt(timing.samples)*90000n/sampleRate;}
  if(!known){if(frameSamples!==1536)return null;untimed.push(index);continue;}
  if(untimed.length){
   // update_initial_durations: the untimed packets restart from RELATIVE_TS_BASE one duration apart.
   if(cur!==RELATIVE_TS_BASE)return null;
   for(const packet of untimed){stamp(packet,cur);cur+=tick;}
   untimed=[];
  }
  stamp(index,cur);
  if(index>=last)break;
  if(parserTimed)cur+=parserTicks;
  // compute_frame_duration's exact-duration model is verified for 1536-sample frames only.
  else if(frameSamples!==1536)return null;
  else if(frameTicks%sampleRate===0n)cur+=tick;
  else{
   // av_add_stable(ts_tb=1/90000, ts, inc_tb=1536/rate, 1); av_rescale_q does not reduce its rationals.
   const old=rescaleNear(cur,sampleRate,frameTicks),oldTs=rescaleNear(old,frameTicks,sampleRate);
   cur=rescaleNear(old+1n,frameTicks,sampleRate)+cur-oldTs;
  }
 }
 return wanted.every(packet=>stamps.has(packet))?wanted.map(packet=>stamps.get(packet)!):null;
}
/** A parser packet whose header is E-AC-3 (bsid > 10): the ac3 demuxer/muxer pair here refuses it (Native switches the codec to eac3). */
function refuseEac3Packet(packet:Uint8Array){
 const at=findAc3Syncword(packet,0,packet.length);if(at<0)return;
 const swapped=packet[at]===0x77,head=new Uint8Array(8);
 for(let i=0;i<8;i++)head[i]=packet[at+(swapped?i^1:i)]??0;
 const header=ac3HeaderFrame(head);
 if(header&&header.bitstreamId>10)unsupported('E-AC-3 (bsid '+header.bitstreamId+') frames under the raw ac3 demuxer are not implemented; the eac3 demuxer (-f eac3) reads them');
}
