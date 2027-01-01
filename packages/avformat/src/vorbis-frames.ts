// SPDX-License-Identifier: LGPL-2.1-or-later
// Decoded Vorbis audio for the shared decoded-audio passes: the pinned libavcodec/decode.c discard_samples rules (the
// decoder's own first-frame skip, skip_samples and discard_padding side data) over the Vorbis decoder, the decoded frame
// timestamps of fftools/ffmpeg_dec.c (audio_samplerate_update, audio_ts_process with libavutil/mathematics.c
// av_rescale_delta) and the -max_error_rate check of decoder_thread. See NOTICE-VORBIS.
import {ExecutionError} from '@edge-ffmpeg/core';
import {VorbisDecoder,VorbisError} from '@edge-ffmpeg/avcodec';
import type {VorbisDecodedFrame} from '@edge-ffmpeg/avcodec';
import {AV_ROUND_DOWN,AV_ROUND_NEAR_INF,AV_ROUND_UP,channelLayoutName,rescaleQRounding} from '@edge-ffmpeg/avutil';
import type {AudioFrameData,Rational} from '@edge-ffmpeg/avutil';
import {convertFloatPlanarToS16} from '@edge-ffmpeg/swresample';
import type {DecodedAudioMetadata,DecodedAudioSource,DecodedAudioSourceOptions} from './decoded-audio-source.js';

/** One demuxed Vorbis packet: its timestamp in the stream time base (after the CLI's ts_offset) and skip side data. */
export interface VorbisSourcePacket {
 readonly data:Uint8Array;readonly pts:bigint|null;
 /** AV_PKT_DATA_SKIP_SAMPLES: skip_samples and discard_padding. */
 readonly skipSamples?:number;readonly discardPadding?:number;
}
/** The demuxed stream: the decoder extradata, the packet time base and a fresh packet iterator per pass. */
export interface VorbisPacketSource {
 readonly label:string;readonly extradata:Uint8Array;readonly timeBase:Rational;
 /** A stable identity of the demuxed stream; both passes must agree. */
 readonly signature:string;
 packets(signal:AbortSignal):AsyncIterator<VorbisSourcePacket>;
}
/**
 * The float decoder produces fltp; `s16` converts whole frames with the reference swresample profile first. Frames carry
 * the decoder timestamps (gaps included) when `decoderTimestamps` (framecrc/framemd5 print them), otherwise one
 * gapless run from the first frame; `refuseGaps` rejects timestamp gaps where the output bytes would depend on them
 * (the WAV fact chunk's maxpts - minpts + last duration).
 */
export interface VorbisSourceConfiguration {readonly s16:boolean;readonly format:string;readonly decoderTimestamps:boolean;readonly refuseGaps:boolean}
const littleEndian=new Uint8Array(Uint16Array.of(1).buffer)[0]===1;
const asBytes=(plane:Float32Array|Int16Array)=>{if(!littleEndian)throw new ExecutionError('unsupported-command','Vorbis decoding requires a little-endian host');return new Uint8Array(plane.buffer,plane.byteOffset,plane.byteLength);};
/** Decoder refusals stay refusals; header failures are invalid data like avcodec_open2's. */
export const translateVorbisError=(error:unknown):unknown=>error instanceof VorbisError?new ExecutionError(error.code==='unsupported'?'unsupported-command':'invalid-data',error.message):error;
/** fftools/ffmpeg_opt.c max_error_rate (float 2/3). */
const MAX_ERROR_RATE=Math.fround(2/3);

const gcd=(a:bigint,b:bigint):bigint=>{while(b){[a,b]=[b,a%b];}return a<0n?-a:a;};
/**
 * av_rescale_delta(in_tb, in_ts, fs_tb, duration, last, out_tb): timestamps that stay within the rounding interval of
 * the running sample clock continue it exactly.
 */
