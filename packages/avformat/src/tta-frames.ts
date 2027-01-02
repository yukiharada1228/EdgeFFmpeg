// SPDX-License-Identifier: LGPL-2.1-or-later
// Demuxer-to-decoder glue for TTA (libavformat/tta.c packets into libavcodec/tta.c frames). See NOTICE-TTA.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {ReadHandle} from '@edge-ffmpeg/core';
import {openTta,ttaSeekFrame,TtaDemuxError} from '@edge-ffmpeg/containers';
import type {TtaDemuxInfo} from '@edge-ffmpeg/containers';
import {decodeTtaFrame,parseTtaExtradata,ttaFrameBytes,TtaError} from '@edge-ffmpeg/avcodec';
import type {TtaDecoderConfig} from '@edge-ffmpeg/avcodec';
import {channelLayoutName} from '@edge-ffmpeg/avutil';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import type {DecodedAudioMetadata,DecodedAudioSource,DecodedAudioSourceOptions} from './decoded-audio-source.js';

/** Errors keep the pinned ffmpeg exit status where Native fails the same way. */
export function ttaExecutionError(error:unknown):unknown{
 if(error instanceof TtaDemuxError)return new ExecutionError(error.code==='unsupported'?'unsupported-command':error.code==='resource-limit'?'resource-budget':'invalid-data',error.message,{exitCode:error.exitCode});
 if(error instanceof TtaError){
  if(error.code==='resource-limit')return new ExecutionError('resource-budget',error.message);
  if(error.code==='unsupported')return new ExecutionError('unsupported-command',error.message);
  return new ExecutionError('invalid-data',error.message,{exitCode:error.code==='invalid-argument'?234:183});
 }
 return error;
}
/** The layout decoded frames carry: tta_channel_layouts for two to eight channels. Mono and five channels stay
 * AV_CHANNEL_ORDER_UNSPEC (the CLI guesses a layout only for the demuxer's codecpar, not for decoded frames), so WAV
 * writes a zero channel mask and framecrc names "N channels". */
export function ttaChannelLayout(config:Pick<TtaDecoderConfig,'channels'|'channelMask'>):{mask:bigint;name:string}{
 if(config.channels<1||config.channels>8)throw new ExecutionError('unsupported-command','TTA input with more than eight channels is not supported');
 if(config.channelMask!==null)return {mask:config.channelMask,name:channelLayoutName(config.channelMask)};
 return {mask:0n,name:`${config.channels} channels`};
}
const signature=(info:TtaDemuxInfo)=>[info.format,info.channels,info.bitsPerCodedSample,info.sampleRate,info.durationSamples,info.totalFrames,info.dataOffset,...info.frameSizes].join('/');
/** Decoded TTA frames as a borrowed interleaved source. The decoder resets its state per packet, so a seek simply
 * starts at the index entry tta_read_seek selects. */
