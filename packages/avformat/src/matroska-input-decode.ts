// SPDX-License-Identifier: LGPL-2.1-or-later
// Decoding routes of Matroska input. The selected track's frames (with header-stripping prefixes restored) become a
// virtual elementary input for the backend that decodes that codec natively: raw PCM for A_PCM (pcm_*dec.c decodes
// packets sample by sample, so the packet boundaries do not change the samples; outputs whose packets carry the
// Matroska block boundaries, Matroska, AVI and FLAC, are refused), a fLaC/STREAMINFO stream for A_FLAC
// (flacdec.c decodes the same frames), tight frames for V_UNCOMPRESSED (rawdec.c) and the avcC access units for H.264.
// Global metadata follows fftools/ffmpeg_mux_init.c (copied to the output, "encoder" replaced by the CLI).
// See ../NOTICE-MATROSKA-INPUT.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ExecutionBackend,ReadHandle} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {AV_ROUND_NEAR_INF,pixelLayout,reduceBoundedRational,rescaleQRounding} from '@edge-ffmpeg/avutil';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {containerFormat,outputContainerFor} from '@edge-ffmpeg/containers';
import type {MatroskaFrame} from '@edge-ffmpeg/containers';
import type {MatroskaInput,MatroskaStreamPlan} from './matroska-input.js';
import {flacChannelMask,matroskaDemuxedPackets,selectMatroskaStreams} from './matroska-input.js';
import {executeFlacDecode} from './flac-decode.js';
import type {FlacBackendConfiguration} from './flac-decode.js';
import {executeRawVideo} from './raw-video.js';
import {executeMatroskaH264Decode} from './matroska-input-h264.js';
import type {H264Backend} from './matroska-input-h264.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
export interface MatroskaDecodeOptions {readonly pixelArithmetic:PixelArithmetic;readonly numericProfile:ExpressionNumericProfile;readonly flac:FlacBackendConfiguration|null;readonly h264:H264Backend|null;
  /** The media backend itself, for the rewritten raw PCM command. */
  readonly reenter:ExecutionBackend['execute']}
const RAW_PCM:Readonly<Record<string,string>>={pcm_u8:'u8',pcm_s16le:'s16le',pcm_s16be:'s16be',pcm_s24le:'s24le',pcm_s24be:'s24be',pcm_s32le:'s32le',pcm_s32be:'s32be',pcm_f32le:'f32le',pcm_f64le:'f64le'};
const VIDEO_OUTPUTS=['rawvideo','yuv4mpegpipe','image2','image2pipe','gif'];
/** Muxers with both a default video and a default audio codec: map_auto_video and map_auto_audio both run. */
const AV_OUTPUTS=['framecrc','framemd5','avi','null'];

/** A read-only virtual file of the concatenated frames (prefix restored) of one stream, behind an optional head. */
export function concatenatedFrames(source:ReadHandle,frames:readonly MatroskaFrame[],prefix:Uint8Array|null,head:Uint8Array=new Uint8Array(0)):ReadHandle{
  const extra=prefix?.length??0,starts:number[]=[];let total=head.length;
  for(const frame of frames){starts.push(total);total+=extra+frame.size;}
  return Object.freeze({size:BigInt(total),async readAt(offset:bigint,length:number,signal?:AbortSignal):Promise<Uint8Array>{
    let position=Number(offset);
    if(length<1||position>=total)return new Uint8Array(0);
    if(position<head.length)return head.slice(position,Math.min(head.length,position+length));
    let low=0,high=starts.length-1;
    while(low<high){const mid=(low+high+1)>>1;if(starts[mid]!<=position)low=mid;else high=mid-1;}
    const frame=frames[low]!,within=position-starts[low]!;
    if(within<extra)return prefix!.slice(within,Math.min(extra,within+length));
    position=frame.offset+within-extra;
    return source.readAt(BigInt(position),Math.min(length,frame.size-(within-extra)),signal);
  }});
}
const outputFormatOf=(command:ParsedCommand)=>{const output=command.outputs[0]!;return output.options.filter(option=>option.name==='-f').at(-1)?.value??null;};
/** The output muxer's registry descriptor (for the metadata rule), when it is a registry format. */
function outputDescriptor(command:ParsedCommand){const format=outputFormatOf(command),output=command.outputs[0]!;return format?containerFormat(format):outputContainerFor(output.url.toLowerCase());}
/** riffenc.c riff_tags and ff_riff_info_conv: the keys ff_riff_write_info writes after ff_metadata_conv. */
const RIFF_TAGS=['IARL','IART','IAS1','IAS2','IAS3','IAS4','IAS5','IAS6','IAS7','IAS8','IAS9','ICMS','ICMT','ICOP','ICRD','ICRP','IDIM','IDPI','IENG','IGNR','IKEY','ILGT','ILNG','IMED','INAM','IPLT','IPRD','IPRT','ITRK','ISBJ','ISFT','ISHP','ISMP','ISRC','ISRF','ITCH'];
const RIFF_CONV:Readonly<Record<string,string>>={artist:'IART',comment:'ICMT',copyright:'ICOP',date:'ICRD',genre:'IGNR',language:'ILNG',title:'INAM',album:'IPRD',track:'IPRT',encoder:'ISFT',timecode:'ISMP',encoded_by:'ITCH'};
/**
 * Global metadata the CLI copies to the output besides "encoder" (which it replaces and mux.c drops under bitexact).
 * For WAV, AIFF and AU only the keys their muxers write count; other tag-writing muxers refuse any.
 */
