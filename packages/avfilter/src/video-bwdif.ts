// SPDX-License-Identifier: LGPL-2.1-or-later
// Deinterlacing adapted from pinned FFmpeg libavfilter/bwdifdsp.c (the C FILTER_INTRA, FILTER1, SPAT_CHECK, FILTER_LINE,
// FILTER_EDGE and FILTER2 macros of ff_bwdif_filter_intra_c, ff_bwdif_filter_line_c, ff_bwdif_filter_edge_c and their
// 16-bit twins, ff_bwdif_filter_line3_c) and libavfilter/vf_bwdif.c (filter_slice, filter, config_props) on the
// YADIFContext machinery of libavfilter/yadif_common.c. Copyright (C) 2016 Thomas Mundt, 2006-2011 Michael Niedermayer,
// 2010 James Darnley, 2012 British Broadcasting Corporation. See ../NOTICE-BWDIF.
import {pixelLayout,videoStoragePixelFormat} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import type {BufferedRateConverter} from './video-frame-buffer.js';
import {VideoFilterParseError} from './video-ops/descriptor.js';
import type {VideoRateClock} from './video-ops/descriptor.js';
import {createYadifCommonConverter,yadifStorageFormats} from './video-yadif.js';
import type {YadifConverterOptions,YadifDeint,YadifField,YadifParity} from './video-yadif.js';
/** bwdif_options: mode 0 send_frame, 1 send_field (the default); parity and deint as in yadif. */
export type BwdifMode=0|1;
export interface BwdifSettings {readonly mode:BwdifMode;readonly parity:YadifParity;readonly deint:YadifDeint}
/** The planar eight-bit storages here among vf_bwdif.c pix_fmts (the yuvj links store yuv420p, yuv422p and yuv444p). */
export const bwdifStorageFormats:readonly string[]=yadifStorageFormats;
type Samples=Uint8Array|Uint16Array;
// Weston 3 Field Deinterlacing coefficients (bwdifdsp.c), scaled by 1 << 13.
const lf0=4309,lf1=213,hf0=5570,hf1=3801,hf2=1016,sp0=5077,sp1=981;
const clip=(value:number,max:number)=>value<0?0:value>max?max:value;
/** FILTER_INTRA: the spatial four-tap interpolation of the first field (current_field YADIF_FIELD_END), cur rows only. */
export function bwdifFilterIntraRow(dst:Samples,dstRow:number,cur:Samples,curRow:number,w:number,prefs:number,mrefs:number,prefs3:number,mrefs3:number,clipMax:number):void{
 for(let x=0;x<w;x++){
  const k=curRow+x,interpol=(sp0*(cur[k+mrefs]!+cur[k+prefs]!)-sp1*(cur[k+mrefs3]!+cur[k+prefs3]!))>>13;
  dst[dstRow+x]=clip(interpol,clipMax);
 }
}
/**
 * FILTER1, then FILTER_LINE (spat is null) or FILTER_EDGE (spat 0 or 1), then FILTER2, over one row of w samples: prev,
 * cur and next share the row offset row and the signed refs offsets in samples (they share cur's linesize after
 * fixstride). prefs3..mrefs4 are read only by FILTER_LINE.
 */
