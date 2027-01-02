// SPDX-License-Identifier: LGPL-2.1-or-later
// AAC-LC decoding to PCM outputs: the fftools option rules of the MP3 decode route applied to the aac (float) decoder,
// with the input stream from MP4/MOV (libavformat/mov.c through @edge-ffmpeg/containers), Matroska A_AAC or raw ADTS.
// See NOTICE-AAC.
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {getPcmFormat} from '@edge-ffmpeg/avcodec';
import {aacCookieParameters,cafPacketsUntilError,CafError,MatroskaDemuxError,openMatroskaFile,rawPcmCodec} from '@edge-ffmpeg/containers';
import type {CafDemux,MatroskaFile,Mp4Input,Mp4TrackInfo} from '@edge-ffmpeg/containers';
import {resolveFlacOutput} from './flac-output.js';
import {compileFlacTransform,executeDecodedAudioTransform} from './flac-transform.js';
import {decodeAacAudioFrames} from './aac-frames.js';
import type {AacPacketSource,AacSourcePacket} from './aac-frames.js';
import {openMp4Input} from './open-mp4-input.js';
import {adtsAacConfiguration,adtsAudioStream} from './adts-output.js';
import {selectMp4Tracks} from './mp4-selection.js';
import {carriesMetadata} from './matroska-input-decode.js';
import {readMatroskaFrame} from './matroska-input.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
const lastFormat=(options:readonly {readonly name:string;readonly value:string|null}[])=>options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
const AUDIO_FILE=/\.(wav|aiff|aif|aifc|au|snd)$/i;

/** The single output asks for decoded audio in a PCM format this route writes (not stream copy, not video). */
export function aacDecodeOutputRequested(command:ParsedCommand):boolean{
 if(command.inputs.length!==1||command.outputs.length!==1)return false;
 const output=command.outputs[0]!,format=lastFormat(output.options);
 if(output.options.filter(option=>codecOption(option.name)).at(-1)?.value==='copy')return false;
 if(format!==undefined)return ['wav','aiff','au','framecrc','framemd5'].includes(format)||rawPcmCodec(format)!==null;
 return AUDIO_FILE.test(output.url);
}
/** Output formats that could also carry a video stream (Native would select one by default). */
const videoCapable=(command:ParsedCommand)=>['framecrc','framemd5'].includes(lastFormat(command.outputs[0]!.options)??'');

/** Path validation shared by the option compiler and the pre-open checks of the container routes. */
function checkPaths(command:ParsedCommand){
 const inputPath=command.inputs[0]!.url,outputPath=command.outputs[0]!.url;
 if([inputPath,outputPath].some(path=>!path.startsWith('/')||path==='/'||path.split('/').includes('..')))unsupported('AAC decode requires absolute normalized virtual paths');
 if(inputPath.replace(/\/{2,}/g,'/')===outputPath.replace(/\/{2,}/g,'/'))unsupported('AAC input/output paths must differ');
 return {inputPath,outputPath};
}
/**
 * The output's stream selection read without the AAC option whitelist. The container routes use it to leave requests
 * that select a video stream into a video-capable output (framecrc/framemd5) to the video routes before
 * compileRequest can refuse their video options.
 */
function streamSelection(command:ParsedCommand){
 const options=command.outputs[0]!.options;
 return {videoCapable:videoCapable(command),maps:options.filter(option=>option.name==='-map').map(option=>option.value??''),video:!options.some(option=>option.name==='-vn'),audio:!options.some(option=>option.name==='-an')};
}

