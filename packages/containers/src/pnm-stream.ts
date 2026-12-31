// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned libavcodec/pnm_parser.c (pnm_parse) and parser.c
// ff_combine_frame, over libavformat/img2dec.c's 4096-byte image2pipe packets.
// Copyright (c) 2002, 2003 Fabrice Bellard; (c) 2003 Michael Niedermayer.
// See ../NOTICE-NETPBM.
import type {ReadHandle} from '@edge-ffmpeg/core';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {videoFrameRate} from '@edge-ffmpeg/avutil';
import {decodePnmHeader,pnmFrameBytes,pnmCodecs} from '@edge-ffmpeg/avcodec';
import type {PnmCodec,PnmCodecState} from '@edge-ffmpeg/avcodec';
export class PnmStreamError extends Error {}
/** Raised when the parser meets a PFM/PHM header, which this port does not frame or decode. */
export class PnmStreamUnsupportedError extends PnmStreamError {}
export interface PnmStreamOptions {readonly codec:PnmCodec;readonly frameRate:Rational;readonly maxPacketBytes:number;readonly maxReadBytes:number;readonly maxFrames?:number;readonly signal?:AbortSignal}
export interface PnmPacketStream extends AsyncIterable<MediaPacket> {
 /** The parser context's pix_fmt and dimensions as ff_pnm_decode_header left them, including writes made by
  * headers it then rejected; pixelFormat null is AV_PIX_FMT_NONE. These become the stream parameters. */
 readonly parameters:Readonly<PnmCodecState>;
}
const END_NOT_FOUND=-100;
/**
 * Native pnm_parse over semantic 4096-byte input packets: header retry windows,
 * ASCII (P1-P3) continuation to the next 'P' outside comments, binary extents
 * from av_image_get_buffer_size, buffered overread and EOF flushing. Physical
 * range-read sizes do not change packet boundaries.
 */
export function openPnmStream(input:ReadHandle,options:PnmStreamOptions):PnmPacketStream{
 const {signal,maxPacketBytes,maxReadBytes,codec}=options,rate=videoFrameRate(options.frameRate),maxFrames=options.maxFrames??1048576,size=input.size,readAt=input.readAt.bind(input);
 for(const n of [maxPacketBytes,maxReadBytes,maxFrames])if(!Number.isSafeInteger(n)||n<1||n>2147483647)throw new PnmStreamError('Invalid PNM stream budget');
 if(!pnmCodecs.includes(codec))throw new PnmStreamError('Unknown PNM parser codec');
 if(typeof size!=='bigint'||size<0n||size>(1n<<63n)-1n)throw new PnmStreamError('Invalid PNM stream size');
 const avctx:PnmCodecState={pixelFormat:null,width:0,height:0};
 /** ff_pnm_decode_header on data[start,end): bytes consumed and, on success, the packet extent past the header. */
 const header=(data:Uint8Array,start:number,end:number)=>{
  signal?.throwIfAborted();const result=decodePnmHeader(data,start,end,codec,avctx);
  if(result.ok&&result.float)throw new PnmStreamUnsupportedError('PFM/PHM float maps in PNM parsing are not implemented');
  return {consumed:result.position-start,ok:result.ok,type:result.type,frameBytes:result.ok?pnmFrameBytes(result.pixelFormat!,result.width,result.height):0};
 };
 return {get parameters(){return Object.freeze({...avctx});},async *[Symbol.asyncIterator](){
  let position=0n,index=0n,pending=new Uint8Array(),overread=new Uint8Array(),remaining=0,asciiScan=0;
  const join=(a:Uint8Array,b:Uint8Array)=>{if(a.length+b.length>maxPacketBytes)throw new PnmStreamError('Native PNM parser buffer exceeds budget');const data=new Uint8Array(a.length+b.length);data.set(a);data.set(b,a.length);return data;};
  const parse=(buf:Uint8Array):{consumed:number;data:Uint8Array|null}=>{
   signal?.throwIfAborted();if(overread.length){pending=join(pending,overread);overread=new Uint8Array();}
   let next=END_NOT_FOUND,skip=0;
   if(remaining){const amount=Math.min(remaining,buf.length);skip+=amount;remaining-=amount;if(!remaining)next=skip;}
   else for(;;){
    // retry: the pinned parser re-reads the original packet (buf + skip,
    // buf_size - skip) or the combined buffer, never a trimmed copy.
    const buffered=pending.length>0,source=buffered?pending:buf,start=buffered?0:skip,end=buffered?pending.length:Math.max(start,buf.length-skip),attempt=header(source,start,end);
    if(!attempt.ok){
     if(attempt.consumed<end-start){if(buffered){pending=new Uint8Array();asciiScan=0;}else skip+=Math.max(1,attempt.consumed);continue;}
    }else if(attempt.type<4){
     let at=start+attempt.consumed,sync=at;const body=at;
     if(buffered){if(asciiScan>end-at)throw new PnmStreamError('Invalid native PNM ASCII scan state');at+=asciiScan;}
     while(at<end){signal?.throwIfAborted();sync=at;const value=source[at++]!;if(value===35){let lf=at;while(lf<end&&source[lf]!==10)lf++;if(lf===end)break;at=lf+1;}else if(value===80){next=at-start+skip-1;asciiScan=0;break;}}
     if(next===END_NOT_FOUND)asciiScan=sync-body+skip;
    }else{
     next=attempt.consumed+skip;
     if(attempt.frameBytes>=0&&next+attempt.frameBytes<=2147483647)next+=attempt.frameBytes;
    }
    if(next!==END_NOT_FOUND&&buffered)next-=pending.length;
    if(next>buf.length){remaining=next-buf.length;next=END_NOT_FOUND;}
    break;
   }
   // ff_combine_frame
   if(next===END_NOT_FOUND&&buf.length===0)next=0;
   if(next===END_NOT_FOUND){pending=join(pending,buf);return {consumed:buf.length,data:null};}
   if(next>buf.length||pending.length+next<0)throw new PnmStreamError('Invalid native PNM packet extent');
   const count=pending.length+next;if(count>maxPacketBytes)throw new PnmStreamError('Native PNM packet exceeds budget');
   const data=new Uint8Array(count);data.set(pending.subarray(0,count));if(next>0)data.set(buf.subarray(0,next),pending.length);
   if(next<0)overread=pending.slice(count);pending=new Uint8Array();return {consumed:Math.max(0,next),data:count?data:null};
  };
  for(;;){
   signal?.throwIfAborted();const length=Number(size-position>4096n?4096n:size-position),chunk=new Uint8Array(length);let filled=0;
   while(filled<length){signal?.throwIfAborted();const requested=Math.min(maxReadBytes,length-filled),part=await readAt(position+BigInt(filled),requested,signal);signal?.throwIfAborted();if(!(part instanceof Uint8Array)||!part.length||part.length>requested)throw new PnmStreamError('Unexpected native PNM range read');chunk.set(part,filled);filled+=part.length;}
   let at=0,flush=true;
   while(at<chunk.length||!chunk.length&&flush){
    signal?.throwIfAborted();flush=false;const result=parse(chunk.subarray(at));at+=result.consumed;
    if(result.data){if(!chunk.length)flush=true;if(index>=BigInt(maxFrames))throw new PnmStreamError('PNM frame count exceeds budget');yield {streamIndex:0,data:result.data,pts:index,dts:index,duration:1n,timeBase:{num:rate.den,den:rate.num},flags:1};index++;}
    else if(!result.consumed)break;
   }
   if(!length)break;position+=BigInt(length);
  }
 }};
}
