import {describeVideoOutput} from './video-output/yuv4mpeg-output.js';
import {qoiNativeHeader,QoiDecodeFailure} from './qoi-decode-errors.js';
import {finishRawVideoEof,RawVideoPublishedFailure} from './raw-video-eof.js';
import {parseNativeFloatOption} from './native-float-option.js';
import {videoFilterThreads} from './video-filter-thread-options.js';
import {parseVideoOutputPixelFormat} from './video-output/pixel-format.js';
import {parseVideoDisplayAspect,videoSampleAspect} from './video-output/aspect.js';
import {resolveVideoCodecOptions,parseVideoDecoderThreads,validateVideoEncoderThreads,parseVideoThreadCount,parseVideoThreadType} from './video-codec-options.js';
import {videoTimestampFlag,videoTimestampOptions} from './video-output/timestamp-options.js';
import {seekQoiPackets} from './qoi-input-seek.js';
import {decodedRawVideoTimeRange} from './video-output/input-rate-range.js';
import {timeOptions,setVideoTimeOption,resolveDuration} from './time-range.js';
import {parseVideoOutputOptions} from './video-output/output-options.js';
import {rawVideoOutputClock} from './video-output/output-clock.js';
import {createVideoEncoderSync} from './video-output/sync.js';
import {videoPacketDuration} from './video-output/packet-duration.js';
import {videoOptionMatches} from './video-output/stream-option.js';
// SPDX-License-Identifier: LGPL-2.1-or-later
// QOI header/context interpretation follows pinned Native sources; see NOTICE-QOI.
import {compileVideoCommandFilters as compileVideoFilterChain,assertVideoCopyFilterCompatibility} from './video-command-filters.js';
import {fenceImageSource} from './image-source-fence.js';
import {resolveRawVideoInputOptions,resolveVideoOutputOptions} from './video-output/option-order.js';
import type {ExpressionNumericProfile,MediaPacket} from '@edge-ffmpeg/avutil';
import {pixelLayout,parseVideoFrameRate,parseVideoSize,rescale} from '@edge-ffmpeg/avutil';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {decodeQoi,encodeRawVideo,encodeQoi,decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {openQoiStream,openRawVideo,frameCrcChecksum,ffmpegReferenceMuxerSoftware} from '@edge-ffmpeg/containers';
import {canConvertPixelFormat,convertVideoFrame,pixelConversionStateBytes,UnstablePixelReferenceError} from '@edge-ffmpeg/swscale';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {claimImage2Output,openImage2Sequence} from './image2-output.js';
import type {Image2Sequence} from './image2-output.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
function qoiTimeOption(options:ReturnType<typeof timeOptions>,name:string,value:string|null):boolean{try{return setVideoTimeOption(options,name,value);}catch(error){throw new ExecutionError('invalid-time',error instanceof Error?error.message:String(error),{exitCode:234});}}
function qoiDuration(options:ReturnType<typeof timeOptions>):bigint|null{try{return resolveDuration(options);}catch(error){throw new ExecutionError('invalid-time',error instanceof Error?error.message:String(error),{exitCode:234});}}
export const qoiCodecOption=(name:string)=>/^-((c|codec)(:v(:0)?|:0)?|vcodec)$/.test(name);
/** Mirror header-side dimension updates used by Native stream-info probing. */
function copyDimensions(data:Uint8Array){const state=qoiNativeHeader(data);return {width:state.width,height:state.height};}
function qoiEncoderPixelFormat(pixel:string):string{
 if(/^(rgb|bgr)(444|555|565)(le|be)$/.test(pixel))return 'rgb24';
 if(['rgba','bgra','argb','abgr','yuva420p','ya8'].includes(pixel))return 'rgba';
 if(['rgb24','bgr24','rgb0','bgr0','0rgb','0bgr','gray','gray8','gbrp','yuv420p','yuv422p','yuv444p','nv12','nv21','rgb555le','rgb565le','rgb444le','rgb8','bgr8','rgb4_byte','bgr4_byte','pal8','monob','monow'].includes(pixel))return 'rgb24';
 return unsupported('QOI encoder pixel negotiation is not connected: '+pixel);
}
export interface QoiBackendConfiguration {readonly defaultDecoderThreads?:number}
/** Output group stand-in for image2: the sequence publishes each file itself, so nothing is pending here. */
const image2Group=Object.freeze({writers:Object.freeze([Object.freeze({async write():Promise<void>{throw new Error('image2 packets are written per file');},async commit(){},async abort(){}})]),effects:()=>Object.freeze([]),async abort(){},async commit(){}});
/** Finite QOI image2pipe decoding/copy with bounded transactional output. */
export function createQoiBackend(arithmetic:PixelArithmetic='aarch64',numericProfile:ExpressionNumericProfile=arithmetic==='x86_64'?'linux-x64':'darwin-arm64',autoProbed=false,configuration?:QoiBackendConfiguration):ExecutionBackend{return {async execute(command,context){
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('QOI stream requires one input and one output');const input=command.inputs[0]!,output=command.outputs[0]!,image2=claimImage2Output(context,output.url);
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/'||/[\\\0]/.test(file.url)||file.url.split('/').some(part=>part==='.'||part==='..'))unsupported('QOI requires absolute virtual paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('QOI input and output paths must differ');
 const conversionArithmetic=command.global.some(option=>option.name==='-cpuflags'&&option.value==='0')?'scalar':arithmetic;
 let overwrite=false,noOverwrite=false,exitOnError=false,maxErrorRate=Math.fround(2/3);for(const option of command.global){if(['-filter_threads','-filter_complex_threads'].includes(option.name))continue;if(option.name==='-max_error_rate')maxErrorRate=parseNativeFloatOption(option.value??'',option.name,numericProfile);else if(['-xerror','-noxerror'].includes(option.name))exitOnError=option.name==='-xerror';else if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-cpuflags'&&option.value==='0')continue;else if(option.name!=='-hide_banner'&&!videoTimestampFlag(option.name))unsupported('Unsupported QOI global option: '+option.name);}
 let inputFormat:string|null=null,inputCodec:string|null=null,rate={num:25n,den:1n},width=0,height=0,sourcePixel='yuv420p',rawParameters=false,inputLinear=false;
 let forcedValue:string|undefined;for(const option of input.options)if(option.name.split(':')[0]==='-r'&&videoOptionMatches(option.name))forcedValue=option.value??'';
 const parseRate=(value:string)=>{try{return parseVideoFrameRate(value,numericProfile);}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error),{exitCode:234});}};
 const forcedRate=forcedValue===undefined?undefined:parseRate(forcedValue);
 // ffmpeg_demux.c populates format-level -r only for an explicitly known demuxer.
 // Keep automatic-probe provenance even after the dispatcher selects qoi_pipe.
 const automaticThreads=configuration?.defaultDecoderThreads??16;if(!Number.isInteger(automaticThreads)||automaticThreads<1||automaticThreads>512)unsupported('Invalid automatic QOI decoder thread profile');let decoderThreads=automaticThreads;
 const inputTime=timeOptions();
 let decoderThreadType=3;
 let decoderProbeFailed=false;
 const inputOptions=resolveVideoCodecOptions(autoProbed?input.options.filter(option=>option.name.split(':')[0]!=='-r'):resolveRawVideoInputOptions(input.options),false),inputCopy=resolveVideoOutputOptions(output.options).filter(option=>qoiCodecOption(option.name)).at(-1)?.value==='copy';
 for(const option of inputOptions){if(option.name==='-thread_type'){try{decoderThreadType=parseVideoThreadType(option.value??'',numericProfile);}catch(error){if(!inputCopy)throw error;decoderProbeFailed=true;context.reportDiagnostic?.({code:'decoder-thread-warning',message:'Ignoring invalid decoder thread type during stream copy'});}continue;}if(option.name==='-threads'){try{decoderThreads=parseVideoDecoderThreads(option.value??'',numericProfile)||automaticThreads;}catch(error){if(!inputCopy)throw error;context.reportDiagnostic?.({code:'decoder-thread-warning',message:'Ignoring invalid decoder threads during stream copy'});}continue;}if(qoiTimeOption(inputTime,option.name,option.value))continue;if(option.name==='-f')inputFormat=option.value;else if(qoiCodecOption(option.name))inputCodec=option.value;else if(option.name==='-video_size'||option.name==='-s'){rawParameters=true;({width,height}=parseVideoSize(option.value??''));}else if(option.name==='-pixel_format'||option.name==='-pix_fmt'){rawParameters=true;sourcePixel=option.value??'';}else if(option.name==='-color_trc'){if(option.value!=='linear')unsupported('QOI input transfer tag requires linear');inputLinear=true;}else if(option.name==='-framerate')rate=parseRate(option.value??'');else if(option.name!=='-bitexact'&&!(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported('Unsupported QOI input option: '+option.name);}
 if((decoderThreadType&1)===0)decoderThreads=1;
 const rawInput=inputFormat==='rawvideo';if(!rawInput&&inputLinear)unsupported('QOI decoded input transfer overrides are not connected');if(!rawInput&&rawParameters)unsupported('QOI image2pipe raw input parameters are not connected');if(!rawInput&&!(inputFormat==='image2pipe'&&inputCodec==='qoi'||inputFormat==='qoi_pipe'&&(inputCodec===null||inputCodec==='qoi')))unsupported('QOI requires declared QOI image2pipe or rawvideo input');if(rawInput&&inputCodec!==null&&inputCodec!=='rawvideo')unsupported('Raw QOI encoder input requires rawvideo decoder');
 const timestamps=videoTimestampOptions(command.global);
 const inputDuration=qoiDuration(inputTime),inputSeekSet=input.options.some(option=>option.name==='-ss'),outputSeekSet=output.options.some(option=>option.name==='-ss'),outputTime=timeOptions();
 let displayAspect:ReturnType<typeof parseVideoDisplayAspect>|undefined;
 let encoderThreadType=3;let encoderThreads:string|undefined;
 let format:string|null=null,codec:string|null=null,target:string|null=null,maxFrames:bigint|null=null,bitexact=false,maps=0,filterSpec:string|null=null,outputSize:string|null=null;
 for(const option of resolveVideoCodecOptions(resolveVideoOutputOptions(output.options),true)){if(option.name==='-aspect'){displayAspect=parseVideoDisplayAspect(option.value??'',numericProfile);continue;}if(option.name==='-thread_type'){encoderThreadType=parseVideoThreadType(option.value??'',numericProfile);continue;}if(option.name==='-threads'){parseVideoThreadCount(option.value??'',numericProfile,'encoder');encoderThreads=option.value??'';continue;}if(qoiTimeOption(outputTime,option.name,option.value))continue;if(['-r','-fpsmax','-fps_mode','-enc_time_base'].includes(option.name))continue;if(option.name==='-f')format=option.value;else if(qoiCodecOption(option.name))codec=option.value??'';else if(option.name==='-pix_fmt')target=option.value;else if(option.name==='-s')outputSize=option.value;else if(['-vf','-filter','-filter:v','-filter:v:0','-filter:0'].includes(option.name))filterSpec=option.value;else if(['-frames','-frames:v','-frames:v:0','-frames:0','-vframes'].includes(option.name))maxFrames=parseFrameLimit(option.value??'');else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;else if(option.name==='-map'){if(++maps>1||!['0','0:0','0:v','0:v:0','0:v:0?'].includes(option.value??''))unsupported('Unsupported QOI map');}else if(!['-an','-sn','-dn'].includes(option.name))unsupported('Unsupported QOI output option: '+option.name);}
 codec??=format==='image2pipe'?'mjpeg':'rawvideo';
 if(encoderThreads!==undefined)validateVideoEncoderThreads(encoderThreads,numericProfile,codec,encoderThreadType);
 if(!['rawvideo','framecrc','image2pipe'].includes(format??'')||!['rawvideo','copy','qoi'].includes(codec))unsupported('Unsupported QOI output codec or format');
 const outputDuration=qoiDuration(outputTime),timeSelection=command.global.some(option=>videoTimestampFlag(option.name))||inputSeekSet||inputDuration!==null||output.options.some(option=>['-ss','-t','-to'].includes(option.name));
 const decodedRate=forcedRate??rate,decodedBase={num:decodedRate.den,den:decodedRate.num},syncOptions=!rawInput&&codec!=='copy'||timeSelection||resolveVideoOutputOptions(output.options).some(option=>['-r','-fpsmax','-fps_mode','-enc_time_base'].includes(option.name));
 let timing:ReturnType<typeof parseVideoOutputOptions>|undefined,clock:ReturnType<typeof rawVideoOutputClock>|undefined;
 try{if(syncOptions){timing=parseVideoOutputOptions(output.options,format==='framecrc'?'framecrc':'rawvideo',{streamCopy:codec==='copy',copyTs:timestamps.copyTs,directVideoSource:true,numericProfile});if(codec!=='copy')clock=rawVideoOutputClock({mode:timing.mode,sinkFrameRate:decodedRate,filterTimeBase:decodedBase,demuxTimeBase:{num:rate.den,den:rate.num},...(timing.outputFrameRate?{outputFrameRate:timing.outputFrameRate}:{}),...(timing.outputMaxFrameRate?{outputMaxFrameRate:timing.outputMaxFrameRate}:{}),...(timing.encoderTimeBase?{encoderTimeBase:timing.encoderTimeBase}:{})});}}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error),{exitCode:234});}
 const outputRate=codec==='copy'?(timing?.outputFrameRate??decodedRate):(clock?.frameRate??decodedRate),outputBase=clock?.timeBase??{num:outputRate.den,den:outputRate.num};
 const qoiEncoding=codec==='qoi';if(rawInput&&!qoiEncoding)unsupported('Raw input requires QOI encoding in this backend');
 assertVideoCopyFilterCompatibility(codec,filterSpec);
 let requestedSize:{width:number;height:number}|undefined;
 if(outputSize!==null&&codec!=='copy')try{requestedSize=parseVideoSize(outputSize);}catch{throw new ExecutionError('invalid-arguments','Invalid QOI output video size');}
 const filterThreads=videoFilterThreads(command.global,numericProfile,codec==='copy');
 const pixelSelection=parseVideoOutputPixelFormat(codec==='copy'?null:target),disableAutoConvert=pixelSelection.disableAutoConvert;target=pixelSelection.pixelFormat;
 const filters=filterSpec!==null||requestedSize||disableAutoConvert?compileVideoFilterChain(filterSpec??'null'):null;
 if(codec==='copy')target=null;
 const decoderContextBytes=codec==='copy'||rawInput?0:Math.ceil(decoderThreads/8);
 const reserve=decoderContextBytes+(format==='framecrc'?512:0)+(codec==='copy'?0:65536),available=context.budget.maxResidentBytes-reserve,slots=codec==='copy'?(inputSeekSet?5:3):(inputSeekSet?16:12),maxFrameBytes=Math.min(context.budget.maxBufferBytes,Math.floor(available/slots)),maxPacketBytes=maxFrameBytes;
 if(maxPacketBytes<20)throw new ExecutionError('resource-budget','QOI packet/header payload exceeds budget');
 if(rawInput&&qoiEncoding&&!filters){
  const source=pixelLayout(sourcePixel,width,height),selected=qoiEncoderPixelFormat(target??sourcePixel),destination=pixelLayout(selected,width,height);
  if(source.bytes>maxFrameBytes||destination.bytes>maxFrameBytes)throw new ExecutionError('resource-budget','QOI raw conversion frame exceeds budget');
  if(source.pixelFormat!==selected){if(!canConvertPixelFormat(source.pixelFormat,selected))unsupported('QOI raw pixel conversion is not implemented');try{if(pixelConversionStateBytes(source.pixelFormat,selected,width,height,conversionArithmetic)>maxFrameBytes)throw new ExecutionError('resource-budget','QOI raw conversion state exceeds budget');}catch(error){if(error instanceof UnstablePixelReferenceError)unsupported(error.message);throw error;}}
 }

 context.signal.throwIfAborted();const accepted=await context.filesystem.openRead(input.url),size=accepted.size,readAt=accepted.readAt.bind(accepted),probeRead=accepted.probeRead?.bind(accepted),handle=Object.freeze({size,readAt,...(probeRead?{probeRead}:{})}),streamOptions={frameRate:rate,maxPacketBytes,maxReadBytes:context.budget.maxBufferBytes,signal:context.signal},rawVideo=rawInput?await openRawVideo(handle,{partialFrames:'discard',width,height,pixelFormat:sourcePixel,frameRate:rate,maxFrameBytes,maxReadBytes:context.budget.maxBufferBytes,signal:context.signal}):undefined;
 let decodedPackets=0,decodeErrors=0,failedOnError=false,failureExitCode=183,leadingLinear=false,onRejected:((packet:MediaPacket)=>void)|undefined;
 const recover=(source:AsyncIterator<MediaPacket>):AsyncIterator<MediaPacket>=>({async next(){if(failedOnError)return {done:true,value:undefined};for(;;){context.signal.throwIfAborted();const next=await source.next();if(next.done)return next;const header=qoiNativeHeader(next.value.data);if(header.valid){decodedPackets++;return next;}decodeErrors++;if(decodedPackets===0&&next.value.data.length>=20&&next.value.data[13]===1)leadingLinear=true;onRejected?.(next.value);context.reportDiagnostic?.({code:'decode-error',message:'Error submitting QOI packet to decoder: Invalid data found when processing input'});if(exitOnError){failureExitCode=header.errorExitCode;failedOnError=true;return {done:true,value:undefined};}}},async return(){return await source.return?.()??{done:true,value:undefined};}});
 const packetIterator=(rawVideo?rawVideo.packets():openQoiStream(handle,streamOptions))[Symbol.asyncIterator]();
 let iterator=!rawInput&&codec!=='copy'?recover(packetIterator):packetIterator,rawRange:ReturnType<typeof decodedRawVideoTimeRange>|undefined,disposeFilters:(()=>void)|undefined,sync:ReturnType<typeof createVideoEncoderSync<Uint8Array>>|undefined;
 try{
  await handle.probeRead?.(context.signal);let probed=await iterator.next();const emptyRaw=rawVideo!==undefined&&probed.done;
  // Parameter-only probe for declared raw input; the actual iterator stays exhausted.
  if(emptyRaw)probed={done:false,value:{streamIndex:0,data:new Uint8Array(rawVideo!.info.frameBytes),pts:0n,dts:0n,duration:1n,timeBase:{num:rate.den,den:rate.num},flags:1}};
  if(probed.done){if(failedOnError||decodeErrors){await assertOutputPolicy(context,output.url,overwrite,noOverwrite);const empty=await openOutputGroup(context.filesystem,[output.url],overwrite,context.signal);try{await fenceImageSource(handle,context.signal);await empty.writers[0]!.commit();await empty.commit();}catch(error){if(error instanceof OutputGroupError)throw error;try{await empty.abort(error);}catch(cleanup){throw new OutputGroupError('QOI output cleanup failed',empty.effects(),error,[cleanup]);}throw error;}const status=failedOnError?failureExitCode:decodeErrors/(decodedPackets+decodeErrors)>maxErrorRate?69:183;throw new QoiDecodeFailure('invalid-data','Cannot determine QOI decoder format after EOF',status,[output.url]);}throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});}
  let copyInfo=copyDimensions(probed.value.data);
  if(codec==='copy'&&!rawInput&&!decoderProbeFailed&&!qoiNativeHeader(probed.value.data).valid){
   // Native stream-info probing is bounded by the default 5 MB probesize.
   let examined=0;for await(const packet of openQoiStream(handle,streamOptions)){const state=qoiNativeHeader(packet.data);examined+=packet.data.length;if(state.dimensionsSet)copyInfo={width:state.width,height:state.height};if(state.valid||examined>=5000000)break;}
  }
  const options={maxFrameBytes,maxPacketBytes,maxResidentBytes:Math.max(1,available),signal:context.signal},decoderSeedLinear=!rawInput&&(leadingLinear||probed.value.data[13]===1),linearContexts=new Uint8Array(decoderContextBytes).fill(decoderSeedLinear?255:0);let decoderSlot=decodeErrors%decoderThreads;onRejected=packet=>{if(packet.data.length>=20&&packet.data[13]===1){const byte=decoderSlot>>>3;linearContexts[byte]=linearContexts[byte]!|1<<(decoderSlot&7);}decoderSlot=(decoderSlot+1)%decoderThreads;};
  const readQoi=(packet:MediaPacket)=>{const frame=decodeQoi(packet,{...options,nativeFraming:true}),byte=decoderSlot>>>3,mask=1<<(decoderSlot&7);if(frame.metadata.colorTransfer==='linear')linearContexts[byte]=linearContexts[byte]!|mask;if(linearContexts[byte]!&mask)frame.metadata={...frame.metadata,colorTransfer:'linear'};decoderSlot=(decoderSlot+1)%decoderThreads;return frame;};
  const probeFrame=codec==='copy'?null:rawInput?decodeRawVideo(probed.value,{width,height,pixelFormat:sourcePixel},options):readQoi(probed.value);
  let first:IteratorResult<MediaPacket>=emptyRaw?{done:true,value:undefined}:probed;
  if(inputSeekSet){linearContexts.fill(decoderSeedLinear?255:0);decoderSlot=0;await iterator.return?.();if(rawVideo){rawRange=decodedRawVideoTimeRange(rawVideo.info.frameCount,rate,decodedRate,forcedRate!==undefined,{seek:inputTime.seek,duration:null,stop:null},timeOptions(),{copyTs:timestamps.copyTs,frameBytes:rawVideo.info.frameBytes,inputSeekSet:true,copy:false,outputSeekSet:false,maxFrames:null});iterator=rawVideo.packets(rawRange.start,rawRange.frames)[Symbol.asyncIterator]();}else{const seek=await seekQoiPackets(handle,streamOptions,inputFormat!=='image2pipe',inputTime.seek);iterator=codec==='copy'?seek.iterator:recover(seek.iterator);if(seek.invalidDemuxPacket)context.reportDiagnostic?.({code:'demux-error',message:'Error during QOI demuxing: Invalid data found when processing input'});if(seek.seekFailed)context.reportDiagnostic?.({code:'input-seek-warning',message:'could not seek to requested QOI input position; continuing with Native parser state'});}first=await iterator.next();}
  const initial=codec==='copy'?null:first===probed||first.done?probeFrame:rawInput?decodeRawVideo(first.value,{width,height,pixelFormat:sourcePixel},options):readQoi(first.value),info=initial??(decoderProbeFailed?{...copyInfo,width:0,height:0}:copyInfo);
  let selected=target??initial?.pixelFormat;
  if(initial&&filters&&target===null){const natural=filters.plan(initial.pixelFormat,initial.width,initial.height,{disableAutoConvert,inputTrim:inputSeekSet||inputDuration!==null,...(requestedSize?{outputSize:requestedSize}:{}),arithmetic:conversionArithmetic,filterThreads});selected=natural.pixelFormat;natural.dispose();}
  const pixel=initial?(qoiEncoding?qoiEncoderPixelFormat(selected!):selected!):null;let filterPlan=initial&&filters?filters.plan(initial.pixelFormat,initial.width,initial.height,{disableAutoConvert,inputTrim:inputSeekSet||inputDuration!==null,outputPixelFormat:pixel!,...(requestedSize?{outputSize:requestedSize}:{}),arithmetic:conversionArithmetic,filterThreads}):null;
  const aspect=videoSampleAspect(displayAspect,filterPlan?.width??info.width,filterPlan?.height??info.height,codec==='copy');
  disposeFilters=()=>filterPlan?.dispose();
  const outputWidth=filterPlan?.width??info.width,outputHeight=filterPlan?.height??info.height;
  let activeWidth=initial?.width,activeHeight=initial?.height,activeFormat=initial?.pixelFormat;
  if(initial&&qoiEncoding&&disableAutoConvert&&target===null&&qoiEncoderPixelFormat(selected!)!==selected)throw new ExecutionError('invalid-arguments','QOI encoder does not support the preserved pixel format',{exitCode:234});

  if(filterPlan&&(filterPlan.maxFrameBytes>maxFrameBytes||filterPlan.stateBytes>maxFrameBytes||filterPlan.intermediateBytes>maxFrameBytes))throw new ExecutionError('resource-budget','QOI filter exceeds frame or state budget');
  if(codec==='copy'&&format==='rawvideo'&&(!info.width||!info.height))throw new ExecutionError('invalid-arguments','QOI streamcopy dimensions could not be established',{exitCode:234});
  if(initial&&rawInput&&inputLinear)initial.metadata={colorTransfer:'linear'};
  if(initial&&pixel&&!filterPlan){const layout=pixelLayout(pixel,initial.width,initial.height);if(layout.bytes>maxFrameBytes)throw new ExecutionError('resource-budget','QOI converted frame exceeds budget');if(pixel!==initial.pixelFormat&&(!canConvertPixelFormat(initial.pixelFormat,pixel)||pixelConversionStateBytes(initial.pixelFormat,pixel,initial.width,initial.height,conversionArithmetic)>maxFrameBytes))unsupported('QOI pixel conversion is not implemented or exceeds state budget');}
  const sequence:Image2Sequence|null=image2?await openImage2Sequence(context,image2,{overwrite,noOverwrite}):null;if(!sequence)await assertOutputPolicy(context,output.url,overwrite,noOverwrite);const group=sequence?image2Group:await openOutputGroup(context.filesystem,[output.url],overwrite,context.signal),writer=group.writers[0]!;
  // image2: every encoded packet is its own file, numbered by the image counter or (-frame_pts) the packet pts.
  const writePacket=(data:Uint8Array,pts:bigint)=>sequence?sequence.write(data,pts):write(data);
  const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=context.budget.maxBufferBytes){context.signal.throwIfAborted();await writer.write(data.subarray(at,at+context.budget.maxBufferBytes));context.signal.throwIfAborted();}};
  try{
   if(clock)sync=createVideoEncoderSync<Uint8Array>({mode:clock.mode,timeBase:clock.timeBase,startTimeUs:outputTime.seek});
   const headerBase=first.done&&codec!=='copy'?(emptyRaw&&size>0n?decodedBase:{num:rate.den,den:rate.num}):outputBase;
   if(pixel)describeVideoOutput(context,output.url,{width:filterPlan?.width??info.width,height:filterPlan?.height??info.height,pixelFormat:filterPlan?.pixelFormat??pixel,timeBase:headerBase,sampleAspectRatio:aspect});
   const encoder=new TextEncoder();if(format==='framecrc'){if(!bitexact)await write(encoder.encode('#software: '+ffmpegReferenceMuxerSoftware+'\n'));await write(encoder.encode(`#tb 0: ${headerBase.num}/${headerBase.den}\n#media_type 0: video\n#codec_id 0: ${codec==='copy'||qoiEncoding?'qoi':'rawvideo'}\n#dimensions 0: ${filterPlan?.width??info.width}x${filterPlan?.height??info.height}\n#sar 0: ${aspect.num}/${aspect.den}\n`));}
   let next:IteratorResult<MediaPacket>=first,count=0n,inputIndex=0n,firstSelected:bigint|null=null,firstInputTick:bigint|null=null,encoderEnded=false,encoderLinear:boolean|undefined;
   const microBase={num:1n,den:1000000n},inputOffset=timestamps.copyTs?0n:rescale(inputTime.seek,microBase,{num:rate.den,den:rate.num}),inputStartTick=timestamps.copyTs&&inputSeekSet?rescale(inputTime.seek,microBase,decodedBase):0n,inputEnd=inputDuration===null?null:BigInt.asIntN(64,inputDuration+(timestamps.copyTs?inputTime.seek+(timestamps.startAtZero?0n:-(1n<<63n)):0n)),startTick=rescale(outputTime.seek,microBase,decodedBase),durationTick=outputDuration===null?0n:rescale(outputDuration,microBase,decodedBase),inputDurationTick=inputDuration===null?0n:rescale(inputDuration,microBase,decodedBase),deadline=outputDuration===null?null:(outputDuration*outputBase.den+outputBase.num*1000000n-1n)/(outputBase.num*1000000n),copyOffset=rescale(outputTime.seek,microBase,{num:rate.den,den:rate.num}),copyEnd=outputDuration===null?null:outputTime.seek+outputDuration;
   const emit=async(runs:ReturnType<NonNullable<typeof sync>['push']>)=>{for(const run of runs)for(let i=0n;i<run.count;i++){if(encoderEnded||maxFrames!==null&&count>=maxFrames)return;if(deadline!==null&&run.firstPts+i>=deadline){encoderEnded=true;return;}context.signal.throwIfAborted();const data=run.payload;if(format==='framecrc'){const stamp=String(run.firstPts+i).padStart(10),duration=videoPacketDuration(run.duration,clock!.frameRate,clock!.timeBase),sum=frameCrcChecksum(data,context.signal).toString(16).padStart(8,'0');await write(encoder.encode(`0, ${stamp}, ${stamp}, ${String(duration).padStart(8)}, ${String(data.length).padStart(8)}, 0x${sum}\n`));}else await writePacket(data,run.firstPts+i);count++;}};
   while(!next.done&&(maxFrames===null||count<maxFrames)){
    context.signal.throwIfAborted();let data:Uint8Array;
    const sourceTick=rawRange?rawRange.ptsForFrame(inputIndex):forcedRate?inputIndex:(next.value.pts??inputIndex)-inputOffset;
    let selected=true;
    if(codec==='copy'){const stampUs=rescale((next.value.dts??inputIndex)-inputOffset,next.value.timeBase,microBase);if(inputEnd!==null&&stampUs>=inputEnd||copyEnd!==null&&stampUs>=copyEnd)break;selected=!outputSeekSet||stampUs>=outputTime.seek;}else{if(sourceTick>=inputStartTick)firstInputTick??=sourceTick;if(inputDurationTick>0n&&firstInputTick!==null&&sourceTick-firstInputTick>=inputDurationTick)break;selected=sourceTick>=inputStartTick&&sourceTick>=startTick;if(selected)firstSelected??=sourceTick;if(firstSelected!==null&&durationTick>0n&&sourceTick-firstSelected>=durationTick)break;}
    if(codec==='copy')data=next.value.data;else{const frame=inputIndex===0n?initial!:rawInput?decodeRawVideo(next.value,{width,height,pixelFormat:sourcePixel},options):readQoi(next.value);if(frame.width!==activeWidth||frame.height!==activeHeight||frame.pixelFormat!==activeFormat){const nextPlan=(filters??compileVideoFilterChain('null')).plan(frame.pixelFormat,frame.width,frame.height,{disableAutoConvert,inputTrim:inputSeekSet||inputDuration!==null,outputPixelFormat:pixel!,outputSize:{width:outputWidth,height:outputHeight},arithmetic:conversionArithmetic,filterThreads});if(nextPlan.maxFrameBytes>maxFrameBytes||nextPlan.stateBytes>maxFrameBytes||nextPlan.intermediateBytes>maxFrameBytes){nextPlan.dispose();throw new ExecutionError('resource-budget','QOI reconfigured filter exceeds frame or state budget');}filterPlan?.dispose();filterPlan=nextPlan;activeWidth=frame.width;activeHeight=frame.height;activeFormat=frame.pixelFormat;if(inputDurationTick>0n)firstInputTick=null;}if(rawInput&&inputLinear)frame.metadata={...frame.metadata,colorTransfer:'linear'};const converted=filterPlan?filterPlan.apply(frame,{maxFrameBytes,maxStateBytes:maxFrameBytes,arithmetic:conversionArithmetic,filterThreads,signal:context.signal}):pixel===frame.pixelFormat?frame:convertVideoFrame(frame,pixel!,{maxFrameBytes,maxStateBytes:maxFrameBytes,arithmetic:conversionArithmetic,filterThreads,signal:context.signal});if(selected){encoderLinear??=frame.metadata.colorTransfer==='linear';data=qoiEncoding?encodeQoi({...converted,metadata:encoderLinear?{colorTransfer:'linear'}:{}},options).data:encodeRawVideo(converted,outputRate,options).data;}else data=new Uint8Array(0);}
    if(selected){if(sync){await emit(sync.push({payload:data,pts:{value:sourceTick,timeBase:decodedBase},duration:1n}));}else if(format==='framecrc'){const stamp=String(codec==='copy'?rescale((next.value.pts??inputIndex)-inputOffset-copyOffset,next.value.timeBase,outputBase):count).padStart(10),scaledDuration=codec==='copy'?rescale(next.value.duration??1n,next.value.timeBase,outputBase):1n,duration=scaledDuration>0n?scaledDuration:1n,sum=frameCrcChecksum(data,context.signal).toString(16).padStart(8,'0');await write(encoder.encode(`0, ${stamp}, ${stamp}, ${String(duration).padStart(8)}, ${String(data.length).padStart(8)}, 0x${sum}\n`));}else await writePacket(data,count);
    if(!sync)count++;}inputIndex++;if(encoderEnded||maxFrames!==null&&count>=maxFrames)break;next=await iterator.next();
   }
   if(sync)await emit(sync.finish());
   if(pixel)describeVideoOutput(context,output.url,{width:filterPlan?.width??info.width,height:filterPlan?.height??info.height,pixelFormat:filterPlan?.pixelFormat??pixel,timeBase:headerBase,sampleAspectRatio:aspect,configured:firstInputTick!==null||maxFrames===0n&&!inputSeekSet&&!first.done});
   await fenceImageSource(handle,context.signal);await writer.commit();await group.commit();if(rawVideo)try{finishRawVideoEof(context,{size,frameBytes:rawVideo.info.frameBytes,output:output.url,copy:false,exitOnError,maxErrorRate});}catch(error){if(sequence&&error instanceof RawVideoPublishedFailure)throw new RawVideoPublishedFailure(error.code,error.message,error.exitCode,[...sequence.outputs]);throw error;}else if(codec!=='copy'){const excessive=decodeErrors/(decodedPackets+decodeErrors||1)>maxErrorRate;if(failedOnError||excessive)throw new QoiDecodeFailure(failedOnError?'invalid-data':'decode-error-rate','QOI decoder error policy exit',failedOnError?failureExitCode:69,[output.url]);}return sequence?[...sequence.outputs]:[output.url];
  }catch(error){if(error instanceof RawVideoPublishedFailure||error instanceof QoiDecodeFailure&&error.publishedOutputs.length)throw error;if(sequence)sequence.published(error);if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('QOI output cleanup failed',group.effects(),error,[cleanup]);}throw error;}
 }finally{sync?.dispose();disposeFilters?.();await iterator.return?.();}
}};}
