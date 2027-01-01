// SPDX-License-Identifier: LGPL-2.1-or-later
// image2 file-sequence demuxer: libavformat/img2dec.c find_image_range, the non-pipe branches of
// ff_img_read_header (pattern_type default/sequence/none, the PT_NONE fallback, start_time/duration,
// the ff_guess_image2_codec choice with the LJPEG and ALIAS_PIX folds) and ff_img_read_packet (one whole
// file per packet, the loop wrap, pts counting, the empty-file EOF, "Could not open file"), plus
// img_read_probe. Names come from ff_bprint_get_frame_filename without AV_FRAME_FILENAME_FLAGS_MULTIPLE.
// See ../NOTICE-IMAGE2-DEMUX.
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import type {ReadHandle} from '@edge-ffmpeg/core';
import {image2CodecForPath,image2FrameFilename,image2NumberTest} from './image2.js';

const INT_MAX=2147483647;
/** The file access the demuxer needs: avio_check(AVIO_FLAG_READ) > 0 and io_open. */
export interface Image2DemuxSource {
 /** avio_check(path, AVIO_FLAG_READ) > 0: the file exists and is readable. */
 exists(path:string,signal:AbortSignal):Promise<boolean>;
 /** io_open(path, AVIO_FLAG_READ); rejects when the file cannot be opened. */
 open(path:string,signal:AbortSignal):Promise<ReadHandle>;
}
/** The pattern types of img2.h this port resolves; PT_GLOB is reduced to PT_NONE by the caller for magic-free names. */
export type Image2PatternType='default'|'sequence'|'none';
export interface Image2DemuxOptions {
 readonly patternType:Image2PatternType;
 /** -start_number (AV_OPT_TYPE_INT, default 0). */
 readonly startNumber:number;
 /** -start_number_range (AV_OPT_TYPE_INT, default 5, at least 1). */
 readonly startNumberRange:number;
 /** -loop. */
 readonly loop:boolean;
 /** -framerate (default 25/1), reduced; the stream time base is its inverse. */
 readonly frameRate:Rational;
 /** Largest file (packet) this port reads into memory. */
 readonly maxPacketBytes:number;
 /** Largest single readAt request. */
 readonly maxReadBytes:number;
 readonly signal:AbortSignal;
}
export interface Image2DemuxHeader {
 /** The pattern type after the PT_DEFAULT and fallback resolution. */
 readonly patternType:'sequence'|'none';
 readonly first:number;
 readonly last:number;
 /** st->duration in the stream time base (last - first + 1); start_time is 0. */
 readonly duration:bigint;
 readonly timeBase:Rational;
 /** ff_guess_image2_codec(url) with LJPEG folded into MJPEG and ALIAS_PIX cleared; null is AV_CODEC_ID_NONE. */
 readonly codec:string|null;
}
/** avformat_open_input failures of ff_img_read_header, with the Native log line and errno status. */
export class Image2DemuxError extends Error {
 constructor(readonly code:'ENOENT'|'EINVAL',message:string,readonly exitCode:number){super(message);}
}
/** ff_img_read_packet: io_open of one image failed ("Could not open file : <name>"); demuxing ends with this error. */
export class Image2OpenError extends Error {
 constructor(readonly filename:string,readonly cause:unknown){super(`Could not open file : ${filename}`);}
}
/** The packet budget or a read contract was violated: a resource refusal, not a Native outcome. */
export class Image2ResourceError extends Error {}
/** A packet of the image2 demuxer with the name of the file it holds. */
export interface Image2Packet extends MediaPacket {readonly filename:string;readonly number:number}

/** ff_guess_image2_codec as img_read_header uses it. */
export function image2DemuxerCodec(url:string):string|null{
 const codec=image2CodecForPath(url);
 if(codec==='ljpeg')return 'mjpeg';
 // AV_CODEC_ID_ALIAS_PIX cannot be told apart from BRENDER_PIX: img_read_header clears it.
 if(codec==='alias_pix')return null;
 return codec;
}
/**
 * img_read_probe for an unopened input (av_probe_input_format3 with is_opened 0, buf_size 0): 100 for a numbered
 * pattern with an image extension, AVPROBE_SCORE_EXTENSION + 2 (52) for glob characters, else 0. Only image2 is
 * probed without opening (the other demuxers need a file), so a positive score selects image2.
 */
