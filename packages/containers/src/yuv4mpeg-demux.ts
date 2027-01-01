// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg libavformat/yuv4mpegdec.c (yuv4_read_header, yuv4_read_packet, yuv4_read_seek, yuv4_probe) and
// yuv4mpeg.h, with the libavutil/imgutils.c av_image_check_size2/av_image_get_buffer_size facts it relies on and the
// libavformat/format.c extension score; see ../NOTICE-YUV4MPEG-DEMUX.
// Copyright (c) 2001, 2002, 2003 Fabrice Bellard
import {cSscanf,cStrtol,reduceBoundedRational,toInt32} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import type {ReadHandle} from '@edge-ffmpeg/core';
export const Y4M_MAGIC='YUV4MPEG2';
export const Y4M_FRAME_MAGIC='FRAME';
export const Y4M_FRAME_MAGIC_LEN=6;
/** Header size increased to allow room for optional flags. */
export const MAX_YUV4_HEADER=128;
export const MAX_FRAME_HEADER=80;
/** av_pix_fmt_desc_get facts for av_image_get_buffer_size(fmt, w, h, 1): planar YUV/gray of 1 or 2 bytes per sample. */
interface PlanarDescriptor {readonly log2ChromaW:number;readonly log2ChromaH:number;readonly bytes:1|2;readonly chroma:boolean;readonly alpha:boolean}
const yuv=(w:number,h:number,bytes:1|2=1,alpha=false):PlanarDescriptor=>Object.freeze({log2ChromaW:w,log2ChromaH:h,bytes,chroma:true,alpha});
const mono=(bytes:1|2=1):PlanarDescriptor=>Object.freeze({log2ChromaW:0,log2ChromaH:0,bytes,chroma:false,alpha:false});
/** Native (little-endian) names of every AVPixelFormat the demuxer can select. */
const descriptors:Readonly<Record<string,PlanarDescriptor>>=Object.freeze({
 yuv420p:yuv(1,1),yuv411p:yuv(2,0),yuv422p:yuv(1,0),yuv444p:yuv(0,0),yuva444p:yuv(0,0,1,true),
 gray:mono(),gray9le:mono(2),gray10le:mono(2),gray12le:mono(2),gray16le:mono(2),
 ...Object.fromEntries([9,10,12,14,16].flatMap(depth=>[['yuv420p',1,1],['yuv422p',1,0],['yuv444p',0,0]].map(([name,w,h])=>[`${name as string}${depth}le`,yuv(w as number,h as number,2)])))
});
/** AVChromaLocation: 0 unspecified, 1 left, 2 center, 3 topleft. */
export type Yuv4mpegChromaLocation=0|1|2|3;
/** The 'C' table of yuv4_read_header in its order: the first av_strstart prefix match wins ("420" after "420p16"). */
const colorspaces:readonly (readonly [string,string,Yuv4mpegChromaLocation])[]=Object.freeze([
 ['420jpeg','yuv420p',2],['420mpeg2','yuv420p',1],['420paldv','yuv420p',3],
 ['420p16','yuv420p16le',0],['422p16','yuv422p16le',0],['444p16','yuv444p16le',0],
 ['420p14','yuv420p14le',0],['422p14','yuv422p14le',0],['444p14','yuv444p14le',0],
 ['420p12','yuv420p12le',0],['422p12','yuv422p12le',0],['444p12','yuv444p12le',0],
 ['420p10','yuv420p10le',0],['422p10','yuv422p10le',0],['444p10','yuv444p10le',0],
 ['420p9','yuv420p9le',0],['422p9','yuv422p9le',0],['444p9','yuv444p9le',0],
 ['420','yuv420p',2],['411','yuv411p',0],['422','yuv422p',0],['444alpha','yuva444p',0],['444','yuv444p',0],
 ['mono16','gray16le',0],['mono12','gray12le',0],['mono10','gray10le',0],['mono9','gray9le',0],['mono','gray',0],
].map(entry=>Object.freeze(entry)) as (readonly [string,string,Yuv4mpegChromaLocation])[]);
/** The older nonstandard XYSCSS= table (no 422P10 entry upstream). */
const alternates:readonly (readonly [string,string])[]=Object.freeze([
 ['420JPEG','yuv420p'],['420MPEG2','yuv420p'],['420PALDV','yuv420p'],['420P9','yuv420p9le'],['422P9','yuv422p9le'],['444P9','yuv444p9le'],
 ['420P10','yuv420p10le'],['444P10','yuv444p10le'],['420P12','yuv420p12le'],['422P12','yuv422p12le'],['444P12','yuv444p12le'],
 ['420P14','yuv420p14le'],['422P14','yuv422p14le'],['444P14','yuv444p14le'],['420P16','yuv420p16le'],['422P16','yuv422p16le'],['444P16','yuv444p16le'],
 ['411','yuv411p'],['422','yuv422p'],['444','yuv444p'],
].map(entry=>Object.freeze(entry)) as (readonly [string,string])[]);
/** Every pixel format yuv4_read_header can select, in Native naming. */
export const yuv4mpegPixelFormats:readonly string[]=Object.freeze(Object.keys(descriptors));
/** AVFieldOrder: 0 unknown, 1 progressive, 2 TT, 3 BB. */
export type Yuv4mpegInputFieldOrder=0|1|2|3;
export interface Yuv4mpegHeader {
 readonly width:number;readonly height:number;readonly pixelFormat:string;
 /** avpriv_set_pts_info(st, 64, rated, raten) after av_reduce; avg_frame_rate is its inverse. */
 readonly timeBase:Rational;readonly frameRate:Rational;
 /** st->sample_aspect_ratio exactly as sscanf left it (0:0 becomes 0:1); not reduced or validated. */
 readonly sampleAspectRatio:{readonly num:number;readonly den:number};
 readonly chromaLocation:Yuv4mpegChromaLocation;
 /** AVColorRange: 0 unspecified, 1 MPEG (LIMITED), 2 JPEG (FULL). */
 readonly colorRange:0|1|2;
 readonly fieldOrder:Yuv4mpegInputFieldOrder;
 /** s->packet_size: av_image_get_buffer_size(..., 1) + Y4M_FRAME_MAGIC_LEN. */
 readonly packetSize:number;
 /** The rawvideo payload of one packet (packetSize - 6). */
 readonly frameBytes:number;
 /** avio_tell after the header line. */
 readonly dataOffset:number;
}
/** AVERROR statuses yuv4_read_header returns, with the av_log line and its context ('demuxer' or av_image_check_size's IMGUTILS). */
export type Yuv4mpegHeaderStatus='EINVAL'|'INVALIDDATA'|'ENOTSUP'|'EBUSY';
export type Yuv4mpegHeaderResult={readonly ok:true;readonly header:Yuv4mpegHeader}|{readonly ok:false;readonly status:Yuv4mpegHeaderStatus;readonly log:string;readonly context:'demuxer'|'IMGUTILS'};
const fail=(status:Yuv4mpegHeaderStatus,log:string,context:'demuxer'|'IMGUTILS'='demuxer'):Yuv4mpegHeaderResult=>Object.freeze({ok:false,status,log,context});
/** C strncmp(a, b, n) == 0 over byte strings with NUL terminators. */
function strnEqual(text:string,at:number,literal:string,n=literal.length):boolean{
 for(let k=0;k<n;k++){const a=text.charCodeAt(at+k),b=k<literal.length?literal.charCodeAt(k):0;const ca=Number.isNaN(a)?0:a;if(ca!==b)return false;if(ca===0)return true;}
 return true;
}
/** av_strstart(str, pfx, NULL) != 0. */
const startsWith=(text:string,at:number,prefix:string)=>strnEqual(text,at,prefix);
/**
 * av_image_check_size2(w, h, INT64_MAX, AV_PIX_FMT_NONE, 0, NULL) then av_image_get_buffer_size(fmt, w, h, 1):
 * the byte count, or null for the "Picture size %ux%u is invalid" EINVAL.
 */
