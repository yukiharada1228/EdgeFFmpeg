// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of libavformat/hashenc.c (md5, hash, streamhash, framemd5, framehash), framehash.c and crcenc.c (crc)
// (pinned FFmpeg 946fcce0). See ../../NOTICE-HASH.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {WriteHandle} from '@edge-ffmpeg/core';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {containerRefusal,defineContainer} from '../registry-descriptor.js';
import type {ContainerMuxer,ContainerOption} from '../registry-descriptor.js';
import {muxFrameCrc} from '../framecrc.js';
import type {PacketListing} from '../framecrc.js';
import type {PacketSideData} from '@edge-ffmpeg/avutil';
import {adler32Update,classifyDigestName,createDigest,digestHex} from './digests.js';
import {isPlanarPcmCodec} from '@edge-ffmpeg/avcodec';
class HashMuxError extends Error {constructor(readonly code:'invalid-data'|'resource-limit',message:string){super(message);}}
export type HashMuxerName='md5'|'hash'|'crc'|'streamhash';
export type FrameHashMuxerName='framemd5'|'framehash';
export interface HashMuxOptions {readonly maxWriteBytes:number;readonly signal?:AbortSignal;
  /** -hash value (av_hash_alloc name, case-insensitive); absent, the muxer's HASH_OPT default. Ignored by crc. */
  readonly algorithm?:string}
/** Default algorithm per muxer (HASH_OPT defaults; crc is a bare adler32 seeded with 1). */
const defaults:Readonly<Record<HashMuxerName|FrameHashMuxerName,string>>={md5:'md5',hash:'sha256',crc:'adler32',streamhash:'sha256',framemd5:'md5',framehash:'sha256'};
/**
 * The -hash value the muxer's AVOption table ends with (the last one wins), refused before any output when this port
 * cannot reproduce it: native digests without a port here are unsupported-command; names av_hash_alloc rejects fail
 * like native's write_header AVERROR(EINVAL) (exit 234), but before the output file exists.
 */
export function resolveHashAlgorithm(muxer:HashMuxerName|FrameHashMuxerName,options:readonly ContainerOption[]):string{
  let algorithm=defaults[muxer];
  for(const option of options){
    if(option.name!=='-hash'||muxer==='crc')throw containerRefusal(`Unsupported output option: ${option.name}`);
    if(option.value===null)throw new ExecutionError('invalid-arguments','Missing value for -hash');
    algorithm=option.value;
  }
  const kind=classifyDigestName(algorithm);
  if(kind==='unimplemented')throw containerRefusal(`The ${muxer} muxer -hash ${algorithm} digest is not implemented (implemented: md5, sha160, sha224, sha256, crc32, adler32)`);
  if(kind==='unknown')throw new ExecutionError('invalid-arguments',`Invalid -hash algorithm for the ${muxer} muxer: ${algorithm}`,{exitCode:234});
  return algorithm;
}
/** Validates -hash for the whole-stream muxers; kept under its historical name. */
export function validateHashOutput(muxer:HashMuxerName,options:readonly ContainerOption[]):void{resolveHashAlgorithm(muxer,options);}
/** Whole-stream digest of the concatenated packet payloads; boundaries and timestamps are not hashed. */
export async function muxHash(output:WriteHandle,muxer:HashMuxerName,packets:AsyncIterable<MediaPacket>,options:HashMuxOptions):Promise<void>{
  try{
    const {maxWriteBytes,signal}=options;signal?.throwIfAborted();
    if(!Number.isSafeInteger(maxWriteBytes)||maxWriteBytes<1)throw new HashMuxError('resource-limit','Invalid hash muxer write budget');
    let digest=null;
    if(muxer!=='crc'){digest=createDigest(options.algorithm??defaults[muxer]);if(!digest)throw new HashMuxError('invalid-data','Unsupported hash muxer algorithm');}
    let crc=1;
    for await(const packet of packets){
      signal?.throwIfAborted();
      if(packet.streamIndex!==0)throw new HashMuxError('invalid-data','Invalid hash muxer packet');
      if(digest)digest.update(packet.data,signal);else crc=adler32Update(crc,packet.data,signal);
    }
    signal?.throwIfAborted();
    const line=digest?`${muxer==='streamhash'?'0,a,':''}${digest.name}=${digestHex(digest)}\n`:`CRC=0x${crc.toString(16).padStart(8,'0')}\n`,bytes=new TextEncoder().encode(line);
    for(let offset=0;offset<bytes.length;offset+=maxWriteBytes){signal?.throwIfAborted();await output.write(bytes.subarray(offset,offset+maxWriteBytes));signal?.throwIfAborted();}
    await output.commit();
  }catch(error){
    try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'Hash muxer output and abort failed');}
    throw error;
  }
}
/**
 * framehash_write_header and framehash_write_packet (format_version 2) for one audio stream: '#format', '#version', '#hash',
 * '#extradata 0, %31d, <hex>' when the codec has extradata (adpcm_ms; PCM and adpcm_ima_wav have none), ff_framehash_write_header's lines, the column line, then per packet
 * 'stream, dts, pts, duration, size, <hex>' with a fresh digest each row, then ', S=%d' and per side data ', %8zu, <hex>'
 * (a fresh digest of its bytes) when the packet has side data (adpcm_ima_wav's padded last packet).
 */
