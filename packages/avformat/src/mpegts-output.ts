// SPDX-License-Identifier: LGPL-2.1-or-later
// Stream copy into the MPEG-TS muxer (./mpegts-mux.ts) as the pinned FFmpeg 9.0.2 CLI drives it
// (946fcce07b6dcd0331c8cc609192aeff5e1924f8): av_guess_format for -f mpegts and the ts/m2t/m2ts/mts extensions
// (libavformat/mpegtsenc.c ff_mpegts_muxer, m2ts_mode from av_match_ext), fftools/ffmpeg_mux_init.c stream selection
// (map_auto_video/map_auto_audio; no automatic subtitle or data streams for a muxer without default codecs of those
// types), streamcopy_init (avg_frame_rate), the -muxdelay default max_delay of 0.7 s, fftools/ffmpeg_demux.c ts_offset,
// fftools/ffmpeg_mux.c of_streamcopy and mux_fixup_ts (av_rescale_delta for audio copy, the invalid and non-monotonic
// DTS repairs without AVFMT_TS_NONSTRICT), libavutil/mathematics.c av_rescale_delta, and libavformat/mux.c
// (prepare_input_packet's intra-only key flag, check_bitstream with AVFMT_FLAG_AUTO_BSF, ff_interleave_packet_per_dts and
// handle_avoid_negative_ts in its MAKE_NON_NEGATIVE mode). See ../NOTICE-MPEGTS-MUXER.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {rescaleQRounding,reduceBoundedRational,AV_ROUND_DOWN,AV_ROUND_UP,AV_ROUND_NEAR_INF,AV_ROUND_PASS_MINMAX} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {H264BitstreamFilterError,H264Mp4ToAnnexB,H264ParserKeyFrames,H264ParserRefusal,inspectH264Sps,mpeg4audioGetConfig,Mpeg4AudioConfigError} from '@edge-ffmpeg/avcodec';
import {adtsConfigFromExtradata,adtsFrameHeader,AdtsMuxError,openMp3,Mp3DemuxError} from '@edge-ffmpeg/containers';
import type {Mp3Info,Mp4Input,Mp4TrackInfo} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {outputFormatFlags} from './h264-raw-output.js';
import {openMp4Input} from './open-mp4-input.js';
import {prepareMp4CopyClock} from './mp4-copy-clock.js';
import {mapped} from './mp4-copy.js';
import {readMp4AvcConfiguration} from './mp4-avc.js';
import {selectMp4Tracks,validMp4Map,matchesMp4Track} from './mp4-selection.js';
import {adtsAacConfiguration,adtsAudioStream,selectAdtsAudioAutomatically} from './adts-output.js';
import {createTimestampFixer,openInput as openMpegTsInput,probeMpegTsInput,selectStreams,translateMpegTsError} from './mpegts-input-cli.js';
import type {TsStreamInfo} from './mpegts-input-demux.js';
import {audioFrameDuration,MPEGTS_ENOMEM_EXIT,MpegTsMuxer,MpegTsMuxError,mpegTsNeedsMp4ToAnnexB} from './mpegts-mux.js';
import type {MpegTsMuxStream} from './mpegts-mux.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** AVERROR(EINVAL) and AVERROR_INVALIDDATA as ffmpeg exit statuses. */
const EINVAL_EXIT=234,INVALIDDATA_EXIT=183;
const einval=(message:string)=>new ExecutionError('invalid-arguments',message,{exitCode:EINVAL_EXIT});
const MUX_FAILURE='Error submitting a packet to the muxer: Invalid data found when processing input';
const TB90K:Rational=Object.freeze({num:1n,den:90000n}),US:Rational=Object.freeze({num:1n,den:1000000n});
const INT64_MIN=-(1n<<63n);
/** -muxdelay 0.7 (ffmpeg_mux_init.c: oc->max_delay = (int)(mux_max_delay * AV_TIME_BASE)). */
const MAX_DELAY=700000n;
type File=ParsedCommand['outputs'][number];
const formatOf=(file:{readonly options:readonly {readonly name:string;readonly value:string|null}[]})=>file.options.filter(option=>option.name==='-f').at(-1)?.value??null;

/**
 * The muxer av_guess_format picks for an output: 'mpegts' for -f mpegts or a .ts/.m2t/.mts name, 'm2ts' when mpegts_init
 * would switch to m2ts_mode (the name ends in .m2ts), null for another muxer. av_match_ext is case-insensitive.
 */
export function mpegTsOutputFormat(file:File):'mpegts'|'m2ts'|null{
 const format=formatOf(file);
 if(format!==null&&format!=='mpegts')return null;
 if(format===null&&!/\.(ts|m2t|m2ts|mts)$/i.test(file.url))return null;
 return /\.m2ts$/i.test(file.url)?'m2ts':'mpegts';
}
/** Some output resolves to the mpegts muxer. */
export function mpegTsOutputRequested(command:ParsedCommand):boolean{return command.outputs.some(file=>mpegTsOutputFormat(file)!==null);}

/** The input family of a request: the declared demuxer, or null for an undeclared input probed by the caller. */
export type MpegTsInputFamily='mp4'|'mpegts'|'mp3';
export interface MpegTsPlan {
 readonly input:ParsedCommand['inputs'][number];readonly output:File;
 readonly declared:MpegTsInputFamily|null;
 readonly overwrite:boolean;readonly noOverwrite:boolean;readonly maps:readonly string[];
 /** -c/-codec/-vcodec/-acodec in command order; `spec` is the stream specifier ('' for none). */
 readonly codecs:readonly {readonly spec:string;readonly value:string}[];
 readonly video:boolean;readonly audio:boolean;readonly subtitle:boolean;readonly data:boolean;
 /** AVFMT_FLAG_AUTO_BSF after the output -fflags. */
 readonly autoBsf:boolean;
 /** The output muxer named in the stream copy refusals (MPEG-TS by default; the program stream route reuses these readers). */
 readonly muxerLabel?:string;
}
/** The mpegts muxer AVOptions and the muxing options that change its output; all are refused. */
const MUXER_OPTIONS=/^-(mpegts_\w+|muxrate|pes_payload_size|pcr_period|pat_period|sdt_period|nit_period|tables_version|omit_video_pes_length|muxdelay|muxpreload|max_interleave_delta|avoid_negative_ts|output_ts_offset|flush_packets|max_delay)$/;