export function yuv4mpegBufferSize(pixelFormat:string,width:number,height:number):number|null{
 const w=BigInt(width>>>0),h=BigInt(height>>>0),stride=8n*w+1024n,intMax=2147483647n;
 if(w===0n||h===0n||w>intMax||h>intMax||stride>=intMax||stride*(h+128n)>=intMax)return null;
 const desc=descriptors[pixelFormat];if(!desc)throw new RangeError(`Unknown YUV4MPEG pixel format ${pixelFormat}`);
 const luma=Number(w)*Number(h)*desc.bytes;
 if(!desc.chroma)return luma;
 const cw=-((-Number(w))>>desc.log2ChromaW),ch=-((-Number(h))>>desc.log2ChromaH);
 return luma+2*cw*ch*desc.bytes+(desc.alpha?luma:0);
}
/**
 * yuv4_read_header over the bytes at the start of the stream (at least MAX_YUV4_HEADER of them, or all of a shorter
 * input: avio_r8 returns 0 past the end, so a header without a newline in 128 bytes is "Header too large.").
 */
export function parseYuv4mpegHeader(bytes:Uint8Array):Yuv4mpegHeaderResult{
 let length=-1;
 for(let i=0;;){
  if((i<bytes.length?bytes[i]!:0)===0x0a){length=i;break;}
  if(++i===MAX_YUV4_HEADER)return fail('EINVAL','Header too large.');
 }
 // header[i] is the newline; header[i + 1] = ' ' (makes "444" vs "444alpha" easier); header[i + 2] = 0.
 let header='';for(let k=0;k<length+1;k++)header+=String.fromCharCode(bytes[k]!);header+=' \0';
 const headerEnd=length+1;
 if(!strnEqual(header,0,Y4M_MAGIC))return fail('EINVAL','Invalid magic number for yuv4mpeg.');
 let width=-1,height=-1,raten=0,rated=0,aspectn=0,aspectd=0,pixelFormat:string|null=null,altPixelFormat:string|null=null;
 let chromaLocation:Yuv4mpegChromaLocation=0,fieldOrder:Yuv4mpegInputFieldOrder=0,colorRange:0|1|2=0;
 const skipToken=(at:number)=>{while(at<headerEnd&&header.charCodeAt(at)!==0x20)at++;return at;};
 for(let tokstart=Y4M_MAGIC.length+1;tokstart<headerEnd;tokstart++){
  if(header.charCodeAt(tokstart)===0x20)continue;
  const token=header[tokstart++];
  switch(token){
   case 'W':case 'H':{
    // strtol (LP64 long, saturating) narrowed to int; endptr stays put when nothing converts.
    const parsed=cStrtol(header.slice(tokstart)),value=toInt32(parsed.value);
    if(token==='W')width=value;else height=value;
    tokstart+=parsed.end;break;
   }
   case 'C':{
    const found=colorspaces.find(([name])=>startsWith(header,tokstart,name));
    if(!found)return fail('INVALIDDATA','YUV4MPEG stream contains an unknown pixel format.');
    pixelFormat=found[1];if(found[2]!==0)chromaLocation=found[2];
    tokstart=skipToken(tokstart);break;
   }
   case 'I':
    switch(header[tokstart++]){
     case '?':fieldOrder=0;break;
     case 'p':fieldOrder=1;break;
     case 't':fieldOrder=2;break;
     case 'b':fieldOrder=3;break;
     case 'm':return fail('ENOTSUP','YUV4MPEG stream contains mixed interlaced and non-interlaced frames.');
     default:return fail('EINVAL','YUV4MPEG has invalid header.');
    }
    break;
   case 'F':{
    // sscanf(tokstart, "%d:%d", &raten, &rated): an unmatched conversion leaves the previous value.
    const result=cSscanf(header.slice(tokstart),'%d:%d');if(result.count>=1)raten=result.values[0] as number;if(result.count>=2)rated=result.values[1] as number;
    tokstart=skipToken(tokstart);break;
   }
   case 'A':{
    const result=cSscanf(header.slice(tokstart),'%d:%d');if(result.count>=1)aspectn=result.values[0] as number;if(result.count>=2)aspectd=result.values[1] as number;
    tokstart=skipToken(tokstart);break;
   }
   case 'X':
    if(strnEqual(header,tokstart,'YSCSS=',6)){
     tokstart+=6;
     const found=alternates.find(([name])=>startsWith(header,tokstart,name));
     if(found)altPixelFormat=found[1];
    }else if(strnEqual(header,tokstart,'COLORRANGE=',11)){
     tokstart+=11;
     if(strnEqual(header,tokstart,'FULL',4))colorRange=2;
     else if(strnEqual(header,tokstart,'LIMITED',7))colorRange=1;
    }
    tokstart=skipToken(tokstart);break;
   default:break;
  }
 }
 if(width===-1||height===-1)return fail('INVALIDDATA','YUV4MPEG has invalid header.');
 pixelFormat??=altPixelFormat??'yuv420p';
 if(raten<=0||rated<=0){raten=25;rated=1;}
 if(aspectn===0&&aspectd===0)aspectd=1;
 const rate=reduceBoundedRational(BigInt(raten),BigInt(rated),2147483647n);
 const size=yuv4mpegBufferSize(pixelFormat,width,height);
 // s->packet_size is unsigned: AVERROR(EINVAL) + 6 read back as int is AVERROR(EBUSY).
 if(size===null)return fail('EBUSY',`Picture size ${width>>>0}x${height>>>0} is invalid`,'IMGUTILS');
 return Object.freeze({ok:true,header:Object.freeze({
  width,height,pixelFormat,timeBase:Object.freeze({num:rate.den,den:rate.num}),frameRate:Object.freeze({num:rate.num,den:rate.den}),
  sampleAspectRatio:Object.freeze({num:aspectn,den:aspectd}),chromaLocation,colorRange,fieldOrder,
  packetSize:size+Y4M_FRAME_MAGIC_LEN,frameBytes:size,dataOffset:length+1,
 })});
}
/** st->duration = (avio_size(pb) - data_offset) / packet_size (int64 division truncating toward zero). */
export function yuv4mpegDuration(header:Yuv4mpegHeader,fileSize:bigint):bigint{return (fileSize-BigInt(header.dataOffset))/BigInt(header.packetSize);}
/** yuv4_probe on the zero-padded probe buffer: AVPROBE_SCORE_MAX for the magic, else 0. */
export function yuv4mpegProbe(buffer:Uint8Array):number{
 for(let k=0;k<Y4M_MAGIC.length;k++)if((buffer[k]??0)!==Y4M_MAGIC.charCodeAt(k))return 0;
 return 100;
}
/** av_probe_input_format3 for this demuxer alone: the read_probe score, raised to 1 by a "y4m" file name extension (no ID3 tag). */
export function yuv4mpegProbeScore(buffer:Uint8Array,filename:string):number{
 const score=yuv4mpegProbe(buffer);
 return /\.y4m$/i.test(filename)?Math.max(score,1):score;
}
/** One packet yuv4_read_packet returns: the payload offset and pts = (off - data_offset) / packet_size. */
export interface Yuv4mpegFrame {readonly offset:number;readonly pts:bigint;readonly headerBytes:number}
export interface Yuv4mpegScan {readonly frames:readonly Yuv4mpegFrame[];
 /** How reading ended: AVERROR_EOF (end of input, including a truncated frame) or AVERROR_INVALIDDATA. */
 readonly end:'eof'|'invalid'}
