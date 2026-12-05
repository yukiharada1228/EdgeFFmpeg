import {videoFilterThreads} from './video-filter-thread-options.js';
import {rescale} from '@edge-ffmpeg/avutil';
import {parseVideoOutputOptions} from './video-output/output-options.js';
import {rawVideoOutputClock} from './video-output/output-clock.js';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {timeOptions,setVideoTimeOption,resolveDuration} from './time-range.js';
import {decodedRawVideoTimeRange} from './video-output/input-rate-range.js';
import {videoTimestampFlag,videoTimestampOptions} from './video-output/timestamp-options.js';
import {parseArgv} from '@edge-ffmpeg/cli';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {ReadHandle} from '@edge-ffmpeg/core';
import {parseVideoFrameRate,parseVideoSize,pixelLayout} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {compileVideoFilterChain} from '@edge-ffmpeg/avfilter';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {resolveVideoCommandOptions,inputVideoRates} from './video-output/option-order.js';
import {videoOptionMatches} from './video-output/stream-option.js';
import {rejectNativeNumericOptions} from './native-numeric.js';
import {rawVideoDecodedRate} from './raw-video-rate.js';
import {inspectVideoCheckpointPipeline,validateVideoCheckpointPipelineConfig} from './video-checkpoint-pipeline.js';
import type {VideoCheckpointPipelineConfig,VideoCheckpointPipelineLimits,VideoCheckpointPipelinePlan} from './video-checkpoint-pipeline.js';
export interface VideoCheckpointCommandOptions {readonly unitFrames:number;readonly limits:VideoCheckpointPipelineLimits;readonly arithmetic?:PixelArithmetic;readonly numericProfile?:ExpressionNumericProfile;readonly unitPackets?:number;readonly maxCopiesPerFrame?:bigint}
export interface VideoCheckpointCommandPlan {readonly input:string;readonly output:string;readonly overwrite:boolean;readonly config:VideoCheckpointPipelineConfig;readonly pipeline:VideoCheckpointPipelinePlan}
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
function path(value:string):string{if(typeof value!=='string'||!value.startsWith('/')||/[\\\0]/.test(value))throw new ExecutionError('invalid-arguments','Expected an absolute virtual path');const parts=value.split('/').filter(Boolean);if(!parts.length||parts.some(p=>p==='.'||p==='..'))throw new ExecutionError('invalid-arguments','Invalid virtual path');return '/'+parts.join('/');}
/** Plan the supported finite single-input rawvideo CLI command without opening or reading its input.
 * The caller supplies the already pinned input's size/reader, then binds config, input and output
 * to the runner/Workflow. Time selection preserves input trim and the filter preroll before output trim; streamcopy and temporal operators need further integration. */