/** Every refusal that needs no I/O, before the input is opened or probed. */
export function preflightMpegTsOutput(command:ParsedCommand):MpegTsPlan{
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('MPEG-TS output requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!,kind=mpegTsOutputFormat(output);
 if(kind===null)unsupported('MPEG-TS output requires -f mpegts or a .ts/.m2t/.mts output');
 if(kind==='m2ts')unsupported('M2TS output (m2ts_mode, selected by the .m2ts extension) is not implemented; use a .ts name');
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/')unsupported('MPEG-TS stream copy requires absolute virtual paths (pipe output is not a virtual file)');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('MPEG-TS input/output paths must differ');
 let overwrite=false,noOverwrite=false,video=true,audio=true,subtitle=true,data=true,flags=outputFormatFlags('autobsf','mpegts');
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name!=='-hide_banner')unsupported('Unsupported MPEG-TS stream copy global option: '+option.name);
 }
 const declaredFormat=formatOf(input);let declared:MpegTsInputFamily|null=null;
 if(declaredFormat!==null){
  if(['mp4','mov','m4a'].includes(declaredFormat))declared='mp4';
  else if(declaredFormat==='mpegts')declared='mpegts';
  else if(declaredFormat==='mp3')declared='mp3';
  else unsupported(`MPEG-TS output is implemented for stream copy from MP4/MOV, MPEG-TS and MP3 inputs only, not -f ${declaredFormat}`);
 }
 for(const option of input.options){
  if(option.name==='-f'||option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))continue;
  if(['-ss','-sseof','-t','-to','-itsoffset'].includes(option.name))unsupported('Input time selection and offsets are not implemented for MPEG-TS stream copy');
  unsupported('Unsupported MPEG-TS stream copy input option: '+option.name);
 }
 const maps:string[]=[],codecs:{spec:string;value:string}[]=[];
 for(const option of output.options){
  const codec=/^-(?:c|codec)(?::(.+))?$/.exec(option.name);
  if(codec){if(codec[1]!==undefined&&!/^(\d+|[vas](?::\d+)?)$/.test(codec[1]))unsupported(`Unsupported codec stream specifier for MPEG-TS output: ${codec[1]}`);codecs.push({spec:codec[1]??'',value:option.value??''});}
  else if(option.name==='-vcodec')codecs.push({spec:'v',value:option.value??''});
  else if(option.name==='-acodec')codecs.push({spec:'a',value:option.value??''});
  else if(option.name==='-map'){if(maps.length>=64)unsupported('MPEG-TS map limit exceeded');maps.push(option.value??'');}
  else if(option.name==='-vn')video=false;else if(option.name==='-an')audio=false;
  else if(option.name==='-sn')subtitle=false;else if(option.name==='-dn')data=false;
  else if(option.name==='-f'){if(option.value!=='mpegts')unsupported('MPEG-TS stream copy requires -f mpegts');}
  else if(option.name==='-bitexact')continue;
  else if(option.name==='-fflags')flags=outputFormatFlags(option.value??'','mpegts');
  else if(/^-hls_/.test(option.name))unsupported(`HLS options (${option.name}) belong to the hls muxer (-f hls) and are not implemented for MPEG-TS output`);
  else if(MUXER_OPTIONS.test(option.name))unsupported(`MPEG-TS muxer option ${option.name} is not implemented: only the default muxer options are`);
  else unsupported('Unsupported MPEG-TS stream copy output option: '+option.name);
 }
 return {input,output,declared,overwrite,noOverwrite,maps,codecs,video,audio,subtitle,data,autoBsf:(flags&0x200000)!==0};
}

/** The codec option that applies to an output stream: the last -c whose specifier matches (type, type:ordinal or input index). */
function codecFor(plan:MpegTsPlan,kind:'video'|'audio'|'subtitle'|'data',ordinal:number,index:number):string|null{
 const letter=kind==='video'?'v':kind==='audio'?'a':kind==='subtitle'?'s':'d';let codec:string|null=null;
 for(const option of plan.codecs){
  const match=/^([vas])(?::(\d+))?$/.exec(option.spec);
  if(option.spec===''||match&&match[1]===letter&&(match[2]===undefined||Number(match[2])===ordinal)||/^\d+$/.test(option.spec)&&Number(option.spec)===index)codec=option.value;
 }
 return codec;
}
/** Encoder selection: every selected stream must be copied (the default mpeg2video/mp2 encoders and all others are not ported). */
function assertCopy(codec:string|null,kind:string,label='MPEG-TS'):void{
 if(codec===null)unsupported(`${label} output requires stream copy (-c copy): encoding the ${kind} stream with the muxer's default encoder is not implemented`);
 if(codec!=='copy')unsupported(`Encoding for ${label} output is not implemented: only stream copy is supported, not ${JSON.stringify(codec)}`);
}

/** av_rescale_delta: audio copy timestamps rescaled through the sample clock `fsTb`, tracking `last` in fsTb. */
export function rescaleDelta(inTb:Rational,inTs:bigint,fsTb:Rational,duration:number,last:{value:bigint|null},outTb:Rational):bigint{
 const q=(value:bigint,from:Rational,to:Rational,rnd:number)=>rescaleQRounding(value,from,to,rnd);
 if(last.value===null||!duration||inTb.num*outTb.den<=outTb.num*inTb.den){
  last.value=q(inTs,inTb,fsTb,AV_ROUND_NEAR_INF)+BigInt(duration);
  return q(inTs,inTb,outTb,AV_ROUND_NEAR_INF);
 }
 const a=q(2n*inTs-1n,inTb,fsTb,AV_ROUND_DOWN)>>1n,b=(q(2n*inTs+1n,inTb,fsTb,AV_ROUND_UP)+1n)>>1n;
 if(last.value<2n*a-b||last.value>2n*b-a){
  last.value=q(inTs,inTb,fsTb,AV_ROUND_NEAR_INF)+BigInt(duration);
  return q(inTs,inTb,outTb,AV_ROUND_NEAR_INF);
 }
 const current=last.value<a?a:last.value>b?b:last.value;
 last.value=current+BigInt(duration);
 return q(current,fsTb,outTb,AV_ROUND_NEAR_INF);
}

