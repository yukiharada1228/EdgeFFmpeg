// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_dblur.c. See ../../NOTICE-DBLUR.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterIntegerOption} from '../activation/integer-option.js';
import {filterFloatOption} from './options.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
export type DblurStep={readonly name:'dblur';readonly angle:number;readonly radius:number;readonly planes:number};
/** The pinned pix_fmts in declared order (native-endian names): planar YUV/YUVA with yuvj, GBRP/GBRAP and gray at every
 * depth, plus the f32 layouts. A negotiated format outside the executable table is refused at plan time. */
export const dblurPixelFormats:readonly string[]=Object.freeze('yuva444p yuv444p yuv440p yuvj444p yuvj440p yuva422p yuv422p yuva420p yuv420p yuvj422p yuvj420p yuvj411p yuv411p yuv410p yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv444p10le yuv420p12le yuv422p12le yuv444p12le yuv440p12le yuv420p14le yuv422p14le yuv444p14le yuv420p16le yuv422p16le yuv444p16le yuva420p9le yuva422p9le yuva444p9le yuva420p10le yuva422p10le yuva444p10le yuva422p12le yuva444p12le yuva420p16le yuva422p16le yuva444p16le gbrp gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gbrap gbrap10le gbrap12le gbrap16le gray gray9le gray10le gray12le gray14le gray16le grayf32le gbrpf32le gbrapf32le'.split(' '));
/** The eight-bit members with frame storage here. */
const executable:readonly string[]=Object.freeze(dblurPixelFormats.filter(executableFormat));
const ranges={angle:{min:0,max:360,defaultValue:45},radius:{min:0,max:8192,defaultValue:5},planes:{min:0,max:15,defaultValue:15}} as const;
/** angle and radius are AV_OPT_TYPE_FLOAT, planes is AV_OPT_TYPE_INT; declaration order is also the shorthand order. */
export function parseDblurOptions(options:string|null):DblurStep{
 const values={angle:45,radius:5,planes:15};
 for(const option of filterOptions(options,['angle','radius','planes'])){
  if(option.key==='angle'||option.key==='radius')values[option.key]=filterFloatOption(option.value,ranges[option.key],`dblur ${option.key}`);
  else if(option.key==='planes'){try{values.planes=filterIntegerOption(option.value,ranges.planes);}catch(error){throw new VideoFilterParseError(`Invalid dblur planes: ${(error as Error).message}`);}}
  else if(option.key==='enable')throw new VideoFilterParseError('Dblur timeline expressions are not implemented');
  else throw new VideoFilterParseError('Unsupported dblur option');
 }
 return Object.freeze({name:'dblur',...values});
}
const f=Math.fround;
/** lrintf: round half to even; NaN has no defined native result and maps to 0 here. */
const lrintf=(value:number)=>{if(Number.isNaN(value))return 0;const floor=Math.floor(value),diff=value-floor;return diff>0.5||diff===0.5&&floor%2!==0?floor+1:floor;};
/** av_clip_uint8 of an integer: anything outside 0..255 saturates. */
const clip8=(value:number)=>value<0?0:value>255?255:value;
interface Coefficients{readonly b0:number;readonly b1:number;readonly q:number;readonly c:number;readonly r3:number}
/** set_params with every C float operation rounded to float32. cosf/sinf/sqrtf map to fround(Math.*) of the float32
 * input; fabsf is exact. */
