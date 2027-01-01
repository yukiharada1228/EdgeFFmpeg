// SPDX-License-Identifier: LGPL-2.1-or-later
// -c copy of Matroska/WebM input into the webm muxer for the pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8)
// CLI: stream selection (fftools/ffmpeg_mux_init.c map_auto_video/map_auto_audio and -map), metadata and disposition
// copies (copy_meta, set_dispositions for one stream per type), libavformat/mux.c's encoder tag removal under bitexact,
// the streamcopy clock of matroska-input-timing.ts, the vp9_superframe passthrough, AV_PKT_DATA_SKIP_SAMPLES from
// matroskadec.c DiscardPadding, and libavformat/matroskaenc.c in MODE_WEBM. See ../NOTICE-WEBM and
// ../NOTICE-MATROSKA-INPUT.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {AV_ROUND_NEAR_INF,rescaleQRounding} from '@edge-ffmpeg/avutil';
import {createMatroskaClock,muxMatroska} from '@edge-ffmpeg/containers';
import type {MatroskaPacket,MatroskaTrack} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {matroskaDemuxedPackets,openMatroskaInput,readMatroskaFrame,refuseInterleaveGaps,selectMatroskaStreams} from './matroska-input.js';
import type {MatroskaStreamPlan} from './matroska-input.js';
import {MatroskaTimingRefusal,interleaveByDts,matroskaCopyClock} from './matroska-input-timing.js';
import type {MatroskaCopyPacket} from './matroska-input-timing.js';
import {matroskaOutputBytes,requireMatroskaBitexact} from './matroska-output.js';
import {MATROSKA_MUXER_OPTIONS,failWebmCodecs,isOutputCodecOption,matroskaTrackLanguage,outputStreamCodec,parseWebmMuxerOptions} from './webm-output.js';
import {assertVp9SuperframePassthrough,vp9DecoderColour} from './matroska-webm-stream.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const CODEC_IDS:Readonly<Record<string,string>>={vp8:'V_VP8',vp9:'V_VP9',opus:'A_OPUS'};

