// SPDX-License-Identifier: LGPL-2.1-or-later
// `ffmpeg -i in -c copy -f segment|stream_segment|ssegment [options] out%03d.ts`: the segment muxers of pinned FFmpeg
// 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavformat/segment.c (./segment-mux.ts) around a fresh mpegts muxer
// (./mpegts-mux.ts) for every segment, as fftools drives them: av_guess_codec's segment special case (automatic stream
// selection follows the muxer guessed from the output name), the AVFMT_NOFILE outer muxer (no overwrite prompt), the
// outer mux.c layer (guess_pkt_duration, seg_check_bitstream moving the mpegts h264_mp4toannexb to the outer stream,
// ff_interleave_packet_per_dts and handle_avoid_negative_ts), ff_write_chained into the inner context (av_write_frame, or
// av_interleaved_write_frame with reset_timestamps, and the inner handle_avoid_negative_ts), and the inner muxer's
// header and trailer at every segment. The stream-copy packet plans are the MPEG-TS output ones (./mpegts-output.ts).
// See ../NOTICE-SEGMENT.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {rescaleQRounding,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,Rational} from '@edge-ffmpeg/avutil';
import {H264BitstreamFilterError,H264Mp4ToAnnexB} from '@edge-ffmpeg/avcodec';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {audioFrameDuration,MPEGTS_ENOMEM_EXIT,MpegTsMuxer,MpegTsMuxError,mpegTsNeedsMp4ToAnnexB} from './mpegts-mux.js';
import type {MpegTsMuxStream} from './mpegts-mux.js';
import type {MpegTsOrderedPacket,MpegTsPlan,MpegTsRoute,MpegTsWriter} from './mpegts-output.js';
import {outputFormatFlags} from './h264-raw-output.js';
import {EINVAL_EXIT,SegmentMuxError,SegmentMuxer,SegmentRefusal,SEGMENT_OPTION_NAMES,applySegmentOptions,initSegmentOptions,matchExtension,refuseUnportedSegmentSettings,selectReferenceStream} from './segment-mux.js';
import type {SegmentSettings,SegmentStream} from './segment-mux.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const INVALIDDATA_EXIT=183;
const MUX_FAILURE='Error submitting a packet to the muxer: Invalid data found when processing input';
const TB90K:Rational=Object.freeze({num:1n,den:90000n});
/** -muxdelay 0.7 (ffmpeg_mux_init.c: oc->max_delay = (int)(mux_max_delay * AV_TIME_BASE)); segment_mux_init copies it. */
const MAX_DELAY=700000n;
type File=ParsedCommand['outputs'][number];
const formatOf=(file:{readonly options:readonly {readonly name:string;readonly value:string|null}[]})=>file.options.filter(option=>option.name==='-f').at(-1)?.value??null;

/** The segment muxer an output names with -f (the names of ff_segment_muxer and ff_stream_segment_muxer). */
export function segmentOutputFormat(file:File):'segment'|'stream_segment'|null{
 const format=formatOf(file);
 return format==='segment'?'segment':format==='stream_segment'||format==='ssegment'?'stream_segment':null;
}
/** The command writes through a segment muxer, or passes one of its options. */
export function segmentOutputRequested(command:ParsedCommand):boolean{
 return command.outputs.some(file=>segmentOutputFormat(file)!==null||file.options.some(option=>SEGMENT_OPTION_NAMES.includes(option.name)&&option.name!=='-strftime'))||command.inputs.some(file=>file.options.some(option=>SEGMENT_OPTION_NAMES.includes(option.name)&&option.name!=='-strftime'));
}

/** Accepted segment request: every field comes from the command, never from the input. */
export interface SegmentPlan {
 readonly mpegts:MpegTsPlan;
 readonly muxer:'segment'|'stream_segment';
 /** The output URL: the segment filename template. */
 readonly template:string;
 /** The option values av_opt_set_dict stored, or the Native failure it reports at avformat_write_header. */
 readonly settings:SegmentSettings|null;
 readonly settingsError:SegmentMuxError|null;
}

