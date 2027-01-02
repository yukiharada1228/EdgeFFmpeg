// SPDX-License-Identifier: LGPL-2.1-or-later
// ffmpeg CLI handling of an MPEG-TS input, adapted from FFmpeg 9.0.2 at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8: fftools/ffmpeg_opt.c
// correct_input_start_times, ffmpeg_demux.c ts_fixup (wrap correction, input
// ts_offset), ts_discontinuity_detect/process and ist_dts_update,
// ffmpeg_mux.c of_streamcopy and mux_fixup_ts, libavformat/mux.c
// ff_interleave_packet_per_dts (dts order, stream index ties) and the
// framecrc/framemd5 writers (crcenc.c framecrc_write_packet, hashenc.c,
// framehash.c ff_framehash_write_header). See ../NOTICE-MPEGTS.
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {rescaleQRounding,AV_ROUND_NEAR_INF,AV_ROUND_PASS_MINMAX} from '@edge-ffmpeg/avutil';
import type {AudioFrameData,Rational} from '@edge-ffmpeg/avutil';
import {createDigest,digestHex,ffmpegReferenceMuxerSoftware,frameCrcChecksum} from '@edge-ffmpeg/containers';
import {decodePcmBlurayFrame,PcmBlurayError,Mp3Decoder,Mp3Error,createH264Decoder,validateH264DecoderOptions,H264ResourceError,H264InputError,getPcmFormat} from '@edge-ffmpeg/avcodec';
import type {H264DecodedFrame} from '@edge-ffmpeg/avcodec';
import {convertFloatPlanarToS16} from '@edge-ffmpeg/swresample';
import {assertOutputPolicy} from './output-policy.js';
import {MpegTsError,mpegTsProbeScore} from './mpegts-input-ts.js';
import {MpegTsInput} from './mpegts-input-demux.js';
import type {TsPacket,TsStreamInfo} from './mpegts-input-demux.js';
import {createVideoEncoderSync} from './video-output/sync.js';
import {resolveFlacOutput} from './flac-output.js';
import {compileFlacTransform,executeDecodedAudioTransform} from './flac-transform.js';
import type {DecodedAudioMetadata,DecodedAudioSource,DecodedAudioSourceOptions} from './decoded-audio-source.js';
import type {H264BackendConfiguration} from './mp4-h264.js';
import {assertH264RawStreams,h264RawCodecOption,h264RawOutputRequested,preflightH264RawOutput,writeH264Raw} from './h264-raw-output.js';
import type {H264RawPacket,H264RawPlan} from './h264-raw-output.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const NOPTS=-(1n<<63n),TB:Rational={num:1n,den:90000n},US:Rational={num:1n,den:1000000n};
const rq=(value:bigint,source:Rational,target:Rational)=>rescaleQRounding(value,source,target,AV_ROUND_NEAR_INF);
/** MpegTsError to the backend error vocabulary. */
export function translateMpegTsError(error:unknown):unknown{
 if(error instanceof MpegTsError)return new ExecutionError(error.code==='unsupported'?'unsupported-command':error.code==='resource-limit'?'resource-budget':'invalid-data',error.message);
 if(error instanceof H264ResourceError){const normalized=new ExecutionError('resource-budget',error.message);normalized.cause=error;return normalized;}
 if(error instanceof H264InputError||error instanceof Mp3Error||error instanceof PcmBlurayError)return new ExecutionError('invalid-data',error.message);
 return error;
}
/**
 * av_probe_input_buffer for an undeclared input, restricted to the mpegts probe:
 * 2048 bytes, doubled up to 1 MiB, accepted once the score exceeds AVPROBE_SCORE_RETRY.
 * A zero score ends the search: another container then decides at that size.
 */
