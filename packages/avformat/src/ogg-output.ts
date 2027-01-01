// SPDX-License-Identifier: LGPL-2.1-or-later
// Ogg output (libavformat/oggenc.c's ogg, oga and opus muxers of pinned FFmpeg 9.0.2,
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8): format detection (av_guess_format's extension match), the muxer
// AVOptions, the metadata the CLI hands the muxer (fftools/ffmpeg_mux_init.c copy_metadata, libavformat/mux.c's
// encoder tag) and the stream copy routes from Ogg and FLAC inputs. FLAC encoding into Ogg runs on the PCM path
// through the registry's ogg/oga descriptors. See ../NOTICE-OGG.
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {OggDict,OggMuxError,OggMuxer,OGG_LAVF_IDENT,byteString,openFlacDemux,parseOggMuxerOptions} from '@edge-ffmpeg/containers';
import type {OggDictEntry,OggMuxPacket,OggMuxStream} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {snapshotFlacSelection,selectFlacStreams} from './flac-selection.js';
import {flacStreamIdentities} from './flac-stream-identities.js';
import {compileFlacCopyTiming,timeFlacCopyPackets} from './flac-copy-duration.js';
import {fenceFlacSource} from './flac-source-fence.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** The three Ogg muxers the port writes; ogv (Theora/VP8 video) and spx (Speex) are refused. */
export type OggMuxerName='ogg'|'oga'|'opus';
export interface OggOutputPlan {
  readonly muxer:OggMuxerName;
  /** AVFMT_TS_NONSTRICT (the ogg muxer only): equal DTS pass mux_fixup_ts. */
  readonly nonstrict:boolean;
  readonly serialOffset:number;readonly pageDuration:bigint;
}
const OGG_FORMATS=['ogg','oga','opus','ogv','spx'];
/** The output format name: -f, or av_guess_format's extension match (ogg, oga, opus, ogv, spx; case-insensitive). */
export function oggOutputFormat(command:{readonly outputs:readonly {readonly url:string;readonly options:readonly Option[]}[]}):string|null{
  if(command.outputs.length!==1)return null;
  const output=command.outputs[0]!,format=output.options.filter(option=>option.name==='-f').at(-1)?.value;
  if(format!==undefined&&format!==null)return OGG_FORMATS.includes(format)?format:null;
  const match=/\.(ogg|oga|opus|ogv|spx)$/i.exec(output.url);
  return match?match[1]!.toLowerCase():null;
}
export function oggOutputRequested(command:{readonly outputs:readonly {readonly url:string;readonly options:readonly Option[]}[]}):boolean{return oggOutputFormat(command)!==null;}
/** Format and muxer option checks that need no input. */
export function preflightOggOutput(command:{readonly outputs:readonly {readonly url:string;readonly options:readonly Option[]}[]}):OggOutputPlan{
  const format=oggOutputFormat(command);
  if(format==='ogv')unsupported('The ogv muxer (Ogg video: Theora/VP8) is not implemented');
  if(format==='spx')unsupported('The spx muxer (Ogg Speex) is not implemented');
  if(format===null)return unsupported('Not an Ogg output');
  const output=command.outputs[0]!;
  if(!output.url.startsWith('/')||output.url==='/')unsupported('Ogg output requires an absolute virtual file path (pipes are not implemented)');
  const options=parseOggMuxerOptions(output.options.filter(option=>option.name==='-serial_offset'||option.name==='-page_duration'));
  return Object.freeze({muxer:format as OggMuxerName,nonstrict:format==='ogg',serialOffset:options.serialOffset,pageDuration:options.pageDuration});
}

/**
 * Global metadata as the muxer sees it: the input's (copy_metadata without creation_time, company_name, product_name,
 * product_version, and duration when -t/-to bounds the output), then mux.c's encoder tag (set, or removed under
 * bitexact).
 */
export function oggGlobalMetadata(input:readonly OggDictEntry[],options:{readonly bitexact:boolean;readonly recordingTime:boolean}):OggDictEntry[]{
  const dict=new OggDict();
  for(const entry of input)dict.set(entry.key,entry.value,16);
  if(options.recordingTime)dict.set('duration',null);
  for(const key of ['creation_time','company_name','product_name','product_version'])dict.set(key,null);
  dict.set('encoder',options.bitexact?null:OGG_LAVF_IDENT);
  for(let index=dict.entries.findIndex(entry=>/^encoder-/i.test(entry.key));index>=0;index=dict.entries.findIndex(entry=>/^encoder-/i.test(entry.key)))dict.set(dict.entries[index]!.key,null);
  return dict.entries;
}

const muxError=(error:unknown):never=>{
  if(error instanceof OggMuxError)throw new ExecutionError('invalid-arguments',`Could not write header (incorrect codec parameters ?): ${error.code==='invalid-data'?'Invalid data found when processing input':'Invalid argument'}`,{exitCode:error.exitCode});
  throw error;
};
export interface OggCopyRequest {
  readonly stream:OggMuxStream;readonly globalMetadata:readonly OggDictEntry[];readonly bitexact:boolean;readonly plan:OggOutputPlan;
  readonly overwrite:boolean;readonly noOverwrite:boolean;
  readonly packets:Iterable<OggMuxPacket>|AsyncIterable<OggMuxPacket>;
  /** Runs after the last page is written and before the output is published (source fences). */
  readonly beforeCommit?:()=>Promise<void>;
}
/** Writes one Ogg file from copied packets: the header pages, the data pages and the EOS page, then publishes it. */
export async function muxOggCopy(command:ParsedCommand,context:BackendContext,request:OggCopyRequest):Promise<readonly string[]>{
  const output=command.outputs[0]!;
  let muxer:OggMuxer;
  try{muxer=new OggMuxer(request.stream,{bitexact:request.bitexact,globalMetadata:request.globalMetadata,serialOffset:request.plan.serialOffset,pageDuration:request.plan.pageDuration});}catch(error){return muxError(error);}
  await assertOutputPolicy(context,output.url,request.overwrite,request.noOverwrite);
  const group=await openOutputGroup(context.filesystem,[output.url],request.overwrite,context.signal),writer=group.writers[0]!,max=context.budget.maxBufferBytes;
  const write=async(pages:readonly Uint8Array[])=>{for(const page of pages)for(let at=0;at<page.length;at+=max){context.signal.throwIfAborted();await writer.write(page.slice(at,Math.min(page.length,at+max)));}};
  try{
    await write(muxer.header());
    for await(const packet of request.packets)await write(muxer.packet(packet));
    await write(muxer.trailer());
    await request.beforeCommit?.();
    await writer.commit();await group.commit();return [output.url];
  }catch(error){if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('Ogg output cleanup failed',group.effects(),error,[cleanup]);}throw error;}
}

