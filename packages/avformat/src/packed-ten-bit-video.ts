// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped fftools routing for the packed 10-bit codecs: raw v210/v210x
// demuxing (libavformat/rawvideodec.c), the rawvideo demuxer with a forced
// decoder (ffmpeg_demux.c choose_decoder), encoder pixel-format selection
// (v210enc.c/r210enc.c pix_fmts), decode error rate and corrupt-packet exits
// (ffmpeg_dec.c, ffmpeg_demux.c) at pinned commit
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8, and the dpx encoder of gbrp10le
// rawvideo into image2 files, image2pipe, rawvideo or framecrc. See NOTICE-V210
// and NOTICE-DPX.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {highDepthPixelLayout,isHighDepthPixelFormat,parseVideoFrameRate,parseVideoSize,pixelLayout,resolveVideoPixelFormatName} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,MediaPacket,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {V210Error,createV210Decoder,decodeR210,decodeRawVideo,decodeV210x,dpxPacketBytes,encodeDpx,encodeR210,encodeRawVideo,encodeV210,r210PacketBytes,resolveV210Stride,v210EncoderInitError,v210PacketBytes,v210xDecoderInitError} from '@edge-ffmpeg/avcodec';
import {muxPackedVideo,openFixedPacketVideo,v210DemuxPacketBytes} from '@edge-ffmpeg/containers';
import {canConvertPixelFormat,convertVideoFrame,pixelConversionStateBytes,UnstablePixelReferenceError} from '@edge-ffmpeg/swscale';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {assertOutputPolicy} from './output-policy.js';
import {probeRawRead} from './raw-read-probe.js';
import {fencePbmSource} from './pbm-source-fence.js';
import {RawVideoPublishedFailure} from './raw-video-eof.js';
import {parseNativeFloatOption} from './native-float-option.js';
import {videoFilterThreads} from './video-filter-thread-options.js';
import {needsRawVideoRateProbe} from './raw-video-rate.js';
import {claimImage2Output,openImage2Sequence} from './image2-output.js';
import {parseImageCodecEncoderOptions} from './image-codec-output.js';
type Decoder='rawvideo'|'v210'|'v210x'|'r210'|'r10k';
type Encoder='rawvideo'|'copy'|'v210'|'r210'|'r10k'|'dpx';
const packedDecoders:readonly string[]=['v210','v210x','r210','r10k'],packedEncoders:readonly string[]=['v210','r210','r10k'];
/** Recognized but deliberately unported relatives; requests for them get an explicit refusal here. */
const refusedCodecs:readonly string[]=['avrp','avui','012v'];
const codecNames:readonly string[]=['-c','-codec','-c:v','-codec:v','-c:v:0','-codec:v:0','-c:0','-codec:0','-vcodec'];
/** The 8-bit layouts for which the pinned Native v210 format negotiation selects yuv422p (probed). */
const v210EightBitSources:readonly string[]=['gray','rgb24','bgr24','rgba','bgra','argb','abgr','yuv420p','yuv422p','yuv444p','yuva420p','nv12','nv21','gbrp'];
const lastValue=(options:readonly Option[],names:readonly string[])=>options.filter(option=>names.includes(option.name)).at(-1)?.value??null;
const inputFormat=(options:readonly Option[])=>lastValue(options,['-f']);
function inputPixelFormat(options:readonly Option[]):string|null{const value=lastValue(options,['-pixel_format','-pix_fmt']);return value===null?null:resolveVideoPixelFormatName(value)??value;}
/** Commands owned by this backend: raw v210/v210x input, a forced packed decoder,
 * a packed encoder, a 16-bit-container rawvideo layout, or a refused relative. */
