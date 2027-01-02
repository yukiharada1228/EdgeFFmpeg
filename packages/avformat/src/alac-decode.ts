// SPDX-License-Identifier: LGPL-2.1-or-later
// ALAC decoding to PCM outputs: the ALAC decoder (libavcodec/alac.c through @edge-ffmpeg/avcodec) fed by the MP4/MOV
// demuxer (libavformat/mov.c: the 'alac' sample entry, the 'alac' extradata atom, directly or inside 'wave', and
// mov_finalize_stsd_codec's channel count and sample rate from the cookie) or by Matroska A_ALAC tracks
// (libavformat/matroskadec.c: the 12-byte atom header prepended to CodecPrivate). The fftools option rules follow the
// AAC decode route. See ../NOTICE-ALAC.
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {AlacDecoder,AlacError,ALAC_EXTRADATA_SIZE} from '@edge-ffmpeg/avcodec';
import type {AlacDecodedFrame} from '@edge-ffmpeg/avcodec';
import {cafPacketsUntilError,CafError,MatroskaDemuxError,openMatroskaFile} from '@edge-ffmpeg/containers';
import type {CafDemux,MatroskaFile,Mp4Input,Mp4TrackInfo} from '@edge-ffmpeg/containers';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {resolveFlacOutput} from './flac-output.js';
import {compileFlacTransform,executeDecodedAudioTransform} from './flac-transform.js';
import type {DecodedAudioMetadata,DecodedAudioSource,DecodedAudioSourceOptions} from './decoded-audio-source.js';
import {openMp4Input} from './open-mp4-input.js';
import {selectMp4Tracks} from './mp4-selection.js';
import {carriesMetadata} from './matroska-input-decode.js';
import {readMatroskaFrame} from './matroska-input.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
const lastFormat=(options:readonly {readonly name:string;readonly value:string|null}[])=>options.filter(option=>option.name==='-f').at(-1)?.value??undefined;

/** One demuxed ALAC packet; discardPadding is the AV_PKT_DATA_SKIP_SAMPLES discard count (CAF remainder frames). */
export interface AlacSourcePacket {readonly data:Uint8Array;readonly discardPadding?:number}
/** The demuxed stream: the decoder extradata and a fresh packet iterator per pass. */
export interface AlacPacketSource {
 readonly label:string;readonly extradata:Uint8Array;readonly channels:number;
 readonly signature:string;
 packets(signal:AbortSignal):AsyncIterator<AlacSourcePacket>;
}
const translate=(error:unknown):unknown=>error instanceof AlacError?new ExecutionError(error.code==='unsupported'?'unsupported-command':'invalid-data',error.message):error;
const littleEndian=new Uint8Array(Uint16Array.of(1).buffer)[0]===1;

/**
 * Decoded ALAC audio for the shared decoded-audio passes. The decoder's s16p/s32p planes are interleaved into s16/s32
 * (an exact repacking, as the PCM encoders' swresample conversion of planar input). Borrowed frames stay valid until the
 * next call or close.
 */
