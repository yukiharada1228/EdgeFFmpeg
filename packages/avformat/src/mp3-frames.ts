import {ExecutionError} from '@edge-ffmpeg/core';import type {ReadHandle} from '@edge-ffmpeg/core';
import {openMp3,Mp3DemuxError} from '@edge-ffmpeg/containers';import type {Mp3Info,Mp3Packet} from '@edge-ffmpeg/containers';
import {Mp3Decoder,Mp3Error} from '@edge-ffmpeg/avcodec';import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {convertFloatPlanarToS16} from '@edge-ffmpeg/swresample';
import type {DecodedAudioMetadata,DecodedAudioSource,DecodedAudioSourceOptions} from './decoded-audio-source.js';
/** The float decoders (mp1float/mp2float/mp3float) decode to fltp, the fixed
 * ones (mp1/mp2/mp3) to s16p. `s16` converts float frames with the reference
 * swresample profile before any frame is split. */
export interface Mp3SourceConfiguration {readonly decoder:'mp1'|'mp1float'|'mp2'|'mp2float'|'mp3'|'mp3float';readonly scalar:boolean;readonly s16:boolean;readonly url:string}
const signature=(info:Mp3Info)=>[info.size,info.dataOffset,info.sampleRate,info.channels,info.samplesPerFrame,info.startSkipSamples,info.firstDiscardSample,info.lastDiscardSample,info.durationTs].join('/');
/** Typed-array planes are reinterpreted as little-endian PCM bytes. */
const littleEndian=new Uint8Array(Uint16Array.of(1).buffer)[0]===1;
const asBytes=(plane:Float32Array|Int16Array)=>{if(!littleEndian)throw new ExecutionError('unsupported-command','MP3 decoding requires a little-endian host');return new Uint8Array(plane.buffer,plane.byteOffset,plane.byteLength);};
/** Demux, decode and apply skip_samples/discard_padding like libavcodec
 * decode.c. Borrowed frames stay valid until the next call or close. */
