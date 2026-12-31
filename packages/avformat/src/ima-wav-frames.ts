import {ExecutionError} from '@edge-ffmpeg/core';import type {ReadHandle} from '@edge-ffmpeg/core';
import {openWav,wavAdpcmBlockSamples} from '@edge-ffmpeg/containers';import type {WavInfo} from '@edge-ffmpeg/containers';
import {AdpcmMsError,decodeAdpcmMsBlock,decodeImaWavBlock,ImaWavError} from '@edge-ffmpeg/avcodec';import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {channelLayoutName} from '@edge-ffmpeg/avutil';
import type {DecodedAudioMetadata,DecodedAudioSource,DecodedAudioSourceOptions} from './decoded-audio-source.js';
const signature=(info:WavInfo)=>[info.codec,info.channels,info.sampleRate,info.blockAlign,info.dataOffset,info.dataBytes,info.channelMask,info.durationSamples,info.imaWav?.bitsPerCode,info.imaWav?.byteRate,info.imaWav?.factSamples,info.imaWav?.hasMetadata,info.adpcmMs?.byteRate,info.adpcmMs?.factSamples,info.adpcmMs?.hasMetadata].join('/');
/** Container metadata/ranges stay outside the codec. Borrowed planar blocks are
 * reserved through Core and released before the following block or any close.
 * Serves adpcm_ima_wav and adpcm_ms (WAVE_FORMAT_ADPCM) blocks alike: only the block decoder and its sample count differ. */
