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
interface CopyOptions {input:string;output:string;format:string;rate:Rational;maxFrames:bigint|null;maxPacketBytes:number;bitexact:boolean;overwrite:boolean;noOverwrite:boolean}
/** Native parser stream-info analysis: bounded replay, no retained packet queue.
 * Respect default 5 MB / 5 s limits and finish the already-read semantic block. */
export async function executePbmCopy(context:BackendContext,options:CopyOptions):Promise<readonly string[]>{
 const {signal}=context,handle=await context.filesystem.openRead(options.input),source=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)}),streamOptions={parserMode:'native' as const,frameRate:options.rate,maxPacketBytes:options.maxPacketBytes,maxReadBytes:context.budget.maxBufferBytes,signal};
 if(source.size===0n)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
 const dimensions=await probePbmStreamInfo(source,streamOptions);if(options.format==='rawvideo'&&(!dimensions.width||!dimensions.height))throw new ExecutionError('invalid-data','PBM rawvideo copy dimensions not set',{exitCode:234});
 await assertOutputPolicy(context,options.output,options.overwrite,options.noOverwrite);const group=await openOutputGroup(context.filesystem,[options.output],options.overwrite,signal),writer=group.writers[0]!,iterator=openPbmStream(source,streamOptions)[Symbol.asyncIterator]();
 const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=context.budget.maxBufferBytes){signal.throwIfAborted();await writer.write(data.subarray(at,at+context.budget.maxBufferBytes));signal.throwIfAborted();}};
 try{
  const encoder=new TextEncoder();if(options.format==='framecrc'){if(!options.bitexact)await write(encoder.encode('#software: '+ffmpegReferenceMuxerSoftware+'\n'));await write(encoder.encode(`#tb 0: ${options.rate.den}/${options.rate.num}\n#media_type 0: video\n#codec_id 0: pbm\n#dimensions 0: ${dimensions.width}x${dimensions.height}\n#sar 0: 0/1\n`));}
  let frames=0n;
  while(options.maxFrames===null||frames<options.maxFrames){const next=await iterator.next();if(next.done)break;const packet=next.value;if(options.format==='framecrc'){const stamp=String(packet.pts??frames).padStart(10);await write(encoder.encode(`0, ${stamp}, ${stamp}, ${String(packet.duration??1n).padStart(8)}, ${String(packet.data.length).padStart(8)}, 0x${frameCrcChecksum(packet.data,signal).toString(16).padStart(8,'0')}\n`));}else await write(packet.data);frames++;}
  await fencePbmSource(source,signal);await writer.commit();await group.commit();return [options.output];
 }catch(error){if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('PBM copy cleanup failed',group.effects(),error,[cleanup]);}throw error;}finally{await iterator.return?.();}
}