/** One output stream's CLI state from of_streamcopy to mux_fixup_ts. */
interface CopyClock {
 readonly kind:'video'|'audio';readonly inTb:Rational;
 /** Audio: the av_rescale_delta sample clocks to try (codecpar sample rate and frame size); all must agree. */
 readonly audio:readonly {readonly sampleRate:number;readonly duration:(size:number)=>number;readonly last:{value:bigint|null}}[];
 started:boolean;lastMuxDts:bigint|null;
}
function createCopyClock(kind:'video'|'audio',inTb:Rational,audio:readonly {sampleRate:number;duration:(size:number)=>number}[]=[]):CopyClock{
 return {kind,inTb,audio:audio.map(clock=>({...clock,last:{value:null}})),started:false,lastMuxDts:null};
}
/**
 * of_streamcopy then mux_fixup_ts for one packet whose timestamps already carry the input ts_offset: null when the packet
 * is dropped before the first key packet, else its muxer timestamps in 1/90000. `estimate` is the demuxer's dts_est in
 * AV_TIME_BASE units for a packet without a DTS.
 */
function copyTimestamps(clock:CopyClock,packet:{pts:bigint|null;dts:bigint|null;key:boolean;size:number},estimate?:bigint):{pts:bigint|null;dts:bigint}|null{
 if(!clock.started&&!packet.key)return null;
 clock.started=true;
 let pts=packet.pts,dts=packet.dts;
 if(dts===null){
  if(estimate===undefined)unsupported('MPEG-TS stream copy of packets without a DTS is not implemented for this input');
  dts=rescaleQRounding(estimate!,US,clock.inTb,AV_ROUND_NEAR_INF);
 }else if(clock.kind==='audio')pts=dts;
 if(clock.kind==='audio'){
  let result:bigint|null=null;
  for(const candidate of clock.audio){
   const value=rescaleDelta(clock.inTb,dts,{num:1n,den:BigInt(candidate.sampleRate)},candidate.duration(packet.size),candidate.last,TB90K);
   if(result!==null&&value!==result)unsupported('The MPEG-TS audio timestamps depend on the AAC frame size or sample rate the AAC decoder reports, which is not decoded here');
   result=value;
  }
  dts=result!;pts=dts;
 }else{
  pts=pts===null?null:rescaleQRounding(pts,clock.inTb,TB90K,AV_ROUND_NEAR_INF|AV_ROUND_PASS_MINMAX);
  dts=rescaleQRounding(dts,clock.inTb,TB90K,AV_ROUND_NEAR_INF|AV_ROUND_PASS_MINMAX);
 }
 // mpegts has no AVFMT_TS_NONSTRICT: a DTS must exceed the previous one.
 const last=clock.lastMuxDts;
 if(pts!==null&&dts>pts){
  const c=(last??INT64_MIN)+1n,min=[pts,dts,c].reduce((x,y)=>x<y?x:y),max=[pts,dts,c].reduce((x,y)=>x>y?x:y);
  pts=dts=pts+dts+c-min-max;
 }
 if(last!==null&&dts<last+1n){
  const bound=last+1n;
  if(pts!==null&&pts>=dts)pts=pts>bound?pts:bound;
  dts=bound;
 }
 clock.lastMuxDts=dts;
 return {pts,dts};
}

/**
 * A packet in muxer order: `read` supplies its bytes, `key` its AV_PKT_FLAG_KEY as it reaches the muxer, `duration` its
 * pkt->duration in 1/90000 after mux_fixup_ts (before mux.c guess_pkt_duration) where the input family provides one.
 */
export interface MpegTsOrderedPacket {readonly stream:number;readonly pts:bigint|null;readonly dts:bigint;readonly key:boolean;readonly duration?:bigint;read():Promise<Uint8Array>|Uint8Array}
/** The muxing layer an input family hands its streams and packets to: writeMpegTs, or the segment muxer wrapping it. */
export type MpegTsWriter=typeof writeMpegTs;
/** Another muxer driving the mpegts muxer (the segment muxer): its MPEG-TS plan and its writer replace the defaults. */
export interface MpegTsRoute {readonly plan:MpegTsPlan;readonly write:MpegTsWriter}
/** AVFormatContext max_interleave_delta (options_table.h default 10 s; the ffmpeg CLI keeps it). */
const MAX_INTERLEAVE_DELTA=10000000n;
/**
 * ff_interleave_packet_per_dts (mux.c) fed the packets in arrival (demux) order, each stream's DTS strictly increasing in
 * 1/90000: ff_interleave_add_packet keeps the buffer sorted by DTS, then the lower stream index. After each packet the head
 * is written while every one of the `streams` streams has a buffered packet, or while the newest buffered DTS of some
 * stream is more than max_interleave_delta past the head's DTS (both in AV_TIME_BASE units, av_rescale_q rounding to
 * nearest); av_write_trailer then writes the rest in buffer order.
 */
