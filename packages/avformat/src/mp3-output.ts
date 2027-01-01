// SPDX-License-Identifier: LGPL-2.1-or-later
// Stream copy into the mp3 muxer (./mp3-mux.ts) as the pinned FFmpeg 9.0.2 CLI drives it
// (946fcce07b6dcd0331c8cc609192aeff5e1924f8): av_guess_format for -f mp3 and the .mp3 extension, fftools/ffmpeg_mux_init.c
// encoder selection (the build has no MP3 encoder), stream selection, copy_meta/copy_metadata (-map_metadata and the
// default global/stream metadata copy with its creation_time/company_name/product_*/duration removals), of_add_metadata
// (-metadata), fftools/ffmpeg_demux.c ts_offset and the dts_est of ist_dts_update, fftools/ffmpeg_mux.c of_streamcopy
// (-ss/-t as output options) and the -frames limit; libavformat/mux.c init_muxer (av_opt_set_dict2 over the mp3 muxer
// AVOptions, the "encoder" entry and its encoder-* removal) and libavutil/opt.c set_string_number/set_string_bool. The
// output is seekable, so the Xing frame is the one mp3_update_xing rewrites; it is computed in a first pass over the
// packets and the file is then written once, in order. See ../NOTICE-MP3-MUXER.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit,parseTimeDuration} from '@edge-ffmpeg/cli';
import {compileExpression,rescaleQRounding,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {openMp3,Mp3DemuxError,ffmpegReferenceMuxerSoftware} from '@edge-ffmpeg/containers';
import type {Mp3Info} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {outputFormatFlags} from './h264-raw-output.js';
import {parseAdtsBoolean} from './adts-output.js';
import {openInput as openMpegTsInput,probeMpegTsInput,createTimestampFixer,translateMpegTsError} from './mpegts-input-cli.js';
import type {TsStreamInfo} from './mpegts-input-demux.js';
import {Dict,AV_DICT_DONT_OVERWRITE,AV_DICT_IGNORE_SUFFIX} from './ffprobe/dict.js';
import {Mp3Muxer,Mp3MuxError,bytesToByteString,utf8ByteString} from './mp3-mux.js';
import type {Mp3MuxReplayGain,Mp3SkipSideData} from './mp3-mux.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const EINVAL_EXIT=234,ERANGE_EXIT=222,ENCODER_NOT_FOUND_EXIT=8;
const einval=(message:string)=>new ExecutionError('invalid-arguments',message,{exitCode:EINVAL_EXIT});
const US:Rational=Object.freeze({num:1n,den:1000000n});
const AVFMT_FLAG_BITEXACT=0x400;
type File=ParsedCommand['outputs'][number];
type Option=File['options'][number];
const formatOf=(file:{readonly options:readonly Option[]})=>file.options.filter(option=>option.name==='-f').at(-1)?.value??null;

/** The output resolves to the mp3 muxer: -f mp3, or an .mp3 name (av_match_ext ignores case) without -f. */
export function mp3OutputFormat(file:File):boolean{const format=formatOf(file);return format==='mp3'||format===null&&/\.mp3$/i.test(file.url);}
/** Some output resolves to the mp3 muxer. */
export function mp3OutputRequested(command:ParsedCommand):boolean{return command.outputs.some(mp3OutputFormat);}

/**
 * Encoder names for which avcodec_find_encoder_by_name and the codec descriptor lookup both fail in the reference build, so
 * ffmpeg logs "Unknown encoder" (AVERROR_ENCODER_NOT_FOUND). Other encoders exist there and are not ported here.
 */
const MISSING_MP3_ENCODERS=new Set(['mp3','libmp3lame','libshine','mp3_mf','mp3_at','mp3float','mp3adu','mp3adufloat','mp3on4','mp3on4float']);
/** The mp3 muxer AVOptions (mp3enc.c options[]). */
const MUXER_OPTIONS=['-id3v2_version','-write_id3v1','-write_xing'] as const;

export type Mp3InputFamily='mp3'|'mpegts';
export interface Mp3OutputPlan {
 readonly input:ParsedCommand['inputs'][number];readonly output:File;readonly declared:Mp3InputFamily|null;
 readonly overwrite:boolean;readonly noOverwrite:boolean;readonly maps:readonly string[];
 /** -c/-codec/-acodec/-vcodec in command order; `spec` is the stream specifier ('' for none). */
 readonly codecs:readonly {readonly spec:string;readonly value:string}[];
 readonly video:boolean;readonly audio:boolean;
 /** AVFMT_FLAG_BITEXACT on the output context (-bitexact or -fflags). */
 readonly bitexact:boolean;
 /** -map_metadata values and -metadata entries in command order. */
 readonly metadataMaps:readonly ('0'|'-1')[];
 readonly metadata:readonly {readonly target:'global'|'stream';readonly key:string;readonly value:string|null}[];
 /** Output -ss/-t in microseconds and the -frames limit. */
 readonly startTime:bigint|null;readonly recordingTime:bigint|null;readonly frames:bigint|null;
 /** The muxer AVOptions as av_opt_set_dict2 applies them, or the failure it reports first. */
 readonly id3v2Version:number;readonly writeId3v1:boolean;readonly writeXing:boolean;
 readonly optionFailure:{readonly logged:readonly string[];readonly reason:string;readonly exitCode:number}|null;
}

/** AV_OPT_TYPE_INT id3v2_version [0, 4], default 4: av_expr over the default/max/min/none/all constants, llrint. */
function parseId3v2Version(text:string):{value:number}|{logged:string[];reason:string;exitCode:number}{
 const constants={default:4,max:4,min:0,none:0,all:-1};let value:number;
 const unable={logged:[`Unable to parse option value "${text}"`,`Error setting option id3v2_version to value ${text}.`],reason:'Invalid argument',exitCode:EINVAL_EXIT};
 try{value=compileExpression(text,{numericProfile:'darwin-arm64',constants:Object.keys(constants)})(Float64Array.from(Object.values(constants)));}catch{return unable;}
 if(Number.isNaN(value))return unable;
 if(value<0||value>4)return {logged:[`Value ${value.toFixed(6)} for parameter 'id3v2_version' out of range [0 - 4]`,`Error setting option id3v2_version to value ${text}.`],reason:'Result too large',exitCode:ERANGE_EXIT};
 const lower=Math.floor(value),fraction=value-lower;
 return {value:fraction<.5?lower:fraction>.5?lower+1:lower%2===0?lower:lower+1};
}
const bitexactOption=(option:Option)=>option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'');

