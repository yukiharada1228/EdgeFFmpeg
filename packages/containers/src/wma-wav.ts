// SPDX-License-Identifier: LGPL-2.1-or-later
// WAV input carrying WMA v1/v2 (format tags 0x160/0x161), adapted from the pinned FFmpeg 9.0.2 libavformat/wavdec.c
// (wav_read_header chunk walk, set_max_size, wav_read_packet), libavformat/riffdec.c (ff_get_wav_header: WAVEFORMATEX
// with cbSize extradata), libavformat/pcm.c (ff_pcm_default_packet_size) and the packet timing of libavformat/demux.c
// (compute_pkt_fields with libavcodec/utils.c get_audio_frame_duration: frame_bytes * 8 * sample_rate / bit_rate for
// WMAV1/WMAV2). Only seekable, plain RIFF files are read. See ../NOTICE-WMA.
import type {ReadHandle} from '@edge-ffmpeg/core';

export class WmaWavError extends Error {
 /** exitCode: the Native process status when this mirrors a Native demuxer failure (AVERROR_INVALIDDATA is 183). */
 constructor(readonly code:'invalid-data'|'unsupported'|'resource-limit',message:string,readonly exitCode?:number){super(message);}
}
/** The process status of a Native wav_read_header AVERROR_INVALIDDATA failure. */
const INVALIDDATA_STATUS=183;
export interface WmaWavOptions {readonly maxReadBytes:number;readonly signal?:AbortSignal}
/** The Native codec names the WAV demuxer assigns to the WMA-family format tags this module recognises. */
export const WMA_FAMILY_TAGS:Readonly<Record<number,string>>=Object.freeze({0x0a:'wmavoice',0x160:'wmav1',0x161:'wmav2',0x162:'wmapro',0x163:'wmalossless'});
export interface WmaWavInfo {
 readonly codec:'wmav1'|'wmav2';readonly formatTag:0x160|0x161;
 readonly channels:number;readonly sampleRate:number;
 /** AVCodecParameters.bit_rate: the average bytes per second times eight. */
 readonly bitRate:number;
 readonly blockAlign:number;readonly bitsPerCodedSample:number;
 readonly extradata:Uint8Array;
 readonly dataOffset:bigint;
 /** Bytes of the data chunk present in the file (the declared size, cut at the end of the file). */
 readonly dataBytes:bigint;
 /** wav->max_size: the byte size of every packet but the last. */
 readonly packetBytes:number;
 /**
  * 'none': no chunk Native turns into format metadata; 'encoder': a LIST INFO with nothing but ISFT entries (which an
  * output muxer replaces); 'other': a LIST INFO with other entries, a bext chunk with a mapped string, or cue/ID3 chunks.
  */
 readonly metadata:'none'|'encoder'|'other';
}
export interface WmaWavPacket {readonly data:Uint8Array;readonly pts:bigint;readonly duration:bigint;readonly index:number}
const fourcc=(data:Uint8Array,at=0)=>String.fromCharCode(data[at]!,data[at+1]!,data[at+2]!,data[at+3]!);

async function readExact(input:ReadHandle,offset:bigint,length:number,options:WmaWavOptions):Promise<Uint8Array>{
 const {maxReadBytes,signal}=options,out=new Uint8Array(length);let filled=0;
 if(offset<0n||offset+BigInt(length)>input.size)throw new WmaWavError('invalid-data','WAV read exceeds the input');
 while(filled<length){
  signal?.throwIfAborted();
  const requested=Math.min(length-filled,maxReadBytes),chunk=await input.readAt(offset+BigInt(filled),requested,signal);
  signal?.throwIfAborted();
  if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>requested)throw new WmaWavError('invalid-data','Unexpected WAV read length');
  out.set(chunk,filled);filled+=chunk.length;
 }
 return out;
}

/**
 * The format tag of the first 'fmt ' chunk of a RIFF/WAVE file (null for anything else). Reads chunk headers only. Like
 * wav_read_header on seekable input, a 'data' chunk of known size before 'fmt ' is stepped over.
 */
export async function probeWavFormatTag(input:ReadHandle,options:WmaWavOptions):Promise<number|null>{
 if(input.size<12n)return null;
 const header=await readExact(input,0n,12,options);
 if(fourcc(header)!=='RIFF'||fourcc(header,8)!=='WAVE')return null;
 let offset=12n;
 for(let chunks=0;chunks<4096&&offset+8n<=input.size;chunks++){
  const h=await readExact(input,offset,8,options),size=BigInt(new DataView(h.buffer).getUint32(4,true));
  if(fourcc(h)==='fmt '){if(size<2n||offset+10n>input.size)return null;const tag=await readExact(input,offset+8n,2,options);return tag[0]!|tag[1]!<<8;}
  if(fourcc(h)==='data'&&(size===0n||size===0xffffffffn))return null;
  offset+=8n+size+(size&1n);
 }
 return null;
}

