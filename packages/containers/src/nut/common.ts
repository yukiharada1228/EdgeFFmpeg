// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of libavformat/nut.h and nut.c (pinned FFmpeg 946fcce0): startcodes, frame-code flags, the PCM codec tags,
// ff_lsb2full, the variable-length integer coding of nutenc.c/aviobuf.c and the ff_crc04C11DB7_update checksum. See ../../NOTICE-NUT.
import type {PcmCodec} from '@edge-ffmpeg/avutil';
export class NutError extends Error {constructor(readonly code:'invalid-data'|'unsupported'|'resource-limit',message:string){super(message);}}
const startcode=(low:bigint,tag:string)=>low+((BigInt(tag.charCodeAt(0)<<8)+BigInt(tag.charCodeAt(1)))<<48n);
export const MAIN_STARTCODE=startcode(0x7A561F5F04ADn,'NM'),STREAM_STARTCODE=startcode(0x11405BF2F9DBn,'NS'),SYNCPOINT_STARTCODE=startcode(0xE4ADEECA4569n,'NK'),
  INDEX_STARTCODE=startcode(0xDD672F23E64En,'NX'),INFO_STARTCODE=startcode(0xAB68B596BA78n,'NI');
/** ID_STRING as nut_write_header writes it: strlen() stops at the embedded NUL, then one zero byte follows. */
export const ID_STRING=Uint8Array.from([...'nut/multimedia container'].map(char=>char.charCodeAt(0)).concat(0));
export const MAX_DISTANCE=1024*32-1,NUT_MAX_VERSION=4,NUT_STABLE_VERSION=3,NUT_MIN_VERSION=2;
export const FLAG_KEY=1,FLAG_EOR=2,FLAG_CODED_PTS=8,FLAG_STREAM_ID=16,FLAG_SIZE_MSB=32,FLAG_CHECKSUM=64,FLAG_RESERVED=128,FLAG_SM_DATA=256,FLAG_HEADER_IDX=1024,FLAG_MATCH_TIME=2048,FLAG_CODED=4096,FLAG_INVALID=8192;
/** NUTContext.flags bits of the syncpoints option. */
export const NUT_BROADCAST=1,NUT_PIPE=2;
export interface FrameCode {flags:number;streamId:number;sizeMul:number;sizeLsb:number;ptsDelta:number;reservedCount:number;headerIdx:number}
export const blankFrameCode=():FrameCode=>({flags:0,streamId:0,sizeMul:0,sizeLsb:0,ptsDelta:0,reservedCount:0,headerIdx:0});
/** build_elision_headers: six fixed headers at indexes 1..6 (header 0 is empty). */
export const ELISION_HEADERS:readonly Uint8Array[]=Object.freeze([new Uint8Array(0),Uint8Array.of(0,0,1),Uint8Array.of(0,0,1,0xb6),Uint8Array.of(0xff,0xfa),Uint8Array.of(0xff,0xfb),Uint8Array.of(0xff,0xfc),Uint8Array.of(0xff,0xfd)]);
const tag=(a:number,b:number,c:number,d:number)=>(a|b<<8|c<<16|d<<24)>>>0,P=0x50,S=0x53,U=0x55,F=0x46,D=0x44;
/** The tag each PCM codec gets from the muxer's ff_nut_codec_tags lookup: ff_nut_audio_tags, except A-law and mu-law, which
 * ff_codec_wav_tags (searched before ff_nut_audio_extra_tags) maps to WAVE_FORMAT_ALAW/MULAW. */
export const NUT_PCM_TAGS:Readonly<Record<PcmCodec,number>>=Object.freeze({
  pcm_f32be:tag(32,D,F,P),pcm_f32le:tag(P,F,D,32),pcm_f64be:tag(64,D,F,P),pcm_f64le:tag(P,F,D,64),
  pcm_s16be:tag(16,D,S,P),pcm_s16le:tag(P,S,D,16),pcm_s24be:tag(24,D,S,P),pcm_s24le:tag(P,S,D,24),pcm_s32be:tag(32,D,S,P),pcm_s32le:tag(P,S,D,32),pcm_s8:tag(P,S,D,8),
  pcm_u16be:tag(16,D,U,P),pcm_u16le:tag(P,U,D,16),pcm_u24be:tag(24,D,U,P),pcm_u24le:tag(P,U,D,24),pcm_u32be:tag(32,D,U,P),pcm_u32le:tag(P,U,D,32),pcm_u8:tag(P,U,D,8),
  pcm_alaw:6,pcm_mulaw:7});
/** Demuxer lookup (ff_nut_audio_tags, ff_codec_wav_tags, ff_nut_audio_extra_tags) restricted to the implemented PCM codecs:
 * the audio tags above plus the nut_audio_extra ALAW/ULAW fourccs. Any other tag is a codec this module does not implement. */
export function nutAudioCodec(codecTag:number):PcmCodec|undefined{
  if(codecTag===tag(0x41,0x4c,0x41,0x57))return 'pcm_alaw';
  if(codecTag===tag(0x55,0x4c,0x41,0x57))return 'pcm_mulaw';
  return (Object.keys(NUT_PCM_TAGS) as PcmCodec[]).find(codec=>NUT_PCM_TAGS[codec]===codecTag);
}
/** get_v_length. */
export function varLength(value:bigint):number{let length=1;for(let rest=value>>7n;rest>0n;rest>>=7n)length++;return length;}
/** put_v on a uint64: seven bits per byte, most significant group first. */
export function putV(out:number[],value:bigint|number):void{
  let v=BigInt(value);if(v<0n)v=BigInt.asUintN(64,v);
  for(let i=varLength(v);--i>0;)out.push(128|Number((v>>BigInt(7*i))&0x7fn));
  out.push(Number(v&127n));
}
/** put_s: 2|v| - (v > 0). */
export function putS(out:number[],value:bigint|number):void{const v=BigInt(value);putV(out,2n*(v<0n?-v:v)-(v>0n?1n:0n));}
export function putStr(out:number[],text:string):void{const bytes=new TextEncoder().encode(text);putV(out,bytes.length);for(const byte of bytes)out.push(byte);}
export function putBe64(out:number[],value:bigint):void{for(let shift=56n;shift>=0n;shift-=8n)out.push(Number((value>>shift)&0xffn));}
const crcTable=(()=>{const table=new Uint32Array(256);for(let n=0;n<256;n++){let c=n<<24;for(let k=0;k<8;k++)c=c&0x80000000?(c<<1)^0x04c11db7:c<<1;table[n]=c>>>0;}return table;})();
/** av_crc(AV_CRC_32_IEEE) as ff_crc04C11DB7_update: MSB-first 0x04C11DB7 with the caller's seed and no inversion. Native stores
 * the byte-swapped register and writes it with avio_wl32, so the value returned here is written big-endian. */
export function nutCrc(crc:number,data:ArrayLike<number>,start=0,end=data.length):number{
  let c=crc>>>0;for(let i=start;i<end;i++)c=((c<<8)^crcTable[((c>>>24)^data[i]!)&255]!)>>>0;return c;
}
export function putBe32(out:number[],value:number):void{out.push(value>>>24&255,value>>>16&255,value>>>8&255,value&255);}
/** ff_lsb2full on int64 arithmetic. */
export function lsb2full(lastPts:bigint,msbPtsShift:number,lsb:bigint):bigint{
  const mask=(1n<<BigInt(msbPtsShift))-1n,delta=lastPts-mask/2n;return BigInt.asIntN(64,((lsb-delta)&mask)+delta);
}