/** Every refusal that needs no I/O, before the input is opened or probed. */
export function preflightMp3Output(command:ParsedCommand):Mp3OutputPlan{
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('MP3 output requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 if(!mp3OutputFormat(output))unsupported('MP3 output requires -f mp3 or an .mp3 output');
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/'||file.url.split('/').includes('..'))unsupported('MP3 stream copy requires absolute normalized virtual paths (pipe output is not seekable, so its Xing header differs)');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('MP3 input/output paths must differ');
 let overwrite=false,noOverwrite=false;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name!=='-hide_banner')unsupported('Unsupported MP3 stream copy global option: '+option.name);
 }
 const declaredFormat=formatOf(input);let declared:Mp3InputFamily|null=null;
 if(declaredFormat!==null){
  if(declaredFormat==='mp3')declared='mp3';
  else if(declaredFormat==='mpegts')declared='mpegts';
  else unsupported(`MP3 output is implemented for MPEG audio stream copy from MP3 and MPEG-TS inputs only, not -f ${declaredFormat}`);
 }
 for(const option of input.options){
  if(option.name==='-f'||bitexactOption(option))continue;
  if(['-ss','-sseof','-t','-to','-itsoffset'].includes(option.name))unsupported('Input seeking, time selection and offsets are not implemented for MP3 stream copy (use -ss/-t as output options)');
  unsupported('Unsupported MP3 stream copy input option: '+option.name);
 }
 const maps:string[]=[],codecs:{spec:string;value:string}[]=[],metadataMaps:('0'|'-1')[]=[],metadata:{target:'global'|'stream';key:string;value:string|null}[]=[];
 const dictionary:{name:string;value:string}[]=[];
 let video=true,audio=true,bitexact=false,startTime:bigint|null=null,recordingTime:bigint|null=null,frames:bigint|null=null;
 const time=(option:Option)=>{let value:bigint;try{value=parseTimeDuration(option.value??'');}catch(error){throw new ExecutionError('invalid-time',error instanceof Error?error.message:String(error));}if(value<0n)unsupported('Negative output time options are not implemented for MP3 stream copy');return value;};
 for(const option of output.options){
  const codec=/^-(?:c|codec)(?::(.+))?$/.exec(option.name);
  if(codec){if(codec[1]!==undefined&&!/^(\d+|[va](?::\d+)?)$/.test(codec[1]))unsupported(`Unsupported codec stream specifier for MP3 output: ${codec[1]}`);codecs.push({spec:codec[1]??'',value:option.value??''});}
  else if(option.name==='-acodec')codecs.push({spec:'a',value:option.value??''});
  else if(option.name==='-vcodec')codecs.push({spec:'v',value:option.value??''});
  else if(option.name==='-map'){if(maps.length>=64)unsupported('MP3 map limit exceeded');maps.push(option.value??'');}
  else if(option.name==='-vn')video=false;else if(option.name==='-an')audio=false;
  else if(option.name==='-sn'||option.name==='-dn')continue;
  else if(option.name==='-f'){if(option.value!=='mp3')unsupported('MP3 stream copy requires -f mp3');}
  else if(option.name==='-bitexact')bitexact=true;
  else if(option.name==='-fflags')bitexact=(outputFormatFlags(option.value??'','mp3')&AVFMT_FLAG_BITEXACT)!==0;
  else if(option.name==='-map_metadata'){if(option.value!=='0'&&option.value!=='-1')unsupported('Unsupported MP3 metadata mapping (only -map_metadata 0 and -1 are implemented)');metadataMaps.push(option.value==='0'?'0':'-1');}
  else if(option.name==='-metadata'||option.name.startsWith('-metadata:')){
   const spec=option.name.slice('-metadata'.length),text=option.value??'',at=text.indexOf('=');
   let target:'global'|'stream';
   if(spec===''||spec===':g')target='global';else if([':s',':s:a',':s:0',':s:a:0'].includes(spec))target='stream';
   else unsupported(`Unsupported metadata specifier for MP3 output: ${spec.slice(1)}`);
   if(at<0)throw einval(`No '=' character in metadata string ${text}.`);
   if(metadata.length>=256||text.length>65536)unsupported('MP3 output metadata budget exceeded');
   const value=text.slice(at+1);
   metadata.push({target:target!,key:utf8ByteString(text.slice(0,at)),value:value===''?null:utf8ByteString(value)});
  }
  else if(option.name==='-ss')startTime=time(option);
  else if(option.name==='-t')recordingTime=time(option);
  else if(['-frames','-frames:a','-frames:a:0','-frames:0','-aframes'].includes(option.name))frames=parseFrameLimit(option.value??'');
  else if((MUXER_OPTIONS as readonly string[]).includes(option.name)){
   // The format options dictionary (av_dict_set): a repeated key moves the last entry into its slot and appends.
   const at=dictionary.findIndex(entry=>entry.name===option.name);
   if(at>=0){dictionary[at]=dictionary.at(-1)!;dictionary.pop();}
   dictionary.push({name:option.name,value:option.value??''});
  }
  else if(option.name==='-to')unsupported('-to is not implemented for MP3 stream copy; use -t');
  else unsupported('Unsupported MP3 stream copy output option: '+option.name);
 }
 // av_opt_set_dict2 stops at the first invalid entry; valid entries before it are already applied.
 let id3v2Version=4,writeId3v1=false,writeXing=true,optionFailure:Mp3OutputPlan['optionFailure']=null;
 for(const entry of dictionary){
  const name=entry.name.slice(1);
  if(name==='id3v2_version'){const parsed=parseId3v2Version(entry.value);if('value' in parsed)id3v2Version=parsed.value;else{optionFailure=parsed;break;}continue;}
  try{const value=parseAdtsBoolean(name,entry.value);if(name==='write_id3v1')writeId3v1=value;else writeXing=value;}
  catch(error){if(!(error instanceof ExecutionError))throw error;optionFailure={logged:[error.message,`Error setting option ${name} to value ${entry.value}.`],reason:'Invalid argument',exitCode:EINVAL_EXIT};break;}
 }
 return {input,output,declared,overwrite,noOverwrite,maps,codecs,video,audio,bitexact,metadataMaps,metadata,startTime,recordingTime,frames,id3v2Version,writeId3v1,writeXing,optionFailure};
}

