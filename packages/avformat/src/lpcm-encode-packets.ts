// SPDX-License-Identifier: LGPL-2.1-or-later
// The pinned FFmpeg 9.0.2 encode framing of the pcm_dvd and pcm_bluray encoders: buffersink frames of exactly frame_size
// samples (fftools sets the sink frame size for encoders without AV_CODEC_CAP_VARIABLE_FRAME_SIZE), the short last
// frame sent as is to pcm_dvd (AV_CODEC_CAP_SMALL_LAST_FRAME) and silence-padded by libavcodec/encode.c pad_last_frame
// for pcm_bluray (AV_FRAME_DATA_SKIP_SAMPLES discard count turned into AV_PKT_DATA_SKIP_SAMPLES by
// encode_set_packet_props), pts = dts from the frame and duration its unpadded sample count. See
// ../../avcodec/NOTICE-PCM-DVD-BLURAY.
import {ExecutionError} from '@edge-ffmpeg/core';
import {encodePcmBlurayFrame,encodePcmDvdFrame,pcmBlurayEncoderGeometry,pcmDvdEncoderGeometry,PcmBlurayError,PcmDvdError,PCM_BLURAY_ENCODER_LAYOUTS,PCM_BLURAY_ENCODER_SAMPLE_RATES,PCM_DVD_ENCODER_LAYOUTS,PCM_DVD_ENCODER_SAMPLE_RATES} from '@edge-ffmpeg/avcodec';
import type {PcmBlurayEncoderGeometry,PcmDvdEncoderGeometry} from '@edge-ffmpeg/avcodec';
import type {MediaPacket,PacketSideData,PcmCodec} from '@edge-ffmpeg/avutil';

export type LpcmEncoderCodec='pcm_dvd'|'pcm_bluray';
export const isLpcmEncoderCodec=(codec:string|null):codec is LpcmEncoderCodec=>codec==='pcm_dvd'||codec==='pcm_bluray';
/** The encoder's negotiated sample format: s16 for u8/s16 decoded input, s32 for s32/flt/dbl (the two CODEC_SAMPLEFMTS). */
export const lpcmSampleFormat=(decoded:string):'s16'|'s32'=>decoded==='u8'||decoded==='s16'||decoded==='u8p'||decoded==='s16p'?'s16':'s32';
/** The packed PCM codec carrying the encoder's input samples through the PCM chain. */
export const lpcmIntermediate=(format:'s16'|'s32'):PcmCodec=>format==='s16'?'pcm_s16le':'pcm_s32le';
export type LpcmEncoderPlan=({readonly codec:'pcm_dvd';readonly geometry:PcmDvdEncoderGeometry}|{readonly codec:'pcm_bluray';readonly geometry:PcmBlurayEncoderGeometry})&{
 /** The encoder's channel layout mask (what the output stream is labelled with). */
 readonly layoutMask:number};
/** AV_CH_BACK_LEFT|AV_CH_BACK_RIGHT and AV_CH_SIDE_LEFT|AV_CH_SIDE_RIGHT. */
const BACK_PAIR=0x30,SIDE_PAIR=0x600;
/**
 * The encoder layout a source layout negotiates to when this port follows Native: the layout itself when the encoder
 * lists it, else the same layout with the back pair moved to the side pair (5.1 -> 5.1(side), 5.0 -> 5.0(side),
 * quad -> quad(side)). swr_build_matrix maps each back channel onto its side channel with coefficient 1 there, which
 * leaves every sample unchanged (verified against the reference for s16 and s32), so only the label changes.
 */
export function lpcmNegotiatedLayout(listed:readonly number[],layoutMask:number|null,relabel=true):number|null{
 if(layoutMask===null)return null;
 if(listed.includes(layoutMask))return layoutMask;
 if(relabel&&(layoutMask&BACK_PAIR)===BACK_PAIR&&(layoutMask&SIDE_PAIR)===0){const moved=(layoutMask&~BACK_PAIR)|SIDE_PAIR;if(listed.includes(moved))return moved;}
 return null;
}
/**
 * The encoder as avcodec_open2 would open it after format negotiation, refusing what this port does not negotiate
 * (Native inserts a resampler or rematrixer for other rates and layouts) and failing like Native where init fails
 * (pcm_dvd "Too big bitrate", AVERROR(EINVAL)). `layoutMask` is the stream's channel mask (the default layout for its
 * count when the input has none).
 */
