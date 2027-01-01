// SPDX-License-Identifier: LGPL-2.1-or-later
// GIF framing ported from pinned FFmpeg libavcodec/gif_parser.c and the
// ff_combine_frame / parse_packet duration rules (libavcodec/parser.c,
// libavformat/demux.c); demuxer header scan, probes and read sizes from
// libavformat/gifdec.c and img2dec.c (gif_pipe). See NOTICE-GIF-STREAM.
import type {ReadHandle} from '@edge-ffmpeg/core';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
export class GifStreamError extends Error {}
/** Range reads may return short chunks; gather exactly length bytes (length never crosses EOF here). */
export async function readGifRange(input:ReadHandle,offset:bigint,length:number,signal?:AbortSignal):Promise<Uint8Array>{
 const out=new Uint8Array(length);let filled=0;
 while(filled<length){signal?.throwIfAborted();const chunk=await input.readAt(offset+BigInt(filled),length-filled,signal);signal?.throwIfAborted();if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>length-filled)throw new GifStreamError('Invalid GIF range read');out.set(chunk,filled);filled+=chunk.length;}
 return out;
}
const GIF_TRAILER=0x3b,GIF_EXTENSION_INTRODUCER=0x21,GIF_IMAGE_SEPARATOR=0x2c,GIF_GCE_EXT_LABEL=0xf9,GIF_COM_EXT_LABEL=0xfe,GIF_APP_EXT_LABEL=0xff;
const GIF_HEADER=1,GIF_EXTENSION=2,GIF_EXTENSION_BLOCK=3,GIF_IMAGE=4,GIF_IMAGE_BLOCK=5;
/** gifdec.c GIF_PACKET_SIZE and the img2dec.c pipe read size without -frame_size. */
export const GIF_DEMUXER_READ_BYTES=1024,GIF_PIPE_READ_BYTES=4096;
const signatureAt=(data:Uint8Array,at:number,end:number)=>end-at>=6&&data[at]===0x47&&data[at+1]===0x49&&data[at+2]===0x46&&data[at+3]===0x38&&(data[at+4]===0x37||data[at+4]===0x39)&&data[at+5]===0x61;
/** read_probe of the gif demuxer (AVPROBE_SCORE_MAX) or gif_pipe (AVPROBE_SCORE_MAX - 1). */
export function probeGifData(data:Uint8Array,format:'gif'|'gif_pipe'):number{
 // AVProbeData buffers are zero padded; short inputs fail on the zero dimensions.
 const byte=(at:number)=>at<data.length?data[at]!:0;
 if(!signatureAt(data,0,data.length))return 0;
 if(!(byte(6)|(byte(7)<<8))||!(byte(8)|(byte(9)<<8)))return 0;
 return format==='gif'?100:99;
}
export interface GifParsedFrame {readonly data:Uint8Array;readonly duration:number;readonly keyFrame:boolean;
 /** frame_offset (AVSTREAM_PARSE_FULL_RAW position) and parser->pos (AVSTREAM_PARSE_FULL, null for -1). */
 readonly offset:bigint;readonly pos:bigint|null}
/** GIFParseContext with the ff_combine_frame buffer. Chunk boundaries are the demuxer packets:
 * the signature memcmp reads zero padding past a chunk, so a straddling signature is not found. */