interface AacInputFormat {readonly label:string;readonly formats:readonly string[]}
/** Option validation of one decoded AAC request; every refusal happens before any output I/O. */
function compileRequest(command:ParsedCommand,input:AacInputFormat){
 const inputFile=command.inputs[0]!,output=command.outputs[0]!;
 const {inputPath,outputPath}=checkPaths(command);
 for(const option of [...command.global,...inputFile.options,...output.options]){
  const flag=['-y','-n','-hide_banner','-bitexact','-vn','-an','-sn','-dn'].includes(option.name);
  if(flag?option.value!==null:typeof option.value!=='string'||option.value.length===0)throw new ExecutionError('invalid-arguments','Invalid AAC option value: '+option.name);
 }
 let overwrite=false,noOverwrite=false,bitexact=false,format:string|null=null,codec:string|null=null,frames:bigint|null=null,audio=true,video=true,stripMetadata=false;
 const maps:string[]=[];
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-bitexact')bitexact=true;
  else if(option.name==='-cpuflags')unsupported('AAC decoding models the default darwin-arm64 NEON kernels only; -cpuflags is not supported');
  else if(option.name!=='-hide_banner')unsupported('Unsupported AAC global option: '+option.name);
 }
 for(const option of inputFile.options){
  if(option.name==='-f'){if(!input.formats.includes(option.value??''))unsupported(`Unsupported ${input.label} input format: ${option.value}`);}
  else if(codecOption(option.name)){
   if(option.value==='aac_fixed')unsupported('The fixed-point AAC decoder (aac_fixed) is not implemented; the float aac decoder is');
   if(option.value==='aac_latm')unsupported('LATM/LOAS AAC (aac_latm) is not implemented');
   if(option.value!=='aac')unsupported(`Unsupported AAC decoder: ${option.value} (the float aac decoder is implemented)`);
  }else if(['-ss','-t','-to','-sseof','-itsoffset'].includes(option.name))unsupported('AAC input time selection and seeking are not supported');
  else if(option.name==='-dual_mono_mode')unsupported('The AAC dual_mono_mode option is not implemented');
  else if(!(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported('Unsupported AAC input option: '+option.name);
 }
 for(const option of output.options){
  if(codecOption(option.name))codec=option.value;
  else if(option.name==='-f')format=option.value;
  else if(option.name==='-map')maps.push(option.value??'');
  else if(option.name==='-an')audio=false;
  else if(option.name==='-vn')video=false;
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(['-frames','-frames:a','-frames:a:0','-frames:0','-aframes'].includes(option.name)){try{frames=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
  else if(option.name==='-map_metadata'){if(!['0','-1'].includes(option.value??''))unsupported('Unsupported AAC metadata mapping');stripMetadata=option.value==='-1';}
  else if(['-ss','-t','-to'].includes(option.name))unsupported('AAC output time selection is not supported');
  else if(['-ac','-ac:a','-ac:a:0','-ar','-ar:a','-ar:a:0'].includes(option.name))unsupported('AAC channel and sample-rate conversion are not supported');
  else if(['-af','-filter:a','-filter:a:0','-filter','-filter:0'].includes(option.name))throw new ExecutionError('unsupported-filter','Audio filters after AAC decoding are not supported');
  else if(!['-sn','-dn'].includes(option.name))unsupported('Unsupported AAC output option: '+option.name);
 }
 if(!audio)unsupported('AAC decoding requires the audio stream to be selected (-an leaves no stream)');
 const outputConfiguration=resolveFlacOutput(format,codec,outputPath,'AAC',{frameMd5:true});
 return {inputPath,outputPath,overwrite,noOverwrite,bitexact,frames,maps,video,stripMetadata,outputConfiguration};
}
type AacRequest=ReturnType<typeof compileRequest>;

/** Run the decoded-audio passes for an accepted AAC stream. */
async function runAacDecode(command:ParsedCommand,context:BackendContext,reader:ReadHandle,request:AacRequest,source:AacPacketSource):Promise<readonly string[]>{
 const {outputConfiguration}=request,budget=Object.freeze({...context.budget}),signal=context.signal;
 const filesystem=context.filesystem,openRead=filesystem.openRead.bind(filesystem),openWrite=filesystem.openWrite.bind(filesystem),exists=filesystem.outputExists?.bind(filesystem);
 const stableContext={...context,filesystem:{openRead,openWrite,...(exists?{outputExists:exists}:{})},budget,signal};
 const s16=getPcmFormat(outputConfiguration.codec).sampleFormat==='s16';
 const transform=compileFlacTransform(command,outputConfiguration,true,'AAC')!;
 const resources=new ResourceContext(budget,signal);
 return executeDecodedAudioTransform(reader,stableContext,resources,{label:'AAC',maxReadBytes:65536,maxFrameBytes:4194304,createSource:limits=>decodeAacAudioFrames(source,{s16,format:outputConfiguration.format},limits)},transform,outputConfiguration,{input:request.inputPath,output:request.outputPath},{frameLimit:request.frames,overwrite:request.overwrite,noOverwrite:request.noOverwrite,bitexact:request.bitexact});
}
function waitIo<T>(pending:PromiseLike<T>,signal:AbortSignal):Promise<T>{return new Promise((resolve,reject)=>{const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});void Promise.resolve(pending).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});if(signal.aborted){signal.removeEventListener('abort',abort);abort();}});}

