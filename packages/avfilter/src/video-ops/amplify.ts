// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_amplify.c. See ../../NOTICE-AMPLIFY.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoRateActivation,VideoRateClock,VideoRateConverter,VideoRateConverterOptions,VideoRateInputPort,VideoRateOutput} from './descriptor.js';
import {applyingError,genericFilterOptions,nativeFlagsOption,nativeFloatOption,nativeIntOption,nativeOptionError,optionRefusal} from './native-options.js';
export type AmplifyStep={readonly name:'amplify';readonly radius:number;readonly factor:number;readonly threshold:number;readonly tolerance:number;readonly low:number;readonly high:number;readonly planes:number};
/** The pinned pixel_fmts in declared order (native-endian names). */
export const amplifyPixelFormats:readonly string[]=Object.freeze(('gray gray9le gray10le gray12le gray14le gray16le grayf32le yuv410p yuv411p yuv420p yuv422p yuv440p yuv444p yuvj420p yuvj422p yuvj440p yuvj444p yuvj411p '
 +'yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv444p10le yuv440p10le yuv444p12le yuv422p12le yuv420p12le yuv440p12le yuv444p14le yuv422p14le yuv420p14le yuv420p16le yuv422p16le yuv444p16le '
 +'gbrp gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le yuva420p yuva422p yuva444p yuva444p9le yuva444p10le yuva444p12le yuva444p16le yuva422p9le yuva422p10le yuva422p12le yuva422p16le yuva420p9le yuva420p10le yuva420p16le '
 +'gbrap gbrap10le gbrap12le gbrap16le gbrpf32le gbrapf32le').split(' '));
const U16=65535;
/** amplify_options in declaration order, which is also the shorthand order; options apply in order, later values win. */
export function parseAmplifyOptions(options:string|null):AmplifyStep{
 let radius=2,factor=2,threshold=10,tolerance=0,low=U16,high=U16,planes=7;
 const float=(name:string,value:string,defaultValue:number)=>nativeFloatOption('amplify',name,value,{min:0,max:U16,defaultValue});
 for(const option of filterOptions(options,['radius','factor','threshold','tolerance','low','high','planes'],rest=>nativeOptionError(`No option name near '${rest}'`,234))){
  switch(option.key){
   case 'radius':radius=nativeIntOption('amplify','radius',option.value,{min:1,max:63,defaultValue:2});break;
   case 'factor':factor=float('factor',option.value,2);break;
   case 'threshold':threshold=float('threshold',option.value,10);break;
   case 'tolerance':tolerance=float('tolerance',option.value,0);break;
   case 'low':low=float('low',option.value,U16);break;
   case 'high':high=float('high',option.value,U16);break;
   case 'planes':planes=nativeFlagsOption('amplify','planes',option.value,planes,{min:0,max:15,defaultValue:7});break;
   case 'enable':throw optionRefusal('Amplify timeline expressions are not implemented');
   default:if(genericFilterOptions.includes(option.key))throw optionRefusal(`amplify generic option ${option.key} is not implemented`);throw applyingError('amplify',option.key,'Option not found');
  }
 }
 return Object.freeze({name:'amplify',radius,factor,threshold,tolerance,low,high,planes});
}
const f=Math.fround;
/** lrintf (frintx, round half to even) then av_clip_uint8. */
const lrint=(value:number)=>{const lower=Math.floor(value),fraction=value-lower;return fraction<0.5?lower:fraction>0.5?lower+1:lower%2===0?lower:lower+1;};
const clip8=(value:number)=>value<0?0:value>255?255:value;
function validate(frame:VideoFrameData,layout:ReturnType<typeof pixelLayout>,maxFrameBytes:number){
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid amplify plane count');
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index]!;
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride<plane.rowBytes||stride>2147483647||BigInt(input.length)<BigInt(stride)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error('Invalid amplify plane stride or storage');
  if(input.length>maxFrameBytes)throw new Error('Amplify input plane storage exceeds allocation limit');
 }
}
/** The eight-bit members of pixel_fmts with frame storage here. */
const executable=new Set(['gray','yuv420p','yuv422p','yuv444p','gbrp','yuva420p']);
/**
 * amplify_frame (AMPLIFY_SLICE with uint8_t, int, CLIP8) on 2*radius+1 frames, the centre one being in[radius]: planes not
 * selected are copied from it; every other sample adds a clamped, scaled difference from the window mean when that
 * difference lies strictly between tolerance and threshold. Arithmetic is float32 without contraction (vf_amplify.o has
 * no fused multiply-add here); the limits are the floats truncated to int.
 */
