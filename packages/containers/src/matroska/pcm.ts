// SPDX-License-Identifier: LGPL-2.1-or-later
// Matroska PCM output of the finite PCM backend: A_PCM/INT/LIT and A_PCM/FLOAT/IEEE per pinned FFmpeg 9.0.2
// libavformat/matroska.c ff_mkv_codec_tags. See ../../NOTICE-MATROSKA.
import type {AudioOutputCodec,MediaPacket,PcmCodec} from '@edge-ffmpeg/avutil';
import type {WriteHandle} from '@edge-ffmpeg/core';
import type {ContainerFraming,ContainerOutputStream,ContainerMuxOptions} from '../registry-descriptor.js';
import {containerRefusal} from '../registry-descriptor.js';
import {createMatroskaClock,muxMatroska,MatroskaMuxError} from './mux.js';
import type {MatroskaTrack} from './mux.js';

/** The scoped PCM encodings with their Matroska codec id and av_get_bits_per_sample. */
const PCM:Readonly<Partial<Record<PcmCodec,readonly [string,number]>>>={pcm_s16le:['A_PCM/INT/LIT',16],pcm_s24le:['A_PCM/INT/LIT',24],pcm_s32le:['A_PCM/INT/LIT',32],pcm_f32le:['A_PCM/FLOAT/IEEE',32]};
/** The A_PCM track of an encoded PCM stream (set_encoder_id's "Lavc <encoder>" under bitexact, disposition 0); null when the codec has no Matroska PCM id here. */
export function matroskaPcmTrack(codec:PcmCodec,channels:number,sampleRate:number):MatroskaTrack|null{
 const entry=PCM[codec];if(!entry)return null;
 return {type:'audio',codecId:entry[0],codecPrivate:new Uint8Array(0),language:'und',isDefault:false,defaultDuration:null,audio:{channels,sampleRate,bitDepth:entry[1]},tags:[['encoder','Lavc '+codec]]};
}
export function supportsMatroskaPcm(codec:AudioOutputCodec):codec is PcmCodec{return Object.hasOwn(PCM,codec);}
export function validateMatroskaPcm(stream:ContainerOutputStream):void{
 if(!stream.bitexact)throw containerRefusal('Matroska output requires -bitexact or -fflags +bitexact: native SegmentUID and TrackUID values are random otherwise');
 if(!supportsMatroskaPcm(stream.codec))throw containerRefusal(`Matroska muxer does not support ${stream.codec}`);
 if(stream.retimed)throw containerRefusal('Matroska output after asetpts retiming is not implemented: its packet timestamps are not modeled');
 if(stream.channels<1||stream.channels>255)throw containerRefusal('Matroska PCM output channel count is out of range');
}
/** Native packet boundaries of the selected range rebuilt from contiguous zero-based chunks (the framecrc regrouping). */
export async function* regroupPcmPackets(packets:AsyncIterable<MediaPacket>,framing:ContainerFraming,sampleRate:number,signal?:AbortSignal):AsyncGenerator<MediaPacket>{
 const align=framing.blockAlign,timeBase={num:1n,den:BigInt(sampleRate)};
 const sections=framing.sections?framing.sections.map(section=>({...section})):undefined,schedule=framing.packetSchedule;
 if(!Number.isSafeInteger(align)||align<1||framing.samplesPerPacket<1n||framing.sampleCount<0n)throw new MatroskaMuxError('Invalid Matroska PCM framing');
 let received=0n,emitted=0n,scheduled=0n,sectionIndex=0,sectionRemaining=sections?.[0]?.samples??0n;
 const scheduledLimit=():bigint=>{if(!schedule||scheduled===schedule.packetCount)return 1n;const next=schedule.samplesForPackets(scheduled+1n);if(next<=emitted||next>framing.sampleCount)throw new MatroskaMuxError('Invalid Matroska PCM packet schedule');return next-emitted;};
 let limit=framing.firstPacketSamples??framing.samplesPerPacket;
 if(schedule)limit=scheduledLimit();
 if(sections?.length){const first=sections[0]!.firstPacketSamples??sections[0]!.span;limit=sectionRemaining<first?sectionRemaining:first;}
 let parts:Uint8Array[]=[],groupSamples=0n;
 for await(const packet of packets){
  signal?.throwIfAborted();
  if(!packet.data.length||packet.data.length%align!==0)throw new MatroskaMuxError('Unaligned Matroska PCM chunk');
  const samples=BigInt(packet.data.length/align);
  if(packet.pts!==received||received+samples>framing.sampleCount)throw new MatroskaMuxError('Invalid contiguous Matroska PCM chunks');
  received+=samples;let offset=0;
  while(offset<packet.data.length){
   const available=BigInt((packet.data.length-offset)/align),count=available<limit-groupSamples?available:limit-groupSamples,bytes=Number(count)*align;
   parts.push(packet.data.subarray(offset,offset+bytes));offset+=bytes;groupSamples+=count;
   if(groupSamples===limit||received===framing.sampleCount&&offset===packet.data.length){
    const data=parts.length===1?parts[0]!.slice():concat(parts),pts=(framing.startPts??0n)+emitted;
    yield {streamIndex:0,data,pts,dts:pts,duration:groupSamples,timeBase,flags:1};
    emitted+=groupSamples;parts=[];
    if(schedule){scheduled++;limit=scheduledLimit();}
    else if(sections){sectionRemaining-=groupSamples;let span=sections[sectionIndex]?.span??1n;if(sectionRemaining===0n){sectionIndex++;sectionRemaining=sections[sectionIndex]?.samples??0n;span=sections[sectionIndex]?.firstPacketSamples??sections[sectionIndex]?.span??1n;}limit=sectionRemaining>0n&&sectionRemaining<span?sectionRemaining:span;}
    else limit=framing.samplesPerPacket;
    groupSamples=0n;
   }
  }
 }
 if(received!==framing.sampleCount||emitted!==framing.sampleCount)throw new MatroskaMuxError('Matroska PCM sample count mismatch');
}
function concat(parts:readonly Uint8Array[]):Uint8Array{let size=0;for(const part of parts)size+=part.length;const out=new Uint8Array(size);let at=0;for(const part of parts){out.set(part,at);at+=part.length;}return out;}

