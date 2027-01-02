// SPDX-License-Identifier: LGPL-2.1-or-later
// Matroska/WebM input for the scoped pinned FFmpeg 9.0.2 libavformat/matroskadec.c subset: detection (matroska_probe),
// the stream parameters matroska_parse_tracks and find_stream_info hand the CLI (mka_parse_audio, matroska_parse_flac,
// mkv_parse_video's sample aspect ratio and avg_frame_rate, the decoders' channel layouts), stream selection
// (fftools/ffmpeg_mux_init.c map_auto_video/map_auto_audio) and -c copy to framecrc/framemd5 (libavformat/framecrcenc.c,
// hashenc.c, framehash.c). See ../NOTICE-MATROSKA-INPUT.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import type {Rational} from '@edge-ffmpeg/avutil';
import {defaultChannelLayout,channelLayoutName,reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {parseAvcConfiguration,inspectH264AnnexB} from '@edge-ffmpeg/avcodec';
import {MatroskaDemuxError,createDigest,digestHex,ffmpegReferenceMuxerSoftware,frameCrcChecksum,matroskaProbeScore,openMatroskaFile,otherMatroskaCodecPrefix} from '@edge-ffmpeg/containers';
import type {MatroskaFile,MatroskaFrame,MatroskaTrackInfo} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {MatroskaTimingRefusal,createH264ParserSets,flacFrameBlockSize,interleaveByDts,matroskaCopyClock,matroskaDemuxClock,matroskaFormatStartUs,matroskaStreamStartTimes,parseH264AccessUnit,recordH264ParameterSet} from './matroska-input-timing.js';
import type {MatroskaCopyPacket,MatroskaDemuxedPacket,MatroskaParsedFrame,MatroskaTimingStream} from './matroska-input-timing.js';
import {executeMatroskaDecode} from './matroska-input-decode.js';
import type {MatroskaDecodeOptions} from './matroska-input-decode.js';
import {strtolBase0} from './ffprobe/flac.js';
import {assertH264RawStreams,h264RawCodecOption,h264RawOutputRequested,preflightH264RawOutput,writeH264Raw} from './h264-raw-output.js';
import type {H264RawPlan} from './h264-raw-output.js';
import {aacDecodeOutputRequested,executeAacMatroskaDecode} from './aac-decode.js';
import {executeDtsMatroska} from './dts-decode.js';
import {executeAlacMatroskaDecode} from './alac-decode.js';
import {opusParserSamples,planWebmStream,vp8ParserFrame,vp9ParserFrame} from './matroska-webm-stream.js';
import {executeOpusMatroskaDecode,executeVorbisMatroskaDecode,vorbisDecodeRequested} from './vorbis-decode.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const declaredFormat=(options:readonly {readonly name:string;readonly value:string|null}[])=>options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
/** The -f names the matroska,webm demuxer answers to. */
export const matroskaInputFormat=(format:string|undefined)=>format==='matroska'||format==='webm'||format==='matroska,webm';
const PCM_BITS:Readonly<Record<string,number>>={pcm_u8:8,pcm_s16le:16,pcm_s16be:16,pcm_s24le:24,pcm_s24be:24,pcm_s32le:32,pcm_s32be:32,pcm_f32le:32,pcm_f64le:64};
/** ff_flac_set_channel_layout's table (flac_decode_init through the STREAMINFO channel count). */
const FLAC_LAYOUTS=[0x4n,0x3n,0x7n,0x33n,0x37n,0x3fn,0x70fn,0x63fn];
/** avpriv_pix_fmt_find(PIX_FMT_LIST_RAW, ColourSpace) for the fourccs the matroska muxer writes. */
export const MATROSKA_RAW_PIXEL_FORMATS:Readonly<Record<string,string>>={I420:'yuv420p',Y42B:'yuv422p',Y800:'gray',NV12:'nv12',NV21:'nv21',RGBA:'rgba'};

const popcount=(mask:bigint)=>{let count=0;for(let value=mask;value;value>>=1n)if(value&1n)count++;return count;};
/**
 * matroska_parse_flac's metadata walk: WAVEFORMATEXTENSIBLE_CHANNEL_MASK as ff_vorbis_comment joins repeated keys with ';' (strtol base 0),
 * accepted when nonzero and within the 18 WAVE speaker bits; null otherwise.
 */
export function flacChannelMask(blocks:Uint8Array):bigint|null{
  let at=0,mask:bigint|null=null;
  while(blocks.length-at>=4){
    const type=blocks[at]!&0x7f,size=(blocks[at+1]!<<16)|(blocks[at+2]!<<8)|blocks[at+3]!;at+=4;
    if(size>blocks.length-at)return mask;
    if(type===4){
      const block=blocks.subarray(at,at+size),view=new DataView(block.buffer,block.byteOffset,block.byteLength);let value:string|null=null;
      if(size>=8){
        const vendor=view.getUint32(0,true)|0;let p=4;
        if(!(size-p-4<vendor||vendor<0)){
          p+=vendor;let count=view.getUint32(p,true);p+=4;
          while(size-p>=4&&count>0){
            const length=view.getUint32(p,true)|0;p+=4;if(size-p<length||length<0)break;
            const entry=block.subarray(p,p+length),equals=entry.indexOf(0x3d);
            if(equals>0&&length-equals-1>0){const key=new TextDecoder('latin1').decode(entry.subarray(0,equals));if(key.toUpperCase()==='WAVEFORMATEXTENSIBLE_CHANNEL_MASK'){const text=new TextDecoder('latin1').decode(entry.subarray(equals+1)).split('\0')[0]!;value=value===null?text:`${value};${text}`;}}
            p+=length;count--;
          }
        }
      }
      if(value!==null){const parsed=strtolBase0(value);mask=parsed&&!(parsed&~0x3ffffn)?parsed:null;}
    }
    at+=size;
  }
  return mask;
}
/** One selected AVStream with the parameters the CLI and the muxers see. */
export interface MatroskaStreamPlan extends MatroskaTimingStream {
  readonly index:number;readonly track:MatroskaTrackInfo;readonly extradata:Uint8Array|null;readonly channels:number;
  /** av_channel_layout_describe of the layout the CLI uses (guessed default for PCM, the FLAC decoder's for FLAC). */
  readonly layoutName:string;readonly layoutMask:bigint;readonly width:number;readonly height:number;readonly sampleAspectRatio:Rational;
  readonly pixelFormat:string|null;
  /** par->video_delay after find_stream_info (the H.264 reorder depth). */
  readonly videoDelay:number;
  /** avcC NAL length size for H.264. */
  readonly nalLengthSize:number;
}
export interface MatroskaInput {readonly source:ReadHandle;readonly file:MatroskaFile;readonly streams:readonly MatroskaStreamPlan[]}

/**
 * matroska_probe on the first 2048 bytes (the first av_probe_input_buffer2 round); only a known DocType (score 100) is
 * claimed. Reads are at most maxReadBytes long, and a file without the EBML magic costs its first four bytes only.
 */
export async function probeMatroskaInput(input:ReadHandle,signal:AbortSignal,maxReadBytes:number):Promise<number>{
  if(input.size<5n)return 0;
  const length=Number(input.size<2048n?input.size:2048n),bytes=new Uint8Array(length);let filled=0;
  const fill=async(target:number)=>{while(filled<target){signal.throwIfAborted();const requested=Math.min(maxReadBytes,target-filled),chunk=await input.readAt(BigInt(filled),requested,signal);signal.throwIfAborted();if(!chunk.length||chunk.length>requested)return false;bytes.set(chunk,filled);filled+=chunk.length;}return true;};
  if(!await fill(4)||bytes[0]!==0x1a||bytes[1]!==0x45||bytes[2]!==0xdf||bytes[3]!==0xa3)return 0;
  if(!await fill(length))return 0;
  return matroskaProbeScore(bytes);
}
const demuxError=(error:unknown):never=>{
  if(error instanceof MatroskaDemuxError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);
  if(error instanceof MatroskaTimingRefusal)throw new ExecutionError('unsupported-command',error.message);
  throw error;
};
/** Bounded payload reads of one frame, with the ContentEncoding header-stripping prefix restored. */
export async function readMatroskaFrame(source:ReadHandle,frame:MatroskaFrame,prefix:Uint8Array|null,maxReadBytes:number,signal:AbortSignal):Promise<Uint8Array>{
  const head=prefix?.length??0,data=new Uint8Array(head+frame.size);if(prefix)data.set(prefix);
  let filled=0;
  while(filled<frame.size){
    signal.throwIfAborted();const length=Math.min(maxReadBytes,frame.size-filled),bytes=await source.readAt(BigInt(frame.offset+filled),length,signal);signal.throwIfAborted();
    if(!bytes.length||bytes.length>length)throw new ExecutionError('invalid-data','Unexpected Matroska read length');
    data.set(bytes,head+filled);filled+=bytes.length;
  }
  return data;
}

/** The scoped stream parameters of one kept track; anything the port does not reproduce is refused by name. */
function planStream(track:MatroskaTrackInfo,file:MatroskaFile,webmCopy:boolean):MatroskaStreamPlan{
  const num=file.timecodeScale,tb=reduceBoundedRational(num,1000000000n);
  if(track.type==='subtitle'||track.type==='metadata')unsupported(`Matroska ${track.type} tracks (${track.codecId}) are not implemented`);
  if(track.unsupportedEncoding)unsupported(`Matroska tracks with ${track.unsupportedEncoding} are not implemented`);
  if(track.timeScale!==1)unsupported('Matroska TrackTimecodeScale other than 1.0 is not implemented');
  const webmCodec=webmCopy&&['vp8','vp9','opus'].includes(track.codec);
  if((track.codecDelay||track.seekPreRoll)&&!(webmCodec&&track.codec==='opus'))unsupported('Matroska CodecDelay/SeekPreRoll (initial padding and skip samples) are not implemented');
  if(track.maxBlockAdditionId||track.blockAdditionMappings)unsupported('Matroska block additions (MaxBlockAdditionID, BlockAdditionMapping) are not implemented');
  const other=otherMatroskaCodecPrefix(track.codecId);
  if(webmCodec)return planWebmStream(track,{num:tb.num,den:tb.den});
  if(['vp8','vp9','av1','opus','vorbis'].includes(track.codec))unsupported(webmCopy?`Matroska ${track.codec} tracks are not implemented for WebM stream copy (VP8, VP9 and Opus are)`:`Matroska ${track.codec} tracks are not implemented (no ${track.codec} decoder; they are copied to WebM only)`);
  if(track.codec==='other')unsupported(`Matroska codec ${JSON.stringify(track.codecId)} is not implemented${other?'':' (unknown to the reference demuxer as well)'}`);
  const base={index:track.index,track,timeBase:{num:tb.num,den:tb.den},codec:track.codec,extradata:track.codecPrivate.length?track.codecPrivate:null,channels:0,layoutName:'',layoutMask:0n,width:0,height:0,
    sampleAspectRatio:{num:0n,den:1n},pixelFormat:null,videoDelay:0,nalLengthSize:0,sampleRate:0,pcmFrameBytes:0,prefixBytes:track.stripPrefix?.length??0,avgFrameRate:null};
  if(track.type==='audio'){
    const audio=track.audio!,sampleRate=Math.trunc(audio.outputSamplingFrequency);
    if(audio.channels<1n||audio.channels>8n)unsupported('Matroska audio with more than eight channels is not implemented');
    const channels=Number(audio.channels);
    if(!(sampleRate>0))unsupported('Matroska audio with a zero sampling frequency is not implemented');
    if(audio.outputSamplingFrequency!==audio.samplingFrequency)unsupported('Matroska OutputSamplingFrequency (SBR) is not implemented');
    if(track.codec==='flac'){
      const priv=track.codecPrivate;
      if(priv.length<42||(priv[4]!&0x7f)!==0||String.fromCharCode(...priv.subarray(0,4))!=='fLaC')unsupported('Matroska A_FLAC tracks without fLaC/STREAMINFO CodecPrivate are not implemented');
      const info=priv.subarray(8,42),streamRate=(info[10]!<<12)|(info[11]!<<4)|(info[12]!>>4),streamChannels=((info[12]!>>1)&7)+1;
      if(streamRate!==sampleRate||streamChannels!==channels)unsupported('Matroska A_FLAC tracks whose STREAMINFO disagrees with the track audio settings are not implemented');
      // matroska_parse_flac walks the remaining metadata blocks for WAVEFORMATEXTENSIBLE_CHANNEL_MASK; the FLAC decoder
      // keeps a layout with the STREAMINFO channel count (ff_flac_set_channel_layout).
      const declared=flacChannelMask(priv.subarray(42));
      const mask=declared!==null&&popcount(declared)===channels?declared:FLAC_LAYOUTS[channels-1]!;
      return {...base,kind:'audio',extradata:priv.slice(8,42),channels,sampleRate,layoutMask:mask,layoutName:channelLayoutName(mask)};
    }
    const bits=PCM_BITS[track.codec];
    if(!bits)return unsupported(`Matroska audio codec ${track.codec} is not implemented`);
    if(!['pcm_s16le','pcm_s24le','pcm_s32le','pcm_f32le','pcm_u8','pcm_s16be','pcm_s24be','pcm_s32be','pcm_f64le'].includes(track.codec))unsupported(`Matroska audio codec ${track.codec} is not implemented`);
    const layout=defaultChannelLayout(channels);
    if(!layout)return unsupported(`Matroska PCM with ${channels} channels has no default channel layout`);
    return {...base,kind:'audio',channels,sampleRate,pcmFrameBytes:channels*bits/8,layoutMask:layout.mask,layoutName:layout.name};
  }
  const video=track.video!;
  if(video.crop)unsupported('Matroska video pixel cropping (frame cropping side data) is not implemented');
  if(video.stereoMode!==15n)unsupported('Matroska StereoMode (stereo3d side data) is not implemented');
  if(video.projection)unsupported('Matroska video Projection (spherical side data) is not implemented');
  if(video.interlaced===1n)unsupported('Interlaced Matroska video (FlagInterlaced 1) is not implemented');
  if(video.alphaMode)unsupported('Matroska AlphaMode is not implemented');
  if(video.pixelWidth<1||video.pixelHeight<1)unsupported('Matroska video without PixelWidth/PixelHeight is not implemented');
  // mkv_parse_video: the display size gives the sample aspect ratio for display units below 4 (unknown).
  let sar:Rational={num:0n,den:1n};
  if(video.displayUnit<4n&&video.displayWidth&&video.displayHeight&&video.displayWidth!==-1n&&video.displayHeight!==-1n){
    const reduced=reduceBoundedRational(BigInt(video.pixelHeight)*video.displayWidth,BigInt(video.pixelWidth)*video.displayHeight);sar={num:reduced.num,den:reduced.den};
  }
  let avgFrameRate:Rational|null=null;
  if(track.defaultDuration){const reduced=reduceBoundedRational(1000000000n,track.defaultDuration,30000n);avgFrameRate={num:reduced.num,den:reduced.den};}
  if(track.codec==='rawvideo'){
    const tag=video.colourSpace&&video.colourSpace.length===4?String.fromCharCode(...video.colourSpace):null,pixelFormat=tag?MATROSKA_RAW_PIXEL_FORMATS[tag]??null:null;
    if(!pixelFormat)unsupported(`Matroska V_UNCOMPRESSED ColourSpace ${tag===null?'(absent)':JSON.stringify(tag)} is not implemented (only ${Object.keys(MATROSKA_RAW_PIXEL_FORMATS).join(', ')})`);
    return {...base,kind:'video',width:video.pixelWidth,height:video.pixelHeight,sampleAspectRatio:sar,pixelFormat,avgFrameRate};
  }
  // H.264: the avcC record gives the NAL length size and the SPS reorder depth.
  if(!track.codecPrivate.length)unsupported('Matroska H.264 without an avcC CodecPrivate is not implemented');
  let lengthSize:number,reorder:number;
  try{
    const avc=parseAvcConfiguration(track.codecPrivate,1<<24,256),inspection=inspectH264AnnexB(avc.parameterSets,1<<30,256),sps=inspection.parameterSets;
    if(sps.length!==1)unsupported('Matroska H.264 avcC records with several SPS are not implemented');
    if(!sps[0]!.restricted)unsupported('Matroska H.264 without VUI bitstream_restriction (decoder-guessed reorder depth) is not implemented');
    if(!sps[0]!.frameOnly)unsupported('Field-coded Matroska H.264 is not implemented');
    lengthSize=avc.lengthSize;reorder=sps[0]!.maxReorder;
  }catch(error){if(error instanceof ExecutionError)throw error;return unsupported(`Unsupported Matroska H.264 configuration: ${error instanceof Error?error.message:String(error)}`);}
  if(!avgFrameRate)unsupported('Matroska H.264 without DefaultDuration is not implemented');
  return {...base,kind:'video',width:video.pixelWidth,height:video.pixelHeight,sampleAspectRatio:sar,avgFrameRate,reorder,videoDelay:reorder,nalLengthSize:lengthSize};
}

/**
 * Opens and validates a Matroska input; refusals name the unported feature and precede any output. webmCopy admits the
 * WebM stream copy subset (WebM DocType, VP8/VP9/Opus tracks, Opus CodecDelay and DiscardPadding).
 */
export async function openMatroskaInput(source:ReadHandle,context:BackendContext,options:{readonly webmCopy?:boolean}={}):Promise<MatroskaInput>{
  let file:MatroskaFile;
  try{file=await openMatroskaFile(source,{maxReadBytes:context.budget.maxBufferBytes,signal:context.signal,maxHeaderBytes:Math.min(16777216,Math.max(65536,Math.floor(context.budget.maxResidentBytes/8))),maxFrames:Math.max(1,Math.floor(context.budget.maxResidentBytes/128))});}
  catch(error){return demuxError(error);}
  const webmCopy=options.webmCopy===true;
  if(file.webm&&!webmCopy)unsupported('WebM input is not implemented here (WebM VP8 is decoded to rawvideo/framecrc/framemd5, Opus and Vorbis are decoded, and VP8/VP9/Opus are copied into WebM and VP8/VP9 into IVF)');
  if(file.attachments)unsupported('Matroska attachments (attachment streams) are not implemented');
  if(file.blockAdditions)unsupported('Matroska BlockAdditions are not implemented');
  if(file.discardPadding&&!webmCopy)unsupported('Matroska DiscardPadding (skip samples side data) is not implemented');
  if(file.unknownTrackBlocks)unsupported('Matroska blocks for unknown track numbers (demuxer resynchronisation) are not implemented');
  if(!file.tracks.length)unsupported('Matroska input without supported tracks is not implemented');
  const streams=file.tracks.map(track=>planStream(track,file,webmCopy));
  if(webmCopy&&file.frames.some(frame=>frame.discardPadding&&streams[frame.stream]!.codec!=='opus'))unsupported('Matroska DiscardPadding on tracks other than Opus is not implemented');
  return {source,file,streams};
}

/** h264_parser/flac_parser output for each frame (payloads of those streams are read once here). */
async function parseFrames(input:MatroskaInput,context:BackendContext):Promise<(MatroskaParsedFrame|null)[]>{
  const sets=input.streams.map(stream=>{
    if(stream.codec!=='h264')return null;
    const avc=parseAvcConfiguration(stream.track.codecPrivate,1<<24,256),inspection=inspectH264AnnexB(avc.parameterSets,1<<30,256),parser=createH264ParserSets();
    for(const unit of inspection.units)recordH264ParameterSet(parser,unit.data);
    return parser;
  });
  const out:(MatroskaParsedFrame|null)[]=[];
  for(const frame of input.file.frames){
    const stream=input.streams[frame.stream]!;
    if(stream.codec==='h264'){const data=await readMatroskaFrame(input.source,frame,stream.track.stripPrefix,context.budget.maxBufferBytes,context.signal);out.push(parseH264AccessUnit(data,stream.nalLengthSize,sets[frame.stream]!));}
    else if(stream.codec==='flac'){
      const prefix=stream.track.stripPrefix,head=prefix?.length?Uint8Array.from([...prefix,...await readMatroskaFrame(input.source,{...frame,size:Math.min(frame.size,16)},null,context.budget.maxBufferBytes,context.signal)]):await readMatroskaFrame(input.source,{...frame,size:Math.min(frame.size,16)},null,context.budget.maxBufferBytes,context.signal);
      const blockSize=flacFrameBlockSize(head);
      if(!blockSize&&!frame.duration)unsupported('Matroska FLAC frames whose header the parser rejects are not implemented');
      out.push({key:true,pictType:0,blockSize});
    }else if(stream.codec==='vp8'||stream.codec==='vp9'){
      // vp8_parser/vp9_parser key_frame and pict_type from the first bytes (the container key flag is not carried).
      const head=await readMatroskaFrame(input.source,{...frame,size:Math.min(frame.size,16)},stream.track.stripPrefix,context.budget.maxBufferBytes,context.signal);
      out.push(stream.codec==='vp8'?vp8ParserFrame(head):vp9ParserFrame(head));
    }else if(stream.codec==='opus'){
      // opus_parser with PARSER_FLAG_COMPLETE_FRAMES: the TOC duration (48 kHz samples) when the block has none.
      const head=await readMatroskaFrame(input.source,{...frame,size:Math.min(frame.size,2)},stream.track.stripPrefix,context.budget.maxBufferBytes,context.signal);
      out.push({key:true,pictType:1,blockSize:opusParserSamples(head)});
    }else out.push(null);
  }
  return out;
}

/** Demuxer timestamps for every frame plus the stream and format start times. */
export async function matroskaDemuxedPackets(input:MatroskaInput,context:BackendContext):Promise<{readonly packets:readonly MatroskaDemuxedPacket[];readonly startUs:bigint|null;readonly starts:readonly (bigint|null)[]}>{
  try{
    const parsed=await parseFrames(input,context),packets=matroskaDemuxClock(input.file.frames,parsed,input.streams);
    const starts=matroskaStreamStartTimes(packets,input.streams);
    return {packets,starts,startUs:matroskaFormatStartUs(starts,input.streams)};
  }catch(error){return demuxError(error);}
}

/** -map values of the scoped forms and map_auto_video/map_auto_audio without -map. */
export function selectMatroskaStreams(streams:readonly MatroskaStreamPlan[],maps:readonly string[],file:MatroskaFile,options:{readonly video:boolean;readonly audio:boolean}):MatroskaStreamPlan[]{
  const selected:MatroskaStreamPlan[]=[];
  for(const raw of maps){
    const optional=raw.endsWith('?'),map=optional?raw.slice(0,-1):raw,match=/^0(?::(?:(\d+)|([va])(?::(\d+))?))?$/.exec(map);
    if(!match)unsupported(`Unsupported Matroska stream mapping: ${raw}`);
    const found=streams.filter(stream=>match![1]!==undefined?stream.index===Number(match![1]):match![2]!==undefined?stream.kind===(match![2]==='v'?'video':'audio')&&(match![3]===undefined||streams.filter(other=>other.kind===stream.kind).indexOf(stream)===Number(match![3])):true);
    if(!found.length&&!optional)throw new ExecutionError('invalid-arguments',"Stream map '' matches no streams.",{exitCode:234});
    selected.push(...found);
  }
  if(maps.length)return selected;
  const counts=streams.map(stream=>file.frames.some(frame=>frame.stream===stream.index));
  for(const kind of ['video','audio'] as const){
    if(kind==='video'&&!options.video||kind==='audio'&&!options.audio)continue;
    let best:MatroskaStreamPlan|null=null,score=-1;
    for(const stream of streams.filter(entry=>entry.kind===kind)){
      const value=(counts[stream.index]?100000000:0)+(stream.track.flagDefault?5000000:0)+(kind==='video'?stream.width*stream.height:stream.channels);
      if(value>score){score=value;best=stream;}
    }
    if(best)selected.push(best);
  }
  return selected.sort((a,b)=>a.index-b.index);
}

/** -c copy of the selected streams to framecrc or framemd5. */
async function executeMatroskaCopy(command:ParsedCommand,context:BackendContext,input:MatroskaInput):Promise<readonly string[]>{
  const output=command.outputs[0]!;let overwrite=false,noOverwrite=false,bitexact=false,format:string|null=null,video=true,audio=true;const maps:string[]=[],limits=new Map<string,bigint|null>();
  for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-bitexact')bitexact=true;else if(option.name!=='-hide_banner'&&option.name!=='-cpuflags')unsupported(`Unsupported global option for Matroska stream copy: ${option.name}`);}
  for(const option of command.inputs[0]!.options)if(option.name!=='-f')unsupported(`Unsupported Matroska input option for stream copy: ${option.name}`);
  for(const option of output.options){
    if(/^-(c|codec)(?::[va](?::\d+)?|:\d+)?$/.test(option.name)||option.name==='-vcodec'||option.name==='-acodec'){if(option.value!=='copy')unsupported('Mixed Matroska stream copy and encoding is not implemented');continue;}
    if(option.name==='-f')format=option.value;
    else if(option.name==='-map')maps.push(option.value??'');
    else if(option.name==='-vn')video=false;else if(option.name==='-an')audio=false;
    else if(option.name==='-sn'||option.name==='-dn')continue;
    else if(['-frames','-frames:v','-frames:a','-vframes','-aframes'].includes(option.name)){try{limits.set(option.name==='-vframes'||option.name==='-frames:v'?'video':option.name==='-aframes'||option.name==='-frames:a'?'audio':'all',parseFrameLimit(option.value??''));}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
    else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
    else unsupported(`Unsupported output option for Matroska stream copy: ${option.name}`);
  }
  if(format!=='framecrc'&&format!=='framemd5')unsupported('Matroska stream copy requires -f framecrc or framemd5');
  if(!output.url.startsWith('/')||output.url==='/'||output.url.replace(/\/{2,}/g,'/')===command.inputs[0]!.url.replace(/\/{2,}/g,'/'))unsupported('Matroska stream copy requires distinct absolute virtual file paths');
  let selected=selectMatroskaStreams(input.streams,maps,input.file,{video,audio});
  selected=selected.filter(stream=>stream.kind==='video'?video:audio);
  if(!selected.length)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
  // The muxer's sync queue ends every stream at a frame-limited stream's end; only one-stream limits are modelled.
  if(limits.size&&selected.length>1)unsupported('-frames with more than one copied Matroska stream is not implemented (the native sync queue trims the other streams)');
  if(new Set(selected.map(stream=>stream.index)).size!==selected.length)unsupported('Mapping a Matroska stream twice is not implemented');
  const {packets,startUs}=await matroskaDemuxedPackets(input,context);
  const order=selected.map(stream=>stream.index),limitOf=(stream:MatroskaStreamPlan)=>limits.get(stream.kind)??limits.get('all')??null;
  let copied:MatroskaCopyPacket[];
  try{copied=matroskaCopyClock(packets,input.streams,new Set(order),{startUs,videoDelay:input.streams.map(stream=>stream.videoDelay),limits:input.streams.map(stream=>order.includes(stream.index)?limitOf(stream):null)});}catch(error){return demuxError(error);}
  // Output streams are renumbered in mapping order.
  const outputIndex=new Map(order.map((index,position)=>[index,position]));
  const plans=order.map(index=>input.streams[index]!);
  const renumbered=copied.map(packet=>({...packet,stream:outputIndex.get(packet.stream)!}));
  const interleaved=plans.length>1?interleaveByDts(renumbered,plans):renumbered;
  if(plans.length>1)refuseInterleaveGaps(interleaved,plans);
  await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
  context.signal.throwIfAborted();
  const destination=await context.filesystem.openWrite(output.url,{overwrite});
  await writeListing(destination,format as 'framecrc'|'framemd5',plans,interleaved,bitexact,input,context);
  return [output.url];
}
/** -c copy of one H.264 track into the raw h264 muxer: the framecrc route's copy clock picks the packets, the avcC CodecPrivate is the extradata. */
async function executeMatroskaH264Raw(context:BackendContext,input:MatroskaInput,plan:H264RawPlan):Promise<readonly string[]>{
  // map_auto_audio only runs when the muxer has a default audio codec; the h264 muxer has none.
  const selected=selectMatroskaStreams(input.streams,plan.maps,input.file,{video:plan.video,audio:plan.maps.length?plan.audio:false}).filter(stream=>stream.kind==='video'?plan.video:plan.audio);
  const ordinals=new Map<string,number>();
  assertH264RawStreams(selected.map((stream,index)=>{const ordinal=ordinals.get(stream.kind)??0;ordinals.set(stream.kind,ordinal+1);return {kind:stream.kind,codec:stream.codec,codecOption:h264RawCodecOption(plan,stream.kind,ordinal,index)};}));
  const stream=selected[0]!;
  const {packets,startUs}=await matroskaDemuxedPackets(input,context);
  let copied:MatroskaCopyPacket[];
  try{copied=matroskaCopyClock(packets,input.streams,new Set([stream.index]),{startUs,videoDelay:input.streams.map(entry=>entry.videoDelay),limits:input.streams.map(entry=>entry.index===stream.index?plan.frames:null)});}catch(error){return demuxError(error);}
  async function* data(){for(const packet of copied)yield {data:await readMatroskaFrame(input.source,packet.frame,stream.track.stripPrefix,context.budget.maxBufferBytes,context.signal)};}
  return writeH264Raw(context,plan,stream.extradata,data());
}
/** Refuses inputs where one stream's DTS runs more than max_interleave_delta (10 s) ahead of a stream still waiting. */
export function refuseInterleaveGaps(packets:readonly MatroskaCopyPacket[],plans:readonly MatroskaStreamPlan[]):void{
  const seconds=(packet:MatroskaCopyPacket)=>Number(packet.dts)*Number(plans[packet.stream]!.timeBase.num)/Number(plans[packet.stream]!.timeBase.den);
  const last=plans.map(()=>null as number|null);
  for(const packet of packets){
    const now=seconds(packet);
    for(let index=0;index<plans.length;index++){const previous=last[index]??null;if(index!==packet.stream&&previous!==null&&now-previous>10&&packets.some(other=>other.stream===index&&seconds(other)>previous))unsupported('Matroska inputs whose streams drift apart by more than max_interleave_delta (10 s) are not implemented');}
    last[packet.stream]=now;
  }
}
async function writeListing(output:WriteHandle,format:'framecrc'|'framemd5',plans:readonly MatroskaStreamPlan[],packets:readonly MatroskaCopyPacket[],bitexact:boolean,input:MatroskaInput,context:BackendContext):Promise<void>{
  const encoder=new TextEncoder(),max=context.budget.maxBufferBytes;
  const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=max){context.signal.throwIfAborted();await output.write(data.subarray(at,at+max));}};
  const md5=(data:Uint8Array)=>{const digest=createDigest('md5')!;digest.update(data,context.signal);return digestHex(digest);};
  try{
    let text=format==='framemd5'?'#format: frame checksums\n#version: 2\n#hash: MD5\n':'';
    plans.forEach((stream,index)=>{
      if(!stream.extradata)return;
      text+=format==='framecrc'?`#extradata ${index}: ${String(stream.extradata.length).padStart(8)}, 0x${frameCrcChecksum(stream.extradata).toString(16).padStart(8,'0')}\n`:`#extradata ${index}, ${String(stream.extradata.length).padStart(31)}, ${md5(stream.extradata)}\n`;
    });
    if(!bitexact)text+=`#software: ${ffmpegReferenceMuxerSoftware}\n`;
    plans.forEach((stream,index)=>{
      text+=`#tb ${index}: ${stream.timeBase.num}/${stream.timeBase.den}\n#media_type ${index}: ${stream.kind}\n#codec_id ${index}: ${stream.codec}\n`;
      text+=stream.kind==='audio'?`#sample_rate ${index}: ${stream.sampleRate}\n#channel_layout_name ${index}: ${stream.layoutName}\n`:`#dimensions ${index}: ${stream.width}x${stream.height}\n#sar ${index}: ${stream.sampleAspectRatio.num}/${stream.sampleAspectRatio.den}\n`;
    });
    if(format==='framemd5')text+='#stream#, dts,        pts, duration,     size, hash\n';
    await write(encoder.encode(text));
    for(const packet of packets){
      const plan=plans[packet.stream]!,data=await readMatroskaFrame(input.source,packet.frame,plan.track.stripPrefix,context.budget.maxBufferBytes,context.signal);
      const columns=`${packet.stream}, ${String(packet.dts).padStart(10)}, ${String(packet.pts).padStart(10)}, ${String(packet.duration).padStart(8)}, ${String(data.length).padStart(8)}, `;
      const line=format==='framemd5'?columns+md5(data):columns+`0x${frameCrcChecksum(data,context.signal).toString(16).padStart(8,'0')}${packet.flags===1?'':`, F=0x${packet.flags.toString(16).toUpperCase()}`}`;
      await write(encoder.encode(line+'\n'));
    }
    context.signal.throwIfAborted();await output.commit();
  }catch(error){try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'Matroska stream copy output and abort failed');}throw error;}
}

