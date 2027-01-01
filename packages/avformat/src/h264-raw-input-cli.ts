// SPDX-License-Identifier: LGPL-2.1-or-later
// ffmpeg CLI handling of a raw H.264 input (./h264-raw-input.ts), adapted from FFmpeg 9.0.2 at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8: fftools/ffmpeg_demux.c (the demuxer framerate option, ts_fixup,
// ist_dts_update with its video_delay origin, DECODER_FLAG_TS_UNRELIABLE for AVFMT_NOTIMESTAMPS inputs),
// fftools/ffmpeg_dec.c (video_frame_process and video_duration_estimate for packets without timestamps),
// fftools/ffmpeg_mux.c (of_streamcopy with dts_est, mux_fixup_ts), libavformat/mux.c compute_muxer_pkt_fields (pts = dts
// only without a video delay; the framecrc/framemd5, mp4, matroska and mpegts reactions to a missing pts), and the
// muxers' H.264 Annex B handling (libavformat/movenc.c and matroskaenc.c through ff_isom_write_avcc and
// ff_nal_parse_units, mpegtsenc.c, rawenc.c). See ../NOTICE-H264-RAW-DEMUXER.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseVideoFrameRate,rescaleQRounding,AV_ROUND_NEAR_INF,AV_ROUND_PASS_MINMAX} from '@edge-ffmpeg/avutil';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {createDigest,digestHex,ffmpegReferenceMuxerSoftware,frameCrcChecksum,buildMovVariant,createMatroskaClock,muxMatroska,muxMovVariant,MatroskaMuxError,Mp4Error} from '@edge-ffmpeg/containers';
import type {MatroskaTrack,MatroskaPacket,Mp4MuxTrack,Mp4MuxSample,Mp4TrackInfo,MovVariantStream} from '@edge-ffmpeg/containers';
import {createH264Decoder,validateH264DecoderOptions} from '@edge-ffmpeg/avcodec';
import type {H264DecodedFrame} from '@edge-ffmpeg/avcodec';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {translateMpegTsError} from './mpegts-input-cli.js';
import {H264RawInput,H264_RAW_NOPTS,H264_RAW_TIME_BASE,probeH264RawInput} from './h264-raw-input.js';
import type {H264RawPacket,H264RawStreamInfo} from './h264-raw-input.js';
import {AvcConfigurationError,annexBToLengthPrefixed,isomAvcConfiguration} from './avc-annexb.js';
import {createVideoEncoderSync} from './video-output/sync.js';
import {isH264RawOutput,preflightH264RawOutput,assertH264RawStreams,h264RawCodecOption,writeH264Raw} from './h264-raw-output.js';
import {matroskaOutputBytes,requireMatroskaBitexact} from './matroska-output.js';
import {webmOutputFormat} from './webm-output.js';
import {matroskaH264Parameters} from './matroska-mp4.js';
import {mpegTsOutputFormat,preflightMpegTsOutput,writeMpegTs} from './mpegts-output.js';
import type {MpegTsOrderedPacket} from './mpegts-output.js';
import type {H264BackendConfiguration} from './mp4-h264.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const NOPTS=H264_RAW_NOPTS,TB=H264_RAW_TIME_BASE,US:Rational=Object.freeze({num:1n,den:1000000n}),TB90K:Rational=Object.freeze({num:1n,den:90000n});
const rq=(value:bigint,from:Rational,to:Rational)=>rescaleQRounding(value,from,to,AV_ROUND_NEAR_INF);
const EINVAL_EXIT=234,INVALIDDATA_EXIT=183;
type File=ParsedCommand['inputs'][number];
const formatOf=(file:File)=>file.options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
/** The h264 demuxer extensions (h26l,h264,264,avc) as av_match_ext compares them (case-insensitive). */
const H264_EXTENSIONS=/\.(h26l|h264|264|avc)$/i;

/** Filter graphs are not part of this route: such commands keep the filter backends' own refusals. */
const filtered=(command:ParsedCommand)=>command.global.some(option=>['-filter_complex','-lavfi'].includes(option.name))||command.outputs.some(file=>file.options.some(option=>/^-(vf|af|filter)(:|$)/.test(option.name)));
/** One input declared with -f h264 (without filters). */
export function h264RawInputDeclared(command:ParsedCommand):boolean{return command.inputs.length===1&&formatOf(command.inputs[0]!)==='h264'&&!filtered(command);}
/** One undeclared input whose name carries an h264 demuxer extension (without filters): the early route probes its content. */
export function h264RawInputNamed(command:ParsedCommand):boolean{const input=command.inputs[0];return command.inputs.length===1&&!!input&&formatOf(input)===undefined&&input.url.startsWith('/')&&input.url!=='/'&&H264_EXTENSIONS.test(input.url)&&!filtered(command);}
export {probeH264RawInput};