function filterRow(dst:Samples,dstRow:number,prev:Samples,cur:Samples,next:Samples,row:number,w:number,prefs:number,mrefs:number,prefs2:number,mrefs2:number,prefs3:number,mrefs3:number,prefs4:number,mrefs4:number,parity:number,clipMax:number,spat:0|1|null):void{
 const prev2=parity?prev:cur,next2=parity?cur:next;
 for(let x=0;x<w;x++){
  const k=row+x,c=cur[k+mrefs]!,e=cur[k+prefs]!,p2=prev2[k]!,n2=next2[k]!;
  const d=(p2+n2)>>1;
  const temporalDiff0=Math.abs(p2-n2);
  const temporalDiff1=(Math.abs(prev[k+mrefs]!-c)+Math.abs(prev[k+prefs]!-e))>>1;
  const temporalDiff2=(Math.abs(next[k+mrefs]!-c)+Math.abs(next[k+prefs]!-e))>>1;
  let diff=Math.max(temporalDiff0>>1,temporalDiff1,temporalDiff2);
  if(!diff){dst[dstRow+x]=d;continue;}
  if(spat!==0){
   // SPAT_CHECK
   const b=((prev2[k+mrefs2]!+next2[k+mrefs2]!)>>1)-c,f=((prev2[k+prefs2]!+next2[k+prefs2]!)>>1)-e,dc=d-c,de=d-e;
   const max=Math.max(de,dc,Math.min(b,f)),min=Math.min(de,dc,Math.max(b,f));
   diff=Math.max(diff,min,-max);
  }
  let interpol:number;
  if(spat!==null)interpol=(c+e)>>1;
  else if(Math.abs(c-e)>temporalDiff0){
   interpol=(((hf0*(p2+n2)-hf1*(prev2[k+mrefs2]!+next2[k+mrefs2]!+prev2[k+prefs2]!+next2[k+prefs2]!)+hf2*(prev2[k+mrefs4]!+next2[k+mrefs4]!+prev2[k+prefs4]!+next2[k+prefs4]!))>>2)
    +lf0*(c+e)-lf1*(cur[k+mrefs3]!+cur[k+prefs3]!))>>13;
  }else interpol=(sp0*(c+e)-sp1*(cur[k+mrefs3]!+cur[k+prefs3]!))>>13;
  if(interpol>d+diff)interpol=d+diff;else if(interpol<d-diff)interpol=d-diff;
  dst[dstRow+x]=clip(interpol,clipMax);
 }
}
/** ff_bwdif_filter_line_c (or filter_line_c_16bit): the temporal and spatial interpolation of an inner row. */
export function bwdifFilterLineRow(dst:Samples,dstRow:number,prev:Samples,cur:Samples,next:Samples,row:number,w:number,prefs:number,mrefs:number,prefs2:number,mrefs2:number,prefs3:number,mrefs3:number,prefs4:number,mrefs4:number,parity:number,clipMax:number):void{
 filterRow(dst,dstRow,prev,cur,next,row,w,prefs,mrefs,prefs2,mrefs2,prefs3,mrefs3,prefs4,mrefs4,parity,clipMax,null);
}
/** ff_bwdif_filter_edge_c (or filter_edge_16bit): rows near the plane edges, SPAT_CHECK only when spat is 1. */
export function bwdifFilterEdgeRow(dst:Samples,dstRow:number,prev:Samples,cur:Samples,next:Samples,row:number,w:number,prefs:number,mrefs:number,prefs2:number,mrefs2:number,parity:number,clipMax:number,spat:0|1):void{
 filterRow(dst,dstRow,prev,cur,next,row,w,prefs,mrefs,prefs2,mrefs2,0,0,0,0,parity,clipMax,spat);
}
/**
 * filter_slice for one plane of h rows: rows with (y ^ parity) & 1 are interpolated (filter_intra on the first field,
 * filter_edge on y < 4 and y + 5 > h with mirrored prefs/mrefs and spat off on y < 2 and y + 3 > h, filter_line
 * elsewhere), the others copied from cur. job_start and filter_line3 (line, copy, line) cut or group rows only, so the
 * result is independent of the thread count and of the assembly line3 grouping.
 */
export function bwdifFilterPlane(dst:Samples,prev:Samples,cur:Samples,next:Samples,refs:number,w:number,h:number,parity:number,tff:number,intra:boolean,clipMax:number,signal?:AbortSignal):void{
 for(let y=0;y<h;y++){
  signal?.throwIfAborted();
  const row=y*refs,out=y*w;
  if((y^parity)&1){
   const prefs=y+1<h?refs:-refs,mrefs=y>0?-refs:refs;
   if(intra)bwdifFilterIntraRow(dst,out,cur,row,w,prefs,mrefs,y+3<h?3*refs:-refs,y>2?-3*refs:refs,clipMax);
   else if(y<4||y+5>h)bwdifFilterEdgeRow(dst,out,prev,cur,next,row,w,prefs,mrefs,2*refs,-2*refs,parity^tff,clipMax,y<2||y+3>h?0:1);
   else bwdifFilterLineRow(dst,out,prev,cur,next,row,w,refs,-refs,2*refs,-2*refs,3*refs,-3*refs,4*refs,-4*refs,parity^tff,clipMax);
  }else dst.set(cur.subarray(row,row+w),out);
 }
}
/**
 * filter(): every plane of the tight output (chroma planes of AV_CEIL_RSHIFT size) through filter_slice, with filter_intra
 * when current_field is YADIF_FIELD_END (the first frame's first field, or the last frame's second field at EOF).
 */
