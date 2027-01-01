// SPDX-License-Identifier: LGPL-2.1-or-later
// Ogg input for the scoped pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavformat/oggdec.c subset:
// detection (ogg_probe), the stream parameters find_stream_info hands the CLI (the flac, vorbis and opus decoders'
// channel layouts and sample rates), stream selection (fftools/ffmpeg_mux_init.c map_auto_audio and -map), -c copy to
// framecrc/framemd5 (libavformat/framecrcenc.c, hashenc.c, framehash.c with packet side data), to the Ogg muxers and
// (FLAC) to Matroska, FLAC decoding over a virtual fLaC stream and Vorbis and Opus decoding (vorbis-decode.ts). See
// ../NOTICE-OGG.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import type {Rational} from '@edge-ffmpeg/avutil';
import {channelLayoutName} from '@edge-ffmpeg/avutil';
import {OggDemuxError,createDigest,createMatroskaClock,demuxOgg,digestHex,ffmpegReferenceMuxerSoftware,frameCrcChecksum,muxMatroska,oggProbeScore,byteStringBytes} from '@edge-ffmpeg/containers';
import type {OggFile,OggStream} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {OggTimingRefusal,oggCopyClock,oggDemuxClock,oggFormatStartUs} from './ogg-input-timing.js';
import type {OggCopyPacket,OggDemuxedPacket} from './ogg-input-timing.js';
import type {MatroskaTrack} from '@edge-ffmpeg/containers';
import {executeFlacDecode} from './flac-decode.js';
import type {FlacBackendConfiguration} from './flac-decode.js';
import {matroskaOutputBytes,matroskaOutputRequested,requireMatroskaBitexact} from './matroska-output.js';
import {muxOggCopy,oggOutputRequested,preflightOggOutput} from './ogg-output.js';
import {MATROSKA_MUXER_OPTIONS,failWebmCodecs,oggAudioTrack,outputStreamCodec,parseWebmMuxerOptions,webmOutputRequested} from './webm-output.js';
import {executeOggOpusDecode,executeOggVorbisDecode} from './vorbis-decode.js';
import type {OggOutputPlan} from './ogg-output.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const declaredFormat=(options:readonly Option[])=>options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
/** ff_flac_set_channel_layout's table (flac_channel_layouts). */
const FLAC_LAYOUTS=[0x4n,0x3n,0x7n,0x33n,0x607n,0x60fn,0x70fn,0x63fn];
/** ff_vorbis_ch_layouts (the vorbis decoder and Opus channel mapping family 1). */
const VORBIS_LAYOUTS=[0x4n,0x3n,0x7n,0x33n,0x37n,0x3fn,0x70fn,0x63fn];

/** The one audio stream with the parameters the CLI sees after find_stream_info. */
export interface OggStreamPlan {
  readonly index:number;readonly codec:'flac'|'vorbis'|'opus';readonly timeBase:Rational;readonly sampleRate:number;readonly channels:number;
  readonly layoutMask:bigint;readonly layoutName:string;readonly extradata:Uint8Array;readonly initialPadding:number;
  /** FLAC bits_per_raw_sample from STREAMINFO (the decoder's), 0 otherwise. */
  readonly bitsPerRawSample:number;
  readonly metadata:readonly {readonly key:string;readonly value:string}[];
}
export interface OggInput {
  readonly source:ReadHandle;readonly file:OggFile;readonly stream:OggStreamPlan;readonly packets:readonly OggDemuxedPacket[];
  /** The stream start_time after find_stream_info and the format start time (AV_TIME_BASE units). */
  readonly startTime:bigint|null;readonly startUs:bigint|null;
}

