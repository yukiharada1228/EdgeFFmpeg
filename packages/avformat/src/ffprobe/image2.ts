// SPDX-License-Identifier: LGPL-2.1-or-later
// ffprobe -show_streams/-show_format of an image2 file sequence: libavformat/img2dec.c ff_img_read_header (time
// base, r/avg_frame_rate, start_time 0, duration in images), avformat_find_stream_info's decoded stream parameters
// (the first image that decodes; libavcodec/pnm.c pgmyuv color_range, qoidec.c color_trc, mjpegdec.c profile,
// JPEG range/matrix/chroma siting and bits_per_raw_sample, gifdec.c aspect), libavcodec/codec_desc.c names and
// libavformat/avformat.c av_guess_sample_aspect_ratio. See ../../NOTICE-IMAGE2-DEMUX and NOTICE-FFPROBE.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {VirtualFileSystem} from '@edge-ffmpeg/core';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {reduceBoundedRational,rescale} from '@edge-ffmpeg/avutil';
import {Image2DemuxError,Image2OpenError,Image2ResourceError,image2DemuxerCodec,image2Packets,readImage2Header} from '@edge-ffmpeg/containers';
import {createImageDecoder,DecoderEnded,image2DemuxerSettings,image2DemuxSource,image2InputCodecs,RejectedPacket,setImage2DemuxerOption} from '../image2-input.js';
import type {Image2DecodeOutcome} from '../image2-input.js';
import {FFprobeRefusal} from './options.js';
import {ProbeInvalidData} from './io.js';
import type {ProbedFile} from './wav.js';

