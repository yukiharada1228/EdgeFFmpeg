// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of the pinned FFmpeg 9.0.2 (commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8) On2 IVF demuxer and muxer:
// libavformat/ivfdec.c (probe, read_header, read_packet; the codec tag through ff_codec_get_id and ff_codec_bmp_tags
// of riff.c, the time base through avpriv_set_pts_info) and libavformat/ivfenc.c (ivf_init's codec check,
// ivf_write_header, ivf_write_packet and ivf_write_trailer's frame count over a seekable output, written here with the
// count known in advance). The bitstream filters ivf_init inserts (vp9_superframe, av1_metadata) are the caller's
// concern. See NOTICE-IVF.
import type {ReadHandle,WriteHandle} from '@edge-ffmpeg/core';

export class IvfContainerError extends Error {
  constructor(readonly code:'invalid-data'|'unsupported'|'resource-limit',message:string){super(message);this.name='IvfContainerError';}
}
export const IVF_HEADER_SIZE=32;
export const IVF_FRAME_HEADER_SIZE=12;
const rl16=(b:Uint8Array,at:number)=>(b[at]??0)|(b[at+1]??0)<<8;
const rl32=(b:Uint8Array,at:number)=>((b[at]??0)|(b[at+1]??0)<<8|(b[at+2]??0)<<16|(b[at+3]??0)<<24)>>>0;

/** ivfdec.c probe: AVPROBE_SCORE_MAX-2 for "DKIF", version 0 and a 32-byte header length. */
export function ivfProbeScore(buf:Uint8Array):number{
  return buf.length>=8&&buf[0]===0x44&&buf[1]===0x4b&&buf[2]===0x49&&buf[3]===0x46&&rl16(buf,4)===0&&rl16(buf,6)===32?98:0;
}

/** The ff_codec_bmp_tags entries an IVF file can name (riff.c): exact tag first, then avpriv_toupper4. */
const IVF_BMP_TAGS:readonly (readonly [string,string])[]=[['VP31','vp3'],['VP30','vp3'],['VP40','vp4'],['VP50','vp5'],['VP60','vp6'],['VP61','vp6'],['VP62','vp6'],['VP6A','vp6a'],['VP6F','vp6f'],
  ['VP70','vp7'],['VP71','vp7'],['VP80','vp8'],['VP90','vp9'],['AV01','av1']];
export function ivfCodecOfTag(tag:string):string|null{
  for(const [name,codec] of IVF_BMP_TAGS)if(name===tag)return codec;
  const upper=tag.replace(/[a-z]/g,c=>c.toUpperCase());
  for(const [name,codec] of IVF_BMP_TAGS)if(name===upper)return codec;
  return null;
}

export interface IvfHeader {
  /** codec_tag as four characters (latin1). */
  readonly tag:string;
  /** ff_codec_get_id(ff_codec_bmp_tags, tag), null for tags outside the table the port knows. */
  readonly codec:string|null;
  readonly width:number;readonly height:number;
  /** The stream time base after avpriv_set_pts_info's reduction (num/den from the header's rate/scale fields). */
  readonly timeBase:{readonly num:bigint;readonly den:bigint};
  /** The header's frame count (nb_frames, also the stream duration in time-base units). */
  readonly frameCount:number;
}
const gcd=(a:bigint,b:bigint):bigint=>{while(b){const t=a%b;a=b;b=t;}return a;};
/** read_header on the 32-byte file header; "Invalid frame rate" for a zero rate or scale. */
export function parseIvfHeader(head:Uint8Array):IvfHeader{
  if(head.length<IVF_HEADER_SIZE)throw new IvfContainerError('invalid-data','Truncated IVF header');
  const tag=String.fromCharCode(head[8]!,head[9]!,head[10]!,head[11]!);
  const den=BigInt(rl32(head,16)),num=BigInt(rl32(head,20));
  if(!den||!num)throw new IvfContainerError('invalid-data','Invalid frame rate');
  // avpriv_set_pts_info: av_reduce(num, den, INT_MAX); both fields are 32-bit unsigned in the file but int in avio_rl32's caller.
  if(den>0x7fffffffn||num>0x7fffffffn)throw new IvfContainerError('unsupported','IVF time base fields beyond INT_MAX are not implemented');
  const g=gcd(num,den);
  return {tag,codec:ivfCodecOfTag(tag),width:rl16(head,12),height:rl16(head,14),timeBase:{num:num/g,den:den/g},frameCount:rl32(head,24)};
}

/** One read_packet: the payload range, pts (int64) and the frame header position. */
export interface IvfFrame {readonly offset:number;readonly size:number;readonly pts:bigint;readonly position:number}
export interface IvfFile {readonly header:IvfHeader;readonly frames:readonly IvfFrame[]}

/**
 * Walks every frame header of a seekable IVF input. A frame whose payload or header runs past the end of the file is
 * refused (av_get_packet would return a short, corrupt packet); a zero-sized frame is refused as well.
 */
