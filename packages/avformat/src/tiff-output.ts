// SPDX-License-Identifier: LGPL-2.1-or-later
// TIFF encoder settings for the declared rawvideo path, adapted from FFmpeg 9.0.2 at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8: the tiffenc.c AVOptions (dpi, compression_algo and its constants, parsed by
// libavutil/opt.c set_string_number), encode_init's deflate refusal without zlib, and the pixel format the filter graph
// negotiates for the encoder's CODEC_PIXFMTS (probed on the pinned binary). See ../NOTICE-TIFF-ENCODER.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import type {Option} from '@edge-ffmpeg/cli';
import type {TiffCompression} from '@edge-ffmpeg/avcodec';
import {parseAvOptionInt} from './video-codec-options.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** The tiffenc.c private options as CLI output options. */
export const isTiffEncoderOption=(name:string)=>name==='-compression_algo'||name==='-dpi';
export interface TiffEncoderSettings {readonly compression:TiffCompression;readonly dpi:number}
const COMPRESSION:Readonly<Record<string,number>>={packbits:32773,raw:1,lzw:5,deflate:32946};
/**
 * av_opt_set of -compression_algo (AV_OPT_TYPE_INT 1..32946: a unit constant by name, else an expression over the
 * constants and default/max/min/none/all) and -dpi (1..65536), in command-line order. Out-of-range values fail with
 * ERANGE (222) before the output is opened, as Native's encoder option check does. deflate and values other than
 * raw/packbits/lzw are refused: the reference build has no zlib (encode_init fails with ENOSYS) and other values fail
 * in encode_strip.
 */
export function parseTiffEncoderOptions(options:readonly Option[],profile:ExpressionNumericProfile):TiffEncoderSettings{
 let compression=32773,dpi=72;
 for(const option of options){
  const text=option.value??'';
  if(option.name==='-compression_algo')compression=Object.hasOwn(COMPRESSION,text)?COMPRESSION[text]!:parseAvOptionInt(text,{...COMPRESSION,default:32773,max:32946,min:1,none:0,all:-1},1,32946,profile,'compression_algo');
  else if(option.name==='-dpi')dpi=parseAvOptionInt(text,{default:72,max:65536,min:1,none:0,all:-1},1,65536,profile,'dpi');
 }
 if(compression===32946)unsupported('TIFF deflate compression is not implemented: the pinned reference build has no zlib (its encoder fails with "Deflate compression needs zlib compiled in")');
 const named=compression===1?'raw':compression===5?'lzw':compression===32773?'packbits':null;
 if(named===null)return unsupported(`TIFF compression_algo ${compression} is not implemented (Native's encoder fails with "Unsupported compression method"); use raw, packbits or lzw`);
 return Object.freeze({compression:named,dpi});
}
/**
 * The encoder pixel format the pinned build negotiates for a rawvideo (or filtered) format, and whether it is the
 * little-endian twin of a big-endian 16-bit layout (which the encoder byte-swaps itself); null where no pick is known.
 */
export function tiffEncoderTarget(format:string):{readonly pixelFormat:string;readonly swap16:boolean}|null{
 const swap:Record<string,string>={rgb48be:'rgb48le',rgba64be:'rgba64le',ya16be:'ya16le',gray16be:'gray16le'};
 if(Object.hasOwn(swap,format))return {pixelFormat:swap[format]!,swap16:true};
 if(['rgb24','pal8','rgba','gray','ya8','gray16le','monob','monow','yuv420p','yuv422p','yuv444p'].includes(format))return {pixelFormat:format,swap16:false};
 if(['bgr24','rgb0','bgr0','0rgb','0bgr','rgb8','bgr8','rgb4_byte','bgr4_byte','gbrp'].includes(format)||/^(rgb|bgr)(444|555|565)(le|be)$/.test(format))return {pixelFormat:'rgb24',swap16:false};
 if(['bgra','argb','abgr','yuva420p'].includes(format))return {pixelFormat:'rgba',swap16:false};
 if(['nv12','nv21'].includes(format))return {pixelFormat:'yuv420p',swap16:false};
 if(format==='gray10le')return {pixelFormat:'gray16le',swap16:false};
 return null;
}
/** The packet encode_frame allocates: height * bytes_per_row * 2 + height * 4 + FF_INPUT_BUFFER_MIN_SIZE. */
export function tiffPacketBytes(pixelFormat:string,width:number,height:number):number{
 const bpp:Record<string,number>={rgb24:24,rgb48le:48,pal8:8,rgba:32,rgba64le:64,gray:8,ya8:16,gray16le:16,ya16le:32,monob:1,monow:1,yuv420p:12,yuv422p:16,yuv444p:24};
 const shift:Record<string,readonly [number,number]>={yuv420p:[1,1],yuv422p:[1,0]};
 const bits=bpp[pixelFormat];if(bits===undefined)return Number.POSITIVE_INFINITY;
 const [sh,sv]=shift[pixelFormat]??[0,0],rowBytes=((Math.floor((width-1)/(1<<sh))+1)*bits*(1<<sh)*(1<<sv)+7)>>3;
 return height*rowBytes*2+height*4+16384;
}