export interface H264RawInputBackendOptions {readonly accepted?:ReadHandle;readonly h264?:H264BackendConfiguration|undefined;readonly probeScore:number}
/** The raw h264 demuxer's framerate option: av_parse_video_rate, refused like av_opt_set (EINVAL) before the input opens. */
export function h264RawFramerate(input:File):Rational{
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
  if(option.name==='-f'){if(option.value!=='h264')unsupported(`Unsupported input format for the raw H.264 route: ${option.value}`);}
  else if(option.name==='-framerate')continue;
  else if(['-ss','-sseof','-t','-to','-itsoffset'].includes(option.name))unsupported('Raw H.264 input seeking and time selection are not implemented');
  else if(option.name==='-r')unsupported('The input -r (DECODER_FLAG_FRAMERATE_FORCED) of a raw H.264 input is not implemented; use -framerate');
  else unsupported(`Unsupported raw H.264 input option: ${option.name}`);
 }
}
type Kind='framecrc'|'framemd5'|'mp4'|'matroska'|'mpegts'|'h264';
function outputKind(output:File):Kind{
 if(isH264RawOutput(output))return 'h264';
 const format=formatOf(output)??null;
 if(format==='framecrc'||format==='framemd5')return format;
 if(mpegTsOutputFormat(output)!==null)return 'mpegts';
 if(format==='mp4'||format===null&&/\.mp4$/i.test(output.url))return 'mp4';
 if(webmOutputFormat(format,output.url))unsupported('WebM output of a raw H.264 input is not implemented (the webm muxer takes VP8/VP9/AV1 only)');
 if(format==='matroska'||format===null&&/\.mkv$/i.test(output.url))return 'matroska';
 return unsupported('Raw H.264 input is implemented for framecrc/framemd5 (decoded or copied), mp4, matroska, mpegts and h264 stream copy outputs only');
}
interface OutputPlan {readonly kind:Kind;readonly output:File;readonly overwrite:boolean;readonly noOverwrite:boolean;readonly codec:string|null;readonly bitexact:boolean;readonly selected:boolean}
const MAPS=new Set(['0','0:v','0:V','0:0','0:v:0','0:V:0']);
/** Output and global options for the framecrc/framemd5, mp4 and matroska outputs. */
function planOutput(command:ParsedCommand,kind:Kind):OutputPlan{
 const output=command.outputs[0]!;let overwrite=false,noOverwrite=false,codec:string|null=null,bitexact=false,selected=true,mapped=false;
 for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name!=='-hide_banner')unsupported(`Unsupported global option for raw H.264 input: ${option.name}`);}
 for(const option of output.options){
  const match=/^-(?:c|codec)(?::(.+))?$/.exec(option.name);
  if(match){if(match[1]!==undefined&&!['v','v:0','0','V','V:0'].includes(match[1])){if(/^(a|s|d)(:\d+)?$/.test(match[1]))continue;unsupported(`Unsupported codec stream specifier for raw H.264 input: ${match[1]}`);}codec=option.value;}
  else if(option.name==='-vcodec')codec=option.value;
  else if(option.name==='-map'){
   const raw=option.value??'',optional=raw.endsWith('?'),map=optional?raw.slice(0,-1):raw;
   if(MAPS.has(map)){mapped=true;continue;}
   if(/^0:([asdt])(:\d+)?$/.test(map)||/^0:(\d+)$/.test(map)||/^0:v:(\d+)$/.test(map)){if(optional)continue;throw new ExecutionError('invalid-arguments',`Stream map '${raw}' matches no streams.`,{exitCode:EINVAL_EXIT});}
   unsupported(`Unsupported stream mapping for raw H.264 input: ${raw}`);
  }
  else if(option.name==='-vn')selected=false;
  else if(['-an','-sn','-dn'].includes(option.name))continue;
  else if(option.name==='-f')continue;
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else unsupported(`Unsupported output option for raw H.264 input: ${option.name}`);
 }
 const maps=output.options.filter(option=>option.name==='-map');
 if(maps.length&&!mapped)selected=false;
 return {kind,output,overwrite,noOverwrite,codec,bitexact,selected};
}

