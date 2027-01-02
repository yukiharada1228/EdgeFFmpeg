// SPDX-License-Identifier: LGPL-2.1-or-later
// Deinterlacing adapted from pinned FFmpeg libavfilter/vf_yadif.c (the C FILTER macro of filter_line_c, filter_edges and
// their 16-bit twins, filter_slice, filter) and libavfilter/yadif_common.c (return_frame, ff_yadif_filter_frame,
// ff_yadif_request_frame, ff_yadif_config_output_common) under the default activate of libavfilter/avfilter.c.
// Copyright (C) 2006-2011 Michael Niedermayer, 2010 James Darnley. See ../NOTICE-YADIF.
import {pixelLayout,reduceBoundedRational,rescaleQRounding,videoStoragePixelFormat,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';
import type {Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {AVERROR_EOF,NOPTS,createBufferedRateConverter} from './video-frame-buffer.js';
import type {BufferedFrame,BufferedRateConverter} from './video-frame-buffer.js';
import {VideoFilterParseError} from './video-ops/descriptor.js';
import type {VideoRateActivation,VideoRateClock,VideoRateConverterOptions,VideoRateOutput} from './video-ops/descriptor.js';
/** enum YADIFMode: bit 0 sends one frame per field, bit 1 skips the spatial interlacing check. */
export type YadifMode=0|1|2|3;
/** enum YADIFParity: 0 tff, 1 bff, -1 auto (the frame's AV_FRAME_FLAG_TOP_FIELD_FIRST when it is interlaced, else tff). */
export type YadifParity=-1|0|1;
/** enum YADIFDeint: 0 all frames, 1 only frames marked interlaced. */
export type YadifDeint=0|1;
export interface YadifSettings {readonly mode:YadifMode;readonly parity:YadifParity;readonly deint:YadifDeint}
/** Planar eight-bit layouts with frame storage here among vf_yadif.c pix_fmts (the yuvj links store yuv420p, yuv422p and yuv444p). */
export const yadifStorageFormats:readonly string[]=Object.freeze(['gray','yuv420p','yuv422p','yuv444p','yuva420p','gbrp']);
type Samples=Uint8Array|Uint16Array;
/**
 * The FILTER macro over one row of w samples, as filter_line_c plus filter_edges (or their 16-bit twins) cover it:
 * filter_line_c runs [3, w - 3 - MAX_ALIGN/df + 1) with is_not_edge, filter_edges [0, min(3, w)) and [max(w - 3, 3), w)
 * without it and the rest of [3, w - 3) with it, so the spatial check runs exactly for 3 <= x < w - 3 at either depth.
 * Each plane is addressed by its row start (dst, prev, cur, next) and the signed prefs/mrefs row offsets in samples.
 */
export function yadifFilterRow(dst:Samples,dstRow:number,prev:Samples,prevRow:number,cur:Samples,curRow:number,next:Samples,nextRow:number,w:number,prefs:number,mrefs:number,parity:number,mode:number):void{
 const prev2=parity?prev:cur,prev2Row=parity?prevRow:curRow,next2=parity?cur:next,next2Row=parity?curRow:nextRow;
 for(let x=0;x<w;x++){
  const k=curRow+x,c=cur[k+mrefs]!,e=cur[k+prefs]!,p2=prev2[prev2Row+x]!,n2=next2[next2Row+x]!;
  const d=(p2+n2)>>1;
  const temporalDiff0=Math.abs(p2-n2);
  const temporalDiff1=(Math.abs(prev[prevRow+x+mrefs]!-c)+Math.abs(prev[prevRow+x+prefs]!-e))>>1;
  const temporalDiff2=(Math.abs(next[nextRow+x+mrefs]!-c)+Math.abs(next[nextRow+x+prefs]!-e))>>1;
  let diff=Math.max(Math.max(temporalDiff0>>1,temporalDiff1),temporalDiff2);
  let spatialPred=(c+e)>>1;
  if(x>=3&&x<w-3){
   let spatialScore=Math.abs(cur[k+mrefs-1]!-cur[k+prefs-1]!)+Math.abs(c-e)+Math.abs(cur[k+mrefs+1]!-cur[k+prefs+1]!)-1;
   const score=(j:number)=>Math.abs(cur[k+mrefs-1+j]!-cur[k+prefs-1-j]!)+Math.abs(cur[k+mrefs+j]!-cur[k+prefs-j]!)+Math.abs(cur[k+mrefs+1+j]!-cur[k+prefs+1-j]!);
   const pred=(j:number)=>(cur[k+mrefs+j]!+cur[k+prefs-j]!)>>1;
   // CHECK(-1) CHECK(-2) }} }}: the second check runs only when the first one improved the score; likewise CHECK(1) CHECK(2).
   for(const [first,second]of [[-1,-2],[1,2]] as const){
    const a=score(first);
    if(a<spatialScore){spatialScore=a;spatialPred=pred(first);const b=score(second);if(b<spatialScore){spatialScore=b;spatialPred=pred(second);}}
   }
  }
  if(!(mode&2)){
   const b=(prev2[prev2Row+x+2*mrefs]!+next2[next2Row+x+2*mrefs]!)>>1,f=(prev2[prev2Row+x+2*prefs]!+next2[next2Row+x+2*prefs]!)>>1;
   const max=Math.max(Math.max(d-e,d-c),Math.min(b-c,f-e)),min=Math.min(Math.min(d-e,d-c),Math.max(b-c,f-e));
   diff=Math.max(Math.max(diff,min),-max);
  }
  if(spatialPred>d+diff)spatialPred=d+diff;else if(spatialPred<d-diff)spatialPred=d-diff;
  dst[dstRow+x]=spatialPred;
 }
}
/**
 * filter(): for every plane of the tight output, rows with (y ^ parity) & 1 are interpolated by filter_slice (mode 2 on
 * rows 1 and h - 2, prefs/mrefs mirrored at the plane edges) and the others copied from cur. Slices cut rows only, so
 * the result is independent of the thread count.
 */
export function yadifFilterPlanes(prev:VideoFrameData,cur:VideoFrameData,next:VideoFrameData,parity:number,tff:number,mode:number,maxFrameBytes:number,signal?:AbortSignal):VideoFrameData{
 // Legacy yuvj frames hold yuv420p, yuv422p or yuv444p storage and keep their link name.
 const layout=pixelLayout(videoStoragePixelFormat(cur.pixelFormat),cur.width,cur.height);
 if(!yadifStorageFormats.includes(layout.pixelFormat))throw new VideoFilterParseError(`yadif in pixel format ${cur.pixelFormat} is not implemented`,1,'unsupported-filter');
 if(cur.width<3||cur.height<3)throw new Error('yadif frame of less than 3 columns or lines');
 if(!Number.isSafeInteger(maxFrameBytes)||layout.bytes>maxFrameBytes)throw new VideoFilterParseError('yadif frame exceeds allocation limit',1,'resource-budget');
 for(const frame of [prev,next])if(frame.width!==cur.width||frame.height!==cur.height||frame.pixelFormat!==cur.pixelFormat)throw new VideoFilterParseError('yadif of frames whose size or format changes is not implemented',1,'unsupported-filter');
 for(const frame of [prev,cur,next]){
  if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid yadif plane count');
  for(const [index,plane]of layout.planes.entries()){const data=frame.planes[index],stride=frame.linesizes[index]!;if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride<plane.rowBytes||data.length<stride*(plane.height-1)+plane.rowBytes)throw new Error('Invalid yadif plane stride or storage');}
 }
 const data=new Uint8Array(layout.bytes),parityArgument=parity^tff;
 for(const [index,plane]of layout.planes.entries()){
  const w=plane.width,h=plane.height,out=data.subarray(plane.offset,plane.offset+plane.bytes);
  const c=cur.planes[index]!,cs=cur.linesizes[index]!;
  // checkstride/fixstride: prev and next are copied to cur's linesize when theirs differs, so one refs addresses all three.
  const p=prev.linesizes[index]===cs?prev.planes[index]!:restride(prev.planes[index]!,prev.linesizes[index]!,cs,h,w);
  const n=next.linesizes[index]===cs?next.planes[index]!:restride(next.planes[index]!,next.linesizes[index]!,cs,h,w);
  for(let y=0;y<h;y++){
   signal?.throwIfAborted();
   if((y^parity)&1){
    const rowMode=y===1||y+2===h?2:mode,down=y+1<h?1:-1,up=y?-1:1;
    yadifFilterRow(out,y*w,p,y*cs,c,y*cs,n,y*cs,w,down*cs,up*cs,parityArgument,rowMode);
   }else out.set(c.subarray(y*cs,y*cs+w),y*w);
  }
 }
 return {width:cur.width,height:cur.height,pixelFormat:cur.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:cur.pts===null?null:{value:cur.pts.value,timeBase:{...cur.pts.timeBase}},metadata:{...cur.metadata}};
}
const restride=(plane:Uint8Array,from:number,to:number,rows:number,width:number)=>{const copy=new Uint8Array(to*rows);for(let y=0;y<rows;y++)copy.set(plane.subarray(y*from,y*from+width),y*to);return copy;};
const positive=(q:Rational)=>q.num>0n&&q.den>0n;
/** The clock of ff_yadif_config_output_common with its pts_multiplier: time base tb/2 when av_reduce is exact (else tb
 * with multiplier 1 and Native's 'Cannot use exact output timebase' warning), frame rate doubled by av_mul_q in the
 * send_field modes. */
export interface YadifClock extends VideoRateClock {readonly ptsMultiplier:1|2}
export function yadifClock(settings:{readonly mode:number},input:VideoRateClock,filter='yadif'):YadifClock{
 if(!positive(input.timeBase))throw new VideoFilterParseError(`${filter} on a link with an invalid time base is not implemented`,1,'unsupported-filter');
 const reduced=reduceBoundedRational(input.timeBase.num,input.timeBase.den*2n),exact=reduced.exact;
 const timeBase=exact?Object.freeze({num:reduced.num,den:reduced.den}):Object.freeze({...input.timeBase});
 let frameRate:Rational=Object.freeze({...input.frameRate});
 if(settings.mode&1){
  if(!positive(input.frameRate))throw new VideoFilterParseError(`${filter} send_field modes on a link with an unknown frame rate are not implemented`,1,'unsupported-filter');
  const doubled=reduceBoundedRational(input.frameRate.num*2n,input.frameRate.den);frameRate=Object.freeze({num:doubled.num,den:doubled.den});
 }
 return Object.freeze({timeBase,frameRate,ptsMultiplier:exact?2:1});
}
/** config_output: 'Video of less than 3 columns or lines is not supported' (EINVAL). */
export function yadifGeometry(width:number,height:number):{readonly width:number;readonly height:number}{
 if(width<3||height<3)throw new VideoFilterParseError('Video of less than 3 columns or lines is not supported',234,'invalid-arguments');
 return Object.freeze({width,height});
}
/** Scalar YADIFContext state: mode, parity, deint, frame_pending, eof, pts_multiplier, the status and current pts. */
export const yadifScalarBytes=48;
/** The converter reads video (pixel data), duration, interlaced and topFieldFirst (AV_FRAME_FLAG_INTERLACED and
 * AV_FRAME_FLAG_TOP_FIELD_FIRST, both unset when absent) and needs maxFrameBytes. */
export type YadifConverterOptions<F>=VideoRateConverterOptions<F>;
/**
 * YADIFContext.current_field (enum YADIFCurrentField): 'end' (YADIF_FIELD_END, also the zeroed initial value) marks the first
 * frame, set when filter_frame clones it as cur; 'back-end' (YADIF_FIELD_BACK_END) is set by request_frame before the EOF
 * clone of next is filtered and becomes 'end' when return_frame allocates that frame's second field; 'normal' follows the
 * first filter() call that saw 'end' (vf_bwdif.c filter resets it; vf_yadif.c never reads it).
 */
export type YadifField='normal'|'end'|'back-end';
/** The filter() callback of YADIFContext: deinterlaces cur with parity tff ^ !is_second, reading current_field. */
export type YadifDeinterlace=(prev:VideoFrameData,cur:VideoFrameData,next:VideoFrameData,parity:number,tff:number,field:YadifField)=>VideoFrameData;
/** A frame pointer of prev, cur or next: the held input frame and the pts this reference carries (the EOF clone of next
 * shares its data with the last frame and carries the extrapolated pts). */
interface Ref<F> {readonly slot:BufferedFrame<F>;readonly pts:bigint}
const int64=(value:bigint)=>BigInt.asIntN(64,value);
/**
 * One vf_yadif instance under the default activate. Queued input frames go to ff_yadif_filter_frame, which shifts
 * prev/cur/next (the first frame is cloned as cur), emits a pending second field first, then nothing before prev exists,
 * a clone of cur (pts and duration times pts_multiplier) when deint=interlaced meets a progressive cur, or the first
 * field (return_frame(0)). The input status reaches ff_yadif_request_frame through forward_status_change, called until
 * the input status is acknowledged: a pending second field leaves first, then EOF with a cur clones next with pts
 * next * 2 - cur through filter_frame once. Later output requests emit a pending field, then the output EOF with
 * guess_status_pts (the input link's current pts rescaled to the output time base). Every output is allocated afresh;
 * one activate may emit two frames (pending field plus first field), which leave on consecutive steps.
 */
export function createYadifConverter<F>(settings:YadifSettings,input:VideoRateClock,options:YadifConverterOptions<F>={}):BufferedRateConverter<F>{
 const maxFrameBytes=options.maxFrameBytes;
 return createYadifCommonConverter<F>('yadif',settings,input,options,(prev,cur,next,parity,tff)=>yadifFilterPlanes(prev,cur,next,parity,tff,settings.mode,maxFrameBytes!,options.signal));
}
/**
 * The yadif_common.c converter shared by the filters built on YADIFContext (vf_yadif.c, vf_bwdif.c): filter names the
 * instance in messages and deinterlace is the context's filter() callback. Only bit 0 of settings.mode is read here.
 */
export function createYadifCommonConverter<F>(filter:string,settings:{readonly mode:number;readonly parity:YadifParity;readonly deint:YadifDeint},input:VideoRateClock,options:YadifConverterOptions<F>,deinterlace:YadifDeinterlace):BufferedRateConverter<F>{
 const clock=yadifClock(settings,input,filter),multiplier=BigInt(clock.ptsMultiplier),{mode,parity,deint}=settings;
 if(!options.video)throw new Error(`${filter} converter needs the pixel data of pushed frames`);
 const video=options.video,maxFrameBytes=options.maxFrameBytes;
 if(maxFrameBytes===undefined)throw new Error(`${filter} converter needs a frame allocation bound`);
 const interlaced=(ref:Ref<F>)=>options.interlaced?.(ref.slot.frame)===true,topFieldFirst=(ref:Ref<F>)=>options.topFieldFirst?.(ref.slot.frame)===true;
 return createBufferedRateConverter<F>(filter,options,yadifScalarBytes,release=>{
  let prev:Ref<F>|null=null,cur:Ref<F>|null=null,next:Ref<F>|null=null,framePending=false,eof=false,status:number|null=null,current:bigint|null=null,ended=false,field:YadifField='end';
  const queue:VideoRateOutput<F>[]=[];
  const drop=(ref:Ref<F>|null)=>{if(ref&&ref.slot!==prev?.slot&&ref.slot!==cur?.slot&&ref.slot!==next?.slot)release(ref.slot);};
  const statusPts=()=>current===null?null:rescaleQRounding(current,input.timeBase,clock.timeBase,AV_ROUND_NEAR_INF);
  /** return_frame: tff from parity (auto reads cur's flags: progressive frames are tff), filter with parity tff ^ !is_second.
   * Both fields copy cur's properties with AV_FRAME_FLAG_INTERLACED cleared (AV_FRAME_FLAG_TOP_FIELD_FIRST stays cur's). */
  const returnFrame=(isSecond:boolean,first?:{pts:bigint;duration:bigint})=>{
   const tff=parity===-1?(interlaced(cur!)?(topFieldFirst(cur!)?1:0):1):parity^1;
   if(isSecond&&field==='back-end')field='end';
   const out=deinterlace(video(prev!.slot.frame),video(cur!.slot.frame),video(next!.slot.frame),tff^(isSecond?0:1),tff,field);
   if(field==='end')field='normal';
   let pts:bigint,duration:bigint;
   if(isSecond){
    // av_frame_copy_props(out, cur): cur's duration, halved when the time base could not be halved.
    duration=cur!.slot.duration;
    if(next!.pts!==NOPTS&&cur!.pts!==NOPTS){pts=int64(cur!.pts+next!.pts);if(multiplier===1n){pts>>=1n;duration>>=1n;}}
    else pts=NOPTS;
   }else ({pts,duration}=first!);
   queue.push({generated:out,pts,duration,interlaced:false,topFieldFirst:topFieldFirst(cur!)});
   framePending=(mode&1)!==0&&!isSecond;
  };
  const filterFrame=(frame:Ref<F>)=>{
   if(framePending)returnFrame(true);
   const old=prev;prev=cur;cur=next;next=frame;drop(old);
   if(!cur){cur=next;field='end';}
   if(!prev)return;
   // repeat_pict is 0 on every frame here; the disabled timeline (enable=) is refused at parse time.
   if(deint&&!interlaced(cur)){
    const held=prev;prev=null;drop(held);
    // av_frame_clone(cur): cur's flags (progressive here, since deint=interlaced met an unflagged cur).
    queue.push({generated:video(cur.slot.frame),pts:cur.pts!==NOPTS?int64(cur.pts*multiplier):cur.pts,duration:int64(cur.slot.duration*multiplier),interlaced:false,topFieldFirst:topFieldFirst(cur)});
    return;
   }
   const pts=cur.pts!==NOPTS?int64(cur.pts*multiplier):cur.pts;
   let duration=cur.slot.duration;
   if(!(mode&1))duration=int64(duration*multiplier);else if(multiplier===1n)duration>>=1n;
   returnFrame(false,{pts,duration});
  };
  /** ff_yadif_request_frame with the input status acknowledged by ff_request_frame: true when the output status is set. */
  const requestAtStatus=():boolean=>{
   if(framePending){returnFrame(true);return false;}
   if(eof||status!==AVERROR_EOF||!cur){ended=true;return true;}
   const held=next!,clone:Ref<F>={slot:held.slot,pts:int64(held.pts*2n-cur.pts)};
   field='back-end';filterFrame(clone);eof=true;return false;
  };
  const finish=():VideoRateActivation<F>=>({kind:'status',status:eof?AVERROR_EOF:status!,pts:statusPts()});
  return {
   held:()=>new Set([prev,cur,next].flatMap(ref=>ref?[ref.slot]:[])),
   step(port,wanted){
    if(queue.length)return {kind:'frame',output:queue.shift()!};
    if(ended)return finish();
    if(status===null){
     for(let held=port.take();held;held=port.take()){
      if(held.pts!==NOPTS)current=held.pts;
      filterFrame({slot:held,pts:held.pts});
      if(queue.length)return {kind:'frame',output:queue.shift()!};
     }
     const acknowledged=port.acknowledge();
     if(!acknowledged)return wanted?(framePending?(returnFrame(true),{kind:'frame',output:queue.shift()!}):{kind:'request'}):{kind:'not-ready'};
     status=acknowledged.status;if(acknowledged.pts!==null)current=acknowledged.pts;
     // forward_status_change: request_frame until the input status is acknowledged (the pending field may come first).
     // Frames filtered before the output status leave before it.
     for(;;){const pending=framePending;if(requestAtStatus()||!pending)break;}
     return queue.length?{kind:'frame',output:queue.shift()!}:ended?finish():{kind:'not-ready'};
    }
    if(!wanted)return {kind:'not-ready'};
    requestAtStatus();
    return queue.length?{kind:'frame',output:queue.shift()!}:ended?finish():{kind:'not-ready'};
   }
  };
 });
}