export function decodeAlacAudioFrames(source:AlacPacketSource,options:DecodedAudioSourceOptions):DecodedAudioSource{
 const {resources,signal,maxBytesPerSample=1,inputSeekUs}=options;
 const maxFrameBytes=Math.min(options.maxFrameBytes,resources.budget.maxBufferBytes);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||!Number.isSafeInteger(maxBytesPerSample)||maxBytesPerSample<1||maxBytesPerSample>8)throw new ExecutionError('resource-budget','Invalid ALAC frame bounds');
 if(inputSeekUs!==undefined)throw new ExecutionError('unsupported-seek','ALAC input seeking is not supported');
 if(!littleEndian)throw new ExecutionError('unsupported-command','ALAC decoding requires a little-endian host');
 const controller=new AbortController(),active=controller.signal,returned=Symbol('ALAC returned');
 let metadata:DecodedAudioMetadata|null=null,preparing:Promise<DecodedAudioMetadata>|undefined,pending:Promise<IteratorResult<AudioFrameData>>|undefined;
 let closed=false,busy=false,position=0n,at=0,held:{planes:Uint8Array[];samples:number}|undefined,releaseHeld:(()=>void)|undefined;
 let packets:AsyncIterator<AlacSourcePacket>|undefined,decoder:AlacDecoder|undefined,first:AlacDecodedFrame|undefined;
 const release=()=>{releaseHeld?.();releaseHeld=undefined;held=undefined;at=0;};
 const stop=(reason:unknown)=>{if(!closed){closed=true;release();signal.removeEventListener('abort',abort);resources.signal.removeEventListener('abort',resourceAbort);controller.abort(reason);void packets?.return?.();}};
 const abort=()=>stop(signal.reason),resourceAbort=()=>stop(resources.signal.reason);
 signal.addEventListener('abort',abort,{once:true});resources.signal.addEventListener('abort',resourceAbort,{once:true});if(signal.aborted)abort();else if(resources.signal.aborted)resourceAbort();
 async function decodeOne():Promise<AlacDecodedFrame|null>{
  for(;;){
   const next=await packets!.next();active.throwIfAborted();
   if(next.done)return null;
   const packet=next.value;
   if(packet.data.length>resources.budget.maxBufferBytes)throw new ExecutionError('resource-budget','ALAC packet exceeds the buffer budget');
   if(!packet.data.length)throw new ExecutionError('unsupported-command','Empty ALAC packets are not supported');
   const encoded=resources.allocate(packet.data.length);
   let frame;
   try{encoded.data.set(packet.data);frame=decoder!.decode(encoded.data);}finally{encoded.release();}
   if(!frame)continue;
   // decode.c discard_samples: discard_padding applies only when it does not exceed the frame (a whole-frame discard drops it).
   const padding=packet.discardPadding??0;
   if(padding>0&&padding<=frame.samples){if(padding===frame.samples)continue;return {...frame,samples:frame.samples-padding};}
   return frame;
  }
 }
 async function prepare():Promise<DecodedAudioMetadata>{
  if(active.aborted)throw active.reason;
  if(!preparing){preparing=(async()=>{
   packets=source.packets(active);
   decoder=new AlacDecoder({extradata:source.extradata,channels:source.channels});
   const frame=await decodeOne();
   if(!frame)throw new ExecutionError('invalid-data',`${source.label} stream has no decodable ALAC frame`);
   first=frame;
   const s16=decoder.sampleFormat==='s16p',rate=decoder.sampleRate;
   if(!(rate>0))throw new ExecutionError('invalid-data','ALAC sample rate not set');
   metadata=Object.freeze({channels:decoder.channels,sampleRate:rate,bitsPerSample:decoder.sampleSize,totalSamples:0n,maxBlockSamples:decoder.maxSamplesPerFrame,channelMask:BigInt(decoder.channelMask),channelLayout:decoder.channelLayout,sampleFormat:s16?'s16' as const:'s32' as const,timeBase:Object.freeze({num:1n,den:BigInt(rate)}),sourceStartUs:0n});
   return metadata;
  })().catch(error=>{const translated=translate(error);stop(translated);throw translated;});void preparing.catch(()=>{});}
  return preparing;
 }
 async function decodeNext(meta:DecodedAudioMetadata):Promise<boolean>{
  let frame=first;first=undefined;
  frame??=await decodeOne()??undefined;
  if(!frame)return false;
  const width=meta.sampleFormat==='s16'?2:4,channels=meta.channels,count=frame.samples,bytes=count*channels*width;
  if(bytes>maxFrameBytes)throw new ExecutionError('resource-budget','ALAC decoded frame exceeds the buffer budget');
  releaseHeld=resources.reserveExternalMemory(bytes);
  const packed=width===2?new Int16Array(count*channels):new Int32Array(count*channels);
  for(let ch=0;ch<channels;ch++){const plane=frame.planes[ch]!;for(let i=0;i<count;i++)packed[i*channels+ch]=plane[i]!;}
  held={planes:[new Uint8Array(packed.buffer)],samples:count};
  return true;
 }
 async function next():Promise<IteratorResult<AudioFrameData>>{
  if(busy)throw new ExecutionError('invalid-arguments','Concurrent ALAC frame reads');
  if(active.aborted){if(active.reason===returned)return {done:true,value:undefined};throw active.reason;}
  busy=true;
  pending=(async()=>{try{
   const meta=await prepare();active.throwIfAborted();
   if(held&&at===held.samples)release();
   if(!held&&!await decodeNext(meta)){stop(returned);return {done:true,value:undefined};}
   const frame=held!,width=meta.sampleFormat==='s16'?2:4,stride=width*meta.channels;
   const count=Math.min(frame.samples-at,Math.floor(resources.budget.maxBufferBytes/(meta.channels*Math.max(width,maxBytesPerSample))));
   if(count<1)throw new ExecutionError('resource-budget','ALAC converted sample exceeds the buffer budget');
   const out:AudioFrameData={sampleRate:meta.sampleRate,channels:meta.channels,channelLayout:meta.channelLayout,sampleFormat:meta.sampleFormat,samples:count,planes:[frame.planes[0]!.subarray(at*stride,(at+count)*stride)],pts:{value:position,timeBase:meta.timeBase}};
   at+=count;position+=BigInt(count);return {done:false,value:out};
  }catch(error){const translated=translate(error);stop(translated);throw translated;}finally{busy=false;}})();return pending;
 }
 async function close(){stop(returned);await Promise.allSettled([preparing,pending]);}
 return {[Symbol.asyncIterator](){return this;},get metadata(){return metadata;},prepare,next,close,async return(){await close();return {done:true,value:undefined};},async throw(reason?:unknown){await close();throw reason;}};
}