/** LIST INFO holding only ISFT entries. */
function infoIsEncoderOnly(body:Uint8Array):boolean{
 if(body.length<4||fourcc(body)!=='INFO')return false;
 let at=4;
 while(at+8<=body.length){const id=fourcc(body,at),size=new DataView(body.buffer,body.byteOffset).getUint32(at+4,true);if(id!=='ISFT')return false;at+=8+size+(size&1);}
 return true;
}

/** Parses the header of a RIFF/WAVE WMA v1/v2 file, refusing other codecs and unmodelled layouts. */
export async function openWmaWav(input:ReadHandle,options:WmaWavOptions):Promise<WmaWavInfo>{
 const {maxReadBytes}=options;
 if(!Number.isSafeInteger(maxReadBytes)||maxReadBytes<16)throw new WmaWavError('resource-limit','Invalid WAV read limit');
 if(input.size<12n)throw new WmaWavError('invalid-data','Truncated RIFF header');
 const header=await readExact(input,0n,12,options);
 if(['RF64','BW64','RIFX'].includes(fourcc(header)))throw new WmaWavError('unsupported','RF64, BW64 and RIFX WAV input is not implemented for WMA');
 if(fourcc(header)!=='RIFF'||fourcc(header,8)!=='WAVE')throw new WmaWavError('invalid-data','Expected RIFF/WAVE');
 let fmt:Omit<WmaWavInfo,'dataOffset'|'dataBytes'|'packetBytes'|'metadata'>|undefined,data:{offset:bigint;bytes:bigint}|undefined,metadata:'none'|'encoder'|'other'='none';
 let offset=12n;
 for(let chunks=0;;chunks++){
  if(chunks>4096)throw new WmaWavError('resource-limit','WAV chunk count exceeds limit');
  if(offset+8n>input.size)break;
  const h=await readExact(input,offset,8,options),id=fourcc(h),size=new DataView(h.buffer).getUint32(4,true),payload=offset+8n;
  if(id==='fmt '){
   // Native keeps the first 'fmt ' tag and warns about the others.
   if(!fmt){
    if(size<18)throw new WmaWavError('unsupported','WMA WAV input requires a WAVEFORMATEX format chunk');
    if(payload+BigInt(size)>input.size)throw new WmaWavError('invalid-data','Truncated WAV format chunk');
    if(size>4096)throw new WmaWavError('resource-limit','WAV format chunk exceeds limit');
    const bytes=await readExact(input,payload,size,options),view=new DataView(bytes.buffer);
    const tag=view.getUint16(0,true);
    if(tag===0xfffe)throw new WmaWavError('unsupported','WAVEFORMATEXTENSIBLE WMA input is not implemented');
    const family=WMA_FAMILY_TAGS[tag];
    if(family!=='wmav1'&&family!=='wmav2')throw new WmaWavError('unsupported',family?`The ${family} decoder is not implemented; only wmav1 and wmav2 are`:`WAV format tag 0x${tag.toString(16)} is not WMA v1/v2`);
    const channels=view.getUint16(2,true),sampleRate=view.getUint32(4,true),bitRate=view.getUint32(8,true)*8,blockAlign=view.getUint16(12,true),bitsPerCodedSample=view.getUint16(14,true);
    const cbSize=Math.min(size-18,view.getUint16(16,true));
    if(sampleRate<=0)throw new WmaWavError('invalid-data',`Invalid sample rate: ${sampleRate}`);
    fmt={codec:family,formatTag:tag as 0x160|0x161,channels,sampleRate,bitRate,blockAlign,bitsPerCodedSample,extradata:bytes.slice(18,18+Math.max(0,cbSize))};
   }
  }else if(id==='XMA2'){
   // Only parsed while no 'fmt ' has been seen; after one it is ignored.
   if(!fmt)throw new WmaWavError('unsupported','XMA2 WAV input is not implemented');
  }else if(id==='data'){
   // wav_read_header on seekable input: every data chunk overwrites data_ofs/data_end, so the last one is decoded.
   if(size===0||size===0xffffffff)throw new WmaWavError('unsupported','WAV data chunks of unknown size are not implemented for WMA');
   const available=input.size-payload;
   data={offset:payload,bytes:BigInt(size)<available?BigInt(size):available<0n?0n:available};
  }else if(id==='LIST'||id==='list'){
   if(size<4)throw new WmaWavError('invalid-data','too short LIST tag',INVALIDDATA_STATUS);
   const type=payload+4n<=input.size?fourcc(await readExact(input,payload,4,options)):'';
   // Only LIST INFO sets format metadata (LIST adtl titles chapters, which only 'cue ' creates).
   if(type==='INFO'){
    const body=size<=65536&&payload+BigInt(size)<=input.size?await readExact(input,payload,size,options):null;
    if(!body||!infoIsEncoderOnly(body))metadata='other';
    else if(metadata==='none')metadata='encoder';
   }
  }else if(id==='bext'){
   // wav_parse_bext_tag reads its fixed fields from the chunk start regardless of the chunk size; description,
   // originator and origination_date become comment, encoded_by and date, which the WAV muxer writes as INFO tags.
   if(payload+338n>input.size||size>602&&payload+BigInt(size)>input.size)throw new WmaWavError('invalid-data','Truncated WAV bext chunk',INVALIDDATA_STATUS);
   const fields=await readExact(input,payload,338,options);
   if(fields[0]!==0||fields[256]!==0||fields[320]!==0)metadata='other';
  }else if(id==='SMV0'){
   if(!fmt)throw new WmaWavError('invalid-data',"found no 'fmt ' tag before the 'SMV0' tag",INVALIDDATA_STATUS);
   throw new WmaWavError('unsupported','SMV video in WAV input is not implemented');
  }else if(id==='cue '||id==='ID3 '||id==='id3 ')metadata='other';
  // Native ignores every other chunk id (fact only matters for the sample count, JUNK/PAD/unknown ids are skipped).
  offset=payload+BigInt(size)+BigInt(size&1);
 }
 if(!fmt)throw new WmaWavError('invalid-data',"no 'fmt ' or 'XMA2' tag found",INVALIDDATA_STATUS);
 if(!data)throw new WmaWavError('invalid-data',"no 'data' tag found",INVALIDDATA_STATUS);
 // block_align 0 is refused by wma_decode_init (AVERROR(EINVAL)) when the decoder opens; no packet is read before that.
 if(fmt.blockAlign===0)return Object.freeze({...fmt,dataOffset:data.offset,dataBytes:data.bytes,packetBytes:0,metadata});
 if(fmt.blockAlign===1)throw new WmaWavError('unsupported','WMA WAV input with block_align 1 is not implemented');
 // set_max_size: ff_pcm_default_packet_size, where WMA has no exact bits per sample, so the header bit rate decides.
 let blocks:number;
 if(fmt.bitRate>0){const n=Math.floor(fmt.bitRate/8/10/fmt.blockAlign);blocks=n<1?1:n>Math.floor(2147483647/fmt.blockAlign)?Math.floor(2147483647/fmt.blockAlign):n;blocks=2**Math.floor(Math.log2(blocks));}
 else blocks=Math.max(1,Math.min(Math.floor(4096/fmt.blockAlign),Math.floor(2147483647/fmt.blockAlign)));
 const packetBytes=fmt.blockAlign*blocks;
 return Object.freeze({...fmt,dataOffset:data.offset,dataBytes:data.bytes,packetBytes,metadata});
}