/** ogg_probe on the first bytes (av_probe_input_buffer2's first round). */
export async function probeOggInput(input:ReadHandle,signal:AbortSignal):Promise<number>{
  if(input.size<6n)return 0;
  signal.throwIfAborted();
  const head=await input.readAt(0n,6,signal);
  signal.throwIfAborted();
  return head.length===6?oggProbeScore(head):0;
}
/** Whether a one-input command declares or probes to Ogg. */
export async function wantsOggInput(command:ParsedCommand,accepted:ReadHandle|undefined,context:BackendContext):Promise<boolean>{
  if(command.inputs.length!==1)return false;
  const declared=declaredFormat(command.inputs[0]!.options);
  if(declared!==undefined)return declared==='ogg';
  return accepted?await probeOggInput(accepted,context.signal)===100:false;
}

const demuxError=(error:unknown):never=>{
  // avformat_open_input's AVERROR_EOF: "Error opening input: End of file", exit status 187 (AVERROR_EOF & 0xff).
  if(error instanceof OggDemuxError&&error.eof)throw new ExecutionError('invalid-data','Error opening input: End of file',{exitCode:187});
  // ogg_read_header failing (a missing Vorbis setup header, for one): avformat_open_input's AVERROR_INVALIDDATA, status 183.
  if(error instanceof OggDemuxError&&error.message==='Ogg header processing failed')throw new ExecutionError('invalid-data','Error opening input: Invalid data found when processing input (Ogg header processing failed)',{exitCode:183});
  if(error instanceof OggDemuxError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);
  if(error instanceof OggTimingRefusal)throw new ExecutionError('unsupported-command',error.message);
  throw error;
};

/** The largest Ogg file held in memory: a quarter of the resident budget. */
export function oggInputBytes(maxResidentBytes:number):number{return Math.max(1,Math.floor(maxResidentBytes/4));}
async function readAll(source:ReadHandle,context:BackendContext):Promise<Uint8Array>{
  const limit=oggInputBytes(context.budget.maxResidentBytes);
  if(source.size>BigInt(limit))throw new ExecutionError('resource-budget',`Ogg input of ${source.size} bytes exceeds the ${limit}-byte input budget`);
  const size=Number(source.size),out=new Uint8Array(size);let filled=0;
  while(filled<size){
    context.signal.throwIfAborted();
    const requested=Math.min(context.budget.maxBufferBytes,size-filled),bytes=await source.readAt(BigInt(filled),requested,context.signal);
    context.signal.throwIfAborted();
    if(!bytes.length||bytes.length>requested)throw new ExecutionError('invalid-data','Unexpected Ogg read length');
    out.set(bytes,filled);filled+=bytes.length;
  }
  return out;
}

