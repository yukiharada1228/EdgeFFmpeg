// SPDX-License-Identifier: LGPL-2.1-or-later
// ProRes decoding from MOV/MP4 on the ffmpeg CLI, adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8:
// the ProRes sample entries of libavformat/isom_tags.c (apch, apcn, apcs, apco, ap4h, ap4x -> AV_CODEC_ID_PRORES) read
// by the existing mov demuxer port (../../containers/src/mp4), mov_read_pasp and mov_read_trak's sample aspect ratio,
// libavcodec/proresdec.c (../../avcodec/src/prores/decoder.ts) and the CLI pieces the decoded frames go through:
// avformat_find_stream_info's r_frame_rate (mov.c's constant stts rate or ff_rfps_calculate) and av_guess_frame_rate,
// the demuxer ts_offset, fftools/ffmpeg_dec.c sar_override, ffmpeg_filter.c video_sync_process (cfr for rawvideo, vfr for
// framecrc/framemd5) and the rawvideo/framecrc/framemd5 muxers. Anything whose output these do not reproduce is refused
// before the output is opened. See ../NOTICE-PRORES-MOV.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {AV_ROUND_NEAR_INF,reduceBoundedRational,rescaleQRounding} from '@edge-ffmpeg/avutil';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {PRORES_CODEC_TAGS,ProresDecodeError,ProresDecoder} from '@edge-ffmpeg/avcodec';
import type {ProresFrame} from '@edge-ffmpeg/avcodec';
import {Mp4Error,frameHashListing,resolveHashAlgorithm} from '@edge-ffmpeg/containers';
import type {Mp4Input,Mp4PacketHeader,Mp4TrackInfo} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openMp4Input} from './open-mp4-input.js';
import {probeMp4Ftyp} from './matroska-mp4.js';
import {probeH264OutputClock} from './h264-framecrc.js';
import {wantsMp4H264Decode} from './mp4-h264.js';
import {rawVideoOutputClock} from './video-output/output-clock.js';
import {createVideoEncoderSync} from './video-output/sync.js';
import {videoPacketDuration} from './video-output/packet-duration.js';
import {muxTimedRawVideo} from './multi-video-mux.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const declaredFormat=(options:readonly Option[])=>options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
const videoCodecOption=(name:string)=>name==='-vcodec'||/^-(c|codec)(?::v(?::0)?|:0)?$/.test(name);
const anyCodecOption=(name:string)=>name==='-vcodec'||name==='-acodec'||name==='-scodec'||/^-(c|codec)(?::[vas](?::\d+)?|:\d+)?$/.test(name);
const bitexactOption=(option:Option)=>option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'');
const threadOption=(name:string)=>/^-threads(?::[v0](?::0)?)?$/.test(name)||/^-thread_type(?::[v0](?::0)?)?$/.test(name);
const frameLimitOption=(name:string)=>['-frames','-frames:v','-frames:v:0','-frames:0','-vframes'].includes(name);
/** Decoder options that change what proresdec.c outputs (or would, for -idct, on other builds): not ported. */
const decoderOverride=(name:string)=>/^-(flags|flags2|idct|skip_alpha|skip_frame|lowres|gray|hwaccel|hwaccel_device|hwaccel_output_format)(?::.*)?$/.test(name);
/** The mov demuxer's names. */
const MOV_NAMES:readonly string[]=['mov','mp4','m4a','3gp','3g2','mj2','mov,mp4,m4a,3gp,3g2,mj2'];
const DECODE_FORMATS=['rawvideo','framecrc','framemd5'];
const US:Rational={num:1n,den:1000000n};
const VIDEO_MAPS=['0:v','0:v:0','0:v?','0:v:0?'];
/** Sample entry children whose mov.c readers do not change the decoded frames this route writes. */
const NEUTRAL_ENTRY_BOXES=['fiel','pasp','colr','btrt','gama'];

