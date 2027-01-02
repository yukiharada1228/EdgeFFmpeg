// SPDX-License-Identifier: LGPL-2.1-or-later
// Zoom and pan adapted from pinned FFmpeg libavfilter/vf_zoompan.c (var_names, init, config_output, output_single_frame,
// activate), Copyright (c) 2013 Paul B Mahol, with av_clipd of libavutil/common.h. See ../NOTICE-ZOOMPAN.
import {compileExpression,pixelLayout} from '@edge-ffmpeg/avutil';
import type {CompiledExpression,ExpressionNumericProfile,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelResizeStateBytes,resizeVideoFrame} from '@edge-ffmpeg/swscale';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {VideoFilterParseError} from './video-ops/descriptor.js';
import type {VideoRateActivation,VideoRateInputPort} from './video-ops/descriptor.js';
/**
 * zoompan_options as the AVOptions store them: the zoom, x, y and d expression strings, the image size (0x0 after
 * s=none, which leaves the output link at the input size while out_w/out_h stay 0) and the output frame rate.
 * failure is the first av_expr_parse error of zoom, x and y (config_output fails with it); durationFailure, when set,
 * is the av_expr_parse error of d, which Native reports only when a frame arrives.
 */
export interface ZoompanSettings {
 readonly zoom:string;readonly x:string;readonly y:string;readonly duration:string;
 readonly width:number;readonly height:number;readonly frameRate:Rational;readonly failure?:string;readonly durationFailure?:string;
}
/** var_names in order; aliases are separate entries of var_values. */
export const zoompanVariables=Object.freeze(['in_w','iw','in_h','ih','out_w','ow','out_h','oh','in','on','duration','pduration','in_time','it','out_time','time','ot','frame','zoom','pzoom','x','px','y','py','a','sar','dar','hsub','vsub']);
// enum var_name: the names out_time, time and ot sit on VAR_TIME, VAR_OUT_TIME and VAR_OT, which always hold one value.
const IN_W=0,IW=1,IN_H=2,IH=3,OUT_W=4,OW=5,OUT_H=6,OH=7,IN=8,ON=9,DURATION=10,PDURATION=11,IN_TIME=12,IT=13,TIME=14,OUT_TIME=15,OT=16,FRAME=17,ZOOM=18,PZOOM=19,X=20,PX=21,Y=22,PY=23,A=24,SAR=25,DAR=26,HSUB=27,VSUB=28;
/** The zoompan query_formats list in declared order (AV_PIX_FMT_GRAY8 is gray). */
export const zoompanPixelFormats=Object.freeze(['yuv444p','yuv422p','yuv420p','yuv411p','yuv410p','yuv440p','yuva444p','yuva422p','yuva420p','yuvj444p','yuvj440p','yuvj422p','yuvj420p','yuvj411p','gbrp','gbrap','gray']);
/** Formats whose SWS_BICUBIC crop and scale runs here: the eight-bit planar layouts of the shared scaler. */
export const zoompanExecutableFormats=Object.freeze(['yuv444p','yuv422p','yuv420p','yuva420p','gbrp','gray']);
/** log2_chroma_w and log2_chroma_h of the executable formats. */
const chroma:Readonly<Record<string,readonly [number,number]>>={yuv444p:[0,0],yuv422p:[1,0],yuv420p:[1,1],yuva420p:[1,1],gbrp:[0,0],gray:[0,0]};
/** FFMIN(FFMAX(a, amin), amax) of av_clipd_c: a NaN fails the first comparison and becomes amin. */
export const zoompanClip=(value:number,minimum:number,maximum:number)=>{const low=value>minimum?value:minimum;return low>maximum?maximum:low;};
/**
 * The double to int conversion of s->nb_frames = nb_frames: truncation toward zero; out-of-range values saturate with
 * fcvtzs on darwin-arm64 and become INT_MIN with cvttsd2si on linux-x64 (av_expr_parse_and_eval has already failed NaN).
 */
