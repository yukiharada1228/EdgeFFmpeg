import type {ReadHandle} from '@edge-ffmpeg/core';
import {openWav} from '@edge-ffmpeg/containers';import type {WavInfo} from '@edge-ffmpeg/containers';
/** Detach on cancellation while observing eventual provider rejection. */
export function waitImaWavIo<T>(pending:PromiseLike<T>,signal:AbortSignal):Promise<T>{return new Promise((resolve,reject)=>{const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});void Promise.resolve(pending).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});if(signal.aborted){signal.removeEventListener('abort',abort);abort();}});}
/** Probe only RIFF chunk headers and the format prefix (IMA ADPCM tag 0x11, Microsoft ADPCM tag 0x02 or Yamaha ADPCM tag 0x20). Full validation remains
 * in the container reader. Never fetch compressed payload while dispatching. */
export async function probeImaWav(source:ReadHandle,signal:AbortSignal,maxReadBytes:number):Promise<WavInfo|null>{
 const size=source.size,readAt=source.readAt.bind(source);source=Object.freeze({size,readAt:(at:bigint,length:number)=>waitImaWavIo(readAt(at,length,signal),signal)});
 async function read(offset:bigint,length:number){const bytes=new Uint8Array(length);let at=0;while(at<length){signal.throwIfAborted();const count=Math.min(length-at,maxReadBytes),part=await source.readAt(offset+BigInt(at),count,signal);signal.throwIfAborted();if(!part.length||part.length>count)return null;bytes.set(part,at);at+=part.length;}return bytes;}
 if(source.size<12n)return null;const header=await read(0n,12);if(!header)return null;
 const text=(b:Uint8Array,at=0)=>String.fromCharCode(...b.subarray(at,at+4));
 if(text(header)!=='RIFF'||text(header,8)!=='WAVE')return null;
 const end=BigInt(new DataView(header.buffer).getUint32(4,true))+8n;if(end>source.size||end<12n)return null;
 let offset=12n;
 for(let chunks=0;chunks<4096&&offset+8n<=end;chunks++){
  const h=await read(offset,8);if(!h)return null;const length=new DataView(h.buffer).getUint32(4,true),payload=offset+8n,next=payload+BigInt(length)+BigInt(length&1);if(next>end)return null;
  if(text(h)==='fmt '){if(length<16)return null;const f=await read(payload,Math.min(length,40));if(!f)return null;const v=new DataView(f.buffer),tag=v.getUint16(0,true);const coded=(value:number)=>value===17||value===2||value===0x20;if(!coded(tag)&&!(tag===65534&&length>=40&&coded(v.getUint32(24,true))))return null;return (await openWav(source,{maxReadBytes,signal})).info;}
  if(text(h)==='data')return null;offset=next;
 }
 return null;
}
