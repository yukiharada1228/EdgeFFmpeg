// SPDX-License-Identifier: LGPL-2.1-or-later
// The global, stream and chapter metadata the pinned FFmpeg 9.0.2 demuxers leave after avformat_find_stream_info,
// read through the port's existing demuxers: libavformat/ffmetadec.c, mov.c (mov_read_ftyp, mov_read_mdhd language,
// mov_read_hdlr handler_name, mov_parse_stsd_video's compressor name), matroskadec.c, mp3dec.c/id3v2.c, flacdec.c
// with oggparsevorbis.c chapters, and oggdec.c. Inputs whose metadata the port cannot read byte for byte are refused
// when that metadata would be used. See ../NOTICE-FFMETADATA.
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {OggDict,mp4CreationTimeString,FfmetadataOpenError,FfmetadataRefusal,OggDemuxError,MatroskaDemuxError,demuxOgg,ffmetadataProbeScore,matroskaProbeScore,openFlacDemux,openMatroskaFile,parseFfmetadata} from '@edge-ffmpeg/containers';
import type {Mp4Input} from '@edge-ffmpeg/containers';
import {openMp4Input} from './open-mp4-input.js';
import {acceptMp3Input} from './mp3-decode.js';
import {byteStringOf} from './metadata-mapping.js';
import type {MetadataChapter,MetadataInput,MetadataInputStream} from './metadata-mapping.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** The demuxers this metadata route reads. */
export type MetadataInputFormat='ffmetadata'|'mp4'|'matroska'|'mp3'|'flac'|'ogg';
const DECLARED:Readonly<Record<string,MetadataInputFormat>>={ffmetadata:'ffmetadata',mp4:'mp4',mov:'mp4',m4a:'mp4','3gp':'mp4','3g2':'mp4',mj2:'mp4',matroska:'matroska',webm:'matroska',mp3:'mp3',flac:'flac',ogg:'ogg'};
const rawByteString=(bytes:Uint8Array)=>{let out='';for(let i=0;i<bytes.length;i+=8192)out+=String.fromCharCode(...bytes.subarray(i,i+8192));return out;};
const cBytes=(bytes:Uint8Array)=>{const end=bytes.indexOf(0);return end<0?bytes:bytes.subarray(0,end);};
const dictOf=(entries:Iterable<readonly [string,string]>)=>{const dict=new OggDict();for(const [key,value] of entries)dict.set(key,value);return dict;};
/** Decoded strings that may have lost bytes (U+FFFD from invalid UTF-8) cannot be written back exactly. */
const lossless=(entries:readonly (readonly [string,string])[])=>entries.every(([key,value])=>!key.includes('�')&&!value.includes('�'));

async function readAll(source:ReadHandle,context:BackendContext,label:string):Promise<Uint8Array>{
  const limit=Math.max(65536,Math.floor(context.budget.maxResidentBytes/4));
  if(source.size>BigInt(limit))throw new ExecutionError('resource-budget',`${label} input of ${source.size} bytes exceeds the ${limit}-byte input budget`);
  const size=Number(source.size),out=new Uint8Array(size);
  for(let filled=0;filled<size;){
    context.signal.throwIfAborted();
    const requested=Math.min(context.budget.maxBufferBytes,size-filled),bytes=await source.readAt(BigInt(filled),requested,context.signal);
    context.signal.throwIfAborted();
    if(!bytes.length||bytes.length>requested)throw new ExecutionError('invalid-data',`Unexpected ${label} read length`);
    out.set(bytes,filled);filled+=bytes.length;
  }
  return out;
}

/** av_find_input_format by -f, or the probe winner among the scoped demuxers; other inputs are refused. */
export async function detectMetadataInput(file:ParsedCommand['inputs'][number],source:ReadHandle,context:BackendContext):Promise<MetadataInputFormat>{
  const declared=file.options.filter(option=>option.name==='-f').at(-1)?.value;
  if(declared!==undefined){const format=declared===null?undefined:DECLARED[declared];return format??unsupported(`Input format ${JSON.stringify(declared)} is not implemented for metadata mapping (implemented: ffmetadata, mp4/mov, matroska/webm, mp3, flac, ogg)`);}
  const head=source.size>0n?await source.readAt(0n,Number(source.size<4096n?source.size:4096n),context.signal):new Uint8Array(0);
  context.signal.throwIfAborted();
  if(ffmetadataProbeScore(head)===100)return 'ffmetadata';
  if(head.length>=8&&head[4]===0x66&&head[5]===0x74&&head[6]===0x79&&head[7]===0x70)return 'mp4';
  const matroska=matroskaProbeScore(head);
  if(matroska===100)return 'matroska';
  if(matroska>0)unsupported('EBML input with an unknown DocType is not implemented; specify -f matroska');
  if(head.length>=6&&String.fromCharCode(...head.subarray(0,4))==='OggS'&&head[4]===0)return 'ogg';
  if(head.length>=4&&String.fromCharCode(...head.subarray(0,4))==='fLaC')return 'flac';
  if(await acceptMp3Input({global:[],inputs:[file],outputs:[]},context,source))return 'mp3';
  return unsupported(`Input ${file.url} is not an implemented metadata source (implemented: ffmetadata, MP4/ISO BMFF, Matroska/WebM, MP3, FLAC and Ogg)`);
}