function checkPaths(command:ParsedCommand){
 const inputPath=command.inputs[0]!.url,outputPath=command.outputs[0]!.url;
 if([inputPath,outputPath].some(path=>!path.startsWith('/')||path==='/'||path.split('/').includes('..')))unsupported('ALAC decode requires absolute normalized virtual paths');
 if(inputPath.replace(/\/{2,}/g,'/')===outputPath.replace(/\/{2,}/g,'/'))unsupported('ALAC input/output paths must differ');
 return {inputPath,outputPath};
}
/** Option validation of one decoded ALAC request; every refusal happens before any output I/O. */
function compileRequest(command:ParsedCommand,formats:readonly string[],label:string){
 const inputFile=command.inputs[0]!,output=command.outputs[0]!;
 const {inputPath,outputPath}=checkPaths(command);
 for(const option of [...command.global,...inputFile.options,...output.options]){
  const flag=['-y','-n','-hide_banner','-bitexact','-vn','-an','-sn','-dn'].includes(option.name);
  if(flag?option.value!==null:typeof option.value!=='string'||option.value.length===0)throw new ExecutionError('invalid-arguments','Invalid ALAC option value: '+option.name);
 }
 let overwrite=false,noOverwrite=false,bitexact=false,format:string|null=null,codec:string|null=null,frames:bigint|null=null,audio=true,video=true,stripMetadata=false;
 const maps:string[]=[];
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-bitexact')bitexact=true;
  else if(option.name!=='-hide_banner')unsupported('Unsupported ALAC global option: '+option.name);
 }
 for(const option of inputFile.options){
  if(option.name==='-f'){if(!formats.includes(option.value??''))unsupported(`Unsupported ${label} input format: ${option.value}`);}
  else if(codecOption(option.name)){if(option.value!=='alac')unsupported(`Unsupported ALAC decoder: ${option.value} (the alac decoder is implemented)`);}
  else if(['-ss','-t','-to','-sseof','-itsoffset'].includes(option.name))unsupported('ALAC input time selection and seeking are not supported');
  else if(option.name==='-extra_bits_bug')unsupported('The ALAC extra_bits_bug option is not implemented');
  else if(!(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported('Unsupported ALAC input option: '+option.name);
 }
 for(const option of output.options){
  if(codecOption(option.name))codec=option.value;
  else if(option.name==='-f')format=option.value;
  else if(option.name==='-map')maps.push(option.value??'');
  else if(option.name==='-an')audio=false;
  else if(option.name==='-vn')video=false;
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(['-frames','-frames:a','-frames:a:0','-frames:0','-aframes'].includes(option.name)){try{frames=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
  else if(option.name==='-map_metadata'){if(!['0','-1'].includes(option.value??''))unsupported('Unsupported ALAC metadata mapping');stripMetadata=option.value==='-1';}
  else if(['-ss','-t','-to'].includes(option.name))unsupported('ALAC output time selection is not supported');
  else if(['-ac','-ac:a','-ac:a:0','-ar','-ar:a','-ar:a:0'].includes(option.name))unsupported('Channel and sample-rate conversion after ALAC decoding are not supported');
  else if(['-af','-filter:a','-filter:a:0','-filter','-filter:0'].includes(option.name))throw new ExecutionError('unsupported-filter','Audio filters after ALAC decoding are not supported');
  else if(!['-sn','-dn'].includes(option.name))unsupported('Unsupported ALAC output option: '+option.name);
 }
 if(!audio)unsupported('ALAC decoding requires the audio stream to be selected (-an leaves no stream)');
 if(codec==='copy')unsupported('ALAC stream copy into PCM outputs is not supported');
 const outputConfiguration=resolveFlacOutput(format,codec,outputPath,'ALAC',{frameMd5:true});
 return {inputPath,outputPath,overwrite,noOverwrite,bitexact,frames,maps,video,stripMetadata,outputConfiguration};
}
type AlacRequest=ReturnType<typeof compileRequest>;

async function runAlacDecode(command:ParsedCommand,context:BackendContext,reader:ReadHandle,request:AlacRequest,source:AlacPacketSource):Promise<readonly string[]>{
 const {outputConfiguration}=request,budget=Object.freeze({...context.budget}),signal=context.signal;
 const filesystem=context.filesystem,openRead=filesystem.openRead.bind(filesystem),openWrite=filesystem.openWrite.bind(filesystem),exists=filesystem.outputExists?.bind(filesystem);
 const stableContext={...context,filesystem:{openRead,openWrite,...(exists?{outputExists:exists}:{})},budget,signal};
 const transform=compileFlacTransform(command,outputConfiguration,true,'ALAC')!;
 const resources=new ResourceContext(budget,signal);
 return executeDecodedAudioTransform(reader,stableContext,resources,{label:'ALAC',maxReadBytes:65536,maxFrameBytes:4194304,createSource:limits=>decodeAlacAudioFrames(source,limits)},transform,outputConfiguration,{input:request.inputPath,output:request.outputPath},{frameLimit:request.frames,overwrite:request.overwrite,noOverwrite:request.noOverwrite,bitexact:request.bitexact});
}
function waitIo<T>(pending:PromiseLike<T>,signal:AbortSignal):Promise<T>{return new Promise((resolve,reject)=>{const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});void Promise.resolve(pending).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});if(signal.aborted){signal.removeEventListener('abort',abort);abort();}});}