export async function probeMpegTsInput(reader:ReadHandle,signal:AbortSignal,maxReadBytes=65536):Promise<number>{
 const limit=Number(reader.size<1048576n?reader.size:1048576n);
 for(let size=2048;;size*=2){
  const want=Math.min(size,limit),buf=new Uint8Array(want+32);let filled=0;
  while(filled<want){signal.throwIfAborted();const chunk=await reader.readAt(BigInt(filled),Math.min(maxReadBytes,want-filled),signal);if(!chunk.length)break;buf.set(chunk,filled);filled+=chunk.length;}
  const score=mpegTsProbeScore(buf.subarray(0,filled));
  if(score>25)return score;if(score===0||size>=limit)return 0;
 }
}
export interface Selection {readonly stream:TsStreamInfo;readonly codec:string}
const codecOption=/^-(?:c|codec)(?::([vas]|\d+)(?::(\d+))?)?$/;
/** Output streams in ffmpeg's creation order: explicit maps, or the automatic video then audio (then subtitle for copy) picks. */
export function selectStreams(info:readonly TsStreamInfo[],maps:readonly string[],flags:{video:boolean;audio:boolean;subtitle:boolean;data:boolean},codecs:readonly {spec:string|undefined;index:string|undefined;value:string}[]):Selection[]{
 const codecFor=(stream:TsStreamInfo,ordinal:number):string|null=>{let codec:string|null=null;for(const option of codecs){const type=stream.codecType==='video'?'v':stream.codecType==='audio'?'a':stream.codecType==='subtitle'?'s':'d';if(option.spec===undefined||option.spec===type&&(option.index===undefined||Number(option.index)===ordinal)||/^\d+$/.test(option.spec??'')&&Number(option.spec)===ordinal)codec=option.value;}return codec;};
 let picked:TsStreamInfo[]=[];
 if(maps.length){
  for(const raw of maps){
   const optional=raw.endsWith('?'),map=optional?raw.slice(0,-1):raw,match=/^0(?::([vasdV])(?::(\d+))?|:(\d+))?$/.exec(map);
   if(!match)unsupported(`Unsupported MPEG-TS stream mapping: ${raw}`);
   const [,type,ordinal,index]=match!;let hits:TsStreamInfo[];
   if(index!==undefined)hits=info.filter(stream=>stream.index===Number(index));
   else if(type){const kind={v:'video',V:'video',a:'audio',s:'subtitle',d:'data'}[type]!;hits=info.filter(stream=>stream.codecType===kind);if(ordinal!==undefined)hits=hits.filter((_,i)=>i===Number(ordinal));}
   else hits=[...info];
   if(!hits.length&&!optional)throw new ExecutionError('invalid-arguments',`Stream map '${raw}' matches no streams.`);
   picked.push(...hits);
  }
  picked=picked.filter(stream=>(stream.codecType!=='video'||flags.video)&&(stream.codecType!=='audio'||flags.audio)&&(stream.codecType!=='subtitle'||flags.subtitle)&&(stream.codecType!=='data'||flags.data));
 }else{
  for(const [kind,enabled] of [['video',flags.video],['audio',flags.audio]] as const){if(!enabled)continue;const candidates=info.filter(stream=>stream.codecType===kind);if(candidates.length>1)unsupported(`Automatic selection among ${candidates.length} MPEG-TS ${kind} streams is not implemented; use -map`);if(candidates.length)picked.push(candidates[0]!);}
  const subtitles=info.filter(stream=>stream.codecType==='subtitle');
  if(flags.subtitle&&subtitles.length&&codecs.some(option=>option.value==='copy'&&(option.spec===undefined||option.spec==='s')))unsupported('Copying MPEG-TS subtitle streams (DVB subtitles, teletext) is not supported');
 }
 if(new Set(picked.map(stream=>stream.index)).size!==picked.length)unsupported('Mapping an MPEG-TS stream twice is not supported');
 const ordinals=new Map<string,number>();
 return picked.map(stream=>{const key=stream.codecType,ordinal=ordinals.get(key)??0;ordinals.set(key,ordinal+1);return {stream,codec:codecFor(stream,ordinal)??''};});
}
export interface MpegTsBackendOptions {readonly accepted?:ReadHandle;readonly h264?:H264BackendConfiguration|undefined;readonly probeScore:number}
/** One -i input.ts command: stream copy to framecrc/framemd5, H.264 decode to framecrc/framemd5, or MP3 decode to PCM outputs. */
export async function executeMpegTsInput(command:ParsedCommand,context:BackendContext,options:MpegTsBackendOptions):Promise<readonly string[]>{
 try{return await execute(command,context,options);}catch(error){throw translateMpegTsError(error);}
}
export async function openInput(reader:ReadHandle,context:BackendContext,probeScore:number){return MpegTsInput.open(reader,{maxReadBytes:Math.min(65536,context.budget.maxBufferBytes),signal:context.signal,probeScore,maxPackets:Math.max(1024,Math.floor(context.budget.maxResidentBytes/64))});}
async function execute(command:ParsedCommand,context:BackendContext,options:MpegTsBackendOptions):Promise<readonly string[]>{
 context.signal.throwIfAborted();
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('MPEG-TS input currently requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 if(!input.url.startsWith('/')||input.url==='/'||!output.url.startsWith('/')||output.url==='/')unsupported('MPEG-TS input requires absolute virtual file paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
 if(h264RawOutputRequested(command))return executeH264Raw(command,context,options);
 let overwrite=false,noOverwrite=false,bitexact=false,scalar=false;
 for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-bitexact')bitexact=true;else if(option.name==='-cpuflags'&&option.value==='0')scalar=true;else if(option.name!=='-hide_banner')unsupported(`Unsupported global option for MPEG-TS input: ${option.name}`);}
 for(const option of input.options){
  if(option.name==='-f'){if(option.value!=='mpegts')unsupported(`Unsupported input format: ${option.value}`);}
  else if(['-ss','-sseof','-t','-to','-itsoffset'].includes(option.name))unsupported('MPEG-TS input seeking and time selection (including M2TS seeking) are not supported');
  else if(!(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported(`Unsupported MPEG-TS input option: ${option.name}`);
 }
 const maps:string[]=[],codecs:{spec:string|undefined;index:string|undefined;value:string}[]=[],flags={video:true,audio:true,subtitle:true,data:true};let format:string|null=null;
 for(const option of output.options){
  const match=codecOption.exec(option.name);
  if(match)codecs.push({spec:match[1],index:match[2],value:option.value??''});
  else if(option.name==='-vcodec')codecs.push({spec:'v',index:undefined,value:option.value??''});
  else if(option.name==='-acodec')codecs.push({spec:'a',index:undefined,value:option.value??''});
  else if(option.name==='-map')maps.push(option.value??'');
  else if(option.name==='-vn')flags.video=false;else if(option.name==='-an')flags.audio=false;else if(option.name==='-sn')flags.subtitle=false;else if(option.name==='-dn')flags.data=false;
  else if(option.name==='-f')format=option.value;
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(!(option.name==='-map_metadata'&&['0','-1'].includes(option.value??'')))unsupported(`Unsupported output option for MPEG-TS input: ${option.name}`);
 }
 context.signal.throwIfAborted();
 const opened=options.accepted??await context.filesystem.openRead(input.url),reader:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)});
 const probeScore=options.probeScore||await probeMpegTsInput(reader,context.signal,Math.min(65536,context.budget.maxBufferBytes));
 const ts=await openInput(reader,context,probeScore),info=ts.info;
 // A stream Native identifies by content probing as DTS or AC-3 (for example DTS in stream type 0x82) would be selected by Native.
 // Other unidentified private streams stay codec 'none' (data) and are not auto-selected, as in Native.
 const unprobed=info.streams.find(stream=>stream.unprobed);
 if(unprobed&&!maps.length)unsupported(`MPEG-TS stream #0:${unprobed.index} (stream type 0x${unprobed.streamType.toString(16)}) carries a payload Native's demuxer content probes identify (dts_probe or ac3_eac3_probe claim it), which is not implemented; use -map to select other streams`);
 const selected=selectStreams(info.streams,maps,flags,codecs);
 if(!selected.length)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
 // pcm_bluray (HDMV stream type 0x80) is not analyzed by find_stream_info here; it is decoded packet by packet below.
 for(const {stream,codec} of selected)if(!stream.supported&&!(stream.codec==='pcm_bluray'&&codec!=='copy'))unsupported(`MPEG-TS stream #0:${stream.index} (${stream.codec}, stream type 0x${stream.streamType.toString(16)}) is not supported for decoding or stream copy`);
 const copy=selected.every(entry=>entry.codec==='copy');
 if(copy){
  if(!format||!['framecrc','framemd5'].includes(format))unsupported('MPEG-TS stream copy requires -f framecrc or -f framemd5');
  await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
  return writeCopy(ts,selected.map(entry=>entry.stream),format as 'framecrc'|'framemd5',output.url,context,{overwrite,bitexact});
 }
 if(selected.some(entry=>entry.codec==='copy'))unsupported('Mixing stream copy and decoding of MPEG-TS streams is not supported');
 if(selected.length!==1)unsupported('MPEG-TS decoding currently requires exactly one selected stream (use -map 0:v or -map 0:a)');
 const {stream,codec}=selected[0]!;
 if(stream.codecType==='video'){
  if(!options.h264)unsupported('H264 codec module is not configured');
  if(codec&&codec!=='rawvideo')unsupported(`Unsupported MPEG-TS video encoder: ${codec}`);
  if(!format||!['framecrc','framemd5'].includes(format))unsupported('Decoded MPEG-TS video requires -f framemd5 or -f framecrc');
  return decodeVideo(ts,stream,options.h264!,format as 'framecrc'|'framemd5',output.url,context,{overwrite,noOverwrite,bitexact});
 }
 if(stream.codec==='pcm_bluray')return decodePcmBlurayAudio(command,reader,stream,codec,format,context,{overwrite,noOverwrite,bitexact,probeScore});
 if(stream.audio?.codec!=='mp3')unsupported(`Decoding MPEG-TS ${stream.audio?.codec??stream.codec} audio is not implemented (only MPEG audio layer III)`);
 return decodeAudio(command,reader,ts,stream,codec,format,context,{overwrite,noOverwrite,bitexact,scalar,probeScore});
}
/**
 * -c copy of the H.264 stream into the raw h264 muxer. MPEG-TS packets are Annex B already (and the extradata the parser
 * extracts is Annex B), so h264_mp4toannexb is either not inserted or passes every packet through; the bytes are the
 * of_streamcopy packets from the first keyframe on.
 */
