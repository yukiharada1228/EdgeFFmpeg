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
 /** The longest packet duration (samples) when the route knows it: decoders whose frames are not bounded by their
  * headers (opus) derive maxFrameSamples from it. */
 readonly maxPacketSamples?:number;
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

/** One decoded frame of a PacketAudioDecoder: planar float samples, with the decoder's own skip (vorbis's first frame). */
export interface PacketAudioFrame {readonly planes:readonly Float32Array[];readonly samples:number;readonly skipSamples?:number}
/** An opened float audio decoder behind the decode.c discard rules. */
export interface PacketAudioDecoder {
 readonly sampleRate:number;readonly channels:number;readonly channelMask:bigint;
 /** The largest frame the decoder returns (DecodedAudioMetadata.maxBlockSamples). */
 readonly maxFrameSamples:number;
 /** avcodec_send_packet: a frame, null for none; codec errors are thrown. */
 decode(data:Uint8Array):PacketAudioFrame|null;
 /** AV_CODEC_CAP_DELAY draining with NULL packets: the next buffered frame, null when drained. */
 drain?():PacketAudioFrame|null;
}
/** The codec behind decodePacketAudioFrames: opening, and the classification of its errors. */
export interface PacketAudioCodec {
 readonly label:string;
 /** avcodec_open2 from the stream extradata; errors go through openError/translate. */
 open(extradata:Uint8Array,maxPacketSamples?:number):PacketAudioDecoder;
 /** avcodec_open2's AVERROR_INVALIDDATA (exit status 183), or null to translate the error. */
 openError(error:unknown):ExecutionError|null;
 /** A rejected packet ("Error submitting packet to decoder"): dropped and counted for -max_error_rate. */
 isPacketError(error:unknown):boolean;
 translate(error:unknown):unknown;
}
const vorbisCodec:PacketAudioCodec={
 label:'Vorbis',
 open(extradata){
  const decoder=new VorbisDecoder(extradata);
  return {sampleRate:decoder.sampleRate,channels:decoder.channels,channelMask:decoder.channelMask,maxFrameSamples:decoder.blocksize[1]>>1,
   decode(data){const frame:VorbisDecodedFrame|null=decoder.decode(data);return frame?{planes:frame.planes,samples:frame.samples,skipSamples:frame.skipSamples}:null;}};
 },
 // avcodec_open2 failing in the decoder thread: "Error while opening decoder", AVERROR_INVALIDDATA (status 183).
 openError:error=>error instanceof VorbisError&&error.code==='invalid-data'?new ExecutionError('invalid-data',`Error while opening decoder for input stream #0:0 : Invalid data found when processing input (${error.message.trim()})`,{exitCode:183}):null,
 isPacketError:error=>error instanceof VorbisError&&error.code==='invalid-data',
 translate:translateVorbisError,
};
/** Demux, decode and apply the decode.c discard rules. Borrowed frames stay valid until the next call or close. */
export function decodeVorbisAudioFrames(source:VorbisPacketSource,configuration:VorbisSourceConfiguration,options:DecodedAudioSourceOptions):DecodedAudioSource{
 return decodePacketAudioFrames(source,configuration,options,vorbisCodec);
}
/**
 * The decode.c discard rules, the ffmpeg_dec.c frame clock and the -max_error_rate check over any PacketAudioCodec.
 * Draining decoders (AV_CODEC_CAP_DELAY) return their buffered frames after the last packet with that packet's
 * properties (decode.c keeps last_pkt_props while draining: its pts and its skip side data apply again).
 */