const flacRate=(info:Uint8Array)=>(info[10]!<<12)|(info[11]!<<4)|(info[12]!>>4);
/** The stream parameters of the one audio stream; anything the port does not reproduce is refused by name. */
export function planOggStream(file:OggFile):OggStreamPlan{
  const audio=file.streams.filter(stream=>stream.kind==='audio'),others=file.streams.filter(stream=>stream.kind!=='audio');
  if(audio.length!==1)unsupported(audio.length?'Ogg inputs with more than one audio stream (multiplexed logical bitstreams) are not implemented':'Ogg input without an audio stream is not implemented');
  if(others.some(stream=>stream.codec!=='skeleton'))unsupported('Ogg data streams other than the skeleton are not implemented');
  const stream=audio[0]!;
  if(!file.packets.some(packet=>packet.stream===stream.index))unsupported('Ogg audio streams without data packets are not implemented');
  const extradata=stream.extradata;
  if(!extradata)return unsupported('Ogg audio stream without codec extradata is not implemented');
  const base={index:stream.index,timeBase:stream.timeBase,extradata,initialPadding:stream.initialPadding,metadata:stream.metadata,bitsPerRawSample:0};
  if(stream.codec==='flac'){
    // ff_flac_is_extradata_valid/ff_flac_parse_streaminfo when find_stream_info opens the decoder.
    if(extradata.length<34)unsupported('Ogg FLAC with a short STREAMINFO is not implemented');
    const rate=flacRate(extradata),channels=((extradata[12]!>>1)&7)+1,bps=(((extradata[12]!&1)<<4)|(extradata[13]!>>4))+1;
    const minBlock=(extradata[0]!<<8)|extradata[1]!;
    if(minBlock<16||bps<4||bps>32||!rate)unsupported('Ogg FLAC whose STREAMINFO the decoder rejects is not implemented');
    const mask=FLAC_LAYOUTS[channels-1]!;
    return {...base,codec:'flac',sampleRate:rate,channels,layoutMask:mask,layoutName:channelLayoutName(mask),bitsPerRawSample:bps};
  }
  if(stream.codec==='vorbis'){
    if(stream.channels<1||stream.channels>8)unsupported('Ogg Vorbis with more than eight channels is not implemented');
    if(stream.sampleRate<1)unsupported('Ogg Vorbis without a sample rate is not implemented');
    const mask=VORBIS_LAYOUTS[stream.channels-1]!;
    return {...base,codec:'vorbis',sampleRate:stream.sampleRate,channels:stream.channels,layoutMask:mask,layoutName:channelLayoutName(mask)};
  }
  if(stream.codec==='opus'){
    // ff_opus_parse_extradata: mapping family 0 (mono/stereo) and 1 (Vorbis layouts up to eight channels).
    const family=extradata[18]!,channels=extradata[9]!;
    if(extradata[8]!>15)unsupported('Ogg Opus header versions above 15 are not implemented');
    if(!channels)unsupported('Ogg Opus with zero channels is not implemented');
    if(family===0){if(channels>2)unsupported('Ogg Opus channel mapping 0 with more than two channels is not implemented');}
    else if(family===1){
      if(channels>8||extradata.length<21+channels)unsupported('Ogg Opus channel mapping 1 beyond eight channels or with a short table is not implemented');
      const streams=extradata[19]!,stereo=extradata[20]!;
      if(!streams||stereo>streams||streams+stereo>255)unsupported('Ogg Opus with an invalid stream count is not implemented');
    }else unsupported(`Ogg Opus channel mapping family ${family} is not implemented`);
    const mask=family===0?(channels===1?0x4n:0x3n):VORBIS_LAYOUTS[channels-1]!;
    return {...base,codec:'opus',sampleRate:48000,channels,layoutMask:mask,layoutName:channelLayoutName(mask)};
  }
  return unsupported(`Ogg ${stream.codec} streams are not implemented`);
}

/** Opens and validates an Ogg input; refusals name the unported feature and precede any output. */
export async function openOggInput(source:ReadHandle,context:BackendContext):Promise<OggInput>{
  const bytes=await readAll(source,context);
  let file:OggFile;
  try{file=demuxOgg(bytes,{maxPackets:Math.max(1,Math.floor(context.budget.maxResidentBytes/64)),signal:context.signal});}catch(error){return demuxError(error);}
  const stream=planOggStream(file),own=file.packets.filter(packet=>packet.stream===stream.index),oggStream=file.streams[stream.index]!;
  let clock;
  try{clock=oggDemuxClock(own,{codec:stream.codec,timeBase:stream.timeBase,decoderSampleRate:stream.sampleRate},oggStream.startTime);}catch(error){return demuxError(error);}
  const starts=file.streams.map(entry=>({start:entry.index===stream.index?clock.startTime:entry.startTime,timeBase:entry.timeBase}));
  return {source,file,stream,packets:clock.packets,startTime:clock.startTime,startUs:oggFormatStartUs(starts)};
}

/** -map values of the scoped forms and map_auto_audio without -map; only the audio stream can be selected. */
export function selectOggStream(file:OggFile,stream:OggStreamPlan,maps:readonly string[],audio:boolean):boolean{
  if(!maps.length)return audio;
  let selected=false;
  for(const raw of maps){
    const optional=raw.endsWith('?'),map=optional?raw.slice(0,-1):raw,match=/^0(?::(?:(\d+)|([avsdt])(?::(\d+))?))?$/.exec(map);
    if(!match)unsupported(`Unsupported Ogg stream mapping: ${raw}`);
    const found=file.streams.filter((entry:OggStream)=>match![1]!==undefined?entry.index===Number(match![1]):match![2]!==undefined?(match![2]==='a'?entry.kind==='audio':match![2]==='d'?entry.kind==='data':false)&&(match![3]===undefined||Number(match![3])===0):true);
    if(!found.length&&!optional)throw new ExecutionError('invalid-arguments',"Stream map '' matches no streams.",{exitCode:234});
    if(found.some(entry=>entry.index!==stream.index))unsupported('Mapping the Ogg skeleton stream is not implemented');
    if(selected&&found.length)unsupported('Mapping the Ogg audio stream twice is not implemented');
    if(found.length)selected=true;
  }
  return selected&&audio;
}

