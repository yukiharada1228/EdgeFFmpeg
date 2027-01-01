// SPDX-License-Identifier: LGPL-2.1-or-later
// Tiling adapted from pinned FFmpeg libavfilter/vf_tile.c (init, config_props, get_tile_pos, draw_blank_frame,
// end_last_frame, filter_frame, request_frame) and libavfilter/drawutils.c (ff_fill_rectangle, ff_copy_rectangle2).
// Copyright (c) 2012 Nicolas George. See ../NOTICE-TILE.
import {pixelLayout,reduceBoundedRational} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {drawColorBytes,padDrawFormat,padPixelFormats} from './video-pad.js';
import type {DrawFormat} from './video-pad.js';
import {createLegacyRateConverter} from './video-legacy-rate.js';
import type {BufferedRateConverter} from './video-frame-buffer.js';
import {VideoFilterParseError} from './video-ops/descriptor.js';
import type {VideoRateClock,VideoRateConverterOptions} from './video-ops/descriptor.js';
/** tile_options as stored: layout (w columns by h rows), nb_frames (0 is w*h), margin, padding, color, overlap, init_padding. */
export interface TileOptions {readonly columns:number;readonly rows:number;readonly nbFrames:number;readonly margin:number;readonly padding:number;readonly color:readonly [number,number,number,number];readonly overlap:number;readonly initPadding:number}
/** The instance after init: nb_frames resolved, overlap clamped below it and the first tile index (current). */
export interface TileSettings extends TileOptions {readonly start:number}
const UINT_MAX=4294967295,INT_MAX=2147483647;
const rgbPlane={step:1,hsub:0,vsub:0};
/** ff_draw_init contexts beyond pad's certified ones: planar GBR (R in plane 2, G in 0, B in 1) and the alpha-first packed layouts. */
const extraDraws:Readonly<Record<string,DrawFormat>>=Object.freeze({
 gbrp:{rgb:true,hsub:0,vsub:0,planes:[rgbPlane,rgbPlane,rgbPlane],components:[[2,0],[0,0],[1,0]]},
 argb:{rgb:true,hsub:0,vsub:0,planes:[{step:4,hsub:0,vsub:0}],components:[[0,1],[0,2],[0,3],[0,0]]},
 abgr:{rgb:true,hsub:0,vsub:0,planes:[{step:4,hsub:0,vsub:0}],components:[[0,3],[0,2],[0,1],[0,0]]}
});
/** The ff_draw_supported_pixel_formats(0) members tile draws in: pad's eight-bit layouts plus gbrp, argb and abgr. */
export const tilePixelFormats:readonly string[]=Object.freeze([...padPixelFormats,...Object.keys(extraDraws)]);
export const tileDrawFormat=(format:string):DrawFormat=>extraDraws[format]??padDrawFormat(format);
const native=(message:string)=>new VideoFilterParseError(message,234,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
/**
 * init: the insane-size and padding overflow checks, nb_frames 0 replaced by w*h (larger values fail), overlap at or
 * above nb_frames lowered to nb_frames-1 and init_padding below nb_frames as the first tile index (Native only warns
 * about the adjustments). Configurations whose margins exceed INT_MAX, where config_props mixes unsigned and int
 * arithmetic, are refused.
 */
export function initTile(options:TileOptions):TileSettings{
 const {columns:w,rows:h,margin,padding}=options;
 if(w>Math.floor(UINT_MAX/h))throw native(`Tile size ${w}x${h} is insane.`);
 if(padding&&(w-1>Math.floor((UINT_MAX-2*margin)/padding)||h-1>Math.floor((UINT_MAX-2*margin)/padding)))throw native(`Combination of Tile size ${w}x${h}, padding ${padding} and margin ${margin} overflows.`);
 let nbFrames=options.nbFrames,overlap=options.overlap,start=0;
 if(nbFrames===0)nbFrames=w*h;
 else if(nbFrames>w*h)throw native(`nb_frames must be less than or equal to ${w}x${h}=${w*h|0}`);
 if(overlap>=nbFrames)overlap=nbFrames-1;
 if(options.initPadding<nbFrames)start=options.initPadding;
 if((w-1)*padding+2*margin>INT_MAX||(h-1)*padding+2*margin>INT_MAX)throw refusal('tile margins and padding beyond INT_MAX pixels are not implemented');
 return Object.freeze({...options,nbFrames,overlap,start});
}
/** config_props: the output size (with Native's two size errors), the input aspect and frame_rate * 1/(nb_frames - overlap). */
export function tileGeometry(settings:TileSettings,width:number,height:number):{readonly width:number;readonly height:number}{
 const {columns:w,rows:h,margin,padding}=settings,marginW=(w-1)*padding+2*margin,marginH=(h-1)*padding+2*margin;
 if(width>Math.floor((INT_MAX-marginW)/w))throw native(`Total width ${w}x${width} is too much.`);
 if(height>Math.floor((INT_MAX-marginH)/h))throw native(`Total height ${h}x${height} is too much.`);
 return Object.freeze({width:w*width+marginW,height:h*height+marginH});
}
export function tileClock(settings:TileSettings,input:VideoRateClock):VideoRateClock{
 if(input.timeBase.num<=0n||input.timeBase.den<=0n)throw refusal('tile on a link with an invalid time base is not implemented');
 const rate=reduceBoundedRational(input.frameRate.num,input.frameRate.den*BigInt(settings.nbFrames-settings.overlap));
 return Object.freeze({timeBase:Object.freeze({...input.timeBase}),frameRate:Object.freeze({num:rate.num,den:rate.den})});
}
/** get_tile_pos: the top-left corner of tile index current. */
export function tilePosition(settings:TileSettings,width:number,height:number,current:number):readonly [number,number]{
 const tx=current%settings.columns,ty=Math.floor(current/settings.columns);
 return [settings.margin+(width+settings.padding)*tx,settings.margin+(height+settings.padding)*ty];
}
type Layout=ReturnType<typeof pixelLayout>;
const ceilShift=(value:number,shift:number)=>-(-value>>shift);
/** ff_fill_rectangle: per plane from (x0>>hsub, y0>>vsub), ceil-shifted sizes; a plane with no rows ends the fill. Writes stay inside each plane. */
function fill(data:Uint8Array,layout:Layout,draw:DrawFormat,colors:readonly (readonly number[])[],x0:number,y0:number,w:number,h:number):void{
 for(const [index,plane]of draw.planes.entries()){
  const rows=ceilShift(h,plane.vsub),columns=ceilShift(w,plane.hsub);if(!rows)return;
  const target=layout.planes[index]!,color=colors[index]!,x=(x0>>plane.hsub)*plane.step,y=y0>>plane.vsub;
  const length=Math.min(columns*plane.step,target.rowBytes-x);if(length<=0)continue;
  for(let row=0;row<rows&&y+row<target.height;row++){const start=target.offset+(y+row)*target.rowBytes+x;for(let i=0;i<length;i++)data[start+i]=color[i%plane.step]!;}
 }
}
/** ff_copy_rectangle2 from (sx, sy) of a source to (dx, dy): per plane, ceil-shifted sizes from shifted corners. Writes stay inside each plane. */
function copy(data:Uint8Array,layout:Layout,draw:DrawFormat,source:{readonly planes:readonly Uint8Array[];readonly linesizes:readonly number[]},dx:number,dy:number,sx:number,sy:number,w:number,h:number,signal?:AbortSignal):void{
 for(const [index,plane]of draw.planes.entries()){
  const rows=ceilShift(h,plane.vsub),bytes=ceilShift(w,plane.hsub)*plane.step,target=layout.planes[index]!;
  const x=(dx>>plane.hsub)*plane.step,y=dy>>plane.vsub,fromX=(sx>>plane.hsub)*plane.step,fromY=sy>>plane.vsub,stride=source.linesizes[index]!,from=source.planes[index]!;
  const length=Math.min(bytes,target.rowBytes-x);if(length<=0)continue;
  for(let row=0;row<rows&&y+row<target.height;row++){
   if((row&255)===0)signal?.throwIfAborted();
   const start=(fromY+row)*stride+fromX;data.set(from.subarray(start,start+length),target.offset+(y+row)*target.rowBytes+x);
  }
 }
}
/** Scalar state: the option fields, current and the two frame pointers. */
export const tileScalarBytes=64;
/**
 * One vf_tile instance on a negotiated output link (the draw formats of pad). filter_frame allocates the output frame
 * with the first frame's properties (pts, duration, metadata), fills it with the blank colour when margin, padding or
 * (for the first output only) init_padding is set, copies the overlapped tiles of the previous output, then the frame
 * into tile current; the nb_frames-th frame completes it (end_last_frame: remaining tiles blank, current = overlap, a
 * reference kept as prev_out_ref when overlap is set). At EOF request_frame completes a partial output and returns 0,
 * so the output status follows at the next request. Input frames are released once copied; the state holds the output
 * frame in progress and the previous one.
 */
export function createTileConverter<F>(settings:TileSettings,options:VideoRateConverterOptions<F>):BufferedRateConverter<F>{
 const geometry=options.geometry,maxFrameBytes=options.maxFrameBytes;
 if(!geometry||maxFrameBytes===undefined||!options.video)throw new Error('tile needs the output link geometry, a frame bound and the pixel data of pushed frames');
 const video=options.video,draw=tileDrawFormat(geometry.format),layout=pixelLayout(geometry.format,geometry.width,geometry.height);
 const marginW=(settings.columns-1)*settings.padding+2*settings.margin,marginH=(settings.rows-1)*settings.padding+2*settings.margin;
 const inputWidth=(geometry.width-marginW)/settings.columns,inputHeight=(geometry.height-marginH)/settings.rows;
 if(!Number.isInteger(inputWidth)||!Number.isInteger(inputHeight)||inputWidth<1||inputHeight<1)throw new Error('tile output geometry does not match its settings');
 if(!Number.isSafeInteger(maxFrameBytes)||layout.bytes>maxFrameBytes)throw new VideoFilterParseError(`tile output frame of ${layout.bytes} bytes exceeds the ${maxFrameBytes}-byte frame bound`,1,'resource-budget');
 const scalarBytes=tileScalarBytes+2*layout.bytes;
 if(options.maxStateBytes!==undefined&&scalarBytes>options.maxStateBytes)throw new VideoFilterParseError(`tile output frames of ${layout.bytes} bytes exceed the ${options.maxStateBytes}-byte state budget`,1,'resource-budget');
 const blank=drawColorBytes(draw,settings.color);
 let current=settings.start,initPadding=settings.initPadding;
 let out:{data:Uint8Array;pts:bigint;duration:bigint;metadata:VideoFrameData['metadata']}|null=null,previous:Uint8Array|null=null;
 const frameOf=(data:Uint8Array):VideoFrameData=>({width:geometry.width,height:geometry.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(p=>data.subarray(p.offset,p.offset+p.bytes)),linesizes:layout.planes.map(p=>p.rowBytes),pts:null,metadata:{}});
 const position=(index:number)=>tilePosition(settings,inputWidth,inputHeight,index);
 const endLastFrame=()=>{
  const done=out!;
  while(current<settings.nbFrames){const [x,y]=position(current);fill(done.data,layout,draw,blank,x,y,inputWidth,inputHeight);current++;}
  current=settings.overlap;
  if(current)previous=done.data;
  out=null;
  return {output:{generated:{...frameOf(done.data),metadata:{...done.metadata}},pts:done.pts,duration:done.duration},owned:null};
 };
 return createLegacyRateConverter<F>('tile',options,scalarBytes,release=>({
  held:()=>[],
  filterFrame(held){
   try{
    const picture=video(held.frame);
    if(picture.width!==inputWidth||picture.height!==inputHeight||pixelLayout(picture.pixelFormat,picture.width,picture.height).pixelFormat!==layout.pixelFormat)throw new Error('tile input frame does not match the configured link');
    if(!out){
     out={data:new Uint8Array(layout.bytes),pts:held.pts,duration:held.duration,metadata:picture.metadata};
     if(settings.margin||settings.padding||initPadding)fill(out.data,layout,draw,blank,0,0,geometry.width,geometry.height);
     initPadding=0;
    }
    if(previous){
     const source=frameOf(previous);
     for(let i=settings.nbFrames-settings.overlap;i<settings.nbFrames;i++){
      const [x1,y1]=position(i),[x0,y0]=position(i-(settings.nbFrames-settings.overlap));
      copy(out.data,layout,draw,source,x0,y0,x1,y1,inputWidth,inputHeight,options.signal);
     }
    }
    const [x0,y0]=position(current);
    copy(out.data,layout,draw,picture,x0,y0,0,0,inputWidth,inputHeight,options.signal);
   }finally{release(held);}
   return ++current===settings.nbFrames?endLastFrame():null;
  },
  flush:status=>status===-541478725&&current&&out?{output:endLastFrame(),statusAtOnce:false}:{output:null,statusAtOnce:true}
 }));
}
