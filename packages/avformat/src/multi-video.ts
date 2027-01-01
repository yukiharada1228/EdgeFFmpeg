import {fencePbmSource} from './pbm-source-fence.js';
import type {ReadHandle} from '@edge-ffmpeg/core';
import {probeRawRead,finishRawProbes} from './raw-read-probe.js';
import type {InputReadError} from '@edge-ffmpeg/core';
import {assertOutputPolicy} from './output-policy.js';
import {ExecutionExit} from '@edge-ffmpeg/core';
import {decodedRawVideoTimeRange} from './video-output/input-rate-range.js';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import type {MediaPacket,VideoFrameData,Rational} from '@edge-ffmpeg/avutil';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {openRawVideo} from '@edge-ffmpeg/containers';
import {decodeRawVideo,encodeRawVideo} from '@edge-ffmpeg/avcodec';
import type {ReplayVideoSource} from '@edge-ffmpeg/avfilter';
import {createReplayVideoExecution,VideoFilterParseError} from '@edge-ffmpeg/avfilter';
import {ExecutionError} from '@edge-ffmpeg/core';
import {planMultiCommand} from './multi-video-plan.js';
import {muxTimedRawVideo} from './multi-video-mux.js';
import {claimGifOutput,gifEncoderPixelFormat,GifOutputWriter} from './gif-output.js';
import {frameHashListing,resolveHashAlgorithm} from '@edge-ffmpeg/containers';
import {videoGraphClocks} from './video-output/graph-clock.js';
import {initializeVideoOutput} from './video-output/output-initialization.js';
import {synchronizeVideoOutput} from './video-output/output-stream.js';
import type {SyncFrame} from './video-output/sync.js';
import {videoPacketDuration} from './video-output/packet-duration.js';