/** A decoded-video output (rawvideo/framecrc/framemd5, or an undeclared .yuv name, with the default or rawvideo encoder). */
function decodeOutput(command:ParsedCommand):boolean{
  if(command.outputs.length!==1)return false;
  const output=command.outputs[0]!,format=declaredFormat(output.options)??(/\.yuv$/i.test(output.url)?'rawvideo':undefined);
  const codec=output.options.filter(option=>videoCodecOption(option.name)).at(-1)?.value??null;
  return format!==undefined&&DECODE_FORMATS.includes(format)&&(codec===null||codec==='rawvideo');
}

/**
 * MOV/MP4 input (declared, or an undeclared input whose first box is ftyp) whose video track is ProRes, decoded to
 * rawvideo/framecrc/framemd5. Returns null for every other command and file, leaving them to the other routes. The
 * pinned builds all run proresdsp.c's C transform, so no pixel arithmetic profile is needed.
 */
export async function routeProresMov(command:ParsedCommand,context:BackendContext):Promise<readonly string[]|null>{
  if(command.inputs.length!==1||command.outputs.length!==1||!decodeOutput(command))return null;
  const input=command.inputs[0]!,format=declaredFormat(input.options);
  if(format!==undefined&&!MOV_NAMES.includes(format))return null;
  if(!input.url.startsWith('/')||input.url==='/')return null;
  // Frame timing options on a command the MP4 H.264 route claims (wantsMp4H264Decode: a mov/mp4 input to rawvideo or
  // framecrc) are that route's: it checks its codec module and budget reservation before any I/O, so this route leaves
  // them alone without opening the input. Every other -fps_mode command on ProRes input is refused in planDecode.
  if(wantsMp4H264Decode(command)&&(command.global.some(option=>option.name.split(':')[0]==='-vsync')||command.outputs[0]!.options.some(option=>['-fps_mode','-vsync'].includes(option.name.split(':')[0]!))))return null;
  context.signal.throwIfAborted();
  let opened:ReadHandle;
  try{opened=await context.filesystem.openRead(input.url);}catch{return null;}
  const probeRead=opened.probeRead?.bind(opened),source:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
  if(format===undefined&&!await probeMp4Ftyp(source,context.signal))return null;
  const maxIndexBytes=Math.floor(context.budget.maxResidentBytes/8),maxSamples=Math.min(1048576,Math.floor(maxIndexBytes/128));
  if(maxSamples<1||maxIndexBytes<1024)return null;
  let mp4:Mp4Input;
  try{mp4=await openMp4Input(source,{maxReadBytes:context.budget.maxBufferBytes,maxMoovBytes:maxIndexBytes,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxSamples,maxTracks:64,maxBoxes:Math.max(64,maxSamples*8),maxDepth:32,signal:context.signal});}
  catch(error){if(error instanceof Mp4Error||error instanceof ExecutionError){context.signal.throwIfAborted();return null;}throw error;}
  const video=mp4.info.tracks.filter(track=>track.type==='video');
  const prores=video.filter(track=>PRORES_CODEC_TAGS.includes(track.codecTag));
  if(!prores.length)return null;
  if(video.length>1)unsupported('Decoding MOV input with several video tracks is not implemented (the ProRes decoder takes one ProRes track)');
  return executeProresDecode(command,context,mp4,prores[0]!,maxSamples);
}

