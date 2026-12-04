// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapts the fixed libavformat/seek.c generic-index seek after parser flush.
import type {ReadHandle,MediaPacket} from '@edge-ffmpeg/core';
import {rescale} from '@edge-ffmpeg/avutil';
import {openPbmStream} from '@edge-ffmpeg/containers';
import type {PbmStreamOptions} from '@edge-ffmpeg/containers';
/** ReadHandle has random access: its Native comparison transport is a regular file. */
export interface PbmSeekResult {readonly iterator:AsyncIterator<MediaPacket>;readonly invalidDemuxPacket:boolean;readonly seekFailed:boolean}
const empty=():AsyncIterator<MediaPacket>=>({async next(){return {done:true,value:undefined};}});
export async function seekPbmPackets(source:ReadHandle,options:PbmStreamOptions,format:string,seekUs:bigint):Promise<PbmSeekResult> {
 options.signal?.throwIfAborted();if(source.size>2147483647n)return {iterator:empty(),invalidDemuxPacket:true,seekFailed:true};
 const open=()=>openPbmStream(source,{...options,parserMode:'native',parserPacketMode:'whole-file'}),stream=open(),iterator=stream[Symbol.asyncIterator](),target=rescale(seekUs,{num:1n,den:1000000n},{num:options.frameRate.den,den:options.frameRate.num});
 let chosen:{pts:bigint;position:bigint}|null=null;
 try{
  for(;;){options.signal?.throwIfAborted();const next=await iterator.next();if(next.done)break;const pts=next.value.dts!;if(format==='pbm_pipe'&&pts<=target)chosen={pts,position:stream.packetPosition??-1n};if(pts>target)break;}
  if(format!=='pbm_pipe'||!chosen)return {iterator,invalidDemuxPacket:false,seekFailed:true};
  await iterator.return?.();
  // After flushing, the Native demuxer reads the entire file as one semantic
  // packet. Its first parsed frame has position zero; all later positions are
  // unknown. Seeking to -1 fails after the flush, leaving the source at EOF.
  if(chosen.position<0n)return {iterator:empty(),invalidDemuxPacket:false,seekFailed:true};
  return {iterator:open()[Symbol.asyncIterator](),invalidDemuxPacket:false,seekFailed:false};
 }catch(error){try{await iterator.return?.();}catch(cleanup){throw new AggregateError([error,cleanup],'PBM input seek cleanup failed');}throw error;}
}