export function planLpcmEncoder(codec:LpcmEncoderCodec,sampleFormat:'s16'|'s32',channels:number,layoutMask:number|null,sampleRate:number,options:{
 /** The decoded source codec: the back-to-side relabelling is only followed for s16 and 24-bit sources, whose samples the
  * rematrix leaves unchanged (a full 32-bit or floating source can round there). */
 readonly source?:string}={}):LpcmEncoderPlan{
 const relabel=options.source===undefined||['pcm_s16le','pcm_s16be','pcm_s24le','pcm_s24be','pcm_u8','pcm_s8','pcm_alaw','pcm_mulaw','pcm_u16le','pcm_u16be'].includes(options.source);
 const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
 if(codec==='pcm_dvd'){
  if(!PCM_DVD_ENCODER_SAMPLE_RATES.includes(sampleRate))unsupported(`pcm_dvd encodes ${PCM_DVD_ENCODER_SAMPLE_RATES.join(', ')} Hz; Native's automatic conversion from ${sampleRate} Hz is not implemented (use a 48000 or 96000 Hz input)`);
  const negotiated=lpcmNegotiatedLayout(PCM_DVD_ENCODER_LAYOUTS,layoutMask,relabel);
  if(negotiated===null)unsupported(`pcm_dvd encodes the mono, stereo, 5.1(side) and 7.1 layouts (and 5.1, relabelled as Native's rematrix does); Native's automatic conversion from ${layoutMask===null?`${channels} unlaid channels`:`layout 0x${layoutMask.toString(16)}`} is not implemented`);
  try{return {codec,geometry:pcmDvdEncoderGeometry(sampleFormat,channels,sampleRate),layoutMask:negotiated!};}
  catch(error){
   if(error instanceof PcmDvdError&&error.code==='invalid-argument')throw new ExecutionError('invalid-arguments',`pcm_dvd: ${error.message}`,{exitCode:234});
   throw error;
  }
 }
 if(!PCM_BLURAY_ENCODER_SAMPLE_RATES.includes(sampleRate))unsupported(`pcm_bluray encodes ${PCM_BLURAY_ENCODER_SAMPLE_RATES.join(', ')} Hz; Native's automatic conversion from ${sampleRate} Hz is not implemented (use a 48000, 96000 or 192000 Hz input)`);
 const negotiated=lpcmNegotiatedLayout(PCM_BLURAY_ENCODER_LAYOUTS,layoutMask,relabel);
 if(negotiated===null)unsupported(`pcm_bluray encodes the mono, stereo, 3.0, 2.1, 4.0, quad(side), 5.0(side), 5.1(side), 7.0 and 7.1 layouts (and quad, 5.0 and 5.1, relabelled as Native's rematrix does); Native's automatic conversion from ${layoutMask===null?`${channels} unlaid channels`:`layout 0x${layoutMask.toString(16)}`} is not implemented`);
 try{return {codec,geometry:pcmBlurayEncoderGeometry(sampleFormat,negotiated!,sampleRate),layoutMask:negotiated!};}
 catch(error){if(error instanceof PcmBlurayError)unsupported(error.message);throw error;}
}
export const lpcmFrameSize=(plan:LpcmEncoderPlan):number=>plan.geometry.frameSize;
/** avctx->block_align as the encoder leaves it (pcm_dvd sets it; pcm_bluray leaves 0). */
export const lpcmBlockAlign=(plan:LpcmEncoderPlan):number=>plan.codec==='pcm_dvd'?plan.geometry.blockAlign:0;
/** avctx->bit_rate as the encoder leaves it: pcm_dvd's block_align * 8 * rate, pcm_bluray the AVCodecContext default of 128000. */
export const lpcmBitRate=(plan:LpcmEncoderPlan):number=>plan.codec==='pcm_dvd'?plan.geometry.bitRate:128000;
/** The packets lpcmPackets will produce for `samples` input samples: their count and total byte size. */
export function lpcmStreamTotals(plan:LpcmEncoderPlan,samples:bigint):{readonly packets:bigint;readonly bytes:bigint}{
 const frame=BigInt(plan.geometry.frameSize),whole=samples/frame,rest=samples%frame;
 if(plan.codec==='pcm_bluray'){const packets=whole+(rest?1n:0n);return {packets,bytes:packets*(BigInt(plan.geometry.sampleSize)*frame+4n)};}
 const g=plan.geometry,size=(n:bigint)=>n/BigInt(g.samplesPerBlock)*BigInt(g.blockSize)+3n;
 return {packets:whole+(rest?1n:0n),bytes:whole*size(frame)+(rest?size(rest):0n)};
}
export interface LpcmPacketOptions {
 readonly plan:LpcmEncoderPlan;readonly channels:number;readonly sampleRate:number;
 /** Timestamp of the first sample in 1/sampleRate units. */
 readonly startPts:bigint;
 /** Exact number of samples the PCM packets carry; checked at the end. */
 readonly samples:bigint;
 readonly signal?:AbortSignal;
}
/** AV_PKT_DATA_SKIP_SAMPLES payload: le32 skip, le32 discard padding, u8 skip reason, u8 discard reason. */
function skipSamples(discard:number):PacketSideData{
 const data=new Uint8Array(10);new DataView(data.buffer).setUint32(4,discard,true);
 return Object.freeze({type:'skip_samples' as const,data});
}
/**
 * Regroups contiguous packed PCM packets (pcm_s16le for the s16 encoder input, pcm_s32le for s32) into frame_size frames
 * and encodes each with pcm_dvd or pcm_bluray.
 */