export function decodeImaWavAudioFrames(input:ReadHandle,accepted:WavInfo,options:DecodedAudioSourceOptions):DecodedAudioSource{
 const {resources,signal,maxBytesPerSample=1,inputSeekUs}=options,readBound=Math.min(options.maxReadBytes??65536,resources.budget.maxBufferBytes,65536);
 const maxFrameBytes=Math.min(options.maxFrameBytes,resources.budget.maxBufferBytes),size=input.size,readAt=input.readAt.bind(input),acceptedSignature=signature(accepted);
 if(!Number.isSafeInteger(readBound)||readBound<1||!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||!Number.isSafeInteger(maxBytesPerSample)||maxBytesPerSample<1||maxBytesPerSample>8)throw new ExecutionError('resource-budget','Invalid IMA WAV frame bounds');
 const controller=new AbortController(),active=controller.signal,returned=Symbol('IMA WAV returned');
 let metadata:DecodedAudioMetadata|null=null,info:WavInfo,preparing:Promise<DecodedAudioMetadata>|undefined,pending:Promise<IteratorResult<AudioFrameData>>|undefined;
 let closed=false,busy=false,offset=0n,position=0n,at=0,held:AudioFrameData|undefined,releaseHeld:(()=>void)|undefined,malformed=false;
 const release=()=>{releaseHeld?.();releaseHeld=undefined;held=undefined;at=0;};
 const stop=(reason:unknown)=>{if(!closed){closed=true;release();signal.removeEventListener('abort',abort);resources.signal.removeEventListener('abort',resourceAbort);controller.abort(reason);}};
 const abort=()=>stop(signal.reason),resourceAbort=()=>stop(resources.signal.reason);
 function wait<T>(value:PromiseLike<T>):Promise<T>{return new Promise((resolve,reject)=>{const cancel=()=>{active.removeEventListener('abort',cancel);reject(active.reason);};active.addEventListener('abort',cancel,{once:true});void Promise.resolve(value).then(result=>{active.removeEventListener('abort',cancel);if(active.aborted)reject(active.reason);else resolve(result);},error=>{active.removeEventListener('abort',cancel);reject(active.aborted?active.reason:error);});if(active.aborted)cancel();});}
 const source:ReadHandle=Object.freeze({size,async readAt(position:bigint,length:number){active.throwIfAborted();const bytes=await wait(readAt(position,length,active));active.throwIfAborted();return bytes;}});
 signal.addEventListener('abort',abort,{once:true});resources.signal.addEventListener('abort',resourceAbort,{once:true});if(signal.aborted)abort();else if(resources.signal.aborted)resourceAbort();
 async function prepare():Promise<DecodedAudioMetadata>{
  if(active.aborted)throw active.reason;
  if(!preparing){preparing=(async()=>{
   const opened=await openWav(source,{maxReadBytes:readBound,signal:active});info=opened.info;
   const ima=info.imaWav??info.adpcmMs;
   if(!ima||signature(info)!==acceptedSignature)throw new ExecutionError('invalid-data',`${info.adpcmMs?'ADPCM MS':'IMA WAV'} metadata changed between decode passes`);
   const rate=BigInt(info.sampleRate),near=(n:bigint,d:bigint)=>n<0n?-((-n+d/2n)/d):(n+d/2n)/d;
   let inputSeekTarget:bigint|undefined;
   if(inputSeekUs!==undefined){
    inputSeekTarget=near(inputSeekUs*rate,1000000n);
    const timestamp=inputSeekTarget<0n?0n:inputSeekTarget,byteRate=BigInt(ima.byteRate||info.blockAlign*info.sampleRate);
    const blocks=timestamp*byteRate/(rate*BigInt(info.blockAlign));offset=blocks*BigInt(info.blockAlign);position=near(offset*rate,byteRate);
   }
   const last=Number(info.dataBytes<BigInt(info.blockAlign)?info.dataBytes:BigInt(info.blockAlign));
   const maxSamples=Math.max(1,wavAdpcmBlockSamples(info,last));
   const mask=BigInt(info.channelMask??(info.channels===1?4:3));
   metadata=Object.freeze({channels:info.channels,sampleRate:info.sampleRate,bitsPerSample:16,totalSamples:info.durationSamples,maxBlockSamples:maxSamples,channelMask:mask,channelLayout:channelLayoutName(mask)||`${info.channels} channels`,sampleFormat:'s16p' as const,timeBase:Object.freeze({num:1n,den:rate}),sourceStartUs:0n,...(inputSeekTarget===undefined?{}:{inputSeekTarget})});return metadata;
  })().catch(error=>{stop(error);throw error;});void preparing.catch(()=>{});}
  return preparing;
 }
 async function next():Promise<IteratorResult<AudioFrameData>>{
  if(busy)throw new ExecutionError('invalid-arguments','Concurrent IMA WAV frame reads');
  if(active.aborted){if(active.reason===returned)return {done:true,value:undefined};throw active.reason;}
  busy=true;
  pending=(async()=>{try{
   const meta=await prepare();active.throwIfAborted();
   if(held&&at===held.samples)release();
   if(!held){
    if(malformed)throw new ExecutionError('invalid-data',info.adpcmMs?'Incomplete ADPCM MS block':'Incomplete IMA WAV block group');
    if(offset>=info.dataBytes){stop(returned);return {done:true,value:undefined};}
    const length=Number(info.dataBytes-offset<BigInt(info.blockAlign)?info.dataBytes-offset:BigInt(info.blockAlign));
    const samples=wavAdpcmBlockSamples(info,length),bytes=samples*info.channels*2;
    if(length>resources.budget.maxBufferBytes||bytes>maxFrameBytes)throw new ExecutionError('resource-budget','IMA WAV encoded/decoded block exceeds the buffer budget');
    const encoded=resources.allocate(length);try{
     let filled=0;while(filled<length){const requested=Math.min(readBound,length-filled),chunk=await source.readAt(info.dataOffset+offset+BigInt(filled),requested,active);if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>requested)throw new ExecutionError('invalid-data','Invalid IMA WAV source read');encoded.data.set(chunk,filled);filled+=chunk.length;}
     active.throwIfAborted();releaseHeld=resources.reserveExternalMemory(bytes);
     const packet={streamIndex:0,data:encoded.data,pts:position,dts:position,duration:null,timeBase:meta.timeBase,flags:1},format={channels:meta.channels,sampleRate:meta.sampleRate,blockAlign:info.blockAlign,channelLayout:meta.channelLayout};
     const decoded=info.imaWav?decodeImaWavBlock(packet,{...format,bitsPerCode:info.imaWav.bitsPerCode},{maxFrameBytes,signal:active}):decodeAdpcmMsBlock(packet,format,{maxFrameBytes,signal:active});
     held=decoded.frame;malformed=decoded.bytesConsumed<length;offset+=BigInt(length);
    }catch(error){if(error instanceof ImaWavError||error instanceof AdpcmMsError)throw new ExecutionError('invalid-data',error.message);throw error;}finally{encoded.release();}
   }
   const count=Math.min(held.samples-at,Math.floor(resources.budget.maxBufferBytes/(held.channels*Math.max(2,maxBytesPerSample))));
   if(count<1)throw new ExecutionError('resource-budget','IMA WAV converted sample exceeds the buffer budget');
   const frame={...held,samples:count,planes:held.planes.map(plane=>plane.subarray(at*2,(at+count)*2)),pts:{value:position,timeBase:meta.timeBase}};at+=count;position+=BigInt(count);return {done:false,value:frame};
  }catch(error){stop(error);throw error;}finally{busy=false;}})();return pending;
 }
 async function close(){stop(returned);await Promise.allSettled([preparing,pending]);}
 return {[Symbol.asyncIterator](){return this;},get metadata(){return metadata;},prepare,next,close,async return(){await close();return {done:true,value:undefined};},async throw(reason?:unknown){await close();throw reason;}};
}
