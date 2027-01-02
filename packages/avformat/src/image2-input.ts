// SPDX-License-Identifier: LGPL-2.1-or-later
// image2 file-sequence input (libavformat/img2dec.c ff_image2_demuxer, see @edge-ffmpeg/containers image2-demux)
// decoded to rawvideo/framecrc/framemd5 or stream copied to framecrc/framemd5/rawvideo/image2pipe. Demuxer
// AVOptions follow libavutil/opt.c set_string_number/set_string_bool (the img2dec.c ff_img_options table), the
// fftools/ffmpeg_dec.c error policy (-xerror, the float32 max_error_rate check), the demux error ending of
// fftools/ffmpeg_demux.c (status 0, or the open errno under -xerror), "Output file does not contain any stream"
// when no packet reaches find_stream_info, and the ffmpeg_enc.c CFR/VFR synchronisation of the image2pipe clock.
// See ../NOTICE-IMAGE2-DEMUX.
import {ExecutionError,InputNotFoundError,PathNotDirectoryError,PermissionDeniedError} from '@edge-ffmpeg/core';
import type {BackendContext,ExecutionBackend,ReadHandle,VirtualFileSystem} from '@edge-ffmpeg/core';
import type {ExpressionNumericProfile,MediaPacket,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {parseVideoFrameRate,pixelLayout} from '@edge-ffmpeg/avutil';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import type {BmpOptions,MjpegPixelFormat,PnmCodec,PnmCodecState} from '@edge-ffmpeg/avcodec';
import type {ImageCodecDecoder,ImageCodecPicture,TiffPicture,WebpCodecContext} from '@edge-ffmpeg/avcodec';
import {ImageCodecBudgetError,ImageCodecDecodeError,ImageCodecUnsupportedError,createDpxDecoder,createPcxDecoder,createSgiDecoder,createSunrastDecoder,createTargaDecoder,imageCodecPlaneRows} from '@edge-ffmpeg/avcodec';
import {TiffBudgetError,TiffDecodeError,TiffUnsupportedError,createTiffDecoder,inspectMjpegExif,tiffPlaneRows,BmpError,GifDecodeError,GifResourceError,MjpegError,MjpegUnsupportedError,PnmError,PnmUnsupportedError,QoiError,WebpBudgetError,WebpDecodeError,WebpUnsupportedError,createGifDecoder,createMjpegDecoder,decodeBmp,decodePnm,probeBmpHeader,decodeQoi,decodeWebp,mjpegPlaneLayout,pnmPlaneLayout} from '@edge-ffmpeg/avcodec';
import {ImagePipeError,imagePipePackets} from '@edge-ffmpeg/containers';
import type {ImagePipeCodec} from '@edge-ffmpeg/containers';
import {Image2DemuxError,Image2OpenError,Image2ResourceError,TiffPipeError,tiffPipePackets,WebpPipeError,ffmpegReferenceMuxerSoftware,frameCrcChecksum,frameHashListing,image2DemuxerCodec,image2NumberTest,image2Packets,image2PatternWidth,image2MaxPatternWidth,image2UnopenedProbeScore,readImage2Header,webpPipePackets} from '@edge-ffmpeg/containers';
import type {Image2DemuxOptions,Image2DemuxSource,Image2Packet,Image2PatternType} from '@edge-ffmpeg/containers';
import {parseNativeFloatOption} from './native-float-option.js';
import {parseAvOptionInt} from './video-codec-options.js';
import {parseBoolean} from './image2-output.js';
import {resolveVideoOutputOptions} from './video-output/option-order.js';
import {videoOptionMatches} from './video-output/stream-option.js';
import {videoSampleAspect} from './video-output/aspect.js';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {createVideoEncoderSync} from './video-output/sync.js';
import {bmpDecodeErrorExit,recoverableBmpDecodeError} from './bmp-stream.js';
import {qoiNativeHeader} from './qoi-decode-errors.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const INT_MAX=2147483647,INT_MIN=-2147483648;
const codecOption=(name:string)=>/^-((c|codec)(:v(:0)?|:0)?|vcodec)$/.test(name);
const lastFormat=(options:readonly Option[])=>options.filter(option=>option.name==='-f').at(-1)?.value??null;
/** Decoders of the pinned reference build this route drives (img2.c tags, LJPEG folded into MJPEG; gif only by -c:v). */
export const image2InputCodecs:readonly string[]=Object.freeze(['bmp','mjpeg','ppm','pgm','pgmyuv','pbm','pam','qoi','gif','webp','tiff','targa','sgi','sunrast','pcx','dpx']);
/** Codecs whose image2 tags name a decoder the pinned reference build lacks. */
const absentDecoders:readonly string[]=Object.freeze(['png','jpegxl','jpeg2000','ljpeg','mpeg1video','mpeg2video','mpeg4','svg','radiance_hdr','vbn','jpegxs']);
/**
 * One image2 input: -f image2, or no -f and a URL img_read_probe claims before any file is opened (a numbered
 * pattern or glob characters with an image extension). A declared JPEG file without a pattern stays with the
 * JPEG route (single-image mode of the same demuxer).
 */
export function wantsImage2Input(command:ParsedCommand):boolean{
 const image2=(file:ParsedCommand['inputs'][number])=>{const format=lastFormat(file.options);return format==='image2'||format===null&&image2UnopenedProbeScore(file.url)>25;};
 if(!command.inputs.some(image2))return false;
 if(command.inputs.length!==1)unsupported('image2 input is implemented for single-input commands only');
 const input=command.inputs[0]!;
 const codec=input.options.filter(option=>codecOption(option.name)).at(-1)?.value??image2DemuxerCodec(input.url);
 // The JPEG route already ports the one-file image2 mode (PT_NONE after the failed sequence search) with filters and the mjpeg encoder.
 if(codec==='mjpeg'&&!image2NumberTest(input.url)&&!/[*?{]/.test(input.url)&&lastFormat(input.options)==='image2'&&!input.options.some(option=>['-loop','-start_number','-start_number_range','-pattern_type','-ts_from_file','-frame_size','-export_path_metadata'].includes(option.name)))return false;
 return true;
}
class Image2Failure extends ExecutionError {constructor(code:string,message:string,exitCode:number,readonly publishedOutputs:readonly string[]=[]){super(code,message,{exitCode});}}
/** A decoded picture with the decoder context fields it set: the sample aspect ratio and (mjpeg) the profile name. */
export type Image2DecodeOutcome={readonly frame:VideoFrameData;readonly sar:Rational;readonly profile?:string};
type DecodeOutcome=Image2DecodeOutcome;
/** A recoverable decoder rejection (avcodec_send_packet failure) with the status -xerror ends with. */
export class RejectedPacket extends Error {constructor(readonly exitCode:number,readonly nativeMessage='Invalid data found when processing input'){super(nativeMessage);}}
/** AVERROR_EOF from the decode callback: decoding ends without an error (gifdec.c). */
export class DecoderEnded extends Error {}
export interface ImageDecoder {
 decode(packet:MediaPacket):DecodeOutcome;
 /**
  * The stream parameters the codec context holds after failed packets (what avformat_find_stream_info reports and
  * the CLI's filter graph falls back to at EOF when no picture decoded), or null when they are incomplete.
  */
 fallback?():{readonly width:number;readonly height:number;readonly pixelFormat:string;readonly sar?:Rational}|null;
 /**
  * True when the codec context holds a pixel format but no valid size after failed packets (tiff.c sets pix_fmt before
  * ff_set_dimensions): the CLI's filter graph then fails at EOF ("Invalid size 0x0", EINVAL).
  */
 formatOnly?():boolean;
 /** av_image_copy_to_buffer(..., align 1) rows of a decoded frame: [row bytes, rows] per plane. */
 rows(frame:VideoFrameData):readonly (readonly [number,number])[];
}
const ZERO_SAR:Rational=Object.freeze({num:0n,den:1n});
const layoutRows=(frame:VideoFrameData)=>pixelLayout(frame.pixelFormat,frame.width,frame.height).planes.map(plane=>[plane.rowBytes,plane.height] as const);
export interface DecoderSettings {
 readonly maxFrameBytes:number;readonly maxPacketBytes:number;readonly maxResidentBytes:number;readonly bmpRleLineAlignment:NonNullable<BmpOptions['rleLineAlignment']>;readonly idctNeon:boolean;readonly autorotate:boolean;readonly signal:AbortSignal;
 /** The errno numbering of the reference build (ENOSYS is 78 on darwin, 38 on Linux). */
 readonly numericProfile?:ExpressionNumericProfile;
 /** Stream copy: only the codec parameters of decoded pictures are used (avformat_find_stream_info decodes with one thread). */
 readonly streamCopy?:boolean;
}
export function createImageDecoder(codec:string,settings:DecoderSettings):ImageDecoder{
 const {signal}=settings,limits={maxFrameBytes:settings.maxFrameBytes,maxPacketBytes:settings.maxPacketBytes,signal};
 const budget=(error:unknown):never=>{throw new ExecutionError('resource-budget',error instanceof Error?error.message:String(error));};
 switch(codec){
  case 'bmp':{
   // bmp_decode_frame: ff_set_dimensions (zero on failure, leaving pix_fmt), then pix_fmt reset and assigned.
   const codecContext:{width:number;height:number;pixelFormat:string|null}={width:0,height:0,pixelFormat:null};
   return {decode(packet){
   try{return {frame:decodeBmp(packet,{...limits,rleLineAlignment:settings.bmpRleLineAlignment}),sar:ZERO_SAR};}
   catch(error){
    if(recoverableBmpDecodeError(error)){
     const header=packet.data.length<=settings.maxPacketBytes?probeBmpHeader(packet,{maxPacketBytes:settings.maxPacketBytes,signal}):null;
     if(header?.dimensionsUpdated){codecContext.width=header.width;codecContext.height=header.height;if(header.width>0)codecContext.pixelFormat=header.pixelFormat;}
     throw new RejectedPacket(bmpDecodeErrorExit(error,packet.data));
    }
    if(error instanceof BmpError)budget(error);throw error;
   }
  },rows:layoutRows,fallback(){
   const {width,height,pixelFormat}=codecContext;
   return width>0&&height>0&&pixelFormat!==null?{width,height,pixelFormat}:null;
  }};}
  case 'ppm':case 'pgm':case 'pgmyuv':case 'pbm':case 'pam':{
   // ff_pnm_decode_header writes pix_fmt and the dimensions into the codec context before a packet can fail.
   const codecContext:PnmCodecState={pixelFormat:null,width:0,height:0};
   return {decode(packet){
   try{return {frame:decodePnm(packet,codec as PnmCodec,limits,codecContext),sar:ZERO_SAR};}
   catch(error){if(error instanceof PnmUnsupportedError)unsupported(error.message);if(error instanceof PnmError&&!error.message.includes('budget'))throw new RejectedPacket(183);if(error instanceof PnmError)budget(error);throw error;}
  },rows:frame=>pnmPlaneLayout(frame.pixelFormat,frame.width,frame.height).map(plane=>[plane.rowBytes,plane.rows] as const),fallback(){
   const {width,height,pixelFormat}=codecContext;
   return width>0&&height>0&&pixelFormat!==null?{width,height,pixelFormat}:null;
  }};}
  case 'qoi':return {decode(packet){
   // qoi_decode_frame's own rejections (size, color space, ff_set_dimensions, channels) are decode errors.
   const state=qoiNativeHeader(packet.data);if(!state.valid)throw new RejectedPacket(state.errorExitCode);
   try{return {frame:decodeQoi(packet,{...limits,maxResidentBytes:settings.maxResidentBytes,nativeFraming:true}),sar:ZERO_SAR};}
   catch(error){
    if(error instanceof QoiError&&/budget/.test(error.message))budget(error);
    // A raster that ends early decodes "successfully" in Native, leaving the rest of the pooled buffer as it was.
    if(error instanceof QoiError)unsupported(`A truncated QOI picture (${error.message}; Native leaves the undecoded pixels of its pooled frame buffer) is not implemented`);
    throw error;
   }
  },rows:layoutRows};
  case 'gif':{
   const decoder=createGifDecoder({maxFrameBytes:settings.maxFrameBytes,signal});
   const EXIT={EPERM:255,EINVAL:234,INVALIDDATA:183} as const;
   return {decode(packet){
    try{const frame=decoder.decode(packet);return {frame,sar:decoder.sampleAspectRatio??ZERO_SAR};}
    catch(error){
     if(error instanceof GifResourceError)budget(error);
     if(!(error instanceof GifDecodeError))throw error;
     if(error.code==='EOF')throw new DecoderEnded();
     throw new RejectedPacket(EXIT[error.code],error.nativeMessage);
    }
   },rows:layoutRows,fallback(){
    // gif_decode_init sets AV_PIX_FMT_RGB32 once; a keyframe header sets the screen size and aspect before failing.
    const {width,height}=decoder;
    return width>0&&height>0?{width,height,pixelFormat:'bgra',sar:decoder.sampleAspectRatio??ZERO_SAR}:null;
   }};
  }
  case 'mjpeg':{
   const decoder=createMjpegDecoder({idct:settings.idctNeon?'neon':'c',maxFrameBytes:settings.maxFrameBytes,signal});
   return {decode(packet){
    let result;
    try{result=decoder.decode(packet.data);}
    catch(error){if(error instanceof MjpegUnsupportedError)unsupported(error.message);if(error instanceof RangeError&&error.message.includes('budget'))budget(error);if(error instanceof MjpegError)throw new RejectedPacket(183);throw error;}
    const {info,frame}=result;
    if(settings.autorotate&&info.exif&&(info.exif.uncertain||info.exif.orientation!==null&&info.exif.orientation!==1))unsupported('JPEG input with an EXIF orientation (which the CLI autorotates) is not implemented; pass -noautorotate to keep the stored orientation');
    if(!info.complete&&frame.metadata.pictureReused===true)unsupported('A partially decoded JPEG picture after the first one (its undecoded area shows a reused frame buffer) is not implemented');
    return {frame,sar:info.sampleAspectRatio as Rational,profile:info.profile==='baseline'?'Baseline':'Sequential'};
   },rows:frame=>mjpegPlaneLayout(frame.pixelFormat as MjpegPixelFormat,frame.width,frame.height).map(plane=>[plane.width,plane.height] as const)};
  }
  case 'webp':{
   const codecContext:WebpCodecContext={width:0,height:0,pixelFormat:null};
   return {decode(packet){
   // webp.c: every packet is a whole RIFF file; the picture is yuv420p/yuva420p (VP8) or argb (VP8L).
   let picture;
   try{picture=decodeWebp(packet.data,{maxPixels:Math.max(1,Math.floor(settings.maxFrameBytes/4)),arithmetic:settings.idctNeon?'neon':'c',signal,context:codecContext});}
   catch(error){
    if(error instanceof WebpUnsupportedError)unsupported(error.message);
    if(error instanceof WebpBudgetError)budget(error);
    if(error instanceof WebpDecodeError)throw new RejectedPacket(error.exitCode,error.status==='EINVAL'?'Invalid argument':'Invalid data found when processing input');
    throw error;
   }
   const frame:VideoFrameData={width:picture.width,height:picture.height,pixelFormat:picture.pixelFormat,planes:[...picture.planes],linesizes:[...picture.linesizes],pts:packet.pts===null?null:{value:packet.pts,timeBase:packet.timeBase},metadata:{}};
   return {frame,sar:ZERO_SAR};
  },rows:layoutRows,fallback(){
   const {width,height,pixelFormat}=codecContext;
   return width>0&&height>0&&pixelFormat!==null?{width,height,pixelFormat}:null;
  }};}
  case 'tiff':return createTiffImageDecoder(settings,limits.maxFrameBytes,budget);
  case 'targa':case 'sgi':case 'sunrast':case 'pcx':case 'dpx':return createStillImageDecoder(codec,settings,budget);
  default:return unsupported(`image2 input with the ${codec} decoder is not implemented`);
 }
}
/** The outcome of one TIFF packet, comparable between the stateful decoder and a fresh one. */
type TiffOutcome={readonly picture:TiffPicture}|{readonly error:unknown};
function sameTiffOutcome(a:TiffOutcome,b:TiffOutcome):boolean{
 if('error' in a||'error' in b){
  if(!('error' in a)||!('error' in b))return false;
  const x=a.error,y=b.error;
  return x instanceof TiffDecodeError&&y instanceof TiffDecodeError?x.status===y.status:x instanceof Error&&y instanceof Error&&x.constructor===y.constructor&&x.message===y.message;
 }
 const p=a.picture,q=b.picture;
 if(p.width!==q.width||p.height!==q.height||p.pixelFormat!==q.pixelFormat||p.complete!==q.complete||p.sampleAspectRatio.num!==q.sampleAspectRatio.num||p.sampleAspectRatio.den!==q.sampleAspectRatio.den)return false;
 const rows=tiffPlaneRows(p.pixelFormat,p.width,p.height);
 return rows.every(([bytes,count],index)=>{for(let y=0;y<count;y++){const r=p.planes[index]!.subarray(y*p.linesizes[index]!,y*p.linesizes[index]!+bytes),s=q.planes[index]!.subarray(y*q.linesizes[index]!,y*q.linesizes[index]!+bytes);for(let x=0;x<bytes;x++)if(r[x]!==s[x])return false;}return true;});
}
/**
 * tiff.c through the image2 pipeline. TiffContext keeps most tag values (palette, planar configuration, strip and
 * tile fields, resolution...) across packets, and with Native's frame threads each thread keeps its own copy, so a
 * picture after the first is accepted only when a fresh decoder gives the same outcome. Rows a picture does not write
 * keep the pooled frame buffer's content, which is zero only for the first picture.
 */
function createTiffImageDecoder(settings:DecoderSettings,maxFrameBytes:number,budget:(error:unknown)=>never):ImageDecoder{
 const {signal}=settings,decoder=createTiffDecoder({maxFrameBytes,signal});
 const ENOSYS=settings.numericProfile==='linux-x64'?218:178;
 let index=0,paletteEntries=0;
 const run=(target:ReturnType<typeof createTiffDecoder>,data:Uint8Array):TiffOutcome=>{try{return {picture:target.decode(data)};}catch(error){return {error};}};
 const reject=(error:unknown):never=>{
  if(error instanceof TiffUnsupportedError)unsupported(error.message);
  if(error instanceof TiffBudgetError)budget(error);
  if(error instanceof TiffDecodeError){
   const [status,message]=error.status==='EINVAL'?[234,'Invalid argument'] as const:error.status==='ENOSYS'?[ENOSYS,'Function not implemented'] as const:error.status==='PATCHWELCOME'?[176,'Not yet implemented in FFmpeg, patches welcome'] as const:[183,'Invalid data found when processing input'] as const;
   throw new RejectedPacket(status,message);
  }
  throw error;
 };
 return {decode(packet){
  signal.throwIfAborted();
  const first=index++===0,outcome=run(decoder,packet.data),name=(packet as Partial<Image2Packet>).filename??`packet ${index}`;
  if(!settings.streamCopy&&!first){
   const fresh=run(createTiffDecoder({maxFrameBytes,signal}),packet.data);
   for(const result of [outcome,fresh])if('error' in result&&(result.error instanceof TiffUnsupportedError||result.error instanceof TiffBudgetError))reject(result.error);
   if(!sameTiffOutcome(outcome,fresh))unsupported(`A TIFF picture whose decoding depends on tags of earlier pictures (${name}) is not implemented: Native's frame threads each keep their own decoder state`);
  }
  if('error' in outcome){paletteEntries=Math.max(paletteEntries,decoder.lastFailedPaletteEntries);return reject(outcome.error);}
  const picture=outcome.picture;
  if(!settings.streamCopy){
   if(!picture.complete&&!first)unsupported(`A TIFF picture after the first with rows or pixels it does not write (${name}: a failed strip, tiles or fill order 2 sub-byte rows) is not implemented: they show Native's reused frame buffer`);
   if(picture.generatedPalette&&!first&&paletteEntries>picture.paletteEntries)unsupported(`A generated grey palette after a larger palette (${name}) is not implemented: its unset entries show Native's reused palette buffer`);
   if(settings.autorotate){
    const exif=inspectMjpegExif(packet.data);
    if(exif.uncertain||exif.orientation!==null&&exif.orientation>=2&&exif.orientation<=8)unsupported('TIFF input with an Orientation tag (which the CLI autorotates) is not implemented; pass -noautorotate to keep the stored orientation');
   }
  }
  paletteEntries=Math.max(paletteEntries,picture.paletteEntries);
  const frame:VideoFrameData={width:picture.width,height:picture.height,pixelFormat:picture.pixelFormat,planes:[...picture.planes],linesizes:[...picture.linesizes],pts:packet.pts===null?null:{value:packet.pts,timeBase:packet.timeBase},metadata:{}};
  return {frame,sar:picture.sampleAspectRatio};
 },rows:frame=>tiffPlaneRows(frame.pixelFormat as TiffPicture['pixelFormat'],frame.width,frame.height),fallback(){
  const {width,height,pixelFormat,sampleAspectRatio}=decoder.context;
  return width>0&&height>0&&pixelFormat!==null?{width,height,pixelFormat,sar:sampleAspectRatio}:null;
 },formatOnly(){
  const {width,height,pixelFormat}=decoder.context;
  return pixelFormat!==null&&(width<=0||height<=0);
 }};
}
type StillImageCodec='targa'|'sgi'|'sunrast'|'pcx'|'dpx';
const STILL_IMAGE_DECODERS:Readonly<Record<StillImageCodec,(options:{readonly maxFrameBytes:number;readonly signal?:AbortSignal})=>ImageCodecDecoder>>={targa:createTargaDecoder,sgi:createSgiDecoder,sunrast:createSunrastDecoder,pcx:createPcxDecoder,dpx:createDpxDecoder};
const STILL_IMAGE_NAMES:Readonly<Record<StillImageCodec,string>>={targa:'Targa',sgi:'SGI',sunrast:'Sun Raster',pcx:'PCX',dpx:'DPX'};
/**
 * targa.c, sgidec.c, sunrast.c, pcx.c and dpx.c through the image2 pipeline. These decoders keep no state between packets
 * besides the codec context (size, pixel format, sample aspect ratio), but pixels and palette entries a picture does
 * not write show the pooled frame buffer: zero for the first allocation, whatever an earlier packet left afterwards.
 * Such later pictures are refused.
 */
function createStillImageDecoder(codec:StillImageCodec,settings:DecoderSettings,budget:(error:unknown)=>never):ImageDecoder{
 const decoder=STILL_IMAGE_DECODERS[codec]({maxFrameBytes:settings.maxFrameBytes,signal:settings.signal}),name=STILL_IMAGE_NAMES[codec];
 let index=0;
 return {decode(packet){
  settings.signal.throwIfAborted();
  index++;
  const earlierPalette=decoder.paletteWritten.slice(),earlierBuffers=decoder.buffersAllocated,label=(packet as Partial<Image2Packet>).filename??`packet ${index}`;
  let picture:ImageCodecPicture;
  try{picture=decoder.decode(packet.data);}
  catch(error){
   if(error instanceof ImageCodecUnsupportedError)unsupported(error.message);
   if(error instanceof ImageCodecBudgetError)budget(error);
   if(error instanceof ImageCodecDecodeError){
    const [status,message]=error.status==='EINVAL'?[234,'Invalid argument'] as const:error.status==='PATCHWELCOME'?[176,'Not yet implemented in FFmpeg, patches welcome'] as const:error.status==='EPERM'?[255,'Operation not permitted'] as const:[183,'Invalid data found when processing input'] as const;
    throw new RejectedPacket(status,message);
   }
   throw error;
  }
  if(!settings.streamCopy){
   if(!picture.complete&&earlierBuffers>0)unsupported(`A ${name} picture after the first with pixels it does not write (${label}: truncated image data) is not implemented: they show Native's reused frame buffer`);
   if(picture.pixelFormat==='pal8')for(let i=0;i<256;i++)if(earlierPalette[i]&&!decoder.lastPaletteWritten[i])unsupported(`A ${name} picture that leaves palette entries of earlier packets unwritten (${label}) is not implemented: they show Native's reused palette buffer`);
  }
  const frame:VideoFrameData={width:picture.width,height:picture.height,pixelFormat:picture.pixelFormat,planes:[...picture.planes],linesizes:[...picture.linesizes],pts:packet.pts===null?null:{value:packet.pts,timeBase:packet.timeBase},metadata:{}};
  return {frame,sar:picture.sampleAspectRatio};
 },rows:frame=>imageCodecPlaneRows(frame.pixelFormat,frame.width,frame.height),fallback(){
  const {width,height,pixelFormat,sampleAspectRatio}=decoder.context;
  return width>0&&height>0&&pixelFormat!==null?{width,height,pixelFormat,sar:sampleAspectRatio}:null;
 },formatOnly(){
  const {width,height,pixelFormat}=decoder.context;
  return pixelFormat!==null&&(width<=0||height<=0);
 }};
}
/** av_image_copy_to_buffer(..., align 1): the rawvideo encoder payload. */
function tightBytes(frame:VideoFrameData,rows:readonly (readonly [number,number])[],signal:AbortSignal):Uint8Array{
 const data=new Uint8Array(rows.reduce((sum,[bytes,count])=>sum+bytes*count,0));let at=0;
 rows.forEach(([bytes,count],index)=>{const source=frame.planes[index]!,stride=frame.linesizes[index]!;for(let row=0;row<count;row++){if((row&255)===0)signal.throwIfAborted();data.set(source.subarray(row*stride,row*stride+bytes),at);at+=bytes;}});
 return data;
}
/** The errno status ffmpeg exits with for a failed io_open (AVERROR(errno) & 255). */
function openFailureStatus(error:unknown):number|null{
 if(error instanceof InputNotFoundError)return 254;
 if(error instanceof PermissionDeniedError)return 243;
 if(error instanceof PathNotDirectoryError)return 236;
 return null;
}
/** avio_check(path, AVIO_FLAG_READ) > 0 over the virtual filesystem: missing, unreadable and non-directory paths are absent. */
export function image2DemuxSource(filesystem:VirtualFileSystem):Image2DemuxSource{
 return {
  async exists(path,signal){
   signal.throwIfAborted();
   try{await filesystem.openRead(path);return true;}
   catch(error){signal.throwIfAborted();if(error instanceof InputNotFoundError||error instanceof PathNotDirectoryError||error instanceof PermissionDeniedError)return false;throw error;}
  },
  async open(path,signal){signal.throwIfAborted();const handle:ReadHandle=await filesystem.openRead(path);await handle.probeRead?.(signal);return handle;},
 };
}
/** The img2dec.c ff_img_options this port reads (COMMON_OPTIONS framerate/loop plus the image2 pattern options). */
export interface Image2DemuxerSettings {
 frameRate:Rational;loop:boolean;startNumber:number;startNumberRange:number;patternType:Image2PatternType|'glob';
 /** A pattern_type value outside PT_GLOB..PT_DEFAULT: ff_img_read_header fails with EINVAL after the options are set. */
 patternValue:number|null;
}
export const image2DemuxerSettings=():Image2DemuxerSettings=>({frameRate:{num:25n,den:1n},loop:false,startNumber:0,startNumberRange:5,patternType:'default',patternValue:null});
/**
 * av_opt_set of one image2 demuxer AVOption (name without the dash); false when the name is not one of them.
 * Parse failures throw Native's statuses: EINVAL 234, ERANGE 222.
 */
export function setImage2DemuxerOption(settings:Image2DemuxerSettings,name:string,text:string,profile:ExpressionNumericProfile):boolean{
 if(name==='framerate'){try{settings.frameRate=parseVideoFrameRate(text,profile);}catch(error){throw new ExecutionError('invalid-arguments',`Unable to parse "framerate" option value "${text}" as video rate: ${error instanceof Error?error.message:String(error)}`,{exitCode:234});}}
 else if(name==='loop')settings.loop=parseBoolean('loop',text);
 else if(name==='start_number')settings.startNumber=parseAvOptionInt(text,{default:0,max:INT_MAX,min:INT_MIN,none:0,all:-1},INT_MIN,INT_MAX,profile,'start_number');
 else if(name==='start_number_range')settings.startNumberRange=parseAvOptionInt(text,{default:5,max:INT_MAX,min:1,none:0,all:-1},1,INT_MAX,profile,'start_number_range');
 else if(name==='pattern_type'){
  // av_opt_find matches a unit constant by name first; otherwise the expression sees the unit constants, then default/max/min/none/all.
  const named:Record<string,number>={glob:1,sequence:2,none:3};
  const value=Object.hasOwn(named,text)?named[text]!:parseAvOptionInt(text,{glob:1,sequence:2,none:3,default:4,max:INT_MAX,min:0,all:-1},0,INT_MAX,profile,'pattern_type');
  settings.patternValue=null;
  if(value===1)settings.patternType='glob';else if(value===2)settings.patternType='sequence';else if(value===3)settings.patternType='none';else if(value===4)settings.patternType='default';
  else settings.patternValue=value;
 }
 else return false;
 return true;
}
const outputFormats=['rawvideo','framecrc','framemd5','image2pipe'] as const;
type OutputFormat=typeof outputFormats[number];
export interface Image2InputBackendOptions {
 readonly arithmetic:PixelArithmetic;readonly numericProfile:ExpressionNumericProfile;
 readonly bmpRleLineAlignment:NonNullable<BmpOptions['rleLineAlignment']>;
 /**
  * The webp_pipe demuxer instead of image2 (img2dec.c's pipe branch: the input file is one stream the webp parser
  * splits); `accepted` is the already opened (probed) input.
  */
 readonly webpPipe?:{readonly accepted?:ReadHandle};
 /** The tiff_pipe demuxer instead of image2 (img2dec.c's pipe branch without a parser: the whole input is one packet). */
 readonly tiffPipe?:{readonly accepted?:ReadHandle};
 /** The sgi_pipe, sunrast_pipe, pcx_pipe or dpx_pipe demuxer instead of image2 (no parser either: the whole input is one packet). */
 readonly imagePipe?:{readonly codec:ImagePipeCodec;readonly accepted?:ReadHandle};
}
export function createImage2InputBackend(options:Image2InputBackendOptions):ExecutionBackend{return {async execute(command,context){
 const {numericProfile}=options;
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('image2 input requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 if(!input.url.startsWith('/')||/[\\\0]/.test(input.url))unsupported('image2 input requires an absolute virtual path (pattern) without backslashes');
 if(!output.url.startsWith('/')||output.url==='/')unsupported('image2 input requires an absolute virtual output path');
 let overwrite=false,noOverwrite=false,exitOnError=false,maxErrorRate=Math.fround(2/3),cpuflagsOff=false;
 for(const option of command.global){
  if(option.name==='-max_error_rate')maxErrorRate=parseNativeFloatOption(option.value??'',option.name,numericProfile);
  else if(option.name==='-xerror'||option.name==='-noxerror')exitOnError=option.name==='-xerror';
  else if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name==='-cpuflags'){if(option.value!=='0')unsupported('image2 input supports -cpuflags 0 only');cpuflagsOff=true;}
  else if(!['-hide_banner','-filter_threads','-v','-loglevel'].includes(option.name))unsupported('Unsupported image2 global option: '+option.name);
 }
 // Demuxer AVOptions, applied by avformat_open_input in command-line order (the last value wins, each must parse).
 const settings=image2DemuxerSettings();let decoderName:string|null=null,autorotate=true;
 const pipe=options.webpPipe??options.tiffPipe??options.imagePipe,pipeCodec=options.imagePipe?options.imagePipe.codec:options.tiffPipe?'tiff':'webp';
 if(pipe)for(const option of input.options){
  // img2pipe_options: frame_size and COMMON_OPTIONS (framerate, pixel_format, video_size, loop).
  const text=option.value??'';
  if(option.name==='-f')continue;
  else if(option.name==='-framerate')setImage2DemuxerOption(settings,'framerate',text,numericProfile);
  else if(codecOption(option.name)){if(text!==pipeCodec)unsupported(`${pipeCodec}_pipe input with the ${text} decoder is not implemented (the native ${pipeCodec} decoder is)`);decoderName=text;}
  else if(option.name==='-noautorotate')autorotate=false;
  else if(option.name==='-autorotate')autorotate=true;
  else if(['-frame_size','-loop','-pixel_format','-video_size'].includes(option.name))unsupported(`${pipeCodec}_pipe ${option.name} is not implemented`);
  else unsupported(`Unsupported ${pipeCodec}_pipe input option: `+option.name);
 }
 else for(const option of input.options){
  const text=option.value??'';
  if(option.name==='-f')continue;
  else if(setImage2DemuxerOption(settings,option.name.slice(1),text,numericProfile))continue;
  else if(codecOption(option.name))decoderName=text;
  else if(option.name==='-noautorotate')autorotate=false;
  else if(option.name==='-autorotate')autorotate=true;
  else if(option.name==='-ts_from_file')unsupported('image2 -ts_from_file (file modification times as timestamps) is not implemented');
  else if(option.name==='-frame_size')unsupported('-frame_size is an image2pipe option; it is not implemented for image2 input');
  else if(option.name==='-export_path_metadata')unsupported('image2 -export_path_metadata (path strings packet side data) is not implemented');
  else if(option.name==='-pixel_format'||option.name==='-video_size')unsupported(`image2 ${option.name} is not implemented for the decoded image codecs`);
  else unsupported('Unsupported image2 input option: '+option.name);
 }
 if(settings.patternValue!==null)throw new ExecutionError('invalid-arguments',`Unknown value '${settings.patternValue}' for pattern_type option`,{exitCode:234});
 const {frameRate,loop,startNumber,startNumberRange}=settings;let patternType=settings.patternType;
 if(patternType==='glob'){
  // glob(GLOB_NOCHECK|GLOB_BRACE|GLOB_NOMAGIC) returns a magic-free pattern itself: one image under the URL.
  if(/[*?[\\{]/.test(input.url))unsupported('image2 -pattern_type glob with wildcard, bracket, brace or escape characters is not implemented');
  patternType='none';
 }
 // img_read_header: the declared decoder (ffmpeg's -c:v sets video_codec_id), else the file name's image tag.
 const codec=pipe?pipeCodec:decoderName??image2DemuxerCodec(input.url);
 if(codec===null)unsupported('image2 input whose file extension names no image codec (per-packet format probing) is not implemented; declare the decoder with -c:v');
 if(codec==='copy')unsupported('-c:v copy is not an input decoder');
 if(codec==='png')unsupported('image2 input with the png decoder is not implemented (the pinned reference build has no png decoder)');
 if(absentDecoders.includes(codec!))unsupported(`image2 input with the ${codec} decoder is not implemented (the pinned reference build has no ${codec} decoder)`);
 if(!image2InputCodecs.includes(codec!))unsupported(`image2 input with the ${codec} decoder is not implemented; implemented: ${image2InputCodecs.join(', ')}`);
 if(!pipe&&image2PatternWidth(input.url)>image2MaxPatternWidth)unsupported(`image2 sequence pattern widths above ${image2MaxPatternWidth} are not implemented`);
 // Output options.
 let format:string|null=null,outputCodec:string|null=null,maxFrames:bigint|null=null,bitexact=false,maps=0;
 for(const option of resolveVideoOutputOptions(output.options)){
  if(option.name==='-f')format=option.value;
  else if(codecOption(option.name)){if(option.name==='-vcodec'||videoOptionMatches(option.name))outputCodec=option.value??'';}
  else if(['-frames','-frames:v','-frames:v:0','-frames:0','-vframes'].includes(option.name)){try{maxFrames=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(option.name==='-map'){if(++maps>1||!['0','0:0','0:v','0:v:0','0:v:0?','0:v?'].includes(option.value??''))unsupported('Unsupported image2 input map');}
  else if(!['-an','-sn','-dn'].includes(option.name))unsupported('Unsupported output option for image2 input: '+option.name);
 }
 const label=pipe?`${pipeCodec}_pipe`:'image2';
 if(format===null||!(outputFormats as readonly string[]).includes(format))unsupported(`${label} input requires an explicit -f framecrc, framemd5 or rawvideo output (image2pipe with -c copy); other muxers are not implemented`);
 const copy=outputCodec==='copy';
 if(format==='image2pipe'&&!copy)unsupported('image2pipe output of decoded image2 input needs an image encoder, which is not connected here (use -c copy)');
 if(!copy&&outputCodec!==null&&outputCodec!=='rawvideo')unsupported(`Encoding image2 input with ${outputCodec} is not implemented (rawvideo or copy)`);
 // img2enc.c write_header: GIF packets are re-muxed through the gif muxer (write_packet_pipe), not written as they are.
 if(copy&&format==='image2pipe'&&codec==='gif')unsupported('image2pipe stream copy of GIF (img2enc.c re-muxes each packet through the gif muxer) is not implemented');
 if(loop&&maxFrames===null)unsupported('image2 -loop 1 repeats the sequence forever; it is implemented only with an output -frames:v limit');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('image2 input and output paths must differ');
 const reserve=65536,available=context.budget.maxResidentBytes-reserve,maxFrameBytes=Math.min(context.budget.maxBufferBytes,Math.floor(available/6)),maxPacketBytes=maxFrameBytes;
 if(maxFrameBytes<64)throw new ExecutionError('resource-budget','image2 packet/frame payload exceeds budget');
 const demux:Image2DemuxOptions={patternType:patternType as Image2PatternType,startNumber,startNumberRange,loop,frameRate,maxPacketBytes,maxReadBytes:context.budget.maxBufferBytes,signal:context.signal};
 const decoderSettings:DecoderSettings={maxFrameBytes,maxPacketBytes,maxResidentBytes:Math.max(1,available),bmpRleLineAlignment:options.bmpRleLineAlignment,idctNeon:options.arithmetic==='aarch64'&&!cpuflagsOff,autorotate,signal:context.signal,numericProfile,streamCopy:copy};
 const decoder=createImageDecoder(codec!,decoderSettings);
 // webp_pipe: 4096-byte reads of the one input through the webp parser; tiff_pipe: the whole input as one packet.
 const openPipe=pipe?async()=>{
  const handle=pipe.accepted??await context.filesystem.openRead(input.url);
  await handle.probeRead?.(context.signal);
  const pipeOptions={frameRate,maxPacketBytes,maxReadBytes:context.budget.maxBufferBytes,signal:context.signal};
  return options.imagePipe?imagePipePackets(options.imagePipe.codec,input.url,handle,pipeOptions):pipeCodec==='tiff'?tiffPipePackets(input.url,handle,pipeOptions):webpPipePackets(input.url,handle,pipeOptions);
 }:undefined;
 return executeImage2(context,{url:input.url,output:output.url,codec:codec!,copy,format:format! as OutputFormat,maxFrames,bitexact,overwrite,noOverwrite,exitOnError,maxErrorRate,demux,decoder,...(openPipe?{openPipe}:{}),...(PRESCANNED.includes(codec!)&&!copy?{prescan:createImageDecoder(codec!,decoderSettings)}:{})});
}};}
/** Decoders whose pictures are all decoded once before the output opens, so their refusals come first. */
const PRESCANNED:readonly string[]=['webp','tiff','targa','sgi','sunrast','pcx','dpx'];
interface Image2ExecuteOptions {
 readonly url:string;readonly output:string;readonly codec:string;readonly copy:boolean;readonly format:OutputFormat;readonly maxFrames:bigint|null;
 readonly bitexact:boolean;readonly overwrite:boolean;readonly noOverwrite:boolean;readonly exitOnError:boolean;readonly maxErrorRate:number;
 readonly demux:Image2DemuxOptions;readonly decoder:ImageDecoder;
 /** The webp_pipe packets (instead of the image2 file sequence). */
 readonly openPipe?:()=>Promise<AsyncGenerator<Image2Packet,void,undefined>>;
 /** A second decoder that decodes every packet once before the output is opened, so pictures this port refuses are refused first. */
 readonly prescan?:ImageDecoder;
}
async function executeImage2(context:BackendContext,options:Image2ExecuteOptions):Promise<readonly string[]>{
 const {signal}=context,source=image2DemuxSource(context.filesystem);
 let header:{readonly timeBase:Rational};
 const openPackets=async()=>{
  if(options.openPipe)return options.openPipe();
  try{header=await readImage2Header(options.url,options.demux,source);}
  catch(error){
   if(error instanceof Image2DemuxError)throw new ExecutionError('input-not-found',error.message,{exitCode:error.exitCode});
   if(error instanceof Image2ResourceError)unsupported(error.message);
   throw error;
  }
  return image2Packets(options.url,header as Awaited<ReturnType<typeof readImage2Header>>,options.demux,source);
 };
 header={timeBase:{num:options.demux.frameRate.den,den:options.demux.frameRate.num}};
 if(options.prescan){
  // Every picture is decoded once first: refusals (unsupported WebP features, budgets) come before any output exists.
  const scan=await openPackets();
  try{
   for(;;){
    let next;
    try{next=await scan.next();}catch(error){if(error instanceof Image2OpenError)break;if(error instanceof Image2ResourceError||error instanceof WebpPipeError||error instanceof TiffPipeError||error instanceof ImagePipeError)throw new ExecutionError('resource-budget',error.message);throw error;}
    if(next.done)break;
    try{options.prescan.decode(next.value);}catch(error){if(!(error instanceof RejectedPacket||error instanceof DecoderEnded))throw error;}
   }
  }finally{await scan.return?.(undefined);}
 }
 const packets=await openPackets();
 // Demuxing: an unopenable image ends the input ("Error during demuxing"); -xerror exits with its errno afterwards.
 let demuxStatus:number|null=null;
 const nextPacket=async():Promise<Image2Packet|null>=>{
  if(demuxStatus!==null)return null;
  try{const next=await packets.next();return next.done?null:next.value;}
  catch(error){
   if(error instanceof Image2ResourceError||error instanceof WebpPipeError||error instanceof TiffPipeError||error instanceof ImagePipeError)throw new ExecutionError('resource-budget',error.message);
   if(!(error instanceof Image2OpenError))throw error;
   const status=openFailureStatus(error.cause);
   if(status===null)throw error.cause instanceof Error?error.cause:error;
   demuxStatus=status;context.reportDiagnostic?.({code:'demux-error',message:`${error.message}; Error during demuxing`});
   return null;
  }
 };
 const decoded={count:0,errors:0},text=new TextEncoder(),timeBase=header.timeBase;
 let failedOnError:RejectedPacket|null=null,decoderEnded=false;
 // avformat_find_stream_info stops decoding once the codec context holds a size and pixel format: when no picture
 // decodes, the stream parameters are those the first failed packets left, not the last ones.
 const probed:{parameters:ReturnType<NonNullable<ImageDecoder['fallback']>>;formatOnly:boolean}={parameters:null,formatOnly:false};
 const noteFailure=()=>{probed.parameters??=options.decoder.fallback?.()??null;if(!probed.parameters)probed.formatOnly=options.decoder.formatOnly?.()??false;};
 const decodeNext=async():Promise<{packet:Image2Packet;outcome:DecodeOutcome}|null>=>{
  for(;;){
   signal.throwIfAborted();
   if(failedOnError||decoderEnded)return null;
   const packet=await nextPacket();if(!packet)return null;
   try{const outcome=options.decoder.decode(packet);decoded.count++;return {packet,outcome};}
   catch(error){
    signal.throwIfAborted();
    if(error instanceof DecoderEnded){decoderEnded=true;return null;}
    if(!(error instanceof RejectedPacket))throw error;
    decoded.errors++;noteFailure();context.reportDiagnostic?.({code:'decode-error',message:`Error submitting packet to decoder (${packet.filename}): ${error.nativeMessage}`});
    if(options.exitOnError){failedOnError=error;return null;}
   }
  }
 };
 let group:Awaited<ReturnType<typeof openOutputGroup>>|undefined,sync:ReturnType<typeof createVideoEncoderSync<Uint8Array>>|undefined;
 try{
  // avformat_find_stream_info: the first packet must arrive, and its decoded picture gives the stream parameters.
  const firstPacket=await nextPacket();
  if(!firstPacket)throw new Image2Failure('invalid-data','Output file does not contain any stream',234);
  let first:{packet:Image2Packet;outcome:DecodeOutcome}|null=null;
  {
   const pending=firstPacket;
   try{first={packet:pending,outcome:options.decoder.decode(pending)};decoded.count++;}
   catch(error){
    signal.throwIfAborted();
    if(error instanceof DecoderEnded)decoderEnded=true;
    else if(error instanceof RejectedPacket){decoded.errors++;noteFailure();context.reportDiagnostic?.({code:'decode-error',message:`Error submitting packet to decoder (${pending.filename}): ${error.nativeMessage}`});if(options.exitOnError)failedOnError=error;}
    else throw error;
   }
   if(!first&&!options.copy)first=await decodeNext();
  }
  if(options.copy&&!first&&PRESCANNED.includes(options.codec)){
   // avformat_find_stream_info keeps reading (and decoding internally) until a picture gives the stream parameters;
   // stream copy itself decodes nothing, so the failed probe decodes count for neither -xerror nor the error rate.
   failedOnError=null;decoded.errors=0;decoderEnded=false;
   const scan=await openPackets();
   try{
    for(;;){
     let next;
     try{next=await scan.next();}catch(error){if(error instanceof Image2OpenError)break;throw error;}
     if(next.done)break;
     try{first={packet:firstPacket,outcome:options.decoder.decode(next.value)};break;}catch(error){if(!(error instanceof RejectedPacket||error instanceof DecoderEnded))throw error;}
    }
   }finally{await scan.return?.(undefined);}
   // No picture decoded: the parameters the failed packets left in the codec context describe the stream.
   const fallback=first?null:options.decoder.fallback?.()??null;
   if(fallback)first={packet:firstPacket,outcome:{frame:{width:fallback.width,height:fallback.height,pixelFormat:fallback.pixelFormat,planes:[],linesizes:[],pts:null,metadata:{}},sar:ZERO_SAR}};
  }
  if(options.copy&&!first)unsupported('image2 stream copy whose first image does not decode (stream parameters from later images) is not implemented');
  const errorRate=()=>Math.fround(decoded.errors/(decoded.count+decoded.errors||1));
  const hashHeader=(width:number,height:number,aspect:Rational,listing:ReturnType<typeof frameHashListing>|null)=>{
   let lines=listing?listing.preamble:'';
   if(!options.bitexact)lines+='#software: '+ffmpegReferenceMuxerSoftware+'\n';
   lines+=`#tb 0: ${timeBase.num}/${timeBase.den}\n#media_type 0: video\n#codec_id 0: ${options.copy?options.codec:'rawvideo'}\n#dimensions 0: ${width}x${height}\n#sar 0: ${aspect.num}/${aspect.den}\n`;
   if(listing)lines+=listing.columns;
   return text.encode(lines);
  };
  if(!first){
   // The codec context may keep the size and pixel format of a failed picture: the filter graph is then configured from
   // these fallback parameters at EOF and the muxer writes its header (unless -xerror stopped decoding first).
   const fallback=!failedOnError&&!options.copy?probed.parameters:null;
   // Native has already opened the output; without fallback parameters it is left empty ("Nothing was written").
   await assertOutputPolicy(context,options.output,options.overwrite,options.noOverwrite);
   const empty=await openOutputGroup(context.filesystem,[options.output],options.overwrite,signal);
   try{
    if(fallback&&(options.format==='framecrc'||options.format==='framemd5'))await empty.writers[0]!.write(hashHeader(fallback.width,fallback.height,videoSampleAspect(undefined,fallback.width,fallback.height,false,fallback.sar??ZERO_SAR),options.format==='framemd5'?frameHashListing('md5'):null));
    await empty.writers[0]!.commit();await empty.commit();
   }catch(error){if(error instanceof OutputGroupError)throw error;try{await empty.abort(error);}catch(cleanup){throw new OutputGroupError('image2 output cleanup failed',empty.effects(),error,[cleanup]);}throw error;}
   if(failedOnError)throw new Image2Failure('invalid-data','Error processing packet in decoder',failedOnError.exitCode,[options.output]);
   if(fallback){
    if(errorRate()>options.maxErrorRate)throw new Image2Failure('decode-error-rate','Decode error rate exceeds maximum',69,[options.output]);
    return [options.output];
   }
   if(probed.formatOnly&&!options.copy)throw new Image2Failure('invalid-arguments','Invalid size 0x0: Error initializing filters',errorRate()>options.maxErrorRate?69:234,[options.output]);
   throw new Image2Failure('invalid-data','Cannot determine format of input after EOF',errorRate()>options.maxErrorRate?69:183,[options.output]);
  }
  const {frame:firstFrame,sar:decodedSar}=first.outcome,width=firstFrame.width,height=firstFrame.height,pixelFormat=firstFrame.pixelFormat;
  const aspect=options.copy?decodedSar:videoSampleAspect(undefined,width,height,false,decodedSar);
  const listing=options.format==='framemd5'?frameHashListing('md5'):null,hashed=options.format==='framecrc'||options.format==='framemd5';
  await assertOutputPolicy(context,options.output,options.overwrite,options.noOverwrite);
  group=await openOutputGroup(context.filesystem,[options.output],options.overwrite,signal);
  const writer=group.writers[0]!;
  const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=context.budget.maxBufferBytes){signal.throwIfAborted();await writer.write(data.subarray(at,at+context.budget.maxBufferBytes));signal.throwIfAborted();}};
  let headerWritten=false,count=0n,ended=options.maxFrames===0n;
  const writeHeader=async()=>{
   if(headerWritten)return;headerWritten=true;
   if(!hashed)return;
   await write(hashHeader(width,height,aspect,listing));
  };
  const writePacket=async(data:Uint8Array,pts:bigint,duration:bigint)=>{
   await writeHeader();
   if(hashed){
    let sum:string;if(listing){const row=listing.row();row.update(data,signal);sum=row.finish(1);}else sum='0x'+frameCrcChecksum(data,signal).toString(16).padStart(8,'0');
    const ts=String(pts).padStart(10);await write(text.encode(`0, ${ts}, ${ts}, ${String(duration).padStart(8)}, ${String(data.length).padStart(8)}, ${sum}\n`));
   }else await write(data);
   count++;if(options.maxFrames!==null&&count>=options.maxFrames)ended=true;
  };
  if(options.copy){
   // Stream copy: every demuxed packet as it is (timestamps from the demuxer clock, duration 1).
   let packet:Image2Packet|null=firstPacket;
   while(packet&&!ended){await writePacket(packet.data,packet.pts!,packet.duration!);if(ended)break;packet=await nextPacket();}
  }else{
   // rawvideo/image2pipe are CFR (VSCFR for this single-stream input), framecrc/framemd5 VFR.
   sync=createVideoEncoderSync<Uint8Array>({mode:hashed?'vfr':'vscfr',timeBase});
   const emit=async(runs:ReturnType<NonNullable<typeof sync>['push']>)=>{for(const run of runs)for(let i=0n;i<run.count;i++){if(ended)return;await writePacket(run.payload,run.firstPts+i,run.duration);}};
   let current:{packet:Image2Packet;outcome:DecodeOutcome}|null=first;
   while(current&&!ended){
    const frame=current.outcome.frame;
    // ffmpeg_filter.c reconfigures the graph (an auto-inserted scale) when a later picture changes; not modelled.
    if(frame.width!==width||frame.height!==height||frame.pixelFormat!==pixelFormat)unsupported(`image2 sequences whose pictures change dimensions or pixel format (${current.packet.filename}: ${frame.width}x${frame.height} ${frame.pixelFormat} after ${width}x${height} ${pixelFormat}) are not implemented`);
    const sar=current.outcome.sar;
    if(sar.num!==decodedSar.num||sar.den!==decodedSar.den)unsupported('image2 sequences whose pictures change the sample aspect ratio are not implemented');
    await emit(sync.push({payload:tightBytes(frame,options.decoder.rows(frame),signal),pts:{value:current.packet.pts!,timeBase},duration:1n}));
    if(ended)break;
    current=await decodeNext();
   }
   if(!ended)await emit(sync.finish());
  }
  await writeHeader();
  const exit=failedOnError?failedOnError.exitCode:options.exitOnError&&demuxStatus!==null?demuxStatus:!options.copy&&errorRate()>options.maxErrorRate?69:0;
  await writer.commit();await group.commit();
  if(exit)throw new Image2Failure(failedOnError?'invalid-data':demuxStatus!==null&&options.exitOnError?'demux-error':'decode-error-rate',failedOnError?'Error processing packet in decoder':demuxStatus!==null&&options.exitOnError?'Error during demuxing':'Decode error rate exceeds maximum',exit,[options.output]);
  return [options.output];
 }catch(error){
  if(error instanceof Image2Failure&&error.publishedOutputs.length)throw error;if(error instanceof OutputGroupError)throw error;
  if(group)try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('image2 output cleanup failed',group.effects(),error,[cleanup]);}
  throw error;
 }finally{try{sync?.dispose();}finally{await packets.return?.(undefined);}}
}
