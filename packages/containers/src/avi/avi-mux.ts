// SPDX-License-Identifier: LGPL-2.1-or-later
// Sequential writer for the scoped port of libavformat/avienc.c (pinned FFmpeg 946fcce0). See ../../NOTICE-AVI.
// Native writes the header, patches its counters in avi_write_trailer and seeks; here every counter is
// planned before the first byte, so the output is written once, front to back, and never seeks.
import type {WriteHandle} from '@edge-ffmpeg/core';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {AviError,aviChunkBytes,aviChunkHeader,aviHeader,aviIndexEntry,aviIndexHeader,aviKeyFlag,aviMaxRiffSize,aviMoviListOffset,aviReshuffleRgb,aviStoredFrameBytes} from './avi-header.js';
import type {AviStream,AviStreamCounts,AviVideoStream} from './avi-header.js';
/** One planned movi chunk. Empty chunks are write_skip_frames' placeholders for skipped video frames. */
export interface AviChunk {readonly size:number;readonly flags:number}
/** A re-iterable chunk sequence: iterated once for the counters and once more for idx1. */
export interface AviChunkPlan {chunks():Iterable<AviChunk>}
export interface AviWriteOptions {readonly bitexact:boolean;readonly software:string;readonly durationUs:bigint|null;readonly maxWriteBytes:number;readonly signal?:AbortSignal}
export interface AviPlanTotals {readonly counts:AviStreamCounts;readonly moviBytes:bigint;readonly entries:bigint}
/** The trailer's counters for a plan, refusing what would need an OpenDML AVIX segment. */
export function aviPlanTotals(stream:AviStream,plan:AviChunkPlan,headerBytes:number):AviPlanTotals{
  let packets=0n,audioBytes=0n,maxSize=0,moviBytes=0n;
  for(const chunk of plan.chunks()){
    if(!Number.isSafeInteger(chunk.size)||chunk.size<0||chunk.size>0x7fffffff)throw new AviError('invalid-data','Invalid AVI chunk size');
    // avi_write_packet_internal checks avio_tell(pb) - riff_start > AVI_MAX_RIFF_SIZE before every chunk.
    if(BigInt(headerBytes-8)+moviBytes>aviMaxRiffSize)throw new AviError('unsupported','AVI output beyond 1 GiB needs an OpenDML AVIX segment, which is not implemented');
    packets++;moviBytes+=aviChunkBytes(chunk.size);if(chunk.size>maxSize)maxSize=chunk.size;if(stream.type==='audio')audioBytes+=BigInt(chunk.size);
  }
  return {counts:{packets,audioBytes,maxSize},moviBytes,entries:packets};
}
/** Planned header size: the header never depends on the counters' values, only on the stream and options. */
function headerFor(stream:AviStream,plan:AviChunkPlan,options:AviWriteOptions):Uint8Array{
  const probe=aviHeader(stream,{packets:0n,audioBytes:0n,maxSize:0},{bitexact:options.bitexact,software:options.software,durationUs:options.durationUs,moviBytes:0n,entries:0n});
  const totals=aviPlanTotals(stream,plan,probe.length);
  return aviHeader(stream,totals.counts,{bitexact:options.bitexact,software:options.software,durationUs:options.durationUs,moviBytes:totals.moviBytes,entries:totals.entries});
}
/** Validates the header (geometry, sizes, master index) without opening an output. */
export function validateAviPlan(stream:AviStream,plan:AviChunkPlan,options:Omit<AviWriteOptions,'maxWriteBytes'|'signal'>):void{headerFor(stream,plan,{...options,maxWriteBytes:1});}
/**
 * Sequential AVI writer for a planned chunk sequence. chunkStart/data/chunkEnd must follow the plan exactly;
 * finish writes idx1 and commits. Any failure aborts the output once.
 */