interface CopyOptions {overwrite:boolean;noOverwrite:boolean;bitexact:boolean;format:string|null;maps:string[];audio:boolean;limit:bigint|null;muxerOptions:Option[]}
/** The options of a -c copy command; muxer options are kept for the Ogg muxers. */
function copyOptions(command:ParsedCommand,muxerOptionNames:readonly string[]):CopyOptions{
  const output=command.outputs[0]!,result:CopyOptions={overwrite:false,noOverwrite:false,bitexact:false,format:null,maps:[],audio:true,limit:null,muxerOptions:[]};
  for(const option of command.global){if(option.name==='-y')result.overwrite=true;else if(option.name==='-n')result.noOverwrite=true;else if(option.name==='-bitexact')result.bitexact=true;else if(option.name!=='-hide_banner')unsupported(`Unsupported global option for Ogg stream copy: ${option.name}`);}
  for(const option of command.inputs[0]!.options){
    if(option.name==='-f')continue;
    if(['-ss','-t','-to','-sseof','-itsoffset'].includes(option.name))unsupported(`${option.name} on Ogg input is not implemented (ogg_read_timestamp seeking is not ported)`);
    unsupported(`Unsupported Ogg input option for stream copy: ${option.name}`);
  }
  for(const option of output.options){
    if(/^-(c|codec)(?::[va](?::\d+)?|:\d+)?$/.test(option.name)||option.name==='-vcodec'||option.name==='-acodec'){if(option.value!=='copy')unsupported('Mixed Ogg stream copy and encoding is not implemented');continue;}
    if(option.name==='-f')result.format=option.value;
    else if(option.name==='-map')result.maps.push(option.value??'');
    else if(option.name==='-an')result.audio=false;
    else if(['-vn','-sn','-dn'].includes(option.name))continue;
    else if(['-frames','-frames:a','-frames:a:0','-frames:0','-aframes'].includes(option.name)){try{result.limit=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
    else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))result.bitexact=true;
    else if(muxerOptionNames.includes(option.name))result.muxerOptions.push(option);
    else if(['-ss','-t','-to','-itsoffset','-output_ts_offset'].includes(option.name))unsupported(`${option.name} on Ogg stream copy is not implemented`);
    else unsupported(`Unsupported output option for Ogg stream copy: ${option.name}`);
  }
  return result;
}
const distinctPaths=(command:ParsedCommand,label:string)=>{const input=command.inputs[0]!.url,output=command.outputs[0]!.url;if(!output.startsWith('/')||output==='/'||!input.startsWith('/')||input==='/'||output.replace(/\/{2,}/g,'/')===input.replace(/\/{2,}/g,'/'))unsupported(`${label} requires distinct absolute virtual file paths`);};

/** The copy packets of the selected stream for an output whose time base is outputTimeBase. */
function copyPackets(input:OggInput,outputTimeBase:Rational,strict:boolean,limit:bigint|null):OggCopyPacket[]{
  try{return oggCopyClock(input.packets,input.stream.timeBase,{startUs:input.startUs,outputTimeBase,sampleRate:input.stream.sampleRate,strict,limit});}catch(error){return demuxError(error);}
}

