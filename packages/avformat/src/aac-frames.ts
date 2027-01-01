// SPDX-License-Identifier: LGPL-2.1-or-later
// Decoded AAC audio for the shared decoded-audio passes: the pinned libavcodec/decode.c discard_samples rules
// (skip_samples and discard_padding side data, AV_FRAME_FLAG_DISCARD) over the AAC-LC decoder. See NOTICE-AAC.
import {ExecutionError} from '@edge-ffmpeg/core';
import {AacDecoder,AacError} from '@edge-ffmpeg/avcodec';
import type {AacDecodedFrame} from '@edge-ffmpeg/avcodec';
import {channelLayoutName} from '@edge-ffmpeg/avutil';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {convertFloatPlanarToS16} from '@edge-ffmpeg/swresample';
import type {DecodedAudioMetadata,DecodedAudioSource,DecodedAudioSourceOptions} from './decoded-audio-source.js';

/** One demuxed AAC packet with the side data decode.c reads. */
export interface AacSourcePacket {
 readonly data:Uint8Array;
 /** AV_PKT_DATA_SKIP_SAMPLES: skip_samples and discard_padding. */
 readonly skipSamples?:number;readonly discardPadding?:number;
 /** AV_PKT_FLAG_DISCARD */
 readonly discard?:boolean;
}
/** The demuxed stream: decoder parameters (extradata, codecpar sample rate/channels) and a fresh packet iterator per pass. */
export interface AacPacketSource {
 readonly label:string;readonly extradata:Uint8Array|null;readonly sampleRate:number;readonly channels:number;
 /** A stable identity of the demuxed stream; both passes must agree. */
 readonly signature:string;
 packets(signal:AbortSignal):AsyncIterator<AacSourcePacket>;
}
/** The float decoder produces fltp; `s16` converts whole frames with the reference swresample profile first. */
export interface AacSourceConfiguration {readonly s16:boolean;/** The output format: AIFF above two channels needs the mov_chan.c layout tags, which are not ported. */readonly format:string}
const littleEndian=new Uint8Array(Uint16Array.of(1).buffer)[0]===1;
const asBytes=(plane:Float32Array|Int16Array)=>{if(!littleEndian)throw new ExecutionError('unsupported-command','AAC decoding requires a little-endian host');return new Uint8Array(plane.buffer,plane.byteOffset,plane.byteLength);};
/** Decoder errors: unsupported streams stay refusals; decoding failures are invalid data (Native drops the packet). */
export const translateAacError=(error:unknown):unknown=>error instanceof AacError?new ExecutionError(error.code==='unsupported'?'unsupported-command':'invalid-data',error.message):error;

