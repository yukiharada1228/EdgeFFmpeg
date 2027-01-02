// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of libavformat/cafdec.c, cafenc.c and caf.c (ff_codec_caf_tags), with the pieces of mov_chan.c
// (ff_mov_read_chan, the mov_ch_layout_map channel lists), isom.c (ff_mov_write_chan, ff_mov_get_lpcm_codec_id,
// ff_mp4_read_descr_len, the esds reads of ff_mov_read_esds/ff_mp4_read_dec_config_descr) and libavutil/dict.c
// (av_dict_set replacement order) the CAF demuxer and muxer call, at FFmpeg 9.0.2. See NOTICE-CAF and
// docs/contributing/caf.md.
import type {ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import {mpeg4audioGetConfig,Mpeg4AudioConfigError} from '@edge-ffmpeg/avcodec';
import type {MediaPacket,PcmCodec} from '@edge-ffmpeg/avutil';
import {openRawPcm,muxRawPcm} from './raw-pcm.js';
import type {RawPcmInfo} from './raw-pcm.js';
import {containerRefusal,defineContainer} from './registry-descriptor.js';
import {muxerSoftware} from './reference-metadata.js';

/** A CAF failure: 'invalid-data' is the demuxer's AVERROR_INVALIDDATA (ffmpeg exit 183 when opening). */
export class CafError extends Error {constructor(readonly code:'invalid-data'|'unsupported'|'resource-limit',message:string){super(message);}}
const invalid=(message='Invalid data found when processing input'):never=>{throw new CafError('invalid-data',message);};
const unsupported=(message:string):never=>{throw new CafError('unsupported',message);};

/** ff_codec_caf_tags in table order (ff_codec_get_id returns the first id of a tag, ff_codec_get_tag the first tag of an id). Tags are the four file bytes. */
export const CAF_CODEC_TAGS:readonly (readonly [string,string])[]=Object.freeze(([
  ['aac','aac '],['aac','aacl'],['ac3','ac-3'],['adpcm_ima_qt','ima4'],['adpcm_ima_wav','ms\x00\x11'],['adpcm_ms','ms\x00\x02'],['alac','alac'],['amr_nb','samr'],
  ['gsm','agsm'],['gsm_ms','ms\x001'],['ilbc','ilbc'],['flac','flac'],['mace3','MAC3'],['mace6','MAC6'],['mp1','.mp1'],['mp2','.mp2'],['mp3','.mp3'],['mp3','ms\x00U'],
  ['opus','opus'],['pcm_alaw','alaw'],['pcm_mulaw','ulaw'],['qcelp','Qclp'],['qdm2','QDM2'],['qdmc','QDMC'],
  ...['pcm_s8','pcm_s16le','pcm_s16be','pcm_s24le','pcm_s24be','pcm_s32le','pcm_s32be','pcm_f32le','pcm_f32be','pcm_f64le','pcm_f64be'].map(codec=>[codec,'lpcm'])
] as [string,string][]).map(entry=>Object.freeze([entry[0],entry[1]] as const)));
/** ff_codec_get_id(ff_codec_caf_tags, tag): an exact match first, then the first ff_toupper4 (av_toupper, ASCII a-z only) match. */
export function cafCodecForTag(tag:string):string|null{
  const upper=(text:string)=>text.replace(/[a-z]/g,c=>c.toUpperCase());
  return CAF_CODEC_TAGS.find(([,known])=>known===tag)?.[0]??CAF_CODEC_TAGS.find(([,known])=>upper(known)===upper(tag))?.[0]??null;
}
/** ff_codec_get_tag(ff_codec_caf_tags, id); undefined when the muxer has no tag ("unsupported codec"). */
export function cafCodecTag(codec:string):string|undefined{return CAF_CODEC_TAGS.find(([name])=>name===codec)?.[1];}
const fourcc=(bytes:Uint8Array,at:number)=>String.fromCharCode(bytes[at]!,bytes[at+1]!,bytes[at+2]!,bytes[at+3]!);
/** ff_get_pcm_codec_id(bps, flags & 1, flags & 2, -1) for the lpcm tag: flags bit 0 float, bit 1 big-endian (signed always). */
export function cafLpcmCodec(bitsPerChannel:number,formatFlags:number):string|null{
  const flags=((formatFlags^2)|4)>>>0,float=flags&1,big=flags&2,bps=bitsPerChannel|0;
  if(bps<=0||bps>64)return null;
  if(float)return bps===32?(big?'pcm_f32be':'pcm_f32le'):bps===64?(big?'pcm_f64be':'pcm_f64le'):null;
  switch((bps+7)>>3){
    case 1:return 'pcm_s8';
    case 2:return big?'pcm_s16be':'pcm_s16le';
    case 3:return big?'pcm_s24be':'pcm_s24le';
    case 4:return big?'pcm_s32be':'pcm_s32le';
    case 8:return big?'pcm_s64be':'pcm_s64le';
    default:return null;
  }
}
/** cafenc.c codec_flags. */
export function cafCodecFlags(codec:string):number{
  if(codec==='pcm_f32be'||codec==='pcm_f64be')return 1;
  if(codec==='pcm_s16le'||codec==='pcm_s24le'||codec==='pcm_s32le')return 2;
  if(codec==='pcm_f32le'||codec==='pcm_f64le')return 3;
  return 0;
}
/** av_get_bits_per_sample for the codecs the CAF muxer writes here. */
export function cafBitsPerSample(codec:string):number{
  if(codec==='pcm_s8'||codec==='pcm_alaw'||codec==='pcm_mulaw'||codec==='pcm_u8')return 8;
  if(/^pcm_[su]16/.test(codec))return 16;
  if(/^pcm_[su]24/.test(codec))return 24;
  if(/^pcm_[suf]32/.test(codec))return 32;
  if(/^pcm_[sf]64/.test(codec))return 64;
  if(codec==='adpcm_ima_qt'||codec==='adpcm_ima_wav'||codec==='adpcm_ms')return 4;
  return 0;
}
/** cafenc.c samples_per_packet (mp3 frame_size 576 is kept by the caller). */
export function cafSamplesPerPacket(codec:string,channels:number,blockAlign:number,frameSize:number,sampleRate:number):number{
  if(/^pcm_(s8|[su](16|24|32)[lb]e|f(32|64)[lb]e|alaw|mulaw)$/.test(codec))return 1;
  switch(codec){
    case 'mace3':case 'mace6':return 6;
    case 'adpcm_ima_qt':return 64;
    case 'amr_nb':case 'gsm':case 'ilbc':case 'qcelp':return 160;
    case 'gsm_ms':return 320;
    case 'mp1':return 384;
    case 'opus':return Math.trunc(frameSize*48000/sampleRate);
    case 'mp2':case 'mp3':return 1152;
    case 'ac3':return 1536;
    case 'qdm2':case 'qdmc':return 2048*channels;
    case 'alac':return 4096;
    case 'adpcm_ima_wav':return Math.trunc((blockAlign-4*channels)*8/(4*channels))+1;
    case 'adpcm_ms':return Math.trunc((blockAlign-7*channels)*2/channels)+2;
    default:return 0;
  }
}

// AVChannel ids (libavutil/channel_layout.h) used by the mov channel maps; NONE is -1.
const L=0,R=1,C=2,LFE=3,Rls=4,Rrs=5,Lc=6,Rc=7,Cs=8,Ls=9,Rs=10,Ts=11,Vhl=12,Vhc=13,Vhr=14,Rlt=15,Rrt=17,Lt=29,Rt=30,Lw=31,Rw=32,Lsd=33,Rsd=34,LFE2=35,NONE=-1,W=0x400,Y=0x401,Z=0x402,X=0x403;
const UNUSED=0x200,UNKNOWN=0x300;
/** mov_ch_layout_map: layout tag (tag & 0xffff channels) to its channel list. */
const MOV_LAYOUTS:ReadonlyMap<number,readonly number[]>=new Map<number,readonly number[]>([
  [100,[C]],[101,[L,R]],[102,[L,R]],[106,[L,R]],[104,[L,R]],[105,[L,R]],[103,[Lt,Rt]],[149,[C,LFE]],
  [113,[L,R,C]],[114,[C,L,R]],[150,[L,C,R]],[131,[L,R,Cs]],[133,[L,R,LFE]],
  [107,[W,X,Y,Z]],[108,[L,R,Rls,Rrs]],[115,[L,R,C,Cs]],[116,[C,L,R,Cs]],[151,[L,C,R,Cs]],[132,[L,R,Ls,Rs]],[134,[L,R,LFE,Cs]],[153,[L,R,Cs,LFE]],[136,[L,R,C,LFE]],[152,[L,C,R,LFE]],[168,[C,L,R,LFE]],
  [109,[L,R,Rls,Rrs,C]],[117,[L,R,C,Ls,Rs]],[118,[L,R,Ls,Rs,C]],[119,[L,C,R,Ls,Rs]],[120,[C,L,R,Ls,Rs]],[135,[L,R,LFE,Ls,Rs]],[138,[L,R,Ls,Rs,LFE]],[137,[L,R,C,LFE,Cs]],[154,[L,C,R,Cs,LFE]],[169,[C,L,R,Cs,LFE]],
  [110,[L,R,Rls,Rrs,C,Cs]],[172,[C,Cs,L,R,Rls,Rrs]],[121,[L,R,C,LFE,Ls,Rs]],[122,[L,R,Ls,Rs,C,LFE]],[123,[L,C,R,Ls,Rs,LFE]],[124,[C,L,R,Ls,Rs,LFE]],[139,[L,R,Ls,Rs,C,Cs]],[141,[C,L,R,Ls,Rs,Cs]],[155,[L,C,R,Ls,Rs,Cs]],[170,[Lc,Rc,L,R,Ls,Rs]],[171,[C,L,R,Rls,Rrs,Ts]],
  [125,[L,R,C,LFE,Ls,Rs,Cs]],[142,[C,L,R,Ls,Rs,Cs,LFE]],[157,[L,C,R,Ls,Rs,LFE,Cs]],[182,[C,L,R,Ls,Rs,LFE,Cs]],[140,[L,R,Ls,Rs,C,Rls,Rrs]],[143,[C,L,R,Ls,Rs,Rls,Rrs]],[156,[L,C,R,Ls,Rs,Rls,Rrs]],[148,[L,R,Ls,Rs,C,Lc,Rc]],[176,[Lc,C,Rc,L,R,Ls,Rs]],[158,[L,C,R,Ls,Rs,LFE,Ts]],[159,[L,C,R,Ls,Rs,LFE,Vhc]],[173,[Lc,Rc,L,R,Ls,Rs,LFE]],[174,[C,L,R,Rls,Rrs,Ts,LFE]],[175,[C,Cs,L,R,Rls,Rrs,LFE]],
  [111,[L,R,Rls,Rrs,C,Cs,Ls,Rs]],[144,[C,L,R,Ls,Rs,Rls,Rrs,Cs]],[112,[L,R,Rls,Rrs,Vhl,Vhr,Rlt,Rrt]],[126,[L,R,C,LFE,Ls,Rs,Lc,Rc]],[127,[C,Lc,Rc,L,R,Ls,Rs,LFE]],[129,[L,R,Ls,Rs,C,LFE,Lc,Rc]],[161,[L,C,R,Ls,Rs,LFE,Lc,Rc]],[177,[Lc,C,Rc,L,R,Ls,Rs,LFE]],[128,[L,R,C,LFE,Ls,Rs,Rls,Rrs]],[160,[L,C,R,Ls,Rs,LFE,Rls,Rrs]],[130,[L,R,C,LFE,Ls,Rs,Lt,Rt]],[162,[L,C,R,Ls,Rs,LFE,Lsd,Rsd]],[163,[L,C,R,Ls,Rs,LFE,Lw,Rw]],[164,[L,C,R,Ls,Rs,LFE,Vhl,Vhr]],[165,[L,C,R,Ls,Rs,LFE,Cs,Ts]],[166,[L,C,R,Ls,Rs,LFE,Cs,Vhc]],[167,[L,C,R,Ls,Rs,LFE,Ts,Vhc]],[178,[Lc,Rc,L,R,Ls,Rs,Rls,Rrs]],[179,[Lc,C,Rc,L,R,Ls,Cs,Rs]],
  [180,[Lc,Rc,L,R,Ls,Rs,Rls,Rrs,LFE]],[181,[Lc,C,Rc,L,R,Ls,Cs,Rs,LFE]],
  [145,[L,R,C,Vhc,Lsd,Rsd,Ls,Rs,Vhl,Vhr,Lw,Rw,NONE,Cs,LFE,LFE2]],[146,[L,R,C,Vhc,Lsd,Rsd,Ls,Rs,Vhl,Vhr,Lw,Rw,NONE,Cs,LFE,LFE2,Lc,Rc,NONE,NONE,NONE]]
].map(([tag,channels])=>[((tag as number)<<16|(channels as number[]).length)>>>0,channels as number[]]));
/** mov_get_channel_id. */
function movChannelId(label:number):number{
  if(label===0)return UNUSED;
  if(label<=18)return label-1;
  return label===35?Lw:label===36?Rw:label===37?LFE2:label===38?Lt:label===39?Rt:UNKNOWN;
}
/** av_channel_layout_retype(..., AV_CHANNEL_LAYOUT_RETYPE_FLAG_CANONICAL) of a custom map, reduced to what this port represents:
 * a native-order mask, or null for a layout that stays custom (or ambisonic), which the caller refuses. */
function canonicalMask(ids:readonly number[]):bigint|null{
  let mask=0n,previous=-1;
  for(const id of ids){if(id<0||id>=64||id<=previous)return null;mask|=1n<<BigInt(id);previous=id;}
  return mask;
}
const popcount=(value:number)=>{let count=0;for(let bits=value>>>0;bits;bits=(bits&(bits-1))>>>0)count++;return count;};
/** The stream layout after ff_mov_read_chan: 'unspec' (no layout), a native mask, or 'custom' (refused by the callers). */
export type CafLayout={readonly kind:'unspec'}|{readonly kind:'native';readonly mask:bigint}|{readonly kind:'custom';readonly reason:string};
/** isom.c mov_channel_layout (ff_mov_write_chan): the first tag of a mask, else 0 (the bitmap form). */
const WRITE_LAYOUTS:readonly (readonly [bigint,number])[]=[
  [0x4n,100<<16|1],[0x3n,101<<16|2],[0x3n,102<<16|2],[0x103n,131<<16|3],[0x33n,132<<16|4],[0x603n,132<<16|4],[0x33n,108<<16|4],[0x7n,113<<16|3],[0x107n,115<<16|4],
  [0x37n,117<<16|5],[0x607n,117<<16|5],[0x3fn,121<<16|6],[0x60fn,121<<16|6],[0x63fn,128<<16|8],[0x6cfn,126<<16|8],[0x3fn|0x60000000n,130<<16|8],[0xbn,133<<16|3],[0x10bn,134<<16|4],
  [0x3bn,135<<16|4],[0x60bn,135<<16|4],[0xfn,136<<16|4],[0x10fn,137<<16|5]
].map(([mask,tag])=>Object.freeze([mask as bigint,(tag as number)>>>0] as const));
/** ff_mov_write_chan: mChannelLayoutTag, mChannelBitmap (the low 32 bits of the mask), mNumberChannelDescriptions. */
export function cafChanPayload(mask:bigint):Uint8Array{
  const out=new Uint8Array(12),view=new DataView(out.buffer),tag=WRITE_LAYOUTS.find(([layout])=>layout===mask)?.[1]??0;
  if(tag){view.setUint32(0,tag);view.setUint32(4,0);}else{view.setUint32(0,0x10000);view.setUint32(4,Number(BigInt.asUintN(32,mask)));}
  return out;
}

/** One stream as read_header leaves it (codecpar, CafContext and the index). */
export interface CafStreamInfo {
  /** ff_codec_caf_tags / lpcm mapping; null for a tag with no codec (AV_CODEC_ID_NONE). */
  readonly codec:string|null;
  /** mFormatID file bytes. */
  readonly codecTag:string;
  readonly formatFlags:number;
  /** codecpar->sample_rate after read_header (the stream time base 1/sampleRate): av_clipd(mSampleRate, 0, INT_MAX) converted
   * to int, or the AAC cookie's rate (its SBR extension rate when the AudioSpecificConfig signals one). */
  readonly sampleRate:number;
  /** codecpar->sample_rate after avformat_find_stream_info: the AAC decoder's rate for an SBR cookie (the core rate, doubled
   * when the extension rate is above it), else sampleRate. */
  readonly decodedSampleRate:number;
  readonly bytesPerPacket:number;
  readonly framesPerPacket:number;
  readonly channels:number;
  readonly bitsPerCodedSample:number;
  /** codecpar->frame_size: frames_per_packet unless it is 1. */
  readonly frameSize:number;
  /** codecpar->bit_rate after read_header. */
  readonly bitRate:bigint;
  readonly extradata:Uint8Array|null;
  readonly layout:CafLayout;
  /** pakt priming frames (codecpar->initial_padding) and remainder frames. */
  readonly initialPadding:number;
  readonly remainder:number;
  /** st->nb_frames (0 when unset). */
  readonly nbFrames:bigint;
  /** st->duration, or null for AV_NOPTS_VALUE (no pakt). */
  readonly duration:bigint|null;
  readonly numPackets:bigint;
  readonly numBytes:bigint;
  readonly dataStart:bigint;
  /** Data bytes (size - 4), or -1 for the streaming size. */
  readonly dataSize:bigint;
  /** Packet table index entries (pos relative to data start, timestamp). */
  readonly indexEntries:number;
}
/** One demuxed packet (read_packet): pts = dts = frame counter, AV_PKT_DATA_SKIP_SAMPLES from priming/remainder. */
export interface CafPacket {
  readonly data:Uint8Array;readonly pts:bigint;readonly duration:bigint;
  /** The 10-byte skip samples side data (le32 priming, le32 remainder, two zero bytes), or null. */
  readonly skipSamples:{readonly start:number;readonly end:number}|null;
  /** Packet number (caf->packet_cnt before the read). */
  readonly index:number;
}
/** How the packet iteration ended: EOF, or read_packet's AVERROR_INVALIDDATA. */
export type CafReadEnd={readonly kind:'eof'}|{readonly kind:'error';readonly message:string};
export interface CafDemux {
  readonly stream:CafStreamInfo;
  /** s->metadata after read_info_chunk, in av_dict order. */
  readonly metadata:readonly (readonly [string,string])[];
  /** Header end position (avformat data_offset: data start for known sizes). */
  readonly dataOffset:bigint;
  /** Packets from the start, or from read_seek(timestamp) when given (stream time base). */
  packets(seekTimestamp?:bigint):AsyncGenerator<CafPacket,CafReadEnd>;
}
export interface CafDemuxOptions {readonly maxReadBytes:number;readonly maxIndexEntries:number;readonly maxChunkBytes?:number;readonly signal?:AbortSignal}

/** read_probe: AVPROBE_SCORE_MAX for 'caff', version 1, then a 32-byte desc chunk; the buffer is zero-padded. */
export function cafProbeScore(head:Uint8Array):number{
  const bytes=new Uint8Array(20);bytes.set(head.subarray(0,20));
  const view=new DataView(bytes.buffer);
  return fourcc(bytes,0)==='caff'&&view.getUint16(4)===1&&fourcc(bytes,8)==='desc'&&view.getBigUint64(12)===32n?100:0;
}
async function readRange(input:ReadHandle,offset:bigint,length:number,maxReadBytes:number,signal?:AbortSignal):Promise<Uint8Array>{
  const bytes=new Uint8Array(length);let filled=0;
  while(filled<length){
    signal?.throwIfAborted();
    const requested=Math.min(length-filled,maxReadBytes),chunk=await input.readAt(offset+BigInt(filled),requested,signal);
    signal?.throwIfAborted();
    if(!chunk.length||chunk.length>requested)throw new CafError('invalid-data','Unexpected CAF read length');
    bytes.set(chunk,filled);filled+=chunk.length;
  }
  return bytes;
}
/** Bounded probe of an undeclared input. */
export async function detectCaf(input:ReadHandle,options:{readonly maxReadBytes:number;readonly signal?:AbortSignal}):Promise<boolean>{
  const length=Number(input.size<20n?input.size:20n);
  if(length<4)return false;
  return cafProbeScore(await readRange(input,0n,length,Math.max(1,Math.min(options.maxReadBytes,20)),options.signal))===100;
}
/** av_toupper-insensitive av_dict_get followed by av_dict_set(..., 0): the old entry is replaced by the last one, the new appended. */
function dictSet(entries:(readonly [string,string])[],key:string,value:string){
  const upper=(text:string)=>text.replace(/[a-z]/g,c=>c.toUpperCase());
  const at=entries.findIndex(([existing])=>upper(existing)===upper(key));
  if(at>=0){const last=entries.pop()!;if(at<entries.length)entries[at]=last;}
  entries.push([key,value]);
}
const INT64_MAX=(1n<<63n)-1n,INT_MAX=2147483647;
/** The esds reads of read_kuki_chunk for AAC (ff_mov_read_esds, ff_mp4_read_dec_config_descr): the DecSpecificInfo, or null
 * when the cookie carries none (or its object type leaves the codec other than AAC), which the demuxer rejects. */
function readAacCookie(body:Uint8Array):{readonly extradata:Uint8Array|null;readonly consumed:number}{
  let at=0;
  const r8=()=>{if(at>=body.length)invalid('invalid AAC magic cookie');return body[at++]!;};
  const skip=(count:number)=>{if(count>body.length-at)invalid('invalid AAC magic cookie');at+=count;};
  const descriptor=()=>{const tag=r8();let length=0;for(let count=4;count--;){const c=r8();length=(length<<7)|(c&0x7f);if(!(c&0x80))break;}return {tag,length};};
  skip(4);
  const es=descriptor();
  if(es.tag===3){skip(2);const flags=r8();if(flags&0x80)skip(2);if(flags&0x40)skip(r8());if(flags&0x20)skip(2);}
  else skip(2);
  const decoder=descriptor();
  if(decoder.tag!==4)return {extradata:null,consumed:at};
  const objectType=r8();skip(12);
  // ff_mp4_obj_type: 0x40/0x66/0x67/0x68 are AAC; other known ids change the codec away from AAC (rejected below).
  const aac=[0x40,0x66,0x67,0x68].includes(objectType),known=[0x20,0x21,0x23,0x24,0x60,0x61,0x62,0x63,0x64,0x65,0x6a,0x69,0x6b,0x6c,0x6d,0x6e,0xa3,0xa4,0xa5,0xa6,0xa9,0xaa,0xab,0xac,0xad,0xd1,0xdd,0xe1].includes(objectType);
  const specific=descriptor();
  if(specific.tag!==5||objectType===0x69||objectType===0x6b)return {extradata:null,consumed:at};
  if(!specific.length||specific.length>1<<30)invalid('invalid AAC magic cookie');
  if(specific.length>body.length-at)invalid('invalid AAC magic cookie');
  const extradata=body.slice(at,at+specific.length);at+=specific.length;
  if(known&&!aac)return {extradata:null,consumed:at};
  return {extradata,consumed:at};
}
/** avpriv_mpeg4audio_get_config2(..., sync_extension=1) fields ff_mp4_read_dec_config_descr stores in codecpar: channels and
 * the sample rate (cfg.ext_sample_rate when set, else cfg.sample_rate); with the rate the AAC decoder later reports. */
export function aacCookieParameters(extradata:Uint8Array):{readonly channels:number;readonly sampleRate:number;readonly decodedSampleRate:number;readonly sbr:boolean}{
  const first=extradata[0]??0,explicit=first>>3;
  if(explicit===5||explicit===29)unsupported('HE-AAC (explicit SBR/PS signalling) in CAF is not implemented');
  let config;
  try{config=mpeg4audioGetConfig(extradata,true).config;}
  catch(error){if(error instanceof Mpeg4AudioConfigError)return unsupported('AAC in CAF with an AudioSpecificConfig the decoder rejects is not implemented');throw error;}
  if(config.objectType===36)unsupported('MPEG-4 ALS in CAF is not implemented');
  if(config.chanConfig<1||config.chanConfig>2)unsupported(`AAC channel configuration ${config.chanConfig} in CAF is not implemented`);
  if(!config.sampleRate)unsupported('AAC in CAF with an invalid sampling frequency index is not implemented');
  const sbr=config.sbr===1;
  // aacdec.c output_configure: a mono SBR configuration turns on parametric stereo (the decoder reports two channels).
  if(sbr&&config.chanConfig===1)unsupported('Mono HE-AAC (SBR with implicit parametric stereo) in CAF is not implemented');
  // aac_decode_frame_int, reached by avformat_find_stream_info: sample_rate = m4ac.sample_rate << (sbr == 1 && ext > core).
  const decodedSampleRate=sbr&&config.extSampleRate>config.sampleRate?config.sampleRate*2:config.sampleRate;
  // sbr is cfg.sbr == 1: the sync extension's SBR flag with an extension rate other than the core rate (equal rates leave -1).
  return {channels:config.chanConfig,sampleRate:config.extSampleRate||config.sampleRate,decodedSampleRate:sbr?decodedSampleRate:config.extSampleRate||config.sampleRate,sbr};
}

/**
 * read_header of a seekable input: the 'caff' file header and 32-byte desc chunk, then chunks until EOF (data, chan,
 * kuki, pakt, info, free and skipped unknown chunks), stopping at a data chunk of unknown size (-1). Packet tables are
 * indexed for variable packets; the info chunk becomes metadata. Inputs whose native reads this port does not mirror
 * are refused as unsupported.
 */
export async function openCafDemux(input:ReadHandle,options:CafDemuxOptions):Promise<CafDemux>{
  const {maxReadBytes,maxIndexEntries,signal}=options,maxChunkBytes=options.maxChunkBytes??(1<<24);
  if(!Number.isSafeInteger(maxReadBytes)||maxReadBytes<1||!Number.isSafeInteger(maxIndexEntries)||maxIndexEntries<1||!Number.isSafeInteger(maxChunkBytes)||maxChunkBytes<64)throw new CafError('resource-limit','Invalid CAF read limits');
  const size=input.size,read=(offset:bigint,length:number)=>readRange(input,offset,length,maxReadBytes,signal);
  if(size<8n)invalid();
  const fileHeader=await read(0n,Number(size<20n?size:20n));
  if(fileHeader.length<20||fourcc(fileHeader,8)!=='desc'){if(fileHeader.length>=12&&fourcc(fileHeader,8)!=='desc')invalid('desc chunk not present');invalid();}
  if(new DataView(fileHeader.buffer).getBigInt64(12)!==32n)invalid();
  if(size<52n)invalid();
  // read_desc_chunk
  const desc=await read(20n,32),dv=new DataView(desc.buffer);
  const rate=dv.getFloat64(0),codecTag=fourcc(desc,8),formatFlags=dv.getUint32(12),bytesPerPacket=dv.getInt32(16),framesPerPacket=dv.getInt32(20),channels=dv.getInt32(24),bitsPerCodedSample=dv.getInt32(28);
  // av_clipd(x, 0, INT_MAX) then the double-to-int conversion (NaN passes the clip; arm64 fcvtzs gives 0).
  const clipped=Number.isNaN(rate)?0:rate<0?0:rate>INT_MAX?INT_MAX:rate,sampleRate=Math.trunc(clipped);
  if(bytesPerPacket<0||framesPerPacket<0||channels<0)invalid();
  let bitRate=framesPerPacket>0&&bytesPerPacket>0?BigInt.asUintN(64,BigInt(sampleRate)*BigInt(bytesPerPacket)*8n)/BigInt(framesPerPacket):0n;
  bitRate=BigInt.asIntN(64,bitRate);
  const codec=codecTag==='lpcm'?cafLpcmCodec(bitsPerCodedSample,formatFlags):cafCodecForTag(codecTag);
  let extradata:Uint8Array|null=null,layout:CafLayout={kind:'unspec'},initialPadding=0,remainder=0,nbFrames=0n,duration:bigint|null=null,numPackets=0n,numBytes=0n;
  let dataStart=0n,dataSize=0n,foundData=false,codecRate=sampleRate,decodedRate:number|null=null;
  const index:{pos:bigint;timestamp:bigint}[]=[],metadata:(readonly [string,string])[]=[];
  const body=async(pos:bigint,chunkSize:bigint,label:string)=>{
    const available=size-pos,length=chunkSize<available?chunkSize:available;
    if(length>BigInt(maxChunkBytes))throw new CafError('resource-limit',`CAF ${label} chunk exceeds the chunk budget`);
    return length>0n?await read(pos,Number(length)):new Uint8Array(0);
  };
  let position=52n,chunks=0,channelsNow=channels;
  for(;;){
    if(position>=size)break;
    if(foundData&&dataSize<0n)break;
    if(++chunks>65536)throw new CafError('resource-limit','CAF chunk count exceeds limit');
    // A chunk header cut by EOF sets eof_reached: the loop ends as at EOF.
    if(size-position<12n)break;
    const head=await read(position,12),tag=fourcc(head,0),chunkSize=new DataView(head.buffer).getBigInt64(4),pos=position+12n;
    let stop=false;
    switch(tag){
      case 'data':{
        if(size-pos<4n)unsupported('CAF data chunk without its edit count is not supported');
        dataStart=pos+4n;dataSize=chunkSize<0n?-1n:chunkSize-4n;
        if(dataSize>INT64_MAX-dataStart)invalid();
        if(dataSize<-1n)unsupported('CAF data chunk size below the edit count is not supported');
        if(dataSize>0n&&dataStart+dataSize>size)unsupported('CAF data chunk extends past the end of the input');
        if(dataSize===0n&&dataStart<size)unsupported('A CAF data chunk of size 4 followed by more bytes (read to EOF natively) is not supported');
        foundData=true;
        break;
      }
      case 'chan':{
        if(chunkSize<12n)invalid();
        const data=await body(pos,chunkSize<12n+20n*64n?chunkSize:12n+20n*64n,'chan');
        if(data.length<12)unsupported('CAF chan chunk truncated by the end of the input is not supported');
        const view=new DataView(data.buffer),layoutTag=view.getUint32(0),bitmap=view.getUint32(4),descriptions=view.getUint32(8);
        if(chunkSize<12n+BigInt(descriptions)*20n)break;
        if(layoutTag===0){
          if(!descriptions||descriptions<channelsNow)invalid(`got ${descriptions} channel descriptions when at least ${channelsNow} were needed`);
          if(descriptions>channelsNow)unsupported('CAF channel descriptions beyond the channel count (capped with a warning natively) are not supported');
          if(data.length<12+descriptions*20)unsupported('CAF channel descriptions past the chunk budget are not supported');
          const mask=canonicalMask(Array.from({length:descriptions},(_,i)=>movChannelId(view.getUint32(12+i*20))));
          layout=mask===null?{kind:'custom',reason:'CAF channel descriptions that do not form a native channel order are not supported'}:{kind:'native',mask};
        }else if(layoutTag===0x10000){
          if(!channelsNow||popcount(bitmap)===channelsNow){if(bitmap<0x40000){if(!bitmap)unsupported('An empty CAF channel bitmap is not supported');layout={kind:'native',mask:BigInt(bitmap)};channelsNow=popcount(bitmap);}}
        }else if(layoutTag&0xffff){
          const count=layoutTag&0xffff;
          if(!channelsNow)channelsNow=count;
          if(count===channelsNow){
            const map=MOV_LAYOUTS.get(layoutTag);
            if(map){const mask=canonicalMask(map.map(id=>id===NONE?UNKNOWN:id));layout=mask===null?{kind:'custom',reason:`CAF channel layout tag ${layoutTag>>>16} (a non-native channel order) is not supported`}:{kind:'native',mask};}
          }
        }
        break;
      }
      case 'kuki':{
        if(chunkSize<0n||chunkSize>BigInt(INT_MAX-64))invalid();
        const data=await body(pos,chunkSize,'kuki');
        if(BigInt(data.length)<chunkSize)unsupported('CAF magic cookie truncated by the end of the input is not supported');
        if(codec==='aac'){
          const cookie=readAacCookie(data);
          if(!cookie.extradata)invalid('invalid AAC magic cookie');
          extradata=cookie.extradata;
          const parameters=aacCookieParameters(extradata!);
          // ff_mp4_read_dec_config_descr: a different channel count resets the layout to unspecified.
          if(parameters.channels!==channelsNow){layout={kind:'unspec'};channelsNow=parameters.channels;}
          codecRate=parameters.sampleRate;decodedRate=parameters.decodedSampleRate;
        }else if(codec==='alac'){
          if(data.length<24)invalid('invalid ALAC magic cookie');
          if(fourcc(data,4)==='frma'&&fourcc(data,8)==='alac'){
            if(data.length<48)invalid('invalid ALAC magic cookie');
            extradata=data.slice(12,48);
          }else{
            extradata=new Uint8Array(36);const view=new DataView(extradata.buffer);view.setUint32(0,36);extradata.set([0x61,0x6c,0x61,0x63],4);extradata.set(data.subarray(0,24),12);
          }
        }else if(codec==='flac'||codec==='opus')unsupported(`${codec} in CAF is not implemented`);
        else extradata=data.length?data.slice():null;
        break;
      }
      case 'pakt':{
        const data=await body(pos,chunkSize<0n?0n:chunkSize,'pakt');
        if(chunkSize<24n||data.length<24)invalid('error reading packet table');
        const view=new DataView(data.buffer),packets=view.getBigInt64(0);
        if(packets<0n||packets>BigInt(Math.floor(2147483647/24)))invalid();
        const priming=view.getUint32(16);remainder=view.getUint32(20);initialPadding=priming;
        nbFrames=BigInt.asIntN(64,view.getBigInt64(8)+BigInt(priming)+BigInt(remainder));
        let count=packets,bytes=0n,at=24;
        index.length=0;
        if(bytesPerPacket>0&&framesPerPacket>0){
          if(!count){if(dataSize<0n)invalid();count=dataSize/BigInt(bytesPerPacket);}
          duration=BigInt(framesPerPacket)*count-BigInt(priming);
          bytes=BigInt(bytesPerPacket)*count;
        }else{
          let total=-BigInt(priming);
          if(count>BigInt(maxIndexEntries))throw new CafError('resource-limit','CAF packet table exceeds the index budget');
          // ff_mp4_read_descr_len: at most four 7-bit groups, read from the chunk (reading past it fails the size check).
          const varlen=()=>{let length=0;for(let n=4;n--;){if(at>=data.length)invalid('error reading packet table');const c=data[at++]!;length=(length<<7)|(c&0x7f);if(!(c&0x80))break;}return length;};
          for(let i=0n;i<count;i++){
            if(index.length&&index.at(-1)!.timestamp>=total)unsupported('CAF packet tables with zero-frame packets are not supported');
            index.push({pos:bytes,timestamp:total});
            bytes+=BigInt(bytesPerPacket?bytesPerPacket:varlen());
            total+=BigInt(framesPerPacket?framesPerPacket:varlen());
          }
          duration=total;
        }
        duration-=BigInt(remainder);
        if(duration<0n)invalid();
        if(BigInt(at)>chunkSize)invalid('error reading packet table');
        numPackets=count;numBytes=bytes;
        break;
      }
      case 'info':{
        if(chunkSize<4n)unsupported('CAF info chunks shorter than their entry count are not supported');
        const data=await body(pos,chunkSize,'info');
        if(data.length<4)unsupported('CAF info chunk truncated by the end of the input is not supported');
        const entries=new DataView(data.buffer).getUint32(0),atEof=pos+chunkSize>=size;
        if(3*entries>Number(chunkSize))break;
        let at=4;
        const string=(limit:number)=>{const start=at;while(at<data.length&&data[at]!==0)at++;if(at>=data.length)unsupported('CAF info strings past the chunk are not supported');const raw=data.subarray(start,Math.min(at,start+limit-1));at++;return raw;};
        const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
        for(let i=0;i<entries;i++){
          if(at>=data.length){if(atEof)break;unsupported('CAF info entries past the chunk are not supported');}
          const key=string(32),value=string(1024);
          if(!key.length)continue;
          let text:[string,string];
          try{text=[decoder.decode(key),decoder.decode(value)];}catch{return unsupported('CAF info strings that are not valid UTF-8 are not supported');}
          dictSet(metadata,text[0],text[1]);
        }
        break;
      }
      default:
        // Unknown chunks are skipped (with a warning natively), like free.
        if(chunkSize<0n){if(foundData){stop=true;break;}invalid();}
        break;
    }
    if(stop)break;
    position=chunkSize>0n?pos+chunkSize:tag==='data'?dataStart:pos;
  }
  const codecChannels=channelsNow;
  if(!foundData)invalid();
  // found_data
  if(bytesPerPacket>0&&framesPerPacket>0){
    if(dataSize>0n&&dataSize/BigInt(bytesPerPacket)<INT64_MAX/BigInt(framesPerPacket))nbFrames=dataSize/BigInt(bytesPerPacket)*BigInt(framesPerPacket);
  }else if(index.length&&duration!==null&&duration>0n){
    const perFrame=dataSize/duration;
    if(codecRate&&perFrame>INT64_MAX/BigInt(codecRate)/8n)invalid(`Overflow during bit rate calculation ${codecRate} * 8 * ${perFrame}`);
    bitRate=BigInt(codecRate)*8n*perFrame;
  }else invalid('Missing packet table. It is required when block size or frame size are variable.');
  if(!codecRate)unsupported('CAF input without a positive sample rate is not supported');
  if(!codecChannels)unsupported('CAF input without channels is not supported');
  if(layout.kind==='native'&&popcount(Number(layout.mask&0xffffffffn))+popcount(Number(layout.mask>>32n))!==codecChannels)layout={kind:'unspec'};
  const stream:CafStreamInfo=Object.freeze({codec,codecTag,formatFlags,sampleRate:codecRate,decodedSampleRate:decodedRate??codecRate,bytesPerPacket,framesPerPacket,channels:codecChannels,bitsPerCodedSample,frameSize:framesPerPacket!==1?framesPerPacket:0,bitRate,extradata,layout,initialPadding,remainder,nbFrames,duration,numPackets,numBytes,dataStart,dataSize,indexEntries:index.length});
  const frozenIndex=Object.freeze(index.map(entry=>Object.freeze({...entry})));
  const frozenMetadata=Object.freeze(metadata.map(entry=>Object.freeze([entry[0],entry[1]] as const)));
  return Object.freeze({stream,metadata:frozenMetadata,dataOffset:dataStart,
    async *packets(seekTimestamp?:bigint):AsyncGenerator<CafPacket,CafReadEnd>{
      let packetCount=0n,frameCount=-BigInt(initialPadding),tell=dataStart;
      if(seekTimestamp!==undefined){
        // read_seek
        const timestamp=seekTimestamp<0n?0n:seekTimestamp;
        if(framesPerPacket>0&&bytesPerPacket>0){
          let pos=BigInt(bytesPerPacket)*(timestamp/BigInt(framesPerPacket));
          if(dataSize>0n&&pos>dataSize)pos=dataSize;
          packetCount=pos/BigInt(bytesPerPacket);frameCount=BigInt(framesPerPacket)*packetCount-BigInt(initialPadding);tell=dataStart+pos;
        }else if(frozenIndex.length){
          // av_index_search_timestamp with AVSEEK_FLAG_BACKWARD (avformat_seek_file with min_ts INT64_MIN): the last entry at or before the timestamp.
          let found=-1;for(let i=0;i<frozenIndex.length;i++)if(frozenIndex[i]!.timestamp<=timestamp)found=i;
          if(found<0)unsupported('CAF seek before the first packet is not supported');
          packetCount=BigInt(found);frameCount=frozenIndex[found]!.timestamp;tell=dataStart+frozenIndex[found]!.pos;
        }else unsupported('CAF input without a seek index');
      }
      for(;;){
        signal?.throwIfAborted();
        if(tell>=size)return {kind:'eof'};
        let left=4096n;
        if(dataSize>0n){left=dataStart+dataSize-tell;if(left===0n)return {kind:'eof'};if(left<0n)return {kind:'error',message:'Invalid data found when processing input'};}
        let pktFrames=BigInt(framesPerPacket),pktSize=BigInt(bytesPerPacket),end=0;
        if(pktSize>0n&&pktFrames===1n){pktSize=4096n/pktSize*pktSize;if(pktSize>left)pktSize=left;pktFrames=pktSize/BigInt(bytesPerPacket);}
        else if(frozenIndex.length){
          const n=Number(packetCount);
          if(n<frozenIndex.length-1){pktSize=frozenIndex[n+1]!.pos-frozenIndex[n]!.pos;pktFrames=frozenIndex[n+1]!.timestamp-frozenIndex[n]!.timestamp;}
          else if(n===frozenIndex.length-1){pktSize=numBytes-frozenIndex[n]!.pos;pktFrames=duration!-frozenIndex[n]!.timestamp;end=remainder;}
          else return {kind:'error',message:'Invalid data found when processing input'};
        }else if(packetCount+1n===numPackets){pktFrames-=BigInt(remainder);end=remainder;}
        if(pktSize===0n||pktFrames===0n||pktSize>left)return {kind:'error',message:'Invalid data found when processing input'};
        const available=size-tell,length=pktSize<available?pktSize:available;
        if(length<pktSize)unsupported('A CAF packet cut by the end of the input (a short final packet) is not supported');
        if(length>BigInt(maxChunkBytes))throw new CafError('resource-limit','CAF packet exceeds the packet budget');
        const data=await read(tell,Number(length)),start=packetCount===0n?initialPadding:0;
        yield Object.freeze({data,pts:frameCount,duration:pktFrames,skipSamples:start>0||end>0?Object.freeze({start,end}):null,index:Number(packetCount)});
        tell+=length;packetCount++;frameCount+=pktFrames;
      }
    }});
}

/** The packets of a whole demux (throws the read_packet error as invalid data). */
export async function* cafPacketsOrThrow(demux:CafDemux,seekTimestamp?:bigint):AsyncGenerator<CafPacket>{
  const iterator=demux.packets(seekTimestamp);
  for(;;){const step=await iterator.next();if(step.done){if(step.value.kind==='error')throw new CafError('invalid-data',step.value.message);return;}yield step.value;}
}

/**
 * The packets of a whole demux as ffmpeg's demuxer thread consumes them: a read_packet error ends the stream (fftools logs
 * "Error during demuxing" and the packets before it are still muxed or decoded; ffmpeg exits 0 without -xerror). The
 * error message is passed to `onError` once the last good packet has been consumed.
 */
export async function* cafPacketsUntilError(demux:CafDemux,onError:(message:string)=>void):AsyncGenerator<CafPacket>{
  const iterator=demux.packets();
  for(;;){const step=await iterator.next();if(step.done){if(step.value.kind==='error')onError(step.value.message);return;}yield step.value;}
}

/** The stream the muxer writes (codecpar and the muxer context): layoutMask null for a layout that is not AV_CHANNEL_ORDER_NATIVE. */
export interface CafMuxStream {
  readonly codec:string;readonly channels:number;readonly sampleRate:number;
  readonly blockAlign:number;readonly frameSize:number;readonly layoutMask:bigint|null;
  readonly extradata?:Uint8Array|null;readonly initialPadding?:number;
  /** s->metadata as the muxer iterates it (the encoder key already placed by the caller). */
  readonly metadata:readonly (readonly [string,string])[];
}
/** caf_write_init and caf_write_header refusals for a seekable output (AVERROR_PATCHWELCOME/INVALIDDATA). */
export function cafMuxRefusal(codec:string):string|null{
  if(codec==='aac'||codec==='opus')return 'muxing codec currently unsupported';
  if(!cafCodecTag(codec))return 'unsupported codec';
  return null;
}
/** caf_write_header bytes up to and including the data chunk header, with the size the trailer patches (dataBytes + 4), or -1 when unknown. */
export function cafHeader(stream:CafMuxStream,dataBytes:bigint|null):Uint8Array{
  const refusal=cafMuxRefusal(stream.codec);if(refusal)throw new CafError('unsupported',refusal);
  const {codec,channels,sampleRate,blockAlign}=stream,tag=cafCodecTag(codec)!;
  let frameSize=stream.frameSize;
  if(codec!=='mp3'||frameSize!==576)frameSize=cafSamplesPerPacket(codec,channels,blockAlign,stream.frameSize,sampleRate);
  const text=new TextEncoder(),parts:Uint8Array[]=[];
  const block=(size:number,fill:(view:DataView,bytes:Uint8Array)=>void)=>{const bytes=new Uint8Array(size);fill(new DataView(bytes.buffer),bytes);parts.push(bytes);};
  block(8+12+32,(view,bytes)=>{
    bytes.set(text.encode('caff'));view.setUint16(4,1);view.setUint16(6,0);bytes.set(text.encode('desc'),8);view.setBigUint64(12,32n);
    view.setFloat64(20,codec==='opus'?48000:sampleRate);for(let i=0;i<4;i++)bytes[28+i]=tag.charCodeAt(i);view.setUint32(32,cafCodecFlags(codec));
    view.setUint32(36,blockAlign>>>0);view.setUint32(40,frameSize>>>0);view.setUint32(44,channels>>>0);view.setUint32(48,cafBitsPerSample(codec));
  });
  if(stream.layoutMask!==null)block(24,(view,bytes)=>{bytes.set(text.encode('chan'));view.setBigUint64(4,12n);bytes.set(cafChanPayload(stream.layoutMask!),12);});
  const extradata=stream.extradata??new Uint8Array(0);
  if(codec==='alac')block(12+12+extradata.length,(view,bytes)=>{bytes.set(text.encode('kuki'));view.setBigUint64(4,BigInt(12+extradata.length));bytes.set([0,0,0,12,0x66,0x72,0x6d,0x61,0x61,0x6c,0x61,0x63],12);bytes.set(extradata,24);});
  else if(codec==='qdm2'||codec==='qdmc')block(12+extradata.length,(view,bytes)=>{bytes.set(text.encode('kuki'));view.setBigUint64(4,BigInt(extradata.length));bytes.set(extradata,12);});
  else if(codec==='amr_nb')throw new CafError('unsupported','CAF output of amr_nb is not implemented');
  if(stream.metadata.length){
    const entries=stream.metadata.map(([key,value])=>[text.encode(key),text.encode(value)] as const);
    const chunk=entries.reduce((sum,[key,value])=>sum+key.length+value.length+2,0);
    block(12+4+chunk,(view,bytes)=>{bytes.set(text.encode('info'));view.setBigUint64(4,BigInt(chunk+4));view.setUint32(12,entries.length);let at=16;for(const [key,value] of entries){bytes.set(key,at);at+=key.length+1;bytes.set(value,at);at+=value.length+1;}});
  }
  block(16,(view,bytes)=>{bytes.set(text.encode('data'));view.setBigInt64(4,dataBytes===null?-1n:dataBytes+4n);view.setUint32(12,0);});
  const total=parts.reduce((sum,part)=>sum+part.length,0),out=new Uint8Array(total);let at=0;for(const part of parts){out.set(part,at);at+=part.length;}
  return out;
}
/** put_variable_length_num. */
function variableLength(value:number,out:number[]){for(let j=4;j>0;j--){const top=Math.floor(value/2**(j*7));if(top)out.push((top|128)&255);}out.push(value&127);}
/** caf_write_trailer's pakt chunk for a seekable output, from every written packet (size, duration); null when none is written. */
export function cafPacketTable(stream:CafMuxStream,packets:readonly {readonly size:number;readonly duration:bigint}[]):Uint8Array|null{
  let frameSize=stream.frameSize;
  if(stream.codec!=='mp3'||frameSize!==576)frameSize=cafSamplesPerPacket(stream.codec,stream.channels,stream.blockAlign,stream.frameSize,stream.sampleRate);
  const variable=!stream.blockAlign||!frameSize,buffer:number[]=[];let total=0n;
  for(const packet of packets){
    if(variable){if(!stream.blockAlign)variableLength(packet.size>>>0,buffer);if(!frameSize)variableLength(Number(BigInt.asUintN(32,packet.duration)),buffer);}
    total+=packet.duration;
  }
  const count=BigInt(packets.length),initialPadding=stream.initialPadding??0;
  let valid=frameSize?count*BigInt(frameSize):total;
  const remainder=valid>total?Number(BigInt.asUintN(32,valid-total)):0;
  if(!variable&&!initialPadding&&!remainder)return null;
  valid-=BigInt(initialPadding);valid-=BigInt(remainder);
  const out=new Uint8Array(12+24+buffer.length),view=new DataView(out.buffer);
  out.set([0x70,0x61,0x6b,0x74]);view.setBigUint64(4,24n+BigInt(buffer.length));view.setBigInt64(12,variable?count:0n);view.setBigInt64(20,BigInt.asIntN(64,valid));view.setUint32(28,initialPadding>>>0);view.setUint32(32,remainder>>>0);out.set(buffer,36);
  return out;
}
/** Writes a known-size CAF: header (data size patched as the seekable trailer leaves it), the packets, then the pakt chunk. */
export async function muxCaf(output:WriteHandle,stream:CafMuxStream,packets:AsyncIterable<{readonly data:Uint8Array;readonly duration:bigint|null}>,options:{readonly dataBytes:bigint;readonly maxWriteBytes:number;readonly maxTableEntries:number;readonly signal?:AbortSignal}):Promise<void>{
  let aborted=false;
  try{
    const {maxWriteBytes,signal}=options;
    if(!Number.isSafeInteger(maxWriteBytes)||maxWriteBytes<1)throw new CafError('resource-limit','Invalid CAF write budget');
    const write=async(bytes:Uint8Array)=>{for(let at=0;at<bytes.length;at+=maxWriteBytes){signal?.throwIfAborted();await output.write(bytes.subarray(at,at+maxWriteBytes));}};
    await write(cafHeader(stream,options.dataBytes));
    const table:{size:number;duration:bigint}[]=[];let written=0n;
    for await(const packet of packets){
      if(table.length>=options.maxTableEntries)throw new CafError('resource-limit','CAF packet table exceeds the budget');
      table.push({size:packet.data.length,duration:packet.duration??0n});written+=BigInt(packet.data.length);
      await write(packet.data);
    }
    if(written!==options.dataBytes)throw new CafError('invalid-data','CAF packet bytes changed between passes');
    const pakt=cafPacketTable(stream,table);
    if(pakt)await write(pakt);
    signal?.throwIfAborted();await output.commit();
  }catch(error){
    if(!aborted){aborted=true;try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'CAF output and abort failed');}}
    throw error;
  }
}