export function interleaveByDts<T extends {readonly stream:number;readonly dts:bigint}>(packets:readonly T[],streams:number):T[]{
 if(!Number.isSafeInteger(streams)||streams<1)throw new RangeError('Invalid MPEG-TS interleave stream count');
 const out:T[]=[],heap:T[]=[],buffered=new Array<number>(streams).fill(0),last=new Array<bigint>(streams).fill(0n);
 const before=(a:T,b:T)=>a.dts<b.dts||a.dts===b.dts&&a.stream<b.stream;
 const push=(packet:T)=>{heap.push(packet);for(let i=heap.length-1;i>0;){const parent=(i-1)>>1;if(!before(heap[i]!,heap[parent]!))break;[heap[i],heap[parent]]=[heap[parent]!,heap[i]!];i=parent;}};
 const pop=():T=>{
  const top=heap[0]!,tail=heap.pop()!;
  if(heap.length){heap[0]=tail;for(let i=0;;){const l=2*i+1,r=l+1;let m=i;if(l<heap.length&&before(heap[l]!,heap[m]!))m=l;if(r<heap.length&&before(heap[r]!,heap[m]!))m=r;if(m===i)break;[heap[i],heap[m]]=[heap[m]!,heap[i]!];i=m;}}
  buffered[top.stream]=buffered[top.stream]!-1;return top;
 };
 // av_rescale_q(dts, 1/90000, AV_TIME_BASE_Q) with AV_ROUND_NEAR_INF.
 const microseconds=(dts:bigint)=>{const n=dts*100n,abs=n<0n?-n:n,q=(abs+4n)/9n;return n<0n?-q:q;};
 let active=0;
 for(const packet of packets){
  if(!Number.isInteger(packet.stream)||packet.stream<0||packet.stream>=streams)throw new RangeError('Invalid MPEG-TS interleave stream index');
  if(buffered[packet.stream]===0)active++;
  buffered[packet.stream]=buffered[packet.stream]!+1;last[packet.stream]=packet.dts;push(packet);
  while(active){
   let flush=active===streams;
   if(!flush){
    const top=microseconds(heap[0]!.dts);let delta:bigint|null=null;
    for(let i=0;i<streams;i++)if(buffered[i]){const d=microseconds(last[i]!)-top;if(delta===null||d>delta)delta=d;}
    flush=delta!==null&&delta>MAX_INTERLEAVE_DELTA;
   }
   if(!flush)break;
   const head=pop();if(buffered[head.stream]===0)active--;out.push(head);
  }
 }
 while(heap.length)out.push(pop());
 return out;
}

/**
 * The muxing layer for stream copy, after the output policy check and mpegts_init (with the nested adts muxers): check_bitstream (h264_mp4toannexb on the first H.264 packet when AVFMT_FLAG_AUTO_BSF
 * is set) in each stream's packet order, handle_avoid_negative_ts on the first written packet, then the muxer. Output is
 * published only when every packet was written.
 */
export async function writeMpegTs(context:BackendContext,plan:MpegTsPlan,streams:readonly MpegTsMuxStream[],prepare:()=>Promise<AsyncIterable<MpegTsOrderedPacket>|Iterable<MpegTsOrderedPacket>>,metadata:{serviceName?:Uint8Array|null;serviceProvider?:Uint8Array|null;refusalAfterInit?:string|null;m2ts?:boolean}={}):Promise<readonly string[]>{
 const maxWriteBytes=Math.max(4096,context.budget.maxBufferBytes),maxOutputBytes=Math.max(1,Math.floor(context.budget.maxResidentBytes/4));
 // The output is opened (and its overwrite policy checked) before avformat_write_header runs mpegts_init.
 await assertOutputPolicy(context,plan.output.url,plan.overwrite,plan.noOverwrite);
 let muxer:MpegTsMuxer;
 try{muxer=new MpegTsMuxer(streams,{maxDelay:MAX_DELAY,maxPendingBytes:Math.max(188*64,maxWriteBytes*2),serviceName:metadata.serviceName??null,serviceProvider:metadata.serviceProvider??null,m2ts:metadata.m2ts??false});}
 catch(error){
  if(error instanceof MpegTsMuxError){
   if(error.logged)context.reportDiagnostic?.({code:'muxer-error',message:error.message});
   // of_write_header's "Could not write header" with av_err2str of the mpegts_init status.
   const reason=error.exitCode===INVALIDDATA_EXIT?'Invalid data found when processing input':error.exitCode===MPEGTS_ENOMEM_EXIT?'Cannot allocate memory':null;
   throw new ExecutionError('invalid-data',reason===null?error.message:`Could not write header (incorrect codec parameters ?): ${reason}`,{exitCode:error.exitCode});
  }
  throw error;
 }
 let reported=0;const report=()=>{for(;reported<muxer.warnings.length;reported++)context.reportDiagnostic?.({code:'muxer-warning',message:muxer.warnings[reported]!});};
 report();
 // A shape whose output depends on state this port does not model is refused once Native's header errors are ruled out.
 if(metadata.refusalAfterInit)unsupported(metadata.refusalAfterInit);
 // The packet plan (and every refusal it finds) is complete before the output is created.
 const packets=await prepare();
 const group=await openOutputGroup(context.filesystem,[plan.output.url],plan.overwrite,context.signal),writer=group.writers[0]!;
 const drain=async(force:boolean)=>{
  if(!force&&muxer.pendingBytes<maxWriteBytes)return;
  const bytes=muxer.take();
  for(let offset=0;offset<bytes.length;offset+=maxWriteBytes){context.signal.throwIfAborted();await writer.write(bytes.subarray(offset,offset+maxWriteBytes));}
 };
 try{
  const checked=streams.map(()=>false),filters:(H264Mp4ToAnnexB|null)[]=streams.map(()=>null);
  let offset:bigint|null=null;
  for await(const packet of packets){
   context.signal.throwIfAborted();
   const stream=streams[packet.stream]!;let data=await packet.read();
   // mpegts_check_bitstream for HEVC would insert hevc_mp4toannexb before a first packet without a start code.
   if(stream.codec==='hevc'&&plan.autoBsf&&!checked[packet.stream]){checked[packet.stream]=true;if(mpegTsNeedsMp4ToAnnexB(data,stream.extradata))unsupported('hevc_mp4toannexb for MPEG-TS output is not implemented');}
   if(stream.codec==='h264'&&plan.autoBsf){
    if(!checked[packet.stream]){
     checked[packet.stream]=true;
     if(mpegTsNeedsMp4ToAnnexB(data,stream.extradata)){
      try{filters[packet.stream]=new H264Mp4ToAnnexB(stream.extradata,{maxOutputBytes});}
      catch(error){
       if(error instanceof H264BitstreamFilterError&&error.code==='invalid-data'){context.reportDiagnostic?.({code:'bitstream-filter-error',message:error.message});throw new ExecutionError('invalid-data',MUX_FAILURE,{exitCode:INVALIDDATA_EXIT});}
       throw filterError(error);
      }
     }
    }
    const filter=filters[packet.stream];
    if(filter){
     if(!data.length)unsupported('Empty packets through h264_mp4toannexb (a bitstream filter drain) are not implemented');
     try{data=filter.filter(data);}
     catch(error){
      if(error instanceof H264BitstreamFilterError&&error.code==='invalid-data')throw new ExecutionError('invalid-data',`Error applying bitstream filters to an output packet for stream #${packet.stream}: Invalid data found when processing input`,{exitCode:INVALIDDATA_EXIT});
      throw filterError(error);
     }
     for(const warning of filter.warnings.splice(0))context.reportDiagnostic?.({code:'bitstream-filter-warning',message:warning});
    }
   }
   // handle_avoid_negative_ts (MAKE_NON_NEGATIVE): the first written packet has the smallest DTS of the buffered packets.
   if(offset===null)offset=packet.dts<0n?-packet.dts:0n;
   try{muxer.writePacket(packet.stream,data,packet.pts===null?null:packet.pts+offset,packet.dts+offset,packet.key);}
   catch(error){
    if(error instanceof MpegTsMuxError){report();context.reportDiagnostic?.({code:'muxer-error',message:error.message});throw new ExecutionError('invalid-data',MUX_FAILURE,{exitCode:error.exitCode});}
    throw error;
   }
   report();
   await drain(false);
  }
  muxer.flush();report();
  await drain(true);
  context.signal.throwIfAborted();await writer.commit();await group.commit();return [plan.output.url];
 }catch(error){
  if(error instanceof OutputGroupError)throw error;
  try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('MPEG-TS output cleanup failed',group.effects(),error,[cleanup]);}
  throw error;
 }
}
function filterError(error:unknown):unknown{
 if(error instanceof H264BitstreamFilterError)return new ExecutionError(error.code==='resource-limit'?'resource-budget':'invalid-data',error.message);
 return error;
}

