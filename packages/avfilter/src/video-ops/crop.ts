// SPDX-License-Identifier: LGPL-2.1-or-later
// Option semantics adapted from pinned FFmpeg vf_crop.c (crop_options, query_formats, config_input, filter_frame).
// See ../../NOTICE, ../../NOTICE-VIDEO-OPS and ../../NOTICE-CROP.
import {compileExpression,pixelLayout,videoStoragePixelFormat} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {CropConfigurationError,createCrop,cropVariables} from '../activation/crop.js';
import {cropExecutableFormats,cropPaddingRefusal,cropRectangleFits,cropUndefinedName,cropVideoFrame} from '../video-crop.js';
import {filterBoolean} from './options.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {cropFormats} from './formats.js';
/**
 * cropRefusal, set by the scoped parser only, is the explicit refusal of a form Native accepts but the stateless linear, graph
 * and stream paths cannot reproduce; it is raised by geometry after Native's own configuration errors. cropInputAspect and
 * cropNumericProfile are the timed planner's configured link (timedGeometry's replacement step) for the timed instance.
 */
export type CropStep={readonly name:'crop';readonly cropWidth:string;readonly cropHeight:string;readonly cropX:string;readonly cropY:string;readonly cropExact:boolean;readonly cropKeepAspect:boolean;
 readonly cropRefusal?:string;readonly cropInputAspect?:Rational;readonly cropNumericProfile?:ExpressionNumericProfile};