export function frameHashListing(algorithm:string):PacketListing{
  const probe=createDigest(algorithm);
  if(!probe)throw new HashMuxError('invalid-data','Unsupported frame hash algorithm');
  return Object.freeze({preamble:`#format: frame checksums\n#version: 2\n#hash: ${probe.name}\n`,columns:'#stream#, dts,        pts, duration,     size, hash\n',
    extradata(data:Uint8Array){const digest=createDigest(algorithm)!;digest.update(data);return `#extradata 0, ${String(data.length).padStart(31)}, ${digestHex(digest)}\n`;},row(){
    const digest=createDigest(algorithm)!;
    return {update(data:Uint8Array,signal?:AbortSignal){digest.update(data,signal);},finish(_flags:number,sideData?:readonly PacketSideData[]){
      const hex=digestHex(digest);
      if(!sideData?.length)return hex;
      return hex+`, S=${sideData.length}`+sideData.map(entry=>{const side=createDigest(algorithm)!;side.update(entry.data);return `, ${String(entry.data.length).padStart(8)}, ${digestHex(side)}`;}).join('');
    }};
  }});
}
/** Digest state (64-byte block, 32-byte state) plus the longest text line. */
const scratchBytes=256;
const algorithmOf=(name:HashMuxerName|FrameHashMuxerName,options:readonly ContainerOption[])=>resolveHashAlgorithm(name,options);
function hashMuxer(name:HashMuxerName,options:boolean):ContainerMuxer{
  // Planar PCM packets are regrouped by channel per Native packet; this path hands whole-stream muxers I/O-sized packed
  // chunks, so the planar codecs (which native accepts) are refused here rather than hashed in the wrong order.
  return {label:name,defaultCodec:'pcm_s16le',supports:codec=>!isPlanarPcmCodec(codec),refuse:codec=>containerRefusal(`${name} muxer output of the planar ${codec} codec is not implemented (framecrc, framemd5, framehash and null are)`),scratchBytes,dropsMetadata:true,...(options?{options:['-hash']}:{}),
    validate:stream=>validateHashOutput(name,stream.options),
    write:(output,stream,packets,{maxWriteBytes,signal})=>muxHash(output,name,packets,{maxWriteBytes,signal,algorithm:algorithmOf(name,stream.options)})};
}
/** Per-packet rows share framecrc's packet regrouping, timestamps and header lines; only the listing differs. */
function frameHashMuxer(name:FrameHashMuxerName):ContainerMuxer{
  return {label:name,defaultCodec:'pcm_s16le',supports:()=>true,scratchBytes:512,dropsMetadata:true,options:['-hash'],
    validate:stream=>{resolveHashAlgorithm(name,stream.options);if(!stream.channelLayout)throw containerRefusal(`Unknown channel mask for ${name} output`);},
    write:(output,{codec,coded,channels,sampleRate,channelLayout,bitexact,options},packets,{maxWriteBytes,signal,framing})=>muxFrameCrc(output,{codec,channels,sampleRate,channelLayout,...(coded?.extradata?{extradata:coded.extradata}:{})},packets,{...(bitexact?{}:{metadataProfile:'ffmpeg-9.0.2' as const}),maxWriteBytes,signal,bitexact,listing:frameHashListing(algorithmOf(name,options)),...(framing?{framing}:{})})};
}
/** Registered by `export {md5} from './hash/hash-mux.js';` (and hash, crc, streamhash, framemd5, framehash) in registry.ts. */
export const md5=defineContainer({name:'md5',mux:hashMuxer('md5',true)});
export const hash=defineContainer({name:'hash',mux:hashMuxer('hash',true)});
export const crc=defineContainer({name:'crc',mux:hashMuxer('crc',false)});
export const streamhash=defineContainer({name:'streamhash',mux:hashMuxer('streamhash',true)});
export const framemd5=defineContainer({name:'framemd5',mux:frameHashMuxer('framemd5')});
export const framehash=defineContainer({name:'framehash',mux:frameHashMuxer('framehash')});
