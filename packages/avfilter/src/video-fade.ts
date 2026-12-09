// SPDX-License-Identifier: LGPL-2.1-or-later
// Black video fade adapted from pinned FFmpeg libavfilter/vf_fade.c (init, query_formats, studio_level_pix_fmts,
// config_input, filter_slice_luma, filter_slice_chroma, filter_slice_alpha and filter_frame). See ../NOTICE-FADE.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {rescaleMicroseconds} from './frame-trim.js';
/** Parsed fade_options of a black fade: start_time and duration in AV_TIME_BASE microseconds. */
export interface VideoFadeSettings {readonly type:'in'|'out';readonly startFrame:number;readonly nbFrames:number;readonly alpha:boolean;readonly startTime:bigint;readonly duration:bigint}
/** query_formats pix_fmts (black fade, alpha off), in the pinned build's order, with the native-endian names. */
export const fadePixelFormats:readonly string[]=Object.freeze(('yuv444p yuv422p yuv420p yuv411p yuv410p yuvj444p yuvj422p yuvj420p yuv440p yuvj440p yuva420p yuva422p yuva444p '+
 'rgb24 bgr24 argb abgr rgba bgra gbrp gbrap yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv444p10le yuv420p12le yuv422p12le yuv444p12le yuv440p12le '+
 'yuv420p14le yuv422p14le yuv444p14le yuv420p16le yuv422p16le yuv444p16le yuva420p9le yuva422p9le yuva444p9le yuva420p10le yuva422p10le yuva444p10le '+
 'yuva422p12le yuva444p12le yuva420p16le yuva422p16le yuva444p16le').split(' '));
/** query_formats pix_fmts_alpha (black fade, alpha on). */
export const fadeAlphaPixelFormats:readonly string[]=Object.freeze(('yuva420p yuva422p yuva444p yuva420p9le yuva422p9le yuva444p9le yuva420p10le yuva422p10le yuva444p10le '+
 'yuva422p12le yuva444p12le yuva420p16le yuva422p16le yuva444p16le argb abgr rgba bgra gbrap').split(' '));
/** The eight-bit layouts executed here: plane count, chroma shifts, packed bytes per pixel and the packed alpha byte. */
interface FadeFormat {readonly rgb:boolean;readonly planar:boolean;readonly hsub:number;readonly vsub:number;readonly bpp:number;readonly alpha:number|null;readonly studio:boolean}
const yuv=(hsub:number,vsub:number,studio:boolean,alpha:boolean):FadeFormat=>({rgb:false,planar:true,hsub,vsub,bpp:1,alpha:alpha?3:null,studio});
const packed=(bpp:number,alpha:number|null):FadeFormat=>({rgb:true,planar:false,hsub:0,vsub:0,bpp,alpha,studio:false});
const formats:Readonly<Record<string,FadeFormat>>=Object.freeze({
 yuv420p:yuv(1,1,true,false),yuv422p:yuv(1,0,true,false),yuv444p:yuv(0,0,true,false),yuva420p:yuv(1,1,false,true),
 rgb24:packed(3,null),bgr24:packed(3,null),argb:packed(4,0),abgr:packed(4,0),rgba:packed(4,3),bgra:packed(4,3),
 gbrp:{rgb:true,planar:true,hsub:0,vsub:0,bpp:1,alpha:null,studio:false}
});
/** Negotiated formats with frames here; every other fade format (depths above 8, yuv411p/410p/440p, yuvj*, gbrap, yuva422p/444p) is refused. */
export const fadeExecutableFormats:readonly string[]=Object.freeze(Object.keys(formats));
const UINT16_MAX=65535n,NOPTS=-(1n<<63n);
const WAITING=0,FADING=1,DONE=2;
/** av_clip_uint16 on an int. */
const clipUint16=(value:number)=>value&~0xffff?(~value>>31)&0xffff:value;
/** fade_per_frame, nb_frames, duration_pts and start_time_pts as init and config_input leave them for this link time base. */
export function configureFade(settings:VideoFadeSettings,timeBase:Rational){
 // init: fade_per_frame before a nonzero duration zeroes nb_frames.
 const fadePerFrame=Math.trunc(65536/settings.nbFrames),nbFrames=settings.duration!==0n?0:settings.nbFrames;
 const durationPts=settings.duration!==0n?BigInt.asUintN(64,rescaleMicroseconds(settings.duration,timeBase)):0n;
 const startTimePts=settings.startTime!==0n?BigInt.asUintN(64,rescaleMicroseconds(settings.startTime,timeBase)):0n;
 return Object.freeze({fadePerFrame,nbFrames,durationPts,startTimePts});
}
/** filter_frame's fade state for one instance: the factor of each arriving frame (0 to 65535, inverted for fade out). */
export function createFadeState(settings:VideoFadeSettings,timeBase:Rational){
 const configured=configureFade(settings,timeBase);
 let state=WAITING,count=0n,startFrame=BigInt(settings.startFrame),startTimePts=configured.startTimePts;
 const {fadePerFrame,nbFrames,durationPts}=configured;
 return {
  /** One frame with this pts (null is AV_NOPTS_VALUE); inl->frame_count_out is the number of earlier frames. */
  factor(pts:bigint|null):number{
   // frame->pts (int64) meets the uint64 start and duration in unsigned arithmetic.
   const unsigned=BigInt.asUintN(64,pts??NOPTS);let factor=0;
   if(state===WAITING){
    factor=0;
    if(unsigned>=startTimePts&&count>=startFrame){
     state=FADING;
     if(startTimePts===0n&&startFrame!==0n)startTimePts=unsigned;
     if(startTimePts!==0n&&startFrame===0n)startFrame=BigInt.asIntN(32,count);
    }
   }
   if(state===FADING){
    if(durationPts===0n){
     factor=Number(BigInt.asIntN(32,(count-startFrame)*BigInt(fadePerFrame)));
     // start_frame + nb_frames is an int sum that the pinned build evaluates without wrapping (beyond INT_MAX the fade never ends).
     if(count>startFrame+BigInt(nbFrames))state=DONE;
    }else{
     factor=Number(BigInt.asIntN(32,BigInt.asUintN(64,BigInt.asUintN(64,unsigned-startTimePts)*UINT16_MAX)/durationPts));
     if(unsigned>BigInt.asUintN(64,startTimePts+durationPts))state=DONE;
    }
   }
   if(state===DONE)factor=65535;
   factor=clipUint16(factor);
   if(settings.type==='out')factor=65535-factor;
   count++;
   return factor;
  },
  get frames(){return count;}
 };
}
/** Bytes of the per-instance state: the state word, frame_count_out, the latched start frame and start time. */
export const fadeStateBytes=32;
/**
 * filter_frame's kernels on a copy of the frame (NEEDS_WRITABLE), for one factor below 65535. alpha is the requested option;
 * config_input keeps it only on formats with alpha. Black fades only: filter_slice_alpha, or filter_slice_luma on Y or every
 * RGB byte (packed alpha bytes included) and filter_slice_chroma on U and V.
 */
