// SPDX-License-Identifier: LGPL-2.1-or-later
// H.264 decoding of a Matroska V_MPEG4/ISO/AVC track with the configured codec module, following the MP4 route
// (mp4-h264.ts): packets carry the demuxer PTS/DTS after ts_offset, the decoder starts with par->video_delay (the
// find_stream_info has_b_frames) and output is rawvideo or framecrc with passthrough frame timing.
// See ../NOTICE-MATROSKA-INPUT.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {videoStoragePixelFormat} from '@edge-ffmpeg/avutil';
import {createAvcDecoder,validateH264DecoderOptions,H264ResourceError} from '@edge-ffmpeg/avcodec';
import type {H264DecodedFrame} from '@edge-ffmpeg/avcodec';
import type {Mp4PacketHeader} from '@edge-ffmpeg/containers';
import type {MatroskaInput,MatroskaStreamPlan} from './matroska-input.js';
import {readMatroskaFrame} from './matroska-input.js';
import type {MatroskaDemuxedPacket} from './matroska-input-timing.js';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {createH264FrameCrcWriter,probeH264OutputClock} from './h264-framecrc.js';
import type {H264BackendConfiguration} from './mp4-h264.js';

export type H264Backend=H264BackendConfiguration;
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};

export async function executeMatroskaH264Decode(command:ParsedCommand,context:BackendContext,input:MatroskaInput,stream:MatroskaStreamPlan,packets:readonly MatroskaDemuxedPacket[],offset:bigint,configuration:H264Backend):Promise<readonly string[]>{
  try{return await decode(command,context,input,stream,packets,offset,configuration);}
  catch(error){if(error instanceof H264ResourceError){const normalized=new ExecutionError('resource-budget',error.message);normalized.cause=error;throw normalized;}throw error;}
}
async function decode(command:ParsedCommand,context:BackendContext,input:MatroskaInput,stream:MatroskaStreamPlan,packets:readonly MatroskaDemuxedPacket[],offset:bigint,configuration:H264Backend):Promise<readonly string[]>{
  if(!(configuration.module instanceof WebAssembly.Module))unsupported('H264 requires a trusted precompiled codec module');
  const output=command.outputs[0]!;let overwrite=false,noOverwrite=false,passthrough=false,bitexact=false,format:string|null=null,limit:bigint|null=null;
  for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-vsync'&&option.value==='0')passthrough=true;else if(!['-hide_banner','-bitexact'].includes(option.name)&&!(option.name==='-cpuflags'&&option.value==='0'))unsupported('Unsupported global option for Matroska H.264 decoding: '+option.name);}
  for(const option of command.inputs[0]!.options)if(option.name!=='-f'&&!(/^-(c|codec)(?::v(?::0)?)?$/.test(option.name)&&option.value==='h264'))unsupported('Unsupported Matroska H.264 input option: '+option.name);
  for(const option of output.options){
    if(option.name==='-f')format=option.value;
    else if(/^-(c|codec)(?::v(?::\d+)?)?$/.test(option.name)||option.name==='-vcodec'){if(option.value!=='rawvideo')unsupported('Unsupported Matroska H.264 output codec: '+option.value);}
    else if(['-fps_mode','-fps_mode:v','-fps_mode:v:0'].includes(option.name)){if(option.value!=='passthrough')unsupported('H264 frame-rate conversion is not connected yet');passthrough=true;}
    else if(['-frames','-frames:v','-frames:v:0','-vframes'].includes(option.name)){try{limit=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
    else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
    else if(!['-map','-an','-sn','-dn'].includes(option.name))unsupported('Unsupported Matroska H.264 output option: '+option.name);
  }
  if(format!=='rawvideo'&&format!=='framecrc')unsupported('Matroska H.264 decoding requires -f rawvideo or framecrc');
  if(!passthrough)unsupported('H264 output currently requires explicit passthrough frame timing');
  if(!output.url.startsWith('/')||output.url==='/'||output.url.replace(/\/{2,}/g,'/')===command.inputs[0]!.url.replace(/\/{2,}/g,'/'))unsupported('Matroska H.264 decoding requires distinct absolute virtual file paths');
  const resident=context.budget.maxResidentBytes-context.budget.maxBufferBytes-(format==='framecrc'?16896:0);
  const options={maxPacketBytes:configuration.maxPacketBytes,maxFrameBytes:configuration.maxFrameBytes,maxMemoryBytes:configuration.maxMemoryBytes,maxResidentBytes:resident,maxPendingPackets:context.budget.maxPendingPackets,maxNalUnits:configuration.maxNalUnits,maxDisplayBytes:configuration.maxDisplayBytes,initialReorderDelay:stream.videoDelay,signal:context.signal};
  validateH264DecoderOptions(options);
  const tb=stream.timeBase;
  // The packets the CLI sends to the decoder: demuxer timestamps shifted by ts_offset.
  const timed=packets.map(packet=>({...packet,pts:packet.pts===null?null:packet.pts+offset,dts:packet.dts===null?null:packet.dts+offset}));
  const headers:Mp4PacketHeader[]=timed.map((packet,index)=>({streamIndex:0,pts:packet.pts,dts:packet.dts,duration:packet.duration,timeBase:tb,flags:packet.key?1:0,position:BigInt(packet.frame.offset),sampleIndex:BigInt(index),size:packet.frame.size}));
  await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
  const decoder=createAvcDecoder(configuration.module,stream.track.codecPrivate,options);let group:Awaited<ReturnType<typeof openOutputGroup>>|undefined;
  try{
    group=await openOutputGroup(context.filesystem,[output.url],overwrite,context.signal);const writer=group.writers[0]!;
    const sar:Rational|null=stream.sampleAspectRatio.num?stream.sampleAspectRatio:null;
    const clock=format==='framecrc'?probeH264OutputClock(headers,0,headers.length+1,context.signal,{num:0n,den:1n}):null;
    const crc=clock?createH264FrameCrcWriter(writer,{...clock,startTimeUs:0n,timeBase:tb,maxWriteBytes:context.budget.maxBufferBytes,bitexact,signal:context.signal}):null;
    let count=0n,width:number|undefined,height:number|undefined,pixel:string|undefined;
    const write=async(frame:H264DecodedFrame)=>{
      if(frame.discard||limit!==null&&count>=limit)return;context.signal.throwIfAborted();
      const original=sar?{...frame.frame,metadata:{...frame.frame.metadata,sampleAspectRatio:sar}}:frame.frame;
      const decoded=videoStoragePixelFormat(original.pixelFormat)!==original.pixelFormat?{...original,pixelFormat:videoStoragePixelFormat(original.pixelFormat)}:original;
      if(width!==undefined&&(width!==decoded.width||height!==decoded.height||pixel!==decoded.pixelFormat))unsupported('Changing H264 output format is not connected yet');
      width=decoded.width;height=decoded.height;pixel=decoded.pixelFormat;
      if(crc){await crc.frame(frame.bestEffortTimestamp?{...decoded,pts:frame.bestEffortTimestamp}:decoded,frame.duration);count++;return;}
      for(const plane of decoded.planes)for(let at=0;at<plane.length;at+=context.budget.maxBufferBytes)await writer.write(plane.subarray(at,at+context.budget.maxBufferBytes));
      count++;
    };
    for(const packet of timed){
      if(limit!==null&&count>=limit)break;
      const data=await readMatroskaFrame(input.source,packet.frame,stream.track.stripPrefix,context.budget.maxBufferBytes,context.signal);
      const media:MediaPacket={streamIndex:0,data,pts:packet.pts,dts:packet.dts,duration:packet.duration,timeBase:tb,flags:packet.key?1:0};
      for(const frame of decoder.feed(media))await write(frame);
    }
    for(;;){if(limit!==null&&count>=limit)break;const frame=decoder.flush();if(!frame)break;await write(frame);}
    if(crc&&count===0n){const parameters=decoder.parameters;if(!parameters)unsupported('H264 framecrc initialization parameters unavailable');await crc.header(parameters!.width,parameters!.height,sar??parameters!.sampleAspectRatio);}
    await writer.commit();await group.commit();return [output.url];
  }catch(error){if(group&&!(error instanceof OutputGroupError))try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('H264 output cleanup failed',group.effects(),error,[cleanup]);}throw error;}
  finally{decoder.close();}
}