/** The codec option that applies to an output stream: the last -c whose specifier matches (type, type:ordinal or index). */
function codecFor(plan:Mp3OutputPlan,kind:'video'|'audio',ordinal:number,index:number):string|null{
 const letter=kind==='video'?'v':'a';let codec:string|null=null;
 for(const option of plan.codecs){
  const match=/^([va])(?::(\d+))?$/.exec(option.spec);
  if(option.spec===''||match&&match[1]===letter&&(match[2]===undefined||Number(match[2])===ordinal)||/^\d+$/.test(option.spec)&&Number(option.spec)===index)codec=option.value;
 }
 return codec;
}
/** Encoder selection for one selected audio stream (ffmpeg_mux_init.c choose_encoder/find_codec). */
function assertAudioCopy(codec:string|null):void{
 if(codec===null)throw new ExecutionError('encoder-not-found','Automatic encoder selection failed Default encoder for format mp3 (codec mp3) is probably disabled. Please choose an encoder manually.',{exitCode:ENCODER_NOT_FOUND_EXIT});
 if(codec==='copy')return;
 if(MISSING_MP3_ENCODERS.has(codec))throw new ExecutionError('encoder-not-found',`Unknown encoder '${codec}'`,{exitCode:ENCODER_NOT_FOUND_EXIT});
 unsupported(`Encoding for MP3 output is not implemented: only stream copy (-c:a copy) of MPEG audio layer III is supported, not ${JSON.stringify(codec)}`);
}

