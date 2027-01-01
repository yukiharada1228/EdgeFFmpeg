// SPDX-License-Identifier: LGPL-2.1-or-later
// Stream copy of the mp3 demuxer's packets (MPEG audio Layer I/II/III) into
// the framecrc/framemd5 listings: libavformat/framehash.c
// (ff_framehash_write_header), framecrcenc.c and hashenc.c rows, with the
// AV_PKT_DATA_SKIP_SAMPLES side data libavformat/demux.c attaches, at pinned
// FFmpeg 946fcce0. See NOTICE-HASH and NOTICE-MP3.
import type {WriteHandle} from '@edge-ffmpeg/core';
import type {PacketSideData} from '@edge-ffmpeg/avutil';
import {ffmpegReferenceMuxerSoftware} from './reference-metadata.js';
import type {PacketListing} from './framecrc.js';
import type {Mp3Packet} from './mp3.js';

export interface MpegAudioCopyListingFormat {
 readonly codec:'mp1'|'mp2'|'mp3';readonly sampleRate:number;readonly channelLayout:'mono'|'stereo';
 /** ts_offset in 1/14112000 units: packet timestamps are shifted by it (-start_time without -copyts). */
 readonly timestampOffset:bigint;
}
export interface MpegAudioCopyListingOptions {
 readonly listing:PacketListing;readonly maxWriteBytes:number;readonly bitexact?:boolean;readonly signal?:AbortSignal;
 /** -frames:a: the number of packets written. */
 readonly maxPackets?:bigint;
}
const minInt64=-(1n<<63n),maxInt64=(1n<<63n)-1n;
const integer=(value:bigint)=>{if(value<minInt64||value>maxInt64)throw new RangeError('Timestamp exceeds signed 64-bit range');return String(value);};
/** The 10-byte skip side data: le32 skip_samples, le32 discard_padding, two zero reason bytes. */
function skipSideData(skip:number,discard:number):PacketSideData{
 const data=new Uint8Array(10),view=new DataView(data.buffer);
 view.setUint32(0,skip>>>0,true);view.setUint32(4,discard>>>0,true);
 return Object.freeze({type:'skip_samples' as const,data});
}
/** One stream-copied MPEG audio stream as a framecrc or framemd5 listing. Owns and commits (or aborts) the output. */
export async function muxMpegAudioCopyListing(output:WriteHandle,format:MpegAudioCopyListingFormat,packets:AsyncIterable<Mp3Packet>,options:MpegAudioCopyListingOptions):Promise<void>{
 try{
  const {maxWriteBytes,signal,listing}=options;signal?.throwIfAborted();
  if(!Number.isSafeInteger(maxWriteBytes)||maxWriteBytes<1||!['mp1','mp2','mp3'].includes(format.codec)||!Number.isInteger(format.sampleRate)||format.sampleRate<1||!['mono','stereo'].includes(format.channelLayout)||typeof format.timestampOffset!=='bigint'||(options.maxPackets!==undefined&&(typeof options.maxPackets!=='bigint'||options.maxPackets<0n)))throw new RangeError('Invalid MPEG audio copy listing parameters');
  const encoder=new TextEncoder();
  const write=async(text:string)=>{const bytes=encoder.encode(text);for(let offset=0;offset<bytes.length;offset+=maxWriteBytes){signal?.throwIfAborted();await output.write(bytes.subarray(offset,offset+maxWriteBytes));signal?.throwIfAborted();}};
  await write(listing.preamble);
  if(!options.bitexact)await write('#software: '+ffmpegReferenceMuxerSoftware+'\n');
  await write(`#tb 0: 1/14112000\n#media_type 0: audio\n#codec_id 0: ${format.codec}\n#sample_rate 0: ${format.sampleRate}\n#channel_layout_name 0: ${format.channelLayout}\n`);
  await write(listing.columns);
  let written=0n;
  for await(const packet of packets){
   signal?.throwIfAborted();
   if(options.maxPackets!==undefined&&written>=options.maxPackets)break;
   const sum=listing.row();sum.update(packet.data,signal);
   const side=packet.skipSamples||packet.discardPadding?[skipSideData(packet.skipSamples,packet.discardPadding)]:undefined;
   const ts=integer(packet.pts+format.timestampOffset).padStart(10);
   await write(`0, ${ts}, ${ts}, ${integer(packet.duration).padStart(8)}, ${String(packet.data.length).padStart(8)}, ${sum.finish(1,side)}\n`);
   written++;
  }
  signal?.throwIfAborted();
  await output.commit();
 }catch(error){
  try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'MPEG audio copy listing and output abort failed');}
  throw error;
 }
}
