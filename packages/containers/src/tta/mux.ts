// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of libavformat/ttaenc.c (tta_init, tta_write_header/packet/trailer) and apetag.c ff_ape_write_tag
// (pinned FFmpeg 946fcce0). See NOTICE-TTA.
import type {WriteHandle} from '@edge-ffmpeg/core';
import {ttaCrc32,ttaCrcUpdate} from '@edge-ffmpeg/avcodec';

export class TtaMuxError extends Error {
 constructor(readonly code:'invalid-data'|'invalid-argument'|'resource-limit',message:string,readonly exitCode:number){super(message);}
}
export interface TtaMuxParameters {
 /** The header's format field: AV_RL16(extradata + 4) when extradata is present (stream copy), else 1. */
 readonly format:number;readonly channels:number;
 /** par->bits_per_raw_sample (the encoder's 8/16/24, or the decoder's value on stream copy). */
 readonly bitsPerRawSample:number;readonly sampleRate:number;
}
/** One queued packet as tta_write_packet sees it. */
export interface TtaMuxFrame {readonly size:number;readonly duration:number}
export interface TtaMuxOptions {
 readonly maxWriteBytes:number;readonly signal?:AbortSignal;
 /** s->metadata in dictionary order (the muxer's "encoder" entry last unless it replaced an input key). */
 readonly metadata?:readonly (readonly [string,string])[];
}
/** tta_init: refusals raised before the header is written. */
export function validateTtaMux(parameters:TtaMuxParameters,extradataBytes:number|null=null):void{
 if(extradataBytes!==null&&extradataBytes<22)throw new TtaMuxError('invalid-data','Invalid TTA extradata',183);
 if(!Number.isInteger(parameters.sampleRate)||parameters.sampleRate>0x7fffff)throw new TtaMuxError('invalid-argument','Sample rate too large',234);
 for(const value of [parameters.format,parameters.channels,parameters.bitsPerRawSample])if(!Number.isInteger(value)||value<0||value>65535)throw new TtaMuxError('invalid-argument','Invalid TTA header field',234);
 if(parameters.sampleRate<0)throw new TtaMuxError('invalid-argument','Invalid TTA sample rate',234);
}
/** The frame durations tta_write_packet accepts: at most one frame differs from frame_size. Returns nb_samples (uint32). */
export function planTtaMux(parameters:TtaMuxParameters,frames:readonly TtaMuxFrame[]):number{
 validateTtaMux(parameters);
 const frameSize=Math.trunc(parameters.sampleRate*256/245);let samples=0,last=0;
 for(const frame of frames){
  if(!Number.isSafeInteger(frame.size)||frame.size<0||frame.size>0x7fffffff||!Number.isSafeInteger(frame.duration)||frame.duration<0)throw new TtaMuxError('invalid-argument','Invalid TTA frame',234);
  samples=(samples+frame.duration)>>>0;
  if(frame.duration!==frameSize){if(last)throw new TtaMuxError('invalid-data','Invalid frame durations',183);last++;}
 }
 return samples;
}
function apeTag(metadata:readonly (readonly [string,string])[]):Uint8Array{
 const encoder=new TextEncoder(),items:Uint8Array[]=[];
 for(const [key,value] of metadata){
  // string_is_ascii: keys outside 0x20..0x7e are skipped with a warning.
  if(![...key].every(c=>c.charCodeAt(0)>=0x20&&c.charCodeAt(0)<=0x7e))continue;
  const v=encoder.encode(value),k=encoder.encode(key),item=new Uint8Array(8+k.length+1+v.length),view=new DataView(item.buffer);
  view.setUint32(0,v.length,true);view.setUint32(4,0,true);item.set(k,8);item.set(v,8+k.length+1);items.push(item);
 }
 if(!items.length)return new Uint8Array(0);
 const body=items.reduce((sum,item)=>sum+item.length,0),size=body+32,out=new Uint8Array(32+body+32),view=new DataView(out.buffer);
 const preamble=(at:number,flags:number)=>{out.set([0x41,0x50,0x45,0x54,0x41,0x47,0x45,0x58],at);view.setUint32(at+8,2000,true);view.setUint32(at+12,size,true);view.setUint32(at+16,items.length,true);view.setUint32(at+20,flags>>>0,true);};
 preamble(0,0xa0000000);let at=32;for(const item of items){out.set(item,at);at+=item.length;}preamble(at,0x80000000);
 return out;
}
/** Known-size sequential TTA output: header, nb_samples and CRC, seek table and CRC, queued packets, then an APEv2
 * tag of the metadata. `frames` must describe `packets` exactly; the bytes are identical to Native's queued muxer. */
export async function muxTta(output:WriteHandle,parameters:TtaMuxParameters,frames:readonly TtaMuxFrame[],packets:AsyncIterable<Uint8Array>,options:TtaMuxOptions):Promise<void>{
 let abortAttempted=false;
 try{
  const stable={...parameters},plan=frames.map(frame=>({...frame})),{maxWriteBytes,signal}=options;
  if(!Number.isSafeInteger(maxWriteBytes)||maxWriteBytes<1)throw new TtaMuxError('resource-limit','Invalid TTA write budget',1);
  const samples=planTtaMux(stable,plan);
  const write=async(bytes:Uint8Array)=>{for(let at=0;at<bytes.length;at+=maxWriteBytes){signal?.throwIfAborted();await output.write(bytes.slice(at,Math.min(bytes.length,at+maxWriteBytes)));}};
  const header=new Uint8Array(22),view=new DataView(header.buffer);
  header.set([0x54,0x54,0x41,0x31]);view.setUint16(4,stable.format,true);view.setUint16(6,stable.channels,true);view.setUint16(8,stable.bitsPerRawSample,true);view.setUint32(10,stable.sampleRate>>>0,true);view.setUint32(14,samples,true);
  view.setUint32(18,ttaCrc32(header,0,18),true);
  await write(header);
  // The seek table is written in bounded pieces while its CRC accumulates.
  let crc=0xffffffff;const piece=new Uint8Array(Math.max(4,Math.min(4096,maxWriteBytes-(maxWriteBytes%4)||4)));let fill=0;
  for(const frame of plan){new DataView(piece.buffer).setUint32(fill,frame.size,true);fill+=4;if(fill===piece.length){crc=ttaCrcUpdate(crc,piece,0,fill);await write(piece.slice(0,fill));fill=0;}}
  crc=ttaCrcUpdate(crc,piece,0,fill);if(fill)await write(piece.slice(0,fill));
  const trailer=new Uint8Array(4);new DataView(trailer.buffer).setUint32(0,(crc^0xffffffff)>>>0,true);await write(trailer);
  let index=0;
  for await(const packet of packets){
   signal?.throwIfAborted();
   const expected=plan[index++];
   if(!expected||!(packet instanceof Uint8Array)||packet.length!==expected.size)throw new TtaMuxError('invalid-data','TTA packet does not match the planned seek table',1);
   await write(packet);
  }
  if(index!==plan.length)throw new TtaMuxError('invalid-data','TTA packet does not match the planned seek table',1);
  await write(apeTag(options.metadata??[]));
  signal?.throwIfAborted();
  await output.commit();
 }catch(error){
  if(!abortAttempted){abortAttempted=true;try{await output.abort(error);}catch{/* the original failure is reported */}}
  throw error;
 }
}
