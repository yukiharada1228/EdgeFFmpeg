// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_unsharp.c (set_filter_param, init, pix_fmts, init_filter_param, config_input,
// DEF_UNSHARP_SLICE_FUNC(unsharp_slice, 8), apply_unsharp, filter_frame). See ../NOTICE-UNSHARP.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
export class VideoUnsharpError extends Error {}
/** UnsharpFilterParam after set_filter_param: amount is (int)(float amount * 65536.0). */
export interface UnsharpParam {readonly msizeX:number;readonly msizeY:number;readonly amount:number;readonly stepsX:number;readonly stepsY:number;readonly scalebits:number;readonly halfscale:number}
export interface UnsharpSettings {readonly luma:UnsharpParam;readonly chroma:UnsharpParam;readonly alpha:UnsharpParam}
/** MAX_SCALEBITS of vf_unsharp.c. */
export const unsharpMaxScalebits=25;
/** MAX_MATRIX_SIZE - 1: the sr entries init_filter_param allocates per thread. */
const srEntries=62;
/**
 * The pinned pix_fmts in declared order (native-endian names). Frames run only in the certified eight-bit layouts below
 * (and legacy yuvj sources on linear chains, which share their storage); every other negotiated format is refused before output.
 */
export const unsharpPixelFormats:readonly string[]=Object.freeze(('yuva420p yuva422p yuva444p yuva444p9le yuva444p10le yuva444p12le yuva444p16le yuva422p9le yuva422p10le yuva422p12le yuva422p16le '+
 'yuva420p9le yuva420p10le yuva420p16le yuv420p yuv422p yuv444p yuv410p yuv411p yuv440p yuvj420p yuvj422p yuv420p9le yuv422p9le yuv444p9le '+
 'yuv420p10le yuv422p10le yuv444p10le yuv440p10le yuv420p12le yuv422p12le yuv444p12le yuv440p12le yuv420p16le yuv422p16le yuv444p16le yuvj444p yuvj440p').split(' '));
export const unsharpExecutableFormats:readonly string[]=Object.freeze(['yuv420p','yuv422p','yuv444p','yuva420p']);
/**
 * set_filter_param: amount = fround(a) * 65536.0 truncated to int, steps = msize / 2, scalebits = (steps_x + steps_y) * 2 and
 * halfscale = 1 << (scalebits - 1). Returns the scalebits failure message instead of throwing so the caller keeps Native's order.
 */
export function unsharpParam(msizeX:number,msizeY:number,amount:number):UnsharpParam{
 if(!Number.isInteger(msizeX)||!Number.isInteger(msizeY)||msizeX<3||msizeX>23||msizeY<3||msizeY>23||!Number.isFinite(amount)||amount<-2||amount>5)throw new VideoUnsharpError('Invalid unsharp matrix size or amount');
 const stepsX=msizeX>>1,stepsY=msizeY>>1,scalebits=(stepsX+stepsY)*2;
 return Object.freeze({msizeX,msizeY,amount:Math.trunc(Math.fround(amount)*65536)|0,stepsX,stepsY,scalebits,halfscale:scalebits<=31?2**(scalebits-1):0});
}
/** One output sample: src + (int32)(((int64)(src - ((tmp1 + halfscale) >> scalebits)) * amount) >> 16), clipped to 8 bits.
 * tmp1 is the uint32 sum of the (2 * steps_x + 1) x (2 * steps_y + 1) binomial window, whose weights add up to 1 << scalebits,
 * so the blurred value is 0..255, |src - blurred| <= 255 and |amount| <= 5 * 65536: the product stays below 2^27 and
 * Math.imul with an arithmetic shift is the exact int64 product and shift. */
export function unsharpSample(src:number,tmp1:number,param:Pick<UnsharpParam,'amount'|'scalebits'|'halfscale'>):number{
 const blurred=((tmp1+param.halfscale)>>>0)>>>param.scalebits,res=src+(Math.imul(src-blurred,param.amount)>>16);
 return res<0?0:res>255?255:res;
}
/** init_filter_param's sc rows (2 * steps_y rows of width + 2 * steps_x uint32) and sr (62 uint32) for one thread. */
export function unsharpParamStateBytes(param:UnsharpParam,width:number):number{return 4*(2*param.stepsY*(width+2*param.stepsX)+srEntries);}
/** Workspace of one frame: luma and chroma parameters as config_input allocates them (alpha never is). */
export function unsharpStateBytes(settings:UnsharpSettings,pixelFormat:string,width:number,height:number):number{
 const layout=pixelLayout(pixelFormat,width,height);return unsharpParamStateBytes(settings.luma,layout.planes[0]!.width)+(layout.planes.length>1?unsharpParamStateBytes(settings.chroma,layout.planes[1]!.width):0);
}
type Failure=(message:string)=>Error;
/**
 * config_input in order: the luma and chroma even-size checks (Native EINVAL), then the refusals of what is not reproduced here:
 * uncertified formats, inputs shorter than 4 * luma steps_y rows (nb_threads is 0 and Native never writes the output buffer)
 * and a nonzero alpha amount on a format with alpha (Native never allocates alpha.sc and sr).
 */
