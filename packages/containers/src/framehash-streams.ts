// SPDX-License-Identifier: LGPL-2.1-or-later
// Multi-stream framecrc and framemd5 muxers: libavformat/framehash.c ff_framehash_write_header, libavformat/framecrcenc.c
// framecrc_write_packet and libavformat/hashenc.c framehash_write_header/framehash_write_packet at pinned FFmpeg 946fcce0,
// for rawvideo and PCM streams whose packets carry no side data. See ../NOTICE-HASH.
import {muxerSoftware} from './reference-metadata.js';
import type {ReferenceMetadataProfile} from './reference-metadata.js';
import type {WriteHandle} from '@edge-ffmpeg/core';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {createDigest,digestHex} from './hash/digests.js';
import {frameCrcChecksum} from './framecrc.js';
/** One output stream as the header describes it: the stream time base and the codec parameters ff_framehash_write_header prints. */
export type FrameHashStream=
 |{readonly type:'video';readonly timeBase:Rational;readonly codec:string;readonly width:number;readonly height:number;readonly sampleAspectRatio:Rational}
 |{readonly type:'audio';readonly timeBase:Rational;readonly codec:string;readonly sampleRate:number;readonly channelLayout:string};
export interface FrameHashStreamsOptions {readonly maxWriteBytes:number;readonly bitexact?:boolean;readonly metadataProfile?:ReferenceMetadataProfile;readonly signal?:AbortSignal}
const minInt64=-(1n<<63n),maxInt64=(1n<<63n)-1n;
const integer=(value:bigint|null)=>{if(value!==null&&(value<minInt64||value>maxInt64))throw new RangeError('Timestamp exceeds signed 64-bit range');return String(value??minInt64);};
const int32=(value:bigint)=>value>=-2147483648n&&value<=2147483647n;
/** framecrc (Adler-32, F= for packets that are not exactly AV_PKT_FLAG_KEY) or framemd5 (format version 2, MD5) of already
 * interleaved packets (streamIndex selects the stream, timestamps in its time base). Owns and commits (or aborts) the output. */
export async function muxFrameHashStreams(output:WriteHandle,muxer:'framecrc'|'framemd5',streams:readonly FrameHashStream[],packets:AsyncIterable<MediaPacket>,options:FrameHashStreamsOptions):Promise<void>{
 try{
  const {maxWriteBytes,signal}=options;signal?.throwIfAborted();
  if(!Number.isSafeInteger(maxWriteBytes)||maxWriteBytes<1||!streams.length||streams.length>64)throw new RangeError('Invalid framehash output parameters');
  for(const stream of streams){
   if(!int32(stream.timeBase.num)||!int32(stream.timeBase.den)||stream.timeBase.num<1n||stream.timeBase.den<1n||!/^[a-z0-9_]{1,32}$/.test(stream.codec))throw new RangeError('Invalid framehash stream');
   if(stream.type==='video'&&(!Number.isInteger(stream.width)||!Number.isInteger(stream.height)||!int32(stream.sampleAspectRatio.num)||!int32(stream.sampleAspectRatio.den)))throw new RangeError('Invalid framehash video stream');
   if(stream.type==='audio'&&(!Number.isInteger(stream.sampleRate)||stream.sampleRate<1||!/^[a-zA-Z0-9 .()+_-]{1,128}$/.test(stream.channelLayout)))throw new RangeError('Invalid framehash audio stream');
  }
  const encoder=new TextEncoder();
  const write=async(text:string)=>{const bytes=encoder.encode(text);for(let offset=0;offset<bytes.length;offset+=maxWriteBytes){signal?.throwIfAborted();await output.write(bytes.subarray(offset,offset+maxWriteBytes));signal?.throwIfAborted();}};
  let header=muxer==='framemd5'?'#format: frame checksums\n#version: 2\n#hash: MD5\n':'';
  if(!options.bitexact)header+=`#software: ${muxerSoftware(options.metadataProfile)}\n`;
  for(const [index,stream]of streams.entries()){
   header+=`#tb ${index}: ${stream.timeBase.num}/${stream.timeBase.den}\n#media_type ${index}: ${stream.type}\n#codec_id ${index}: ${stream.codec}\n`;
   header+=stream.type==='audio'?`#sample_rate ${index}: ${stream.sampleRate}\n#channel_layout_name ${index}: ${stream.channelLayout}\n`:`#dimensions ${index}: ${stream.width}x${stream.height}\n#sar ${index}: ${stream.sampleAspectRatio.num}/${stream.sampleAspectRatio.den}\n`;
  }
  if(muxer==='framemd5')header+='#stream#, dts,        pts, duration,     size, hash\n';
  await write(header);
  for await(const packet of packets){
   signal?.throwIfAborted();
   if(!Number.isInteger(packet.streamIndex)||packet.streamIndex<0||packet.streamIndex>=streams.length)throw new RangeError('Invalid framehash packet stream');
   const prefix=`${packet.streamIndex}, ${integer(packet.dts).padStart(10)}, ${integer(packet.pts).padStart(10)}, ${integer(packet.duration??0n).padStart(8)}, ${String(packet.data.byteLength).padStart(8)}, `;
   if(muxer==='framemd5'){const digest=createDigest('MD5')!;digest.update(packet.data,signal);await write(`${prefix}${digestHex(digest)}\n`);}
   else await write(`${prefix}0x${frameCrcChecksum(packet.data,signal).toString(16).padStart(8,'0')}${packet.flags===1?'':`, F=0x${packet.flags.toString(16).toUpperCase()}`}\n`);
  }
  signal?.throwIfAborted();await output.commit();
 }catch(error){
  try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'framehash mux failed and output abort failed');}
  throw error;
 }
}
