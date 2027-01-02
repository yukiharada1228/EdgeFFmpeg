// SPDX-License-Identifier: LGPL-2.1-or-later
// Pixel-format descriptors and extradata fields used by pinned huffyuvenc.c
// encode_init and huffyuvdec.c decode_init, limited to 8-bit layouts with
// frame storage in this repository. See NOTICE-HUFFYUV.
import {HuffyuvError} from './huffman.js';

export type HuffyuvCodec='huffyuv'|'ffvhuff';
export type HuffyuvPredictor=0|1|2;
export const HUFFYUV_LEFT=0,HUFFYUV_PLANE=1,HUFFYUV_MEDIAN=2;

/** The av_pix_fmt_desc facts that huffyuv consults. */
export interface HuffyuvFormatInfo {
 readonly pixelFormat:string;
 /** 2 = legacy interleaved bitstream (bitstream_bpp 12/16/24/32), 3 = planar. */
 readonly version:2|3;
 readonly bitstreamBpp:0|12|16|24|32;
 readonly yuv:boolean;readonly chroma:boolean;readonly alpha:boolean;
 readonly chromaHShift:number;readonly chromaVShift:number;
 /** bitstream_bpp >= 24 && !yuv && !planar. */
 readonly decorrelate:boolean;
}
const table:Readonly<Record<string,HuffyuvFormatInfo>>={
 yuv420p:{pixelFormat:'yuv420p',version:2,bitstreamBpp:12,yuv:true,chroma:true,alpha:false,chromaHShift:1,chromaVShift:1,decorrelate:false},
 yuv422p:{pixelFormat:'yuv422p',version:2,bitstreamBpp:16,yuv:true,chroma:true,alpha:false,chromaHShift:1,chromaVShift:0,decorrelate:false},
 rgb24:{pixelFormat:'rgb24',version:2,bitstreamBpp:24,yuv:false,chroma:true,alpha:false,chromaHShift:0,chromaVShift:0,decorrelate:true},
 bgra:{pixelFormat:'bgra',version:2,bitstreamBpp:32,yuv:false,chroma:true,alpha:true,chromaHShift:0,chromaVShift:0,decorrelate:true},
 yuv444p:{pixelFormat:'yuv444p',version:3,bitstreamBpp:0,yuv:true,chroma:true,alpha:false,chromaHShift:0,chromaVShift:0,decorrelate:false},
 gray:{pixelFormat:'gray',version:3,bitstreamBpp:0,yuv:false,chroma:false,alpha:false,chromaHShift:0,chromaVShift:0,decorrelate:false},
 gbrp:{pixelFormat:'gbrp',version:3,bitstreamBpp:0,yuv:false,chroma:true,alpha:false,chromaHShift:0,chromaVShift:0,decorrelate:false},
 yuva420p:{pixelFormat:'yuva420p',version:3,bitstreamBpp:0,yuv:true,chroma:true,alpha:true,chromaHShift:1,chromaVShift:1,decorrelate:false},
};
/** CODEC_PIXFMTS of the two encoders, in their declared order. */
const encoderFormats:Readonly<Record<HuffyuvCodec,readonly string[]>>={
 huffyuv:['yuv422p','rgb24','bgra'],
 ffvhuff:['yuv420p','yuv422p','yuv444p','yuv411p','yuv410p','yuv440p','gbrp','gbrp9le','gbrp10le','gbrp12le','gbrp14le','gbrp16le','gray','gray16le','yuva420p','yuva422p','yuva444p','gbrap','yuv420p9le','yuv420p10le','yuv420p12le','yuv420p14le','yuv420p16le','yuv422p9le','yuv422p10le','yuv422p12le','yuv422p14le','yuv422p16le','yuv444p9le','yuv444p10le','yuv444p12le','yuv444p14le','yuv444p16le','yuva420p9le','yuva420p10le','yuva420p16le','yuva422p9le','yuva422p10le','yuva422p16le','yuva444p9le','yuva444p10le','yuva444p16le','rgb24','bgra'],
};
const highDepth=/(9|10|12|14|16)le$/;
export function huffyuvEncoderFormats(codec:HuffyuvCodec):readonly string[]{return encoderFormats[codec];}
/** Resolve an encoder input format, refusing formats outside the implemented 8-bit scope explicitly. */
export function huffyuvEncoderFormat(codec:HuffyuvCodec,pixelFormat:string):HuffyuvFormatInfo{
 const name=pixelFormat==='gray8'?'gray':pixelFormat;
 if(!encoderFormats[codec].includes(name))throw new HuffyuvError('unsupported',`The ${codec} encoder does not accept pixel format ${pixelFormat}; automatic conversion is not implemented`);
 if(highDepth.test(name))throw new HuffyuvError('unsupported',`High bit depth ${codec} encoding (${name}) is not implemented`);
 const info=table[name];
 if(!info)throw new HuffyuvError('unsupported',`The ${codec} ${name} layout is not implemented in this runtime`);
 return info;
}
export function huffyuvFormatInfo(pixelFormat:string):HuffyuvFormatInfo|undefined{return table[pixelFormat];}
/** bits_per_coded_sample the encoder reports (0 for the planar version 3 formats). */
export function huffyuvBitsPerCodedSample(info:HuffyuvFormatInfo):number{return info.bitstreamBpp;}