/** One raw H.264 input command: decode or stream copy. */
export async function executeH264RawInput(command:ParsedCommand,context:BackendContext,options:H264RawInputBackendOptions):Promise<readonly string[]>{
 try{return await execute(command,context,options);}
 catch(error){
  if(error instanceof AvcConfigurationError)throw new ExecutionError('invalid-data',error.message);
  if(error instanceof MatroskaMuxError||error instanceof Mp4Error&&error.code==='unsupported')throw new ExecutionError(error instanceof Mp4Error?'unsupported-command':error.code,error.message);
  throw translateMpegTsError(error);
 }
}
async function openRaw(command:ParsedCommand,context:BackendContext,options:H264RawInputBackendOptions,framerate:Rational):Promise<H264RawInput>{
 const input=command.inputs[0]!;
 context.signal.throwIfAborted();
 const opened=options.accepted??await context.filesystem.openRead(input.url),reader:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)});
 const maxReadBytes=Math.min(65536,context.budget.maxBufferBytes);
 let probeScore=options.probeScore;
 if(!probeScore&&formatOf(input)===undefined){probeScore=await probeH264RawInput(reader,context.signal,maxReadBytes);if(!probeScore)unsupported('The input is not recognised by the h264 probe');}
 const raw=await H264RawInput.open(reader,{framerate,maxReadBytes,signal:context.signal,probeScore,maxBufferedBytes:Math.max(65536,Math.floor(context.budget.maxResidentBytes/2))});
 const sps=raw.info.stream.sps;
 if(!sps.frameMbsOnly)unsupported('Interlaced H.264 (frame_mbs_only_flag = 0) is not supported');
 return raw;
}
async function execute(command:ParsedCommand,context:BackendContext,options:H264RawInputBackendOptions):Promise<readonly string[]>{
 context.signal.throwIfAborted();
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('Raw H.264 input currently requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 if(!input.url.startsWith('/')||input.url==='/'||!output.url.startsWith('/')||output.url==='/')unsupported('Raw H.264 input requires absolute virtual file paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
 checkInputOptions(input);
 const framerate=h264RawFramerate(input),kind=outputKind(output);
 if(kind==='h264')return copyToH264(command,context,options,framerate);
 if(kind==='mpegts')return copyToMpegTs(command,context,options,framerate);
 const plan=planOutput(command,kind);
 if(!plan.selected)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:EINVAL_EXIT});
 if(kind==='matroska')requireMatroskaBitexact(plan.bitexact);
 if(kind==='framecrc'||kind==='framemd5'){
  if(plan.codec==='copy'){const raw=await openRaw(command,context,options,framerate);return copyToFrameHash(raw,plan,context);}
  if(plan.codec!==null&&plan.codec!=='rawvideo')unsupported(`Unsupported video encoder for raw H.264 input: ${plan.codec}`);
  if(!options.h264)unsupported('H264 codec module is not configured');
  const raw=await openRaw(command,context,options,framerate);
  return decodeToFrameHash(raw,options.h264!,plan,context);
 }
 if(plan.codec!=='copy')unsupported(`Encoding for ${kind} output is not implemented: raw H.264 input requires stream copy (-c copy), not ${plan.codec===null?'the default encoder':JSON.stringify(plan.codec)}`);
 const raw=await openRaw(command,context,options,framerate);
 return kind==='mp4'?copyToMp4(raw,plan,context):copyToMatroska(raw,plan,context);
}

/**
 * ffmpeg_demux.c ist_dts_update for a packet without timestamps: the first dts is -video_delay / avg_frame_rate (C double
 * arithmetic truncated to int64), then each packet advances it by its duration in AV_TIME_BASE units. Returns dts_est.
 */
