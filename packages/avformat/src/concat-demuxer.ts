// SPDX-License-Identifier: LGPL-2.1-or-later
// The concat demuxer (-f concat) of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) for PCM WAV inner
// files: libavformat/concatdec.c (the AVOptions, concat_read_header, open_file with get_best_effort_duration and the
// inpoint seek, match_streams' one-to-one and exact-id modes, concat_read_packet's outpoint cut, timestamp delta and
// AV_PKT_DATA_STRINGS_METADATA side data, segment_time_metadata, open_next_file), the inner wav demuxer's
// ff_pcm_read_seek and packet span, libavformat/demux.c update_stream_timings (avf->duration and start_time), and the
// ffmpeg CLI around it (fftools/ffmpeg_demux.c ts_offset and ts_fixup, of_streamcopy, ffmpeg_dec.c audio_ts_process
// for decoding, ffmpeg_mux.c mux_fixup_ts with its AVFMT_TS_NONSTRICT repair, the "Error opening input" and
// "Error during demuxing" statuses). Scripts are parsed by @edge-ffmpeg/containers concat/script.ts. See
// ../NOTICE-CONCAT.
import {ExecutionError,InputNotFoundError,InputReadError,PathNotDirectoryError,PermissionDeniedError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import type {AudioOutputCodec,MediaPacket,PacketSideData,PcmCodec} from '@edge-ffmpeg/avutil';
import {channelLayoutName,defaultChannelLayout} from '@edge-ffmpeg/avutil';
import {decodePcm,encodePcm,isIntegerPcm,isPcmCodec} from '@edge-ffmpeg/avcodec';
import {ConcatScriptError,ConcatScriptRefusal,CONCAT_WRITE_ONLY_PROTOCOLS,concatDictSet,concatProbeScore,containerFormat,containerOutputOptions,outputContainerFor,openWav,packConcatDictionary,parseConcatScript,WavError} from '@edge-ffmpeg/containers';
import type {ConcatDictionary,ConcatFileEntry,ConcatScript,ContainerMuxer,ContainerOption,ContainerOutputStream,WavInfo,WavInput} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {pcmPacketSpan} from './time-range.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const INT64_MAX=(1n<<63n)-1n,INT64_MIN=-(1n<<63n);
const US=1000000n;
/** AVERROR values reaching the CLI: av_err2str text and the process status (the low byte of the negative errno). */
const STATUS={
  INVALIDDATA:{text:'Invalid data found when processing input',exit:183,code:'invalid-data'},
  EPERM:{text:'Operation not permitted',exit:255,code:'invalid-arguments'},
  EINVAL:{text:'Invalid argument',exit:234,code:'invalid-arguments'},
  ERANGE:{text:'Result too large',exit:222,code:'invalid-arguments'},
  ENOENT:{text:'No such file or directory',exit:254,code:'input-not-found'},
  ENOTDIR:{text:'Not a directory',exit:236,code:'path-not-directory'},
  EISDIR:{text:'Is a directory',exit:235,code:'input-read-error'},
  EACCES:{text:'Permission denied',exit:243,code:'permission-denied'},
  EIO:{text:'Input/output error',exit:251,code:'invalid-data'},
  PROTOCOL_NOT_FOUND:{text:'Protocol not found',exit:8,code:'invalid-arguments'}
} as const;
type Status=keyof typeof STATUS;
/** The outputs this route writes: raw PCM (AVFMT_NOTIMESTAMPS), the PCM-header muxers and the packet listings. */
const HEADER_MUXERS=new Set(['wav','w64','aiff','au']),LISTING_MUXERS=new Set(['framecrc','framemd5','framehash']),DIGEST_MUXERS=new Set(['md5','hash','streamhash','crc','null']);
/** How ffmpeg_mux.c mux_fixup_ts treats the format: AVFMT_NOTIMESTAMPS, AVFMT_TS_NONSTRICT, or strict. */
function timestampRule(name:string):'none'|'nonstrict'|'strict'{
  if(name==='crc'||name==='null'||containerFormat(name)?.headerless)return 'none';
  return name==='aiff'||name==='au'?'strict':'nonstrict';
}
const declaredFormat=(options:readonly Option[])=>options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
/** Any input declared -f concat goes to this route. */
export function wantsConcatDemuxer(command:ParsedCommand):boolean{return command.inputs.some(input=>declaredFormat(input.options)==='concat');}

/** av_rescale_rnd(a, b, c, AV_ROUND_NEAR_INF) for c > 0, b >= 0: half away from zero, symmetric for negative a. */
export function rescaleNear(a:bigint,b:bigint,c:bigint):bigint{
  if(a<0n)return -rescaleNear(-a,b,c);
  return (a*b+c/2n)/c;
}
/** av_sat_sub64. */
const satSub=(a:bigint,b:bigint)=>{const value=a-b;return value>INT64_MAX?INT64_MAX:value<INT64_MIN?INT64_MIN:value;};
const wrap=(value:bigint)=>BigInt.asIntN(64,value);
/** UTF-8 text as the byte string the C code sees (one latin1 character per byte), and back. */
export const toLatin1=(text:string)=>String.fromCharCode(...new TextEncoder().encode(text));
export const fromLatin1=(text:string)=>new TextDecoder().decode(Uint8Array.from(text,char=>char.charCodeAt(0)));

/** The demuxer AVOptions (concat_class) after av_opt_set_dict: safe, auto_convert, segment_time_metadata, recursion_depth. */
export interface ConcatOptions {readonly safe:boolean;readonly autoConvert:boolean;readonly segmentTimeMetadata:boolean;readonly recursionDepth:number}
class OptionFailure extends Error {constructor(readonly status:Status,readonly log:readonly string[]){super(log.at(-1));}}
/**
 * set_string_bool: "auto" (-1), the true/false names (av_match_name, ASCII case-insensitive), else strtol(val, &end, 10)
 * that must consume the whole value; the long (saturated on overflow) is stored in an int, then outside [0, 1] fails. So
 * the empty string is 0 (strtol consumes nothing and end == val + strlen(val)) and 4294967297 truncates to 1.
 */
function parseBool(name:string,value:string):boolean{
  const lower=value.replace(/[A-Z]/g,char=>char.toLowerCase());
  let n:number|null;
  if(value==='auto')n=-1;
  else if(['true','y','yes','enable','enabled','on'].includes(lower))n=1;
  else if(['false','n','no','disable','disabled','off'].includes(lower))n=0;
  else if(value==='')n=0;
  else{
    const match=/^[ \t\n\v\f\r]*([+-]?)(\d+)$/.exec(value);
    if(match){
      let long=BigInt(match[2]!);if(match[1]==='-')long=-long;
      long=long>INT64_MAX?INT64_MAX:long<INT64_MIN?INT64_MIN:long;
      n=Number(BigInt.asIntN(32,long));
    }else n=null;
  }
  if(n===null||n<0||n>1)throw new OptionFailure('EINVAL',[`Unable to parse "${name}" option value "${value}" as boolean`,`Error setting option ${name} to value ${value}.`]);
  return n===1;
}
/** AV_OPT_TYPE_INT [0, INT_MAX] for plain decimal integers; av_expr expressions are not ported. */
function parseDepth(value:string):number{
  if(!/^[+-]?\d+$/.test(value))unsupported(`concat demuxer: recursion_depth value '${value}' is not implemented (plain decimal integers only)`);
  const n=Number(value);
  if(n<0||n>2147483647)throw new OptionFailure('ERANGE',[`Value ${formatDoubleF(n)} for parameter 'recursion_depth' out of range [0 - 2.14748e+09]`,`Error setting option recursion_depth to value ${value}.`]);
  return n;
}
/** printf("%f") of a double with an integer value: the exact decimal expansion (toFixed turns exponential at 1e21), inf. */
export function formatDoubleF(value:number):string{
  if(!Number.isFinite(value))return Number.isNaN(value)?'nan':value<0?'-inf':'inf';
  if(Number.isInteger(value))return `${Object.is(value,-0)?'-':''}${BigInt(value)}.000000`;
  return value.toFixed(6);
}
/** The input options of a concat input: ffmpeg's format_opts dictionary, applied in dictionary order. */
export function parseConcatOptions(options:readonly Option[]):{readonly pending:readonly (readonly [string,string])[]}{
  let dict:ConcatDictionary=[];
  for(const option of options){
    if(option.name==='-f')continue;
    const name=option.name.slice(1);
    if(!['safe','auto_convert','segment_time_metadata','recursion_depth'].includes(name))unsupported(`Unsupported input option for the concat demuxer: ${option.name}`);
    dict=concatDictSet(dict,name,option.value??'');
  }
  return {pending:dict};
}
function applyConcatOptions(pending:readonly (readonly [string,string])[]):ConcatOptions{
  let safe=true,autoConvert=true,segmentTimeMetadata=false,recursionDepth=10;
  for(const [name,value] of pending){
    if(name==='safe')safe=parseBool(name,value);
    else if(name==='auto_convert')autoConvert=parseBool(name,value);
    else if(name==='segment_time_metadata')segmentTimeMetadata=parseBool(name,value);
    else recursionDepth=parseDepth(value);
  }
  return {safe,autoConvert,segmentTimeMetadata,recursionDepth};
}

/** One opened inner file: its wav demuxer and the facts open_file reads. */
interface InnerFile {readonly entry:ConcatFileEntry;readonly index:number;readonly wav:WavInput;readonly info:WavInfo;readonly byteRate:number}
type Opened={readonly ok:InnerFile}|{readonly failure:{readonly log:readonly string[];readonly status:Status}};
/** Reads the fmt chunk's nAvgBytesPerSec (par->bit_rate / 8, which ff_pcm_read_seek divides by). */
async function wavByteRate(source:ReadHandle,signal:AbortSignal):Promise<number>{
  let offset=12n;
  for(let chunks=0;chunks<4096&&offset+8n<=source.size;chunks++){
    const head=await source.readAt(offset,8,signal);
    if(head.length!==8)break;
    const id=String.fromCharCode(...head.subarray(0,4)),size=BigInt(head[4]!|head[5]!<<8|head[6]!<<16)+BigInt(head[7]!)*16777216n;
    if(id==='fmt '&&offset+16n<=source.size){const fmt=await source.readAt(offset+8n+8n,4,signal);return (fmt[0]!|fmt[1]!<<8|fmt[2]!<<16)+fmt[3]!*16777216;}
    offset+=8n+size+(size&1n);
  }
  return 0;
}
/** The errno an initial VFS open reports, or null for errors that are not open(2) failures. */
function openErrno(error:unknown):Status|null{
  if(error instanceof InputNotFoundError)return 'ENOENT';
  if(error instanceof PathNotDirectoryError)return 'ENOTDIR';
  if(error instanceof PermissionDeniedError)return 'EACCES';
  if(error instanceof InputReadError&&error.message==='Is a directory')return 'EISDIR';
  return null;
}
/**
 * The path open(2) resolves for a file-protocol URL, walked one component at a time the way the kernel does (the VFS has
 * no symbolic links): empty components are skipped, '.' and '..' need the path so far to be an existing directory
 * (ENOENT when it is missing, ENOTDIR when it is a file), '..' then drops the last component. A trailing '/', '.' or
 * '..' keeps a trailing slash, so the VFS open fails with ENOTDIR on a regular file. '..' above the VFS root is refused:
 * Native would climb out of the host directory the VFS maps.
 */
async function vfsPath(url:string,context:BackendContext):Promise<{readonly path:string}|{readonly errno:Status}|null>{
  const parts:string[]=[],segments=url.split('/');
  let directoryTail=false;
  for(let index=0;index<segments.length;index++){
    const part=segments[index]!;
    if(part===''){if(index===segments.length-1)directoryTail=true;continue;}
    if(part==='.'||part==='..'){
      if(parts.length){
        context.signal.throwIfAborted();
        try{await context.filesystem.openRead('/'+parts.join('/')+'/');}
        catch(error){const errno=openErrno(error);if(errno===null)throw error;return {errno};}
      }
      if(part==='..'){if(!parts.length)return null;parts.pop();}
      directoryTail=true;
      continue;
    }
    parts.push(part);directoryTail=false;
  }
  if(!parts.length)return null;
  return {path:'/'+parts.join('/')+(directoryTail?'/':'')};
}
async function openInner(entry:ConcatFileEntry,index:number,context:BackendContext):Promise<Opened>{
  const impossible=`Impossible to open '${fromLatin1(entry.url)}'`;
  const target=entry.target;
  let path:string;
  if(target.kind==='unknown-protocol')return {failure:{log:[impossible],status:'PROTOCOL_NOT_FOUND'}};
  if(target.kind==='protocol'){
    const {protocol}=target;
    if(protocol==='file'){
      if(!entry.url.startsWith('file:/'))return unsupported(`concat demuxer: '${fromLatin1(entry.url)}': file: URLs are implemented with absolute paths only`);
      path=entry.url.slice(5);
    }else if(CONCAT_WRITE_ONLY_PROTOCOLS.includes(protocol))return {failure:{log:[`Impossible to open the '${protocol}' protocol for reading`,impossible],status:'EIO'}};
    else if(protocol==='crypto'||protocol==='data')return unsupported(`concat demuxer: '${fromLatin1(entry.url)}': the ${protocol} protocol is not implemented`);
    else return {failure:{log:[`Protocol '${protocol}' not on whitelist 'file,crypto,data'!`,impossible],status:'EINVAL'}};
  }else path=target.path;
  if(/[\\\0]/.test(path))return unsupported(`concat demuxer: '${fromLatin1(entry.url)}' contains a backslash, which virtual paths cannot name`);
  const resolved=await vfsPath(fromLatin1(path),context);
  if(resolved===null)return unsupported(`concat demuxer: '${fromLatin1(entry.url)}' resolves to or above the virtual root`);
  if('errno' in resolved)return {failure:{log:[impossible],status:resolved.errno}};
  context.signal.throwIfAborted();
  let handle:ReadHandle,head:Uint8Array;
  // file_open's open(2), then the first read of the probe (a directory opens and fails there with EISDIR).
  try{
    handle=await context.filesystem.openRead(resolved.path);
    await handle.probeRead?.(context.signal);
    head=handle.size>=20n?await handle.readAt(0n,20,context.signal):handle.size>0n?await handle.readAt(0n,Number(handle.size),context.signal):new Uint8Array(0);
  }catch(error){const errno=openErrno(error);if(errno===null)throw error;return {failure:{log:[impossible],status:errno}};}
  const source:ReadHandle=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)});
  if(concatProbeScore(head))return unsupported(`concat demuxer: nested concat script '${fromLatin1(entry.url)}' is not implemented`);
  const tag=String.fromCharCode(...head.subarray(0,4)),wave=String.fromCharCode(...head.subarray(8,12));
  const refuse=(why:string)=>unsupported(`concat demuxer: '${fromLatin1(entry.url)}' ${why} (the concat demuxer is implemented for PCM WAV inner files only)`);
  if(tag!=='RIFF'||wave!=='WAVE')return refuse('is not a RIFF/WAVE file');
  let wav:WavInput;
  try{wav=await openWav(source,{maxReadBytes:context.budget.maxBufferBytes,signal:context.signal});}
  catch(error){if(error instanceof WavError)return refuse(`cannot be opened: ${error.message}`);throw error;}
  const info=wav.info;
  if(!isPcmCodec(info.codec)||info.imaWav||info.adpcmMs)return refuse(`carries ${info.codec}, not PCM`);
  if(info.durationSamples<1n||info.dataBytes!==info.durationSamples*BigInt(info.blockAlign))return refuse('has no samples or a data chunk that is not a whole number of sample frames');
  return {ok:Object.freeze({entry,index,wav,info,byteRate:await wavByteRate(source,context.signal)})};
}

