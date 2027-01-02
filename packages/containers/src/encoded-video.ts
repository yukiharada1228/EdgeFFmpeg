// SPDX-License-Identifier: LGPL-2.1-or-later
// framecrc (libavformat/framecrcenc.c, framehash.c header) and rawvideo
// (rawenc.c) muxing for one compressed intra-only video stream. See NOTICE-AVI.
import type {WriteHandle} from '@edge-ffmpeg/core';
import {frameCrcChecksum} from './framecrc.js';
import {muxerSoftware} from './reference-metadata.js';
import type {ReferenceMetadataProfile} from './reference-metadata.js';

export class EncodedVideoMuxError extends Error {}
export interface EncodedVideoStream {readonly codecName:string;readonly width:number;readonly height:number;readonly extradata:Uint8Array;readonly timeBase:{readonly num:bigint;readonly den:bigint}}
export interface EncodedVideoMuxOptions {readonly format:'framecrc'|'rawvideo';readonly bitexact:boolean;readonly metadataProfile?:ReferenceMetadataProfile;readonly maxWriteBytes:number;readonly signal?:AbortSignal}
/** Packets are keyframes with consecutive pts/dts from zero and duration one. */
export async function muxEncodedVideo(output:WriteHandle,stream:EncodedVideoStream,packets:AsyncIterable<Uint8Array>,options:EncodedVideoMuxOptions):Promise<void>{
 try{
  const {maxWriteBytes,signal}=options;signal?.throwIfAborted();
  if(!Number.isSafeInteger(maxWriteBytes)||maxWriteBytes<1)throw new EncodedVideoMuxError('Invalid encoded video write budget');
  if(!/^[a-z0-9_]+$/.test(stream.codecName)||stream.timeBase.num<=0n||stream.timeBase.den<=0n)throw new EncodedVideoMuxError('Invalid encoded video stream');
  const encoder=new TextEncoder(),write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=maxWriteBytes){signal?.throwIfAborted();await output.write(data.subarray(at,at+maxWriteBytes));signal?.throwIfAborted();}};
  const framecrc=options.format==='framecrc';
  if(framecrc){
   let header='';
   if(stream.extradata.length)header+=`#extradata 0: ${String(stream.extradata.length).padStart(8)}, 0x${frameCrcChecksum(stream.extradata,signal).toString(16).padStart(8,'0')}\n`;
   if(!options.bitexact)header+='#software: '+muxerSoftware(options.metadataProfile)+'\n';
   header+=`#tb 0: ${stream.timeBase.num}/${stream.timeBase.den}\n#media_type 0: video\n#codec_id 0: ${stream.codecName}\n#dimensions 0: ${stream.width}x${stream.height}\n#sar 0: 0/1\n`;
   await write(encoder.encode(header));
  }
  let index=0;
  for await(const data of packets){
   signal?.throwIfAborted();
   if(!(data instanceof Uint8Array))throw new EncodedVideoMuxError('Invalid encoded video packet');
   if(framecrc){const pts=String(index).padStart(10);await write(encoder.encode(`0, ${pts}, ${pts}, ${String(1).padStart(8)}, ${String(data.length).padStart(8)}, 0x${frameCrcChecksum(data,signal).toString(16).padStart(8,'0')}\n`));}
   else await write(data);
   index++;
  }
  signal?.throwIfAborted();await output.commit();
 }catch(error){try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'Encoded video mux failed and output abort failed');}throw error;}
}
