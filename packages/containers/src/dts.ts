// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of pinned FFmpeg 9.0.2 libavformat/dtsdec.c (dts_probe and the raw dts demuxer), format.c/demux.c
// probe-size retry rules with the "dts" extension bonus, rawdec.c (ff_raw_read_partial_packet, raw_packet_size 1024,
// feeding the full DCA parser) and rawenc.c (the dts muxer, ff_raw_write_packet). See NOTICE-DTS and COPYING.LGPLv2.1.
import type {ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import {DcaBits,DcaParser,dcaConvertBitstream,dcaCrc16Ccitt,parseDcaCoreHeader} from '@edge-ffmpeg/avcodec';
import {mp3ProbeBufferScore} from './mp3.js';
export class DtsContainerError extends Error {
  readonly code:'invalid-data'|'resource-limit';
  constructor(code:'invalid-data'|'resource-limit',message:string){super(message);this.code=code;}
}
/** AVPROBE_SCORE_EXTENSION and AVPROBE_SCORE_RETRY. */
const SCORE_EXTENSION=50,SCORE_RETRY=25,PROBE_BUF_MIN=2048,PROBE_BUF_MAX=1<<20,HEADER_SIZE=18;
const SYNC_CORE_BE=0x7ffe8001,SYNC_CORE_LE=0xfe7f0180,SYNC_CORE_14B_BE=0x1fffe800,SYNC_CORE_14B_LE=0xff1f00e8,SYNC_SUBSTREAM=0x64582025;
/** dts_probe over one probe buffer (AVPROBE_PADDING_SIZE zero bytes past its end). */
export function probeDtsBuffer(buf:Uint8Array):number{
  const size=buf.length,at=(i:number)=>i>=0&&i<size?buf[i]!:0,be16=(i:number)=>(at(i)<<8)|at(i+1),rl16s=(i:number)=>(((at(i+1)<<8)|at(i))<<16)>>16;
  const markers=new Array<number>(64).fill(0);
  let state=0xffffffff,exssMarkers=0,exssNextpos=0,diff=0,diffcount=1;
  const hdr=new Uint8Array(HEADER_SIZE+64);
  for(let pos=Math.min(4096,size);pos<size-2;pos+=2){
    state=((state<<16)|be16(pos))>>>0;
    if(pos>=4&&(rl16s(pos)||rl16s(pos-4))){diff+=Math.abs(rl16s(pos)-rl16s(pos-4));diffcount++;}
    if(state===SYNC_SUBSTREAM){
      if(pos<exssNextpos)continue;
      const gb=new DcaBits(buf,pos-2,Math.min(size,pos-2+12));
      gb.skipLong(42);
      const wide=gb.read1(),hdrSize=gb.read(8+4*wide)+1,framesize=gb.read(16+4*wide)+1;
      if(hdrSize&3||framesize&3)continue;
      if(hdrSize<16||framesize<hdrSize)continue;
      if(pos-2+hdrSize>size)continue;
      if(dcaCrc16Ccitt(buf,pos+3,hdrSize-5))continue;
      if(pos===exssNextpos)exssMarkers++;else exssMarkers=Math.max(1,exssMarkers-1);
      exssNextpos=pos+framesize;
      continue;
    }
    let marker:number;
    const next=be16(pos+2);
    if(state===SYNC_CORE_BE&&(next&0xfc00)===0xfc00)marker=0;
    else if(state===SYNC_CORE_LE&&(next&0x00fc)===0x00fc)marker=1;
    else if(state===SYNC_CORE_14B_BE&&(next&0xfff0)===0x07f0)marker=2;
    else if(state===SYNC_CORE_14B_LE&&(next&0xf0ff)===0xf007)marker=3;
    else continue;
    // avpriv_dca_convert_bitstream(buf - 2, 18) into the zeroed header buffer, then the core header parse.
    const padded=new Uint8Array(HEADER_SIZE+32);for(let i=0;i<HEADER_SIZE+32;i++)padded[i]=at(pos-2+i);
    hdr.fill(0);
    const length=dcaConvertBitstream(padded,0,HEADER_SIZE,hdr,HEADER_SIZE);
    if(length<0)continue;
    const {header,error}=parseDcaCoreHeader(new DcaBits(hdr,0,length));
    if(error)continue;
    markers[marker+4*header.srCode]!++;
  }
  if(exssMarkers>3)return SCORE_EXTENSION+1;
  let sum=0,max=0;
  for(let i=0;i<markers.length;i++){sum+=markers[i]!;if(markers[max]!<markers[i]!)max=i;}
  if(markers[max]!>3&&Math.trunc(size/markers[max]!)<32*1024&&markers[max]!*4>sum*3&&Math.trunc(diff/diffcount)>600)return SCORE_EXTENSION+1;
  return 0;
}
async function readFully(input:ReadHandle,offset:bigint,length:number,maxReadBytes:number,signal?:AbortSignal):Promise<Uint8Array>{
  const out=new Uint8Array(length);let filled=0;
  while(filled<length){
    signal?.throwIfAborted();
    const want=Math.min(maxReadBytes,length-filled),chunk=await input.readAt(offset+BigInt(filled),want,signal);
    signal?.throwIfAborted();
    if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>want)throw new DtsContainerError('invalid-data','Invalid raw DTS source read');
    out.set(chunk,filled);filled+=chunk.length;
  }
  return out;
}
export interface DtsDetectOptions {readonly maxReadBytes:number;readonly signal?:AbortSignal;
  /** For an input that does not begin with a core sync word: true when a format Native ranks above dts_probe claims it. */
  readonly otherFormat?:()=>Promise<boolean>;
  /** The input URL: av_match_ext(filename, "dts") raises a zero dts_probe score to 1 (no ID3 tag). */readonly url:string}
