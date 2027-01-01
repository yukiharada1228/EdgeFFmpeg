// SPDX-License-Identifier: LGPL-2.1-or-later
// IVF input and output and VP8 decoding on the ffmpeg CLI, adapted from FFmpeg 9.0.2 at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavformat/ivfdec.c and ivfenc.c (through ../../containers/src/ivf.ts), the
// V_VP8/V_VP9 tracks of the matroska demuxer, libavcodec/vp8.c (../../avcodec/src/vp8/decoder.ts) and the CLI pieces
// the decoded frames go through: avformat_find_stream_info's r_frame_rate (the time base for the reliable IVF time bases
// tb_unreliable accepts, ff_rfps_calculate for Matroska), av_guess_frame_rate, the demuxer ts_offset,
// fftools/ffmpeg_dec.c video_duration_estimate and sar_override, ffmpeg_filter.c video_sync_process (cfr for rawvideo,
// vfr for framecrc/framemd5) and the rawvideo/framecrc/framemd5 muxers. Stream copy into the ivf muxer follows
// ffmpeg_demux.c ts_offset, of_streamcopy (leading non-key packets dropped, the parsers' key flags) and the vp9_superframe
// passthrough. Anything whose output these do not reproduce is refused before the output is opened.
// See ../NOTICE-VP8-IVF.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {AV_ROUND_NEAR_INF,rescaleQRounding} from '@edge-ffmpeg/avutil';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {Vp8DecodeError,Vp8Decoder,vp8FrameHeaderInfo} from '@edge-ffmpeg/avcodec';
import {IvfContainerError,frameHashListing,ivfProbeScore,muxIvf,openIvfFile,resolveHashAlgorithm} from '@edge-ffmpeg/containers';
import type {IvfFile,IvfMuxHeader} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {matroskaDemuxedPackets,openMatroskaInput,probeMatroskaInput,readMatroskaFrame} from './matroska-input.js';
import type {MatroskaInput,MatroskaStreamPlan} from './matroska-input.js';
import {matroskaCopyClock} from './matroska-input-timing.js';
import {assertVp9SuperframePassthrough,vp9ParserFrame} from './matroska-webm-stream.js';
import {createH264RateProbe} from './h264-rate-probe.js';
import {rawVideoOutputClock} from './video-output/output-clock.js';
import {createVideoEncoderSync} from './video-output/sync.js';
import {videoPacketDuration} from './video-output/packet-duration.js';
import {muxTimedRawVideo} from './multi-video-mux.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const declaredFormat=(options:readonly Option[])=>options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
const videoCodecOption=(name:string)=>name==='-vcodec'||/^-(c|codec)(?::v(?::0)?|:0)?$/.test(name);
const anyCodecOption=(name:string)=>name==='-vcodec'||name==='-acodec'||/^-(c|codec)(?::[vas](?::\d+)?|:\d+)?$/.test(name);
const bitexactOption=(option:Option)=>option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'');
const threadOption=(name:string)=>/^-threads(?::[v0](?::0)?)?$/.test(name)||/^-thread_type(?::[v0](?::0)?)?$/.test(name);
const frameLimitOption=(name:string)=>['-frames','-frames:v','-frames:v:0','-frames:0','-vframes'].includes(name);
const DECODE_FORMATS=['rawvideo','framecrc','framemd5'];
const US:Rational={num:1n,den:1000000n};
const VIDEO_MAPS=['0:v','0:v:0','0:v?','0:v:0?'];

/** The ivf muxer for this output: -f ivf, or an undeclared .ivf name (the muxer's only extension). */
export function ivfOutputRequested(command:ParsedCommand):boolean{
  if(command.outputs.length!==1)return false;
  const output=command.outputs[0]!,format=declaredFormat(output.options);
  return format==='ivf'||format===undefined&&/\.ivf$/i.test(output.url);
}
/** A decoded-video output (rawvideo/framecrc/framemd5 with the default or rawvideo encoder). */
function vp8DecodeOutput(command:ParsedCommand):boolean{
  if(command.outputs.length!==1)return false;
  const output=command.outputs[0]!,format=declaredFormat(output.options)??(/\.yuv$/i.test(output.url)?'rawvideo':undefined);
  const codec=output.options.filter(option=>videoCodecOption(option.name)).at(-1)?.value??null;
  return format!==undefined&&DECODE_FORMATS.includes(format)&&(codec===null||codec==='rawvideo');
}

