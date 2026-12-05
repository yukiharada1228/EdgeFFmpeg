/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Bounded default FLAC binary seek adaptation of pinned libavformat/seek.c
 * (Fabrice Bellard, Michael Niedermayer). No fast-seek table/index policy.
 * See ../../NOTICE-FLAC-PARSER.
 */
import {readFlacSeekTimestamp} from './seek-timestamp.js';
import type {FlacSeekTimestamp} from './seek-timestamp.js';
import type {FlacRangeSource,FlacDiscoveryOptions} from './types.js';
export interface FlacSeekOptions extends Omit<FlacDiscoveryOptions,'startOffset'|'allowInputGaps'> {readonly dataOffset?:bigint;readonly maxLookups?:number;readonly maxParserCalls?:number;readonly maxTotalReadBytes:bigint}
/** The ordinary FLAC demuxer does not populate a seektable index without fastseek.
 * A failed timestamp lookup leaves Native at physical EOF; null preserves that
 * failure rather than inventing a sample-accurate seek or returning to zero.
 */
export async function seekFlacTimestamp(source:FlacRangeSource,target:bigint,options:FlacSeekOptions):Promise<FlacSeekTimestamp|null>{
 options=Object.freeze({...options});
 const {signal,dataOffset=0n,maxLookups=256,maxTotalReadBytes}=options;
 if(typeof dataOffset!=='bigint'||dataOffset<0n||dataOffset>source.size||typeof target!=='bigint'||target<-(1n<<63n)||target>(1n<<63n)-1n||!Number.isSafeInteger(maxLookups)||maxLookups<1||typeof maxTotalReadBytes!=='bigint'||maxTotalReadBytes<0n)throw RangeError('Invalid FLAC seek bounds');
 const size=source.size,readAt=source.readAt.bind(source);let calls=0,readBytes=0n;
 const reader:FlacRangeSource={size,async readAt(at,n,abort){signal.throwIfAborted();if(readBytes+BigInt(n)>maxTotalReadBytes)throw RangeError('FLAC seek read budget exceeded');const bytes=await readAt(at,n,abort);signal.throwIfAborted();if(!(bytes instanceof Uint8Array)||bytes.length<1||bytes.length>n)throw Error('Invalid FLAC seek provider read');readBytes+=BigInt(bytes.length);return bytes;}};
 const lookup=async(position:bigint)=>{signal.throwIfAborted();if(calls++>=maxLookups)throw RangeError('FLAC seek lookup budget exceeded');const result=await readFlacSeekTimestamp(reader,position,options);if(result&&(result.position<0n||result.position>size))throw Error('FLAC seek parser position outside source');return result;};
 let min=await lookup(dataOffset);if(!min)return null;if(min.timestamp>=target)return min;
 let step=1024n,pos=size-1n,limit:bigint,last:FlacSeekTimestamp|null;
 do{limit=pos;pos=pos>step?pos-step:0n;last=await lookup(pos);step*=2n;}while(!last&&2n*limit>step);
 if(!last)return null;
 for(;;){const next=await lookup(last.position+1n);if(!next)break;if(next.position<=last.position)throw Error('Nonadvancing FLAC last timestamp');last=next;if(next.position>=size)break;}
 if(last.timestamp<=target)return last;
 let max=last;limit=max.position;let unchanged=0;
 while(min.position<limit){
  signal.throwIfAborted();if(min.timestamp>=max.timestamp)throw Error('Invalid FLAC seek timestamp interval');
  let position:bigint;
  if(unchanged===0){const numerator=(target-min.timestamp)*(max.position-min.position),denominator=max.timestamp-min.timestamp;position=(numerator+denominator/2n)/denominator+min.position-(max.position-limit);}
  else if(unchanged===1)position=(min.position+limit)>>1n;
  else position=min.position;
  if(position<=min.position)position=min.position+1n;else if(position>limit)position=limit;
  const start=position,value=await lookup(position);if(!value)return null;
  unchanged=value.position===max.position?unchanged+1:0;
  if(target<=value.timestamp){limit=start-1n;max=value;}
  if(target>=value.timestamp)min=value;
 }
 return min;
}
