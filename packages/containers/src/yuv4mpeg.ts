// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg libavformat/yuv4mpegenc.c and yuv4mpeg.h (output side only); see ../NOTICE-YUV4MPEG.
// Copyright (c) 2001, 2002, 2003 Fabrice Bellard
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
import type {Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
/** Native little-endian pixel format names (AV_PIX_FMT_*), the repository's gray8 spelling is 'gray'. */
type Descriptor={readonly components:number;readonly log2ChromaW:number;readonly log2ChromaH:number;readonly step:number};
const planar=(components:number,w:number,h:number,step=1):Descriptor=>Object.freeze({components,log2ChromaW:w,log2ChromaH:h,step});
/** av_pix_fmt_desc_get() facts yuv4_write_packet reads for every format yuv4_init can accept. */
const descriptors:Readonly<Record<string,Descriptor>>=Object.freeze({
 gray:planar(1,0,0),gray9le:planar(1,0,0,2),gray10le:planar(1,0,0,2),gray12le:planar(1,0,0,2),gray16le:planar(1,0,0,2),
 yuv411p:planar(3,2,0),yuv420p:planar(3,1,1),yuv422p:planar(3,1,0),yuv444p:planar(3,0,0),yuvj420p:planar(3,1,1),yuvj422p:planar(3,1,0),yuvj444p:planar(3,0,0),yuva444p:planar(4,0,0),
 ...Object.fromEntries([9,10,12,14,16].flatMap(depth=>[['yuv420p',1,1],['yuv422p',1,0],['yuv444p',0,0]].map(([name,w,h])=>[`${name as string}${depth}le`,planar(3,w as number,h as number,2)])))
});
const official=new Set(['gray','yuv420p','yuv422p','yuv444p','yuvj420p','yuvj422p','yuvj444p']);
/** Exact av_log text and AVERROR exits of yuv4_init. */
export const yuv4mpegCodecRefusal='ERROR: Codec not supported.';
export const yuv4mpegPixelFormatRefusal="ERROR: yuv4mpeg can only handle yuv444p, yuv422p, yuv420p, yuv411p and gray8 pixel formats. And using 'strict -1' also yuv444p9, yuv422p9, yuv420p9, yuv444p10, yuv422p10, yuv420p10, yuv444p12, yuv422p12, yuv420p12, yuv444p14, yuv422p14, yuv420p14, yuv444p16, yuv422p16, yuv420p16, yuva444p, gray9, gray10, gray12 and gray16 pixel formats. Use -pix_fmt to select one.";
export type Yuv4mpegInitResult={readonly ok:true;readonly warning?:string}|{readonly ok:false;readonly message:string;readonly exitCode:183|234};
/** FF_COMPLIANCE_NORMAL is 0; -strict -1 (unofficial) and lower admit the non-standard formats. */
export function yuv4mpegInit(codec:string,pixelFormat:string,strict:number):Yuv4mpegInitResult{
 if(codec!=='wrapped_avframe'&&codec!=='rawvideo')return Object.freeze({ok:false,message:yuv4mpegCodecRefusal,exitCode:183});
 if(pixelFormat==='yuv411p')return Object.freeze({ok:true,warning:'Warning: generating rarely used 4:1:1 YUV stream, some mjpegtools might not work.'});
 if(official.has(pixelFormat))return Object.freeze({ok:true});
 if(Object.hasOwn(descriptors,pixelFormat)){
  if(strict>=0)return Object.freeze({ok:false,message:`'${pixelFormat}' is not an official yuv4mpegpipe pixel format. Use '-strict -1' to encode to this pixel format.`,exitCode:234});
  return Object.freeze({ok:true,warning:'Warning: generating non standard YUV stream. Mjpegtools will not work.'});
 }
 return Object.freeze({ok:false,message:yuv4mpegPixelFormatRefusal,exitCode:183});
}
/** AVFieldOrder: 0 unknown, 1 progressive, 2 TT, 3 BB, 4 TB, 5 BT. */
export type Yuv4mpegFieldOrder=0|1|2|3|4|5;
/** AVColorRange 0 unspecified, 1 MPEG, 2 JPEG; AVChromaLocation 0..6 (1 left, 3 topleft). */
export interface Yuv4mpegStream {readonly width:number;readonly height:number;readonly pixelFormat:string;readonly timeBase:Rational;readonly sampleAspectRatio:Rational;readonly fieldOrder:Yuv4mpegFieldOrder;readonly colorRange:number;readonly chromaLocation:number}
const colorspaces:Readonly<Record<string,string>>=Object.freeze({
 gray:' Cmono',gray9le:' Cmono9',gray10le:' Cmono10',gray12le:' Cmono12',gray16le:' Cmono16',yuv411p:' C411 XYSCSS=411',yuvj420p:' C420jpeg XYSCSS=420JPEG',yuvj422p:' C422 XYSCSS=422',yuvj444p:' C444 XYSCSS=444',
 yuv422p:' C422 XYSCSS=422',yuv444p:' C444 XYSCSS=444',yuva444p:' C444alpha XYSCSS=444',
 ...Object.fromEntries([9,10,12,14,16].flatMap(depth=>['420','422','444'].map(chroma=>[`yuv${chroma}p${depth}le`,` C${chroma}p${depth} XYSCSS=${chroma}P${depth}`])))
});
const int32=(value:bigint,label:string)=>{if(typeof value!=='bigint'||value< -2147483648n||value>2147483647n)throw new RangeError(`Invalid YUV4MPEG ${label}`);return value;};
/** yuv4_write_header: "YUV4MPEG2 W H F I A C..." with av_reduce(time_base.den, time_base.num, INT_MAX) and 0:1 SAR printed as 0:0. */
export function yuv4mpegHeader(stream:Yuv4mpegStream):string{
 const {width,height,timeBase,sampleAspectRatio}=stream;
 if(!Number.isInteger(width)||width<1||width>2147483647||!Number.isInteger(height)||height<1||height>2147483647)throw new RangeError('Invalid YUV4MPEG dimensions');
 if(timeBase.num<=0n||timeBase.den<=0n)throw new RangeError('Invalid YUV4MPEG stream time base');
 const rate=reduceBoundedRational(timeBase.den,timeBase.num,2147483647n),aspectn=int32(sampleAspectRatio.num,'sample aspect ratio');let aspectd=int32(sampleAspectRatio.den,'sample aspect ratio');
 if(aspectn===0n&&aspectd===1n)aspectd=0n;
 let colorrange=stream.colorRange===1?' XCOLORRANGE=LIMITED':stream.colorRange===2?' XCOLORRANGE=FULL':'';
 const inter=stream.fieldOrder===2||stream.fieldOrder===4?'t':stream.fieldOrder===3||stream.fieldOrder===5?'b':'p';
 let colorspace=colorspaces[stream.pixelFormat]??'';
 if(stream.pixelFormat==='yuv420p')colorspace=stream.chromaLocation===3?' C420paldv XYSCSS=420PALDV':stream.chromaLocation===1?' C420mpeg2 XYSCSS=420MPEG2':' C420jpeg XYSCSS=420JPEG';
 if(['yuvj420p','yuvj422p','yuvj444p'].includes(stream.pixelFormat))colorrange=' XCOLORRANGE=FULL';
 return `YUV4MPEG2 W${width} H${height} F${rate.num}:${rate.den} I${inter} A${aspectn}:${aspectd}${colorspace}${colorrange}\n`;
}
/** Y4M_FRAME_MAGIC plus newline, written before every packet. */
export const yuv4mpegFrameHeader:Uint8Array=new TextEncoder().encode('FRAME\n');
/** Wrapped-AVFrame payload of yuv4_write_packet: every component plane, rows of
 * AV_CEIL_RSHIFT(width) * step bytes read at the frame linesize, no padding. */
export function yuv4mpegFramePayload(frame:VideoFrameData,width:number,height:number):Uint8Array{
 const desc=Object.hasOwn(descriptors,frame.pixelFormat)?descriptors[frame.pixelFormat]:undefined;
 if(!desc)throw new RangeError(`Unsupported YUV4MPEG pixel format: ${frame.pixelFormat}`);
 if(frame.width!==width||frame.height!==height)throw new RangeError('YUV4MPEG frame dimensions differ from the stream (EINVAL)');
 const shapes=Array.from({length:desc.components},(_,k)=>{const chroma=desc.components>=3&&(k===1||k===2),w=chroma?-((-width)>>desc.log2ChromaW):width,h=chroma?-((-height)>>desc.log2ChromaH):height;return {rowBytes:w*desc.step,rows:h};});
 const result=new Uint8Array(shapes.reduce((sum,shape)=>sum+shape.rowBytes*shape.rows,0));let at=0;
 shapes.forEach((shape,k)=>{
  const plane=frame.planes[k],linesize=frame.linesizes[k];
  if(!(plane instanceof Uint8Array)||!Number.isInteger(linesize)||linesize!<shape.rowBytes||plane.length<(shape.rows-1)*linesize!+shape.rowBytes)throw new RangeError('Malformed YUV4MPEG frame plane');
  for(let row=0;row<shape.rows;row++){result.set(plane.subarray(row*linesize!,row*linesize!+shape.rowBytes),at);at+=shape.rowBytes;}
 });
 return result;
}
