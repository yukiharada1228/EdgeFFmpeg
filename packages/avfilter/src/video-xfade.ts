// SPDX-License-Identifier: LGPL-2.1-or-later
// Transition kernels and activate logic adapted from pinned FFmpeg libavfilter/vf_xfade.c (the 8-bit *_TRANSITION
// macros, xfade_frame, forward_frame and xfade_activate). See ../NOTICE-XFADE.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {fmaf,hostSinf,hostPowf3} from './xfade-libm.js';
/** enum XFadeTransitions in declared order; custom is -1 and every other name is its index here. */
export const xfadeTransitionNames:readonly string[]=Object.freeze(('fade wipeleft wiperight wipeup wipedown slideleft slideright slideup slidedown circlecrop rectcrop distance fadeblack fadewhite radial '+
 'smoothleft smoothright smoothup smoothdown circleopen circleclose vertopen vertclose horzopen horzclose dissolve pixelize diagtl diagtr diagbl diagbr hlslice hrslice vuslice vdslice hblur fadegrays '+
 'wipetl wipetr wipebl wipebr squeezeh squeezev zoomin fadefast fadeslow hlwind hrwind vuwind vdwind coverleft coverright coverup coverdown revealleft revealright revealup revealdown').split(' '));
/** The transitions ported here. slideleft and slideup read one sample outside the frame at progress 1 (zz == width or
 * height in vf_xfade.c), whose value depends on Native's frame memory layout; they are refused with the rest. */
export const xfadeImplementedTransitions=Object.freeze(['fade','wipeleft','wiperight','wipeup','wipedown','slideright','slidedown','circlecrop','rectcrop','distance','fadeblack','fadewhite',
 'smoothleft','smoothright','smoothup','smoothdown','circleopen','circleclose','vertopen','vertclose','horzopen','horzclose','dissolve','pixelize','hblur','fadegrays'] as const);
export type XfadeTransition=typeof xfadeImplementedTransitions[number];
/** The executable members of the vf_xfade pix_fmts list: the eight-bit planar formats with frame storage here. */
export const xfadeExecutableFormats:readonly string[]=Object.freeze(['yuv444p','yuvj444p','gbrp','gray']);
const f=Math.fround,EOF=-541478725,NOPTS=-(1n<<63n);
/** av_clipf(1.f - ((float)(s->pts - s->start_pts) / s->duration_pts), 0.f, 1.f) with the int64->float conversions and
 * fmaxnm/fminnm (a NaN quotient, duration 0, clips to 0). */
export function xfadeProgress(elapsed:bigint,durationPts:bigint):number{
 const value=f(1-f(f(Number(elapsed))/f(Number(durationPts))));
 if(Number.isNaN(value))return 0;return value<0?0:value>1?1:value;
}
const clip01=(value:number)=>value>1?1:value>0?value:0;
/** smoothstep(0.f, 1.f, x): clang folds the edges; t*t*(3.f-2.f*t) with the fmadd of (3 - 2t). */
const smooth01=(x:number)=>{const t=clip01(x);return f(f(t*t)*fmaf(t,-2,3));};
/** smoothstep(edge0, 1.f, x) for the float edges 0.8f (1.f-phase) and 0.2f (phase). */
const smoothEdge=(edge0:number,x:number)=>{const t=clip01(f(f(x-edge0)/f(1-edge0)));return f(f(t*t)*fmaf(t,-2,3));};
const PHASE=f(0.2),LATE=f(1-PHASE);
/** float -> uint8_t through fcvtzs and strb. */
const store=(value:number)=>Math.trunc(value)&255;
export interface XfadeShape {readonly format:string;readonly width:number;readonly height:number}
/** Per-instance configuration of config_output: plane count, RGB flag, black and white (8-bit), and the dissolve hash
 * table, built on first use for the configured size. */
