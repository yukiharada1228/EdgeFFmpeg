// SPDX-License-Identifier: LGPL-2.1-or-later
// ffmpeg CLI handling of a raw HEVC input (./hevc-raw-input.ts), adapted from FFmpeg 9.0.2 at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8: fftools/ffmpeg_demux.c (the demuxer framerate option, ist_dts_update with its
// video_delay origin),
// fftools/ffmpeg_mux.c (of_streamcopy with dts_est, mux_fixup_ts), libavformat/mux.c compute_muxer_pkt_fields (pts = dts
// only without a video delay; the matroska and mpegts reactions to a missing pts), and the muxers' HEVC Annex B handling:
// libavformat/movenc.c (hev1 sample entry, mov_write_hvcc_tag, ff_hevc_annexb2mp4 without parameter-set filtering),
// matroskaenc.c (V_MPEGH/ISO/HEVC, ff_isom_write_hvcc CodecPrivate, mkv_reformat_h2645), mpegtsenc.c (stream type 0x24,
// the HEVC registration descriptor, AUD insertion) and rawenc.c. See ../NOTICE-HEVC-RAW-DEMUXER.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseVideoFrameRate,rescaleQRounding,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {frameCrcChecksum,buildMovVariant,createMatroskaClock,muxMatroska,muxMovVariant,MatroskaMuxError,Mp4Error} from '@edge-ffmpeg/containers';
import type {MatroskaTrack,MatroskaPacket,Mp4MuxTrack,Mp4MuxSample,Mp4TrackInfo,MovVariantStream} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {translateMpegTsError} from './mpegts-input-cli.js';
import {HevcRawInput,HEVC_RAW_NOPTS,HEVC_RAW_TIME_BASE,probeHevcRawInput} from './hevc-raw-input.js';
import type {HevcRawPacket,HevcRawStreamInfo} from './hevc-raw-input.js';
import {annexBToLengthPrefixed} from './avc-annexb.js';
import {HvccConfigurationError,isomHvcConfiguration} from './hevc-hvcc.js';
import {abortWriter,createMuxFixup,frameHashHeader,md5Of,textWriter} from './h264-raw-input-cli.js';
import {isHevcRawOutput,preflightHevcRawOutput,assertHevcRawStreams,hevcRawCodecOption,writeHevcRaw} from './hevc-raw-output.js';
import {matroskaOutputBytes,requireMatroskaBitexact} from './matroska-output.js';
import {webmOutputFormat} from './webm-output.js';
import {mpegTsOutputFormat,preflightMpegTsOutput,writeMpegTs} from './mpegts-output.js';
import type {MpegTsOrderedPacket} from './mpegts-output.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const NOPTS=HEVC_RAW_NOPTS,TB=HEVC_RAW_TIME_BASE,US:Rational=Object.freeze({num:1n,den:1000000n}),TB90K:Rational=Object.freeze({num:1n,den:90000n});
const rq=(value:bigint,from:Rational,to:Rational)=>rescaleQRounding(value,from,to,AV_ROUND_NEAR_INF);
const EINVAL_EXIT=234,INVALIDDATA_EXIT=183;
type File=ParsedCommand['inputs'][number];
const formatOf=(file:File)=>file.options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
/** The hevc demuxer extensions (hevc,h265,265) as av_match_ext compares them (case-insensitive). */
const HEVC_EXTENSIONS=/\.(hevc|h265|265)$/i;
/**
 * Outputs that need decoded frames. The pinned reference has the HEVC decoder and completes these commands; this port has
 * none, so they are an Edge limitation refused like every other unported path (unsupported-command), not Native's status.
 */
const noDecoder=()=>new ExecutionError('unsupported-command','HEVC decoding is not implemented: raw HEVC input supports stream copy (-c copy) only');

const filtered=(command:ParsedCommand)=>command.global.some(option=>['-filter_complex','-lavfi'].includes(option.name))||command.outputs.some(file=>file.options.some(option=>/^-(vf|af|filter)(:|$)/.test(option.name)));
/** One input declared with -f hevc. */
export function hevcRawInputDeclared(command:ParsedCommand):boolean{return command.inputs.length===1&&formatOf(command.inputs[0]!)==='hevc';}
/** One undeclared input whose name carries an hevc demuxer extension: the early route probes its content. */
export function hevcRawInputNamed(command:ParsedCommand):boolean{const input=command.inputs[0];return command.inputs.length===1&&!!input&&formatOf(input)===undefined&&input.url.startsWith('/')&&input.url!=='/'&&HEVC_EXTENSIONS.test(input.url);}
export {probeHevcRawInput};