export async function* lpcmPackets(pcm:AsyncIterable<MediaPacket>,options:LpcmPacketOptions):AsyncIterable<MediaPacket>{
 const {plan,channels,sampleRate,startPts,samples,signal}=options,s16=plan.geometry.sampleFormat==='s16',frameSize=plan.geometry.frameSize;
 const width=s16?2:4,frameBytes=width*channels,buffer=s16?new Int16Array(frameSize*channels):new Int32Array(frameSize*channels);
 const timeBase={num:1n,den:BigInt(sampleRate)};
 let fill=0,emitted=0n,received=0n;
 const encode=(count:number)=>{
  try{return plan.codec==='pcm_dvd'?encodePcmDvdFrame(plan.geometry,buffer,count):encodePcmBlurayFrame(plan.geometry,buffer,count);}
  catch(error){if(error instanceof PcmDvdError||error instanceof PcmBlurayError)throw new ExecutionError('unsupported-command',error.message);throw error;}
 };
 const packet=(data:Uint8Array,duration:number,sideData?:readonly PacketSideData[]):MediaPacket=>{
  const pts=startPts+emitted;emitted+=BigInt(duration);
  return {streamIndex:0,data,pts,dts:pts,duration:BigInt(duration),timeBase:{...timeBase},flags:1,...(sideData?{sideData}:{})};
 };
 for await(const chunk of pcm){
  signal?.throwIfAborted();
  const data=chunk.data;
  if(data.length%frameBytes!==0)throw new ExecutionError('execution-failed',`Unaligned PCM before ${plan.codec} encoding`);
  const view=new DataView(data.buffer,data.byteOffset,data.byteLength),count=data.length/frameBytes;
  received+=BigInt(count);
  if(received>samples)throw new ExecutionError('execution-failed',`${plan.codec} input exceeds the planned sample count`);
  for(let i=0;i<count;){
   const take=Math.min(count-i,frameSize-fill);
   for(let n=0;n<take*channels;n++){const at=(i*channels+n)*width;buffer[fill*channels+n]=s16?view.getInt16(at,true):view.getInt32(at,true);}
   fill+=take;i+=take;
   if(fill===frameSize){yield packet(encode(frameSize),frameSize);fill=0;}
  }
 }
 if(fill>0){
  if(plan.codec==='pcm_dvd')yield packet(encode(fill),fill);
  else{buffer.fill(0,fill*channels);yield packet(encode(frameSize),fill,[skipSamples(frameSize-fill)]);}
 }
 if(received!==samples||emitted!==samples)throw new ExecutionError('execution-failed',`${plan.codec} output differs from its planned sample count`);
}