export function wantsPackedTenBitVideo(command:ParsedCommand):boolean{
 if(command.inputs.some(input=>['v210','v210x'].includes(inputFormat(input.options)??'')))return true;
 if(!command.inputs.some(input=>inputFormat(input.options)==='rawvideo'))return false;
 const decoders=command.inputs.map(input=>lastValue(input.options,codecNames)),encoders=command.outputs.map(output=>lastValue(output.options,codecNames));
 return decoders.some(name=>name!==null&&(packedDecoders.includes(name)||refusedCodecs.includes(name)))||encoders.some(name=>name!==null&&(packedEncoders.includes(name)||refusedCodecs.includes(name)))||command.inputs.some(input=>isHighDepthPixelFormat(inputPixelFormat(input.options)??''));
}
interface Layout {readonly pixelFormat:string;readonly bytes:number}
function frameLayout(pixelFormat:string,width:number,height:number):Layout{return isHighDepthPixelFormat(pixelFormat)?highDepthPixelLayout(pixelFormat,width,height):pixelLayout(pixelFormat,width,height);}
/** Tight high-depth planes to one rawvideo packet (the decoders already own tight storage). */
function tightPacket(frame:VideoFrameData,timeBase:Rational):MediaPacket{
 const layout=highDepthPixelLayout(frame.pixelFormat,frame.width,frame.height),data=new Uint8Array(layout.bytes);
 for(const [index,plane]of layout.planes.entries()){const source=frame.planes[index],stride=frame.linesizes[index]!;if(!source||stride<plane.rowBytes)throw new Error('Invalid high-depth frame planes');for(let row=0;row<plane.height;row++)data.set(source.subarray(row*stride,row*stride+plane.rowBytes),plane.offset+row*plane.rowBytes);}
 if(frame.pts===null)throw new Error('Missing decoded frame timestamp');
 return {streamIndex:0,data,pts:frame.pts.value,dts:frame.pts.value,duration:1n,timeBase:{...timeBase},flags:1};
}
/** Finite one-input/one-output execution of the scoped packed 10-bit routes. */
export async function executePackedTenBitVideo(command:ParsedCommand,context:BackendContext,pixelArithmetic:PixelArithmetic='aarch64',numericProfile:ExpressionNumericProfile=pixelArithmetic==='x86_64'?'linux-x64':'darwin-arm64'):Promise<readonly string[]>{
 const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
 const invalid=(message:string,exitCode:number):never=>{throw new ExecutionError('invalid-arguments',message,{exitCode});};
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('Packed 10-bit video requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/')unsupported('Packed 10-bit video requires absolute virtual file paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
 let overwrite=false,noOverwrite=false,exitOnError=false,maxErrorRate=Math.fround(2/3);
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name==='-xerror'||option.name==='-noxerror')exitOnError=option.name==='-xerror';
  else if(option.name==='-max_error_rate')maxErrorRate=parseNativeFloatOption(option.value??'',option.name,numericProfile);
  else if(option.name==='-cpuflags'&&option.value==='0')pixelArithmetic='scalar';
  else if(option.name!=='-hide_banner'&&option.name!=='-filter_threads')unsupported(`Unsupported packed 10-bit global option: ${option.name}`);
 }
 // Input: demuxer private options, then the forced decoder.
 const format=inputFormat(input.options);
 if(format!=='rawvideo'&&format!=='v210'&&format!=='v210x')unsupported('Packed 10-bit video input requires -f rawvideo, v210 or v210x');
 let width=0,height=0,frameRate:Rational={num:25n,den:1n},pixelFormat='yuv420p',decoderName:string|null=null,customStrideText:string|null=null;
 for(const option of input.options){
  if(option.name==='-f')continue;
  if(option.name==='-video_size'||option.name==='-s'){try{({width,height}=parseVideoSize(option.value??''));}catch{invalid('Invalid packed video input size',234);}}
  else if(option.name==='-framerate'){try{frameRate=parseVideoFrameRate(option.value??'',numericProfile);}catch(error){invalid(error instanceof Error?error.message:String(error),234);}}
  else if(option.name==='-pixel_format'||option.name==='-pix_fmt'){
   // pixel_format belongs to the rawvideo demuxer class only (rawvideo_options[V210_OPTION_OFFSET]).
   if(format!=='rawvideo')invalid('Option pixel_format not found.',8);
   const name=resolveVideoPixelFormatName(option.value??'');if(!name)unsupported(`Unsupported packed video input pixel format: ${option.value}`);pixelFormat=name!;
  }
  else if(codecNames.includes(option.name))decoderName=option.value;
  else if(option.name==='-custom_stride')customStrideText=option.value??'';
  else if(option.name!=='-bitexact'&&!(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported(`Unsupported packed 10-bit input option: ${option.name}`);
 }
 if(width===0||height===0)invalid('Picture size 0x0 is invalid',234);
 const decoder=(decoderName??(format==='rawvideo'?'rawvideo':format)) as Decoder;
 if(refusedCodecs.includes(decoder))unsupported(`The ${decoder} decoder is not implemented; only v210, v210x, r210 and r10k are scoped`);
 if(format==='rawvideo'?!['rawvideo',...packedDecoders].includes(decoder):decoder!==format)unsupported(`Decoder ${decoder} is not supported for -f ${format} input`);
 if(customStrideText!==null&&decoder!=='v210')unsupported('custom_stride is a v210 decoder option');
 if(needsRawVideoRateProbe(frameRate))unsupported('Packed 10-bit video supports frame rates from 5 up to 101 fps (no stream-info rate probe)');
 // Output: an image2 output was rewritten to image2pipe with its encoder (prepareImage2Output); one file per packet.
 const image2=claimImage2Output(context,output.url);
 const codecFlagOptions:Option[]=[];let encoderBitexact=false;
 let encoderName:string|null=null,outputFormat:string|null=null,outputPixel:string|null=null,maxFrames:bigint|null=null,bitexact=false,maps=0;
 for(const option of output.options){
  if(codecNames.includes(option.name))encoderName=option.value;
  else if(option.name==='-f')outputFormat=option.value;
  else if(option.name==='-pix_fmt')outputPixel=option.value;
  else if(['-frames','-frames:v','-frames:v:0','-frames:0','-vframes'].includes(option.name)){try{maxFrames=parseFrameLimit(option.value??'');}catch(error){invalid(error instanceof Error?error.message:String(error),234);}}
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')){bitexact=true;if(option.name==='-bitexact')encoderBitexact=true;}
  else if(option.name==='-map'){if(++maps>1||!['0','0:0','0:v','0:v:0'].includes(option.value??''))unsupported('Only one packed video stream mapping is supported');}
  else if(option.name==='-flags')codecFlagOptions.push(option);
  else if(!['-an','-sn','-dn'].includes(option.name))unsupported(`Unsupported packed 10-bit output option: ${option.name}`);
 }
 const encoder=(encoderName??'rawvideo') as Encoder;
 if(refusedCodecs.includes(encoder))unsupported(`The ${encoder} encoder is not implemented; only v210, r210 and r10k are scoped`);
 if(!['rawvideo','copy','dpx',...packedEncoders].includes(encoder))unsupported(`Unsupported packed 10-bit output codec: ${encoder}`);
 if(codecFlagOptions.length&&encoder!=='dpx')unsupported('Unsupported packed 10-bit output option: -flags');
 // dpxenc.c reads AV_CODEC_FLAG_BITEXACT (the creator field).
 const dpxBitexact=encoder==='dpx'&&(parseImageCodecEncoderOptions('dpx',codecFlagOptions,numericProfile).bitexact||encoderBitexact);
 // Native only applies custom_stride when it opens the v210 decoder; stream copy logs the range error and continues.
 const customStride=customStrideText===null?null:parseCustomStride(customStrideText,unsupported,encoder==='copy'?(message:string)=>unsupported(`Stream copy ignores an invalid custom_stride (${message})`):invalid);
 if(image2&&encoder!=='dpx')unsupported(`image2 output with the ${encoder} encoder is not implemented for packed 10-bit video`);
 if(outputFormat===null)unsupported('Packed 10-bit video output requires explicit -f rawvideo or -f framecrc');
 if(['mov','mp4','avi','yuv4mpegpipe','matroska','nut'].includes(outputFormat!))unsupported(`The ${outputFormat} muxer is not implemented for packed 10-bit video; use -f rawvideo or -f framecrc`);
 if(outputFormat!=='rawvideo'&&outputFormat!=='framecrc'&&!(encoder==='dpx'&&outputFormat==='image2pipe'))unsupported(`Unsupported packed 10-bit output format: ${outputFormat}`);
 const filterThreads=videoFilterThreads(command.global,numericProfile,encoder==='copy');
 // Demuxed packet size and decoded frame layout.
 let packetBytes:number;
 if(format==='rawvideo'){try{packetBytes=frameLayout(pixelFormat,width,height).bytes;}catch(error){unsupported(error instanceof Error?error.message:String(error));}}
 else{try{packetBytes=v210DemuxPacketBytes(width,height);}catch(error){unsupported(error instanceof Error?error.message:String(error));}}
 const decodedFormat=decoder==='rawvideo'?pixelFormat:decoder==='v210'?'yuv422p10le':decoder==='v210x'?'yuv422p16le':'gbrp10le';
 // Decoder initialization errors precede output creation (Native: "Error while opening decoder").
 if(encoder!=='copy'&&decoder==='v210x'){const error=v210xDecoderInitError(width);if(error)invalid(error,234);}
 const checkPacket=(size:number)=>{
  if(decoder==='v210')resolveV210Stride(width,height,size,customStride??0);
  else if(decoder==='v210x'){if(size<Math.trunc(width*height*8/3))throw new V210Error('Packet too small');}
  else if(decoder==='r210'||decoder==='r10k'){if(size<r210PacketBytes(decoder,width,height))throw new V210Error('packet too small');}
  else if(size!==packetBytes)throw new V210Error('Invalid buffer size');
 };
 if(encoder!=='copy')try{checkPacket(packetBytes!);}catch(error){if(error instanceof V210Error)unsupported(`Every ${decoder} packet fails to decode (${error.message}); refused before output`);throw error;}
 // Encoder pixel format negotiation: identity or the probed 8-bit -> yuv422p v210 conversion.
 let encoderFormat=decodedFormat;
 if(encoder==='v210'){
  encoderFormat=decodedFormat==='yuv422p10le'||decodedFormat==='yuv422p'?decodedFormat:v210EightBitSources.includes(decodedFormat)?'yuv422p':unsupported(`v210 encoding from ${decodedFormat} needs a conversion that is not implemented`);
  if(outputPixel!==null){const requested=resolveVideoPixelFormatName(outputPixel);if(requested!==encoderFormat&&!(requested==='yuv422p'&&v210EightBitSources.includes(decodedFormat)))unsupported(`v210 output pixel format ${outputPixel} from ${decodedFormat} is not implemented`);}
  const initError=v210EncoderInitError(width);if(initError)throw new ExecutionError('encoder-open',`${initError} (Error while opening encoder)`,{exitCode:234});
 }else if(encoder==='r210'||encoder==='r10k'){
  if(decodedFormat!=='gbrp10le')unsupported(`${encoder} encoding from ${decodedFormat} needs a conversion to gbrp10le that is not implemented`);
  if(outputPixel!==null&&resolveVideoPixelFormatName(outputPixel)!=='gbrp10le')unsupported(`${encoder} output pixel format ${outputPixel} is not implemented`);
 }else if(encoder==='dpx'){
  // pick_format over dpxenc.c CODEC_PIXFMTS (probed): gbrp10le stays, yuv422p10le gives gbrp10be and yuv422p16le rgb48be.
  if(decodedFormat!=='gbrp10le')unsupported(`dpx encoding from ${decodedFormat} needs a conversion to ${decodedFormat==='yuv422p10le'?'gbrp10be':'rgb48be'} that is not implemented`);
  if(outputPixel!==null&&resolveVideoPixelFormatName(outputPixel)!=='gbrp10le')unsupported(`dpx output pixel format ${outputPixel} from gbrp10le is not implemented`);
 }else if(encoder==='rawvideo'){
  if(outputPixel!==null&&resolveVideoPixelFormatName(outputPixel)!==decodedFormat)unsupported(`Conversion from ${decodedFormat} to ${outputPixel} is not implemented for packed 10-bit video`);
  if(!isHighDepthPixelFormat(decodedFormat))unsupported('8-bit rawvideo re-encoding belongs to the rawvideo path');
 }else if(outputPixel!==null)unsupported('Stream copy cannot change the pixel format');
 const conversion=encoderFormat!==decodedFormat;
 const encodedBytes=encoder==='copy'?packetBytes!:encoder==='v210'?v210PacketBytes(width,height):encoder==='rawvideo'?frameLayout(decodedFormat,width,height).bytes:encoder==='dpx'?dpxPacketBytes(encoderFormat,width,height):r210PacketBytes(encoder,width,height);
 let stateBytes=0;
 if(conversion){
  if(!canConvertPixelFormat(decodedFormat,encoderFormat))unsupported(`Pixel conversion ${decodedFormat} to ${encoderFormat} is not implemented`);
  try{stateBytes=pixelConversionStateBytes(decodedFormat,encoderFormat,width,height,pixelArithmetic);}catch(error){if(error instanceof UnstablePixelReferenceError)unsupported(error.message);throw error;}
 }
 const decodedBytes=encoder==='copy'?0:frameLayout(decodedFormat,width,height).bytes,convertedBytes=conversion?frameLayout(encoderFormat,width,height).bytes:0;
 const required=BigInt(stateBytes)+3n*BigInt(packetBytes!)+2n*BigInt(decodedBytes)+2n*BigInt(convertedBytes)+2n*BigInt(encodedBytes)+(outputFormat==='framecrc'?512n:0n);
 const maxBuffer=context.budget.maxBufferBytes;
 if(packetBytes!>maxBuffer||decodedBytes>maxBuffer||convertedBytes>maxBuffer||encodedBytes>maxBuffer||required>BigInt(context.budget.maxResidentBytes))throw new ExecutionError('resource-budget','Packed 10-bit video buffers exceed the configured payload budget');
 // Source, then output policy, then output creation.
 context.signal.throwIfAborted();
 const accepted=await context.filesystem.openRead(input.url),rawProbe=await probeRawRead(accepted,context.signal),source=rawProbe.input;
 const video=await openFixedPacketVideo(source,{packetBytes:packetBytes!,frameRate,maxReadBytes:maxBuffer,maxFrameBytes:maxBuffer,signal:context.signal});
 // The short final packet either decodes (e.g. a v210 small-padding stride) or is one decode error.
 const corruptTail=video.info.tailBytes>0,includeTail=corruptTail&&!exitOnError;
 let tailError:string|null=null;
 if(corruptTail&&encoder!=='copy')try{checkPacket(video.info.tailBytes);}catch(error){if(!(error instanceof V210Error))throw error;tailError=error.message;}
 // Whether Native sees the tail under a -frames limit depends on its threaded read-ahead. Probed on the
 // pinned binary: a limit at or past the last full packet always reaches it; an earlier limit is racy
 // (decode vs stream copy, packet size). Such commands are refused when the tail would change the exit.
 const tailErrorRate=tailError!==null&&includeTail?1/(Number(video.info.fullPackets)+1):0;
 const tailDecidesExit=corruptTail&&(exitOnError||encoder!=='copy'&&tailErrorRate>maxErrorRate);
 if(tailDecidesExit&&maxFrames!==null&&maxFrames<video.info.fullPackets)unsupported('A -frames limit before the last full packet makes Native\'s handling of the incomplete final packet (-xerror, -max_error_rate) depend on read-ahead timing; refused before output');
 const sequence=image2?await openImage2Sequence(context,image2,{overwrite,noOverwrite}):null;
 if(!sequence)await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
 if(rawProbe.failure){if(exitOnError)throw rawProbe.failure;context.reportDiagnostic?.({code:rawProbe.failure.code,message:rawProbe.failure.message});}
 const timeBase={num:frameRate.den,den:frameRate.num};
 const codecOptions={maxFrameBytes:maxBuffer,signal:context.signal},v210Decoder=decoder==='v210'&&encoder!=='copy'?createV210Decoder({width,height,customStride:customStride??0,...codecOptions,onWarning:message=>context.reportDiagnostic?.({code:'v210-padding',message})}):null;
 const decode=(packet:MediaPacket):VideoFrameData=>{
  if(v210Decoder)return v210Decoder.decode(packet);
  if(decoder==='v210x')return decodeV210x(packet,{width,height,...codecOptions,onWarning:message=>context.reportDiagnostic?.({code:'v210x-padding',message})});
  if(decoder==='r210'||decoder==='r10k')return decodeR210(packet,{codec:decoder,width,height,...codecOptions});
  if(packet.data.length!==packetBytes)throw new V210Error('Invalid buffer size');
  return isHighDepthPixelFormat(pixelFormat)?tightFrame(packet,pixelFormat,width,height):decodeRawVideo(packet,{width,height,pixelFormat},codecOptions);
 };
 const encode=(frame:VideoFrameData):MediaPacket=>{
  const options={...codecOptions,maxStateBytes:stateBytes,outputPixelFormat:encoderFormat,filterThreads,arithmetic:pixelArithmetic};
  const converted=conversion?convertVideoFrame(frame,encoderFormat,options):frame;
  if(encoder==='v210')return encodeV210(converted,frameRate,codecOptions);
  if(encoder==='r210'||encoder==='r10k')return encodeR210(converted,encoder,frameRate,codecOptions);
  if(encoder==='dpx'){if(converted.pts===null)throw new Error('Missing decoded frame timestamp');return {streamIndex:0,data:encodeDpx(converted,{bitexact:dpxBitexact,sampleAspectRatio:{num:0n,den:1n},signal:context.signal}),pts:converted.pts.value,dts:converted.pts.value,duration:1n,timeBase:{...timeBase},flags:1};}
  return isHighDepthPixelFormat(converted.pixelFormat)?tightPacket(converted,timeBase):encodeRawVideo(converted,frameRate,codecOptions);
 };
 async function* packets():AsyncIterable<MediaPacket>{
  let emitted=0n;if(maxFrames===0n)return;
  for await(const packet of video.packets(0n,video.info.fullPackets+1n,includeTail)){
   context.signal.throwIfAborted();
   if(encoder==='copy')yield packet;
   else{
    if(packet.flags===3&&tailError!==null){context.reportDiagnostic?.({code:'decode-error',message:`${decoder}: ${tailError}`});continue;}
    yield encode(decode(packet));
   }
   if(maxFrames!==null&&++emitted>=maxFrames)return;
  }
  await fencePbmSource(source,context.signal);
 }
 if(sequence){
  try{for await(const packet of packets())await sequence.write(packet.data,packet.pts!);}catch(error){sequence.published(error);}
  const published=[...sequence.outputs];
  if(corruptTail){context.reportDiagnostic?.({code:'corrupt-input-packet',message:'Incomplete packed video packet at end of input'});if(exitOnError)throw new RawVideoPublishedFailure('corrupt-input-packet','Corrupt packed video input packet',183,published);}
  if(tailErrorRate>maxErrorRate)throw new RawVideoPublishedFailure('decode-error-rate','Packed video decode error rate exceeds maximum',69,published);
  return published;
 }
 context.signal.throwIfAborted();
 const opened=await context.filesystem.openWrite(output.url,{overwrite}),destination={write:opened.write.bind(opened),abort:opened.abort.bind(opened),commit:opened.commit.bind(opened)};
 const codecId:string=encoder==='copy'?(format==='rawvideo'?decoder:format!):encoder;
 await muxPackedVideo(destination,packets(),{codecId,width,height,timeBase,framecrc:outputFormat==='framecrc',bitexact,maxPacketBytes:Math.max(packetBytes!,encodedBytes),maxWriteBytes:maxBuffer,signal:context.signal});
 // ffmpeg_demux.c: a corrupt packet with -xerror ends the input with AVERROR_INVALIDDATA after the earlier frames were muxed.
 if(corruptTail){context.reportDiagnostic?.({code:'corrupt-input-packet',message:'Incomplete packed video packet at end of input'});if(exitOnError)throw new RawVideoPublishedFailure('corrupt-input-packet','Corrupt packed video input packet',183,[output.url]);}
 if(encoder!=='copy'&&tailErrorRate>maxErrorRate)throw new RawVideoPublishedFailure('decode-error-rate','Packed video decode error rate exceeds maximum',69,[output.url]);
 return [output.url];
}
function tightFrame(packet:MediaPacket,pixelFormat:string,width:number,height:number):VideoFrameData{
 const layout=highDepthPixelLayout(pixelFormat,width,height),data=packet.data.slice();
 return {width,height,pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:packet.pts===null?null:{value:packet.pts,timeBase:{...packet.timeBase}},metadata:{}};
}
/** v210 custom_stride (AV_OPT_TYPE_INT, range [-1, INT_MAX]). Out-of-range decimal literals fail like
 * the av_opt_set range check (exit 222); in-range values must be plain integers here. */
function parseCustomStride(text:string,unsupported:(message:string)=>never,invalid:(message:string,exitCode:number)=>never):number{
 if(/^-?\d{1,10}$/.test(text)&&Number(text)>=-1&&Number(text)<=2147483647)return Number(text);
 const value=/^[ \t\n\r\v\f]*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)?Number(text.trim()):NaN;
 if(Number.isFinite(value)&&Math.abs(value)<1e21&&(value< -1||value>2147483647))return invalid(`Value ${value.toFixed(6)} for parameter 'custom_stride' out of range [-1 - 2.14748e+09]`,222);
 return unsupported('Only decimal integer custom_stride values from -1 to 2147483647 are supported');
}