/** av_packet_side_data_name for the side data the Ogg demuxer attaches. */
const SIDE_NAMES={'skip-samples':'Skip Samples','strings-metadata':'Strings Metadata','new-extradata':'New Extradata'} as const;
async function writeListing(output:WriteHandle,format:'framecrc'|'framemd5',input:OggInput,packets:readonly OggCopyPacket[],bitexact:boolean,context:BackendContext):Promise<void>{
  const encoder=new TextEncoder(),max=context.budget.maxBufferBytes,stream=input.stream;
  const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=max){context.signal.throwIfAborted();await output.write(data.subarray(at,at+max));}};
  const md5=(data:Uint8Array)=>{const digest=createDigest('md5')!;digest.update(data,context.signal);return digestHex(digest);};
  const crc=(data:Uint8Array)=>`0x${frameCrcChecksum(data,context.signal).toString(16).padStart(8,'0')}`;
  try{
    let text=format==='framemd5'?'#format: frame checksums\n#version: 2\n#hash: MD5\n':'';
    text+=format==='framecrc'?`#extradata 0: ${String(stream.extradata.length).padStart(8)}, ${crc(stream.extradata)}\n`:`#extradata 0, ${String(stream.extradata.length).padStart(31)}, ${md5(stream.extradata)}\n`;
    if(!bitexact)text+=`#software: ${ffmpegReferenceMuxerSoftware}\n`;
    text+=`#tb 0: ${stream.timeBase.num}/${stream.timeBase.den}\n#media_type 0: audio\n#codec_id 0: ${stream.codec}\n#sample_rate 0: ${stream.sampleRate}\n#channel_layout_name 0: ${stream.layoutName}\n`;
    if(format==='framemd5')text+='#stream#, dts,        pts, duration,     size, hash\n';
    await write(encoder.encode(text));
    for(const packet of packets){
      const columns=`0, ${String(packet.dts).padStart(10)}, ${String(packet.pts).padStart(10)}, ${String(packet.duration).padStart(8)}, ${String(packet.data.length).padStart(8)}, `;
      let line:string;
      if(format==='framemd5'){
        line=columns+md5(packet.data);
        if(packet.sideData.length)line+=`, S=${packet.sideData.length}`+packet.sideData.map(side=>`, ${String(side.data.length).padStart(8)}, ${md5(side.data)}`).join('');
      }else{
        line=columns+crc(packet.data)+(packet.flags===1?'':`, F=0x${packet.flags.toString(16).toUpperCase()}`);
        if(packet.sideData.length)line+=`, S=${packet.sideData.length}`+packet.sideData.map(side=>`, ${SIDE_NAMES[side.type]}, ${String(side.data.length).padStart(8)}, ${crc(side.data)}`).join('');
      }
      await write(encoder.encode(line+'\n'));
    }
    context.signal.throwIfAborted();await output.commit();
  }catch(error){try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'Ogg stream copy output and abort failed');}throw error;}
}

/** -c copy to framecrc/framemd5. */
async function executeOggListing(command:ParsedCommand,context:BackendContext,input:OggInput,options:CopyOptions,format:'framecrc'|'framemd5'):Promise<readonly string[]>{
  if(!selectOggStream(input.file,input.stream,options.maps,options.audio))throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
  const packets=copyPackets(input,input.stream.timeBase,false,options.limit);
  const output=command.outputs[0]!;
  await assertOutputPolicy(context,output.url,options.overwrite,options.noOverwrite);
  context.signal.throwIfAborted();
  const destination=await context.filesystem.openWrite(output.url,{overwrite:options.overwrite});
  await writeListing(destination,format,input,packets,options.bitexact,context);
  return [output.url];
}

/**
 * -c copy of Ogg into Matroska (A_FLAC with the STREAMINFO CodecPrivate, A_VORBIS, A_OPUS) or WebM (Vorbis and Opus;
 * FLAC fails in mkv_write_track as Native does).
 */
