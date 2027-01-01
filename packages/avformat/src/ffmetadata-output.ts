// SPDX-License-Identifier: LGPL-2.1-or-later
// The ffmetadata muxer route (-f ffmetadata, .ffmeta) of pinned FFmpeg 9.0.2: libavformat/ffmetaenc.c behind the
// fftools/ffmpeg_mux_init.c output setup for an AVFMT_NOSTREAMS muxer without default codecs (no automatic streams;
// explicit -map streams are stream copied), the metadata and chapter mapping, -metadata and mux.c's muxer
// identification. Inputs are the ffmetadata, MP4, Matroska, MP3, FLAC and Ogg demuxers. See ../NOTICE-FFMETADATA.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand,Option} from '@edge-ffmpeg/cli';
import {OggDict,ffmetadataProbeScore,writeFfmetadata} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {addMetadata,copyMeta,einval,identifyMuxer,parseStreamMap,parseStreamSpecifier,streamMatches,takeMetadataOptions} from './metadata-mapping.js';
import type {MetadataCliOptions,MetadataInput,MetadataMapOption,MetadataOption,MetadataOutput,MetadataOutputStream,MetadataStreamType} from './metadata-mapping.js';
import {detectMetadataInput,openMetadataInput} from './metadata-sources.js';
import {mp4CopyOutputMode} from './mp4-copy.js';
import {matroskaOutputRequested} from './matroska-output.js';
import {executeMatroskaMp4Copy,preflightMatroskaMp4Copy,probeMp4Ftyp} from './matroska-mp4.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const declaredFormat=(file:{readonly options:readonly Option[]})=>file.options.filter(option=>option.name==='-f').at(-1)?.value;
/** av_guess_format: -f ffmetadata, or the "ffmeta" extension without -f. */
export function ffmetadataOutputFile(file:{readonly url:string;readonly options:readonly Option[]}):boolean{
  const format=declaredFormat(file);
  if(format!==undefined)return format==='ffmetadata';
  return /\.ffmeta$/i.test(file.url);
}
export function ffmetadataOutputRequested(command:ParsedCommand):boolean{return command.outputs.some(ffmetadataOutputFile);}
/** Whether an input declares the ffmetadata demuxer. */
export function ffmetadataInputDeclared(command:ParsedCommand):boolean{return command.inputs.some(file=>declaredFormat(file)==='ffmetadata');}
/** ffmetadec.c probe on an opened input: the ";FFMETADATA" signature. */
export async function probeFfmetadataInput(source:ReadHandle,signal:AbortSignal):Promise<boolean>{
  if(source.size<11n)return false;
  const head=await source.readAt(0n,11,signal);signal.throwIfAborted();
  return ffmetadataProbeScore(head)===100;
}
const bitexactOption=(option:Option)=>option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'');
const CODEC_TYPES:Readonly<Record<string,string>>={'-acodec':'a','-vcodec':'v','-scodec':'s'};

