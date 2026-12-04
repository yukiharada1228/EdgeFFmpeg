// SPDX-License-Identifier: LGPL-2.1-or-later
// Rawvideo stream-info cadence follows libavformat/demux.c tb_unreliable,
// ff_rfps_calculate and its bounded default probe at pinned commit
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8. See NOTICE-MP4-COPY.
import {rescale} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {createH264RateProbe} from './h264-rate-probe.js';
export const rawVideoRateProbeBytes=4*399*Float64Array.BYTES_PER_ELEMENT;
export function needsRawVideoRateProbe(rate:Rational):boolean{return rate.num<5n*rate.den||rate.num>=101n*rate.den;}
/** Raw packets initially have no duration when their timebase is <= 1ms. */
export function rawVideoDemuxDuration(rate:Rational):bigint{return rate.den*1000n>rate.num?1n:0n;}
/** Decoder/filter cadence is distinct from the raw demux timestamp clock.
 * Tight rawvideo packet timestamps are known from the declared layout; the
 * constant-size probe is simulated without caching or reading media payloads.
 */
export function rawVideoDecodedRate(rate:Rational,frames:bigint,frameBytes:number):Rational{
 if(!needsRawVideoRateProbe(rate))return rate;
 const timeBase={num:rate.den,den:rate.num},probe=createH264RateProbe(timeBase),duration=rawVideoDemuxDuration(rate);
 for(let i=0n;i<frames&&i<42n;i++){
  if(i*BigInt(frameBytes)>=5000000n)break;
  if(i>1n&&rescale(i,timeBase,{num:1n,den:1000000n})>=5000000n)break;
  probe.feed(i,duration);
 }
 return probe.finish({num:0n,den:1n},{num:0n,den:1n},null);
}

/** Packets buffered by default raw stream-info analysis before a failed seek.
 * Native accumulates codec_info_duration after the first two packets; include
 * the packet that crosses the analyzed-duration boundary. */
export function rawVideoProbeFrames(rate:Rational,total:bigint,frameBytes:number):bigint{
 if(typeof total!=='bigint'||total<0n||typeof rate.num!=='bigint'||typeof rate.den!=='bigint'||rate.num<=0n||rate.den<=0n||!Number.isSafeInteger(frameBytes)||frameBytes<1)throw new RangeError('Invalid raw stream-info bounds');
 const limit=needsRawVideoRateProbe(rate)?(rate.num>=2000n*rate.den?21n:41n):1n,timeBase={num:rate.den,den:rate.num};let frames=0n;
 while(frames<total&&frames<limit&&frames*BigInt(frameBytes)<5000000n){const index=frames++;if(index>1n&&rescale(index-2n,timeBase,{num:1n,den:1000000n})>=5000000n)break;}
 return frames;
}