/** Child boxes of a sound sample entry (after the v0 or v1 SoundDescription). */
function boxes(data:Uint8Array,start:number,end:number):{type:string;start:number;end:number}[]{
 const view=new DataView(data.buffer,data.byteOffset,data.byteLength),out:{type:string;start:number;end:number}[]=[];
 for(let at=start;at+8<=end;){const size=view.getUint32(at);if(size<8||at+size>end)break;out.push({type:String.fromCharCode(...data.subarray(at+4,at+8)),start:at,end:at+size});at+=size;}
 return out;
}
/**
 * mov.c's ALAC extradata for a sample entry: the 'alac' atom among the entry's child atoms (mov_read_alac through
 * mov_read_default), or inside 'wave' (mov_read_wave reads frma, then the same atom). Null when there is none.
 */
export function mp4AlacExtradata(track:Mp4TrackInfo):Uint8Array|null{
 const entry=track.sampleEntry;if(track.codecTag!=='alac'||entry.length<36)return null;
 const version=(entry[16]!<<8)|entry[17]!,start=version===1?52:36;
 for(const box of boxes(entry,start,entry.length)){
  if(box.type==='alac')return entry.slice(box.start,box.end);
  if(box.type==='wave'){const inner=boxes(entry,box.start+8,box.end).find(part=>part.type==='alac');if(inner)return entry.slice(inner.start,inner.end);}
 }
 return null;
}
const MP4_FORMATS=['mp4','mov','m4a'];
/** MP4/MOV input whose audio track is ALAC, decoded to a PCM output; null (other MP4 routes) without an ALAC track. */
export async function executeAlacMp4Decode(command:ParsedCommand,context:BackendContext,accepted?:ReadHandle):Promise<readonly string[]|null>{
 const {inputPath}=checkPaths(command);
 const maxIndexBytes=Math.floor(context.budget.maxResidentBytes/8),maxSamples=Math.min(1048576,Math.floor(maxIndexBytes/128));
 if(maxSamples<1||maxIndexBytes<1024)throw new ExecutionError('resource-budget','MP4 indexing budget is too small');
 context.signal.throwIfAborted();
 const handle=accepted??await waitIo(context.filesystem.openRead(inputPath),context.signal);
 const reader:ReadHandle=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle),...(handle.probeRead?{probeRead:handle.probeRead.bind(handle)}:{})});
 const options={maxReadBytes:context.budget.maxBufferBytes,maxMoovBytes:maxIndexBytes,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxSamples,maxTracks:64,maxBoxes:Math.max(64,maxSamples*8),maxDepth:32,signal:context.signal,quickTimeAlac:true};
 let mp4:Mp4Input;
 try{mp4=await openMp4Input(reader,options);}catch(error){if(error instanceof ExecutionError)throw error;return null;}
 const tracks=mp4.info.tracks,audioTracks=tracks.filter(track=>track.type==='audio');
 if(!audioTracks.some(track=>track.codecTag==='alac'))return null;
 if(tracks.some(track=>track.type==='video')){
  const output=command.outputs[0]!;
  if(!output.options.some(option=>option.name==='-vn')&&['framecrc','framemd5'].includes(lastFormat(output.options)??''))unsupported('ALAC decoding with a selected video stream is not implemented; use -vn');
 }
 const request=compileRequest(command,MP4_FORMATS,'MP4');
 let selected:Mp4TrackInfo[];
 if(request.maps.length)selected=selectMp4Tracks(tracks,request.maps,maxSamples,request.video,true);
 else{
  if(audioTracks.length>1)unsupported('Automatic selection among several MP4 audio tracks depends on decoded channel counts; use -map');
  selected=audioTracks.slice();
 }
 if(selected.some(track=>track.type==='video'))unsupported('ALAC decoding with a selected video stream is not implemented; use -vn');
 if(selected.length!==1)unsupported('ALAC decoding requires exactly one selected audio stream');
 const track=selected[0]!;
 if(track.codecTag!=='alac')unsupported(`MP4 audio ${JSON.stringify(track.codecTag)} is not ALAC`);
 const extradata=mp4AlacExtradata(track);
 if(!extradata||extradata.length<ALAC_EXTRADATA_SIZE)throw new ExecutionError('invalid-data','extradata is too small');
 if(extradata.length!==ALAC_EXTRADATA_SIZE)unsupported('ALAC extradata atoms other than the 36-byte magic cookie are not implemented');
 // A udta holding only the encoder string (ilst \u00a9too, QuickTime \u00a9swr/\u00a9too) is replaced by the muxer's own encoder tag.
 if(mp4.info.metadata?.userData==='other'&&mp4.info.metadata.encoder===undefined&&!request.stripMetadata&&['wav','aiff','au'].includes(request.outputConfiguration.format))unsupported('MP4 metadata cannot yet be written to '+request.outputConfiguration.format+'; use -map_metadata -1');
 if(track.initialPadding)unsupported('ALAC tracks with an edit-list start offset (skip samples) are not implemented');
 const index=track.index,channels=extradata[21]!||track.containerChannels||0;
 const source:AlacPacketSource={label:'MP4',extradata,channels,signature:[track.id,track.sampleCount].join('/'),
  packets(signal){
   return (async function*():AsyncGenerator<AlacSourcePacket>{
    const reopened=await openMp4Input(reader,{...options,signal});
    const again=reopened.info.tracks[index];
    if(!again||[again.id,again.sampleCount].join('/')!==[track.id,track.sampleCount].join('/'))throw new ExecutionError('invalid-data','MP4 input changed between decode passes');
    for await(const packet of reopened.packets(index)){
     signal.throwIfAborted();
     if(packet.skipSamples||(packet.flags&4))unsupported('ALAC packets with skip samples or discard flags (edit lists) are not implemented');
     yield {data:packet.data};
    }
   })();
  }};
 return runAlacDecode(command,context,reader,request,source);
}