export function planVideoCheckpointCommand(argv:readonly string[],input:ReadHandle,options:VideoCheckpointCommandOptions):VideoCheckpointCommandPlan{return planParsedVideoCheckpointCommand(parseArgv(argv),input,options);}
export function planParsedVideoCheckpointCommand(original:ParsedCommand,input:ReadHandle,options:VideoCheckpointCommandOptions):VideoCheckpointCommandPlan{
 let arithmetic=options.arithmetic??'aarch64';const numericProfile=options.numericProfile??(arithmetic==='x86_64'?'linux-x64':'darwin-arm64');rejectNativeNumericOptions(original,numericProfile);const command=resolveVideoCommandOptions(original);
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('Checkpoint video currently requires one rawvideo input and one output');
 const source=command.inputs[0]!,destination=command.outputs[0]!,inputPath=path(source.url),outputPath=path(destination.url);if(inputPath===outputPath)throw new ExecutionError('invalid-arguments','Input and output paths must differ');let overwrite=false,noOverwrite=false;
 for(const option of command.global){if(['-filter_threads','-filter_complex_threads'].includes(option.name))continue;else if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-cpuflags'&&option.value==='0')arithmetic='scalar';else if(option.name!=='-hide_banner'&&!videoTimestampFlag(option.name))unsupported('Unsupported checkpoint video global option: '+option.name);}
 if(overwrite&&noOverwrite)throw new ExecutionError('invalid-arguments','Cannot combine overwrite and no-overwrite');
 const inputTime=timeOptions(),outputTime=timeOptions();let maxFrames:bigint|null=null;
 let declared:string|null=null,width=0,height=0,pixelFormat='yuv420p',rate=parseVideoFrameRate('25'),decoder:string|null=null;
 for(const option of source.options){if(setVideoTimeOption(inputTime,option.name,option.value))continue;const base=option.name.split(':')[0]!;if(option.name==='-f')declared=option.value;else if(option.name==='-video_size')({width,height}=parseVideoSize(option.value??''));else if(option.name==='-pixel_format')pixelFormat=option.value??'';else if(option.name==='-framerate')rate=parseVideoFrameRate(option.value??'',numericProfile);else if(['-c','-codec','-vcodec'].includes(base)){if(option.name==='-vcodec'||videoOptionMatches(option.name))decoder=option.value;}else if(option.name!=='-bitexact'&&!(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported('Unsupported checkpoint video input option: '+option.name);}
 if(declared!=='rawvideo'||decoder!==null&&decoder!=='rawvideo')unsupported('Checkpoint video requires a declared rawvideo decoder');
 const layout=pixelLayout(pixelFormat,width,height),rates=inputVideoRates(source,rate,numericProfile);rate=rates.frameRate;
 let codec:string|null=null,format:string|null=null,target:string|null=null,filter='null',outputSize:{width:number;height:number}|undefined,bitexact=false,maps=0;
 for(const option of destination.options){if(['-r','-fpsmax','-fps_mode','-enc_time_base'].includes(option.name))continue;if(setVideoTimeOption(outputTime,option.name,option.value))continue;if(option.name==='-frames:v')maxFrames=parseFrameLimit(option.value??'');else if(option.name==='-c:v')codec=option.value;else if(option.name==='-f')format=option.value;else if(option.name==='-pix_fmt')target=option.value;else if(option.name==='-vf')filter=option.value??'';else if(option.name==='-s')outputSize=parseVideoSize(option.value??'');else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;else if(option.name==='-map'){if(++maps>1||!['0','0:0','0:v','0:v:0','0:v:0?'].includes(option.value??''))unsupported('Checkpoint video requires one input video stream map');}else if(!['-an','-sn','-dn'].includes(option.name))unsupported('Unsupported checkpoint video output option: '+option.name);}
 codec??=format==='image2pipe'?'mjpeg':'rawvideo';if(!['rawvideo','pbm'].includes(codec)||!['rawvideo','image2pipe','framecrc'].includes(format??''))unsupported('Checkpoint video requires explicit rawvideo/image2pipe/framecrc and rawvideo/PBM encoding');
 const decodedRate=!rates.forced?rawVideoDecodedRate(rate,input.size/BigInt(layout.bytes),layout.bytes):rate,clockChanged=decodedRate.num!==rate.num||decodedRate.den!==rate.den,synchronized=clockChanged||destination.options.some(option=>['-r','-fpsmax','-fps_mode','-enc_time_base'].includes(option.name));
 resolveDuration(inputTime);resolveDuration(outputTime);
 const inputTrim=source.options.some(option=>['-ss','-t','-to'].includes(option.name)),timed=inputTrim||destination.options.some(option=>['-ss','-t','-to','-frames:v'].includes(option.name))||command.global.some(option=>videoTimestampFlag(option.name));
 let timeline:VideoCheckpointPipelineConfig['timeline'],synchronization:VideoCheckpointPipelineConfig['synchronization'];
 if(timed&&!synchronized){const total=input.size/BigInt(layout.bytes),copyTs=videoTimestampOptions(command.global).copyTs,settings={copyTs,frameBytes:layout.bytes,inputSeekSet:source.options.some(option=>option.name==='-ss'),copy:false,outputSeekSet:destination.options.some(option=>option.name==='-ss'),maxFrames},range=decodedRawVideoTimeRange(total,rates.demuxFrameRate,rate,rates.forced,inputTime,outputTime,settings),accepted=decodedRawVideoTimeRange(total,rates.demuxFrameRate,rate,rates.forced,inputTime,{seek:0n,duration:null,stop:null},{...settings,outputSeekSet:false,maxFrames:null});timeline={start:String(accepted.start),frames:String(range.start+range.frames-accepted.start),skip:String(range.start-accepted.start),pts:range.frames?String(range.ptsForFrame(0n)):'0',inputTrim};}
 if(synchronized){
  const copyTs=videoTimestampOptions(command.global).copyTs,total=input.size/BigInt(layout.bytes),accepted=decodedRawVideoTimeRange(total,rates.demuxFrameRate,rate,rates.forced,inputTime,{seek:0n,duration:null,stop:null},{copyTs,frameBytes:layout.bytes,inputSeekSet:source.options.some(option=>option.name==='-ss'),copy:false,outputSeekSet:false,maxFrames:null}),sourceBase={num:rate.den,den:rate.num},origin=accepted.frames?accepted.ptsForFrame(0n):0n,trimStart=rescale(outputTime.seek,{num:1n,den:1000000n},sourceBase),skip=trimStart>origin?(trimStart-origin<accepted.frames?trimStart-origin:accepted.frames):0n,durationUs=resolveDuration(outputTime),trimDuration=durationUs===null?0n:rescale(durationUs,{num:1n,den:1000000n},sourceBase),available=accepted.frames-skip,selected=trimDuration>0n&&trimDuration<available?trimDuration:available;
  timeline={start:String(accepted.start),frames:String(skip+selected),skip:String(skip),pts:String(origin+skip),inputTrim};
  const timing=parseVideoOutputOptions(destination.options,format==='framecrc'?'framecrc':'rawvideo',{copyTs,directVideoSource:inputTime.seek===0n,numericProfile}),clock=rawVideoOutputClock({mode:timing.mode,sinkFrameRate:decodedRate,filterTimeBase:sourceBase,demuxTimeBase:{num:rates.demuxFrameRate.den,den:rates.demuxFrameRate.num},...(timing.outputFrameRate?{outputFrameRate:timing.outputFrameRate}:{}),...(timing.outputMaxFrameRate?{outputMaxFrameRate:timing.outputMaxFrameRate}:{}),...(timing.encoderTimeBase?{encoderTimeBase:timing.encoderTimeBase}:{})});
  const outputBase=accepted.frames===0n&&accepted.initializationStart===undefined?sourceBase:clock.timeBase;
  synchronization={mode:clock.mode,timeBase:{num:String(outputBase.num),den:String(outputBase.den)},frameRate:{num:String(clock.frameRate.num),den:String(clock.frameRate.den)},startUs:String(outputTime.seek),durationUs:durationUs===null?null:String(durationUs),maxFrames:maxFrames===null?null:String(maxFrames),maxCopies:String(options.maxCopiesPerFrame??3240000n),unitPackets:options.unitPackets??options.unitFrames};
 }
 const filterThreads=videoFilterThreads(command.global,numericProfile);
 const candidate=validateVideoCheckpointPipelineConfig({...(filterThreads!==16?{filterThreads}:{}),width,height,inputPixelFormat:layout.pixelFormat,outputPixelFormat:target??(codec==='pbm'?'monow':layout.pixelFormat),frameRate:`${rate.num}/${rate.den}`,filter,codec:codec as 'rawvideo'|'pbm',format:format as 'rawvideo'|'image2pipe'|'framecrc',bitexact,unitFrames:options.unitFrames,arithmetic,...(synchronization?{synchronization}:{}),...(timeline?{timeline}:{}),...(outputSize?{outputSize}:{}),limits:options.limits});
 const negotiation=compileVideoFilterChain(filter).plan(layout.pixelFormat,width,height,{inputTrim,...(target!==null?{outputPixelFormat:target}:codec==='pbm'?{outputPixelFormat:'monow'}:{}),...(outputSize?{outputSize}:{}),arithmetic,filterThreads});
 let outputPixelFormat:string;try{if(!negotiation.checkpointable)unsupported('Checkpoint state is unavailable for this filter');outputPixelFormat=negotiation.pixelFormat;}finally{negotiation.dispose();}
 const config=Object.freeze({...candidate,outputPixelFormat});
 return Object.freeze({input:inputPath,output:outputPath,overwrite,config,pipeline:inspectVideoCheckpointPipeline(config,input)});
}
