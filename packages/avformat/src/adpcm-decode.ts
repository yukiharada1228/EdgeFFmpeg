// SPDX-License-Identifier: LGPL-2.1-or-later
// adpcm_ima_qt, adpcm_swf and adpcm_yamaha decoding to PCM outputs: the stateful decoders (libavcodec/adpcm.c through
// @edge-ffmpeg/avcodec) fed by libavformat/mov.c ('ima4' tracks, one packet per stts sample), aiffdec.c (AIFF-C 'ima4',
// one block per packet), flvdec.c (codec id 1) and wavdec.c (tag 0x20, ff_pcm_default_packet_size packets). A packet the
// decoder consumes in part is resubmitted (decode.c), so every adpcm_ima_qt block is its own 64-sample frame. The fftools
// option rules follow the ALAC decode route. See ../../avcodec/NOTICE-ADPCM-QT-SWF-YAMAHA.
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {AdpcmCodecError,createAdpcmDecoder} from '@edge-ffmpeg/avcodec';
import type {AdpcmDecoder,AdpcmQtSwfYamahaCodec} from '@edge-ffmpeg/avcodec';
import {AiffError,openAiffImaQt} from '@edge-ffmpeg/containers';
import type {AiffImaQtInfo,Mp4Input,Mp4TrackInfo,WavInfo} from '@edge-ffmpeg/containers';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {resolveFlacOutput} from './flac-output.js';
import {compileFlacTransform,executeDecodedAudioTransform} from './flac-transform.js';
import type {DecodedAudioMetadata,DecodedAudioSource,DecodedAudioSourceOptions} from './decoded-audio-source.js';
import {openMp4Input} from './open-mp4-input.js';
import {selectMp4Tracks} from './mp4-selection.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
const LABEL:Readonly<Record<AdpcmQtSwfYamahaCodec,string>>={adpcm_ima_qt:'ADPCM IMA QT',adpcm_swf:'ADPCM SWF',adpcm_yamaha:'ADPCM Yamaha'};
const littleEndian=new Uint8Array(Uint16Array.of(1).buffer)[0]===1;

/** The demuxed stream: codec parameters and a fresh packet iterator per pass. */
export interface AdpcmPacketSource {
 readonly label:string;readonly codec:AdpcmQtSwfYamahaCodec;readonly channels:number;readonly sampleRate:number;
 /** Largest decoded frame, in samples per channel (the frame budget of the decoded-audio passes). */
 readonly maxFrameSamples:number;
 packets(signal:AbortSignal):AsyncIterator<Uint8Array>;
}
const translate=(error:unknown):unknown=>error instanceof AdpcmCodecError?new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='invalid-argument'?'unsupported-command':'invalid-data',error.message):error;

/**
 * Decoded audio for the shared decoded-audio passes: interleaved s16 frames (adpcm_ima_qt's s16p planes repacked exactly,
 * as the PCM encoders' conversion of planar input), one per decoder call. Each pass starts from adpcm_decode_init's
 * zeroed state. Borrowed frames stay valid until the next call or close.
 */
