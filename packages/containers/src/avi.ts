// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of libavformat/avienc.c and avidec.c for one PCM or adpcm_ima_wav audio stream on the PCM backend
// (pinned FFmpeg 946fcce0). See ../NOTICE-AVI. Video AVI streams ride the rawvideo paths (packages/avformat).
import type {ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import type {MediaPacket,PcmCodec} from '@edge-ffmpeg/avutil';
import {openRawPcm} from './raw-pcm.js';
import type {RawPcmInfo,RawPcmInput} from './raw-pcm.js';
import {wavHeader,wavLayout} from './wav-mux.js';
import {containerRefusal,defineContainer} from './registry-descriptor.js';
import type {ContainerFraming,ContainerOutputStream} from './registry-descriptor.js';
import {ffmpegReferenceMuxerSoftware} from './reference-metadata.js';
import {AviError,aviKeyFlag} from './avi/avi-header.js';
import type {AviAudioStream} from './avi/avi-header.js';
import {AviWriter,validateAviPlan,withAviWriter} from './avi/avi-mux.js';
import type {AviChunk,AviChunkPlan} from './avi/avi-mux.js';
import {aviAudioPacketSizes,openAviFile} from './avi/avi-demux.js';
import type {AviAudioInfo,AviFile} from './avi/avi-demux.js';
export {AviError} from './avi/avi-header.js';
export type AviAudioCodec='pcm_u8'|'pcm_s16le'|'adpcm_ima_wav';
/** Codecs this port writes into an AVI audio stream; native's ff_codec_wav_tags covers many more. */
export const supportsAviAudioCodec=(codec:string):codec is AviAudioCodec=>codec==='pcm_u8'||codec==='pcm_s16le'||codec==='adpcm_ima_wav';
/** The audio stream avi_write_header sees for an encoded (or copied) PCM/adpcm_ima_wav stream. */
export function aviAudioStream(stream:Pick<ContainerOutputStream,'codec'|'channels'|'sampleRate'|'coded'|'layoutMask'>):AviAudioStream{
  const {codec,channels,sampleRate}=stream;
  if(!supportsAviAudioCodec(codec))throw containerRefusal(`AVI muxer does not support ${codec}`);
  // Native's sample_size >= 32 reads one sample per packet back; scoped to block_align below 32.
  if(!Number.isInteger(channels)||channels<1||!Number.isInteger(sampleRate)||sampleRate<1||sampleRate>2147483647)throw new AviError('invalid-data','Invalid AVI audio parameters');
  const coded=codec==='adpcm_ima_wav'?stream.coded:undefined;
  if(codec==='adpcm_ima_wav'&&!coded)throw new AviError('invalid-data','adpcm_ima_wav AVI output requires its encoder geometry');
  const format=coded?{codec:'adpcm_ima_wav' as const,coded,channels,sampleRate,channelMask:stream.layoutMask}:{codec:codec as 'pcm_u8'|'pcm_s16le',channels,sampleRate,channelMask:stream.layoutMask};
  const layout=wavLayout(format,0n,'ffmpeg-9.0.2',true),header=wavHeader(format,0n,'ffmpeg-9.0.2',true).bytes;
  const blockAlign=layout.blockAlign;
  if(!coded&&blockAlign>=32)throw containerRefusal('AVI PCM streams with 32 or more bytes per sample frame are not implemented');
  // ff_parse_specific_params: adpcm_ima_wav has a frame duration (frame_size / sample_rate); PCM falls back to block_align*8 / bit_rate.
  const bitRate=coded?BigInt(blockAlign)*8n*BigInt(sampleRate)/BigInt(coded.frameSize):BigInt(blockAlign)*8n*BigInt(sampleRate);
  return Object.freeze({type:'audio',format:header.slice(20,20+layout.fmtSize),scale:coded?BigInt(coded.frameSize):BigInt(blockAlign)*8n,rate:coded?BigInt(sampleRate):bitRate,sampleSize:blockAlign,bitRate});
}
/** framecrc's regrouping of the selected range, as the sample counts of the native packets (one AVI chunk each). */
export function* aviFramingGroups(framing:ContainerFraming):Iterable<bigint>{
  const schedule=framing.packetSchedule;
  if(schedule){for(let packet=0n;packet<schedule.packetCount;packet++)yield schedule.samplesForPackets(packet+1n)-schedule.samplesForPackets(packet);return;}
  if(framing.sections){
    for(const section of framing.sections){let remaining=section.samples,limit=section.firstPacketSamples??section.span;while(remaining>0n){const group=remaining<limit?remaining:limit;yield group;remaining-=group;limit=section.span;}}
    return;
  }
  let remaining=framing.sampleCount,limit=framing.firstPacketSamples??framing.samplesPerPacket;
  while(remaining>0n){const group=remaining<limit?remaining:limit;yield group;remaining-=group;limit=framing.samplesPerPacket;}
}
function audioPlan(stream:ContainerOutputStream,avi:AviAudioStream,framing:ContainerFraming|undefined):AviChunkPlan{
  if(stream.codec==='adpcm_ima_wav'&&stream.coded){
    const blocks=(stream.samples+BigInt(stream.coded.frameSize)-1n)/BigInt(stream.coded.frameSize),size=stream.coded.blockAlign;
    return {*chunks(){for(let block=0n;block<blocks;block++)yield {size,flags:aviKeyFlag};}};
  }
  // Without framing every packet is its own native packet (retimed audio): the count is not known ahead.
  if(!framing)throw containerRefusal('AVI output after timestamp-changing audio filters is not implemented');
  if(framing.blockAlign!==avi.sampleSize||framing.sampleCount!==stream.samples)throw new AviError('invalid-data','AVI audio framing does not match the stream');
  return {*chunks(){for(const group of aviFramingGroups(framing))yield {size:Number(group)*avi.sampleSize,flags:aviKeyFlag} satisfies AviChunk;}};
}
const writeOptions=(stream:ContainerOutputStream)=>({bitexact:stream.bitexact,software:ffmpegReferenceMuxerSoftware,durationUs:null});
/** Refusals that need no output: codec, geometry, the master index guess and the 1 GiB RIFF limit. */
export function validateAviAudioOutput(stream:ContainerOutputStream,framing?:ContainerFraming):void{
  const avi=aviAudioStream(stream);
  // Without a duration hint native assumes 10 hours; a stream whose 10-hour estimate exceeds 255 GiB would need a larger master index.
  if(framing||stream.codec==='adpcm_ima_wav')validateAviPlan(avi,audioPlan(stream,avi,framing),writeOptions(stream));
  else validateAviPlan(avi,{chunks:()=>[]},writeOptions(stream));
}
/** One audio stream: the planned chunks are filled from contiguous PCM chunks (or one adpcm_ima_wav block per packet). */
export async function muxAviAudio(output:WriteHandle,stream:ContainerOutputStream,packets:AsyncIterable<MediaPacket>,options:{readonly maxWriteBytes:number;readonly signal?:AbortSignal;readonly framing?:ContainerFraming}):Promise<void>{
  let avi:AviAudioStream,plan:AviChunkPlan;
  try{avi=aviAudioStream(stream);plan=audioPlan(stream,avi,options.framing);}
  catch(error){try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'AVI output and abort failed');}throw error;}
  const writer=new AviWriter(output,avi,plan,{...writeOptions(stream),maxWriteBytes:options.maxWriteBytes,...(options.signal?{signal:options.signal}:{})});
  await withAviWriter(writer,async()=>{
    const sizes=plan.chunks()[Symbol.iterator]();let received=0n;
    for await(const packet of packets){
      options.signal?.throwIfAborted();
      if(packet.streamIndex!==0||packet.data.length%avi.sampleSize)throw new AviError('invalid-data','Invalid AVI audio packet');
      if(stream.codec!=='adpcm_ima_wav'&&(packet.pts!==received||packet.dts!==received))throw new AviError('invalid-data','Discontinuous AVI audio packets');
      if(stream.codec==='adpcm_ima_wav'&&packet.data.length!==avi.sampleSize)throw new AviError('invalid-data','Invalid adpcm_ima_wav block for AVI output');
      received+=BigInt(packet.data.length/avi.sampleSize);
      for(let at=0;at<packet.data.length;){
        if(!writer.pendingBytes){const next=sizes.next();if(next.done)throw new AviError('invalid-data','AVI audio exceeds its plan');await writer.chunkStart(next.value.size);if(!next.value.size){await writer.chunkEnd();continue;}}
        const length=Math.min(writer.pendingBytes,packet.data.length-at);await writer.data(packet.data.subarray(at,at+length));at+=length;
        if(!writer.pendingBytes)await writer.chunkEnd();
      }
    }
  });
}
/** The single PCM audio stream of an AVI file, refusing everything outside the scoped layout. */
export function aviPcmStream(file:AviFile):AviAudioInfo{
  if(file.odml)throw containerRefusal('OpenDML AVI files (AVIX segments, indx or ix## indexes) are not implemented');
  const audio=file.streams.filter(stream=>stream.type==='audio');
  if(file.streams.some(stream=>stream.type!=='audio'))throw containerRefusal('AVI files with video or other streams are not implemented on the audio path');
  if(audio.length!==1)throw containerRefusal('AVI files with more than one audio stream are not implemented');
  const stream=audio[0] as AviAudioInfo;
  const pcm=stream.formatTag===1||stream.formatTag===0xfffe&&stream.subFormat===1;
  if(!pcm)throw containerRefusal(`AVI audio format tag 0x${stream.formatTag.toString(16)} is not implemented on this path`);
  if(stream.bitsPerSample!==8&&stream.bitsPerSample!==16||stream.blockAlign!==stream.channels*stream.bitsPerSample/8||!stream.channels||!stream.sampleRate)throw containerRefusal('Only pcm_u8 and pcm_s16le AVI audio is implemented');
  if(stream.blockAlign>=32)throw containerRefusal('AVI PCM streams with 32 or more bytes per sample frame are not implemented');
  if(stream.sampleSize!==stream.blockAlign)throw containerRefusal('AVI PCM streams whose sample size differs from the block alignment are not implemented');
  if(stream.start)throw containerRefusal('AVI streams with a nonzero start are not implemented');
  if(stream.timeBase.num!==1n||stream.timeBase.den!==BigInt(stream.sampleRate))throw containerRefusal('AVI audio streams whose time base is not 1/sample_rate are not implemented');
  if(stream.extraBytes)throw containerRefusal('AVI PCM formats with extra data are not implemented');
  return stream;
}
export interface AviPcmInfo extends RawPcmInfo {readonly container:'avi';readonly metadata:boolean;readonly packetSamples:bigint}
/** Native packet span: avi_read_packet's chunk splitting must give equal packets but the last. */
function packetSpan(stream:AviAudioInfo):bigint{
  let span:number|null=null,last=false;
  for(const size of aviAudioPacketSizes(stream)){
    if(last||size%stream.blockAlign)throw containerRefusal('AVI audio with irregular chunk sizes is not implemented');
    if(span===null)span=size;else if(size>span)throw containerRefusal('AVI audio with irregular chunk sizes is not implemented');else if(size<span)last=true;
  }
  return span===null?1024n:BigInt(span/stream.blockAlign);
}
/** Finite AVI PCM input: the chunk payloads concatenated, read with bounded reads. */
export async function openAviPcm(input:ReadHandle,options:{readonly maxReadBytes:number;readonly signal?:AbortSignal}):Promise<RawPcmInput&{readonly info:AviPcmInfo}>{
  const file=await openAviFile(input,options),stream=aviPcmStream(file),chunks=stream.chunks;
  const starts:number[]=[];let total=0;for(const chunk of chunks){starts.push(total);total+=chunk.size;}
  const codec:PcmCodec=stream.bitsPerSample===8?'pcm_u8':'pcm_s16le';
  if(total%stream.blockAlign)throw containerRefusal('AVI audio with a partial sample frame is not implemented');
  const span=packetSpan(stream);
  // A virtual handle over the concatenated payloads: one readAt never crosses a chunk boundary.
  const payload:ReadHandle={size:BigInt(total),async readAt(offset,length,signal){
    const at=Number(offset);let low=0,high=starts.length-1;while(low<high){const mid=(low+high+1)>>1;if(starts[mid]!<=at)low=mid;else high=mid-1;}
    const chunk=chunks[low]!,within=at-starts[low]!;return input.readAt(BigInt(chunk.offset+within),Math.min(length,chunk.size-within),signal);
  }};
  const raw=await openRawPcm(payload,{codec,channels:stream.channels,sampleRate:stream.sampleRate,channelMask:stream.channelMask,maxReadBytes:options.maxReadBytes,...(options.signal?{signal:options.signal}:{})});
  return Object.freeze({info:Object.freeze({...raw.info,container:'avi' as const,metadata:file.metadata,packetSamples:span}),packets:raw.packets});
}
/** Registered by `export {avi} from './avi.js';` in registry.ts. */
export const avi=defineContainer({
  name:'avi',
  // No magic probe: RIFF heads belong to wav's four-byte probe, so undeclared AVI is detected by the dispatcher
  // (packages/avformat avi-input.ts), which declares -f avi for an audio-only file.
  demux:{headerBytes:4096,open:(source,{maxReadBytes,signal})=>openAviPcm(source,{maxReadBytes,signal}),packetSpan:(info:AviPcmInfo)=>info.packetSamples},
  mux:{label:'AVI',extensions:['.avi'],defaultCodec:'pcm_s16le',nativeDefaultCodec:'ac3',supports:supportsAviAudioCodec,refuse:codec=>containerRefusal(codec==='mp2'?'AVI output of mp2 (native writes it with WAVE_FORMAT_MPEG) is not implemented':`AVI muxer does not support ${codec}`),scratchBytes:8192,
    validate:(stream,framing)=>validateAviAudioOutput(stream,framing),
    write:(output,stream,packets,{maxWriteBytes,signal,framing})=>muxAviAudio(output,stream,packets,{maxWriteBytes,signal,...(framing?{framing}:{})})}
});