export interface HevcRawInputBackendOptions {readonly accepted?:ReadHandle;readonly probeScore:number}
/** The raw hevc demuxer's framerate option: av_parse_video_rate, refused like av_opt_set (EINVAL) before the input opens. */
export function hevcRawFramerate(input:File):Rational{
  let rate:Rational={num:25n,den:1n};
  for(const option of input.options){
    if(option.name!=='-framerate')continue;
    try{rate=parseVideoFrameRate(option.value??'');}
    catch{throw new ExecutionError('invalid-arguments',`Unable to parse "framerate" option value "${option.value??''}" as video rate`,{exitCode:EINVAL_EXIT});}
  }
  return rate;
}
function checkInputOptions(input:File):void{
  for(const option of input.options){
    if(option.name==='-f'){if(option.value!=='hevc')unsupported(`Unsupported input format for the raw HEVC route: ${option.value}`);}
    else if(option.name==='-framerate')continue;
    else if(['-ss','-sseof','-t','-to','-itsoffset'].includes(option.name))unsupported('Raw HEVC input seeking and time selection are not implemented');
    else if(option.name==='-r')unsupported('The input -r (DECODER_FLAG_FRAMERATE_FORCED) of a raw HEVC input is not implemented; use -framerate');
    else unsupported(`Unsupported raw HEVC input option: ${option.name}`);
  }
}
type Kind='framecrc'|'framemd5'|'mp4'|'matroska'|'mpegts'|'hevc';
function outputKind(output:File):Kind{
  if(isHevcRawOutput(output))return 'hevc';
  const format=formatOf(output)??null;
  if(format==='framecrc'||format==='framemd5')return format;
  if(mpegTsOutputFormat(output)!==null)return 'mpegts';
  if(format==='mp4'||format===null&&/\.mp4$/i.test(output.url))return 'mp4';
  if(webmOutputFormat(format,output.url))unsupported('WebM output of a raw HEVC input is not implemented (the webm muxer takes VP8/VP9/AV1 only)');
  if(format==='matroska'||format===null&&/\.mkv$/i.test(output.url))return 'matroska';
  return unsupported('Raw HEVC input is implemented for stream copy into framecrc/framemd5, mp4, matroska, mpegts and hevc outputs only');
}
interface OutputPlan {readonly kind:Kind;readonly output:File;readonly overwrite:boolean;readonly noOverwrite:boolean;readonly codec:string|null;readonly bitexact:boolean;readonly selected:boolean}
const MAPS=new Set(['0','0:v','0:V','0:0','0:v:0','0:V:0']);
function planOutput(command:ParsedCommand,kind:Kind):OutputPlan{
  const output=command.outputs[0]!;let overwrite=false,noOverwrite=false,codec:string|null=null,bitexact=false,selected=true,mapped=false;
  for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name!=='-hide_banner')unsupported(`Unsupported global option for raw HEVC input: ${option.name}`);}
  for(const option of output.options){
    const match=/^-(?:c|codec)(?::(.+))?$/.exec(option.name);
    if(match){if(match[1]!==undefined&&!['v','v:0','0','V','V:0'].includes(match[1])){if(/^(a|s|d)(:\d+)?$/.test(match[1]))continue;unsupported(`Unsupported codec stream specifier for raw HEVC input: ${match[1]}`);}codec=option.value;}
    else if(option.name==='-vcodec')codec=option.value;
    else if(option.name==='-map'){
      const raw=option.value??'',optional=raw.endsWith('?'),map=optional?raw.slice(0,-1):raw;
      if(MAPS.has(map)){mapped=true;continue;}
      if(/^0:([asdt])(:\d+)?$/.test(map)||/^0:(\d+)$/.test(map)||/^0:v:(\d+)$/.test(map)){if(optional)continue;throw new ExecutionError('invalid-arguments',`Stream map '${raw}' matches no streams.`,{exitCode:EINVAL_EXIT});}
      unsupported(`Unsupported stream mapping for raw HEVC input: ${raw}`);
    }
    else if(option.name==='-vn')selected=false;
    else if(['-an','-sn','-dn'].includes(option.name))continue;
    else if(option.name==='-f')continue;
    else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
    else unsupported(`Unsupported output option for raw HEVC input: ${option.name}`);
  }
  if(output.options.some(option=>option.name==='-map')&&!mapped)selected=false;
  return {kind,output,overwrite,noOverwrite,codec,bitexact,selected};
}