export function decodeAdpcmAudioFrames(source:AdpcmPacketSource,options:DecodedAudioSourceOptions):DecodedAudioSource{
 const {resources,signal,maxBytesPerSample=1,inputSeekUs}=options,label=source.label;
 if(inputSeekUs!==undefined)throw new ExecutionError('unsupported-seek',`${label} input seeking is not supported`);
 if(!littleEndian)throw new ExecutionError('unsupported-command',`${label} decoding requires a little-endian host`);
 if(!Number.isSafeInteger(maxBytesPerSample)||maxBytesPerSample<1||maxBytesPerSample>8)throw new ExecutionError('resource-budget',`Invalid ${label} frame bounds`);
 let metadata:DecodedAudioMetadata|null=null,decoder:AdpcmDecoder|undefined,packets:AsyncIterator<Uint8Array>|undefined,remaining:Uint8Array|null=null;
 let held:{data:Uint8Array;samples:number}|undefined,release:(()=>void)|undefined,at=0,position=0n,closed=false;
 const controller=new AbortController(),active=controller.signal;
 const drop=()=>{release?.();release=undefined;held=undefined;at=0;};
 const stop=()=>{if(!closed){closed=true;drop();controller.abort();void packets?.return?.();}};
 const prepare=async():Promise<DecodedAudioMetadata>=>{
  if(metadata)return metadata;
  signal.throwIfAborted();
  try{decoder=createAdpcmDecoder({codec:source.codec,channels:source.channels,maxSamples:source.maxFrameSamples});}catch(error){throw translate(error);}
  packets=source.packets(active);
  const mask=source.channels===1?4n:3n;
  metadata=Object.freeze({channels:source.channels,sampleRate:source.sampleRate,bitsPerSample:16,totalSamples:0n,maxBlockSamples:source.maxFrameSamples,channelMask:mask,channelLayout:source.channels===1?'mono':'stereo',sampleFormat:'s16' as const,timeBase:Object.freeze({num:1n,den:BigInt(source.sampleRate)}),sourceStartUs:0n});
  return metadata;
 };
 const decodeNext=async():Promise<boolean>=>{
  for(;;){
   signal.throwIfAborted();
   if(!remaining||!remaining.length){
    const result=await packets!.next();
    if(result.done)return false;
    remaining=result.value;
    if(remaining.length>resources.budget.maxBufferBytes)throw new ExecutionError('resource-budget',`${label} packet exceeds the buffer budget`);
    if(!remaining.length)continue;
   }
   let decoded;
   try{decoded=decoder!.decode(remaining,signal);}catch(error){throw translate(error);}
   remaining=remaining.subarray(Math.min(remaining.length,decoded.consumed));
   const bytes=decoded.count*source.channels*2;
   if(bytes>resources.budget.maxBufferBytes)throw new ExecutionError('resource-budget',`${label} frame exceeds the buffer budget`);
   release=resources.reserveExternalMemory(bytes);
   held={data:new Uint8Array(decoded.samples.buffer,decoded.samples.byteOffset,bytes),samples:decoded.count};
   return true;
  }
 };
 const next=async():Promise<IteratorResult<AudioFrameData>>=>{
  if(closed)return {done:true,value:undefined};
  try{
   const meta=await prepare();
   if(held&&at===held.samples)drop();
   if(!held&&!await decodeNext()){stop();return {done:true,value:undefined};}
   const frame=held!,stride=2*meta.channels;
   const count=Math.min(frame.samples-at,Math.floor(resources.budget.maxBufferBytes/(meta.channels*Math.max(2,maxBytesPerSample))));
   if(count<1)throw new ExecutionError('resource-budget',`${label} converted sample exceeds the buffer budget`);
   const out:AudioFrameData={sampleRate:meta.sampleRate,channels:meta.channels,channelLayout:meta.channelLayout,sampleFormat:'s16',samples:count,planes:[frame.data.subarray(at*stride,(at+count)*stride)],pts:{value:position,timeBase:meta.timeBase}};
   at+=count;position+=BigInt(count);return {done:false,value:out};
  }catch(error){stop();throw error;}
 };
 const close=async()=>{stop();};
 return {[Symbol.asyncIterator](){return this;},get metadata(){return metadata;},prepare,next,close,async return(){await close();return {done:true,value:undefined};},async throw(reason?:unknown){await close();throw reason;}};
}