/** Opens one input and snapshots its metadata model; open failures of the ffmetadata demuxer keep Native's statuses. */
export async function openMetadataInput(file:ParsedCommand['inputs'][number],format:MetadataInputFormat,source:ReadHandle,context:BackendContext):Promise<MetadataInput>{
  switch(format){
    case 'ffmetadata':return openFfmetadataInput(file.url,source,context);
    case 'mp4':return openMp4MetadataInput(file.url,source,context);
    case 'matroska':return openMatroskaMetadataInput(file.url,source,context);
    case 'mp3':return openMp3MetadataInput(file,source,context);
    case 'flac':return openFlacMetadataInput(file.url,source,context);
    case 'ogg':return openOggMetadataInput(file.url,source,context);
  }
}

export async function openFfmetadataInput(url:string,source:ReadHandle,context:BackendContext):Promise<MetadataInput>{
  const bytes=await readAll(source,context,'ffmetadata');
  let parsed;
  try{parsed=parseFfmetadata(bytes,{maxChapters:Math.max(1,Math.floor(context.budget.maxResidentBytes/4096)),maxStreams:256});}
  catch(error){
    if(error instanceof FfmetadataOpenError){
      for(const message of error.log)context.reportDiagnostic?.({code:'ffmetadata',message});
      throw new ExecutionError('resource-budget','Error opening input: Cannot allocate memory',{exitCode:244});
    }
    if(error instanceof FfmetadataRefusal)unsupported(error.message);
    throw error;
  }
  for(const message of parsed.log)context.reportDiagnostic?.({code:'ffmetadata',message});
  return {url,metadata:parsed.metadata,streams:parsed.streams.map(metadata=>({type:'data',attachedPic:false,metadata})),chapters:parsed.chapters,startTimeUs:0n};
}

async function openMp4MetadataInput(url:string,source:ReadHandle,context:BackendContext):Promise<MetadataInput>{
  const maxIndexBytes=Math.floor(context.budget.maxResidentBytes/8),maxSamples=Math.min(1048576,Math.floor(maxIndexBytes/128));
  if(maxSamples<1||maxIndexBytes<1024)throw new ExecutionError('resource-budget','MP4 indexing budget is too small');
  const mp4:Mp4Input=await openMp4Input(source,{maxReadBytes:context.budget.maxBufferBytes,maxMoovBytes:maxIndexBytes,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxSamples,maxTracks:64,maxBoxes:Math.max(64,maxSamples*8),maxDepth:32,signal:context.signal});
  return mp4MetadataInput(url,mp4);
}
/** The metadata model of an opened MP4/ISO BMFF input. */
export function mp4MetadataInput(url:string,mp4:Mp4Input):MetadataInput{
  const meta=mp4.info.metadata;
  let metadata:OggDict|null=null,metadataRefusal:string|undefined;
  // mov_read_ftyp: major_brand, minor_version (unsigned), compatible_brands; c->isom unless the major brand is "qt  ".
  const isom=meta?.ftyp!==undefined&&String.fromCharCode(...cBytes(meta.ftyp.majorBrand))!=='qt  ';
  const movieCreation=meta?.creationTime?mp4CreationTimeString(meta.creationTime):null;
  const userDataTags=meta?.userDataTags;
  if(!meta?.ftyp||!isom)metadataRefusal='MP4 metadata without an ISO BMFF ftyp (QuickTime rules: vendor_id, Pascal handler names) is not implemented';
  else if(movieCreation===undefined)metadataRefusal='MP4 creation times before 1970 or after 9999 are not implemented';
  else if(!userDataTags)metadataRefusal='MP4 user data other than iTunes text items, trkn and disk (QuickTime strings, chpl chapters, cover art, custom or binary items) is not implemented';
  else{
    // ftyp first, then moov: mvhd's creation_time, then the udta items (AV_DICT_APPEND joins repeated keys with ";").
    const dict=dictOf([['major_brand',rawByteString(cBytes(meta.ftyp.majorBrand))],['minor_version',String(meta.ftyp.minorVersion>>>0)],['compatible_brands',rawByteString(cBytes(meta.ftyp.compatibleBrands))]]);
    if(movieCreation)dict.set('creation_time',movieCreation);
    for(const tag of userDataTags){
      if(tag.append&&dict.get(tag.key)!==null)dict.set(tag.key,';',32);
      dict.set(tag.key,tag.value,tag.append?32:0);
    }
    metadata=dict;
  }
  const streams:MetadataInputStream[]=mp4.info.tracks.map(track=>{
    const trackCreation=track.creationTime?mp4CreationTimeString(track.creationTime):null;
    const refusal=!isom?'MP4 stream metadata without an ISO BMFF ftyp is not implemented':trackCreation===undefined?'MP4 track creation times before 1970 or after 9999 are not implemented':track.userData?'MP4 track user data (udta/meta) is not implemented':track.compressorName&&cBytes(track.compressorName).some(byte=>byte>=0x80)?'Non-ASCII MP4 compressor names (Mac Roman conversion) are not implemented':undefined;
    if(refusal)return {type:track.type,attachedPic:false,metadata:null,refusal};
    // mov_read_mdhd "creation_time" and "language", mov_read_hdlr "handler_name", mov_parse_stsd_video "encoder".
    const dict=new OggDict();
    if(trackCreation)dict.set('creation_time',trackCreation);
    if(track.language!==undefined)dict.set('language',track.language);
    if(track.handlerName)dict.set('handler_name',track.handlerName,16);
    if(track.compressorName&&cBytes(track.compressorName).length)dict.set('encoder',rawByteString(cBytes(track.compressorName)));
    return {type:track.type,attachedPic:false,metadata:dict};
  });
  // A udta outside the scoped iTunes shape may hold a Nero chpl (chapters).
  const chapters=userDataTags===undefined&&meta?.userData==='other'?null:[];
  return {url,metadata,...(metadataRefusal?{metadataRefusal}:{}),streams,chapters,...(chapters===null?{chaptersRefusal:'MP4 user data outside the scoped iTunes items (possible Nero chpl chapters) is not implemented'}:{}),startTimeUs:mp4.info.startTimeUs??null};
}