export function amplifyWindow(frames:readonly VideoFrameData[],step:AmplifyStep,options:{readonly maxFrameBytes:number;readonly signal?:AbortSignal}):VideoFrameData{
 const {maxFrameBytes,signal}=options,nbInputs=step.radius*2+1;signal?.throwIfAborted();
 if(frames.length!==nbInputs)throw new Error('Invalid amplify window');
 const center=frames[step.radius]!,layout=pixelLayout(center.pixelFormat,center.width,center.height);
 if(!executable.has(layout.pixelFormat))throw new Error(`Amplify pixel format ${center.pixelFormat} is not supported`);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Amplify frame exceeds allocation limit');
 for(const frame of frames){if(frame.pixelFormat!==center.pixelFormat||frame.width!==center.width||frame.height!==center.height)throw new Error('Amplify frames change format or size');validate(frame,layout,maxFrameBytes);}
 const out=new Uint8Array(layout.bytes),scale=f(1/nbInputs),limits=[Math.trunc(step.low),Math.trunc(step.high)];
 const {threshold,tolerance,factor}=step;
 for(const [p,plane]of layout.planes.entries()){
  const source=center.planes[p]!,sourceStride=center.linesizes[p]!;
  if(!((1<<p)&step.planes)){for(let y=0;y<plane.height;y++)out.set(source.subarray(y*sourceStride,y*sourceStride+plane.rowBytes),plane.offset+y*plane.rowBytes);continue;}
  for(let y=0;y<plane.height;y++){
   signal?.throwIfAborted();
   for(let x=0;x<plane.rowBytes;x++){
    const src=source[y*sourceStride+x]!;let sum=0;
    for(let i=0;i<nbInputs;i++)sum+=frames[i]!.planes[p]![y*frames[i]!.linesizes[p]!+x]!;
    const avg=f(sum*scale),diff=f(src-avg),absDiff=Math.abs(diff);
    let value=src;
    if(absDiff<threshold&&absDiff>tolerance){
     const magnitude=Math.min(f(absDiff*factor),limits[diff>=0?1:0]!),amp=diff<0||Object.is(diff,-0)?-magnitude:magnitude;
     value=clip8(lrint(f(src+amp)));
    }
    out[plane.offset+y*plane.rowBytes+x]=value;
   }
  }
 }
 return {width:center.width,height:center.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>out.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:null,metadata:{...frames[0]!.metadata}};
}
/** Scalar state: counters, flags and the frame array pointers. */
export const amplifyScalarBytes=64;
/**
 * filter_frame: the first 2*radius+1 frames are only stored; each later frame drops the oldest, joins the window and produces
 * one new frame with the properties (pts, duration) of the oldest remaining frame and the amplified centre. There is no
 * flush: the input status passes unchanged and the held frames are released.
 */