export function carriesMetadata(input:{readonly file:{readonly metadata:MatroskaInput['file']['metadata']}},label:string):boolean{
  const keys=input.file.metadata.map(([key])=>key).filter(key=>key.toLowerCase()!=='encoder');
  if(label==='WAV')return keys.some(key=>RIFF_TAGS.includes(RIFF_CONV[key.toLowerCase()]??key));
  // aiffenc.c put_meta and au.c au_get_annotations look their keys up with case-insensitive av_dict_get.
  if(label==='AIFF')return keys.some(key=>['title','author','copyright','comment'].includes(key.toLowerCase()));
  if(label==='AU')return keys.some(key=>['title','artist','album','track','genre'].includes(key.toLowerCase()));
  return keys.length>0;
}
function refuseTimeOptions(command:ParsedCommand):void{
  for(const option of [...command.inputs[0]!.options,...command.outputs[0]!.options])
    if(['-ss','-t','-to','-sseof','-itsoffset'].includes(option.name))unsupported(`${option.name} on decoded Matroska input is not implemented (Matroska millisecond timestamps drive the native selection)`);
}
/** The command with the Matroska input replaced by a declared input over the virtual file; maps and -f matroska dropped. */
function rewrite(command:ParsedCommand,inputOptions:readonly Option[],outputFilter:(option:Option)=>boolean=()=>true):ParsedCommand{
  const input=command.inputs[0]!,output=command.outputs[0]!;
  return {global:command.global,inputs:[{url:input.url,options:[...inputOptions,...input.options.filter(option=>option.name!=='-f')]}],outputs:[{url:output.url,options:output.options.filter(option=>option.name!=='-map'&&outputFilter(option))}]};
}
const routedContext=(context:BackendContext,url:string,handle:ReadHandle):BackendContext=>{const filesystem=context.filesystem;return {...context,filesystem:Object.freeze({...filesystem,openRead:(path:string)=>path===url?Promise.resolve(handle):filesystem.openRead(path)})};};

/** Selects the one stream the command decodes: audio for audio muxers, video for video-only muxers, as map_auto_* picks. */
function decodedStream(command:ParsedCommand,input:MatroskaInput):MatroskaStreamPlan{
  const output=command.outputs[0]!,maps=output.options.filter(option=>option.name==='-map').map(option=>option.value??'');
  const format=outputFormatOf(command),descriptor=outputDescriptor(command);
  const noVideo=output.options.some(option=>option.name==='-vn'),noAudio=output.options.some(option=>option.name==='-an');
  const both=format!==null?AV_OUTPUTS.includes(format):/\.avi$/i.test(output.url);
  const videoMuxer=!both&&(format!==null?VIDEO_OUTPUTS.includes(format):/\.(yuv|y4m|rgb|png|bmp|gif)$/i.test(output.url));
  const audioMuxer=descriptor!==undefined&&!both;
  const selected=selectMatroskaStreams(input.streams,maps,input.file,{video:!noVideo&&(both||videoMuxer||!audioMuxer),audio:!noAudio&&(both||!videoMuxer)}).filter(stream=>stream.kind==='video'?!noVideo:!noAudio);
  if(!selected.length)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
  if(selected.length!==1)unsupported('Decoding more than one Matroska stream is not implemented; select one with -map, -an or -vn');
  return selected[0]!;
}