/** A decoded or copied packet: presentation timestamp and duration in the stream time base, payload read lazily. */
interface Vp8Packet {readonly pts:bigint;readonly duration:bigint;readonly read:()=>Promise<Uint8Array>}
interface Vp8Stream {
  readonly label:string;readonly codec:string;readonly timeBase:Rational;readonly packets:readonly Vp8Packet[];
  /** The demuxer ts_offset source: the format start time in microseconds (null without timestamps). */
  readonly startUs:bigint|null;
  /** av_guess_frame_rate of the stream (computed lazily: only decoding needs it). */
  readonly frameRate:()=>Rational;
  /** The sample aspect ratio ffmpeg_dec.c's sar_override puts on every frame (0/1 for none). */
  readonly sampleAspectRatio:Rational;
  readonly width:number;readonly height:number;
  /** The input stream index of this track and the kinds of the input's other streams (for -map). */
  readonly index:number;readonly otherKinds:readonly string[];
}

/** The reference profile: 'aarch64' (darwin-arm64, the NEON IDCT/WHT lane arithmetic) or a build without SIMD ('x86_64' is the --disable-x86asm linux-x64 pin). */
export interface Vp8IvfOptions {readonly pixelArithmetic?:string}

/**
 * IVF inputs (-f ivf, or an undeclared input whose head the ivf probe claims), WebM/Matroska VP8 tracks decoded to
 * rawvideo/framecrc/framemd5, and stream copy into the ivf muxer. Returns null when the command is not one of these.
 */
export async function routeVp8Ivf(command:ParsedCommand,context:BackendContext,options:Vp8IvfOptions={}):Promise<readonly string[]|null>{
  const arithmetic:'neon'|'c'=(options.pixelArithmetic??'aarch64')==='aarch64'?'neon':'c';
  if(command.inputs.length!==1||command.outputs.length!==1)return null;
  const input=command.inputs[0]!,format=declaredFormat(input.options),wantsIvfOut=ivfOutputRequested(command);
  if(format!==undefined&&format!=='ivf'&&format!=='matroska'&&format!=='webm'&&format!=='matroska,webm'){
    if(wantsIvfOut)unsupported(`IVF output from -f ${format} input is not implemented (stream copy of VP8/VP9 from IVF or Matroska/WebM input is)`);
    return null;
  }
  if(!input.url.startsWith('/')||input.url==='/'){
    if(format==='ivf'||wantsIvfOut)unsupported('IVF input and output require absolute virtual file paths');
    return null;
  }
  const decode=vp8DecodeOutput(command);
  // Matroska is only claimed for the VP8 outputs; an undeclared .ivf input is probed for IVF whatever the output.
  if(format!=='ivf'&&!wantsIvfOut&&!decode&&!(format===undefined&&/\.ivf$/i.test(input.url)))return null;
  context.signal.throwIfAborted();
  let opened:ReadHandle|null=null;
  try{opened=await context.filesystem.openRead(input.url);}catch(error){if(format==='ivf'||wantsIvfOut)throw error;return null;}
  const probeRead=opened.probeRead?.bind(opened),source:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
  const maxRead=Math.min(65536,context.budget.maxBufferBytes);
  const head=source.size>=32n?await source.readAt(0n,32,context.signal):new Uint8Array(0);
  const isIvf=format==='ivf'||format===undefined&&head.length===32&&ivfProbeScore(head)>0;
  if(isIvf){
    if(format==='ivf'&&!ivfProbeScore(head))unsupported('-f ivf input without the DKIF signature (version 0, 32-byte header) is not implemented');
    return executeIvfInput(command,context,source,arithmetic);
  }
  if(!wantsIvfOut&&!decode)return null;
  const matroska=format!==undefined||await probeMatroskaInput(source,context.signal,maxRead)===100;
  if(!matroska){
    if(wantsIvfOut)unsupported('IVF output requires stream copy (-c copy) of VP8 or VP9 from IVF or Matroska/WebM input; the VP8 encoder is not implemented');
    return null;
  }
  return executeMatroskaVp8(command,context,source,{decode,ivf:wantsIvfOut},arithmetic);
}