export interface XfadeContext {readonly shape:XfadeShape;readonly nbPlanes:number;readonly isRgb:boolean;readonly black:readonly number[];readonly white:readonly number[];frand?:Float32Array}
export function createXfadeContext(shape:XfadeShape):XfadeContext{
 const layout=pixelLayout(shape.format,shape.width,shape.height);
 if(!xfadeExecutableFormats.includes(layout.pixelFormat)&&!xfadeExecutableFormats.includes(shape.format))throw new Error(`xfade in pixel format ${shape.format} is not implemented`);
 const isRgb=layout.pixelFormat==='gbrp',max=255;
 return {shape:Object.freeze({...shape}),nbPlanes:layout.planes.length,isRgb,black:Object.freeze([0,isRgb?0:max>>1,isRgb?0:max>>1,max]),white:Object.freeze([max,isRgb?max:max>>1,isRgb?max:max>>1,max])};
}
const C1=f(12.9898),C2=f(78.233),C3=f(43758.545);
/** frand(x, y) = fract(sinf(x * 12.9898f + y * 78.233f) * 43758.545f); the argument contracts to fmadd(x, 12.9898f, y*78.233f). */
export function xfadeFrand(x:number,y:number):number{const r=f(hostSinf(fmaf(x,C1,f(y*C2)))*C3);return f(r-Math.floor(r));}
const frandTable=(context:XfadeContext)=>{
 if(!context.frand){const {width,height}=context.shape,table=new Float32Array(width*height);for(let y=0;y<height;y++)for(let x=0;x<width;x++)table[y*width+x]=xfadeFrand(x,y);context.frand=table;}
 return context.frand;
};
type Kernel=(a:readonly Uint8Array[],la:readonly number[],b:readonly Uint8Array[],lb:readonly number[],out:Uint8Array[],width:number,height:number,progress:number,context:XfadeContext)=>void;
const half=(value:number)=>Math.trunc(value/2);
/** mix(a, b, m) = a*m + b*(1.f-m), contracted to fmadd(a, m, (1-m)*b); onem is f(1-m). */
const mix=(a:number,b:number,m:number,onem:number)=>fmaf(a,m,f(onem*b));
/** Per-plane, per-sample kernels: each computes one output sample from both inputs. */
const perSample=(body:(a:number,b:number,x:number,y:number,plane:number)=>number):Kernel=>(a,la,b,lb,out,width,height,_progress,context)=>{
 for(let p=0;p<context.nbPlanes;p++){const A=a[p]!,B=b[p]!,O=out[p]!;for(let y=0;y<height;y++){const ra=y*la[p]!,rb=y*lb[p]!,ro=y*width;for(let x=0;x<width;x++)O[ro+x]=body(A[ra+x]!,B[rb+x]!,x,y,p);}}
};
/** The smooth* / circle* / vert* / horz* family: smooth(x, y) then mix(first, second, smoothstep(0, 1, smooth)). */
const smoothKernel=(value:(x:number,y:number,width:number,height:number,progress:number)=>number,bFirst:boolean):Kernel=>(a,la,b,lb,out,width,height,progress,context)=>{
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){const s=smooth01(value(x,y,width,height,progress)),onem=f(1-s);
  for(let p=0;p<context.nbPlanes;p++){const va=a[p]![y*la[p]!+x]!,vb=b[p]![y*lb[p]!+x]!;out[p]![y*width+x]=store(bFirst?mix(vb,va,s,onem):mix(va,vb,s,onem));}}
};
const hypotf=(x:number,y:number)=>f(Math.sqrt(x*x+y*y));
const kernels:Readonly<Record<XfadeTransition,(progress:number,width:number,height:number,context:XfadeContext)=>Kernel>>={
 fade:progress=>{const onem=f(1-progress);return perSample((a,b)=>store(mix(a,b,progress,onem)));},
 wipeleft:(progress,width)=>{const z=Math.trunc(f(width*progress));return perSample((a,b,x)=>x>z?b:a);},
 wiperight:(progress,width)=>{const z=Math.trunc(f(width*f(1-progress)));return perSample((a,b,x)=>x>z?a:b);},
 wipeup:(progress,_w,height)=>{const z=Math.trunc(f(height*progress));return perSample((a,b,_x,y)=>y>z?b:a);},
 wipedown:(progress,_w,height)=>{const z=Math.trunc(f(height*f(1-progress)));return perSample((a,b,_x,y)=>y>z?a:b);},
 slideright:(progress,width)=>{const z=Math.trunc(f(progress*width));return (a,la,b,lb,out,w,height,_p,context)=>{
  for(let p=0;p<context.nbPlanes;p++)for(let y=0;y<height;y++)for(let x=0;x<w;x++){const zx=z+x,zz=zx%w+(zx<0?w:0);out[p]![y*w+x]=zx>=0&&zx<w?b[p]![y*lb[p]!+zz]!:a[p]![y*la[p]!+zz]!;}};},
 slidedown:(progress,_w,height)=>{const z=Math.trunc(f(progress*height));return (a,la,b,lb,out,width,h,_p,context)=>{
  for(let p=0;p<context.nbPlanes;p++)for(let y=0;y<h;y++){const zy=z+y,zz=zy%h+(zy<0?h:0),inside=zy>=0&&zy<h;for(let x=0;x<width;x++)out[p]![y*width+x]=inside?b[p]![zz*lb[p]!+x]!:a[p]![zz*la[p]!+x]!;}};},
 circlecrop:(progress,width,height,context)=>{const z=f(hostPowf3(f(2*Math.abs(f(progress-0.5))))*hypotf(half(width),half(height))),first=progress<0.5;
  return perSample((a,b,x,y,p)=>z<hypotf(x-half(width),y-half(height))?context.black[p]!:first?b:a);},
 rectcrop:(progress,width,height,context)=>{const d=Math.abs(f(progress-0.5)),zh=Math.trunc(f(d*height)),zw=Math.trunc(f(d*width)),first=progress<0.5;
  return perSample((a,b,x,y,p)=>Math.abs(x-half(width))<zw&&Math.abs(y-half(height))<zh?(first?b:a):context.black[p]!);},
 distance:progress=>(a,la,b,lb,out,width,height,_p,context)=>{const max=255,onep=f(1-progress);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){let dist=0;
   for(let p=0;p<context.nbPlanes;p++){const d=f(f(a[p]![y*la[p]!+x]!/max)-f(b[p]![y*lb[p]!+x]!/max));dist=fmaf(d,d,dist);}
   const choose=f(Math.sqrt(dist))<=progress?1:0,oned=f(1-choose);
   for(let p=0;p<context.nbPlanes;p++){const va=a[p]![y*la[p]!+x]!,vb=b[p]![y*lb[p]!+x]!;out[p]![y*width+x]=store(mix(mix(va,vb,choose,oned),vb,progress,onep));}}},
 fadeblack:(progress,_w,_h,context)=>fadeTo(progress,context.black),
 fadewhite:(progress,_w,_h,context)=>fadeTo(progress,context.white),
 smoothleft:()=>smoothKernel((x,_y,width,_h,progress)=>f(f(f(x/width)+1)-f(progress*2)),true),
 smoothright:()=>smoothKernel((x,_y,width,_h,progress)=>f(f(f(f(f(width-1)-x)/width)+1)-f(progress*2)),true),
 smoothup:()=>smoothKernel((_x,y,_w,height,progress)=>f(f(f(y/height)+1)-f(progress*2)),true),
 smoothdown:()=>smoothKernel((_x,y,_w,height,progress)=>f(f(f(f(f(height-1)-y)/height)+1)-f(progress*2)),true),
 circleopen:(progress,width,height)=>{const z=hypotf(half(width),half(height)),shift=f(f(progress-0.5)*3);return smoothKernel((x,y)=>f(shift+f(hypotf(x-half(width),y-half(height))/z)),false);},
 circleclose:(progress,width,height)=>{const z=hypotf(half(width),half(height)),shift=f(f(f(1-progress)-0.5)*3);return smoothKernel((x,y)=>f(shift+f(hypotf(x-half(width),y-half(height))/z)),true);},
 vertopen:(_p,width)=>{const w2=f(width/2);return smoothKernel((x,_y,_w,_h,progress)=>f(f(2-Math.abs(f(f(x-w2)/w2)))-f(progress*2)),true);},
 vertclose:(_p,width)=>{const w2=f(width/2);return smoothKernel((x,_y,_w,_h,progress)=>f(f(1+Math.abs(f(f(x-w2)/w2)))-f(progress*2)),true);},
 horzopen:(_p,_w,height)=>{const h2=f(height/2);return smoothKernel((_x,y,_w,_h,progress)=>f(f(2-Math.abs(f(f(y-h2)/h2)))-f(progress*2)),true);},
 horzclose:(_p,_w,height)=>{const h2=f(height/2);return smoothKernel((_x,y,_w,_h,progress)=>f(f(1+Math.abs(f(f(y-h2)/h2)))-f(progress*2)),true);},
 dissolve:(progress,width,_h,context)=>{const table=frandTable(context),twice=f(progress*2);
  return perSample((a,b,x,y)=>f(f(f(table[y*width+x]!*2)+twice)+-1.5)>=0.5?a:b);},
 pixelize:(progress,width,height)=>{const onem=f(1-progress),d=Math.min(progress,onem),dist=f(Math.ceil(f(d*50))/50),sq=f(f(f(dist+dist)*Math.min(width,height))/20),lastX=f(width-1),lastY=f(height-1);
  const cell=(v:number,last:number)=>{if(!(dist>0))return v;const c=f(f(Math.floor(f(v/sq))+0.5)*sq);return Math.trunc(c>last?last:c);};
  return (a,la,b,lb,out,w,h,_p,context)=>{for(let y=0;y<h;y++){const sy=cell(y,lastY);for(let x=0;x<w;x++){const sx=cell(x,lastX);for(let p=0;p<context.nbPlanes;p++)out[p]![y*w+x]=store(mix(a[p]![sy*la[p]!+sx]!,b[p]![sy*lb[p]!+sx]!,progress,onem));}}};},
 hblur:(progress,width)=>{const onem=f(1-progress),prog=f((progress>0.5?onem:progress)*2),size=Math.trunc(fmaf(half(width),prog,1));
  return (a,la,b,lb,out,w,height,_p,context)=>{for(let y=0;y<height;y++)for(let p=0;p<context.nbPlanes;p++){const A=a[p]!,B=b[p]!,ra=y*la[p]!,rb=y*lb[p]!,O=out[p]!,ro=y*w;
   // The running sums hold integers below 2^24, so float32 accumulation is exact.
   let sum0=0,sum1=0,count=size;for(let x=0;x<size;x++){sum0+=A[ra+x]!;sum1+=B[rb+x]!;}
   for(let x=0;x<w;x++){O[ro+x]=store(mix(f(sum0/count),f(sum1/count),progress,onem));if(x+size<w){sum0+=A[ra+x+size]!-A[ra+x]!;sum1+=B[rb+x+size]!-B[rb+x]!;}else{sum0-=A[ra+x]!;sum1-=B[rb+x]!;count--;}}}};},
 fadegrays:progress=>(a,la,b,lb,out,width,height,_p,context)=>{const early=smoothEdge(LATE,progress),late=smoothEdge(PHASE,progress),oneEarly=f(1-early),oneLate=f(1-late),onep=f(1-progress),mid=128,n=context.nbPlanes;
  const bg0=[0,0,0,0],bg1=[0,0,0,0];
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
   if(context.isRgb){let s0=0,s1=0;for(let p=0;p<n;p++){const va=a[p]![y*la[p]!+x]!,vb=b[p]![y*lb[p]!+x]!;if(p===3){bg0[3]=va;bg1[3]=vb;}else{s0+=va;s1+=vb;}}bg0[0]=bg0[1]=bg0[2]=Math.trunc(s0/3);bg1[0]=bg1[1]=bg1[2]=Math.trunc(s1/3);}
   else{bg0[0]=a[0]![y*la[0]!+x]!;bg1[0]=b[0]![y*lb[0]!+x]!;if(n===4){bg0[3]=a[3]![y*la[3]!+x]!;bg1[3]=b[3]![y*lb[3]!+x]!;}bg0[1]=bg1[1]=bg0[2]=bg1[2]=mid;}
   for(let p=0;p<n;p++){const va=a[p]![y*la[p]!+x]!,vb=b[p]![y*lb[p]!+x]!;out[p]![y*width+x]=store(fmaf(mix(va,bg0[p]!,early,oneEarly),progress,f(onep*mix(bg1[p]!,vb,late,oneLate))));}
  }},
};
/** fadeblack / fadewhite: mix(mix(a, bg, smoothstep(0.8, 1, p)), mix(bg, b, smoothstep(0.2, 1, p)), p). */
function fadeTo(progress:number,background:readonly number[]):Kernel{
 const early=smoothEdge(LATE,progress),late=smoothEdge(PHASE,progress),oneEarly=f(1-early),oneLate=f(1-late),onep=f(1-progress);
 return perSample((a,b,_x,_y,p)=>{const bg=background[p]!;return store(fmaf(mix(a,bg,early,oneEarly),progress,f(onep*mix(bg,b,late,oneLate))));});
}
const validate=(frame:VideoFrameData,context:XfadeContext,maxFrameBytes:number)=>{
 const {shape}=context,layout=pixelLayout(shape.format,shape.width,shape.height);
 if(frame.width!==shape.width||frame.height!==shape.height||pixelLayout(frame.pixelFormat,frame.width,frame.height).pixelFormat!==layout.pixelFormat)throw new Error('xfade frame differs from the configured link');
 if(!Number.isSafeInteger(maxFrameBytes)||layout.bytes>maxFrameBytes)throw new Error('xfade frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid xfade plane count');
 for(const [index,plane]of layout.planes.entries()){const data=frame.planes[index],stride=frame.linesizes[index];if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||BigInt(data.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error('Invalid xfade plane stride or storage');}
};
/** xfade_frame: a new frame with the properties of a, every plane written by the transition kernel. pts is set by the caller. */
export function xfadeBlend(transition:XfadeTransition,a:VideoFrameData,b:VideoFrameData,progress:number,context:XfadeContext,options:{readonly maxFrameBytes:number;readonly signal?:AbortSignal}):VideoFrameData{
 options.signal?.throwIfAborted();validate(a,context,options.maxFrameBytes);validate(b,context,options.maxFrameBytes);
 const {width,height}=context.shape,layout=pixelLayout(a.pixelFormat,width,height),data=new Uint8Array(layout.bytes),planes=layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes));
 kernels[transition](progress,width,height,context)(a.planes,a.linesizes,b.planes,b.linesizes,planes,width,height,progress,context);
 return {width,height,pixelFormat:a.pixelFormat,planes,linesizes:layout.planes.map(plane=>plane.rowBytes),pts:a.pts,metadata:{...a.metadata}};
}
/** One input of an activate call: ff_inlink_check_available_frame + ff_inlink_peek_frame, ff_inlink_consume_frame,
 * ff_inlink_acknowledge_status (status is the AVERROR code) and ff_inlink_set_status. */