interface DecodePlan {readonly overwrite:boolean;readonly noOverwrite:boolean;readonly format:'rawvideo'|'framecrc'|'framemd5';readonly bitexact:boolean;readonly limit:bigint|null}
function planDecode(command:ParsedCommand,track:Mp4TrackInfo,others:readonly Mp4TrackInfo[]):DecodePlan{
  let overwrite=false,noOverwrite=false;
  for(const option of command.global){
    if(option.name==='-y')overwrite=true;
    else if(option.name==='-n')noOverwrite=true;
    else if(option.name==='-hide_banner'||option.name==='-filter_threads')continue;
    else if(option.name==='-filter_complex'||option.name==='-lavfi'||option.name==='-filter_complex_script')unsupported('ProRes MOV input with -filter_complex graphs is not implemented');
    else unsupported(`Unsupported global option for ProRes MOV input: ${option.name}`);
  }
  for(const option of command.inputs[0]!.options){
    if(option.name==='-f'||threadOption(option.name)||bitexactOption(option))continue;
    if(videoCodecOption(option.name)){if(option.value==='prores')continue;unsupported(`The ${option.value} decoder is not implemented for MOV ProRes input (the native prores decoder is)`);}
    if(decoderOverride(option.name))unsupported(`${option.name} on ProRes input is not implemented (the default prores decoder settings are)`);
    if(['-ss','-t','-to','-sseof','-itsoffset'].includes(option.name))unsupported(`${option.name} on ProRes MOV input is not implemented`);
    unsupported(`Unsupported ProRes MOV input option: ${option.name}`);
  }
  const output=command.outputs[0]!;
  let bitexact=false,limit:bigint|null=null,videoDisabled=false;
  for(const option of output.options){
    const base=option.name.split(':')[0]!;
    if(option.name==='-f'||threadOption(option.name))continue;
    if(videoCodecOption(option.name)){if(option.value!=='rawvideo')unsupported(`Decoded ProRes is implemented for the rawvideo encoder only, not ${option.value}`);continue;}
    if(anyCodecOption(option.name))unsupported(`${option.name} ${option.value} on decoded ProRes MOV input is not implemented`);
    if(bitexactOption(option)){bitexact=true;continue;}
    if(option.name==='-map')continue;
    if(['-an','-sn','-dn'].includes(option.name))continue;
    if(frameLimitOption(option.name)){try{limit=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}continue;}
    if(base==='-pix_fmt')continue;
    if(decoderOverride(option.name))unsupported(`${option.name} on decoded ProRes output is not implemented`);
    if(['-vf','-filter','-s','-r','-aspect','-enc_time_base'].includes(base))unsupported(`${option.name} on decoded ProRes MOV input is not implemented`);
    if(['-ss','-t','-to'].includes(base))unsupported(`${option.name} on decoded ProRes MOV input is not implemented`);
    if(option.name==='-vn'){videoDisabled=true;continue;}
    if(base==='-fps_mode')unsupported(`${option.name} on decoded ProRes MOV input is not implemented (the default video sync method is)`);
    unsupported(`Unsupported output option for decoded ProRes MOV input: ${option.name}`);
  }
  const format=(declaredFormat(output.options)??'rawvideo') as DecodePlan['format'];
  // -map: at most one, selecting exactly the ProRes track; each -map adds its own output stream in Native.
  const maps=output.options.filter(option=>option.name==='-map');
  const disabled:Record<string,string>={audio:'-an',subtitle:'-sn'};
  const kept=(list:readonly Mp4TrackInfo[])=>list.filter(entry=>!output.options.some(option=>option.name===disabled[entry.type]));
  if(videoDisabled){
    // -vn: the output has a stream only when an explicit -map, or map_auto_audio (framecrc/framemd5 have a default audio
    // encoder, rawvideo none), selects a non-video track; only then does Native succeed, writing streams this route does
    // not produce. Otherwise ffmpeg_mux_init.c fails with "Output file does not contain any stream" (AVERROR(EINVAL)).
    const map=maps.length===1?maps[0]!.value??'':null;
    const streams=map===null
      ?(format==='rawvideo'?[]:kept(others.filter(entry=>entry.type==='audio')))
      :map==='0'?kept(others):VIDEO_MAPS.includes(map)||map===`0:${track.index}`||map===`0:${track.index}?`?[]:null;
    if(maps.length>1||streams===null||streams.length)unsupported(`-vn on ProRes MOV input leaves the input's ${streams?.length?streams.map(entry=>entry.type).join(', '):'other'} stream(s) in the output, which is not implemented`);
    throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
  }
  if(maps.length>1)unsupported('Several -map options for decoded ProRes MOV input are not implemented (Native maps each one to its own output stream)');
  if(maps.length){
    const value=maps[0]!.value??'';
    if(value==='0'){if(kept(others).length)unsupported(`-map 0 for decoded ProRes MOV input also maps the input's ${kept(others).map(entry=>entry.type).join(', ')} stream(s), which is not implemented`);}
    else if(!(VIDEO_MAPS.includes(value)||value===`0:${track.index}`||value===`0:${track.index}?`)){
      if(/^0:\d+\??$/.test(value))unsupported(`Stream mapping ${value} does not select the ProRes track (input stream 0:${track.index}); other streams are not implemented`);
      unsupported(`Unsupported stream mapping for decoded ProRes MOV input: ${value}`);
    }
  }else if(format!=='rawvideo'){
    // map_auto_audio/subtitle: the framecrc/framemd5 muxers have default audio codecs; rawvideo has none.
    const audio=kept(others.filter(entry=>entry.type==='audio'));
    if(audio.length)unsupported('Decoding ProRes whose MOV input also has an audio track is not implemented for this output (use -an or -map 0:v)');
  }
  return {overwrite,noOverwrite,format,bitexact,limit};
}

