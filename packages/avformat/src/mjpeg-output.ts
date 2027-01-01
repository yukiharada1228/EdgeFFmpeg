// SPDX-License-Identifier: LGPL-2.1-or-later
// MJPEG encoder options and output negotiation for the declared rawvideo path: the -q/-qscale per-stream double
// of fftools/ffmpeg_mux_init.c (AV_CODEC_FLAG_QSCALE, global_quality = FF_QP2LAMBDA * qscale), the qmin/qmax/dct
// AVCodecContext options (libavcodec/options_table.h) with the ff_mpv_encode_init qmin/qmax check, the mjpeg
// encoder's huffman and force_duplicated_matrix AVOptions (libavcodec/mjpegenc.c), the fdctdsp selection of
// libavcodec/fdctdsp.c and aarch64/fdctdsp_init_aarch64.c, and the JPEG-only color range mjpeg_get_supported_config
// advertises at the default strictness, which makes the filter graph convert limited-range YUV to full range.
// See ../NOTICE-MJPEG.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import type {Option} from '@edge-ffmpeg/cli';
import {ffQp2Lambda,mjpegQscale,mjpegEncoderPixelFormats} from '@edge-ffmpeg/avcodec';
import type {MjpegForwardDct,MjpegHuffman} from '@edge-ffmpeg/avcodec';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {parseAvOptionInt} from './video-codec-options.js';
import {parseBoolean} from './image2-output.js';
import {videoOptionMatches} from './video-output/stream-option.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const invalid=(message:string,exitCode=234):never=>{throw new ExecutionError('invalid-arguments',message,{exitCode});};
export interface MjpegOutputSettings {
 readonly qscale:number;readonly huffman:MjpegHuffman;readonly fdct:MjpegForwardDct;readonly forceDuplicatedMatrix:boolean;
}
const specifiers=['',':v',':v:0',':0'];
/** Output options this module consumes (with their video stream specifiers). */
export function isMjpegEncoderOption(name:string):boolean{
 const colon=name.indexOf(':'),base=colon<0?name:name.slice(0,colon);
 return ['-q','-qscale','-qmin','-qmax','-huffman','-force_duplicated_matrix','-dct'].includes(base);
}
/** parse_number(OPT_TYPE_DOUBLE) for -q: plain decimal numbers; other av_strtod spellings are refused. */
function parseQscale(name:string,text:string):number{
 if(/^[ \t\n\v\f\r]*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text))return Number(text.trim());
 if(/^[ \t\n\v\f\r]*[+-]?(?:\d|\.\d|0[xX]|inf|nan)/i.test(text))return unsupported(`-${name} values with av_strtod suffixes, hexadecimal or non-finite spellings are not implemented`);
 return invalid(`Expected number for ${name} but found: ${text}`);
}
/**
 * Reads the MJPEG encoder options of one output (the last value of each option that applies to the single
 * video stream) and refuses what is not ported before any output is opened.
 */
export function parseMjpegEncoderOptions(options:readonly Option[],arithmetic:PixelArithmetic,profile:ExpressionNumericProfile):MjpegOutputSettings{
 if(arithmetic==='x86_64')unsupported('The mjpeg encoder on the linux-x64 profile is not implemented: its SSE2 forward DCT and quantizer are not ported (use -cpuflags 0 for the C path)');
 let qscale:number|null=null,qmin=2,qmax=31,huffman:MjpegHuffman='optimal',dct=0,forceDuplicatedMatrix=false;
 for(const option of options){
  if(!isMjpegEncoderOption(option.name))continue;
  const colon=option.name.indexOf(':'),base=colon<0?option.name:option.name.slice(0,colon),suffix=colon<0?'':option.name.slice(colon);
  if(!specifiers.includes(suffix)){
   let applies=false;try{applies=videoOptionMatches(option.name);}catch{unsupported(`Unsupported stream specifier in ${option.name}`);}
   if(applies)unsupported(`Unsupported stream specifier in ${option.name}`);
   continue;
  }
  const text=option.value??'';
  if(base==='-q'||base==='-qscale')qscale=parseQscale(option.name.slice(1),text);
  else if(base==='-qmin')qmin=parseAvOptionInt(text,{default:2,max:69,min:-1,none:0,all:-1},-1,69,profile,'qmin');
  else if(base==='-qmax')qmax=parseAvOptionInt(text,{default:31,max:1024,min:-1,none:0,all:-1},-1,1024,profile,'qmax');
  else if(base==='-huffman')huffman=parseAvOptionInt(text,{default:0,optimal:1,max:1,min:0,none:0,all:-1},0,1,profile,'huffman')===1?'optimal':'default';
  else if(base==='-force_duplicated_matrix')forceDuplicatedMatrix=parseBoolean('force_duplicated_matrix',text);
  else if(base==='-dct')dct=parseAvOptionInt(text,{auto:0,fastint:1,int:2,mmx:3,altivec:5,faan:6,neon:7,default:0,max:2147483647,min:0,none:0,all:-1},0,2147483647,profile,'dct');
 }
 if(qscale===null||qscale<0)unsupported('The mjpeg encoder without a fixed quantizer is not implemented: the mpegvideo rate control (b=200k) is not ported; pass -q:v N (2-31)');
 const globalQuality=Math.trunc(ffQp2Lambda*qscale!);
 if(!Number.isSafeInteger(globalQuality)||globalQuality>2147483647)unsupported('mjpeg encoder -q:v values beyond the int range are not implemented');
 // ff_mpv_encode_init: "qmin and or qmax are invalid, they must be 0 < min <= max" fails avcodec_open2 (Native leaves an empty output file).
 if(qmin>qmax||qmin<=0)invalid('qmin and or qmax are invalid, they must be 0 < min <= max');
 if(dct===1||dct===6)unsupported(`The ${dct===1?'fastint (ff_fdct_ifast)':'faan (ff_faandct)'} forward DCT is not implemented; use -dct auto or -dct int`);
 // fdctdsp.c: dct_algo int/mmx/altivec/unknown take ff_jpeg_fdct_islow_8; the AArch64 init replaces auto and neon with ff_fdct_neon when NEON is available.
 const fdct:MjpegForwardDct=arithmetic==='aarch64'&&(dct===0||dct===7)?'neon':'islow';
 return Object.freeze({qscale:mjpegQscale(globalQuality,qmin,qmax),huffman,fdct,forceDuplicatedMatrix});
}
/**
 * Pixel format negotiation of the mjpeg encoder for 8-bit planar YUV input: the input format is kept (its yuvj
 * or yuv name; -pix_fmt may rename it to the other family of the same storage) and limited or unspecified
 * range input is converted to full range. Returns the encoder format and whether the samples are range converted.
 */
export function negotiateMjpegPixelFormat(input:string,requested:string|null):{readonly pixelFormat:string;readonly rangeConvert:boolean}{
 const storage=(format:string)=>format.replace(/^yuvj/,'yuv');
 if(!mjpegEncoderPixelFormats.includes(input))unsupported(`The mjpeg encoder with ${input} input is not implemented; implemented inputs: ${mjpegEncoderPixelFormats.join(', ')}`);
 const output=requested??input;
 if(!mjpegEncoderPixelFormats.includes(output))unsupported(`The mjpeg encoder with -pix_fmt ${output} is not implemented (it takes ${mjpegEncoderPixelFormats.join(', ')})`);
 if(storage(output)!==storage(input))unsupported(`The mjpeg encoder with a ${input} to ${output} chroma conversion is not implemented`);
 return {pixelFormat:output,rangeConvert:!input.startsWith('yuvj')};
}
