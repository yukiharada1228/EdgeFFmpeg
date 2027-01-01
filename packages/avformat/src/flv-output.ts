// SPDX-License-Identifier: LGPL-2.1-or-later
// Stream copy into the FLV muxer (@edge-ffmpeg/containers flv/mux.ts) as the pinned FFmpeg 9.0.2 CLI drives it
// (946fcce07b6dcd0331c8cc609192aeff5e1924f8): av_guess_format for -f flv and the .flv extension, the flvflags AVOption
// (no_sequence_end, no_metadata and no_duration_filesize), fftools/ffmpeg_mux_init.c stream selection
// (map_auto_video/map_auto_audio), streamcopy_init's codec tag and avg_frame_rate, the default global metadata copy
// (with creation_time and the company/product keys removed) and libavformat/mux.c's encoder tag, fftools/ffmpeg_mux.c
// of_streamcopy and mux_fixup_ts (av_rescale_delta for audio copy and the AVFMT_TS_NONSTRICT DTS repair), and
// libavformat/mux.c (guess_pkt_duration, ff_interleave_packet_per_dts and handle_avoid_negative_ts in its
// MAKE_NON_NEGATIVE mode). See ../NOTICE-FLV-MUXER.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {rescaleQRounding,reduceBoundedRational,AV_ROUND_NEAR_INF,AV_ROUND_PASS_MINMAX} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {AacDecoder,AacError,H264ParserKeyFrames,H264ParserRefusal,inspectH264Sps} from '@edge-ffmpeg/avcodec';
import {FlvMuxer,FlvMuxError,OggDict,openMp3,Mp3DemuxError,byteStrcasecmp} from '@edge-ffmpeg/containers';
import type {FlvMuxStream,Mp3Info,Mp4Input,Mp4TrackInfo} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {outputFormatFlags} from './h264-raw-output.js';
import {openMp4Input} from './open-mp4-input.js';
import {prepareMp4CopyClock} from './mp4-copy-clock.js';
import {mapped} from './mp4-copy.js';
import {readMp4AvcConfiguration} from './mp4-avc.js';
import {selectMp4Tracks,validMp4Map,matchesMp4Track} from './mp4-selection.js';
import {adtsAacConfiguration,adtsAudioStream,selectAdtsAudioAutomatically} from './adts-output.js';
import {automaticMp4Video,rescaleDelta} from './mpegts-output.js';
import {streamBitRate} from './ffprobe/mp4.js';
import {FFprobeRefusal} from './ffprobe/options.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const EINVAL_EXIT=234,INVALIDDATA_EXIT=183;
const einval=(message:string)=>new ExecutionError('invalid-arguments',message,{exitCode:EINVAL_EXIT});
const MS:Rational=Object.freeze({num:1n,den:1000n}),US:Rational=Object.freeze({num:1n,den:1000000n});
const INT64_MIN=-(1n<<63n);
/** AVFMT_FLAG_BITEXACT. */
const AVFMT_FLAG_BITEXACT=0x0400;
/** LIBAVFORMAT_IDENT of the pinned reference (mux.c sets it as the "encoder" metadata without bitexact). */
export const FLV_LAVF_IDENT='Lavf63.1.102';
type File=ParsedCommand['outputs'][number];
const formatOf=(file:{readonly options:readonly {readonly name:string;readonly value:string|null}[]})=>file.options.filter(option=>option.name==='-f').at(-1)?.value??null;

/** The muxer av_guess_format picks for an output: 'flv' for -f flv or a .flv name (av_match_ext is case-insensitive). */
export function flvOutputFormat(file:File):'flv'|null{
 const format=formatOf(file);
 if(format!==null)return format==='flv'?'flv':null;
 return /\.flv$/i.test(file.url)?'flv':null;
}
/** Some output resolves to the flv muxer. */
export function flvOutputRequested(command:ParsedCommand):boolean{return command.outputs.some(file=>flvOutputFormat(file)!==null);}

/** The flvflags this port implements (FLV_NO_SEQUENCE_END, FLV_NO_METADATA, FLV_NO_DURATION_FILESIZE). */
export interface FlvFlags {readonly noSequenceEnd:boolean;readonly noMetadata:boolean;readonly noDurationFilesize:boolean}
const FLV_FLAG_BITS:Readonly<Record<string,number>>={aac_seq_header_detect:1,no_sequence_end:2,add_keyframe_index:4,no_metadata:8,no_duration_filesize:16};
/**
 * The flvflags AVOption (AV_OPT_TYPE_FLAGS, default 0) parsed as av_opt_set does for named constants: tokens joined by '+'
 * (set) or '-' (clear), a bare first token replacing the default. add_keyframe_index (shift_data) and aac_seq_header_detect
 * (only for AAC without extradata, which is refused) are not implemented.
 */