/** One selected input stream as the muxer sees it. */
interface SelectedStream {readonly kind:'audio'|'video'|'other';readonly codec:string}
/**
 * mp3_init's checks in output stream order (after the AVOptions): the ID3v2 version, exactly one mp3 audio stream, only
 * audio and video streams. Attached pictures (video streams) are not ported.
 */
function muxerInit(plan:Mp3OutputPlan,streams:readonly SelectedStream[]):Mp3MuxError|null{
 if(plan.id3v2Version&&plan.id3v2Version!==3&&plan.id3v2Version!==4)return new Mp3MuxError(`Invalid ID3v2 version requested: ${plan.id3v2Version}. Only 3, 4 or 0 (disabled) are allowed.`,EINVAL_EXIT,'Invalid argument');
 let audio=-1;
 for(const [index,stream] of streams.entries()){
  if(stream.kind==='audio'){
   if(audio>=0||stream.codec!=='mp3')return new Mp3MuxError('Invalid audio stream. Exactly one MP3 audio stream is required.',EINVAL_EXIT,'Invalid argument');
   audio=index;
  }else if(stream.kind!=='video')return new Mp3MuxError('Only audio streams and pictures are allowed in MP3.',EINVAL_EXIT,'Invalid argument');
 }
 if(audio<0)return new Mp3MuxError('No audio stream present.',EINVAL_EXIT,'Invalid argument');
 if(streams.length>1){
  if(!plan.id3v2Version)return new Mp3MuxError('Attached pictures were requested, but the ID3v2 header is disabled.',EINVAL_EXIT,'Invalid argument');
  unsupported('Attached pictures (video streams) in MP3 output are not implemented; use -vn or -map 0:a');
 }
 return null;
}

