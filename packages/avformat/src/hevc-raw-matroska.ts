// SPDX-License-Identifier: LGPL-2.1-or-later
// HEVC stream copy from Matroska into the raw hevc muxer (pinned FFmpeg 9.0.2 libavformat/matroskadec.c with
// libavformat/rawenc.c and the auto-inserted libavcodec/bsf/hevc_mp4toannexb.c). matroskadec.c sets no parser for
// V_MPEGH/ISO/HEVC, so every block is a packet whose AV_PKT_FLAG_KEY is the block's keyframe flag; the CodecPrivate hvcC is
// the extradata; fftools/ffmpeg_mux.c of_streamcopy drops the packets before the first key packet. See
// ../NOTICE-HEVC-RAW-MUXER.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {openMatroskaFile,MatroskaDemuxError} from '@edge-ffmpeg/containers';
import type {MatroskaFile} from '@edge-ffmpeg/containers';
import {readMatroskaFrame} from './matroska-input.js';
import {assertHevcRawStreams,hevcRawCodecOption,limitHevcRawPackets,preflightHevcRawOutput,writeHevcRaw} from './hevc-raw-output.js';
import type {HevcRawPacket,HevcRawStream} from './hevc-raw-output.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const HEVC_CODEC_ID='V_MPEGH/ISO/HEVC';

/** One Matroska input (-f matroska or a probed EBML file) copied into the raw hevc muxer. */
export async function executeMatroskaHevcRaw(command:ParsedCommand,context:BackendContext,accepted?:ReadHandle):Promise<readonly string[]>{
  const plan=preflightHevcRawOutput(command,'Matroska'),input=command.inputs[0]!;
  for(const option of input.options)if(!(option.name==='-f'&&(option.value==='matroska'||option.value==='webm')))unsupported(`Unsupported Matroska input option for the hevc muxer: ${option.name}`);
  for(const map of plan.maps)if(!/^0(?::(?:\d+|v(?::0)?))?\??$/.test(map))unsupported(`Unsupported Matroska stream mapping for the hevc muxer: ${map}`);
  context.signal.throwIfAborted();
  const opened=accepted??await context.filesystem.openRead(input.url),source:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)});
  let file:MatroskaFile;
  try{file=await openMatroskaFile(source,{maxReadBytes:context.budget.maxBufferBytes,signal:context.signal,maxHeaderBytes:Math.min(16777216,Math.max(65536,Math.floor(context.budget.maxResidentBytes/8))),maxFrames:Math.max(1,Math.floor(context.budget.maxResidentBytes/128))});}
  catch(error){if(error instanceof MatroskaDemuxError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}
  if(file.unknownTrackBlocks)unsupported('Matroska blocks for unknown track numbers (demuxer resynchronisation) are not implemented');
  const videos=file.tracks.filter(track=>track.type==='video');
  if(videos.length!==1)unsupported('Matroska input for the hevc muxer must carry exactly one video track');
  const track=videos[0]!;
  // Without -map only the video stream is selected (the hevc muxer has no default audio codec); an explicit map of another
  // stream reaches init_muxer's checks.
  let selected=[track];
  if(!plan.video)selected=[];
  for(const map of plan.maps){const index=/^0:(\d+)\??$/.exec(map);if(index&&Number(index[1])!==track.index){const other=file.tracks.find(entry=>entry.index===Number(index[1]));if(other)selected=[...selected,other];}}
  const ordinals=new Map<string,number>();
  assertHevcRawStreams(selected.map((entry,position):HevcRawStream=>{
    const kind=entry.type==='video'||entry.type==='audio'||entry.type==='subtitle'?entry.type:'data',ordinal=ordinals.get(kind)??0;ordinals.set(kind,ordinal+1);
    return {kind,codec:entry.type==='video'&&entry.codecId.startsWith(HEVC_CODEC_ID)?'hevc':entry.codecId,codecOption:hevcRawCodecOption(plan,kind,ordinal,position)};
  }));
  if(track.unsupportedEncoding)unsupported(`Matroska tracks with ${track.unsupportedEncoding} are not implemented`);
  if(!track.codecPrivate.length)unsupported('Matroska HEVC tracks without an hvcC CodecPrivate are not implemented');
  const frames=file.frames.filter(frame=>frame.stream===track.index);
  const start=frames.findIndex(frame=>frame.key);
  if(frames.some(frame=>!frame.size&&!track.stripPrefix?.length))unsupported('Empty Matroska HEVC blocks are not supported');
  async function* packets():AsyncIterable<HevcRawPacket>{
    if(start<0)return;
    for(const frame of frames.slice(start))yield {data:await readMatroskaFrame(source,frame,track.stripPrefix,context.budget.maxBufferBytes,context.signal)};
  }
  return writeHevcRaw(context,plan,track.codecPrivate,limitHevcRawPackets(packets(),plan.frames));
}
