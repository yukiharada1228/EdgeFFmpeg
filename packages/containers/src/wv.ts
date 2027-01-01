// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of the pinned FFmpeg 9.0.2 (commit 946fcce0) raw WavPack demuxer and muxer: libavformat/wvdec.c
// (wv_probe, wv_read_block_header, wv_read_header, wv_read_packet), wv.c (ff_wv_parse_header), wvenc.c
// (wv_write_packet, wv_write_trailer) and apetag.c (ff_ape_parse_tag, ape_tag_read_field, ff_ape_write_tag) over a
// seekable input. DSD streams, binary (cover art) APE items and ID3v1 tags are refused. See NOTICE-WAVPACK.
import type {ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import {OggDict} from './ogg/dict.js';

export class WvContainerError extends Error {
 constructor(readonly code:'invalid-data'|'unsupported'|'resource-limit'|'patch-welcome',message:string){super(message);}
}
export const WV_HEADER_SIZE=32;
const WV_BLOCK_LIMIT=1048576,WV_MONO=0x4,WV_DSD=0x80000000,WV_FLAG_INITIAL_BLOCK=1<<11,WV_FLAG_FINAL_BLOCK=1<<12;
const WV_RATES=[6000,8000,9600,11025,12000,16000,22050,24000,32000,44100,48000,64000,88200,96000,192000,-1];
const APE_TAG_FOOTER_BYTES=32,APE_TAG_HEADER_BYTES=32,APE_TAG_VERSION=2000;
const APE_TAG_FLAG_CONTAINS_HEADER=0x80000000,APE_TAG_FLAG_IS_HEADER=1<<29,APE_TAG_FLAG_IS_BINARY=1<<1;
/** WvHeader (ff_wv_parse_header). blocksize excludes the 32-byte header. */
export interface WvHeader {
 readonly blocksize:number;readonly version:number;readonly totalSamples:number;readonly blockIdx:number;readonly samples:number;
 readonly flags:number;readonly crc:number;readonly initial:boolean;readonly final:boolean;
}
const rl16=(b:Uint8Array,at:number)=>(b[at]??0)|(b[at+1]??0)<<8;
const rl32=(b:Uint8Array,at:number)=>((b[at]??0)|(b[at+1]??0)<<8|(b[at+2]??0)<<16|(b[at+3]??0)<<24)>>>0;
/** ff_wv_parse_header; null is AVERROR_INVALIDDATA. */
export function parseWvHeader(data:Uint8Array,at=0):WvHeader|null{
 if(data[at]!==0x77||data[at+1]!==0x76||data[at+2]!==0x70||data[at+3]!==0x6b)return null;
 const blocksize=rl32(data,at+4);
 if(blocksize<24||blocksize>WV_BLOCK_LIMIT)return null;
 const flags=rl32(data,at+24);
 return {blocksize:blocksize-24,version:rl16(data,at+8),totalSamples:rl32(data,at+12),blockIdx:rl32(data,at+16),samples:rl32(data,at+20),flags,crc:rl32(data,at+28),
  initial:!!(flags&WV_FLAG_INITIAL_BLOCK),final:!!(flags&WV_FLAG_FINAL_BLOCK)};
}
/** wv_probe over a probe buffer: AVPROBE_SCORE_MAX (100) or 0. */
export function probeWvBuffer(buf:Uint8Array):number{
 if(buf.length<=32)return 0;
 const size=rl32(buf,4),version=rl16(buf,8);
 return buf[0]===0x77&&buf[1]===0x76&&buf[2]===0x70&&buf[3]===0x6b&&size>=24&&size<=WV_BLOCK_LIMIT&&version>=0x402&&version<=0x410?100:0;
}
/** The probe on the input head (the first 2048-byte probe buffer decides: the score is already the maximum). */
export async function detectWv(input:ReadHandle,options:{readonly maxReadBytes:number;readonly signal?:AbortSignal}):Promise<boolean>{
 const length=Number(input.size<2048n?input.size:2048n);
 if(length<=32)return false;
 const reader=new AvioReader(input,options.maxReadBytes,options.signal);
 return probeWvBuffer(await reader.read(length))===100;
}
/** A seekable AVIOContext model: reads past the end return what exists and set eof, avio_r8/rl* return 0 there. */
export class AvioReader {
 pos=0n;eof=false;
 private cacheStart=0n;private cache:Uint8Array=new Uint8Array(0);
 constructor(private readonly input:ReadHandle,private readonly maxReadBytes:number,private readonly signal?:AbortSignal){}
 get size(){return this.input.size;}
 private async fill(offset:bigint):Promise<void>{
  this.signal?.throwIfAborted();
  const want=Number(this.input.size-offset<BigInt(this.maxReadBytes)?this.input.size-offset:BigInt(this.maxReadBytes));
  const chunk=want>0?await this.input.readAt(offset,want,this.signal):new Uint8Array(0);
  this.signal?.throwIfAborted();
  // Providers may return short reads; an empty or oversized chunk before the end is invalid.
  if(!(chunk instanceof Uint8Array)||chunk.length>want||want>0&&!chunk.length)throw new WvContainerError('invalid-data','Invalid WavPack source read');
  this.cacheStart=offset;this.cache=chunk;
 }
 /** avio_read: up to n bytes (fewer at the end of the file, which sets eof). */
 async read(n:number):Promise<Uint8Array>{
  const out=new Uint8Array(n);let filled=0;
  while(filled<n){
   if(this.pos<0n||this.pos>=this.input.size){this.eof=true;break;}
   if(this.pos<this.cacheStart||this.pos>=this.cacheStart+BigInt(this.cache.length))await this.fill(this.pos);
   const at=Number(this.pos-this.cacheStart),take=Math.min(n-filled,this.cache.length-at);
   out.set(this.cache.subarray(at,at+take),filled);filled+=take;this.pos+=BigInt(take);
  }
  return filled===n?out:out.subarray(0,filled);
 }
 async r8(){const b=await this.read(1);return b.length?b[0]!:0;}
 async rl16(){const b=await this.read(2);return b.length===2?rl16(b,0):0;}
 async rl24(){const b=await this.read(3);return b.length===3?b[0]!|b[1]!<<8|b[2]!<<16:0;}
 async rl32(){const b=await this.read(4);return b.length===4?rl32(b,0):0;}
 skip(n:number|bigint){this.pos+=BigInt(n);}
 seek(pos:bigint){this.pos=pos;this.eof=false;}
}
/** The stream the demuxer builds (wv_read_header). */
export interface WvStreamInfo {
 /** Extradata: AV_WL16 of the first audio block's version. */
 readonly version:number;
 readonly sampleRate:number;
 /** wc->chmask (the codecpar layout is av_channel_layout_from_mask of it). */
 readonly channelMask:number;
 readonly channels:number;
 /** bits_per_coded_sample: ((flags & 3) + 1) * 8. */
 readonly bitsPerCodedSample:number;
 /** st->duration, or null for the unknown 0xFFFFFFFF total. */
 readonly totalSamples:number|null;
}
export interface WvPacket {
 readonly data:Uint8Array;
 /** pkt->pts: block_idx of the last block read into the packet (1/sampleRate). */
 readonly pts:bigint;
 /** pkt->duration: that block's sample count, or null above INT32_MAX. */
 readonly duration:bigint|null;
 readonly pos:bigint;
}
/** How a packet read stopped: cleanly (AVERROR_EOF) or with a demuxer error Native logs as "Error during demuxing". */
export type WvReadEnd={readonly kind:'eof'}|{readonly kind:'error';readonly code:'invalid-data'|'patch-welcome';readonly messages:readonly string[]};
export interface WvDemuxOptions {readonly maxReadBytes:number;readonly maxPacketBytes:number;readonly signal?:AbortSignal}
export interface WvDemux {
 readonly stream:WvStreamInfo;
 /** Global metadata from the APE tag, in AVDictionary order (byte strings). */
 readonly metadata:OggDict;
 /** Messages of the header read (APE tag warnings), in order. */
 readonly messages:readonly string[];
 /** Packets in order; the return value says how reading stopped. */
 packets():AsyncGenerator<WvPacket,WvReadEnd>;
}
interface BlockState {header:WvHeader;blockHeader:Uint8Array;rate:number;chan:number;bpp:number;chmask:number;multichannel:boolean;blockParsed:boolean;pos:bigint;apetagStart:bigint}
class DemuxFailure extends Error {constructor(readonly code:'invalid-data'|'patch-welcome',readonly messages:readonly string[]){super(messages.at(-1)??'WavPack demuxer error');}}
/** wv_read_block_header; false is AVERROR_EOF. Errors throw DemuxFailure. */
async function readBlockHeader(pb:AvioReader,wc:BlockState):Promise<boolean>{
 wc.pos=pb.pos;
 // don't return bogus packets with the ape tag data
 if(wc.apetagStart&&wc.pos>=wc.apetagStart)return false;
 const head=await pb.read(WV_HEADER_SIZE);
 if(head.length!==WV_HEADER_SIZE)return false;
 const header=parseWvHeader(head);
 if(!header)throw new DemuxFailure('invalid-data',['Invalid block header.']);
 wc.header=header;wc.blockHeader=head;
 if(header.version<0x402||header.version>0x410)throw new DemuxFailure('patch-welcome',[`WV version 0x${header.version.toString(16).toUpperCase().padStart(3,'0')} is not implemented. Update your FFmpeg version to the newest one from Git. If the problem still occurs, it means that your file has a feature which has not been implemented.`]);
 // Blocks with zero samples don't contain actual audio information and should be ignored
 if(!header.samples)return true;
 const flags=header.flags;
 if(flags&WV_DSD)throw new WvContainerError('unsupported','WavPack DSD (ID_DSD_BLOCK) streams are not implemented');
 let rate=WV_RATES[(flags>>>23)&0xf]!,chan=1+(flags&WV_MONO?0:1),chmask=flags&WV_MONO?0x4:0x3;
 const bpp=((flags&3)+1)<<3;
 wc.multichannel=!(header.initial&&header.final);
 if(wc.multichannel){chan=wc.chan;chmask=wc.chmask;}
 if((rate===-1||!chan)&&!wc.blockParsed){
  const blockEnd=pb.pos+BigInt(header.blocksize);
  while(pb.pos<blockEnd&&!pb.eof){
   const id=await pb.r8();
   let size=id&0x80?await pb.rl24():await pb.r8();
   size<<=1;
   if(id&0x40)size--;
   switch(id&0x3f){
    case 0xd:
     if(size<=1)throw new DemuxFailure('invalid-data',['Insufficient channel information']);
     chan=await pb.r8();
     switch(size-2){
      case 0:chmask=await pb.r8();break;
      case 1:chmask=await pb.rl16();break;
      case 2:chmask=await pb.rl24();break;
      case 3:chmask=await pb.rl32();break;
      case 4:pb.skip(1);chan|=(await pb.r8()&0xf)<<8;chan+=1;chmask=await pb.rl24();break;
      case 5:pb.skip(1);chan|=(await pb.r8()&0xf)<<8;chan+=1;chmask=await pb.rl32();break;
      default:throw new DemuxFailure('invalid-data',[`Invalid channel info size ${size}`]);
     }
     break;
    case 0xe:throw new WvContainerError('unsupported','WavPack DSD (ID_DSD_BLOCK) streams are not implemented');
    case 0x27:rate=await pb.rl24();break;
    default:pb.skip(size);
   }
   if(id&0x40)pb.skip(1);
  }
  if(rate===-1||rate>=2147483647)throw new DemuxFailure('invalid-data',['Cannot determine custom sampling rate']);
  pb.seek(blockEnd-BigInt(header.blocksize));
 }
 if(!wc.bpp)wc.bpp=bpp;
 if(!wc.chan)wc.chan=chan;
 if(!wc.chmask)wc.chmask=chmask;
 if(!wc.rate)wc.rate=rate;
 if(flags&&bpp!==wc.bpp)throw new DemuxFailure('invalid-data',[`Bits per sample differ, this block: ${bpp}, header block: ${wc.bpp}`]);
 if(flags&&!wc.multichannel&&chan!==wc.chan)throw new DemuxFailure('invalid-data',[`Channels differ, this block: ${chan}, header block: ${wc.chan}`]);
 if(flags&&rate!==-1&&rate!==wc.rate)throw new DemuxFailure('invalid-data',[`Sampling rate differ, this block: ${rate}, header block: ${wc.rate}`]);
 return true;
}
/** ff_ape_parse_tag: the tag start (0 without a tag) and its text items; binary items are refused. */
export async function parseApeTag(pb:AvioReader,metadata:OggDict,messages:string[]):Promise<bigint>{
 const fileSize=pb.size;
 if(fileSize<BigInt(APE_TAG_FOOTER_BYTES))return 0n;
 pb.seek(fileSize-BigInt(APE_TAG_FOOTER_BYTES));
 const preamble=await pb.read(8);
 if(preamble.length!==8||String.fromCharCode(...preamble)!=='APETAGEX')return 0n;
 const version=await pb.rl32();
 if(version>APE_TAG_VERSION){messages.push(`Unsupported tag version. (>=${APE_TAG_VERSION})`);return 0n;}
 let tagBytes=await pb.rl32();
 if(((tagBytes-APE_TAG_FOOTER_BYTES)>>>0)>1024*1024*16){messages.push('Tag size is way too big');return 0n;}
 if(BigInt(tagBytes)>fileSize-BigInt(APE_TAG_FOOTER_BYTES)){messages.push(`Invalid tag size ${tagBytes}.`);return 0n;}
 const fields=await pb.rl32();
 if(fields>65536){messages.push(`Too many tag fields (${fields})`);return 0n;}
 const flags=await pb.rl32();
 if(flags&APE_TAG_FLAG_IS_HEADER){messages.push('APE Tag is a header');return 0n;}
 pb.seek(fileSize-BigInt(tagBytes));
 if(flags&APE_TAG_FLAG_CONTAINS_HEADER)tagBytes+=APE_TAG_HEADER_BYTES;
 const tagStart=fileSize-BigInt(tagBytes);
 for(let i=0;i<fields;i++){
  // ape_tag_read_field
  const size=await pb.rl32(),itemFlags=await pb.rl32();
  let key='',c=0,i2=0;
  for(;i2<1023;i2++){c=await pb.r8();if(c<0x20||c>0x7e)break;key+=String.fromCharCode(c);}
  if(c!==0){messages.push(`Invalid APE tag key '${key}'.`);break;}
  if(size>0x7fffffff-64){messages.push('APE tag size too large.');break;}
  if(itemFlags&APE_TAG_FLAG_IS_BINARY)throw new WvContainerError('unsupported',`Binary APE tag items (cover art or attachments such as '${key}') are not implemented`);
  const value=await pb.read(size);
  // av_dict_set stores a C string: the value ends at its first NUL.
  let end=value.indexOf(0);if(end<0)end=value.length;
  let text='';for(let k=0;k<end;k++)text+=String.fromCharCode(value[k]!);
  metadata.set(key,text);
 }
 return tagStart;
}
/** wv_read_header over a seekable input; packets() is wv_read_packet until EOF or an error. */
export async function openWvDemux(input:ReadHandle,options:WvDemuxOptions):Promise<WvDemux>{
 const pb=new AvioReader(input,Math.max(1,options.maxReadBytes),options.signal),messages:string[]=[];
 const wc:BlockState={header:null as unknown as WvHeader,blockHeader:new Uint8Array(0),rate:0,chan:0,bpp:0,chmask:0,multichannel:false,blockParsed:false,pos:0n,apetagStart:0n};
 const fail=(error:unknown):never=>{
  if(error instanceof DemuxFailure)throw new WvContainerError(error.code,error.messages.at(-1)!);
  throw error;
 };
 try{
  for(;;){
   if(!await readBlockHeader(pb,wc))throw new WvContainerError('invalid-data','Invalid data found when processing input (no WavPack audio block)');
   if(!wc.header.samples)pb.skip(wc.header.blocksize);else break;
  }
 }catch(error){fail(error);}
 const first=wc.header,stream:WvStreamInfo=Object.freeze({version:first.version,sampleRate:wc.rate,channelMask:wc.chmask,channels:popcount(wc.chmask),bitsPerCodedSample:wc.bpp,totalSamples:first.totalSamples!==0xffffffff?first.totalSamples:null});
 const metadata=new OggDict(),cur=pb.pos;
 wc.apetagStart=await parseApeTag(pb,metadata,messages);
 if(!metadata.entries.length&&input.size>=128n){
  pb.seek(input.size-128n);const tag=await pb.read(3);
  if(tag.length===3&&tag[0]===0x54&&tag[1]===0x41&&tag[2]===0x47)throw new WvContainerError('unsupported','WavPack files with an ID3v1 tag are not implemented');
 }
 pb.seek(cur);
 async function* packets():AsyncGenerator<WvPacket,WvReadEnd>{
  try{
   for(;;){
    if(pb.eof)return {kind:'eof'};
    if(wc.blockParsed&&!await readBlockHeader(pb,wc))return {kind:'eof'};
    const pos=wc.pos;
    if(wc.header.blocksize+WV_HEADER_SIZE>options.maxPacketBytes)throw new WvContainerError('resource-limit','WavPack packet exceeds the buffer budget');
    const parts:Uint8Array[]=[wc.blockHeader];let size=WV_HEADER_SIZE;
    // ffio_read_size: a short first body is AVERROR_INVALIDDATA (later blocks use avio_read: AVERROR_EOF).
    const body=await pb.read(wc.header.blocksize);
    if(body.length!==wc.header.blocksize)return {kind:'error',code:'invalid-data',messages:[]};
    parts.push(body);size+=body.length;
    while(!(wc.header.flags&WV_FLAG_FINAL_BLOCK)){
     if(!await readBlockHeader(pb,wc))return {kind:'eof'};
     if(size+WV_HEADER_SIZE+wc.header.blocksize>options.maxPacketBytes)throw new WvContainerError('resource-limit','WavPack packet exceeds the buffer budget');
     const more=await pb.read(wc.header.blocksize);
     if(more.length!==wc.header.blocksize)return {kind:'eof'};
     parts.push(wc.blockHeader,more);size+=WV_HEADER_SIZE+more.length;
    }
    const data=new Uint8Array(size);let at=0;for(const part of parts){data.set(part,at);at+=part.length;}
    wc.blockParsed=true;
    const samples=wc.header.samples;
    yield {data,pts:BigInt(wc.header.blockIdx),duration:samples>0x7fffffff?null:BigInt(samples),pos};
   }
  }catch(error){
   if(error instanceof DemuxFailure)return {kind:'error',code:error.code,messages:error.messages};
   throw error;
  }
 }
 return {stream,metadata,messages,packets};
}
function popcount(mask:number):number{let n=0;for(let m=mask>>>0;m;m>>>=1)n+=m&1;return n;}

export interface WvMuxOptions {readonly maxWriteBytes:number;readonly signal?:AbortSignal;
 /** Output "metadata" in AVDictionary order, written as the trailing APE tag (ff_ape_write_tag). */
 readonly metadata:readonly (readonly [string,string])[]}
/**
 * wv_write_packet and wv_write_trailer over a sequential output: the packets are counted first (the sum of the first
 * block's sample count of each packet), so the total written at byte 12 of the first block by the seekable trailer is
 * known before the first byte, then the APE tag follows. packets must yield the same sequence each time it is called.
 */
export async function muxWv(output:WriteHandle,packets:()=>AsyncIterable<Uint8Array>,options:WvMuxOptions):Promise<void>{
 const {maxWriteBytes,signal}=options;
 try{
  let samples=0n;
  for await(const packet of packets()){
   const header=packet.length>=WV_HEADER_SIZE?parseWvHeader(packet):null;
   if(!header)throw new WvContainerError('invalid-data','Invalid WavPack packet.');
   samples+=BigInt(header.samples);
  }
  const tag=apeTag(options.metadata);
  const write=async(bytes:Uint8Array)=>{for(let at=0;at<bytes.length;at+=maxWriteBytes){signal?.throwIfAborted();await output.write(bytes.slice(at,Math.min(bytes.length,at+maxWriteBytes)));}};
  let first=true;
  for await(const packet of packets()){
   if(first&&samples&&samples<0xffffffffn){const patched=packet.slice();new DataView(patched.buffer).setUint32(12,Number(samples),true);await write(patched);}
   else await write(packet);
   first=false;
  }
  if(tag)await write(tag);
  signal?.throwIfAborted();await output.commit();
 }catch(error){try{await output.abort(error);}catch{}throw error;}
}
/** ff_ape_write_tag: header, items (value length, flags 0, key NUL, value) and footer; null without items. */
export function apeTag(metadata:readonly (readonly [string,string])[]):Uint8Array|null{
 const items:number[]=[];let count=0;
 for(const [key,value] of metadata){
  // string_is_ascii: every key byte in 0x20..0x7e.
  if(![...key].every(ch=>ch.charCodeAt(0)>=0x20&&ch.charCodeAt(0)<=0x7e))continue;
  const len=value.length;
  items.push(len&255,len>>8&255,len>>16&255,len>>>24&255,0,0,0,0);
  for(const ch of key)items.push(ch.charCodeAt(0));items.push(0);
  for(let i=0;i<value.length;i++)items.push(value.charCodeAt(i)&255);
  count++;
 }
 if(!count)return null;
 const size=items.length+APE_TAG_FOOTER_BYTES,out=new Uint8Array(APE_TAG_HEADER_BYTES+items.length+APE_TAG_FOOTER_BYTES),view=new DataView(out.buffer);
 const block=(at:number,flags:number)=>{out.set([0x41,0x50,0x45,0x54,0x41,0x47,0x45,0x58],at);view.setUint32(at+8,APE_TAG_VERSION,true);view.setUint32(at+12,size,true);view.setUint32(at+16,count,true);view.setUint32(at+20,flags>>>0,true);};
 block(0,APE_TAG_FLAG_CONTAINS_HEADER|APE_TAG_FLAG_IS_HEADER);
 out.set(items,APE_TAG_HEADER_BYTES);
 block(APE_TAG_HEADER_BYTES+items.length,APE_TAG_FLAG_CONTAINS_HEADER);
 return out;
}
/** mkv_reformat_wavpack: each block's 32-byte header reduced to samples (initial block), flags, crc and, in multi-block
 * packets, the block size; null is a malformed packet (AVERROR_INVALIDDATA). */
export function matroskaWavpackBlock(packet:Uint8Array):Uint8Array|null{
 const parts:Uint8Array[]=[];let at=0,size=0;
 while(packet.length-at>=WV_HEADER_SIZE){
  const header=parseWvHeader(packet,at);if(!header)return null;
  at+=WV_HEADER_SIZE;
  if(packet.length-at<header.blocksize)return null;
  const head=new Uint8Array(4*(header.initial?1:0)+8+4*(header.initial&&header.final?0:1)),view=new DataView(head.buffer);let h=0;
  if(header.initial){view.setUint32(h,header.samples,true);h+=4;}
  view.setUint32(h,header.flags,true);view.setUint32(h+4,header.crc,true);h+=8;
  if(!(header.initial&&header.final))view.setUint32(h,header.blocksize,true);
  parts.push(head,packet.subarray(at,at+header.blocksize));size+=head.length+header.blocksize;
  at+=header.blocksize;
 }
 const out=new Uint8Array(size);let o=0;for(const part of parts){out.set(part,o);o+=part.length;}
 return out;
}