/** copy_meta, of_add_metadata and init_muxer's muxer identification over byte-string dictionaries. */
export function mp3OutputMetadata(plan:Pick<Mp3OutputPlan,'metadataMaps'|'metadata'|'bitexact'|'recordingTime'>,inputGlobal:readonly (readonly [string,string])[],inputStream:readonly (readonly [string,string])[]):{format:Dict;stream:Dict}{
 const format=new Dict(),stream=new Dict(),copy=(into:Dict,from:readonly (readonly [string,string])[])=>{for(const [key,value] of from)into.set(key,value,AV_DICT_DONT_OVERWRITE);};
 let globalManual=false,streamsManual=false;
 for(const map of plan.metadataMaps){
  // copy_metadata: "-1" (no input file) only disables the automatic mappings; "0" copies the global metadata.
  if(map==='-1'){globalManual=true;streamsManual=true;}
  else{globalManual=true;copy(format,inputGlobal);}
 }
 if(!globalManual){
  copy(format,inputGlobal);
  if(plan.recordingTime!==null)format.set('duration',null);
  for(const key of ['creation_time','company_name','product_name','product_version'])format.set(key,null);
 }
 if(!streamsManual)copy(stream,inputStream);
 for(const entry of plan.metadata)(entry.target==='global'?format:stream).set(entry.key,entry.value,0);
 if(!plan.bitexact)format.set('encoder',ffmpegReferenceMuxerSoftware,0);else format.set('encoder',null,0);
 // for (e = NULL; e = av_dict_get(s->metadata, "encoder-", e, AV_DICT_IGNORE_SUFFIX); ) av_dict_set(..., e->key, NULL, 0):
 // the removal moves the last entry into the removed slot, and the search resumes after the previous hit.
 for(let at=format.find('encoder-',-1,AV_DICT_IGNORE_SUFFIX);at>=0;at=format.find('encoder-',at,AV_DICT_IGNORE_SUFFIX))format.set(format.entries[at]!.key,null,0);
 return {format,stream};
}

/** A stream-copied packet before the muxer: its bytes, dts_est in microseconds and skip side data. */
interface CopyPacket {readonly data:Uint8Array;readonly dtsUs:bigint;readonly pts:bigint|null;readonly timeBase:Rational;readonly side:Mp3SkipSideData|null}
/** of_streamcopy with the output -ss/-t (AV_NOPTS_VALUE start_time when -ss is absent) and the -frames limit. */
async function* streamcopy(plan:Mp3OutputPlan,packets:AsyncIterable<CopyPacket>):AsyncIterable<CopyPacket>{
 const start=plan.startTime??0n;let started=false,written=0n;
 if(plan.frames===0n)return;
 for await(const packet of packets){
  if(plan.recordingTime!==null&&packet.dtsUs>=plan.recordingTime+start)return;
  if(!started){
   // copy_prior_start defaults to -1, so the ts_copy_start comparison is skipped.
   if(plan.startTime!==null&&packet.dtsUs<plan.startTime)continue;
  }
  started=true;
  yield packet;
  if(plan.frames!==null&&++written>=plan.frames)return;
 }
}

/** The stream parameters the muxer reads from the output stream (codecpar and metadata). */
interface Mp3Source {
 readonly sampleRate:number;readonly channels:number;readonly bitRate:number|null;readonly replayGain:Mp3MuxReplayGain|null;
 readonly globalTags:readonly (readonly [string,string])[];readonly streamTags:readonly (readonly [string,string])[];
 readonly packets:()=>AsyncIterable<CopyPacket>;
}
/**
 * avformat_write_header (init_muxer's AVOptions, mp3_init, mp3_write_header) then the packets and mp3_write_trailer. The
 * Native failures before the header leave a 0-byte file there; here the message and status match and no file is created.
 */