export function rescaleDelta(inTb:Rational,inTs:bigint,fsTb:Rational,duration:bigint,state:{last:bigint|null},outTb:Rational):bigint{
 const simple=()=>{state.last=rescaleQRounding(inTs,inTb,fsTb,AV_ROUND_NEAR_INF)+duration;return rescaleQRounding(inTs,inTb,outTb,AV_ROUND_NEAR_INF);};
 if(state.last===null||!duration||inTb.num*outTb.den<=outTb.num*inTb.den)return simple();
 const a=rescaleQRounding(2n*inTs-1n,inTb,fsTb,AV_ROUND_DOWN)>>1n;
 const b=(rescaleQRounding(2n*inTs+1n,inTb,fsTb,AV_ROUND_UP)+1n)>>1n;
 if(state.last<2n*a-b||state.last>2n*b-a)return simple();
 const clipped=state.last<a?a:state.last>b?b:state.last;
 state.last=clipped+duration;
 return rescaleQRounding(clipped,fsTb,outTb,AV_ROUND_NEAR_INF);
}

/** The decoder-side frame clock of fftools/ffmpeg_dec.c for one audio stream of a constant sample rate. */
export class AudioFrameClock {
 private lastPts:bigint|null=null;private durationEstimate=0n;private readonly delta={last:null as bigint|null};private tb:Rational|null=null;
 constructor(private readonly sampleRate:number){}
 /** audio_ts_process for a frame of `samples` samples whose decoded pts (null for AV_NOPTS_VALUE) is in `frameTb`. */
 process(pts:bigint|null,frameTb:Rational,samples:number):bigint{
  const sr=BigInt(this.sampleRate),filterTb:Rational={num:1n,den:sr};
  if(!this.tb){
   // audio_samplerate_update from last_frame_tb 1/1: 1/sample_rate, or the frame time base when strictly finer.
   let tb:Rational={num:1n,den:sr/gcd(1n,sr)};
   if(frameTb.num===1n&&frameTb.den>tb.den&&!(frameTb.den%tb.den))tb=frameTb;
   this.tb=tb;
  }
  const tb=this.tb,predicted=this.lastPts===null?0n:this.lastPts+this.durationEstimate;
  let inTb=frameTb,value:bigint;
  if(pts===null){value=predicted;inTb=tb;}
  else{
   value=pts;
   if(this.lastPts!==null&&pts>rescaleQRounding(predicted,tb,frameTb,AV_ROUND_UP))this.delta.last=null;
  }
  const out=rescaleDelta(inTb,value,tb,BigInt(samples),this.delta,tb);
  this.lastPts=out;this.durationEstimate=rescaleQRounding(BigInt(samples),filterTb,tb,AV_ROUND_NEAR_INF);
  return rescaleQRounding(out,tb,filterTb,AV_ROUND_NEAR_INF);
 }
}