export function configureUnsharp(settings:UnsharpSettings,pixelFormat:string,width:number,height:number,failures:{readonly native:Failure;readonly refusal:Failure}){
 for(const [type,param]of [['luma',settings.luma],['chroma',settings.chroma]] as const)if(!(param.msizeX&param.msizeY&1))throw failures.native(`Invalid even size for ${type} matrix size ${param.msizeX}x${param.msizeY}`);
 const layout=pixelLayout(pixelFormat,width,height);
 if(!unsharpExecutableFormats.includes(layout.pixelFormat))throw failures.refusal(`unsharp pixel format ${pixelFormat} is not implemented`);
 if(height<4*settings.luma.stepsY)throw failures.refusal(`unsharp on inputs shorter than 4*(ly/2)=${4*settings.luma.stepsY} rows is not implemented (Native runs no slice and leaves the output buffer unwritten)`);
 if(layout.planes.length===4&&settings.alpha.amount!==0)throw failures.refusal('unsharp with a nonzero alpha amount on a format with alpha is not implemented (Native has no alpha workspace)');
 return layout;
}
const checkParam=(param:UnsharpParam)=>{if(!param||![param.msizeX,param.msizeY,param.amount,param.stepsX,param.stepsY,param.scalebits,param.halfscale].every(Number.isSafeInteger)||param.stepsX!==param.msizeX>>1||param.stepsY!==param.msizeY>>1||param.scalebits!==(param.stepsX+param.stepsY)*2||param.scalebits>unsharpMaxScalebits||param.stepsX<1||param.stepsY<1||param.halfscale!==2**(param.scalebits-1)||param.amount< -131072||param.amount>327680)throw new VideoUnsharpError('Invalid unsharp settings');};
/** unsharp_slice_8 as one slice (jobnr 0 of 1): the result does not depend on the slice count because every slice warms its
 * accumulators over steps_y rows above it. sc and sr are this plane's zeroed workspace. */
function unsharpPlane(src:Uint8Array,stride:number,dst:Uint8Array,offset:number,width:number,height:number,param:UnsharpParam,sc:Uint32Array,sr:Uint32Array,signal:AbortSignal|undefined):void{
 const {stepsX,stepsY}=param,columns=width+2*stepsX;
 if(!param.amount){for(let y=0;y<height;y++){signal?.throwIfAborted();dst.set(src.subarray(y*stride,y*stride+width),offset+y*width);}return;}
 sc.fill(0,0,2*stepsY*columns);
 let row=0,row2=0;
 for(let y=-stepsY;y<stepsY+height;y++){
  signal?.throwIfAborted();
  if(y<height)row2=row;
  // memset clears 2 * steps_x - 1 entries; the last one only reaches sc column 0, which never produces output.
  sr.fill(0,0,2*stepsX-1);
  const base2=row2*stride,top=(row-stepsY)*stride,target=offset+(row-stepsY)*width-stepsX;
  for(let x=-stepsX;x<width+stepsX;x++){
   let tmp1=x<=0?src[base2]!:x>=width?src[base2+width-1]!:src[base2+x]!,tmp2:number;
   for(let z=0;z<stepsX*2;z+=2){tmp2=(sr[z]!+tmp1)>>>0;sr[z]=tmp1;tmp1=(sr[z+1]!+tmp2)>>>0;sr[z+1]=tmp2;}
   for(let z=0,at=x+stepsX;z<stepsY*2;z+=2,at+=2*columns){tmp2=(sc[at]!+tmp1)>>>0;sc[at]=tmp1;tmp1=(sc[at+columns]!+tmp2)>>>0;sc[at+columns]=tmp2;}
   if(x>=stepsX&&y>=stepsY)dst[target+x]=unsharpSample(src[top+x-stepsX]!,tmp1,param);
  }
  if(y>=0)row++;
 }
}
/** filter_frame: apply_unsharp into owned tight planes, luma with luma, U/V with chroma (AV_CEIL_RSHIFT sizes) and A with alpha. */
export function unsharpVideoFrame(frame:VideoFrameData,settings:UnsharpSettings,options:{readonly maxFrameBytes:number;readonly signal?:AbortSignal}):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 for(const param of [settings?.luma,settings?.chroma,settings?.alpha])checkParam(param!);
 const fail=(message:string)=>new VideoUnsharpError(message),layout=configureUnsharp(settings,frame.pixelFormat,frame.width,frame.height,{native:fail,refusal:fail});
 const params=[settings.luma,settings.chroma,settings.chroma,settings.alpha],state=unsharpStateBytes(settings,layout.pixelFormat,frame.width,frame.height);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new VideoUnsharpError('Unsharp frame exceeds allocation limit');
 if(state>maxFrameBytes)throw new VideoUnsharpError('Unsharp workspace exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new VideoUnsharpError('Invalid unsharp plane count');
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index];
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(input.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new VideoUnsharpError('Invalid unsharp plane stride or storage');
  resident+=BigInt(input.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new VideoUnsharpError('Unsharp input plane storage exceeds allocation limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new VideoUnsharpError('Invalid unsharp timestamp time base');
 const data=new Uint8Array(layout.bytes),sr=new Uint32Array(srEntries);
 let sc=new Uint32Array(0);
 for(const [index,plane]of layout.planes.entries()){
  const param=params[index]!,needed=2*param.stepsY*(plane.width+2*param.stepsX);
  if(param.amount&&sc.length<needed)sc=new Uint32Array(needed);
  unsharpPlane(frame.planes[index]!,frame.linesizes[index]!,data,plane.offset,plane.width,plane.height,param,sc,sr,signal);
 }
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
