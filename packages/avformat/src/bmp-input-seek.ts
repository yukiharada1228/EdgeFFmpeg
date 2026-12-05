// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped generic-index parser flush/seek follows pinned libavformat/seek.c.
// See NOTICE-BMP for Native source and valid finite-stream scope.
import type {ReadHandle,MediaPacket} from '@edge-ffmpeg/core';
import {rescale} from '@edge-ffmpeg/avutil';
import {openBmpStream} from '@edge-ffmpeg/containers';
import type {BmpStreamOptions} from '@edge-ffmpeg/containers';
export interface BmpSeekResult {readonly iterator:AsyncIterator<MediaPacket>;readonly seekFailed:boolean;readonly invalidDemuxPacket?:boolean}
/** Native's post-flush whole-file demux packet gives its first parsed image position
 * zero; later parsed positions are unknown. Replay stays paged and bounded. */
export async function seekBmpPackets(source:ReadHandle,options:BmpStreamOptions,indexed:boolean,seekUs:bigint):Promise<BmpSeekResult>{
 options.signal?.throwIfAborted();
 const open=()=>openBmpStream(source,{...options,...(options.parserMode==='native'?{parserPacketMode:'whole-file' as const}:{})})[Symbol.asyncIterator](),target=rescale(seekUs,{num:1n,den:1000000n},{num:options.frameRate.den,den:options.frameRate.num});
 if(source.size>2147483647n)return {iterator:{async next(){return {done:true,value:undefined};}},seekFailed:!indexed||target!==0n,invalidDemuxPacket:true};
 const iterator=open();
 let chosen:bigint|null=null;
 try{
  for(;;){options.signal?.throwIfAborted();const next=await iterator.next();if(next.done)break;const pts=next.value.dts!;if(indexed&&pts<=target)chosen=pts;if(pts>target)break;}
  if(!indexed||chosen===null)return {iterator,seekFailed:true};
  await iterator.return?.();
  if(chosen!==0n)return {iterator:{async next(){return {done:true,value:undefined};}},seekFailed:true};
  return {iterator:open(),seekFailed:false};
 }catch(error){try{await iterator.return?.();}catch(cleanup){throw new AggregateError([error,cleanup],'BMP input seek cleanup failed');}throw error;}
}