/** The sample entry children after the 86-byte visual sample entry: the pasp spacing, refusing readers that change the output. */
function readVisualEntry(track:Mp4TrackInfo):{readonly spacing:readonly [number,number]|null}{
  const entry=track.sampleEntry,view=new DataView(entry.buffer,entry.byteOffset,entry.byteLength);
  let at=86,spacing:[number,number]|null=null,count=0;
  while(at+8<=entry.length){
    if(++count>64)unsupported('MOV ProRes sample entries with more than 64 child boxes are not implemented');
    let size=view.getUint32(at);
    const type=String.fromCharCode(entry[at+4]!,entry[at+5]!,entry[at+6]!,entry[at+7]!);
    if(size===0)size=entry.length-at;
    if(size<8||size>entry.length-at)unsupported('MOV ProRes sample entry with an invalid child box size is not implemented');
    if(!NEUTRAL_ENTRY_BOXES.includes(type))unsupported(`MOV ProRes sample entries with a ${JSON.stringify(type)} box are not implemented${type==='clap'?' (Native crops the decoded frames)':''}`);
    if(type==='pasp'){
      if(size<16)unsupported('Truncated MOV pasp box is not implemented');
      // mov_read_pasp: signed 32-bit spacings, kept when the vertical one is nonzero.
      const num=view.getInt32(at+8),den=view.getInt32(at+12);
      if(den!==0){
        if(num<0||den<0)unsupported('Negative MOV pasp spacings are not implemented');
        spacing=[num,den];
      }
    }
    at+=size;
  }
  return {spacing};
}

/** mov_read_trak's stream sample aspect ratio (pasp, else the tkhd display size against the sample entry size). */
function streamSampleAspectRatio(track:Mp4TrackInfo):Rational{
  const probe=track.probe;
  if(!probe)unsupported('MOV ProRes track without track header facts is not implemented');
  if(probe!.matrix.some((value,i)=>value!==[65536,0,0,0,65536,0,0,0,1073741824][i]))unsupported('MOV ProRes tracks with a non-identity display matrix are not implemented (Native rotates or flips the decoded frames)');
  const {spacing}=readVisualEntry(track);
  let sar:Rational={num:0n,den:1n};
  if(spacing&&spacing[0]&&spacing[1])sar=reduceBoundedRational(BigInt(spacing[0]),BigInt(spacing[1]));
  if(!sar.num&&probe!.displayWidth&&probe!.displayHeight&&(track.width!==probe!.displayWidth||track.height!==probe!.displayHeight))
    sar=reduceBoundedRational(BigInt(track.height)*BigInt(probe!.displayWidth),BigInt(track.width)*BigInt(probe!.displayHeight));
  return sar.num>0n&&sar.den>0n?sar:{num:0n,den:1n};
}