export async function openIvfFile(input:ReadHandle,options:{readonly maxReadBytes:number;readonly maxFrames:number;readonly signal?:AbortSignal}):Promise<IvfFile>{
  const size=input.size;
  if(size>BigInt(Number.MAX_SAFE_INTEGER))throw new IvfContainerError('resource-limit','IVF input too large');
  const total=Number(size);
  const read=async(at:number,length:number)=>{
    const out=new Uint8Array(length);let filled=0;
    while(filled<length){
      options.signal?.throwIfAborted();
      const chunk=await input.readAt(BigInt(at+filled),Math.min(options.maxReadBytes,length-filled),options.signal);
      if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>length-filled)throw new IvfContainerError('invalid-data','Unexpected IVF read length');
      out.set(chunk,filled);filled+=chunk.length;
    }
    return out;
  };
  if(total<IVF_HEADER_SIZE)throw new IvfContainerError('invalid-data','Truncated IVF header');
  const header=parseIvfHeader(await read(0,IVF_HEADER_SIZE));
  const frames:IvfFrame[]=[];let at=IVF_HEADER_SIZE;
  while(at<total){
    if(total-at<IVF_FRAME_HEADER_SIZE)throw new IvfContainerError('unsupported','IVF input ending inside a frame header (a truncated last packet) is not implemented');
    const head=await read(at,IVF_FRAME_HEADER_SIZE),frameSize=rl32(head,0);
    const pts=BigInt.asIntN(64,BigInt(rl32(head,4))|BigInt(rl32(head,8))<<32n);
    if(frameSize>0x7fffffff)throw new IvfContainerError('unsupported','IVF frame sizes beyond INT_MAX are not implemented');
    if(!frameSize)throw new IvfContainerError('unsupported','Empty IVF frames are not implemented');
    if(total-at-IVF_FRAME_HEADER_SIZE<frameSize)throw new IvfContainerError('unsupported','IVF input whose last frame is truncated (a short corrupt packet) is not implemented');
    if(frames.length>=options.maxFrames)throw new IvfContainerError('resource-limit','IVF frame count exceeds the configured budget');
    frames.push({offset:at+IVF_FRAME_HEADER_SIZE,size:frameSize,pts,position:at});
    at+=IVF_FRAME_HEADER_SIZE+frameSize;
  }
  return {header,frames};
}

/** ivfenc.c codec tags (codec_ivf_tags) for the codecs ivf_init accepts. */
const IVF_MUX_TAGS:Readonly<Record<string,string>>={vp8:'VP80',vp9:'VP90',av1:'AV01'};
export interface IvfMuxHeader {readonly codec:'vp8'|'vp9'|'av1';readonly width:number;readonly height:number;readonly timeBase:{readonly num:bigint;readonly den:bigint}}

/** ivf_write_header with the trailer's frame count already in place (ivf_write_trailer patches offset 24 on seekable outputs). */
export function ivfFileHeader(header:IvfMuxHeader,frameCount:number):Uint8Array{
  const tag=IVF_MUX_TAGS[header.codec];
  if(!tag)throw new IvfContainerError('unsupported','Currently only VP8, VP9 and AV1 are supported!');
  const out=new Uint8Array(IVF_HEADER_SIZE),view=new DataView(out.buffer);
  out.set([0x44,0x4b,0x49,0x46]);
  view.setUint16(4,0,true);view.setUint16(6,32,true);
  for(let i=0;i<4;i++)out[8+i]=tag.charCodeAt(i);
  // avio_wl16/avio_wl32 keep the low bits of the int fields.
  view.setUint16(12,header.width&0xffff,true);view.setUint16(14,header.height&0xffff,true);
  view.setUint32(16,Number(BigInt.asUintN(32,header.timeBase.den)),true);view.setUint32(20,Number(BigInt.asUintN(32,header.timeBase.num)),true);
  view.setUint32(24,frameCount>>>0,true);view.setUint32(28,0,true);
  return out;
}
/** ivf_write_packet: the 32-bit size, the 64-bit pts and the payload. */
export function ivfFrameHeader(size:number,pts:bigint):Uint8Array{
  const out=new Uint8Array(IVF_FRAME_HEADER_SIZE),view=new DataView(out.buffer);
  view.setUint32(0,size>>>0,true);view.setBigUint64(4,BigInt.asUintN(64,pts),true);
  return out;
}

/** The ivf muxer over a sequential output: header (with the final frame count), then each packet. */
export async function muxIvf(output:WriteHandle,header:IvfMuxHeader,packets:{readonly count:number;readonly items:()=>AsyncIterable<{readonly data:Uint8Array;readonly pts:bigint}>},options:{readonly maxWriteBytes:number;readonly signal?:AbortSignal}):Promise<void>{
  try{
    const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=options.maxWriteBytes){options.signal?.throwIfAborted();await output.write(data.subarray(at,at+options.maxWriteBytes));}};
    await write(ivfFileHeader(header,packets.count));
    let written=0;
    for await(const packet of packets.items()){
      options.signal?.throwIfAborted();
      await write(ivfFrameHeader(packet.data.length,packet.pts));
      await write(packet.data);
      written++;
    }
    if(written!==packets.count)throw new IvfContainerError('invalid-data','IVF packet count changed while muxing');
    options.signal?.throwIfAborted();
    await output.commit();
  }catch(error){
    try{await output.abort(error);}catch(cleanup){throw new AggregateError([error,cleanup],'IVF mux and cleanup failed');}
    throw error;
  }
}