function hasCoreSync(buf:Uint8Array):boolean{
  for(let pos=0;pos+6<=buf.length;pos++){
    const state=((buf[pos]!<<24)|(buf[pos+1]!<<16)|(buf[pos+2]!<<8)|buf[pos+3]!)>>>0,next=(buf[pos+4]!<<8)|buf[pos+5]!;
    if(state===SYNC_CORE_BE&&(next&0xfc00)===0xfc00||state===SYNC_CORE_LE&&(next&0x00fc)===0x00fc||state===SYNC_CORE_14B_BE&&(next&0xfff0)===0x07f0||state===SYNC_CORE_14B_LE&&(next&0xf0ff)===0xf007)return true;
  }
  return false;
}
/** The first four bytes are a DTS core sync word in any representation. */
export function startsWithDtsSync(head:Uint8Array):boolean{
  if(head.length<4)return false;
  const mrk=((head[0]!<<24)|(head[1]!<<16)|(head[2]!<<8)|head[3]!)>>>0;
  return mrk===SYNC_CORE_BE||mrk===SYNC_CORE_LE||mrk===SYNC_CORE_14B_BE||mrk===SYNC_CORE_14B_LE;
}
/** av_probe_input_buffer2 for an undeclared input, restricted to the raw DTS probe against the mp3 probe: probe sizes
 * double from 2048 while the score stays at or below AVPROBE_SCORE_RETRY, and the input is accepted with any positive
 * score once it is exhausted (EOF) or the 1 MiB maximum is reached, unless the mp3 score ties or wins. dts_probe scans
 * from offset 4096, so leading data before the first frame is accepted too; an input that does not begin with a core
 * sync word is claimed only on dts_probe's own score (AVPROBE_SCORE_EXTENSION + 1, never the extension bonus) and only
 * when `otherFormat` (the caller's probes for formats whose Native probes outscore it: MPEG-TS, Matroska, MP4, the
 * registered audio containers, ...) does not claim the input. false leaves detection to other formats. */