export function decodeMp3AudioFrames(input:ReadHandle,accepted:Mp3Info,configuration:Mp3SourceConfiguration,options:DecodedAudioSourceOptions):DecodedAudioSource{
 const {resources,signal,maxBytesPerSample=1,inputSeekUs}=options,readBound=Math.min(options.maxReadBytes??65536,resources.budget.maxBufferBytes,65536);
 const fixed=!configuration.decoder.endsWith('float');
 const maxFrameBytes=Math.min(options.maxFrameBytes,resources.budget.maxBufferBytes),size=input.size,readAt=input.readAt.bind(input),acceptedSignature=signature(accepted);
 if(!Number.isSafeInteger(readBound)||readBound<1||!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||!Number.isSafeInteger(maxBytesPerSample)||maxBytesPerSample<1||maxBytesPerSample>8)throw new ExecutionError('resource-budget','Invalid MP3 frame bounds');
 if(inputSeekUs!==undefined)throw new ExecutionError('unsupported-seek','MP3 input seeking is not supported');
 const controller=new AbortController(),active=controller.signal,returned=Symbol('MP3 returned');
 let metadata:DecodedAudioMetadata|null=null,preparing:Promise<DecodedAudioMetadata>|undefined,pending:Promise<IteratorResult<AudioFrameData>>|undefined;
 let closed=false,busy=false,position=0n,at=0,held:AudioFrameData|undefined,releaseHeld:(()=>void)|undefined,skip=0;
 let packets:AsyncIterator<Mp3Packet>|undefined,decoder:Mp3Decoder|undefined;
 const release=()=>{releaseHeld?.();releaseHeld=undefined;held=undefined;at=0;};
 const stop=(reason:unknown)=>{if(!closed){closed=true;release();signal.removeEventListener('abort',abort);resources.signal.removeEventListener('abort',resourceAbort);controller.abort(reason);void packets?.return?.();}};
 const abort=()=>stop(signal.reason),resourceAbort=()=>stop(resources.signal.reason);
 function wait<T>(value:PromiseLike<T>):Promise<T>{return new Promise((resolve,reject)=>{const cancel=()=>{active.removeEventListener('abort',cancel);reject(active.reason);};active.addEventListener('abort',cancel,{once:true});void Promise.resolve(value).then(result=>{active.removeEventListener('abort',cancel);if(active.aborted)reject(active.reason);else resolve(result);},error=>{active.removeEventListener('abort',cancel);reject(active.aborted?active.reason:error);});if(active.aborted)cancel();});}
 const source:ReadHandle=Object.freeze({size,async readAt(offset:bigint,length:number){active.throwIfAborted();const bytes=await wait(readAt(offset,length,active));active.throwIfAborted();return bytes;}});
 signal.addEventListener('abort',abort,{once:true});resources.signal.addEventListener('abort',resourceAbort,{once:true});if(signal.aborted)abort();else if(resources.signal.aborted)resourceAbort();
 const translate=(error:unknown):unknown=>error instanceof Mp3Error||error instanceof Mp3DemuxError?new ExecutionError(error instanceof Mp3DemuxError&&error.code==='unsupported'?'unsupported-command':'invalid-data',error.message):error;
 async function prepare():Promise<DecodedAudioMetadata>{
  if(active.aborted)throw active.reason;
  if(!preparing){preparing=(async()=>{
   const opened=await openMp3(source,{maxReadBytes:readBound,signal:active,url:configuration.url,maxTagBytes:Math.min(16<<20,resources.budget.maxResidentBytes)});
   if(signature(opened.info)!==acceptedSignature)throw new ExecutionError('invalid-data','MP3 metadata changed between decode passes');
   const info=opened.info,mask=info.channels===1?4n:3n,rate=BigInt(info.sampleRate);
   packets=opened.packets()[Symbol.asyncIterator]();
   decoder=new Mp3Decoder({arithmetic:fixed?'fixed':'float',scalar:configuration.scalar});
   const total=info.durationTs===null?0n:info.durationTs*rate/14112000n;
   const sampleFormat=fixed?'s16p' as const:configuration.s16?'s16' as const:'fltp' as const;
   metadata=Object.freeze({channels:info.channels,sampleRate:info.sampleRate,bitsPerSample:fixed||configuration.s16?16:32,totalSamples:total,maxBlockSamples:info.samplesPerFrame,channelMask:mask,channelLayout:info.channels===1?'mono':'stereo',sampleFormat,timeBase:Object.freeze({num:1n,den:rate}),sourceStartUs:0n});return metadata;
  })().catch(error=>{const translated=translate(error);stop(translated);throw translated;});void preparing.catch(()=>{});}
  return preparing;
 }
 /** Decode packets until a frame survives skip/discard, or end of stream. */
 async function decodeNext(meta:DecodedAudioMetadata):Promise<boolean>{
  for(;;){
   const next=await packets!.next();active.throwIfAborted();
   if(next.done)return false;
   const packet=next.value;
   if(packet.data.length>resources.budget.maxBufferBytes)throw new ExecutionError('resource-budget','MP3 packet exceeds the buffer budget');
   const encoded=resources.allocate(packet.data.length);
   let frame;
   try{encoded.data.set(packet.data);frame=decoder!.decode(encoded.data);}finally{encoded.release();}
   if(!frame)continue;
   if(frame.sampleRate!==meta.sampleRate||frame.channels!==meta.channels)throw new ExecutionError('unsupported-command','MP3 stream parameters changed');
   if(packet.skipSamples)skip=packet.skipSamples;
   let first=0,count=frame.samples;
   if(skip>0){if(count<=skip){skip-=count;continue;}first=skip;count-=skip;skip=0;}
   if(packet.discardPadding>0&&packet.discardPadding<=count){if(packet.discardPadding===count)continue;count-=packet.discardPadding;}
   let planes:Uint8Array[],width:number;
   if(meta.sampleFormat==='s16'){const converted=convertFloatPlanarToS16(frame.planes.map(plane=>(plane as Float32Array).subarray(first,first+count)),count,configuration.scalar?'scalar':'aarch64');planes=[asBytes(converted)];width=2;}
   else{planes=frame.planes.map(plane=>asBytes(plane.subarray(first,first+count).slice()));width=meta.sampleFormat==='fltp'?4:2;}
   const bytes=count*meta.channels*width;
   if(bytes>maxFrameBytes)throw new ExecutionError('resource-budget','MP3 decoded frame exceeds the buffer budget');
   releaseHeld=resources.reserveExternalMemory(bytes);
   held={sampleRate:meta.sampleRate,channels:meta.channels,channelLayout:meta.channelLayout,sampleFormat:meta.sampleFormat,samples:count,planes,pts:{value:position,timeBase:meta.timeBase}};
   return true;
  }
 }
 async function next():Promise<IteratorResult<AudioFrameData>>{
  if(busy)throw new ExecutionError('invalid-arguments','Concurrent MP3 frame reads');
  if(active.aborted){if(active.reason===returned)return {done:true,value:undefined};throw active.reason;}
  busy=true;
  pending=(async()=>{try{
   const meta=await prepare();active.throwIfAborted();
   if(held&&at===held.samples)release();
   if(!held&&!await decodeNext(meta)){stop(returned);return {done:true,value:undefined};}
   const frame=held!,packed=meta.sampleFormat==='s16',width=meta.sampleFormat==='fltp'?4:2;
   const count=Math.min(frame.samples-at,Math.floor(resources.budget.maxBufferBytes/(frame.channels*Math.max(width,maxBytesPerSample))));
   if(count<1)throw new ExecutionError('resource-budget','MP3 converted sample exceeds the buffer budget');
   const planes=packed?[frame.planes[0]!.subarray(at*2*frame.channels,(at+count)*2*frame.channels)]:frame.planes.map(plane=>plane.subarray(at*width,(at+count)*width));
   const out={...frame,samples:count,planes,pts:{value:position,timeBase:meta.timeBase}};at+=count;position+=BigInt(count);return {done:false,value:out};
  }catch(error){const translated=translate(error);stop(translated);throw translated;}finally{busy=false;}})();return pending;
 }
 async function close(){stop(returned);await Promise.allSettled([preparing,pending]);}
 return {[Symbol.asyncIterator](){return this;},get metadata(){return metadata;},prepare,next,close,async return(){await close();return {done:true,value:undefined};},async throw(reason?:unknown){await close();throw reason;}};
}
