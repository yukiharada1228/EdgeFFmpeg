// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped adaptation of the pinned FFmpeg 9.0.2 audio encode framing for the mp2 and mp2fixed encoders: fftools buffersink
// frames of exactly frame_size (1152) samples, libavcodec/encode.c pad_last_frame (silence padding of the short last frame and
// its discard count) and encode_set_packet_props (duration from the frame, the last_audio_frame initial_padding adjustment and
// AV_PKT_DATA_SKIP_SAMPLES), mpa_encode_frame's pts = frame pts - initial_padding, and libavutil/opt.c set_string_number /
// write_number for the AV_OPT_TYPE_INT64 "b" option. See ../../avcodec/NOTICE-MP2-ENCODER.
import {ExecutionError} from '@edge-ffmpeg/core';
import {compileExpression} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {createMp2Encoder,MP2_DEFAULT_BIT_RATE,MP2_FRAME_SIZE,MP2_INITIAL_PADDING,Mp2EncodeError,mp2PacketSizer,planMp2Encoder} from '@edge-ffmpeg/avcodec';
import type {Mp2EncoderArithmetic,Mp2EncoderPlan} from '@edge-ffmpeg/avcodec';
import type {MediaPacket,PacketSideData} from '@edge-ffmpeg/avutil';
/** -c:a names of the two Layer II encoders; both write AV_CODEC_ID_MP2. */
export const mp2EncoderArithmetic=(codec:string):Mp2EncoderArithmetic|null=>codec==='mp2'?'float':codec==='mp2fixed'?'fixed':null;
/** AV_CODEC_DEFAULT_BITRATE: the "b" AVOption default, the value of its "default" constant. */
const AVOPTION_DEFAULT_BIT_RATE=200000;
const INT64_MAX_DOUBLE=9223372036854775807;
/** llrint in the default round-to-nearest-even mode, for doubles below 2^63 in magnitude. */
function llrint(value:number):bigint{
 const lower=Math.floor(value),fraction=value-lower;
 return BigInt(fraction<0.5?lower:fraction>0.5?lower+1:lower%2===0?lower:lower+1);
}
/**
 * The "b" (bit_rate) AVOption as av_opt_set applies it when the encoder opens: an av_expr expression (SI suffixes included)
 * with the constants default (200000), max (INT64_MAX), min (0), none (0) and all (-1); a parse failure is AVERROR(EINVAL)
 * (exit 234; av_expr_parse_and_eval also fails on a NaN result), a value outside [0, INT64_MAX] AVERROR(ERANGE) (exit 222),
 * both before the output is opened. The double is llrint'ed, except that exactly (double)INT64_MAX stores INT64_MAX.
 */
export function parseMp2BitRate(value:string,numericProfile:ExpressionNumericProfile):bigint{
 const constants={default:AVOPTION_DEFAULT_BIT_RATE,max:INT64_MAX_DOUBLE,min:0,none:0,all:-1};
 let parsed=Number.NaN;
 try{parsed=compileExpression(value,{numericProfile,constants:Object.keys(constants)})(Float64Array.from(Object.values(constants)));}
 catch{/* reported below */}
 // av_expr_parse_and_eval fails on a parse error and on a NaN result alike (AVERROR(EINVAL)).
 if(Number.isNaN(parsed))throw new ExecutionError('invalid-arguments',`Unable to parse "b" option value "${value}"`,{exitCode:234});
 if(parsed>INT64_MAX_DOUBLE||parsed<0)throw new ExecutionError('invalid-arguments',`Value ${parsed.toFixed(6)} for parameter 'b' out of range [0 - 9.22337e+18]`,{exitCode:222});
 return parsed===INT64_MAX_DOUBLE?0x7fffffffffffffffn:llrint(parsed);
}
/** mpa_encode_init's stream setup, refusing the invalid bit rate with native's message (AVERROR(EINVAL), exit 234). */
export function planMp2Output(codec:'mp2'|'mp2fixed',channels:number,sampleRate:number,bitRate:bigint|null):Mp2EncoderPlan{
 try{return planMp2Encoder({channels,sampleRate,bitRate:bitRate??MP2_DEFAULT_BIT_RATE});}
 catch(error){
  if(error instanceof Mp2EncodeError&&/^bitrate -?\d+ is not allowed in mp2$/.test(error.message))throw new ExecutionError('invalid-arguments',`${codec}: ${error.message}`,{exitCode:234});
  throw new ExecutionError('unsupported-command',error instanceof Error?error.message:String(error));
 }
}
/**
 * Encoder state held while writing: per channel samples_buf (4096 int16), sb_samples (36 * 32 int32), the regrouped frame
 * (1152 int16) and the allocation arrays, plus one packet (at most 1728 + 1 bytes: 384 kb/s at 32 kHz).
 */
