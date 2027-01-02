// SPDX-License-Identifier: LGPL-2.1-or-later
// Targa, SGI, Sun Raster and PCX encoder settings for the declared rawvideo path, adapted from FFmpeg 9.0.2 at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8: the rle AVOption of targaenc.c, sgienc.c and sunrastenc.c (AV_OPT_TYPE_INT
// 0..1, parsed by libavutil/opt.c set_string_number), the encoder init checks, the packet each encode_frame allocates
// and the pixel format the filter graph negotiates for each encoder's CODEC_PIXFMTS (fftools/ffmpeg_filter.c and
// libavfilter/formats.c pick_format, probed on the pinned binary for every rawvideo layout). See
// ../NOTICE-IMAGE-CODEC-ENCODERS.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {ExpressionNumericProfile,MediaPacket,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import type {Option} from '@edge-ffmpeg/cli';
import {encodePcx,encodeSgi,encodeSunrast,encodeTarga,pcxPacketBytes,sgiPacketBytes,sunrastPacketBytes,targaPacketBytes} from '@edge-ffmpeg/avcodec';
import {parseAvOptionInt} from './video-codec-options.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
export type ImageCodecEncoder='targa'|'sgi'|'sunrast'|'pcx';
export const imageCodecEncoders:readonly ImageCodecEncoder[]=Object.freeze(['targa','sgi','sunrast','pcx']);
export const isImageCodecEncoder=(codec:string):codec is ImageCodecEncoder=>(imageCodecEncoders as readonly string[]).includes(codec);
/** The encoders' private option as a CLI output option. */
export const isImageCodecEncoderOption=(name:string)=>name==='-rle';
export interface ImageCodecEncoderSettings {readonly codec:ImageCodecEncoder;readonly rle:boolean}
/**
 * av_opt_set of -rle (AV_OPT_TYPE_INT 0..1, default 1, an expression over default/max/min/none/all) in command-line
 * order; out-of-range values fail with ERANGE (222) before the output is opened. pcxenc.c has no private options:
 * Native leaves -rle unused (a warning) there.
 */
export function parseImageCodecEncoderOptions(codec:ImageCodecEncoder,options:readonly Option[],profile:ExpressionNumericProfile):ImageCodecEncoderSettings{
 let rle=1;
 if(codec!=='pcx')for(const option of options)if(option.name==='-rle')rle=parseAvOptionInt(option.value??'',{default:1,max:1,min:0,none:0,all:-1},0,1,profile,'rle');
 return Object.freeze({codec,rle:rle!==0});
}
/**
 * The encoder pixel format the pinned build negotiates for a rawvideo (or filtered) format, or null where this port
 * has no verified pick (probed with -c:v <encoder> on the pinned binary; conversions ride the ported scaler).
 */