async function executeIvfInput(command:ParsedCommand,context:BackendContext,source:ReadHandle,arithmetic:'neon'|'c'):Promise<readonly string[]>{
  let file:IvfFile;
  try{file=await openIvfFile(source,{maxReadBytes:context.budget.maxBufferBytes,maxFrames:Math.max(1,Math.floor(context.budget.maxResidentBytes/64)),signal:context.signal});}
  catch(error){if(error instanceof IvfContainerError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}
  const header=file.header,codec=header.codec;
  if(codec===null)unsupported(`IVF codec tag ${JSON.stringify(header.tag)} is not implemented (VP8 decoding and VP8/VP9 stream copy are)`);
  if(!file.frames.length)unsupported('IVF input without frames is not implemented');
  const tb={num:header.timeBase.num,den:header.timeBase.den};
  for(let i=1;i<file.frames.length;i++)if(file.frames[i]!.pts<file.frames[i-1]!.pts)unsupported('IVF input whose frame timestamps decrease is not implemented');
  // st->start_time is the first packet's pts; the format start time rounds it to microseconds.
  const startUs=rescaleQRounding(file.frames[0]!.pts,tb,US,AV_ROUND_NEAR_INF);
  // compute_frame_duration: r_frame_rate (the time base for reliable time bases) or the time base, one tick either way.
  const reliable=tb.den<101n*tb.num&&tb.den>=5n*tb.num;
  const packets:Vp8Packet[]=file.frames.map(frame=>({pts:frame.pts,duration:reliable||tb.num*1000n>tb.den?1n:0n,read:()=>readRange(source,frame.offset,frame.size,context)}));
  const stream:Vp8Stream={label:'IVF',codec:codec!,timeBase:tb,packets,startUs,sampleAspectRatio:{num:0n,den:1n},width:header.width,height:header.height,index:0,otherKinds:[],frameRate:()=>{
    // tb_unreliable (demux.c): VP8 has no codec frame rate, so the stream time base decides; reliable ones give r_frame_rate.
    if(!reliable)unsupported('IVF time bases outside 1/100..1/5 s are not implemented for decoding (find_stream_info estimates the frame rate and packet durations)');
    return {num:tb.den,den:tb.num};
  }};
  const copyHeader:IvfMuxHeader|null=codec==='vp8'||codec==='vp9'||codec==='av1'?{codec,width:header.width,height:header.height,timeBase:tb}:null;
  return dispatch(command,context,stream,copyHeader,arithmetic);
}

async function executeMatroskaVp8(command:ParsedCommand,context:BackendContext,source:ReadHandle,want:{readonly decode:boolean;readonly ivf:boolean},arithmetic:'neon'|'c'):Promise<readonly string[]|null>{
  let input:MatroskaInput;
  try{input=await openMatroskaInput(source,context,{webmCopy:true});}
  catch(error){if(want.ivf)throw error;return null;}
  const output=command.outputs[0]!,audioDisabled=output.options.some(option=>option.name==='-an');
  const video=input.streams.filter(stream=>stream.kind==='video');
  const vp8=video.filter(stream=>stream.codec==='vp8');
  if(want.ivf){
    if(video.length!==1)unsupported('IVF output from Matroska input with other than one video track is not implemented');
    const track=video[0]!;
    if(track.codec==='av1')unsupported('AV1 IVF output is not implemented (ivf_init inserts av1_metadata, which rewrites every temporal unit)');
    if(track.codec!=='vp8'&&track.codec!=='vp9')unsupported(`IVF output of Matroska ${track.codec} is not implemented (Currently only VP8, VP9 and AV1 are supported!)`);
    return executeMatroskaIvfCopy(command,context,input,track);
  }
  if(!want.decode||!vp8.length)return null;
  if(vp8.length>1||video.length>1)unsupported('Decoding Matroska input with several video tracks is not implemented');
  const track=vp8[0]!;
  const format=declaredFormat(output.options)??'rawvideo';
  const others=input.streams.filter(stream=>stream!==track&&!(stream.kind==='audio'&&(audioDisabled||format==='rawvideo')));
  if(others.length)unsupported('Decoding Matroska VP8 whose track is accompanied by other streams is not implemented for this output (use -an for audio)');
  const {packets:all,startUs}=await matroskaDemuxedPackets(input,context);
  const own=all.filter(packet=>packet.stream===track.index);
  if(!own.length)unsupported('The Matroska VP8 track has no frames');
  const packets:Vp8Packet[]=own.map(packet=>{
    if(packet.pts===null)unsupported('Matroska VP8 blocks without timestamps are not implemented');
    return {pts:packet.pts!,duration:packet.duration,read:()=>readMatroskaFrame(source,packet.frame,track.track.stripPrefix,context.budget.maxBufferBytes,context.signal)};
  });
  for(let i=1;i<packets.length;i++)if(packets[i]!.pts<packets[i-1]!.pts)unsupported('Matroska VP8 tracks whose timestamps decrease are not implemented');
  const stream:Vp8Stream={label:'Matroska VP8',codec:'vp8',timeBase:track.timeBase,packets,startUs,sampleAspectRatio:track.sampleAspectRatio,width:track.width,height:track.height,index:track.index,otherKinds:input.streams.filter(entry=>entry!==track).map(entry=>entry.kind),frameRate:()=>matroskaFrameRate(track,own.map(packet=>({dts:packet.dts??packet.pts,duration:packet.duration})))};
  return dispatch(command,context,stream,null,arithmetic);
}

/** av_guess_frame_rate for a Matroska VP8 track: ff_rfps_calculate over the analysed packets (the 1/1000-style time base is unreliable), avg_frame_rate from DefaultDuration. */
function matroskaFrameRate(track:MatroskaStreamPlan,packets:readonly {readonly dts:bigint|null;readonly duration:bigint}[]):Rational{
  const tb=track.timeBase;
  // A TimecodeScale whose time base tb_unreliable accepts gives r_frame_rate = 1/time base (no standard-rate search).
  if(tb.den<101n*tb.num&&tb.den>=5n*tb.num)return {num:tb.den,den:tb.num};
  const probe=createH264RateProbe(track.timeBase);
  for(const packet of packets)probe.feed(packet.dts,packet.duration);
  const rate=probe.finish(track.avgFrameRate??{num:0n,den:1n},{num:0n,den:1n},null);
  if(rate.num<=0n||rate.den<=0n)unsupported('Matroska VP8 track without a usable frame rate is not implemented');
  return rate;
}

async function readRange(source:ReadHandle,offset:number,size:number,context:BackendContext):Promise<Uint8Array>{
  const out=new Uint8Array(size);let filled=0;
  while(filled<size){
    context.signal.throwIfAborted();
    const chunk=await source.readAt(BigInt(offset+filled),Math.min(context.budget.maxBufferBytes,size-filled),context.signal);
    if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>size-filled)throw new ExecutionError('invalid-data','Unexpected IVF read length');
    out.set(chunk,filled);filled+=chunk.length;
  }
  return out;
}

