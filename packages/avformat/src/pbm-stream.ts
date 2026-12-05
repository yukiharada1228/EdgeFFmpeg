import {videoFilterThreads} from './video-filter-thread-options.js';
import {parseVideoOutputPixelFormat} from './video-output/pixel-format.js';
import {pbmEncoderPixelFormat} from './pbm-options.js';
import {parseVideoDisplayAspect,videoSampleAspect} from './video-output/aspect.js';
import {resolveVideoCodecOptions,parseVideoDecoderThreads,validateVideoEncoderThreads,parseVideoThreadCount,parseVideoThreadType} from './video-codec-options.js';
import {videoOptionMatches} from './video-output/stream-option.js';
import {videoTimestampFlag,videoTimestampOptions} from './video-output/timestamp-options.js';
import {timeOptions,setVideoTimeOption,resolveDuration} from './time-range.js';
import {parseVideoOutputOptions} from './video-output/output-options.js';
import {rawVideoOutputClock} from './video-output/output-clock.js';
import {executeRawVideo} from './raw-video.js';
import {compileVideoCommandFilters as compileVideoFilterChain,assertVideoCopyFilterCompatibility} from './video-command-filters.js';
import {fencePbmSource} from './pbm-source-fence.js';
import {parseNativeFloatOption} from './native-float-option.js';
import {executePbmDecode,PbmDecodeFailure} from './pbm-decode.js';
import {executePbmCopy} from './pbm-copy.js';
import {resolveRawVideoInputOptions,resolveVideoOutputOptions} from './video-output/option-order.js';
import type {ExpressionNumericProfile,MediaPacket} from '@edge-ffmpeg/avutil';
import {pixelLayout,parseVideoFrameRate,parseVideoSize} from '@edge-ffmpeg/avutil';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {decodePbm,encodeRawVideo,encodePbm,decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {openPbmStream,openRawVideo,frameCrcChecksum,ffmpegReferenceMuxerSoftware} from '@edge-ffmpeg/containers';
import {canConvertPixelFormat,convertVideoFrame,pixelConversionStateBytes,UnstablePixelReferenceError} from '@edge-ffmpeg/swscale';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
export const pbmCodecOption=(name:string)=>/^-((c|codec)(:v(:0)?|:0)?|vcodec)$/.test(name);
/** Declared finite PBM image2pipe decoding/copy with bounded transactional output. */
export function createPbmBackend(arithmetic:PixelArithmetic='aarch64',numericProfile:ExpressionNumericProfile=arithmetic==='x86_64'?'linux-x64':'darwin-arm64',autoProbed=false):ExecutionBackend{return {async execute(command,context){
 if(command.inputs.length===1&&command.outputs.length===1&&command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value==='rawvideo'&&(!command.global.some(option=>['-xerror','-noxerror','-max_error_rate'].includes(option.name))||[...command.global,...command.inputs[0]!.options,...command.outputs[0]!.options].some(option=>['-r','-fpsmax','-fps_mode','-enc_time_base','-ss','-t','-to','-copyts','-start_at_zero'].includes(option.name.split(':')[0]!))))return executeRawVideo(command,context,arithmetic,numericProfile);
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('PBM stream requires one input and one output');const input=command.inputs[0]!,output=command.outputs[0]!;
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/'||/[\\\0]/.test(file.url)||file.url.split('/').some(part=>part==='.'||part==='..'))unsupported('PBM requires absolute virtual paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('PBM input and output paths must differ');
 const conversionArithmetic=command.global.some(option=>option.name==='-cpuflags'&&option.value==='0')?'scalar':arithmetic;
 let overwrite=false,noOverwrite=false,exitOnError=false,maxErrorRate=Math.fround(2/3);for(const option of command.global){if(['-filter_threads','-filter_complex_threads'].includes(option.name))continue;if(option.name==='-max_error_rate')maxErrorRate=parseNativeFloatOption(option.value??'',option.name,numericProfile);else if(option.name==='-xerror'||option.name==='-noxerror')exitOnError=option.name==='-xerror';else if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-cpuflags'&&option.value==='0')continue;else if(option.name!=='-hide_banner'&&!videoTimestampFlag(option.name))unsupported('Unsupported PBM global option: '+option.name);}
 const parseInputRate=(value:string)=>{try{return parseVideoFrameRate(value,numericProfile);}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error),{exitCode:234});}};
 const inputTime=timeOptions();let inputSeekSet=false;
 let inputFormat:string|null=null,inputCodec:string|null=null,forcedRate:ReturnType<typeof parseVideoFrameRate>|undefined,rate={num:25n,den:1n},width=0,height=0,sourcePixel='yuv420p',rawParameters=false;
 const rawDeclaration=input.options.filter(option=>option.name==='-f').at(-1)?.value==='rawvideo';if(rawDeclaration&&input.options.some(option=>option.name.split(':')[0]==='-r'))unsupported('PBM raw input decoder rate overrides are not connected');
 let forcedValue:string|undefined;for(const option of input.options)if(option.name.split(':')[0]==='-r'&&videoOptionMatches(option.name))forcedValue=option.value??'';if(forcedValue!==undefined)forcedRate=parseInputRate(forcedValue);
 const inputOptions=resolveVideoCodecOptions(autoProbed?input.options.filter(option=>option.name.split(':')[0]!=='-r'):resolveRawVideoInputOptions(input.options),false),inputCopy=resolveVideoOutputOptions(output.options).filter(option=>pbmCodecOption(option.name)).at(-1)?.value==='copy';
 for(const option of inputOptions){if(option.name==='-thread_type'){try{parseVideoThreadType(option.value??'',numericProfile);}catch(error){if(!inputCopy)throw error;context.reportDiagnostic?.({code:'decoder-thread-warning',message:'Ignoring invalid decoder thread type during stream copy'});}continue;}if(option.name==='-threads'){try{parseVideoDecoderThreads(option.value??'',numericProfile);}catch(error){if(!inputCopy)throw error;context.reportDiagnostic?.({code:'decoder-thread-warning',message:'Ignoring invalid decoder threads during stream copy'});}continue;}if(setVideoTimeOption(inputTime,option.name,option.value)){if(option.name==='-ss')inputSeekSet=true;continue;}if(option.name==='-f')inputFormat=option.value;else if(pbmCodecOption(option.name))inputCodec=option.value;else if(option.name==='-video_size'||option.name==='-s'){rawParameters=true;({width,height}=parseVideoSize(option.value??''));}else if(option.name==='-pixel_format'||option.name==='-pix_fmt'){rawParameters=true;sourcePixel=option.value??'';}else if(option.name==='-framerate')rate=parseInputRate(option.value??'');else if(option.name!=='-bitexact'&&!(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported('Unsupported PBM input option: '+option.name);}
 const inputDuration=resolveDuration(inputTime);
 const rawInput=inputFormat==='rawvideo';if(!rawInput&&rawParameters)unsupported('PBM image2pipe raw input parameters are not connected');if(!rawInput&&!(inputFormat==='image2pipe'&&inputCodec==='pbm'||inputFormat==='pbm_pipe'&&(inputCodec===null||inputCodec==='pbm')))unsupported('PBM requires declared PBM image2pipe, pbm_pipe or rawvideo input');if(rawInput&&inputCodec!==null&&inputCodec!=='rawvideo')unsupported('Raw PBM encoder input requires rawvideo decoder');
 const outputTime=timeOptions();let outputSeekSet=false;
 let displayAspect:ReturnType<typeof parseVideoDisplayAspect>|undefined;
 let encoderThreadType=3;let encoderThreads:string|undefined;
 let format:string|null=null,codec:string|null=null,target:string|null=null,maxFrames:bigint|null=null,bitexact=false,maps=0,filterSpec:string|null=null,outputSize:string|null=null;
 for(const option of resolveVideoCodecOptions(resolveVideoOutputOptions(output.options),true)){if(option.name==='-aspect'){displayAspect=parseVideoDisplayAspect(option.value??'',numericProfile);continue;}if(option.name==='-thread_type'){encoderThreadType=parseVideoThreadType(option.value??'',numericProfile);continue;}if(option.name==='-threads'){parseVideoThreadCount(option.value??'',numericProfile,'encoder');encoderThreads=option.value??'';continue;}if(setVideoTimeOption(outputTime,option.name,option.value)){if(option.name==='-ss')outputSeekSet=true;continue;}if(['-r','-fpsmax','-fps_mode','-enc_time_base'].includes(option.name))continue;if(option.name==='-f')format=option.value;else if(pbmCodecOption(option.name))codec=option.value??'';else if(option.name==='-pix_fmt')target=option.value;else if(option.name==='-s')outputSize=option.value;else if(['-vf','-filter','-filter:v','-filter:v:0','-filter:0'].includes(option.name))filterSpec=option.value;else if(['-frames','-frames:v','-frames:v:0','-frames:0','-vframes'].includes(option.name))maxFrames=parseFrameLimit(option.value??'');else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;else if(option.name==='-map'){if(++maps>1||!['0','0:0','0:v','0:v:0','0:v:0?'].includes(option.value??''))unsupported('Unsupported PBM map');}else if(!['-an','-sn','-dn'].includes(option.name))unsupported('Unsupported PBM output option: '+option.name);}
 const outputDuration=resolveDuration(outputTime);
 codec??=format==='image2pipe'?'mjpeg':'rawvideo';
 if(encoderThreads!==undefined)validateVideoEncoderThreads(encoderThreads,numericProfile,codec,encoderThreadType);
 if(!['rawvideo','framecrc','image2pipe'].includes(format??'')||!['rawvideo','copy','pbm'].includes(codec))unsupported('Unsupported PBM output codec or format');
 const pbmEncoding=codec==='pbm';if(rawInput&&!pbmEncoding)unsupported('Raw input requires PBM encoding in this backend');
 assertVideoCopyFilterCompatibility(codec,filterSpec);
 let requestedSize:{width:number;height:number}|undefined;
 if(outputSize!==null&&codec!=='copy')try{requestedSize=parseVideoSize(outputSize);}catch{throw new ExecutionError('invalid-arguments','Invalid PBM output video size',{exitCode:234});}
 const filterThreads=videoFilterThreads(command.global,numericProfile,codec==='copy');
 const pixelRequest=parseVideoOutputPixelFormat(codec==='copy'?null:target),disableAutoConvert=pixelRequest.disableAutoConvert;target=pixelRequest.pixelFormat;
 const filters=filterSpec!==null||requestedSize||disableAutoConvert?compileVideoFilterChain(filterSpec??'null'):null;
 if(pbmEncoding&&(!disableAutoConvert||target!==null))target=pbmEncoderPixelFormat(target);
 const reserve=(format==='framecrc'?512:0)+(codec==='copy'?8192:65536),available=context.budget.maxResidentBytes-reserve,slots=codec==='copy'?8:12,maxFrameBytes=Math.min(context.budget.maxBufferBytes,Math.floor(available/slots)),maxPacketBytes=maxFrameBytes;
 if(maxPacketBytes<20)throw new ExecutionError('resource-budget','PBM packet/header payload exceeds budget');
 if(rawInput&&pbmEncoding){
  const source=pixelLayout(sourcePixel,width,height),selected=target??'monow',destination=pixelLayout(selected,width,height);
  if(source.bytes>maxFrameBytes||destination.bytes>maxFrameBytes)throw new ExecutionError('resource-budget','PBM raw conversion frame exceeds budget');
  if(source.pixelFormat!==selected){if(!canConvertPixelFormat(source.pixelFormat,selected))unsupported('PBM raw pixel conversion is not implemented');try{if(pixelConversionStateBytes(source.pixelFormat,selected,width,height,conversionArithmetic)>maxFrameBytes)throw new ExecutionError('resource-budget','PBM raw conversion state exceeds budget');}catch(error){if(error instanceof UnstablePixelReferenceError)unsupported(error.message);throw error;}}
 }
 const syncOptions=resolveVideoOutputOptions(output.options).some(option=>['-r','-fpsmax','-fps_mode','-enc_time_base'].includes(option.name));





 const parseTiming=()=>parseVideoOutputOptions(output.options,format==='framecrc'?'framecrc':'rawvideo',{streamCopy:codec==='copy',copyTs:videoTimestampOptions(command.global).copyTs,directVideoSource:true,numericProfile});
 let timing:ReturnType<typeof parseTiming>|null=null;try{if(syncOptions)timing=parseTiming();}catch(error){if(codec==='copy')throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error),{exitCode:234});throw error;}const clock=timing&&codec!=='copy'?rawVideoOutputClock({mode:timing.mode,sinkFrameRate:forcedRate??rate,filterTimeBase:{num:(forcedRate??rate).den,den:(forcedRate??rate).num},demuxTimeBase:{num:rate.den,den:rate.num},...(timing.outputFrameRate?{outputFrameRate:timing.outputFrameRate}:{}),...(timing.outputMaxFrameRate?{outputMaxFrameRate:timing.outputMaxFrameRate}:{}),...(timing.encoderTimeBase?{encoderTimeBase:timing.encoderTimeBase}:{})}):undefined;
 if(codec==='copy')return executePbmCopy(context,{...(displayAspect?{displayAspect}:{}),outputRate:timing?.outputFrameRate??forcedRate??rate,exitOnError,startAtZero:videoTimestampOptions(command.global).startAtZero,inputFormat:inputFormat!,inputSeekSet,inputSeekUs:inputTime.seek,inputDurationUs:inputDuration,copyTs:videoTimestampOptions(command.global).copyTs,outputSeekSet,startUs:outputTime.seek,durationUs:outputDuration,input:input.url,output:output.url,format:format!,rate,maxFrames,maxPacketBytes,bitexact,overwrite,noOverwrite});
 if(!rawInput)return executePbmDecode(context,{disableAutoConvert,...(requestedSize?{outputSize:requestedSize}:{}),...(displayAspect?{displayAspect}:{}),input:input.url,output:output.url,format:format!,rate,maxFrames,maxFrameBytes,maxPacketBytes,bitexact,overwrite,noOverwrite,encoding:pbmEncoding,pixel:target,arithmetic:conversionArithmetic,filterThreads,exitOnError,maxErrorRate,filters,...(forcedRate?{forcedRate}:{}),inputFormat:inputFormat!,inputSeekUs:inputTime.seek,inputSeekSet,copyTs:videoTimestampOptions(command.global).copyTs,inputDurationUs:inputDuration,startUs:outputTime.seek,durationUs:outputDuration,...(clock?{clock}:{})});
 if(exitOnError)unsupported('Raw PBM encoder xerror semantics are not connected');
 context.signal.throwIfAborted();const handle=await context.filesystem.openRead(input.url),iterator=(rawInput?(await openRawVideo(handle,{width,height,pixelFormat:sourcePixel,frameRate:rate,maxFrameBytes,maxReadBytes:context.budget.maxBufferBytes,signal:context.signal})).packets():openPbmStream(handle,{frameRate:rate,maxPacketBytes,maxReadBytes:context.budget.maxBufferBytes,signal:context.signal}))[Symbol.asyncIterator]();
 let disposeFilters:(()=>void)|undefined;
 try{
  await handle.probeRead?.(context.signal);const first=await iterator.next();if(first.done)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
  const options={maxFrameBytes,maxPacketBytes,signal:context.signal},initial=rawInput?decodeRawVideo(first.value,{width,height,pixelFormat:sourcePixel},options):decodePbm(first.value,options),info=initial,pixel=initial?(target??(disableAutoConvert?(()=>{const natural=filters!.plan(initial.pixelFormat,initial.width,initial.height,{disableAutoConvert,...(requestedSize?{outputSize:requestedSize}:{}),arithmetic:conversionArithmetic,filterThreads});try{return natural.pixelFormat;}finally{natural.dispose();}})():pbmEncoding?'monow':initial.pixelFormat)):null,filterPlan=filters?.plan(initial.pixelFormat,initial.width,initial.height,{disableAutoConvert,outputPixelFormat:pixel!,...(requestedSize?{outputSize:requestedSize}:{}),arithmetic:conversionArithmetic,filterThreads});
  if(filterPlan)disposeFilters=()=>filterPlan.dispose();
  if(pbmEncoding&&pixel!=='monow')throw new ExecutionError('invalid-arguments','PBM encoder requires monow after strict format negotiation',{exitCode:234});
  if(filterPlan&&(filterPlan.maxFrameBytes>maxFrameBytes||filterPlan.stateBytes>maxFrameBytes||filterPlan.intermediateBytes>maxFrameBytes))throw new ExecutionError('resource-budget','PBM filter exceeds frame or state budget');
  if(initial&&pixel){const layout=pixelLayout(pixel,initial.width,initial.height);if(layout.bytes>maxFrameBytes)throw new ExecutionError('resource-budget','PBM converted frame exceeds budget');if(pixel!==initial.pixelFormat&&(!canConvertPixelFormat(initial.pixelFormat,pixel)||pixelConversionStateBytes(initial.pixelFormat,pixel,initial.width,initial.height,conversionArithmetic)>maxFrameBytes))unsupported('PBM pixel conversion is not implemented or exceeds state budget');}
  const aspect=videoSampleAspect(displayAspect,filterPlan?.width??info.width,filterPlan?.height??info.height);
  await assertOutputPolicy(context,output.url,overwrite,noOverwrite);const group=await openOutputGroup(context.filesystem,[output.url],overwrite,context.signal),writer=group.writers[0]!;
  const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=context.budget.maxBufferBytes){context.signal.throwIfAborted();await writer.write(data.subarray(at,at+context.budget.maxBufferBytes));context.signal.throwIfAborted();}};
  try{
   const encoder=new TextEncoder();if(format==='framecrc'){if(!bitexact)await write(encoder.encode('#software: '+ffmpegReferenceMuxerSoftware+'\n'));await write(encoder.encode(`#tb 0: ${rate.den}/${rate.num}\n#media_type 0: video\n#codec_id 0: ${pbmEncoding?'pbm':'rawvideo'}\n#dimensions 0: ${filterPlan?.width??info.width}x${filterPlan?.height??info.height}\n#sar 0: ${aspect.num}/${aspect.den}\n`));}
   let next:IteratorResult<MediaPacket>=first,count=0n;
   while(!next.done&&(maxFrames===null||count<maxFrames)){
    context.signal.throwIfAborted();let data:Uint8Array;
    {const frame=count===0n?initial!:rawInput?decodeRawVideo(next.value,{width,height,pixelFormat:sourcePixel},options):decodePbm(next.value,options);if(frame.width!==initial!.width||frame.height!==initial!.height||frame.pixelFormat!==initial!.pixelFormat)unsupported('Changing PBM decode format is not connected');const converted=filterPlan?filterPlan.apply(frame,{maxFrameBytes,maxStateBytes:maxFrameBytes,arithmetic:conversionArithmetic,filterThreads,signal:context.signal}):pixel===frame.pixelFormat?frame:convertVideoFrame(frame,pixel!,{maxFrameBytes,maxStateBytes:maxFrameBytes,arithmetic:conversionArithmetic,filterThreads,signal:context.signal});data=pbmEncoding?encodePbm(converted,options).data:encodeRawVideo(converted,rate,options).data;}
    if(format==='framecrc'){const stamp=String(next.value.pts??count).padStart(10),sum=frameCrcChecksum(data,context.signal).toString(16).padStart(8,'0');await write(encoder.encode(`0, ${stamp}, ${stamp}, ${String(next.value.duration??1n).padStart(8)}, ${String(data.length).padStart(8)}, 0x${sum}\n`));}else await write(data);
    count++;if(maxFrames!==null&&count>=maxFrames)break;next=await iterator.next();
   }
   await fencePbmSource(handle,context.signal);await writer.commit();await group.commit();if(0>maxErrorRate)throw new PbmDecodeFailure('decode-error-rate','PBM raw decoder error rate exceeds maximum',69,[output.url]);return [output.url];
  }catch(error){if(error instanceof PbmDecodeFailure&&error.publishedOutputs.length)throw error;if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('PBM output cleanup failed',group.effects(),error,[cleanup]);}throw error;}
 }finally{try{disposeFilters?.();}finally{await iterator.return?.();}}
}};}