export class GifParser {
 private foundSig=0;private foundStart=0;private foundEnd=0;private index=0;private state=0;private gctFlag=0;private gctSize=0;private blockSize=0;private etype=0;private delay=0;private keyframe=0;
 private pending:Uint8Array[]=[];private pendingBytes=0;
 // AVCodecParserContext offsets and the AV_PARSER_PTS_NB packet descriptor ring (zero-initialized).
 private frameOffset=0n;private nextFrameOffset=0n;private curOffset=0n;private fetchedOffset=false;private fetchTimestamp=true;private pos:bigint|null=null;
 private readonly ring=Array.from({length:4},()=>({offset:0n,end:0n,pos:0n}));private ringIndex=0;
 constructor(private readonly maxPacketBytes=2147483647){}
 private findFrameEnd(buf:Uint8Array,start:number,end:number):number{
  let next=-1;
  for(let index=start;index<end;index++){
   const byte=buf[index]!;
   if(!this.state){
    if(signatureAt(buf,index,end)){this.state=GIF_HEADER;this.foundSig++;this.keyframe=1;}
    else if(byte===GIF_EXTENSION_INTRODUCER){this.state=GIF_EXTENSION;this.foundStart=1;}
    else if(byte===GIF_IMAGE_SEPARATOR){
     if(this.state!==GIF_EXTENSION_BLOCK&&this.foundStart&&this.foundEnd&&this.foundSig){next=index-start;this.foundStart=1;this.foundEnd=0;this.index=0;this.gctFlag=0;this.gctSize=0;this.state=GIF_IMAGE;break;}
     this.state=GIF_IMAGE;
    }else if(byte===GIF_TRAILER){this.state=0;this.foundEnd=1;this.foundSig=0;}
    else this.foundSig=0;
   }
   if(this.state===GIF_HEADER){
    if(this.index===10){this.gctFlag=byte&0x80?1:0;this.gctSize=3*(1<<((byte&0x07)+1));}
    if(this.index>=12+this.gctFlag*this.gctSize){this.state=0;this.index=0;this.gctFlag=0;this.gctSize=0;continue;}
    this.index++;
   }else if(this.state===GIF_EXTENSION){
    if(this.foundStart&&this.foundEnd&&this.foundSig){next=index-start;this.foundStart=0;this.foundEnd=0;this.index=0;this.gctFlag=0;this.gctSize=0;this.state=0;break;}
    if(this.index===1)this.etype=byte;
    if(this.index>=2){this.blockSize=byte;this.index=0;this.state=GIF_EXTENSION_BLOCK;continue;}
    this.index++;
   }else if(this.state===GIF_IMAGE_BLOCK){
    if(!this.index)this.blockSize=byte;
    if(this.index>=this.blockSize){this.index=0;if(!this.blockSize){this.state=0;this.foundEnd=1;}continue;}
    this.index++;
   }else if(this.state===GIF_EXTENSION_BLOCK){
    if(this.etype===GIF_GCE_EXT_LABEL){if(this.index===0)this.delay=0;if(this.index>=1&&this.index<=2)this.delay|=byte<<(8*(this.index-1));}
    if(this.index>=this.blockSize){this.blockSize=byte;this.index=0;if(!this.blockSize)this.state=0;continue;}
    this.index++;
   }else if(this.state===GIF_IMAGE){
    if(this.index===9){this.gctFlag=byte&0x80?1:0;this.gctSize=3*(1<<((byte&0x07)+1));}
    if(this.index>=10+this.gctFlag*this.gctSize){this.state=GIF_IMAGE_BLOCK;this.index=0;this.gctFlag=0;this.gctSize=0;continue;}
    this.index++;
   }
  }
  return next;
 }
 private emit(tail:Uint8Array):GifParsedFrame{
  const data=new Uint8Array(this.pendingBytes+tail.length);let at=0;for(const part of this.pending){data.set(part,at);at+=part.length;}data.set(tail,at);
  this.pending=[];this.pendingBytes=0;
  // gif_parse: duration = delay ? delay : 10 and key_frame, then keyframe = 0.
  const frame={data,duration:this.delay?this.delay:10,keyFrame:this.keyframe!==0,offset:this.frameOffset,pos:this.pos};this.keyframe=0;return frame;
 }
 /** ff_fetch_timestamp(s, 0, 0, 0): the raw-packet position used by AVSTREAM_PARSE_FULL demuxers. */
 private fetch(){
  this.pos=null;
  for(let i=0;i<4;i++){
   const slot=this.ring[i]!;
   if(this.curOffset>=slot.offset&&(this.frameOffset<slot.offset||(!this.frameOffset&&!this.nextFrameOffset))&&slot.end){this.pos=slot.pos;if(this.curOffset<slot.end)break;}
  }
 }
 /** One av_parser_parse2 call; returns the consumed length and the output frame, if any. */
 private parse2(chunk:Uint8Array,start:number,pos:bigint):{index:number;frame:GifParsedFrame|null}{
  const size=chunk.length-start;
  if(!this.fetchedOffset){this.nextFrameOffset=this.curOffset=pos;this.fetchedOffset=true;}
  if(size&&this.curOffset+BigInt(size)!==this.ring[this.ringIndex]!.end){this.ringIndex=(this.ringIndex+1)&3;this.ring[this.ringIndex]={offset:this.curOffset,end:this.curOffset+BigInt(size),pos};}
  if(this.fetchTimestamp){this.fetchTimestamp=false;this.fetch();}
  const next=size?this.findFrameEnd(chunk,start,chunk.length):-1;
  let index:number,frame:GifParsedFrame|null=null;
  if(next<0&&size){
   // ff_combine_frame buffers and gif_parse returns buf_size without touching duration/key_frame.
   if(this.pendingBytes+size>this.maxPacketBytes)throw new GifStreamError('GIF packet exceeds the packet budget');
   this.pending.push(chunk.slice(start));this.pendingBytes+=size;index=size;
  }else{
   const length=next<0?0:next;
   if(this.pendingBytes+length>this.maxPacketBytes)throw new GifStreamError('GIF packet exceeds the packet budget');
   const emitted=this.emit(chunk.subarray(start,start+length));index=length;
   if(emitted.data.length){this.frameOffset=this.nextFrameOffset;this.nextFrameOffset=this.curOffset+BigInt(index);this.fetchTimestamp=true;frame={...emitted,offset:this.frameOffset};}
  }
  this.curOffset+=BigInt(index);return {index,frame};
 }
 /** parse_packet over one demuxer packet at byte position pos: every completed frame, in order. */
 push(chunk:Uint8Array,pos:bigint=this.curOffset):GifParsedFrame[]{
  const frames:GifParsedFrame[]=[];let start=0;
  while(start<chunk.length){const {index,frame}=this.parse2(chunk,start,pos);if(frame)frames.push(frame);start+=index;}
  return frames;
 }
 /** EOF flush: the remaining bytes form the last frame. */
 flush():GifParsedFrame|null{return this.parse2(new Uint8Array(0),0,this.curOffset).frame;}
}
export interface GifHeaderInfo {
 readonly dataOffset:bigint;readonly width:number;readonly height:number;
 readonly nbFrames:bigint;readonly duration:bigint;readonly sampleAspectRatio:Rational|null;
 readonly avgFrameRate:Rational;readonly comment:string|null;readonly loopCount:number;
}
export interface GifHeaderOptions {readonly defaultDelay:number;readonly maxReadBytes:number;readonly signal?:AbortSignal}
/** AVIOContext position/EOF model over a finite seekable ReadHandle. */
class ByteReader {
 private page:Uint8Array=new Uint8Array(0);private pageStart=0n;pos=0n;eof=false;
 constructor(private readonly input:ReadHandle,private readonly pageBytes:number,private readonly signal?:AbortSignal){}
 private async load(at:bigint){const length=Number(this.input.size-at<BigInt(this.pageBytes)?this.input.size-at:BigInt(this.pageBytes));this.page=await readGifRange(this.input,at,length,this.signal);this.pageStart=at;}
 async r8():Promise<number>{if(this.pos>=this.input.size){this.eof=true;return 0;}if(this.pos<this.pageStart||this.pos>=this.pageStart+BigInt(this.page.length))await this.load(this.pos);const value=this.page[Number(this.pos-this.pageStart)]!;this.pos++;return value;}
 async rl16(){const low=await this.r8();return low|(await this.r8()<<8);}
 skip(count:number){this.pos+=BigInt(count);}
 /** avio_read: bytes actually read, or -1 (AVERROR_EOF) when none were available. */
 async read(count:number):Promise<Uint8Array|null>{const out:number[]=[];for(let i=0;i<count;i++){if(this.pos>=this.input.size){this.eof=true;break;}out.push(await this.r8());}return count&&!out.length?null:Uint8Array.from(out);}
}
async function skipSubblocks(reader:ByteReader){for(let size=await reader.r8();size!==0;size=await reader.r8())reader.skip(size);}
/** gif_read_header on a seekable input. EOF (resync found no signature) and INVALIDDATA (zero screen size) are the AVERRORs the demuxer open fails with. */
export async function readGifHeader(input:ReadHandle,options:GifHeaderOptions):Promise<GifHeaderInfo|'EOF'|'INVALIDDATA'>{
 const reader=new ByteReader(input,Math.max(16,Math.min(options.maxReadBytes,65536)),options.signal);
 const sig87=[0x47,0x49,0x46,0x38,0x37,0x61],sig89=[0x47,0x49,0x46,0x38,0x39,0x61];
 for(let i=0;i<6;i++){const b=await reader.r8();if(b!==sig87[i]&&b!==sig89[i])i=-(b!==0x47?1:0);if(reader.eof)return 'EOF';}
 const pos=reader.pos,width=await reader.rl16(),height=await reader.rl16();let flags=await reader.r8();reader.skip(1);const n=await reader.r8();
 if(width===0||height===0)return 'INVALIDDATA';
 let nbFrames=0n,duration=0n,comment:string|null=null,loopCount=0,scanned=0;
 if(flags&0x80)reader.skip(3*(1<<((flags&0x07)+1)));
 for(let type=await reader.r8();type!==GIF_TRAILER;type=await reader.r8()){
  if((++scanned&1023)===0)options.signal?.throwIfAborted();
  if(reader.eof)break;
  if(type===GIF_EXTENSION_INTRODUCER){
   const subtype=await reader.r8();
   if(subtype===GIF_COM_EXT_LABEL){const parts:number[]=[];for(let size=await reader.r8();size!==0;size=await reader.r8()){const chunk=await reader.read(size);if(chunk)for(const byte of chunk)parts.push(byte);}
    // av_bprint stops at the first NUL when the string is stored in the dictionary.
    const nul=parts.indexOf(0);comment=new TextDecoder('latin1').decode(Uint8Array.from(nul<0?parts:parts.slice(0,nul)));}
   else if(subtype===GIF_GCE_EXT_LABEL){const blockSize=await reader.r8();if(blockSize===4){reader.skip(1);let delay=await reader.rl16();delay=delay?delay:options.defaultDelay;duration+=BigInt(delay);reader.skip(1);}else reader.skip(blockSize);await skipSubblocks(reader);}
   else if(subtype===GIF_APP_EXT_LABEL){
    let size=await reader.r8();let data=await reader.read(size);if(!data||!size)break;
    if(size===11){size=await reader.r8();data=await reader.read(size);if(!data||!size)break;if(size===3&&data[0]===1){loopCount=data[1]!|(data[2]!<<8);if(loopCount===0)loopCount=-1;}}
    await skipSubblocks(reader);
   }else await skipSubblocks(reader);
  }else if(type===GIF_IMAGE_SEPARATOR){reader.skip(8);flags=await reader.r8();if(flags&0x80)reader.skip(3*(1<<((flags&0x07)+1)));reader.skip(1);await skipSubblocks(reader);nbFrames++;}
  else break;
 }
 let avgFrameRate:Rational={num:0n,den:1n};
 if(nbFrames>1n){const reduced=reduceBoundedRational(100n,duration/nbFrames);avgFrameRate={num:reduced.num,den:reduced.den};}
 else if(duration)avgFrameRate={num:100n,den:duration};
 return {dataOffset:pos-6n,width,height,nbFrames,duration,sampleAspectRatio:n?{num:BigInt(n+15),den:64n}:null,avgFrameRate,comment,loopCount};
}
export interface GifPacketOptions {
 /** gif: 1/100 clock and 1024-byte partial reads from the header data offset; gif_pipe: 1/framerate clock and 4096-byte reads from 0. */
 readonly format:'gif'|'gif_pipe';readonly dataOffset:bigint;readonly timeBase:Rational;
 readonly maxPacketBytes:number;readonly signal?:AbortSignal;
}
export interface GifDemuxedPacket extends MediaPacket {readonly pos:bigint|null}
/** Demuxer packets through the GIF parser with compute_pkt_fields interpolation:
 * duration = parser delay (or 10) in the stream clock, pts = running sum from 0. */