async function executeOggMatroska(command:ParsedCommand,context:BackendContext,input:OggInput,options:CopyOptions,webm:boolean):Promise<readonly string[]>{
  if(options.format!==null&&options.format!==(webm?'webm':'matroska'))unsupported(webm?'WebM output requires -f webm':'Matroska output requires -f matroska');
  if(!webm||input.stream.codec!=='flac')requireMatroskaBitexact(options.bitexact,webm);
  if(!selectOggStream(input.file,input.stream,options.maps,options.audio))throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
  if(options.limit!==null)unsupported(`-frames on Ogg to ${webm?'WebM':'Matroska'} stream copy is not implemented`);
  const stream=input.stream;
  if(stream.codec==='flac'&&!webm){
    if(stream.channels>2)unsupported('Matroska output of Ogg FLAC with more than two channels is not implemented');
    if(stream.sampleRate<1000)unsupported('Matroska output of Ogg FLAC below 1000 Hz is not implemented');
  }
  const packets=copyPackets(input,stream.timeBase,false,null);
  // The stream metadata the CLI copies to the output stream; matroskaenc writes it as the track Tag.
  const tags=stream.metadata.map(entry=>[new TextDecoder().decode(byteStringBytes(entry.key)),new TextDecoder().decode(byteStringBytes(entry.value))] as const);
  if(stream.metadata.some(entry=>/[^\x20-\x7e]/.test(entry.key+entry.value)))unsupported(`Non-ASCII Ogg stream tags for ${webm?'WebM':'Matroska'} output are not implemented`);
  let track:MatroskaTrack;
  if(stream.codec==='flac'){
    const extradata=new Uint8Array(42);extradata.set([0x66,0x4c,0x61,0x43,0x80,0,0,0x22]);extradata.set(stream.extradata.subarray(0,34),8);
    track={type:'audio',codecId:'A_FLAC',codecPrivate:extradata,language:'und',isDefault:false,defaultDuration:null,audio:{channels:stream.channels,sampleRate:stream.sampleRate,bitDepth:stream.bitsPerRawSample},tags};
  }else track=oggAudioTrack({codec:stream.codec,extradata:stream.extradata,sampleRate:stream.sampleRate,channels:stream.channels,initialPadding:stream.initialPadding},tags);
  const output=command.outputs[0]!;
  await assertOutputPolicy(context,output.url,options.overwrite,options.noOverwrite);
  const settings=webm?parseWebmMuxerOptions(options.muxerOptions,context):null;
  if(webm&&stream.codec==='flac')failWebmCodecs(context);
  const clock=createMatroskaClock(1);
  // AV_PKT_DATA_SKIP_SAMPLES: the end trim (AV_RL32 at offset 4) becomes DiscardPadding.
  const discard=(packet:OggCopyPacket)=>{const side=packet.sideData.find(entry=>entry.type==='skip-samples');return side&&side.data.length>=10?new DataView(side.data.buffer,side.data.byteOffset,side.data.byteLength).getUint32(4,true):0;};
  async function* muxed(){for(const packet of packets){const muxedPacket=clock.packet(0,{pts:packet.pts,dts:packet.dts,duration:packet.duration,timeBase:stream.timeBase,keyframe:(packet.flags&1)!==0,data:packet.data},'audio',true),padding=discard(packet);yield padding?{...muxedPacket,discardPadding:padding}:muxedPacket;}}
  const group=await openOutputGroup(context.filesystem,[output.url],options.overwrite,context.signal);
  try{
    await muxMatroska(group.writers[0]!,[track],muxed(),{globalTags:[],...(settings?{webm:true,clusterSizeLimit:settings.clusterSizeLimit,clusterTimeLimit:settings.clusterTimeLimit}:{}),maxOutputBytes:matroskaOutputBytes(context.budget.maxResidentBytes),maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});
    await group.commit();return [output.url];
  }catch(error){if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('Matroska output cleanup failed',group.effects(),error,[cleanup]);}throw error;}
}