/** One raw HEVC input command: stream copy (decoding is refused: this port has no HEVC decoder). */
export async function executeHevcRawInput(command:ParsedCommand,context:BackendContext,options:HevcRawInputBackendOptions):Promise<readonly string[]>{
  try{return await execute(command,context,options);}
  catch(error){
    if(error instanceof HvccConfigurationError)throw new ExecutionError('unsupported-command',error.message);
    if(error instanceof MatroskaMuxError||error instanceof Mp4Error&&error.code==='unsupported')throw new ExecutionError(error instanceof Mp4Error?'unsupported-command':error.code,error.message);
    throw translateMpegTsError(error);
  }
}
async function openRaw(command:ParsedCommand,context:BackendContext,options:HevcRawInputBackendOptions,framerate:Rational):Promise<HevcRawInput>{
  const input=command.inputs[0]!;
  context.signal.throwIfAborted();
  const opened=options.accepted??await context.filesystem.openRead(input.url),reader:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)});
  const maxReadBytes=Math.min(65536,context.budget.maxBufferBytes);
  let probeScore=options.probeScore;
  if(!probeScore&&formatOf(input)===undefined){probeScore=await probeHevcRawInput(reader,context.signal,maxReadBytes);if(!probeScore)unsupported('The input is not recognised by the hevc probe');}
  return HevcRawInput.open(reader,{framerate,maxReadBytes,signal:context.signal,probeScore,maxBufferedBytes:Math.max(65536,Math.floor(context.budget.maxResidentBytes/2))});
}
async function execute(command:ParsedCommand,context:BackendContext,options:HevcRawInputBackendOptions):Promise<readonly string[]>{
  context.signal.throwIfAborted();
  if(filtered(command))throw noDecoder();
  if(command.inputs.length!==1||command.outputs.length!==1)unsupported('Raw HEVC input currently requires one input and one output');
  const input=command.inputs[0]!,output=command.outputs[0]!;
  if(!input.url.startsWith('/')||input.url==='/'||!output.url.startsWith('/')||output.url==='/')unsupported('Raw HEVC input requires absolute virtual file paths');
  if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
  checkInputOptions(input);
  const framerate=hevcRawFramerate(input),kind=outputKind(output);
  if(kind==='hevc')return copyToHevc(command,context,options,framerate);
  if(kind==='mpegts')return copyToMpegTs(command,context,options,framerate);
  const plan=planOutput(command,kind);
  if(!plan.selected)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:EINVAL_EXIT});
  if(kind==='matroska')requireMatroskaBitexact(plan.bitexact);
  if(kind==='framecrc'||kind==='framemd5'){
    if(plan.codec==='copy'){const raw=await openRaw(command,context,options,framerate);return copyToFrameHash(raw,plan,context);}
    // The default rawvideo encoder (or a named one) needs the decoder.
    if(plan.codec===null||plan.codec==='rawvideo')throw noDecoder();
    unsupported(`Unsupported video encoder for raw HEVC input: ${plan.codec}`);
  }
  if(plan.codec!=='copy')unsupported(`Encoding for ${kind} output is not implemented: raw HEVC input requires stream copy (-c copy), not ${plan.codec===null?'the default encoder':JSON.stringify(plan.codec)}`);
  const raw=await openRaw(command,context,options,framerate);
  return kind==='mp4'?copyToMp4(raw,plan,context):copyToMatroska(raw,plan,context);
}

/**
 * ist_dts_update for a packet without timestamps: the first dts is -video_delay / avg_frame_rate (C double arithmetic
 * truncated to int64), then each packet advances it by its duration in AV_TIME_BASE units (two fields of the codec frame
 * rate for a packet without one). Returns dts_est.
 */