export function fadeVideoFrame(frame:VideoFrameData,factor:number,alpha:boolean,options:{readonly maxFrameBytes:number}):VideoFrameData{
 const format=formats[frame.pixelFormat];if(!format)throw new Error(`fade pixel format ${frame.pixelFormat} is not implemented`);
 if(!Number.isInteger(factor)||factor<0||factor>65535)throw new Error('Invalid fade factor');
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);if(layout.bytes>options.maxFrameBytes)throw new Error('Fade frame exceeds byte budget');
 if(frame.planes.length!==layout.planes.length)throw new Error('Fade frame plane count mismatch');
 const planes=frame.planes.map(plane=>plane.slice()),alphaOn=alpha&&format.alpha!==null;
 // studio_level_pix_fmts: black 16 for the non-alpha eight-bit YUV planes; black_level_scaled adds 0.5 in 16.16.
 const blackLevel=format.studio&&!alphaOn?16:0,scaled=(blackLevel<<16)+32768;
 // unsigned int arithmetic: ((p - black_level) * factor + black_level_scaled) >> 16, stored as uint8.
 const luma=(plane:Uint8Array,stride:number,rows:number,start:number,count:number,step:number)=>{for(let y=0;y<rows;y++){let at=y*stride+start;for(let x=0;x<count;x++,at+=step)plane[at]=((Math.imul(plane[at]!-blackLevel,factor)+scaled)>>>0)>>>16;}};
 if(alphaOn){
  const plane=format.planar?3:0;luma(planes[plane]!,frame.linesizes[plane]!,frame.height,format.planar?0:format.alpha!,frame.width,format.planar?1:4);
 }else{
  for(let k=0;k<(format.planar&&format.rgb?3:1);k++)luma(planes[k]!,frame.linesizes[k]!,frame.height,0,frame.width*format.bpp,1);
  if(!format.rgb){
   const width=-((-frame.width)>>format.hsub),height=Math.min(-((-frame.height)>>format.vsub),frame.height);
   for(let k=1;k<3;k++){const plane=planes[k]!,stride=frame.linesizes[k]!;for(let y=0;y<height;y++){let at=y*stride;for(let x=0;x<width;x++,at++)plane[at]=((plane[at]!-128)*factor+8421367)>>16;}}
  }
 }
 return {...frame,planes,linesizes:[...frame.linesizes],metadata:{...frame.metadata}};
}
