// SPDX-License-Identifier: LGPL-2.1-or-later
// Single-video-stream subset of pinned libavformat/avienc.c (avi_write_header,
// write_odml_master, avi_write_packet_internal, avi_write_idx1,
// avi_write_counters, avi_write_trailer) and riffenc.c (ff_put_bmp_header,
// ff_parse_specific_params, ff_riff_write_info). See ../../NOTICE-AVI.
import type {WriteHandle} from '@edge-ffmpeg/core';
import {muxerSoftware} from '../reference-metadata.js';
import type {ReferenceMetadataProfile} from '../reference-metadata.js';

export class AviMuxError extends Error {constructor(readonly code:'invalid-data'|'unsupported'|'resource-budget',message:string){super(message);}}
/** One compressed video stream as the encoder reports it to the muxer. */
export interface AviVideoStream {
 readonly width:number;readonly height:number;
 /** Four-character BITMAPINFOHEADER compression and strh handler tag, e.g. HFYU. */
 readonly codecTag:string;
 readonly bitsPerCodedSample:number;
 readonly extradata:Uint8Array;
 /** Encoder time base (1/frame rate); packets carry consecutive frame numbers. */
 readonly timeBase:{readonly num:bigint;readonly den:bigint};
 /** AVCodecContext bit_rate copied to codecpar (the encoder default is 200000). */
 readonly bitRate:number;
}
export interface AviMuxOptions {
 /** AVFMT_FLAG_BITEXACT: omit the LIST/INFO ISFT software tag. */
 readonly bitexact:boolean;
 readonly metadataProfile?:ReferenceMetadataProfile;
 readonly maxWriteBytes:number;
 readonly signal?:AbortSignal;
}
/** AVI_MAX_RIFF_SIZE: beyond it native switches to OpenDML RIFF-AVIX segments. */
const AVI_MAX_RIFF_SIZE=1024*1024*1024;
const MASTER_INDEX_ENTRIES=256;
const gcd=(a:bigint,b:bigint):bigint=>{while(b){[a,b]=[b,a%b];}return a;};

class Bytes {
 readonly parts:number[]=[];
 get length(){return this.parts.length;}
 fourcc(tag:string){for(let i=0;i<4;i++)this.parts.push(tag.charCodeAt(i)&255);}
 u8(value:number){this.parts.push(value&255);}
 u16(value:number){this.parts.push(value&255,(value>>>8)&255);}
 u32(value:number){const v=value>>>0;this.parts.push(v&255,(v>>>8)&255,(v>>>16)&255,(v>>>24)&255);}
 fill(count:number){for(let i=0;i<count;i++)this.parts.push(0);}
 raw(data:ArrayLike<number>){for(let i=0;i<data.length;i++)this.parts.push(data[i]!);}
 /** ff_start_tag: returns the offset after the placeholder size. */
 start(tag:string){this.fourcc(tag);this.u32(0xffffffff);return this.parts.length;}
 /** ff_end_tag: pads to even and patches the size. */
 end(start:number){const size=this.parts.length-start;if(this.parts.length&1)this.parts.push(0);const v=size>>>0;this.parts[start-4]=v&255;this.parts[start-3]=(v>>>8)&255;this.parts[start-2]=(v>>>16)&255;this.parts[start-1]=(v>>>24)&255;}
 patch32(at:number,value:number){const v=value>>>0;this.parts[at]=v&255;this.parts[at+1]=(v>>>8)&255;this.parts[at+2]=(v>>>16)&255;this.parts[at+3]=(v>>>24)&255;}
}

export interface AviVideoLayout {readonly header:Uint8Array;readonly moviStart:number;readonly totalBytes:number;readonly timeBase:{readonly num:bigint;readonly den:bigint}}
/**
 * Plan a seekable-output AVI for known packet sizes: native writes the header
 * first and seeks back at the trailer; the planned header already holds the
 * final counters, sizes and maximum chunk size.
 */
