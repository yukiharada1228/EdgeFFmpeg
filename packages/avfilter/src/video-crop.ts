// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_crop.c (config_input's chroma shifts and max pixel steps, filter_frame's
// plane pointer offsets). See ../NOTICE-CROP.
import {pixelLayout,snapshotFrameMetadata,videoStoragePixelFormat} from '@edge-ffmpeg/avutil';
import type {PixelLayout,VideoFrameData} from '@edge-ffmpeg/avutil';
export class VideoCropError extends Error {}
/** The storage layouts crop frames run in on every path: 8-bit planar YUV, gray, nv12/nv21, the six packed RGB formats, gbrp and pal8. */
export const cropExecutableFormats:readonly string[]=Object.freeze(['yuv420p','yuv422p','yuv444p','yuva420p','gray','nv12','nv21','rgb24','bgr24','argb','rgba','abgr','bgra','gbrp','pal8','yuv420p10le','yuv422p10le','yuv444p10le','yuv420p16le','gray10le','gray16le','p010le']);
/** log2_chroma_w and log2_chroma_h of the pixel descriptor (0 for every layout without subsampled chroma). */
export function cropChromaShift(format:string):{readonly w:number;readonly h:number}{
 switch(format){case 'yuv420p':case 'yuva420p':case 'nv12':case 'nv21':case 'yuv420p10le':case 'yuv420p16le':case 'p010le':return {w:1,h:1};case 'yuv422p':case 'yuv422p10le':return {w:1,h:0};default:return {w:0,h:0};}
}
export interface CropPlaneRegion {readonly start:number;readonly storage:Uint8Array;readonly stride:number}
/**
 * filter_frame's data pointer offsets in bytes and rows: y * linesize + x * max_step on planes 0 and 3, (y >> vsub) * linesize +
 * ((x * max_step) >> hsub) on chroma planes 1 and 2; null for the pal8 palette, which is passed unchanged.
 */
export function cropPlaneOffsets(input:PixelLayout,output:PixelLayout,x:number,y:number):({readonly column:number;readonly row:number}|null)[]{
 const shift=cropChromaShift(input.pixelFormat);
 return output.planes.map((_plane,i)=>{
  if(input.pixelFormat==='pal8'&&i===1)return null;
  const step=input.planes[i]!.rowBytes/input.planes[i]!.width,chroma=i>0&&i<3;
  return {column:chroma?(x*step)>>shift.w:x*step,row:chroma?y>>shift.h:y};
 });
}
/**
 * Whether every output plane row lies inside the visible input plane. It does not for odd x with exact=1 on nv12/nv21, where
 * the interleaved chroma row starts one byte in and its last byte is read from the line padding, whose content Native does not define.
 */
export function cropRectangleFits(input:PixelLayout,output:PixelLayout,x:number,y:number):boolean{
 return cropPlaneOffsets(input,output,x,y).every((offset,i)=>!offset||offset.column+output.planes[i]!.rowBytes<=input.planes[i]!.rowBytes&&offset.row+output.planes[i]!.height<=input.planes[i]!.height);
}
/** The data pointers of filter_frame on given planes; each region must hold the output plane. */
export function cropPlaneRegions(input:PixelLayout,output:PixelLayout,planes:readonly Uint8Array[],linesizes:readonly number[],x:number,y:number):CropPlaneRegion[]{
 const offsets=cropPlaneOffsets(input,output,x,y);
 return output.planes.map((plane,i)=>{
  const offset=offsets[i],stride=linesizes[i]!,storage=planes[i]!;
  if(!offset)return {start:0,storage,stride};
  const start=offset.row*stride+offset.column;
  if(start<0||start+(plane.height-1)*stride+plane.rowBytes>storage.byteLength)throw new Error('Crop exceeds available plane storage');
  return {start,storage,stride};
 });
}
export const cropPaddingRefusal='crop rectangles whose chroma rows reach into the line padding (odd x with exact=1 on nv12/nv21) are not implemented';
export interface CropRectangle {readonly x:number;readonly y:number;readonly width:number;readonly height:number}
/**
 * Copies the crop rectangle of a frame into owned tight planes (Native moves the data pointers; the bytes are the same).
 * The output and the input plane storage are bounded by maxFrameBytes, the AbortSignal is checked on every row and the
 * input is never mutated.
 */
