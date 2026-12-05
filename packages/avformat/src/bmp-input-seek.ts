// SPDX-License-Identifier: LGPL-2.1-or-later
// Generic-index flush/seek follows pinned libavformat/seek.c and img2dec.c.
// See NOTICE-BMP for provenance. This backend currently exposes image2pipe.
import type {ReadHandle,MediaPacket} from '@edge-ffmpeg/core';
import {rescale} from '@edge-ffmpeg/avutil';
import {openBmpStream} from '@edge-ffmpeg/containers';
import type {BmpStreamOptions} from '@edge-ffmpeg/containers';
/** Native image2pipe has no index: a failed seek consumes through the first
 * packet after the target. Replay is bounded and retains no packet queue. */
export async function seekBmpPackets(source:ReadHandle,options:BmpStreamOptions,seekUs:bigint):Promise<{iterator:AsyncIterator<MediaPacket>;invalidDemuxPacket:boolean}>{
 options.signal?.throwIfAborted();
 if(source.size>2147483647n)return {iterator:{async next(){return {done:true,value:undefined};}},invalidDemuxPacket:true};
 const iterator=openBmpStream(source,options)[Symbol.asyncIterator](),target=rescale(seekUs,{num:1n,den:1000000n},{num:options.frameRate.den,den:options.frameRate.num});
 try{for(;;){options.signal?.throwIfAborted();const next=await iterator.next();if(next.done||(next.value.dts??0n)>target)break;}return {iterator,invalidDemuxPacket:false};}
 catch(error){try{await iterator.return?.();}catch(cleanup){throw new AggregateError([error,cleanup],'BMP input seek cleanup failed');}throw error;}
}