/** One file's packets as concat_read_packet returns them, before the CLI's ts_offset. */
export interface ConcatFilePlan {
  readonly index:number;
  /** First sample the inner demuxer reads after open_file's seek, the exclusive end after the outpoint cut (whole packets). */
  readonly startSample:bigint;readonly endSample:bigint;
  /** av_rescale_q(start_time - file_inpoint, AV_TIME_BASE_Q, st->time_base). */
  readonly delta:bigint;
  /** Native packet span of the inner demuxer (ff_pcm_default_packet_size). */
  readonly span:bigint;
  /** AV_PKT_DATA_STRINGS_METADATA payload of every packet, or null. */
  readonly sideData:Uint8Array|null;
}
/** The per-file facts open_file and open_next_file derive, in AV_TIME_BASE units. */
export interface ConcatTimelineFile {readonly durationSamples:bigint;readonly sampleRate:number;readonly byteRate:number;readonly blockAlign:number}
/**
 * open_file and concat_read_packet over the opened files: start_time (the previous start plus get_best_effort_duration),
 * file_inpoint, the ff_pcm_read_seek position (av_seek_frame's AVSEEK_FLAG_BACKWARD from avformat_seek_file's INT64_MIN
 * minimum), the outpoint cut (av_compare_ts(dts, tb, outpoint, AV_TIME_BASE_Q) >= 0 ends the file) and the
 * timestamp delta. segment_time_metadata appends lavf.concatdec.start_time/duration to the file's metadata at open.
 */