// Native statuses: EINVAL 234, AVERROR_OPTION_NOT_FOUND 8, the timeline refusal of a filter without timeline support 176.
const native=(message:string,exitCode=234)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
const applying=(name:string,reason:string)=>`Error applying option '${name}' to filter 'crop': ${reason}`;
const generic=['threads','thread_type','extra_hw_frames'];
/** The expression profile of the scoped paths, which take none from their callers: the pinned reference platform. */
const scopedProfile:ExpressionNumericProfile='darwin-arm64';
interface CropFailures {unknown(name:string):Error;boolean(name:string,cause:unknown):Error;missing?(rest:string):Error;enable?():Error;generic?(name:string):Error}
const timedFailures:CropFailures={unknown:()=>new Error('Unsupported crop option'),boolean:(_name,cause)=>cause instanceof Error?cause:new Error('Invalid boolean')};
/** crop_options: out_w|w, out_h|h, x, y, keep_aspect, exact, with the shorthand order out_w:out_h:x:y:keep_aspect:exact and later values winning. */
function cropOptions(options:string|null,failures:CropFailures){
 let width='iw',height='ih',x='(iw-ow)/2',y='(ih-oh)/2',exact=false,keepAspect=false,deferred:Error|null=null;
 const bool=(name:string,value:string)=>{try{return filterBoolean(value);}catch(error){throw failures.boolean(name,error);}};
 for(const option of filterOptions(options,['out_w','out_h','x','y','keep_aspect','exact'],failures.missing)){
  if(option.key==='out_w'||option.key==='w')width=option.value;else if(option.key==='out_h'||option.key==='h')height=option.value;else if(option.key==='x')x=option.value;else if(option.key==='y')y=option.value;
  else if(option.key==='exact')exact=bool(option.key,option.value);else if(option.key==='keep_aspect')keepAspect=bool(option.key,option.value);
  else if(option.key==='enable'&&failures.enable)deferred??=failures.enable();
  else if(generic.includes(option.key)&&failures.generic)deferred??=failures.generic(option.key);
  else throw failures.unknown(option.key);
 }
 if(deferred)throw deferred;
 return {name:'crop' as const,cropWidth:width,cropHeight:height,cropX:x,cropY:y,cropExact:exact,cropKeepAspect:keepAspect};
}
const compiles=(text:string,constants:readonly string[])=>{try{compileExpression(text,{numericProfile:scopedProfile,constants});return true;}catch{return false;}};
const references=(text:string,name:string)=>!compiles(text,cropVariables.filter(variable=>variable!==name));
/** eval.c functions whose result depends on the AVExpr's registers or the clock, which persist across Native's per-frame evaluations. */
const statefulCall=/(^|[^A-Za-z0-9_])(st|ld|random|randomi|gauss|time)\s*\(/;
/** time() is the only stateful call whose value differs between Native's single config_input evaluation and a per-frame one. */
const clockCall=/(^|[^A-Za-z0-9_])time\s*\(/;
/**
 * The scoped parser: Native's option errors (status and message) first, then the timeline error, then expressions this evaluator
 * cannot compile are refused (names Native does not define stay for config_input's EINVAL in geometry). x and y must be
 * frame-invariant here: n, t, the eval registers and x/y feedback across frames (x from x, y from y, or x and y from each other)
 * need per-node state, which only the actor and timed paths keep.
 */
export function parseCropOptions(options:string|null):CropStep{
 const step=cropOptions(options,{unknown:name=>native(applying(name,'Option not found'),8),boolean:name=>native(applying(name,'Invalid argument')),missing:rest=>native(`No option name near '${rest}'`),
  enable:()=>native("Timeline ('enable' option) not supported with filter 'crop'",176),generic:name=>refusal(`crop generic option ${name} is not implemented`)});
 for(const text of [step.cropWidth,step.cropHeight,step.cropX,step.cropY]){
  if(text.length>4096||text.includes('\0'))throw refusal('crop expression is too long');
  if(compiles(text,cropVariables))continue;
  const undefinedNames=cropUndefinedName(text,cropVariables);
  // A name Native does not define fails av_expr_parse whatever follows it: config_input's EINVAL, raised by geometry.
  // Only a fully-known expression that still fails to compile is an evaluator gap this path refuses.
  if(!undefinedNames)throw refusal(`crop expression '${text}' is not implemented`);
 }
 let refused:string|undefined;
 const x=step.cropX,y=step.cropY,wh=[step.cropWidth,step.cropHeight];
 if(wh.every(text=>compiles(text,cropVariables))&&compiles(x,cropVariables)&&compiles(y,cropVariables)){
  if(wh.some(text=>clockCall.test(text)))refused='crop out_w/out_h expressions with time() are implemented on the actor and timed paths only';
  else if([x,y].some(text=>references(text,'n')||references(text,'t')))refused='crop x/y expressions of n or t need per-frame state, which is implemented on the actor and timed paths only';
  else if([x,y].some(text=>statefulCall.test(text)))refused='crop x/y expressions with st, ld, random, randomi, gauss or time are implemented on the actor and timed paths only';
  else if(references(x,'x')||references(y,'y')||references(x,'y')&&references(y,'x'))refused='crop x/y expressions that feed back across frames are implemented on the actor and timed paths only';
 }
 return Object.freeze({...step,...(refused?{cropRefusal:refused}:{})});
}
const square=(aspect:Rational|undefined)=>!aspect||aspect.num===0n||aspect.num===aspect.den;
const sameAspect=(a:Rational|undefined,b:Rational|undefined)=>(a?.num??0n)*(b?.den??1n)===(b?.num??0n)*(a?.den??1n);
/**
 * config_input on a negotiated input: Native's EINVAL (status and message) first, then the scoped refusals: the step's own,
 * an expression of sar or dar on a non-square sample aspect ratio and a keep_aspect that changes it, since the scoped paths
 * carry no output aspect. Returns the configured crop state.
 */
function configure(step:CropStep,input:{readonly format:string;readonly width:number;readonly height:number;readonly sampleAspectRatio?:Rational|undefined},maxFrameBytes:number,signal?:AbortSignal){
 let state:ReturnType<typeof createCrop>;
 try{state=createCrop({width:input.width,height:input.height,format:videoStoragePixelFormat(input.format),outWidth:step.cropWidth,outHeight:step.cropHeight,x:step.cropX,y:step.cropY,exact:step.cropExact,keepAspect:step.cropKeepAspect,
  ...(input.sampleAspectRatio?{sampleAspectRatio:input.sampleAspectRatio}:{}),numericProfile:scopedProfile,timeBase:{num:1n,den:25n},maxFrameBytes,...(signal?{signal}:{})});}
 catch(error){if(error instanceof CropConfigurationError)throw native(error.nativeMessage);throw error;}
 try{
  if(step.cropRefusal)throw refusal(step.cropRefusal);
  if(!square(input.sampleAspectRatio)&&[step.cropWidth,step.cropHeight,step.cropX,step.cropY].some(text=>references(text,'sar')||references(text,'dar')))throw refusal('crop expressions of sar or dar on a non-square sample aspect ratio are implemented on the actor and timed paths only');
  if(step.cropKeepAspect&&!sameAspect(state.geometry.sampleAspectRatio,input.sampleAspectRatio))throw refusal('crop keep_aspect that changes the sample aspect ratio is implemented on the actor and timed paths only');
 }catch(error){state.dispose();throw error;}
 return state;
}
/** A stateless scoped frame: configure on the frame, place the rectangle at n 0, then copy it into owned tight planes. */
function scopedFrame(frame:VideoFrameData,step:CropStep,options:VideoFrameOptions):VideoFrameData{
 options.signal?.throwIfAborted();
 const aspect=frame.metadata?.sampleAspectRatio as Rational|undefined,state=configure(step,{format:frame.pixelFormat,width:frame.width,height:frame.height,...(aspect?{sampleAspectRatio:aspect}:{})},options.maxFrameBytes,options.signal);
 try{return cropVideoFrame(frame,state.place(frame.pts),options);}finally{state.dispose();}
}
/** Paths: the scoped paths run frame() (stateless); actor runs actorFrame with the command-capable crop state; timed runs one instance per stream. */
export const cropOperator=defineVideoOperator<CropStep,CropStep>({name:'crop',role:'frame',paths:['linear','graph','stream','actor','timed'],examples:['crop=4:2','crop=w=iw/2:x=1'],geometryCommands:true,
 parse:token=>singlePad(parseCropOptions(token.options)),
 parseTimed(token){const step=cropOptions(token.options,timedFailures);for(const expression of [step.cropWidth,step.cropHeight,step.cropX,step.cropY])compileExpression(expression,{numericProfile:'linux-x64',constants:cropVariables});return {inputs:1,outputs:1,configuration:Object.freeze(step)};},
 formats:()=>cropFormats,
 validate:pixelFormat=>{if(!cropExecutableFormats.includes(pixelFormat))throw refusal(`crop pixel format ${pixelFormat} is not implemented`);},
 geometry(step,[input]){
  const format=videoStoragePixelFormat(input!.format);if(!cropExecutableFormats.includes(format))throw refusal(`crop pixel format ${input!.format} is not implemented`);
  const state=configure(step,input!,2147483647);
  try{const rect=state.place(null);if(!cropRectangleFits(pixelLayout(format,input!.width,input!.height),pixelLayout(format,rect.width,rect.height),rect.x,rect.y))throw refusal(cropPaddingRefusal);return {width:rect.width,height:rect.height};}finally{state.dispose();}
 },
 timedGeometry(step,{input,numericProfile}){const aspect=input.sampleAspectRatio,state=createCrop({width:input.width,height:input.height,format:input.format,outWidth:step.cropWidth,outHeight:step.cropHeight,x:step.cropX,y:step.cropY,exact:step.cropExact,keepAspect:step.cropKeepAspect,...(aspect?{sampleAspectRatio:aspect}:{}),numericProfile,timeBase:{num:1n,den:25n},maxFrameBytes:2147483647});try{const geometry=state.geometry;return {width:geometry.width,height:geometry.height,sampleAspectRatio:geometry.sampleAspectRatio,step:Object.freeze({...step,...(aspect?{cropInputAspect:aspect}:{}),cropNumericProfile:numericProfile})};}finally{state.dispose();}},
 frame:scopedFrame,
 /** The timed executor: one crop state per opened stream, configured on its first frame with the link time base, so n counts the
  * frames of this stream and t is pts * av_q2d(time base), as filter_frame computes them. */
 instance(step,timeBase){
  let state:ReturnType<typeof createCrop>|null=null;
  return {stateBytes:17*8,frame(frame,options){
   options.signal?.throwIfAborted();
   state??=createCrop({width:frame.width,height:frame.height,format:videoStoragePixelFormat(frame.pixelFormat),outWidth:step.cropWidth,outHeight:step.cropHeight,x:step.cropX,y:step.cropY,exact:step.cropExact,keepAspect:step.cropKeepAspect,
    ...(step.cropInputAspect?{sampleAspectRatio:step.cropInputAspect}:{}),numericProfile:step.cropNumericProfile??'darwin-arm64',timeBase,maxFrameBytes:options.maxFrameBytes});
   state.synchronizeInput(frame.width,frame.height);
   return cropVideoFrame(frame,state.place(frame.pts),options);
  }};
 },
 actorFrame(_frame,_step,context){const crop=context.crop(),geometry=context.inputGeometry();crop.synchronizeInput(geometry.width,geometry.height);return crop.process(context.event).frame;},
 stageFields:step=>({cropKeepAspect:step.cropKeepAspect}),
 stateful:()=>true});