interface CommonOptions {readonly overwrite:boolean;readonly noOverwrite:boolean}
function globalOptions(command:ParsedCommand,label:string):CommonOptions{
  let overwrite=false,noOverwrite=false;
  for(const option of command.global){
    if(option.name==='-y')overwrite=true;
    else if(option.name==='-n')noOverwrite=true;
    else if(option.name==='-hide_banner'||option.name==='-filter_threads')continue;
    else if(option.name==='-filter_complex'||option.name==='-lavfi'||option.name==='-filter_complex_script')unsupported(`${label} input with -filter_complex graphs is not implemented`);
    else unsupported(`Unsupported global option for ${label} input: ${option.name}`);
  }
  return {overwrite,noOverwrite};
}
function inputOptions(command:ParsedCommand,stream:Vp8Stream,decoding:boolean):void{
  for(const option of command.inputs[0]!.options){
    if(option.name==='-f'||threadOption(option.name))continue;
    if(videoCodecOption(option.name)){
      if(decoding&&option.value===stream.codec)continue;
      if(!decoding&&option.value===stream.codec)continue;
      unsupported(`The ${option.value} decoder is not implemented for ${stream.label} input (the native ${stream.codec} decoder is)`);
    }
    if(['-ss','-t','-to','-sseof','-itsoffset'].includes(option.name))unsupported(`${option.name} on ${stream.label} input is not implemented`);
    unsupported(`Unsupported ${stream.label} input option: ${option.name}`);
  }
}
/**
 * The -map options this route reproduces: at most one, selecting exactly the video track (the input's only video
 * stream). Each -map adds its own output streams in Native, so a repeated map is refused; '0:N' is accepted only when N
 * is the track's stream index, and '0' only when every other stream is disabled by -an/-sn/-dn.
 */