export function planConcatTimeline(entries:readonly ConcatFileEntry[],files:readonly ConcatTimelineFile[],segmentTimeMetadata:boolean):ConcatFilePlan[]{
  const plans:ConcatFilePlan[]=[];
  let previousStart=0n,previousDuration:bigint|null=0n;
  for(let index=0;index<files.length;index++){
    const entry=entries[index]!,file=files[index]!,rate=BigInt(file.sampleRate);
    // open_file: start_time, file_start_time (the wav demuxer's 0), file_inpoint and the best-effort duration.
    const startTime=index===0?0n:wrap(previousStart+(previousDuration??INT64_MIN));
    const fileInpoint=entry.inpoint??0n;
    // update_stream_timings: st->duration (the sample count) rescaled to AV_TIME_BASE, rounded to nearest.
    const avfDuration=rescaleNear(file.durationSamples,US,rate);
    const duration=entry.userDuration!==null?entry.userDuration:entry.outpoint!==null?satSub(entry.outpoint,fileInpoint):avfDuration>0n?satSub(avfDuration,fileInpoint):null;
    let metadata=entry.metadata;
    if(segmentTimeMetadata){
      metadata=concatDictSet(metadata??[],'lavf.concatdec.start_time',String(startTime));
      if(duration!==null)metadata=concatDictSet(metadata,'lavf.concatdec.duration',String(duration));
    }
    // ff_pcm_read_seek: av_seek_frame's av_rescale to the stream time base, then the byte position rounded down.
    let startSample=0n;
    if(entry.inpoint!==null){
      let timestamp=rescaleNear(entry.inpoint,rate,US);
      if(timestamp<0n)timestamp=0n;
      const byteRate=BigInt(file.byteRate),align=BigInt(file.blockAlign),position=timestamp*byteRate/(rate*align)*align;
      startSample=position/align;
    }
    const span=pcmPacketSpan(file.sampleRate);
    let endSample=startSample>file.durationSamples?startSample:file.durationSamples;
    if(entry.outpoint!==null){
      // The first packet whose dts reaches the outpoint ends the file.
      for(let dts=startSample;dts<file.durationSamples;dts+=span)if(dts*US>=entry.outpoint*rate){endSample=dts;break;}
    }
    const delta=rescaleNear(startTime-fileInpoint,rate,US);
    plans.push(Object.freeze({index,startSample,endSample,delta,span,sideData:metadata?packConcatDictionary(metadata):null}));
    previousStart=startTime;previousDuration=duration;
  }
  return plans;
}