/** Demux, decode and apply skip_samples/discard_padding like libavcodec/decode.c. Borrowed frames stay valid until the next call or close. */
export function decodeAacAudioFrames(source:AacPacketSource,configuration:AacSourceConfiguration,options:DecodedAudioSourceOptions):DecodedAudioSource{
 const {resources,signal,maxBytesPerSample=1,inputSeekUs}=options;
 const maxFrameBytes=Math.min(options.maxFrameBytes,resources.budget.maxBufferBytes);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||!Number.isSafeInteger(maxBytesPerSample)||maxBytesPerSample<1||maxBytesPerSample>8)throw new ExecutionError('resource-budget','Invalid AAC frame bounds');
 if(inputSeekUs!==undefined)throw new ExecutionError('unsupported-seek','AAC input seeking is not supported');
 const controller=new AbortController(),active=controller.signal,returned=Symbol('AAC returned');
 let metadata:DecodedAudioMetadata|null=null,preparing:Promise<DecodedAudioMetadata>|undefined,pending:Promise<IteratorResult<AudioFrameData>>|undefined;
 let closed=false,busy=false,position=0n,at=0,held:AudioFrameData|undefined,releaseHeld:(()=>void)|undefined,skip=0;
 let packets:AsyncIterator<AacSourcePacket>|undefined,decoder:AacDecoder|undefined,first:{frame:AacDecodedFrame;packet:AacSourcePacket}|undefined;
 const release=()=>{releaseHeld?.();releaseHeld=undefined;held=undefined;at=0;};
 const stop=(reason:unknown)=>{if(!closed){closed=true;release();signal.removeEventListener('abort',abort);resources.signal.removeEventListener('abort',resourceAbort);controller.abort(reason);void packets?.return?.();}};
 const abort=()=>stop(signal.reason),resourceAbort=()=>stop(resources.signal.reason);
 signal.addEventListener('abort',abort,{once:true});resources.signal.addEventListener('abort',resourceAbort,{once:true});if(signal.aborted)abort();else if(resources.signal.aborted)resourceAbort();
 const translate=translateAacError;
 /** The next decoded frame with its packet, or null at the end of the stream. */
 async function decodeOne():Promise<{frame:AacDecodedFrame;packet:AacSourcePacket}|null>{
  for(;;){
   const next=await packets!.next();active.throwIfAborted();
   if(next.done)return null;
   const packet=next.value;
   if(packet.data.length>resources.budget.maxBufferBytes)throw new ExecutionError('resource-budget','AAC packet exceeds the buffer budget');
   // decode.c never sends empty packets to the decoder (they end the stream); demuxers here do not produce them.
   if(!packet.data.length)throw new ExecutionError('unsupported-command','Empty AAC packets are not supported');
   const encoded=resources.allocate(packet.data.length);
   let frame;
   try{encoded.data.set(packet.data);frame=decoder!.decode(encoded.data);}finally{encoded.release();}
   if(frame)return {frame,packet};
  }
 }
 async function prepare():Promise<DecodedAudioMetadata>{
  if(active.aborted)throw active.reason;
  if(!preparing){preparing=(async()=>{
   packets=source.packets(active);
   decoder=new AacDecoder({extradata:source.extradata,sampleRate:source.sampleRate,channels:source.channels});
   // avformat_find_stream_info decodes the first frame: its sample rate and layout are the stream's (and the first
   // frame settles implicit SBR, refused by the decoder).
   const decoded=await decodeOne();
   if(!decoded)throw new ExecutionError('invalid-data',`${source.label} stream has no decodable AAC frame`);
   first=decoded;
   const frame=decoded.frame,mask=frame.channelMask;
   if(!mask)throw new ExecutionError('unsupported-command','AAC channel layouts without a native channel order are not implemented');
   if(configuration.format==='aiff'&&frame.channels>2)throw new ExecutionError('unsupported-command','AIFF output with more than two channels (the CHAN chunk layout tags of ff_mov_write_chan) is not implemented');
   const rate=frame.sampleRate,sampleFormat=configuration.s16?'s16' as const:'fltp' as const;
   metadata=Object.freeze({channels:frame.channels,sampleRate:rate,bitsPerSample:configuration.s16?16:32,totalSamples:0n,maxBlockSamples:1024,channelMask:mask,channelLayout:channelLayoutName(mask),sampleFormat,timeBase:Object.freeze({num:1n,den:BigInt(rate)}),sourceStartUs:0n});
   return metadata;
  })().catch(error=>{const translated=translate(error);stop(translated);throw translated;});void preparing.catch(()=>{});}
  return preparing;
 }
 /** Decode packets until a frame survives skip/discard, or end of stream. */
 async function decodeNext(meta:DecodedAudioMetadata):Promise<boolean>{
  for(;;){
   let decoded=first;first=undefined;
   decoded??=await decodeOne()??undefined;
   if(!decoded)return false;
   const {frame,packet}=decoded;
   if(frame.sampleRate!==meta.sampleRate||frame.channels!==meta.channels||frame.channelMask!==meta.channelMask)throw new ExecutionError('unsupported-command','AAC stream parameters changed mid-stream');
   // discard_samples: skip side data, then AV_FRAME_FLAG_DISCARD, then the remaining skip, then discard_padding.
   if(packet.skipSamples)skip=packet.skipSamples;
   skip=Math.max(0,skip);
   if(packet.discard){skip=Math.max(0,skip-frame.samples);continue;}
   let start=0,count=frame.samples;
   if(skip>0){if(count<=skip){skip-=count;continue;}start=skip;count-=skip;skip=0;}
   const padding=packet.discardPadding??0;
   if(padding>0&&padding<=count){if(padding===count)continue;count-=padding;}
   let planes:Uint8Array[],width:number;
   if(meta.sampleFormat==='s16'){const converted=convertFloatPlanarToS16(frame.planes.map(plane=>plane.subarray(start,start+count)),count,'aarch64');planes=[asBytes(converted)];width=2;}
   else{planes=frame.planes.map(plane=>asBytes(plane.subarray(start,start+count).slice()));width=4;}
   const bytes=count*meta.channels*width;
   if(bytes>maxFrameBytes)throw new ExecutionError('resource-budget','AAC decoded frame exceeds the buffer budget');
   releaseHeld=resources.reserveExternalMemory(bytes);
   held={sampleRate:meta.sampleRate,channels:meta.channels,channelLayout:meta.channelLayout,sampleFormat:meta.sampleFormat,samples:count,planes,pts:{value:position,timeBase:meta.timeBase}};
   return true;
  }
 }
 async function next():Promise<IteratorResult<AudioFrameData>>{
  if(busy)throw new ExecutionError('invalid-arguments','Concurrent AAC frame reads');
  if(active.aborted){if(active.reason===returned)return {done:true,value:undefined};throw active.reason;}
  busy=true;
  pending=(async()=>{try{
   const meta=await prepare();active.throwIfAborted();
   if(held&&at===held.samples)release();
   if(!held&&!await decodeNext(meta)){stop(returned);return {done:true,value:undefined};}
   const frame=held!,packed=meta.sampleFormat==='s16',width=packed?2:4;
   const count=Math.min(frame.samples-at,Math.floor(resources.budget.maxBufferBytes/(frame.channels*Math.max(width,maxBytesPerSample))));
   if(count<1)throw new ExecutionError('resource-budget','AAC converted sample exceeds the buffer budget');
   const planes=packed?[frame.planes[0]!.subarray(at*2*frame.channels,(at+count)*2*frame.channels)]:frame.planes.map(plane=>plane.subarray(at*width,(at+count)*width));
   const out={...frame,samples:count,planes,pts:{value:position,timeBase:meta.timeBase}};at+=count;position+=BigInt(count);return {done:false,value:out};
  }catch(error){const translated=translate(error);stop(translated);throw translated;}finally{busy=false;}})();return pending;
 }
 async function close(){stop(returned);await Promise.allSettled([preparing,pending]);}
 return {[Symbol.asyncIterator](){return this;},get metadata(){return metadata;},prepare,next,close,async return(){await close();return {done:true,value:undefined};},async throw(reason?:unknown){await close();throw reason;}};
}