export function createHevcDtsEstimator(stream:Pick<HevcRawStreamInfo,'hasBFrames'|'avgFrameRate'|'codecFrameRate'>){
  let sawFirst=false,dts=0n,next=NOPTS;
  return (packet:{readonly duration:bigint}):bigint=>{
    if(!sawFirst){const avg=stream.avgFrameRate;dts=avg.num?BigInt(Math.trunc(-(stream.hasBFrames*1000000)/(Number(avg.num)/Number(avg.den)))):0n;sawFirst=true;}
    if(next===NOPTS)next=dts;
    dts=next;
    if(packet.duration)next+=rq(packet.duration,TB,US);
    else if(stream.codecFrameRate.num){const field={num:stream.codecFrameRate.num*2n,den:stream.codecFrameRate.den};next+=rq(2n,{num:field.den,den:field.num},US);}
    return dts;
  };
}
interface CopiedPacket {readonly data:Uint8Array;readonly dts:bigint;readonly duration:bigint;readonly key:boolean}
async function* copiedPackets(raw:HevcRawInput,context:BackendContext):AsyncGenerator<CopiedPacket>{
  const estimate=createHevcDtsEstimator(raw.info.stream);let started=false;
  for await(const packet of raw.packets() as AsyncGenerator<HevcRawPacket>){
    context.signal.throwIfAborted();
    const dtsEst=estimate(packet);
    if(!started&&!(packet.flags&1))continue;
    started=true;
    yield {data:packet.data,dts:rq(dtsEst,US,TB),duration:packet.duration,key:(packet.flags&1)!==0};
  }
}
const sarOf=(stream:HevcRawStreamInfo):Rational=>{const sar=stream.sps.vui.sar;return sar.num&&sar.den?{num:BigInt(sar.num),den:BigInt(sar.den)}:{num:0n,den:1n};};