export function parseFlvFlags(value:string):FlvFlags{
 let flags=0,rest=value;
 if(!rest.length)unsupported('Empty -flvflags value is not implemented');
 for(;;){
  let command='';
  if(rest.startsWith('+')||rest.startsWith('-')){command=rest[0]!;rest=rest.slice(1);}
  const token=/^[^+-]*/.exec(rest)![0];
  if(!Object.hasOwn(FLV_FLAG_BITS,token))unsupported(`Unsupported -flvflags value ${JSON.stringify(value)}: only no_sequence_end, no_metadata and no_duration_filesize are implemented`);
  const bit=FLV_FLAG_BITS[token]!;
  flags=command==='+'?flags|bit:command==='-'?flags&~bit:bit;
  rest=rest.slice(token.length);
  if(!rest.length)break;
 }
 if(flags&FLV_FLAG_BITS['add_keyframe_index']!)unsupported('-flvflags add_keyframe_index (the keyframe index and shift_data) is not implemented');
 if(flags&FLV_FLAG_BITS['aac_seq_header_detect']!)unsupported('-flvflags aac_seq_header_detect is not implemented');
 return {noSequenceEnd:(flags&2)!==0,noMetadata:(flags&8)!==0,noDurationFilesize:(flags&16)!==0};
}

/** The input family of a request: the declared demuxer, or null for an undeclared input probed by the caller. */
export type FlvInputFamily='mp4'|'mp3'|'flv';
export interface FlvPlan {
 readonly input:ParsedCommand['inputs'][number];readonly output:File;
 readonly declared:FlvInputFamily|null;
 readonly overwrite:boolean;readonly noOverwrite:boolean;readonly maps:readonly string[];
 readonly codecs:readonly {readonly spec:string;readonly value:string}[];
 readonly video:boolean;readonly audio:boolean;readonly subtitle:boolean;readonly data:boolean;
 /** AVFMT_FLAG_BITEXACT after -bitexact and -fflags: no "encoder" metadata. */
 readonly bitexact:boolean;
 readonly flags:FlvFlags;
}
/** Muxing options that change the output; all are refused. */
const MUXER_OPTIONS=/^-(muxdelay|muxpreload|max_interleave_delta|avoid_negative_ts|output_ts_offset|flush_packets|max_delay|metadata(:.*)?|map_metadata(:.*)?|strict)$/;

/**
 * Every refusal of a stream-copy request (MP4/MOV, MP3 or FLV input) that needs no I/O. WAV and raw PCM inputs never
 * reach it: the caller leaves them to the registry's flv muxer on the PCM path.
 */
export function preflightFlvOutput(command:ParsedCommand):FlvPlan{
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('FLV output requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 if(flvOutputFormat(output)===null)unsupported('FLV output requires -f flv or a .flv output');
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/')unsupported('FLV stream copy requires absolute virtual paths (live RTMP and pipe output are not implemented)');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('FLV input/output paths must differ');
 let overwrite=false,noOverwrite=false,video=true,audio=true,subtitle=true,data=true,formatFlags=outputFormatFlags('autobsf','flv'),bitexactOption=false;
 let flags:FlvFlags={noSequenceEnd:false,noMetadata:false,noDurationFilesize:false};
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name!=='-hide_banner')unsupported('Unsupported FLV stream copy global option: '+option.name);
 }
 const declaredFormat=formatOf(input);let declared:FlvInputFamily|null=null;
 if(declaredFormat!==null){
  if(['mp4','mov','m4a'].includes(declaredFormat))declared='mp4';
  else if(declaredFormat==='mp3')declared='mp3';
  else if(declaredFormat==='flv')declared='flv';
  else if(declaredFormat==='live_flv')unsupported('The live_flv demuxer (live RTMP FLV) is not implemented');
  else unsupported(`FLV output is implemented for stream copy from MP4/MOV, MP3 and FLV inputs (and WAV/raw PCM), not -f ${declaredFormat}`);
 }
 for(const option of input.options){
  if(option.name==='-f'||option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))continue;
  if(['-ss','-sseof','-t','-to','-itsoffset'].includes(option.name))unsupported('Input time selection and offsets are not implemented for FLV stream copy');
  unsupported('Unsupported FLV stream copy input option: '+option.name);
 }
 const maps:string[]=[],codecs:{spec:string;value:string}[]=[];
 for(const option of output.options){
  const codec=/^-(?:c|codec)(?::(.+))?$/.exec(option.name);
  if(codec){if(codec[1]!==undefined&&!/^(\d+|[vas](?::\d+)?)$/.test(codec[1]))unsupported(`Unsupported codec stream specifier for FLV output: ${codec[1]}`);codecs.push({spec:codec[1]??'',value:option.value??''});}
  else if(option.name==='-vcodec')codecs.push({spec:'v',value:option.value??''});
  else if(option.name==='-acodec')codecs.push({spec:'a',value:option.value??''});
  else if(option.name==='-map'){if(maps.length>=64)unsupported('FLV map limit exceeded');maps.push(option.value??'');}
  else if(option.name==='-vn')video=false;else if(option.name==='-an')audio=false;
  else if(option.name==='-sn')subtitle=false;else if(option.name==='-dn')data=false;
  else if(option.name==='-f'){if(option.value!=='flv')unsupported('FLV stream copy requires -f flv');}
  else if(option.name==='-bitexact')bitexactOption=true;
  else if(option.name==='-fflags')formatFlags=outputFormatFlags(option.value??'','flv');
  else if(option.name==='-flvflags')flags=parseFlvFlags(option.value??'');
  else if(/^-bsf(:.*)?$/.test(option.name))unsupported('Bitstream filters for FLV output are not implemented');
  else if(MUXER_OPTIONS.test(option.name))unsupported(`FLV muxing option ${option.name} is not implemented: only the default muxing options are`);
  else unsupported('Unsupported FLV stream copy output option: '+option.name);
 }
 return {input,output,declared,overwrite,noOverwrite,maps,codecs,video,audio,subtitle,data,bitexact:bitexactOption||(formatFlags&AVFMT_FLAG_BITEXACT)!==0,flags};
}
function assertCopy(codec:string|null,kind:string):void{
 if(codec===null)unsupported(`FLV output requires stream copy (-c copy): encoding the ${kind} stream with the muxer's default encoder (flv1/adpcm_swf) is not implemented`);
 if(codec!=='copy')unsupported(`Encoding for FLV output is not implemented: only stream copy is supported, not ${JSON.stringify(codec)}`);
}
/** The codec option that applies to an output stream: the last -c whose specifier matches. */
export function flvCodecFor(plan:Pick<FlvPlan,'codecs'>,kind:'video'|'audio'|'subtitle'|'data',ordinal:number,index:number):string|null{
 const letter=kind==='video'?'v':kind==='audio'?'a':kind==='subtitle'?'s':'d';let codec:string|null=null;
 for(const option of plan.codecs){
  const match=/^([vas])(?::(\d+))?$/.exec(option.spec);
  if(option.spec===''||match&&match[1]===letter&&(match[2]===undefined||Number(match[2])===ordinal)||/^\d+$/.test(option.spec)&&Number(option.spec)===index)codec=option.value;
 }
 return codec;
}
export {assertCopy as assertFlvCopy};

