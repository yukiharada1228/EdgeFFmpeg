// SPDX-License-Identifier: LGPL-2.1-or-later
// ADTS muxer adapted from the pinned FFmpeg 9.0.2 libavformat/adtsenc.c (adts_decode_extradata, adts_init,
// adts_write_frame_header, adts_write_packet) for the default write_id3v2=0/write_apetag=0 path plus write_mpeg2.
// Copyright (c) 2006 Baptiste Coudurier, Mans Rullgard. See ../NOTICE-ADTS.
import {BitReader,BitWriter,copyPceData,MAX_PCE_SIZE,mpeg4audioGetConfig,Mpeg4AudioConfigError} from '@edge-ffmpeg/avcodec';
import type {WriteHandle} from '@edge-ffmpeg/core';

/** ADTS_HEADER_SIZE (no CRC: protection_absent = 1). */
export const ADTS_HEADER_SIZE=7;
/** ADTS_MAX_FRAME_BYTES as upstream defines it: (1 << 14) - 1, one bit more than aac_frame_length holds. */
export const ADTS_MAX_FRAME_BYTES=(1<<14)-1;
/** A muxer failure: the av_log text and the ffmpeg exit status of its AVERROR (AVERROR_INVALIDDATA exits 183). */
export class AdtsMuxError extends Error {constructor(message:string,readonly exitCode:number){super(message);}}
const invalidData=(message:string)=>new AdtsMuxError(message,183);
/** ADTSContext after adts_decode_extradata. */
export interface AdtsConfig {
 /** profile_ObjectType: the AOT minus one, 0..3. */
 readonly objectType:number;
 readonly samplingIndex:number;
 readonly channelConfiguration:number;
 /** ID_PCE plus the copied program_config_element, written once before the first payload when channelConfiguration is 0. */
 readonly pce:Uint8Array;
}
/** adts_decode_extradata: the fixed-header fields from an AudioSpecificConfig, or the muxer's AVERROR_INVALIDDATA refusal. */
export function adtsConfigFromExtradata(extradata:Uint8Array):AdtsConfig{
 let parsed;
 try{parsed=mpeg4audioGetConfig(extradata,true);}
 catch(error){if(error instanceof Mpeg4AudioConfigError)throw invalidData(error.logged??'Invalid MPEG-4 AudioSpecificConfig');throw error;}
 const gb=new BitReader();gb.init(extradata,0,extradata.length*8);
 gb.skipBitsLong(parsed.specificConfigBits);
 const objectType=parsed.config.objectType-1,samplingIndex=parsed.config.samplingIndex,channelConfiguration=parsed.config.chanConfig;
 // (unsigned)objecttype > 3: AOT 0 wraps to UINT_MAX.
 if(objectType<0||objectType>3)throw invalidData(`MPEG-4 AOT ${objectType+1} is not allowed in ADTS`);
 if(samplingIndex===15)throw invalidData('Escape sample rate index illegal in ADTS');
 if(channelConfiguration>7)throw invalidData('channelConfiguration > 7 is not supported in ADTS');
 if(gb.getBits(1))throw invalidData('960/120 MDCT window is not allowed in ADTS');
 if(gb.getBits(1))throw invalidData('Scalable configurations are not allowed in ADTS');
 if(gb.getBits(1))throw invalidData('Extension flag is not allowed in ADTS');
 let pce=new Uint8Array(0);
 if(!channelConfiguration){
  const buffer=new Uint8Array(MAX_PCE_SIZE),pb=new BitWriter(buffer);
  pb.put(3,5);// ID_PCE
  const size=(copyPceData(pb,gb)+3)>>3;
  pce=buffer.slice(0,size);
 }
 return Object.freeze({objectType,samplingIndex,channelConfiguration,pce});
}
/** adts_write_frame_header: the 7-byte header for a payload of `size` bytes followed by `pceSize` PCE bytes. */
export function adtsFrameHeader(config:AdtsConfig,size:number,pceSize:number,mpegId:0|1):Uint8Array{
 const full=ADTS_HEADER_SIZE+size+pceSize;
 if(!Number.isSafeInteger(full)||full>ADTS_MAX_FRAME_BYTES)throw invalidData(`frame size too large: ${full>>>0} (max ${ADTS_MAX_FRAME_BYTES})`);
 const out=new Uint8Array(ADTS_HEADER_SIZE),pb=new BitWriter(out);
 // adts_fixed_header
 pb.put(12,0xfff);pb.put(1,mpegId);pb.put(2,0);pb.put(1,1);
 pb.put(2,config.objectType);pb.put(4,config.samplingIndex);pb.put(1,0);pb.put(3,config.channelConfiguration);pb.put(1,0);pb.put(1,0);
 // adts_variable_header. ADTS_MAX_FRAME_BYTES admits 14-bit sizes into the 13-bit aac_frame_length: put_bits (no
 // assert in release builds) ORs the surplus bit 13 into the preceding copyright_identification_start bit (0).
 pb.put(1,0);pb.put(1,full>>>13);pb.put(13,full&0x1fff);pb.put(11,0x7ff);pb.put(2,0);
 return out;
}
export interface AdtsMuxOptions {
 /** write_mpeg2: the header ID bit (MPEG-2 instead of MPEG-4). */
 readonly mpeg2:boolean;
 /** Largest single write (headers and payloads are coalesced up to this size). */
 readonly maxWriteBytes:number;
 readonly signal:AbortSignal;
}
/**
 * The adts muxer for one AAC stream: `config` is adts_init's result, or null without extradata (write_adts = 0, payloads
 * are written bare). Empty packets are skipped; the PCE precedes only the first written payload. write_header and
 * write_trailer write nothing with write_id3v2 = write_apetag = 0.
 */
export async function muxAdts(destination:WriteHandle,config:AdtsConfig|null,packets:AsyncIterable<Uint8Array>,options:AdtsMuxOptions):Promise<void>{
 if(!Number.isSafeInteger(options.maxWriteBytes)||options.maxWriteBytes<ADTS_HEADER_SIZE+MAX_PCE_SIZE)throw new RangeError('Invalid ADTS write budget');
 const mpegId=options.mpeg2?1:0,pending:Uint8Array[]=[];let pendingBytes=0,pceSize=config?.pce.length??0;
 const flush=async()=>{
  if(!pendingBytes)return;
  const chunk=new Uint8Array(pendingBytes);let at=0;for(const part of pending){chunk.set(part,at);at+=part.length;}
  pending.length=0;pendingBytes=0;options.signal.throwIfAborted();await destination.write(chunk);
 };
 const queue=async(bytes:Uint8Array)=>{
  if(pendingBytes+bytes.length>options.maxWriteBytes)await flush();
  if(bytes.length>options.maxWriteBytes){for(let at=0;at<bytes.length;at+=options.maxWriteBytes){options.signal.throwIfAborted();await destination.write(bytes.slice(at,at+options.maxWriteBytes));}return;}
  pending.push(bytes);pendingBytes+=bytes.length;
 };
 for await(const data of packets){
  options.signal.throwIfAborted();
  if(!data.length)continue;
  if(config){
   await queue(adtsFrameHeader(config,data.length,pceSize,mpegId));
   if(pceSize){await queue(config.pce);pceSize=0;}
  }
  await queue(data.slice());
 }
 await flush();
 options.signal.throwIfAborted();
 await destination.commit();
}