const setParams=(angle:number,radius:number):Coefficients=>{
 const a=f(angle*Math.PI/180),mu=f(Math.cos(a)),nu=f(Math.sin(a)),r=radius;
 const mr=f(mu*r),nr=f(nu*r),r1=f(mr*mr),r2=f(nr*nr),r3n=f(f(f(mu*nu)*r)*r);
 const w1=f(Math.sqrt(f(0.25+r1))),w2=f(Math.sqrt(f(0.25+r2))),a0=f(f(f(w1+0.5)*f(w2+0.5))-Math.abs(r3n));
 const a1=f(f(0.5+w2)-a0),a2=f(f(0.5+w1)-a0),a3=f(f(a0-w1)-w2);
 return Object.freeze({b0:f(1/a0),b1:f(-a2/a0),q:f(-a1/a0),c:f(-a3/a0),r3:r3n});
};
/** filter_horizontally: forward and backward recursive passes over the float32 buffer, stride = plane width. */
const filterHorizontally=(buf:Float32Array,width:number,height:number,{b0,b1,q,c,r3}:Coefficients)=>{
 const at=(y:number,x:number)=>y*width+x;
 if(r3>0){
  for(let y=1;y<height;y++){
   let g=f(f(q*buf[at(y,0)]!)+f(c*buf[at(y,0)]!));
   for(let x=0;x<width;x++){const cur=at(y,x),up=at(y-1,x),nv=f(f(f(b0*buf[cur]!)+f(b1*buf[up]!))+g);buf[cur]=nv;g=f(f(q*nv)+f(c*buf[up]!));}
  }
  for(let y=height-2;y>=0;y--){
   let g=f(f(q*buf[at(y,width-1)]!)+f(c*buf[at(y,width-1)]!));
   for(let x=width-1;x>=0;x--){const cur=at(y,x),down=at(y+1,x),nv=f(f(f(b0*buf[cur]!)+f(b1*buf[down]!))+g);buf[cur]=nv;g=f(f(q*nv)+f(c*buf[down]!));}
  }
 }else{
  for(let y=1;y<height;y++){
   let g=f(f(q*buf[at(y,width-1)]!)+f(c*buf[at(y,width-1)]!));
   for(let x=width-1;x>=0;x--){const cur=at(y,x),up=at(y-1,x),nv=f(f(f(b0*buf[cur]!)+f(b1*buf[up]!))+g);buf[cur]=nv;g=f(f(q*nv)+f(c*buf[up]!));}
  }
  for(let y=height-2;y>=0;y--){
   let g=f(f(q*buf[at(y,0)]!)+f(c*buf[at(y,0)]!));
   for(let x=0;x<width;x++){const cur=at(y,x),down=at(y+1,x),nv=f(f(f(b0*buf[cur]!)+f(b1*buf[down]!))+g);buf[cur]=nv;g=f(f(q*nv)+f(c*buf[down]!));}
  }
 }
};
/** vf_dblur depth-8 path: sample -> float buffer -> IIR -> lrintf/clip back, per plane under the planes bitmask. */
export function dblurVideoFrame(frame:VideoFrameData,step:DblurStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const {angle,radius,planes}=step;
 if(!Number.isFinite(angle)||!Number.isFinite(radius)||!Number.isInteger(planes)||angle<0||angle>360||radius<0||radius>8192||planes<0||planes>15)throw new Error('Invalid dblur settings');
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);if(!executable.includes(layout.pixelFormat))throw new Error('Dblur pixel format is not supported');
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Dblur frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid dblur plane count');
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index];
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(input.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error('Invalid dblur plane stride or storage');
  resident+=BigInt(input.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new Error('Dblur input plane storage exceeds allocation limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid dblur timestamp time base');
 const coefficients=setParams(angle,radius),buffer=new Float32Array(Math.max(...layout.planes.map(plane=>plane.width*plane.height))),data=new Uint8Array(layout.bytes);
 for(const [index,plane]of layout.planes.entries()){
  signal?.throwIfAborted();
  const input=frame.planes[index]!,stride=frame.linesizes[index]!,target=data.subarray(plane.offset,plane.offset+plane.bytes);
  if(((planes>>index)&1)===0){for(let y=0;y<plane.height;y++)target.set(input.subarray(y*stride,y*stride+plane.rowBytes),y*plane.rowBytes);continue;}
  const {width,height}=plane;
  for(let y=0;y<height;y++){const row=y*width;for(let x=0;x<width;x++)buffer[row+x]=input[y*stride+x]!;}
  filterHorizontally(buffer.subarray(0,width*height),width,height,coefficients);
  for(let y=0;y<height;y++){const row=y*width,out=y*plane.rowBytes;for(let x=0;x<width;x++)target[out+x]=clip8(lrintf(buffer[row+x]!));}
 }
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/** enable= timelines and runtime commands are refused: the descriptor sets neither timeline nor geometryCommands. */
export const dblurOperator=defineVideoOperator<DblurStep>({name:'dblur',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['format=yuv420p,dblur','format=yuv422p,dblur=30:8:7','format=yuva420p,dblur=radius=10:planes=5','format=gray,dblur=angle=90'],
 parse:(token:FilterToken)=>singlePad(parseDblurOptions(token.options)),
 formats:()=>dblurPixelFormats,
 frame:(frame,step,options)=>dblurVideoFrame(frame,step,options)});