const bitexactFlag=(option:Option)=>option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'');
const utf8Bytes=(text:string)=>byteString(new TextEncoder().encode(text));
/** -c copy of a FLAC file into an Ogg muxer (the FLAC copy route's selection and timing). */
export async function executeOggFlacCopy(command:ParsedCommand,context:BackendContext,probed:ReadHandle):Promise<readonly string[]>{
  context={...context,budget:Object.freeze({...context.budget})};
  if(command.inputs.length!==1||command.outputs.length!==1)unsupported('Ogg FLAC copy requires one input and one output');
  const input=command.inputs[0]!,output=command.outputs[0]!;
  for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/')unsupported('Ogg FLAC copy requires absolute virtual paths');
  if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('Ogg input/output paths must differ');
  const plan=preflightOggOutput(command),timingPolicy=compileFlacCopyTiming(command);
  let overwrite=false,noOverwrite=false,bitexact=false,video=true,audio=true,recordingTime=false;const maps:string[]=[];
  for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-bitexact')bitexact=true;else if(option.name!=='-hide_banner')unsupported('Unsupported Ogg FLAC copy global option: '+option.name);}
  for(const option of input.options)if(!['-ss','-t','-to'].includes(option.name)&&!(option.name==='-f'&&option.value==='flac')&&!bitexactFlag(option))unsupported('Unsupported Ogg FLAC copy input option: '+option.name);
  for(const option of output.options){
    if(/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(option.name)||option.name==='-acodec'){if(option.value!=='copy')unsupported('Ogg output of FLAC input requires stream copy (-c copy): re-encoding decoded FLAC is not implemented');}
    else if(option.name==='-map'){if(maps.length>=64)unsupported('FLAC map limit exceeded');maps.push(option.value??'');}
    else if(option.name==='-vn')video=false;else if(option.name==='-an')audio=false;
    else if(option.name==='-f'||option.name==='-serial_offset'||option.name==='-page_duration')continue;
    else if(bitexactFlag(option))bitexact=true;
    else if(option.name==='-t'||option.name==='-to')recordingTime=true;
    else if(!['-sn','-dn','-ss'].includes(option.name))unsupported('Unsupported Ogg FLAC copy output option: '+option.name);
  }
  if(!output.options.some(option=>(/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(option.name)||option.name==='-acodec')&&option.value==='copy'))unsupported('Ogg output of FLAC input requires stream copy (-c copy): Native would decode and re-encode it with the flac encoder, which is not routed for FLAC input');
  const selectionPolicy=snapshotFlacSelection({maps,audio,video,defaults:{audio:true,picture:'first'}});
  context.signal.throwIfAborted();
  const source=Object.freeze({size:probed.size,readAt:probed.readAt.bind(probed)}),resources=new ResourceContext(context.budget,context.signal);
  const demux=await openFlacDemux(source,{probeStartTime:true,resources,signal:context.signal,maxScanBytes:source.size,maxPacketBytes:source.size,...(timingPolicy.inputSeekUs===null?{}:{inputSeekUs:timingPolicy.inputSeekUs}),maxReadBytes:Math.min(65536,context.budget.maxBufferBytes),maxMetadataBytes:BigInt(context.budget.maxResidentBytes),maxPictureBytes:Math.min(1048576,context.budget.maxResidentBytes),maxPendingPackets:Math.min(4096,context.budget.maxPendingPackets)});
  try{
    const metadata=demux.metadata,info=metadata.kind==='flac-streaminfo'?metadata.streamInfo:null;
    if(!info||!info.sampleRate||metadata.kind!=='flac-streaminfo')unsupported('Ogg FLAC copy requires STREAMINFO and a sample rate');
    if(demux.attachedPictures.length)unsupported('FLAC attached pictures are not implemented for Ogg output (Native maps them as a video stream the ogg muxer cannot take)');
    const selection=selectFlacStreams(selectionPolicy,flacStreamIdentities(demux));
    if(selection.pictureStreamIds.length||selection.audioStreamIds.length!==1)unsupported('Ogg FLAC copy requires exactly one selected audio stream');
    const full=metadata;
    if(full.chapters.length)unsupported('FLAC chapters are not implemented for Ogg output');
    if(full.declaredChannelMask!==null)unsupported('FLAC WAVEFORMATEXTENSIBLE_CHANNEL_MASK layouts are not implemented for Ogg output');
    if(full.deferredCommentEffects.length)unsupported('FLAC Vorbis comments that are not valid UTF-8, pictures or chapters are not implemented for Ogg output');
    const block=metadata.kind==='flac-streaminfo'?metadata.blocks.find(b=>b.type===0&&b.validation==='streaminfo'):undefined;
    if(!block)unsupported('Ogg FLAC copy requires validated STREAMINFO');
    const streamInfo=new Uint8Array(34);
    for(let at=0;at<34;){context.signal.throwIfAborted();const requested=Math.min(34-at,context.budget.maxBufferBytes),bytes=await source.readAt(block!.payloadOffset+BigInt(at),requested,context.signal);context.signal.throwIfAborted();if(!bytes.length||bytes.length>requested)throw new Error('Truncated FLAC extradata');streamInfo.set(bytes,at);at+=bytes.length;}
    // flacdec.c stores the Vorbis comments as global metadata; the CLI copies them to the output.
    const global=oggGlobalMetadata(full.tagEntries.map(entry=>({key:utf8Bytes(entry.key),value:utf8Bytes(entry.value)})),{bitexact,recordingTime});
    const timed=timeFlacCopyPackets(demux.packets,{...timingPolicy,sourceStartUs:demux.startTimeUs},context.signal);
    const rate=info!.sampleRate;
    async function* packets():AsyncIterable<OggMuxPacket>{
      let last:bigint|null=null;
      for await(const packet of timed){
        const parts:Uint8Array[]=[];let size=0;
        for await(const chunk of packet.chunks)try{parts.push(chunk.data.slice());size+=chunk.data.length;}finally{chunk.release();}
        const data=new Uint8Array(size);let at=0;for(const part of parts){data.set(part,at);at+=part.length;}
        const tb=packet.timeBase??{num:1n,den:BigInt(rate)};
        if(tb.num!==1n||tb.den!==BigInt(rate))unsupported('FLAC packets outside the 1/sample_rate time base are not implemented for Ogg output');
        // mux_fixup_ts: DTS must not decrease (strictly increase for oga/opus).
        let pts=packet.dts??packet.pts;
        if(pts===null)unsupported('FLAC packets without timestamps are not implemented for Ogg output');
        if(last!==null){const floor:bigint=last+(plan.nonstrict?0n:1n);if(pts!<floor)pts=floor;}
        last=pts!;
        yield {data,pts:pts!,duration:packet.duration??0n};
      }
    }
    const result=await muxOggCopy(command,context,{stream:{codec:'flac',extradata:streamInfo,sampleRate:rate,initialPadding:0,metadata:[]},globalMetadata:global,bitexact,plan,overwrite,noOverwrite,packets:packets(),beforeCommit:()=>fenceFlacSource(source,context.signal)});
    return result;
  }finally{await demux.close();}
}