const TARGETS:Readonly<Record<ImageCodecEncoder,Readonly<Record<string,string>>>>={
 targa:{rgb24:'bgr24',bgr24:'bgr24',rgba:'bgra',bgra:'bgra',argb:'bgra',abgr:'bgra',rgb0:'bgr24',bgr0:'bgr24','0rgb':'bgr24','0bgr':'bgr24',gray:'gray',pal8:'pal8',rgb555le:'rgb555le',yuv420p:'bgr24',yuv422p:'bgr24',yuv444p:'bgr24',gbrp:'bgr24',nv12:'bgr24',nv21:'bgr24',yuva420p:'bgra',rgb565le:'bgr24',bgr565le:'bgr24',rgb48be:'bgr24',rgba64be:'bgra',ya8:'bgra',gray16be:'gray',gray16le:'gray',gray10le:'gray',monob:'rgb555le',monow:'rgb555le',rgb8:'rgb555le',bgr8:'rgb555le',rgb4_byte:'rgb555le',bgr4_byte:'rgb555le',rgb444le:'rgb555le',bgr555le:'rgb555le',rgb555be:'rgb555le'},
 sgi:{rgb24:'rgb24',bgr24:'rgb24',rgba:'rgba',bgra:'rgba',argb:'rgba',abgr:'rgba',rgb0:'rgb24',bgr0:'rgb24','0rgb':'rgb24','0bgr':'rgb24',gray:'gray',gray16be:'gray16be',gray16le:'gray16le',rgb48be:'rgb48be',rgba64be:'rgba64be',pal8:'rgb24',ya8:'rgba',yuv420p:'rgb24',yuv422p:'rgb24',yuv444p:'rgb24',gbrp:'rgb24',nv12:'rgb24',nv21:'rgb24',yuva420p:'rgba',rgb8:'rgb24',bgr8:'rgb24',rgb4_byte:'rgb24',bgr4_byte:'rgb24',rgb555le:'rgb24',rgb565le:'rgb24',monob:'gray',monow:'gray',bgr565le:'rgb24',rgb444le:'rgb24',bgr555le:'rgb24',rgb555be:'rgb24'},
 sunrast:{bgr24:'bgr24',rgb24:'bgr24',rgba:'bgr24',bgra:'bgr24',argb:'bgr24',abgr:'bgr24',rgb0:'bgr24',bgr0:'bgr24','0rgb':'bgr24','0bgr':'bgr24',gray:'gray',pal8:'pal8',monow:'monow',monob:'monow',yuv420p:'bgr24',yuv422p:'bgr24',yuv444p:'bgr24',gbrp:'bgr24',nv12:'bgr24',nv21:'bgr24',yuva420p:'bgr24',rgb8:'bgr24',bgr8:'bgr24',rgb4_byte:'bgr24',bgr4_byte:'bgr24',rgb555le:'bgr24',rgb565le:'bgr24',rgb48be:'bgr24',rgba64be:'bgr24',gray16be:'gray',gray16le:'gray',ya8:'gray',gray10le:'gray',bgr565le:'bgr24',rgb444le:'bgr24',bgr555le:'bgr24',rgb555be:'bgr24'},
 pcx:{rgb24:'rgb24',bgr24:'rgb24',rgba:'rgb24',bgra:'rgb24',argb:'rgb24',abgr:'rgb24',rgb0:'rgb24',bgr0:'rgb24','0rgb':'rgb24','0bgr':'rgb24',gray:'gray',pal8:'pal8',monob:'monob',monow:'monob',rgb8:'rgb8',bgr8:'bgr8',rgb4_byte:'rgb4_byte',bgr4_byte:'bgr4_byte',yuv420p:'rgb24',yuv422p:'rgb24',yuv444p:'rgb24',gbrp:'rgb24',nv12:'rgb24',nv21:'rgb24',yuva420p:'rgb24',rgb555le:'rgb24',rgb565le:'rgb24',rgb48be:'rgb24',rgba64be:'rgb24',gray16be:'gray',gray16le:'gray',ya8:'gray',gray10le:'gray',bgr565le:'rgb24',rgb444le:'rgb24',bgr555le:'rgb24',rgb555be:'rgb24'},
};
export function imageCodecEncoderTarget(codec:ImageCodecEncoder,format:string):string|null{
 const table=TARGETS[codec];
 return Object.hasOwn(table,format)?table[format]!:null;
}
/** The packet the encoder allocates for one picture (the budget check before the output opens). */
export function imageCodecPacketBytes(settings:ImageCodecEncoderSettings,pixelFormat:string,width:number,height:number):number{
 switch(settings.codec){
  case 'targa':return targaPacketBytes(pixelFormat,width,height);
  case 'sgi':return sgiPacketBytes(pixelFormat,width,height,settings.rle);
  case 'sunrast':return sunrastPacketBytes(pixelFormat,width,height,settings.rle);
  case 'pcx':return pcxPacketBytes(pixelFormat,width,height);
 }
}
/**
 * Plan-time refusals: the encoder init size checks (targa and pcx fail with EINVAL, sgi with INVALIDDATA, when the
 * encoder opens after the output exists) and pcxenc.c's read past odd rows (line_bytes is even: an odd visible row
 * takes one more byte per plane from the frame buffer, which is the next row of the rawvideo packet only for a frame
 * the rawvideo decoder wraps unconverted).
 */
export function refuseImageCodecEncode(settings:ImageCodecEncoderSettings,pixelFormat:string,width:number,height:number,direct:boolean):void{
 if(width>65535||height>65535)unsupported(`The ${settings.codec} encoder with pictures above 65535x65535 is not implemented (Native fails when it opens the encoder)`);
 if(settings.codec==='pcx'){
  const visible=pixelFormat==='monob'?(width+7)>>3:width;
  if(visible&1&&(!direct||pixelFormat==='pal8'||pixelFormat==='monob'))unsupported(`The pcx encoder with an odd ${pixelFormat} row size (${visible} bytes per plane) ${direct?'':'after conversion or filtering '}is not implemented: pcxenc.c encodes one byte per plane past each row from the frame buffer's padding`);
 }
}
/** One encoded picture for the synchronized pipeline (flags and clock of the rawvideo packet it replaces). */
export function encodeImageCodecPacket(picture:VideoFrameData,settings:ImageCodecEncoderSettings,options:{readonly sampleAspectRatio:Rational;readonly signal:AbortSignal;readonly rowTail?:boolean}):MediaPacket{
 let data:Uint8Array;
 switch(settings.codec){
  case 'targa':data=encodeTarga(picture,{rle:settings.rle,signal:options.signal});break;
  case 'sgi':data=encodeSgi(picture,{rle:settings.rle,signal:options.signal});break;
  case 'sunrast':data=encodeSunrast(picture,{rle:settings.rle,signal:options.signal});break;
  case 'pcx':{
   // A wrapped rawvideo frame: the bytes past each row are the next row's, then the zeroed packet padding.
   let frame=picture;
   if(options.rowTail){const source=picture.planes[0]!,padded=new Uint8Array(source.length+64);padded.set(source);frame={...picture,planes:[padded,...picture.planes.slice(1)]};}
   data=encodePcx(frame,{sampleAspectRatio:options.sampleAspectRatio,signal:options.signal});
   break;
  }
 }
 const pts=picture.pts;
 return {streamIndex:0,data,pts:pts?pts.value:null,dts:pts?pts.value:null,duration:1n,timeBase:pts?{...pts.timeBase}:{num:1n,den:25n},flags:1};
}
