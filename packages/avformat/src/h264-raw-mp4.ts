// SPDX-License-Identifier: LGPL-2.1-or-later
// H.264 stream copy from ISO BMFF/QuickTime inputs into the raw h264 muxer (pinned FFmpeg 9.0.2 libavformat/rawenc.c with
// the auto-inserted libavcodec/bsf/h264_mp4toannexb.c). The stream extradata is the avcC record mov.c exports; packets
// follow libavformat/demux.c parse_packet (mov.c sets AVSTREAM_PARSE_HEADERS for H.264: zero-size samples are dropped and
// AV_PKT_FLAG_KEY is the h264 parser's key_frame, not the stss sync flag) and fftools/ffmpeg_mux.c of_streamcopy (leading
// non-key packets dropped). See ../NOTICE-H264-RAW-MUXER.
import {ExecutionError} from '@edge-ffmpeg/core';
import {H264ParserKeyFrames,H264ParserRefusal} from '@edge-ffmpeg/avcodec';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import type {Mp4Input} from '@edge-ffmpeg/containers';
import {openMp4Input} from './open-mp4-input.js';
import {mapped} from './mp4-copy.js';
import {readMp4AvcConfiguration} from './mp4-avc.js';
import {selectMp4Tracks,validMp4Map,matchesMp4Track} from './mp4-selection.js';
import {assertH264RawStreams,limitH264RawPackets,preflightH264RawOutput,writeH264Raw} from './h264-raw-output.js';
import type {H264RawPacket,H264RawPlan} from './h264-raw-output.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const refusal=(error:unknown):unknown=>error instanceof H264ParserRefusal?new ExecutionError('unsupported-command',error.message):error;
/** The avc1/avc3 sample entries mov.c maps to AV_CODEC_ID_H264; other entries keep a non-H.264 codec. */
const H264_TAGS=['avc1','avc3'];

/** Every refusal that needs no I/O, before the input opens. */
export function preflightH264RawMp4(command:ParsedCommand):H264RawPlan{
  const plan=preflightH264RawOutput(command,'MP4');
  for(const option of command.inputs[0]!.options)if(!(option.name==='-f'&&['mp4','mov','m4a'].includes(option.value??''))&&option.name!=='-bitexact'&&!(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported(`Unsupported MP4 input option for the h264 muxer: ${option.name}`);
  for(const map of plan.maps)if(!validMp4Map(map))unsupported('Unsupported MP4 mapping: '+map);
  for(const option of plan.codecs)if(/^s/.test(option.spec))unsupported('Subtitle codec options are not implemented for MP4 input');
  return plan;
}

export async function executeH264RawMp4(command:ParsedCommand,context:BackendContext,accepted?:ReadHandle):Promise<readonly string[]>{
  const plan=preflightH264RawMp4(command),input=command.inputs[0]!;
  const maxIndexBytes=Math.floor(context.budget.maxResidentBytes/8),maxSamples=Math.min(1048576,Math.floor(maxIndexBytes/128));
  if(maxSamples<1||maxIndexBytes<1024)throw new ExecutionError('resource-budget','MP4 indexing budget is too small');
  context.signal.throwIfAborted();
  const handle=accepted??await context.filesystem.openRead(input.url);
  const source:Mp4Input=await openMp4Input(handle,{maxReadBytes:context.budget.maxBufferBytes,maxMoovBytes:maxIndexBytes,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxSamples,maxTracks:64,maxBoxes:Math.max(64,maxSamples*8),maxDepth:32,signal:context.signal});
  // map_auto_audio only runs when the muxer has a default audio codec; the h264 muxer has none, so audio needs -map.
  const selected=selectMp4Tracks(source.info.tracks,plan.maps,maxSamples,plan.video,plan.maps.length?plan.audio:false);
  const selectedInfo=selected.map((track,index)=>({...track,index}));
  assertH264RawStreams(selectedInfo.map(track=>{
    let codec:string|null=null;for(const option of plan.codecs)if(matchesMp4Track(track,option.spec,selectedInfo))codec=option.value;
    return {kind:track.type,codec:track.type==='video'&&H264_TAGS.includes(track.codecTag)?'h264':track.codecTag,codecOption:codec};
  }));
  const track=selected[0]!;
  const extradata=readMp4AvcConfiguration(track,context.budget.maxBufferBytes,64,context.signal);
  const view=mapped(source,[track],maxSamples);
  // The first keyframe is found before the output opens, so a parser shape this port refuses creates no output. Only the
  // packets up to it go through the parser: after it, of_streamcopy passes every packet whatever its flag.
  let start=-1;
  try{
    const parser=new H264ParserKeyFrames(extradata);let ordinal=0;
    for await(const packet of view.interleavedPackets()){
      context.signal.throwIfAborted();
      if(!packet.data.length)continue;
      if(parser.keyFrame(packet.data)){start=ordinal;break;}
      ordinal++;
    }
  }catch(error){throw refusal(error);}
  async function* packets():AsyncIterable<H264RawPacket>{
    // No keyframe: every packet is dropped and the raw muxer writes an empty file.
    if(start<0)return;
    let ordinal=0;
    for await(const packet of view.interleavedPackets()){
      if(!packet.data.length||ordinal++<start)continue;
      yield {data:packet.data};
    }
  }
  return writeH264Raw(context,plan,extradata,limitH264RawPackets(packets(),plan.frames));
}