/** Routes -c copy of a Matroska/WebM input to a webm output; Native's header failure for codecs outside WebM. */
export async function executeMatroskaWebm(command:ParsedCommand,context:BackendContext,accepted?:ReadHandle):Promise<readonly string[]>{
  if(command.inputs.length!==1||command.outputs.length!==1)unsupported('WebM output of Matroska input requires one input and one output');
  const input=command.inputs[0]!,output=command.outputs[0]!;
  let overwrite=false,noOverwrite=false,bitexact=false,video=true,audio=true;const maps:string[]=[],codecs:string[]=[],muxerOptions:{name:string;value:string|null}[]=[];
  for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-bitexact')bitexact=true;else if(option.name!=='-hide_banner')unsupported(`Unsupported global option for Matroska to WebM stream copy: ${option.name}`);}
  for(const option of input.options)if(option.name!=='-f')unsupported(`Unsupported Matroska input option for WebM stream copy: ${option.name}`);
  for(const option of output.options){
    if(isOutputCodecOption(option.name))codecs.push(option.value??'');
    else if(option.name==='-f'){if(option.value!=='webm')unsupported('WebM output requires -f webm');}
    else if(option.name==='-map')maps.push(option.value??'');
    else if(option.name==='-vn')video=false;else if(option.name==='-an')audio=false;
    else if(option.name==='-sn'||option.name==='-dn')continue;
    else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
    else if(MATROSKA_MUXER_OPTIONS.includes(option.name))muxerOptions.push(option);
    else unsupported(`Unsupported output option for Matroska to WebM stream copy: ${option.name}`);
  }
  if(!codecs.length)unsupported('WebM output of Matroska input without -c copy re-encodes with the default vp8/vorbis encoders, which are not implemented');
  if(!output.url.startsWith('/')||output.url==='/'||!input.url.startsWith('/')||output.url.replace(/\/{2,}/g,'/')===input.url.replace(/\/{2,}/g,'/'))unsupported('Matroska to WebM stream copy requires distinct absolute virtual file paths');
  context.signal.throwIfAborted();
  const opened=accepted??await context.filesystem.openRead(input.url),source:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)});
  const parsed=await openMatroskaInput(source,context,{webmCopy:true});
  const selected=selectMatroskaStreams(parsed.streams,maps,parsed.file,{video,audio}).filter(stream=>stream.kind==='video'?video:audio);
  if(!selected.length)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
  if(new Set(selected.map(stream=>stream.index)).size!==selected.length)unsupported('Mapping a Matroska stream twice is not implemented');
  // Each output stream takes the last matching codec option (opt_match_per_stream); one none matches goes to the webm
  // muxer's default vp8/vorbis encoder, so -c:v copy alone does not copy the audio stream.
  selected.forEach((stream,index)=>{
    const codec=outputStreamCodec(output.options,stream.kind,selected.slice(0,index).filter(other=>other.kind===stream.kind).length,index);
    if(codec===null)unsupported(`WebM output stream #${index} (${stream.kind}) has no -c copy option: Native re-encodes it with the default ${stream.kind==='video'?'vp8':'vorbis'} encoder, which is not implemented`);
    if(codec!=='copy')unsupported('WebM output of Matroska input is implemented for stream copy (-c copy) only');
  });
  // mkv_write_track fails on the first stream outside ff_webm_codec_tags, after the output is opened and the options set.
  if(selected.some(stream=>!Object.hasOwn(CODEC_IDS,stream.codec))){
    await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
    parseWebmMuxerOptions(muxerOptions,context);
    return failWebmCodecs(context);
  }
  requireMatroskaBitexact(bitexact,true);
  for(const kind of ['video','audio'] as const)if(selected.filter(stream=>stream.kind===kind).length>1)unsupported(`Several ${kind} streams in one WebM output are not implemented (set_dispositions picks the default stream)`);
  for(const stream of selected)if(stream.track.flagForced)unsupported('Forced Matroska tracks (FlagForced) are not implemented for WebM output');
  const {packets,startUs}=await matroskaDemuxedPackets(parsed,context);
  const order=selected.map(stream=>stream.index);
  let copied:MatroskaCopyPacket[];
  try{copied=matroskaCopyClock(packets,parsed.streams,new Set(order),{startUs,videoDelay:parsed.streams.map(stream=>stream.videoDelay)});}
  catch(error){if(error instanceof MatroskaTimingRefusal)unsupported(error.message);throw error;}
  const outputIndex=new Map(order.map((index,position)=>[index,position])),plans=order.map(index=>parsed.streams[index]!);
  const renumbered=copied.map(packet=>({...packet,stream:outputIndex.get(packet.stream)!}));
  const interleaved=plans.length>1?interleaveByDts(renumbered,plans):renumbered;
  if(plans.length>1)refuseInterleaveGaps(interleaved,plans);
  const read=(plan:MatroskaStreamPlan,frame:MatroskaCopyPacket['frame'])=>readMatroskaFrame(source,frame,plan.track.stripPrefix,context.budget.maxBufferBytes,context.signal);
  const tracks:MatroskaTrack[]=[];
  for(const plan of plans){
    const track=plan.track,tags=track.metadata.map(([key,value])=>[key,value] as const);
    if(tags.some(([key,value])=>/[^\x20-\x7e]/.test(key+value)))unsupported('Non-ASCII Matroska track tags for WebM output are not implemented');
    const base={codecId:CODEC_IDS[plan.codec]!,codecPrivate:plan.extradata??new Uint8Array(0),language:matroskaTrackLanguage(tags),isDefault:track.flagDefault,tags};
    if(plan.kind==='audio'){
      const padding=plan.skipSamples??0,first=packets.find(packet=>packet.stream===plan.index);
      // demux.c replaces the first packet's skip samples side data (start skip), dropping a DiscardPadding end trim.
      if(padding&&first?.frame.discardPadding)unsupported('A first Opus packet with both CodecDelay skip samples and DiscardPadding is not implemented');
      tracks.push({type:'audio',...base,defaultDuration:null,audio:{channels:plan.channels,sampleRate:48000,bitDepth:32},...(padding?{initialPadding:padding}:{})});
      continue;
    }
    let colour={};
    if(plan.codec==='vp9'){
      // find_stream_info decodes the stream's first packet: the VP9 decoder sets colorspace and color_range.
      const first=packets.find(packet=>packet.stream===plan.index);
      if(first)colour=vp9DecoderColour(await read(plan,first.frame));
    }
    const interlaced=track.video!.interlaced;
    tracks.push({type:'video',...base,defaultDuration:{num:plan.avgFrameRate!.den,den:plan.avgFrameRate!.num},
      video:{width:plan.width,height:plan.height,fieldOrder:plan.codec==='vp8'||interlaced===2n?'progressive':'unknown',colour,...(plan.sampleAspectRatio.num>0n?{sampleAspectRatio:plan.sampleAspectRatio}:{})}});
  }
  // copy_meta: the input's global metadata; libavformat/mux.c removes encoder (and encoder-*) under bitexact.
  const globalTags=parsed.file.metadata.filter(([key])=>{const lower=key.toLowerCase();return lower!=='encoder'&&!lower.startsWith('encoder-');}).map(([key,value])=>[key,value] as const);
  if(globalTags.some(([key,value])=>/[^\x20-\x7e]/.test(key+value)))unsupported('Non-ASCII Matroska global tags for WebM output are not implemented');
  await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
  const settings=parseWebmMuxerOptions(muxerOptions,context);
  const clock=createMatroskaClock(plans.length);
  async function* muxed():AsyncGenerator<MatroskaPacket>{
    for(const packet of interleaved){
      const plan=plans[packet.stream]!,data=await read(plan,packet.frame);
      if(plan.codec==='vp9')assertVp9SuperframePassthrough(data);
      const out=clock.packet(packet.stream,{pts:packet.pts,dts:packet.dts,duration:packet.duration,timeBase:plan.timeBase,keyframe:(packet.flags&1)!==0,data},plan.kind,true);
      // AV_PKT_DATA_SKIP_SAMPLES end trim: av_rescale_q(DiscardPadding, 1/1000000000, 1/sample_rate) when positive.
      const discard=packet.frame.discardPadding?rescaleQRounding(packet.frame.discardPadding,{num:1n,den:1000000000n},{num:1n,den:48000n},AV_ROUND_NEAR_INF):0n;
      if(discard>0xffffffffn)unsupported('Matroska DiscardPadding beyond 32 bits of samples is not implemented');
      yield discard>0n?{...out,discardPadding:Number(discard)}:out;
    }
  }
  const group=await openOutputGroup(context.filesystem,[output.url],overwrite,context.signal);
  try{
    await muxMatroska(group.writers[0]!,tracks,muxed(),{globalTags,webm:true,clusterSizeLimit:settings.clusterSizeLimit,clusterTimeLimit:settings.clusterTimeLimit,maxOutputBytes:matroskaOutputBytes(context.budget.maxResidentBytes),maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});
    await group.commit();return [output.url];
  }catch(error){
    if(error instanceof OutputGroupError)throw error;
    try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('WebM output cleanup failed',group.effects(),error,[cleanup]);}
    throw error;
  }
}