export async function detectRawDts(input:ReadHandle,options:DtsDetectOptions):Promise<boolean>{
  const {maxReadBytes,signal}=options;
  if(input.size<4n)return false;
  const head=await readFully(input,0n,4,maxReadBytes,signal),synced=startsWithDtsSync(head);
  // Without a leading sync word the score below must come from dts_probe itself; MPEG-PS pack headers and ID3v2 tags
  // (av_probe_input_buffer2 skips the tag before probing) are left to other formats.
  if(!synced&&(!options.otherFormat||head[0]===0&&head[1]===0&&head[2]===1||head[0]===0x49&&head[1]===0x44&&head[2]===0x33))return false;
  // Bounded pre-scan so that unrelated inputs do not pay for the probe-size loop: without a core sync word (with the
  // next-word check dts_probe applies) in the first 64 KiB the input is left to other formats.
  if(!synced&&!hasCoreSync(await readFully(input,0n,Number(input.size<65536n?input.size:65536n),maxReadBytes,signal)))return false;
  const extension=synced&&/\.dts$/i.test(options.url.split(/[/\\]/).pop()??'')?1:0;
  let previous=-1;
  for(let size=PROBE_BUF_MIN;size<=PROBE_BUF_MAX;size=Math.min(size*2,Math.max(PROBE_BUF_MAX,size+1))){
    // A request past the end reads nothing new: avio_read's AVERROR_EOF lowers the threshold to 0.
    const length=Number(BigInt(size)<input.size?BigInt(size):input.size),eof=length===previous;
    const threshold=eof||size>=PROBE_BUF_MAX?0:SCORE_RETRY;
    const buf=await readFully(input,0n,length,maxReadBytes,signal),score=Math.max(probeDtsBuffer(buf),extension);
    // av_probe_input_format3 keeps the highest score and no format on a tie: an extension-only dts score of 1 loses
    // to (or ties with) the mp3 probe's weak score on MPEG-audio-like data. Other probes are not compared here.
    const mp3=mp3ProbeBufferScore(buf,options.url);
    if(Math.max(score,mp3)>threshold)return score>mp3&&(synced||!await options.otherFormat!());
    if(eof||size>=PROBE_BUF_MAX)return false;
    previous=length;
  }
  return false;
}
export interface RawDtsReadOptions {readonly maxReadBytes:number;readonly signal?:AbortSignal;readonly maxFrameBytes:number}
/** ff_raw_read_partial_packet (raw_packet_size 1024) through the DCA parser; yields every parser output packet. */
export async function* readRawDtsPackets(input:ReadHandle,options:RawDtsReadOptions):AsyncGenerator<Uint8Array>{
  const {maxReadBytes,signal,maxFrameBytes}=options,parser=new DcaParser();
  const check=(frame:Uint8Array)=>{if(frame.length>maxFrameBytes)throw new DtsContainerError('resource-limit','Raw DTS parser packet exceeds the buffer budget');return frame;};
  for(let offset=0n;offset<input.size;){
    const length=Number(input.size-offset<1024n?input.size-offset:1024n),chunk=await readFully(input,offset,length,Math.min(maxReadBytes,1024),signal);offset+=BigInt(length);
    for(const frame of parser.push(chunk))yield check(frame);
  }
  for(const frame of parser.flush())yield check(frame);
}
export interface RawDtsMuxOptions {readonly maxWriteBytes:number;readonly signal?:AbortSignal}
/** ff_raw_write_packet: packets concatenated, no header or trailer (AVFMT_NOTIMESTAMPS). Commits on success, aborts on failure. */
export async function muxRawDts(output:WriteHandle,packets:AsyncIterable<Uint8Array>,options:RawDtsMuxOptions):Promise<void>{
  const {maxWriteBytes,signal}=options;
  try{
    for await(const packet of packets){
      for(let at=0;at<packet.length;at+=maxWriteBytes){signal?.throwIfAborted();await output.write(packet.slice(at,Math.min(packet.length,at+maxWriteBytes)));}
    }
    signal?.throwIfAborted();await output.commit();
  }catch(error){try{await output.abort(error);}catch{}throw error;}
}
