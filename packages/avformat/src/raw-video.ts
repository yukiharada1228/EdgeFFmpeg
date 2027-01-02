import {assertMatroskaRawVideo,matroskaOutputFormat,muxMatroskaRawVideo,requireMatroskaBitexact} from './matroska-output.js';
import {finishRawVideoEof,RawVideoPublishedFailure} from './raw-video-eof.js';
import {parseNativeFloatOption} from './native-float-option.js';
import {videoFilterThreads} from './video-filter-thread-options.js';
import {bmpEncoderPixelFormat} from './bmp-frame.js';
const bmpEncoderFormats:readonly string[]=['bgra','bgr24','rgb565le','rgb555le','rgb444le','rgb8','bgr8','rgb4_byte','bgr4_byte','gray','pal8','monob'];
import {parseVideoOutputPixelFormat} from './video-output/pixel-format.js';
import {pbmEncoderPixelFormat} from './pbm-options.js';
import {resolveVideoCodecOptions,parseVideoThreadCount,parseVideoDecoderThreads,parseVideoThreadType,validateVideoEncoderThreads} from './video-codec-options.js';
import {parseVideoDisplayAspect,videoSampleAspect} from './video-output/aspect.js';
import {videoOptionMatches} from './video-output/stream-option.js';
import {fencePbmSource} from './pbm-source-fence.js';
import {parseVideoOutputOptions} from './video-output/output-options.js';
import {rawVideoOutputClock} from './video-output/output-clock.js';
import {createVideoEncoderSync} from './video-output/sync.js';
import {rawVideoDecodedRate,needsRawVideoRateProbe,rawVideoRateProbeBytes} from './raw-video-rate.js';
import {probeRawRead} from './raw-read-probe.js';
import {assertOutputPolicy} from './output-policy.js';
import {videoTimestampFlag,videoTimestampOptions} from './video-output/timestamp-options.js';
import {rescale} from '@edge-ffmpeg/avutil';
import {decodedRawVideoTimeRange} from './video-output/input-rate-range.js';
import {muxTimedRawVideo} from './actor-video/dynamic-video-mux.js';
import {videoPacketDuration} from './video-output/packet-duration.js';
import {resolveVideoCommandOptions,inputVideoRates} from './video-output/option-order.js';
import {createPixelDitherState,pixelConversionRefusal,isPackedYuv422,packedYuvConversionRefusal,packedYuvSliceDependent} from '@edge-ffmpeg/swscale';
import {parseSwsScaler} from './video-output/sws-flags.js';
import type {PixelDitherState} from '@edge-ffmpeg/swscale';
import type {VideoFilterPlan} from '@edge-ffmpeg/avfilter';
import {VideoFilterError,compileVideoFilterChain,videoFilterInitFailure} from '@edge-ffmpeg/avfilter';
import {assertVideoCopyFilterCompatibility} from './video-command-filters.js';
import {canConvertPixelFormat,convertVideoFrame,pixelConversionStateBytes,resizeVideoFrame,pixelResizeStateBytes,canResizePixelFormat,UnstablePixelReferenceError} from '@edge-ffmpeg/swscale';