/** -c copy into the ogg, oga or opus muxer. */
async function executeOggCopy(command:ParsedCommand,context:BackendContext,input:OggInput,options:CopyOptions,plan:OggOutputPlan):Promise<readonly string[]>{
  if(!selectOggStream(input.file,input.stream,options.maps,options.audio))throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
  // ogg_init's time base (1/sample_rate, 1/48000 for Opus) is the demuxer's: the copy clock needs no rescaling.
  const stream=input.stream;
  const packets=copyPackets(input,stream.timeBase,!plan.nonstrict,options.limit);
  return muxOggCopy(command,context,{
    stream:{codec:stream.codec,extradata:stream.extradata,sampleRate:stream.sampleRate,initialPadding:stream.initialPadding,metadata:stream.metadata},
    // Ogg input has no global metadata: oggdec.c stores the comments as stream metadata.
    globalMetadata:[],bitexact:options.bitexact,plan,overwrite:options.overwrite,noOverwrite:options.noOverwrite,
    packets:packets.map(packet=>({data:packet.data,pts:packet.pts,duration:packet.duration,hasSideData:packet.sideData.length>0})),
  });
}

/** The command with the Ogg input replaced by the virtual fLaC input (-f dropped, maps dropped). */
function rewriteDecode(command:ParsedCommand):ParsedCommand{
  const input=command.inputs[0]!,output=command.outputs[0]!;
  return {global:command.global,inputs:[{url:input.url,options:input.options.filter(option=>option.name!=='-f')}],outputs:[{url:output.url,options:output.options.filter(option=>option.name!=='-map')}]};
}
/** Decoding the Ogg FLAC stream: its frames behind fLaC and the STREAMINFO block, through the FLAC backend. */
async function executeOggDecode(command:ParsedCommand,context:BackendContext,input:OggInput,flac:FlacBackendConfiguration|null):Promise<readonly string[]>{
  const stream=input.stream,output=command.outputs[0]!;
  if(stream.codec==='vorbis'){
    // The vorbis decoder route (vorbis-decode.ts): map_auto_audio or -map resolved here, the options there.
    const maps=output.options.filter(option=>option.name==='-map').map(option=>option.value??'');
    return executeOggVorbisDecode(command,context,input,selectOggStream(input.file,stream,maps,!output.options.some(option=>option.name==='-an')));
  }
  if(stream.codec==='opus'){
    // The opus decoder route (vorbis-decode.ts), like Vorbis.
    const maps=output.options.filter(option=>option.name==='-map').map(option=>option.value??'');
    return executeOggOpusDecode(command,context,input,selectOggStream(input.file,stream,maps,!output.options.some(option=>option.name==='-an')));
  }
  for(const option of [...command.inputs[0]!.options,...output.options])if(['-ss','-t','-to','-sseof','-itsoffset'].includes(option.name))unsupported(`${option.name} on decoded Ogg input is not implemented (ogg_read_timestamp seeking and Ogg packet timestamps drive the native selection)`);
  for(const option of output.options)if(option.name.startsWith('-frames')||option.name==='-aframes')unsupported('-frames on decoded Ogg audio is not implemented');
  const maps=output.options.filter(option=>option.name==='-map').map(option=>option.value??'');
  if(!selectOggStream(input.file,stream,maps,!output.options.some(option=>option.name==='-an')))throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
  const format=declaredFormat(output.options)??null;
  if(format==='framecrc'||format==='framemd5'||format==='framehash'||format==='streamhash')unsupported(`Decoded Ogg audio to ${format} is not implemented (its packets follow the Ogg packet boundaries)`);
  if(matroskaOutputRequested(command)||oggOutputRequested(command)||format==='flac'||format==='avi'||format===null&&/\.(flac|avi)$/i.test(output.url))unsupported('Decoded Ogg FLAC to FLAC, Ogg, Matroska or AVI output is not implemented (their packets follow the decoded frame sizes)');
  if(!flac)return unsupported('FLAC codec module is not configured; provide a trusted precompiled module');
  // The stream comments are stream metadata, which the PCM muxers do not write; the virtual stream carries none.
  const frames=input.packets.map(packet=>packet.data);let total=42;for(const frame of frames)total+=frame.length;
  const starts:number[]=[];let at=42;for(const frame of frames){starts.push(at);at+=frame.length;}
  const head=new Uint8Array(42);head.set([0x66,0x4c,0x61,0x43,0x80,0,0,34]);head.set(stream.extradata.subarray(0,34),8);
  const handle:ReadHandle=Object.freeze({size:BigInt(total),async readAt(offset:bigint,length:number):Promise<Uint8Array>{
    const position=Number(offset);
    if(length<1||position>=total)return new Uint8Array(0);
    if(position<42)return head.slice(position,Math.min(42,position+length));
    let low=0,high=starts.length-1;
    while(low<high){const mid=(low+high+1)>>1;if(starts[mid]!<=position)low=mid;else high=mid-1;}
    const within=position-starts[low]!;
    return frames[low]!.slice(within,Math.min(frames[low]!.length,within+length));
  }});
  const url=command.inputs[0]!.url,filesystem=context.filesystem;
  const routed:BackendContext={...context,filesystem:Object.freeze({...filesystem,openRead:(path:string)=>path===url?Promise.resolve(handle):filesystem.openRead(path)})};
  return executeFlacDecode(rewriteDecode(command),routed,flac,handle);
}