/**
 * The global metadata the muxer sees: the input's dictionary (av_dict_copy with AV_DICT_DONT_OVERWRITE into an empty
 * dictionary), creation_time, company_name, product_name and product_version removed, then mux.c's "encoder" set to
 * LIBAVFORMAT_IDENT (or removed under bitexact). Keys and values are byte strings.
 */
export function flvGlobalMetadata(input:readonly {readonly key:string;readonly value:string}[],bitexact:boolean):{key:string;value:string}[]{
 const dict=new OggDict();
 for(const entry of input)dict.set(entry.key,entry.value,16);
 for(const key of ['creation_time','company_name','product_name','product_version'])dict.set(key,null);
 dict.set('encoder',bitexact?null:FLV_LAVF_IDENT);
 // init_muxer also removes "encoder-*" keys.
 for(let at=0;at<dict.entries.length;){const key=dict.entries[at]!.key;if(byteStrcasecmp(key.slice(0,8),'encoder-')===0&&key.length>=8){dict.set(key,null);at=0;}else at++;}
 return dict.entries.map(entry=>({...entry}));
}

/** One output stream's CLI state from of_streamcopy to mux_fixup_ts (muxer time base 1/1000, AVFMT_TS_NONSTRICT). */
export interface FlvCopyClock {
 readonly kind:'video'|'audio';readonly inTb:Rational;
 /** Audio: codecpar sample_rate and av_get_audio_frame_duration2 (or frame_size) for av_rescale_delta. */
 readonly sampleRate:number;readonly frameDuration:(size:number)=>number;
 readonly last:{value:bigint|null};
 started:boolean;lastMuxDts:bigint|null;
}
export function createFlvCopyClock(kind:'video'|'audio',inTb:Rational,audio:{sampleRate:number;frameDuration:(size:number)=>number}={sampleRate:0,frameDuration:()=>0}):FlvCopyClock{
 return {kind,inTb,sampleRate:audio.sampleRate,frameDuration:audio.frameDuration,last:{value:null},started:false,lastMuxDts:null};
}
/**
 * of_streamcopy then mux_fixup_ts for one packet whose timestamps already carry the input ts_offset: null when the packet
 * is dropped before the first key packet, else its muxer timestamps and duration in 1/1000.
 */