export function openGifPackets(input:ReadHandle,options:GifPacketOptions):AsyncIterable<GifDemuxedPacket>{
 const readBytes=options.format==='gif'?GIF_DEMUXER_READ_BYTES:GIF_PIPE_READ_BYTES,timeBase={...options.timeBase};
 if(!Number.isSafeInteger(options.maxPacketBytes)||options.maxPacketBytes<1)throw new GifStreamError('Invalid GIF packet budget');
 if(options.dataOffset<0n||options.dataOffset>input.size)throw new GifStreamError('Invalid GIF data offset');
 return {async *[Symbol.asyncIterator](){
  const parser=new GifParser(options.maxPacketBytes);let pts=0n;
  const packet=(frame:GifParsedFrame):GifDemuxedPacket=>{const duration=BigInt(frame.duration),value=pts;pts+=duration;return {streamIndex:0,data:frame.data,pts:value,dts:value,duration,timeBase:{...timeBase},flags:frame.keyFrame?1:0,pos:options.format==='gif'?frame.offset:frame.pos};};
  for(let at=options.dataOffset;at<input.size;){
   options.signal?.throwIfAborted();const length=Number(input.size-at<BigInt(readBytes)?input.size-at:BigInt(readBytes));
   const chunk=await readGifRange(input,at,length,options.signal);
   for(const frame of parser.push(chunk,at))yield packet(frame);at+=BigInt(length);
  }
  const last=parser.flush();if(last)yield packet(last);
 }};
}
