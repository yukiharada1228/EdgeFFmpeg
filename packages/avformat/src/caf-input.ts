// SPDX-License-Identifier: LGPL-2.1-or-later
// Apple CAF input (libavformat/cafdec.c through @edge-ffmpeg/containers) for the streams the PCM backend does not carry:
// ALAC and AAC are decoded by their routes (alac-decode.ts, aac-decode.ts); ALAC and adpcm_ima_qt are stream-copied into
// the caf muxer (cafenc.c: desc, chan, kuki, info with fftools copy_meta and mux.c's encoder tag, data and the seekable
// trailer's pakt), and every mapped codec is listed by framecrc/framemd5 stream copy (framecrcenc.c, hashenc.c with the
// AV_PKT_DATA_SKIP_SAMPLES side data). PCM streams continue to the PCM backend's caf descriptor. See docs/contributing/caf.md.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {channelLayoutName,defaultChannelLayout} from '@edge-ffmpeg/avutil';
import {ALAC_CHANNEL_LAYOUTS} from '@edge-ffmpeg/avcodec';
import {CafError,cafMuxRefusal,rawPcmCodec,cafPacketsUntilError,detectCaf,frameCrcListing,frameHashListing,muxCaf,openCafDemux,supportsCafPcmCodec} from '@edge-ffmpeg/containers';
import type {CafDemux,CafMuxStream} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {executeAlacCafDecode} from './alac-decode.js';
import {executeAacCafDecode} from './aac-decode.js';

const unsupported=(message:string,exitCode?:number):never=>{throw new ExecutionError('unsupported-command',message,exitCode===undefined?{}:{exitCode});};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
const lastFormat=(options:readonly {readonly name:string;readonly value:string|null}[])=>options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
const bitexactOption=(option:{readonly name:string;readonly value:string|null})=>option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'');
const MAP=/^0(?::(?:0|a(?::0)?))?\??$/;
/** Stream-copied into the caf muxer here; the other tagged codecs are refused as not implemented. */
const CAF_COPY_CODECS=['alac','adpcm_ima_qt'];
/** The codecs whose Native decoders this port has behind the CAF route. */
const DECODED_CODECS=['alac','aac'];

/** The container error as the command failure: read_header's AVERROR_INVALIDDATA exits 183 ("Error opening input"). */
export function cafExecutionError(error:unknown):unknown{
  if(error instanceof CafError)return error.code==='invalid-data'?new ExecutionError('invalid-data',error.message,{exitCode:183}):new ExecutionError(error.code==='resource-limit'?'resource-budget':'unsupported-command',error.message);
  return error;
}
/**
 * A read_packet error after read_header: fftools logs "[in#0/caf] Error during demuxing: <error>" once, muxes or decodes
 * the packets read before it and exits 0 (the route refuses -xerror). Passes over the packets report it only once.
 */
export function cafDemuxErrorReporter(context:BackendContext):(message:string)=>void{
  let reported=false;
  return message=>{if(reported)return;reported=true;context.reportDiagnostic?.({code:'caf-demux-error',message:'Error during demuxing: '+message});};
}
function waitIo<T>(pending:PromiseLike<T>,signal:AbortSignal):Promise<T>{return new Promise((resolve,reject)=>{const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});void Promise.resolve(pending).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});if(signal.aborted){signal.removeEventListener('abort',abort);abort();}});}
export function openCafInput(reader:ReadHandle,context:BackendContext):Promise<CafDemux>{
  const budget=context.budget;
  return openCafDemux(reader,{maxReadBytes:Math.min(65536,budget.maxBufferBytes),maxIndexEntries:Math.max(1,Math.floor(budget.maxResidentBytes/64)),maxChunkBytes:Math.max(65536,Math.min(1<<24,Math.floor(budget.maxResidentBytes/4))),signal:context.signal}).catch(error=>{throw cafExecutionError(error);});
}

export type CafRoute={readonly outputs:readonly string[]}|{readonly command:ParsedCommand}|null;
/**
 * A single CAF input (-f caf, or an undeclared input whose head read_probe claims). PCM streams come back as the command
 * with -f caf declared (the PCM backend's caf descriptor demuxes them); other streams are copied, decoded or refused here.
 */