export function flvCopyTimestamps(clock:FlvCopyClock,packet:{pts:bigint|null;dts:bigint|null;duration:bigint;key:boolean;size:number},estimate?:bigint):{pts:bigint|null;dts:bigint;duration:bigint}|null{
 if(!clock.started&&!packet.key)return null;
 clock.started=true;
 let pts=packet.pts,dts=packet.dts,duration:bigint;
 if(dts===null){
  if(estimate===undefined)unsupported('FLV stream copy of packets without a DTS is not implemented for this input');
  dts=rescaleQRounding(estimate!,US,clock.inTb,AV_ROUND_NEAR_INF);
 }else if(clock.kind==='audio')pts=dts;
 if(clock.kind==='audio'){
  dts=rescaleDelta(clock.inTb,dts,{num:1n,den:BigInt(clock.sampleRate)},clock.frameDuration(packet.size),clock.last,MS);pts=dts;
  duration=rescaleQRounding(packet.duration,clock.inTb,MS,AV_ROUND_NEAR_INF);
 }else{
  pts=pts===null?null:rescaleQRounding(pts,clock.inTb,MS,AV_ROUND_NEAR_INF|AV_ROUND_PASS_MINMAX);
  dts=rescaleQRounding(dts,clock.inTb,MS,AV_ROUND_NEAR_INF|AV_ROUND_PASS_MINMAX);
  // av_packet_rescale_ts rescales only a positive duration.
  duration=packet.duration>0n?rescaleQRounding(packet.duration,clock.inTb,MS,AV_ROUND_NEAR_INF):packet.duration;
 }
 const last=clock.lastMuxDts;
 if(pts!==null&&dts>pts){
  const c=(last??INT64_MIN)+1n,min=[pts,dts,c].reduce((x,y)=>x<y?x:y),max=[pts,dts,c].reduce((x,y)=>x>y?x:y);
  pts=dts=pts+dts+c-min-max;
 }
 // AVFMT_TS_NONSTRICT: a DTS may repeat the previous one.
 if(last!==null&&dts<last){
  if(pts!==null&&pts>=dts)pts=pts>last?pts:last;
  dts=last;
 }
 clock.lastMuxDts=dts;
 return {pts,dts,duration};
}

/** A packet in muxer order: `read` supplies its bytes. Timestamps and duration in 1/1000 before avoid_negative_ts. */
export interface FlvOrderedPacket {readonly stream:number;readonly pts:bigint|null;readonly dts:bigint;readonly duration:bigint;readonly key:boolean;readonly size:number;read():Promise<Uint8Array>|Uint8Array}
/** AVFormatContext max_interleave_delta (10 s). */
const MAX_INTERLEAVE_DELTA=10000000n;
/**
 * ff_interleave_packet_per_dts fed packets in demux order with every stream in 1/1000: ff_interleave_add_packet inserts a
 * packet after its stream's last buffered packet and then past every packet with a lower DTS (or an equal DTS and a lower
 * or equal stream index), so equal DTS values within a stream keep their order. The head is written while every stream
 * has a buffered packet or the max_interleave_delta condition holds; the trailer writes the rest in buffer order.
 */
export function interleaveFlv<T extends {readonly stream:number;readonly dts:bigint}>(packets:Iterable<T>,streams:number):T[]{
 if(!Number.isSafeInteger(streams)||streams<1)throw new RangeError('Invalid FLV interleave stream count');
 const out:T[]=[],buffer:T[]=[],buffered=new Array<number>(streams).fill(0);
 let active=0,head=0;
 for(const packet of packets){
  if(!Number.isInteger(packet.stream)||packet.stream<0||packet.stream>=streams)throw new RangeError('Invalid FLV interleave stream index');
  // Start after this stream's last buffered packet.
  let at=buffer.length;
  if(buffered[packet.stream]){for(at=buffer.length-1;at>=head&&buffer[at]!.stream!==packet.stream;at--);at++;}
  else at=head;
  while(at<buffer.length){const next=buffer[at]!;if(next.dts>packet.dts||next.dts===packet.dts&&packet.stream<next.stream)break;at++;}
  buffer.splice(at,0,packet);
  if(buffered[packet.stream]===0)active++;
  buffered[packet.stream]=buffered[packet.stream]!+1;
  while(active){
   let flush=active===streams;
   if(!flush){
    const top=buffer[head]!.dts*1000n;let delta:bigint|null=null;
    for(let i=0;i<streams;i++){
     if(!buffered[i])continue;
     let lastDts=0n;for(let k=buffer.length-1;k>=head;k--)if(buffer[k]!.stream===i){lastDts=buffer[k]!.dts;break;}
     const d=lastDts*1000n-top;if(delta===null||d>delta)delta=d;
    }
    flush=delta!==null&&delta>MAX_INTERLEAVE_DELTA;
   }
   if(!flush)break;
   const first=buffer[head++]!;buffered[first.stream]=buffered[first.stream]!-1;if(buffered[first.stream]===0)active--;out.push(first);
   if(head>4096){buffer.splice(0,head);head=0;}
  }
 }
 for(let i=head;i<buffer.length;i++)out.push(buffer[i]!);
 return out;
}

/** guess_pkt_duration for a packet without a duration (video: one frame of avg_frame_rate; audio: the frame duration). */
function guessDuration(stream:FlvMuxStream,packet:FlvOrderedPacket,audioFrame:(size:number)=>number):bigint{
 if(packet.duration<0n)return 0n;
 if(packet.duration)return packet.duration;
 if(stream.kind==='video'){
  const rate=stream.avgFrameRate;
  if(rate&&rate.num>0n&&rate.den>0n)return rescaleQRounding(1n,{num:rate.den,den:rate.num},MS,AV_ROUND_NEAR_INF);
  return 0n;
 }
 const frame=audioFrame(packet.size);
 return frame&&stream.sampleRate?rescaleQRounding(BigInt(frame),{num:1n,den:BigInt(stream.sampleRate)},MS,AV_ROUND_NEAR_INF):0n;
}
/** av_get_audio_frame_duration2 for the scoped audio codecs. */
export function flvAudioFrameDuration(stream:Pick<FlvMuxStream,'codec'|'sampleRate'|'channels'|'frameSize'>,size:number):number{
 switch(stream.codec){
  case 'mp3':return (stream.sampleRate??0)>0?((stream.sampleRate??0)<=24000?576:1152):0;
  // The frame_size fallback: 1024 after a decoder ran (the default here), 0 when find_stream_info decoded nothing.
  case 'aac':{const frame=stream.frameSize??1024;return frame>1&&size>0?frame:0;}
  case 'pcm_s16le':return size>0&&stream.channels?Math.floor(size/(2*stream.channels)):0;
  case 'pcm_u8':return size>0&&stream.channels?Math.floor(size/stream.channels):0;
  default:return 0;
 }
}