import {timeOptions,setVideoTimeOption as setTimeOption,resolveDuration} from './time-range.js';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {pixelLayout,parseVideoFrameRate,parseVideoSize,videoFrameRate} from '@edge-ffmpeg/avutil';
import {describeVideoOutput} from './video-output/yuv4mpeg-output.js';
import {claimAviVideoOutput,muxAviVideoBuffered,muxAviVideoTimed} from './avi-output.js';
import {claimImage2Output,openImage2Sequence} from './image2-output.js';
import type {Image2Sequence} from './image2-output.js';
import {claimGifOutput,gifEncoderPixelFormat,GifOutputWriter} from './gif-output.js';
import {claimMpegVideoOutput,mpegVideoPixelFormat,writeMpegVideo} from './mpeg-video-output.js';
import type {WriteHandle} from '@edge-ffmpeg/core';
import type {AviVideoDescription} from './avi-output.js';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import type {ExpressionNumericProfile,MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {decodeRawVideo,encodeRawVideo,encodePbm,encodeBmp,encodePnm,encodeMjpeg,encodeTiff,PnmEncoderInputError,pnmEncoderPixelFormats} from '@edge-ffmpeg/avcodec';
import {isTiffEncoderOption,parseTiffEncoderOptions,tiffEncoderTarget,tiffPacketBytes} from './tiff-output.js';
import {encodeImageCodecPacket,imageCodecEncoderTarget,imageCodecPacketBytes,isImageCodecEncoder,isImageCodecEncoderOption,parseImageCodecEncoderOptions,refuseImageCodecEncode} from './image-codec-output.js';
import {convertYuvRangeToJpeg} from '@edge-ffmpeg/swscale';
import {isMjpegEncoderOption,negotiateMjpegPixelFormat,parseMjpegEncoderOptions} from './mjpeg-output.js';
import type {MjpegOutputSettings} from './mjpeg-output.js';
import {pnmOutputPixelFormat} from './pnm-decode.js';
import {openRawVideo,muxRawVideo,muxRawVideoFrameCrc,aviRawVideoTag,frameHashListing,resolveHashAlgorithm} from '@edge-ffmpeg/containers';
import type {PacketListing} from '@edge-ffmpeg/containers';
/** pnm_encode_frame's pgmyuv EINVAL surfaces as Native's exit 234. */
function encodeRawPnm(frame:Parameters<typeof encodePnm>[0],codec:Parameters<typeof encodePnm>[1],options:Parameters<typeof encodePnm>[2]){try{return encodePnm(frame,codec,options);}catch(error){if(error instanceof PnmEncoderInputError)throw new ExecutionError('invalid-arguments',error.message,{exitCode:234});throw error;}}
/**
 * Stream facts a container demuxer hands to the declared rawvideo path (yuv4mpegdec.c): the exact stream rate (no
 * av_parse_video_rate bound) and the rate the decoder runs at after find_stream_info, the stream sample aspect ratio rawdec.c
 * frames carry (not reduced), and whether the framemd5 muxer (hashenc.c) is accepted next to framecrc.
 */
export interface RawVideoStreamFacts {readonly frameRate?:Rational;readonly decodedRate?:Rational;readonly sampleAspectRatio?:Rational;readonly frameMd5?:boolean}
/** Finite rawvideo CLI path with scoped time/frame selection; component packing conversion is explicit. */
export async function executeRawVideo(command:ParsedCommand,context:BackendContext,pixelArithmetic:PixelArithmetic='aarch64',numericProfile:ExpressionNumericProfile=pixelArithmetic==='x86_64'?'linux-x64':'darwin-arm64',stream:RawVideoStreamFacts={}):Promise<readonly string[]>{
  command=resolveVideoCommandOptions(command);
  // AVI output (rewritten to rawvideo by prepareAviVideoOutput): native's avi muxer selects VSYNC_VFR, like framecrc.
  const avi=claimAviVideoOutput(context,command.outputs[0]!.url);
  // image2 output (rewritten to image2pipe by prepareImage2Output): one file per encoded image.
  const image2=claimImage2Output(context,command.outputs[0]!.url);
  // GIF output (rewritten to rawvideo by prepareGifOutput): the gif muxer is AVFMT_VARIABLE_FPS, so VSYNC_VFR like framecrc.
  const gif=claimGifOutput(context,command.outputs[0]!.url);
  // MPEG-1/2 and MPEG-4 video output (rewritten to rawvideo by prepareMpegVideoOutput): the raw and MOV-family muxers are CFR, mpegts, matroska and avi VFR.
  const mpeg=gif?null:claimMpegVideoOutput(context,command.outputs[0]!.url),mpegVfr=mpeg!==null&&(mpeg.muxer==='mpegts'||mpeg.muxer==='matroska'||mpeg.muxer==='avi');
  const {copyTs}=videoTimestampOptions(command.global);
  const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
  const parseOutputRate=(text:string)=>{try{return parseVideoFrameRate(text,numericProfile);}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error),{exitCode:234});}};
  const input={...command.inputs[0]!,options:resolveVideoCodecOptions(command.inputs[0]!.options,false)},output={...command.outputs[0]!,options:resolveVideoCodecOptions(command.outputs[0]!.options,true)},copyInput=output.options.filter(option=>option.name==='-c:v').at(-1)?.value==='copy';
  let overwrite=false,noOverwrite=false,exitOnError=false,maxErrorRate=Math.fround(2/3);
  if(command.global.some(option=>option.name==='-cpuflags'&&option.value==='0'))pixelArithmetic='scalar';
  for(const option of command.global){if(['-filter_threads','-filter_complex_threads'].includes(option.name))continue;else if(option.name==='-max_error_rate')maxErrorRate=parseNativeFloatOption(option.value??'',option.name,numericProfile);else if(option.name==='-xerror'||option.name==='-noxerror')exitOnError=option.name==='-xerror';else if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(!videoTimestampFlag(option.name)&&option.name!=='-hide_banner'&&!(option.name==='-cpuflags'&&option.value==='0'))unsupported(`Unsupported raw video global option: ${option.name}`);}
  const inputTime=timeOptions(),outputTime=timeOptions();
  let decoder:string|null=null,inputFormat:string|null=null,width=0,height=0,pixelFormat='yuv420p',frameRate:Rational={num:25n,den:1n};
  for(const option of input.options){
    if(option.name==='-threads'||option.name==='-thread_type'){try{if(option.name==='-threads')parseVideoDecoderThreads(option.value??'',numericProfile);else parseVideoThreadType(option.value??'',numericProfile);}catch(error){if(!copyInput)throw error;context.reportDiagnostic?.({code:'decoder-thread-warning',message:'Ignoring invalid rawvideo decoder thread option during stream copy'});}continue;}
    if(setTimeOption(inputTime,option.name,option.value))continue;
    if(option.name==='-f')inputFormat=option.value;
    else if(option.name==='-video_size'||option.name==='-s'){
      try{({width,height}=parseVideoSize(option.value??''));}catch{throw new ExecutionError('invalid-arguments','Invalid raw video input size');}
    }else if(option.name==='-pixel_format'||option.name==='-pix_fmt')pixelFormat=option.value!;
    else if(option.name==='-framerate')frameRate=parseVideoFrameRate(option.value!,numericProfile);
    else if(['-c','-codec','-vcodec'].includes(option.name.split(':')[0]!)){if(option.name==='-vcodec'||videoOptionMatches(option.name))decoder=option.value;}
    // Options before -i fill the input group's sws_dict, which no scaler reads.
    else if(option.name==='-sws_flags')continue;
    else if(option.name!=='-bitexact'&&!(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported(`Unsupported raw video input option: ${option.name}`);
  }
  if(stream.frameRate)frameRate=Object.freeze({...stream.frameRate});
  const inputRates=inputVideoRates(input,frameRate,numericProfile),demuxFrameRate=inputRates.demuxFrameRate;frameRate=inputRates.frameRate;
  if(decoder!==null&&decoder!=='rawvideo')unsupported('Declared rawvideo requires the rawvideo decoder');
  if(inputFormat!=='rawvideo')unsupported('Only declared rawvideo input is supported');
  let encoderThreadType=3,encoderThreads:string|undefined;
  let displayAspect:Rational|undefined;
  let codec='rawvideo',format:string|null=null,maxFrames:bigint|null=null,outputPixel:string|null=null,outputSize:string|null=null,copyOutputRate:Rational|undefined,copyMaxRate:Rational|undefined,bitexact=false,maps=0,filterSpec:string|null=null,explicitCodec=false,encoderBitexact=false,swsFlags:string|null=null;
  const mjpegOptions:typeof output.options=[],tiffOptions:typeof output.options=[],imageCodecOptions:typeof output.options=[];
  for(const option of output.options){
    if(isMjpegEncoderOption(option.name)){mjpegOptions.push(option);continue;}
    if(isTiffEncoderOption(option.name)){tiffOptions.push(option);continue;}
    if(isImageCodecEncoderOption(option.name)){imageCodecOptions.push(option);continue;}
    if(option.name==='-thread_type'){encoderThreadType=parseVideoThreadType(option.value??'',numericProfile);continue;}if(option.name==='-threads'){parseVideoThreadCount(option.value??'',numericProfile,'encoder');encoderThreads=option.value??'';continue;}
    if(option.name==='-aspect'){displayAspect=parseVideoDisplayAspect(option.value??'',numericProfile);continue;}
    if(setTimeOption(outputTime,option.name,option.value))continue;
    if(['-c','-codec','-c:v','-codec:v','-c:v:0','-codec:v:0','-c:0','-codec:0','-vcodec'].includes(option.name)){codec=option.value!;explicitCodec=true;}
    else if(option.name==='-f')format=option.value;
    else if(option.name==='-pix_fmt')outputPixel=option.value;
    else if(option.name==='-sws_flags')swsFlags=option.value;
    else if(option.name==='-r')copyOutputRate=parseOutputRate(option.value!);
    else if(option.name==='-fpsmax')copyMaxRate=parseOutputRate(option.value!);
    else if(['-fps_mode','-enc_time_base'].includes(option.name))continue;
    else if(['-vf','-filter','-filter:v','-filter:v:0','-filter:0'].includes(option.name))filterSpec=option.value;
    else if(['-s','-s:v','-s:v:0','-s:0'].includes(option.name))outputSize=option.value;
    else if(['-frames','-frames:v','-frames:v:0','-frames:0','-vframes'].includes(option.name)){try{maxFrames=parseFrameLimit(option.value!);}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
    else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')){bitexact=true;if(option.name==='-bitexact')encoderBitexact=true;}
    else if(option.name==='-map'){if(++maps>1||!['0','0:0','0:v','0:v:0'].includes(option.value??''))unsupported('Only one raw video stream mapping is supported');}
    else if(!['-an','-sn','-dn'].includes(option.name))unsupported(`Unsupported raw video output option: ${option.name}`);
  }
  resolveDuration(inputTime);resolveDuration(outputTime);
  // The output group's sws_dict reaches every scaler of the simple graph (scaler_out and the auto-inserted converters).
  const scaler=parseSwsScaler(swsFlags);
  if(scaler!=='bicubic'&&filterSpec!==null&&codec!=='copy')unsupported(`-sws_flags ${swsFlags} together with -vf filters is not implemented`);
  const filterThreads=videoFilterThreads(command.global,numericProfile,codec==='copy');
  if(encoderThreads!==undefined)validateVideoEncoderThreads(encoderThreads,numericProfile,codec,encoderThreadType);
  // av_guess_format: the .mjpg/.mjpeg extensions select the raw mjpeg muxer.
  if(format===null&&/\.(?:mjpg|mjpeg)$/i.test(output.url))format='mjpeg';
  // image2pipe and the raw mjpeg muxer default to the mjpeg encoder (their video_codec).
  if(!explicitCodec&&(format==='image2pipe'||format==='mjpeg'))codec='mjpeg';
  const pnmEncoder=['pgm','ppm','pgmyuv','pam'].includes(codec)?codec as 'pgm'|'ppm'|'pgmyuv'|'pam':null;
  if(!['rawvideo','copy','pbm','bmp','mjpeg','tiff'].includes(codec)&&!isImageCodecEncoder(codec)&&!pnmEncoder)unsupported(`Unsupported raw video codec: ${codec}`);
  if(!isImageCodecEncoder(codec)&&imageCodecOptions.length)unsupported(`Unsupported raw video output option: ${imageCodecOptions[0]!.name}`);
  // targaenc.c, sgienc.c and sunrastenc.c rle AVOptions, applied when the encoder context is configured (before the output is opened).
  const imageCodec=isImageCodecEncoder(codec)?parseImageCodecEncoderOptions(codec,imageCodecOptions,numericProfile):null;
  if(imageCodec&&(avi||gif||mpeg||matroskaOutputFormat(format,output.url)))unsupported(`The ${codec} encoder is implemented for image2, image2pipe and framecrc/framemd5 outputs only`);
  if(codec!=='tiff'&&tiffOptions.length)unsupported(`Unsupported raw video output option: ${tiffOptions[0]!.name}`);
  // tiffenc.c AVOptions, applied when the encoder context is configured (before the output is opened).
  const tiff=codec==='tiff'?parseTiffEncoderOptions(tiffOptions,numericProfile):null;
  if(tiff&&(avi||gif||mpeg||matroskaOutputFormat(format,output.url)))unsupported('The tiff encoder is implemented for image2 (.tif/.tiff), image2pipe and framecrc/framemd5 outputs only');
  if(format==='mjpeg'&&codec!=='mjpeg')unsupported('The mjpeg muxer takes only the mjpeg encoder');
  let mjpeg:MjpegOutputSettings|null=null;
  if(codec==='mjpeg'){
    // FF_OFMT_FLAG_ONLY_DEFAULT_CODECS keeps the mjpeg muxer to its codec; the other muxers of this path are not ported for MJPEG.
    if(format!=='image2pipe'&&format!=='mjpeg'||avi||gif)unsupported('The mjpeg encoder is implemented for image2 (.jpg/.jpeg), image2pipe and the raw mjpeg muxer (-f mjpeg) only');
    mjpeg=parseMjpegEncoderOptions(mjpegOptions,pixelArithmetic,numericProfile);
    // Slice threading splits the picture into restart intervals with the default Huffman tables, one per thread (a host-dependent count).
    if((encoderThreadType&2)!==0&&(encoderThreadType&1)===0&&(encoderThreads===undefined||parseVideoThreadCount(encoderThreads,numericProfile,'encoder')!==1))unsupported('The mjpeg encoder with slice threading (-thread_type slice without -threads 1) is not implemented');
  }else if(mjpegOptions.length)unsupported(`Unsupported raw video output option: ${mjpegOptions[0]!.name}`);
  const matroska=matroskaOutputFormat(format,output.url);
  if(matroska){
    format='matroska';
    // Native encodes the muxer default video codec (libx264 or mpeg4) without -c:v.
    if(!explicitCodec||codec!=='rawvideo')unsupported('Matroska raw video output requires explicit -c:v rawvideo');
    requireMatroskaBitexact(bitexact);assertMatroskaRawVideo(pixelFormat);
    if(filterSpec!==null||outputPixel!==null&&outputPixel!==pixelFormat||outputSize!==null||displayAspect||output.options.some(option=>['-r','-fpsmax','-fps_mode','-enc_time_base'].includes(option.name)))unsupported('Matroska raw video output does not implement filters, conversion, resizing, aspect or output rate options');
  }
  // framemd5 (hashenc.c) is framecrc's VFR listing with per-packet MD5 rows; only routes that verified it opt in.
  let listing:PacketListing|undefined;
  if(format==='framemd5'&&stream.frameMd5){listing=frameHashListing(resolveHashAlgorithm('framemd5',[]));format='framecrc';}
  if(!['rawvideo','framecrc','image2pipe','matroska','mjpeg'].includes(format??''))unsupported('Raw video output requires explicit rawvideo, image2pipe, mjpeg or framecrc format');
  // Native new_stream_video validates rates before the encoder/copy branch.
  if(copyOutputRate&&copyMaxRate)throw new ExecutionError('invalid-arguments','Cannot combine output rate and maximum rate',{exitCode:234});
  const pixelRequest=parseVideoOutputPixelFormat(codec==='copy'?null:outputPixel),disableAutoConvert=pixelRequest.disableAutoConvert;outputPixel=pixelRequest.pixelFormat;
  if(codec==='pbm'&&(!disableAutoConvert||outputPixel!==null))outputPixel=pbmEncoderPixelFormat(outputPixel);
  if(pnmEncoder&&disableAutoConvert)unsupported('PNM encoding with automatic conversion disabled (-pix_fmt +) is not connected');
  if(gif){if(codec!=='rawvideo')unsupported('GIF output requires the gif encoder');let natural=pixelFormat;if(outputPixel===null&&filterSpec!==null){const plan=compileVideoFilterChain(filterSpec).plan(pixelFormat,width,height,{filterThreads,inputTrim:input.options.some(option=>['-ss','-t','-to'].includes(option.name)),arithmetic:pixelArithmetic});try{natural=plan.pixelFormat;}finally{plan.dispose();}}outputPixel=gifEncoderPixelFormat(gif,natural);}
  if(mpeg){if(codec!=='rawvideo')unsupported(`The ${mpeg.codec} output takes the ${mpeg.codec} encoder`);let natural=outputPixel??pixelFormat;if(outputPixel===null&&filterSpec!==null){const plan=compileVideoFilterChain(filterSpec).plan(pixelFormat,width,height,{filterThreads,inputTrim:input.options.some(option=>['-ss','-t','-to'].includes(option.name)),arithmetic:pixelArithmetic});try{natural=plan.pixelFormat;}finally{plan.dispose();}}outputPixel=mpegVideoPixelFormat(mpeg,natural);}
  if(pnmEncoder){let natural=pixelFormat;if(outputPixel===null&&filterSpec!==null){const plan=compileVideoFilterChain(filterSpec).plan(pixelFormat,width,height,{filterThreads,inputTrim:input.options.some(option=>['-ss','-t','-to'].includes(option.name)),arithmetic:pixelArithmetic});try{natural=plan.pixelFormat;}finally{plan.dispose();}}outputPixel=pnmOutputPixelFormat(natural,pnmEncoder,outputPixel);
   // pgmyuv picks yuv420p16be for 10/16-bit input (probed on the pinned binary); that layout has no frame storage here.
   try{pixelLayout(outputPixel,1,1);}catch{unsupported(`The ${pnmEncoder} encoder would take ${natural} input as ${outputPixel}, which is not implemented`);}}
  // mjpeg: the encoder keeps the input storage; limited/unspecified range YUV is converted to full range before it.
  let mjpegPixel:{readonly pixelFormat:string;readonly rangeConvert:boolean}|null=null;
  if(mjpeg){
    if(disableAutoConvert)unsupported('The mjpeg encoder with automatic conversion disabled (-pix_fmt +) is not implemented');
    if(filterSpec!==null||outputSize!==null)unsupported('The mjpeg encoder after -vf filters or -s resizing is not implemented (the scaler would combine them with the full-range conversion)');
    mjpegPixel=negotiateMjpegPixelFormat(pixelFormat,outputPixel);outputPixel=null;
    // yuvj* rawvideo is demuxed and decoded as its storage format; the encoder takes the negotiated name.
    pixelFormat=pixelFormat.replace(/^yuvj/,'yuv');
  }
  let synchronize=gif!==null||mpeg!==null||codec==='pbm'||codec==='bmp'||codec==='mjpeg'||codec==='tiff'||imageCodec!==null||pnmEncoder!==null||codec!=='copy'&&output.options.some(option=>['-r','-fpsmax','-fps_mode','-enc_time_base'].includes(option.name));
  let timing=synchronize?parseVideoOutputOptions(output.options,format==='framecrc'||avi||gif||mpegVfr?'framecrc':'rawvideo',{copyTs,directVideoSource:inputTime.seek===0n,numericProfile}):null;
  // Pixel format, fps_mode and enc_time_base belong to encoding, not streamcopy.
  if(codec==='copy')outputPixel=null;
  const copyFrameRate=copyOutputRate??frameRate,copyTimeBase={num:copyFrameRate.den,den:copyFrameRate.num},rescaleCopy=codec==='copy'&&(inputRates.forced||copyOutputRate!==undefined);
  assertVideoCopyFilterCompatibility(codec,filterSpec);
  let requestedSize:{width:number;height:number}|undefined;
  // Native streamcopy ignores output -s, including values never parsed as sizes.
  if(outputSize!==null&&codec!=='copy')try{requestedSize=parseVideoSize(outputSize);}catch{throw new ExecutionError('invalid-arguments','Invalid output video size',{exitCode:234});}
  if(codec==='bmp'){
    let selected=outputPixel??pixelFormat;
    if(outputPixel===null&&filterSpec!==null){const natural=compileVideoFilterChain(filterSpec).plan(pixelFormat,width,height,{disableAutoConvert,filterThreads,inputTrim:input.options.some(option=>['-ss','-t','-to'].includes(option.name)),...(requestedSize?{outputSize:requestedSize}:{}),arithmetic:pixelArithmetic});try{selected=natural.pixelFormat;}finally{natural.dispose();}}
    const target=bmpEncoderPixelFormat(selected);
    if(disableAutoConvert&&target!==selected)throw new ExecutionError('invalid-arguments','BMP encoder does not support the preserved pixel format',{exitCode:234});
    // The BMP encoder takes only these (bmpenc.c CODEC_PIXFMTS); any other pick would fail in the encoder after the output opened.
    if(!bmpEncoderFormats.includes(target))unsupported(`The BMP encoder with ${selected} input is not implemented`);
    outputPixel=target;
  }
  // tiff: pick_format over tiffenc.c's list (probed on the pinned binary); the 16-bit little-endian picks of big-endian
  // input are byte-swapped by the encoder itself (the unscaled bswap conversion), other picks use the scaler.
  let tiffSwap16=false;
  if(tiff){
    let selected=outputPixel??pixelFormat;
    if(outputPixel===null&&filterSpec!==null){const natural=compileVideoFilterChain(filterSpec).plan(pixelFormat,width,height,{disableAutoConvert,filterThreads,inputTrim:input.options.some(option=>['-ss','-t','-to'].includes(option.name)),...(requestedSize?{outputSize:requestedSize}:{}),arithmetic:pixelArithmetic});try{selected=natural.pixelFormat;}finally{natural.dispose();}}
    const target=tiffEncoderTarget(selected);
    if(target===null)unsupported(`The tiff encoder with ${selected} input is not implemented`);
    if(disableAutoConvert&&target!.pixelFormat!==selected)throw new ExecutionError('invalid-arguments','TIFF encoder does not support the preserved pixel format',{exitCode:234});
    if(target!.swap16){
      if(filterSpec!==null||outputSize!==null||outputPixel!==null&&outputPixel!==selected)unsupported(`The tiff encoder's ${target!.pixelFormat} pick of ${selected} input after filters, resizing or an explicit -pix_fmt is not implemented`);
      tiffSwap16=true;outputPixel=selected===pixelFormat?null:selected;
    }else outputPixel=target!.pixelFormat;
  }
  // targa/sgi/sunrast/pcx: pick_format over the encoder's list (probed on the pinned binary), converted by the scaler.
  if(imageCodec){
    let selected=outputPixel??pixelFormat;
    if(outputPixel===null&&filterSpec!==null){const natural=compileVideoFilterChain(filterSpec).plan(pixelFormat,width,height,{disableAutoConvert,filterThreads,inputTrim:input.options.some(option=>['-ss','-t','-to'].includes(option.name)),...(requestedSize?{outputSize:requestedSize}:{}),arithmetic:pixelArithmetic});try{selected=natural.pixelFormat;}finally{natural.dispose();}}
    const target=imageCodecEncoderTarget(imageCodec.codec,selected);
    if(target===null)unsupported(`The ${codec} encoder with ${selected} input is not implemented`);
    if(disableAutoConvert&&target!==selected)throw new ExecutionError('invalid-arguments',`The ${codec} encoder does not support the preserved pixel format`,{exitCode:234});
    outputPixel=target;
    // The pinned binary dies with SIGBUS (exit 138) encoding vflip's negative-linesize frames with sgienc.c (probed).
    if(codec==='sgi'&&filterSpec!==null&&/(^|[,;\]\s])vflip(?![\w])/.test(filterSpec))unsupported('The sgi encoder after a vflip filter is not implemented: Native crashes (SIGBUS) on the flipped frame');
  }
  let filterPlan:VideoFilterPlan|null=null;
  try{filterPlan=filterSpec===null&&!disableAutoConvert?null:compileVideoFilterChain(filterSpec??'null').plan(pixelFormat,width,height,{disableAutoConvert,filterThreads,inputTrim:input.options.some(option=>['-ss','-t','-to'].includes(option.name)),...(outputPixel!==null?{outputPixelFormat:outputPixel}:{}),...(requestedSize?{outputSize:requestedSize}:{}),arithmetic:pixelArithmetic});}catch(error){if(disableAutoConvert&&error instanceof VideoFilterError)throw new ExecutionError('invalid-arguments',error.message,{exitCode:error.exitCode});{const failure=videoFilterInitFailure(error);if(failure)throw new ExecutionError('invalid-arguments',failure.message,{exitCode:failure.exitCode});}unsupported(error instanceof Error?error.message:String(error));}
  try{
  const outputWidth=filterPlan?.width??requestedSize?.width??width,outputHeight=filterPlan?.height??requestedSize?.height??height,layout=pixelLayout(pixelFormat,width,height),outputLayout=pixelLayout(filterPlan?.pixelFormat??outputPixel??layout.pixelFormat,outputWidth,outputHeight),conversion=!filterPlan&&outputLayout.pixelFormat!==layout.pixelFormat,resizing=!filterPlan&&(outputWidth!==width||outputHeight!==height);
  if(codec==='pbm'&&outputLayout.pixelFormat!=='monow')throw new ExecutionError('invalid-arguments','PBM encoder requires monow after strict format negotiation',{exitCode:234});
  if(pnmEncoder&&!pnmEncoderPixelFormats[pnmEncoder].includes(outputLayout.pixelFormat))unsupported(`The ${pnmEncoder} encoder cannot take ${outputLayout.pixelFormat}`);
  if(pnmEncoder==='pgmyuv'&&outputLayout.pixelFormat==='yuv420p'&&(outputWidth&1||outputHeight&1))throw new ExecutionError('invalid-arguments','pgmyuv needs even width and height',{exitCode:234});
  // rawdec.c frames carry the stream sample aspect ratio; filters and the scaler would rescale it, which is not modelled.
  const inputAspect=stream.sampleAspectRatio&&stream.sampleAspectRatio.num!==0n?stream.sampleAspectRatio:null;
  if(inputAspect&&!displayAspect&&(filterPlan||resizing))unsupported('Filtering or resizing a raw video stream with a sample aspect ratio is not implemented');
  const sampleAspectRatio=videoSampleAspect(displayAspect,outputWidth,outputHeight,codec==='copy',inputAspect??{num:0n,den:1n});
  if(resizing&&!canResizePixelFormat(layout.pixelFormat,outputLayout.pixelFormat))unsupported('Requested raw video resizing or combined format conversion is not implemented');
  if(conversion&&(codec==='copy'||!canConvertPixelFormat(layout.pixelFormat,outputLayout.pixelFormat)))unsupported('Requested raw video pixel-format conversion is not implemented');
  if(conversion){const refusal=pixelConversionRefusal(layout.pixelFormat,outputLayout.pixelFormat,width);if(refusal)unsupported(refusal);}
  const packedConversion=(conversion||resizing)&&(isPackedYuv422(layout.pixelFormat)||isPackedYuv422(outputLayout.pixelFormat));
  if(packedConversion){const refusal=packedYuvConversionRefusal(layout.pixelFormat,outputLayout.pixelFormat,width,height,outputWidth,outputHeight,scaler,pixelArithmetic);if(refusal)unsupported(refusal);
    if(!command.global.some(option=>option.name==='-filter_threads')&&packedYuvSliceDependent(layout.pixelFormat,outputLayout.pixelFormat,width,height,outputWidth,outputHeight,scaler))unsupported(`${layout.pixelFormat} to ${outputLayout.pixelFormat} through the ${scaler} unscaled converter depends on the host filter thread count; pass -filter_threads`);}
  else if(scaler!=='bicubic'&&(conversion||resizing))unsupported(`-sws_flags ${swsFlags} is implemented for packed 4:2:2 (yuyv422, uyvy422, yvyu422) conversions only`);
  let stateBytes=0;try{stateBytes=resizing?pixelResizeStateBytes(layout.pixelFormat,filterPlan?.width??width,filterPlan?.height??height,outputWidth,outputHeight,outputLayout.pixelFormat,pixelArithmetic,undefined,scaler):conversion?pixelConversionStateBytes(layout.pixelFormat,outputLayout.pixelFormat,width,height,pixelArithmetic,undefined,scaler):0;}catch(error){if(error instanceof UnstablePixelReferenceError){if(codec==='bmp'&&maxFrames===0n)stateBytes=0;else unsupported(error.message);}else throw error;}
  stateBytes+=filterPlan?.stateBytes??0;
  const bmpDepth=outputLayout.pixelFormat==='monob'?1:['rgb555le','rgb565le','rgb444le'].includes(outputLayout.pixelFormat)?16:outputLayout.pixelFormat==='bgra'?32:outputLayout.pixelFormat==='bgr24'?24:8;
  const bmpHeader=outputLayout.pixelFormat==='rgb565le'||outputLayout.pixelFormat==='rgb444le'?66:bmpDepth===1?62:bmpDepth===8?1078:54,bmpPacketBytes=bmpHeader+Math.ceil(Math.ceil(outputWidth*bmpDepth/8)/4)*4*outputHeight;
  if(codec==='bmp'&&(!Number.isSafeInteger(bmpPacketBytes)||bmpPacketBytes>context.budget.maxBufferBytes))throw new ExecutionError('resource-budget','BMP encoded packet exceeds buffer budget');
  const tiffBytes=tiff?tiffPacketBytes(tiffSwap16?{rgb48be:'rgb48le',rgba64be:'rgba64le',ya16be:'ya16le',gray16be:'gray16le'}[outputLayout.pixelFormat as 'rgb48be']!:outputLayout.pixelFormat,outputWidth,outputHeight):0;
  if(tiff&&(!Number.isSafeInteger(tiffBytes)||tiffBytes>context.budget.maxBufferBytes))throw new ExecutionError('resource-budget','TIFF encoded packet exceeds buffer budget');
  // A frame the rawvideo decoder wraps unconverted: rows are read from the packet (pcxenc.c reads past odd rows).
  const imageCodecDirect=!filterPlan&&!conversion&&!resizing;
  if(imageCodec)refuseImageCodecEncode(imageCodec,outputLayout.pixelFormat,outputWidth,outputHeight,imageCodecDirect);
  const imageCodecBytes=imageCodec?imageCodecPacketBytes(imageCodec,outputLayout.pixelFormat,outputWidth,outputHeight):0;
  if(imageCodec&&(!Number.isSafeInteger(imageCodecBytes)||imageCodecBytes>context.budget.maxBufferBytes))throw new ExecutionError('resource-budget',`${codec} encoded packet exceeds buffer budget`);
  const slots=codec==='copy'?3n:8n,required=BigInt(stateBytes)+2n*BigInt(filterPlan?.intermediateBytes??0)+(conversion||resizing||filterPlan?4n*BigInt(layout.bytes)+6n*BigInt(outputLayout.bytes):slots*BigInt(layout.bytes))+(format==='framecrc'?512n:0n)+(codec==='pbm'||pnmEncoder?256n+(pnmEncoder?2n*BigInt(outputLayout.bytes):0n):codec==='bmp'?2n*BigInt(bmpPacketBytes)+65536n:tiff?2n*BigInt(tiffBytes)+262144n:imageCodec?2n*BigInt(imageCodecBytes)+65536n:codec==='mjpeg'?mjpegWorkBytes(outputWidth,outputHeight,outputLayout.bytes,context.budget.maxBufferBytes):0n);
  const gifWriter=gif?new GifOutputWriter(gif,{width:outputWidth,height:outputHeight,pixelFormat:outputLayout.pixelFormat,sampleAspectRatio}):null;
  gifWriter?.assertBudget(context.budget,Number(required));
  const probeStateBytes=codec!=='copy'&&!inputRates.forced&&needsRawVideoRateProbe(frameRate)?rawVideoRateProbeBytes:0;
  if(probeStateBytes>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','Raw video rate probe exceeds the configured payload budget');
  if((filterPlan?.maxFrameBytes??0)>context.budget.maxBufferBytes||layout.bytes>context.budget.maxBufferBytes||outputLayout.bytes>context.budget.maxBufferBytes||required>BigInt(context.budget.maxResidentBytes))throw new ExecutionError('resource-budget','Raw video frame buffers exceed the configured payload budget');
  context.signal.throwIfAborted();const acceptedSource=await context.filesystem.openRead(input.url),rawProbe=await probeRawRead(acceptedSource,context.signal),source=rawProbe.input,parameters={width,height,pixelFormat:layout.pixelFormat,frameRate};
  const encoderRate=codec==='copy'||inputRates.forced?frameRate:stream.decodedRate?stream.decodedRate:rawVideoDecodedRate(frameRate,source.size/BigInt(layout.bytes),layout.bytes),encoderClockChanged=codec!=='copy'&&(encoderRate.num!==frameRate.num||encoderRate.den!==frameRate.den);
  if(matroska&&encoderClockChanged)unsupported('Matroska raw video output with a probed decoder frame rate is not implemented; declare -framerate');
  if(encoderClockChanged&&!synchronize){synchronize=true;timing=parseVideoOutputOptions(output.options,format==='framecrc'||avi||gif||mpegVfr?'framecrc':'rawvideo',{copyTs,directVideoSource:inputTime.seek===0n,numericProfile});}
  const partialBytes=source.size%BigInt(layout.bytes),corruptTail=partialBytes!==0n,copyTail=codec==='copy'&&!exitOnError;
  const video=await openRawVideo(source,{...parameters,partialFrames:copyTail?'packet':'discard',frameRate:demuxFrameRate,maxFrameBytes:context.budget.maxBufferBytes,maxReadBytes:context.budget.maxBufferBytes,signal:context.signal}),ordinaryRange=decodedRawVideoTimeRange(video.info.frameCount,demuxFrameRate,frameRate,inputRates.forced,inputTime,outputTime,{copyTs,frameBytes:video.info.frameBytes,inputSeekSet:input.options.some(option=>option.name==='-ss'),copy:codec==='copy',outputSeekSet:output.options.some(option=>option.name==='-ss'),maxFrames}),frameCount=ordinaryRange.frames;
  let sequence:Image2Sequence|null=null;
  if(image2)sequence=await openImage2Sequence(context,image2,{overwrite,noOverwrite});else await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
  if(rawProbe.failure){if(exitOnError)throw rawProbe.failure;context.reportDiagnostic?.({code:rawProbe.failure.code,message:rawProbe.failure.message});}
  if(ordinaryRange.initializationStart!==undefined)for await(const packet of video.packets(ordinaryRange.initializationStart,1n))decodeRawVideo(packet,parameters,{maxFrameBytes:context.budget.maxBufferBytes,signal:context.signal});
  const inputOnlyRange=decodedRawVideoTimeRange(video.info.frameCount,demuxFrameRate,frameRate,inputRates.forced,inputTime,{seek:0n,duration:null,stop:null},{copyTs,frameBytes:video.info.frameBytes,inputSeekSet:input.options.some(option=>option.name==='-ss'),copy:codec==='copy',outputSeekSet:false,maxFrames:null});
  const sourceBase={num:frameRate.den,den:frameRate.num},clock=timing?rawVideoOutputClock({mode:timing.mode,sinkFrameRate:encoderRate,filterTimeBase:sourceBase,demuxTimeBase:{num:demuxFrameRate.den,den:demuxFrameRate.num},...(timing.outputFrameRate?{outputFrameRate:timing.outputFrameRate}:{}),...(timing.outputMaxFrameRate?{outputMaxFrameRate:timing.outputMaxFrameRate}:{}),...(timing.encoderTimeBase?{encoderTimeBase:timing.encoderTimeBase}:{})}):null;
  const origin=inputOnlyRange.frames?inputOnlyRange.ptsForFrame(0n):0n,trimStart=rescale(outputTime.seek,{num:1n,den:1000000n},sourceBase),skip=trimStart>origin?(trimStart-origin<inputOnlyRange.frames?trimStart-origin:inputOnlyRange.frames):0n,durationUs=resolveDuration(outputTime),trimDuration=durationUs===null?0n:rescale(durationUs,{num:1n,den:1000000n},sourceBase),available=inputOnlyRange.frames-skip,selected=trimDuration>0n&&trimDuration<available?trimDuration:available;
  const range=synchronize?{start:inputOnlyRange.start+skip,frames:selected,ptsForFrame:(index:bigint)=>origin+skip+index,durationForFrame:()=>1n}:ordinaryRange,selectedFrames=range.frames;
  async function* packets():AsyncIterable<MediaPacket>{
    // Output trimming follows filtering: retain scaler history from the input-trim boundary.
    const preroll=codec!=='copy'&&selectedFrames>0n?range.start-inputOnlyRange.start:0n;let processed=0n,emitted=0n,ditherState:PixelDitherState|undefined;
    for await(const source of video.packets(range.start-preroll,selectedFrames+preroll)){
      const hidden=processed<preroll,pts=hidden?range.ptsForFrame(0n)+processed-preroll:range.ptsForFrame(emitted),duration=hidden?1n:range.durationForFrame(emitted++);processed++;const packet={...source,pts,dts:pts,duration,timeBase:codec==='copy'?source.timeBase:{num:frameRate.den,den:frameRate.num}};
      if(codec==='copy'){if(rescaleCopy){const timeBase=copyTimeBase,converted=rescale(pts,source.timeBase,timeBase);yield {...packet,pts:converted,dts:converted,duration:videoPacketDuration(rescale(duration,source.timeBase,timeBase),copyFrameRate,timeBase),timeBase};}else yield packet;}
      else{if(!filterPlan&&(conversion||resizing)&&['pal8','rgb4_byte','bgr4_byte','rgb8','bgr8'].includes(outputLayout.pixelFormat))ditherState??=createPixelDitherState(outputWidth,{maxStateBytes:stateBytes});const options={...(ditherState?{ditherState}:{}),maxFrameBytes:context.budget.maxBufferBytes,maxStateBytes:stateBytes,outputPixelFormat:outputLayout.pixelFormat,filterThreads,scaler,arithmetic:pixelArithmetic,signal:context.signal},decoded=decodeRawVideo(packet,parameters,options),frame=filterPlan?filterPlan.apply(decoded,options):decoded;const converted=resizing?resizeVideoFrame(frame,outputWidth,outputHeight,options):conversion?convertVideoFrame(frame,outputLayout.pixelFormat,options):frame,encoded=mjpeg&&mjpegPixel?encodeMjpeg(mjpegPixel.rangeConvert?convertYuvRangeToJpeg(converted,mjpegPixel.pixelFormat,options):{...converted,pixelFormat:mjpegPixel.pixelFormat},{...mjpeg,bitexact:encoderBitexact,sampleAspectRatio,maxFrameBytes:context.budget.maxBufferBytes,maxPacketBytes:mjpegPacketBound(outputWidth,outputHeight,context.budget.maxBufferBytes),signal:context.signal}):codec==='bmp'?encodeBmp(converted,{...options,maxPacketBytes:context.budget.maxBufferBytes}):tiff?encodeTiffPacket(converted,tiff,{bitexact:encoderBitexact,sampleAspectRatio,swap16:tiffSwap16,maxPacketBytes:context.budget.maxBufferBytes,signal:context.signal}):imageCodec?encodeImageCodecPacket(converted,imageCodec,{sampleAspectRatio,signal:context.signal,rowTail:imageCodecDirect,bitexact:encoderBitexact}):codec==='pbm'?encodePbm(converted,{...options,maxPacketBytes:context.budget.maxBufferBytes}):pnmEncoder?encodeRawPnm(converted,pnmEncoder,{...options,maxPacketBytes:context.budget.maxBufferBytes}):encodeRawVideo(converted,synchronize?frameRate:encoderRate,options);if(!hidden)yield encoded;}
    }
  }
  const syncTimeBase=clock&&(inputOnlyRange.frames===0n&&inputOnlyRange.initializationStart===undefined)?sourceBase:clock?.timeBase;
  async function* synchronizedPackets():AsyncIterable<MediaPacket>{
    if(!clock||!syncTimeBase)throw new Error('Missing synchronization clock');
    const sync=createVideoEncoderSync<MediaPacket>({mode:clock.mode,timeBase:syncTimeBase,startTimeUs:outputTime.seek});let emitted=0n;
    const deadline=durationUs===null?null:(durationUs*syncTimeBase.den+syncTimeBase.num*1000000n-1n)/(syncTimeBase.num*1000000n);
    function* drain(runs:ReturnType<typeof sync.push>):Iterable<MediaPacket>{for(const run of runs)for(let i=0n;i<run.count;i++){context.signal.throwIfAborted();const pts=run.firstPts+i;if(maxFrames!==null&&emitted>=maxFrames||deadline!==null&&pts>=deadline)return;emitted++;yield {...run.payload,pts,dts:pts,duration:videoPacketDuration(run.duration,clock!.frameRate,syncTimeBase!),timeBase:syncTimeBase!};}}
    async function* frames():AsyncIterable<MediaPacket>{if(maxFrames===0n||durationUs===0n)return;for await(const packet of packets()){yield* drain(sync.push({payload:packet,pts:{value:packet.pts!,timeBase:sourceBase},duration:packet.duration!}));if(maxFrames!==null&&emitted>=maxFrames||deadline!==null&&sync.nextPts>=deadline)return;}yield* drain(sync.finish());}
    try{yield* frames();await fencePbmSource(source,context.signal);}finally{sync.dispose();}
  }
  if(sequence){
    // Image encoders always run synchronized (CFR for image2, like image2pipe); every packet is one file.
    if(!clock||!syncTimeBase)throw new Error('Missing image2 synchronization clock');
    try{for await(const packet of synchronizedPackets())await sequence.write(packet.data,packet.pts!);}catch(error){sequence.published(error);}
    try{finishRawVideoEof(context,{size:source.size,frameBytes:layout.bytes,output:output.url,copy:false,exitOnError,maxErrorRate});}catch(error){if(error instanceof RawVideoPublishedFailure)throw new RawVideoPublishedFailure(error.code,error.message,error.exitCode,[...sequence.outputs]);throw error;}
    return [...sequence.outputs];
  }
  if(mpeg){
    if(!clock||!syncTimeBase)throw new Error('Missing MPEG video synchronization clock');
    await writeMpegVideo(context,mpeg,{width:outputWidth,height:outputHeight,pixelFormat:outputLayout.pixelFormat,frameRate:clock.frameRate,sampleAspectRatio,arithmetic:pixelArithmetic},synchronizedPackets());
    finishRawVideoEof(context,{size:source.size,frameBytes:layout.bytes,output:output.url,copy:false,exitOnError,maxErrorRate});
    return [output.url];
  }
  context.signal.throwIfAborted();const opened=await context.filesystem.openWrite(output.url,{overwrite}),destination={write:opened.write.bind(opened),abort:opened.abort.bind(opened),async commit(){if(corruptTail||source.size===0n)await fencePbmSource(source,context.signal);await opened.commit();}},options={allowPartialPackets:copyTail,metadataProfile:'ffmpeg-9.0.2' as const,frameCount,duration:range.durationForFrame,timestamp:range.ptsForFrame,maxWriteBytes:context.budget.maxBufferBytes,bitexact,signal:context.signal};
  const noDecodedInput=codec!=='copy'&&inputRates.forced&&!corruptTail&&inputOnlyRange.frames===0n&&inputOnlyRange.initializationStart===undefined;
  const outputParameters={...parameters,...(noDecodedInput?{frameRate:demuxFrameRate}:{}),width:outputWidth,height:outputHeight,pixelFormat:outputLayout.pixelFormat};
  const muxRate=videoFrameRate(outputParameters.frameRate),muxTimeBase=clock&&syncTimeBase?syncTimeBase:encoderClockChanged?{num:encoderRate.den,den:encoderRate.num}:rescaleCopy?copyTimeBase:{num:muxRate.den,den:muxRate.num};
  describeVideoOutput(context,output.url,{width:outputWidth,height:outputHeight,pixelFormat:outputLayout.pixelFormat,timeBase:muxTimeBase,sampleAspectRatio,configured:inputOnlyRange.frames>0n||inputOnlyRange.initializationStart!==undefined});
  if(matroska)await muxMatroskaRawVideo(destination,packets(),{pixelFormat:outputLayout.pixelFormat,width:outputWidth,height:outputHeight,frameRate,maxResidentBytes:context.budget.maxResidentBytes,maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});
  else if(gifWriter){
    if(!clock||!syncTimeBase)throw new Error('Missing GIF synchronization clock');
    await muxGifVideo(destination,gifWriter,synchronizedPackets(),clock.frameRate,context);
  }
  else if(avi){
    // ff_put_bmp_header: stream copy keeps the demuxer's bits_per_coded_sample (0 for rawvideo input, written as 24); rawvideodec's bit rate is frame bytes * 8 / time base.
    const demuxBase={num:demuxFrameRate.den,den:demuxFrameRate.num},copyBitRate=(BigInt(layout.bytes)*8n*demuxBase.den*2n+demuxBase.num)/(2n*demuxBase.num);
    if(avi.copy&&(rescaleCopy||corruptTail))unsupported('AVI stream copy with a changed rate or a partial last frame is not implemented');
    if(avi.copy&&(aviRawVideoTag(outputLayout.pixelFormat)?.tag??0)===0)throw new ExecutionError('invalid-arguments','AVI stream copy of BI_RGB rawvideo fails in native (ff_reshuffle_raw_rgb: Invalid argument)',{exitCode:234});
    const description:AviVideoDescription={width:outputWidth,height:outputHeight,pixelFormat:outputLayout.pixelFormat,timeBase:muxTimeBase,frameRate:clock&&syncTimeBase?clock.frameRate:muxRate,sampleAspectRatio,bitexact,durationUs:durationUs??(demuxFrameRate.num>0n?video.info.frameCount*1000000n*demuxFrameRate.den/demuxFrameRate.num:null),...(avi.copy?{copy:{bitRate:copyBitRate,bitsPerCodedSample:0}}:{})};
    if(clock&&syncTimeBase)await muxAviVideoBuffered(destination,description,synchronizedPackets(),context);
    else if(encoderClockChanged)unsupported('AVI output with a changed encoder clock is not implemented');
    else await muxAviVideoTimed(destination,description,{count:frameCount,timestamp:range.ptsForFrame,duration:range.durationForFrame,timeBase:codec==='copy'?demuxBase:sourceBase},packets(),context);
  }
  else if(clock&&syncTimeBase)await muxTimedRawVideo(destination,synchronizedPackets(),{sampleAspectRatio,codecId:codec==='bmp'?'bmp':codec==='pbm'?'pbm':codec==='mjpeg'?'mjpeg':codec==='tiff'?'tiff':imageCodec?imageCodec.codec:pnmEncoder??'rawvideo',maxPacketBytes:codec==='pbm'||codec==='bmp'||codec==='mjpeg'||codec==='tiff'||imageCodec||pnmEncoder?context.budget.maxBufferBytes:outputLayout.bytes,width:outputWidth,height:outputHeight,pixelFormat:outputLayout.pixelFormat,timeBase:syncTimeBase,framecrc:format==='framecrc',...(listing?{listing}:{}),bitexact,maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});
  else if(encoderClockChanged)await muxTimedRawVideo(destination,packets(),{allowPartialPackets:copyTail,sampleAspectRatio,maxPacketBytes:outputLayout.bytes,width:outputWidth,height:outputHeight,pixelFormat:outputLayout.pixelFormat,timeBase:{num:encoderRate.den,den:encoderRate.num},framecrc:format==='framecrc',...(listing?{listing}:{}),bitexact,maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});
  else if(rescaleCopy)await muxTimedRawVideo(destination,packets(),{allowPartialPackets:copyTail,sampleAspectRatio,maxPacketBytes:outputLayout.bytes,width:outputWidth,height:outputHeight,pixelFormat:outputLayout.pixelFormat,timeBase:copyTimeBase,framecrc:format==='framecrc',...(listing?{listing}:{}),bitexact,maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});
  else if(displayAspect||inputAspect)await muxTimedRawVideo(destination,packets(),{allowPartialPackets:copyTail,sampleAspectRatio,maxPacketBytes:outputLayout.bytes,width:outputWidth,height:outputHeight,pixelFormat:outputLayout.pixelFormat,timeBase:{num:outputParameters.frameRate.den,den:outputParameters.frameRate.num},framecrc:format==='framecrc',...(listing?{listing}:{}),bitexact,maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});
  else if(format==='framecrc')await muxRawVideoFrameCrc(destination,outputParameters,packets(),{...options,...(listing?{listing}:{})});else await muxRawVideo(destination,outputParameters,packets(),options);
  finishRawVideoEof(context,{size:source.size,frameBytes:layout.bytes,output:output.url,copy:codec==='copy',exitOnError,maxErrorRate});
  return [output.url];
  }finally{filterPlan?.dispose();}
}
/** One tiffenc.c packet for the synchronized pipeline (flags and clock of the rawvideo packet it replaces). */
function encodeTiffPacket(picture:Parameters<typeof encodeTiff>[0],settings:NonNullable<ReturnType<typeof parseTiffEncoderOptions>>,options:{readonly bitexact:boolean;readonly sampleAspectRatio:Rational;readonly swap16:boolean;readonly maxPacketBytes:number;readonly signal:AbortSignal}):MediaPacket{
  const data=encodeTiff(picture,{compression:settings.compression,dpi:settings.dpi,sampleAspectRatio:options.sampleAspectRatio,bitexact:options.bitexact,swap16:options.swap16,maxPacketBytes:options.maxPacketBytes,signal:options.signal});
  const pts=picture.pts;
  return {streamIndex:0,data,pts:pts?pts.value:null,dts:pts?pts.value:null,duration:1n,timeBase:pts?{...pts.timeBase}:{num:1n,den:25n},flags:1};
}
/** The gif encoder and muxer over synchronized rawvideo packets (tight frames, encoder time base). */
async function muxGifVideo(output:WriteHandle,writer:GifOutputWriter,packets:AsyncIterable<MediaPacket>,frameRate:Rational,context:BackendContext):Promise<void>{
  const {signal}=context,limit=context.budget.maxBufferBytes;
  const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=limit){signal.throwIfAborted();await output.write(data.subarray(at,at+limit));signal.throwIfAborted();}};
  try{
    for await(const packet of packets){signal.throwIfAborted();await write(writer.push(packet.data,packet.pts!,packet.duration??0n,packet.timeBase,frameRate,signal));}
    await write(writer.finish());signal.throwIfAborted();await output.commit();
  }catch(error){try{await output.abort(error);}catch(cleanup){throw new AggregateError([error,cleanup],'GIF output and cleanup failed');}throw error;}
}
/** The encoder's per-picture symbol buffer (64 symbols of 6 bytes per block, 12 blocks per macroblock at most), the range-converted picture and two packets. */
function mjpegWorkBytes(width:number,height:number,frameBytes:number,maxPacketBytes:number):bigint{
  const macroblocks=BigInt((width+15)>>4)*BigInt((height+15)>>4);
  return macroblocks*12n*64n*6n+BigInt(frameBytes)+2n*BigInt(mjpegPacketBound(width,height,maxPacketBytes));
}
/** A bound on one MJPEG packet: the headers plus 64 coefficients of at most 27 bits per block, doubled by 0xFF escaping. */
function mjpegPacketBound(width:number,height:number,maxPacketBytes:number):number{
  return Math.min(maxPacketBytes,2048+((width+15)>>4)*((height+15)>>4)*12*440);
}