function checkPaths(command:ParsedCommand,label:string){
 const inputPath=command.inputs[0]!.url,outputPath=command.outputs[0]!.url;
 if([inputPath,outputPath].some(path=>!path.startsWith('/')||path==='/'||path.split('/').includes('..')))unsupported(`${label} decode requires absolute normalized virtual paths`);
 if(inputPath.replace(/\/{2,}/g,'/')===outputPath.replace(/\/{2,}/g,'/'))unsupported(`${label} input/output paths must differ`);
 return {inputPath,outputPath};
}
/** Option validation of one decoded ADPCM request; every refusal happens before any output I/O. */
function compileRequest(command:ParsedCommand,codec:AdpcmQtSwfYamahaCodec,formats:readonly string[]){
 const label=LABEL[codec];
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported(`${label} decode requires one input and one output`);
 const inputFile=command.inputs[0]!,output=command.outputs[0]!;
 const {inputPath,outputPath}=checkPaths(command,label);
 for(const option of [...command.global,...inputFile.options,...output.options]){
  const flag=['-y','-n','-hide_banner','-bitexact','-vn','-an','-sn','-dn'].includes(option.name);
  if(flag?option.value!==null:typeof option.value!=='string'||option.value.length===0)throw new ExecutionError('invalid-arguments',`Invalid ${label} option value: ${option.name}`);
 }
 let overwrite=false,noOverwrite=false,bitexact=false,format:string|null=null,outCodec:string|null=null,frames:bigint|null=null,audio=true,video=true,stripMetadata=false;
 const maps:string[]=[];
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-bitexact')bitexact=true;
  else if(option.name!=='-hide_banner')unsupported(`Unsupported ${label} decoding global option: ${option.name}`);
 }
 for(const option of inputFile.options){
  if(option.name==='-f'){if(!formats.includes(option.value??''))unsupported(`Unsupported ${label} input format: ${option.value}`);}
  else if(codecOption(option.name)){if(option.value!==codec)unsupported(`Unsupported ${label} decoder: ${option.value} (the ${codec} decoder is implemented)`);}
  else if(['-ss','-t','-to','-sseof','-itsoffset'].includes(option.name))unsupported(`${label} input time selection and seeking are not supported`);
  else if(!(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported(`Unsupported ${label} decoding input option: ${option.name}`);
 }
 for(const option of output.options){
  if(codecOption(option.name))outCodec=option.value;
  else if(option.name==='-f')format=option.value;
  else if(option.name==='-map')maps.push(option.value??'');
  else if(option.name==='-an')audio=false;
  else if(option.name==='-vn')video=false;
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(['-frames','-frames:a','-frames:a:0','-frames:0','-aframes'].includes(option.name)){try{frames=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
  else if(option.name==='-map_metadata'){if(!['0','-1'].includes(option.value??''))unsupported(`Unsupported ${label} metadata mapping`);stripMetadata=option.value==='-1';}
  else if(['-ss','-t','-to'].includes(option.name))unsupported(`${label} output time selection is not supported`);
  else if(/^-(ac|ar)(?::(?:a(?::0)?|0))?$/.test(option.name))unsupported(`Channel and sample-rate conversion after ${label} decoding are not supported`);
  else if(/^-(af|filter)(?::(?:a(?::0)?|0))?$/.test(option.name))throw new ExecutionError('unsupported-filter',`Audio filters after ${label} decoding are not supported`);
  else if(!['-sn','-dn'].includes(option.name))unsupported(`Unsupported ${label} decoding output option: ${option.name}`);
 }
 if(!audio)unsupported(`${label} decoding requires the audio stream to be selected (-an leaves no stream)`);
 if(outCodec==='copy')unsupported(`${label} stream copy into PCM outputs is not supported`);
 const outputConfiguration=resolveFlacOutput(format,outCodec,outputPath,label,{frameMd5:true});
 return {label,inputPath,outputPath,overwrite,noOverwrite,bitexact,frames,maps,video,stripMetadata,outputConfiguration};
}
type AdpcmRequest=ReturnType<typeof compileRequest>;
const carriesTags=(request:AdpcmRequest)=>!request.stripMetadata&&['wav','aiff','au'].includes(request.outputConfiguration.format);

async function runAdpcmDecode(command:ParsedCommand,context:BackendContext,reader:ReadHandle,request:AdpcmRequest,source:AdpcmPacketSource):Promise<readonly string[]>{
 const {outputConfiguration}=request,budget=Object.freeze({...context.budget}),signal=context.signal;
 const filesystem=context.filesystem,openRead=filesystem.openRead.bind(filesystem),openWrite=filesystem.openWrite.bind(filesystem),exists=filesystem.outputExists?.bind(filesystem);
 const stableContext={...context,filesystem:{openRead,openWrite,...(exists?{outputExists:exists}:{})},budget,signal};
 // Only the decoding options reach the transform: maps, stream selection and metadata mapping were resolved above.
 const output=command.outputs[0]!;
 const filtered:ParsedCommand={global:command.global,inputs:command.inputs.map(file=>({url:file.url,options:file.options.filter(option=>option.name!=='-f'&&!codecOption(option.name))})),outputs:[{url:output.url,options:output.options.filter(option=>!['-map','-vn','-sn','-dn','-an','-map_metadata'].includes(option.name))}]};
 const transform=compileFlacTransform(filtered,outputConfiguration,true,request.label)!;
 const resources=new ResourceContext(budget,signal);
 return executeDecodedAudioTransform(reader,stableContext,resources,{label:request.label,maxReadBytes:65536,maxFrameBytes:4194304,createSource:limits=>decodeAdpcmAudioFrames(source,limits)},transform,outputConfiguration,{input:request.inputPath,output:request.outputPath},{frameLimit:request.frames,overwrite:request.overwrite,noOverwrite:request.noOverwrite,bitexact:request.bitexact});
}
function waitIo<T>(pending:PromiseLike<T>,signal:AbortSignal):Promise<T>{return new Promise((resolve,reject)=>{const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});void Promise.resolve(pending).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});if(signal.aborted){signal.removeEventListener('abort',abort);abort();}});}
/** Bounded sequential reads of [offset, offset + length). */
async function readRange(reader:ReadHandle,offset:bigint,length:number,maxReadBytes:number,signal:AbortSignal):Promise<Uint8Array>{
 const out=new Uint8Array(length);let filled=0;
 while(filled<length){const requested=Math.min(maxReadBytes,length-filled),chunk=await waitIo(reader.readAt(offset+BigInt(filled),requested,signal),signal);if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>requested)throw new ExecutionError('invalid-data','Invalid ADPCM source read');out.set(chunk,filled);filled+=chunk.length;}
 return out;
}