export function planAviVideo(stream:AviVideoStream,packetSizes:readonly number[],options:Pick<AviMuxOptions,'bitexact'|'metadataProfile'>):AviVideoLayout{
 const {width,height,codecTag,bitsPerCodedSample,extradata,timeBase}=stream;
 if(!/^[\x20-\x7e]{4}$/.test(codecTag))throw new AviMuxError('invalid-data','Invalid AVI codec tag');
 if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1)throw new AviMuxError('invalid-data','Invalid AVI video dimensions');
 if(width>65535||height>65535)throw new AviMuxError('invalid-data',`${width}x${height} dimensions are too big`);
 if(timeBase.num<=0n||timeBase.den<=0n||timeBase.num>2147483647n||timeBase.den>2147483647n)throw new AviMuxError('invalid-data','Invalid AVI stream time base');
 const divisor=gcd(timeBase.num,timeBase.den),scale=timeBase.num/divisor,rate=timeBase.den/divisor;
 // avi_write_header replaces rates above 1000 fps with 600/1 and rescales; duplicated/skipped frames follow.
 if(rate>1000n*scale)throw new AviMuxError('unsupported','AVI video frame rates above 1000 fps are rewritten to 600/1 natively; not implemented');
 if(!Number.isSafeInteger(stream.bitRate)||stream.bitRate<0)throw new AviMuxError('invalid-data','Invalid AVI bit rate');
 const bitrate=Math.min(stream.bitRate,2147483647);
 // Master index size guess from bit rate over a default 10 hour duration.
 const estimate=36000*Math.trunc(bitrate/8)*1.10,masterIndex=Math.max(Math.ceil(estimate/AVI_MAX_RIFF_SIZE)+1,MASTER_INDEX_ENTRIES);
 let moviBytes=4,maxSize=0;
 for(const size of packetSizes){if(!Number.isSafeInteger(size)||size<1||size>2147483647)throw new AviMuxError('invalid-data','Invalid AVI packet size');moviBytes+=8+size+(size&1);if(size>maxSize)maxSize=size;}
 const b=new Bytes(),riffStart=b.start('RIFF');b.fourcc('AVI ');
 const hdrl=b.start('LIST');b.fourcc('hdrl');
 b.fourcc('avih');b.u32(56);
 b.u32(Number(1000000n*timeBase.num/timeBase.den));b.u32(Math.trunc(bitrate/8));b.u32(0);
 b.u32(0x10|0x100|0x800);
 b.u32(packetSizes.length);b.u32(0);b.u32(1);b.u32(1024*1024);b.u32(width);b.u32(height);b.fill(16);
 const strl=b.start('LIST');b.fourcc('strl');
 const strh=b.start('strh');b.fourcc('vids');b.fourcc(codecTag);b.u32(0);b.u16(0);b.u16(0);b.u32(0);
 b.u32(Number(scale));b.u32(Number(rate));b.u32(0);b.u32(packetSizes.length);b.u32(maxSize);b.u32(0xffffffff);b.u32(0);b.u32(0);b.u16(width);b.u16(height);
 b.end(strh);
 const strf=b.start('strf'),depth=bitsPerCodedSample?bitsPerCodedSample:24;
 b.u32(40+extradata.length);b.u32(width);b.u32(height);b.u16(1);b.u16(depth);b.fourcc(codecTag);
 // C int arithmetic: the product wraps like the reference build for very large frames.
 b.u32(Math.trunc(((Math.imul(Math.imul(width,height),depth)+7)|0)/8));b.u32(0);b.u32(0);b.u32(0);b.u32(0);
 if(extradata.length){b.raw(extradata);if(extradata.length&1)b.u8(0);}
 b.end(strf);
 const indx=b.start('JUNK');b.u16(4);b.u8(0);b.u8(0);b.u32(0);b.fourcc('00dc');b.fill(12+16*masterIndex);b.end(indx);
 b.end(strl);
 const odml=b.start('JUNK');b.fourcc('odml');b.fourcc('dmlh');b.u32(248);b.fill(248);b.end(odml);
 b.end(hdrl);
 if(!options.bitexact){
  const software=muxerSoftware(options.metadataProfile),info=b.start('LIST');b.fourcc('INFO');
  b.fourcc('ISFT');b.u32(software.length+1);for(let i=0;i<software.length;i++)b.u8(software.charCodeAt(i));b.u8(0);if((software.length+1)&1)b.u8(0);
  b.end(info);
 }
 const junk=b.start('JUNK');b.fill(1016);b.end(junk);
 b.fourcc('LIST');b.u32(moviBytes);const moviStart=b.length;b.fourcc('movi');
 const totalBytes=b.length-4+moviBytes+8+16*packetSizes.length;
 if(totalBytes-riffStart+4>AVI_MAX_RIFF_SIZE)throw new AviMuxError('unsupported','AVI output beyond the 1 GiB RIFF limit requires OpenDML segments; not implemented');
 b.patch32(riffStart-4,totalBytes-8);
 return {header:Uint8Array.from(b.parts),moviStart,totalBytes,timeBase:{num:scale,den:rate}};
}

/**
 * Write the planned AVI: header, one 00dc chunk per packet (keyframe index
 * flags), then idx1. Packet sizes must match the plan exactly.
 */
export async function muxAviVideo(output:WriteHandle,stream:AviVideoStream,packetSizes:readonly number[],packets:AsyncIterable<Uint8Array>,options:AviMuxOptions):Promise<void>{
 try{
  const {maxWriteBytes,signal}=options;signal?.throwIfAborted();
  if(!Number.isSafeInteger(maxWriteBytes)||maxWriteBytes<1)throw new AviMuxError('resource-budget','Invalid AVI write budget');
  const layout=planAviVideo(stream,packetSizes,options);
  const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=maxWriteBytes){signal?.throwIfAborted();await output.write(data.subarray(at,at+maxWriteBytes));signal?.throwIfAborted();}};
  await write(layout.header);
  const index=new Bytes();index.fourcc('idx1');index.u32(16*packetSizes.length);
  let position=layout.moviStart+4,count=0;
  for await(const data of packets){
   signal?.throwIfAborted();
   if(count>=packetSizes.length||!(data instanceof Uint8Array)||data.length!==packetSizes[count])throw new AviMuxError('invalid-data','AVI packet does not match the planned layout');
   const head=new Bytes();head.fourcc('00dc');head.u32(data.length);
   index.fourcc('00dc');index.u32(0x10);index.u32(position-layout.moviStart);index.u32(data.length);
   await write(Uint8Array.from(head.parts));await write(data);if(data.length&1)await write(new Uint8Array(1));
   position+=8+data.length+(data.length&1);count++;
  }
  if(count!==packetSizes.length)throw new AviMuxError('invalid-data','Missing AVI packets');
  await write(Uint8Array.from(index.parts));signal?.throwIfAborted();await output.commit();
 }catch(error){try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'AVI mux failed and output abort failed');}throw error;}
}