export interface XfadePort<F> {peek():F|null;consume():F|null;acknowledge():{readonly status:number;readonly pts:bigint|null}|null;close(status:number):void}
/** frame: a frame forwarded unchanged with a new pts; blend: xfade_frame(a, b) with progress at pts (the caller builds the
 * frame and releases both); status: ff_outlink_set_status; request: ff_inlink_request_frame on pad; again:
 * ff_filter_set_ready; not-ready: FFERROR_NOT_READY (or a 0 return that changed nothing). */
export type XfadeActivation<F>={readonly kind:'frame';readonly frame:F;readonly pts:bigint}|{readonly kind:'blend';readonly a:F;readonly b:F;readonly pts:bigint;readonly progress:number}|{readonly kind:'status';readonly status:number;readonly pts:bigint|null}|{readonly kind:'request';readonly pad:0|1}|{readonly kind:'again'}|{readonly kind:'not-ready'};
export interface XfadeActivator<F> {activate(ports:readonly [XfadePort<F>,XfadePort<F>],wanted:boolean):XfadeActivation<F>}
/**
 * xfade_activate with forward_frame, after FF_FILTER_FORWARD_STATUS_BACK_ALL (the caller handles a closed output).
 * offsetPts is av_rescale_q(offset, AV_TIME_BASE_Q, time_base) and durationPts the config_output duration_pts (0 when
 * duration is 0). Frames without timestamps are refused: Native's int64 arithmetic on AV_NOPTS_VALUE is not reproduced.
 */