interface Plan {readonly output:ParsedCommand['outputs'][number];readonly overwrite:boolean;readonly noOverwrite:boolean;readonly bitexact:boolean;readonly disabled:ReadonlySet<MetadataStreamType>;readonly maps:readonly string[];readonly codecs:readonly {readonly spec:string;readonly value:string|null}[];readonly cli:MetadataCliOptions}
/** Every refusal that needs no I/O. */
function preflight(command:ParsedCommand):Plan{
  if(command.outputs.length!==1)unsupported('ffmetadata output requires exactly one output file');
  if(!command.inputs.length)unsupported('ffmetadata output without an input file is not implemented');
  if(command.inputs.length>16)unsupported('ffmetadata output input count limit exceeded');
  const output=command.outputs[0]!;
  for(const file of [...command.inputs,output])if(!file.url.startsWith('/')||file.url==='/')unsupported('ffmetadata output requires absolute virtual paths');
  if(command.inputs.some(file=>file.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/')))unsupported('ffmetadata input and output paths must differ');
  let overwrite=false,noOverwrite=false,bitexact=false;
  for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(!['-hide_banner','-loglevel','-v'].includes(option.name))unsupported('Unsupported global option for ffmetadata output: '+option.name);}
  for(const file of command.inputs)for(const option of file.options)if(option.name!=='-f')unsupported('Unsupported input option for ffmetadata output: '+option.name);
  const disabled=new Set<MetadataStreamType>(),maps:string[]=[],codecs:{spec:string;value:string|null}[]=[];
  const cli={maps:[] as MetadataMapOption[],metadata:[] as MetadataOption[],chaptersInputFile:2147483647};
  for(const option of output.options){
    const codec=/^-(?:c|codec)(?::(.*))?$/.exec(option.name);
    if(codec)codecs.push({spec:codec[1]??'',value:option.value});
    else if(CODEC_TYPES[option.name])codecs.push({spec:CODEC_TYPES[option.name]!,value:option.value});
    else if(option.name==='-map'){if(maps.length>=256)unsupported('ffmetadata map limit exceeded');maps.push(option.value??'');}
    else if(option.name==='-vn')disabled.add('video');else if(option.name==='-an')disabled.add('audio');else if(option.name==='-sn')disabled.add('subtitle');else if(option.name==='-dn')disabled.add('data');
    else if(option.name==='-f'){if(option.value!=='ffmetadata')unsupported('ffmetadata output requires -f ffmetadata');}
    else if(bitexactOption(option))bitexact=true;
    else if(!takeMetadataOptions(option,cli))unsupported('Unsupported output option for ffmetadata output: '+option.name);
  }
  if(cli.maps.length+cli.metadata.length>4096)unsupported('ffmetadata metadata option limit exceeded');
  // map_auto_subtitle: an explicit subtitle codec (specifier exactly "s") maps the first subtitle stream automatically.
  if(!maps.length&&codecs.some(codec=>codec.spec==='s'))unsupported('Automatic subtitle stream selection into ffmetadata output (-c:s without -map) is not implemented');
  return {output,overwrite,noOverwrite,bitexact,disabled,maps,codecs,cli};
}

/** -f ffmetadata output: opens every input, maps streams, applies copy_meta/of_add_metadata/mux.c and writes the text. */
export async function executeFfmetadataOutput(command:ParsedCommand,context:BackendContext):Promise<readonly string[]>{
  const plan=preflight(command);
  const inputs:MetadataInput[]=[];
  for(const file of command.inputs){
    context.signal.throwIfAborted();
    const opened=await context.filesystem.openRead(file.url),source:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(opened.probeRead?{probeRead:opened.probeRead.bind(opened)}:{})});
    const format=await detectMetadataInput(file,source,context);
    inputs.push(await openMetadataInput(file,format,source,context));
  }
  // opt_map, then create_streams/map_manual (disabled types are skipped silently).
  const selected:{file:number;stream:number}[]=[];
  const parsedMaps=plan.maps.map(map=>parseStreamMap(map,inputs.length));
  for(const map of parsedMaps){
    const input=inputs[map.file]!;let found=false;
    for(let i=0;i<input.streams.length;i++)if(streamMatches(map.spec,input.streams,i)){found=true;selected.push({file:map.file,stream:i});}
    if(!found&&!map.optional)einval("Stream map '' matches no streams.");
  }
  const streams:MetadataOutputStream[]=[];
  for(const entry of selected){
    const input=inputs[entry.file]!,stream=input.streams[entry.stream]!;
    if(plan.disabled.has(stream.type))continue;
    if(input.mapRefusal)unsupported(input.mapRefusal);
    if(stream.type==='attachment')unsupported('Attachment streams are not implemented for ffmetadata output');
    streams.push({source:entry,type:stream.type,attachedPic:stream.attachedPic,metadata:new OggDict()});
  }
  if(streams.length>256)unsupported('ffmetadata output stream limit exceeded');
  // Every mapped stream is stream copied (the muxer has no default encoder): the last matching codec option wins.
  const specs=streams.length?plan.codecs.map(codec=>({spec:parseStreamSpecifier(codec.spec,'-c'),value:codec.value})):[];
  for(let i=0;i<streams.length;i++){
    let codec:string|null=null;for(const option of specs)if(streamMatches(option.spec,streams,i))codec=option.value;
    if(codec!=='copy')unsupported('Streams mapped into ffmetadata output must be stream copied (-c copy); the muxer has no default encoder');
  }
  const out:MetadataOutput={metadata:new OggDict(),streams,chapters:[]};
  copyMeta(inputs,out,plan.cli.maps,plan.cli.chaptersInputFile);
  addMetadata(out,plan.cli.metadata,true);
  identifyMuxer(out.metadata,plan.bitexact);
  const maxBytes=Math.max(65536,Math.floor(context.budget.maxResidentBytes/4));
  const bytes=writeFfmetadata({metadata:out.metadata.entries.map(entry=>[entry.key,entry.value] as const),streams:out.streams.map(stream=>stream.metadata.entries.map(entry=>[entry.key,entry.value] as const)),chapters:out.chapters.map(chapter=>({timeBase:chapter.timeBase,start:chapter.start,end:chapter.end,metadata:chapter.metadata.entries.map(entry=>[entry.key,entry.value] as const)}))},maxBytes);
  await assertOutputPolicy(context,plan.output.url,plan.overwrite,plan.noOverwrite);
  const group=await openOutputGroup(context.filesystem,[plan.output.url],plan.overwrite,context.signal);
  try{
    const writer=group.writers[0]!,chunk=Math.max(1,context.budget.maxBufferBytes);
    for(let at=0;at<bytes.length;at+=chunk){context.signal.throwIfAborted();await writer.write(bytes.subarray(at,at+chunk));}
    await writer.commit();await group.commit();return [plan.output.url];
  }catch(error){
    if(error instanceof OutputGroupError)throw error;
    try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('ffmetadata output cleanup failed',group.effects(),error,[cleanup]);}
    throw error;
  }
}