/** Routes a one-input Ogg command: -c copy to framecrc/framemd5, Ogg or Matroska, otherwise FLAC decoding. */
export async function executeOggInput(command:ParsedCommand,context:BackendContext,options:{readonly accepted?:ReadHandle;readonly flac:FlacBackendConfiguration|null}):Promise<readonly string[]>{
  if(command.inputs.length!==1||command.outputs.length!==1)unsupported('Ogg input currently requires one input and one output');
  if(command.global.some(option=>option.name==='-filter_complex'||option.name==='-lavfi'))unsupported('Ogg input to -filter_complex graphs is not implemented');
  const output=command.outputs[0]!,codecs=output.options.filter(option=>/^-(c|codec)(?::[va](?::\d+)?|:\d+)?$/.test(option.name)||option.name==='-vcodec'||option.name==='-acodec');
  // Only the audio stream is output (output index 0, audio stream 0); it takes the last matching codec option
  // (opt_match_per_stream), so -c:v copy alone leaves it to the muxer's default encoder rather than copying it.
  const copy=outputStreamCodec(output.options,'audio',0,0)==='copy';
  if(!copy&&codecs.some(option=>option.value==='copy'))unsupported('No -c copy option applies to the Ogg audio stream: Native re-encodes it with the default encoder (or mixes copy and encoding), which is not implemented');
  const oggPlan=oggOutputRequested(command)?preflightOggOutput(command):null,webm=webmOutputRequested(command);
  let copyPlan:CopyOptions|null=null;
  if(copy){
    copyPlan=copyOptions(command,oggPlan?['-serial_offset','-page_duration']:webm?MATROSKA_MUXER_OPTIONS:[]);
    distinctPaths(command,'Ogg stream copy');
    const format=copyPlan.format;
    if(!oggPlan&&!webm&&!matroskaOutputRequested(command)&&format!=='framecrc'&&format!=='framemd5')unsupported('Ogg stream copy is implemented to the ogg/oga/opus muxers, Matroska, WebM and framecrc/framemd5');
  }else if(oggPlan)unsupported('Ogg output of Ogg input requires stream copy (-c copy): re-encoding is not implemented');
  else if(webm)unsupported('WebM output of Ogg input requires stream copy (-c copy): the default vorbis/opus encoders are not implemented');
  context.signal.throwIfAborted();
  const opened=options.accepted??await context.filesystem.openRead(command.inputs[0]!.url),source:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)});
  const input=await openOggInput(source,context);
  if(copyPlan){
    if(oggPlan)return executeOggCopy(command,context,input,copyPlan,oggPlan);
    if(webm||matroskaOutputRequested(command))return executeOggMatroska(command,context,input,copyPlan,webm);
    return executeOggListing(command,context,input,copyPlan,copyPlan.format as 'framecrc'|'framemd5');
  }
  return executeOggDecode(command,context,input,options.flac);
}