/** Automatic selection (map_auto_video/map_auto_audio) scores decoder-reported parameters; only unambiguous inputs pass. */
function refuseAmbiguousAutomaticSelection(plan:MpegTsPlan,counts:{video:number;audio:number}):void{
 if(plan.maps.length)return;
 if(plan.video&&counts.video>1)unsupported(`Automatic selection among ${counts.video} video streams for ${plan.muxerLabel??'MPEG-TS'} output is not implemented; use -map`);
 if(plan.audio&&counts.audio>1)unsupported(`Automatic selection among ${counts.audio} audio streams for ${plan.muxerLabel??'MPEG-TS'} output is not implemented; use -map`);
}
/**
 * map_auto_video over MP4 tracks: the score uses codecpar width and height after avformat_find_stream_info, which the
 * H.264 decoder sets from the (cropped) SPS. With several video tracks every candidate must be H.264 with a readable SPS,
 * and the winner must not depend on whether the sample entry or the SPS dimensions are scored.
 */
export function automaticMp4Video(tracks:readonly Mp4TrackInfo[],maxSamples:number,maxBytes:number):Mp4TrackInfo[]{
 const videos=tracks.filter(track=>track.type==='video');
 if(videos.length<2)return selectMp4Tracks(tracks,[],maxSamples,true,false);
 const decoded=tracks.map(track=>{
  if(track.type!=='video')return track;
  if(!['avc1','avc3'].includes(track.codecTag))return unsupported(`Automatic selection among ${videos.length} video streams including MP4 video ${JSON.stringify(track.codecTag)} is not implemented; use -map`);
  const record=readMp4AvcConfiguration(track,maxBytes,64);
  if(record.length<8||record[0]!==1||!(record[5]!&31))return unsupported(`Automatic selection among ${videos.length} video streams needs each avcC SPS; use -map`);
  const length=record[6]!<<8|record[7]!;
  let sps;try{sps=inspectH264Sps(record.subarray(8,8+length),maxBytes);}catch{return unsupported(`Automatic selection among ${videos.length} video streams needs each avcC SPS; use -map`);}
  return {...track,width:sps.width,height:sps.height};
 });
 const entry=selectMp4Tracks(tracks,[],maxSamples,true,false),parsed=selectMp4Tracks(decoded,[],maxSamples,true,false);
 if(entry[0]?.index!==parsed[0]?.index)unsupported(`Automatic selection among ${videos.length} video streams depends on the decoder-reported dimensions; use -map`);
 return entry;
}
/** AOTs whose frame_length isom.c copies into codecpar->frame_size. */
const FRAME_SIZE_OBJECT_TYPES=new Set([1,2,3,4,17,23,39,42]);