async function writeMp3(context:BackendContext,plan:Mp3OutputPlan,streams:readonly SelectedStream[],source:Mp3Source|null):Promise<readonly string[]>{
 const signal=context.signal,budget=context.budget;
 // The output is opened (and its overwrite policy checked) before avformat_write_header.
 await assertOutputPolicy(context,plan.output.url,plan.overwrite,plan.noOverwrite);
 const headerFailure=(logged:readonly string[],reason:string,exitCode:number):never=>{
  for(const line of logged)context.reportDiagnostic?.({code:'muxer-error',message:line});
  throw new ExecutionError('invalid-arguments',`Could not write header (incorrect codec parameters ?): ${reason}`,{exitCode});
 };
 if(plan.optionFailure)headerFailure(plan.optionFailure.logged,plan.optionFailure.reason,plan.optionFailure.exitCode);
 const init=muxerInit(plan,streams);
 if(init)headerFailure([init.message],init.reason,init.exitCode);
 const src=source!;
 if(src.bitRate===null&&plan.writeXing)unsupported('The Xing header bit rate of this input (a codec bit rate Native averages over its probing window) is not implemented; use -write_xing 0');
 if(src.globalTags.length>4096||src.streamTags.length>4096)unsupported('MP3 metadata entry budget exceeded');
 const {format,stream}=mp3OutputMetadata(plan,src.globalTags,src.streamTags);
 if(format.get('creation_time')!==null)unsupported('creation_time metadata (ff_standardize_creation_time) is not implemented for MP3 output');
 let muxer:Mp3Muxer;
 try{muxer=new Mp3Muxer({id3v2Version:plan.id3v2Version as 0|3|4,writeId3v1:plan.writeId3v1,writeXing:plan.writeXing,metadata:format,streamEncoder:stream.get('encoder'),sampleRate:src.sampleRate,channels:src.channels,bitRate:src.bitRate??0,replayGain:src.replayGain});}
 catch(error){if(error instanceof Mp3MuxError)headerFailure([error.message],error.reason,error.exitCode);throw error;}
 // First pass: mp3_write_audio_packet's accounting for the Xing frame mp3_update_xing rewrites at the trailer.
 let count=0,bytes=0n;
 for await(const packet of streamcopy(plan,src.packets())){
  signal.throwIfAborted();
  if(packet.data.length>budget.maxBufferBytes)throw new ExecutionError('resource-budget','MPEG audio packet exceeds the buffer budget');
  muxer.account(packet.data,packet.side);count++;bytes+=BigInt(packet.data.length);
  if(bytes>=1n<<31n)unsupported('MP3 output of 2 GiB or more (the muxer\'s int32 byte counters) is not implemented');
 }
 muxer.finish();
 for(const warning of muxer.warnings)context.reportDiagnostic?.({code:'muxer-warning',message:warning});
 const header=muxer.header(),tail=muxer.trailer(),maxWrite=Math.max(4096,budget.maxBufferBytes);
 const group=await openOutputGroup(context.filesystem,[plan.output.url],plan.overwrite,signal),writer=group.writers[0]!;
 try{
  const write=async(data:Uint8Array)=>{for(let offset=0;offset<data.length;offset+=maxWrite){signal.throwIfAborted();await writer.write(data.subarray(offset,offset+maxWrite));}};
  await write(header);
  let second=0,secondBytes=0n;
  for await(const packet of streamcopy(plan,src.packets())){
   signal.throwIfAborted();
   second++;secondBytes+=BigInt(packet.data.length);
   if(second>count)break;
   await write(packet.data);
  }
  if(second!==count||secondBytes!==bytes)throw new ExecutionError('invalid-data','MPEG audio packets changed between the Xing pass and the write pass');
  if(tail)await write(tail);
  await writer.commit();
  await group.commit();
  return [plan.output.url];
 }catch(error){
  if(error instanceof OutputGroupError)throw error;
  try{await group.abort(error);}catch(cleanup){if(signal.aborted&&cleanup===signal.reason)throw error;throw new OutputGroupError('MP3 output cleanup failed',group.effects(),error,[cleanup]);}
  throw error;
 }
}

const demuxError=(error:unknown):unknown=>error instanceof Mp3DemuxError?new ExecutionError(error.code==='unsupported'?'unsupported-command':error.code==='resource-limit'?'resource-budget':'invalid-data',error.message):error;
const MP3_MAPS=new Set(['0','0:0','0:a','0:a:0']);