function checkMaps(options:readonly Option[],stream:Vp8Stream,target:string):void{
  const maps=options.filter(option=>option.name==='-map');
  if(!maps.length)return;
  if(maps.length>1)unsupported(`Several -map options for ${target} are not implemented (Native maps each one to its own output stream)`);
  const value=maps[0]!.value??'';
  if(VIDEO_MAPS.includes(value)||value===`0:${stream.index}`||value===`0:${stream.index}?`)return;
  if(value==='0'){
    const disabled:Record<string,string>={audio:'-an',subtitle:'-sn',data:'-dn'};
    const kept=stream.otherKinds.filter(kind=>!options.some(option=>option.name===disabled[kind]));
    if(!kept.length)return;
    unsupported(`-map 0 for ${target} also maps the input's ${kept.join(', ')} stream(s), which is not implemented`);
  }
  if(/^0:\d+\??$/.test(value))unsupported(`Stream mapping ${value} for ${target} does not select the ${stream.codec.toUpperCase()} track (input stream 0:${stream.index}); other streams are not implemented`);
  unsupported(`Unsupported stream mapping for ${target}: ${value}`);
}
function checkPaths(command:ParsedCommand,label:string):void{
  const input=command.inputs[0]!,output=command.outputs[0]!;
  if(!output.url.startsWith('/')||output.url==='/'||output.url.replace(/\/{2,}/g,'/')===input.url.replace(/\/{2,}/g,'/'))unsupported(`${label} input requires distinct absolute virtual input and output paths`);
}

async function dispatch(command:ParsedCommand,context:BackendContext,stream:Vp8Stream,copyHeader:IvfMuxHeader|null,arithmetic:'neon'|'c'):Promise<readonly string[]>{
  checkPaths(command,stream.label);
  const output=command.outputs[0]!;
  const codecs=output.options.filter(option=>anyCodecOption(option.name));
  if(ivfOutputRequested(command)){
    if(!copyHeader)unsupported(`IVF output of ${stream.label} input is not implemented`);
    if(!codecs.length||codecs.some(option=>option.value!=='copy'))unsupported('IVF output requires stream copy (-c copy); the VP8/VP9/AV1 encoders are not implemented');
    if(copyHeader!.codec==='av1')unsupported('AV1 IVF output is not implemented (ivf_init inserts av1_metadata, which rewrites every temporal unit)');
    return executeIvfCopy(command,context,stream,copyHeader!);
  }
  if(codecs.some(option=>option.value==='copy'))unsupported(`Stream copy of ${stream.label} input is implemented into the ivf muxer only`);
  if(stream.codec==='vp7')unsupported('VP7 decoding is not implemented (the VP8 decoder is)');
  if(stream.codec!=='vp8')unsupported(`${stream.codec.toUpperCase()} decoding is not implemented (the VP8 decoder is)`);
  return executeVp8Decode(command,context,stream,arithmetic);
}

// ---- stream copy into the ivf muxer ----