/** -f concat input: stream copy or PCM decoding of PCM WAV inner files into the PCM, listing and digest muxers. */
export async function executeConcatDemuxer(command:ParsedCommand,context:BackendContext):Promise<readonly string[]>{
  if(command.inputs.length!==1||command.outputs.length!==1)unsupported('The concat demuxer is implemented for one input and one output');
  const input=command.inputs[0]!,output=command.outputs[0]!;
  if(!input.url.startsWith('/')||input.url==='/')unsupported('The concat demuxer requires an absolute virtual script path');
  // CLI and output checks (no I/O yet).
  let overwrite=false,noOverwrite=false,scalar=false;
  for(const option of command.global){
    if(option.name==='-y')overwrite=true;
    else if(option.name==='-n')noOverwrite=true;
    else if(option.name==='-cpuflags'&&option.value==='0')scalar=true;
    else if(option.name!=='-hide_banner')unsupported(`Unsupported global option with the concat demuxer: ${option.name}`);
  }
  const {pending}=parseConcatOptions(input.options);
  let codec:string|null=null,format:string|null=null,bitexact=false,maps=0;
  const formatOptions:ContainerOption[]=[];
  for(const option of output.options){
    if(['-c','-codec','-c:a','-codec:a','-c:a:0','-codec:a:0','-c:0','-codec:0','-acodec'].includes(option.name))codec=option.value;
    else if(option.name==='-f')format=option.value;
    else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
    else if(option.name==='-map'){if(++maps>1||!['0','0:0','0:a','0:a:0'].includes(option.value??''))unsupported('Only one mapping of the concatenated audio stream is supported');}
    else if(containerOutputOptions.has(option.name))formatOptions.push({name:option.name,value:option.value});
    else if(!['-vn','-sn','-dn'].includes(option.name))unsupported(`Unsupported output option with the concat demuxer: ${option.name}`);
  }
  const descriptor=format===null?outputContainerFor(output.url):containerFormat(format);
  const name=descriptor?.name??format??'';
  if(!descriptor?.mux||!(descriptor.headerless||HEADER_MUXERS.has(name)||LISTING_MUXERS.has(name)||DIGEST_MUXERS.has(name)))
    unsupported(`Output ${format===null?`'${output.url}'`:`format ${format}`} is not implemented for the concat demuxer (implemented: WAV, W64, AIFF, AU, raw PCM, framecrc, framemd5, framehash, md5, hash, streamhash, crc, null)`);
  const muxer:ContainerMuxer=descriptor!.mux!;
  const foreign=formatOptions.find(option=>!muxer.options?.includes(option.name));
  if(foreign)unsupported(`Unsupported output option: ${foreign.name}`);
  if(codec!==null&&codec!=='copy'&&!isPcmCodec(codec))unsupported(`Encoding concatenated audio with ${codec} is not implemented (stream copy or PCM codecs only)`);
  if(codec===null&&muxer.nativeDefaultCodec!==undefined)unsupported(`${muxer.label} default audio codec ${muxer.nativeDefaultCodec} is not implemented; select an implemented codec with -c:a`);
  if(muxer.noFile!==true&&input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
  if(muxer.noFile!==true&&(!output.url.startsWith('/')||output.url==='/'))unsupported('The concat demuxer requires an absolute virtual output path');

  // avformat_open_input: the script opens, then the private options apply, then concat_read_header.
  context.signal.throwIfAborted();
  const opened=await context.filesystem.openRead(input.url);
  const fail=(status:Status,log:readonly string[],prefix='Error opening input'):never=>{
    for(const message of log)context.reportDiagnostic?.({code:'concat-demuxer',message});
    const value=STATUS[status];throw new ExecutionError(value.code,`${prefix}: ${value.text}`,{exitCode:value.exit});
  };
  let options:ConcatOptions;
  try{options=applyConcatOptions(pending);}catch(error){if(error instanceof OptionFailure)fail(error.status,error.log);throw error;}
  if(opened.size>BigInt(context.budget.maxBufferBytes))throw new ExecutionError('resource-budget','The concat script exceeds the configured buffer budget');
  const bytes=new Uint8Array(Number(opened.size));
  for(let offset=0;offset<bytes.length;){const chunk=await opened.readAt(BigInt(offset),bytes.length-offset,context.signal);if(!chunk.length)throw new ExecutionError('invalid-data','Unexpected concat script read length');bytes.set(chunk,offset);offset+=chunk.length;}
  let script:ConcatScript;
  try{script=parseConcatScript(bytes,{safe:options.safe,url:toLatin1(input.url),recursionDepth:options.recursionDepth,maxFiles:4096});}
  catch(error){
    if(error instanceof ConcatScriptError)fail(error.status,error.log.map(fromLatin1));
    if(error instanceof ConcatScriptRefusal)unsupported(fromLatin1(error.message));
    throw error;
  }
  for(const message of script!.warnings)context.reportDiagnostic?.({code:'concat-demuxer',message:fromLatin1(message)});
  // MATCH_EXACT_ID: declared streams take the inner stream whose id matches (the wav stream's id is 0).
  const exact=script!.streams.length>0,matched=script!.streams.filter(stream=>stream.id===0).length;
  if(exact&&(script!.streams.length>1||maps>0))unsupported('concat demuxer: several declared streams, or -map with declared streams, are not implemented');

  // open_file(avf, 0) fails the input; later files are opened here too, so that unported ones are refused before any
  // output, but a Native open failure of a later file only ends demuxing where Native would reach it.
  const inner:InnerFile[]=[];
  let lateFailure:{readonly log:readonly string[];readonly status:Status}|null=null;
  for(let index=0;index<script!.files.length;index++){
    const result=await openInner(script!.files[index]!,index,context);
    if('failure' in result){if(index===0)fail(result.failure.status,result.failure.log);lateFailure=result.failure;break;}
    inner.push(result.ok);
  }
  const first=inner[0]!.info;
  for(const file of inner.slice(1)){
    const info=file.info;
    if(info.codec!==first.codec||info.sampleRate!==first.sampleRate||info.channels!==first.channels||info.channelMask!==first.channelMask||info.blockAlign!==first.blockAlign)
      unsupported(`concat demuxer: '${fromLatin1(file.entry.url)}' (${info.codec}, ${info.sampleRate} Hz, ${info.channels} channels) differs from the first file (${first.codec}, ${first.sampleRate} Hz, ${first.channels} channels); mismatched stream layouts are not implemented`);
  }
  for(const file of inner)if(file.entry.inpoint!==null&&file.byteRate!==file.info.sampleRate*file.info.blockAlign)
    unsupported(`concat demuxer: inpoint on '${fromLatin1(file.entry.url)}', whose byte rate field differs from sample_rate * block_align, is not implemented`);
  // A declared stream no inner stream matched keeps codec none: no stream is selected.
  if(exact&&!matched)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});

  const pcmCodec=first.codec as PcmCodec,rate=first.sampleRate,channels=first.channels,copy=codec==='copy';
  const outputCodec=(copy?pcmCodec:codec??muxer.defaultCodec) as AudioOutputCodec;
  if(!isPcmCodec(outputCodec))unsupported(`${muxer.label} default codec ${outputCodec} is not implemented for the concat demuxer`);
  if(!copy&&!isIntegerPcm(pcmCodec)&&isIntegerPcm(outputCodec as PcmCodec)&&!scalar)unsupported('This conversion currently requires -cpuflags 0 to pin scalar rounding/rematrix arithmetic');
  // The AIFF muxer here writes every CHAN chunk as a channel bitmap where aiffenc.c (ff_mov_write_chan) writes layout tags.
  if(name==='aiff'&&channels>2)unsupported('AIFF output of more than two channels is not implemented for the concat demuxer (the CHAN layout tag is not ported)');
  if(!muxer.supports(outputCodec))throw muxer.refuse?.(outputCodec,{channels,sampleRate:rate})??new ExecutionError('unsupported-command',`${muxer.label} muxer does not support ${outputCodec}`);

  // ff_pcm_read_seek at or past the data end depends on the AVIOContext buffer state (a short forward seek that reaches
  // EOF fails and av_seek_frame falls back to seek_frame_generic over the packet index): not modelled.
  for(const file of inner)if(file.entry.inpoint!==null){
    const samples=rescaleNear(file.entry.inpoint,BigInt(file.info.sampleRate),US);
    if(samples>=file.info.durationSamples)unsupported(`concat demuxer: an inpoint at or past the end of '${fromLatin1(file.entry.url)}' is not implemented`);
  }
  const plans=planConcatTimeline(script!.files,inner.map(file=>({durationSamples:file.info.durationSamples,sampleRate:file.info.sampleRate,byteRate:file.byteRate,blockAlign:file.info.blockAlign})),options.segmentTimeMetadata);
  // find_stream_info's start_time (the first packet's pts) and the CLI's ts_offset, rescaled like ts_fixup.
  const firstPlan=plans.find(plan=>plan.endSample>plan.startSample);
  const startPts=firstPlan?firstPlan.startSample+firstPlan.delta:0n;
  const tsOffset=rescaleNear(-rescaleNear(startPts,US,BigInt(rate)),BigInt(rate),US);
  // The packets, their timestamps after mux_fixup_ts, and whether the timeline is contiguous from zero.
  interface Row {readonly plan:ConcatFilePlan;readonly start:bigint;readonly samples:bigint;readonly pts:bigint;readonly dts:bigint;readonly warning:string|null}
  const rows:Row[]=[],rule=timestampRule(name);
  let lastDts:bigint|null=null,nextDts:bigint|null=null,contiguous=true,position=0n;
  for(const plan of plans){
    for(let start=plan.startSample;start<plan.endSample;start+=plan.span){
      const samples=plan.endSample-start<plan.span?plan.endSample-start:plan.span;
      let dts=start+plan.delta+tsOffset,pts=dts,warning:string|null=null;
      // ts_discontinuity_detect: a jump from the predicted next dts beyond dts_error_threshold (30 h) drops the timestamps.
      if(nextDts!==null&&(dts<nextDts?nextDts-dts:dts-nextDts)>108000n*BigInt(rate))unsupported('concat demuxer: timestamp jumps beyond the CLI dts_error_threshold (30 hours) are not implemented');
      nextDts=dts+samples;
      if(dts!==position)contiguous=false;
      if(rule!=='none'&&lastDts!==null){
        const max=lastDts+(rule==='nonstrict'?0n:1n);
        if(dts<max){
          if(max-dts>2n)warning=`Non-monotonic DTS; previous: ${lastDts}, current: ${dts}; changing to ${max}. This may result in incorrect timestamps in the output file.`;
          if(pts>=dts)pts=pts>max?pts:max;
          dts=max;
        }
      }
      if(rule!=='none')lastDts=dts;
      rows.push({plan,start,samples,pts,dts,warning});
      position+=samples;
    }
  }
  const totalSamples=position;
  // A file that fails to open before any packet is read fails inside find_stream_info (then EIO): not modelled.
  if(lateFailure&&!rows.length)unsupported('concat demuxer: a file that fails to open before the first packet is not implemented');
  // wav/w64 write a fact chunk (maxpts - minpts + last_duration) for every codec tag but WAVE_FORMAT_PCM.
  const fact=(name==='wav'||name==='w64')&&!['pcm_u8','pcm_s16le','pcm_s24le','pcm_s32le'].includes(outputCodec);
  if(!contiguous&&fact)unsupported(`concat demuxer: ${muxer.label} output with a fact chunk (${outputCodec}) of a timeline with gaps or overlaps is not implemented`);
  const maxPacket=BigInt(Math.max(...plans.map(plan=>Number(plan.span))))*BigInt(channels)*8n;
  if(maxPacket>BigInt(context.budget.maxBufferBytes))throw new ExecutionError('resource-budget','Concatenated audio packets exceed the configured buffer budget');

  const guessLayout=true,mask=first.channelMask,inferred=defaultChannelLayout(channels);
  const layouts:Record<number,string>={4:'mono',3:'stereo',11:'2.1',7:'3.0',263:'4.0',51:'quad',55:'5.0',63:'5.1',1543:'5.0(side)',1551:'5.1(side)',1807:'6.1',1599:'7.1'};
  const channelLayout=mask?layouts[mask]??(inferred?.mask===BigInt(mask)?inferred.name:''):(guessLayout?inferred?.name:undefined)??`${channels} channels`;
  const maskLayout=mask&&BigInt(mask)!==inferred?.mask?channelLayoutName(BigInt(mask)):null;
  const stream:ContainerOutputStream={codec:outputCodec,channels,sampleRate:rate,channelMask:mask,layoutMask:mask??(guessLayout?inferred?.mask??null:null),channelLayout,samples:totalSamples,bitexact,options:formatOptions,...(copy?{streamCopy:true}:{})};
  muxer.validate?.(stream);
  if(!muxer.noFile)await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
  context.signal.throwIfAborted();
  const destination=muxer.noFile?discarded():await context.filesystem.openWrite(output.url,{overwrite});
  const timeBase=Object.freeze({num:1n,den:BigInt(rate)}),listing=LISTING_MUXERS.has(name);
  const frameOptions={maxFrameBytes:context.budget.maxBufferBytes,signal:context.signal};
  async function* packets():AsyncIterable<MediaPacket>{
    let written=0n,row=0;
    for(const plan of plans){
      const file=inner[plan.index]!;
      if(plan.endSample<=plan.startSample)continue;
      const side:PacketSideData[]|undefined=plan.sideData?[Object.freeze({type:'strings_metadata' as const,data:plan.sideData})]:undefined;
      for await(const packet of file.wav.packets(plan.startSample,Number(plan.span)*file.info.blockAlign)){
        const current=rows[row++]!;
        if(packet.pts!==current.start||packet.duration!==current.samples)throw new ExecutionError('execution-failed','Concat packet plan differs from the inner demuxer');
        if(current.warning)context.reportDiagnostic?.({code:'non-monotonic-dts',message:current.warning});
        const pts=listing?current.pts:written,dts=listing?current.dts:written;
        const base:MediaPacket={streamIndex:0,data:packet.data,pts,dts,duration:current.samples,timeBase,flags:1,...(copy&&side?{sideData:side}:{})};
        written+=current.samples;
        if(copy)yield base;
        else{
          const frame=decodePcm(base,{codec:pcmCodec,channels,sampleRate:rate,...(maskLayout?{channelLayout:maskLayout}:{})},frameOptions);
          const encoded=encodePcm(frame,outputCodec as PcmCodec,frameOptions);
          yield {...encoded,streamIndex:0,pts,dts,duration:current.samples,timeBase,flags:1};
        }
        if(current.start+current.samples>=plan.endSample)break;
      }
    }
    if(row!==rows.length)throw new ExecutionError('execution-failed','Concat packet plan differs from the inner demuxer');
    if(lateFailure){
      for(const message of lateFailure.log)context.reportDiagnostic?.({code:'concat-demuxer',message});
      context.reportDiagnostic?.({code:'concat-demuxer',message:`Error during demuxing: ${STATUS[lateFailure.status].text}`});
    }
  }
  await muxer.write(destination,stream,packets(),{maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal,maxResidentBytes:context.budget.maxResidentBytes});
  return muxer.noFile?[]:[output.url];
}
function discarded(){
  return Object.freeze({
    async write():Promise<void>{throw new ExecutionError('execution-failed','AVFMT_NOFILE muxer attempted to write output bytes');},
    async commit():Promise<void>{},async abort():Promise<void>{}
  });
}