/** SoundDescription v0/v1 channel count and 16.16 sample rate of an 'ima4' sample entry (mov_parse_stsd_audio). */
function soundDescription(track:Mp4TrackInfo):{channels:number;sampleRate:number}{
 const entry=track.sampleEntry;
 if(entry.length<36)throw new ExecutionError('invalid-data','Truncated MOV sound sample entry');
 const view=new DataView(entry.buffer,entry.byteOffset,entry.byteLength),version=view.getUint16(16);
 if(version>1)unsupported('MOV SoundDescription version 2 ima4 tracks are not implemented');
 return {channels:view.getUint16(24),sampleRate:view.getUint32(32)>>>16};
}
/** MP4/MOV input whose audio track is 'ima4' (adpcm_ima_qt), decoded to a PCM output; null (other MP4 routes) without one. */
export async function executeAdpcmMp4Decode(command:ParsedCommand,context:BackendContext,accepted?:ReadHandle):Promise<readonly string[]|null>{
 if(command.inputs.length!==1||command.outputs.length!==1)return null;
 checkPaths(command,LABEL.adpcm_ima_qt);
 const maxIndexBytes=Math.floor(context.budget.maxResidentBytes/8),maxSamples=Math.min(1048576,Math.floor(maxIndexBytes/128));
 if(maxSamples<1||maxIndexBytes<1024)throw new ExecutionError('resource-budget','MP4 indexing budget is too small');
 context.signal.throwIfAborted();
 const handle=accepted??await waitIo(context.filesystem.openRead(command.inputs[0]!.url),context.signal);
 const reader:ReadHandle=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle),...(handle.probeRead?{probeRead:handle.probeRead.bind(handle)}:{})});
 const options={maxReadBytes:context.budget.maxBufferBytes,maxMoovBytes:maxIndexBytes,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxSamples,maxTracks:64,maxBoxes:Math.max(64,maxSamples*8),maxDepth:32,signal:context.signal,quickTimeIma4:true};
 let mp4:Mp4Input;
 try{mp4=await openMp4Input(reader,options);}catch{return null;}
 const tracks=mp4.info.tracks,audioTracks=tracks.filter(track=>track.type==='audio');
 if(!audioTracks.some(track=>track.codecTag==='ima4'))return null;
 const request=compileRequest(command,'adpcm_ima_qt',['mov','mp4','m4a']);
 let selected:Mp4TrackInfo[];
 if(request.maps.length)selected=selectMp4Tracks(tracks,request.maps,maxSamples,request.video,true);
 else{
  if(tracks.some(track=>track.type==='video')&&request.video)unsupported('adpcm_ima_qt decoding with a selected video stream is not implemented; use -vn');
  if(audioTracks.length>1)unsupported('Automatic selection among several MOV audio tracks is not implemented; use -map');
  selected=audioTracks.slice();
 }
 if(selected.some(track=>track.type==='video'))unsupported('adpcm_ima_qt decoding with a selected video stream is not implemented; use -vn');
 if(selected.length!==1)unsupported('adpcm_ima_qt decoding requires exactly one selected audio stream');
 const track=selected[0]!;
 if(track.codecTag!=='ima4')unsupported(`MOV audio ${JSON.stringify(track.codecTag)} is not ima4`);
 const {channels,sampleRate}=soundDescription(track);
 if(channels<1||channels>2)unsupported(`ima4 tracks with ${channels} channels are not supported (the adpcm_ima_qt decoder takes one or two)`);
 if(sampleRate<1)throw new ExecutionError('invalid-data','Invalid ima4 sample rate');
 // mov_build_index's chunk packetization (one stts entry of duration 1: QuickTime's own ima4 files) regroups samples into
 // 1024-sample-per-chunk packets; only the per-sample index (the layout movenc writes) is ported.
 if(track.sttsDuration!==undefined&&track.sttsDuration===track.sampleCount)unsupported('MOV ima4 tracks timed in single sample frames (mov.c chunk packetization) are not implemented');
 if(track.initialPadding||track.ima4EditList)unsupported('ima4 tracks with an edit list other than one entry covering the whole media from time 0 are not implemented');
 if(mp4.info.metadata?.userData==='other'&&mp4.info.metadata.encoder===undefined&&carriesTags(request))unsupported(`MOV metadata cannot yet be written to ${request.outputConfiguration.format}; use -map_metadata -1`);
 const index=track.index,blockAlign=34*channels,signature=[track.id,track.sampleCount].join('/');
 return runAdpcmDecode(command,context,reader,request,{label:request.label,codec:'adpcm_ima_qt',channels,sampleRate,maxFrameSamples:64,
  packets(signal){
   return (async function*():AsyncGenerator<Uint8Array>{
    const reopened=await openMp4Input(reader,{...options,signal});
    const again=reopened.info.tracks[index];
    if(!again||[again.id,again.sampleCount].join('/')!==signature)throw new ExecutionError('invalid-data','MOV input changed between decode passes');
    for await(const packet of reopened.packets(index)){
     signal.throwIfAborted();
     if(packet.skipSamples||(packet.flags&4))unsupported('ima4 packets with skip samples or discard flags (edit lists) are not implemented');
     if(packet.data.length%blockAlign!==0)unsupported('ima4 packets that end inside a block (a short tail the decoder rejects) are not implemented');
     yield packet.data;
    }
   })();
  }});
}