/** Whether the one-input command names or probes to Matroska; the caller routes it here before the PCM path. */
export async function wantsMatroskaInput(command:ParsedCommand,accepted:ReadHandle|undefined,context:BackendContext):Promise<boolean>{
  if(command.inputs.length!==1)return false;
  const declared=declaredFormat(command.inputs[0]!.options);
  if(declared!==undefined)return matroskaInputFormat(declared);
  if(!accepted)return false;
  const score=await probeMatroskaInput(accepted,context.signal,context.budget.maxBufferBytes);
  if(score===50)unsupported('EBML input with an unknown DocType (matroska probe score 50) is not implemented; specify -f matroska');
  return score===100;
}

/** Routes a one-input Matroska command: -c copy to framecrc/framemd5, otherwise decoding through the scoped backends. */
export async function executeMatroskaInput(command:ParsedCommand,context:BackendContext,options:MatroskaDecodeOptions&{readonly accepted?:ReadHandle}):Promise<readonly string[]>{
  const input=command.inputs[0]!;
  if(command.inputs.length!==1||command.outputs.length!==1)unsupported('Matroska input currently requires one input and one output');
  if(!input.url.startsWith('/')||input.url==='/')unsupported('Matroska input requires an absolute virtual file path');
  if(command.global.some(option=>option.name==='-filter_complex'||option.name==='-lavfi'))unsupported('Matroska input to -filter_complex graphs is not implemented');
  let raw:H264RawPlan|null=null;
  if(h264RawOutputRequested(command)){
    raw=preflightH264RawOutput(command,'Matroska');
    for(const option of input.options)if(option.name!=='-f')unsupported(`Unsupported Matroska input option for the h264 muxer: ${option.name}`);
    for(const map of raw.maps)if(!/^0(?::(?:\d+|[va](?::\d+)?))?\??$/.test(map))unsupported(`Unsupported Matroska stream mapping: ${map}`);
  }
  context.signal.throwIfAborted();
  const opened=options.accepted??await context.filesystem.openRead(input.url),source:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)});
  // A_AAC audio decoded to a PCM output has its own route (the stream parameters below do not plan AAC tracks).
  // A_ALAC audio decoded to a PCM output: the ALAC route (matroskadec.c rebuilds the 36-byte atom from CodecPrivate).
  if(!raw&&aacDecodeOutputRequested(command)){const routed=await executeAlacMatroskaDecode(command,context,source);if(routed)return routed;}
  if(!raw&&aacDecodeOutputRequested(command)){const routed=await executeAacMatroskaDecode(command,context,source);if(routed)return routed;}
  // A_VORBIS audio decoded to any output: the vorbis route (matroskadec.c CodecPrivate, CodecDelay and DiscardPadding).
  if(!raw&&vorbisDecodeRequested(command)){const routed=await executeVorbisMatroskaDecode(command,context,source);if(routed)return routed;}
  // A_OPUS audio decoded to any output: the opus route (the same CodecDelay/DiscardPadding model, the decoder's drain).
  if(!raw&&vorbisDecodeRequested(command)){const routed=await executeOpusMatroskaDecode(command,context,source);if(routed)return routed;}
  // A file whose only track is A_DTS: the DTS route (decoding to PCM/frame hashes, or copy into the raw dts muxer).
  if(!raw){const routed=await executeDtsMatroska(command,context,source);if(routed)return routed;}
  const parsed=await openMatroskaInput(source,context);
  if(raw)return executeMatroskaH264Raw(context,parsed,raw);
  const output=command.outputs[0]!,codecs=output.options.filter(option=>/^-(c|codec)(?::[va](?::\d+)?|:\d+)?$/.test(option.name)||option.name==='-vcodec'||option.name==='-acodec');
  if(codecs.length&&codecs.every(option=>option.value==='copy'))return executeMatroskaCopy(command,context,parsed);
  if(codecs.some(option=>option.value==='copy'))unsupported('Mixed Matroska stream copy and decoding is not implemented');
  return executeMatroskaDecode(command,context,parsed,options);
}
