// SPDX-License-Identifier: LGPL-2.1-or-later
// Field and interlace utility filters adapted from pinned FFmpeg libavfilter/vf_separatefields.c (config_props_output,
// extract_field, filter_frame, flush_frame, activate), libavfilter/vf_weave.c (config_props_output, weave_slice,
// filter_frame for weave and doubleweave), libavfilter/vf_telecine.c (init, config_output, filter_frame),
// libavfilter/vf_fieldorder.c (filter_frame) and libavfilter/vf_setparams.c (filter_frame of setparams and setfield),
// under the default activate and guess_status_pts of libavfilter/avfilter.c. See ../NOTICE-INTERLACE.
import {pixelLayout,reduceBoundedRational,rescaleQRounding,rescaleRounding,videoStoragePixelFormat,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';
import type {Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {AVERROR_EOF,NOPTS,createBufferedRateConverter} from './video-frame-buffer.js';
import type {BufferedFrame,BufferedRateConverter} from './video-frame-buffer.js';
import {VideoFilterParseError} from './video-ops/descriptor.js';
import type {VideoRateActivation,VideoRateClock,VideoRateConverterOptions,VideoRateOutput} from './video-ops/descriptor.js';
export class VideoFieldError extends Error {}
const int64=(value:bigint)=>BigInt.asIntN(64,value);
const int32=(value:bigint)=>BigInt.asIntN(32,value);
/** Scalar state of one field filter instance (counters, flags, pattern position, the status and current pts). */
export const fieldScalarBytes=64;
export interface Plane {readonly data:Uint8Array;readonly stride:number;readonly rowBytes:number;readonly height:number}
/** The planes of a frame against its tight layout (av_pix_fmt_count_planes planes, av_image_fill_linesizes widths,
 * AV_CEIL_RSHIFT chroma heights), with the storage checked. */
export function planesOf(frame:VideoFrameData,filter:string):Plane[]{
 const layout=pixelLayout(videoStoragePixelFormat(frame.pixelFormat),frame.width,frame.height);
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new VideoFieldError(`Invalid ${filter} plane count`);
 return layout.planes.map((plane,index)=>{
  const data=frame.planes[index],stride=frame.linesizes[index];
  if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||data.length<stride!*(plane.height-1)+plane.rowBytes)throw new VideoFieldError(`Invalid ${filter} plane stride or storage`);
  return {data,stride:stride!,rowBytes:plane.rowBytes,height:plane.height};
 });
}
/** A fresh tight frame (ff_get_video_buffer) of this format and size, with the properties of source (av_frame_copy_props). */
export function allocate(source:VideoFrameData,width:number,height:number,maxFrameBytes:number,filter:string){
 const layout=pixelLayout(videoStoragePixelFormat(source.pixelFormat),width,height);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new VideoFieldError(`${filter} frame exceeds allocation limit`);
 const data=new Uint8Array(layout.bytes);
 const planes=layout.planes.map(plane=>({data:data.subarray(plane.offset,plane.offset+plane.bytes),stride:plane.rowBytes,rowBytes:plane.rowBytes,height:plane.height}));
 const frame:VideoFrameData={width,height,pixelFormat:source.pixelFormat,planes:planes.map(plane=>plane.data),linesizes:planes.map(plane=>plane.stride),pts:null,metadata:{...source.metadata}};
 return {frame,planes};
}
/** av_image_copy_plane: rows rows of rowBytes bytes. */
export function copyPlane(dst:Uint8Array,dstOffset:number,dstStride:number,src:Uint8Array,srcOffset:number,srcStride:number,rowBytes:number,rows:number){
 for(let row=0;row<rows;row++)dst.set(src.subarray(srcOffset+row*srcStride,srcOffset+row*srcStride+rowBytes),dstOffset+row*dstStride);
}
/**
 * extract_field(frame, nb_planes, type) at height height / 2: every plane starts type lines down with a doubled linesize.
 * The field is copied into a tight frame; a plane whose last field line would lie past the plane (4:2:0 heights of the
 * form 4n + 2, where Native reads beyond the chroma plane) is refused by separatefieldsGeometry before output.
 */
export function separateField(frame:VideoFrameData,type:0|1,maxFrameBytes:number):VideoFrameData{
 const source=planesOf(frame,'separatefields');
 if(frame.height&1)throw new VideoFieldError('separatefields frame height must be even');
 const out=allocate(frame,frame.width,frame.height/2,maxFrameBytes,'separatefields');
 for(const [index,plane]of out.planes.entries()){
  const input=source[index]!;
  if(type+2*(plane.height-1)>=input.height)throw new VideoFieldError('separatefields field lines lie outside the plane');
  copyPlane(plane.data,0,plane.stride,input.data,type*input.stride,input.stride*2,plane.rowBytes,plane.height);
 }
 return out.frame;
}
/** The rows extract_field reads lie inside every plane for this format and height (and the height is even). */
export function separateFieldsFit(format:string,width:number,height:number):boolean{
 if(height&1||height<2)return false;
 const full=pixelLayout(videoStoragePixelFormat(format),width,height),field=pixelLayout(videoStoragePixelFormat(format),width,height/2);
 return field.planes.every((plane,index)=>1+2*(plane.height-1)<full.planes[index]!.height);
}
/**
 * weave_slice over the whole picture (the slices split rows only and the compensation applies at the last slice, so the
 * thread count changes no byte): field1 lines from cur, field2 lines from prev, each plane's last field line dropped
 * (compensation) when 2 * planeheight exceeds the output plane height, which happens for odd heights of vertically
 * subsampled chroma. Properties come from cur.
 */
export function weaveFrames(prev:VideoFrameData,cur:VideoFrameData,field1:0|1,maxFrameBytes:number):VideoFrameData{
 const filter='weave',a=planesOf(cur,filter),b=planesOf(prev,filter);
 if(prev.width!==cur.width||prev.height!==cur.height||prev.pixelFormat!==cur.pixelFormat)throw new VideoFieldError('weave input frames differ in format or size');
 const out=allocate(cur,cur.width,cur.height*2,maxFrameBytes,filter),field2=(field1^1) as 0|1;
 for(const [index,plane]of out.planes.entries()){
  const input=a[index]!,previous=b[index]!,height=input.height,compensation=2*height>plane.height?1:0;
  copyPlane(plane.data,plane.stride*field1,plane.stride*2,input.data,0,input.stride,plane.rowBytes,height-compensation*field1);
  copyPlane(plane.data,plane.stride*field2,plane.stride*2,previous.data,0,previous.stride,plane.rowBytes,height-compensation*field2);
 }
 return out.frame;
}
/** telecine's s->frame[nout] filled from the buffered picture (first_field lines) and the new picture (the other lines),
 * (planeheight - field + 1) / 2 lines each. */
export function telecineMerge(buffered:VideoFrameData,cur:VideoFrameData,firstField:0|1,maxFrameBytes:number):VideoFrameData{
 const filter='telecine',a=planesOf(buffered,filter),b=planesOf(cur,filter);
 if(buffered.width!==cur.width||buffered.height!==cur.height||buffered.pixelFormat!==cur.pixelFormat)throw new VideoFieldError('telecine input frames differ in format or size');
 const out=allocate(cur,cur.width,cur.height,maxFrameBytes,filter),later=(firstField^1) as 0|1;
 for(const [index,plane]of out.planes.entries()){
  const earlier=a[index]!,next=b[index]!;
  copyPlane(plane.data,plane.stride*firstField,plane.stride*2,earlier.data,earlier.stride*firstField,earlier.stride*2,plane.rowBytes,Math.trunc((plane.height-firstField+1)/2));
  copyPlane(plane.data,plane.stride*later,plane.stride*2,next.data,next.stride*later,next.stride*2,plane.rowBytes,Math.trunc((plane.height-later+1)/2));
 }
 return out.frame;
}
/** A tight copy of every plane (telecine's as-is frames and its buffered picture). */
export function copyFrame(frame:VideoFrameData,maxFrameBytes:number,filter:string):VideoFrameData{
 const source=planesOf(frame,filter),out=allocate(frame,frame.width,frame.height,maxFrameBytes,filter);
 for(const [index,plane]of out.planes.entries()){const input=source[index]!;copyPlane(plane.data,0,plane.stride,input.data,0,input.stride,plane.rowBytes,plane.height);}
 return out.frame;
}
/**
 * vf_fieldorder.c filter_frame on a frame it processes: every plane moves one line up (dst_tff, the last line copied from
 * two lines above) or down (the first line from two lines below), with a zero line step when the height is at most 2.
 * inPlace is the av_frame_is_writable branch, where the replacement line is read after the move has overwritten it.
 */
export function shiftFieldOrder(frame:VideoFrameData,dstTff:boolean,inPlace:boolean,maxFrameBytes:number):VideoFrameData{
 const source=planesOf(frame,'fieldorder'),out=allocate(frame,frame.width,frame.height,maxFrameBytes,'fieldorder'),h=frame.height;
 for(const [index,plane]of out.planes.entries()){
  const input=source[index]!,line=plane.rowBytes,step=h>2?1:0;
  // In place the destination is the source: work on one copy of the tight plane.
  const rows:Uint8Array[]=Array.from({length:h},(_,row)=>input.data.slice(row*input.stride,row*input.stride+line));
  const src=inPlace?rows:rows.map(row=>row.slice());
  const dst=inPlace?rows:Array.from({length:h},()=>new Uint8Array(line));
  if(dstTff){for(let y=0;y<h;y++)dst[y]!.set(src[1+y<h?y+step:y-2*step]!);}
  else{for(let y=h-1;y>=0;y--)dst[y]!.set(src[y>0?y-step:y+2*step]!);}
  for(let y=0;y<h;y++)plane.data.set(dst[y]!,y*plane.stride);
 }
 return out.frame;
}
/** The frame accessors and bounds every field converter needs. */
export function accessors<F>(filter:string,options:VideoRateConverterOptions<F>){
 if(!options.video)throw new Error(`${filter} converter needs the pixel data of pushed frames`);
 if(options.maxFrameBytes===undefined)throw new Error(`${filter} converter needs a frame allocation bound`);
 const flag=(read:((frame:F)=>boolean)|undefined,frame:F)=>read?.(frame)===true;
 return {video:options.video,maxFrameBytes:options.maxFrameBytes,interlaced:(frame:F)=>flag(options.interlaced,frame),tff:(frame:F)=>flag(options.topFieldFirst,frame)};
}
const statusPts=(pts:bigint)=>pts===NOPTS?null:pts;
/** separatefields config_props_output: time base den * 2 and frame rate num * 2 in int (not reduced). */
export function separatefieldsClock(input:VideoRateClock):VideoRateClock{
 return Object.freeze({timeBase:Object.freeze({num:input.timeBase.num,den:int32(input.timeBase.den*2n)}),frameRate:Object.freeze({num:int32(input.frameRate.num*2n),den:input.frameRate.den})});
}
/**
 * vf_separatefields.c under its own activate. A frame yields the pending second field of the previous frame first (pts
 * prev + cur, or NOPTS), then its own first field (pts * 2); the first field is the bottom one unless the frame is top field
 * first. Both fields leave with AV_FRAME_FLAG_INTERLACED cleared, their own duration and top-field flag. EOF flushes the
 * pending field with pts prev + the EOF pts, which becomes the output EOF pts (the EOF pts itself, in the input time base,
 * without a pending field). Another input status is acknowledged and ignored (no output status), as Native's activate does.
 */
export function createSeparatefieldsConverter<F>(options:VideoRateConverterOptions<F>={}):BufferedRateConverter<F>{
 const {video,maxFrameBytes,tff}=accessors('separatefields',options);
 return createBufferedRateConverter<F>('separatefields',options,fieldScalarBytes,release=>{
  let second:{readonly slot:BufferedFrame<F>;pts:bigint;readonly tff:boolean}|null=null,ended:{status:number;pts:bigint|null}|null=null;
  const queue:VideoRateOutput<F>[]=[];
  const emitSecond=(pts:bigint)=>{
   const held=second!;second=null;
   queue.push({generated:separateField(video(held.slot.frame),held.tff?1:0,maxFrameBytes),pts,duration:held.slot.duration,interlaced:false,topFieldFirst:held.tff});
   release(held.slot);
  };
  const filterFrame=(held:BufferedFrame<F>)=>{
   const top=tff(held.frame);
   if(second)emitSecond(second.pts!==NOPTS&&held.pts!==NOPTS?int64(second.pts+held.pts):NOPTS);
   queue.push({generated:separateField(video(held.frame),top?0:1,maxFrameBytes),pts:held.pts!==NOPTS?int64(held.pts*2n):NOPTS,duration:held.duration,interlaced:false,topFieldFirst:top});
   second={slot:held,pts:held.pts,tff:top};
  };
  return {
   held:()=>second?[second.slot]:[],
   step(port,wanted):VideoRateActivation<F>{
    if(queue.length)return {kind:'frame',output:queue.shift()!};
    if(ended)return {kind:'status',status:ended.status,pts:ended.pts};
    const held=port.take();
    if(held){filterFrame(held);return {kind:'frame',output:queue.shift()!};}
    const acknowledged=port.acknowledge();
    // Only AVERROR_EOF is acted on (flush_frame, ff_outlink_set_status); any other acknowledged status falls through to
    // FF_FILTER_FORWARD_WANTED and FFERROR_NOT_READY without setting an output status.
    if(acknowledged&&acknowledged.status===AVERROR_EOF){
     const pts=acknowledged.pts??NOPTS;let out=pts;
     if(second){out=int64(second.pts+pts);emitSecond(out);}
     ended={status:acknowledged.status,pts:statusPts(out)};
     return queue.length?{kind:'frame',output:queue.shift()!}:{kind:'status',status:ended.status,pts:ended.pts};
    }
    return wanted?{kind:'request'}:{kind:'not-ready'};
   }
  };
 });
}
/** weave config_props_output: time base num * 2 and frame rate den * 2 in int (not reduced); doubleweave keeps the clock. */
export function weaveClock(input:VideoRateClock,double:boolean):VideoRateClock{
 if(double)return Object.freeze({timeBase:Object.freeze({...input.timeBase}),frameRate:Object.freeze({...input.frameRate})});
 return Object.freeze({timeBase:Object.freeze({num:int32(input.timeBase.num*2n),den:input.timeBase.den}),frameRate:Object.freeze({num:input.frameRate.num,den:int32(input.frameRate.den*2n)})});
}
/** C int64 division, truncating toward zero. */
const halve=(value:bigint)=>value/2n;
/**
 * vf_weave.c filter_frame under the default activate. The first frame is held as prev; each later frame yields a fresh
 * frame twice the height (cur's properties, AV_FRAME_FLAG_INTERLACED set and the top-field flag from first_field) with
 * pts cur / 2 for weave, which then drops both frames, or prev's pts for doubleweave, which keeps cur as prev and swaps
 * the field order on every other frame (inlink frame_count_out even). The input status reaches the output with the
 * input link's current pts rescaled to the output time base (guess_status_pts); a held frame is dropped.
 */
export function createWeaveConverter<F>(firstField:0|1,double:boolean,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):BufferedRateConverter<F>{
 const filter=double?'doubleweave':'weave',{video,maxFrameBytes}=accessors(filter,options),clock=weaveClock(input,double);
 return createBufferedRateConverter<F>(filter,options,fieldScalarBytes,release=>{
  let prev:BufferedFrame<F>|null=null,count=0n,status:number|null=null,current:bigint|null=null;
  const filterFrame=(cur:BufferedFrame<F>,index:bigint):VideoRateOutput<F>|null=>{
   if(!prev){prev=cur;return null;}
   const weave=double&&!(index&1n),field1=(weave?firstField:firstField^1) as 0|1;
   const frame=weaveFrames(video(prev.frame),video(cur.frame),field1,maxFrameBytes);
   const out:VideoRateOutput<F>={generated:frame,pts:double?prev.pts:halve(cur.pts),duration:cur.duration,interlaced:true,topFieldFirst:firstField===0};
   release(prev);prev=null;
   if(double)prev=cur;else release(cur);
   return out;
  };
  return {
   held:()=>prev?[prev]:[],
   step(port,wanted):VideoRateActivation<F>{
    if(status===null){
     for(let held=port.take();held;held=port.take()){
      if(held.pts!==NOPTS)current=held.pts;
      const out=filterFrame(held,count++);
      if(out)return {kind:'frame',output:out};
     }
     const acknowledged=port.acknowledge();
     if(!acknowledged)return wanted?{kind:'request'}:{kind:'not-ready'};
     status=acknowledged.status;if(acknowledged.pts!==null)current=acknowledged.pts;
    }
    return {kind:'status',status,pts:current===null?null:rescaleQRounding(current,input.timeBase,clock.timeBase,AV_ROUND_NEAR_INF)};
   }
  };
 });
}
/** The parsed telecine pattern: digits, pts = 2 * digits / sum (unreduced) and out_cnt = (max + 1) / 2. */
export interface TelecineSettings {readonly firstField:0|1;readonly pattern:readonly number[];readonly ptsNum:bigint;readonly ptsDen:bigint;readonly outCount:number}
export function telecineSettings(firstField:0|1,pattern:string):TelecineSettings{
 const digits=[...pattern].map(Number);
 if(!digits.length||digits.some(digit=>!Number.isInteger(digit)||digit<0||digit>9))throw new VideoFieldError('Invalid telecine pattern');
 const sum=digits.reduce((a,b)=>a+b,0);
 return Object.freeze({firstField,pattern:Object.freeze(digits),ptsNum:BigInt(2*digits.length),ptsDen:BigInt(sum),outCount:Math.trunc((Math.max(...digits)+1)/2)});
}
/** av_mul_q: av_reduce of the int64 products with INT_MAX. */
export const mulQ=(a:Rational,b:Rational):Rational=>{const r=reduceBoundedRational(a.num*b.num,a.den*b.den);return Object.freeze({num:r.num,den:r.den});};
export const invQ=(a:Rational):Rational=>Object.freeze({num:a.den,den:a.num});
/** telecine config_output: frame rate times den / num of pts (EINVAL on an unknown input rate), time base times pts and
 * ts_unit = 1 / (frame rate * time base). */
export function telecineClock(settings:TelecineSettings,input:VideoRateClock):VideoRateClock&{readonly tsUnit:Rational}{
 const fps=input.frameRate;
 if(fps.num===0n||fps.den===0n)throw new VideoFilterParseError(`The input needs a constant frame rate; current rate of ${fps.num}/${fps.den} is invalid`,234,'invalid-arguments');
 const pts={num:settings.ptsNum,den:settings.ptsDen},frameRate=mulQ(fps,invQ(pts)),timeBase=mulQ(input.timeBase,pts);
 return Object.freeze({timeBase,frameRate,tsUnit:invQ(mulQ(frameRate,timeBase))});
}
/**
 * vf_telecine.c filter_frame under the default activate. start_time latches the first frame's pts (again while it is
 * NOPTS). Each pattern digit is a field count: a pending buffered picture first merges with this one into an interlaced
 * frame, then whole copies follow per two fields, and an odd remainder buffers this picture. Every output takes this
 * frame's properties with the flags of its s->frame slot, which only accumulate (AV_FRAME_FLAG_INTERLACED is never
 * cleared; the merge sets or clears the top-field flag from first_field, copies OR in the input's flags), and pts
 * start_time + av_rescale(frames sent so far, ts_unit). The input status reaches the output with guess_status_pts.
 */
export function createTelecineConverter<F>(settings:TelecineSettings,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):BufferedRateConverter<F>{
 const {video,maxFrameBytes,interlaced,tff}=accessors('telecine',options),clock=telecineClock(settings,input);
 if(clock.tsUnit.den<=0n||clock.tsUnit.num<0n)throw new VideoFilterParseError('telecine with this pattern and clock is not implemented',1,'unsupported-filter');
 const frameBytes=options.geometry?pixelLayout(videoStoragePixelFormat(options.geometry.format),options.geometry.width,options.geometry.height).bytes:0;
 return createBufferedRateConverter<F>('telecine',options,fieldScalarBytes+frameBytes,release=>{
  let startTime=NOPTS,position=0,temp:VideoFrameData|null=null,sent=0n,status:number|null=null,current:bigint|null=null;
  const slots=Array.from({length:settings.outCount},()=>({interlaced:false,tff:false}));
  const queue:VideoRateOutput<F>[]=[];
  const filterFrame=(held:BufferedFrame<F>)=>{
   try{
    if(startTime===NOPTS)startTime=held.pts;
    let len=settings.pattern[position]!;
    position++;if(position===settings.pattern.length)position=0;
    if(!len)return;
    const frame=video(held.frame),frames:VideoFrameData[]=[];let nout=0;
    if(temp){
     frames.push(telecineMerge(temp,frame,settings.firstField,maxFrameBytes));
     slots[nout]!.interlaced=true;slots[nout]!.tff=settings.firstField===0;
     nout++;len--;temp=null;
    }
    while(len>=2){
     frames.push(copyFrame(frame,maxFrameBytes,'telecine'));
     if(interlaced(held.frame))slots[nout]!.interlaced=true;
     if(tff(held.frame))slots[nout]!.tff=true;
     nout++;len-=2;
    }
    if(len>=1)temp=copyFrame(frame,maxFrameBytes,'telecine');
    for(let i=0;i<nout;i++){
     const pts=int64((startTime===NOPTS?0n:startTime)+rescaleRounding(sent,clock.tsUnit.num,clock.tsUnit.den,AV_ROUND_NEAR_INF));
     queue.push({generated:frames[i]!,pts,duration:held.duration,interlaced:slots[i]!.interlaced,topFieldFirst:slots[i]!.tff});
     sent++;
    }
   }finally{release(held);}
  };
  return {
   held:()=>[],
   step(port,wanted):VideoRateActivation<F>{
    if(queue.length)return {kind:'frame',output:queue.shift()!};
    if(status===null){
     for(let held=port.take();held;held=port.take()){
      if(held.pts!==NOPTS)current=held.pts;
      filterFrame(held);
      if(queue.length)return {kind:'frame',output:queue.shift()!};
     }
     const acknowledged=port.acknowledge();
     if(!acknowledged)return wanted?{kind:'request'}:{kind:'not-ready'};
     status=acknowledged.status;if(acknowledged.pts!==null)current=acknowledged.pts;
    }
    return {kind:'status',status,pts:current===null?null:rescaleQRounding(current,input.timeBase,clock.timeBase,AV_ROUND_NEAR_INF)};
   }
  };
 });
}
/** setparams field_mode: -1 auto, 0 bff, 1 tff, 2 prog. */
export type FieldMode=-1|0|1|2;
/**
 * A same-clock filter under the default activate whose filter_frame passes each frame on, possibly changed: setparams and
 * setfield (field flags only: the colour properties are carried by no frame here) and fieldorder (the line shift, in place
 * when the frame is writable there, or a fresh frame otherwise). The input status reaches the output with the current pts.
 */
function createPassConverter<F>(filter:string,options:VideoRateConverterOptions<F>,transform:(held:BufferedFrame<F>)=>VideoRateOutput<F>):BufferedRateConverter<F>{
 return createBufferedRateConverter<F>(filter,options,fieldScalarBytes,release=>{
  const forwarded:BufferedFrame<F>[]=[];let status:number|null=null,current:bigint|null=null;
  return {
   held:()=>[...forwarded],
   step(port,wanted):VideoRateActivation<F>{
    for(const held of forwarded.splice(0))release(held);
    if(status===null){
     const held=port.take();
     if(held){
      if(held.pts!==NOPTS)current=held.pts;
      const out=transform(held);
      if(out.generated)release(held);else forwarded.push(held);
      return {kind:'frame',output:out};
     }
     const acknowledged=port.acknowledge();
     if(!acknowledged)return wanted?{kind:'request'}:{kind:'not-ready'};
     status=acknowledged.status;if(acknowledged.pts!==null)current=acknowledged.pts;
    }
    return {kind:'status',status,pts:current};
   }
  };
 });
}
/** vf_setparams.c filter_frame's field part: prog clears AV_FRAME_FLAG_INTERLACED, bff and tff set it and the top-field flag. */
export function createSetparamsConverter<F>(filter:string,mode:FieldMode,options:VideoRateConverterOptions<F>={}):BufferedRateConverter<F>{
 return createPassConverter<F>(filter,options,held=>{
  const base={frame:held.frame,pts:held.pts,duration:null};
  if(mode===2)return {...base,interlaced:false};
  if(mode===-1)return base;
  return {...base,interlaced:true,topFieldFirst:mode===1};
 });
}
/** vf_fieldorder.c filter_frame: progressive frames and frames already in the requested order pass unchanged. */
export function createFieldorderConverter<F>(dstTff:boolean,writable:boolean,options:VideoRateConverterOptions<F>={}):BufferedRateConverter<F>{
 const {video,maxFrameBytes,interlaced,tff}=accessors('fieldorder',options);
 return createPassConverter<F>('fieldorder',options,held=>{
  if(!interlaced(held.frame)||tff(held.frame)===dstTff)return {frame:held.frame,pts:held.pts,duration:null};
  return {generated:shiftFieldOrder(video(held.frame),dstTff,writable,maxFrameBytes),pts:held.pts,duration:held.duration,interlaced:true,topFieldFirst:dstTff};
 });
}