const MP4:AacInputFormat={label:'MP4',formats:['mp4','mov','m4a']};
/**
 * MP4/MOV input whose selected stream is an mp4a AAC track, decoded to a PCM output. Returns null (leaving the request
 * to the other MP4 routes) when the file has no AAC audio track, or when a video track would be selected too.
 */
export async function executeAacMp4Decode(command:ParsedCommand,context:BackendContext,accepted?:ReadHandle):Promise<readonly string[]|null>{
 const {inputPath}=checkPaths(command);
 const maxIndexBytes=Math.floor(context.budget.maxResidentBytes/8),maxSamples=Math.min(1048576,Math.floor(maxIndexBytes/128));
 if(maxSamples<1||maxIndexBytes<1024)throw new ExecutionError('resource-budget','MP4 indexing budget is too small');
 context.signal.throwIfAborted();
 const handle=accepted??await waitIo(context.filesystem.openRead(inputPath),context.signal);
 const reader:ReadHandle=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle),...(handle.probeRead?{probeRead:handle.probeRead.bind(handle)}:{})});
 const options={maxReadBytes:context.budget.maxBufferBytes,maxMoovBytes:maxIndexBytes,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxSamples,maxTracks:64,maxBoxes:Math.max(64,maxSamples*8),maxDepth:32,signal:context.signal,aacConfiguration:adtsAacConfiguration};
 const mp4:Mp4Input=await openMp4Input(reader,options);
 const tracks=mp4.info.tracks,audioTracks=tracks.filter(track=>track.type==='audio');
 const aacTracks=audioTracks.filter(track=>{const stream=adtsAudioStreamSafe(track);return stream?.codec==='aac';});
 if(!aacTracks.length)return null;
 // Checked before the AAC option whitelist: a selected video stream leaves the request to the H.264 routes.
 const selection=streamSelection(command);
 if(selection.videoCapable&&tracks.some(track=>track.type==='video')){
  if(!selection.maps.length){if(selection.video)return null;}
  else{
   let picked:Mp4TrackInfo[];
   try{picked=selectMp4Tracks(tracks,selection.maps,maxSamples,selection.video,selection.audio);}catch{return null;}
   if(picked.some(track=>track.type==='video'))return null;
  }
 }
 const request=compileRequest(command,MP4);
 let selected:Mp4TrackInfo[];
 if(request.maps.length)selected=selectMp4Tracks(tracks,request.maps,maxSamples,request.video,true);
 else{
  if(audioTracks.length>1)unsupported('Automatic selection among several MP4 audio tracks depends on decoded channel counts; use -map');
  selected=audioTracks.slice();
 }
 if(selected.some(track=>track.type==='video'))unsupported('AAC decoding with a selected video stream is not implemented; use -vn');
 if(selected.length!==1)unsupported('AAC decoding requires exactly one selected audio stream');
 const track=selected[0]!,stream=adtsAudioStream(track);
 if(stream.codec!=='aac')unsupported(`MP4 audio ${JSON.stringify(track.codecTag)} is not AAC; only AAC decoding is implemented here`);
 if(stream.sampleRate<=0)throw new ExecutionError('invalid-data','AAC sample rate not set');
 // The RIFF INFO, AIFF NAME/AUTH/ANNO and AU annotation writers would carry the MP4 user data tags.
 if(mp4.info.metadata?.userData==='other'&&!request.stripMetadata&&['wav','aiff','au'].includes(request.outputConfiguration.format))unsupported('MP4 metadata cannot yet be written to '+request.outputConfiguration.format+'; use -map_metadata -1');
 const extradata=stream.codec==='aac'?stream.extradata:null,index=track.index,channels=track.codecChannels||track.containerChannels||0;
 const signature=[track.id,track.sampleCount,stream.sampleRate,channels,extradata?Array.from(extradata).join(','):'none'].join('/');
 const source:AacPacketSource={label:'MP4',extradata,sampleRate:stream.sampleRate,channels,signature,
  packets(signal){
   // Each pass reopens the index so that both read the same packets.
   return (async function*():AsyncGenerator<AacSourcePacket>{
    const reopened=await openMp4Input(reader,{...options,signal});
    const again=reopened.info.tracks[index];
    if(!again||[again.id,again.sampleCount].join('/')!==[track.id,track.sampleCount].join('/'))throw new ExecutionError('invalid-data','MP4 input changed between decode passes');
    for await(const packet of reopened.packets(index)){
     signal.throwIfAborted();
     yield {data:packet.data,...(packet.skipSamples?{skipSamples:Number(packet.skipSamples.skipSamples),discardPadding:Number(packet.skipSamples.discardPadding)}:{}),discard:(packet.flags&4)!==0};
    }
   })();
  }};
 return runAacDecode(command,context,reader,request,source);
}
function adtsAudioStreamSafe(track:Mp4TrackInfo){try{return adtsAudioStream(track);}catch{return null;}}

