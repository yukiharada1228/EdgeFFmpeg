// SPDX-License-Identifier: LGPL-2.1-or-later
// Frame rate conversion by blending adapted from pinned FFmpeg libavfilter/vf_framerate.c (get_scene_score,
// filter_slice, blend_frames, process_work_frame, config_input, activate, config_output, blend_frames8_c) and
// libavfilter/scene_sad.c (ff_scene_sad_c). Copyright (C) 2012 Mark Himsley; get_scene_score() Copyright (c) 2011
// Stefano Sabatini. See ../NOTICE-FRAMERATE.
import {pixelLayout,rescaleQRounding,rescaleRounding,reduceBoundedRational,videoStoragePixelFormat,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';
import type {Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {NOPTS,createBufferedRateConverter} from './video-frame-buffer.js';
import type {BufferedFrame,BufferedRateConverter} from './video-frame-buffer.js';
import type {VideoRateActivation,VideoRateClock,VideoRateConverterOptions} from './video-ops/descriptor.js';
import {sceneSad} from './video-detect.js';
export class VideoFramerateError extends Error {}
/** FRAMERATE_FLAG_SCD. */
export const FRAMERATE_FLAG_SCD=1;
export interface FramerateSettings {readonly fps:Rational;readonly interpStart:number;readonly interpEnd:number;readonly scene:number;readonly flags:number}
/** The eight-bit members of the pinned pix_fmts with frame storage here (vsub 1 for 4:2:0, else 0). */
export const framerateStorageFormats:readonly string[]=Object.freeze(['yuv420p','yuv422p','yuv444p']);
const vsubOf=(storage:string)=>storage==='yuv420p'?1:0;
const int64=(value:bigint)=>BigInt.asIntN(64,value);
const AV_LOG_WARNING=24;
/** config_output: dest_time_base = av_reduce(gcd(src.num * fps.num, src.den * fps.den), src.den * fps.num, INT_MAX). */
export function framerateClock(fps:Rational,input:VideoRateClock):VideoRateClock&{readonly exact:boolean}{
 const {num,den}=input.timeBase;
 if(!(num>0n&&den>0n&&num<=2147483647n&&den<=2147483647n))throw new VideoFramerateError('framerate on a link with an invalid time base is not implemented');
 if(!(fps.num>0n&&fps.den>0n))throw new VideoFramerateError('Invalid framerate output rate');
 let a=num*fps.num,b=den*fps.den;while(b){const r=a%b;a=b;b=r;}
 const reduced=reduceBoundedRational(a,den*fps.num);
 return Object.freeze({timeBase:Object.freeze({num:reduced.num,den:reduced.den}),frameRate:Object.freeze({num:fps.num,den:fps.den}),exact:reduced.exact});
}
/** Plan-time checks of the negotiated format and size: filter_slice blends rows [0, h >> vsub) of the chroma planes, so
 * with an odd height in 4:2:0 the last chroma row of a blended frame is left as uninitialised pool memory in Native. */
export function checkFramerateShape(format:string,width:number,height:number):void{
 const storage=videoStoragePixelFormat(format);
 if(!framerateStorageFormats.includes(storage))throw new VideoFramerateError(`framerate in pixel format ${format} is not implemented`);
 if(height%(1<<vsubOf(storage)))throw new VideoFramerateError(`framerate of ${format} frames with an odd height (${width}x${height}) is not implemented: Native leaves the last chroma row of blended frames uninitialised`);
}
const checked=(frame:VideoFrameData,maxFrameBytes:number)=>{
 const storage=videoStoragePixelFormat(frame.pixelFormat);checkFramerateShape(frame.pixelFormat,frame.width,frame.height);
 const layout=pixelLayout(storage,frame.width,frame.height);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new VideoFramerateError('framerate frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new VideoFramerateError('Invalid framerate plane count');
 for(const [index,plane]of layout.planes.entries()){const data=frame.planes[index],stride=frame.linesizes[index];
  if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||data.length<stride!*(plane.height-1)+plane.rowBytes)throw new VideoFramerateError('Invalid framerate plane stride or storage');}
 return layout;
};
/** blend_frames8_c over every plane: (src1 * factor1 + src2 * factor2 + 64) >> 7 with factor1 = 128 - factor2. */
export function framerateBlend(src1:VideoFrameData,src2:VideoFrameData,factor2:number,options:{readonly maxFrameBytes:number;readonly signal?:AbortSignal}):VideoFrameData{
 options.signal?.throwIfAborted();
 const layout=checked(src1,options.maxFrameBytes);checked(src2,options.maxFrameBytes);
 if(src2.pixelFormat!==src1.pixelFormat||src2.width!==src1.width||src2.height!==src1.height)throw new VideoFramerateError('framerate input frames differ in format or size');
 if(!Number.isInteger(factor2)||factor2<1||factor2>127)throw new VideoFramerateError('Invalid framerate blend factor');
 const factor1=128-factor2,data=new Uint8Array(layout.bytes);
 for(const [index,plane]of layout.planes.entries()){
  const a=src1.planes[index]!,as=src1.linesizes[index]!,b=src2.planes[index]!,bs=src2.linesizes[index]!,w=plane.rowBytes;
  for(let y=0;y<plane.height;y++){
   options.signal?.throwIfAborted();const o=plane.offset+y*w,ra=y*as,rb=y*bs;
   for(let x=0;x<w;x++)data[o+x]=(a[ra+x]!*factor1+b[rb+x]!*factor2+64)>>7;
  }
 }
 return {width:src1.width,height:src1.height,pixelFormat:src1.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:null,metadata:{...src1.metadata}};
}
/** get_scene_score: ff_scene_sad_c over plane 0 (width and height of the frame), mafd = sad * 100.0 / (w * h) / 256, the
 * score is av_clipf(FFMIN(mafd, |mafd - prev_mafd|), 0, 100) in float; frames of different sizes score 0 and keep prev_mafd. */
export function framerateSceneScore(crnt:VideoFrameData,next:VideoFrameData,previousMafd:number):{readonly score:number;readonly mafd:number}{
 if(crnt.width!==next.width||crnt.height!==next.height)return {score:0,mafd:previousMafd};
 const sad=sceneSad(crnt.planes[0]!,crnt.linesizes[0]!,next.planes[0]!,next.linesizes[0]!,crnt.width,crnt.height);
 const mafd=sad*100/(crnt.width*crnt.height)/256,diff=Math.abs(mafd-previousMafd),value=Math.fround(mafd>diff?diff:mafd);
 return {score:value<0?0:value>100?100:value,mafd};
}
/** f0, f1, pts0, pts1, delta, score, prev_mafd, flush, start_pts, n and the link's current pts. */
export const framerateScalarBytes=96;
/**
 * One vf_framerate instance (activate), run after FF_FILTER_FORWARD_STATUS_BACK. Frames without a pts or with the pts of
 * the current frame are dropped with Native's warnings; the others are rescaled to the output time base and become f1
 * (the previous f1 becomes f0). Output n has pts start_pts + av_rescale_q(n, 1/fps, dest_time_base) and is emitted while
 * it is below pts1 (below pts1 + delta once flushing): a clone of f1 or f0 outside the interpolation window (by the 1/128
 * and 1/256 positions against interp_start/interp_end), a blend of f0 and f1 with f0's properties when the scene score is
 * below the scene option, else a clone of the nearer frame. At EOF a lone frame is emitted once; the output status takes
 * the input link's current pts unchanged.
 */
export function createFramerateConverter<F>(settings:FramerateSettings,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):BufferedRateConverter<F>{
 if(!options.video)throw new Error('framerate converter needs the pixel data of pushed frames');
 const video=options.video,maxFrameBytes=options.maxFrameBytes,geometry=options.geometry;
 if(maxFrameBytes===undefined||!geometry)throw new Error('framerate converter needs the output geometry and a frame allocation bound');
 checkFramerateShape(geometry.format,geometry.width,geometry.height);
 const {timeBase:destTimeBase}=framerateClock(settings.fps,input),sourceTimeBase=input.timeBase,inverse={num:settings.fps.den,den:settings.fps.num};
 const instance=options.instance??'framerate',warn=(text:string)=>options.report?.log?.(instance,AV_LOG_WARNING,text);
 return createBufferedRateConverter<F>('framerate',options,framerateScalarBytes,release=>{
  let f0:BufferedFrame<F>|null=null,f1:BufferedFrame<F>|null=null,pts0=0n,pts1=0n,delta=0n,score=-1,previousMafd=0,flush=false,startPts=NOPTS,n=0n,current:bigint|null=null,status:number|null=null;
  const forwarded:BufferedFrame<F>[]=[];
  const drop=()=>{for(const held of forwarded.splice(0))release(held);};
  const clone=(held:BufferedFrame<F>,pts:bigint):VideoRateActivation<F>=>({kind:'frame',output:{frame:held.frame,pts,duration:null}});
  /** process_work_frame: an output activation, or null for 0. */
  const work=():VideoRateActivation<F>|null=>{
   if(!f1)return null;
   if(!f0&&!flush)return null;
   const workPts=int64(startPts+rescaleQRounding(n,inverse,destTimeBase,AV_ROUND_NEAR_INF));
   if(workPts>=pts1&&!flush)return null;
   let result:VideoRateActivation<F>;
   if(!f0){const held=f1;f1=null;forwarded.push(held);result=clone(held,workPts);}
   else{
    if(workPts>=int64(pts1+delta)&&flush)return null;
    const interpolate=rescaleRounding(int64(workPts-pts0),128n,delta,AV_ROUND_NEAR_INF),interpolate8=rescaleRounding(int64(workPts-pts0),256n,delta,AV_ROUND_NEAR_INF);
    if(interpolate>=128n||interpolate8>BigInt(settings.interpEnd))result=clone(f1,workPts);
    else if(interpolate<=0n||interpolate8<BigInt(settings.interpStart))result=clone(f0,workPts);
    else{
     let sceneScore=0;
     if(settings.flags&FRAMERATE_FLAG_SCD){
      if(score>=0)sceneScore=score;
      else{const scored=framerateSceneScore(video(f0.frame),video(f1.frame),previousMafd);previousMafd=scored.mafd;sceneScore=score=scored.score;}
     }
     if(sceneScore<settings.scene){
      const out=framerateBlend(video(f0.frame),video(f1.frame),Number(interpolate),{maxFrameBytes,...(options.signal?{signal:options.signal}:{})});
      result={kind:'frame',output:{generated:out,pts:workPts,duration:f0.duration}};
     }else result=clone(interpolate>64n?f1:f0,workPts);
    }
   }
   n++;
   return result;
  };
  return {
   held:()=>[...new Set([...(f0?[f0]:[]),...(f1?[f1]:[]),...forwarded])],
   step(port,wanted):VideoRateActivation<F>{
    drop();
    for(;;){
     const output=work();if(output)return output;
     let held=port.take();
     if(held){
      if(held.pts!==NOPTS)current=held.pts;
      if(options.interlaced?.(held.frame))warn('Interlaced frame found - the output will not be correct.\n');
      if(held.pts===NOPTS){warn('Ignoring frame without PTS.\n');release(held);held=null;}
     }
     let pts=0n;
     if(held){
      pts=rescaleQRounding(held.pts,sourceTimeBase,destTimeBase,AV_ROUND_NEAR_INF);
      if(f1&&pts===pts1){warn('Ignoring frame with same PTS.\n');release(held);held=null;}
     }
     if(held){
      if(f0)release(f0);
      f0=f1;pts0=pts1;f1=held;pts1=pts;delta=int64(pts1-pts0);score=-1;
      if(delta<0n){warn('PTS discontinuity.\n');startPts=pts1;n=0n;if(f0){release(f0);f0=null;}}
      if(startPts===NOPTS)startPts=pts1;
      continue;
     }
     if(status===null){const acknowledged=port.acknowledge();if(acknowledged){status=acknowledged.status;if(acknowledged.pts!==null)current=acknowledged.pts;}}
     if(status!==null){
      if(!flush){flush=true;continue;}
      return {kind:'status',status,pts:current};
     }
     return wanted?{kind:'request'}:{kind:'not-ready'};
    }
   }
  };
 });
}
