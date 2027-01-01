// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of pinned FFmpeg 9.0.2 libavformat/ac3dec.c (ac3_eac3_probe for
// the ac3 and eac3 demuxers), format.c/demux.c probe-size retry rules,
// rawdec.c (raw_packet_size 1024 partial reads feeding the full AC-3/E-AC-3
// parser) and rawenc.c (the ac3 and eac3 muxers, both ff_raw_write_packet).
// See NOTICE-AC3, NOTICE-EAC3 and COPYING.LGPLv2.1.
import type {ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import {Ac3Parser,ac3HeaderFrame,crc16Ansi} from '@edge-ffmpeg/avcodec';
export class Ac3ContainerError extends Error {
  readonly code:'invalid-data'|'resource-limit';
  constructor(code:'invalid-data'|'resource-limit',message:string){super(message);this.code=code;}
}
/** AVPROBE_SCORE_EXTENSION and AVPROBE_SCORE_RETRY. */
const SCORE_EXTENSION=50,SCORE_RETRY=25,PROBE_BUF_MIN=2048,PROBE_BUF_MAX=1<<20;
export interface Ac3ProbeResult {readonly codec:'ac3'|'eac3';readonly score:number}
/** ac3_eac3_probe over one probe buffer (zero padding past its end). score is for the detected codec. */
export function probeAc3Buffer(buf:Uint8Array):Ac3ProbeResult{
  let maxFrames=0,firstFrames=0,eac3=false;
  const end=buf.length,at=(i:number)=>i<end?buf[i]!:0,memo=[new Map<number,number>(),new Map<number,number>()];
  // Frames counted from b2 onwards: the inner loop of ac3_eac3_probe depends only on b2 and the byte order of the chain start.
  const count=(start:number,swapped:boolean):number=>{
    const seen:number[]=[],cache=memo[swapped?1:0]!;let b2=start,frames=0;
    for(;b2<end;frames++){
      const hit=cache.get(b2);if(hit!==undefined){frames+=hit;break;}
      seen.push(b2);
      if(at(b2)===0x01&&at(b2+1)===0x10){if(b2+16>end)break;b2+=16;}
      let header:Uint8Array;
      if(swapped){header=new Uint8Array(8);for(let i=0;i<8;i+=2){header[i]=at(b2+i+1);header[i+1]=at(b2+i);}}
      else header=buf.subarray(b2,Math.min(end,b2+32));
      const parsed=ac3HeaderFrame(header);
      if(!parsed||b2+parsed.frameSize>end)break;
      let crc:number;
      if(swapped){const frame=new Uint8Array(parsed.frameSize);for(let i=0;i<parsed.frameSize;i+=2){frame[i]=at(b2+i+1);frame[i+1]=at(b2+i);}crc=crc16Ansi(frame,2,parsed.frameSize);}
      else crc=crc16Ansi(buf,b2+2,b2+parsed.frameSize);
      if(crc)break;
      if(parsed.bitstreamId>10)eac3=true;
      b2+=parsed.frameSize;
    }
    // seen[k] starts a chain of frames-k frames.
    for(let k=0;k<seen.length;k++)cache.set(seen[k]!,frames-k);
    return frames;
  };
  for(let b=0;b<end;b++){
    if(b>0&&!(at(b)===0x0b&&at(b+1)===0x77)&&!(at(b)===0x77&&at(b+1)===0x0b))continue;
    const frames=count(b,at(b)===0x77&&at(b+1)===0x0b);
    maxFrames=Math.max(maxFrames,frames);
    if(b===0)firstFrames=frames;
  }
  const score=firstFrames>=7?SCORE_EXTENSION+2:maxFrames>200?SCORE_EXTENSION:maxFrames>=4?SCORE_EXTENSION/2:maxFrames>=1?1:0;
  return {codec:eac3?'eac3':'ac3',score};
}
async function readFully(input:ReadHandle,offset:bigint,length:number,maxReadBytes:number,signal?:AbortSignal):Promise<Uint8Array>{
  const out=new Uint8Array(length);let filled=0;
  while(filled<length){
    signal?.throwIfAborted();
    const want=Math.min(maxReadBytes,length-filled),chunk=await input.readAt(offset+BigInt(filled),want,signal);
    signal?.throwIfAborted();
    if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>want)throw new Ac3ContainerError('invalid-data','Invalid raw AC-3 source read');
    out.set(chunk,filled);filled+=chunk.length;
  }
  return out;
}
export interface Ac3DetectOptions {readonly maxReadBytes:number;readonly signal?:AbortSignal}
/** av_probe_input_buffer2 for an undeclared input, restricted to the raw AC-3/E-AC-3 probe:
 * probe sizes double from 2048 while the score stays at or below AVPROBE_SCORE_RETRY, and
 * the whole input is accepted with any positive score once it is exhausted (EOF). Only inputs
 * that begin with a syncword are claimed; null leaves detection to other formats. */