const MATROSKA:AacInputFormat={label:'Matroska',formats:['matroska','matroska,webm']};
const METADATA_LABEL:Readonly<Record<string,string>>={wav:'WAV',aiff:'AIFF',au:'AU'};
/**
 * Matroska input whose selected stream is an A_AAC track (CodecPrivate AudioSpecificConfig), decoded to a PCM output.
 * Returns null when the file has no A_AAC track or a video track would be selected too, leaving the request to the
 * other Matroska routes.
 */
export async function executeAacMatroskaDecode(command:ParsedCommand,context:BackendContext,source:ReadHandle):Promise<readonly string[]|null>{
 let file:MatroskaFile;
 try{file=await openMatroskaFile(source,{maxReadBytes:context.budget.maxBufferBytes,signal:context.signal,maxHeaderBytes:Math.min(16777216,Math.max(65536,Math.floor(context.budget.maxResidentBytes/8))),maxFrames:Math.max(1,Math.floor(context.budget.maxResidentBytes/128))});}
 catch(error){if(error instanceof MatroskaDemuxError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}
 const aacTracks=file.tracks.filter(track=>track.type==='audio'&&track.codecId==='A_AAC');
 if(!aacTracks.length)return null;
 const selection=streamSelection(command);
 if(selection.videoCapable&&file.tracks.some(track=>track.type==='video')){
  if(!selection.maps.length){if(selection.video)return null;}
  // Only maps this route resolves to an audio track stay here; anything else may select video.
  else if(selection.maps.some(map=>{const match=/^0:(?:(\d+)|a(?::(\d+))?)\??$/.exec(map);if(!match)return true;const found=match[1]!==undefined?file.tracks[Number(match[1])]:file.tracks.filter(track=>track.type==='audio')[Number(match[2]??0)];return found?.type!=='audio';}))return null;
 }
 const request=compileRequest(command,MATROSKA);
 if(file.webm)unsupported('AAC in WebM input is not implemented');
 if(file.attachments)unsupported('Matroska attachments (attachment streams) are not implemented');
 if(file.blockAdditions)unsupported('Matroska BlockAdditions are not implemented');
 if(file.discardPadding)unsupported('Matroska DiscardPadding (skip samples side data) is not implemented');
 if(file.unknownTrackBlocks)unsupported('Matroska blocks for unknown track numbers (demuxer resynchronisation) are not implemented');
 if(file.tracks.some(track=>track.type!=='audio'&&track.type!=='video'))unsupported('Matroska subtitle and metadata tracks next to AAC audio are not implemented');
 const audioTracks=file.tracks.filter(track=>track.type==='audio');
 let track=audioTracks[0]!;
 if(request.maps.length){
  if(request.maps.length!==1)unsupported('AAC decoding requires exactly one selected audio stream');
  const match=/^0:(?:(\d+)|a(?::(\d+))?)\??$/.exec(request.maps[0]!);
  if(!match)return unsupported(`Unsupported Matroska stream mapping: ${request.maps[0]}`);
  const found=match[1]!==undefined?file.tracks[Number(match[1])]:audioTracks[Number(match[2]??0)];
  if(!found||found.type!=='audio')return unsupported('AAC decoding requires the mapped stream to be an audio stream');
  track=found;
 }else if(audioTracks.length>1)unsupported('Automatic selection among several Matroska audio tracks depends on decoded channel counts; use -map');
 if(track.codecId!=='A_AAC')unsupported(`Matroska audio ${JSON.stringify(track.codecId)} is not AAC; only AAC decoding is implemented here`);
 if(track.unsupportedEncoding)unsupported(`Matroska tracks with ${track.unsupportedEncoding} are not implemented`);
 if(track.maxBlockAdditionId||track.blockAdditionMappings)unsupported('Matroska block additions (MaxBlockAdditionID, BlockAdditionMapping) are not implemented');
 const audio=track.audio!;
 if(audio.outputSamplingFrequency!==audio.samplingFrequency)unsupported('Matroska OutputSamplingFrequency (HE-AAC SBR) is not implemented');
 if(!track.codecPrivate.length)unsupported('Matroska A_AAC without a CodecPrivate AudioSpecificConfig is not implemented');
 const sampleRate=Math.trunc(audio.samplingFrequency),channels=Number(audio.channels);
 if(!(sampleRate>0)||channels<1||channels>8)unsupported('Matroska A_AAC track audio settings are not supported');
 const label=METADATA_LABEL[request.outputConfiguration.format];
 if(label&&!request.stripMetadata&&carriesMetadata({file},label))unsupported(`Input metadata for the ${label} muxer is not implemented; use -map_metadata -1`);
 // matroska_parse_tracks: CodecDelay becomes initial_padding (av_rescale_q to 1/sample_rate), which the demuxer injects
 // as skip_samples side data on the stream's first packet. SeekPreRoll only matters for seeking.
 const skip=track.codecDelay>0n?Number((track.codecDelay*BigInt(sampleRate)+500000000n)/1000000000n):0;
 if(!Number.isSafeInteger(skip)||skip>0x7fffffff)unsupported('Matroska CodecDelay out of range');
 const frames=file.frames.filter(frame=>frame.stream===track.index),prefix=track.stripPrefix,extradata=track.codecPrivate.slice();
 const maxReadBytes=context.budget.maxBufferBytes;
 const packetSource:AacPacketSource={label:'Matroska',extradata,sampleRate,channels,signature:[track.index,frames.length,sampleRate,channels].join('/'),
  packets(signal){return (async function*():AsyncGenerator<AacSourcePacket>{let first=true;for(const frame of frames){signal.throwIfAborted();const data=await readMatroskaFrame(source,frame,prefix,maxReadBytes,signal);yield first&&skip?{data,skipSamples:skip}:{data};first=false;}})();}};
 return runAacDecode(command,context,source,request,packetSource);
}

const FLV:AacInputFormat={label:'FLV',formats:['flv']};
/** The decoded stream and its packets as openFlvInput leaves them (flv-input.ts), without importing that route. */
export interface FlvAacStream {
 readonly index:number;readonly extradata:Uint8Array;readonly sampleRate:number;readonly channels:number;
 readonly packets:readonly {readonly data:Uint8Array}[];
 readonly metadata:readonly {readonly key:string;readonly value:string}[];
}
/**
 * FLV input whose selected stream is AAC, decoded to a PCM output. `videoSelected` is true when Native would also select a
 * video stream (a video-capable output without -vn or a map to video): the caller refuses it.
 */
export async function executeAacFlvDecode(command:ParsedCommand,context:BackendContext,reader:ReadHandle,stream:FlvAacStream):Promise<readonly string[]>{
 const request=compileRequest(command,FLV);
 const label=METADATA_LABEL[request.outputConfiguration.format];
 if(label&&!request.stripMetadata&&carriesMetadata({file:{metadata:stream.metadata.map(entry=>[entry.key,entry.value] as [string,string])}},label))unsupported(`Input metadata for the ${label} muxer is not implemented; use -map_metadata -1`);
 const extradata=stream.extradata.slice();
 const source:AacPacketSource={label:'FLV',extradata,sampleRate:stream.sampleRate,channels:stream.channels,signature:[stream.index,stream.packets.length,stream.sampleRate,stream.channels].join('/'),
  packets(signal){return (async function*():AsyncGenerator<AacSourcePacket>{for(const packet of stream.packets){signal.throwIfAborted();yield {data:packet.data};}})();}};
 return runAacDecode(command,context,reader,request,source);
}
const ADTS:AacInputFormat={label:'ADTS',formats:['aac']};
/** adts_aac_probe on the probe buffer: AVPROBE_SCORE_EXTENSION + 1 when three frames follow each other from the start. */
export function adtsProbeScore(buffer:Uint8Array):number{
 const end=buffer.length-7;let maxFrames=0,firstFrames=0;
 for(let start=0;start<end;){
  let at=start,frames=0;
  for(;at<end;frames++){
   if(((buffer[at]!<<8|buffer[at+1]!)&0xfff6)!==0xfff0){if(start!==0)frames=0;break;}
   let size=((buffer[at+3]!&3)<<11)|(buffer[at+4]!<<3)|(buffer[at+5]!>>5);
   if(size<7)break;
   size=Math.min(size,end-at);at+=size;
  }
  maxFrames=Math.max(maxFrames,frames);
  if(start===0)firstFrames=frames;
  start=at+1;
 }
 return firstFrames>=3?51:maxFrames>100?50:maxFrames>=3?25:firstFrames>=1?1:0;
}
/** Declared -f aac, or an undeclared input adts_aac_probe scores above the extension score (three leading ADTS frames). */
export async function acceptAdtsInput(command:ParsedCommand,context:BackendContext,accepted?:ReadHandle):Promise<ReadHandle|null>{
 const input=command.inputs[0]!,declared=lastFormat(input.options);
 if(declared!==undefined&&declared!=='aac')return null;
 if(!input.url.startsWith('/')||input.url==='/')return null;
 let reader=accepted;
 if(!reader){if(declared!=='aac')return null;context.signal.throwIfAborted();const handle=await waitIo(context.filesystem.openRead(input.url),context.signal);reader=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)});}
 if(declared==='aac')return reader;
 const length=Number(reader.size<2048n?reader.size:2048n);
 if(length<9)return null;
 // The probe window is read in budget-sized pieces: a filesystem may cap single reads below 2048 bytes.
 const head=new Uint8Array(length),step=Math.max(1,Math.min(length,context.budget.maxBufferBytes));
 let filled=0;
 while(filled<length){
  const piece=await waitIo(reader.readAt(BigInt(filled),Math.min(step,length-filled),context.signal),context.signal);
  if(!piece.length)break;
  const used=Math.min(piece.length,length-filled);head.set(piece.subarray(0,used),filled);filled+=used;
 }
 return adtsProbeScore(head.subarray(0,filled))>=51?reader:null;
}
/** Raw ADTS input (libavformat/aacdec.c): one packet per ADTS frame, header included; the decoder parses each header. */
export async function executeAacAdtsDecode(command:ParsedCommand,context:BackendContext,reader:ReadHandle):Promise<readonly string[]>{
 const request=compileRequest(command,ADTS),signal=context.signal,size=reader.size;
 const read=async(offset:bigint,length:number)=>{const bytes=await waitIo(reader.readAt(offset,length,signal),signal);if(bytes.length!==length)throw new ExecutionError('invalid-data','Unexpected ADTS read length');return bytes;};
 if(size<7n)throw new ExecutionError('invalid-data','ADTS input is too short');
 const head=await read(0n,Number(size<10n?size:10n));
 if(head[0]===0x49&&head[1]===0x44&&head[2]===0x33)unsupported('ID3v2 tags in ADTS input (metadata and resynchronisation) are not implemented');
 if(size>=128n){const tail=await read(size-128n,3);if(tail[0]===0x54&&tail[1]===0x41&&tail[2]===0x47)unsupported('ID3v1 tags in ADTS input are not implemented');}
 if(size>=32n){const tail=await read(size-32n,8);if(String.fromCharCode(...tail)==='APETAGEX')unsupported('APE tags in ADTS input are not implemented');}
 // The frame index: every frame must start with a sync word and fit in the file (no resynchronisation, no truncated tail).
 const frames:{offset:bigint;size:number}[]=[];
 let first:Uint8Array|undefined;
 for(let offset=0n;offset<size;){
  signal.throwIfAborted();
  if(size-offset<7n)unsupported('A truncated ADTS header at the end of the input is not implemented');
  const header=await read(offset,7);
  if(((header[0]!<<4)|(header[1]!>>4))!==0xfff)unsupported('Data between ADTS frames (demuxer resynchronisation) is not implemented');
  const frameSize=((header[3]!&3)<<11)|(header[4]!<<3)|(header[5]!>>5);
  if(frameSize<7)throw new ExecutionError('invalid-data','Invalid ADTS frame size');
  if(offset+BigInt(frameSize)>size)unsupported('A truncated final ADTS frame is not implemented');
  first??=header;
  frames.push({offset,size:frameSize});offset+=BigInt(frameSize);
  if(frames.length>Math.max(1,Math.floor(context.budget.maxResidentBytes/64)))throw new ExecutionError('resource-budget','ADTS frame index exceeds the resident budget');
 }
 if(!first)throw new ExecutionError('invalid-data','ADTS input has no frame');
 // The aac parser fills the codec parameters from the first header (find_stream_info).
 const samplingIndex=(first[2]!>>2)&15,chanConfig=((first[2]!&1)<<2)|(first[3]!>>6),rates=[96000,88200,64000,48000,44100,32000,24000,22050,16000,12000,11025,8000,7350];
 const sampleRate=rates[samplingIndex]??0,channels=[0,1,2,3,4,5,6,8][chanConfig]!;
 if(!sampleRate)throw new ExecutionError('invalid-data','Invalid ADTS sampling frequency index');
 if(!channels)unsupported('ADTS streams with channel configuration 0 (PCE) are not implemented');
 const packetSource:AacPacketSource={label:'ADTS',extradata:null,sampleRate,channels,signature:[frames.length,sampleRate,channels].join('/'),
  packets(passSignal){return (async function*():AsyncGenerator<AacSourcePacket>{for(const frame of frames){passSignal.throwIfAborted();const bytes=await waitIo(reader.readAt(frame.offset,frame.size,passSignal),passSignal);if(bytes.length!==frame.size)throw new ExecutionError('invalid-data','Unexpected ADTS read length');yield {data:bytes};}})();}};
 return runAacDecode(command,context,reader,request,packetSource);
}

