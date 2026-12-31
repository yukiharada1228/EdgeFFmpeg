// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of libavformat/avienc.c (avi_write_header, write_odml_master, avi_write_idx1,
// avi_write_counters, write_skip_frames, avi_write_packet_internal) and riffenc.c (ff_start_tag,
// ff_end_tag, ff_put_bmp_header, ff_parse_specific_params, ff_riff_write_info) plus
// rawutils.c ff_reshuffle_raw_rgb (pinned FFmpeg 946fcce0). See ../../NOTICE-AVI.
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
export class AviError extends Error {constructor(readonly code:'invalid-data'|'unsupported'|'resource-limit',message:string){super(message);}}
/** AVI_MAX_RIFF_SIZE: a packet that starts beyond it opens an OpenDML AVIX segment, which is not ported. */
export const aviMaxRiffSize=0x40000000n;
/** AVI_MASTER_INDEX_SIZE_DEFAULT entries reserved per stream (avi_init without reserve_index_space). */
export const aviMasterIndexEntries=256;
const AVIF_HASINDEX=0x10,AVIF_ISINTERLEAVED=0x100,AVIF_TRUSTCKTYPE=0x800;
/** AVIIF_INDEX: the idx1 flag of packets carrying AV_PKT_FLAG_KEY. */
export const aviKeyFlag=0x10;
export const fourcc=(text:string):number=>(text.charCodeAt(0)|text.charCodeAt(1)<<8|text.charCodeAt(2)<<16|text.charCodeAt(3)<<24)>>>0;
export const fourccText=(tag:number):string=>String.fromCharCode(tag&255,tag>>>8&255,tag>>>16&255,tag>>>24&255);
/**
 * Pixel formats whose rawvideo AVI stream native demuxes back to the same format: the raw_pix_fmt_tags fourcc that
 * validate_codec_tag keeps (ff_codec_bmp_tags RAWVIDEO entries), or BI_RGB (tag 0) where avpriv_pix_fmt_find(PIX_FMT_LIST_AVI)
 * maps the bit depth back. bpp is av_get_bits_per_pixel (the encoder's bits_per_coded_sample and bit rate).
 * Every other pixel format is written by native with an "unreadable" error log (or carries a palette) and is refused here.
 */