export function image2UnopenedProbeScore(url:string):number{
 if(image2CodecForPath(url)===null)return 0;
 if(image2NumberTest(url))return 100;
 if(/[*?{]/.test(url))return 52;
 return 0;
}
/** img_read_probe for an opened file with probe data: 100 / 52 as unopened, else 5 for .raw/.gif and AVPROBE_SCORE_EXTENSION (50) for another image tag. */
export function image2OpenedProbeScore(url:string):number{
 const unopened=image2UnopenedProbeScore(url);if(unopened||image2CodecForPath(url)===null)return unopened;
 const dot=url.lastIndexOf('.'),extension=url.slice(dot+1).replace(/[A-Z]/g,letter=>letter.toLowerCase());
 return extension==='raw'||extension==='gif'?5:50;
}
const frameName=(url:string,number:number)=>image2FrameFilename(url,BigInt(number),false);
/**
 * find_image_range: the first index in [start, start + range) whose name exists, then the exponential search for
 * the last index (the search probes last + 1, last + 2, last + 4, ... and may skip gaps).
 * null is a failure (no %d pattern, nothing found, or the 1 << 30 guard).
 */
export async function findImage2Range(url:string,start:number,range:number,source:Image2DemuxSource,signal:AbortSignal):Promise<{readonly first:number;readonly last:number}|null>{
 if(start+range-1>INT_MAX)throw new Image2ResourceError('image2 -start_number plus -start_number_range exceeds INT_MAX (signed overflow in find_image_range)');
 let first=start;
 for(;first<start+range;first++){
  signal.throwIfAborted();
  const name=frameName(url,first);if(name===null)return null;
  if(await source.exists(name,signal))break;
 }
 if(first===start+range)return null;
 let last=first;
 for(;;){
  let step=0;
  for(;;){
   const next=step?2*step:1;
   if(last+next>INT_MAX)throw new Image2ResourceError('image2 sequence search passes INT_MAX (signed overflow in find_image_range)');
   signal.throwIfAborted();
   const name=frameName(url,last+next);if(name===null)return null;
   if(!await source.exists(name,signal))break;
   step=next;
   if(step>=1<<30)return null;
  }
  if(!step)break;
  last+=step;
 }
 return {first,last};
}
/** The non-pipe ff_img_read_header for an AVFMT_NOFILE image2 input (no pb). */
export async function readImage2Header(url:string,options:Image2DemuxOptions,source:Image2DemuxSource):Promise<Image2DemuxHeader>{
 const {signal}=options;
 if(!Number.isInteger(options.startNumber)||options.startNumber<-2147483648||options.startNumber>INT_MAX)throw new RangeError('Invalid image2 start_number');
 if(!Number.isInteger(options.startNumberRange)||options.startNumberRange<1||options.startNumberRange>INT_MAX)throw new RangeError('Invalid image2 start_number_range');
 if(options.frameRate.num<=0n||options.frameRate.den<=0n)throw new RangeError('Invalid image2 frame rate');
 let patternType:'sequence'|'none'=options.patternType==='none'?'none':'sequence',first=1,last=1;
 if(patternType==='sequence'){
  const found=await findImage2Range(url,options.startNumber,options.startNumberRange,source,signal);
  if(found){first=found.first;last=found.last;}
  else if(await source.exists(url,signal))patternType='none';
  else throw new Image2DemuxError('ENOENT',`Could find no file or sequence with path '${url}' and index in the range ${options.startNumber}-${options.startNumber+options.startNumberRange-1}`,254);
 }
 return Object.freeze({patternType,first,last,duration:BigInt(last-first+1),timeBase:Object.freeze({num:options.frameRate.den,den:options.frameRate.num}),codec:image2DemuxerCodec(url)});
}
/**
 * ff_img_read_packet for the file sequence: each packet is one whole file, opened, read and closed in turn (the
 * sequence is never buffered), key flagged, pts counting from 0 in 1/framerate (duration 1, as compute_pkt_fields
 * derives it from r_frame_rate). An empty file ends the stream like AVERROR_EOF; an unopenable one throws
 * Image2OpenError after the packets before it. With loop the index wraps to the first image and pts keeps counting.
 */
export async function* image2Packets(url:string,header:Image2DemuxHeader,options:Image2DemuxOptions,source:Image2DemuxSource):AsyncGenerator<Image2Packet,void,undefined>{
 const {signal}=options;
 if(!Number.isSafeInteger(options.maxPacketBytes)||options.maxPacketBytes<1||!Number.isSafeInteger(options.maxReadBytes)||options.maxReadBytes<1)throw new RangeError('Invalid image2 read budget');
 let number=header.first,pts=0n;
 for(;;){
  if(options.loop&&number>header.last)number=header.first;
  if(number>header.last)return;
  signal.throwIfAborted();
  const filename=header.patternType==='none'?url:frameName(url,number);
  if(filename===null)throw new Image2ResourceError('image2 file name could not be formatted');
  let handle:ReadHandle;
  try{handle=await source.open(filename,signal);}catch(error){signal.throwIfAborted();throw new Image2OpenError(filename,error);}
  const size=handle.size;
  if(typeof size!=='bigint'||size<0n)throw new Image2ResourceError('Invalid image2 file size');
  if(size>BigInt(options.maxPacketBytes))throw new Image2ResourceError(`image2 file ${filename} (${size} bytes) exceeds the packet budget`);
  // avio_read of 0 bytes: AVERROR_EOF ends demuxing without an error.
  if(size===0n)return;
  const data=new Uint8Array(Number(size));
  for(let at=0;at<data.length;){
   signal.throwIfAborted();
   const part=await handle.readAt(BigInt(at),Math.min(options.maxReadBytes,data.length-at),signal);
   if(!(part instanceof Uint8Array)||part.length===0||part.length>data.length-at)throw new Image2ResourceError('Invalid image2 file read');
   data.set(part,at);at+=part.length;
  }
  signal.throwIfAborted();
  yield Object.freeze({streamIndex:0,data,pts,dts:pts,duration:1n,timeBase:header.timeBase,flags:1,filename,number});
  number++;pts++;
 }
}