export function decodeTtaAudioFrames(input:ReadHandle,accepted:TtaDemuxInfo,options:DecodedAudioSourceOptions):DecodedAudioSource{
 const {resources,signal,maxBytesPerSample=1,inputSeekUs}=options,readBound=Math.min(options.maxReadBytes??65536,resources.budget.maxBufferBytes,65536);
 const maxFrameBytes=Math.min(options.maxFrameBytes,resources.budget.maxBufferBytes),acceptedSignature=signature(accepted);
 if(!Number.isSafeInteger(readBound)||readBound<1||!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||!Number.isSafeInteger(maxBytesPerSample)||maxBytesPerSample<1||maxBytesPerSample>8)throw new ExecutionError('resource-budget','Invalid TTA frame bounds');
 const controller=new AbortController(),active=controller.signal,returned=Symbol('TTA returned');
 let metadata:DecodedAudioMetadata|null=null,preparing:Promise<DecodedAudioMetadata>|undefined,pending:Promise<IteratorResult<AudioFrameData>>|undefined;
 let closed=false,busy=false,position=0n,at=0,held:{samples:number;data:Uint8Array}|undefined,releaseHeld:(()=>void)|undefined;
 let packets:AsyncIterator<import('@edge-ffmpeg/avutil').MediaPacket>|undefined,config:TtaDecoderConfig,width=2;
 const release=()=>{releaseHeld?.();releaseHeld=undefined;held=undefined;at=0;};
 const stop=(reason:unknown)=>{if(!closed){closed=true;release();signal.removeEventListener('abort',abort);resources.signal.removeEventListener('abort',resourceAbort);controller.abort(reason);void packets?.return?.();}};
 const abort=()=>stop(signal.reason),resourceAbort=()=>stop(resources.signal.reason);
 function wait<T>(value:PromiseLike<T>):Promise<T>{return new Promise((resolve,reject)=>{const cancel=()=>{active.removeEventListener('abort',cancel);reject(active.reason);};active.addEventListener('abort',cancel,{once:true});void Promise.resolve(value).then(result=>{active.removeEventListener('abort',cancel);if(active.aborted)reject(active.reason);else resolve(result);},error=>{active.removeEventListener('abort',cancel);reject(active.aborted?active.reason:error);});if(active.aborted)cancel();});}
 const source:ReadHandle=Object.freeze({size:input.size,async readAt(offset:bigint,length:number){active.throwIfAborted();const bytes=await wait(input.readAt(offset,length,active));active.throwIfAborted();return bytes;}});
 signal.addEventListener('abort',abort,{once:true});resources.signal.addEventListener('abort',resourceAbort,{once:true});if(signal.aborted)abort();else if(resources.signal.aborted)resourceAbort();
 async function prepare():Promise<DecodedAudioMetadata>{
  if(active.aborted)throw active.reason;
  if(!preparing){preparing=(async()=>{
   try{
    const opened=await openTta(source,{maxReadBytes:readBound,maxTableBytes:resources.budget.maxResidentBytes,signal:active});
    if(signature(opened.info)!==acceptedSignature)throw new ExecutionError('invalid-data','TTA metadata changed between decode passes');
    config=parseTtaExtradata(opened.info.extradata);width=[1,2,4][config.bytesPerSample-1]!;
    if(ttaFrameBytes(config)>resources.budget.maxResidentBytes)throw new ExecutionError('resource-budget','TTA frame exceeds the resident memory budget');
    const rate=BigInt(opened.info.sampleRate),near=(n:bigint,d:bigint)=>n<0n?-((-n+d/2n)/d):(n+d/2n)/d;
    let inputSeekTarget:bigint|undefined,startFrame=0;
    if(inputSeekUs!==undefined){
     inputSeekTarget=near(inputSeekUs*rate,1000000n);
     startFrame=ttaSeekFrame(opened.info,inputSeekTarget);
     if(startFrame<0)throw new ExecutionError('unsupported-command','Negative TTA input seeks are not supported');
     position=BigInt(startFrame)*BigInt(opened.info.frameSize);
    }
    packets=opened.packets(startFrame,Math.min(resources.budget.maxResidentBytes,0x3fffffff))[Symbol.asyncIterator]();
    const layout=ttaChannelLayout(config);
    metadata=Object.freeze({channels:config.channels,sampleRate:config.sampleRate,bitsPerSample:config.bitsPerRawSample,totalSamples:opened.info.durationSamples,maxBlockSamples:config.frameLength,channelMask:layout.mask,channelLayout:layout.name,sampleFormat:config.sampleFormat,timeBase:Object.freeze({num:1n,den:rate}),sourceStartUs:0n,...(inputSeekTarget===undefined?{}:{inputSeekTarget})});return metadata;
   }catch(error){throw ttaExecutionError(error);}
  })().catch(error=>{stop(error);throw error;});void preparing.catch(()=>{});}
  return preparing;
 }
 async function next():Promise<IteratorResult<AudioFrameData>>{
  if(busy)throw new ExecutionError('invalid-arguments','Concurrent TTA frame reads');
  if(active.aborted){if(active.reason===returned)return {done:true,value:undefined};throw active.reason;}
  busy=true;
  pending=(async()=>{try{
   const meta=await prepare();active.throwIfAborted();
   if(held&&at===held.samples)release();
   if(!held){
    const result=await packets!.next();active.throwIfAborted();
    if(result.done){stop(returned);return {done:true,value:undefined};}
    const packet=result.value,bytes=ttaFrameBytes(config);
    releaseHeld=resources.reserveExternalMemory(bytes+packet.data.length);
    const decoded=decodeTtaFrame(config,packet.data,{maxFrameBytes:resources.budget.maxResidentBytes,signal:active});
    held={samples:decoded.samples,data:decoded.data};
   }
   const count=Math.min(held.samples-at,Math.floor(resources.budget.maxBufferBytes/(meta.channels*Math.max(width,maxBytesPerSample))));
   if(count<1)throw new ExecutionError('resource-budget','TTA converted sample exceeds the buffer budget');
   const stride=meta.channels*width;
   const frame:AudioFrameData={sampleRate:meta.sampleRate,channels:meta.channels,channelLayout:meta.channelLayout,sampleFormat:meta.sampleFormat,samples:count,planes:[held.data.subarray(at*stride,(at+count)*stride)],pts:{value:position,timeBase:meta.timeBase}};
   at+=count;position+=BigInt(count);return {done:false,value:frame};
  }catch(error){const mapped=ttaExecutionError(error);stop(mapped);throw mapped;}finally{busy=false;}})();return pending;
 }
 async function close(){stop(returned);await Promise.allSettled([preparing,pending]);}
 return {[Symbol.asyncIterator](){return this;},get metadata(){return metadata;},prepare,next,close,async return(){await close();return {done:true,value:undefined};},async throw(reason?:unknown){await close();throw reason;}};
}
