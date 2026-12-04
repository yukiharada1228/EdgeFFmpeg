import {videoTimestampFlag,videoTimestampOptions} from './video-output/timestamp-options.js';
import {seekPngPackets} from './png-input-seek.js';
import {decodedRawVideoTimeRange} from './video-output/input-rate-range.js';
import {compileVideoFilterChain} from '@edge-ffmpeg/avfilter';
import {timeOptions,setVideoTimeOption,resolveDuration} from './time-range.js';
import {parseVideoOutputOptions} from './video-output/output-options.js';
import {rawVideoOutputClock} from './video-output/output-clock.js';
import {createVideoEncoderSync} from './video-output/sync.js';
import {videoPacketDuration} from './video-output/packet-duration.js';
import {videoOptionMatches} from './video-output/stream-option.js';
import {fenceImageSource} from './image-source-fence.js';
import {resolveRawVideoInputOptions,resolveVideoOutputOptions} from './video-output/option-order.js';
import {pngEncoderOption,pngSampleAspect,pngEncoderPixelFormat,resolvePngEncoderOptions} from './png-options.js';
import type {PngBackendConfiguration,PngCommandEncoderOptions} from './png-options.js';
import type {ExpressionNumericProfile,MediaPacket,VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout,parseVideoFrameRate,parseVideoSize,rescale} from '@edge-ffmpeg/avutil';
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {decodePng,encodeRawVideo,encodePng,decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {openPngStream,openRawVideo,frameCrcChecksum,ffmpegReferenceMuxerSoftware} from '@edge-ffmpeg/containers';
import {canConvertPixelFormat,convertVideoFrame,pixelConversionStateBytes,UnstablePixelReferenceError} from '@edge-ffmpeg/swscale';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
function pngTimeOption(options:ReturnType<typeof timeOptions>,name:string,value:string|null):boolean{try{return setVideoTimeOption(options,name,value);}catch(error){throw new ExecutionError('invalid-time',error instanceof Error?error.message:String(error),{exitCode:234});}}
function pngDuration(options:ReturnType<typeof timeOptions>):bigint|null{try{return resolveDuration(options);}catch(error){throw new ExecutionError('invalid-time',error instanceof Error?error.message:String(error),{exitCode:234});}}
export const pngCodecOption=(name:string)=>/^-((c|codec)(:v(:0)?|:0)?|vcodec)$/.test(name);
/** Fresh header dimensions for encoded-packet copy; no inflation/pixel requirement. */
function copyDimensions(data:Uint8Array){
 const empty={width:0,height:0};if(data.length<33)return empty;const view=new DataView(data.buffer,data.byteOffset,data.byteLength);
 if(view.getUint32(8)!==13||String.fromCharCode(...data.subarray(12,16))!=='IHDR')return empty;
 const width=view.getUint32(16),height=view.getUint32(20),stride=8*width+1024;
 if(!width||!height||stride>=2147483647||stride*(height+128)>=2147483647)return empty;
 for(let at=8;data.length-at>=12;){const length=view.getUint32(at),end=at+length+12;if(end>data.length)return empty;const type=String.fromCharCode(...data.subarray(at+4,at+8));if(type==='IDAT')return {width,height};at=end;}
 return empty;
}
/** Declared finite PNG image2pipe decoding/copy with bounded transactional output. */
export function createPngBackend(arithmetic:PixelArithmetic='aarch64',numericProfile:ExpressionNumericProfile=arithmetic==='x86_64'?'linux-x64':'darwin-arm64',configuration?:PngBackendConfiguration,autoProbed=false):ExecutionBackend{return {async execute(command,context){
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('PNG stream requires one input and one output');const input=command.inputs[0]!,output=command.outputs[0]!;
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/'||/[\\\0]/.test(file.url)||file.url.split('/').some(part=>part==='.'||part==='..'))unsupported('PNG requires absolute virtual paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('PNG input and output paths must differ');
 const conversionArithmetic=command.global.some(option=>option.name==='-cpuflags'&&option.value==='0')?'scalar':arithmetic;
 let overwrite=false,noOverwrite=false;for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-cpuflags'&&option.value==='0')continue;else if(option.name!=='-hide_banner'&&!videoTimestampFlag(option.name))unsupported('Unsupported PNG global option: '+option.name);}
 let inputFormat:string|null=null,inputCodec:string|null=null,rate={num:25n,den:1n},width=0,height=0,sourcePixel='yuv420p',rawParameters=false;
 let forcedValue:string|undefined;for(const option of input.options)if(option.name.split(':')[0]==='-r'&&videoOptionMatches(option.name))forcedValue=option.value??'';
 const parseRate=(value:string)=>{try{return parseVideoFrameRate(value,numericProfile);}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error),{exitCode:234});}};
 const forcedRate=forcedValue===undefined?undefined:parseRate(forcedValue);
 // Explicit demuxers receive typed -r in their format dictionary; auto probing does not.
 const inputTime=timeOptions(),outputTime=timeOptions();
 const inputOptions=autoProbed?input.options.filter(option=>option.name.split(':')[0]!=='-r'):resolveRawVideoInputOptions(input.options);
 for(const option of inputOptions){if(pngTimeOption(inputTime,option.name,option.value))continue;if(option.name==='-f')inputFormat=option.value;else if(pngCodecOption(option.name))inputCodec=option.value;else if(option.name==='-video_size'||option.name==='-s'){rawParameters=true;({width,height}=parseVideoSize(option.value??''));}else if(option.name==='-pixel_format'||option.name==='-pix_fmt'){rawParameters=true;sourcePixel=option.value??'';}else if(option.name==='-framerate')rate=parseRate(option.value??'');else if(option.name!=='-bitexact'&&!(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported('Unsupported PNG input option: '+option.name);}
 const rawInput=inputFormat==='rawvideo';if(!rawInput&&rawParameters)unsupported('PNG image2pipe raw input parameters are not connected');if(!rawInput&&!(inputFormat==='image2pipe'&&inputCodec==='png'||inputFormat==='png_pipe'&&(inputCodec===null||inputCodec==='png')))unsupported('PNG requires PNG image2pipe, png_pipe or rawvideo input');if(rawInput&&inputCodec!==null&&inputCodec!=='rawvideo')unsupported('Raw PNG encoder input requires rawvideo decoder');
 const encoderOptions:PngCommandEncoderOptions={};let hasEncoderOptions=false;
 let format:string|null=null,codec:string|null=null,target:string|null=null,maxFrames:bigint|null=null,bitexact=false,maps=0,filterSpec:string|null=null,outputSize:string|null=null;
 for(const option of resolvePngEncoderOptions(resolveVideoOutputOptions(output.options))){if(pngTimeOption(outputTime,option.name,option.value))continue;if(['-r','-fpsmax','-fps_mode','-enc_time_base'].includes(option.name))continue;else if(option.name==='-f')format=option.value;else if(pngCodecOption(option.name))codec=option.value??'';else if(option.name==='-pix_fmt')target=option.value;else if(option.name==='-s')outputSize=option.value;else if(['-vf','-filter','-filter:v','-filter:v:0','-filter:0'].includes(option.name))filterSpec=option.value;else if(['-frames','-frames:v','-frames:v:0','-frames:0','-vframes'].includes(option.name))maxFrames=parseFrameLimit(option.value??'');else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;else if(option.name==='-map'){if(++maps>1||!['0','0:0','0:v','0:v:0','0:v:0?'].includes(option.value??''))unsupported('Unsupported PNG map');}else if(pngEncoderOption(option,encoderOptions))hasEncoderOptions=true;else if(!['-an','-sn','-dn'].includes(option.name))unsupported('Unsupported PNG output option: '+option.name);}
 codec??=format==='image2pipe'?'mjpeg':'rawvideo';
 if(!['rawvideo','framecrc','image2pipe'].includes(format??'')||!['rawvideo','copy','png'].includes(codec))unsupported('Unsupported PNG output codec or format');
 const timestamps=videoTimestampOptions(command.global),inputSeekSet=input.options.some(option=>option.name==='-ss');
 const inputDuration=pngDuration(inputTime),outputDuration=pngDuration(outputTime),outputSeekSet=output.options.some(option=>option.name==='-ss'),timeSelection=command.global.some(option=>videoTimestampFlag(option.name))||inputSeekSet||inputDuration!==null||output.options.some(option=>['-ss','-t','-to'].includes(option.name));
 const decodedRate=forcedRate??rate,decodedBase={num:decodedRate.den,den:decodedRate.num},syncOptions=timeSelection||resolveVideoOutputOptions(output.options).some(option=>['-r','-fpsmax','-fps_mode','-enc_time_base'].includes(option.name));
 let timing:ReturnType<typeof parseVideoOutputOptions>|undefined,clock:ReturnType<typeof rawVideoOutputClock>|undefined;
 try{if(syncOptions){timing=parseVideoOutputOptions(output.options,format==='framecrc'?'framecrc':'rawvideo',{streamCopy:codec==='copy',copyTs:timestamps.copyTs,directVideoSource:true,numericProfile});if(codec!=='copy')clock=rawVideoOutputClock({mode:timing.mode,sinkFrameRate:decodedRate,filterTimeBase:decodedBase,demuxTimeBase:{num:rate.den,den:rate.num},...(timing.outputFrameRate?{outputFrameRate:timing.outputFrameRate}:{}),...(timing.outputMaxFrameRate?{outputMaxFrameRate:timing.outputMaxFrameRate}:{}),...(timing.encoderTimeBase?{encoderTimeBase:timing.encoderTimeBase}:{})});}}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error),{exitCode:234});}
 const outputRate=codec==='copy'?(timing?.outputFrameRate??decodedRate):(clock?.frameRate??decodedRate),outputBase=clock?.timeBase??{num:outputRate.den,den:outputRate.num};
 const pngEncoding=codec==='png';if(rawInput&&!pngEncoding)unsupported('Raw input requires PNG encoding in this backend');if(!pngEncoding&&hasEncoderOptions)unsupported('PNG encoder options require PNG encoding');if(pngEncoding&&!configuration)unsupported('PNG encoding requires a trusted configured zlib module');if(encoderOptions.dpi&&encoderOptions.dpm)throw new ExecutionError('invalid-arguments','Only one PNG physical resolution option may be set',{exitCode:234});
 if(codec==='copy'&&filterSpec!==null)unsupported('Video filtering and streamcopy cannot be combined');
 let requestedSize:{width:number;height:number}|undefined;
 if(outputSize!==null&&codec!=='copy')try{requestedSize=parseVideoSize(outputSize);}catch{throw new ExecutionError('invalid-arguments','Invalid PNG output video size');}
 const filters=filterSpec!==null||requestedSize?compileVideoFilterChain(filterSpec??'null'):null;
 if(codec==='copy')target=null;
 const reserve=(format==='framecrc'?512:0)+(codec==='copy'?0:65536)+(pngEncoding?8388608+16384:0),available=context.budget.maxResidentBytes-reserve,slots=pngEncoding?(inputSeekSet?32:24):codec==='copy'?(inputSeekSet?5:3):(inputSeekSet?16:12),maxFrameBytes=Math.min(context.budget.maxBufferBytes,Math.floor(available/slots)),maxPacketBytes=maxFrameBytes;
 if(maxPacketBytes<20)throw new ExecutionError('resource-budget','PNG packet/header payload exceeds budget');
 if(rawInput&&pngEncoding&&!filters){
  const source=pixelLayout(sourcePixel,width,height),selected=pngEncoderPixelFormat(target??sourcePixel),destination=pixelLayout(selected,width,height);
  if(source.bytes>maxFrameBytes||destination.bytes>maxFrameBytes)throw new ExecutionError('resource-budget','PNG raw conversion frame exceeds budget');
  if(source.pixelFormat!==selected){if(!canConvertPixelFormat(source.pixelFormat,selected))unsupported('PNG raw pixel conversion is not implemented');try{if(pixelConversionStateBytes(source.pixelFormat,selected,width,height,conversionArithmetic)>maxFrameBytes)throw new ExecutionError('resource-budget','PNG raw conversion state exceeds budget');}catch(error){if(error instanceof UnstablePixelReferenceError)unsupported(error.message);throw error;}}
 }
 const resources=pngEncoding?new ResourceContext(context.budget,context.signal):null,releasePipeline=resources?.reserveExternalMemory((inputSeekSet?16:12)*maxFrameBytes+65536+(format==='framecrc'?512:0));
 try{
 context.signal.throwIfAborted();const accepted=await context.filesystem.openRead(input.url),size=accepted.size,readAt=accepted.readAt.bind(accepted),probeRead=accepted.probeRead?.bind(accepted),handle=Object.freeze({size,readAt,...(probeRead?{probeRead}:{})}),streamOptions={frameRate:rate,maxPacketBytes,maxReadBytes:context.budget.maxBufferBytes,signal:context.signal},rawVideo=rawInput?await openRawVideo(handle,{width,height,pixelFormat:sourcePixel,frameRate:rate,maxFrameBytes,maxReadBytes:context.budget.maxBufferBytes,signal:context.signal}):undefined;
 let iterator=(rawVideo?rawVideo.packets():openPngStream(handle,streamOptions))[Symbol.asyncIterator](),rawRange:ReturnType<typeof decodedRawVideoTimeRange>|undefined,disposeFilters:(()=>void)|undefined;
 try{
  await handle.probeRead?.(context.signal);const probed=await iterator.next();if(probed.done)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
  const options={maxFrameBytes,maxPacketBytes,maxInflatedBytes:Math.min(context.budget.maxBufferBytes,2*maxFrameBytes),maxResidentBytes:Math.max(1,available),verifyCrc:false,signal:context.signal},probeFrame=codec==='copy'?null:rawInput?decodeRawVideo(probed.value,{width,height,pixelFormat:sourcePixel},options):await decodePng(probed.value,options);
  let first:IteratorResult<MediaPacket>=probed;
  if(inputSeekSet){await iterator.return?.();if(rawVideo){rawRange=decodedRawVideoTimeRange(rawVideo.info.frameCount,rate,decodedRate,forcedRate!==undefined,{seek:inputTime.seek,duration:null,stop:null},timeOptions(),{copyTs:timestamps.copyTs,frameBytes:rawVideo.info.frameBytes,inputSeekSet:true,copy:false,outputSeekSet:false,maxFrames:null});iterator=rawVideo.packets(rawRange.start,rawRange.frames)[Symbol.asyncIterator]();}else{const seek=await seekPngPackets(handle,streamOptions,inputFormat!=='image2pipe',inputTime.seek);iterator=seek.iterator;if(seek.invalidDemuxPacket)context.reportDiagnostic?.({code:'demux-error',message:'Error during PNG demuxing: Invalid data found when processing input'});if(seek.seekFailed)context.reportDiagnostic?.({code:'input-seek-warning',message:'could not seek to requested PNG input position; continuing with Native parser state'});}first=await iterator.next();}
  const initial=codec==='copy'?null:first===probed||first.done?probeFrame:rawInput?decodeRawVideo(first.value,{width,height,pixelFormat:sourcePixel},options):await decodePng(first.value,options),info=initial??copyDimensions(probed.value.data);
  let selected=target??initial?.pixelFormat;
  if(initial&&filters&&target===null){const natural=filters.plan(initial.pixelFormat,initial.width,initial.height,{inputTrim:inputSeekSet||inputDuration!==null,...(requestedSize?{outputSize:requestedSize}:{}),arithmetic:conversionArithmetic});selected=natural.pixelFormat;natural.dispose();}
  const pixel=initial?(pngEncoding?pngEncoderPixelFormat(selected!):selected!):null,compiler=filters??compileVideoFilterChain('null');
  const checkPlan=(plan:ReturnType<typeof compiler.plan>)=>{if(plan.maxFrameBytes>maxFrameBytes||plan.stateBytes>maxFrameBytes||plan.intermediateBytes>maxFrameBytes){plan.dispose();throw new ExecutionError('resource-budget','PNG filter exceeds frame or state budget');}return plan;};
  let filterPlan=initial?checkPlan(compiler.plan(initial.pixelFormat,initial.width,initial.height,{inputTrim:inputSeekSet||inputDuration!==null,outputPixelFormat:pixel!,...(requestedSize?{outputSize:requestedSize}:{}),arithmetic:conversionArithmetic})):null;
  const outputWidth=filterPlan?.width??info.width,outputHeight=filterPlan?.height??info.height,aspect=initial&&pngEncoding?pngSampleAspect(encoderOptions,outputWidth,outputHeight):{num:0n,den:1n};
  let activeFormat=initial?.pixelFormat,activeWidth=initial?.width,activeHeight=initial?.height;
  if(filterPlan)disposeFilters=()=>filterPlan?.dispose();
  await assertOutputPolicy(context,output.url,overwrite,noOverwrite);const group=await openOutputGroup(context.filesystem,[output.url],overwrite,context.signal),writer=group.writers[0]!;
  const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=context.budget.maxBufferBytes){context.signal.throwIfAborted();await writer.write(data.subarray(at,at+context.budget.maxBufferBytes));context.signal.throwIfAborted();}};
  let sync:ReturnType<typeof createVideoEncoderSync<Uint8Array>>|undefined;
  try{
   if(clock)sync=createVideoEncoderSync<Uint8Array>({mode:clock.mode,timeBase:clock.timeBase,startTimeUs:outputTime.seek});
   const encoder=new TextEncoder();if(format==='framecrc'){if(!bitexact)await write(encoder.encode('#software: '+ffmpegReferenceMuxerSoftware+'\n'));await write(encoder.encode(`#tb 0: ${outputBase.num}/${outputBase.den}\n#media_type 0: video\n#codec_id 0: ${codec==='copy'||pngEncoding?'png':'rawvideo'}\n#dimensions 0: ${filterPlan?.width??info.width}x${filterPlan?.height??info.height}\n#sar 0: ${aspect.num}/${aspect.den}\n`));}
   let next:IteratorResult<MediaPacket>=first,count=0n,inputIndex=0n,firstSelected:bigint|null=null,firstInputTick:bigint|null=null,encoderEnded=false;
   // Pinned ffmpeg_demux.c streamcopy duration uses signed64 start-time/sentinel addition.
   const microBase={num:1n,den:1000000n},inputOffset=timestamps.copyTs?0n:rescale(inputTime.seek,microBase,{num:rate.den,den:rate.num}),inputStartTick=timestamps.copyTs&&inputSeekSet?rescale(inputTime.seek,microBase,decodedBase):0n,inputEnd=inputDuration===null?null:BigInt.asIntN(64,inputDuration+(timestamps.copyTs?inputTime.seek+(timestamps.startAtZero?0n:-(1n<<63n)):0n)),startTick=rescale(outputTime.seek,microBase,decodedBase),durationTick=outputDuration===null?0n:rescale(outputDuration,microBase,decodedBase),inputDurationTick=inputDuration===null?0n:rescale(inputDuration,microBase,decodedBase),deadline=outputDuration===null?null:(outputDuration*outputBase.den+outputBase.num*1000000n-1n)/(outputBase.num*1000000n),copyOffset=rescale(outputTime.seek,microBase,{num:rate.den,den:rate.num}),copyEnd=outputDuration===null?null:outputTime.seek+outputDuration;
   const emit=async(runs:ReturnType<NonNullable<typeof sync>['push']>)=>{for(const run of runs)for(let i=0n;i<run.count;i++){if(encoderEnded||maxFrames!==null&&count>=maxFrames)return;if(deadline!==null&&run.firstPts+i>=deadline){encoderEnded=true;return;}context.signal.throwIfAborted();const data=run.payload;if(format==='framecrc'){const stamp=String(run.firstPts+i).padStart(10),duration=videoPacketDuration(run.duration,clock!.frameRate,clock!.timeBase),sum=frameCrcChecksum(data,context.signal).toString(16).padStart(8,'0');await write(encoder.encode(`0, ${stamp}, ${stamp}, ${String(duration).padStart(8)}, ${String(data.length).padStart(8)}, 0x${sum}\n`));}else await write(data);count++;}};
   while(!next.done&&(maxFrames===null||count<maxFrames)){
    context.signal.throwIfAborted();let data:Uint8Array;
    const sourceTick=rawRange?rawRange.ptsForFrame(inputIndex):forcedRate?inputIndex:(next.value.pts??inputIndex)-inputOffset;
    let decoded:VideoFrameData|undefined;if(codec!=='copy'){decoded=inputIndex===0n?initial!:rawInput?decodeRawVideo(next.value,{width,height,pixelFormat:sourcePixel},options):await decodePng(next.value,options);const frame=decoded;if(frame.width!==activeWidth||frame.height!==activeHeight||frame.pixelFormat!==activeFormat){const nextPlan=checkPlan(compiler.plan(frame.pixelFormat,frame.width,frame.height,{inputTrim:inputSeekSet||inputDuration!==null,outputPixelFormat:pixel!,outputSize:{width:outputWidth,height:outputHeight},arithmetic:conversionArithmetic}));filterPlan?.dispose();filterPlan=nextPlan;activeFormat=frame.pixelFormat;activeWidth=frame.width;activeHeight=frame.height;if(inputDurationTick>0n)firstInputTick=null;}}
    let selected=true;
    if(codec==='copy'){const stampUs=rescale((next.value.dts??inputIndex)-inputOffset,next.value.timeBase,microBase);if(inputEnd!==null&&stampUs>=inputEnd||copyEnd!==null&&stampUs>=copyEnd)break;selected=!outputSeekSet||stampUs>=outputTime.seek;}else{if(sourceTick>=inputStartTick)firstInputTick??=sourceTick;if(inputDurationTick>0n&&firstInputTick!==null&&sourceTick-firstInputTick>=inputDurationTick)break;selected=sourceTick>=inputStartTick&&sourceTick>=startTick;if(selected)firstSelected??=sourceTick;if(firstSelected!==null&&durationTick>0n&&sourceTick-firstSelected>=durationTick)break;}
    if(codec==='copy')data=next.value.data;else{const frame=decoded!;const converted=filterPlan?filterPlan.apply(frame,{maxFrameBytes,maxStateBytes:maxFrameBytes,arithmetic:conversionArithmetic,signal:context.signal}):pixel===frame.pixelFormat?frame:convertVideoFrame(frame,pixel!,{maxFrameBytes,maxStateBytes:maxFrameBytes,arithmetic:conversionArithmetic,signal:context.signal});data=selected?pngEncoding?(await encodePng(converted,{...encoderOptions,module:configuration!.module,reserveExternalMemory:resources!.reserveExternalMemory.bind(resources),maxFrameBytes,maxPacketBytes,signal:context.signal,sampleAspectRatio:aspect})).data:encodeRawVideo(converted,outputRate,options).data:new Uint8Array(0);}
    if(selected){if(sync){await emit(sync.push({payload:data,pts:{value:sourceTick,timeBase:decodedBase},duration:1n}));}else if(format==='framecrc'){const stamp=String(codec==='copy'?rescale((next.value.pts??inputIndex)-inputOffset-copyOffset,next.value.timeBase,outputBase):count).padStart(10),scaledDuration=codec==='copy'?rescale(next.value.duration??1n,next.value.timeBase,outputBase):1n,duration=scaledDuration>0n?scaledDuration:1n,sum=frameCrcChecksum(data,context.signal).toString(16).padStart(8,'0');await write(encoder.encode(`0, ${stamp}, ${stamp}, ${String(duration).padStart(8)}, ${String(data.length).padStart(8)}, 0x${sum}\n`));}else await write(data);
    if(!sync)count++;}inputIndex++;if(encoderEnded||maxFrames!==null&&count>=maxFrames)break;next=await iterator.next();
   }
   if(sync)await emit(sync.finish());
   await fenceImageSource(handle,context.signal);await writer.commit();await group.commit();return [output.url];
  }catch(error){if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('PNG output cleanup failed',group.effects(),error,[cleanup]);}throw error;}finally{sync?.dispose();}
 }finally{disposeFilters?.();await iterator.return?.();}
 }finally{releasePipeline?.();}
}};}