export const mp2ScratchBytes=(channels:number)=>channels*(4096*2+36*32*4+1152*2+32*8)+2048;
/** Packet count, payload bytes and the muxed duration (last pts + duration - first pts) of an encode of `samples` samples. */
export interface Mp2StreamTotals {readonly packets:bigint;readonly bytes:bigint;readonly durationSamples:bigint}
/**
 * Totals of the packets encodeMp2Packets will produce: ceil(samples / 1152) packets whose sizes follow the padding
 * accumulator, and the durations encode_set_packet_props assigns (1152 each; the padded last frame gets
 * min(n + initial_padding, 1152)).
 */
export function mp2StreamTotals(plan:Mp2EncoderPlan,samples:bigint):Mp2StreamTotals{
 const frame=BigInt(MP2_FRAME_SIZE),packets=(samples+frame-1n)/frame,next=mp2PacketSizer(plan);
 let bytes=0n;
 for(let index=0n;index<packets;index++)bytes+=BigInt(next());
 const tail=samples-(packets-1n)*frame;
 return Object.freeze({packets,bytes,durationSamples:packets===0n?0n:(packets-1n)*frame+lastDuration(tail)});
}
/** encode_set_packet_props for the padded last frame: duration += initial_padding, capped at frame_size. */
const lastDuration=(samples:bigint)=>samples===BigInt(MP2_FRAME_SIZE)?samples:samples+BigInt(MP2_INITIAL_PADDING)<BigInt(MP2_FRAME_SIZE)?samples+BigInt(MP2_INITIAL_PADDING):BigInt(MP2_FRAME_SIZE);
/** AV_PKT_DATA_SKIP_SAMPLES payload: le32 skip (0), le32 discard padding, u8 skip reason, u8 discard reason. */
function skipSamples(discard:number):PacketSideData{
 const data=new Uint8Array(10);new DataView(data.buffer).setUint32(4,discard,true);
 return Object.freeze({type:'skip_samples' as const,data});
}
export interface Mp2PacketOptions {
 readonly arithmetic:Mp2EncoderArithmetic;readonly channels:number;readonly sampleRate:number;readonly bitRate:bigint|null;
 /** Timestamp of the first sample in 1/sampleRate units (the filtered frame pts). */
 readonly startPts:bigint;
 /** Exact number of samples the PCM packets carry; checked at the end. */
 readonly samples:bigint;
 readonly signal?:AbortSignal;
}
/**
 * Regroups contiguous packed s16le PCM packets (the pcm_s16le encoding of the converted frames: exactly the interleaved s16
 * samples the native encoder receives) into 1152-sample frames and encodes each. pts = dts = startPts + index * 1152 - 481;
 * duration 1152. The short last frame is padded with silence; its duration becomes min(n + 481, 1152) and, when that leaves a
 * discard, the packet carries skip-samples side data with discard = 1152 - duration.
 */
export async function* encodeMp2Packets(pcm:AsyncIterable<MediaPacket>,options:Mp2PacketOptions):AsyncIterable<MediaPacket>{
 const {arithmetic,channels,sampleRate,startPts,samples,signal}=options;
 const encoder=createMp2Encoder({arithmetic,channels,sampleRate,bitRate:options.bitRate??MP2_DEFAULT_BIT_RATE});
 const frame=new Int16Array(MP2_FRAME_SIZE*channels),timeBase={num:1n,den:BigInt(sampleRate)};
 let fill=0,emitted=0n,received=0n;
 const packet=(filled:number):MediaPacket=>{
  const pts=startPts+emitted-BigInt(MP2_INITIAL_PADDING);emitted+=BigInt(filled);
  const duration=lastDuration(BigInt(filled)),discard=MP2_FRAME_SIZE-Number(duration);
  return {streamIndex:0,data:encoder.encodeFrame(frame,signal),pts,dts:pts,duration,timeBase:{...timeBase},flags:1,...(discard>0?{sideData:[skipSamples(discard)]}:{})};
 };
 for await(const chunk of pcm){
  signal?.throwIfAborted();
  const data=chunk.data,frameBytes=2*channels;
  if(data.length%frameBytes!==0)throw new ExecutionError('execution-failed','Unaligned s16 PCM before mp2 encoding');
  const view=new DataView(data.buffer,data.byteOffset,data.byteLength),count=data.length/frameBytes;
  received+=BigInt(count);
  if(received>samples)throw new ExecutionError('execution-failed','mp2 input exceeds the planned sample count');
  for(let i=0;i<count;){
   const take=Math.min(count-i,MP2_FRAME_SIZE-fill);
   for(let n=0;n<take*channels;n++)frame[fill*channels+n]=view.getInt16((i*channels+n)*2,true);
   fill+=take;i+=take;
   if(fill===MP2_FRAME_SIZE){yield packet(MP2_FRAME_SIZE);fill=0;}
  }
 }
 if(fill>0){frame.fill(0,fill*channels);yield packet(fill);}
 if(received!==samples||emitted!==samples)throw new ExecutionError('execution-failed','mp2 output differs from its planned sample count');
}