export class AviWriter {
  #iterator:Iterator<AviChunk>|null=null;#current:AviChunk|null=null;#filled=0;#position=0n;#movi=0n;#aborted=false;#started=false;
  constructor(readonly output:WriteHandle,readonly stream:AviStream,readonly plan:AviChunkPlan,readonly options:AviWriteOptions){
    if(!Number.isSafeInteger(options.maxWriteBytes)||options.maxWriteBytes<1)throw new AviError('resource-limit','Invalid AVI write budget');
  }
  async #write(data:Uint8Array){const {maxWriteBytes,signal}=this.options;for(let offset=0;offset<data.length;offset+=maxWriteBytes){signal?.throwIfAborted();await this.output.write(data.subarray(offset,offset+maxWriteBytes));signal?.throwIfAborted();}this.#position+=BigInt(data.length);}
  async begin(){
    if(this.#started)throw new AviError('invalid-data','AVI writer already started');this.#started=true;
    const header=headerFor(this.stream,this.plan,this.options);this.#movi=aviMoviListOffset(header.length);
    await this.#write(header);this.#iterator=this.plan.chunks()[Symbol.iterator]();
  }
  /** Opens the next planned chunk; size must match the plan. */
  async chunkStart(size:number){
    if(!this.#iterator||this.#current)throw new AviError('invalid-data','AVI chunk out of order');
    const next=this.#iterator.next();if(next.done||next.value.size!==size)throw new AviError('invalid-data','AVI chunk does not match its plan');
    this.#current=next.value;this.#filled=0;await this.#write(aviChunkHeader(this.stream,size));
  }
  async data(piece:Uint8Array){
    if(!this.#current||this.#filled+piece.length>this.#current.size)throw new AviError('invalid-data','AVI chunk payload exceeds its plan');
    await this.#write(piece);this.#filled+=piece.length;
  }
  async chunkEnd(){
    const current=this.#current;if(!current||this.#filled!==current.size)throw new AviError('invalid-data','Incomplete AVI chunk payload');
    if(current.size&1)await this.#write(new Uint8Array(1));this.#current=null;
  }
  get pendingBytes(){return this.#current?this.#current.size-this.#filled:0;}
  async finish(){
    if(!this.#iterator||this.#current||!this.#iterator.next().done)throw new AviError('invalid-data','AVI chunk count does not match its plan');
    let entries=0n;for(const chunk of this.plan.chunks())if(chunk)entries++;
    await this.#write(aviIndexHeader(entries));
    let position=4n;
    for(const chunk of this.plan.chunks()){await this.#write(aviIndexEntry(this.stream,chunk.flags,position,chunk.size));position+=aviChunkBytes(chunk.size);}
    if(this.#movi+position!==this.#position-8n-16n*entries)throw new AviError('invalid-data','AVI layout mismatch');
    this.options.signal?.throwIfAborted();await this.output.commit();
  }
  async abort(error:unknown){if(this.#aborted)return;this.#aborted=true;await this.output.abort(error);}
}
/** Runs body with the writer, aborting the output once on any failure. */
export async function withAviWriter(writer:AviWriter,body:(writer:AviWriter)=>Promise<void>):Promise<void>{
  try{await writer.begin();await body(writer);await writer.finish();}
  catch(error){try{await writer.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'AVI output and abort failed');}throw error;}
}
/** A plan over a fixed list of chunks. */
export const aviListPlan=(chunks:readonly AviChunk[]):AviChunkPlan=>({chunks:()=>chunks});
/** Video packet in the muxer time base (strh scale/rate). */
export interface AviVideoPacket {readonly data:Uint8Array;readonly dts:bigint|null;readonly duration:bigint;readonly key:boolean}
/**
 * avi_write_packet's write_skip_frames for video (block_align 0): before a packet whose dts runs ahead of the
 * written count, and at the trailer up to the last dts + duration, empty chunks fill the gap once one packet exists.
 * The callback receives every chunk in file order; null data marks a placeholder.
 */
export function aviVideoChunks(packets:Iterable<AviVideoPacket>,stream:AviVideoStream,frameBytes:number|null,emit:(chunk:AviChunk,data:Uint8Array|null)=>void):void{
  let count=0n,lastDts:bigint|null=null;
  const skip=(dts:bigint|null)=>{
    if(dts===null)return;
    while(dts>count&&count>0n){if(dts-count>60000n)throw new AviError('invalid-data',`Too large number of skipped frames ${dts-count} > 60000`);emit({size:0,flags:0},null);count++;}
  };
  for(const packet of packets){
    skip(packet.dts);
    if(frameBytes!==null&&packet.data.length!==frameBytes)throw new AviError('invalid-data','Invalid rawvideo packet size for AVI output');
    const stored=aviStoredFrameBytes(stream,packet.data.length);
    if(packet.dts!==null)lastDts=packet.dts+packet.duration;
    emit({size:stored,flags:packet.key?aviKeyFlag:0},packet.data);count++;
  }
  skip(lastDts);
}
/** Writes a whole video stream from packets already in memory (the synchronized paths, whose frame count is not known ahead); frameBytes is null for coded packets. */
export async function muxAviVideoPackets(output:WriteHandle,stream:AviVideoStream,frameBytes:number|null,packets:readonly AviVideoPacket[],options:AviWriteOptions):Promise<void>{
  const chunks:AviChunk[]=[],payloads:(Uint8Array|null)[]=[];
  try{aviVideoChunks(packets,stream,frameBytes,(chunk,data)=>{chunks.push(chunk);payloads.push(data);});}
  catch(error){try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'AVI output and abort failed');}throw error;}
  const writer=new AviWriter(output,stream,aviListPlan(chunks),options);
  await withAviWriter(writer,async()=>{for(let index=0;index<chunks.length;index++){const data=payloads[index];await writer.chunkStart(chunks[index]!.size);if(data){await writer.data(aviReshuffleRgb(stream,data));payloads[index]=null;}await writer.chunkEnd();}});
}
/**
 * Streams a video whose packet timing is known before the first frame (the plain rawvideo path): the plan comes from
 * the timestamps alone and every packet is checked against it as it arrives.
 */
export async function muxAviVideoPlanned(output:WriteHandle,stream:AviVideoStream,frameBytes:number,timing:readonly {readonly dts:bigint;readonly duration:bigint;readonly key?:boolean}[],packets:AsyncIterable<MediaPacket>,options:AviWriteOptions):Promise<void>{
  const empty=new Uint8Array(frameBytes),chunks:AviChunk[]=[];
  try{aviVideoChunks(timing.map(entry=>({data:empty,dts:entry.dts,duration:entry.duration,key:entry.key??true})),stream,frameBytes,chunk=>{chunks.push(chunk);});}
  catch(error){try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'AVI output and abort failed');}throw error;}
  const writer=new AviWriter(output,stream,aviListPlan(chunks),options);
  await withAviWriter(writer,async()=>{
    let index=0,frame=0;
    for await(const packet of packets){
      options.signal?.throwIfAborted();
      while(index<chunks.length&&chunks[index]!.size===0){await writer.chunkStart(0);await writer.chunkEnd();index++;}
      const expected=timing[frame];
      if(!expected||index>=chunks.length||packet.data.length!==frameBytes||packet.flags!==((expected.key??true)?1:0)||packet.dts===null||packet.dts*packet.timeBase.num*BigInt(stream.timeBase.den)!==expected.dts*packet.timeBase.den*BigInt(stream.timeBase.num))throw new AviError('invalid-data','AVI video packet does not match its plan');
      const data=aviReshuffleRgb(stream,packet.data);await writer.chunkStart(data.length);await writer.data(data);await writer.chunkEnd();index++;frame++;
    }
    while(index<chunks.length&&chunks[index]!.size===0){await writer.chunkStart(0);await writer.chunkEnd();index++;}
    if(frame!==timing.length)throw new AviError('invalid-data','AVI video frame count does not match its plan');
  });
}