export function zoompanFrameCount(value:number,profile:ExpressionNumericProfile):number{
 if(value>=-2147483648&&value<2147483648)return Math.trunc(value);
 return profile==='darwin-arm64'?(value>0?2147483647:-2147483648):-2147483648;
}
const q2d=(q:Rational)=>Number(q.num)/Number(q.den);
const NOPTS=-(1n<<63n);
/** Compiles a zoompan expression with var_names; parse failures were classified when the options were parsed. */
export function compileZoompanExpression(text:string,numericProfile:ExpressionNumericProfile):CompiledExpression{return compileExpression(text,{numericProfile,constants:zoompanVariables});}
export interface ZoompanClock {readonly timeBase:Rational;readonly frameRate:Rational}
export interface ZoompanConverterOptions<F> {
 /** The pixels of a pushed frame, already in the negotiated input format. */
 frameData(frame:F):VideoFrameData;
 bytes?(frame:F):number;
 release?(frame:F):void;
 readonly signal?:AbortSignal;readonly maxStateBytes?:number;
 /** The negotiated output link: format (the input format), size and the input link's sample aspect ratio. */
 readonly geometry:{readonly format:string;readonly width:number;readonly height:number;readonly sampleAspectRatio?:Rational};
 readonly maxFrameBytes:number;readonly arithmetic?:PixelArithmetic;readonly numericProfile:ExpressionNumericProfile;
}
export type ZoompanOutput={readonly generated:VideoFrameData;readonly pts:bigint;readonly duration:bigint};
export type ZoompanActivation={readonly kind:'frame';readonly output:ZoompanOutput}|Exclude<VideoRateActivation<never>,{readonly kind:'frame'}>;
/** Scalar state: x, y, prev_zoom, prev_nb_frames, frame_count, nb_frames, current_frame and the 29 var_values. */
export const zoompanScalarBytes=64+29*8;
const runtime=(message:string,exitCode=234)=>new VideoFilterParseError(message,exitCode,exitCode===1?'unsupported-filter':'invalid-arguments');
/**
 * One vf_zoompan instance. activate runs Native activate calls for the activation actors; push takes one input frame
 * and yields its nb_frames outputs lazily (at least one) for pull executors, as activate's output_single_frame calls do
 * while the output wants frames. The input frame is held until its last output and then released. end forwards the
 * input status timestamp unchanged: Native passes the inlink value to ff_outlink_set_status without rescaling it to 1/fps.
 */
