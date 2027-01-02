// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned libavutil/mathematics.c av_rescale_delta and
// fftools/ffmpeg_mux.c mux_fixup_ts. See ../../NOTICE-MP4-MUX.
import {Mp4Error} from './boxes.js';
/**
 * Stateful sample clock used by Native audio streamcopy with coarse timestamps:
 * av_rescale_delta(in_tb, ts, {1, sampleRate}, frameSamples, &last, out_tb). The
 * output time base defaults to {1, sampleRate} (the MP4 audio track clock); the
 * ismv muxer's 10 MHz track clock passes it explicitly.
 */
export function createAacCopyClock(input:{readonly num:bigint;readonly den:bigint},sampleRate:number,frameSamples:number,output?:{readonly num:bigint;readonly den:bigint}) {
 if(input.num<=0n||input.den<=0n||!Number.isSafeInteger(sampleRate)||sampleRate<=0||!Number.isSafeInteger(frameSamples)||frameSamples<0)throw new Mp4Error('invalid-data','Invalid AAC copy clock');
 if(output&&(output.num<=0n||output.den<=0n))throw new Mp4Error('invalid-data','Invalid AAC copy output clock');
 const rate=BigInt(sampleRate),out=output??{num:1n,den:rate},frame=BigInt(frameSamples),max=(1n<<63n)-1n;
 // av_rescale_rnd(a, b, c, rnd) on exact integers.
 const divide=(n:bigint,d:bigint,mode:'down'|'up'|'near')=>{const q=n/d,r=n%d;if(r===0n)return q;if(mode==='down')return n<0n?q-1n:q;if(mode==='up')return n<0n?q:q+1n;const twice=2n*(r<0n?-r:r);return twice>=d?(n<0n?q-1n:q+1n):q;};
 // av_rescale_q(ts, in, fs) and av_rescale_q(ts, in, out) / av_rescale_q(ts, fs, out).
 const toFs=(ts:bigint,mode:'down'|'up'|'near')=>divide(ts*input.num*rate,input.den,mode);
 const toOut=(ts:bigint)=>divide(ts*input.num*out.den,input.den*out.num,'near');
 const fsToOut=(ts:bigint)=>divide(ts*out.den,rate*out.num,'near');
 const coarse=input.num*out.den<=out.num*input.den;
 let last:bigint|null=null;
 return (timestamp:bigint):bigint=>{
  if(timestamp< -max||timestamp>max)throw new Mp4Error('invalid-data','Invalid AAC copy timestamp');
  let result:bigint;
  const simple=()=>{last=toFs(timestamp,'near')+frame;return toOut(timestamp);};
  if(last===null||frame===0n||coarse)result=simple();
  else {
   const a=toFs(2n*timestamp-1n,'down')>>1n,b=(toFs(2n*timestamp+1n,'up')+1n)>>1n;
   if(last<2n*a-b||last>2n*b-a)result=simple();
   else {const current=last<a?a:last>b?b:last;last=current+frame;result=fsToOut(current);}
  }
  const after=last as bigint|null;if(result< -max||result>max||after===null||after< -max||after>max)throw new Mp4Error('invalid-data','AAC copy timestamp overflow');
  return result;
 };
}