export function createDtsEstimator(stream:H264RawStreamInfo){
 let sawFirst=false,dts=0n,next=NOPTS;
 return (packet:H264RawPacket):bigint=>{
  if(!sawFirst){const avg=stream.avgFrameRate;dts=avg.num?BigInt(Math.trunc(-(stream.hasBFrames*1000000)/(Number(avg.num)/Number(avg.den)))):0n;sawFirst=true;}
  if(next===NOPTS)next=dts;
  dts=next;
  if(packet.duration)next+=rq(packet.duration,TB,US);
  else if(stream.codecFrameRate.num){const field={num:stream.codecFrameRate.num*2n,den:stream.codecFrameRate.den};next+=rq(2n,{num:field.den,den:field.num},US);}
  return dts;
 };
}
/** One copied packet after of_streamcopy (from the first key packet, dts from dts_est in the stream time base). */
interface CopiedPacket {readonly data:Uint8Array;readonly dts:bigint;readonly duration:bigint;readonly key:boolean}
async function* copiedPackets(raw:H264RawInput,context:BackendContext):AsyncGenerator<CopiedPacket>{
 const estimate=createDtsEstimator(raw.info.stream);let started=false;
 for await(const packet of raw.packets()){
  context.signal.throwIfAborted();
  const dtsEst=estimate(packet);
  if(!started&&!(packet.flags&1))continue;
  started=true;
  yield {data:packet.data,dts:rq(dtsEst,US,TB),duration:packet.duration,key:(packet.flags&1)!==0};
 }
}
/** mux_fixup_ts for a video packet without pts: rescaled dts, raised to last + 1 (last for AVFMT_TS_NONSTRICT muxers). */
export function createMuxFixup(target:Rational,nonStrict:boolean){
 let last:bigint|null=null;
 return (dts:bigint):bigint=>{
  let value=rescaleQRounding(dts,TB,target,AV_ROUND_NEAR_INF|AV_ROUND_PASS_MINMAX);
  if(last!==null){const max=last+(nonStrict?0n:1n);if(value<max)value=max;}
  last=value;return value;
 };
}

export async function abortWriter(writer:WriteHandle,error:unknown){try{await writer.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'Raw H.264 output and abort failed');}}
export function frameHashHeader(kind:'framecrc'|'framemd5',bitexact:boolean,stream:{codec:string;width:number;height:number;sar:Rational;timeBase:Rational},extradata:Uint8Array|null,md5:(data:Uint8Array)=>string):string{
 let text=kind==='framemd5'?'#format: frame checksums\n#version: 2\n#hash: MD5\n':'';
 if(extradata)text+=kind==='framecrc'?`#extradata 0: ${String(extradata.length).padStart(8)}, 0x${frameCrcChecksum(extradata).toString(16).padStart(8,'0')}\n`:`#extradata 0, ${String(extradata.length).padStart(31)}, ${md5(extradata)}\n`;
 if(!bitexact)text+=`#software: ${ffmpegReferenceMuxerSoftware}\n`;
 text+=`#tb 0: ${stream.timeBase.num}/${stream.timeBase.den}\n#media_type 0: video\n#codec_id 0: ${stream.codec}\n#dimensions 0: ${stream.width}x${stream.height}\n#sar 0: ${stream.sar.num}/${stream.sar.den}\n`;
 if(kind==='framemd5')text+='#stream#, dts,        pts, duration,     size, hash\n';
 return text;
}
const sarOf=(stream:H264RawStreamInfo):Rational=>{const sar=stream.sps.sar;return sar.num&&sar.den?{num:BigInt(sar.num),den:BigInt(sar.den)}:{num:0n,den:1n};};
export function textWriter(writer:WriteHandle,context:BackendContext){
 const encoder=new TextEncoder(),max=context.budget.maxBufferBytes;
 return async(text:string)=>{const bytes=encoder.encode(text);for(let at=0;at<bytes.length;at+=max){context.signal.throwIfAborted();await writer.write(bytes.subarray(at,at+max));}};
}
export const md5Of=(context:BackendContext)=>(data:Uint8Array)=>{const digest=createDigest('md5')!;digest.update(data,context.signal);return digestHex(digest);};