/** Every refusal that needs no I/O, before the input is opened or probed. */
export function preflightSegmentOutput(command:ParsedCommand,profile:ExpressionNumericProfile='darwin-arm64'):SegmentPlan{
 for(const file of command.inputs)for(const option of file.options)if(SEGMENT_OPTION_NAMES.includes(option.name)&&option.name!=='-strftime')unsupported(`Segment muxer option ${option.name} is an output option`);
 for(const file of command.outputs)if(segmentOutputFormat(file)===null)for(const option of file.options)if(SEGMENT_OPTION_NAMES.includes(option.name)&&option.name!=='-strftime')unsupported(`Option ${option.name} requires the segment or stream_segment output format`);
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('Segment output requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!,muxer=segmentOutputFormat(output)!;
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/')unsupported('Segment output requires absolute virtual paths (protocol and pipe outputs are not virtual files)');
 let overwrite=false,noOverwrite=false,video=true,audio=true,subtitle=true,data=true,flags=outputFormatFlags('autobsf','mpegts');
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name!=='-hide_banner')unsupported('Unsupported segment output global option: '+option.name);
 }
 const declaredFormat=formatOf(input);let declared:MpegTsPlan['declared']=null;
 if(declaredFormat!==null){
  if(['mp4','mov','m4a'].includes(declaredFormat))declared='mp4';
  else if(declaredFormat==='mpegts')declared='mpegts';
  else if(declaredFormat==='mp3')declared='mp3';
  else unsupported(`Segment output is implemented for stream copy from MP4/MOV, MPEG-TS and MP3 inputs only, not -f ${declaredFormat}`);
 }
 for(const option of input.options){
  if(option.name==='-f'||option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))continue;
  unsupported('Unsupported segment output input option: '+option.name);
 }
 const maps:string[]=[],codecs:{spec:string;value:string}[]=[],segmentOptions:{name:string;value:string|null}[]=[];
 for(const option of output.options){
  const codec=/^-(?:c|codec)(?::(.+))?$/.exec(option.name);
  if(codec){if(codec[1]!==undefined&&!/^(\d+|[vas](?::\d+)?)$/.test(codec[1]))unsupported(`Unsupported codec stream specifier for segment output: ${codec[1]}`);codecs.push({spec:codec[1]??'',value:option.value??''});}
  else if(option.name==='-vcodec')codecs.push({spec:'v',value:option.value??''});
  else if(option.name==='-acodec')codecs.push({spec:'a',value:option.value??''});
  else if(option.name==='-map'){if(maps.length>=64)unsupported('Segment output map limit exceeded');maps.push(option.value??'');}
  else if(option.name==='-vn')video=false;else if(option.name==='-an')audio=false;
  else if(option.name==='-sn')subtitle=false;else if(option.name==='-dn')data=false;
  else if(option.name==='-f')continue;
  else if(option.name==='-bitexact')continue;
  else if(option.name==='-fflags')flags=outputFormatFlags(option.value??'','segment');
  else if(SEGMENT_OPTION_NAMES.includes(option.name))segmentOptions.push(option);
  else unsupported('Unsupported segment output option: '+option.name);
 }
 let settings:SegmentSettings|null=null,settingsError:SegmentMuxError|null=null;
 try{settings=applySegmentOptions(segmentOptions,profile);}
 catch(error){if(error instanceof SegmentMuxError)settingsError=error;else throw error;}
 if(settings){
  try{refuseUnportedSegmentSettings(settings);}catch(error){if(error instanceof SegmentRefusal)unsupported(error.message);throw error;}
  // av_guess_format(segment_format, url): the name scores above the extension. Only the mpegts muxer is ported.
  if(settings.format!==null&&settings.format!=='mpegts')unsupported(`Segment format ${JSON.stringify(settings.format)} is not implemented: only mpegts segments are`);
  if(settings.list!==null){
   if(/^[a-z][a-z0-9+.-]*:/i.test(settings.list))unsupported('Segment list protocol outputs are not supported; use an absolute virtual path');
   if(!settings.list.startsWith('/')||settings.list.endsWith('/'))unsupported('segment_list requires an absolute virtual file path');
  }
 }
 // av_guess_codec(segment) guesses the muxer from the output name for automatic stream selection, and seg_init's
 // av_guess_format picks the inner muxer from it without segment_format; both must be mpegts here. A .m2ts name makes
 // mpegts_init switch to m2ts_mode, which is not ported.
 if(matchExtension(output.url,'m2ts'))unsupported('M2TS segments (m2ts_mode, selected by the .m2ts extension) are not implemented; use .ts names');
 if(!matchExtension(output.url,'ts,m2t,mts')){
  // With segment_format mpegts any name works, but automatic selection would follow the muxer the name suggests.
  if(settings?.format!=='mpegts')unsupported('Segment output requires .ts/.m2t/.mts segment names or -segment_format mpegts (the mpegts inner muxer); other inner formats are not implemented');
  if(!maps.length)unsupported('Automatic stream selection for segment names without a .ts/.m2t/.mts extension follows the muxer guessed from the name, which is not implemented; use -map');
 }
 const mpegts:MpegTsPlan={input,output,declared,overwrite,noOverwrite,maps,codecs,video,audio,subtitle,data,autoBsf:(flags&0x200000)!==0};
 return {mpegts,muxer,template:output.url,settings,settingsError};
}