export function cropVideoFrame(frame:VideoFrameData,rect:CropRectangle,options:{readonly maxFrameBytes:number;readonly signal?:AbortSignal}):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1)throw new VideoCropError('Invalid crop frame budget');
 let input:PixelLayout;try{input=pixelLayout(videoStoragePixelFormat(frame.pixelFormat),frame.width,frame.height);}catch{throw new VideoCropError(`Crop pixel format ${String(frame.pixelFormat)} is not implemented`);}
 if(!cropExecutableFormats.includes(input.pixelFormat))throw new VideoCropError(`Crop pixel format ${frame.pixelFormat} is not implemented`);
 const {x,y,width,height}=rect;
 if(![x,y,width,height].every(Number.isSafeInteger)||x<0||y<0||width<1||height<1||x+width>frame.width||y+height>frame.height)throw new VideoCropError('Crop rectangle exceeds the frame');
 const output=pixelLayout(input.pixelFormat,width,height);
 if(output.bytes>maxFrameBytes)throw new VideoCropError('Crop frame exceeds allocation limit');
 if(!Array.isArray(frame.planes)||!Array.isArray(frame.linesizes)||frame.planes.length!==input.planes.length||frame.linesizes.length!==input.planes.length)throw new VideoCropError('Invalid crop plane count');
 let resident=0n;
 for(const [index,plane]of input.planes.entries()){
  const data=frame.planes[index],stride=frame.linesizes[index];
  if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(data.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new VideoCropError('Invalid crop plane stride or storage');
  resident+=BigInt(data.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new VideoCropError('Crop input plane storage exceeds allocation limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new VideoCropError('Invalid crop timestamp time base');
 if(!cropRectangleFits(input,output,x,y))throw new VideoCropError(cropPaddingRefusal);
 const regions=cropPlaneRegions(input,output,frame.planes,frame.linesizes,x,y),data=new Uint8Array(output.bytes);
 for(const [index,plane]of output.planes.entries()){
  const region=regions[index]!;
  for(let row=0;row<plane.height;row++){signal?.throwIfAborted();const start=region.start+row*region.stride;data.set(region.storage.subarray(start,start+plane.rowBytes),plane.offset+row*plane.rowBytes);}
 }
 return {width,height,pixelFormat:input.pixelFormat,planes:output.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:output.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:snapshotFrameMetadata(frame.metadata)};
}
/** libavutil/eval.c constants and functions every expression knows besides the filter's variables. */
const evalConstants=['E','PI','PHI','QP2LAMBDA'];
const evalFunctions=['sinh','cosh','tanh','sin','cos','tan','atan','asin','acos','exp','log','abs','time','squish','gauss','mod','max','min','eq','gte','gt','lte','lt',
 'ld','isnan','isinf','st','while','taylor','root','floor','ceil','trunc','round','sqrt','not','pow','print','random','randomi','hypot','gcd','if','ifnot','bitand','bitor',
 'between','clip','atan2','lerp','sgn'];
/** av_strtod's SI postfix letters with a nonzero exponent (plus the separate 'B' and 'dB' forms handled below). */
const siPostfix=new Set('yzafpnumcdhkKMGTPEZY');
const isDigit=(c:string|undefined)=>c!==undefined&&c>='0'&&c<='9';
const isIdentStart=(c:string|undefined)=>c!==undefined&&/[A-Za-z_]/.test(c);
const isIdentChar=(c:string|undefined)=>c!==undefined&&/[A-Za-z0-9_]/.test(c);
const numberEnd=/^(?:0[xX][0-9a-fA-F]+|(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)/;
/** av_strtod: the numeric literal plus its postfixes — 'dB', one SI letter with an optional 'i', then an optional 'B'. */
function scanNumber(text:string,pos:number):number{
 const match=numberEnd.exec(text.slice(pos));if(!match)return pos;
 let end=pos+match[0].length;
 if(text.startsWith('dB',end))end+=2;
 else if(siPostfix.has(text[end]!)){end++;if(text[end]==='i')end++;}
 if(text[end]==='B')end++;
 return end;
}
/**
 * parse_primary's failure on the first name that is neither a crop variable nor an eval.c constant nor a known function.
 * eval.c tries av_strtod first (hex, decimal, exponent, SI/dB/B postfixes), then strmatch's the constants as prefixes,
 * then strchr's the rest for '(': without one the name is an "Undefined constant or missing '('" error, with one the
 * leading name must be a known function or it is an "Unknown function" error. Returns null when every name is known.
 */
export function cropUndefinedName(text:string,variables:readonly string[]):{readonly names:readonly string[];readonly message:string}|null{
 const known=[...variables,...evalConstants];
 for(let i=0;i<text.length;){
  const c=text[i]!;
  if(isDigit(c)||(c==='.'&&isDigit(text[i+1]))){i=scanNumber(text,i);continue;}
  if(isIdentStart(c)){
   const matched=known.find(name=>text.startsWith(name,i)&&!isIdentChar(text[i+name.length]));
   if(matched){i+=matched.length;continue;}
   const start=i;while(isIdentChar(text[i]))i++;
   const name=text.slice(start,i),rest=text.slice(start);
   if(!text.includes('(',i))return {names:[name],message:`Undefined constant or missing '(' in '${rest}'`};
   if(!evalFunctions.includes(name))return {names:[name],message:`Unknown function in '${rest}'`};
   continue;
  }
  i++;
 }
 return null;
}