export function createXfadeActivator<F>(settings:{readonly offsetPts:bigint;readonly durationPts:bigint},ptsOf:(frame:F)=>bigint|null):XfadeActivator<F>{
 let startPts:bigint|null=null,inputsOffset:bigint|null=null,status0=0,status1=0;
 const stamp=(frame:F)=>{const pts=ptsOf(frame);if(pts===null||pts===NOPTS)throw new Error('xfade on frames without timestamps is not implemented');return pts;};
 return {activate(ports,wanted){
  // Transition finished or first input ended: forward the second input with adjusted timestamps until its status.
  if(status0&&!status1){
   const frame=ports[1].consume();
   if(frame){const pts=stamp(frame);inputsOffset??=-pts;return {kind:'frame',frame,pts:pts+inputsOffset};}
   const status=ports[1].acknowledge();
   if(status){if(inputsOffset===null)inputsOffset=status.pts===null?null:-status.pts;status1=status.status;return {kind:'status',status:status.status,pts:status.pts===null||inputsOffset===null?null:status.pts+inputsOffset};}
   return wanted?{kind:'request',pad:1}:{kind:'not-ready'};
  }
  const peeked=ports[0].peek();
  if(peeked){
   const pts=stamp(peeked);startPts??=pts+settings.offsetPts;
   if(startPts>pts)return {kind:'frame',frame:ports[0].consume()!,pts};
   if(ports[1].peek()){
    const a=ports[0].consume()!,b=ports[1].consume()!;
    if(inputsOffset===null)inputsOffset=pts-stamp(b);
    if(pts-startPts>settings.durationPts){status0=EOF;ports[0].close(EOF);}
    return {kind:'blend',a,b,pts,progress:xfadeProgress(pts-startPts,settings.durationPts)};
   }
   const status=ports[1].acknowledge();
   if(status){status1=status.status;return {kind:'status',status:status.status,pts};}
   if(wanted)return {kind:'request',pad:1};
  }
  const status=ports[0].acknowledge();
  if(status){status0=status.status;return {kind:'again'};}
  return wanted?{kind:'request',pad:0}:{kind:'not-ready'};
 }};
}