interface IvfCopyPlan extends CommonOptions {readonly limit:bigint|null}
function planIvfCopy(command:ParsedCommand,stream:Vp8Stream):IvfCopyPlan{
  const common=globalOptions(command,stream.label);
  inputOptions(command,stream,false);
  let limit:bigint|null=null;
  for(const option of command.outputs[0]!.options){
    if(anyCodecOption(option.name)||option.name==='-f'||threadOption(option.name)||bitexactOption(option))continue;
    if(option.name==='-map')continue;
    if(['-an','-sn','-dn'].includes(option.name))continue;
    if(frameLimitOption(option.name)){try{limit=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}continue;}
    if(option.name==='-vn')throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
    if(['-ss','-t','-to'].includes(option.name))unsupported(`${option.name} on IVF output is not implemented`);
    unsupported(`Unsupported IVF output option: ${option.name}`);
  }
  checkMaps(command.outputs[0]!.options,stream,'IVF output');
  return {...common,limit};
}
async function executeIvfCopy(command:ParsedCommand,context:BackendContext,stream:Vp8Stream,header:IvfMuxHeader):Promise<readonly string[]>{
  const plan=planIvfCopy(command,stream),output=command.outputs[0]!;
  const offset=stream.startUs===null?0n:rescaleQRounding(-stream.startUs,US,stream.timeBase,AV_ROUND_NEAR_INF);
  // of_streamcopy drops packets before the first key frame (the parsers set the key flags); ivf_write_packet writes pts.
  const kept:{readonly pts:bigint;readonly read:()=>Promise<Uint8Array>}[]=[];let started=false;
  for(const packet of stream.packets){
    if(plan.limit!==null&&BigInt(kept.length)>=plan.limit)break;
    const data=await packet.read();
    const key=header.codec==='vp8'?isVp8Key(data):vp9ParserFrame(data.subarray(0,16)).key;
    if(header.codec==='vp9')assertVp9SuperframePassthrough(data);
    if(!started&&!key)continue;
    started=true;
    kept.push({pts:packet.pts+offset,read:packet.read});
  }
  // mux_fixup_ts would raise a non-increasing dts (the ivf muxer is strict) and its pts with it.
  for(let i=1;i<kept.length;i++)if(kept[i]!.pts<=kept[i-1]!.pts)unsupported('IVF output of packets whose timestamps do not strictly increase is not implemented (mux_fixup_ts rewrites them)');
  await assertOutputPolicy(context,output.url,plan.overwrite,plan.noOverwrite);
  context.signal.throwIfAborted();
  const destination=await context.filesystem.openWrite(output.url,{overwrite:plan.overwrite});
  await muxIvf(destination,header,{count:kept.length,async *items(){for(const packet of kept)yield {data:await packet.read(),pts:packet.pts};}},{maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});
  return [output.url];
}
/** vp8_parser key_frame (frames shorter than three bytes or with a profile above 3 keep the demuxer's flag: none for IVF). */
function isVp8Key(data:Uint8Array):boolean{
  const info=vp8FrameHeaderInfo(data);
  if(!info||info.profile>3)unsupported('VP8 frames the parser leaves unparsed (shorter than three bytes or with an invalid profile) are not implemented');
  return info!.keyFrame;
}

async function executeMatroskaIvfCopy(command:ParsedCommand,context:BackendContext,input:MatroskaInput,track:MatroskaStreamPlan):Promise<readonly string[]>{
  const stream:Vp8Stream={label:'Matroska',codec:track.codec,timeBase:track.timeBase,packets:[],startUs:null,sampleAspectRatio:track.sampleAspectRatio,width:track.width,height:track.height,index:track.index,otherKinds:input.streams.filter(entry=>entry!==track).map(entry=>entry.kind),frameRate:()=>unsupported('unreachable')};
  checkPaths(command,'Matroska');
  const output=command.outputs[0]!,codecs=output.options.filter(option=>anyCodecOption(option.name));
  if(!codecs.length||codecs.some(option=>option.value!=='copy'))unsupported('IVF output requires stream copy (-c copy); the VP8/VP9/AV1 encoders are not implemented');
  const plan=planIvfCopy(command,stream);
  const {packets,startUs}=await matroskaDemuxedPackets(input,context);
  // ffmpeg_demux ts_offset, ist_dts_update, of_streamcopy's key frame start and frame limit.
  const copied=matroskaCopyClock(packets,input.streams,new Set([track.index]),{startUs,videoDelay:input.streams.map(entry=>entry.videoDelay),limits:input.streams.map(entry=>entry.index===track.index?plan.limit:null)});
  for(let i=1;i<copied.length;i++)if(copied[i]!.dts<=copied[i-1]!.dts)unsupported('IVF output of packets whose timestamps do not strictly increase is not implemented (mux_fixup_ts rewrites them)');
  const read=(frame:typeof copied[number]['frame'])=>readMatroskaFrame(input.source,frame,track.track.stripPrefix,context.budget.maxBufferBytes,context.signal);
  if(track.codec==='vp9')for(const packet of copied)assertVp9SuperframePassthrough(await read(packet.frame));
  await assertOutputPolicy(context,output.url,plan.overwrite,plan.noOverwrite);
  context.signal.throwIfAborted();
  const destination=await context.filesystem.openWrite(output.url,{overwrite:plan.overwrite});
  const header:IvfMuxHeader={codec:track.codec as 'vp8'|'vp9',width:track.width,height:track.height,timeBase:track.timeBase};
  await muxIvf(destination,header,{count:copied.length,async *items(){for(const packet of copied)yield {data:await read(packet.frame),pts:packet.pts};}},{maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});
  return [output.url];
}