/** An MP3/MP2/MP1 file (the mp3 demuxer, declared or probed) into the mp3 muxer. */
export async function executeMp3OutputFromMp3(command:ParsedCommand,context:BackendContext,probed:ReadHandle,accepted:Mp3Info):Promise<readonly string[]>{
 const plan=preflightMp3Output(command),input=plan.input;
 // Stream selection: the demuxer's single audio stream, automatically or through each matching -map.
 let selected=0;
 for(const raw of plan.maps){
  const optional=raw.endsWith('?'),map=optional?raw.slice(0,-1):raw;
  if(MP3_MAPS.has(map)){selected++;continue;}
  if(/^0:(v|V|s|d)(:0)?$/.test(map)||/^0:[1-9]\d*$/.test(map)||/^0:a:[1-9]\d*$/.test(map)){if(optional)continue;throw new ExecutionError('invalid-arguments',`Stream map '${raw}' matches no streams.`);}
  unsupported('Unsupported MP3 mapping: '+raw);
 }
 if(!plan.maps.length)selected=1;
 if(!plan.audio)selected=0;
 const streams:SelectedStream[]=Array.from({length:selected},()=>({kind:'audio',codec:accepted.codec}));
 for(let i=0;i<streams.length;i++)assertAudioCopy(codecFor(plan,'audio',i,i));
 if(!streams.length)throw einval('Output file does not contain any stream');
 const reader:ReadHandle=Object.freeze({size:probed.size,readAt:probed.readAt.bind(probed)});
 let opened:Awaited<ReturnType<typeof openMp3>>;
 try{opened=await openMp3(reader,{maxReadBytes:Math.min(65536,context.budget.maxBufferBytes),signal:context.signal,url:input.url,maxTagBytes:Math.min(16<<20,context.budget.maxResidentBytes)});}
 catch(error){throw demuxError(error);}
 const info=opened.info;
 if(info.dataOffset!==accepted.dataOffset||info.codec!==accepted.codec||info.sampleRate!==accepted.sampleRate||info.channels!==accepted.channels)throw new ExecutionError('invalid-data','MPEG audio metadata changed between probe and copy');
 // ts_offset = -ic->start_time; dts_est = av_rescale_q(dts, st->time_base, AV_TIME_BASE_Q).
 const offset=-rescaleQRounding(info.formatStartTimeUs,US,info.timeBase,AV_ROUND_NEAR_INF);
 async function* packets():AsyncIterable<CopyPacket>{
  try{
   for await(const packet of opened.packets()){
    const dts=packet.pts+offset;
    yield {data:packet.data,dtsUs:rescaleQRounding(dts,info.timeBase,US,AV_ROUND_NEAR_INF),pts:dts,timeBase:info.timeBase,side:packet.skipSamples||packet.discardPadding?{skipSamples:packet.skipSamples,discardPadding:packet.discardPadding}:null};
   }
  }catch(error){throw demuxError(error);}
 }
 const entries=(list:readonly (readonly [Uint8Array,Uint8Array])[])=>list.map(([key,value])=>[bytesToByteString(key),bytesToByteString(value)] as const);
 const rg=info.replayGain;
 return writeMp3(context,plan,streams,{sampleRate:info.sampleRate,channels:info.channels,bitRate:info.bitRate,replayGain:rg?{trackGain:rg.trackGain,trackPeak:rg.trackPeak,albumGain:rg.albumGain}:null,globalTags:entries(info.tagBytes),streamTags:entries(info.streamTagBytes),packets});
}