export function createZoompanConverter<F>(settings:ZoompanSettings,input:ZoompanClock,options:ZoompanConverterOptions<F>){
 const {geometry,numericProfile}=options;
 if(!geometry||!zoompanExecutableFormats.includes(geometry.format))throw new Error('zoompan converter needs an executable negotiated format');
 if(!Number.isSafeInteger(options.maxFrameBytes)||options.maxFrameBytes<1)throw new Error('zoompan converter needs a frame bound');
 for(const q of [input.timeBase,settings.frameRate])if(typeof q.num!=='bigint'||typeof q.den!=='bigint'||q.num<=0n||q.den<=0n)throw new Error('zoompan converter needs a positive time base and frame rate');
 // config_output: outlink->time_base = av_inv_q(framerate); the three expressions are parsed once.
 const outputTimeBase:Rational=Object.freeze({num:settings.frameRate.den,den:settings.frameRate.num});
 const [log2w,log2h]=chroma[geometry.format]!,outWidth=geometry.width,outHeight=geometry.height;
 pixelLayout(geometry.format,outWidth,outHeight);
 const zoomExpression=compileZoompanExpression(settings.zoom,numericProfile),xExpression=compileZoompanExpression(settings.x,numericProfile),yExpression=compileZoompanExpression(settings.y,numericProfile);
 const values=new Float64Array(29);
 let x=0,y=0,prevZoom=1,prevFrames=0,frameCount=0n,nbFrames=0,currentFrame=0,framesIn=0,framesOut=0;
 let held:{frame:F;pts:bigint|null;bytes:number;data:VideoFrameData}|null=null,retainedBytes=0,workspace=0,busy=false,disposed=false,ended=false;
 const active=()=>{if(disposed)throw new Error('zoompan converter disposed');if(busy)throw new Error('zoompan converter output still pending');if(ended)throw new Error('zoompan converter already ended');};
 const releaseHeld=()=>{const slot=held;if(!slot)return;held=null;retainedBytes-=slot.bytes;options.release?.(slot.frame);};
 /** output_single_frame for frame i of the held input. */
 const single=(i:number):ZoompanOutput=>{
  const slot=held!,frame=slot.data,pts=frameCount;options.signal?.throwIfAborted();
  values[PX]=x;values[PY]=y;values[PZOOM]=prevZoom;values[PDURATION]=prevFrames;
  values[IN_TIME]=values[IT]=slot.pts===null?Number.NaN:Number(slot.pts)*q2d(input.timeBase);
  values[OUT_TIME]=Number(pts)*q2d(outputTimeBase);values[TIME]=values[OT]=values[OUT_TIME];
  values[FRAME]=i;values[ON]=framesOut;
  const zoom=zoompanClip(zoomExpression(values),1,10);values[ZOOM]=zoom;
  const w=Math.trunc(frame.width*(1.0/zoom)),h=Math.trunc(frame.height*(1.0/zoom));
  const dx=zoompanClip(xExpression(values),0,Math.max(frame.width-w,0));values[X]=dx;
  const left=Math.trunc(dx)&~((1<<log2w)-1);
  const dy=zoompanClip(yExpression(values),0,Math.max(frame.height-h,0));values[Y]=dy;
  const top=Math.trunc(dy)&~((1<<log2h)-1);
  // sws_init_context refuses an empty source (a zoom that leaves less than one source pixel).
  if(w<1||h<1)throw runtime(`zoompan source region ${w}x${h} (zoom ${zoom} of a ${frame.width}x${frame.height} frame) is not implemented`,1);
  // input[k] = in->data[k] + py[k] * in->linesize[k] + px[k]; chroma offsets are AV_CEIL_RSHIFT of the aligned x and y.
  const layout=pixelLayout(geometry.format,frame.width,frame.height);
  const planes=layout.planes.map((_,k)=>{const chromaPlane=k===1||k===2,px=chromaPlane?-((-left)>>log2w):left,py=chromaPlane?-((-top)>>log2h):top;return frame.planes[k]!.subarray(py*frame.linesizes[k]!+px);});
  const source:VideoFrameData={width:w,height:h,pixelFormat:geometry.format,planes,linesizes:[...frame.linesizes],pts:null,metadata:{...frame.metadata}};
  const bytes=pixelResizeStateBytes(geometry.format,w,h,outWidth,outHeight,geometry.format,options.arithmetic??'aarch64');
  const budget=options.maxStateBytes;
  if(budget!==undefined&&zoompanScalarBytes+retainedBytes+bytes>budget)throw new Error('zoompan converter state budget exceeded');
  workspace=Math.max(workspace,bytes);
  const scaled=resizeVideoFrame(source,outWidth,outHeight,{outputPixelFormat:geometry.format,maxFrameBytes:options.maxFrameBytes,...(budget===undefined?{}:{maxStateBytes:budget-zoompanScalarBytes-retainedBytes}),...(options.arithmetic?{arithmetic:options.arithmetic}:{}),...(options.signal?{signal:options.signal}:{})});
  // ff_get_video_buffer: the output frame carries only the link's sample aspect ratio, colorspace and color_range.
  const metadata:Record<string,unknown>={};
  if(geometry.sampleAspectRatio)metadata.sampleAspectRatio=Object.freeze({...geometry.sampleAspectRatio});
  for(const key of ['colorSpace','colorRange'] as const)if(Object.hasOwn(frame.metadata,key))metadata[key]=frame.metadata[key];
  frameCount++;framesOut++;currentFrame++;
  if(currentFrame>=nbFrames){x=dx;y=dy;prevZoom=zoom;prevFrames=nbFrames;nbFrames=0;currentFrame=0;releaseHeld();}
  // The pool frame has duration 0; fftools derives the encoder duration from the output frame rate.
  return {generated:{...scaled,pts:null,metadata},pts,duration:0n};
 };

 /** ff_inlink_consume_frame: takes ownership of the frame, sets the per-input variables and evaluates d. */
 const consume=(frame:F,framePts:bigint|null)=>{
  let bytes=0,data:VideoFrameData;
  try{
   active();options.signal?.throwIfAborted();if(held)throw new Error('zoompan converter input already held');
   if(framePts!==null&&(typeof framePts!=='bigint'||framePts<NOPTS||framePts>=(1n<<63n)))throw new Error('Invalid zoompan converter timestamp');
   data=options.frameData(frame);
   if(data.pixelFormat!==geometry.format)throw new Error('zoompan frame format differs from the negotiated format');
   bytes=options.bytes?.(frame)??0;
   if(!Number.isSafeInteger(bytes)||bytes<0||options.maxStateBytes!==undefined&&zoompanScalarBytes+bytes>options.maxStateBytes)throw new Error('zoompan converter state budget exceeded');
  }catch(error){options.release?.(frame);throw error;}
  held={frame,pts:framePts===NOPTS?null:framePts,bytes,data};retainedBytes+=bytes;framesIn++;
  values[IN_W]=values[IW]=data.width;values[IN_H]=values[IH]=data.height;
  values[OUT_W]=values[OW]=settings.width;values[OUT_H]=values[OH]=settings.height;
  values[IN]=framesIn-1;values[ON]=framesOut;
  values[PX]=x;values[PY]=y;values[X]=0;values[Y]=0;values[PZOOM]=prevZoom;values[ZOOM]=1;values[PDURATION]=prevFrames;
  values[A]=data.width/data.height;
  const sar=geometry.sampleAspectRatio;values[SAR]=sar&&sar.num!==0n?Number(sar.num)/Number(sar.den):1;
  values[DAR]=values[A]*values[SAR];values[HSUB]=1<<log2w;values[VSUB]=1<<log2h;
  // av_expr_parse_and_eval: a parse error or a NaN result fails activate with EINVAL.
  let duration:number;
  try{
   if(settings.durationFailure!==undefined)throw runtime(settings.durationFailure);
   duration=compileZoompanExpression(settings.duration,numericProfile)(values);
   if(Number.isNaN(duration))throw runtime('Error while filtering: Invalid argument');
  }catch(error){releaseHeld();throw error;}
  nbFrames=zoompanFrameCount(duration,numericProfile);values[DURATION]=nbFrames;
 };
 function* run():Generator<ZoompanOutput>{
  busy=true;
  try{do yield single(currentFrame);while(held);}
  finally{busy=false;}
 }
 return {
  outputClock:Object.freeze({timeBase:outputTimeBase,frameRate:Object.freeze({...settings.frameRate})}),
  get stateBytes(){return zoompanScalarBytes+retainedBytes+workspace;},
  get retainedFrames(){return held?1:0;},
  get statistics(){return Object.freeze({framesIn,framesOut});},
  /** One Native activate call for the activation actors (FF_FILTER_FORWARD_STATUS_BACK is the caller's): the next frame
   * of the held input only while the output wants one, else the first frame of the next queued input whether or not it is
   * wanted, else the input status once no input is held, else a request while the output wants a frame. A Native call
   * that finishes the held input and starts the next one in the same call is split here over two calls; the second
   * runs when the output next wants a frame, which does not change the frames or their order on a single chain. */
  activate(port:VideoRateInputPort<F>,wanted:boolean):ZoompanActivation{
   active();options.signal?.throwIfAborted();
   if(held&&wanted)return {kind:'frame',output:single(currentFrame)};
   if(!held){const next=port.consume();if(next){consume(next.frame,next.pts);return {kind:'frame',output:single(currentFrame)};}}
   if(!held){const status=port.acknowledge();if(status){ended=true;return {kind:'status',status:status.status,pts:status.pts};}}
   if(wanted&&!held)return {kind:'request'};
   return {kind:'not-ready'};
  },
  /** ff_inlink_consume_frame of the next input frame, the d evaluation and its outputs, yielded lazily. */
  push(frame:F,framePts:bigint|null):Iterable<ZoompanOutput>{consume(frame,framePts);return run();},
  /** The input status: every output was yielded by push, so the status passes on with its timestamp unchanged. */
  end(statusPts:bigint|null){
   active();if(held)throw new Error('zoompan converter ended with a held frame');
   ended=true;return {frames:[] as ZoompanOutput[],statusPts};
  },
  dispose(){if(disposed)return;disposed=true;busy=false;releaseHeld();}
 };
}
export type ZoompanConverter<F>=ReturnType<typeof createZoompanConverter<F>>;