/** of_write_header's failure for an avformat_write_header status, after the muxer's own av_log lines. */
function headerFailure(context:BackendContext,error:SegmentMuxError):ExecutionError{
 for(const line of error.logged)context.reportDiagnostic?.({code:'muxer-error',message:line});
 const reason=error.exitCode===EINVAL_EXIT?'Invalid argument':error.exitCode===222?'Result too large':error.exitCode===INVALIDDATA_EXIT?'Invalid data found when processing input':error.exitCode===MPEGTS_ENOMEM_EXIT?'Cannot allocate memory':null;
 return new ExecutionError('invalid-arguments',reason===null?error.message:`Could not write header (incorrect codec parameters ?): ${reason}`,{exitCode:error.exitCode});
}

interface PlannedPacket {readonly packet:MpegTsOrderedPacket;readonly pts:bigint|null;readonly dts:bigint;readonly segment:number}

/** The route that makes an MPEG-TS input family write segments instead of one file. */
export function segmentRoute(plan:SegmentPlan):MpegTsRoute{
 const write:MpegTsWriter=async(context,mpegtsPlan,streams,prepare,metadata={})=>{
  if(plan.settingsError)throw headerFailure(context,plan.settingsError);
  const maxWriteBytes=Math.max(4096,context.budget.maxBufferBytes),maxOutputBytes=Math.max(1,Math.floor(context.budget.maxResidentBytes/4));
  const muxerOptions={maxDelay:MAX_DELAY,maxPendingBytes:Math.max(188*64,maxWriteBytes*2),serviceName:metadata.serviceName??null,serviceProvider:metadata.serviceProvider??null};
  // seg_init: option checks, the list type, select_reference_stream, the first segment name, then the inner mpegts_init.
  let segmenter:SegmentMuxer;
  const segmentStreams:SegmentStream[]=streams.map(stream=>({type:stream.kind,timeBase:TB90K}));
  try{
   const options=initSegmentOptions(plan.settings!);
   const reference=selectReferenceStream(segmentStreams,options.referenceStream,index=>referenceMatches(options.referenceStream,streams,index));
   SegmentMuxer.validateTemplate(plan.template,options.startNumber,options.wrap);
   segmenter=new SegmentMuxer(options,plan.template,segmentStreams,reference);
  }catch(error){
   if(error instanceof SegmentMuxError)throw headerFailure(context,error);
   if(error instanceof SegmentRefusal)unsupported(error.message);
   throw error;
  }
  for(const warning of segmenter.warnings)context.reportDiagnostic?.({code:'muxer-warning',message:warning});
  const createMuxer=()=>{
   try{return new MpegTsMuxer(streams,muxerOptions);}
   catch(error){
    if(error instanceof MpegTsMuxError){
     if(error.logged)context.reportDiagnostic?.({code:'muxer-error',message:error.message});
     throw headerFailure(context,new SegmentMuxError(error.message,error.exitCode,[]));
    }
    throw error;
   }
  };
  const first=createMuxer();
  for(const warning of first.warnings.splice(0))context.reportDiagnostic?.({code:'muxer-warning',message:warning});
  if(metadata.refusalAfterInit)unsupported(metadata.refusalAfterInit);
  // The packet plan, the cut points and every file name are complete before any output is created.
  const planned:PlannedPacket[]=[];
  let offset:bigint|null=null;
  const sources=await prepare();
  try{
   for await(const packet of sources){
    context.signal.throwIfAborted();
    if((planned.length+1)*96>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','Segment packet plan exceeds the resident budget');
    // Outer handle_avoid_negative_ts (MAKE_NON_NEGATIVE): the first written packet has the smallest DTS of the buffer.
    if(offset===null)offset=packet.dts<0n?-packet.dts:0n;
    const pts=packet.pts===null?null:packet.pts+offset,dts=packet.dts+offset;
    const result=segmenter.packet(packet.stream,pts,guessDuration(streams[packet.stream]!,packet),packet.key);
    planned.push({packet,pts:pts===null?null:pts+result.offset,dts:dts+result.offset,segment:result.segment});
   }
   segmenter.finish();
  }catch(error){
   if(error instanceof SegmentMuxError)throw new ExecutionError('invalid-data',error.message,{exitCode:error.exitCode});
   if(error instanceof SegmentRefusal)unsupported(error.message);
   throw error;
  }
  // segment_wrap reuses names: the reference reopens (truncates) the file, so the last segment of each name remains.
  const files=segmenter.files,last=new Map<string,number>();
  files.forEach((file,index)=>last.set(file.url,index));
  const list=plan.settings!.list,paths=[...last.keys()];
  if(list!==null){if(last.has(list))unsupported('The segment list and a segment file must be different paths');paths.push(list);}
  const input=mpegtsPlan.input.url.replace(/\/{2,}/g,'/');
  if(paths.some(path=>path.replace(/\/{2,}/g,'/')===input))unsupported('Segment outputs must differ from the input');
  for(const path of paths)if(!path.startsWith('/')||path.endsWith('/'))unsupported('Segment file names must be absolute virtual file paths');
  // The segment muxers are AVFMT_NOFILE: fftools never runs assert_file_overwrite, so existing files are replaced.
  const group=await openOutputGroup(context.filesystem,paths,true,context.signal);
  const writerOf=new Map(paths.map((path,index)=>[path,group.writers[index]!]));
  try{
   const checked=streams.map(()=>false),filters:(H264Mp4ToAnnexB|null)[]=streams.map(()=>null);
   const bySegment:PlannedPacket[][]=files.map(()=>[]);
   for(const entry of planned)bySegment[entry.segment]!.push(entry);
   let muxer=first,segment=0;
   const store=async(bytes:Uint8Array)=>{
    // Bytes of a segment that a later one with the same name replaces are discarded.
    const file=files[segment]!;
    if(last.get(file.url)!==segment)return;
    const writer=writerOf.get(file.url)!;
    for(let at=0;at<bytes.length;at+=maxWriteBytes){context.signal.throwIfAborted();await writer.write(bytes.subarray(at,at+maxWriteBytes));}
   };
   const write=async(entry:PlannedPacket,offset:bigint)=>{
    context.signal.throwIfAborted();
    const stream=streams[entry.packet.stream]!;let data=await entry.packet.read();
    // seg_check_bitstream: the inner mpegts check_bitstream decides on the stream's first packet and the filter runs on
    // the outer stream, across segments. Each stream's packets reach it in order.
    if(stream.codec==='h264'&&mpegtsPlan.autoBsf){
     if(!checked[entry.packet.stream]){
      checked[entry.packet.stream]=true;
      if(mpegTsNeedsMp4ToAnnexB(data,stream.extradata)){
       try{filters[entry.packet.stream]=new H264Mp4ToAnnexB(stream.extradata,{maxOutputBytes});}
       catch(error){
        if(error instanceof H264BitstreamFilterError&&error.code==='invalid-data'){context.reportDiagnostic?.({code:'bitstream-filter-error',message:error.message});throw new ExecutionError('invalid-data',MUX_FAILURE,{exitCode:INVALIDDATA_EXIT});}
        throw filterError(error);
       }
      }
     }
     const filter=filters[entry.packet.stream];
     if(filter){
      if(!data.length)unsupported('Empty packets through h264_mp4toannexb (a bitstream filter drain) are not implemented');
      try{data=filter.filter(data);}
      catch(error){
       if(error instanceof H264BitstreamFilterError&&error.code==='invalid-data')throw new ExecutionError('invalid-data',`Error applying bitstream filters to an output packet for stream #${entry.packet.stream}: Invalid data found when processing input`,{exitCode:INVALIDDATA_EXIT});
       throw filterError(error);
      }
      for(const warning of filter.warnings.splice(0))context.reportDiagnostic?.({code:'bitstream-filter-warning',message:warning});
     }
    }
    const dts=entry.dts+offset,pts=entry.pts===null?null:entry.pts+offset;
    try{muxer.writePacket(entry.packet.stream,data,pts,dts,entry.packet.key);}
    catch(error){
     if(error instanceof MpegTsMuxError){for(const warning of muxer.warnings.splice(0))context.reportDiagnostic?.({code:'muxer-warning',message:warning});context.reportDiagnostic?.({code:'muxer-error',message:error.message});throw new ExecutionError('invalid-data',MUX_FAILURE,{exitCode:error.exitCode});}
     throw error;
    }
    for(const warning of muxer.warnings.splice(0))context.reportDiagnostic?.({code:'muxer-warning',message:warning});
    if(muxer.pendingBytes>=maxWriteBytes)await store(muxer.take());
   };
   for(;segment<files.length;segment++){
    if(segment)muxer=createMuxer();
    for(const warning of muxer.warnings.splice(0))context.reportDiagnostic?.({code:'muxer-warning',message:warning});
    // ff_write_chained: av_write_frame, or av_interleaved_write_frame with reset_timestamps. Packets still queued in the
    // inner interleaver when the segment ends reach the muxer after segment_end's av_write_frame(oc, NULL) flush, from
    // av_write_trailer.
    const {early,rest,offset}=chainSegment(bySegment[segment]!,streams.length,plan.settings!.resetTimestamps);
    for(const entry of early)await write(entry,offset);
    muxer.flush();
    for(const entry of rest)await write(entry,offset);
    muxer.flush();
    await store(muxer.take());
    const file=files[segment]!;
    if(last.get(file.url)===segment)await writerOf.get(file.url)!.commit();
   }
   if(list!==null){
    const bytes=new TextEncoder().encode(segmenter.list??''),writer=writerOf.get(list)!;
    for(let at=0;at<bytes.length;at+=maxWriteBytes)await writer.write(bytes.subarray(at,at+maxWriteBytes));
    await writer.commit();
   }
   context.signal.throwIfAborted();
   await group.commit();
   return paths;
  }catch(error){
   if(error instanceof OutputGroupError)throw error;
   try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('Segment output cleanup failed',group.effects(),error,[cleanup]);}
   throw error;
  }
 };
 return {plan:plan.mpegts,write};
}