export async function routeCafInput(command:ParsedCommand,context:BackendContext,accepted?:ReadHandle):Promise<CafRoute>{
  if(command.inputs.length!==1)return null;
  const input=command.inputs[0]!,declared=lastFormat(input.options);
  if(declared!==undefined&&declared!=='caf')return null;
  if(declared===undefined&&(!accepted||!await detectCaf(accepted,{maxReadBytes:Math.min(65536,context.budget.maxBufferBytes),signal:context.signal})))return null;
  if(!input.url.startsWith('/')||input.url==='/')unsupported('CAF input requires an absolute virtual path');
  context.signal.throwIfAborted();
  const handle=accepted??await waitIo(context.filesystem.openRead(input.url),context.signal);
  const reader:ReadHandle=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)});
  const demux=await openCafInput(reader,context),codec=demux.stream.codec;
  const fs=context.filesystem,routed={...context,filesystem:{...fs,openRead:(url:string)=>url===input.url?Promise.resolve(reader):fs.openRead(url)}};
  if(codec!==null&&supportsCafPcmCodec(codec)){
    refuseStreamingPcmCopy(command,demux,reader.size);
    return {command:declared===undefined?{...command,inputs:[{...input,options:[{name:'-f',value:'caf'},...input.options]}]}:command};
  }
  if(command.outputs.length!==1)unsupported('CAF input currently requires one output');
  const output=command.outputs[0]!,selected=output.options.filter(option=>codecOption(option.name)).at(-1)?.value;
  if(selected==='copy')return {outputs:await executeCafCopy(command,routed,reader,demux)};
  if(codec==='alac')return {outputs:await executeAlacCafDecode(command,routed,reader,demux)};
  if(codec==='aac')return {outputs:await executeAacCafDecode(command,routed,reader,demux)};
  if(codec===null)return unsupported('Decoding requested, but no decoder found for: none',234);
  return unsupported(`Decoding ${codec} from CAF is not implemented (the CAF route decodes ${DECODED_CODECS.join(' and ')}; ${CAF_COPY_CODECS.join(' and ')} can be stream-copied into caf, and every codec into framecrc/framemd5)`);
}

/**
 * A PCM stream of unknown data size (-1) is read in 4096-byte packets to EOF; a short final packet keeps the full packet's
 * duration and gets AV_PKT_FLAG_CORRUPT from av_get_packet. Decoding and byte-only muxers are unaffected; stream copy into
 * muxers that record packet timing or flags is refused.
 */
function refuseStreamingPcmCopy(command:ParsedCommand,demux:CafDemux,size:bigint){
  const stream=demux.stream;
  if(stream.dataSize>0n||command.outputs.length!==1)return;
  const output=command.outputs[0]!,codec=output.options.filter(option=>codecOption(option.name)).at(-1)?.value;
  if(codec!=='copy')return;
  const packet=BigInt(Math.floor(4096/stream.bytesPerPacket)*stream.bytesPerPacket);
  if(packet<=0n||(size-stream.dataStart)%packet===0n)return;
  const format=lastFormat(output.options)??/\.([a-z0-9]+)$/i.exec(output.url)?.[1]?.toLowerCase()??'';
  if(['caf','wav','aiff','aif','aifc','au','snd','w64','raw'].includes(format)||rawPcmCodec(format)!==null)return;
  unsupported(`Stream copy of a CAF PCM stream of unknown data size ending in a short packet into ${format||'this output'} is not implemented (Native times the short final packet as a full one and flags it corrupt)`);
}