// ---- decoding ----

interface DecodePlan extends CommonOptions {readonly format:'rawvideo'|'framecrc'|'framemd5';readonly bitexact:boolean;readonly limit:bigint|null}
function planDecode(command:ParsedCommand,stream:Vp8Stream):DecodePlan{
  const common=globalOptions(command,stream.label);
  inputOptions(command,stream,true);
  const output=command.outputs[0]!;
  let bitexact=false,limit:bigint|null=null;
  for(const option of output.options){
    const base=option.name.split(':')[0]!;
    if(option.name==='-f'||threadOption(option.name))continue;
    if(videoCodecOption(option.name)){if(option.value!=='rawvideo')unsupported(`Decoded ${stream.label} input is implemented for the rawvideo encoder only, not ${option.value}`);continue;}
    if(bitexactOption(option)){bitexact=true;continue;}
    if(option.name==='-map')continue;
    if(['-an','-sn','-dn'].includes(option.name))continue;
    if(frameLimitOption(option.name)){try{limit=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}continue;}
    if(base==='-pix_fmt'){if(option.value?.replace(/^\+/,'')!=='yuv420p')unsupported(`Converting decoded VP8 to ${option.value} is not implemented (the decoder's yuv420p is)`);continue;}
    if(['-vf','-filter','-s','-r','-fps_mode','-vsync','-aspect','-enc_time_base'].includes(base))unsupported(`${option.name} on decoded ${stream.label} input is not implemented`);
    if(['-ss','-t','-to'].includes(base))unsupported(`${option.name} on decoded ${stream.label} input is not implemented`);
    if(option.name==='-vn')throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
    unsupported(`Unsupported output option for decoded ${stream.label} input: ${option.name}`);
  }
  checkMaps(output.options,stream,`decoded ${stream.label} input`);
  const format=declaredFormat(output.options)??(/\.yuv$/i.test(output.url)?'rawvideo':null);
  if(format===null||!DECODE_FORMATS.includes(format))unsupported(`Decoded ${stream.label} input is implemented for ${DECODE_FORMATS.join(', ')} outputs only`);
  return {...common,format:format as DecodePlan['format'],bitexact,limit};
}

interface DecodedInfo {readonly pts:bigint;readonly duration:bigint}
function translate(error:unknown):unknown{
  if(error instanceof Vp8DecodeError)return new ExecutionError('unsupported-command',error.kind==='partial'
    ?`Damaged VP8 data (${error.message}): Native outputs the frame with its remaining macroblock rows undecoded, which is not implemented`
    :`Damaged or unsupported VP8 data (${error.message}): Native drops the packet with a decoding error, which is not implemented`);
  return error;
}