const MATROSKA_FORMATS=['matroska','matroska,webm'];
/** Matroska input whose selected stream is an A_ALAC track, decoded to a PCM output; null without an A_ALAC track. */
export async function executeAlacMatroskaDecode(command:ParsedCommand,context:BackendContext,source:ReadHandle):Promise<readonly string[]|null>{
 let file:MatroskaFile;
 try{file=await openMatroskaFile(source,{maxReadBytes:context.budget.maxBufferBytes,signal:context.signal,maxHeaderBytes:Math.min(16777216,Math.max(65536,Math.floor(context.budget.maxResidentBytes/8))),maxFrames:Math.max(1,Math.floor(context.budget.maxResidentBytes/128))});}
 catch(error){if(error instanceof MatroskaDemuxError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}
 if(!file.tracks.some(track=>track.type==='audio'&&track.codecId==='A_ALAC'))return null;
 const request=compileRequest(command,MATROSKA_FORMATS,'Matroska');
 if(file.webm)unsupported('ALAC in WebM input is not implemented');
 if(file.attachments)unsupported('Matroska attachments (attachment streams) are not implemented');
 if(file.blockAdditions)unsupported('Matroska BlockAdditions are not implemented');
 if(file.discardPadding)unsupported('Matroska DiscardPadding (skip samples side data) is not implemented');
 if(file.unknownTrackBlocks)unsupported('Matroska blocks for unknown track numbers (demuxer resynchronisation) are not implemented');
 if(file.tracks.some(track=>track.type!=='audio'))unsupported('Matroska tracks other than audio next to ALAC are not implemented');
 const audioTracks=file.tracks.filter(track=>track.type==='audio');
 let track=audioTracks[0]!;
 if(request.maps.length){
  if(request.maps.length!==1)unsupported('ALAC decoding requires exactly one selected audio stream');
  const match=/^0(?::(?:(\d+)|a(?::(\d+))?))?\??$/.exec(request.maps[0]!);
  if(!match)return unsupported(`Unsupported Matroska stream mapping: ${request.maps[0]}`);
  if(match[1]===undefined&&match[2]===undefined&&audioTracks.length>1)unsupported('ALAC decoding requires exactly one selected audio stream');
  const found=match[1]!==undefined?file.tracks[Number(match[1])]:audioTracks[Number(match[2]??0)];
  if(!found||found.type!=='audio')return unsupported('ALAC decoding requires the mapped stream to be an audio stream');
  track=found;
 }else if(audioTracks.length>1)unsupported('Automatic selection among several Matroska audio tracks depends on decoded channel counts; use -map');
 if(track.codecId!=='A_ALAC')unsupported(`Matroska audio ${JSON.stringify(track.codecId)} is not ALAC`);
 if(track.unsupportedEncoding)unsupported(`Matroska tracks with ${track.unsupportedEncoding} are not implemented`);
 if(track.maxBlockAdditionId||track.blockAdditionMappings)unsupported('Matroska block additions (MaxBlockAdditionID, BlockAdditionMapping) are not implemented');
 if(track.codecDelay>0n)unsupported('Matroska CodecDelay on an ALAC track (skip samples) is not implemented');
 if(!track.codecPrivate.length)throw new ExecutionError('invalid-data','extradata is too small');
 // matroska_parse_tracks: the atom size, 'alac' tag and version the decoder expects, then CodecPrivate.
 const extradata=new Uint8Array(12+track.codecPrivate.length),view=new DataView(extradata.buffer);
 view.setUint32(0,extradata.length);extradata.set([0x61,0x6c,0x61,0x63],4);extradata.set(track.codecPrivate,12);
 if(extradata.length<ALAC_EXTRADATA_SIZE)throw new ExecutionError('invalid-data','extradata is too small');
 const METADATA_LABEL:Readonly<Record<string,string>>={wav:'WAV',aiff:'AIFF',au:'AU'},label=METADATA_LABEL[request.outputConfiguration.format];
 if(label&&!request.stripMetadata&&carriesMetadata({file},label))unsupported(`Input metadata for the ${label} muxer is not implemented; use -map_metadata -1`);
 const channels=Number(track.audio?.channels??0),frames=file.frames.filter(frame=>frame.stream===track.index),prefix=track.stripPrefix,maxReadBytes=context.budget.maxBufferBytes;
 const packetSource:AlacPacketSource={label:'Matroska',extradata,channels,signature:[track.index,frames.length].join('/'),
  packets(signal){return (async function*():AsyncGenerator<AlacSourcePacket>{for(const frame of frames){signal.throwIfAborted();yield {data:await readMatroskaFrame(source,frame,prefix,maxReadBytes,signal)};}})();}};
 return runAlacDecode(command,context,source,request,packetSource);
}

/**
 * CAF input whose stream is ALAC (cafdec.c: the 'alac' kuki cookie, old frma-prefixed or new 24-byte form, as 36-byte
 * extradata; packets from the packet table with the remainder frames as discard padding), decoded to a PCM output.
 */
export async function executeAlacCafDecode(command:ParsedCommand,context:BackendContext,reader:ReadHandle,demux:CafDemux):Promise<readonly string[]>{
 const request=compileRequest(command,['caf'],'CAF');
 const stream=demux.stream,extradata=stream.extradata;
 if(!extradata||extradata.length<ALAC_EXTRADATA_SIZE)throw new ExecutionError('invalid-data','extradata is too small');
 if(stream.initialPadding)unsupported('ALAC in CAF with priming frames (skip samples) is not implemented');
 if(request.maps.length>1||request.maps.some(map=>!/^0(?::(?:0|a(?::0)?))?\??$/.test(map)))unsupported('ALAC decoding requires exactly one selected audio stream');
 const tags=demux.metadata.some(([key])=>key.toLowerCase()!=='encoder');
 if(tags&&!request.stripMetadata&&['wav','aiff','au'].includes(request.outputConfiguration.format))unsupported('CAF metadata cannot yet be written to '+request.outputConfiguration.format+'; use -map_metadata -1');
 // A read_packet error ends the packets ("Error during demuxing", exit 0), as caf-input.ts cafDemuxErrorReporter.
 let demuxReported=false;const demuxError=(message:string)=>{if(demuxReported)return;demuxReported=true;context.reportDiagnostic?.({code:'caf-demux-error',message:'Error during demuxing: '+message});};
 const source:AlacPacketSource={label:'CAF',extradata,channels:extradata[21]||stream.channels,signature:[stream.numPackets,stream.numBytes].join('/'),
  packets(signal){
   return (async function*():AsyncGenerator<AlacSourcePacket>{
    try{
     for await(const packet of cafPacketsUntilError(demux,demuxError)){signal.throwIfAborted();yield packet.skipSamples?.end?{data:packet.data,discardPadding:packet.skipSamples.end}:{data:packet.data};}
    }catch(error){if(error instanceof CafError)throw new ExecutionError(error.code==='invalid-data'?'invalid-data':error.code==='resource-limit'?'resource-budget':'unsupported-command',error.message);throw error;}
   })();
  }};
 return runAlacDecode(command,context,reader,request,source);
}