async function executeH264Raw(command:ParsedCommand,context:BackendContext,options:MpegTsBackendOptions):Promise<readonly string[]>{
 const plan:H264RawPlan=preflightH264RawOutput(command,'MPEG-TS'),input=command.inputs[0]!;
 for(const option of input.options){
  if(option.name==='-f'){if(option.value!=='mpegts')unsupported(`Unsupported input format: ${option.value}`);}
  else if(['-ss','-sseof','-t','-to','-itsoffset'].includes(option.name))unsupported('MPEG-TS input seeking and time selection (including M2TS seeking) are not supported');
  else if(!(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported(`Unsupported MPEG-TS input option: ${option.name}`);
 }
 for(const option of plan.codecs)if(option.spec!==''&&!/^([vas]|\d+)(?::\d+)?$/.test(option.spec))unsupported(`Unsupported codec stream specifier: ${option.spec}`);
 context.signal.throwIfAborted();
 const opened=options.accepted??await context.filesystem.openRead(input.url),reader:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)});
 const probeScore=options.probeScore||await probeMpegTsInput(reader,context.signal,Math.min(65536,context.budget.maxBufferBytes));
 const ts=await openInput(reader,context,probeScore);
 // map_auto_audio only runs when the muxer has a default audio codec; the h264 muxer has none, so audio needs -map.
 const picked=selectStreams(ts.info.streams,plan.maps,{video:plan.video,audio:plan.maps.length?plan.audio:false,subtitle:true,data:true},[]).map(entry=>entry.stream);
 const ordinals=new Map<string,number>();
 assertH264RawStreams(picked.map((stream,index)=>{const kind=stream.codecType as 'video'|'audio'|'subtitle'|'data',ordinal=ordinals.get(kind)??0;ordinals.set(kind,ordinal+1);return {kind,codec:stream.codec,codecOption:h264RawCodecOption(plan,kind,ordinal,index)};}));
 const stream=picked[0]!;
 if(!stream.supported)unsupported(`MPEG-TS stream #0:${stream.index} (${stream.codec}, stream type 0x${stream.streamType.toString(16)}) is not supported for stream copy`);
 async function* packets():AsyncIterable<H264RawPacket>{
  let started=false,written=0n;
  if(plan.frames===0n)return;
  for await(const packet of ts.packets(new Set([stream.index]))){
   context.signal.throwIfAborted();
   // of_streamcopy: leading non-key packets are dropped (copy_initial_nonkeyframes off).
   if(!started&&!(packet.flags&1))continue;
   started=true;
   yield {data:packet.data};
   if(plan.frames!==null&&++written>=plan.frames)return;
  }
 }
 return writeH264Raw(context,plan,stream.video?.extradata??null,packets());
}
/** Per-stream ffmpeg demuxer state (DemuxStream) for timestamp fixups. */
interface CliStream {readonly info:TsStreamInfo;wrapDone:boolean;sawFirstTs:boolean;firstDts:bigint;dts:bigint;nextDts:bigint}
/** Input timestamp processing of ffmpeg_demux.c for the selected streams. */
export function createTimestampFixer(selected:readonly TsStreamInfo[]){
 // correct_input_start_times: the minimum start time of the used streams (AVFMT_TS_DISCONT).
 let start:bigint|null=null;for(const stream of selected)if(stream.startTime!==null){const us=rq(stream.startTime,TB,US);if(start===null||us<start)start=us;}
 // Demuxer.last_ts is never set to AV_NOPTS_VALUE: the zeroed struct starts it at 0, so the first packet of the file is
 // already checked against 0 for an inter-stream discontinuity.
 const tsOffset=start===null?0n:-start,states=new Map<number,CliStream>();let offsetDiscont=0n,lastTs=0n;
 for(const stream of selected)states.set(stream.index,{info:stream,wrapDone:false,sawFirstTs:false,firstDts:NOPTS,dts:NOPTS,nextDts:NOPTS});
 const toUs=(v:bigint)=>rescaleQRounding(v,TB,US,AV_ROUND_NEAR_INF|AV_ROUND_PASS_MINMAX);
 return {startUs:start,fix(packet:TsPacket):bigint{
  const st=states.get(packet.streamIndex)!;
  if(!st.wrapDone&&start!==null){
   const stime=rq(start,US,TB),stime2=stime+(1n<<33n);st.wrapDone=true;
   if(stime2>stime&&packet.dts!==NOPTS&&packet.dts>stime+(1n<<32n)){packet.dts-=1n<<33n;st.wrapDone=false;}
   if(stime2>stime&&packet.pts!==NOPTS&&packet.pts>stime+(1n<<32n)){packet.pts-=1n<<33n;st.wrapDone=false;}
  }
  const offset=rq(tsOffset,US,TB);if(packet.dts!==NOPTS)packet.dts+=offset;if(packet.pts!==NOPTS)packet.pts+=offset;
  // ts_discontinuity_process: dts_delta_threshold 10 s for AVFMT_TS_DISCONT inputs.
  const discont=rq(offsetDiscont,US,TB);if(packet.dts!==NOPTS)packet.dts+=discont;if(packet.pts!==NOPTS)packet.pts+=discont;
  if(packet.dts!==NOPTS){
   const pktDts=toUs(packet.dts);
   if(st.nextDts!==NOPTS){const delta=pktDts-st.nextDts;if((delta<0n?-delta:delta)>10000000n||pktDts+100000n<st.dts){offsetDiscont-=delta;const shift=rq(delta,US,TB);packet.dts-=shift;if(packet.pts!==NOPTS)packet.pts-=shift;}}
   else{const delta=pktDts-lastTs;if((delta<0n?-delta:delta)>10000000n){offsetDiscont-=delta;const shift=rq(delta,US,TB);packet.dts-=shift;if(packet.pts!==NOPTS)packet.pts-=shift;}}
   lastTs=rq(packet.dts,TB,US);
  }
  // ist_dts_update
  if(!st.sawFirstTs){const avg=st.info.video?.avgFrameRate,delay=BigInt(st.info.video?.hasBFrames??0);st.dts=avg&&avg.num?BigInt(Math.trunc(-Number(delay)*1000000/(Number(avg.num)/Number(avg.den)))):0n;if(packet.pts!==NOPTS)st.dts+=rq(packet.pts,TB,US);st.firstDts=st.dts;st.sawFirstTs=true;}
  if(st.nextDts===NOPTS)st.nextDts=st.dts;
  if(packet.dts!==NOPTS)st.nextDts=st.dts=rq(packet.dts,TB,US);
  st.dts=st.nextDts;const estimate=st.dts;
  if(st.info.audio)st.nextDts+=1000000n*BigInt(st.info.audio.frameSize)/BigInt(st.info.audio.sampleRate);
  else if(packet.duration)st.nextDts+=rq(packet.duration,TB,US);
  else if(st.info.video&&st.info.video.codecFrameRate.num){const field={num:st.info.video.codecFrameRate.num*2n,den:st.info.video.codecFrameRate.den};st.nextDts+=rq(2n,{num:field.den,den:field.num},US);}
  return estimate;
 }};
}
interface OutPacket {readonly stream:number;readonly data:Uint8Array;readonly dts:bigint;readonly pts:bigint;readonly duration:bigint;readonly flags:number;readonly streamId:number|null;readonly order:number}
const MPEGTS_STREAM_ID='MPEGTS Stream ID';
async function writeCopy(ts:MpegTsInput,streams:readonly TsStreamInfo[],format:'framecrc'|'framemd5',path:string,context:BackendContext,settings:{overwrite:boolean;bitexact:boolean}):Promise<readonly string[]>{
 const fixer=createTimestampFixer(streams),indexOf=new Map(streams.map((stream,i)=>[stream.index,i])),started=new Set<number>(),lastMux=new Map<number,bigint>(),queue:OutPacket[]=[];let order=0,queuedBytes=0;
 for await(const packet of ts.packets(new Set(streams.map(stream=>stream.index)))){
  context.signal.throwIfAborted();
  const out=indexOf.get(packet.streamIndex)!,stream=streams[out]!,estimate=fixer.fix(packet);
  // of_streamcopy: leading non-key packets are dropped (copy_initial_nonkeyframes off).
  if(!started.has(out)&&!(packet.flags&1))continue;
  started.add(out);
  let dts=packet.dts,pts=packet.pts;
  if(dts===NOPTS)dts=rq(estimate,US,TB);else if(stream.codecType==='audio')pts=dts;
  // mux_fixup_ts: identical stream time bases; invalid and non-monotonic DTS repair (AVFMT_TS_NONSTRICT).
  const last=lastMux.get(out)??NOPTS;
  if(dts!==NOPTS&&pts!==NOPTS&&dts>pts){const a=pts,b=dts,c=last+1n,min=a<b?(a<c?a:c):(b<c?b:c),max=a>b?(a>c?a:c):(b>c?b:c);pts=dts=a+b+c-min-max;}
  if(dts!==NOPTS&&last!==NOPTS&&dts<last){if(pts>=dts)pts=pts>last?pts:last;dts=last;}
  lastMux.set(out,dts);
  queuedBytes+=packet.data.length;if(queuedBytes>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','MPEG-TS stream copy exceeds the resident budget');
  queue.push({stream:out,data:packet.data,dts,pts,duration:packet.duration,flags:packet.flags,streamId:packet.streamId,order:order++});
 }
 // ff_interleave_packet_per_dts: dts order across streams, ties by stream index, stream order kept.
 queue.sort((a,b)=>a.dts<b.dts?-1:a.dts>b.dts?1:a.stream!==b.stream?a.stream-b.stream:a.order-b.order);
 const writer=await context.filesystem.openWrite(path,{overwrite:settings.overwrite});
 const encoder=new TextEncoder(),max=context.budget.maxBufferBytes;
 const write=async(text:string)=>{const bytes=encoder.encode(text);for(let at=0;at<bytes.length;at+=max){context.signal.throwIfAborted();await writer.write(bytes.subarray(at,at+max));}};
 const md5=(data:Uint8Array)=>{const digest=createDigest('md5')!;digest.update(data,context.signal);return digestHex(digest);};
 try{
  let header='';
  if(format==='framemd5')header+='#format: frame checksums\n#version: 2\n#hash: MD5\n';
  streams.forEach((stream,i)=>{const extradata=stream.video?.extradata;if(!extradata)return;header+=format==='framecrc'?`#extradata ${i}: ${String(extradata.length).padStart(8)}, 0x${frameCrcChecksum(extradata).toString(16).padStart(8,'0')}\n`:`#extradata ${i}, ${String(extradata.length).padStart(31)}, ${md5(extradata)}\n`;});
  header+=streamHeader(streams.map(stream=>stream.video?{kind:'video',codec:'h264',width:stream.video.width,height:stream.video.height,sar:sarOf(stream),timeBase:TB}:{kind:'audio',codec:stream.audio!.codec,sampleRate:stream.audio!.sampleRate,layout:stream.audio!.channels===1?'mono':'stereo',timeBase:TB}),settings.bitexact);
  if(format==='framemd5')header+='#stream#, dts,        pts, duration,     size, hash\n';
  await write(header);
  for(const packet of queue){
   const columns=`${packet.stream}, ${String(packet.dts).padStart(10)}, ${String(packet.pts).padStart(10)}, ${String(packet.duration).padStart(8)}, ${String(packet.data.length).padStart(8)}, `;
   const side=packet.streamId===null?null:Uint8Array.of(packet.streamId);
   if(format==='framecrc')await write(columns+`0x${frameCrcChecksum(packet.data,context.signal).toString(16).padStart(8,'0')}${packet.flags===1?'':`, F=0x${packet.flags.toString(16).toUpperCase()}`}${side?`, S=1, ${MPEGTS_STREAM_ID}, ${String(1).padStart(8)}, 0x${frameCrcChecksum(side).toString(16).padStart(8,'0')}`:''}\n`);
   else await write(columns+md5(packet.data)+(side?`, S=1, ${String(1).padStart(8)}, ${md5(side)}`:'')+'\n');
  }
  context.signal.throwIfAborted();await writer.commit();return [path];
 }catch(error){await abortWriter(writer,error);throw error;}
}
async function abortWriter(writer:WriteHandle,error:unknown){try{await writer.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'MPEG-TS output and abort failed');}}
const sarOf=(stream:TsStreamInfo):Rational=>{const sar=stream.video?.sps.sar;return sar&&sar.num&&sar.den?{num:BigInt(sar.num),den:BigInt(sar.den)}:{num:0n,den:1n};};
type StreamHeader={kind:'video';codec:string;width:number;height:number;sar:Rational;timeBase:Rational}|{kind:'audio';codec:string;sampleRate:number;layout:string;timeBase:Rational};
/** ff_framehash_write_header */
function streamHeader(streams:readonly StreamHeader[],bitexact:boolean):string{
 let text=bitexact?'':`#software: ${ffmpegReferenceMuxerSoftware}\n`;
 streams.forEach((stream,i)=>{text+=`#tb ${i}: ${stream.timeBase.num}/${stream.timeBase.den}\n#media_type ${i}: ${stream.kind}\n#codec_id ${i}: ${stream.codec}\n`;text+=stream.kind==='audio'?`#sample_rate ${i}: ${stream.sampleRate}\n#channel_layout_name ${i}: ${stream.layout}\n`:`#dimensions ${i}: ${stream.width}x${stream.height}\n#sar ${i}: ${stream.sar.num}/${stream.sar.den}\n`;});
 return text;
}
/** av_guess_frame_rate for an H.264 stream (AV_CODEC_PROP_FIELDS). */
function guessFrameRate(video:NonNullable<TsStreamInfo['video']>):Rational{
 let fr=video.rFrameRate;const avg=video.avgFrameRate,q=(r:Rational)=>Number(r.num)/Number(r.den);
 if(avg.num>0n&&avg.den>0n&&fr.num>0n&&fr.den>0n&&q(avg)<70&&q(fr)>210)fr=avg;
 const codec=video.codecFrameRate;
 if(codec.num>0n&&codec.den>0n&&(fr.num===0n||q(codec)<q(fr)*0.7&&Math.abs(1.0-q(avg)/q(fr))>0.1))fr=codec;
 return fr;
}
async function decodeVideo(ts:MpegTsInput,stream:TsStreamInfo,configuration:H264BackendConfiguration,format:'framecrc'|'framemd5',path:string,context:BackendContext,settings:{overwrite:boolean;noOverwrite:boolean;bitexact:boolean}):Promise<readonly string[]>{
 const video=stream.video!,sps=video.sps;
 if(sps.bitDepth!==8||sps.chromaFormatIdc!==1)unsupported('Decoding H.264 other than 8-bit 4:2:0 is not supported');
 const rate=guessFrameRate(video);if(rate.num<=0n)unsupported('MPEG-TS H.264 frame rate is unknown');
 const encoderTimeBase:Rational={num:rate.den,den:rate.num};if(encoderTimeBase.den>2147483647n||encoderTimeBase.num>2147483647n)unsupported('Unsupported encoder time base');
 const resident=context.budget.maxResidentBytes-context.budget.maxBufferBytes;
 const decoderOptions={maxPacketBytes:configuration.maxPacketBytes,maxFrameBytes:configuration.maxFrameBytes,maxMemoryBytes:configuration.maxMemoryBytes,maxResidentBytes:resident,maxPendingPackets:context.budget.maxPendingPackets,maxNalUnits:configuration.maxNalUnits,maxDisplayBytes:configuration.maxDisplayBytes,initialReorderDelay:video.hasBFrames,signal:context.signal};
 try{validateH264DecoderOptions(decoderOptions);}catch(error){throw translateMpegTsError(error);}
 await assertOutputPolicy(context,path,settings.overwrite,settings.noOverwrite);
 const decoder=createH264Decoder(configuration.module,decoderOptions),fixer=createTimestampFixer([stream]),sync=createVideoEncoderSync<{data:Uint8Array;width:number;height:number;sar:Rational}>({mode:'vfr',timeBase:encoderTimeBase});
 const writer=await context.filesystem.openWrite(path,{overwrite:settings.overwrite}),encoder=new TextEncoder(),max=context.budget.maxBufferBytes;
 const write=async(text:string)=>{const bytes=encoder.encode(text);for(let at=0;at<bytes.length;at+=max){context.signal.throwIfAborted();await writer.write(bytes.subarray(at,at+max));}};
 const md5=(data:Uint8Array)=>{const digest=createDigest('md5')!;digest.update(data,context.signal);return digestHex(digest);};
 let headerWritten=false;let started=false;
 const header=async(width:number,height:number,sar:Rational)=>{if(headerWritten)return;headerWritten=true;await write((format==='framemd5'?'#format: frame checksums\n#version: 2\n#hash: MD5\n':'')+streamHeader([{kind:'video',codec:'rawvideo',width,height,sar,timeBase:encoderTimeBase}],settings.bitexact)+(format==='framemd5'?'#stream#, dts,        pts, duration,     size, hash\n':''));};
 const emit=async(frame:H264DecodedFrame)=>{
  if(frame.discard)return;const stamp=frame.bestEffortTimestamp;if(!stamp)unsupported('Decoded MPEG-TS H.264 frame without a timestamp');
  const planes=frame.frame.planes,bytes=new Uint8Array(planes.reduce((n,p)=>n+p.length,0));let at=0;for(const plane of planes){bytes.set(plane,at);at+=plane.length;}
  const sar=(frame.frame.metadata.sampleAspectRatio??{num:0n,den:1n}) as Rational;
  for(const run of sync.push({payload:{data:bytes,width:frame.frame.width,height:frame.frame.height,sar:sar.num&&sar.den?sar:{num:0n,den:1n}},pts:stamp!,duration:frame.duration??0n}))await writeRun(run);
 };
 const writeRun=async(run:{payload:{data:Uint8Array;width:number;height:number;sar:Rational};firstPts:bigint;count:bigint;duration:bigint})=>{
  await header(run.payload.width,run.payload.height,run.payload.sar);
  for(let k=0n;k<run.count;k++){const pts=String(run.firstPts+k).padStart(10),columns=`0, ${pts}, ${pts}, ${String(run.duration>0n?run.duration:1n).padStart(8)}, ${String(run.payload.data.length).padStart(8)}, `;await write(columns+(format==='framemd5'?md5(run.payload.data):`0x${frameCrcChecksum(run.payload.data,context.signal).toString(16).padStart(8,'0')}`)+'\n');}
 };
 try{
  for await(const packet of ts.packets(new Set([stream.index]))){
   context.signal.throwIfAborted();fixer.fix(packet);
   if(!started){if(!(packet.flags&1))unsupported('MPEG-TS H.264 streams that do not start with a key frame are not supported for decoding');started=true;}
   for(const frame of decoder.feed({streamIndex:0,data:packet.data,pts:packet.pts===NOPTS?null:packet.pts,dts:packet.dts===NOPTS?null:packet.dts,duration:packet.duration,timeBase:TB,flags:packet.flags&1}))await emit(frame);
  }
  for(;;){const frame=decoder.flush();if(!frame)break;await emit(frame);}
  for(const run of sync.finish())await writeRun(run);
  if(!headerWritten)await header(video.width,video.height,sarOf(stream));
  context.signal.throwIfAborted();await writer.commit();return [path];
 }catch(error){await abortWriter(writer,error);throw translateMpegTsError(error);}finally{decoder.close();}
}
async function decodeAudio(command:ParsedCommand,reader:ReadHandle,ts:MpegTsInput,stream:TsStreamInfo,codec:string,format:string|null,context:BackendContext,settings:{overwrite:boolean;noOverwrite:boolean;bitexact:boolean;scalar:boolean;probeScore:number}):Promise<readonly string[]>{
 const output=command.outputs[0]!,outputConfiguration=resolveFlacOutput(format,codec||null,output.url,'MPEG-TS MP3');
 const s16=getPcmFormat(outputConfiguration.codec).sampleFormat==='s16';
 // The shared transform refuses filters, rate/channel conversion and time selection for this label.
 const filtered:ParsedCommand={global:command.global,inputs:command.inputs.map(file=>({url:file.url,options:file.options.filter(option=>option.name!=='-f')})),outputs:[{url:output.url,options:output.options.filter((option:Option)=>!['-map','-vn','-sn','-dn','-an','-map_metadata'].includes(option.name))}]};
 const transform=compileFlacTransform(filtered,outputConfiguration,true,'MPEG-TS MP3')!;
 const resources=new ResourceContext(Object.freeze({...context.budget}),context.signal);
 void ts;
 return executeDecodedAudioTransform(reader,context,resources,{label:'MPEG-TS MP3',maxReadBytes:65536,maxFrameBytes:4194304,createSource:limits=>decodeTsMp3Frames(reader,stream,{scalar:settings.scalar,s16,probeScore:settings.probeScore,context},limits)},transform,outputConfiguration,{input:command.inputs[0]!.url,output:output.url},{frameLimit:null,overwrite:settings.overwrite,noOverwrite:settings.noOverwrite,bitexact:settings.bitexact});
}
/** mp3float frames of one MPEG-TS audio stream, in decode order; no skip/discard side data exists in TS. */
function decodeTsMp3Frames(reader:ReadHandle,stream:TsStreamInfo,configuration:{scalar:boolean;s16:boolean;probeScore:number;context:BackendContext},options:DecodedAudioSourceOptions):DecodedAudioSource{
 const {resources,signal}=options,audio=stream.audio!;let metadata:DecodedAudioMetadata|null=null,packets:AsyncGenerator<TsPacket>|undefined,decoder:Mp3Decoder|undefined,held:AudioFrameData|undefined,release:(()=>void)|undefined,at=0,position=0n,closed=false;
 const sampleFormat=configuration.s16?'s16' as const:'fltp' as const,width=configuration.s16?2:4;
 const drop=()=>{release?.();release=undefined;held=undefined;at=0;};
 const prepare=async():Promise<DecodedAudioMetadata>=>{
  if(metadata)return metadata;
  const input=await openInput(reader,configuration.context,configuration.probeScore),current=input.info.streams[stream.index];
  if(!current?.audio||current.audio.sampleRate!==audio.sampleRate||current.audio.channels!==audio.channels)throw new ExecutionError('invalid-data','MPEG-TS stream changed between decode passes');
  packets=input.packets(new Set([stream.index]));decoder=new Mp3Decoder({arithmetic:'float',scalar:configuration.scalar});
  metadata=Object.freeze({channels:audio.channels,sampleRate:audio.sampleRate,bitsPerSample:configuration.s16?16:32,totalSamples:0n,maxBlockSamples:audio.frameSize,channelMask:audio.channels===1?4n:3n,channelLayout:audio.channels===1?'mono':'stereo',sampleFormat,timeBase:Object.freeze({num:1n,den:BigInt(audio.sampleRate)}),sourceStartUs:0n});
  return metadata;
 };
 const little=new Uint8Array(Uint16Array.of(1).buffer)[0]===1,asBytes=(plane:Float32Array|Int16Array)=>{if(!little)unsupported('MP3 decoding requires a little-endian host');return new Uint8Array(plane.buffer,plane.byteOffset,plane.byteLength);};
 const decodeNext=async(meta:DecodedAudioMetadata):Promise<boolean>=>{
  for(;;){
   const next=await packets!.next();signal.throwIfAborted();if(next.done)return false;const packet=next.value;
   if(packet.data.length>resources.budget.maxBufferBytes)throw new ExecutionError('resource-budget','MP3 packet exceeds the buffer budget');
   let frame;try{frame=decoder!.decode(packet.data.slice());}catch(error){throw translateMpegTsError(error);}
   if(!frame)continue;
   if(frame.sampleRate!==meta.sampleRate||frame.channels!==meta.channels)unsupported('MPEG-TS MP3 stream parameters changed');
   const count=frame.samples;let planes:Uint8Array[];
   if(sampleFormat==='s16')planes=[asBytes(convertFloatPlanarToS16(frame.planes.map(plane=>plane as Float32Array),count,configuration.scalar?'scalar':'aarch64'))];
   else planes=frame.planes.map(plane=>asBytes(plane.slice(0,count)));
   release=resources.reserveExternalMemory(count*meta.channels*width);
   held={sampleRate:meta.sampleRate,channels:meta.channels,channelLayout:meta.channelLayout,sampleFormat,samples:count,planes,pts:{value:position,timeBase:meta.timeBase}};
   return true;
  }
 };
 const next=async():Promise<IteratorResult<AudioFrameData>>=>{
  if(closed)return {done:true,value:undefined};
  const meta=await prepare();if(held&&at===held.samples)drop();
  if(!held&&!await decodeNext(meta)){closed=true;return {done:true,value:undefined};}
  const frame=held!,packed=sampleFormat==='s16',count=Math.min(frame.samples-at,Math.floor(resources.budget.maxBufferBytes/(frame.channels*Math.max(width,options.maxBytesPerSample??1))));
  if(count<1)throw new ExecutionError('resource-budget','MP3 converted sample exceeds the buffer budget');
  const planes=packed?[frame.planes[0]!.subarray(at*2*frame.channels,(at+count)*2*frame.channels)]:frame.planes.map(plane=>plane.subarray(at*width,(at+count)*width));
  const out={...frame,samples:count,planes,pts:{value:position,timeBase:meta.timeBase}};at+=count;position+=BigInt(count);return {done:false,value:out};
 };
 const close=async()=>{closed=true;drop();await packets?.return(undefined);};
 return {[Symbol.asyncIterator](){return this;},get metadata(){return metadata;},prepare,next,close,async return(){await close();return {done:true,value:undefined};},async throw(reason?:unknown){await close();throw reason;}};
}
/**
 * pcm_bluray decoding of an HDMV stream (type 0x80) to the shared PCM outputs: every PES packet is one pcm_bluray frame
 * (pcm_bluray_decode_frame), the decoded s16/s32 frames follow each other from sample 0 as the MP3 route's do. The
 * stream parameters come from the first packet's header; a header change between packets is refused.
 */
