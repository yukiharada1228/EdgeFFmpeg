// SPDX-License-Identifier: LGPL-2.1-or-later
// ffprobe -show_streams/-show_format of a YUV4MPEG2 input: libavformat/yuv4mpegdec.c yuv4_read_header (stream
// parameters, time base, avg_frame_rate, st->duration from the file size), avformat_find_stream_info (the rawvideo
// codec_tag from avcodec_pix_fmt_to_codec_tag when PIX_FMT_LIST_RAW maps it back, the start time of the first
// packet yuv4_read_packet returns), estimate_timings and av_guess_sample_aspect_ratio. See ../../NOTICE-YUV4MPEG-DEMUX
// and NOTICE-FFPROBE.
import type {ReadHandle} from '@edge-ffmpeg/core';
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {MAX_YUV4_HEADER,parseYuv4mpegHeader,readYuv4mpegPacket,yuv4mpegDuration} from '@edge-ffmpeg/containers';
import {AV_NOPTS_VALUE} from './show.js';
import {FFprobeRefusal} from './options.js';
import {ProbeInvalidData} from './io.js';
import type {ProbeReader} from './io.js';
import {estimateTimings} from './timing.js';
import {yuv4mpegStreamRates} from '../raw-video-rate.js';
import type {FormatTiming,StreamTiming} from './timing.js';
import type {ProbedFile} from './wav.js';
const fourcc=(text:string)=>text.charCodeAt(0)|text.charCodeAt(1)<<8|text.charCodeAt(2)<<16|text.charCodeAt(3)<<24;
/** raw_pix_fmt_tags' first fourcc per pixel format (each maps back through PIX_FMT_LIST_RAW). */
const CODEC_TAGS:Readonly<Record<string,number>>={yuv420p:fourcc('I420'),yuv422p:fourcc('Y42B'),yuv444p:fourcc('444P'),gray:fourcc('Y800')};
const CHROMA_LOCATIONS=[null,'left','center','topleft'] as const;
const FIELD_ORDERS=[null,'progressive','tt','bb'] as const;
const COLOR_RANGES=[null,'tv','pc'] as const;
const STATUS_TEXT={EINVAL:'Invalid argument',INVALIDDATA:'Invalid data found when processing input',ENOTSUP:'Operation not supported',EBUSY:'Resource busy'} as const;
export async function probeYuv4mpeg(reader:ProbeReader,probeScore:number):Promise<ProbedFile>{
 const parsed=parseYuv4mpegHeader(await reader.read(0n,MAX_YUV4_HEADER));
 if(!parsed.ok)throw new ProbeInvalidData(parsed.log,parsed.context==='IMGUTILS'?'IMGUTILS':'yuv4mpegpipe',STATUS_TEXT[parsed.status]);
 const header=parsed.header,tag=CODEC_TAGS[header.pixelFormat];
 if(tag===undefined)throw new FFprobeRefusal(`YUV4MPEG input with the ${header.pixelFormat} pixel format is not supported by the ffprobe port`);
 // avformat_find_stream_info reads packets: the first one yuv4_read_packet returns sets the start time (pts 0).
 const handle:ReadHandle={size:reader.size,readAt:(offset,length)=>reader.read(offset,length)};
 const packets:{readonly pts:bigint}[]=[];
 for(let position=header.dataOffset;packets.length<42;){const packet=await readYuv4mpegPacket(handle,header,position,reader.signal);if(typeof packet==='string')break;packets.push(packet);position=packet.offset+header.frameBytes;}
 const first=packets[0],{rFrameRate}=yuv4mpegStreamRates(header.frameRate,packets.map(packet=>packet.pts),header.frameBytes);
 const timeBase={num:Number(header.timeBase.num),den:Number(header.timeBase.den)};
 const stream:StreamTiming={timeBase,startTime:first?first.pts:AV_NOPTS_VALUE,duration:yuv4mpegDuration(header,reader.size),bitRate:0n};
 const format:FormatTiming={startTime:AV_NOPTS_VALUE,duration:AV_NOPTS_VALUE,bitRate:0n};
 estimateTimings([stream],format,reader.size,BigInt(header.dataOffset));
 // av_guess_sample_aspect_ratio: the stream value after av_reduce, unless not positive; codecpar's is 0/1.
 const {num,den}=header.sampleAspectRatio,sar=num>0&&den>0?reduceBoundedRational(BigInt(num),BigInt(den)):null;
 const rate={num:Number(header.frameRate.num),den:Number(header.frameRate.den)},rRate={num:Number(rFrameRate.num),den:Number(rFrameRate.den)};
 return {
  streams:[{
   index:0,codecName:'rawvideo',codecLongName:'raw video',profile:null,codecType:'video',codecTag:tag>>>0,mimeCodecString:null,
   video:{
    width:header.width,height:header.height,codedWidth:header.width,codedHeight:header.height,hasBFrames:0,
    sampleAspectRatio:sar?{num:Number(sar.num),den:Number(sar.den)}:null,pixelFormat:header.pixelFormat,level:-99,
    colorRange:COLOR_RANGES[header.colorRange],colorSpace:null,colorTransfer:null,colorPrimaries:null,
    chromaLocation:CHROMA_LOCATIONS[header.chromaLocation],fieldOrder:FIELD_ORDERS[header.fieldOrder],
   },
   rFrameRate:rRate,avgFrameRate:rate,timeBase,startTime:stream.startTime,duration:stream.duration,bitRate:0n,bitsPerRawSample:0,nbFrames:0n,extradataSize:0,disposition:0,tags:null,
  }],
  format:{nbStreams:1,formatName:'yuv4mpegpipe',formatLongName:'YUV4MPEG pipe',startTime:format.startTime,duration:format.duration,size:reader.size,bitRate:format.bitRate,probeScore,tags:null},
 };
}