/** MPEG-TS input (declared or probed): its MPEG audio stream into the mp3 muxer. */
export async function executeMp3OutputFromMpegTs(command:ParsedCommand,context:BackendContext,options:{accepted?:ReadHandle;probeScore:number}):Promise<readonly string[]>{
 try{return await fromMpegTs(command,context,options);}catch(error){throw translateMpegTsError(error);}
}
async function fromMpegTs(command:ParsedCommand,context:BackendContext,options:{accepted?:ReadHandle;probeScore:number}):Promise<readonly string[]>{
 const plan=preflightMp3Output(command),input=plan.input;
 context.signal.throwIfAborted();
 const opened=options.accepted??await context.filesystem.openRead(input.url),reader:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)});
 const probeScore=options.probeScore||await probeMpegTsInput(reader,context.signal,Math.min(65536,context.budget.maxBufferBytes));
 const ts=await openMpegTsInput(reader,context,probeScore),info=ts.info;
 // Stream selection: explicit maps in order, or map_auto_video then map_auto_audio.
 let picked:TsStreamInfo[]=[];
 if(plan.maps.length){
  for(const raw of plan.maps){
   const optional=raw.endsWith('?'),map=optional?raw.slice(0,-1):raw,match=/^0(?::([vasdV])(?::(\d+))?|:(\d+))?$/.exec(map);
   if(!match)unsupported(`Unsupported MPEG-TS stream mapping: ${raw}`);
   const [,type,ordinal,index]=match!;let hits:TsStreamInfo[];
   if(index!==undefined)hits=info.streams.filter(stream=>stream.index===Number(index));
   else if(type){const kind={v:'video',V:'video',a:'audio',s:'subtitle',d:'data'}[type]!;hits=info.streams.filter(stream=>stream.codecType===kind);if(ordinal!==undefined)hits=hits.filter((_,i)=>i===Number(ordinal));}
   else hits=[...info.streams];
   if(!hits.length&&!optional)throw new ExecutionError('invalid-arguments',`Stream map '${raw}' matches no streams.`);
   picked.push(...hits);
  }
  picked=picked.filter(stream=>(stream.codecType!=='video'||plan.video)&&(stream.codecType!=='audio'||plan.audio));
 }else{
  // map_auto_video: avformat_query_codec(mp3, PNG) is APIC, so only attached-picture streams qualify; MPEG-TS has none.
  if(plan.audio){
   const candidates=info.streams.filter(stream=>stream.codecType==='audio');
   if(candidates.length>1)unsupported(`Automatic selection among ${candidates.length} MPEG-TS audio streams is not implemented; use -map`);
   if(candidates.length)picked.push(candidates[0]!);
  }
 }
 if(new Set(picked.map(stream=>stream.index)).size!==picked.length)unsupported('Mapping an MPEG-TS stream twice is not implemented');
 if(!picked.length)throw einval('Output file does not contain any stream');
 const ordinals=new Map<string,number>(),streams:SelectedStream[]=[];
 for(const [index,stream] of picked.entries()){
  const kind=stream.codecType,ordinal=ordinals.get(kind)??0;ordinals.set(kind,ordinal+1);
  if(kind==='video'){
   if(codecFor(plan,'video',ordinal,index)!=='copy')unsupported('Attached pictures (video streams) in MP3 output are not implemented; use -vn or -map 0:a');
   streams.push({kind:'video',codec:stream.codec});continue;
  }
  if(kind!=='audio')unsupported(`MP3 output of MPEG-TS ${kind} streams is not implemented`);
  assertAudioCopy(codecFor(plan,'audio',ordinal,index));
  if(!stream.supported)unsupported(`MPEG-TS stream #0:${stream.index} (${stream.codec}, stream type 0x${stream.streamType.toString(16)}) is not supported for stream copy`);
  streams.push({kind:'audio',codec:stream.audio?.codec??stream.codec});
 }
 const audioStreams=picked.filter(stream=>stream.codecType==='audio');
 const audio=audioStreams.length===1&&streams.length===1&&streams[0]!.codec==='mp3'?audioStreams[0]!:null;
 let passes=0;
 const source:Mp3Source|null=audio&&audio.audio?{
  sampleRate:audio.audio.sampleRate,channels:audio.audio.channels,bitRate:audio.audio.bitRate||null,replayGain:null,globalTags:[],
  streamTags:[],
  packets:async function*(){
   // The packet reader is single-use: the write pass opens the input again (the same find_stream_info state).
   const input=passes++===0?ts:await openMpegTsInput(reader,context,probeScore);
   const fixer=createTimestampFixer([audio]);const NOPTS=-(1n<<63n);
   for await(const packet of input.packets(new Set([audio.index]))){
    context.signal.throwIfAborted();
    const estimate=fixer.fix(packet);
    yield {data:packet.data,dtsUs:estimate,pts:packet.pts===NOPTS?null:packet.pts,timeBase:audio.timeBase,side:null};
   }
  },
 }:null;
 return writeMp3(context,plan,streams,source);
}