async function openMatroskaMetadataInput(url:string,source:ReadHandle,context:BackendContext):Promise<MetadataInput>{
  let file;
  try{file=await openMatroskaFile(source,{maxReadBytes:context.budget.maxBufferBytes,signal:context.signal,maxHeaderBytes:Math.min(16777216,Math.max(65536,Math.floor(context.budget.maxResidentBytes/8))),maxFrames:Math.max(1,Math.floor(context.budget.maxResidentBytes/128))});}
  catch(error){if(error instanceof MatroskaDemuxError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}
  const global=lossless(file.metadata)?dictOf(file.metadata.map(([key,value])=>[byteStringOf(key),byteStringOf(value)] as const)):null;
  const streams:MetadataInputStream[]=file.tracks.map(track=>{
    const type=track.type==='metadata'?'subtitle':track.type;
    if(!lossless(track.metadata))return {type,attachedPic:false,metadata:null,refusal:'Matroska track metadata that is not valid UTF-8 is not implemented'};
    return {type,attachedPic:false,metadata:dictOf(track.metadata.map(([key,value])=>[byteStringOf(key),byteStringOf(value)] as const))};
  });
  const mapRefusal=file.attachments?'Matroska attachments (attachment streams) are not implemented for -map':file.tracks.some(track=>track.type==='metadata')?'Matroska metadata tracks are not implemented for -map':undefined;
  // ic->start_time only shifts copied chapters, and Matroska chapters are refused.
  return {url,metadata:global,...(global?{}:{metadataRefusal:'Matroska global metadata that is not valid UTF-8 is not implemented'}),streams,...(mapRefusal?{mapRefusal}:{}),chapters:file.chapters?null:[],...(file.chapters?{chaptersRefusal:'Matroska chapters are not implemented'}:{}),startTimeUs:null};
}

async function openMp3MetadataInput(file:ParsedCommand['inputs'][number],source:ReadHandle,context:BackendContext):Promise<MetadataInput>{
  const accepted=await acceptMp3Input({global:[],inputs:[{url:file.url,options:file.options}],outputs:[]},context,source);
  if(!accepted)return unsupported(`Input ${file.url} is not an implemented MP3 metadata source`);
  const info=accepted.info;
  const entries=(list:readonly (readonly [Uint8Array,Uint8Array])[])=>list.map(([key,value])=>[rawByteString(key),rawByteString(value)] as const);
  // ID3v2 CHAP/CTOC frames and attached pictures are refused by the demuxer, so an accepted MP3 has no chapters.
  return {url:file.url,metadata:dictOf(entries(info.tagBytes)),streams:[{type:'audio',attachedPic:false,metadata:dictOf(entries(info.streamTagBytes))}],chapters:[],startTimeUs:info.formatStartTimeUs};
}

async function openFlacMetadataInput(url:string,source:ReadHandle,context:BackendContext):Promise<MetadataInput>{
  const resources=new ResourceContext(context.budget,context.signal);
  const reader=Object.freeze({size:source.size,readAt:source.readAt.bind(source)});
  let demux;
  try{demux=await openFlacDemux(reader,{probeStartTime:true,resources,signal:context.signal,maxScanBytes:reader.size,maxPacketBytes:reader.size,maxReadBytes:Math.min(65536,context.budget.maxBufferBytes),maxMetadataBytes:BigInt(context.budget.maxResidentBytes),maxPictureBytes:Math.min(1048576,context.budget.maxResidentBytes),maxPendingPackets:Math.min(4096,context.budget.maxPendingPackets)});}
  catch(error){if(error instanceof ExecutionError)throw error;throw new ExecutionError('invalid-data',`FLAC metadata could not be read: ${error instanceof Error?error.message:String(error)}`);}
  try{
    const info=demux.metadata;
    if(info.kind!=='flac-streaminfo'||!info.streamInfo?.sampleRate)return unsupported('FLAC metadata requires a validated STREAMINFO block');
    const unported=info.deferredCommentEffects.length?'FLAC Vorbis comments with deferred semantics (pictures, malformed chapters, channel masks, invalid UTF-8) are not implemented':info.unparsedMetadataTypes.some(type=>![1,3,6].includes(type))?'FLAC metadata blocks other than padding, seek tables and pictures (CUESHEET chapters) are not implemented':undefined;
    const metadata=unported?null:dictOf(info.tagEntries.map(entry=>[byteStringOf(entry.key),byteStringOf(entry.value)] as const));
    let chapters:MetadataChapter[]|null=null,chaptersRefusal=unported;
    if(!unported){
      if(info.chapters.length&&!(info.streamInfo.totalSamples>0n))chaptersRefusal='FLAC chapters without a STREAMINFO total sample count (estimated durations) are not implemented';
      else chapters=info.chapters.map(chapter=>{const dict=new OggDict();for(const [key,value] of Object.entries(chapter.tags))dict.set(byteStringOf(key),byteStringOf(value));return {id:BigInt(chapter.id),timeBase:{num:Number(chapter.timeBase.num),den:Number(chapter.timeBase.den)},start:chapter.start,end:chapter.end,metadata:dict};});
    }
    const pictures=demux.attachedPictures.length;
    const streams:MetadataInputStream[]=[{type:'audio',attachedPic:false,metadata:new OggDict()},...Array.from({length:pictures},():MetadataInputStream=>({type:'video',attachedPic:true,metadata:null,refusal:'FLAC attached picture streams are not implemented'}))];
    return {url,metadata,...(unported?{metadataRefusal:unported}:{}),streams,...(pictures?{mapRefusal:'FLAC attached picture streams are not implemented for -map'}:{}),chapters,...(chapters===null?{chaptersRefusal:chaptersRefusal!}:{}),startTimeUs:demux.startTimeUs};
  }finally{await demux.close?.();}
}

async function openOggMetadataInput(url:string,source:ReadHandle,context:BackendContext):Promise<MetadataInput>{
  const bytes=await readAll(source,context,'Ogg');
  let file;
  try{file=demuxOgg(bytes,{maxPackets:Math.max(1,Math.floor(context.budget.maxResidentBytes/64)),signal:context.signal});}
  catch(error){
    if(error instanceof OggDemuxError&&error.eof)throw new ExecutionError('invalid-data','Error opening input: End of file',{exitCode:187});
    if(error instanceof OggDemuxError&&error.message==='Ogg header processing failed')throw new ExecutionError('invalid-data','Error opening input: Invalid data found when processing input (Ogg header processing failed)',{exitCode:183});
    if(error instanceof OggDemuxError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);
    throw error;
  }
  // oggparsevorbis.c puts comments in the stream metadata; CHAPTERxxx comments are refused by the demuxer.
  const streams:MetadataInputStream[]=file.streams.map(stream=>({type:stream.kind==='audio'?'audio':'data',attachedPic:false,metadata:dictOf(stream.metadata.map(entry=>[entry.key,entry.value] as const))}));
  return {url,metadata:new OggDict(),streams,...(file.streams.some(stream=>stream.kind!=='audio')?{mapRefusal:'Ogg skeleton/data streams are not implemented for -map'}:{}),chapters:[],startTimeUs:null};
}