/** The PCM backend's encoded (or copied) stream in a one-track Matroska file. */
export async function writeMatroskaPcm(output:WriteHandle,stream:ContainerOutputStream,packets:AsyncIterable<MediaPacket>,options:ContainerMuxOptions&{readonly maxOutputBytes:number}):Promise<void>{
 const [codecId,bitDepth]=supportsMatroskaPcm(stream.codec)?PCM[stream.codec]??[]:[];
 if(!codecId||!bitDepth){const error=containerRefusal(`Matroska muxer does not support ${stream.codec}`);await output.abort(error);throw error;}
 const copy=stream.streamCopy===true,clock=createMatroskaClock(1),framed=options.framing?regroupPcmPackets(packets,options.framing,stream.sampleRate,options.signal):packets;
 async function* timed(){for await(const packet of framed)yield clock.packet(0,{pts:packet.pts,dts:packet.dts,duration:packet.duration,timeBase:packet.timeBase,keyframe:(packet.flags&1)!==0,data:packet.data},'audio',copy);}
 // set_encoder_id: "Lavc <encoder>" under bitexact, only for encoded streams. WAV/raw inputs carry no stream metadata and
 // a disposition of 0 (FlagDefault 0). Input global metadata (WAV LIST/INFO tags other than ISFT, AIFF NAME/AUTH/(c) /ANNO/ID3,
 // AU annotation keys, NIST SPHERE fields) sets info.metadata in the demuxer, and the PCM backend refuses it before the output
 // opens, because Native copies it into Info/Title and a global Tag.
 await muxMatroska(output,[{type:'audio',codecId,codecPrivate:new Uint8Array(0),language:'und',isDefault:false,defaultDuration:null,audio:{channels:stream.channels,sampleRate:stream.sampleRate,bitDepth},tags:copy?[]:[['encoder','Lavc '+stream.codec]]}],timed(),{globalTags:[],maxOutputBytes:options.maxOutputBytes,maxWriteBytes:options.maxWriteBytes,...(options.signal?{signal:options.signal}:{})});
}