export async function detectRawAc3(input:ReadHandle,options:Ac3DetectOptions):Promise<Ac3ProbeResult|null>{
  const {maxReadBytes,signal}=options;
  if(input.size<2n)return null;
  const head=await readFully(input,0n,2,maxReadBytes,signal);
  if(!(head[0]===0x0b&&head[1]===0x77)&&!(head[0]===0x77&&head[1]===0x0b))return null;
  for(let size=PROBE_BUF_MIN;;size=Math.min(size*2,Math.max(PROBE_BUF_MAX,size+1))){
    const eof=BigInt(size)>=input.size,last=eof||size>=PROBE_BUF_MAX,length=Number(eof?input.size:BigInt(size));
    const result=probeAc3Buffer(await readFully(input,0n,length,maxReadBytes,signal));
    if(result.score>(last?0:SCORE_RETRY))return result;
    if(last)return null;
  }
}
export interface RawAc3ReadOptions {
  readonly maxReadBytes:number;readonly signal?:AbortSignal;readonly maxFrameBytes:number;
  /** Called after the packets of each demuxer read (one 1024-byte chunk, then the EOF flush) have been yielded. */
  readonly onReadEnd?:()=>void;
}
/** ff_raw_read_partial_packet (raw_packet_size 1024) through the AC-3 parser; yields every parser output packet. */
export async function* readRawAc3Packets(input:ReadHandle,options:RawAc3ReadOptions):AsyncGenerator<Uint8Array>{
  const {maxReadBytes,signal,maxFrameBytes}=options,parser=new Ac3Parser();
  const check=(frame:Uint8Array)=>{if(frame.length>maxFrameBytes)throw new Ac3ContainerError('resource-limit','Raw AC-3 parser packet exceeds the buffer budget');return frame;};
  for(let offset=0n;offset<input.size;){
    const length=Number(input.size-offset<1024n?input.size-offset:1024n),chunk=await readFully(input,offset,length,Math.min(maxReadBytes,1024),signal);offset+=BigInt(length);
    for(const frame of parser.push(chunk))yield check(frame);
    options.onReadEnd?.();
  }
  for(const frame of parser.flush())yield check(frame);
  options.onReadEnd?.();
}
export interface RawAc3MuxOptions {readonly maxWriteBytes:number;readonly signal?:AbortSignal}
/** ff_raw_write_packet: packets concatenated, no header or trailer (AVFMT_NOTIMESTAMPS). Commits on success, aborts on failure. */
export async function muxRawAc3(output:WriteHandle,packets:AsyncIterable<Uint8Array>,options:RawAc3MuxOptions):Promise<void>{
  const {maxWriteBytes,signal}=options;
  try{
    for await(const packet of packets){
      for(let at=0;at<packet.length;at+=maxWriteBytes){signal?.throwIfAborted();await output.write(packet.slice(at,Math.min(packet.length,at+maxWriteBytes)));}
    }
    signal?.throwIfAborted();await output.commit();
  }catch(error){try{await output.abort(error);}catch{}throw error;}
}
