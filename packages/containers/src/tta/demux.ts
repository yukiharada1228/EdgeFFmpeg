// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of libavformat/tta.c (tta_probe, tta_read_header, tta_read_packet, tta_read_seek), the
// ff_id3v1_read/ff_ape_parse_tag presence checks and ape_tag_read_field (pinned FFmpeg 946fcce0). See NOTICE-TTA.
import type {ReadHandle} from '@edge-ffmpeg/core';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {ttaCrc32,ttaCrcUpdate} from '@edge-ffmpeg/avcodec';

/** Native demuxer failures carry the pinned ffmpeg exit status (AVERROR_INVALIDDATA 183, AVERROR(EINVAL) 234). */
export class TtaDemuxError extends Error {
 constructor(readonly code:'invalid-data'|'invalid-argument'|'unsupported'|'resource-limit',message:string,readonly exitCode:number){super(message);}
}
export interface TtaApeItem {readonly key:string;readonly value:string}
/** Tags the pinned demuxer would export as global or stream metadata. Only a text APEv2 footer tag is parsed. */
export interface TtaTagInfo {
 /** A trailing 128-byte block starting with "TAG" (ff_id3v1_read parses it into metadata). */
 readonly id3v1:boolean;
 /** Text items of an APEv2 footer tag, in file order; null when ff_ape_parse_tag finds no usable tag. */
 readonly ape:readonly TtaApeItem[]|null;
 /** The APE tag holds binary (attachment/cover) items, which Native turns into extra streams. */
 readonly apeBinary:boolean;
}
export interface TtaDemuxInfo {
 readonly container:'tta';
 /** The 22-byte TTA1 header, copied to codecpar->extradata. */
 readonly extradata:Uint8Array;
 readonly format:number;readonly channels:number;readonly bitsPerCodedSample:number;readonly sampleRate:number;
 readonly durationSamples:bigint;readonly frameSize:number;readonly lastFrameSize:number;readonly totalFrames:number;
 /** Absolute position of the first frame (header, seek table and its CRC precede it). */
 readonly dataOffset:bigint;
 /** Seek table frame sizes (index entry sizes). */
 readonly frameSizes:Uint32Array;
 readonly tags:TtaTagInfo;
}
export interface TtaDemuxOptions {readonly maxReadBytes:number;readonly maxTableBytes:number;readonly signal?:AbortSignal}
export interface TtaDemuxInput {
 readonly info:TtaDemuxInfo;
 /** tta_read_packet from frame `startFrame`: dts = index timestamp (pts follows dts), duration frame_size except the last. */
 packets(startFrame?:number,maxPacketBytes?:number):AsyncIterable<MediaPacket>;
 /** Absolute file position of a frame (index entry pos). */
 framePosition(frame:number):bigint;
}
const invalid=(message:string):never=>{throw new TtaDemuxError('invalid-data',message,183);};
const rl16=(b:Uint8Array,at:number)=>b[at]!|b[at+1]!<<8,rl32=(b:Uint8Array,at:number)=>(b[at]!|b[at+1]!<<8|b[at+2]!<<16|b[at+3]!<<24)>>>0;
/** tta_probe on the first probe bytes (at least 14). */
export function probeTta(bytes:Uint8Array):boolean{
 return bytes.length>=14&&rl32(bytes,0)===0x31415454&&(rl16(bytes,4)===1||rl16(bytes,4)===2)&&rl16(bytes,6)>0&&rl16(bytes,8)>0&&rl32(bytes,10)>0;
}
/** ID3v2 prefix (FF_INFMT_FLAG_ID3V2_AUTO skips and parses it before read_header). */
export function hasTtaId3v2(bytes:Uint8Array):boolean{return bytes.length>=3&&bytes[0]===0x49&&bytes[1]===0x44&&bytes[2]===0x33;}
async function readExact(input:ReadHandle,offset:bigint,length:number,maxReadBytes:number,signal?:AbortSignal):Promise<Uint8Array|null>{
 if(offset<0n||offset+BigInt(length)>input.size)return null;
 const out=new Uint8Array(length);let filled=0;
 while(filled<length){
  signal?.throwIfAborted();
  const requested=Math.min(length-filled,maxReadBytes),chunk=await input.readAt(offset+BigInt(filled),requested,signal);signal?.throwIfAborted();
  if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>requested)throw new TtaDemuxError('invalid-data','Unexpected TTA read length',183);
  out.set(chunk,filled);filled+=chunk.length;
 }
 return out;
}
/** ff_ape_parse_tag with ape_tag_read_field: only the footer at end of file is examined; header tags are ignored. */
async function readApeTag(input:ReadHandle,maxReadBytes:number,maxTableBytes:number,signal?:AbortSignal):Promise<{items:TtaApeItem[]|null;binary:boolean}>{
 const size=input.size;if(size<32n)return {items:null,binary:false};
 const footer=await readExact(input,size-32n,32,maxReadBytes,signal);
 if(!footer||String.fromCharCode(...footer.subarray(0,8))!=='APETAGEX')return {items:null,binary:false};
 const version=rl32(footer,8),tagBytes=rl32(footer,12),fields=rl32(footer,16),flags=rl32(footer,20);
 if(version>2000||((tagBytes-32)>>>0)>16777216||BigInt(tagBytes)>size-32n||fields>65536||flags&(1<<29))return {items:null,binary:false};
 const body=size-BigInt(tagBytes),length=tagBytes;
 if(length>maxTableBytes)throw new TtaDemuxError('resource-limit','TTA APE tag exceeds the metadata budget',1);
 const bytes=await readExact(input,body,length,maxReadBytes,signal)??new Uint8Array(0);
 const items:TtaApeItem[]=[];let at=0,binary=false;
 // avio reads past the buffer return zeros, like the C reader at end of file.
 const byte=(n:number)=>n<bytes.length?bytes[n]!:0;
 for(let field=0;field<fields;field++){
  const valueSize=(byte(at)|byte(at+1)<<8|byte(at+2)<<16|byte(at+3)<<24)>>>0,itemFlags=(byte(at+4)|byte(at+5)<<8|byte(at+6)<<16|byte(at+7)<<24)>>>0;at+=8;
  let key='',c=0,i=0;
  for(;i<1023;i++){c=byte(at++);if(c<0x20||c>0x7e)break;key+=String.fromCharCode(c);}
  if(c!==0)break;
  if(valueSize>0x7fffffff-64)break;
  if(itemFlags&2){binary=true;break;}
  const end=Math.min(at+valueSize,bytes.length);
  let value='';for(let n=at;n<end;n++){const v=bytes[n]!;if(v===0)break;value+=String.fromCharCode(v);}
  items.push(Object.freeze({key,value}));at+=valueSize;
 }
 return {items,binary};
}
/** Finite seekable TTA input. The seek table is held in memory (4 bytes per frame, bounded by maxTableBytes). */
export async function openTta(input:ReadHandle,options:TtaDemuxOptions):Promise<TtaDemuxInput>{
 const {maxReadBytes,maxTableBytes,signal}=options;signal?.throwIfAborted();
 input=Object.freeze({size:input.size,readAt:input.readAt.bind(input)});
 if(!Number.isSafeInteger(maxReadBytes)||maxReadBytes<1||!Number.isSafeInteger(maxTableBytes)||maxTableBytes<1)throw new TtaDemuxError('resource-limit','Invalid TTA read limits',1);
 const prefix=await readExact(input,0n,Math.min(Number(input.size<22n?input.size:22n),22),maxReadBytes,signal)??new Uint8Array(0);
 if(hasTtaId3v2(prefix))throw new TtaDemuxError('unsupported','TTA input with an ID3v2 tag is not supported',1);
 const id3v1=input.size>128n?(await readExact(input,input.size-128n,3,maxReadBytes,signal)):null;
 if(prefix.length<22)invalid('Invalid data found when processing input');
 const header=prefix;
 if(rl32(header,0)!==0x31415454)invalid('Invalid data found when processing input');
 const format=rl16(header,4),channels=rl16(header,6),bitsPerCodedSample=rl16(header,8),sampleRate=rl32(header,10)|0;
 if(sampleRate<=0||sampleRate>1000000)invalid('nonsense samplerate');
 const nbSamples=rl32(header,14);
 if(!nbSamples)invalid('invalid number of samples');
 if(ttaCrc32(header,0,18)!==rl32(header,18))invalid('Header CRC error');
 const frameSize=Math.trunc(sampleRate*256/245);
 let lastFrameSize=nbSamples%frameSize;if(!lastFrameSize)lastFrameSize=frameSize;
 const totalFrames=Math.trunc(nbSamples/frameSize)+(lastFrameSize<frameSize?1:0);
 if(totalFrames>=Math.trunc((0x7fffffff-4)/4)||totalFrames<=0)invalid(`totalframes ${totalFrames} invalid`);
 const tableBytes=4*totalFrames+4;
 if(tableBytes>maxTableBytes)throw new TtaDemuxError('resource-limit','TTA seek table exceeds the metadata budget',1);
 const table=await readExact(input,22n,tableBytes,maxReadBytes,signal);
 if(!table)invalid('Invalid data found when processing input');
 const frameSizes=new Uint32Array(totalFrames);
 for(let i=0;i<totalFrames;i++){
  const size=rl32(table!,4*i);
  // av_add_index_entry refuses sizes above 0x3FFFFFFF with AVERROR(EINVAL).
  if(size>0x3fffffff)throw new TtaDemuxError('invalid-argument','Invalid argument',234);
  frameSizes[i]=size;
 }
 if((ttaCrcUpdate(0xffffffff,table!,0,4*totalFrames)^0xffffffff)>>>0!==rl32(table!,4*totalFrames))invalid('Seek table CRC error');
 const dataOffset=22n+BigInt(tableBytes);
 const ape=await readApeTag(input,maxReadBytes,maxTableBytes,signal);
 const extradata=header.slice(0,22);
 const info:TtaDemuxInfo=Object.freeze({container:'tta' as const,extradata,format,channels,bitsPerCodedSample,sampleRate,durationSamples:BigInt(nbSamples),frameSize,lastFrameSize,totalFrames,dataOffset,frameSizes,
  tags:Object.freeze({id3v1:id3v1!==null&&id3v1[0]===0x54&&id3v1[1]===0x41&&id3v1[2]===0x47,ape:ape.items?Object.freeze(ape.items):null,apeBinary:ape.binary})});
 const positions:bigint[]=[];{let at=dataOffset;for(let i=0;i<totalFrames;i++){positions.push(at);at+=BigInt(frameSizes[i]!);}}
 const timeBase=Object.freeze({num:1n,den:BigInt(sampleRate)});
 return Object.freeze({info,
  framePosition(frame:number){const position=positions[frame];if(position===undefined)throw new RangeError('TTA frame index out of range');return position;},
  async *packets(startFrame=0,maxPacketBytes=0x3fffffff){
   if(!Number.isSafeInteger(startFrame)||startFrame<0||startFrame>totalFrames)throw new RangeError('TTA start frame out of range');
   for(let frame=startFrame;frame<totalFrames;frame++){
    signal?.throwIfAborted();
    const size=frameSizes[frame]!,position=positions[frame]!;
    if(size>maxPacketBytes)throw new TtaDemuxError('resource-limit','TTA frame exceeds the packet budget',1);
    // av_get_packet returns a short packet at end of file; a damaged stream is refused rather than decoded.
    const data=await readExact(input,position,size,maxReadBytes,signal);
    if(!data)throw new TtaDemuxError('unsupported','Truncated TTA frame data is not supported',1);
    const dts=BigInt(frame)*BigInt(frameSize);
    yield {streamIndex:0,data,pts:dts,dts,duration:BigInt(frame===totalFrames-1?lastFrameSize:frameSize),timeBase,flags:1};
   }
  }
 });
}
/** av_index_search_timestamp(AVSEEK_FLAG_BACKWARD) over the uniform index: the last frame starting at or before
 * `timestamp`; -1 before the first entry (tta_read_seek then fails). */
export function ttaSeekFrame(info:Pick<TtaDemuxInfo,'frameSize'|'totalFrames'>,timestamp:bigint):number{
 if(timestamp<0n)return -1;
 const frame=timestamp/BigInt(info.frameSize);
 return Number(frame>=BigInt(info.totalFrames)?BigInt(info.totalFrames-1):frame);
}
