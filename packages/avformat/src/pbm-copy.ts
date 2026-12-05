import {videoSampleAspect} from './video-output/aspect.js';
import {seekPbmPackets} from './pbm-input-seek.js';
import {rescale} from '@edge-ffmpeg/avutil';
import {fencePbmSource} from './pbm-source-fence.js';
import {probePbmStreamInfo} from './pbm-stream-info.js';
// SPDX-License-Identifier: LGPL-2.1-or-later
// Stream-info limits adapt pinned libavformat/demux.c and img2dec.c.
// Copyright (c) 2000, 2001, 2002 Fabrice Bellard. See ../NOTICE-PBM.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {Rational} from '@edge-ffmpeg/avutil';
import {openPbmStream,frameCrcChecksum,ffmpegReferenceMuxerSoftware} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
interface CopyOptions {displayAspect?:Rational;outputRate?:Rational;exitOnError?:boolean;startAtZero?:boolean;inputFormat?:string;inputSeekSet?:boolean;inputSeekUs?:bigint;inputDurationUs?:bigint|null;copyTs?:boolean;outputSeekSet?:boolean;startUs?:bigint;durationUs?:bigint|null;input:string;output:string;format:string;rate:Rational;maxFrames:bigint|null;maxPacketBytes:number;bitexact:boolean;overwrite:boolean;noOverwrite:boolean}
class PbmCopyFailure extends ExecutionError {constructor(readonly publishedOutputs:readonly string[]){super('invalid-data','Error processing PBM input in demuxer',{exitCode:183});}}
/** Native parser stream-info analysis: bounded replay, no retained packet queue.
 * Respect default 5 MB / 5 s limits and finish the already-read semantic block. */
export async function executePbmCopy(context:BackendContext,options:CopyOptions):Promise<readonly string[]>{
 const {signal}=context,handle=await context.filesystem.openRead(options.input),source=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)}),streamOptions={parserMode:'native' as const,frameRate:options.rate,maxPacketBytes:options.maxPacketBytes,maxReadBytes:context.budget.maxBufferBytes,signal};
 if(source.size===0n)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
 const dimensions=await probePbmStreamInfo(source,streamOptions);if(options.format==='rawvideo'&&(!dimensions.width||!dimensions.height))throw new ExecutionError('invalid-data','PBM rawvideo copy dimensions not set',{exitCode:234});
 const seek=options.inputSeekSet?await seekPbmPackets(source,streamOptions,options.inputFormat??'image2pipe',options.inputSeekUs??0n):undefined;if(seek?.seekFailed)context.reportDiagnostic?.({code:'input-seek-warning',message:'could not seek to requested PBM input position; continuing with Native parser state'});
 if(seek?.invalidDemuxPacket)context.reportDiagnostic?.({code:'demux-error',message:'Error during PBM demuxing: Invalid data found when processing input'});
 const iterator=seek?.iterator??openPbmStream(source,streamOptions)[Symbol.asyncIterator]();try{
 await assertOutputPolicy(context,options.output,options.overwrite,options.noOverwrite);const group=await openOutputGroup(context.filesystem,[options.output],options.overwrite,signal),writer=group.writers[0]!;
 const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=context.budget.maxBufferBytes){signal.throwIfAborted();await writer.write(data.subarray(at,at+context.budget.maxBufferBytes));signal.throwIfAborted();}};
 try{
  const outputRate=options.outputRate??options.rate,outputBase={num:outputRate.den,den:outputRate.num};
  const aspect=videoSampleAspect(options.displayAspect,dimensions.width,dimensions.height,true);
  const encoder=new TextEncoder();if(options.format==='framecrc'){if(!options.bitexact)await write(encoder.encode('#software: '+ffmpegReferenceMuxerSoftware+'\n'));await write(encoder.encode(`#tb 0: ${outputRate.den}/${outputRate.num}\n#media_type 0: video\n#codec_id 0: pbm\n#dimensions 0: ${dimensions.width}x${dimensions.height}\n#sar 0: ${aspect.num}/${aspect.den}\n`));}
  const timeBase={num:options.rate.den,den:options.rate.num},microBase={num:1n,den:1000000n},inputOffset=options.copyTs?0n:rescale(options.inputSeekUs??0n,microBase,timeBase),start=options.startUs??0n,offset=rescale(start,microBase,timeBase),inputEnd=options.inputDurationUs==null?null:BigInt.asIntN(64,options.inputDurationUs+(options.copyTs?(options.inputSeekUs??0n)+(options.startAtZero?0n:-(1n<<63n)):0n)),outputEnd=options.durationUs==null?null:start+options.durationUs;
  let frames=0n;
  while(options.maxFrames===null||frames<options.maxFrames){const next=await iterator.next();if(next.done)break;const packet=next.value,pts=(packet.pts??frames)-inputOffset,dts=packet.dts==null?pts:packet.dts-inputOffset,dtsUs=rescale(dts,timeBase,microBase);if(inputEnd!==null&&dtsUs>=inputEnd||outputEnd!==null&&dtsUs>=outputEnd)break;if(options.outputSeekSet&&dtsUs<start)continue;if(options.format==='framecrc'){const stamp=String(rescale(pts-offset,timeBase,outputBase)).padStart(10),scaledDuration=rescale(packet.duration??1n,timeBase,outputBase),duration=scaledDuration>0n?scaledDuration:1n;await write(encoder.encode(`0, ${stamp}, ${stamp}, ${String(duration).padStart(8)}, ${String(packet.data.length).padStart(8)}, 0x${frameCrcChecksum(packet.data,signal).toString(16).padStart(8,'0')}\n`));}else await write(packet.data);frames++;}
  await fencePbmSource(source,signal);await writer.commit();await group.commit();if(seek?.invalidDemuxPacket&&options.exitOnError)throw new PbmCopyFailure([options.output]);return [options.output];
 }catch(error){if(error instanceof PbmCopyFailure)throw error;if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('PBM copy cleanup failed',group.effects(),error,[cleanup]);}throw error;}}finally{await iterator.return?.();}
}
