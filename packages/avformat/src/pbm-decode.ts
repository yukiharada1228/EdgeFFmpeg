import {describeVideoOutput} from './video-output/yuv4mpeg-output.js';
import {videoSampleAspect} from './video-output/aspect.js';
import {createPbmDecodeTail} from './pbm-decode-tail.js';
import {seekPbmPackets} from './pbm-input-seek.js';
import type {rawVideoOutputClock} from './video-output/output-clock.js';
import {videoPacketDuration} from './video-output/packet-duration.js';
import type {VideoFilterPlan,compileVideoFilterChain} from '@edge-ffmpeg/avfilter';
import {fencePbmSource} from './pbm-source-fence.js';
import {createVideoEncoderSync} from './video-output/sync.js';
// SPDX-License-Identifier: LGPL-2.1-or-later
// Pinned FFmpeg decoder error policy and integer frame-clock recovery.
// See ../NOTICE-PBM for source provenance and current compatibility scope.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout,rescale} from '@edge-ffmpeg/avutil';
import {PbmError,decodePbm,encodePbm,encodeRawVideo} from '@edge-ffmpeg/avcodec';
import {openPbmStream,frameCrcChecksum,ffmpegReferenceMuxerSoftware} from '@edge-ffmpeg/containers';
import {createPixelResizeContext,canConvertPixelFormat,pixelConversionStateBytes,canResizePixelFormat,pixelResizeStateBytes} from '@edge-ffmpeg/swscale';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {probePbmStreamInfo} from './pbm-stream-info.js';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
interface Options {filterThreads?:number;disableAutoConvert?:boolean;outputSize?:{width:number;height:number};displayAspect?:Rational;forcedRate?:Rational;inputFormat?:string;inputSeekUs?:bigint;inputSeekSet?:boolean;copyTs?:boolean;inputDurationUs?:bigint|null;startUs?:bigint;durationUs?:bigint|null;clock?:ReturnType<typeof rawVideoOutputClock>;input:string;output:string;format:string;rate:Rational;maxFrames:bigint|null;maxFrameBytes:number;maxPacketBytes:number;bitexact:boolean;overwrite:boolean;noOverwrite:boolean;encoding:boolean;pixel:string|null;arithmetic:PixelArithmetic;exitOnError:boolean;maxErrorRate:number;filters:ReturnType<typeof compileVideoFilterChain>|null}
export class PbmDecodeFailure extends ExecutionError {constructor(code:string,message:string,exitCode:number,readonly publishedOutputs:readonly string[]=[]){super(code,message,{exitCode});}}
export async function executePbmDecode(context:BackendContext,options:Options):Promise<readonly string[]>{
 const filterThreads=options.filterThreads??16;const {signal}=context,opened=await context.filesystem.openRead(options.input),source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)}),streamOptions={parserMode:'native' as const,frameRate:options.rate,maxPacketBytes:options.maxPacketBytes,maxReadBytes:context.budget.maxBufferBytes,signal};
 if(source.size===0n)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
 const info=await probePbmStreamInfo(source,streamOptions);

 let pixel=options.pixel??'monow';const limits={maxFrameBytes:options.maxFrameBytes,maxPacketBytes:options.maxPacketBytes,signal};
 let readEnd=options.inputSeekSet?source.size:0n,stopReads=false,readLimit=0n,decoded=0,errors=0,failedOnError=false;const outputDone=new Error('PBM output frame limit reached');
 const decodingSource={...source,async readAt(at:bigint,length:number,abort?:AbortSignal){if(stopReads&&at>=readLimit)throw outputDone;const chunk=await source.readAt(at,length,abort);if(at+BigInt(chunk.length)>readEnd)readEnd=at+BigInt(chunk.length);return chunk;}},seek=options.inputSeekSet?await seekPbmPackets(decodingSource,streamOptions,options.inputFormat??'image2pipe',options.inputSeekUs??0n):undefined,iterator=seek?.iterator??openPbmStream(decodingSource,streamOptions)[Symbol.asyncIterator]();

 const decodeNext=async():Promise<VideoFrameData|null>=>{for(;;){signal.throwIfAborted();let next;try{next=await iterator.next();}catch(error){if(error===outputDone)return null;throw error;}if(next.done)return null;try{const frame=decodePbm(next.value,limits);decoded++;if(options.forcedRate)return {...frame,pts:{value:BigInt(decoded-1),timeBase:{num:options.forcedRate.den,den:options.forcedRate.num}}};if(options.inputSeekSet&&!options.copyTs&&frame.pts){const offset=rescale(options.inputSeekUs??0n,{num:1n,den:1000000n},frame.pts.timeBase);return {...frame,pts:{...frame.pts,value:frame.pts.value-offset}};}return frame;}catch(error){signal.throwIfAborted();if(!(error instanceof PbmError)||error.message.includes('budget'))throw error;errors++;context.reportDiagnostic?.({code:'decode-error',message:'Error submitting PBM packet to decoder: Invalid data found when processing input'});if(options.exitOnError){failedOnError=true;return null;}}}};
 let synchronization:ReturnType<typeof createVideoEncoderSync<Uint8Array>>|undefined,activePlan:VideoFilterPlan|undefined,resizeContext:ReturnType<typeof createPixelResizeContext>|undefined;
 try{
  if(seek?.seekFailed)context.reportDiagnostic?.({code:'input-seek-warning',message:'could not seek to requested PBM input position; continuing with Native parser state'});
 if(seek?.invalidDemuxPacket)context.reportDiagnostic?.({code:'demux-error',message:'Error during PBM demuxing: Invalid data found when processing input'});
  const first=await decodeNext();if(failedOnError)throw new PbmDecodeFailure('invalid-data','Error processing PBM packet in decoder',183);if(!first&&(!info.width||!info.height))throw new PbmDecodeFailure('invalid-data',info.pixelFormatKnown?'Invalid PBM filter dimensions':'Cannot determine PBM format after EOF',Math.fround(errors/(decoded+errors||1))>options.maxErrorRate?69:info.pixelFormatKnown?234:183);const inputWidth=first?.width??info.width,inputHeight=first?.height??info.height;
 const decodedRate=options.forcedRate??options.rate;
 const configuredClock=options.clock??{mode:options.format==='framecrc'?'vfr' as const:'vscfr' as const,timeBase:{num:decodedRate.den,den:decodedRate.num},frameRate:decodedRate};
  const clock=first?configuredClock:{...configuredClock,timeBase:{num:options.rate.den,den:options.rate.num}};
  if(options.filters&&options.pixel===null&&(!options.encoding||options.disableAutoConvert)){const natural=options.filters.plan('monow',inputWidth,inputHeight,{...(options.disableAutoConvert?{disableAutoConvert:true}:{}),inputTrim:options.inputSeekSet===true||options.inputDurationUs!=null,...(options.outputSize?{outputSize:options.outputSize}:{}),arithmetic:options.arithmetic,filterThreads});pixel=natural.pixelFormat;natural.dispose();}
  const plan=options.filters?.plan('monow',inputWidth,inputHeight,{...(options.disableAutoConvert?{disableAutoConvert:true}:{}),inputTrim:options.inputSeekSet===true||options.inputDurationUs!=null,outputPixelFormat:pixel,...(options.outputSize?{outputSize:options.outputSize}:{}),arithmetic:options.arithmetic,filterThreads}),width=plan?.width??inputWidth,height=plan?.height??inputHeight,layout=pixelLayout(pixel,width,height);activePlan=plan;
  if(options.encoding&&pixel!=='monow')throw new ExecutionError('invalid-arguments','PBM encoder requires monow after strict format negotiation',{exitCode:234});
  if(plan&&(plan.maxFrameBytes>options.maxFrameBytes||plan.stateBytes>options.maxFrameBytes||plan.intermediateBytes>options.maxFrameBytes))throw new ExecutionError('resource-budget','PBM filter exceeds frame or state budget');
  if(layout.bytes>options.maxFrameBytes)throw new ExecutionError('resource-budget','PBM converted frame exceeds budget');
  if(pixel!=='monow'&&(!canConvertPixelFormat('monow',pixel)||pixelConversionStateBytes('monow',pixel,width,height,options.arithmetic)>options.maxFrameBytes))throw new ExecutionError('unsupported-command','PBM pixel conversion is not implemented or exceeds state budget');
  if(first&&(first.width!==info.width||first.height!==info.height)&&!canResizePixelFormat('monow',pixel))throw new ExecutionError('unsupported-command','Changing PBM decode dimensions requires an implemented output resize format');
  resizeContext=createPixelResizeContext();let configured=plan,filterWidth=inputWidth,filterHeight=inputHeight;
  const prepare=(frame:VideoFrameData)=>{
   if(plan){if(frame.width!==filterWidth||frame.height!==filterHeight){const previous=configured;configured=options.filters!.plan('monow',frame.width,frame.height,{...(options.disableAutoConvert?{disableAutoConvert:true}:{}),inputTrim:options.inputSeekSet===true||options.inputDurationUs!=null,outputPixelFormat:pixel,outputSize:{width,height},arithmetic:options.arithmetic,filterThreads});activePlan=configured;previous?.dispose();filterWidth=frame.width;filterHeight=frame.height;}if(configured!.maxFrameBytes>options.maxFrameBytes||configured!.stateBytes>options.maxFrameBytes||configured!.intermediateBytes>options.maxFrameBytes)throw new ExecutionError('resource-budget','PBM reconfigured filter exceeds frame or state budget');return configured!.apply(frame,{maxFrameBytes:options.maxFrameBytes,maxStateBytes:options.maxFrameBytes,arithmetic:options.arithmetic,filterThreads,signal});}
   if(frame.width===width&&frame.height===height)return pixel===frame.pixelFormat?frame:resizeContext!(frame,width,height,{outputPixelFormat:pixel,maxFrameBytes:options.maxFrameBytes,maxStateBytes:options.maxFrameBytes,arithmetic:options.arithmetic,filterThreads,signal});
   if(!canResizePixelFormat(frame.pixelFormat,pixel))throw new ExecutionError('unsupported-command','Changing PBM decode dimensions requires an implemented output resize format');
   if(pixelResizeStateBytes(frame.pixelFormat,frame.width,frame.height,width,height,pixel,options.arithmetic)>options.maxFrameBytes)throw new ExecutionError('resource-budget','PBM resize state exceeds budget');
   return resizeContext!(frame,width,height,{outputPixelFormat:pixel,maxFrameBytes:options.maxFrameBytes,maxStateBytes:options.maxFrameBytes,arithmetic:options.arithmetic,filterThreads,signal});
  };
  const startUs=options.startUs??0n,durationUs=options.durationUs??null,sourceBase={num:decodedRate.den,den:decodedRate.num},inputStartTick=options.inputSeekSet&&options.copyTs?rescale(options.inputSeekUs??0n,{num:1n,den:1000000n},sourceBase):0n,inputDurationTick=options.inputDurationUs==null?0n:rescale(options.inputDurationUs,{num:1n,den:1000000n},sourceBase),startTick=rescale(startUs,{num:1n,den:1000000n},sourceBase),durationTick=durationUs===null?0n:rescale(durationUs,{num:1n,den:1000000n},sourceBase),deadline=durationUs===null?null:(durationUs*clock.timeBase.den+clock.timeBase.num*1000000n-1n)/(clock.timeBase.num*1000000n);
  const sync=createVideoEncoderSync<Uint8Array>({mode:clock.mode,timeBase:clock.timeBase,startTimeUs:startUs});synchronization=sync;
  await assertOutputPolicy(context,options.output,options.overwrite,options.noOverwrite);const group=await openOutputGroup(context.filesystem,[options.output],options.overwrite,signal),writer=group.writers[0]!;
  const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=context.budget.maxBufferBytes){signal.throwIfAborted();await writer.write(data.subarray(at,at+context.budget.maxBufferBytes));signal.throwIfAborted();}};
  try{
   const text=new TextEncoder();let headerWritten=false,encoderInitialized=false;
   const aspect=videoSampleAspect(options.displayAspect,width,height);
   const header=async(timeBase:Rational)=>{if(headerWritten)return;headerWritten=true;describeVideoOutput(context,options.output,{width,height,pixelFormat:pixel,timeBase,sampleAspectRatio:aspect,configured:firstInput!==null});if(options.format==='framecrc'){if(!options.bitexact)await write(text.encode('#software: '+ffmpegReferenceMuxerSoftware+'\n'));await write(text.encode(`#tb 0: ${timeBase.num}/${timeBase.den}\n#media_type 0: video\n#codec_id 0: ${options.encoding?'pbm':'rawvideo'}\n#dimensions 0: ${width}x${height}\n#sar 0: ${aspect.num}/${aspect.den}\n`));}};
   let frame=first,count=0n,firstInput:bigint|null=null,inputEnded=false,firstSelected:bigint|null=null,filterEnded=false,encoderEnded=false,frameEnded=false;const tail=createPbmDecodeTail(options.inputSeekSet===true);
   const emit=async(runs:ReturnType<typeof sync.push>)=>{if(encoderEnded||frameEnded)return;for(const run of runs)for(let i=0n;i<run.count;i++){const stampValue=run.firstPts+i;if(deadline!==null&&stampValue>=deadline){encoderEnded=true;tail.encoderEof(decoded);return;}await header(clock.timeBase);const data=run.payload;if(options.format==='framecrc'){const stamp=String(run.firstPts+i).padStart(10);await write(text.encode(`0, ${stamp}, ${stamp}, ${String(videoPacketDuration(run.duration,clock.frameRate,clock.timeBase)).padStart(8)}, ${String(data.length).padStart(8)}, 0x${frameCrcChecksum(data,signal).toString(16).padStart(8,'0')}\n`));}else await write(data);count++;if(options.maxFrames!==null&&count>=options.maxFrames){frameEnded=true;tail.frameLimit(decoded);return;}}};
   while(frame){
    const pts=frame.pts??{value:BigInt(decoded-1),timeBase:{num:options.rate.den,den:options.rate.num}};
    const sourceTick=rescale(pts.value,pts.timeBase,sourceBase),inputAccepted=sourceTick>=inputStartTick;
    if(inputAccepted)firstInput??=sourceTick;
    if(!inputEnded&&firstInput!==null&&inputDurationTick>0n&&sourceTick-firstInput>=inputDurationTick){inputEnded=true;tail.filterEof(decoded);}
    if(inputAccepted&&!inputEnded&&!filterEnded){
     const selected=sourceTick>=startTick;if(selected)firstSelected??=sourceTick;
     if(selected&&durationTick>0n&&firstSelected!==null&&sourceTick-firstSelected>=durationTick){filterEnded=true;tail.filterEof(decoded);}
     if(!filterEnded){
      if(selected)encoderInitialized=true;
      if(selected&&!frameEnded&&options.maxFrames===0n){frameEnded=true;tail.frameLimit(decoded);}
      if(!encoderEnded&&!frameEnded){const converted=prepare(frame);if(selected){const data=options.encoding?encodePbm(converted,limits).data:encodeRawVideo(converted,options.rate,limits).data;await emit(sync.push({payload:data,pts,duration:1n}));}}
     }
    }
    if(inputEnded||filterEnded||encoderEnded||frameEnded){stopReads=true;readLimit=readEnd;}
    if(tail.finished(decoded))break;
    frame=await decodeNext();if(failedOnError)break;
   }
   await emit(sync.finish());await header(encoderInitialized?clock.timeBase:first?sourceBase:{num:options.rate.den,den:options.rate.num});
   const excessive=Math.fround(errors/(decoded+errors||1))>options.maxErrorRate,demuxFatal=seek?.invalidDemuxPacket===true&&options.exitOnError,exit=failedOnError||demuxFatal?183:excessive?69:0;
   await fencePbmSource(source,signal);await writer.commit();await group.commit();
   if(exit)throw new PbmDecodeFailure(failedOnError||demuxFatal?'invalid-data':'decode-error-rate',demuxFatal?'Error processing PBM input in demuxer':failedOnError?'Error processing PBM packet in decoder':'PBM decode error rate exceeds maximum',exit,[options.output]);return [options.output];
  }catch(error){if(error instanceof PbmDecodeFailure&&error.publishedOutputs.length)throw error;if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('PBM decode cleanup failed',group.effects(),error,[cleanup]);}throw error;}
 }finally{try{synchronization?.dispose();activePlan?.dispose();resizeContext?.dispose();}finally{await iterator.return?.();}}
}