/** codec_desc.c long names of the image decoders this route drives. */
const LONG_NAMES:Readonly<Record<string,string>>={
 bmp:'BMP (Windows and OS/2 bitmap)',mjpeg:'Motion JPEG',ppm:'PPM (Portable PixelMap) image',pgm:'PGM (Portable GrayMap) image',
 pgmyuv:'PGMYUV (Portable GrayMap YUV) image',pbm:'PBM (Portable BitMap) image',pam:'PAM (Portable AnyMap) image',qoi:'QOI (Quite OK Image)',
 gif:'CompuServe GIF (Graphics Interchange Format)',
};
const COLOR_RANGES:Readonly<Record<number,string>>={1:'tv',2:'pc'};
const COLOR_SPACES:Readonly<Record<number,string>>={1:'bt709',5:'bt470bg',6:'smpte170m'};
/** The demuxer AVOptions ffprobe passes to image2 (-framerate, -loop, -start_number, -start_number_range, -pattern_type). */
export const image2ProbeOptions:readonly string[]=Object.freeze(['framerate','loop','start_number','start_number_range','pattern_type']);
export interface Image2ProbeRequest {
 readonly url:string;readonly probeScore:number;readonly options:ReadonlyMap<string,string>;readonly numericProfile:ExpressionNumericProfile;
 readonly maxReadBytes:number;readonly maxProbeBytes:number;readonly signal:AbortSignal|undefined;
}
export async function probeImage2(filesystem:VirtualFileSystem,request:Image2ProbeRequest):Promise<ProbedFile>{
 const signal=request.signal??new AbortController().signal;
 const settings=image2DemuxerSettings();
 try{for(const [name,value] of request.options)setImage2DemuxerOption(settings,name,value,request.numericProfile);}
 catch(error){if(error instanceof ExecutionError)throw new FFprobeRefusal(`Invalid image2 demuxer option value (Native fails to open the input): ${error.message}`);throw error;}
 if(settings.patternValue!==null)throw new FFprobeRefusal(`Unknown value '${settings.patternValue}' for pattern_type option (Native fails to open the input)`);
 let patternType=settings.patternType;
 const path=request.url.startsWith('/')?request.url:'/'+request.url;
 if(/[\\\0]/.test(path))throw new FFprobeRefusal('image2 names with backslashes or NUL characters are not supported by the ffprobe port');
 if(patternType==='glob'){
  if(/[*?[{]/.test(path))throw new FFprobeRefusal('image2 -pattern_type glob with wildcard, bracket or brace characters is not supported by the ffprobe port');
  patternType='none';
 }
 const codec=image2DemuxerCodec(path);
 if(codec===null)throw new FFprobeRefusal('image2 input whose file extension names no image codec (per-packet format probing) is not supported by the ffprobe port');
 if(!image2InputCodecs.includes(codec)||codec==='gif'||codec==='webp')throw new FFprobeRefusal(`image2 input with the ${codec} decoder is not supported by the ffprobe port`);
 const maxFrameBytes=Math.min(request.maxProbeBytes,1<<26),maxPacketBytes=Math.min(request.maxProbeBytes,1<<26);
 const demux={patternType,startNumber:settings.startNumber,startNumberRange:settings.startNumberRange,loop:settings.loop,frameRate:settings.frameRate,maxPacketBytes,maxReadBytes:request.maxReadBytes,signal};
 const source=image2DemuxSource(filesystem);
 let header;
 try{header=await readImage2Header(path,demux,source);}
 catch(error){
  if(error instanceof Image2DemuxError)throw new ProbeInvalidData(error.message,'image2','No such file or directory');
  if(error instanceof Image2ResourceError)throw new FFprobeRefusal(error.message);
  throw error;
 }
 // avformat_find_stream_info: packets are decoded until one gives the stream parameters.
 const decoder=createImageDecoder(codec,{maxFrameBytes,maxPacketBytes,maxResidentBytes:Math.max(maxFrameBytes*4,1),bmpRleLineAlignment:16,idctNeon:false,autorotate:false,signal});
 let decoded:Image2DecodeOutcome|null=null,packets=0;
 const iterator=image2Packets(path,header,demux,source);
 try{
  for(;;){
   let next;
   try{next=await iterator.next();}
   catch(error){if(error instanceof Image2OpenError)break;if(error instanceof Image2ResourceError)throw new FFprobeRefusal(error.message);throw error;}
   if(next.done)break;
   packets++;
   try{decoded=decoder.decode(next.value);break;}
   catch(error){if(error instanceof DecoderEnded)break;if(error instanceof RejectedPacket)continue;if(error instanceof ExecutionError)throw new FFprobeRefusal(error.message);throw error;}
  }
 }finally{await iterator.return(undefined);}
 if(!decoded)throw new FFprobeRefusal(packets?'image2 sequences whose images never decode (codec parameters left unset) are not supported by the ffprobe port':'image2 sequences whose first image cannot be read are not supported by the ffprobe port');
 const {frame,sar}=decoded,metadata=frame.metadata as {colorRange?:number;colorSpace?:number;chromaLocation?:string;colorTransfer?:string};
 const rate=settings.frameRate,timeBase=header.timeBase;
 const reduced=sar.num>0n?reduceBoundedRational(sar.num,sar.den,2147483647n):null;
 const colorRange=codec==='pgmyuv'?'tv':codec==='mjpeg'?COLOR_RANGES[metadata.colorRange??0]??null:null;
 const formatDuration=rescale(header.duration,timeBase,{num:1n,den:1000000n});
 return {
  streams:[{
   index:0,codecName:codec,codecLongName:LONG_NAMES[codec]!,profile:decoded.profile??null,codecType:'video',codecTag:0,mimeCodecString:null,
   video:{
    width:frame.width,height:frame.height,codedWidth:frame.width,codedHeight:frame.height,hasBFrames:0,
    sampleAspectRatio:reduced?{num:Number(reduced.num),den:Number(reduced.den)}:null,pixelFormat:frame.pixelFormat,level:-99,
    colorRange,colorSpace:codec==='mjpeg'?COLOR_SPACES[metadata.colorSpace??0]??null:null,colorTransfer:metadata.colorTransfer==='linear'?'linear':null,colorPrimaries:null,
    chromaLocation:codec==='mjpeg'&&metadata.chromaLocation?metadata.chromaLocation:null,fieldOrder:null,
   },
   rFrameRate:{num:Number(rate.num),den:Number(rate.den)},avgFrameRate:{num:Number(rate.num),den:Number(rate.den)},timeBase:{num:Number(timeBase.num),den:Number(timeBase.den)},
   startTime:0n,duration:header.duration,bitRate:0n,bitsPerRawSample:codec==='mjpeg'?8:0,nbFrames:0n,extradataSize:0,disposition:0,tags:null,
  }],
  format:{nbStreams:1,formatName:'image2',formatLongName:'image2 sequence',startTime:0n,duration:formatDuration,size:-1n,bitRate:0n,probeScore:request.probeScore,tags:null},
 };
}