// ---- The PCM backend (registry) descriptor ----
export type CafPcmCodec=Extract<PcmCodec,'pcm_s8'|'pcm_s16le'|'pcm_s16be'|'pcm_s24le'|'pcm_s24be'|'pcm_s32le'|'pcm_s32be'|'pcm_f32le'|'pcm_f32be'|'pcm_f64le'|'pcm_f64be'|'pcm_alaw'|'pcm_mulaw'>;
const PCM_CODECS:readonly CafPcmCodec[]=['pcm_s8','pcm_s16le','pcm_s16be','pcm_s24le','pcm_s24be','pcm_s32le','pcm_s32be','pcm_f32le','pcm_f32be','pcm_f64le','pcm_f64be','pcm_alaw','pcm_mulaw'];
export function supportsCafPcmCodec(codec:string):codec is CafPcmCodec{return (PCM_CODECS as readonly string[]).includes(codec);}
export interface CafPcmInfo extends RawPcmInfo {readonly container:'caf';readonly metadata?:boolean;readonly cafStream:CafStreamInfo}
const registryError=(error:unknown):never=>{
  if(error instanceof CafError)throw error.code==='invalid-data'?containerRefusal(error.message,183):error.code==='resource-limit'?error:containerRefusal(error.message);
  throw error;
};
/** The PCM streams of a CAF input for the PCM backend: constant 1-frame packets of whole sample frames. */
export async function openCafPcm(input:ReadHandle,options:{readonly maxReadBytes:number;readonly signal?:AbortSignal}):Promise<{readonly info:CafPcmInfo;packets(startSample?:bigint,maxPacketBytes?:number):AsyncIterable<MediaPacket>}>{
  let demux:CafDemux;
  try{demux=await openCafDemux(input,{maxReadBytes:options.maxReadBytes,maxIndexEntries:1,...(options.signal?{signal:options.signal}:{})});}catch(error){return registryError(error);}
  const stream=demux.stream;
  if(!stream.codec||!supportsCafPcmCodec(stream.codec))throw containerRefusal(`CAF ${stream.codec??`tag '${stream.codecTag}'`} streams are not PCM (decoded or copied by the CAF route only)`);
  if(stream.layout.kind==='custom')throw containerRefusal(stream.layout.reason);
  const width=cafBitsPerSample(stream.codec)/8,blockAlign=width*stream.channels;
  if(stream.framesPerPacket!==1||stream.bytesPerPacket!==blockAlign)throw containerRefusal('CAF PCM with packets other than one whole sample frame is not supported');
  if(blockAlign>4096)throw containerRefusal('CAF PCM sample frames above 4096 bytes (AVERROR_INVALIDDATA natively) are not supported');
  if(stream.initialPadding||stream.remainder)throw containerRefusal('CAF PCM with priming or remainder frames is not supported');
  // With an unknown size the data runs to EOF.
  const end=stream.dataSize>=0n&&!(stream.dataSize===0n&&stream.dataStart>=input.size)?stream.dataStart+stream.dataSize:input.size,bytes=end-stream.dataStart;
  if(bytes%BigInt(blockAlign))throw containerRefusal('CAF PCM data with a partial final sample frame is not supported');
  const mask=stream.layout.kind==='native'?Number(stream.layout.mask):null;
  if(mask!==null&&mask>0xffffffff)throw containerRefusal('CAF channel layouts beyond 32 mask bits are not supported');
  const start=stream.dataStart,raw=await openRawPcm({size:bytes,readAt:(position,length,abort)=>input.readAt(start+position,length,abort)},{codec:stream.codec,channels:stream.channels,sampleRate:stream.sampleRate,channelMask:mask,maxReadBytes:options.maxReadBytes,...(options.signal?{signal:options.signal}:{})});
  // mux.c replaces an input 'encoder' tag, so only other keys are metadata a muxer would write.
  const tags=demux.metadata.some(([key])=>key.toLowerCase()!=='encoder');
  const info:CafPcmInfo=Object.freeze({...raw.info,dataOffset:start,container:'caf' as const,cafStream:stream,...(tags?{metadata:true}:{})});
  return Object.freeze({info,packets:raw.packets});
}
/** caf_write_header for a PCM stream of the PCM backend: no cookie, no pakt (block_align and frame_size 1 are constant). */
export function cafPcmHeader(format:{readonly codec:string;readonly channels:number;readonly sampleRate:number;readonly layoutMask:bigint|null},samples:bigint,bitexact:boolean):Uint8Array{
  if(!supportsCafPcmCodec(format.codec))throw containerRefusal(`CAF muxer does not support ${format.codec}`,183);
  const {channels,sampleRate}=format;
  if(!Number.isInteger(channels)||channels<1||channels>65535||!Number.isInteger(sampleRate)||sampleRate<1||samples<0n)throw containerRefusal('Invalid CAF output parameters');
  const blockAlign=cafBitsPerSample(format.codec)/8*channels;
  return cafHeader({codec:format.codec,channels,sampleRate,blockAlign,frameSize:1,layoutMask:format.layoutMask,metadata:bitexact?[]:[['encoder',muxerSoftware('ffmpeg-9.0.2')]]},samples*BigInt(blockAlign));
}
const layoutOf=(mask:number|bigint|null)=>mask===null||mask===0||mask===0n?null:BigInt(mask);
/** Apple CAF under the native caf name for PCM streams. Other codecs are handled by the CAF route (avformat caf-input.ts). */
export const caf=defineContainer({
  name:'caf',
  demux:{probe:{precedence:35,head:bytes=>String.fromCharCode(...bytes)==='caff',confirm:(input,maxReadBytes,signal)=>detectCaf(input,{maxReadBytes,...(signal?{signal}:{})})},headerBytes:128,
    open:(source,{maxReadBytes,signal})=>openCafPcm(source,{maxReadBytes,signal}),
    // read_packet: 4096 bytes rounded down to whole frames.
    packetSpan:info=>BigInt(Math.floor(4096/info.blockAlign)),seekBeyondEnd:true},
  mux:{label:'CAF',extensions:['.caf'],defaultCodec:'pcm_s16be',supports:supportsCafPcmCodec,
    // caf_write_init: no caf tag for the codec is "unsupported codec" (AVERROR_INVALIDDATA).
    refuse:codec=>cafCodecTag(codec)?containerRefusal(`CAF output of ${codec} is not implemented`):containerRefusal(`CAF muxer does not support ${codec}`,183),scratchBytes:256,
    validate:({codec,channels,sampleRate,layoutMask,samples,bitexact})=>{cafPcmHeader({codec,channels,sampleRate,layoutMask:layoutOf(layoutMask)},samples,bitexact);},
    write:async(output,{codec,channels,sampleRate,layoutMask,samples,bitexact},packets,{maxWriteBytes,signal})=>{
      let abortAttempted=false;
      try{
        const header=cafPcmHeader({codec,channels,sampleRate,layoutMask:layoutOf(layoutMask)},samples,bitexact);
        if(!Number.isSafeInteger(maxWriteBytes)||maxWriteBytes<1)throw new CafError('resource-limit','Invalid CAF write budget');
        for(let at=0;at<header.length;at+=maxWriteBytes){signal.throwIfAborted();await output.write(header.subarray(at,at+maxWriteBytes));}
        await muxRawPcm({write:chunk=>output.write(chunk),commit:()=>output.commit(),async abort(reason){abortAttempted=true;await output.abort(reason);}},{codec:codec as CafPcmCodec,channels,sampleRate},packets,{sampleCount:samples,maxWriteBytes,signal});
      }catch(error){if(!abortAttempted)try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'CAF output and abort failed');}throw error;}
    }}
});