interface CopyRequest {readonly inputPath:string;readonly outputPath:string;readonly overwrite:boolean;readonly noOverwrite:boolean;readonly bitexact:boolean;readonly format:'caf'|'framecrc'|'framemd5';readonly stripMetadata:boolean}
/** Option validation of a CAF stream copy; every refusal happens before any output I/O. */
function compileCopy(command:ParsedCommand):CopyRequest{
  const input=command.inputs[0]!,output=command.outputs[0]!,inputPath=input.url,outputPath=output.url;
  if(!outputPath.startsWith('/')||outputPath==='/'||[inputPath,outputPath].some(path=>path.split('/').includes('..')))unsupported('CAF stream copy requires absolute normalized virtual paths');
  if(inputPath.replace(/\/{2,}/g,'/')===outputPath.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
  let overwrite=false,noOverwrite=false,bitexact=false,format:string|null=null,stripMetadata=false,maps=0;
  for(const option of command.global){
    if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
    else if(option.name!=='-hide_banner')unsupported('Unsupported CAF stream copy global option: '+option.name);
  }
  for(const option of input.options){
    if(option.name==='-f'||bitexactOption(option))continue;
    if(['-ss','-t','-to','-sseof','-itsoffset'].includes(option.name))unsupported('CAF stream copy with input time selection is not implemented');
    unsupported('Unsupported CAF input option: '+option.name);
  }
  for(const option of output.options){
    if(codecOption(option.name))continue;
    if(option.name==='-f')format=option.value;
    else if(bitexactOption(option))bitexact=true;
    else if(option.name==='-map'){if(++maps>1||!MAP.test(option.value??''))unsupported('CAF stream copy requires exactly one mapping of the audio stream');}
    else if(option.name==='-map_metadata'){if(!['0','-1'].includes(option.value??''))unsupported('Unsupported CAF metadata mapping');stripMetadata=option.value==='-1';}
    else if(['-vn','-sn','-dn'].includes(option.name))continue;
    else if(option.name==='-an')unsupported('CAF stream copy requires the audio stream to be selected (-an leaves no stream)');
    else if(['-ss','-t','-to'].includes(option.name)||option.name.startsWith('-frames')||option.name==='-aframes')unsupported('CAF stream copy with output time selection or frame limits is not implemented');
    else unsupported('Unsupported CAF stream copy output option: '+option.name);
  }
  if(format===null)format=/\.caf$/i.test(outputPath)?'caf':null;
  if(format!=='caf'&&format!=='framecrc'&&format!=='framemd5')return unsupported(`CAF stream copy is implemented into caf, framecrc and framemd5 outputs (not ${format??JSON.stringify(outputPath)})`);
  return {inputPath,outputPath,overwrite,noOverwrite,bitexact,format,stripMetadata};
}
/** fftools copy_meta (av_dict_copy, then the creation_time/company_name/product_name/product_version deletions) and mux.c's encoder tag. */
export function cafOutputMetadata(input:readonly (readonly [string,string])[],stripMetadata:boolean,bitexact:boolean):readonly (readonly [string,string])[]{
  const entries:(readonly [string,string])[]=stripMetadata?[]:input.map(entry=>[entry[0],entry[1]] as const);
  const upper=(text:string)=>text.replace(/[a-z]/g,c=>c.toUpperCase());
  const remove=(key:string)=>{const at=entries.findIndex(([existing])=>upper(existing)===upper(key));if(at>=0){const last=entries.pop()!;if(at<entries.length)entries[at]=last;}};
  if(!stripMetadata)for(const key of ['creation_time','company_name','product_name','product_version'])remove(key);
  remove('encoder');
  if(!bitexact)entries.push(['encoder','Lavf63.1.102']);
  return entries;
}
/** The stream's layout after fftools guess_input_channel_layout: the chan chunk's mask, else the default layout for the count. */
function streamLayout(demux:CafDemux):{readonly mask:bigint;readonly name:string}{
  const layout=demux.stream.layout,stream=demux.stream;
  // avformat_find_stream_info copies the opened decoder's parameters back: the ALAC decoder sets ff_alac_ch_layouts for the
  // cookie's channel count, the AAC decoder its output layout (mono or stereo for the configurations read here).
  if(stream.codec==='alac'&&stream.extradata&&stream.extradata[21]!>=1&&stream.extradata[21]!<=8){const mask=BigInt(ALAC_CHANNEL_LAYOUTS[stream.extradata[21]!-1]!.mask);return {mask,name:channelLayoutName(mask)};}
  if(stream.codec==='aac'){const mask=stream.channels===1?0x4n:0x3n;return {mask,name:channelLayoutName(mask)};}
  if(layout.kind==='custom')return unsupported(layout.reason);
  if(layout.kind==='native')return {mask:layout.mask,name:channelLayoutName(layout.mask)};
  const guessed=defaultChannelLayout(demux.stream.channels);
  if(!guessed)return unsupported(`CAF streams of ${demux.stream.channels} channels without a channel layout are not supported`);
  return {mask:BigInt(guessed.mask),name:channelLayoutName(BigInt(guessed.mask))};
}
const te=new TextEncoder();
/** -c copy of a non-PCM CAF stream into caf, framecrc or framemd5. */
async function executeCafCopy(command:ParsedCommand,context:BackendContext,reader:ReadHandle,demux:CafDemux):Promise<readonly string[]>{
  const request=compileCopy(command),stream=demux.stream,signal=context.signal,budget=context.budget,demuxError=cafDemuxErrorReporter(context);
  const codec=stream.codec;
  if(codec===null)return unsupported(`CAF stream copy of an unknown codec tag '${stream.codecTag}' is not implemented`);
  if(request.format==='caf'){
    const refusal=cafMuxRefusal(codec);
    // caf_write_init: AVERROR_PATCHWELCOME for aac/opus ("muxing codec currently unsupported"), raised before any output here.
    if(refusal)unsupported(refusal,refusal==='unsupported codec'?183:176);
    if(!CAF_COPY_CODECS.includes(codec))unsupported(`CAF stream copy of ${codec} into caf is not implemented (${CAF_COPY_CODECS.join(' and ')} are)`);
  }
  const layout=streamLayout(demux);
  // First pass: sizes the data chunk; a read_packet error ends the packets (every pass stops at the same packet).
  let dataBytes=0n,count=0;
  const maxTable=Math.max(1,Math.floor(budget.maxResidentBytes/32)),ignore=()=>{};
  try{for await(const packet of cafPacketsUntilError(demux,ignore)){signal.throwIfAborted();dataBytes+=BigInt(packet.data.length);if(++count>maxTable)throw new ExecutionError('resource-budget','CAF packet table exceeds the resident budget');}}
  catch(error){throw cafExecutionError(error);}
  if(!count)unsupported('CAF stream copy of an input without packets is not implemented');
  await assertOutputPolicy(context,request.outputPath,request.overwrite,request.noOverwrite);
  const group=await openOutputGroup(context.filesystem,[request.outputPath],request.overwrite,signal);
  try{
    const writer=group.writers[0]!,maxWriteBytes=budget.maxBufferBytes;
    if(request.format==='caf'){
      const muxStream:CafMuxStream={codec,channels:stream.channels,sampleRate:stream.sampleRate,blockAlign:stream.bytesPerPacket,frameSize:stream.frameSize,layoutMask:layout.mask,extradata:stream.extradata,initialPadding:stream.initialPadding,metadata:cafOutputMetadata(demux.metadata,request.stripMetadata,request.bitexact)};
      const packets=async function*(){try{for await(const packet of cafPacketsUntilError(demux,demuxError))yield {data:packet.data,duration:packet.duration};}catch(error){throw cafExecutionError(error);}};
      await muxCaf(writer,muxStream,packets(),{dataBytes,maxWriteBytes,maxTableEntries:maxTable,signal});
    }else await writeCopyListing(writer,request,demux,layout.name,maxWriteBytes,signal,demuxError);
    await group.commit();return [request.outputPath];
  }catch(error){
    if(error instanceof OutputGroupError)throw error;
    try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('CAF output cleanup failed',group.effects(),error,[cleanup]);}
    throw cafExecutionError(error);
  }
}
/** framecrc/framemd5 of the copied stream: the extradata line, ff_framehash_write_header and one row per packet with its skip samples side data. */
async function writeCopyListing(output:WriteHandle,request:CopyRequest,demux:CafDemux,layout:string,maxWriteBytes:number,signal:AbortSignal,demuxError:(message:string)=>void):Promise<void>{
  const stream=demux.stream,listing=request.format==='framemd5'?frameHashListing('md5'):frameCrcListing;
  try{
    const write=async(text:string)=>{const bytes=te.encode(text);for(let at=0;at<bytes.length;at+=maxWriteBytes){signal.throwIfAborted();await output.write(bytes.subarray(at,at+maxWriteBytes));}};
    await write(listing.preamble+(stream.extradata?.length?listing.extradata(stream.extradata):'')+(request.bitexact?'':'#software: Lavf63.1.102\n')+`#tb 0: 1/${stream.sampleRate}\n#media_type 0: audio\n#codec_id 0: ${stream.codec}\n#sample_rate 0: ${stream.decodedSampleRate}\n#channel_layout_name 0: ${layout}\n`+listing.columns);
    for await(const packet of cafPacketsUntilError(demux,demuxError)){
      const row=listing.row();row.update(packet.data,signal);
      const side=packet.skipSamples?[{type:'skip_samples' as const,data:skipSamplesData(packet.skipSamples.start,packet.skipSamples.end)}]:undefined;
      await write(`0, ${String(packet.pts).padStart(10)}, ${String(packet.pts).padStart(10)}, ${String(packet.duration).padStart(8)}, ${String(packet.data.length).padStart(8)}, ${row.finish(1,side)}\n`);
    }
    signal.throwIfAborted();await output.commit();
  }catch(error){try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'CAF frame hash output failed and output abort failed');}throw error;}
}
/** AV_PKT_DATA_SKIP_SAMPLES as read_packet fills it: le32 priming, le32 remainder, zero reasons. */
function skipSamplesData(start:number,end:number):Uint8Array{const data=new Uint8Array(10),view=new DataView(data.buffer);view.setUint32(0,start,true);view.setUint32(4,end,true);return data;}