/** AVFormatContext max_interleave_delta of the inner context (options_table.h default 10 s). */
const MAX_INTERLEAVE_DELTA=10000000n;
/**
 * One segment's packets through ff_write_chained. Without interleaving every packet reaches the muxer at once; with it
 * (reset_timestamps) ff_interleave_packet_per_dts releases the head while every stream has a queued packet or the
 * newest queued DTS is more than max_interleave_delta past the head's, and the rest waits for av_write_trailer. The
 * inner handle_avoid_negative_ts shifts by the lowest DTS among the first released packet and the queue.
 */
export function chainSegment<T extends {readonly packet:{readonly stream:number};readonly dts:bigint}>(packets:readonly T[],streams:number,interleave:boolean):{early:T[];rest:T[];offset:bigint}{
 if(!interleave){const first=packets[0];return {early:[...packets],rest:[],offset:first&&first.dts<0n?-first.dts:0n};}
 const queue:T[]=[],lastIn:(T|null)[]=new Array<T|null>(streams).fill(null),early:T[]=[];
 let offset:bigint|null=null;
 const us=(dts:bigint)=>rescaleQRounding(dts,TB90K,{num:1n,den:1000000n},AV_ROUND_NEAR_INF);
 // interleave_compare_dts: the later DTS, or the same DTS on a lower stream index, sorts after.
 const after=(next:T,packet:T)=>next.dts===packet.dts?packet.packet.stream<next.packet.stream:next.dts>packet.dts;
 for(const packet of packets){
  // ff_interleave_add_packet: after the stream's last queued packet, at the first later-sorting entry.
  const previous=lastIn[packet.packet.stream];
  let at=previous?queue.indexOf(previous)+1:0;
  if(at<queue.length){
   if(after(queue[queue.length-1]!,packet)){while(at<queue.length&&!after(queue[at]!,packet))at++;}
   else at=queue.length;
  }
  queue.splice(at,0,packet);lastIn[packet.packet.stream]=packet;
  for(;;){
   const count=lastIn.filter(Boolean).length;
   let flush=count===streams;
   if(!flush&&queue.length){
    const top=us(queue[0]!.dts);let delta:bigint|null=null;
    for(const last of lastIn)if(last){const d=us(last.dts)-top;if(delta===null||d>delta)delta=d;}
    flush=delta!==null&&delta>MAX_INTERLEAVE_DELTA;
   }
   if(!count||!flush)break;
   const head=queue.shift()!;
   if(lastIn[head.packet.stream]===head)lastIn[head.packet.stream]=null;
   if(offset===null){let low=head.dts;for(const queued of queue)if(queued.dts<low)low=queued.dts;offset=low<0n?-low:0n;}
   early.push(head);
  }
 }
 if(offset===null){const head=queue[0];offset=head&&head.dts<0n?-head.dts:0n;}
 return {early,rest:queue,offset};
}