/**
 * An ffmetadata input outside -f ffmetadata output: the second input of MP4 to Matroska stream copy (its global, stream
 * and chapter metadata feed -map_metadata/-map_chapters). An undeclared second input is opened and probed once; a
 * non-ffmetadata input falls through to the other routes with the opened handle. Every other use is refused.
 */
export async function routeFfmetadataInput(command:ParsedCommand,context:BackendContext):Promise<{readonly outputs?:readonly string[];readonly context:BackendContext}>{
  const declared=command.inputs.map(file=>declaredFormat(file)),filters=command.global.some(option=>option.name==='-filter_complex'||option.name==='-lavfi');
  const output=command.outputs[0],mp4Output=command.outputs.length===1&&output!==undefined&&mp4CopyOutputMode(output)!==null,matroska=matroskaOutputRequested(command);
  const candidate=command.inputs.length===2&&command.outputs.length===1&&!filters&&(matroska||mp4Output);
  const refuse=()=>unsupported('The ffmetadata demuxer is implemented for -f ffmetadata output and as the second input of MP4 to Matroska stream copy');
  if(!candidate){if(declared.includes('ffmetadata'))refuse();return {context};}
  if(declared[0]==='ffmetadata')refuse();
  const first=command.inputs[0]!,second=command.inputs[1]!;
  // Undeclared inputs are opened once and probed; every later open of the same URL reuses the handle.
  const retained=new Map<string,ReadHandle>();
  const probe=async(url:string):Promise<ReadHandle>=>{
    context.signal.throwIfAborted();
    const opened=await context.filesystem.openRead(url),source:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(opened.probeRead?{probeRead:opened.probeRead.bind(opened)}:{})});
    retained.set(url,source);return source;
  };
  const reuse=():BackendContext=>{const fs=context.filesystem;return {...context,filesystem:{...fs,openRead:url=>{const handle=retained.get(url);return handle?Promise.resolve(handle):fs.openRead(url);}}};};
  const probable=(url:string)=>url.startsWith('/')&&url!=='/';
  if(declared[0]===undefined&&probable(first.url)&&first.url!==second.url&&await probeFfmetadataInput(await probe(first.url),context.signal))refuse();
  let metadataSource:ReadHandle|undefined;
  if(declared[1]==='ffmetadata'){if(!probable(second.url))unsupported('ffmetadata input requires an absolute virtual path');}
  else if(declared[1]===undefined&&probable(second.url)){
    const source=retained.get(second.url)??await probe(second.url);
    if(await probeFfmetadataInput(source,context.signal))metadataSource=source;
    else return {context:reuse()};
  }else return {context:retained.size?reuse():context};
  if(mp4Output)unsupported('MP4-family output of -map_metadata/-map_chapters from an ffmetadata input is not implemented: the mp4/mov muxer port writes no udta metadata or chapters');
  if(declared[0]!==undefined&&!['mp4','mov','m4a'].includes(declared[0]??''))unsupported('Matroska output with an ffmetadata input is implemented for MP4 stream copy only');
  preflightMatroskaMp4Copy(command,{metadataInput:true});
  let accepted:ReadHandle|undefined;
  if(declared[0]===undefined){
    accepted=retained.get(first.url)??await probe(first.url);
    if(!await probeMp4Ftyp(accepted,context.signal))unsupported('Matroska output with an ffmetadata input is implemented for MP4 stream copy only');
  }
  return {outputs:await executeMatroskaMp4Copy(command,context,accepted,{url:second.url,...(metadataSource?{source:metadataSource}:{})}),context};
}