/** Whether the single input is AIFF-C 'ima4' (declared aiff, or undeclared with a FORM/AIFC head). */
export async function executeAdpcmAiffDecode(command:ParsedCommand,context:BackendContext,accepted?:ReadHandle):Promise<readonly string[]|null>{
 if(command.inputs.length!==1||command.outputs.length!==1)return null;
 const declared=command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value;
 if(declared!==undefined&&declared!=='aiff')return null;
 const url=command.inputs[0]!.url;
 if(!url.startsWith('/')||url==='/')return null;
 context.signal.throwIfAborted();
 let handle:ReadHandle;
 try{handle=accepted??await waitIo(context.filesystem.openRead(url),context.signal);}catch{return null;}
 const reader:ReadHandle=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)}),maxReadBytes=Math.min(65536,context.budget.maxBufferBytes);
 let info:AiffImaQtInfo|null;
 try{info=await openAiffImaQt(reader,{maxReadBytes,signal:context.signal});}
 catch(error){if(error instanceof AiffError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}
 if(!info)return null;
 const request=compileRequest(command,'adpcm_ima_qt',['aiff']);
 if(request.maps.length>1||request.maps.some(map=>!/^0(?::(?:0|a(?::0)?))?\??$/.test(map)))unsupported('adpcm_ima_qt decoding requires exactly one selected audio stream');
 if(info.metadata&&carriesTags(request))unsupported(`AIFF metadata cannot yet be written to ${request.outputConfiguration.format}; use -map_metadata -1`);
 const {blockAlign,dataOffset,dataBytes}=info;
 return runAdpcmDecode(command,context,reader,request,{label:request.label,codec:'adpcm_ima_qt',channels:info.channels,sampleRate:info.sampleRate,maxFrameSamples:64,
  packets(signal){
   return (async function*():AsyncGenerator<Uint8Array>{
    // aiff_read_packet: one block_align block per packet.
    for(let at=0n;at<dataBytes;at+=BigInt(blockAlign)){signal.throwIfAborted();yield await readRange(reader,dataOffset+at,blockAlign,maxReadBytes,signal);}
   })();
  }});
}