/**
 * The muxing layer after the output policy check and flv_init: a measuring pass over the ordered packets gives the final
 * duration and file size flv_write_trailer backfills, then the header, the packets (after handle_avoid_negative_ts and
 * guess_pkt_duration) and the trailer are written. Output is published only when every packet was written.
 */
export async function writeFlv(context:BackendContext,plan:Pick<FlvPlan,'output'|'overwrite'|'noOverwrite'|'flags'>,streams:readonly FlvMuxStream[],metadata:readonly {key:string;value:string}[],prepare:()=>Promise<readonly FlvOrderedPacket[]>):Promise<readonly string[]>{
 const maxWriteBytes=Math.max(4096,context.budget.maxBufferBytes);
 await assertOutputPolicy(context,plan.output.url,plan.overwrite,plan.noOverwrite);
 const muxerOptions={metadata,flags:plan.flags};
 let measure:FlvMuxer;
 try{measure=new FlvMuxer(streams,{...muxerOptions,final:null});}
 catch(error){
  if(error instanceof FlvMuxError){
   for(const line of error.logged)context.reportDiagnostic?.({code:'muxer-error',message:line});
   context.reportDiagnostic?.({code:'muxer-error',message:error.message});
   const reason=error.exitCode===EINVAL_EXIT?'Invalid argument':error.exitCode===INVALIDDATA_EXIT?'Invalid data found when processing input':'Function not implemented';
   throw new ExecutionError('invalid-data',`Could not write header (incorrect codec parameters ?): ${reason}`,{exitCode:error.exitCode});
  }
  throw error;
 }
 const packets=await prepare();
 const frames=streams.map(stream=>(size:number)=>flvAudioFrameDuration(stream,size));
 // handle_avoid_negative_ts (MAKE_NON_NEGATIVE): the first written packet has the smallest DTS of the buffered packets.
 const first=packets[0];const offset=first&&first.dts<0n?-first.dts:0n;
 const stamped=packets.map(packet=>({packet,pts:(packet.pts??packet.dts)+offset,dts:packet.dts+offset,duration:guessDuration(streams[packet.stream]!,packet,frames[packet.stream]!)}));
 const failure=(error:unknown):never=>{
  if(error instanceof FlvMuxError){context.reportDiagnostic?.({code:'muxer-error',message:error.message});throw new ExecutionError('invalid-data',`Error submitting a packet to the muxer: ${error.exitCode===EINVAL_EXIT?'Invalid argument':'Invalid data found when processing input'}`,{exitCode:error.exitCode});}
  throw error;
 };
 measure.header();
 try{for(const entry of stamped){context.signal.throwIfAborted();measure.packet(entry.packet.stream,entry.packet.size,entry.pts,entry.dts,entry.duration,entry.packet.key);}}
 catch(error){failure(error);}
 measure.trailer();
 const muxer=new FlvMuxer(streams,{...muxerOptions,final:{duration:measure.duration,fileSize:measure.bytes}});
 const group=await openOutputGroup(context.filesystem,[plan.output.url],plan.overwrite,context.signal),writer=group.writers[0]!;
 let pending:Uint8Array[]=[],pendingBytes=0;
 const flush=async(force:boolean)=>{
  if(!force&&pendingBytes<maxWriteBytes)return;
  const bytes=new Uint8Array(pendingBytes);let at=0;for(const chunk of pending){bytes.set(chunk,at);at+=chunk.length;}
  pending=[];pendingBytes=0;
  for(let start=0;start<bytes.length;start+=maxWriteBytes){context.signal.throwIfAborted();await writer.write(bytes.subarray(start,start+maxWriteBytes));}
 };
 const push=async(bytes:Uint8Array)=>{if(bytes.length){pending.push(bytes);pendingBytes+=bytes.length;}await flush(false);};
 try{
  await push(muxer.header());
  let reported=0;
  for(const entry of stamped){
   context.signal.throwIfAborted();
   const data=await entry.packet.read();
   if(data.length!==entry.packet.size)throw new ExecutionError('invalid-data','FLV packet size changed between passes');
   let bytes:Uint8Array;
   try{bytes=muxer.packet(entry.packet.stream,data,entry.pts,entry.dts,entry.duration,entry.packet.key);}catch(error){return failure(error);}
   for(;reported<muxer.warnings.length;reported++)context.reportDiagnostic?.({code:'muxer-warning',message:muxer.warnings[reported]!});
   await push(bytes);
  }
  await push(muxer.trailer());
  await flush(true);
  if(muxer.bytes!==measure.bytes||muxer.duration!==measure.duration)throw new ExecutionError('invalid-data','FLV output changed between the measuring and writing passes');
  context.signal.throwIfAborted();await writer.commit();await group.commit();return [plan.output.url];
 }catch(error){
  if(error instanceof OutputGroupError)throw error;
  try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('FLV output cleanup failed',group.effects(),error,[cleanup]);}
  throw error;
 }
}