/** Demux, decode and apply the decode.c discard rules. Borrowed frames stay valid until the next call or close. */
export function decodeVorbisAudioFrames(source:VorbisPacketSource,configuration:VorbisSourceConfiguration,options:DecodedAudioSourceOptions):DecodedAudioSource{
 const {resources,signal,maxBytesPerSample=1,inputSeekUs}=options;
 const maxFrameBytes=Math.min(options.maxFrameBytes,resources.budget.maxBufferBytes);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||!Number.isSafeInteger(maxBytesPerSample)||maxBytesPerSample<1||maxBytesPerSample>8)throw new ExecutionError('resource-budget','Invalid Vorbis frame bounds');
 if(inputSeekUs!==undefined)throw new ExecutionError('unsupported-seek','Vorbis input seeking is not supported');
 const controller=new AbortController(),active=controller.signal,returned=Symbol('Vorbis returned');
 let metadata:DecodedAudioMetadata|null=null,preparing:Promise<DecodedAudioMetadata>|undefined,pending:Promise<IteratorResult<AudioFrameData>>|undefined;
 let closed=false,busy=false,at=0,held:AudioFrameData|undefined,releaseHeld:(()=>void)|undefined,skip=0,heldPts=0n,errors=0,frames=0,expected:bigint|null=null;
 let packets:AsyncIterator<VorbisSourcePacket>|undefined,decoder:VorbisDecoder|undefined,clock:AudioFrameClock|undefined;
 const release=()=>{releaseHeld?.();releaseHeld=undefined;held=undefined;at=0;};
 const stop=(reason:unknown)=>{if(!closed){closed=true;release();signal.removeEventListener('abort',abort);resources.signal.removeEventListener('abort',resourceAbort);controller.abort(reason);void packets?.return?.();}};
 const abort=()=>stop(signal.reason),resourceAbort=()=>stop(resources.signal.reason);
 signal.addEventListener('abort',abort,{once:true});resources.signal.addEventListener('abort',resourceAbort,{once:true});if(signal.aborted)abort();else if(resources.signal.aborted)resourceAbort();
 const translate=translateVorbisError;
 async function prepare():Promise<DecodedAudioMetadata>{
  if(active.aborted)throw active.reason;
  if(!preparing){preparing=(async()=>{
   packets=source.packets(active);
   // vorbis_decode_init: the stream parameters come from the identification and setup headers.
   try{decoder=new VorbisDecoder(source.extradata);}
   catch(error){
    // avcodec_open2 failing in the decoder thread: "Error while opening decoder", AVERROR_INVALIDDATA (status 183).
    if(error instanceof VorbisError&&error.code==='invalid-data')throw new ExecutionError('invalid-data',`Error while opening decoder for input stream #0:0 : Invalid data found when processing input (${error.message.trim()})`,{exitCode:183});
    throw error;
   }
   if(decoder.sampleRate<=0)throw new ExecutionError('unsupported-command','Vorbis sample rates beyond the int range are not implemented');
   if(configuration.format==='aiff'&&decoder.channels>2)throw new ExecutionError('unsupported-command','AIFF output with more than two channels (the CHAN chunk layout tags of ff_mov_write_chan) is not implemented');
   clock=new AudioFrameClock(decoder.sampleRate);
   const rate=decoder.sampleRate,mask=decoder.channelMask,sampleFormat=configuration.s16?'s16' as const:'fltp' as const;
   metadata=Object.freeze({channels:decoder.channels,sampleRate:rate,bitsPerSample:configuration.s16?16:32,totalSamples:0n,maxBlockSamples:decoder.blocksize[1]>>1,channelMask:mask,channelLayout:channelLayoutName(mask),sampleFormat,timeBase:Object.freeze({num:1n,den:BigInt(rate)}),sourceStartUs:0n});
   return metadata;
  })().catch(error=>{const translated=translate(error);stop(translated);throw translated;});void preparing.catch(()=>{});}
  return preparing;
 }
 /** Decode packets until a frame survives the discard rules, or end of stream. */
 async function decodeNext(meta:DecodedAudioMetadata):Promise<boolean>{
  for(;;){
   const next=await packets!.next();active.throwIfAborted();
   if(next.done){
    // decoder_thread: the decode error rate against -max_error_rate (FFMPEG_ERROR_RATE_EXCEEDED after writing).
    if(errors&&Math.fround(Math.fround(errors)/Math.fround(frames+errors))>MAX_ERROR_RATE)throw new ExecutionError('unsupported-command',`Vorbis decode error rate ${errors}/${frames+errors} exceeds -max_error_rate (Native writes the output and exits with status 69); not implemented`);
    return false;
   }
   const packet=next.value;
   if(packet.data.length>resources.budget.maxBufferBytes)throw new ExecutionError('resource-budget','Vorbis packet exceeds the buffer budget');
   if(!packet.data.length)throw new ExecutionError('unsupported-command','Empty Vorbis packets are not supported');
   const encoded=resources.allocate(packet.data.length);
   let frame:VorbisDecodedFrame|null;
   try{
    encoded.data.set(packet.data);
    try{frame=decoder!.decode(encoded.data);}
    catch(error){
     // "Error submitting packet to decoder": the packet is dropped and decoding goes on.
     if(error instanceof VorbisError&&error.code==='invalid-data'){errors++;continue;}
     throw error;
    }
   }finally{encoded.release();}
   if(!frame)continue;
   // decode.c discard_samples: the decoder's first-frame skip, a nonzero skip side data, then discard_padding.
   if(frame.skipSamples)skip=frame.skipSamples;
   if(packet.skipSamples)skip=packet.skipSamples;
   skip=Math.max(0,skip);
   let start=0,count=frame.samples,pts=packet.pts;
   if(skip>0){
    if(count<=skip){skip-=count;continue;}
    start=skip;count-=skip;
    if(pts!==null)pts+=rescaleQRounding(BigInt(skip),{num:1n,den:BigInt(meta.sampleRate)},source.timeBase,AV_ROUND_NEAR_INF);
    skip=0;
   }
   const padding=packet.discardPadding??0;
   if(padding>0&&padding<=count){if(padding===count)continue;count-=padding;}
   frames++;
   const decodedPts=clock!.process(pts,source.timeBase,count);
   if(expected!==null&&decodedPts!==expected&&configuration.refuseGaps)throw new ExecutionError('unsupported-command',`Vorbis frame timestamps with gaps (${expected} then ${decodedPts}) change the WAV fact chunk; this ${configuration.format} codec is not implemented for them (pcm_s16le/s24le/s32le/u8 are)`);
   const samplesPts=configuration.decoderTimestamps||expected===null?decodedPts:expected;
   expected=samplesPts+BigInt(count);
   let planes:Uint8Array[],width:number;
   if(meta.sampleFormat==='s16'){const converted=convertFloatPlanarToS16(frame.planes.map(plane=>plane.subarray(start,start+count)),count,'aarch64');planes=[asBytes(converted)];width=2;}
   else{planes=frame.planes.map(plane=>asBytes(plane.slice(start,start+count)));width=4;}
   const bytes=count*meta.channels*width;
   if(bytes>maxFrameBytes)throw new ExecutionError('resource-budget','Vorbis decoded frame exceeds the buffer budget');
   releaseHeld=resources.reserveExternalMemory(bytes);heldPts=samplesPts;
   held={sampleRate:meta.sampleRate,channels:meta.channels,channelLayout:meta.channelLayout,sampleFormat:meta.sampleFormat,samples:count,planes,pts:{value:samplesPts,timeBase:meta.timeBase}};
   return true;
  }
 }
 async function next():Promise<IteratorResult<AudioFrameData>>{
  if(busy)throw new ExecutionError('invalid-arguments','Concurrent Vorbis frame reads');
  if(active.aborted){if(active.reason===returned)return {done:true,value:undefined};throw active.reason;}
  busy=true;
  pending=(async()=>{try{
   const meta=await prepare();active.throwIfAborted();
   if(held&&at===held.samples)release();
   if(!held&&!await decodeNext(meta)){stop(returned);return {done:true,value:undefined};}
   const frame=held!,packed=meta.sampleFormat==='s16',width=packed?2:4;
   const count=Math.min(frame.samples-at,Math.floor(resources.budget.maxBufferBytes/(frame.channels*Math.max(width,maxBytesPerSample))));
   if(count<1)throw new ExecutionError('resource-budget','Vorbis converted sample exceeds the buffer budget');
   const planes=packed?[frame.planes[0]!.subarray(at*2*frame.channels,(at+count)*2*frame.channels)]:frame.planes.map(plane=>plane.subarray(at*width,(at+count)*width));
   const out={...frame,samples:count,planes,pts:{value:heldPts+BigInt(at),timeBase:meta.timeBase}};at+=count;return {done:false,value:out};
  }catch(error){const translated=translate(error);stop(translated);throw translated;}finally{busy=false;}})();return pending;
 }
 async function close(){stop(returned);await Promise.allSettled([preparing,pending]);}
 return {[Symbol.asyncIterator](){return this;},get metadata(){return metadata;},prepare,next,close,async return(){await close();return {done:true,value:undefined};},async throw(reason?:unknown){await close();throw reason;}};
}
