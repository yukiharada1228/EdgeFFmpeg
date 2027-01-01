// SPDX-License-Identifier: LGPL-2.1-or-later
// HEVC stream copy from ISO BMFF/QuickTime inputs into the raw hevc muxer (pinned FFmpeg 9.0.2 libavformat/rawenc.c with the
// auto-inserted libavcodec/bsf/hevc_mp4toannexb.c). The stream extradata is the hvcC record mov.c exports (mov_read_glbl);
// mov.c sets no parser for HEVC, so AV_PKT_FLAG_KEY is the stss sync flag (every sample without stss) and every sample is a
// packet, and fftools/ffmpeg_mux.c of_streamcopy drops the packets before the first key packet. See
// ../NOTICE-HEVC-RAW-MUXER.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import type {Mp4Input,Mp4TrackInfo} from '@edge-ffmpeg/containers';
import {openMp4Input} from './open-mp4-input.js';
import {mapped} from './mp4-copy.js';
import {selectMp4Tracks,validMp4Map,matchesMp4Track} from './mp4-selection.js';
import {assertHevcRawStreams,limitHevcRawPackets,preflightHevcRawOutput,writeHevcRaw} from './hevc-raw-output.js';
import type {HevcRawPacket,HevcRawPlan} from './hevc-raw-output.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const invalid=(message:string):never=>{throw new ExecutionError('invalid-arguments',message);};
/** The sample entries mov.c maps to AV_CODEC_ID_HEVC that this route reads (Dolby Vision entries are not). */
const HEVC_TAGS=['hvc1','hev1'];
/** The mov demuxer's names (mov, mp4, m4a, 3gp, 3g2, mj2). */
export const MOV_DEMUXER_NAMES:readonly string[]=['mov','mp4','m4a','3gp','3g2','mj2'];

/** Every refusal that needs no I/O, before the input opens. */
export function preflightHevcRawMp4(command:ParsedCommand):HevcRawPlan{
  const plan=preflightHevcRawOutput(command,'MP4');
  for(const option of command.inputs[0]!.options)if(!(option.name==='-f'&&MOV_DEMUXER_NAMES.includes(option.value??''))&&option.name!=='-bitexact'&&!(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported(`Unsupported MP4 input option for the hevc muxer: ${option.name}`);
  for(const map of plan.maps)if(!validMp4Map(map))unsupported('Unsupported MP4 mapping: '+map);
  for(const option of plan.codecs)if(/^s/.test(option.spec))unsupported('Subtitle codec options are not implemented for MP4 input');
  return plan;
}

/** mov_read_glbl for the hvcC child of an hvc1/hev1 visual sample entry: the record as extradata. */
export function readMp4HevcConfiguration(track:Mp4TrackInfo,maxBytes:number,maxBoxes:number):Uint8Array{
  const entry=track.sampleEntry;
  if(!(entry instanceof Uint8Array)||entry.length<86)invalid('Truncated MP4 HEVC visual entry');
  const view=new DataView(entry.buffer,entry.byteOffset,entry.byteLength);
  let at=86,count=0,configuration:Uint8Array|null=null;
  while(at<entry.length){
    if(++count>maxBoxes)throw new ExecutionError('resource-budget','MP4 HEVC child box budget exceeded');
    if(entry.length-at<8)invalid('Truncated MP4 HEVC child box');
    let size=view.getUint32(at);
    if(size===0)size=entry.length-at;
    if(size<8||size>entry.length-at)invalid('Invalid MP4 HEVC child box size');
    const type=String.fromCharCode(entry[at+4]!,entry[at+5]!,entry[at+6]!,entry[at+7]!);
    if(type==='hvcC'){
      if(configuration)unsupported('Duplicate MP4 hvcC boxes are not supported');
      if(size-8>maxBytes)throw new ExecutionError('resource-budget','MP4 hvcC exceeds the byte budget');
      configuration=entry.slice(at+8,at+size);
    }else if(type==='lhvC'||type==='dvcC'||type==='dvvC'||type==='dvwC')unsupported(`MP4 HEVC sample entries with ${type} (multi-layer or Dolby Vision) are not supported`);
    at+=size;
  }
  if(!configuration)unsupported('MP4 HEVC sample entries without hvcC are not supported');
  return configuration!;
}

export async function executeHevcRawMp4(command:ParsedCommand,context:BackendContext,accepted?:ReadHandle):Promise<readonly string[]>{
  const plan=preflightHevcRawMp4(command),input=command.inputs[0]!;
  const maxIndexBytes=Math.floor(context.budget.maxResidentBytes/8),maxSamples=Math.min(1048576,Math.floor(maxIndexBytes/128));
  if(maxSamples<1||maxIndexBytes<1024)throw new ExecutionError('resource-budget','MP4 indexing budget is too small');
  context.signal.throwIfAborted();
  const handle=accepted??await context.filesystem.openRead(input.url);
  const source:Mp4Input=await openMp4Input(handle,{maxReadBytes:context.budget.maxBufferBytes,maxMoovBytes:maxIndexBytes,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxSamples,maxTracks:64,maxBoxes:Math.max(64,maxSamples*8),maxDepth:32,signal:context.signal});
  // map_auto_audio only runs when the muxer has a default audio codec; the hevc muxer has none, so audio needs -map.
  const selected=selectMp4Tracks(source.info.tracks,plan.maps,maxSamples,plan.video,plan.maps.length?plan.audio:false);
  const selectedInfo=selected.map((track,index)=>({...track,index}));
  assertHevcRawStreams(selectedInfo.map(track=>{
    let codec:string|null=null;for(const option of plan.codecs)if(matchesMp4Track(track,option.spec,selectedInfo))codec=option.value;
    return {kind:track.type,codec:track.type==='video'&&HEVC_TAGS.includes(track.codecTag)?'hevc':track.codecTag,codecOption:codec};
  }));
  const track=selected[0]!;
  // mov.c: an HEVC 'sync' sample group turns CRA samples into keyframes, and an empty stss makes the track parsed
  // (AVSTREAM_PARSE_HEADERS); neither is modelled.
  if(track.sampleGroupTypes?.includes('sync'))unsupported('MP4 HEVC tracks with a sync sample group (open-GOP CRA keyframes) are not supported');
  const extradata=readMp4HevcConfiguration(track,context.budget.maxBufferBytes,64);
  const view=mapped(source,[track],maxSamples);
  let start=-1,ordinal=0;
  for(const header of view.interleavedPacketHeaders()){
    if(!header.size)unsupported('Zero-size MP4 HEVC samples are not supported');
    if(start<0&&header.flags&1)start=ordinal;
    ordinal++;
  }
  if(ordinal>0&&start<0)unsupported('MP4 HEVC tracks with an empty sync sample table (parsed keyframes) are not supported');
  async function* packets():AsyncIterable<HevcRawPacket>{
    let index=0;
    for await(const packet of view.interleavedPackets()){if(index++<start)continue;yield {data:packet.data};}
  }
  return writeHevcRaw(context,plan,extradata,limitHevcRawPackets(packets(),plan.frames));
}