/** A/V sync and stream-selection-free decoding of one Matroska stream. */
export async function executeMatroskaDecode(command:ParsedCommand,context:BackendContext,input:MatroskaInput,options:MatroskaDecodeOptions):Promise<readonly string[]>{
  const stream=decodedStream(command,input);
  const frames=input.file.frames.filter(frame=>frame.stream===stream.index),url=command.inputs[0]!.url;
  if(!frames.length)unsupported('The selected Matroska stream has no frames');
  refuseTimeOptions(command);
  const output=command.outputs[0]!;
  for(const option of output.options)if(option.name.startsWith('-frames')||option.name==='-aframes'||option.name==='-vframes'){if(stream.kind==='audio')unsupported('-frames on decoded Matroska audio is not implemented (frames follow the Matroska block sizes)');}
  if(stream.kind==='audio'){
    const descriptor=outputDescriptor(command),format=outputFormatOf(command),label=descriptor?.mux?.label;
    if(format==='framecrc'||format==='framemd5'||format==='framehash'||format==='streamhash')unsupported(`Decoded Matroska audio to ${format} is not implemented (its packets follow the Matroska block sizes)`);
    // pcm_*dec.c emits one frame per Matroska block; matroskaenc.c writes a SimpleBlock per packet, avienc.c a chunk
    // (and idx1 entry) per packet, and flacenc.c takes its block size from the first frame. The rewritten raw PCM
    // input frames the audio the raw demuxer's way, so these outputs would not match.
    if(label==='Matroska'||label==='AVI'||label==='FLAC')unsupported(`Decoded Matroska audio to ${label} output is not implemented (its packets follow the Matroska block sizes)`);
    if(descriptor?.mux&&!descriptor.mux.dropsMetadata&&carriesMetadata(input,descriptor.mux.label))unsupported(`Input metadata for the ${descriptor.mux.label} muxer is not implemented`);
    for(const option of output.options)if(['-af','-filter','-filter:a','-filter:a:0','-filter:0'].includes(option.name))unsupported('Audio filters on decoded Matroska input are not implemented (frame timestamps come from Matroska milliseconds)');
    // aiffenc.c's CHAN chunk for more than two channels is not reproduced by the PCM path's AIFF muxer.
    if(label==='AIFF'&&stream.channels>2)unsupported('AIFF output of Matroska audio with more than two channels is not implemented');
    // wavenc.c writes a fact chunk for every codec but WAVE_FORMAT_PCM; its sample count comes from the packet timestamps.
    const codec=output.options.filter(option=>/^-(c|codec)(?::a(?::0)?|:0)?$/.test(option.name)||option.name==='-acodec').at(-1)?.value??descriptor?.mux?.defaultCodec??'pcm_s16le';
    if((label==='WAV'||label==='W64')&&!['pcm_u8','pcm_s16le','pcm_s24le','pcm_s32le'].includes(codec)){
      if(stream.codec==='flac')unsupported(`${label} output with a fact chunk (${codec}) from Matroska FLAC is not implemented`);
      const {packets}=await matroskaDemuxedPackets(input,context),own=packets.filter(packet=>packet.stream===stream.index);let samples=0n;
      const first=own[0]?.pts??null;
      for(const packet of own){
        if(packet.pts===null||first===null||packet.pts-first!==rescaleQRounding(samples,{num:1n,den:BigInt(stream.sampleRate)},stream.timeBase,AV_ROUND_NEAR_INF))unsupported(`${label} output with a fact chunk (${codec}) needs Matroska audio timestamps that follow the sample count`);
        samples+=BigInt(Math.floor((packet.frame.size+(stream.track.stripPrefix?.length??0))/(stream.pcmFrameBytes||1)));
      }
    }
    if(stream.codec==='flac'){
      if(!options.flac)unsupported('FLAC codec module is not configured; provide a trusted precompiled module');
      // fLaC, STREAMINFO, then (for a layout matroska_parse_flac took from WAVEFORMATEXTENSIBLE_CHANNEL_MASK) a Vorbis
      // comment holding only that mask, which the FLAC demuxer consumes the same way; the last block is flagged.
      const mask=flacChannelMask(stream.track.codecPrivate.subarray(42)),comment=mask!==null&&mask===stream.layoutMask?new TextEncoder().encode(`WAVEFORMATEXTENSIBLE_CHANNEL_MASK=0x${mask.toString(16)}`):null;
      const vorbis=comment?new Uint8Array(12+comment.length):null;
      if(vorbis&&comment){const view=new DataView(vorbis.buffer);view.setUint32(0,0,true);view.setUint32(4,1,true);view.setUint32(8,comment.length,true);vorbis.set(comment,12);}
      const head=new Uint8Array(42+(vorbis?4+vorbis.length:0));head.set([0x66,0x4c,0x61,0x43,vorbis?0:0x80,0,0,34]);head.set(stream.extradata!,8);
      if(vorbis){head.set([0x84,vorbis.length>>16,(vorbis.length>>8)&255,vorbis.length&255],42);head.set(vorbis,46);}
      const handle=concatenatedFrames(input.source,frames,stream.track.stripPrefix,head);
      return executeFlacDecode(rewrite(command,[]),routedContext(context,url,handle),options.flac!,handle);
    }
    const raw=RAW_PCM[stream.codec];
    if(!raw)unsupported(`Decoding Matroska ${stream.codec} is not implemented`);
    const handle=concatenatedFrames(input.source,frames,stream.track.stripPrefix);
    if(handle.size%BigInt(stream.pcmFrameBytes))unsupported('Matroska PCM with partial sample frames is not implemented');
    return options.reenter(rewrite(command,[{name:'-f',value:raw!},{name:'-ar',value:String(stream.sampleRate)},{name:'-ac',value:String(stream.channels)}]),routedContext(context,url,handle));
  }
  // Video: the frame clock must be the constant avg_frame_rate the declared input gets.
  const {packets,startUs}=await matroskaDemuxedPackets(input,context);
  const rate=stream.avgFrameRate;
  if(!rate)return unsupported('Decoding Matroska video without DefaultDuration is not implemented');
  const offset=startUs===null?0n:rescaleQRounding(-startUs,{num:1n,den:1000000n},stream.timeBase,AV_ROUND_NEAR_INF);
  const own=packets.filter(packet=>packet.stream===stream.index),ticks={num:rate.den,den:rate.num};
  if(stream.codec==='rawvideo'){
    own.forEach((packet,index)=>{
      if(packet.pts===null)unsupported('Matroska rawvideo frames without timestamps are not implemented');
      const position=rescaleQRounding(packet.pts!+offset,stream.timeBase,ticks,AV_ROUND_NEAR_INF);
      if(position!==BigInt(index))unsupported('Decoding Matroska rawvideo whose timestamps are not the constant DefaultDuration clock is not implemented');
    });
    if(stream.track.video?.colour)for(const option of [...output.options,...command.global])if(['-vf','-filter:v','-filter','-pix_fmt','-s','-filter_complex','-lavfi'].includes(option.name)||option.name.startsWith('-filter:v'))unsupported('Converting or filtering Matroska rawvideo with a Colour element (color range and matrix) is not implemented');
    const frameBytes=pixelLayout(stream.pixelFormat!,stream.width,stream.height).bytes;
    if(frames.some(frame=>frame.size+(stream.track.stripPrefix?.length??0)!==frameBytes))unsupported('Matroska rawvideo frames of another size than the tight picture are not implemented');
    // The declared rawvideo input has no sample aspect ratio; rawdec.c frames carry the stream's. Without filters or
    // resizing the encoder sample aspect ratio equals it, which -aspect reproduces (av_parse_ratio bounds it by 255).
    let rewritten=rewrite(command,[]);
    if(stream.sampleAspectRatio.num!==0n){
      const out=rewritten.outputs[0]!;
      if(out.options.some(option=>['-vf','-s','-aspect','-filter'].includes(option.name.split(':')[0]!))||command.global.some(option=>['-filter_complex','-lavfi'].includes(option.name)))unsupported('Filtering, resizing or -aspect on decoded Matroska rawvideo with a sample aspect ratio is not implemented');
      const dar=reduceBoundedRational(stream.sampleAspectRatio.num*BigInt(stream.width),stream.sampleAspectRatio.den*BigInt(stream.height));
      if(dar.num>255n||dar.den>255n)unsupported('Decoding Matroska rawvideo whose display aspect ratio needs terms above 255 is not implemented');
      rewritten={...rewritten,outputs:[{url:out.url,options:[...out.options,{name:'-aspect',value:`${dar.num}:${dar.den}`}]}]};
    }
    const handle=concatenatedFrames(input.source,frames,stream.track.stripPrefix);
    const inputOptions:Option[]=[{name:'-f',value:'rawvideo'},{name:'-pixel_format',value:stream.pixelFormat!},{name:'-video_size',value:`${stream.width}x${stream.height}`},{name:'-framerate',value:`${rate.num}/${rate.den}`}];
    const input0=rewritten.inputs[0]!;
    return executeRawVideo({...rewritten,inputs:[{url:input0.url,options:[...inputOptions,...input0.options]}]},routedContext(context,url,handle),options.pixelArithmetic,options.numericProfile);
  }
  if(!options.h264)unsupported('H264 codec module is not configured');
  return executeMatroskaH264Decode(command,context,input,stream,own,offset,options.h264!);
}