export class Yuv4mpegScanLimit extends Error {}
async function readExactly(source:ReadHandle,offset:number,length:number,signal?:AbortSignal):Promise<Uint8Array>{
 const available=Math.max(0,Math.min(length,Number(source.size)-offset)),data=new Uint8Array(available);let filled=0;
 while(filled<available){signal?.throwIfAborted();const chunk=await source.readAt(BigInt(offset+filled),available-filled,signal);signal?.throwIfAborted();if(!(chunk instanceof Uint8Array)||chunk.length<1||chunk.length>available-filled)throw new RangeError('Unexpected YUV4MPEG read length');data.set(chunk,filled);filled+=chunk.length;}
 return data;
}
/**
 * One yuv4_read_packet at a byte position: the FRAME line (at most MAX_FRAME_HEADER bytes up to a newline, the "FRAME"
 * prefix checked, parameters skipped), then packet_size - 6 payload bytes, of which only the extent is checked here.
 */
export async function readYuv4mpegPacket(source:ReadHandle,header:Yuv4mpegHeader,off:number,signal?:AbortSignal):Promise<Yuv4mpegFrame|'eof'|'invalid'>{
 const line=await readExactly(source,off,MAX_FRAME_HEADER,signal);
 // avio_r8 past the end sets eof_reached (checked first), otherwise 80 bytes without a newline are INVALIDDATA.
 let i=0;
 for(;i<MAX_FRAME_HEADER;i++){if(i>=line.length)return 'eof';if(line[i]===0x0a)break;}
 if(i===MAX_FRAME_HEADER)return 'invalid';
 for(let k=0;k<Y4M_FRAME_MAGIC.length;k++)if(k>i||line[k]!==Y4M_FRAME_MAGIC.charCodeAt(k))return 'invalid';
 const payload=off+i+1;
 // av_get_packet: a short read at the end is AVERROR_EOF (the partial packet is dropped).
 if(Number(source.size)-payload<header.frameBytes)return 'eof';
 return Object.freeze({offset:payload,pts:BigInt(off-header.dataOffset)/BigInt(header.packetSize),headerBytes:i+1});
}
/** yuv4_read_packet repeated from data_offset (or a position) until it stops; only FRAME lines are read. */
export async function scanYuv4mpegFrames(source:ReadHandle,header:Yuv4mpegHeader,options:{readonly start?:number;readonly maxFrames:number;readonly signal?:AbortSignal}):Promise<Yuv4mpegScan>{
 const frames:Yuv4mpegFrame[]=[];let position=options.start??header.dataOffset;
 for(;;){
  const packet=await readYuv4mpegPacket(source,header,position,options.signal);
  if(packet==='eof'||packet==='invalid')return Object.freeze({frames:Object.freeze(frames),end:packet});
  if(frames.length>=options.maxFrames)throw new Yuv4mpegScanLimit('YUV4MPEG frame table exceeds the configured budget');
  frames.push(packet);position=packet.offset+header.frameBytes;
 }
}
/** yuv4_read_seek: the byte position for a pts (AVSEEK_FLAG_BACKWARD steps one frame back), or null for its -1. */
export function yuv4mpegSeekPosition(header:Yuv4mpegHeader,pts:bigint,backward:boolean):bigint|null{
 if(backward)pts=pts-1n>0n?pts-1n:0n;
 if(pts<0n)return null;
 return pts*BigInt(header.packetSize)+BigInt(header.dataOffset);
}