/** MP4/MOV input (declared mp4/mov/m4a or ftyp first): H.264 and AAC stream copy. */
export async function executeMpegTsMp4(command:ParsedCommand,context:BackendContext,accepted?:ReadHandle,route?:MpegTsRoute):Promise<readonly string[]>{
 const plan=route?.plan??preflightMpegTsOutput(command),input=plan.input;
 for(const map of plan.maps)if(!validMp4Map(map))unsupported('Unsupported MP4 mapping: '+map);
 for(const option of plan.codecs)if(/^s/.test(option.spec))unsupported('Subtitle codec options are not implemented for MP4 input');
 const maxIndexBytes=Math.floor(context.budget.maxResidentBytes/8),maxSamples=Math.min(1048576,Math.floor(maxIndexBytes/128));
 if(maxSamples<1||maxIndexBytes<1024)throw new ExecutionError('resource-budget','MP4 indexing budget is too small');
 context.signal.throwIfAborted();
 const handle=accepted??await context.filesystem.openRead(input.url);
 const source:Mp4Input=await openMp4Input(handle,{maxReadBytes:context.budget.maxBufferBytes,maxMoovBytes:maxIndexBytes,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxSamples,maxTracks:64,maxBoxes:Math.max(64,maxSamples*8),maxDepth:32,signal:context.signal,aacConfiguration:adtsAacConfiguration});
 // mov_read_header reads every audio track's esds while opening the input.
 const audioStreams=new Map(source.info.tracks.filter(track=>track.type==='audio').map(track=>[track.index,adtsAudioStream(track)]));
 // udta/meta items become global metadata; "title" (or "service_name"/"service_provider") would name the service.
 if(source.info.metadata?.userData==='other')unsupported('MP4 user data metadata (udta/meta items) is not implemented for MPEG-TS output: a title would become the service name');
 // mov_read_kind fails mov_read_header on a kind box it rejects; a readable one sets the dispositions the PMT audio_type uses.
 if(source.info.tracks.some(track=>track.kindDisposition==='unreadable'))unsupported('MP4 track kind boxes (udta/kind) that mov.c rejects or this reader cannot walk are not implemented for MPEG-TS output');
 // Without -map: map_auto_video, then map_auto_audio, scored on the parameters avformat_find_stream_info exports.
 const selected=plan.maps.length?selectMp4Tracks(source.info.tracks,plan.maps,maxSamples,plan.video,plan.audio):[...(plan.video?automaticMp4Video(source.info.tracks,maxSamples,context.budget.maxBufferBytes):[]),...(plan.audio?(audioStreams.size>1?selectAdtsAudioAutomatically(source.info.tracks,maxSamples):selectMp4Tracks(source.info.tracks,[],maxSamples,false,true)):[])];
 if(!selected.length)throw einval('Output file does not contain any stream');
 const selectedInfo=selected.map((track,index)=>({...track,index}));
 for(const track of selectedInfo){let codec:string|null=null;for(const option of plan.codecs)if(matchesMp4Track(track,option.spec,selectedInfo))codec=option.value;assertCopy(codec,track.type,plan.muxerLabel);}
 const streams:MpegTsMuxStream[]=[],clocks:CopyClock[]=[],parsers:(H264ParserKeyFrames|null)[]=[];
 const hasVideo=selected.some(track=>track.type==='video');let refusalAfterInit:string|null=null;
 for(const track of selected){
  if(track.type==='video'){
   if(!['avc1','avc3'].includes(track.codecTag))unsupported(`MPEG-TS copy of MP4 video ${JSON.stringify(track.codecTag)} is not implemented; only H.264 (avc1/avc3) is`);
   const extradata=readMp4AvcConfiguration(track,context.budget.maxBufferBytes,64,context.signal);
   // mov.c avg_frame_rate: av_reduce(time_scale * nb_frames_for_fps, duration_for_fps, INT_MAX).
   if(!track.sttsDuration||track.sampleCount<1n)unsupported('MPEG-TS copy needs the MP4 stts frame rate (avg_frame_rate) for the PCR period');
   const rate=reduceBoundedRational(track.timeBase.den*track.sampleCount,track.sttsDuration!);
   streams.push({kind:'video',codec:'h264',extradata,avgFrameRate:{num:rate.num,den:rate.den},language:track.language??null});
   clocks.push(createCopyClock('video',track.timeBase));
   try{parsers.push(new H264ParserKeyFrames(extradata));}catch(error){throw error instanceof H264ParserRefusal?new ExecutionError('unsupported-command',error.message):error;}
   continue;
  }
  const audio=audioStreams.get(track.index)!;
  if(audio.codec!=='aac')return unsupported(`MPEG-TS copy of MP4 audio ${JSON.stringify(track.codecTag)} other than AAC is not implemented`);
  if(audio.sampleRate<=0)throw einval('sample rate not set');
  // The AAC decoder run by avformat_find_stream_info may report an implicit SBR stream at twice the configured rate and
  // frame size. Both readings are carried; the timestamps (and the PCR period of an audio-only output) must not depend on it.
  let frameSize=0,rates=[audio.sampleRate],frames=[0];
  if(audio.extradata){
   let config;try{config=mpeg4audioGetConfig(audio.extradata,true).config;}catch(error){if(error instanceof Mpeg4AudioConfigError)throw new ExecutionError('invalid-data',error.logged??'error reading header',{exitCode:INVALIDDATA_EXIT});throw error;}
   frameSize=FRAME_SIZE_OBJECT_TYPES.has(config.objectType)?config.frameLength:0;
   const implicitSbr=config.sbr===-1&&config.objectType!==5&&config.objectType!==29;
   if(implicitSbr){rates=[audio.sampleRate,audio.sampleRate*2];if(!hasVideo)refusalAfterInit='MPEG-TS output of an AAC stream without video: its PCR period depends on whether the AAC decoder finds implicit SBR, which is not decoded here';}
   // isom.c's frame_length, then the decoder's output frame size (doubled by SBR); a failed first decode keeps isom's.
   const decoded=config.frameLength||1024;
   frames=config.sbr===0?[frameSize||decoded]:[frameSize,decoded,decoded*2];
   if(config.sbr===0&&!frameSize)frames.unshift(0);
   frames=[...new Set(frames)];
  }
  // The CLI copies the input disposition to the output stream (set_dispositions).
  streams.push({kind:'audio',codec:'aac',extradata:audio.extradata,sampleRate:audio.sampleRate,frameSize,language:track.language??null,disposition:typeof track.kindDisposition==='number'?track.kindDisposition:0});
  const candidates:{sampleRate:number;duration:(size:number)=>number}[]=[];
  for(const rate of rates)for(const frame of frames)candidates.push({sampleRate:rate,duration:size=>audioFrameDuration({codec:'aac',frameSize:frame},size)||frame});
  clocks.push(createCopyClock('audio',track.timeBase,candidates));
  parsers.push(null);
 }
 const maxFrameBytes=Math.floor(context.budget.maxResidentBytes/2);
 const prepare=async():Promise<AsyncIterable<MpegTsOrderedPacket>>=>{
  const clockSource=await prepareMp4CopyClock(source,{selectedTracks:selected.map(track=>track.index),maxSamples,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxFrameBytes,signal:context.signal});
  const view=mapped(clockSource,selected,maxSamples);
  // One pass over the packets in demux order: the h264 parser's key_frame (mov.c sets AVSTREAM_PARSE_HEADERS: zero-size
  // samples never leave parse_packet), of_streamcopy and mux_fixup_ts. Audio packets are intra-only (always key).
  const entries:{stream:number;sample:bigint;pts:bigint|null;dts:bigint;key:boolean;duration:bigint}[]=[];
  // mpegts_init succeeded, so every AAC stream with extradata has a nested adts muxer configuration.
  const adtsConfigs=streams.map(stream=>stream.codec==='aac'&&stream.extradata?.length?adtsConfigFromExtradata(stream.extradata):null),pce=adtsConfigs.map(config=>config?.pce.length??0);
  try{
   for await(const packet of view.interleavedPackets()){
    context.signal.throwIfAborted();
    const index=packet.streamIndex,stream=streams[index]!;let key:boolean;
    if(packet.flags&~5)unsupported('MPEG-TS copy of flagged MP4 samples is not implemented');
    if(stream.kind==='video'){if(!packet.data.length)continue;key=parsers[index]!.keyFrame(packet.data);}
    else key=(packet.flags&1)!==0;
    if(packet.dts===null)unsupported('MPEG-TS copy of MP4 samples without timestamps is not implemented');
    const stamp=copyTimestamps(clocks[index]!,{pts:packet.pts,dts:packet.dts,key,size:packet.data.length});
    if(!stamp)continue;
    // mpegts_write_packet_internal refuses AAC packets shorter than 2 bytes and the nested adts muxer frames above its limit.
    if(stream.codec==='aac'){
     if(packet.data.length<2){context.reportDiagnostic?.({code:'muxer-error',message:'AAC packet too short'});throw new ExecutionError('invalid-data',MUX_FAILURE,{exitCode:INVALIDDATA_EXIT});}
     const config=adtsConfigs[index];
     if(config&&(((packet.data[0]!<<8)|packet.data[1]!)&0xfff0)!==0xfff0){
      try{adtsFrameHeader(config,packet.data.length,pce[index]??0,0);}
      catch(error){if(error instanceof AdtsMuxError){context.reportDiagnostic?.({code:'muxer-error',message:error.message});throw new ExecutionError('invalid-data',MUX_FAILURE,{exitCode:error.exitCode});}throw error;}
      pce[index]=0;
     }
    }
    if((entries.length+1)*64>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','MPEG-TS packet index exceeds the resident budget');
    // mux_fixup_ts: av_rescale_q of pkt->duration into the muxer time base (av_packet_rescale_ts for video).
    const duration=rescaleQRounding(packet.duration??0n,packet.timeBase,TB90K,AV_ROUND_NEAR_INF);
    entries.push({stream:index,sample:packet.sampleIndex,pts:stamp.pts,dts:stamp.dts,key:stream.kind==='audio'?true:key,duration});
   }
  }catch(error){throw error instanceof H264ParserRefusal?new ExecutionError('unsupported-command',error.message):error;}
  const order=interleaveByDts(entries,streams.length);
  async function* packets():AsyncIterable<MpegTsOrderedPacket>{
   for(const entry of order)yield {stream:entry.stream,pts:entry.pts,dts:entry.dts,key:entry.key,duration:entry.duration,read:async()=>{for await(const packet of view.packets(entry.stream,entry.sample,1n))return packet.data;throw new ExecutionError('invalid-data','MP4 sample vanished during MPEG-TS copy');}};
  }
  return packets();
 };
 return (route?.write??writeMpegTs)(context,plan,streams,prepare,{refusalAfterInit});
}

/** av_dict_get(metadata, key, NULL, 0) over exact dictionary bytes: the first case-insensitive key match. */
function dictionaryValue(entries:readonly (readonly [Uint8Array,Uint8Array])[],key:string):Uint8Array|null{
 const lower=(bytes:Uint8Array)=>String.fromCharCode(...bytes).replace(/[A-Z]/g,c=>c.toLowerCase());
 for(const [name,value] of entries)if(lower(name.indexOf(0)<0?name:name.subarray(0,name.indexOf(0)))===key)return value;
 return null;
}
/** The service names mpegts_add_service reads from the output's global metadata (copied from the input). */
export function mpegTsServiceMetadata(entries:readonly (readonly [Uint8Array,Uint8Array])[]):{serviceName:Uint8Array|null;serviceProvider:Uint8Array|null}{
 return {serviceName:dictionaryValue(entries,'service_name')??dictionaryValue(entries,'title'),serviceProvider:dictionaryValue(entries,'service_provider')};
}

/** The mp3 demuxer's single MPEG audio stream (mp2/mp3 from .mp2/.mp3 files, declared or probed by the caller). */
export async function executeMpegTsMp3(command:ParsedCommand,context:BackendContext,probed:ReadHandle,accepted:Mp3Info,route?:MpegTsRoute):Promise<readonly string[]>{
 const plan=route?.plan??preflightMpegTsOutput(command),input=plan.input;
 for(const map of plan.maps)if(!['0','0:0','0:a','0:a:0','0?','0:a?','0:a:0?','0:0?'].includes(map))unsupported('Unsupported MP3 mapping for MPEG-TS output: '+map);
 if(!plan.audio)throw einval('Output file does not contain any stream');
 assertCopy(codecFor(plan,'audio',0,0),'audio',plan.muxerLabel);
 const reader:ReadHandle=Object.freeze({size:probed.size,readAt:probed.readAt.bind(probed)});
 let opened:Awaited<ReturnType<typeof openMp3>>;
 try{opened=await openMp3(reader,{maxReadBytes:Math.min(65536,context.budget.maxBufferBytes),signal:context.signal,url:input.url,maxTagBytes:Math.min(16<<20,context.budget.maxResidentBytes)});}
 catch(error){if(error instanceof Mp3DemuxError)throw new ExecutionError(error.code==='unsupported'?'unsupported-command':error.code==='resource-limit'?'resource-budget':'invalid-data',error.message);throw error;}
 const info=opened.info;
 if(info.dataOffset!==accepted.dataOffset||info.codec!==accepted.codec||info.sampleRate!==accepted.sampleRate||info.channels!==accepted.channels)throw new ExecutionError('invalid-data','MPEG audio metadata changed between probe and copy');
 // get_dvb_stream_type has no MPEG-1 layer I entry: Native muxes it as a private data stream.
 const codec=info.codec==='mp1'?unsupported('MPEG audio layer I in MPEG-TS (a private data stream) is not implemented'):info.codec;
 let metadata;
 try{metadata=mpegTsServiceMetadata(info.tagBytes);}catch{return unsupported('Unreadable MP3 metadata for the MPEG-TS service name');}
 const stream:MpegTsMuxStream={kind:'audio',codec,extradata:null,sampleRate:info.sampleRate,language:null,bitRate:info.bitRate};
 const frame=audioFrameDuration(stream,1),clock=createCopyClock('audio',info.timeBase,[{sampleRate:info.sampleRate,duration:()=>frame}]);
 // ts_offset = -ic->start_time in the stream time base.
 const offset=-rescaleQRounding(info.formatStartTimeUs,US,info.timeBase,AV_ROUND_NEAR_INF);
 async function* packets():AsyncIterable<MpegTsOrderedPacket>{
  try{
   for await(const packet of opened.packets()){
    context.signal.throwIfAborted();
    if(packet.data.length>context.budget.maxBufferBytes)throw new ExecutionError('resource-budget','MPEG audio packet exceeds the buffer budget');
    const stamp=copyTimestamps(clock,{pts:packet.pts+offset,dts:packet.pts+offset,key:true,size:packet.data.length});
    if(!stamp)continue;
    yield {stream:0,pts:stamp.pts,dts:stamp.dts,key:true,duration:rescaleQRounding(packet.duration,info.timeBase,TB90K,AV_ROUND_NEAR_INF),read:()=>packet.data};
   }
  }catch(error){if(error instanceof Mp3DemuxError)throw new ExecutionError(error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}
 }
 return (route?.write??writeMpegTs)(context,plan,[stream],async()=>packets(),metadata);
}

/** MPEG-TS input (declared or probed): H.264 and MPEG audio stream copy (a remux). */
export async function executeMpegTsRemux(command:ParsedCommand,context:BackendContext,options:{accepted?:ReadHandle;probeScore:number;route?:MpegTsRoute}):Promise<readonly string[]>{
 try{return await remux(command,context,options);}catch(error){throw translateMpegTsError(error);}
}
async function remux(command:ParsedCommand,context:BackendContext,options:{accepted?:ReadHandle;probeScore:number;route?:MpegTsRoute}):Promise<readonly string[]>{
 const plan=options.route?.plan??preflightMpegTsOutput(command),input=plan.input;
 context.signal.throwIfAborted();
 const opened=options.accepted??await context.filesystem.openRead(input.url),reader:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)});
 const probeScore=options.probeScore||await probeMpegTsInput(reader,context.signal,Math.min(65536,context.budget.maxBufferBytes));
 const ts=await openMpegTsInput(reader,context,probeScore),info=ts.info;
 refuseAmbiguousAutomaticSelection(plan,{video:info.streams.filter(stream=>stream.codecType==='video').length,audio:info.streams.filter(stream=>stream.codecType==='audio').length});
 // mpegts has no default subtitle or data codec, so only video and audio are selected automatically.
 const picked=selectStreams(info.streams,plan.maps,{video:plan.video,audio:plan.audio,subtitle:plan.subtitle,data:plan.data},[]).map(entry=>entry.stream);
 if(!picked.length)throw einval('Output file does not contain any stream');
 const ordinals=new Map<string,number>(),streams:MpegTsMuxStream[]=[],clocks:CopyClock[]=[];
 for(const [index,stream] of picked.entries()){
  const kind=stream.codecType,ordinal=ordinals.get(kind)??0;ordinals.set(kind,ordinal+1);
  if(kind==='subtitle'||kind==='data')unsupported(`MPEG-TS copy of ${kind} streams is not implemented`);
  assertCopy(codecFor(plan,kind,ordinal,index),kind,plan.muxerLabel);
  if(!stream.supported)unsupported(`MPEG-TS stream #0:${stream.index} (${stream.codec}, stream type 0x${stream.streamType.toString(16)}) is not supported for stream copy`);
  streams.push(remuxStream(stream));
  if(stream.video)clocks.push(createCopyClock('video',TB90K));
  else{const muxStream=streams.at(-1)!,frame=audioFrameDuration(muxStream,1);clocks.push(createCopyClock('audio',TB90K,[{sampleRate:stream.audio!.sampleRate,duration:()=>frame}]));}
 }
 const prepare=async():Promise<Iterable<MpegTsOrderedPacket>>=>{
  const fixer=createTimestampFixer(picked),indexOf=new Map(picked.map((stream,i)=>[stream.index,i]));
  const queue:{stream:number;pts:bigint|null;dts:bigint;key:boolean;duration:bigint;data:Uint8Array}[]=[];let queued=0;
  const NOPTS=-(1n<<63n);
  for await(const packet of ts.packets(new Set(picked.map(stream=>stream.index)))){
   context.signal.throwIfAborted();
   const out=indexOf.get(packet.streamIndex)!,estimate=fixer.fix(packet);
   const stamp=copyTimestamps(clocks[out]!,{pts:packet.pts===NOPTS?null:packet.pts,dts:packet.dts===NOPTS?null:packet.dts,key:(packet.flags&1)!==0,size:packet.data.length},estimate);
   if(!stamp)continue;
   queued+=packet.data.length+64;if(queued>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','MPEG-TS remux exceeds the resident budget');
   // Audio codecs are intra-only: prepare_input_packet sets the key flag on every packet.
   // The stream time base is 1/90000 on both sides, so mux_fixup_ts keeps pkt->duration.
   queue.push({stream:out,pts:stamp.pts,dts:stamp.dts,key:streams[out]!.kind==='audio'||(packet.flags&1)!==0,duration:packet.duration,data:packet.data});
  }
  const order=interleaveByDts(queue,streams.length).map(entry=>({...entry,read:()=>entry.data}));
  return order;
 };
 return (options.route?.write??writeMpegTs)(context,plan,streams,prepare);
}
function remuxStream(stream:TsStreamInfo):MpegTsMuxStream{
 if(stream.video)return {kind:'video',codec:'h264',extradata:stream.video.extradata,avgFrameRate:stream.video.avgFrameRate,language:stream.language,bitRate:0};
 const audio=stream.audio!;
 if(audio.codec==='mp1')unsupported('MPEG audio layer I in MPEG-TS (a private data stream) is not implemented');
 return {kind:'audio',codec:audio.codec==='mp2'?'mp2':'mp3',extradata:null,sampleRate:audio.sampleRate,language:stream.language,bitRate:audio.bitRate};
}