/** -c copy -f framecrc/framemd5: the muxers keep the 1/1200000 stream time base; compute_muxer_pkt_fields sets pts = dts only without a video delay. */
async function copyToFrameHash(raw:H264RawInput,plan:OutputPlan,context:BackendContext):Promise<readonly string[]>{
 const stream=raw.info.stream,kind=plan.kind as 'framecrc'|'framemd5',fixup=createMuxFixup(TB,true),md5=md5Of(context);
 const queue:{data:Uint8Array;dts:bigint;pts:bigint;duration:bigint;key:boolean}[]=[];let bytes=0;
 for await(const packet of copiedPackets(raw,context)){
  const dts=fixup(packet.dts);bytes+=packet.data.length+64;
  if(bytes>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','Raw H.264 stream copy exceeds the resident budget');
  queue.push({data:packet.data,dts,pts:stream.hasBFrames?NOPTS:dts,duration:packet.duration,key:packet.key});
 }
 await assertOutputPolicy(context,plan.output.url,plan.overwrite,plan.noOverwrite);
 const writer=await context.filesystem.openWrite(plan.output.url,{overwrite:plan.overwrite}),write=textWriter(writer,context);
 try{
  await write(frameHashHeader(kind,plan.bitexact,{codec:'h264',width:stream.width,height:stream.height,sar:sarOf(stream),timeBase:TB},stream.extradata,md5));
  for(const packet of queue){
   const columns=`0, ${String(packet.dts).padStart(10)}, ${String(packet.pts).padStart(10)}, ${String(packet.duration).padStart(8)}, ${String(packet.data.length).padStart(8)}, `;
   await write(kind==='framecrc'?columns+`0x${frameCrcChecksum(packet.data,context.signal).toString(16).padStart(8,'0')}${packet.key?'':', F=0x0'}\n`:columns+md5(packet.data)+'\n');
  }
  context.signal.throwIfAborted();await writer.commit();return [plan.output.url];
 }catch(error){await abortWriter(writer,error);throw error;}
}

/** av_guess_frame_rate for an H.264 stream (AV_CODEC_PROP_FIELDS). */
function guessFrameRate(stream:H264RawStreamInfo):Rational{
 let fr=stream.rFrameRate;const avg=stream.avgFrameRate,q=(r:Rational)=>Number(r.num)/Number(r.den);
 if(avg.num>0n&&avg.den>0n&&fr.num>0n&&fr.den>0n&&q(avg)<70&&q(fr)>210)fr=avg;
 const codec=stream.codecFrameRate;
 if(codec.num>0n&&codec.den>0n&&(fr.num===0n||q(codec)<q(fr)*0.7&&Math.abs(1.0-q(avg)/q(fr))>0.1))fr=codec;
 return fr;
}
/**
 * ffmpeg_dec.c for an AVFMT_NOTIMESTAMPS input: packet timestamps are dropped (DECODER_FLAG_TS_UNRELIABLE), so every frame
 * takes the previous pts plus the previous duration estimate (0 first). The estimate prefers the codec-layer duration
 * (two fields of the SPS frame rate), then the last pts step, then the frame's packet duration.
 */
export function createDecodedFrameClock(stream:H264RawStreamInfo){
 let lastPts=NOPTS,lastEstimate=0n;
 const codec=stream.codecFrameRate,codecDuration=codec.num>0n&&codec.den>0n?rescaleQRounding(2n,{num:codec.den,den:codec.num*2n},TB,AV_ROUND_NEAR_INF):0n;
 return (frameDuration:bigint):bigint=>{
  const pts=lastPts===NOPTS?0n:lastPts+lastEstimate,diff=lastPts===NOPTS?-1n:pts-lastPts;
  lastEstimate=codecDuration>0n?codecDuration:diff>0n?diff:frameDuration>0n?frameDuration:lastEstimate>1n?lastEstimate:1n;
  lastPts=pts;return pts;
 };
}
async function decodeToFrameHash(raw:H264RawInput,configuration:H264BackendConfiguration,plan:OutputPlan,context:BackendContext):Promise<readonly string[]>{
 const stream=raw.info.stream,sps=stream.sps,kind=plan.kind as 'framecrc'|'framemd5';
 if(sps.bitDepth!==8||sps.chromaFormatIdc!==1)unsupported('Decoding H.264 other than 8-bit 4:2:0 is not supported');
 const rate=guessFrameRate(stream);if(rate.num<=0n)unsupported('Raw H.264 frame rate is unknown');
 const encoderTimeBase:Rational={num:rate.den,den:rate.num};if(encoderTimeBase.den>2147483647n||encoderTimeBase.num>2147483647n)unsupported('Unsupported encoder time base');
 const resident=context.budget.maxResidentBytes-context.budget.maxBufferBytes;
 const decoderOptions={maxPacketBytes:configuration.maxPacketBytes,maxFrameBytes:configuration.maxFrameBytes,maxMemoryBytes:configuration.maxMemoryBytes,maxResidentBytes:resident,maxPendingPackets:context.budget.maxPendingPackets,maxNalUnits:configuration.maxNalUnits,maxDisplayBytes:configuration.maxDisplayBytes,initialReorderDelay:stream.hasBFrames,signal:context.signal};
 validateH264DecoderOptions(decoderOptions);
 await assertOutputPolicy(context,plan.output.url,plan.overwrite,plan.noOverwrite);
 const decoder=createH264Decoder(configuration.module,decoderOptions),clock=createDecodedFrameClock(stream),md5=md5Of(context);
 const sync=createVideoEncoderSync<{data:Uint8Array;width:number;height:number;sar:Rational}>({mode:'vfr',timeBase:encoderTimeBase});
 const writer=await context.filesystem.openWrite(plan.output.url,{overwrite:plan.overwrite}),write=textWriter(writer,context);
 let headerWritten=false;
 const header=async(width:number,height:number,sar:Rational)=>{if(headerWritten)return;headerWritten=true;await write(frameHashHeader(kind,plan.bitexact,{codec:'rawvideo',width,height,sar,timeBase:encoderTimeBase},null,md5));};
 const writeRun=async(run:{payload:{data:Uint8Array;width:number;height:number;sar:Rational};firstPts:bigint;count:bigint;duration:bigint})=>{
  await header(run.payload.width,run.payload.height,run.payload.sar);
  for(let k=0n;k<run.count;k++){const pts=String(run.firstPts+k).padStart(10),columns=`0, ${pts}, ${pts}, ${String(run.duration>0n?run.duration:1n).padStart(8)}, ${String(run.payload.data.length).padStart(8)}, `;await write(columns+(kind==='framemd5'?md5(run.payload.data):`0x${frameCrcChecksum(run.payload.data,context.signal).toString(16).padStart(8,'0')}`)+'\n');}
 };
 const emit=async(frame:H264DecodedFrame)=>{
  if(frame.discard)return;
  const pts=clock(frame.duration??0n);
  const planes=frame.frame.planes,bytes=new Uint8Array(planes.reduce((n,p)=>n+p.length,0));let at=0;for(const plane of planes){bytes.set(plane,at);at+=plane.length;}
  const sar=(frame.frame.metadata.sampleAspectRatio??{num:0n,den:1n}) as Rational;
  for(const run of sync.push({payload:{data:bytes,width:frame.frame.width,height:frame.frame.height,sar:sar.num&&sar.den?sar:{num:0n,den:1n}},pts:{value:pts,timeBase:TB},duration:frame.duration??0n}))await writeRun(run);
 };
 try{
  let started=false;
  for await(const packet of raw.packets()){
   context.signal.throwIfAborted();
   if(!started){if(!(packet.flags&1))unsupported('Raw H.264 streams that do not start with a key frame are not supported for decoding');started=true;}
   for(const frame of decoder.feed({streamIndex:0,data:packet.data,pts:null,dts:null,duration:packet.duration,timeBase:TB,flags:packet.flags&1}))await emit(frame);
  }
  for(;;){const frame=decoder.flush();if(!frame)break;await emit(frame);}
  for(const run of sync.finish())await writeRun(run);
  if(!headerWritten)await header(stream.width,stream.height,sarOf(stream));
  context.signal.throwIfAborted();await writer.commit();return [plan.output.url];
 }catch(error){await abortWriter(writer,error);throw error;}finally{decoder.close();}
}

/**
 * -c copy into mp4 (movenc.c in MODE_MP4 through the MOV-family writer): track timescale 1200000 (the copied stream time
 * base), avcC from ff_isom_write_avcc, samples converted by ff_nal_parse_units, pts = dts (compute_muxer_pkt_fields without a
 * video delay, movenc's "pts has no value" fallback with one), stts from the dts steps and the last packet duration.
 */
async function copyToMp4(raw:H264RawInput,plan:OutputPlan,context:BackendContext):Promise<readonly string[]>{
 const stream=raw.info.stream;
 if(stream.sps.colourDescription)unsupported('MP4 output of H.264 with a VUI colour description (movenc colr) is not implemented');
 const avcc=isomAvcConfiguration(stream.extradata),fixup=createMuxFixup(TB,false);
 const packets:{data:Uint8Array;dts:bigint;duration:bigint;key:boolean}[]=[];let bytes=0;
 for await(const packet of copiedPackets(raw,context)){
  const data=annexBToLengthPrefixed(packet.data);bytes+=data.length+128;
  if(bytes>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','Raw H.264 MP4 copy exceeds the resident budget');
  packets.push({data,dts:fixup(packet.dts),duration:packet.duration,key:packet.key});
 }
 if(!packets.length)unsupported('MP4 output without any copied packet is not implemented');
 let position=44n;const samples:Mp4MuxSample[]=packets.map((packet,i)=>{
  const next=packets[i+1],duration=next?next.dts-packet.dts:packet.duration;
  if(duration<1n||duration>=2147483647n)unsupported('MP4 sample durations outside 1..INT32_MAX are not implemented');
  const sample={size:packet.data.length,position,pts:packet.dts,dts:packet.dts,duration:Number(duration),flags:packet.key?1:0};position+=BigInt(packet.data.length);return sample;
 });
 const last=samples.at(-1)!,end=last.dts+BigInt(last.duration);
 const info:Mp4TrackInfo={index:0,id:1,type:'video',codecTag:'avc1',width:stream.width,height:stream.height,timeBase:TB,duration:end,sampleCount:BigInt(samples.length),sampleEntry:new Uint8Array(0)};
 const track:Mp4MuxTrack={info,samples,presentationEnd:end,editEnd:end};
 const sar=stream.sps.sar,muxStream:MovVariantStream={codec:'h264',tag:'avc1',extradata:avcc,bitRate:0n,width:stream.width,height:stream.height,compressorName:new Uint8Array(0),...(sar.num&&sar.den?{sampleAspectRatio:reduceSar(sar)}:{})};
 const muxOptions={mode:'mp4' as const,bitexact:plan.bitexact,maxMetadataBytes:Math.max(65536,Math.floor(context.budget.maxResidentBytes/8))};
 // Every movenc.c layout refusal of this port (for example a track ending before zero) is found before the output opens.
 buildMovVariant([track],[muxStream],muxOptions);
 await assertOutputPolicy(context,plan.output.url,plan.overwrite,plan.noOverwrite);
 async function* media():AsyncIterable<MediaPacket>{for(const packet of packets)yield {streamIndex:0,data:packet.data,pts:packet.dts,dts:packet.dts,duration:packet.duration,timeBase:TB,flags:packet.key?1:0};}
 const group=await openOutputGroup(context.filesystem,[plan.output.url],plan.overwrite,context.signal);
 try{await muxMovVariant(group.writers[0]!,[track],[muxStream],media(),{...muxOptions,maxPacketBytes:Math.max(1,context.budget.maxResidentBytes),maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});await group.commit();return [plan.output.url];}
 catch(error){if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('MP4 output cleanup failed',group.effects(),error,[cleanup]);}throw error;}
}
function reduceSar(sar:{num:number;den:number}):{num:number;den:number}{let a=sar.num,b=sar.den;while(b){[a,b]=[b,a%b];}return {num:sar.num/a,den:sar.den/a};}

/** -c copy into matroska (-bitexact): CodecPrivate from ff_isom_write_avcc, mkv_reformat_h2645 blocks, 1/1000 timestamps. */
async function copyToMatroska(raw:H264RawInput,plan:OutputPlan,context:BackendContext):Promise<readonly string[]>{
 const stream=raw.info.stream;
 // compute_muxer_pkt_fields leaves pts unset with a video delay; matroskaenc refuses such a packet (EINVAL).
 if(stream.hasBFrames){context.reportDiagnostic?.({code:'muxer-error',message:"Can't write packet with unknown timestamp"});throw new ExecutionError('invalid-arguments','Error submitting a packet to the muxer: Invalid argument',{exitCode:EINVAL_EXIT});}
 const avcc=isomAvcConfiguration(stream.extradata),parameters=matroskaH264Parameters(avcc,Math.floor(context.budget.maxResidentBytes/2)),avg=stream.avgFrameRate;
 const track:MatroskaTrack={type:'video',codecId:'V_MPEG4/ISO/AVC',codecPrivate:avcc,language:'und',isDefault:false,defaultDuration:avg.num>0n&&avg.den>0n?{num:avg.den,den:avg.num}:null,
  video:{width:parameters.width,height:parameters.height,fieldOrder:'progressive',colour:parameters.colour,...(parameters.sampleAspectRatio?{sampleAspectRatio:parameters.sampleAspectRatio}:{})},tags:[]};
 const clock=createMatroskaClock(1),queue:MatroskaPacket[]=[];let bytes=0;
 for await(const packet of copiedPackets(raw,context)){
  const data=annexBToLengthPrefixed(packet.data);bytes+=data.length+64;
  if(bytes>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','Raw H.264 Matroska copy exceeds the resident budget');
  const muxed=clock.packet(0,{pts:packet.dts,dts:packet.dts,duration:packet.duration,timeBase:TB,keyframe:packet.key,data},'video',true);
  // mux.c guess_pkt_duration: a duration that rescales to 0 ms becomes one avg_frame_rate frame in the stream time base.
  queue.push(muxed.duration||!(avg.num>0n&&avg.den>0n)?muxed:{...muxed,duration:rq(1n,{num:avg.den,den:avg.num},{num:1n,den:1000n})});
 }
 await assertOutputPolicy(context,plan.output.url,plan.overwrite,plan.noOverwrite);
 async function* packets(){yield* queue;}
 const group=await openOutputGroup(context.filesystem,[plan.output.url],plan.overwrite,context.signal);
 try{await muxMatroska(group.writers[0]!,[track],packets(),{globalTags:[],maxOutputBytes:matroskaOutputBytes(context.budget.maxResidentBytes),maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});await group.commit();return [plan.output.url];}
 catch(error){if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('Matroska output cleanup failed',group.effects(),error,[cleanup]);}throw error;}
}

/** The command with the raw input options removed, for the output planners of other input families. */
function withoutInputOptions(command:ParsedCommand):ParsedCommand{return {global:command.global,inputs:[{url:command.inputs[0]!.url,options:[]}],outputs:command.outputs};}
/** -c copy into mpegts: the 1/90000 stream clock, pts = dts without a video delay; with one, mpegtsenc refuses the first packet. */
async function copyToMpegTs(command:ParsedCommand,context:BackendContext,options:H264RawInputBackendOptions,framerate:Rational):Promise<readonly string[]>{
 const plan=preflightMpegTsOutput(withoutInputOptions(command));
 if(plan.maps.some(map=>!MAPS.has(map.endsWith('?')?map.slice(0,-1):map)))unsupported('MPEG-TS output of a raw H.264 input supports -map 0, 0:v, 0:0 and 0:v:0 only');
 if(!plan.video)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:EINVAL_EXIT});
 let codec:string|null=null;for(const option of plan.codecs)if(['','v','v:0','0'].includes(option.spec))codec=option.value;
 if(codec!=='copy')unsupported(`MPEG-TS output of a raw H.264 input requires stream copy (-c copy), not ${codec===null?'the default mpeg2video encoder':JSON.stringify(codec)}`);
 const raw=await openRaw(command,context,options,framerate),stream=raw.info.stream;
 const prepare=async():Promise<Iterable<MpegTsOrderedPacket>>=>{
  if(stream.hasBFrames){context.reportDiagnostic?.({code:'muxer-error',message:'first pts and dts value must be set'});throw new ExecutionError('invalid-data','Error submitting a packet to the muxer: Invalid data found when processing input',{exitCode:INVALIDDATA_EXIT});}
  const fixup=createMuxFixup(TB90K,false),queue:MpegTsOrderedPacket[]=[];let bytes=0;
  for await(const packet of copiedPackets(raw,context)){
   const dts=fixup(packet.dts),data=packet.data;bytes+=data.length+64;
   if(bytes>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','Raw H.264 MPEG-TS copy exceeds the resident budget');
   queue.push({stream:0,pts:dts,dts,key:packet.key,duration:rq(packet.duration,TB,TB90K),read:()=>data});
  }
  return queue;
 };
 return writeMpegTs(context,plan,[{kind:'video',codec:'h264',extradata:stream.extradata,avgFrameRate:stream.avgFrameRate,language:null}],prepare);
}
/** -c copy into the raw h264 muxer: the packets from the first key packet, the Annex B extradata for check_bitstream. */
async function copyToH264(command:ParsedCommand,context:BackendContext,options:H264RawInputBackendOptions,framerate:Rational):Promise<readonly string[]>{
 const plan=preflightH264RawOutput(command,'raw H.264');
 if(plan.maps.some(map=>!MAPS.has(map.endsWith('?')?map.slice(0,-1):map)))unsupported('h264 output of a raw H.264 input supports -map 0, 0:v, 0:0 and 0:v:0 only');
 const streams=plan.video?[{kind:'video' as const,codec:'h264',codecOption:h264RawCodecOption(plan,'video',0,0)}]:[];
 assertH264RawStreams(streams);
 const raw=await openRaw(command,context,options,framerate);
 async function* packets(){
  if(plan.frames===0n)return;let written=0n;
  for await(const packet of copiedPackets(raw,context)){yield {data:packet.data};if(plan.frames!==null&&++written>=plan.frames)return;}
 }
 return writeH264Raw(context,plan,raw.info.stream.extradata,packets());
}