/** The decoder-reported AAC parameters find_stream_info exports after decoding the first packet (CAP_CHANNEL_CONF). */
function aacDecodedParameters(extradata:Uint8Array,sampleRate:number,first:Uint8Array|null):{sampleRate:number;channels:number;channelMask:bigint}{
 let decoder:AacDecoder;
 try{decoder=new AacDecoder({extradata,sampleRate,channels:0});}
 catch(error){if(error instanceof AacError)return unsupported(`FLV copy of this AAC stream is not implemented: its decoder parameters are not modeled (${error.message})`);throw error;}
 if(first){
  try{decoder.decode(first);}
  catch(error){if(error instanceof AacError)return unsupported(`FLV copy of this AAC stream is not implemented: the first frame, which find_stream_info decodes, is not (${error.message})`);throw error;}
 }
 // A layout without a native mask would be written in its custom or unspecified order, which is not modeled.
 if(!decoder.channelMask)unsupported('FLV copy of AAC whose decoder layout has no native channel mask is not implemented');
 return {sampleRate:decoder.sampleRate,channels:decoder.channels,channelMask:decoder.channelMask};
}

/** MP4/MOV input (declared mp4/mov/m4a or ftyp first): H.264 and AAC stream copy. */
export async function executeFlvMp4(command:ParsedCommand,context:BackendContext,accepted?:ReadHandle):Promise<readonly string[]>{
 const plan=preflightFlvOutput(command),input=plan.input;
 for(const map of plan.maps)if(!validMp4Map(map))unsupported('Unsupported MP4 mapping: '+map);
 for(const option of plan.codecs)if(/^s/.test(option.spec))unsupported('Subtitle codec options are not implemented for MP4 input');
 const maxIndexBytes=Math.floor(context.budget.maxResidentBytes/8),maxSamples=Math.min(1048576,Math.floor(maxIndexBytes/128));
 if(maxSamples<1||maxIndexBytes<1024)throw new ExecutionError('resource-budget','MP4 indexing budget is too small');
 context.signal.throwIfAborted();
 const handle=accepted??await context.filesystem.openRead(input.url);
 const source:Mp4Input=await openMp4Input(handle,{maxReadBytes:context.budget.maxBufferBytes,maxMoovBytes:maxIndexBytes,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxSamples,maxTracks:64,maxBoxes:Math.max(64,maxSamples*8),maxDepth:32,signal:context.signal,aacConfiguration:adtsAacConfiguration});
 const audioStreams=new Map(source.info.tracks.filter(track=>track.type==='audio').map(track=>[track.index,adtsAudioStream(track)]));
 const metadata=source.info.metadata;
 if(metadata?.userData==='other')unsupported('MP4 user data metadata (udta/meta items other than one encoder string) is not implemented for FLV output: Native writes it into onMetaData');
 if(source.info.tracks.some(track=>track.kindDisposition==='unreadable'))unsupported('MP4 track kind boxes (udta/kind) that mov.c rejects or this reader cannot walk are not implemented for FLV output');
 const selected=plan.maps.length?selectMp4Tracks(source.info.tracks,plan.maps,maxSamples,plan.video,plan.audio):[...(plan.video?automaticMp4Video(source.info.tracks,maxSamples,context.budget.maxBufferBytes):[]),...(plan.audio?(audioStreams.size>1?selectAdtsAudioAutomatically(source.info.tracks,maxSamples):selectMp4Tracks(source.info.tracks,[],maxSamples,false,true)):[])];
 if(!selected.length)throw einval('Output file does not contain any stream');
 const selectedInfo=selected.map((track,index)=>({...track,index}));
 for(const track of selectedInfo){let codec:string|null=null;for(const option of plan.codecs)if(matchesMp4Track(track,option.spec,selectedInfo))codec=option.value;assertCopy(codec,track.type);}
 if(selected.filter(track=>track.type==='video').length>1||selected.filter(track=>track.type==='audio').length>1)unsupported('FLV output of more than one video or audio stream (enhanced FLV multitrack) is not implemented');
 const bitRate=(track:Mp4TrackInfo)=>{try{return streamBitRate(track);}catch(error){if(error instanceof FFprobeRefusal)return unsupported(`FLV onMetaData data rate: ${error.message}`);throw error;}};
 const streams:FlvMuxStream[]=[],clocks:ReturnType<typeof createFlvCopyClock>[]=[],parsers:(H264ParserKeyFrames|null)[]=[];
 for(const track of selected){
  if(track.type==='video'){
   if(!['avc1','avc3'].includes(track.codecTag))unsupported(`FLV copy of MP4 video ${JSON.stringify(track.codecTag)} is not implemented; only H.264 (avc1/avc3) is (HEVC, AV1 and VP9 need enhanced FLV)`);
   const extradata=readMp4AvcConfiguration(track,context.budget.maxBufferBytes,64,context.signal);
   if(extradata.length<=6||extradata[0]!==1||!(extradata[5]!&31))unsupported('FLV copy needs an avcC record with an SPS');
   const spsLength=extradata[6]!<<8|extradata[7]!;
   let sps;try{sps=inspectH264Sps(extradata.subarray(8,8+spsLength),context.budget.maxBufferBytes);}catch(error){return unsupported(`FLV copy needs the decoder-reported dimensions of the avcC SPS: ${error instanceof Error?error.message:String(error)}`);}
   let avgFrameRate:{num:bigint;den:bigint}|null=null;
   if(track.sttsDuration&&track.sampleCount>0n){const rate=reduceBoundedRational(track.timeBase.den*track.sampleCount,track.sttsDuration);avgFrameRate={num:rate.num,den:rate.den};}
   streams.push({kind:'video',codec:'h264',extradata,bitRate:bitRate(track),width:sps.width,height:sps.height,avgFrameRate});
   clocks.push(createFlvCopyClock('video',track.timeBase));
   try{parsers.push(new H264ParserKeyFrames(extradata));}catch(error){throw error instanceof H264ParserRefusal?new ExecutionError('unsupported-command',error.message):error;}
   continue;
  }
  const audio=audioStreams.get(track.index)!;
  if(audio.codec!=='aac')return unsupported(`FLV copy of MP4 audio ${JSON.stringify(track.codecTag)} other than AAC is not implemented`);
  if(audio.sampleRate<=0)throw einval('sample rate not set');
  if(!audio.extradata?.length)unsupported('FLV copy of AAC without an AudioSpecificConfig (aac_seq_header_detect) is not implemented');
  let firstPacket:Uint8Array|null=null;
  for await(const packet of source.packets(track.index,0n,1n))firstPacket=packet.data;
  const parameters=aacDecodedParameters(audio.extradata!,audio.sampleRate,firstPacket);
  streams.push({kind:'audio',codec:'aac',extradata:audio.extradata!,bitRate:bitRate(track),sampleRate:parameters.sampleRate,channels:parameters.channels,channelMask:parameters.channelMask});
  clocks.push(createFlvCopyClock('audio',track.timeBase,{sampleRate:parameters.sampleRate,frameDuration:size=>flvAudioFrameDuration({codec:'aac'},size)||1024}));
  parsers.push(null);
 }
 // The input's global metadata in mov.c's order: the ftyp brands, the mvhd creation time (removed by the CLI) and the udta encoder.
 const cString=(bytes:Uint8Array)=>{const end=bytes.indexOf(0);let text='';for(const byte of end<0?bytes:bytes.subarray(0,end))text+=String.fromCharCode(byte);return text;};
 const inputMetadata:{key:string;value:string}[]=[];
 if(metadata?.ftyp){inputMetadata.push({key:'major_brand',value:cString(metadata.ftyp.majorBrand)},{key:'minor_version',value:String(metadata.ftyp.minorVersion)},{key:'compatible_brands',value:cString(metadata.ftyp.compatibleBrands)});}
 if(metadata?.creationTime)inputMetadata.push({key:'creation_time',value:'-'});
 if(metadata?.encoder)inputMetadata.push({key:'encoder',value:cString(metadata.encoder)});
 const maxFrameBytes=Math.floor(context.budget.maxResidentBytes/2);
 const prepare=async():Promise<readonly FlvOrderedPacket[]>=>{
  const clockSource=await prepareMp4CopyClock(source,{selectedTracks:selected.map(track=>track.index),maxSamples,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxFrameBytes,signal:context.signal});
  const view=mapped(clockSource,selected,maxSamples);
  const entries:{stream:number;sample:bigint;pts:bigint|null;dts:bigint;duration:bigint;key:boolean;size:number}[]=[];
  try{
   for await(const packet of view.interleavedPackets()){
    context.signal.throwIfAborted();
    const index=packet.streamIndex,stream=streams[index]!;let key:boolean;
    if(packet.flags&~5)unsupported('FLV copy of flagged MP4 samples is not implemented');
    if(stream.kind==='video'){if(!packet.data.length)continue;key=parsers[index]!.keyFrame(packet.data);}
    else key=(packet.flags&1)!==0;
    if(packet.dts===null)unsupported('FLV copy of MP4 samples without timestamps is not implemented');
    const stamp=flvCopyTimestamps(clocks[index]!,{pts:packet.pts,dts:packet.dts,duration:packet.duration??0n,key,size:packet.data.length});
    if(!stamp)continue;
    if(stream.codec==='aac'&&packet.data.length>2&&((packet.data[0]!<<8|packet.data[1]!)&0xfff0)===0xfff0)unsupported('An MP4 AAC packet that starts like an ADTS header (which mux.c would send through aac_adtstoasc) is not implemented for FLV output');
    if((entries.length+1)*64>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','FLV packet index exceeds the resident budget');
    // prepare_input_packet: audio codecs are intra-only (always key).
    entries.push({stream:index,sample:packet.sampleIndex,pts:stamp.pts,dts:stamp.dts,duration:stamp.duration,key:stream.kind==='audio'?true:key,size:packet.data.length});
   }
  }catch(error){throw error instanceof H264ParserRefusal?new ExecutionError('unsupported-command',error.message):error;}
  return interleaveFlv(entries,streams.length).map(entry=>({stream:entry.stream,pts:entry.pts,dts:entry.dts,duration:entry.duration,key:entry.key,size:entry.size,read:async()=>{for await(const packet of view.packets(entry.stream,entry.sample,1n))return packet.data;throw new ExecutionError('invalid-data','MP4 sample vanished during FLV copy');}}));
 };
 return writeFlv(context,plan,streams,flvGlobalMetadata(inputMetadata,plan.bitexact),prepare);
}

const byteString=(bytes:Uint8Array)=>{let text='';for(let i=0;i<bytes.length;i+=8192)text+=String.fromCharCode(...bytes.subarray(i,i+8192));return text;};
/** The mp3 demuxer's single MPEG audio stream (MP3 files, declared or probed by the caller). */
export async function executeFlvMp3(command:ParsedCommand,context:BackendContext,probed:ReadHandle,accepted:Mp3Info):Promise<readonly string[]>{
 const plan=preflightFlvOutput(command),input=plan.input;
 for(const map of plan.maps)if(!['0','0:0','0:a','0:a:0','0?','0:a?','0:a:0?','0:0?'].includes(map))unsupported('Unsupported MP3 mapping for FLV output: '+map);
 if(!plan.audio)throw einval('Output file does not contain any stream');
 assertCopy(flvCodecFor(plan,'audio',0,0),'audio');
 const reader:ReadHandle=Object.freeze({size:probed.size,readAt:probed.readAt.bind(probed)});
 let opened:Awaited<ReturnType<typeof openMp3>>;
 try{opened=await openMp3(reader,{maxReadBytes:Math.min(65536,context.budget.maxBufferBytes),signal:context.signal,url:input.url,maxTagBytes:Math.min(16<<20,context.budget.maxResidentBytes)});}
 catch(error){if(error instanceof Mp3DemuxError)throw new ExecutionError(error.code==='unsupported'?'unsupported-command':error.code==='resource-limit'?'resource-budget':'invalid-data',error.message);throw error;}
 const info=opened.info;
 if(info.dataOffset!==accepted.dataOffset||info.codec!==accepted.codec||info.sampleRate!==accepted.sampleRate||info.channels!==accepted.channels)throw new ExecutionError('invalid-data','MPEG audio metadata changed between probe and copy');
 if(info.codec!=='mp3')unsupported(`FLV copy of MPEG audio layer ${info.layer} is not implemented (FLV stores MP3 only; Native refuses ${info.codec})`);
 if(info.bitRate===null)unsupported('FLV onMetaData audiodatarate of a VBR MP3 without a Xing/VBRI size (the parser-averaged bit rate) is not implemented');
 if(info.channels!==1&&info.channels!==2)unsupported('FLV copy of MP3 other than mono or stereo is not implemented');
 const stream:FlvMuxStream={kind:'audio',codec:'mp3',extradata:null,bitRate:BigInt(info.bitRate!),sampleRate:info.sampleRate,channels:info.channels};
 const frame=flvAudioFrameDuration(stream,1),clock=createFlvCopyClock('audio',info.timeBase,{sampleRate:info.sampleRate,frameDuration:()=>frame});
 const offset=-rescaleQRounding(info.formatStartTimeUs,US,info.timeBase,AV_ROUND_NEAR_INF);
 const metadata=flvGlobalMetadata(info.tagBytes.map(([key,value])=>({key:byteString(key),value:byteString(value)})),plan.bitexact);
 const prepare=async():Promise<readonly FlvOrderedPacket[]>=>{
  const out:FlvOrderedPacket[]=[];let resident=0;
  try{
   for await(const packet of opened.packets()){
    context.signal.throwIfAborted();
    if(packet.data.length>context.budget.maxBufferBytes)throw new ExecutionError('resource-budget','MPEG audio packet exceeds the buffer budget');
    resident+=packet.data.length+64;if(resident>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','FLV MP3 copy exceeds the resident budget');
    const stamp=flvCopyTimestamps(clock,{pts:packet.pts+offset,dts:packet.pts+offset,duration:packet.duration,key:true,size:packet.data.length});
    if(!stamp)continue;
    const data=packet.data;
    out.push({stream:0,pts:stamp.pts,dts:stamp.dts,duration:stamp.duration,key:true,size:data.length,read:()=>data});
   }
  }catch(error){if(error instanceof Mp3DemuxError)throw new ExecutionError(error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}
  return out;
 };
 return writeFlv(context,plan,[stream],metadata,prepare);
}