/** -c copy -f framecrc/framemd5: the 1/1200000 stream time base; compute_muxer_pkt_fields sets pts = dts only without a video delay. */
async function copyToFrameHash(raw:HevcRawInput,plan:OutputPlan,context:BackendContext):Promise<readonly string[]>{
  const stream=raw.info.stream,kind=plan.kind as 'framecrc'|'framemd5',fixup=createMuxFixup(TB,true),md5=md5Of(context);
  const queue:{data:Uint8Array;dts:bigint;pts:bigint;duration:bigint;key:boolean}[]=[];let bytes=0;
  for await(const packet of copiedPackets(raw,context)){
    const dts=fixup(packet.dts);bytes+=packet.data.length+64;
    if(bytes>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','Raw HEVC stream copy exceeds the resident budget');
    queue.push({data:packet.data,dts,pts:stream.hasBFrames?NOPTS:dts,duration:packet.duration,key:packet.key});
  }
  await assertOutputPolicy(context,plan.output.url,plan.overwrite,plan.noOverwrite);
  const writer=await context.filesystem.openWrite(plan.output.url,{overwrite:plan.overwrite}),write=textWriter(writer,context);
  try{
    await write(frameHashHeader(kind,plan.bitexact,{codec:'hevc',width:stream.width,height:stream.height,sar:sarOf(stream),timeBase:TB},stream.extradata,md5));
    for(const packet of queue){
      const columns=`0, ${String(packet.dts).padStart(10)}, ${String(packet.pts).padStart(10)}, ${String(packet.duration).padStart(8)}, ${String(packet.data.length).padStart(8)}, `;
      await write(kind==='framecrc'?columns+`0x${frameCrcChecksum(packet.data,context.signal).toString(16).padStart(8,'0')}${packet.key?'':', F=0x0'}\n`:columns+md5(packet.data)+'\n');
    }
    context.signal.throwIfAborted();await writer.commit();return [plan.output.url];
  }catch(error){await abortWriter(writer,error);throw error;}
}

/**
 * -c copy into mp4 (movenc.c MODE_MP4 through the MOV-family writer): the 'hev1' sample entry (the first mp4 tag for HEVC),
 * hvcC from ff_isom_write_hvcc without array completeness, samples converted by ff_nal_parse_units (parameter sets kept),
 * track timescale 1200000, pts = dts (movenc's fallback with a video delay).
 */
async function copyToMp4(raw:HevcRawInput,plan:OutputPlan,context:BackendContext):Promise<readonly string[]>{
  const stream=raw.info.stream;
  const hvcc=isomHvcConfiguration(stream.extradata,false),fixup=createMuxFixup(TB,false);
  const packets:{data:Uint8Array;dts:bigint;duration:bigint;key:boolean}[]=[];let bytes=0;
  for await(const packet of copiedPackets(raw,context)){
    const data=annexBToLengthPrefixed(packet.data);bytes+=data.length+128;
    if(bytes>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','Raw HEVC MP4 copy exceeds the resident budget');
    packets.push({data,dts:fixup(packet.dts),duration:packet.duration,key:packet.key});
  }
  if(!packets.length)unsupported('MP4 output without any copied packet is not implemented');
  let position=44n;const samples:Mp4MuxSample[]=packets.map((packet,i)=>{
    const next=packets[i+1],duration=next?next.dts-packet.dts:packet.duration;
    if(duration<1n||duration>=2147483647n)unsupported('MP4 sample durations outside 1..INT32_MAX are not implemented');
    const sample={size:packet.data.length,position,pts:packet.dts,dts:packet.dts,duration:Number(duration),flags:packet.key?1:0};position+=BigInt(packet.data.length);return sample;
  });
  const last=samples.at(-1)!,end=last.dts+BigInt(last.duration);
  const info:Mp4TrackInfo={index:0,id:1,type:'video',codecTag:'hev1',width:stream.width,height:stream.height,timeBase:TB,duration:end,sampleCount:BigInt(samples.length),sampleEntry:new Uint8Array(0)};
  const track:Mp4MuxTrack={info,samples,presentationEnd:end,editEnd:end};
  const sar=stream.sps.vui.sar,muxStream:MovVariantStream={codec:'hevc',tag:'hev1',extradata:hvcc,bitRate:0n,width:stream.width,height:stream.height,compressorName:new Uint8Array(0),...(sar.num&&sar.den?{sampleAspectRatio:reduceSar(sar),streamSampleAspectRatio:reduceSar(sar)}:{})};
  const muxOptions={mode:'mp4' as const,bitexact:plan.bitexact,maxMetadataBytes:Math.max(65536,Math.floor(context.budget.maxResidentBytes/8))};
  buildMovVariant([track],[muxStream],muxOptions);
  await assertOutputPolicy(context,plan.output.url,plan.overwrite,plan.noOverwrite);
  async function* media():AsyncIterable<MediaPacket>{for(const packet of packets)yield {streamIndex:0,data:packet.data,pts:packet.dts,dts:packet.dts,duration:packet.duration,timeBase:TB,flags:packet.key?1:0};}
  const group=await openOutputGroup(context.filesystem,[plan.output.url],plan.overwrite,context.signal);
  try{await muxMovVariant(group.writers[0]!,[track],[muxStream],media(),{...muxOptions,maxPacketBytes:Math.max(1,context.budget.maxResidentBytes),maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});await group.commit();return [plan.output.url];}
  catch(error){if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('MP4 output cleanup failed',group.effects(),error,[cleanup]);}throw error;}
}
function reduceSar(sar:{num:number;den:number}):{num:number;den:number}{let a=sar.num,b=sar.den;while(b){[a,b]=[b,a%b];}return {num:sar.num/a,den:sar.den/a};}

/**
 * -c copy into matroska (-bitexact): CodecPrivate from ff_isom_write_hvcc, mkv_reformat_h2645 blocks, the decoder's colour
 * range and chroma location in the Colour element, 1/1000 timestamps.
 */
async function copyToMatroska(raw:HevcRawInput,plan:OutputPlan,context:BackendContext):Promise<readonly string[]>{
  const stream=raw.info.stream,sps=stream.sps,vui=sps.vui;
  if(stream.hasBFrames){context.reportDiagnostic?.({code:'muxer-error',message:"Can't write packet with unknown timestamp"});throw new ExecutionError('invalid-arguments','Error submitting a packet to the muxer: Invalid argument',{exitCode:EINVAL_EXIT});}
  const hvcc=isomHvcConfiguration(stream.extradata,false),avg=stream.avgFrameRate;
  const colour:{range?:number;chromaLocation?:number}={range:vui.videoSignalType&&vui.fullRange?2:1};
  if(sps.chromaFormatIdc===1)colour.chromaLocation=vui.chromaLocInfo?(vui.chromaSampleLocTop<=5?vui.chromaSampleLocTop+1:0):1;
  const sar=vui.sar;
  const track:MatroskaTrack={type:'video',codecId:'V_MPEGH/ISO/HEVC',codecPrivate:hvcc,language:'und',isDefault:false,defaultDuration:avg.num>0n&&avg.den>0n?{num:avg.den,den:avg.num}:null,
    video:{width:stream.width,height:stream.height,fieldOrder:'unknown',colour,...(sar.num&&sar.den?{sampleAspectRatio:{num:BigInt(sar.num),den:BigInt(sar.den)}}:{})},tags:[]};
  const clock=createMatroskaClock(1),queue:MatroskaPacket[]=[];let bytes=0;
  for await(const packet of copiedPackets(raw,context)){
    const data=annexBToLengthPrefixed(packet.data);bytes+=data.length+64;
    if(bytes>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','Raw HEVC Matroska copy exceeds the resident budget');
    const muxed=clock.packet(0,{pts:packet.dts,dts:packet.dts,duration:packet.duration,timeBase:TB,keyframe:packet.key,data},'video',true);
    queue.push(muxed.duration||!(avg.num>0n&&avg.den>0n)?muxed:{...muxed,duration:rq(1n,{num:avg.den,den:avg.num},{num:1n,den:1000n})});
  }
  await assertOutputPolicy(context,plan.output.url,plan.overwrite,plan.noOverwrite);
  async function* packets(){yield* queue;}
  const group=await openOutputGroup(context.filesystem,[plan.output.url],plan.overwrite,context.signal);
  try{await muxMatroska(group.writers[0]!,[track],packets(),{globalTags:[],maxOutputBytes:matroskaOutputBytes(context.budget.maxResidentBytes),maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});await group.commit();return [plan.output.url];}
  catch(error){if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('Matroska output cleanup failed',group.effects(),error,[cleanup]);}throw error;}
}

function withoutInputOptions(command:ParsedCommand):ParsedCommand{return {global:command.global,inputs:[{url:command.inputs[0]!.url,options:[]}],outputs:command.outputs};}
/** -c copy into mpegts: the 1/90000 stream clock, pts = dts without a video delay; with one, mpegtsenc refuses the first packet. */
async function copyToMpegTs(command:ParsedCommand,context:BackendContext,options:HevcRawInputBackendOptions,framerate:Rational):Promise<readonly string[]>{
  const plan=preflightMpegTsOutput(withoutInputOptions(command));
  if(plan.maps.some(map=>!MAPS.has(map.endsWith('?')?map.slice(0,-1):map)))unsupported('MPEG-TS output of a raw HEVC input supports -map 0, 0:v, 0:0 and 0:v:0 only');
  if(!plan.video)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:EINVAL_EXIT});
  let codec:string|null=null;for(const option of plan.codecs)if(['','v','v:0','0'].includes(option.spec))codec=option.value;
  if(codec!=='copy')unsupported(`MPEG-TS output of a raw HEVC input requires stream copy (-c copy), not ${codec===null?'the default mpeg2video encoder':JSON.stringify(codec)}`);
  const raw=await openRaw(command,context,options,framerate),stream=raw.info.stream;
  const prepare=async():Promise<Iterable<MpegTsOrderedPacket>>=>{
    if(stream.hasBFrames){context.reportDiagnostic?.({code:'muxer-error',message:'first pts and dts value must be set'});throw new ExecutionError('invalid-data','Error submitting a packet to the muxer: Invalid data found when processing input',{exitCode:INVALIDDATA_EXIT});}
    const fixup=createMuxFixup(TB90K,false),queue:MpegTsOrderedPacket[]=[];let bytes=0;
    for await(const packet of copiedPackets(raw,context)){
      const dts=fixup(packet.dts),data=packet.data;bytes+=data.length+64;
      if(bytes>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','Raw HEVC MPEG-TS copy exceeds the resident budget');
      queue.push({stream:0,pts:dts,dts,key:packet.key,duration:rq(packet.duration,TB,TB90K),read:()=>data});
    }
    return queue;
  };
  return writeMpegTs(context,plan,[{kind:'video',codec:'hevc',extradata:stream.extradata,avgFrameRate:stream.avgFrameRate,language:null}],prepare);
}
/** -c copy into the raw hevc muxer: the packets from the first key packet, the Annex B extradata for check_bitstream. */
async function copyToHevc(command:ParsedCommand,context:BackendContext,options:HevcRawInputBackendOptions,framerate:Rational):Promise<readonly string[]>{
  const plan=preflightHevcRawOutput(command,'raw HEVC');
  if(plan.maps.some(map=>!MAPS.has(map.endsWith('?')?map.slice(0,-1):map)))unsupported('hevc output of a raw HEVC input supports -map 0, 0:v, 0:0 and 0:v:0 only');
  const streams=plan.video?[{kind:'video' as const,codec:'hevc',codecOption:hevcRawCodecOption(plan,'video',0,0)}]:[];
  assertHevcRawStreams(streams);
  const raw=await openRaw(command,context,options,framerate);
  async function* packets(){
    if(plan.frames===0n)return;let written=0n;
    for await(const packet of copiedPackets(raw,context)){yield {data:packet.data};if(plan.frames!==null&&++written>=plan.frames)return;}
  }
  return writeHevcRaw(context,plan,raw.info.stream.extradata,packets());
}