function translate(error:unknown):unknown{
  if(error instanceof ProresDecodeError){
    if(error.kind==='unsupported')return new ExecutionError('unsupported-command',error.message);
    return new ExecutionError('unsupported-command',error.kind==='slice'
      ?`Damaged ProRes data (${error.message}): Native outputs the frame with undecoded areas, which is not implemented`
      :`Damaged or unsupported ProRes data (${error.message}): Native drops the packet with a decoding error, which is not implemented`);
  }
  if(error instanceof RangeError)return new ExecutionError('resource-budget',error.message);
  return error;
}

/** The decoded picture as the rawvideo payload: planar little-endian 16-bit samples. */
function packFrame(frame:ProresFrame):Uint8Array{
  let total=0;for(const plane of frame.planes)total+=plane.length*2;
  const out=new Uint8Array(total);let at=0;
  for(const plane of frame.planes)for(let i=0;i<plane.length;i++){const v=plane[i]!;out[at++]=v&0xff;out[at++]=v>>8;}
  return out;
}

async function executeProresDecode(command:ParsedCommand,context:BackendContext,mp4:Mp4Input,track:Mp4TrackInfo,maxSamples:number):Promise<readonly string[]>{
  const input=command.inputs[0]!,output=command.outputs[0]!;
  if(!output.url.startsWith('/')||output.url==='/'||output.url.replace(/\/{2,}/g,'/')===input.url.replace(/\/{2,}/g,'/'))unsupported('ProRes MOV input requires distinct absolute virtual input and output paths');
  const others=mp4.info.tracks.filter(entry=>entry!==track);
  const plan=planDecode(command,track,others);
  const sar=streamSampleAspectRatio(track);
  if(track.hasCompositionOffsets)unsupported('MOV ProRes tracks with composition offsets (ctts) are not implemented');
  const headers:Mp4PacketHeader[]=[];
  for(const header of mp4.interleavedPacketHeaders())if(header.streamIndex===track.index)headers.push(header);
  if(!headers.length)unsupported('The MOV ProRes track has no samples');
  for(const header of headers){
    if(header.flags&4)unsupported('MOV ProRes samples an edit list discards are not implemented');
    if(!header.size)unsupported('Empty MOV ProRes samples are not implemented');
    if(header.pts===null)unsupported('MOV ProRes samples without timestamps are not implemented');
  }
  for(let i=1;i<headers.length;i++)if(headers[i]!.pts!<=headers[i-1]!.pts!)unsupported('MOV ProRes tracks whose timestamps do not increase are not implemented');
  const tb=track.timeBase;
  const maxPixels=Math.max(1,Math.floor(context.budget.maxBufferBytes/6));
  const read=async(header:Mp4PacketHeader):Promise<Uint8Array>=>{
    for await(const packet of mp4.packets(track.index,header.sampleIndex,1n))return packet.data;
    throw new ExecutionError('invalid-data','MOV ProRes sample read failed');
  };
  // Pass 1: every packet is decoded once before any output exists, fixing the frame size, format and refusals.
  const decoder=new ProresDecoder({codecTag:track.codecTag,width:track.width,height:track.height,maxPixels});
  let width=0,height=0,pixelFormat='';
  for(const header of headers){
    context.signal.throwIfAborted();
    let frame:ProresFrame;
    try{frame=decoder.decode(await read(header));}catch(error){throw translate(error);}
    if(!pixelFormat){width=frame.width;height=frame.height;pixelFormat=frame.pixelFormat;}
    else if(frame.width!==width||frame.height!==height)unsupported('ProRes streams that change size are not implemented (the CLI would rescale later frames)');
    else if(frame.pixelFormat!==pixelFormat)unsupported('ProRes streams that change pixel format are not implemented (the CLI would convert later frames)');
  }
  for(const option of output.options)if(option.name.split(':')[0]==='-pix_fmt'&&option.value?.replace(/^\+/,'')!==pixelFormat)unsupported(`Converting decoded ProRes to ${option.value} is not implemented (the decoder's ${pixelFormat} is)`);
  const frameBytes=pixelFormat.startsWith('yuv444')?width*height*6:(width+((width+1)>>1)*2)*height*2;
  if(frameBytes>context.budget.maxBufferBytes)throw new ExecutionError('resource-budget','ProRes picture exceeds the configured buffer budget');
  const rate=probeH264OutputClock(mp4.interleavedPacketHeaders(),track.index,maxSamples*64,context.signal,{num:0n,den:1n}).frameRate;
  if(rate.num<=0n||rate.den<=0n)unsupported('MOV ProRes track without a usable frame rate is not implemented');
  // ffmpeg_demux.c: pts += ts_offset (the negated format start time in the stream time base).
  const startUs=mp4.info.startTimeUs??null;
  const offset=startUs===null?0n:rescaleQRounding(-startUs,US,tb,AV_ROUND_NEAR_INF);
  const mode=plan.format==='rawvideo'?'cfr':'vfr';
  const clock=rawVideoOutputClock({mode,sinkFrameRate:rate,filterTimeBase:tb});
  const sync=createVideoEncoderSync<number>({mode,timeBase:clock.timeBase});
  const runs=[];
  for(let i=0;i<headers.length;i++)runs.push(...sync.push({payload:i,pts:{value:headers[i]!.pts!+offset,timeBase:tb},duration:headers[i]!.duration??0n}));
  runs.push(...sync.finish());
  const outputs:{readonly index:number;readonly pts:bigint;readonly duration:bigint}[]=[];
  outer:for(const run of runs)for(let k=0n;k<run.count;k++){
    if(plan.limit!==null&&BigInt(outputs.length)>=plan.limit)break outer;
    outputs.push({index:run.payload,pts:run.firstPts+k,duration:videoPacketDuration(run.duration,clock.frameRate,clock.timeBase)});
  }
  if(!outputs.length)unsupported('ProRes decoding that produces no output frame is not implemented');
  await assertOutputPolicy(context,output.url,plan.overwrite,plan.noOverwrite);
  context.signal.throwIfAborted();
  const destination=await context.filesystem.openWrite(output.url,{overwrite:plan.overwrite});
  // Pass 2: decode again in order (ProRes is intra-only), emitting each picture as many times as the synchronisation asks.
  const replay=new ProresDecoder({codecTag:track.codecTag,width:track.width,height:track.height,maxPixels});
  let current:{index:number;data:Uint8Array}|null=null;
  async function* mediaPackets():AsyncIterable<MediaPacket>{
    for(const out of outputs){
      context.signal.throwIfAborted();
      if(current?.index!==out.index){
        let frame:ProresFrame;
        try{frame=replay.decode(await read(headers[out.index]!));}catch(error){throw translate(error);}
        current={index:out.index,data:packFrame(frame)};
      }
      yield {streamIndex:0,data:current.data,pts:out.pts,dts:out.pts,duration:out.duration,timeBase:clock.timeBase,flags:1};
    }
  }
  const listing=plan.format==='framemd5'?frameHashListing(resolveHashAlgorithm('framemd5',[])):undefined;
  await muxTimedRawVideo(destination,mediaPackets(),{width,height,pixelFormat,timeBase:clock.timeBase,sampleAspectRatio:sar,framecrc:plan.format!=='rawvideo',...(listing?{listing}:{}),bitexact:plan.bitexact,maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});
  return [output.url];
}