/** WAV tag 0x20 (adpcm_yamaha) input decoded to a PCM output: wavdec's ff_pcm_default_packet_size packets. */
export async function executeAdpcmWavDecode(command:ParsedCommand,context:BackendContext,reader:ReadHandle,info:WavInfo):Promise<readonly string[]>{
 const yamaha=info.adpcmYamaha;
 if(!yamaha)return unsupported('Not an ADPCM Yamaha WAV input');
 const request=compileRequest(command,'adpcm_yamaha',['wav']);
 if(request.maps.length>1||request.maps.some(map=>!/^0(?::(?:0|a(?::0)?))?\??$/.test(map)))unsupported('adpcm_yamaha decoding requires exactly one selected audio stream');
 if(info.tags&&carriesTags(request))unsupported(`WAV input metadata cannot yet be written to ${request.outputConfiguration.format}; use -map_metadata -1`);
 const mask=info.channelMask;
 if(mask!==null&&mask!==0&&mask!==(info.channels===1?4:3))unsupported('ADPCM Yamaha WAV with a non-default channel mask is not implemented');
 const maxReadBytes=Math.min(65536,context.budget.maxBufferBytes),packetBytes=yamaha.packetBytes,{dataOffset,dataBytes}=info;
 if(packetBytes>context.budget.maxBufferBytes)throw new ExecutionError('resource-budget','ADPCM Yamaha WAV packet exceeds the buffer budget');
 return runAdpcmDecode(command,context,reader,request,{label:request.label,codec:'adpcm_yamaha',channels:info.channels,sampleRate:info.sampleRate,maxFrameSamples:Math.trunc(packetBytes*2/info.channels),
  packets(signal){
   return (async function*():AsyncGenerator<Uint8Array>{
    for(let at=0n;at<dataBytes;){const length=Number(dataBytes-at<BigInt(packetBytes)?dataBytes-at:BigInt(packetBytes));signal.throwIfAborted();yield await readRange(reader,dataOffset+at,length,maxReadBytes,signal);at+=BigInt(length);}
   })();
  }});
}

/** FLV codec id 1 (adpcm_swf) audio decoded to a PCM output; packets are the tag bodies after the flags byte. */
export async function executeAdpcmFlvDecode(command:ParsedCommand,context:BackendContext,reader:ReadHandle,stream:{readonly channels:number;readonly sampleRate:number},packets:readonly Uint8Array[],metadata:readonly {readonly key:string}[]):Promise<readonly string[]>{
 const request=compileRequest(command,'adpcm_swf',['flv']);
 if(metadata.some(entry=>!['encoder'].includes(entry.key))&&carriesTags(request))unsupported(`FLV metadata cannot yet be written to ${request.outputConfiguration.format}; use -map_metadata -1`);
 const largest=packets.reduce((max,packet)=>Math.max(max,packet.length),1);
 // get_nb_samples' upper bound for the largest packet: 4096 samples per 22 * ch + 2 * ch * 4095 bits of 2-bit codes.
 const maxFrameSamples=Math.max(4096,Math.ceil(largest*8/(22*stream.channels+2*stream.channels*4095))*4096+4096);
 return runAdpcmDecode(command,context,reader,request,{label:request.label,codec:'adpcm_swf',channels:stream.channels,sampleRate:stream.sampleRate,maxFrameSamples,
  packets(signal){return (async function*():AsyncGenerator<Uint8Array>{for(const packet of packets){signal.throwIfAborted();yield packet;}})();}});
}