const rawVideoTags:Readonly<Record<string,{readonly tag:number;readonly bpp:number}>>=Object.freeze({
  yuv420p:{tag:fourcc('I420'),bpp:12},yuv422p:{tag:fourcc('Y42B'),bpp:16},gray:{tag:fourcc('Y800'),bpp:8},
  nv12:{tag:fourcc('NV12'),bpp:12},nv21:{tag:fourcc('NV21'),bpp:12},rgba:{tag:fourcc('RGBA'),bpp:32},
  bgr24:{tag:0,bpp:24},bgra:{tag:0,bpp:32},rgb555le:{tag:0,bpp:15}
});
export const aviRawVideoPixelFormats:readonly string[]=Object.freeze(Object.keys(rawVideoTags));
export function aviRawVideoTag(pixelFormat:string):{readonly tag:number;readonly bpp:number}|null{
  const format=pixelFormat==='gray8'?'gray':pixelFormat;return Object.hasOwn(rawVideoTags,format)?rawVideoTags[format]!:null;
}
/** Reverse of aviRawVideoTag for the demuxer: the fourcc (or the BI_RGB bit depth) back to the pixel format. */
export function aviRawVideoPixelFormat(tag:number,bitsPerCodedSample:number):string|null{
  for(const [format,entry] of Object.entries(rawVideoTags)){if(entry.tag!==tag)continue;if(tag!==0)return format;if((entry.bpp===15?16:entry.bpp)===bitsPerCodedSample)return format;}
  return null;
}
export interface AviVideoStream {
  readonly type:'video';readonly width:number;readonly height:number;
  /** AVCodecParameters codec_tag after mux.c init_muxer (0 for BI_RGB). */
  readonly codecTag:number;
  /** bits_per_coded_sample as ff_put_bmp_header writes it (rgb555le raised from 15 to 16). */
  readonly bitsPerCodedSample:number;
  /** codecpar->bit_rate: ff_guess_coded_bitrate for the rawvideo encoder, the demuxer's rate for stream copy. */
  readonly bitRate:bigint;
  /** The stream time base the CLI hands to avi_write_header (encoder or copied time base). */
  readonly timeBase:Rational;
  /** st->sample_aspect_ratio; a vprp chunk is written when both terms are positive. */
  readonly sampleAspectRatio:Rational;
  /** Copied "BottomUp" extradata (a bottom-up BI_RGB input): ff_put_bmp_header keeps the height positive. */
  readonly bottomUp?:boolean;
}
export interface AviAudioStream {
  readonly type:'audio';
  /** ff_put_wav_header bytes (strf payload, already 2-aligned). */
  readonly format:Uint8Array;
  /** ff_parse_specific_params results before reduction: frame size or block_align*8, and sample rate or bit rate. */
  readonly scale:bigint;readonly rate:bigint;
  /** block_align: au_ssize, the strh sample size and the length divisor. */
  readonly sampleSize:number;
  readonly bitRate:bigint;
}
export type AviStream=AviVideoStream|AviAudioStream;
/** What avi_write_trailer patches: packet count (strh length for video), audio byte total, largest chunk. */
export interface AviStreamCounts {readonly packets:bigint;readonly audioBytes:bigint;readonly maxSize:number}
const gcd=(a:bigint,b:bigint):bigint=>{while(b){[a,b]=[b,a%b];}return a<0n?-a:a;};
/** ff_parse_specific_params, then avi_write_header's >1000 fps substitution and avpriv_set_pts_info: the strh scale/rate. */
export function aviStreamClock(stream:AviStream):{readonly scale:bigint;readonly rate:bigint}{
  let scale:bigint,rate:bigint;
  if(stream.type==='video'){scale=stream.timeBase.num;rate=stream.timeBase.den;}else{scale=stream.scale;rate=stream.rate;}
  const divisor=gcd(scale,rate)||1n;scale/=divisor;rate/=divisor;
  if(stream.type==='video'&&rate>1000n*scale){rate=600n;scale=1n;}
  return {scale,rate};
}
const asInt32=(value:bigint)=>Number(BigInt.asIntN(32,value)),asUint32=(value:bigint)=>Number(BigInt.asUintN(32,value));
/** avi_write_header's master index guess: ceil(duration * bitrate/8 * 1.10 / AVI_MAX_RIFF_SIZE) + 1, at least 256 entries. */
export function aviMasterIndexSize(bitRate:bigint,durationUs:bigint|null):number{
  const durationEstimate=durationUs!==null&&durationUs>0n?Number(durationUs)/1000000:10*60*60;
  const fileSizeEstimate=durationEstimate*Number(bitRate/8n)*1.10;
  return Math.max(Math.ceil(fileSizeEstimate/Number(aviMaxRiffSize))+1,aviMasterIndexEntries);
}
/** The muxer-wide bit rate: FFMIN(bitrate + par->bit_rate, INT32_MAX). */
export const aviTotalBitRate=(stream:AviStream)=>stream.bitRate<2147483647n?(stream.bitRate<0n?0n:stream.bitRate):2147483647n;
/** Fixed-size byte writer with RIFF tag helpers. */
class Bytes {
  readonly view:DataView;offset=0;
  constructor(readonly bytes:Uint8Array){this.view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);}
  tag(text:string){for(let i=0;i<4;i++)this.bytes[this.offset+i]=text.charCodeAt(i);this.offset+=4;}
  u32(value:number){this.view.setUint32(this.offset,value>>>0,true);this.offset+=4;}
  i32(value:number){this.view.setInt32(this.offset,value|0,true);this.offset+=4;}
  u16(value:number){this.view.setUint16(this.offset,value&0xffff,true);this.offset+=2;}
  u8(value:number){this.bytes[this.offset++]=value&255;}
  zeros(count:number){this.offset+=count;}
  raw(data:Uint8Array){this.bytes.set(data,this.offset);this.offset+=data.length;}
  /** ff_start_tag: tag, -1 size placeholder; returns the payload start. */
  start(text:string){this.tag(text);this.u32(0xffffffff);return this.offset;}
  /** ff_end_tag: pad to even, then the payload size (excluding the pad). */
  end(start:number){const size=this.offset-start;if(this.offset&1)this.u8(0);this.view.setUint32(start-4,size,true);}
}
export interface AviHeaderOptions {
  /** -fflags +bitexact: mux.c init_muxer removes the encoder tag, so no LIST INFO is written. */
  readonly bitexact:boolean;
  /** LIBAVFORMAT_IDENT written as ISFT when not bitexact. */
  readonly software:string;
  /** Output -t (AVFormatContext duration) or else the copied input stream duration, in microseconds; null when unknown. */
  readonly durationUs:bigint|null;
  /** Bytes of the movi payload (every chunk header, payload and pad). */
  readonly moviBytes:bigint;
  /** Number of idx1 entries (every chunk, empty ones included). */
  readonly entries:bigint;
}
const chunkId=(stream:AviStream)=>stream.type==='video'?'00dc':'00wb';
/** BITMAPINFOHEADER of ff_put_bmp_header for rawvideo without extradata or palette (avienc passes for_asf 0, ignore_extradata 0, flipped_raw_rgb 0). */
function bitmapHeader(out:Bytes,stream:AviVideoStream){
  const bits=stream.bitsPerCodedSample||24;
  out.u32(40);out.u32(stream.width);
  // "We always store RGB TopDown": a negative height for BI_RGB.
  out.i32(stream.codecTag||stream.bottomUp?stream.height:-stream.height);
  out.u16(1);out.u16(bits);out.u32(stream.codecTag);
  // (width * height * bits + 7) / 8 in C int arithmetic.
  out.u32(asInt32((BigInt(asInt32(BigInt(asInt32(BigInt(stream.width)*BigInt(stream.height)))*BigInt(bits)))+7n)/8n));
  out.u32(0);out.u32(0);out.u32(0);out.u32(0);
}
/** Header bytes from RIFF through the 'movi' list type, with the trailer's counters already in place. */
export function aviHeader(stream:AviStream,counts:AviStreamCounts,options:AviHeaderOptions):Uint8Array{
  if(stream.type==='video'&&(stream.width>65535||stream.height>65535))throw new AviError('invalid-data',`${stream.width}x${stream.height} dimensions are too big`);
  const master=aviMasterIndexSize(aviTotalBitRate(stream),options.durationUs);
  if(master!==aviMasterIndexEntries)throw new AviError('unsupported','AVI outputs whose estimated size needs more than 256 OpenDML master index entries are not implemented');
  const clock=aviStreamClock(stream),sar=stream.type==='video'?reduceBoundedRational(stream.sampleAspectRatio.num,stream.sampleAspectRatio.den):null,vprp=stream.type==='video'&&sar!==null&&sar.num>0n&&sar.den>0n;
  const software=options.software,infoBytes=options.bitexact?0:12+8+software.length+1+((software.length+1)&1);
  const strfBytes=stream.type==='video'?40:stream.format.length,strlBytes=12+8+56+8+strfBytes+8+24+16*master+(vprp?8+68:0);
  const hdrlBytes=12+8+56+strlBytes+8+260,size=12+hdrlBytes+infoBytes+8+1016+12;
  const out=new Bytes(new Uint8Array(size));
  out.tag('RIFF');out.u32(0);out.tag('AVI ');
  const hdrl=out.start('LIST');out.tag('hdrl');
  out.tag('avih');out.u32(56);
  if(stream.type==='video')out.u32(asUint32(1000000n*stream.timeBase.num/stream.timeBase.den));else out.u32(0);
  out.u32(Number(aviTotalBitRate(stream)/8n));out.u32(0);out.u32(AVIF_TRUSTCKTYPE|AVIF_HASINDEX|AVIF_ISINTERLEAVED);
  out.u32(stream.type==='video'?asUint32(counts.packets):0);out.u32(0);out.u32(1);out.u32(1024*1024);
  if(stream.type==='video'){out.u32(stream.width);out.u32(stream.height);}else{out.u32(0);out.u32(0);}
  out.zeros(16);
  const strl=out.start('LIST');out.tag('strl');
  const strh=out.start('strh');
  out.tag(stream.type==='video'?'vids':'auds');out.u32(stream.type==='video'?stream.codecTag:1);
  out.u32(0);out.u16(0);out.u16(0);out.u32(0);
  out.u32(asUint32(clock.scale));out.u32(asUint32(clock.rate));out.u32(0);
  // avi_write_counters: packet_count when au_ssize is 0, else audio_strm_length / au_ssize.
  out.u32(stream.type==='audio'&&stream.sampleSize?asUint32(counts.audioBytes/BigInt(stream.sampleSize)):asUint32(counts.packets));
  out.u32(counts.maxSize);out.u32(0xffffffff);out.u32(stream.type==='audio'?stream.sampleSize:0);out.u32(0);
  out.u16(stream.type==='video'?stream.width:0);out.u16(stream.type==='video'?stream.height:0);
  out.end(strh);
  const strf=out.start('strf');
  if(stream.type==='video')bitmapHeader(out,stream);else out.raw(stream.format);
  out.end(strf);
  // write_odml_master: a JUNK-tagged AVISUPERINDEX that only an AVIX segment would turn into indx.
  const indx=out.start('JUNK');out.u16(4);out.u8(0);out.u8(0);out.u32(0);out.tag(chunkId(stream));out.zeros(12+16*master);out.end(indx);
  if(vprp&&stream.type==='video'){
    const dar=reduceBoundedRational(sar.num*BigInt(stream.width),sar.den*BigInt(stream.height)),aspect=reduceBoundedRational(dar.num,dar.den,0xffffn);
    const block=out.start('vprp');out.u32(0);out.u32(0);
    out.u32(asUint32((2n*clock.rate+clock.scale-1n)/(2n*clock.scale)));
    out.u32(stream.width);out.u32(stream.height);out.u16(Number(aspect.den));out.u16(Number(aspect.num));out.u32(stream.width);out.u32(stream.height);out.u32(1);
    // One progressive field: compressed/valid bitmap height and width, zero offsets, start line 0.
    out.u32(stream.height);out.u32(stream.width);out.u32(stream.height);out.u32(stream.width);out.u32(0);out.u32(0);out.u32(0);out.u32(0);
    out.end(block);
  }
  out.end(strl);
  const odml=out.start('JUNK');out.tag('odml');out.tag('dmlh');out.u32(248);out.zeros(248);out.end(odml);
  out.end(hdrl);
  if(!options.bitexact){const info=out.start('LIST');out.tag('INFO');out.tag('ISFT');out.u32(software.length+1);for(const character of software)out.u8(character.charCodeAt(0));out.u8(0);if((software.length+1)&1)out.u8(0);out.end(info);}
  const junk=out.start('JUNK');out.zeros(1016);out.end(junk);
  // LIST movi: its size and the RIFF size are what ff_end_tag writes after idx1.
  out.tag('LIST');out.u32(asUint32(4n+options.moviBytes));out.tag('movi');
  if(out.offset!==size)throw new AviError('invalid-data','AVI header layout mismatch');
  const riff=BigInt(size-8)+options.moviBytes+8n+16n*options.entries;
  if(riff>0xffffffffn)throw new AviError('unsupported','AVI RIFF size exceeds 32 bits');
  out.view.setUint32(4,Number(riff),true);
  return out.bytes;
}
/** The movi offset idx1 positions count from: avi->movi_list, the position of the 'movi' list type. */
export const aviMoviListOffset=(headerBytes:number)=>BigInt(headerBytes-4);
/** One movi chunk: avi_write_packet_internal's tag, size, payload and pad byte. */
export const aviChunkBytes=(size:number)=>8n+BigInt(size)+BigInt(size&1);
export function aviChunkHeader(stream:AviStream,size:number):Uint8Array{const out=new Bytes(new Uint8Array(8));out.tag(chunkId(stream));out.u32(size);return out.bytes;}
/** idx1 entries in chunk order (one stream): tag, flags, position from movi_list, length. */
export function aviIndexEntry(stream:AviStream,flags:number,position:bigint,size:number):Uint8Array{
  if(position>0xffffffffn)throw new AviError('unsupported','AVI index position exceeds 32 bits');
  const out=new Bytes(new Uint8Array(16));out.tag(chunkId(stream));out.u32(flags);out.u32(Number(position));out.u32(size);return out.bytes;
}
export function aviIndexHeader(entries:bigint):Uint8Array{const out=new Bytes(new Uint8Array(8));out.tag('idx1');out.u32(asUint32(16n*entries));return out.bytes;}
/** avi_write_packet's ff_reshuffle_raw_rgb for codec_tag 0: rows padded to ((width * bpc + 31) >> 5) * 4 bytes. */
export function aviRgbStride(stream:AviVideoStream):number{const bits=stream.bitsPerCodedSample!==15?stream.bitsPerCodedSample:16;return Number((BigInt(stream.width)*BigInt(bits)+31n)>>5n)*4;}
export function aviStoredFrameBytes(stream:AviVideoStream,frameBytes:number):number{
  if(stream.codecTag!==0)return frameBytes;
  const stride=aviRgbStride(stream),rowStride=Math.floor(frameBytes/stream.height);
  if(frameBytes===stride*stream.height||frameBytes!==rowStride*stream.height)return frameBytes;
  return stride*stream.height;
}
export function aviReshuffleRgb(stream:AviVideoStream,data:Uint8Array):Uint8Array{
  if(stream.codecTag!==0)return data;
  const stride=aviRgbStride(stream),height=stream.height,rowStride=Math.floor(data.length/height);
  if(data.length===stride*height||data.length!==rowStride*height)return data;
  const result=new Uint8Array(stride*height),copy=Math.min(stride,rowStride);
  for(let y=0;y<height;y++)result.set(data.subarray(y*rowStride,y*rowStride+copy),y*stride);
  return result;
}