export function bwdifFilterPlanes(prev:VideoFrameData,cur:VideoFrameData,next:VideoFrameData,parity:number,tff:number,field:YadifField,maxFrameBytes:number,signal?:AbortSignal):VideoFrameData{
 // Legacy yuvj frames hold yuv420p, yuv422p or yuv444p storage and keep their link name.
 const layout=pixelLayout(videoStoragePixelFormat(cur.pixelFormat),cur.width,cur.height);
 if(!bwdifStorageFormats.includes(layout.pixelFormat))throw new VideoFilterParseError(`bwdif in pixel format ${cur.pixelFormat} is not implemented`,1,'unsupported-filter');
 if(layout.planes.some(plane=>plane.width<3||plane.height<4))throw new Error('bwdif plane of less than 3 columns or 4 lines');
 if(!Number.isSafeInteger(maxFrameBytes)||layout.bytes>maxFrameBytes)throw new VideoFilterParseError('bwdif frame exceeds allocation limit',1,'resource-budget');
 for(const frame of [prev,next])if(frame.width!==cur.width||frame.height!==cur.height||frame.pixelFormat!==cur.pixelFormat)throw new VideoFilterParseError('bwdif of frames whose size or format changes is not implemented',1,'unsupported-filter');
 for(const frame of [prev,cur,next]){
  if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid bwdif plane count');
  for(const [index,plane]of layout.planes.entries()){const data=frame.planes[index],stride=frame.linesizes[index]!;if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride<plane.rowBytes||data.length<stride*(plane.height-1)+plane.rowBytes)throw new Error('Invalid bwdif plane stride or storage');}
 }
 const data=new Uint8Array(layout.bytes);
 for(const [index,plane]of layout.planes.entries()){
  const w=plane.width,h=plane.height,c=cur.planes[index]!,cs=cur.linesizes[index]!;
  // checkstride/fixstride: prev and next are copied to cur's linesize when theirs differs, so one refs addresses all three.
  const p=prev.linesizes[index]===cs?prev.planes[index]!:restride(prev.planes[index]!,prev.linesizes[index]!,cs,h,w);
  const n=next.linesizes[index]===cs?next.planes[index]!:restride(next.planes[index]!,next.linesizes[index]!,cs,h,w);
  // Eight-bit storage only: df 1, clip_max (1 << depth) - 1.
  bwdifFilterPlane(data.subarray(plane.offset,plane.offset+plane.bytes),p,c,n,cs,w,h,parity,tff,field==='end',255,signal);
 }
 return {width:cur.width,height:cur.height,pixelFormat:cur.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:cur.pts===null?null:{value:cur.pts.value,timeBase:{...cur.pts.timeBase}},metadata:{...cur.metadata}};
}
const restride=(plane:Uint8Array,from:number,to:number,rows:number,width:number)=>{const copy=new Uint8Array(to*rows);for(let y=0;y<rows;y++)copy.set(plane.subarray(y*from,y*from+width),y*to);return copy;};
/** log2_chroma_w and log2_chroma_h of the vf_bwdif.c pix_fmts (GBR, gray and 4:4:4 formats have none). */
function chromaShift(format:string):readonly [number,number]{
 const family=/^yuva?j?(4\d\d)p/.exec(format)?.[1];
 return family==='410'?[2,2]:family==='411'?[2,0]:family==='420'?[1,1]:family==='422'?[1,0]:family==='440'?[0,1]:[0,0];
}
/**
 * config_props: ff_yadif_config_output_common first ('Video of less than 3 columns or lines is not supported'), then
 * 'Video with planes less than 3 columns or 4 lines is not supported' on the AV_CEIL_RSHIFT chroma size; both EINVAL.
 */
export function bwdifGeometry(width:number,height:number,format:string):{readonly width:number;readonly height:number}{
 if(width<3||height<3)throw new VideoFilterParseError('Video of less than 3 columns or lines is not supported',234,'invalid-arguments');
 const [sw,sh]=chromaShift(format),ceil=(value:number,shift:number)=>-(-value>>shift);
 if(ceil(width,sw)<3||ceil(height,sh)<4)throw new VideoFilterParseError('Video with planes less than 3 columns or 4 lines is not supported',234,'invalid-arguments');
 return Object.freeze({width,height});
}
/**
 * One vf_bwdif instance: the yadif_common.c converter (prev/cur/next window, pending second field, deint=interlaced
 * clones, EOF duplication of next, current_field tracking) with bwdif's filter().
 */
export function createBwdifConverter<F>(settings:BwdifSettings,input:VideoRateClock,options:YadifConverterOptions<F>={}):BufferedRateConverter<F>{
 const maxFrameBytes=options.maxFrameBytes;
 return createYadifCommonConverter<F>('bwdif',settings,input,options,(prev,cur,next,parity,tff,field)=>bwdifFilterPlanes(prev,cur,next,parity,tff,field,maxFrameBytes!,options.signal));
}
