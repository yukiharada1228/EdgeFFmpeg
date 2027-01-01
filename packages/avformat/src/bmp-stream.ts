import {describeVideoOutput} from './video-output/yuv4mpeg-output.js';
import {videoFilterThreads} from './video-filter-thread-options.js';
import {parseNativeFloatOption} from './native-float-option.js';
import {parseVideoOutputPixelFormat} from './video-output/pixel-format.js';
import {parseVideoDisplayAspect,videoSampleAspect} from './video-output/aspect.js';
import {videoOptionMatches} from './video-output/stream-option.js';
import {parseVideoOutputOptions} from './video-output/output-options.js';
import {rawVideoOutputClock} from './video-output/output-clock.js';
import {videoPacketDuration} from './video-output/packet-duration.js';
import {compileVideoCommandFilters as compileVideoFilterChain,assertVideoCopyFilterCompatibility} from './video-command-filters.js';
import {videoTimestampFlag,videoTimestampOptions} from './video-output/timestamp-options.js';
import {seekBmpPackets} from './bmp-input-seek.js';
import {createVideoEncoderSync} from './video-output/sync.js';
import {resolveVideoCodecOptions,parseVideoThreadCount,validateVideoEncoderThreads,parseVideoThreadType} from './video-codec-options.js';
import {resolveVideoOutputOptions,resolveRawVideoInputOptions} from './video-output/option-order.js';
import {fenceImageSource} from './image-source-fence.js';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {probeBmpCopyStream} from './bmp-copy-probe.js';
import {assertOutputPolicy} from './output-policy.js';
import {bmpEncoderPixelFormat,prepareBmpEncodingFrame} from './bmp-frame.js';
import {ExecutionError,InputReadError} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {pixelLayout,parseVideoFrameRate,parseVideoSize,rescale} from '@edge-ffmpeg/avutil';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {parseFrameLimit,parseTimeDuration} from '@edge-ffmpeg/cli';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {BmpError,decodeBmp,encodeBmp,encodeRawVideo} from '@edge-ffmpeg/avcodec';
import type {BmpOptions} from '@edge-ffmpeg/avcodec';
import {canConvertPixelFormat,pixelConversionStateBytes} from '@edge-ffmpeg/swscale';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {frameCrcChecksum,ffmpegReferenceMuxerSoftware} from '@edge-ffmpeg/containers';
import {openBmpStream} from '@edge-ffmpeg/containers';
import {createPixelDitherState} from '@edge-ffmpeg/swscale';
import {claimGifOutput,gifDitheredFormats,gifEncoderPixelFormat,GifOutputWriter} from './gif-output.js';
class BmpDecodeFailure extends ExecutionError {constructor(code:string,message:string,exitCode:number,readonly publishedOutputs:readonly string[]=[]){super(code,message,{exitCode});}}
export function recoverableBmpDecodeError(error:unknown):boolean{
 return error instanceof BmpError&&!error.message.includes('budget');
}
export function bmpDecodeErrorExit(error:unknown,data:Uint8Array):number{
 if(error instanceof BmpError&&error.message==='Unsupported BMP bitfield masks')return 234;
 if(error instanceof BmpError&&error.message==='Unsupported or truncated BMP header'&&data.length>=18){const view=new DataView(data.buffer,data.byteOffset,data.byteLength),header=view.getUint32(14,true),offset=view.getUint32(10,true);let size=Math.min(view.getUint32(2,true),data.length);if(size===14||size===header+14)size=data.length-2;if(header+14<=offset&&size>offset&&![12,40,56,64,108,124].includes(header))return 176;}
 return 183;
}
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-((c|codec)(:v(:0)?|:0)?|vcodec)$/.test(name);
/** BMP image2pipe candidate. No native runtime or external service dependency. */
export function createBmpBackend(rleLineAlignment:NonNullable<BmpOptions['rleLineAlignment']>=16,arithmetic:PixelArithmetic='aarch64',numericProfile:ExpressionNumericProfile=arithmetic==='x86_64'?'linux-x64':'darwin-arm64',autoProbed=false):ExecutionBackend{return {async execute(command,context){
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('BMP stream currently requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/')unsupported('BMP stream requires absolute virtual paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('BMP input and output paths must differ');
 const timestamps=videoTimestampOptions(command.global),timestampSet=command.global.some(option=>videoTimestampFlag(option.name));
 let overwrite=false,noOverwrite=false,exitOnError=false,maxErrorRate=Math.fround(2/3);
 for(const option of command.global){if(['-filter_threads','-filter_complex_threads'].includes(option.name))continue;if(videoTimestampFlag(option.name))continue;if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(['-xerror','-noxerror'].includes(option.name))exitOnError=option.name==='-xerror';else if(option.name==='-max_error_rate')maxErrorRate=parseNativeFloatOption(option.value??'',option.name,numericProfile);else if(option.name!=='-hide_banner'&&!(option.name==='-cpuflags'&&option.value==='0'))unsupported('Unsupported BMP global option: '+option.name);}
 let inputFormat:string|null=null,inputCodec:string|null=null,rate={num:25n,den:1n},inputSeek=0n,inputSeekSet=false,inputDuration:bigint|null=null,inputStop:bigint|null=null;
 const parseRate=(value:string)=>{try{return parseVideoFrameRate(value,numericProfile);}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error),{exitCode:234});}};
 let forcedValue:string|undefined;for(const option of input.options)if(option.name.split(':')[0]==='-r'&&videoOptionMatches(option.name))forcedValue=option.value??'';
 const forcedRate=forcedValue===undefined?undefined:parseRate(forcedValue);
 const inputCopy=resolveVideoOutputOptions(output.options).filter(option=>codecOption(option.name)).at(-1)?.value==='copy';
 let decoderProbeFailed=false;
 for(const option of resolveVideoCodecOptions(autoProbed?input.options.filter(option=>option.name.split(':')[0]!=='-r'):resolveRawVideoInputOptions(input.options),false)){if(option.name==='-thread_type'){try{parseVideoThreadType(option.value??'',numericProfile);}catch(error){if(!inputCopy)throw error;context.reportDiagnostic?.({code:'decoder-thread-warning',message:'Ignoring invalid decoder thread type during stream copy'});decoderProbeFailed=true;}continue;}
  if(option.name==='-threads'){try{parseVideoThreadCount(option.value??'',numericProfile,'decoder');}catch(error){if(!inputCopy)throw error;context.reportDiagnostic?.({code:'decoder-thread-warning',message:'Ignoring invalid BMP decoder threads during stream copy'});}continue;}
  if(['-ss','-t','-to'].includes(option.name)){try{const value=parseTimeDuration(option.value??'');if(option.name==='-ss'){inputSeek=value;inputSeekSet=true;}else if(option.name==='-t')inputDuration=value;else inputStop=value;}catch(error){throw new ExecutionError('invalid-time',error instanceof Error?error.message:String(error),{exitCode:234});}continue;}
  if(option.name==='-f')inputFormat=option.value;
  else if(codecOption(option.name))inputCodec=option.value;
  else if(option.name==='-framerate')rate=parseRate(option.value??'');
  else if(option.name!=='-bitexact')unsupported('Unsupported BMP input option: '+option.name);
 }
 if(inputDuration===null&&inputStop!==null){if(inputStop<=inputSeek)throw new ExecutionError('invalid-time','Input -to must be greater than -ss',{exitCode:234});inputDuration=inputStop-inputSeek;}
 if(inputDuration!==null&&inputDuration<0n)throw new ExecutionError('invalid-time','Input -t must be non-negative',{exitCode:234});
 if(inputFormat==='bmp_pipe')inputCodec??='bmp';
 if(!['image2pipe','bmp_pipe'].includes(inputFormat??'')||inputCodec!=='bmp')unsupported('BMP stream requires image2pipe or bmp_pipe input and BMP decoder');
 let filterSpec:string|null=null,outputSize:string|null=null;
 let displayAspect:ReturnType<typeof parseVideoDisplayAspect>|undefined;
 let encoderThreadType=3;let encoderThreads:string|undefined,outputSeek=0n,outputSeekSet=false,outputDuration:bigint|null=null,outputStop:bigint|null=null;
 let outputFormat:string|null=null,codec:string|null=null,pixel:string|null=null,maxFrames:bigint|null=null,maps=0,bitexact=false;
 for(const option of resolveVideoCodecOptions(resolveVideoOutputOptions(output.options),true)){
  if(option.name==='-aspect'){displayAspect=parseVideoDisplayAspect(option.value??'',numericProfile);continue;}if(option.name==='-thread_type'){encoderThreadType=parseVideoThreadType(option.value??'',numericProfile);continue;}if(option.name==='-threads'){parseVideoThreadCount(option.value??'',numericProfile,'encoder');encoderThreads=option.value??'';continue;}
  if(['-r','-fpsmax','-fps_mode','-enc_time_base'].includes(option.name))continue;
  if(['-ss','-t','-to'].includes(option.name)){try{const value=parseTimeDuration(option.value??'');if(option.name==='-ss'){outputSeek=value;outputSeekSet=true;}else if(option.name==='-t')outputDuration=value;else outputStop=value;}catch(error){throw new ExecutionError('invalid-time',error instanceof Error?error.message:String(error),{exitCode:234});}continue;}
  if(option.name==='-f')outputFormat=option.value;
  else if(codecOption(option.name))codec=option.value;
  else if(option.name==='-pix_fmt')pixel=option.value;
  else if(['-vf','-filter','-filter:v','-filter:v:0','-filter:0'].includes(option.name))filterSpec=option.value;
  else if(option.name==='-s')outputSize=option.value;
  else if(['-frames','-frames:v','-frames:v:0','-frames:0','-vframes'].includes(option.name))maxFrames=parseFrameLimit(option.value??'');
  else if(option.name==='-map'){if(++maps>1)unsupported('Multiple BMP maps are not connected yet');if(!['0','0:0','0:v','0:v:0','0:v:0?'].includes(option.value??''))unsupported('Unsupported BMP map');}
  else if(option.name==='-bitexact')bitexact=true;
  else if(!['-an','-sn','-dn'].includes(option.name))unsupported('Unsupported BMP output option: '+option.name);
 }
 if(outputDuration===null&&outputStop!==null){if(outputStop<=outputSeek)throw new ExecutionError('invalid-time','-to must be greater than -ss',{exitCode:234});outputDuration=outputStop-outputSeek;}
 if(outputDuration!==null&&outputDuration<0n)throw new ExecutionError('invalid-time','-t must be non-negative',{exitCode:234});
 if(!['rawvideo','image2pipe','framecrc'].includes(outputFormat??''))unsupported('BMP output requires rawvideo, image2pipe or framecrc');
 // GIF output (rewritten to rawvideo by prepareGifOutput): the gif muxer selects VSYNC_VFR, like framecrc.
 const gif=claimGifOutput(context,output.url);
 codec??=outputFormat==='rawvideo'||outputFormat==='framecrc'?'rawvideo':null;
 if(encoderThreads!==undefined)validateVideoEncoderThreads(encoderThreads,numericProfile,codec,encoderThreadType);
 if(codec!=='copy'&&codec!=='rawvideo'&&codec!=='bmp')unsupported('Unsupported BMP output codec');
 assertVideoCopyFilterCompatibility(codec,filterSpec);
 let requestedSize:{width:number;height:number}|undefined;
 if(outputSize!==null&&codec!=='copy')try{requestedSize=parseVideoSize(outputSize);}catch{throw new ExecutionError('invalid-arguments','Invalid BMP output video size',{exitCode:234});}
 const filterThreads=videoFilterThreads(command.global,numericProfile,codec==='copy');
 const pixelSelection=parseVideoOutputPixelFormat(codec==='copy'?null:pixel),disableAutoConvert=pixelSelection.disableAutoConvert;pixel=pixelSelection.pixelFormat;
 const filters=filterSpec!==null||requestedSize||disableAutoConvert?compileVideoFilterChain(filterSpec??'null'):null;
 const decodedRate=forcedRate??rate,decodedBase={num:decodedRate.den,den:decodedRate.num};
 const clockSet=resolveVideoOutputOptions(output.options).some(option=>['-r','-fpsmax','-fps_mode','-enc_time_base'].includes(option.name)),synchronize=clockSet||outputSeekSet||inputSeekSet||timestampSet||codec!=='copy'&&outputFormat!=='framecrc';
 let timing:ReturnType<typeof parseVideoOutputOptions>|undefined,clock:ReturnType<typeof rawVideoOutputClock>|undefined;
 try{if(synchronize){timing=parseVideoOutputOptions(output.options,outputFormat==='framecrc'||gif?'framecrc':'rawvideo',{streamCopy:codec==='copy',copyTs:timestamps.copyTs,directVideoSource:true,numericProfile});if(codec!=='copy')clock=rawVideoOutputClock({mode:timing.mode,sinkFrameRate:decodedRate,filterTimeBase:decodedBase,demuxTimeBase:{num:rate.den,den:rate.num},...(timing.outputFrameRate?{outputFrameRate:timing.outputFrameRate}:{}),...(timing.outputMaxFrameRate?{outputMaxFrameRate:timing.outputMaxFrameRate}:{}),...(timing.encoderTimeBase?{encoderTimeBase:timing.encoderTimeBase}:{})});}}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error),{exitCode:234});}
 const outputRate=codec==='copy'?(timing?.outputFrameRate??decodedRate):(clock?.frameRate??decodedRate),outputBase=clock?.timeBase??{num:outputRate.den,den:outputRate.num};
 const conversionArithmetic=command.global.some(option=>option.name==='-cpuflags'&&option.value==='0')?'scalar':arithmetic;
 // Seeking retains a sync payload in addition to conversion/output buffers.
 const reservedBytes=(outputFormat==='framecrc'?512:0)+(synchronize&&codec!=='copy'?65536:0);
 if(context.budget.maxResidentBytes<=reservedBytes)throw new ExecutionError('resource-budget',outputFormat==='framecrc'&&!synchronize?'BMP framecrc header exceeds the configured payload budget':'BMP output timing/header state exceeds the configured payload budget');
 const maxFrameBytes=Math.min(2147483647,context.budget.maxBufferBytes,Math.floor((context.budget.maxResidentBytes-reservedBytes)/(filters?16:synchronize&&codec!=='copy'?10:8))),maxPacketBytes=maxFrameBytes;
 const accepted=await context.filesystem.openRead(input.url),size=accepted.size,readAt=accepted.readAt.bind(accepted),probeRead=accepted.probeRead?.bind(accepted),handle=Object.freeze({size,readAt,...(probeRead?{probeRead}:{})}),streamOptions={parserMode:'native' as const,frameRate:rate,maxReadBytes:context.budget.maxBufferBytes,maxPacketBytes,maxFrames:1048576,signal:context.signal},packets=openBmpStream(handle,streamOptions),options={maxFrameBytes,maxPacketBytes,rleLineAlignment,signal:context.signal};
 let iterator=packets[Symbol.asyncIterator]();
 let first:Awaited<ReturnType<typeof iterator.next>>;
 try{await handle.probeRead?.(context.signal);context.signal.throwIfAborted();first=await iterator.next();}
 catch(error){context.signal.throwIfAborted();if(!(error instanceof InputReadError))throw error;throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});}
 if(first.done)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
 // Native decoding probes the first frame even for zero outputs; copy can proceed
 // when decoder probing failed, so it must not require decoded frame metadata.
 let filterPlan:ReturnType<ReturnType<typeof compileVideoFilterChain>['plan']>|null=null;
 try{
 const probed=first;
 let probeFrame:ReturnType<typeof decodeBmp>|null=null,probePacket=probed.value;
 if(codec!=='copy')try{probeFrame=decodeBmp(probed.value,options);}catch(error){context.signal.throwIfAborted();if(!recoverableBmpDecodeError(error))throw error;}
 if(inputSeekSet&&codec!=='copy'&&!probeFrame){let bytes=probed.value.data.length,headers=1n;while(bytes<5000000){if(headers>1n&&rescale(headers,{num:rate.den,den:rate.num},{num:1n,den:1000000n})>=5000000n)break;const metadata=await iterator.next();if(metadata.done)break;bytes+=metadata.value.data.length;headers++;try{probeFrame=decodeBmp(metadata.value,options);probePacket=metadata.value;break;}catch(error){context.signal.throwIfAborted();if(!recoverableBmpDecodeError(error))throw error;}}}
 if(inputSeekSet&&codec!=='copy'){await iterator.return?.();const seek=await seekBmpPackets(handle,streamOptions,inputFormat==='bmp_pipe',inputSeek);iterator=seek.iterator;first=await iterator.next();if(seek.invalidDemuxPacket)context.reportDiagnostic?.({code:'demux-error',message:'Error during BMP demuxing: Invalid data found when processing input'});if(seek.seekFailed)context.reportDiagnostic?.({code:'input-seek-warning',message:'could not seek to requested BMP input position; continuing with Native parser state'});}
 let initial=codec==='copy'||first.done?probeFrame:null,initialErrors=0,initialFatal=false,initialFatalExit=183,initialPacketIndex=0n;
 if(codec!=='copy'&&!first.done){for(;;){try{initial=first.value===probePacket&&probeFrame?probeFrame:decodeBmp(first.value!,options);break;}catch(error){context.signal.throwIfAborted();if(!recoverableBmpDecodeError(error))throw error;initialErrors++;context.reportDiagnostic?.({code:'decode-error',message:'Error submitting BMP packet to decoder: Invalid data found when processing input'});if(exitOnError){initialFatal=true;initialFatalExit=bmpDecodeErrorExit(error,first.value!.data);break;}initialPacketIndex++;first=await iterator.next();if(first.done)break;}}}
 if(codec!=='copy'&&!initial&&gif){
  // No frame reaches the gif muxer: its trailer fails (Native leaves an empty file, which is not created here).
  if(initialFatal)throw new BmpDecodeFailure('invalid-data','Error processing BMP packet in decoder',initialFatalExit);
  throw new BmpDecodeFailure('invalid-data','No decoded BMP frame reached the gif encoder (Error writing trailer: Invalid argument)',Math.fround(initialErrors/(initialErrors||1))>maxErrorRate?69:234);
 }
 if(codec!=='copy'&&!initial){
  await assertOutputPolicy(context,output.url,overwrite,noOverwrite);const emptyGroup=await openOutputGroup(context.filesystem,[output.url],overwrite,context.signal);
  try{await fenceImageSource(handle,context.signal);await emptyGroup.writers[0]!.commit();await emptyGroup.commit();}catch(error){if(error instanceof OutputGroupError)throw error;try{await emptyGroup.abort(error);}catch(cleanup){throw new OutputGroupError('BMP empty output cleanup failed',emptyGroup.effects(),error,[cleanup]);}throw error;}
  if(initialFatal)throw new BmpDecodeFailure('invalid-data','Error processing BMP packet in decoder',initialFatalExit,[output.url]);
  if(Math.fround(initialErrors/(initialErrors||1))>maxErrorRate)throw new BmpDecodeFailure('decode-error-rate','BMP decode error rate exceeds maximum',69,[output.url]);
  throw new BmpDecodeFailure('invalid-data','No decoded BMP frame could initialize the encoder',183,[output.url]);
 }

 let selected=pixel??initial?.pixelFormat;
 if(initial&&filters&&pixel===null){const natural=filters.plan(initial.pixelFormat,initial.width,initial.height,{disableAutoConvert,inputTrim:inputSeekSet||inputDuration!==null,...(requestedSize?{outputSize:requestedSize}:{}),arithmetic:conversionArithmetic,filterThreads});selected=natural.pixelFormat;natural.dispose();}
 const target=initial?(gif?gifEncoderPixelFormat(gif,selected!):codec==='bmp'?bmpEncoderPixelFormat(selected!):selected!):null;
 if(initial&&codec==='bmp'&&disableAutoConvert&&pixel===null&&target!==selected)throw new ExecutionError('invalid-arguments','BMP encoder does not support the preserved pixel format',{exitCode:234});
 filterPlan=initial&&filters?filters.plan(initial.pixelFormat,initial.width,initial.height,{disableAutoConvert,inputTrim:inputSeekSet||inputDuration!==null,outputPixelFormat:target!,...(requestedSize?{outputSize:requestedSize}:{}),arithmetic:conversionArithmetic,filterThreads}):null;
 if(filterPlan&&(filterPlan.maxFrameBytes>maxFrameBytes||filterPlan.stateBytes>maxFrameBytes||filterPlan.intermediateBytes>maxFrameBytes))throw new ExecutionError('resource-budget','BMP filter exceeds frame or state budget');
 const outputWidth=filterPlan?.width??initial?.width??0,outputHeight=filterPlan?.height??initial?.height??0;
 let activeWidth=initial?.width,activeHeight=initial?.height,activeFormat=initial?.pixelFormat;
 const conversion=!filterPlan&&initial!==null&&target!==initial.pixelFormat;
 const sourceFormat=initial?(['bgr0','rgb0','0bgr','0rgb'].includes(initial.pixelFormat)?'bgra':initial.pixelFormat):null;
 if(conversion&&!canConvertPixelFormat(sourceFormat!,target!))unsupported('Unsupported BMP pixel conversion');
 const stateBytes=conversion?pixelConversionStateBytes(sourceFormat!,target!,initial!.width,initial!.height,conversionArithmetic):0;
 if(!filterPlan&&initial&&target&&pixelLayout(target,initial.width,initial.height).bytes>maxFrameBytes)unsupported('BMP converted frame exceeds allocation limit');
 if(stateBytes>maxFrameBytes)unsupported('BMP pixel conversion state exceeds allocation limit');
 const crcInfo=outputFormat==='framecrc'?(initial??(decoderProbeFailed?{width:0,height:0}:await probeBmpCopyStream(first.value,handle,{parserMode:'native',frameRate:rate,maxReadBytes:context.budget.maxBufferBytes,maxPacketBytes,signal:context.signal}))):null;
 if(codec==='copy'&&decoderProbeFailed&&outputFormat==='rawvideo')throw new ExecutionError('invalid-arguments','BMP streamcopy dimensions could not be established',{exitCode:234});
 if(inputSeekSet&&codec==='copy'){await iterator.return?.();const seek=await seekBmpPackets(handle,streamOptions,inputFormat==='bmp_pipe',inputSeek);iterator=seek.iterator;first=await iterator.next();if(seek.invalidDemuxPacket)context.reportDiagnostic?.({code:'demux-error',message:'Error during BMP demuxing: Invalid data found when processing input'});if(seek.seekFailed)context.reportDiagnostic?.({code:'input-seek-warning',message:'could not seek to requested BMP input position; continuing with Native parser state'});}
 await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
 const encoderPixel=target,demuxBase={num:rate.den,den:rate.num},timeBase=codec==='copy'?demuxBase:decodedBase,microBase={num:1n,den:1000000n},seekTick=rescale(outputSeek,microBase,timeBase),sync=clock?createVideoEncoderSync<Uint8Array>({mode:clock.mode,timeBase:clock.timeBase,startTimeUs:outputSeek}):undefined;
 const gifWriter=gif&&target?new GifOutputWriter(gif,{width:outputWidth,height:outputHeight,pixelFormat:target,sampleAspectRatio:videoSampleAspect(displayAspect,outputWidth,outputHeight)}):null;
 gifWriter?.assertBudget(context.budget,8*pixelLayout(target!,outputWidth,outputHeight).bytes);
 // One output scaler serves the stream: low-color error diffusion carries its rows from frame to frame.
 const ditherState=conversion&&target&&gifDitheredFormats.includes(target)?createPixelDitherState(outputWidth,{maxStateBytes:Math.max(stateBytes,1)}):undefined;
 const group=await openOutputGroup(context.filesystem,[output.url],overwrite,context.signal),writer=group.writers[0]!;
 const writeBytes=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=context.budget.maxBufferBytes){context.signal.throwIfAborted();await writer.write(data.subarray(at,at+context.budget.maxBufferBytes));context.signal.throwIfAborted();}};
 try{
  const text=new TextEncoder();let headerWritten=false;
  const aspect=videoSampleAspect(displayAspect,filterPlan?.width??crcInfo?.width??0,filterPlan?.height??crcInfo?.height??0,codec==='copy');
  const header=async(headerBase:typeof timeBase)=>{if(headerWritten)return;headerWritten=true;if(target)describeVideoOutput(context,output.url,{width:outputWidth,height:outputHeight,pixelFormat:filterPlan?.pixelFormat??target,timeBase:headerBase,sampleAspectRatio:videoSampleAspect(displayAspect,outputWidth,outputHeight),configured:firstInputTick!==null});if(crcInfo){if(!bitexact)await writeBytes(text.encode('#software: '+ffmpegReferenceMuxerSoftware+'\n'));await writeBytes(text.encode(`#tb 0: ${headerBase.num}/${headerBase.den}\n#media_type 0: video\n#codec_id 0: ${codec==='copy'?'bmp':codec}\n#dimensions 0: ${filterPlan?.width??crcInfo.width}x${filterPlan?.height??crcInfo.height}\n#sar 0: ${aspect.num}/${aspect.den}\n`));}};
  let next:IteratorResult<MediaPacket>=first,count=0n,inputIndex=initialPacketIndex,firstSelected:bigint|null=null,firstInputTick:bigint|null=null,encoderEnded=false,encoderInitialized=false;
  const inputOffset=timestamps.copyTs?0n:rescale(inputSeek,microBase,timeBase),inputStartTick=timestamps.copyTs&&inputSeekSet?rescale(inputSeek,microBase,timeBase):0n,inputEnd=inputDuration===null?null:BigInt.asIntN(64,inputDuration+(timestamps.copyTs?inputSeek+(timestamps.startAtZero?0n:-(1n<<63n)):0n)),inputDurationTick=inputDuration===null?0n:rescale(inputDuration,microBase,timeBase);
  const durationTick=outputDuration===null?0n:rescale(outputDuration,microBase,timeBase),deadline=outputDuration===null?null:(outputDuration*outputBase.den+outputBase.num*1000000n-1n)/(outputBase.num*1000000n),copyEnd=outputDuration===null?null:outputSeek+outputDuration;
  let drainCredits=Infinity;
  const emit=async(data:Uint8Array,pts:bigint,dts:bigint,duration:bigint)=>{
   if(maxFrames!==null&&count>=maxFrames)return;
   if(deadline!==null&&codec!=='copy'&&pts>=deadline){encoderEnded=true;drainCredits=Math.min(drainCredits,5);return;}
   if(crcInfo){await header(outputBase);const checksum=frameCrcChecksum(data,context.signal).toString(16).padStart(8,'0');await writeBytes(text.encode(`0, ${String(dts).padStart(10)}, ${String(pts).padStart(10)}, ${String(duration).padStart(8)}, ${String(data.length).padStart(8)}, 0x${checksum}\n`));}
   else if(gifWriter){await header(outputBase);await writeBytes(gifWriter.push(data,pts,duration,outputBase,outputRate,context.signal));}
   else{await header(outputBase);await writeBytes(data);}count++;
  };
  const emitRuns=async(runs:ReturnType<NonNullable<typeof sync>['push']>)=>{for(const run of runs)for(let i=0n;i<run.count;i++){if(encoderEnded||maxFrames!==null&&count>=maxFrames)return;context.signal.throwIfAborted();await emit(run.payload,run.firstPts+i,run.firstPts+i,videoPacketDuration(run.duration,outputRate,outputBase));}};
  let decoded=0,decodeErrors=initialErrors,failedOnError=false,failedExit=183;
  while(!next.done&&!encoderEnded&&(maxFrames===null||count<maxFrames||maxFrames===0n&&codec!=='copy'&&!encoderInitialized)){
   context.signal.throwIfAborted();
   let frame=initial===null?null:inputIndex===initialPacketIndex?initial:null;
   if(initial!==null){try{frame??=decodeBmp(next.value,options);decoded++;}catch(error){context.signal.throwIfAborted();if(!recoverableBmpDecodeError(error))throw error;decodeErrors++;context.reportDiagnostic?.({code:'decode-error',message:'Error submitting BMP packet to decoder: Invalid data found when processing input'});if(exitOnError){failedOnError=true;failedExit=bmpDecodeErrorExit(error,next.value.data);break;}inputIndex++;next=await iterator.next();continue;}}

   if(frame&&(frame.width!==activeWidth||frame.height!==activeHeight||frame.pixelFormat!==activeFormat)){const nextPlan=(filters??compileVideoFilterChain('null')).plan(frame.pixelFormat,frame.width,frame.height,{disableAutoConvert,inputTrim:inputSeekSet||inputDuration!==null,outputPixelFormat:target!,outputSize:{width:outputWidth,height:outputHeight},arithmetic:conversionArithmetic,filterThreads});if(nextPlan.maxFrameBytes>maxFrameBytes||nextPlan.stateBytes>maxFrameBytes||nextPlan.intermediateBytes>maxFrameBytes){nextPlan.dispose();throw new ExecutionError('resource-budget','BMP reconfigured filter exceeds frame or state budget');}filterPlan?.dispose();filterPlan=nextPlan;activeWidth=frame.width;activeHeight=frame.height;activeFormat=frame.pixelFormat;if(inputDurationTick>0n)firstInputTick=null;}
   const sourcePts=codec!=='copy'&&forcedRate?BigInt(decoded-1):(next.value.pts??inputIndex)-inputOffset,selected=codec==='copy'?(!outputSeekSet||rescale((next.value.dts??(next.value.pts??inputIndex))-inputOffset,next.value.timeBase,microBase)>=outputSeek):sourcePts>=inputStartTick&&sourcePts>=seekTick;
   if(codec==='copy'&&inputEnd!==null&&rescale((next.value.dts??(next.value.pts??inputIndex))-inputOffset,next.value.timeBase,microBase)>=inputEnd)break;
   if(sourcePts>=inputStartTick)firstInputTick??=sourcePts;if(codec!=='copy'&&inputDurationTick>0n&&firstInputTick!==null&&sourcePts-firstInputTick>=inputDurationTick){drainCredits=Math.min(drainCredits,3);break;}
   if(codec==='copy'&&copyEnd!==null&&rescale((next.value.dts??(next.value.pts??inputIndex))-inputOffset,next.value.timeBase,microBase)>=copyEnd)break;
   const filtered=frame&&filterPlan?filterPlan.apply(frame,{maxFrameBytes,maxStateBytes:maxFrameBytes,arithmetic:conversionArithmetic,filterThreads,signal:context.signal}):frame;
   if(selected){
    encoderInitialized=true;if(maxFrames===0n)break;
    firstSelected??=sourcePts;if(codec!=='copy'&&durationTick>0n&&sourcePts-firstSelected>=durationTick){drainCredits=Math.min(drainCredits,3);break;}
    const converted=filtered&&target!==filtered.pixelFormat?prepareBmpEncodingFrame(filtered,target!,{maxFrameBytes,maxPacketBytes,maxStateBytes:maxFrameBytes,arithmetic:conversionArithmetic,filterThreads,signal:context.signal,...(ditherState?{ditherState}:{})}):filtered;
    const data=codec==='copy'?next.value.data:codec==='bmp'?encodeBmp(prepareBmpEncodingFrame(converted!,encoderPixel!,options),options).data:encodeRawVideo(converted!,rate,options).data;
    if(sync)await emitRuns(sync.push({payload:data,pts:{value:sourcePts,timeBase},duration:next.value.duration??1n}));
    else{const duration=rescale(next.value.duration??1n,timeBase,outputBase);await emit(data,rescale(sourcePts-(outputSeekSet?seekTick:0n),timeBase,outputBase),rescale((codec==='copy'?((next.value.dts??(next.value.pts??inputIndex))-inputOffset):sourcePts)-(outputSeekSet?seekTick:0n),timeBase,outputBase),duration>0n?duration:1n);}
   }
   inputIndex++;if(maxFrames!==null&&count>=maxFrames&&(maxFrames!==0n||codec==='copy'||encoderInitialized))break;next=await iterator.next();
  }
  // Native retains bounded decoder credits after filter/frame/encoder stop gates.
  // Errors consume packets, not successful-frame credits.
  if(maxFrames!==null&&count>=maxFrames&&encoderInitialized)drainCredits=Math.min(drainCredits,4);
  if(initial!==null&&!failedOnError&&drainCredits!==Infinity){for(let credits=0;credits<drainCredits;){const pending=await iterator.next();if(pending.done)break;try{decodeBmp(pending.value,options);decoded++;credits++;}catch(error){context.signal.throwIfAborted();if(!recoverableBmpDecodeError(error))throw error;decodeErrors++;context.reportDiagnostic?.({code:'decode-error',message:'Error submitting BMP packet to decoder: Invalid data found when processing input'});if(exitOnError){failedOnError=true;failedExit=bmpDecodeErrorExit(error,pending.value.data);break;}}}}
  if(sync&&!encoderEnded&&(maxFrames===null||count<maxFrames))await emitRuns(sync.finish());
  await header(codec==='copy'||encoderInitialized?outputBase:demuxBase);
  if(gifWriter)await writeBytes(gifWriter.finish());
  await fenceImageSource(handle,context.signal);await writer.commit();await group.commit();
  if(failedOnError)throw new BmpDecodeFailure('invalid-data','Error processing BMP packet in decoder',failedExit,[output.url]);
  if(codec!=='copy'&&Math.fround(decodeErrors/(decoded+decodeErrors||1))>maxErrorRate)throw new BmpDecodeFailure('decode-error-rate','BMP decode error rate exceeds maximum',69,[output.url]);return [output.url];
 }catch(error){if(error instanceof BmpDecodeFailure&&error.publishedOutputs.length)throw error;if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('BMP output cleanup failed',group.effects(),error,[cleanup]);}throw error;
 }finally{sync?.dispose();}
 }finally{filterPlan?.dispose();await iterator.return?.();}
}};}
