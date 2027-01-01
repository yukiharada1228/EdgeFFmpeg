// SPDX-License-Identifier: LGPL-2.1-or-later
// Custom and grid stacking adapted from pinned FFmpeg libavfilter/vf_stack.c (the xstack branches of init,
// config_output, process_frame and process_slice), libavutil/imgutils.c av_image_fill_linesizes and
// libavfilter/drawutils.c ff_fill_rectangle. Copyright (c) 2015 Paul B. Mahol. See ../NOTICE-XSTACK.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {drawColorBytes,fillRectangle} from './video-pad.js';
import {tileDrawFormat} from './video-tile.js';
import {VideoFilterParseError} from './video-ops/descriptor.js';
/** The xstack instance after init: the input count, either a layout string or a grid (columns by rows), shortest and
 * the parsed fill colour (null when fill is 'none' or not a colour, which disables filling). */
export interface XstackSettings {readonly inputs:number;readonly layout:string|null;readonly grid:{readonly columns:number;readonly rows:number}|null;readonly shortest:boolean;readonly fill:readonly [number,number,number,number]|null}
export interface XstackShape {readonly format:string;readonly width:number;readonly height:number}
/** One StackItem: per plane the byte offset x, row y, copied bytes per row (linesize) and rows. */
export interface XstackItem {readonly x:readonly number[];readonly y:readonly number[];readonly linesize:readonly number[];readonly height:readonly number[]}
export interface XstackLayout {readonly format:string;readonly width:number;readonly height:number;readonly items:readonly XstackItem[]}
const INT_MAX=2147483647;
const native=(message:string)=>new VideoFilterParseError(message,234,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
/** config_output returning AVERROR(EINVAL) without its own message: Native reports only the pad configuration failure
 * (exit 234); the reason is added here. */
const configuration=(reason:string)=>native(`Failed to configure output pad on xstack: ${reason}`);
/** av_image_fill_linesizes(format, width) per plane (0 bytes for width 0). */
const linesizes=(format:string,width:number,planes:number)=>width?pixelLayout(format,width,1).planes.map(plane=>plane.rowBytes):new Array<number>(planes).fill(0);
/** AV_CEIL_RSHIFT(value, log2_chroma_h) for planes 1 and 2, value for planes 0 and 3. */
const rows=(format:string,value:number,planes:number)=>value?pixelLayout(format,1,value).planes.map(plane=>plane.height):new Array<number>(planes).fill(0);
function item(shape:XstackShape,inw:number,inh:number):XstackItem{
 const layout=pixelLayout(shape.format,shape.width,shape.height),count=layout.planes.length;
 return Object.freeze({x:Object.freeze(linesizes(shape.format,inw,count)),y:Object.freeze(rows(shape.format,inh,count)),linesize:Object.freeze(layout.planes.map(plane=>plane.rowBytes)),height:Object.freeze(layout.planes.map(plane=>plane.height))});
}
/**
 * sscanf(term, "w%d"), "h%d" and "%d": a leading w or h, then strtol-style optional whitespace, sign and digits with any
 * trailing characters ignored. Values beyond int are refused (sscanf overflow is undefined).
 */
function term(text:string):{readonly kind:'w'|'h'|'n';readonly value:number}|null{
 const scan=(body:string)=>{const match=/^[ \t\n\v\f\r]*([+-]?)(\d+)/.exec(body);if(!match)return null;const value=Number(match[2]);if(value>INT_MAX+(match[1]==='-'?1:0))throw refusal(`xstack layout values beyond int are not implemented: '${text}'`);return match[1]==='-'?-value:value;};
 for(const kind of ['w','h'] as const)if(text.startsWith(kind)){const value=scan(text.slice(1));if(value!==null)return {kind,value};}
 const value=scan(text);return value===null?null:{kind:'n',value};
}
/** av_strtok: tokens between delimiters, skipping empty ones. */
const tokens=(text:string,delimiter:string)=>text.split(delimiter).filter(token=>token!=='');
/**
 * config_output for xstack: grid rows (row heights and widths must match) or the layout string (one '|' item per input,
 * '_' separating the x and y sums of w<i>, h<i> and integer terms; the y sum also adds w<i> as widths, as written),
 * the output size (grid totals, or the largest item extent), and each item's plane offsets through
 * av_image_fill_linesizes and AV_CEIL_RSHIFT.
 */
export function xstackLayout(settings:XstackSettings,inputs:readonly XstackShape[]):XstackLayout{
 if(inputs.length!==settings.inputs)throw new Error('xstack input count does not match its settings');
 const format=pixelLayout(inputs[0]!.format,inputs[0]!.width,inputs[0]!.height).pixelFormat;
 if(inputs.some(input=>pixelLayout(input.format,input.width,input.height).pixelFormat!==format))throw new Error('xstack input pixel formats differ');
 const items:XstackItem[]=[];let width=0,height=0;
 if(settings.grid){
  const {columns,rows:gridRows}=settings.grid;let k=0,inh=0;
  for(let i=0;i<gridRows;i++){
   const rowHeight=inputs[i*columns]!.height;let inw=0;
   for(let j=0;j<columns;j++,k++){
    const input=inputs[k]!;
    if(input.height!==rowHeight)throw native(`Input ${k} height ${input.height} does not match current row's height ${rowHeight}.`);
    items.push(item(input,inw,inh));
    if(inw>INT_MAX-input.width)throw configuration('grid width overflows int');
    inw+=input.width;
   }
   if(height>INT_MAX-rowHeight)throw configuration('grid height overflows int');
   height+=rowHeight;
   if(!i)width=inw;
   if(i&&width!==inw)throw native(`Row ${i} width ${inw} does not match previous row width ${width}.`);
   inh+=rowHeight;
  }
 }else{
  const entries=tokens(settings.layout!,'|');
  for(let i=0;i<settings.inputs;i++){
   const entry=entries[i];if(entry===undefined)throw configuration(`layout has no item for input ${i}`);
   const parts=tokens(entry,'_'),sums=[0,0];
   for(let j=0;j<2;j++){
    const part=parts[j];if(part===undefined)throw configuration(`layout item ${i} has no ${j?'y':'x'} position`);
    for(const text of tokens(part,'+')){
     const parsed=term(text);if(!parsed)throw configuration(`layout term '${text}' is not w<n>, h<n> or an integer`);
     let size:number;
     if(parsed.kind==='n'){if(parsed.value<0)throw configuration(`layout term '${text}' is negative`);size=parsed.value;}
     else{
      if(parsed.value===i||parsed.value<0||parsed.value>=settings.inputs)throw configuration(`layout term '${text}' of input ${i} names ${parsed.value===i?'itself':'no other input'}`);
      const other=inputs[parsed.value]!;size=parsed.kind==='w'?other.width:other.height;
     }
     if(sums[j]!>INT_MAX-size)throw configuration('layout position overflows int');
     sums[j]=sums[j]!+size;
    }
   }
   const input=inputs[i]!,[inw,inh]=sums as [number,number];
   items.push(item(input,inw,inh));
   if(input.width>INT_MAX-inw||input.height>INT_MAX-inh)throw configuration('layout extent overflows int');
   width=Math.max(width,input.width+inw);height=Math.max(height,input.height+inh);
  }
 }
 return Object.freeze({format,width,height,items:Object.freeze(items)});
}
/** An item's plane rectangle clipped to the output plane: checkRowOverflow admits only layouts whose excess lands in
 * the padded linesize or padded rows, which hold no pixels. */
function clipped(layout:ReturnType<typeof pixelLayout>,entry:XstackItem,plane:number){
 const target=layout.planes[plane]!,x=entry.x[plane]!,y=entry.y[plane]!;
 return {x,y,width:Math.max(0,Math.min(entry.linesize[plane]!,target.rowBytes-x)),height:Math.max(0,Math.min(entry.height[plane]!,target.height-y))};
}
/** The av_cpu_max_align values Native builds use (8 without SIMD, 16 for NEON/SSE, 32 for AVX, 64 for AVX-512): the
 * frame pool aligns the output width and each linesize to it (libavfilter/framepool.c). */
const NATIVE_ALIGNS=[8,16,32,64] as const;
const align=(value:number,to:number)=>Math.ceil(value/to)*to;
/**
 * process_slice copies item->linesize bytes for item->height rows with av_image_copy_plane and never clips them. With
 * subsampled chroma, odd widths or heights make an item's copy run past the output plane row (ceil(a/2)+ceil(b/2) =
 * ceil((a+b)/2)+1) or past its last row. Bytes landing in the frame pool's linesize padding or in rows below the plane
 * are invisible, which the clipped copy reproduces; otherwise Native writes them into byte 0 of the next visible row (over
 * another item's pixel, in slice order) or past the pool buffer's slack, and whether that happens depends on the CPU's
 * alignment.
 * Such layouts are refused.
 */
function checkRowOverflow(layout:XstackLayout,output:ReturnType<typeof pixelLayout>,plane:number):void{
 const target=output.planes[plane]!;
 for(const entry of layout.items){
  const x=entry.x[plane]!,y=entry.y[plane]!,over=x+entry.linesize[plane]!-target.rowBytes,below=y+entry.height[plane]!;
  if(over<=0&&below<=target.height)continue;
  for(const to of NATIVE_ALIGNS){
   // The pool plane holds linesize * rows bytes plus `to` bytes of slack (av_buffer_pool_init(size + align)).
   const pool=pixelLayout(layout.format,align(layout.width,to),align(layout.height,to)).planes[plane]!,linesize=align(pool.rowBytes,to);
   // A row's excess beyond the padding wraps into byte 0 of the next row, visible when that row is in the plane.
   const wraps=over>linesize-target.rowBytes&&y<target.height-1;
   if(wraps||(below-1)*linesize+x+entry.linesize[plane]!>linesize*pool.height+to)throw refusal('xstack layouts whose subsampled rows overflow the output plane row are not implemented (Native writes the excess into the next row, depending on the CPU alignment)');
  }
 }
}
/**
 * Plan-time refusals of layouts whose Native output is not determined: item rows overflowing the output plane
 * (checkRowOverflow), overlapping items (process_slice copies inputs on parallel slice threads, so the overlap's winner
 * depends on scheduling) and, without fill, output bytes no item covers (ff_get_video_buffer leaves them uninitialized).
 */
export function checkXstackLayout(settings:XstackSettings,layout:XstackLayout):void{
 const output=pixelLayout(layout.format,layout.width,layout.height);
 for(let p=0;p<output.planes.length;p++){
  checkRowOverflow(layout,output,p);
  const rectangles=layout.items.map(entry=>clipped(output,entry,p));let area=0;
  for(const [i,a]of rectangles.entries()){
   area+=a.width*a.height;
   for(const b of rectangles.slice(i+1))if(Math.max(a.x,b.x)<Math.min(a.x+a.width,b.x+b.width)&&Math.max(a.y,b.y)<Math.min(a.y+a.height,b.y+b.height))throw refusal('xstack layouts whose inputs overlap are not implemented (Native copies them on parallel slice threads)');
  }
  if(!settings.fill&&area!==output.planes[p]!.rowBytes*output.planes[p]!.height)throw refusal('xstack layouts that leave output pixels uncovered are implemented only with fill');
 }
}
export interface XstackFrameOptions {readonly maxFrameBytes:number;readonly signal?:AbortSignal}
/**
 * process_frame: a new output frame, filled with the fill colour over the whole frame when fill is enabled with a custom
 * layout (ff_draw formats only; config_output initialises the draw context only in the layout branch, so a grid's
 * zeroed context draws nothing), then every input's planes copied at its item offsets. The pts is the first input's (vf_stack rescales
 * the sync event without PASS_MINMAX, clamping INT64_MIN to INT64_MIN+1).
 */
export function xstackVideoFrames(frames:readonly VideoFrameData[],settings:XstackSettings,options:XstackFrameOptions):VideoFrameData{
 options.signal?.throwIfAborted();
 const layout=xstackLayout(settings,frames.map(frame=>({format:frame.pixelFormat,width:frame.width,height:frame.height})));checkXstackLayout(settings,layout);
 const output=pixelLayout(layout.format,layout.width,layout.height),first=frames[0]!;
 if(!Number.isSafeInteger(options.maxFrameBytes)||options.maxFrameBytes<output.bytes)throw new Error('xstack output exceeds frame budget');
 for(const frame of frames){
  const input=pixelLayout(frame.pixelFormat,frame.width,frame.height);
  if(frame.planes.length!==input.planes.length||frame.linesizes.length!==input.planes.length)throw new Error('Invalid xstack input layout');
  for(const [p,plane]of input.planes.entries()){const bytes=frame.planes[p],stride=frame.linesizes[p];if(!(bytes instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||bytes.length<stride!*(plane.height-1)+plane.rowBytes)throw new Error('Invalid xstack input storage');}
  if(frame.pts===null?first.pts!==null:first.pts===null||frame.pts.value*frame.pts.timeBase.num*first.pts.timeBase.den!==first.pts.value*first.pts.timeBase.num*frame.pts.timeBase.den)throw new Error('xstack frames must have synchronized timestamps');
 }
 const data=new Uint8Array(output.bytes);
 if(settings.fill&&!settings.grid){const draw=tileDrawFormat(layout.format);fillRectangle(data,output,draw,drawColorBytes(draw,settings.fill),0,0,layout.width,layout.height,options.signal);}
 for(const [index,frame]of frames.entries()){
  const entry=layout.items[index]!;
  for(let p=0;p<output.planes.length;p++){
   const target=output.planes[p]!,rect=clipped(output,entry,p),stride=frame.linesizes[p]!;
   for(let row=0;row<rect.height;row++){if((row&255)===0)options.signal?.throwIfAborted();const start=row*stride;data.set(frame.planes[p]!.subarray(start,start+rect.width),target.offset+(rect.y+row)*target.rowBytes+rect.x);}
  }
 }
 return {width:layout.width,height:layout.height,pixelFormat:layout.format,planes:output.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:output.planes.map(plane=>plane.rowBytes),pts:first.pts===null?null:{value:first.pts.value===-(1n<<63n)?-(1n<<63n)+1n:first.pts.value,timeBase:{...first.pts.timeBase}},metadata:{}};
}