export function createAmplifyConverter<F>(step:AmplifyStep,outputClock:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
 const nbInputs=step.radius*2+1,event=options.event;
 if(!event||options.maxFrameBytes===undefined)throw new Error('amplify converter needs the frame events and a frame bound');
 const frames:{frame:F;pts:bigint;bytes:number}[]=[];
 let retainedBytes=0,busy=false,disposed=false,ended=false;
 const active=()=>{if(disposed)throw new Error('amplify converter disposed');if(busy)throw new Error('amplify converter output still pending');if(ended)throw new Error('amplify converter already ended');};
 const drop=()=>{const slot=frames.shift()!;retainedBytes-=slot.bytes;options.release?.(slot.frame);};
 const filter=(frame:F,pts:bigint|null):VideoRateOutput<F>|null=>{
  let bytes:number;
  try{
   if(pts===null)throw new Error('amplify frames without a timestamp are not implemented');
   bytes=options.bytes?.(frame)??0;
   const freed=frames.length<nbInputs?0:frames[0]!.bytes;
   if(!Number.isSafeInteger(bytes)||bytes<0||options.maxStateBytes!==undefined&&amplifyScalarBytes+retainedBytes-freed+bytes>options.maxStateBytes)throw new Error('amplify converter state budget exceeded');
  }catch(error){options.release?.(frame);throw error;}
  if(frames.length<nbInputs){frames.push({frame,pts,bytes});retainedBytes+=bytes;return null;}
  drop();frames.push({frame,pts,bytes});retainedBytes+=bytes;
  options.signal?.throwIfAborted();
  const first=event(frames[0]!.frame),generated=amplifyWindow(frames.map(slot=>event(slot.frame).frame),step,{maxFrameBytes:options.maxFrameBytes!,...(options.signal?{signal:options.signal}:{})});
  return {generated:{...generated,pts:{value:frames[0]!.pts,timeBase:{...outputClock.timeBase}}},pts:frames[0]!.pts,duration:first.duration};
 };
 return {
  outputClock,
  get stateBytes(){return amplifyScalarBytes+retainedBytes;},
  get retainedFrames(){return frames.length;},
  push(frame:F,pts:bigint|null):Iterable<VideoRateOutput<F>>{
   active();options.signal?.throwIfAborted();busy=true;
   try{const output=filter(frame,pts);return output?[output]:[];}finally{busy=false;}
  },
  /** ff_filter_activate_default: consume queued frames through filter_frame until one produces output; with none queued,
   * forward the input status, else request a frame when the output wants one. */
  activate(port:VideoRateInputPort<F>,wanted:boolean):VideoRateActivation<F>{
   active();options.signal?.throwIfAborted();
   for(;;){const next=port.consume();if(!next)break;busy=true;let output;try{output=filter(next.frame,next.pts);}finally{busy=false;}if(output)return {kind:'frame',output};}
   const status=port.acknowledge();if(status){ended=true;return {kind:'status',status:status.status,pts:status.pts};}
   return wanted?{kind:'request'}:{kind:'not-ready'};
  },
  end(statusPts:bigint|null){active();ended=true;return {frames:[],statusPts};},
  dispose(){if(disposed)return;disposed=true;busy=false;const errors:unknown[]=[];while(frames.length)try{drop();}catch(error){errors.push(error);}if(errors.length)throw new AggregateError(errors,'amplify converter release failed');}
 };
}
/** The output link keeps the input clock (no config_props changes it). */
const amplifyClock=(input:VideoRateClock):VideoRateClock=>Object.freeze({timeBase:Object.freeze({...input.timeBase}),frameRate:Object.freeze({...input.frameRate})});
/**
 * Actor and timed paths of single-input chains only (the rate role: frames are held and the output lags the input by
 * radius+1 frames). enable= (TIMELINE_INTERNAL) and runtime commands are refused.
 */
export const amplifyOperator=defineVideoOperator<never,AmplifyStep>({name:'amplify',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['tpad=stop=4:stop_mode=clone,amplify=radius=1','tpad=stop=6,amplify=factor=8:threshold=200','format=yuv444p,tpad=stop=4,amplify=radius=1:planes=1:low=3:high=5'],
 parseTimed:token=>singlePad(parseAmplifyOptions(token.options)),
 formats:()=>amplifyPixelFormats,
 rateClock:(_step,input)=>amplifyClock(input),
 rateConverter<F>(step:AmplifyStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{return createAmplifyConverter<F>(step,amplifyClock(input),options);},
 stateful:()=>true});