async function decodePcmBlurayAudio(command:ParsedCommand,reader:ReadHandle,stream:TsStreamInfo,codec:string,format:string|null,context:BackendContext,settings:{overwrite:boolean;noOverwrite:boolean;bitexact:boolean;probeScore:number}):Promise<readonly string[]>{
 const label='MPEG-TS pcm_bluray',output=command.outputs[0]!;
 if(codec&&codec==='pcm_bluray')unsupported('Re-encoding decoded MPEG-TS pcm_bluray audio to pcm_bluray is not implemented');
 // Filters, conversions and output time selection over these frames are not verified against Native.
 for(const option of output.options)if(/^-(af|filter(:a(:0)?)?|ar(:a(:0)?)?|ac(:a(:0)?)?|ss|t|to|frames(:a(:0)?)?|aframes)$/.test(option.name))unsupported(`${option.name} with decoded MPEG-TS pcm_bluray audio is not implemented`);
 const outputConfiguration=resolveFlacOutput(format,codec||null,output.url,label,{frameMd5:true});
 const filtered:ParsedCommand={global:command.global,inputs:command.inputs.map(file=>({url:file.url,options:file.options.filter(option=>option.name!=='-f')})),outputs:[{url:output.url,options:output.options.filter((option:Option)=>!['-map','-vn','-sn','-dn','-an','-map_metadata'].includes(option.name))}]};
 const transform=compileFlacTransform(filtered,outputConfiguration,true,label)!;
 const resources=new ResourceContext(Object.freeze({...context.budget}),context.signal);
 return executeDecodedAudioTransform(reader,context,resources,{label,maxReadBytes:65536,maxFrameBytes:4194304,createSource:limits=>decodeTsPcmBlurayFrames(reader,stream,{probeScore:settings.probeScore,context},limits)},transform,outputConfiguration,{input:command.inputs[0]!.url,output:output.url},{frameLimit:null,overwrite:settings.overwrite,noOverwrite:settings.noOverwrite,bitexact:settings.bitexact});
}
const BLURAY_LAYOUT_NAMES:Readonly<Record<number,string>>={0x4:'mono',0x3:'stereo',0x7:'3.0',0x103:'3.0(back)',0x107:'4.0',0x603:'quad(side)',0x607:'5.0(side)',0x60f:'5.1(side)',0x637:'7.0',0x63f:'7.1'};
function decodeTsPcmBlurayFrames(reader:ReadHandle,stream:TsStreamInfo,configuration:{probeScore:number;context:BackendContext},options:DecodedAudioSourceOptions):DecodedAudioSource{
 const {resources,signal}=options;let metadata:DecodedAudioMetadata|null=null,packets:AsyncGenerator<TsPacket>|undefined,first:TsPacket|undefined,release:(()=>void)|undefined,position=0n,closed=false,header:string|null=null;
 const drop=()=>{release?.();release=undefined;};
 const prepare=async():Promise<DecodedAudioMetadata>=>{
  if(metadata)return metadata;
  const input=await openInput(reader,configuration.context,configuration.probeScore);
  packets=input.packets(new Set([stream.index]));
  const next=await packets.next();
  if(next.done)unsupported('MPEG-TS pcm_bluray stream without packets is not implemented');
  first=next.value;
  let parsed;try{parsed=decodePcmBlurayFrame(next.value.data);}catch(error){throw translateMpegTsError(error);}
  const p=parsed.parameters,name=BLURAY_LAYOUT_NAMES[p.layoutMask];
  if(!name)unsupported(`pcm_bluray channel layout 0x${p.layoutMask.toString(16)} is not implemented`);
  header=`${p.bitsPerCodedSample}/${p.sampleRate}/${p.layoutMask}`;
  metadata=Object.freeze({channels:p.channels,sampleRate:p.sampleRate,bitsPerSample:p.sampleFormat==='s16'?16:32,totalSamples:0n,maxBlockSamples:parsed.nbSamples,channelMask:BigInt(p.layoutMask),channelLayout:name!,sampleFormat:p.sampleFormat,timeBase:Object.freeze({num:1n,den:BigInt(p.sampleRate)}),sourceStartUs:0n});
  return metadata;
 };
 const next=async():Promise<IteratorResult<AudioFrameData>>=>{
  if(closed)return {done:true,value:undefined};
  const meta=await prepare();drop();
  let packet=first;first=undefined;
  if(!packet){const item=await packets!.next();signal.throwIfAborted();if(item.done){closed=true;return {done:true,value:undefined};}packet=item.value;}
  if(packet.data.length>resources.budget.maxBufferBytes)throw new ExecutionError('resource-budget','pcm_bluray packet exceeds the buffer budget');
  let frame;try{frame=decodePcmBlurayFrame(packet.data);}catch(error){throw translateMpegTsError(error);}
  const p=frame.parameters;
  if(`${p.bitsPerCodedSample}/${p.sampleRate}/${p.layoutMask}`!==header)unsupported('pcm_bluray stream parameters changed between packets');
  // A trailing partial sample frame would be decoded again as a new packet by decode.c; it is refused.
  if(frame.consumed!==packet.data.length)unsupported('pcm_bluray packets with trailing bytes are not implemented');
  const width=p.sampleFormat==='s16'?2:4,bytes=new Uint8Array(frame.samples.buffer,frame.samples.byteOffset,frame.samples.byteLength);
  if(bytes.length>resources.budget.maxBufferBytes)throw new ExecutionError('resource-budget','pcm_bluray frame exceeds the buffer budget');
  release=resources.reserveExternalMemory(frame.nbSamples*meta.channels*width);
  const out:AudioFrameData={sampleRate:meta.sampleRate,channels:meta.channels,channelLayout:meta.channelLayout,sampleFormat:p.sampleFormat,samples:frame.nbSamples,planes:[bytes],pts:{value:position,timeBase:meta.timeBase}};
  position+=BigInt(frame.nbSamples);
  return {done:false,value:out};
 };
 const close=async()=>{closed=true;drop();await packets?.return(undefined);};
 return {[Symbol.asyncIterator](){return this;},get metadata(){return metadata;},prepare,next,close,async return(){await close();return {done:true,value:undefined};},async throw(reason?:unknown){await close();throw reason;}};
}
