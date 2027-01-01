// SPDX-License-Identifier: LGPL-2.1-or-later
// Decoded JPEG input (jpeg_pipe, image2pipe -c:v mjpeg, or the image2 demuxer's single file) to rawvideo, framecrc
// and framemd5 outputs, with the linear video filter chain, -pix_fmt and -s. The decoder error policy follows
// fftools/ffmpeg_dec.c (-xerror, the float32 max_error_rate check), timestamps the image2pipe clock and
// ffmpeg_enc.c CFR/VFR synchronisation, the encoder sample aspect ratio the filter links (scale's av_mul_q,
// transpose's swap) and av_image_check_sar, and the IDCT choice ff_idctdsp_init(_aarch64) makes for -idct.
// EXIF orientation (which the CLI's autorotation would apply), pictures whose undecoded area would show a reused
// buffer, dimension or format changes mid-stream and other options are refused. See ../NOTICE-MJPEG.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ExecutionBackend} from '@edge-ffmpeg/core';
import type {ExpressionNumericProfile,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {parseVideoFrameRate,parseVideoSize,scaleSampleAspectRatio} from '@edge-ffmpeg/avutil';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import type {Option} from '@edge-ffmpeg/cli';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {createMjpegDecoder,encodeMjpeg,encodeRawVideo,MjpegError,MjpegUnsupportedError,mjpegPlaneLayout} from '@edge-ffmpeg/avcodec';
import {convertYuvRangeToJpeg} from '@edge-ffmpeg/swscale';
import {isImage2Output,openImage2Sequence,prepareImage2Output} from './image2-output.js';
import type {Image2Request,Image2Sequence} from './image2-output.js';
import {isMjpegEncoderOption,parseMjpegEncoderOptions} from './mjpeg-output.js';
import type {MjpegOutputSettings} from './mjpeg-output.js';
import type {MjpegIdct,MjpegPictureInfo,MjpegPixelFormat} from '@edge-ffmpeg/avcodec';
import {openJpegStream,JpegStreamError,JpegStreamUnsupportedError,frameCrcChecksum,ffmpegReferenceMuxerSoftware,frameHashListing} from '@edge-ffmpeg/containers';
import {parseNativeFloatOption} from './native-float-option.js';
import {parseVideoOutputPixelFormat} from './video-output/pixel-format.js';
import {resolveVideoOutputOptions} from './video-output/option-order.js';
import {videoOptionMatches} from './video-output/stream-option.js';
import {videoSampleAspect} from './video-output/aspect.js';
import {videoFilterThreads} from './video-filter-thread-options.js';
import {compileVideoFilterChain,videoOperator} from '@edge-ffmpeg/avfilter';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {createVideoEncoderSync} from './video-output/sync.js';
import {fenceImageSource} from './image-source-fence.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-((c|codec)(:v(:0)?|:0)?|vcodec)$/.test(name);
const lastFormat=(options:readonly Option[])=>options.filter(option=>option.name==='-f').at(-1)?.value??null;
const outputFormats=['rawvideo','framecrc','framemd5','mjpeg','image2pipe'] as const;
type OutputFormat=typeof outputFormats[number];
/** The muxers that carry mjpeg packets as they are (image2 rides image2pipe with its file session). */
const mjpegFormats:readonly string[]=['mjpeg','image2pipe'];
/** True when the input is declared JPEG: -f jpeg_pipe, or -f image2pipe / image2 with -c:v mjpeg. */
export function declaredJpegInput(options:readonly Option[]):boolean{
 const format=lastFormat(options),codec=options.filter(option=>codecOption(option.name)).at(-1)?.value??null;
 return format==='jpeg_pipe'||(format==='image2pipe'||format==='image2')&&codec==='mjpeg';
}
/** The raw mjpeg demuxer and MJPEG in containers are not this route; say so instead of guessing. */
export function refuseRawMjpegInput(options:readonly Option[]):void{
 const format=lastFormat(options);
 if(format==='mjpeg'||format==='mpjpeg'||format==='smjpeg')unsupported(`The ${format} demuxer (multi-frame MJPEG streams) is not implemented; single JPEG images use jpeg_pipe`);
}
export interface JpegBackendOptions {
 readonly arithmetic:PixelArithmetic;readonly numericProfile:ExpressionNumericProfile;
 /** The demuxer: image2pipe-style parsing, or image2's one packet per named file. */
 readonly mode:'pipe'|'image2';
 /** The output format the user asked for before any output adapter rewrote the command. */
 readonly requestedOutputFormat:string|null;
}
class JpegDecodeFailure extends ExecutionError {constructor(code:string,message:string,exitCode:number,readonly publishedOutputs:readonly string[]=[]){super(code,message,{exitCode});}}
/** The encoder sample aspect ratio after the linear chain: scale stages multiply and reduce, transpose swaps. */
function filteredAspect(input:Rational,plan:{readonly stages:readonly {readonly operation?:string;readonly inputWidth:number;readonly inputHeight:number;readonly width:number;readonly height:number}[]}|null,scaleNamed:boolean):Rational{
 let sar:Rational={...input};
 for(const stage of plan?.stages??[]){
  if(stage.operation===undefined)sar=scaleSampleAspectRatio(sar,stage.inputWidth,stage.inputHeight,stage.width,stage.height);
  else if(stage.operation==='transpose'&&sar.num)sar={num:sar.den,den:sar.num};
 }
 // vf_scale passes a frame through untouched (keeping its sample aspect ratio) only when nothing changes; a yuvj to
 // yuv conversion of the same storage has no stage here but still reduces the ratio in scale_frame.
 if(scaleNamed&&sar.num)sar=scaleSampleAspectRatio(sar,1,1,1,1);
 return sar;
}
/** av_image_copy_to_buffer(..., align 1): the rawvideo encoder payload of a decoded or filtered frame. */
function tightBytes(frame:VideoFrameData,planes:readonly {readonly width:number;readonly height:number}[],bytesPerSample:readonly number[]):Uint8Array{
 const rows=planes.map((plane,i)=>({bytes:plane.width*bytesPerSample[i]!,rows:plane.height}));
 const data=new Uint8Array(rows.reduce((sum,plane)=>sum+plane.bytes*plane.rows,0));let at=0;
 rows.forEach((plane,index)=>{const source=frame.planes[index]!,stride=frame.linesizes[index]!;for(let row=0;row<plane.rows;row++){data.set(source.subarray(row*stride,row*stride+plane.bytes),at);at+=plane.bytes;}});
 return data;
}
export function createJpegBackend(options:JpegBackendOptions):ExecutionBackend{return {async execute(command,context){
 const {arithmetic,numericProfile}=options;
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('JPEG input requires one input and one output');
 // image2 (.jpg/.jpeg names or -f image2) rides image2pipe with the mjpeg encoder, one file per packet; .mjpg/.mjpeg names are the raw mjpeg muxer.
 let requestedOutputFormat=options.requestedOutputFormat,image2:Image2Request|null=null;
 if((requestedOutputFormat===null||requestedOutputFormat==='image2')&&isImage2Output(command.outputs[0]!)){
  const prepared=prepareImage2Output(command,numericProfile,{decodedJpegInput:true})!;
  if(prepared.request.codec!=='mjpeg')unsupported(`Decoded JPEG to image2 with the ${prepared.request.codec} encoder is not implemented (only mjpeg)`);
  command=prepared.command;image2=prepared.request;requestedOutputFormat='image2pipe';
 }else if(requestedOutputFormat===null&&/\.(?:mjpg|mjpeg)$/i.test(command.outputs[0]!.url))requestedOutputFormat='mjpeg';
 const input=command.inputs[0]!,output=command.outputs[0]!;
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/'||/[\\\0]/.test(file.url)||file.url.split('/').some(part=>part==='.'||part==='..'))unsupported('JPEG input requires absolute virtual paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('JPEG input and output paths must differ');
 if(requestedOutputFormat===null)unsupported('Decoded JPEG output requires an explicit -f rawvideo, framecrc, framemd5, mjpeg or image2pipe, or a .jpg/.jpeg/.mjpeg name (choosing other muxers from the output name is not implemented)');
 if(!(outputFormats as readonly string[]).includes(requestedOutputFormat!))unsupported(`Decoded JPEG to ${requestedOutputFormat} output is not implemented (rawvideo, framecrc, framemd5, image2, image2pipe and mjpeg are)`);
 let overwrite=false,noOverwrite=false,exitOnError=false,maxErrorRate=Math.fround(2/3),cpuflagsOff=false;
 for(const option of command.global){
  if(option.name==='-max_error_rate')maxErrorRate=parseNativeFloatOption(option.value??'',option.name,numericProfile);
  else if(option.name==='-xerror'||option.name==='-noxerror')exitOnError=option.name==='-xerror';
  else if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name==='-cpuflags'&&option.value==='0')cpuflagsOff=true;
  else if(option.name==='-filter_threads')continue;
  else if(option.name!=='-hide_banner')unsupported('Unsupported JPEG global option: '+option.name);
 }
 let rate:Rational={num:25n,den:1n},idctName='auto',autorotate=true;
 for(const option of input.options){
  if(option.name==='-f')continue;
  else if(codecOption(option.name)){if(option.value!=='mjpeg')unsupported(`JPEG input with decoder ${option.value} is not implemented (only mjpeg)`);}
  else if(option.name==='-framerate'){try{rate=parseVideoFrameRate(option.value??'',numericProfile);}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error),{exitCode:234});}}
  else if(option.name==='-idct')idctName=option.value??'';
  else if(option.name==='-noautorotate')autorotate=false;
  else if(option.name==='-autorotate')autorotate=true;
  else if(option.name!=='-bitexact'&&!(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported('Unsupported JPEG input option: '+option.name);
 }
 // ff_idctdsp_init: int, faani and xvid are other IDCTs; auto/simpleauto/simpleneon take NEON on AArch64 unless disabled.
 if(['int','faani','xvid','xvidmmx'].includes(idctName))unsupported(`The ${idctName} IDCT is not implemented (auto and the simple IDCTs are)`);
 if(!['auto','simple','simplemmx','simpleauto','simplearm','simplearmv5te','simplearmv6','simpleneon','arm','altivec'].includes(idctName)){
  // av_opt_set: an unknown bare name is an undefined constant (EINVAL); numbers and expressions are not mapped here.
  if(/^[A-Za-z_]+$/.test(idctName))throw new ExecutionError('invalid-arguments',`Unable to parse "idct" option value "${idctName}"`,{exitCode:234});
  unsupported(`-idct value ${idctName} is not implemented (use a named IDCT)`);
 }
 const neon=arithmetic==='aarch64'&&!cpuflagsOff&&['auto','simpleauto','simpleneon'].includes(idctName),idct:MjpegIdct=neon?'neon':'c';
 let format:string|null=requestedOutputFormat==='mjpeg'&&image2===null?'mjpeg':null,outputCodec:string|null=null,pixel:string|null=null,maxFrames:bigint|null=null,bitexact=false,encoderBitexact=false,maps=0,filterSpec:string|null=null,outputSize:string|null=null;
 const encoderOptions:Option[]=[];
 for(const option of resolveVideoOutputOptions(output.options)){
  if(isMjpegEncoderOption(option.name)){encoderOptions.push(option);continue;}
  if(option.name==='-f')format=option.value;
  else if(codecOption(option.name)){if(option.name==='-vcodec'||videoOptionMatches(option.name))outputCodec=option.value??'';}
  else if(option.name==='-pix_fmt')pixel=option.value;
  else if(option.name==='-s')outputSize=option.value;
  else if(['-vf','-filter','-filter:v','-filter:v:0','-filter:0'].includes(option.name))filterSpec=option.value;
  else if(['-frames','-frames:v','-frames:v:0','-frames:0','-vframes'].includes(option.name)){try{maxFrames=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')){bitexact=true;if(option.name==='-bitexact')encoderBitexact=true;}
  else if(option.name==='-map'){if(++maps>1||!['0','0:0','0:v','0:v:0','0:v:0?','0:v?'].includes(option.value??''))unsupported('Unsupported JPEG map');}
  else if(!['-an','-sn','-dn'].includes(option.name))unsupported('Unsupported JPEG output option: '+option.name);
 }
 if(!(outputFormats as readonly string[]).includes(format??''))unsupported('Decoded JPEG output requires explicit rawvideo, framecrc, framemd5, mjpeg or image2pipe format');
 // image2pipe and the mjpeg muxer default to the mjpeg encoder, the others to rawvideo.
 outputCodec??=mjpegFormats.includes(format!)?'mjpeg':'rawvideo';
 if(outputCodec==='copy')unsupported('JPEG stream copy is not implemented');
 if(!['rawvideo','mjpeg'].includes(outputCodec)||mjpegFormats.includes(format!)!==(outputCodec==='mjpeg'))unsupported(`Encoding decoded JPEG with ${outputCodec} into ${format} is not implemented (rawvideo into rawvideo/framecrc/framemd5, mjpeg into image2/image2pipe/mjpeg)`);
 let mjpeg:MjpegOutputSettings|null=null;
 if(outputCodec==='mjpeg')mjpeg=parseMjpegEncoderOptions(encoderOptions,cpuflagsOff?'scalar':arithmetic,numericProfile);
 else if(encoderOptions.length)unsupported('Unsupported JPEG output option: '+encoderOptions[0]!.name);
 const request=parseVideoOutputPixelFormat(pixel);
 if(request.disableAutoConvert)unsupported('JPEG output with automatic conversion disabled (-pix_fmt +) is not connected');
 let requestedSize:{width:number;height:number}|undefined;
 if(outputSize!==null)try{requestedSize=parseVideoSize(outputSize);}catch{throw new ExecutionError('invalid-arguments','Invalid JPEG output video size',{exitCode:234});}
 const filterThreads=videoFilterThreads(command.global,numericProfile,false);
 const reserve=(format==='rawvideo'?0:1024)+65536,available=context.budget.maxResidentBytes-reserve,maxFrameBytes=Math.min(context.budget.maxBufferBytes,Math.floor(available/6)),maxPacketBytes=maxFrameBytes;
 if(maxPacketBytes<64||maxFrameBytes<64)throw new ExecutionError('resource-budget','JPEG packet/frame payload exceeds budget');
 return executeJpegDecode(context,{mode:options.mode,input:input.url,output:output.url,format:format as OutputFormat,mjpeg:mjpeg?{settings:mjpeg,bitexact:encoderBitexact}:null,image2,pixelFormat:request.pixelFormat,filterSpec,requestedSize,rate,maxFrames,maxFrameBytes,maxPacketBytes,bitexact,overwrite,noOverwrite,exitOnError,maxErrorRate,arithmetic:cpuflagsOff?'scalar':arithmetic,filterThreads,idct,autorotate});
}};}
interface JpegDecodeOptions {
 readonly mode:'pipe'|'image2';readonly input:string;readonly output:string;readonly format:OutputFormat;
 /** The mjpeg encoder of image2/image2pipe/mjpeg outputs; null for rawvideo. */
 readonly mjpeg:{readonly settings:MjpegOutputSettings;readonly bitexact:boolean}|null;
 readonly image2:Image2Request|null;
 readonly pixelFormat:string|null;readonly filterSpec:string|null;readonly requestedSize:{readonly width:number;readonly height:number}|undefined;
 readonly rate:Rational;readonly maxFrames:bigint|null;readonly maxFrameBytes:number;readonly maxPacketBytes:number;
 readonly bitexact:boolean;readonly overwrite:boolean;readonly noOverwrite:boolean;readonly exitOnError:boolean;readonly maxErrorRate:number;
 readonly arithmetic:PixelArithmetic;readonly filterThreads:number;readonly idct:MjpegIdct;readonly autorotate:boolean;
}
/** Picture facts that decide refusals; checked for every decoded picture. */
function refusePicture(info:MjpegPictureInfo,frame:VideoFrameData,autorotate:boolean):void{
 if(autorotate&&info.exif&&(info.exif.uncertain||info.exif.orientation!==null&&info.exif.orientation!==1))unsupported('JPEG input with an EXIF orientation (which the CLI autorotates) is not implemented; pass -noautorotate to keep the stored orientation');
 if(!info.complete&&frame.metadata.pictureReused===true)unsupported('A partially decoded JPEG picture after the first one (its undecoded area shows a reused frame buffer) is not implemented');
}
async function executeJpegDecode(context:BackendContext,options:JpegDecodeOptions):Promise<readonly string[]>{
 const {signal}=context,opened=await context.filesystem.openRead(options.input),source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)});
 if(source.size===0n)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
 const stream=openJpegStream(source,{mode:options.mode,frameRate:options.rate,maxPacketBytes:options.maxPacketBytes,maxReadBytes:context.budget.maxBufferBytes,signal}),iterator=stream[Symbol.asyncIterator]();
 const decoder=createMjpegDecoder({idct:options.idct,maxFrameBytes:options.maxFrameBytes,signal});
 let decoded=0,errors=0,failedOnError=false;
 const decodeNext=async():Promise<{frame:VideoFrameData;info:MjpegPictureInfo}|null>=>{for(;;){
  signal.throwIfAborted();let next;
  try{next=await iterator.next();}catch(error){if(error instanceof JpegStreamUnsupportedError)unsupported(error.message);if(error instanceof JpegStreamError&&error.message.includes('budget'))throw new ExecutionError('resource-budget',error.message);throw error;}
  if(next.done)return null;
  try{const result=decoder.decode(next.value.data);decoded++;refusePicture(result.info,result.frame,options.autorotate);return {frame:{...result.frame,pts:{value:next.value.pts!,timeBase:next.value.timeBase}},info:result.info};}
  catch(error){
   signal.throwIfAborted();
   if(error instanceof MjpegUnsupportedError)unsupported(error.message);
   if(error instanceof RangeError&&error.message.includes('budget'))throw new ExecutionError('resource-budget',error.message);
   if(!(error instanceof MjpegError))throw error;
   errors++;context.reportDiagnostic?.({code:'decode-error',message:'Error submitting packet to decoder: Invalid data found when processing input'});
   if(options.exitOnError){failedOnError=true;return null;}
  }
 }};
 const timeBase={num:options.rate.den,den:options.rate.num},text=new TextEncoder();
 let sequence:Image2Sequence|undefined,image2Write:((data:Uint8Array,pts:bigint)=>Promise<void>)|undefined;
 let group:Awaited<ReturnType<typeof openOutputGroup>>|undefined,sync:ReturnType<typeof createVideoEncoderSync<Uint8Array>>|undefined,dispose:(()=>void)|undefined;
 try{
  const first=await decodeNext();
  if(failedOnError)throw new JpegDecodeFailure('invalid-data','Error processing JPEG packet in decoder',183);
  if(!first)throw new JpegDecodeFailure('invalid-data','Could not find JPEG stream parameters',Math.fround(errors/(decoded+errors||1))>options.maxErrorRate?69:183);
  const {width,height}=first.frame,decodedFormat=first.frame.pixelFormat as MjpegPixelFormat,inputAspect=first.info.sampleAspectRatio as Rational;
  // The linear chain runs when filters, -s or a format change are asked for; it owns the conversion.
  // For mjpeg, -pix_fmt naming the other family of the decoded storage (yuvj420p/yuv420p) only renames: both are full range for the encoder.
  const renamed=options.mjpeg!==null&&options.pixelFormat!==null&&options.pixelFormat!==decodedFormat&&options.pixelFormat.replace(/^yuvj/,'yuv')===decodedFormat.replace(/^yuvj/,'yuv')&&['yuv420p','yuv422p','yuv444p'].includes(decodedFormat.replace(/^yuvj/,'yuv'));
  const requestedPixel=renamed?null:options.pixelFormat;
  const filtering=options.filterSpec!==null||options.requestedSize!==undefined||requestedPixel!==null&&requestedPixel!==decodedFormat;
  let plan:ReturnType<ReturnType<typeof compileVideoFilterChain>['plan']>|null=null,scaleNamed=false;
  if(filtering){
   if(['yuvj440p','yuvj411p','yuv440p','yuv411p'].includes(decodedFormat))unsupported(`Filtering or converting decoded ${decodedFormat} JPEG is not implemented`);
   // As on the rawvideo path, a chain this port cannot compile or plan is refused rather than reported as invalid.
   let compiler:ReturnType<typeof compileVideoFilterChain>;
   try{compiler=compileVideoFilterChain(options.filterSpec??'null');}catch(error){return unsupported(error instanceof Error?error.message:String(error));}
   // Native inserts a scale filter wherever the link format changes, including yuvj to yuv of the same storage.
   const rejects=(step:{readonly name:string})=>{const op=videoOperator(step.name as Parameters<typeof videoOperator>[0]),list=op?.formats?.(step as never);if(!list)return false;const siblings:Record<string,string>={yuv420p:'yuvj420p',yuv422p:'yuvj422p',yuv444p:'yuvj444p'},full=op!.jpegSiblings?[...list,...list.map(name=>siblings[name]).filter((name):name is string=>name!==undefined)]:list;return !full.includes(decodedFormat);};
   scaleNamed=compiler.steps.some(rejects)||requestedPixel!==null&&requestedPixel!==decodedFormat;
   // The mjpeg encoder takes only JPEG range: a chain whose links leave the decoded yuvj format would negotiate ranges this port does not model.
   if(options.mjpeg&&(compiler.steps.some(rejects)||requestedPixel!==null||!decodedFormat.startsWith('yuvj')))unsupported(`The mjpeg encoder after filters, -s or -pix_fmt on decoded ${decodedFormat} JPEG is implemented only for chains that keep yuvj420p/yuvj422p/yuvj444p`);
   if(compiler.steps.some(step=>['setsar','setdar'].includes(step.name)))unsupported('setsar and setdar on decoded JPEG are not implemented');
   try{plan=compiler.plan(decodedFormat,width,height,{arithmetic:options.arithmetic,filterThreads:options.filterThreads,...(requestedPixel!==null?{outputPixelFormat:requestedPixel}:{}),...(options.requestedSize?{outputSize:options.requestedSize}:{})});}
   catch(error){if(error instanceof ExecutionError)throw error;return unsupported(error instanceof Error?error.message:String(error));}
   dispose=()=>plan?.dispose();
   if(plan.maxFrameBytes>options.maxFrameBytes||plan.stateBytes>options.maxFrameBytes)throw new ExecutionError('resource-budget','JPEG filter graph exceeds budget');
  }
  const outWidth=plan?.width??width,outHeight=plan?.height??height;
  const aspect=videoSampleAspect(undefined,outWidth,outHeight,false,filteredAspect(inputAspect,plan,scaleNamed));
  // mjpeg: the decoded yuvj format (or its -pix_fmt sibling) as is; CS=ITU601 yuv pictures are converted to full range.
  let mjpegFormat:string|null=null,rangeConvert=false;
  if(options.mjpeg){
   // The library names a filtered yuvj picture by its storage format and keeps color_range JPEG in its metadata.
   if(plan&&plan.pixelFormat!==decodedFormat&&plan.pixelFormat!==decodedFormat.replace(/^yuvj/,'yuv'))unsupported(`The mjpeg encoder after a chain that outputs ${plan.pixelFormat} is not implemented`);
   if(!['yuvj420p','yuvj422p','yuvj444p','yuv420p','yuv422p','yuv444p'].includes(decodedFormat))unsupported(`The mjpeg encoder with decoded ${decodedFormat} JPEG is not implemented`);
   if(options.pixelFormat!==null&&options.pixelFormat.replace(/^yuvj/,'yuv')!==decodedFormat.replace(/^yuvj/,'yuv'))unsupported(`The mjpeg encoder with a ${decodedFormat} to ${options.pixelFormat} conversion is not implemented`);
   mjpegFormat=options.pixelFormat??decodedFormat;rangeConvert=!decodedFormat.startsWith('yuvj');
  }
  const mjpegEncode=(frame:VideoFrameData):Uint8Array=>{
   const filtered=plan?plan.apply(frame,{maxFrameBytes:options.maxFrameBytes,maxStateBytes:options.maxFrameBytes,arithmetic:options.arithmetic,filterThreads:options.filterThreads,signal}):frame;
   if(plan&&filtered.pixelFormat!==decodedFormat&&filtered.metadata.colorRange!==2)throw new Error('Filtered JPEG picture lost its full range');
   const input=rangeConvert?convertYuvRangeToJpeg(filtered,mjpegFormat!,{maxFrameBytes:options.maxFrameBytes,signal}):{...filtered,pixelFormat:mjpegFormat!};
   return encodeMjpeg(input,{...options.mjpeg!.settings,bitexact:options.mjpeg!.bitexact,sampleAspectRatio:aspect,maxFrameBytes:options.maxFrameBytes,maxPacketBytes:options.maxPacketBytes,signal}).data;
  };
  const encode=(frame:VideoFrameData):Uint8Array=>{
   if(options.mjpeg)return mjpegEncode(frame);
   if(!plan)return tightBytes(frame,mjpegPlaneLayout(decodedFormat,width,height),[1,1,1]);
   const filtered=plan.apply(frame,{maxFrameBytes:options.maxFrameBytes,maxStateBytes:options.maxFrameBytes,arithmetic:options.arithmetic,filterThreads:options.filterThreads,signal});
   return encodeRawVideo(filtered,options.rate,{maxFrameBytes:options.maxFrameBytes,signal}).data;
  };
  const listing=options.format==='framemd5'?frameHashListing('md5'):null;
  // The rawvideo, image2, image2pipe and mjpeg muxers are CFR (VSCFR for this single-stream input); framecrc/framemd5 are VFR.
  const raw=options.format==='rawvideo'||options.format==='mjpeg'||options.format==='image2pipe';
  sync=createVideoEncoderSync<Uint8Array>({mode:raw?'vscfr':'vfr',timeBase});
  let writer:{write(data:Uint8Array):Promise<void>;commit():Promise<void>};
  if(options.image2){
   sequence=await openImage2Sequence(context,options.image2,{overwrite:options.overwrite,noOverwrite:options.noOverwrite});
   const files=sequence;writer={write:async()=>{},commit:async()=>{}};image2Write=(data,pts)=>files.write(data,pts);
  }else{
   await assertOutputPolicy(context,options.output,options.overwrite,options.noOverwrite);
   group=await openOutputGroup(context.filesystem,[options.output],options.overwrite,signal);writer=group.writers[0]!;
  }
  const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=context.budget.maxBufferBytes){signal.throwIfAborted();await writer.write(data.subarray(at,at+context.budget.maxBufferBytes));signal.throwIfAborted();}};
  let headerWritten=false,count=0n,frameEnded=false;
  const header=async()=>{
   if(headerWritten)return;headerWritten=true;
   if(raw)return;
   let lines=listing?listing.preamble:'';
   if(!options.bitexact)lines+='#software: '+ffmpegReferenceMuxerSoftware+'\n';
   lines+=`#tb 0: ${timeBase.num}/${timeBase.den}\n#media_type 0: video\n#codec_id 0: rawvideo\n#dimensions 0: ${outWidth}x${outHeight}\n#sar 0: ${aspect.num}/${aspect.den}\n`;
   if(listing)lines+=listing.columns;
   await write(text.encode(lines));
  };
  const emit=async(runs:ReturnType<NonNullable<typeof sync>['push']>)=>{
   for(const run of runs)for(let i=0n;i<run.count;i++){
    if(frameEnded)return;await header();const data=run.payload,stamp=run.firstPts+i;
    if(image2Write)await image2Write(data,stamp);
    else if(!raw){
     let sum:string;if(listing){const row=listing.row();row.update(data,signal);sum=row.finish(1);}else sum='0x'+frameCrcChecksum(data,signal).toString(16).padStart(8,'0');
     const ts=String(stamp).padStart(10);await write(text.encode(`0, ${ts}, ${ts}, ${String(run.duration).padStart(8)}, ${String(data.length).padStart(8)}, ${sum}\n`));
    }else await write(data);
    count++;if(options.maxFrames!==null&&count>=options.maxFrames)frameEnded=true;
   }
  };
  if(options.maxFrames===0n)frameEnded=true;
  let current:{frame:VideoFrameData;info:MjpegPictureInfo}|null=first;
  while(current&&!frameEnded){
   const frame=current.frame;
   if(frame.width!==width||frame.height!==height||frame.pixelFormat!==decodedFormat)unsupported('JPEG streams that change dimensions or pixel format mid-stream are not implemented');
   // A new sample aspect ratio makes ffmpeg_filter.c reinitialise the filter graph; not modelled.
   const sar=current.info.sampleAspectRatio;
   if(sar.num!==inputAspect.num||sar.den!==inputAspect.den)unsupported('JPEG streams that change the JFIF aspect ratio mid-stream are not implemented');
   await emit(sync.push({payload:encode(frame),pts:frame.pts!,duration:1n}));
   if(frameEnded)break;
   current=await decodeNext();if(failedOnError)break;
  }
  if(!frameEnded)await emit(sync.finish());
  await header();
  const excessive=Math.fround(errors/(decoded+errors||1))>options.maxErrorRate,exit=failedOnError?183:excessive?69:0;
  await fenceImageSource(source,signal);await writer.commit();await group?.commit();
  const published=sequence?[...sequence.outputs]:[options.output];
  if(exit)throw new JpegDecodeFailure(failedOnError?'invalid-data':'decode-error-rate',failedOnError?'Error processing JPEG packet in decoder':'JPEG decode error rate exceeds maximum',exit,published);
  return published;
 }catch(error){
  if(error instanceof JpegDecodeFailure&&error.publishedOutputs.length)throw error;if(error instanceof OutputGroupError)throw error;
  if(sequence)sequence.published(error);
  if(group)try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('JPEG decode cleanup failed',group.effects(),error,[cleanup]);}
  throw error;
 }finally{try{sync?.dispose();}finally{try{dispose?.();}finally{await iterator.return?.();}}}
}