export function decodePacketAudioFrames(source:VorbisPacketSource,configuration:VorbisSourceConfiguration,options:DecodedAudioSourceOptions,codec:PacketAudioCodec):DecodedAudioSource{
 const {resources,signal,maxBytesPerSample=1,inputSeekUs}=options;
 const maxFrameBytes=Math.min(options.maxFrameBytes,resources.budget.maxBufferBytes);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||!Number.isSafeInteger(maxBytesPerSample)||maxBytesPerSample<1||maxBytesPerSample>8)throw new ExecutionError('resource-budget',`Invalid ${codec.label} frame bounds`);
 if(inputSeekUs!==undefined)throw new ExecutionError('unsupported-seek',`${codec.label} input seeking is not supported`);
 const controller=new AbortController(),active=controller.signal,returned=Symbol(`${codec.label} returned`);
 let metadata:DecodedAudioMetadata|null=null,preparing:Promise<DecodedAudioMetadata>|undefined,pending:Promise<IteratorResult<AudioFrameData>>|undefined;
 let closed=false,busy=false,at=0,held:AudioFrameData|undefined,releaseHeld:(()=>void)|undefined,skip=0,heldPts=0n,errors=0,frames=0,expected:bigint|null=null;
 let packets:AsyncIterator<VorbisSourcePacket>|undefined,decoder:PacketAudioDecoder|undefined,clock:AudioFrameClock|undefined,lastPacket:VorbisSourcePacket|null=null,draining=false;
 const release=()=>{releaseHeld?.();releaseHeld=undefined;held=undefined;at=0;};
 const stop=(reason:unknown)=>{if(!closed){closed=true;release();signal.removeEventListener('abort',abort);resources.signal.removeEventListener('abort',resourceAbort);controller.abort(reason);void packets?.return?.();}};
 const abort=()=>stop(signal.reason),resourceAbort=()=>stop(resources.signal.reason);
 signal.addEventListener('abort',abort,{once:true});resources.signal.addEventListener('abort',resourceAbort,{once:true});if(signal.aborted)abort();else if(resources.signal.aborted)resourceAbort();
 const translate=codec.translate;
 async function prepare():Promise<DecodedAudioMetadata>{
  if(active.aborted)throw active.reason;
  if(!preparing){preparing=(async()=>{
   packets=source.packets(active);
   // The decoder's init: the stream parameters come from the extradata.
   try{decoder=codec.open(source.extradata,source.maxPacketSamples);}
   catch(error){const opened=codec.openError(error);if(opened)throw opened;throw error;}
   if(decoder.sampleRate<=0)throw new ExecutionError('unsupported-command',`${codec.label} sample rates beyond the int range are not implemented`);
   if(configuration.format==='aiff'&&decoder.channels>2)throw new ExecutionError('unsupported-command','AIFF output with more than two channels (the CHAN chunk layout tags of ff_mov_write_chan) is not implemented');
   clock=new AudioFrameClock(decoder.sampleRate);
   const rate=decoder.sampleRate,mask=decoder.channelMask,sampleFormat=configuration.s16?'s16' as const:'fltp' as const;
   metadata=Object.freeze({channels:decoder.channels,sampleRate:rate,bitsPerSample:configuration.s16?16:32,totalSamples:0n,maxBlockSamples:decoder.maxFrameSamples,channelMask:mask,channelLayout:channelLayoutName(mask),sampleFormat,timeBase:Object.freeze({num:1n,den:BigInt(rate)}),sourceStartUs:0n});
   return metadata;
  })().catch(error=>{const translated=translate(error);stop(translated);throw translated;});void preparing.catch(()=>{});}
  return preparing;
 }
 /** Decode packets until a frame survives the discard rules, or end of stream. */
 async function decodeNext(meta:DecodedAudioMetadata):Promise<boolean>{
  for(;;){
   let packet!:VorbisSourcePacket,frame:PacketAudioFrame|null=null;
   if(!draining){
    const next=await packets!.next();active.throwIfAborted();
    if(next.done){
     // decoder_thread: the decode error rate against -max_error_rate (FFMPEG_ERROR_RATE_EXCEEDED after writing).
     if(errors&&Math.fround(Math.fround(errors)/Math.fround(frames+errors))>MAX_ERROR_RATE)throw new ExecutionError('unsupported-command',`${codec.label} decode error rate ${errors}/${frames+errors} exceeds -max_error_rate (Native writes the output and exits with status 69); not implemented`);
     if(!decoder!.drain||!lastPacket)return false;
     draining=true;
    }else{
     packet=next.value;
     if(packet.data.length>resources.budget.maxBufferBytes)throw new ExecutionError('resource-budget',`${codec.label} packet exceeds the buffer budget`);
     if(!packet.data.length)throw new ExecutionError('unsupported-command',`Empty ${codec.label} packets are not supported`);
     // decode_get_packet's extract_packet_props: the last submitted packet, rejected or not.
     lastPacket=packet;
     const encoded=resources.allocate(packet.data.length);
     try{
      encoded.data.set(packet.data);
      try{frame=decoder!.decode(encoded.data);}
      catch(error){
       // "Error submitting packet to decoder": the packet is dropped and decoding goes on.
       if(codec.isPacketError(error)){errors++;continue;}
       throw error;
      }
     }finally{encoded.release();}
    }
   }
   if(draining){
    frame=decoder!.drain!();
    if(!frame)return false;
    packet=lastPacket!;
   }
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
   if(expected!==null&&decodedPts!==expected&&configuration.refuseGaps)throw new ExecutionError('unsupported-command',`${codec.label} frame timestamps with gaps (${expected} then ${decodedPts}) change the WAV fact chunk; this ${configuration.format} codec is not implemented for them (pcm_s16le/s24le/s32le/u8 are)`);
   const samplesPts=configuration.decoderTimestamps||expected===null?decodedPts:expected;
   expected=samplesPts+BigInt(count);
   let planes:Uint8Array[],width:number;
   if(meta.sampleFormat==='s16'){const converted=convertFloatPlanarToS16(frame.planes.map(plane=>plane.subarray(start,start+count)),count,'aarch64');planes=[asBytes(converted)];width=2;}
   else{planes=frame.planes.map(plane=>asBytes(plane.slice(start,start+count)));width=4;}
   const bytes=count*meta.channels*width;
   if(bytes>maxFrameBytes)throw new ExecutionError('resource-budget',`${codec.label} decoded frame exceeds the buffer budget`);
   releaseHeld=resources.reserveExternalMemory(bytes);heldPts=samplesPts;
   held={sampleRate:meta.sampleRate,channels:meta.channels,channelLayout:meta.channelLayout,sampleFormat:meta.sampleFormat,samples:count,planes,pts:{value:samplesPts,timeBase:meta.timeBase}};
   return true;
  }
 }
 async function next():Promise<IteratorResult<AudioFrameData>>{
  if(busy)throw new ExecutionError('invalid-arguments',`Concurrent ${codec.label} frame reads`);
  if(active.aborted){if(active.reason===returned)return {done:true,value:undefined};throw active.reason;}
  busy=true;
  pending=(async()=>{try{
   const meta=await prepare();active.throwIfAborted();
   if(held&&at===held.samples)release();
   if(!held&&!await decodeNext(meta)){stop(returned);return {done:true,value:undefined};}
   const frame=held!,packed=meta.sampleFormat==='s16',width=packed?2:4;
   const count=Math.min(frame.samples-at,Math.floor(resources.budget.maxBufferBytes/(frame.channels*Math.max(width,maxBytesPerSample))));
   if(count<1)throw new ExecutionError('resource-budget',`${codec.label} converted sample exceeds the buffer budget`);
   const planes=packed?[frame.planes[0]!.subarray(at*2*frame.channels,(at+count)*2*frame.channels)]:frame.planes.map(plane=>plane.subarray(at*width,(at+count)*width));
   const out={...frame,samples:count,planes,pts:{value:heldPts+BigInt(at),timeBase:meta.timeBase}};at+=count;return {done:false,value:out};
  }catch(error){const translated=translate(error);stop(translated);throw translated;}finally{busy=false;}})();return pending;
 }
 async function close(){stop(returned);await Promise.allSettled([preparing,pending]);}
 return {[Symbol.asyncIterator](){return this;},get metadata(){return metadata;},prepare,next,close,async return(){await close();return {done:true,value:undefined};},async throw(reason?:unknown){await close();throw reason;}};
}