const CAF:AacInputFormat={label:'CAF',formats:['caf']};
/**
 * CAF input whose stream is AAC (cafdec.c: the esds kuki cookie's DecSpecificInfo as extradata, pakt priming and
 * remainder frames as AV_PKT_DATA_SKIP_SAMPLES on the first and last packets), decoded to a PCM output.
 */
export async function executeAacCafDecode(command:ParsedCommand,context:BackendContext,reader:ReadHandle,demux:CafDemux):Promise<readonly string[]>{
 const request=compileRequest(command,CAF);
 const stream=demux.stream;
 if(request.maps.length>1||request.maps.some(map=>!/^0(?::(?:0|a(?::0)?))?\??$/.test(map)))unsupported('AAC decoding requires exactly one selected audio stream');
 const label=METADATA_LABEL[request.outputConfiguration.format];
 if(label&&!request.stripMetadata&&demux.metadata.some(([key])=>key.toLowerCase()!=='encoder'))unsupported(`Input metadata for the ${label} muxer is not implemented; use -map_metadata -1`);
 // The backward-compatible SBR sync extension sets the stream rate to the SBR rate; the SBR decoder is not ported.
 if(stream.extradata&&aacCookieParameters(stream.extradata).sbr)unsupported('HE-AAC (SBR signalled by the AudioSpecificConfig sync extension) in CAF is not implemented');
 // A read_packet error ends the packets ("Error during demuxing", exit 0), as caf-input.ts cafDemuxErrorReporter.
 let demuxReported=false;const demuxError=(message:string)=>{if(demuxReported)return;demuxReported=true;context.reportDiagnostic?.({code:'caf-demux-error',message:'Error during demuxing: '+message});};
 const extradata=stream.extradata?stream.extradata.slice():null;
 const source:AacPacketSource={label:'CAF',extradata,sampleRate:stream.sampleRate,channels:stream.channels,signature:[stream.numPackets,stream.numBytes,stream.sampleRate,stream.channels].join('/'),
  packets(signal){return (async function*():AsyncGenerator<AacSourcePacket>{
   try{
    for await(const packet of cafPacketsUntilError(demux,demuxError)){
     signal.throwIfAborted();
     const side=packet.skipSamples;
     yield side?{data:packet.data,...(side.start?{skipSamples:side.start}:{}),...(side.end?{discardPadding:side.end}:{})}:{data:packet.data};
    }
   }catch(error){if(error instanceof CafError)throw new ExecutionError(error.code==='invalid-data'?'invalid-data':error.code==='resource-limit'?'resource-budget':'unsupported-command',error.message);throw error;}
  })();}};
 return runAacDecode(command,context,reader,request,source);
}
