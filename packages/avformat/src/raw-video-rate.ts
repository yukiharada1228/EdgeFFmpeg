// SPDX-License-Identifier: LGPL-2.1-or-later
// Rawvideo stream-info cadence follows libavformat/demux.c tb_unreliable,
// ff_rfps_calculate and its bounded default probe at pinned commit
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8. See NOTICE-MP4-COPY.
import {rescale} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {createH264RateProbe} from './h264-rate-probe.js';
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {roundEven} from './video-output/sync.js';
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

/** get_std_framerate: the 399 standard rates in 1/(1001*12) units. */
function stdFramerate(i:number):number{if(i<360)return (i+1)*1001;i-=360;if(i<30)return (i+31)*1001*12;i-=30;if(i<3)return [80,120,240][i]!*1001*12;return [24,30,60,12,15,48][i-3]!*1000*12;}
const MAX_STD_TIMEBASES=399,INT64_MAX=(1n<<63n)-1n;
/**
 * The rates a YUV4MPEG2 stream leaves after avformat_find_stream_info (demux.c): packets are read while duration_count
 * is below fps_analyze_framecount (20, doubled for time bases above 0.5 ms, and 0 unless tb_unreliable), read_size is below probesize, and, from the third packet, max(codec_info_duration,
 * codec_info_nb_frames / avg_frame_rate) stays below max_stream_analyze_duration; codec_info_duration counts packets from
 * the third on. ff_rfps_add_frame/ff_rfps_calculate then search the standard rates, r_frame_rate falls back to the time
 * base, and av_guess_frame_rate prefers avg_frame_rate (the header rate) only below 70 fps against more than 210 fps.
 * pts are the packets' pts (duration 1 each), as yuv4_read_packet sets them.
 */
export function yuv4mpegStreamRates(rate:Rational,pts:readonly bigint[],frameBytes:number):{readonly rFrameRate:Rational;readonly decodedRate:Rational}{
 const timeBase={num:rate.den,den:rate.num},tb=Number(timeBase.num)/Number(timeBase.den),us={num:1n,den:1000000n};
 // tb_unreliable: no codec frame rate, so the stream time base decides (rates of 101 fps and more, or below 5 fps).
 const unreliable=timeBase.den>=101n*timeBase.num||timeBase.den<5n*timeBase.num,framecount=unreliable?tb>0.0005?40:20:0;
 const errors=new Float64Array(4*MAX_STD_TIMEBASES);let last:bigint|null=null,durationCount=0,durationSum=0n,durationGcd=0n,codecInfoDuration=0n,readSize=0n;
 const gcd=(a:bigint,b:bigint):bigint=>{while(b){const r=a%b;a=b;b=r;}return a;};
 const addFrame=(ts:bigint)=>{
  if(last!==null&&ts>last&&ts-last<INT64_MAX){
   const dts=Number(ts)*tb,duration=ts-last;
   for(let i=0;i<MAX_STD_TIMEBASES;i++)if(errors[MAX_STD_TIMEBASES+i]!<1e10){
    const sdts=dts*stdFramerate(i)/(1001*12);
    for(let j=0;j<2;j++){const error=sdts-Number(roundEven(sdts+j*0.5))+j*0.5;errors[j*2*MAX_STD_TIMEBASES+i]=errors[j*2*MAX_STD_TIMEBASES+i]!+error;errors[(j*2+1)*MAX_STD_TIMEBASES+i]=errors[(j*2+1)*MAX_STD_TIMEBASES+i]!+error*error;}
   }
   if(durationSum<=INT64_MAX-duration){durationCount++;durationSum+=duration;}
   if(durationCount%10===0){
    const n=durationCount;
    for(let i=0;i<MAX_STD_TIMEBASES;i++)if(errors[MAX_STD_TIMEBASES+i]!<1e10){
     const a0=errors[i]!/n,error0=errors[MAX_STD_TIMEBASES+i]!/n-a0*a0,a1=errors[2*MAX_STD_TIMEBASES+i]!/n,error1=errors[3*MAX_STD_TIMEBASES+i]!/n-a1*a1;
     if(error0>0.04&&error1>0.04){errors[MAX_STD_TIMEBASES+i]=2e10;errors[3*MAX_STD_TIMEBASES+i]=2e10;}
    }
   }
   // ignore the first 4 values, they might have some random jitter
   if(durationCount>3)durationGcd=gcd(durationGcd,duration);
  }
  last=ts;
 };
 for(let index=0;index<pts.length;index++){
  if(durationCount>=framecount||readSize>=5000000n)break;
  readSize+=BigInt(frameBytes);
  if(index>1){
   const a=rescale(codecInfoDuration,timeBase,us),b=rescale(BigInt(index),timeBase,us);
   if((a>b?a:b)>=5000000n)break;
   codecInfoDuration+=1n;
  }
  addFrame(pts[index]!);
 }
 let r:Rational={num:0n,den:1n};
 if(unreliable&&durationCount>15&&durationGcd>(timeBase.den/(500n*timeBase.num)>1n?timeBase.den/(500n*timeBase.num):1n)&&durationGcd<INT64_MAX/timeBase.num)r=reduceBoundedRational(timeBase.den,timeBase.num*durationGcd);
 if(durationCount>1&&r.num===0n&&unreliable){
  let num=0,best=0.01;const reference=1/tb;
  for(let j=0;j<MAX_STD_TIMEBASES;j++){
   const framerate=stdFramerate(j);
   if(codecInfoDuration&&Number(codecInfoDuration)*tb<(1001*11.5)/framerate)continue;
   if(!codecInfoDuration&&framerate<1001*12)continue;
   if(tb*Number(durationSum)/durationCount<(1001*12.0*0.8)/framerate)continue;
   for(let k=0;k<2;k++){const a=errors[k*2*MAX_STD_TIMEBASES+j]!/durationCount,error=errors[(k*2+1)*MAX_STD_TIMEBASES+j]!/durationCount-a*a;if(error<best&&best>0.000000001){best=error;num=framerate;}}
  }
  // do not increase frame rate by more than 1 % in order to match a standard rate.
  if(num&&num/(12*1001)<1.01*reference)r=reduceBoundedRational(BigInt(num),12n*1001n);
 }
 const rFrameRate=Object.freeze(r.num!==0n?{num:r.num,den:r.den}:{num:timeBase.den,den:timeBase.num});
 const q=(value:Rational)=>Number(value.num)/Number(value.den);
 const decodedRate=q(rate)<70&&q(rFrameRate)>210?Object.freeze({...rate}):rFrameRate;
 return Object.freeze({rFrameRate,decodedRate});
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
