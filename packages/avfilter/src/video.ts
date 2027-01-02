import {filterThreadProfile} from './video-filter-threads.js';
import {VideoFilterInitError,VideoFilterParseError} from './video-ops/descriptor.js';
import {createVideoCheckpointControl} from './video-checkpoint.js';
import type {VideoFilterCheckpointLimits} from './video-checkpoint.js';
export type {VideoFilterCheckpointLimits} from './video-checkpoint.js';
import {parseVideoGraph} from './video-graph.js';
import type {GraphVideoStep} from './video-graph.js';
import type {VideoNegateSettings} from './video-negate.js';
import {negotiateVideoFormats} from './video-format-negotiation.js';
import {requireVideoPath,videoOperator} from './video-ops/registry.js';
import type {VideoOperatorName} from './video-ops/registry.js';
import {pixelLayout,videoStoragePixelFormat} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {canConvertPixelFormat,canResizePixelFormat,pixelResizeStateBytes} from '@edge-ffmpeg/swscale';
import type {PixelResizeOptions,PixelArithmetic} from '@edge-ffmpeg/swscale';
export class VideoFilterError extends Error {constructor(message:string,readonly exitCode=234){super(message);}}
const initFailures=new WeakMap<VideoFilterError,VideoFilterInitError>();
/** A plan-time operator failure (validate, geometry); Native configuration failures keep their status for the command layers. */
const planFailure=(error:unknown,fallback:string)=>{const wrapped=new VideoFilterError(error instanceof Error?error.message:fallback,error instanceof VideoFilterInitError?error.exitCode:234);if(error instanceof VideoFilterInitError)initFailures.set(wrapped,error);return wrapped;};
/** The Native filter init failure behind an error: the error itself, or the one a linear chain's VideoFilterError wraps. */
export function videoFilterInitFailure(error:unknown):VideoFilterInitError|null{return error instanceof VideoFilterInitError?error:error instanceof VideoFilterError?initFailures.get(error)??null:null;}
export type VideoFilterStep=GraphVideoStep;
export interface VideoFilterNegotiation {readonly filterThreads?:number;readonly disableAutoConvert?:boolean;readonly inputTrim?:boolean;readonly outputPixelFormat?:string;readonly outputSize?:{readonly width:number;readonly height:number};readonly arithmetic?:PixelArithmetic}
/** operation names a frame operator stage; resize stages omit it. */
export interface VideoFilterStage {readonly operation?:VideoOperatorName;readonly direction?:0|1|2|3;readonly negate?:VideoNegateSettings;readonly inputPixelFormat:string;readonly inputWidth:number;readonly inputHeight:number;readonly pixelFormat:string;readonly width:number;readonly height:number;readonly stateBytes:number}
export interface VideoFilterPlan {
 readonly pixelFormat:string;readonly arithmetic:PixelArithmetic;readonly filterThreads:number;readonly stages:readonly VideoFilterStage[];
 readonly width:number;readonly height:number;readonly stateBytes:number;readonly intermediateBytes:number;readonly maxFrameBytes:number;
 readonly maxCheckpointBytes:number;readonly checkpointable:boolean;readonly statefulStages:readonly number[];readonly frames:bigint;
 checkpoint(options:VideoFilterCheckpointLimits):Uint8Array;restore(bytes:Uint8Array,options:VideoFilterCheckpointLimits):void;dispose():void;
 apply(frame:VideoFrameData,options:PixelResizeOptions):VideoFrameData;
}
/** Bounded single-path video graph with labels and positive constant dimensions. */
export function compileVideoFilterChain(description:string):{readonly steps:readonly VideoFilterStep[];plan(pixelFormat:string,width:number,height:number,negotiation?:VideoFilterNegotiation):VideoFilterPlan}{
 let steps:readonly VideoFilterStep[],registrationOrder:readonly number[];
 try{({steps,registrationOrder}=parseVideoGraph(description));}catch(error){const wrapped=new VideoFilterError(error instanceof Error?error.message:'Invalid video filter syntax',error instanceof VideoFilterParseError?error.exitCode:234);if(error instanceof VideoFilterInitError)initFailures.set(wrapped,error);throw wrapped;}
 for(const step of steps)requireVideoPath(step.name,'linear',name=>new VideoFilterError(`Video filter ${name} is not implemented for linear chains`));
 return Object.freeze({steps:Object.freeze(steps),plan(pixelFormat:string,width:number,height:number,negotiation:VideoFilterNegotiation={}):VideoFilterPlan{
  const sourceWidth=width,sourceHeight=height,legacyRange=videoStoragePixelFormat(pixelFormat)!==pixelFormat,requestedFormat=pixelFormat,source=pixelLayout(videoStoragePixelFormat(pixelFormat),width,height),arithmetic=negotiation.arithmetic??'aarch64',filterThreads=filterThreadProfile(negotiation.filterThreads);
  if(!['aarch64','scalar','x86_64'].includes(arithmetic))throw new VideoFilterError('Invalid graph arithmetic profile');
  pixelFormat=source.pixelFormat;const stages:VideoFilterStage[]=[],runners:((frame:VideoFrameData,options:PixelResizeOptions)=>VideoFrameData)[]=[];let state=0n,intermediate=0n,maxFrameBytes=source.bytes;
  // A frame operator stage keeps its step; a stage without one is a resize.
  const stage=(nextWidth:number,nextHeight:number,nextFormat:string,step?:VideoFilterStep)=>{
   const op=step&&videoOperator(step.name)!,operation=step?.name;
   const layout=pixelLayout(nextFormat,nextWidth,nextHeight);if(!operation&&width===nextWidth&&height===nextHeight&&pixelFormat===layout.pixelFormat)return;
   if(op&&!op.geometry&&(width!==nextWidth||height!==nextHeight||pixelFormat!==layout.pixelFormat&&!op.outputFormats&&!op.dynamicOutputFormats))throw new VideoFilterError('Flip must preserve geometry and pixel format');
   if(!operation&&!canResizePixelFormat(pixelFormat,layout.pixelFormat)&&!(width===nextWidth&&height===nextHeight&&canConvertPixelFormat(pixelFormat,layout.pixelFormat)))throw new VideoFilterError('Scale pixel format is not implemented');
   if(op?.validate)try{op.validate(op.outputFormats||op.dynamicOutputFormats?pixelFormat:layout.pixelFormat,step!,{numericProfile:arithmetic==='x86_64'?'linux-x64':'darwin-arm64',input:{format:pixelFormat,width,height},filterThreads});}catch(error){throw planFailure(error,`Invalid ${operation} configuration`);}
   const bytes=operation?0:pixelResizeStateBytes(pixelFormat,width,height,nextWidth,nextHeight,layout.pixelFormat,arithmetic);
   const configured:VideoFilterStage=Object.freeze({...(operation?{operation}:{}),...op?.stageFields?.(step!),inputPixelFormat:pixelFormat,inputWidth:width,inputHeight:height,pixelFormat:layout.pixelFormat,width:nextWidth,height:nextHeight,stateBytes:bytes});
   const index=stages.length;stages.push(configured);runners.push(op?(frame,options)=>op.frame!(frame,step!,options):(frame,options)=>control.resize(index,frame,{...options,arithmetic,filterThreads}));state+=BigInt(bytes);intermediate+=BigInt(layout.bytes);maxFrameBytes=Math.max(maxFrameBytes,layout.bytes);width=nextWidth;height=nextHeight;pixelFormat=layout.pixelFormat;
  };
  const negotiatedSteps:import('./video-format-negotiation.js').NegotiationStep[]=[...(negotiation.inputTrim?[{name:'null'} as const]:[]),...steps];const offset=negotiation.inputTrim?1:0;
  if(negotiation.outputSize)negotiatedSteps.push({name:'scale',width:negotiation.outputSize.width,height:negotiation.outputSize.height});
  const target=negotiation.outputPixelFormat===undefined?undefined:pixelLayout(negotiation.outputPixelFormat,1,1).pixelFormat;
  let operations:ReturnType<typeof negotiateVideoFormats>;
  try{operations=negotiateVideoFormats(legacyRange?requestedFormat:source.pixelFormat,negotiatedSteps,target,[...registrationOrder.map(index=>index+offset),...(negotiation.inputTrim?[0]:[]),...(negotiation.outputSize?[steps.length+offset]:[])],negotiation.disableAutoConvert??false);}catch(error){if(error instanceof VideoFilterInitError)throw planFailure(error,'Video format negotiation failed');throw new VideoFilterError(error instanceof Error?error.message:'Video format negotiation failed',error instanceof VideoFilterParseError?error.exitCode:234);}
  // Format conversions downstream of an operator writing the frame colour properties, up to the next such operator.
  for(const [index,stage] of operations.entries()){const writer=videoOperator(stage.step.name)!;if(!writer.colorPropertyConversion)continue;let from=stage.negotiatedFormat??stage.pixelFormat;
   for(const next of operations.slice(index+1)){const op=videoOperator(next.step.name)!;if(op.colorPropertyConversion)break;const to=next.negotiatedFormat??next.pixelFormat;if(op.role==='resize'&&to!==from){const refusal=writer.colorPropertyConversion(stage.step as never,from,to);if(refusal)throw new VideoFilterError(refusal,1);}from=to;}}
  // The negotiated name of the current link when its frames store a legacy yuvj layout: a frame operator with its own output
  // list (colorspace format=) sees its input link's name, the others their (identical) output link's.
  let linkName=legacyRange?requestedFormat:undefined;
  for(const next of operations){
   const op=videoOperator(next.step.name)!,inputName=op.outputFormats||op.dynamicOutputFormats?linkName:next.negotiatedFormat;linkName=next.negotiatedFormat;if(op.bypass?.(next.step,width,height))continue;
   let size={width,height};if(op.geometry)try{size=op.geometry(next.step,[{format:pixelFormat,width,height,...(op.role==='frame'&&inputName!==undefined?{negotiatedFormat:inputName}:{})}]);}catch(error){throw planFailure(error,`Invalid ${next.step.name} geometry`);}
   stage(size.width,size.height,next.pixelFormat,next.operation===undefined?undefined:next.step);
  }
  if(state>BigInt(Number.MAX_SAFE_INTEGER)||intermediate>BigInt(Number.MAX_SAFE_INTEGER))throw new VideoFilterError('Video graph payload exceeds safe size');
  const checkpointable=steps.every(step=>videoOperator(step.name)!.stateful?.(step)!==true),binding=JSON.stringify({implementation:'linear-video-filter-v2',description,sourcePixelFormat:requestedFormat,sourceWidth,sourceHeight,arithmetic,...(filterThreads===16?{}:{filterThreads}),stages,negotiation:{inputTrim:negotiation.inputTrim??false,outputPixelFormat:target??null,outputSize:negotiation.outputSize??null,...(negotiation.disableAutoConvert?{disableAutoConvert:true}:{})}}),control=createVideoCheckpointControl(binding,stages,Number(state),checkpointable,arithmetic);
  const configuredStages=Object.freeze(stages),outputWidth=width,outputHeight=height,outputPixelFormat=pixelFormat;
  return Object.freeze({width,height,pixelFormat,arithmetic,filterThreads,stages:configuredStages,stateBytes:Number(state),intermediateBytes:Number(intermediate),maxFrameBytes,maxCheckpointBytes:control.maxCheckpointBytes,checkpointable:control.checkpointable,statefulStages:control.stateful,get frames(){return control.frames;},checkpoint:control.checkpoint,restore:control.restore,dispose:control.dispose,apply(frame:VideoFrameData,options:PixelResizeOptions){
   options.signal?.throwIfAborted();if(options.ditherState!==undefined)throw new VideoFilterError('Graph owns its stage dither state');if(options.outputPixelFormat&&pixelLayout(options.outputPixelFormat,outputWidth,outputHeight).pixelFormat!==outputPixelFormat)throw new VideoFilterError('Graph output format must match its negotiated format');
   if(options.filterThreads!==undefined&&options.filterThreads!==filterThreads)throw new VideoFilterError('Graph filter thread profile must match its negotiated profile');
   if(options.arithmetic!==undefined&&options.arithmetic!==arithmetic)throw new VideoFilterError('Graph arithmetic profile must match its negotiated profile');
   if(frame.width!==sourceWidth||frame.height!==sourceHeight||pixelLayout(videoStoragePixelFormat(frame.pixelFormat),frame.width,frame.height).pixelFormat!==source.pixelFormat)throw new VideoFilterError('Video frame does not match configured graph input');
   const maxStateBytes=options.maxStateBytes??options.maxFrameBytes;
   if(!Number.isSafeInteger(options.maxFrameBytes)||options.maxFrameBytes<1||!Number.isSafeInteger(maxStateBytes)||maxStateBytes<0||options.maxFrameBytes<maxFrameBytes||maxStateBytes<Number(state))throw new VideoFilterError('Video graph exceeds frame or state budget');
   return control.run(frame,()=>{let current=frame;if(frame.pixelFormat!==source.pixelFormat||legacyRange)current={...frame,pixelFormat:source.pixelFormat,metadata:{...frame.metadata,...((legacyRange||videoStoragePixelFormat(frame.pixelFormat)!==frame.pixelFormat)?{colorRange:2}:{})}};for(const run of runners)current=run(current,{...options,arithmetic,filterThreads});return current;},legacyRange||videoStoragePixelFormat(frame.pixelFormat)!==frame.pixelFormat?2:undefined);
  }});
 }});
}