async function executeVp8Decode(command:ParsedCommand,context:BackendContext,stream:Vp8Stream,arithmetic:'neon'|'c'):Promise<readonly string[]>{
  const plan=planDecode(command,stream),output=command.outputs[0]!;
  const maxPixels=Math.max(1,Math.floor(context.budget.maxBufferBytes*2/3));
  // Pass 1: every packet is decoded once before any output exists, fixing the frame count, size and timestamps.
  const decoder=new Vp8Decoder({maxPixels,width:stream.width,height:stream.height,arithmetic});
  const frames:DecodedInfo[]=[];let width=0,height=0;
  for(const packet of stream.packets){
    context.signal.throwIfAborted();
    let result;
    try{result=decoder.decode(await packet.read());}catch(error){throw translate(error);}
    // vp8_decode_update_thread_context does not copy fullrange: with Native's default frame threads only the thread that
    // decoded the key frame tags its frames AVCOL_RANGE_JPEG, and the filter graph converts the others.
    if(result.features.fullRange)unsupported('VP8 streams whose key frame sets the clamping_type (full range) bit are not implemented: Native\'s color range then depends on the decoding thread of each frame');
    if(!result.frame)continue;
    if(!frames.length){width=result.frame.width;height=result.frame.height;}
    else if(result.frame.width!==width||result.frame.height!==height)unsupported('VP8 streams that change size are not implemented (the CLI would rescale later frames)');
    frames.push({pts:packet.pts,duration:packet.duration});
  }
  if(!frames.length)unsupported(`${stream.label} input contains no shown VP8 frame`);
  const rate=stream.frameRate(),tb=stream.timeBase;
  const frameBytes=width*height+2*((width+1)>>1)*((height+1)>>1);
  if(frameBytes>context.budget.maxBufferBytes)throw new ExecutionError('resource-budget','VP8 picture exceeds the configured buffer budget');
  // ffmpeg_demux.c: pts += ts_offset (the negated format start time in the stream time base).
  const offset=stream.startUs===null?0n:rescaleQRounding(-stream.startUs,US,tb,AV_ROUND_NEAR_INF);
  // The frames keep the packet pts and duration (ffmpeg_dec.c's video_duration_estimate only extrapolates missing pts).
  const timed=frames.map(frame=>({pts:frame.pts+offset,duration:frame.duration}));
  const mode=plan.format==='rawvideo'?'cfr':'vfr';
  const clock=rawVideoOutputClock({mode,sinkFrameRate:rate,filterTimeBase:tb});
  const sync=createVideoEncoderSync<number>({mode,timeBase:clock.timeBase});
  const runs=[];
  for(let i=0;i<timed.length;i++)runs.push(...sync.push({payload:i,pts:{value:timed[i]!.pts,timeBase:tb},duration:timed[i]!.duration}));
  runs.push(...sync.finish());
  // The output packets: -frames:v stops the encoder after that many.
  const outputs:{readonly index:number;readonly pts:bigint;readonly duration:bigint}[]=[];
  outer:for(const run of runs)for(let k=0n;k<run.count;k++){
    if(plan.limit!==null&&BigInt(outputs.length)>=plan.limit)break outer;
    outputs.push({index:run.payload,pts:run.firstPts+k,duration:videoPacketDuration(run.duration,clock.frameRate,clock.timeBase)});
  }
  if(!outputs.length)unsupported('VP8 decoding that produces no output frame is not implemented');
  await assertOutputPolicy(context,output.url,plan.overwrite,plan.noOverwrite);
  context.signal.throwIfAborted();
  const destination=await context.filesystem.openWrite(output.url,{overwrite:plan.overwrite});
  // Pass 2: decode again in order, emitting each shown picture as many times as the synchronisation asks.
  const replay=new Vp8Decoder({maxPixels,width:stream.width,height:stream.height,arithmetic});
  const packets=stream.packets;let next=0,shown=-1,current:Uint8Array|null=null;
  const pictureAt=async(index:number):Promise<Uint8Array>=>{
    while(shown<index){
      if(next>=packets.length)throw new ExecutionError('invalid-data','VP8 decoded frame count changed between passes');
      let result;
      try{result=replay.decode(await packets[next++]!.read());}catch(error){throw translate(error);}
      if(!result.frame)continue;
      shown++;
      if(shown===index){const data=new Uint8Array(frameBytes);let at=0;for(const plane of result.frame.planes){data.set(plane,at);at+=plane.length;}current=data;}
    }
    return current!;
  };
  async function* mediaPackets():AsyncIterable<MediaPacket>{
    for(const out of outputs){
      context.signal.throwIfAborted();
      const data=await pictureAt(out.index);
      yield {streamIndex:0,data,pts:out.pts,dts:out.pts,duration:out.duration,timeBase:clock.timeBase,flags:1};
    }
  }
  const listing=plan.format==='framemd5'?frameHashListing(resolveHashAlgorithm('framemd5',[])):undefined;
  const sar=stream.sampleAspectRatio.num>0n?stream.sampleAspectRatio:{num:0n,den:1n};
  await muxTimedRawVideo(destination,mediaPackets(),{width,height,pixelFormat:'yuv420p',timeBase:clock.timeBase,sampleAspectRatio:sar,framecrc:plan.format!=='rawvideo',...(listing?{listing}:{}),bitexact:plan.bitexact,maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});
  return [output.url];
}