import {resolveDuration} from './time-range.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {ComplexVideoFailure} from './complex-video-failure.js';
import {createFilterReportSink} from './filter-report.js';
export async function executeMultiVideo(command:ParsedCommand,context:BackendContext,arithmetic:PixelArithmetic='aarch64',numericProfile:ExpressionNumericProfile=arithmetic==='x86_64'?'linux-x64':'darwin-arm64'):Promise<readonly string[]>{
 const gifUrl=command.outputs.length===1?command.outputs[0]!.url:null,gif=gifUrl===null?null:claimGifOutput(context,gifUrl);
 let planned:ReturnType<typeof planMultiCommand>;
 // Filter option and configuration failures keep Native's status and diagnostic (as on the timed backend).
 try{planned=planMultiCommand(command,context.budget,arithmetic,numericProfile,{gif:gif?{url:gifUrl!,encoderFormat:natural=>gifEncoderPixelFormat(gif,natural)}:null});}
 catch(error){if(error instanceof VideoFilterParseError&&error.diagnostic)throw new ExecutionError(error.diagnostic,error.message,{exitCode:error.exitCode});throw error;}
 const plan=planned,controller=new AbortController(),onAbort=()=>controller.abort(context.signal.reason);context.signal.addEventListener('abort',onAbort,{once:true});if(context.signal.aborted)onAbort();const signal=controller.signal;
 let group:Awaited<ReturnType<typeof openOutputGroup>>|undefined,replay:ReturnType<typeof createReplayVideoExecution>|undefined;const tasks:Promise<unknown>[]=[];
 try{
  const readFailures=new Map<number,InputReadError>(),acceptedSources:ReadHandle[]=[];
  const physical:(ReplayVideoSource&{decoded:boolean;readonly frameRate:Rational;readonly demuxTimeBase:Rational})[]=[];for(const source of plan.sources){signal.throwIfAborted();const acceptedHandle=await context.filesystem.openRead(source.path),rawProbe=await probeRawRead(acceptedHandle,signal),handle=rawProbe.input;acceptedSources.push(handle);if(rawProbe.failure)readFailures.set(physical.length,rawProbe.failure);signal.throwIfAborted();const video=await openRawVideo(handle,{...source.parameters,frameRate:source.demuxFrameRate,maxReadBytes:context.budget.maxBufferBytes,maxFrameBytes:context.budget.maxBufferBytes,signal}),range=decodedRawVideoTimeRange(video.info.frameCount,source.demuxFrameRate,source.parameters.frameRate,source.forcedFrameRate,source.time,{seek:0n,duration:null,stop:null},{copyTs:source.copyTs,frameBytes:source.frameBytes,inputSeekSet:source.inputSeekSet,copy:false,outputSeekSet:false,maxFrames:null});
   const physicalIndex=physical.length;physical.push({decoded:false,geometry:source.geometry,timeBase:{num:source.parameters.frameRate.den,den:source.parameters.frameRate.num},demuxTimeBase:video.info.timeBase,frameRate:source.parameters.frameRate,readBufferBytes:3*source.frameBytes,async *open(){let index=0n;if(range.initializationStart!==undefined)for await(const packet of video.packets(range.initializationStart,1n)){decodeRawVideo(packet,source.parameters,{maxFrameBytes:context.budget.maxBufferBytes,signal});physical[physicalIndex]!.decoded=true;}for await(const packet of video.packets(range.start,range.frames)){signal.throwIfAborted();const pts=range.ptsForFrame(index++);physical[physicalIndex]!.decoded=true;yield decodeRawVideo({...packet,pts,dts:pts,timeBase:{num:source.parameters.frameRate.den,den:source.parameters.frameRate.num}},source.parameters,{maxFrameBytes:context.budget.maxBufferBytes,signal});}}});
  }
  for(const output of plan.outputs)if(!output.discard)await assertOutputPolicy(context,output.path,plan.overwrite,plan.noOverwrite);
  const filterReport=createFilterReportSink(plan.graph,context,[...plan.sources.map(source=>source.path),...plan.outputs.filter(output=>!output.discard).map(output=>output.path)]);
  finishRawProbes(command,context,Array.from(readFailures).filter(([index])=>plan.bindings.includes(index)).map(([,failure])=>failure));
  const ordered=plan.bindings.map(index=>physical[index]!),clocks=videoGraphClocks(plan.description,ordered);replay=createReplayVideoExecution(plan.description,ordered,plan.targets,{...plan.replayBudget,signal},{arithmetic:plan.arithmetic,filterThreads:plan.filterThreads,inputTrim:plan.bindings.map(index=>plan.sources[index]!.inputTrim),outputSizes:plan.sizes,report:filterReport.report});
  const written=plan.outputs.filter(output=>!output.discard);group=written.length?await openOutputGroup(context.filesystem,written.map(output=>output.path),plan.overwrite,signal):undefined;const writerFor=(index:number)=>group!.writers[written.indexOf(plan.outputs[index]!)]!;
  for(const [index,output]of plan.outputs.entries()){
   const flow=replay.outputs[output.pad]!,link=clocks.outputs[output.pad]!,clockOptions={mode:output.mode,sinkFrameRate:link.frameRate,filterTimeBase:link.timeBase,...(output.outputMaxFrameRate?{outputMaxFrameRate:output.outputMaxFrameRate}:{}),...(output.outputFrameRate?{outputFrameRate:output.outputFrameRate}:{}),...(output.encoderTimeBase?{encoderTimeBase:output.encoderTimeBase}:{}),...(link.durationSource===null?{}:{demuxTimeBase:ordered[link.durationSource]!.demuxTimeBase})};
   async function* filtered():AsyncIterable<SyncFrame<VideoFrameData>>{for await(const frame of flow.frames)yield {payload:frame,pts:frame.pts!,duration:link.durationSource===null?0n:1n};}
   tasks.push((async()=>{const initialized=await initializeVideoOutput(filtered(),{...clockOptions,emptyFilterTimeBase:()=>videoGraphClocks(plan.description,ordered.map(source=>source.decoded?source:{...source,timeBase:source.demuxTimeBase,frameRate:{num:source.demuxTimeBase.den,den:source.demuxTimeBase.num}})).outputs[output.pad]!.timeBase,startUs:output.time.seek,durationUs:resolveDuration(output.time),signal}),clock=initialized.clock,encoderRate={num:clock.timeBase.den,den:clock.timeBase.num};let failed=false;try{
   async function* packets():AsyncIterable<MediaPacket>{for await(const run of synchronizeVideoOutput(initialized.frames,{mode:clock.mode,filterTimeBase:link.timeBase,encoderTimeBase:clock.timeBase,sinkFrameRate:link.frameRate,startUs:output.time.seek,durationUs:resolveDuration(output.time),maxFrames:output.frames,signal}))for(let copy=0n;copy<run.count;copy++){signal.throwIfAborted();const pts=run.firstPts+copy,packet=encodeRawVideo({...run.payload,pts:{value:pts,timeBase:clock.timeBase}},encoderRate,{maxFrameBytes:context.budget.maxBufferBytes,signal});yield {...packet,pts,dts:pts,timeBase:clock.timeBase,duration:videoPacketDuration(run.duration,clock.frameRate,clock.timeBase)};}}
   if(output.discard){for await(const packet of packets()){signal.throwIfAborted();void packet;}return;}
   if(output.format==='gif'){
    // The gif encoder and muxer: frames in the encoder clock, the encoder framerate for zero durations.
    const writer=new GifOutputWriter(gif!,{width:flow.geometry.width,height:flow.geometry.height,pixelFormat:flow.geometry.format,sampleAspectRatio:{num:0n,den:1n}}),destination=writerFor(index),limit=context.budget.maxBufferBytes;
    writer.assertBudget(context.budget,0);
    const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=limit){signal.throwIfAborted();await destination.write(data.subarray(at,at+limit));signal.throwIfAborted();}};
    try{for await(const packet of packets())await write(writer.push(packet.data,packet.pts!,packet.duration??0n,packet.timeBase,clock.frameRate,signal));await write(writer.finish());signal.throwIfAborted();await destination.commit();}
    catch(error){try{await destination.abort(error);}catch(cleanup){throw new AggregateError([error,cleanup],'GIF output and cleanup failed');}throw error;}
    return;
   }
   await muxTimedRawVideo(writerFor(index),packets(),{width:flow.geometry.width,height:flow.geometry.height,pixelFormat:flow.geometry.format,timeBase:clock.timeBase,framecrc:output.format!=='rawvideo',...(output.format==='framemd5'?{listing:frameHashListing(resolveHashAlgorithm('framemd5',[]))}:{}),bitexact:output.bitexact,maxWriteBytes:context.budget.maxBufferBytes,signal});}catch(error){failed=true;throw error;}finally{try{await initialized.close();}catch(error){if(!failed)throw error;}}})().catch(error=>{if(!signal.aborted)controller.abort(error);throw error;}));
  }
  await Promise.all(tasks);signal.throwIfAborted();await replay.close();for(const index of new Set(plan.bindings))await fencePbmSource(acceptedSources[index]!,signal);await filterReport.publish(signal);await group?.commit();return Object.freeze([...written.map(output=>output.path),...filterReport.paths]);
 }catch(error){if(error instanceof ExecutionExit&&!group&&!replay&&!tasks.length)throw error;if(!signal.aborted)controller.abort(error);await Promise.allSettled(tasks);const cleanupErrors:unknown[]=[];if(replay)try{await replay.close();}catch(cleanup){cleanupErrors.push(cleanup);}if(error instanceof OutputGroupError)throw error;if(group)try{await group.abort(error);}catch(cleanup){cleanupErrors.push(cleanup);}throw new ComplexVideoFailure(error,group?.effects()??Object.freeze([]),Object.freeze(cleanupErrors));}
 finally{context.signal.removeEventListener('abort',onAbort);}
}