/** get_audio_frame_duration for WMAV1/WMAV2 packets. */
export function wmaPacketDuration(info:Pick<WmaWavInfo,'bitRate'|'sampleRate'|'blockAlign'>,bytes:number):bigint{
 if(info.bitRate<=0||bytes<=0||info.sampleRate<=0||info.blockAlign<=1)return 0n;
 return BigInt(bytes)*8n*BigInt(info.sampleRate)/BigInt(info.bitRate);
}

/** wav_read_packet: max_size-byte packets (block aligned) up to the end of the data, timed by their durations from 0. */
export async function* readWmaWavPackets(input:ReadHandle,info:WmaWavInfo,options:WmaWavOptions):AsyncGenerator<WmaWavPacket>{
 if(info.packetBytes<1)throw new WmaWavError('invalid-data','block_align is not set');
 // Checked here rather than in openWmaWav so that a decoder that refuses to open (as Native does) is reported first.
 if(info.packetBytes>options.maxReadBytes*64)throw new WmaWavError('resource-limit','WMA WAV packet exceeds the read budget');
 let position=0n,pts=0n,index=0;
 while(position<info.dataBytes){
  const left=info.dataBytes-position,length=Number(left<BigInt(info.packetBytes)?left:BigInt(info.packetBytes));
  const data=await readExact(input,info.dataOffset+position,length,options);
  const duration=wmaPacketDuration(info,length);
  yield {data,pts,duration,index:index++};
  pts+=duration;position+=BigInt(length);
 }
}