/** mux.c guess_pkt_duration on the outer stream (avg_frame_rate for video, the audio frame duration for audio). */
function guessDuration(stream:MpegTsMuxStream,packet:MpegTsOrderedPacket):bigint{
 if(packet.duration===undefined)return unsupported('Segment list times need packet durations this input does not provide');
 let duration=packet.duration;
 if(duration<0n)duration=0n;
 if(duration)return duration;
 if(stream.kind==='video'){
  const rate=stream.avgFrameRate;
  if(rate&&rate.num>0n&&rate.den>0n)return rescaleQRounding(1n,{num:rate.den,den:rate.num},TB90K,AV_ROUND_NEAR_INF);
  return 0n;
 }
 const frame=audioFrameDuration(stream,0);
 return frame&&stream.sampleRate?rescaleQRounding(BigInt(frame),{num:1n,den:BigInt(stream.sampleRate)},TB90K,AV_ROUND_NEAR_INF):0n;
}

/** avformat_match_stream_specifier for the reference_stream forms accepted here: an index, or a type letter with an optional :N. */
function referenceMatches(specifier:string,streams:readonly MpegTsMuxStream[],index:number):boolean{
 if(/^\d+$/.test(specifier))return Number(specifier)===index;
 const match=/^([vVasdt])(?::(\d+))?$/.exec(specifier);
 if(!match)return unsupported(`Unsupported reference_stream specifier ${JSON.stringify(specifier)} (an index, or v, V, a, s, d, t with an optional :N)`);
 // The segment streams here are video (never attached pictures) and audio.
 const kind=match[1]==='v'||match[1]==='V'?'video':match[1]==='a'?'audio':'other';
 if(streams[index]!.kind!==kind)return false;
 if(match[2]===undefined)return true;
 return streams.slice(0,index).filter(stream=>stream.kind===kind).length===Number(match[2]);
}

function filterError(error:unknown):unknown{
 if(error instanceof H264BitstreamFilterError)return new ExecutionError(error.code==='resource-limit'?'resource-budget':'invalid-data',error.message);
 return error;
}
