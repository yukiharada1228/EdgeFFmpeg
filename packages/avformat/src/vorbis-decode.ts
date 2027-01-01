// SPDX-License-Identifier: LGPL-2.1-or-later
// Vorbis and Opus decoding to PCM outputs: the fftools option rules of the AAC decode route applied to the vorbis and
// opus decoders, with the input stream from Ogg (libavformat/oggdec.c, oggparsevorbis.c and oggparseopus.c through
// ogg-input.ts) or Matroska/WebM A_VORBIS/A_OPUS (libavformat/matroskadec.c: CodecPrivate as the extradata, CodecDelay
// as initial padding and skip_samples, DiscardPadding as skip samples side data). Packet timestamps follow
// fftools/ffmpeg_demux.c ts_fixup (the input start time offset). See NOTICE-VORBIS and NOTICE-OPUS.
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {getPcmFormat} from '@edge-ffmpeg/avcodec';
import {AV_ROUND_NEAR_INF,reduceBoundedRational,rescaleQRounding} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {MatroskaDemuxError,openMatroskaFile} from '@edge-ffmpeg/containers';
import type {MatroskaFile,MatroskaTrackInfo} from '@edge-ffmpeg/containers';
import {resolveFlacOutput} from './flac-output.js';
import {compileFlacTransform,executeDecodedAudioTransform} from './flac-transform.js';
import {decodePacketAudioFrames,decodeVorbisAudioFrames} from './vorbis-frames.js';
import type {PacketAudioCodec,VorbisPacketSource,VorbisSourcePacket} from './vorbis-frames.js';
import {opusPacketCodec} from './opus-frames.js';
import {opusPacketDuration} from '@edge-ffmpeg/avcodec';
import {carriesMetadata} from './matroska-input-decode.js';
import {readMatroskaFrame} from './matroska-input.js';
import type {OggInput} from './ogg-input.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
const US:Rational={num:1n,den:1000000n};

/** The decoder of a route: its CLI name, the external library decoder absent from the reference build, and the
 * Matroska codec id. */
interface DecoderRoute {
 readonly label:'Vorbis'|'Opus';readonly name:'vorbis'|'opus';readonly external:string;readonly codecId:'A_VORBIS'|'A_OPUS';
 /** The PacketAudioCodec with the decoder AVOptions of the request; null decodes with vorbis-frames' vorbis codec. */
 codec(options:DecoderOptions):PacketAudioCodec|null;
}
/** Decoder AVOptions given as input options. */
interface DecoderOptions {readonly applyPhaseInv:boolean}
const VORBIS:DecoderRoute={label:'Vorbis',name:'vorbis',external:'libvorbis',codecId:'A_VORBIS',codec:()=>null};
const OPUS:DecoderRoute={label:'Opus',name:'opus',external:'libopus',codecId:'A_OPUS',codec:options=>opusPacketCodec(options.applyPhaseInv)};

/** Option validation of one decoded Vorbis or Opus request; every refusal happens before any output I/O. */
function compileRequest(command:ParsedCommand,label:string,formats:readonly string[],route:DecoderRoute){
 const name=route.label;
 const inputFile=command.inputs[0]!,output=command.outputs[0]!;
 const inputPath=inputFile.url,outputPath=output.url;
 if([inputPath,outputPath].some(path=>!path.startsWith('/')||path==='/'||path.split('/').includes('..')))unsupported(`${name} decode requires absolute normalized virtual paths`);
 if(inputPath.replace(/\/{2,}/g,'/')===outputPath.replace(/\/{2,}/g,'/'))unsupported(`${name} input/output paths must differ`);
 for(const option of [...command.global,...inputFile.options,...output.options]){
  const flag=['-y','-n','-hide_banner','-bitexact','-vn','-an','-sn','-dn'].includes(option.name);
  if(flag?option.value!==null:typeof option.value!=='string'||option.value.length===0)throw new ExecutionError('invalid-arguments',`Invalid ${name} option value: `+option.name);
 }
 let overwrite=false,noOverwrite=false,bitexact=false,format:string|null=null,codec:string|null=null,frames:bigint|null=null,audio=true,stripMetadata=false,applyPhaseInv=true;
 const maps:string[]=[];
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-bitexact')bitexact=true;
  else if(option.name==='-cpuflags')unsupported(`${name} decoding models the default darwin-arm64 NEON kernels only; -cpuflags is not supported`);
  else if(option.name==='-xerror'||option.name==='-max_error_rate')unsupported(`${option.name} (decode error handling) is not implemented for ${name} decoding`);
  else if(option.name!=='-hide_banner')unsupported(`Unsupported ${name} global option: `+option.name);
 }
 for(const option of inputFile.options){
  if(option.name==='-f'){if(!formats.includes(option.value??''))unsupported(`Unsupported ${label} input format: ${option.value}`);}
  else if(codecOption(option.name)){
   if(option.value===route.external)unsupported(`The ${route.external} decoder is not in the reference build; the native ${route.name} decoder is`);
   if(option.value!==route.name)unsupported(`Unsupported ${name} decoder: ${option.value} (the native ${route.name} decoder is implemented)`);
  }else if(['-ss','-t','-to','-sseof','-itsoffset'].includes(option.name))unsupported(`${option.name} on decoded ${name} input is not implemented (demuxer seeking and input time selection are not ported)`);
  else if(route===OPUS&&['-apply_phase_inv','-apply_phase_inv:a','-apply_phase_inv:a:0'].includes(option.name)){
   // The opus decoder's AV_OPT_TYPE_BOOL option (av_opt_set: 0/1, true/false, y/n, yes/no, enable/disable, on/off).
   const value=(option.value??'').toLowerCase(),on=['1','true','y','yes','enable','on'],off=['0','false','n','no','disable','off'];
   if(on.includes(value))applyPhaseInv=true;else if(off.includes(value))applyPhaseInv=false;
   else unsupported(`Unsupported -apply_phase_inv value ${option.value} (the boolean forms are implemented)`);
  }
  else if(!(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported(`Unsupported ${name} input option: `+option.name);
 }
 for(const option of output.options){
  if(codecOption(option.name))codec=option.value;
  else if(option.name==='-f')format=option.value;
  else if(option.name==='-map')maps.push(option.value??'');
  else if(option.name==='-an')audio=false;
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(['-frames','-frames:a','-frames:a:0','-frames:0','-aframes'].includes(option.name)){try{frames=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
  else if(option.name==='-map_metadata'){if(!['0','-1'].includes(option.value??''))unsupported(`Unsupported ${name} metadata mapping`);stripMetadata=option.value==='-1';}
  else if(['-ss','-t','-to'].includes(option.name))unsupported(`${name} output time selection is not supported`);
  else if(['-ac','-ac:a','-ac:a:0','-ar','-ar:a','-ar:a:0'].includes(option.name))unsupported(`${name} channel and sample-rate conversion are not supported`);
  else if(['-af','-filter:a','-filter:a:0','-filter','-filter:0'].includes(option.name))throw new ExecutionError('unsupported-filter',`Audio filters after ${name} decoding are not supported`);
  else if(!['-vn','-sn','-dn'].includes(option.name))unsupported(`Unsupported ${name} output option: `+option.name);
 }
 if(!audio)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
 const outputConfiguration=resolveFlacOutput(format,codec,outputPath,name,{frameMd5:true});
 return {inputPath,outputPath,overwrite,noOverwrite,bitexact,frames,maps,stripMetadata,outputConfiguration,route,decoderOptions:{applyPhaseInv} as DecoderOptions};
}
type VorbisRequest=ReturnType<typeof compileRequest>;

/** The single output asks for decoded audio (not stream copy); the same test routes Opus decoding. */
export function vorbisDecodeRequested(command:ParsedCommand):boolean{
 if(command.inputs.length!==1||command.outputs.length!==1)return false;
 const codecs=command.outputs[0]!.options.filter(option=>codecOption(option.name)||/^-(c|codec)(?::[va](?::\d+)?|:\d+)?$/.test(option.name)||option.name==='-vcodec');
 return !codecs.some(option=>option.value==='copy');
}

async function runVorbisDecode(command:ParsedCommand,context:BackendContext,reader:ReadHandle,request:VorbisRequest,source:VorbisPacketSource):Promise<readonly string[]>{
 const {outputConfiguration}=request,budget=Object.freeze({...context.budget}),signal=context.signal;
 const filesystem=context.filesystem,openRead=filesystem.openRead.bind(filesystem),openWrite=filesystem.openWrite.bind(filesystem),exists=filesystem.outputExists?.bind(filesystem);
 const stableContext={...context,filesystem:{openRead,openWrite,...(exists?{outputExists:exists}:{})},budget,signal};
 const s16=getPcmFormat(outputConfiguration.codec).sampleFormat==='s16';
 const label=request.route.label,packetCodec=request.route.codec(request.decoderOptions);
 const transform=compileFlacTransform(command,outputConfiguration,true,label)!;
 const resources=new ResourceContext(budget,signal);
 const {format,codec}=outputConfiguration,decoderTimestamps=format==='framecrc'||format==='framemd5';
 // wavenc.c writes a fact chunk (maxpts - minpts + last duration) for every tag but WAVE_FORMAT_PCM.
 const refuseGaps=format==='wav'&&!['pcm_u8','pcm_s16le','pcm_s24le','pcm_s32le'].includes(codec);
 const configuration={s16,format,decoderTimestamps,refuseGaps};
 return executeDecodedAudioTransform(reader,stableContext,resources,{label,maxReadBytes:65536,maxFrameBytes:4194304,preserveTimestamps:true,createSource:limits=>packetCodec?decodePacketAudioFrames(source,configuration,limits,packetCodec):decodeVorbisAudioFrames(source,configuration,limits)},transform,outputConfiguration,{input:request.inputPath,output:request.outputPath},{frameLimit:request.frames,overwrite:request.overwrite,noOverwrite:request.noOverwrite,bitexact:request.bitexact});
}

const skipSide=(data:Uint8Array)=>{const view=new DataView(data.buffer,data.byteOffset,data.byteLength);return {skip:view.getUint32(0,true)|0,discard:view.getUint32(4,true)};};
/**
 * Ogg Vorbis decoding: the demuxed packets (oggparsevorbis.c timestamps and end trimming) shifted by the CLI's ts_offset
 * (-start_time). `selected` is the output's stream selection (map_auto_audio or -map), resolved by ogg-input.ts.
 */
export async function executeOggVorbisDecode(command:ParsedCommand,context:BackendContext,input:OggInput,selected:boolean):Promise<readonly string[]>{
 return executeOggDecode(command,context,input,selected,VORBIS);
}
/** Ogg Opus decoding: oggparseopus.c's timestamps, pre-skip (skip_samples) and end trimming, as for Vorbis. */
export async function executeOggOpusDecode(command:ParsedCommand,context:BackendContext,input:OggInput,selected:boolean):Promise<readonly string[]>{
 return executeOggDecode(command,context,input,selected,OPUS);
}
async function executeOggDecode(command:ParsedCommand,context:BackendContext,input:OggInput,selected:boolean,route:DecoderRoute):Promise<readonly string[]>{
 const request=compileRequest(command,'Ogg',['ogg'],route);
 if(!selected)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
 const stream=input.stream,timeBase=stream.timeBase;
 const offset=input.startUs===null?0n:rescaleQRounding(-input.startUs,US,timeBase,AV_ROUND_NEAR_INF);
 // ts_discontinuity_detect (AVFMT_TS_DISCONT): a jump beyond 10 s would shift the later timestamps.
 let previous:bigint|null=null;
 for(const packet of input.packets){
  const dts=rescaleQRounding(packet.dts+offset,timeBase,US,AV_ROUND_NEAR_INF);
  if(previous!==null){const delta=dts-previous;if((delta<0n?-delta:delta)>10000000n||dts+100000n<previous)unsupported(`Ogg ${route.label} timestamp discontinuities (ts_discontinuity_detect) are not implemented`);}
  else if(dts>10000000n||dts< -10000000n)unsupported(`Ogg ${route.label} timestamp discontinuities (ts_discontinuity_detect) are not implemented`);
  previous=dts;
 }
 const packets:VorbisSourcePacket[]=input.packets.map(packet=>{
  const side=packet.sideData.find(entry=>entry.type==='skip-samples');
  const values=side&&side.data.length>=10?skipSide(side.data):null;
  return {data:packet.data,pts:packet.pts+offset,...(values?{skipSamples:values.skip,discardPadding:values.discard}:{})};
 });
 const maxPacketSamples=route===OPUS?Math.max(0,...packets.map(packet=>opusPacketDuration(packet.data))):undefined;
 const source:VorbisPacketSource={label:'Ogg',extradata:stream.extradata,timeBase,signature:[stream.index,packets.length,stream.sampleRate,stream.channels].join('/'),...(maxPacketSamples!==undefined?{maxPacketSamples}:{}),
  packets(signal){return (async function*(){for(const packet of packets){signal.throwIfAborted();yield packet;}})();}};
 return runVorbisDecode(command,context,input.source,request,source);
}

/**
 * update_initial_timestamps for one Matroska audio track: the first block pts minus CodecDelay plus the initial skip
 * (initial_padding), in AV_TIME_BASE units; null for a track without blocks (its start_time stays unset). Only
 * A_VORBIS tracks are modelled; a track of another codec next to the decoded one is refused because its start time
 * (parser and decoder timing) enters the format start_time.
 */
function vorbisTrackStartUs(file:MatroskaFile,track:MatroskaTrackInfo,timeBase:Rational,route:DecoderRoute):bigint|null{
 if(track.codecId!==route.codecId)unsupported(`Matroska audio ${JSON.stringify(track.codecId)} next to the decoded ${route.label} track is not implemented (its start time enters ts_offset)`);
 const first=file.frames.find(frame=>frame.stream===track.index);
 if(!first)return null;
 const firstPts=first.pts??unsupported(`Laced Matroska ${route.label} blocks without durations (parser-interpolated timestamps) are not implemented`);
 if(track.timeScale!==1)unsupported('Matroska TrackTimecodeScale other than 1.0 is not implemented');
 const sampleRate=skipSampleRate(track,route);
 // The demuxer already subtracted codec_delay_in_track_tb from the block timecode (matroska_parse_block).
 const skip=track.codecDelay>0n?rescaleQRounding(track.codecDelay,{num:1n,den:1000000000n},{num:1n,den:BigInt(sampleRate)},AV_ROUND_NEAR_INF):0n;
 const startTime=firstPts+rescaleQRounding(skip,{num:1n,den:BigInt(sampleRate)},timeBase,AV_ROUND_NEAR_INF);
 return rescaleQRounding(startTime,timeBase,US,AV_ROUND_NEAR_INF);
}

/** The rate of initial_padding (matroskadec.c: 48000 for AV_CODEC_ID_OPUS, otherwise the track's sampling frequency). */
function skipSampleRate(track:MatroskaTrackInfo,route:DecoderRoute):number{
 const sampleRate=Math.trunc(track.audio?.outputSamplingFrequency??0);
 if(!(sampleRate>0))unsupported(`Matroska ${route.codecId} tracks without a sampling frequency are not implemented`);
 if(route===OPUS){
  // DiscardPadding converts to samples at the track rate, CodecDelay at 48 kHz; only the common 48 kHz tracks are modelled.
  if(sampleRate!==48000)unsupported('Matroska A_OPUS tracks whose SamplingFrequency is not 48000 are not implemented');
  return 48000;
 }
 return sampleRate;
}
const METADATA_LABEL:Readonly<Record<string,string>>={wav:'WAV',aiff:'AIFF',au:'AU'};
/**
 * Matroska/WebM input whose selected stream is A_VORBIS, decoded to a PCM output. Returns null when the file has no
 * A_VORBIS track, leaving the request to the other Matroska routes.
 */
export async function executeVorbisMatroskaDecode(command:ParsedCommand,context:BackendContext,source:ReadHandle):Promise<readonly string[]|null>{
 return executeMatroskaDecode(command,context,source,VORBIS);
}
/** Matroska/WebM input whose selected stream is A_OPUS, decoded to a PCM output; null without an A_OPUS track. */
export async function executeOpusMatroskaDecode(command:ParsedCommand,context:BackendContext,source:ReadHandle):Promise<readonly string[]|null>{
 return executeMatroskaDecode(command,context,source,OPUS);
}
async function executeMatroskaDecode(command:ParsedCommand,context:BackendContext,source:ReadHandle,route:DecoderRoute):Promise<readonly string[]|null>{
 const name=route.label;
 let file:MatroskaFile;
 try{file=await openMatroskaFile(source,{maxReadBytes:context.budget.maxBufferBytes,signal:context.signal,maxHeaderBytes:Math.min(16777216,Math.max(65536,Math.floor(context.budget.maxResidentBytes/8))),maxFrames:Math.max(1,Math.floor(context.budget.maxResidentBytes/128))});}
 catch(error){if(error instanceof MatroskaDemuxError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}
 const vorbisTracks=file.tracks.filter(track=>track.type==='audio'&&track.codecId===route.codecId);
 if(!vorbisTracks.length)return null;
 const request=compileRequest(command,'Matroska',['matroska','webm','matroska,webm'],route);
 if(file.attachments)unsupported('Matroska attachments (attachment streams) are not implemented');
 if(file.blockAdditions)unsupported('Matroska BlockAdditions are not implemented');
 if(file.unknownTrackBlocks)unsupported('Matroska blocks for unknown track numbers (demuxer resynchronisation) are not implemented');
 if(file.tracks.some(track=>track.type!=='audio'))unsupported(`Matroska video, subtitle and metadata tracks next to ${name} audio are not implemented`);
 const audioTracks=file.tracks.filter(track=>track.type==='audio');
 let track=audioTracks[0]!;
 if(request.maps.length){
  if(request.maps.length!==1)unsupported(`${name} decoding requires exactly one selected audio stream`);
  const match=/^0(?::(?:(\d+)|a(?::(\d+))?))?\??$/.exec(request.maps[0]!);
  if(!match)return unsupported(`Unsupported Matroska stream mapping: ${request.maps[0]}`);
  const found=match[1]!==undefined?file.tracks[Number(match[1])]:audioTracks[Number(match[2]??0)];
  if(!found&&request.maps[0]!.endsWith('?'))throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
  if(!found)throw new ExecutionError('invalid-arguments',"Stream map '' matches no streams.",{exitCode:234});
  if(match[1]===undefined&&match[2]===undefined&&audioTracks.length>1)unsupported('Mapping several Matroska audio streams is not implemented');
  track=found;
 }else if(audioTracks.length>1)unsupported('Automatic selection among several Matroska audio tracks depends on decoded channel counts; use -map');
 if(track.codecId!==route.codecId)unsupported(`Matroska audio ${JSON.stringify(track.codecId)} is not ${name}; only ${name} decoding is implemented here`);
 if(track.unsupportedEncoding)unsupported(`Matroska tracks with ${track.unsupportedEncoding} are not implemented`);
 if(track.maxBlockAdditionId||track.blockAdditionMappings)unsupported('Matroska block additions (MaxBlockAdditionID, BlockAdditionMapping) are not implemented');
 if(track.timeScale!==1)unsupported('Matroska TrackTimecodeScale other than 1.0 is not implemented');
 const audio=track.audio!;
 if(audio.outputSamplingFrequency!==audio.samplingFrequency)unsupported('Matroska OutputSamplingFrequency is not implemented');
 if(!track.codecPrivate.length)unsupported(route===OPUS?'Matroska A_OPUS without a CodecPrivate (OpusHead) is not implemented':'Matroska A_VORBIS without a CodecPrivate (xiph-laced headers) is not implemented');
 const sampleRate=skipSampleRate(track,route);
 const label=METADATA_LABEL[request.outputConfiguration.format];
 if(label&&!request.stripMetadata&&carriesMetadata({file},label))unsupported(`Input metadata for the ${label} muxer is not implemented; use -map_metadata -1`);
 // matroska_parse_tracks: the pts time base (TimecodeScale ns), CodecDelay in that time base (already subtracted from
 // every block timecode by the demuxer) and as initial_padding/skip_samples in 1/sample_rate; the first packet carries
 // the skip side data.
 const reduced=reduceBoundedRational(file.timecodeScale,1000000000n),timeBase:Rational={num:reduced.num,den:reduced.den};
 const skip=track.codecDelay>0n?rescaleQRounding(track.codecDelay,{num:1n,den:1000000000n},{num:1n,den:BigInt(sampleRate)},AV_ROUND_NEAR_INF):0n;
 if(skip>0x7fffffffn)unsupported('Matroska CodecDelay out of range');
 const frames=file.frames.filter(frame=>frame.stream===track.index);
 if(!frames.length)unsupported(`Matroska ${name} tracks without blocks are not implemented`);
 if(frames.some(frame=>frame.pts===null))unsupported(`Laced Matroska ${name} blocks without durations (parser-interpolated timestamps) are not implemented`);
 const pts=frames.map(frame=>frame.pts!);
 // update_stream_timings: ts_offset is the negated format start_time, the smallest stream start_time of every track,
 // not only of the selected one.
 let startUs:bigint|null=null;
 for(const other of audioTracks){
  const start=vorbisTrackStartUs(file,other,timeBase,route);
  if(start!==null&&(startUs===null||start<startUs))startUs=start;
 }
 const offset=rescaleQRounding(-startUs!,US,timeBase,AV_ROUND_NEAR_INF);
 const prefix=track.stripPrefix,extradata=track.codecPrivate.slice(),maxReadBytes=context.budget.maxBufferBytes;
 let maxPacketSamples:number|undefined;
 if(route===OPUS){
  // The longest packet from the TOC (and frame count) bytes, read ahead of decoding.
  maxPacketSamples=0;
  for(const frame of frames){
   context.signal.throwIfAborted();
   const head=await readMatroskaFrame(source,{...frame,size:Math.min(frame.size,2)},prefix,maxReadBytes,context.signal);
   maxPacketSamples=Math.max(maxPacketSamples,opusPacketDuration(head));
  }
 }
 const packetSource:VorbisPacketSource={label:'Matroska',extradata,timeBase,signature:[track.index,frames.length,sampleRate].join('/'),...(maxPacketSamples!==undefined?{maxPacketSamples}:{}),
  packets(signal){return (async function*():AsyncGenerator<VorbisSourcePacket>{
   for(const [index,frame] of frames.entries()){
    signal.throwIfAborted();
    const data=await readMatroskaFrame(source,frame,prefix,maxReadBytes,signal);
    // matroska_parse_frame: DiscardPadding (ns) becomes discard_padding, or skip_samples when negative.
    let skipSamples=index===0?Number(skip):0,discardPadding=0;
    if(frame.discardPadding){
     const samples=rescaleQRounding(frame.discardPadding,{num:1n,den:1000000000n},{num:1n,den:BigInt(sampleRate)},AV_ROUND_NEAR_INF);
     if(index===0&&skip)unsupported(`Matroska DiscardPadding on the first ${name} block (two skip side data entries) is not implemented`);
     if(samples>0n)discardPadding=Number(BigInt.asUintN(32,samples));else skipSamples=Number(BigInt.asIntN(32,-samples));
    }
    yield {data,pts:pts[index]!+offset,...(skipSamples||discardPadding?{skipSamples,discardPadding}:{})};
   }
  })();}};
 return runVorbisDecode(command,context,source,request,packetSource);
}
