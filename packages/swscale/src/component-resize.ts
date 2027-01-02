import {monoColorSample} from './mono-color.js';
import type {MonoColors} from './mono-color.js';
import {paletteChannel,paletteYuv,isPaletteInput} from './palette.js';
import {frameInverseCoefficients} from './inverse-coefficients.js';
// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted fixed-point filtering/range stages from FFmpeg libswscale/input.c,
// utils.c, swscale.c and output.c at 946fcce07b6dcd0331c8cc609192aeff5e1924f8.
// Copyright (C) 2001-2012 Michael Niedermayer <michaelni@gmx.at>
// See ../NOTICE and ../LICENSES/LGPL-2.1-or-later.txt.
import type {PixelLayout,VideoFrameData} from '@edge-ffmpeg/avutil';
import type {ChromaAxis} from './chroma-filter.js';
import {isRgbResizeFormat} from './rgb-resize.js';
import {rgbLuma,rgbChromaQ6} from './color.js';
export const gray16Dither=[[36,68,60,92,34,66,58,90],[100,4,124,28,98,2,122,26],[52,84,44,76,50,82,42,74],[116,20,108,12,114,18,106,10],[32,64,56,88,38,70,62,94],[96,0,120,24,102,6,126,30],[48,80,40,72,54,86,46,78],[112,16,104,8,118,22,110,14]];
type Name='Y'|'U'|'V'|'A'|'R'|'G'|'B';
interface Component {readonly name:Name;readonly plane:number;readonly step:number;readonly offset:number}
export interface ResizeSample {readonly source:Component|null;readonly target:Component;readonly width:number;readonly height:number;readonly q6:boolean;readonly paired:boolean;readonly range:'full'|'limited'|null;readonly constant:number|null;readonly q9:boolean}
function components(format:string,paddingAlpha=false):Component[]{
 const rgb:Record<string,string>={rgb8:'RGB',bgr8:'RGB',rgb4_byte:'RGB',bgr4_byte:'RGB',rgb0:'RGBX',bgr0:'BGRX','0rgb':'XRGB','0bgr':'XBGR',pal8:'BGRA',rgb24:'RGB',bgr24:'BGR',rgba:'RGBA',bgra:'BGRA',argb:'ARGB',abgr:'ABGR',gbrp:'GBR'};
 if(Object.hasOwn(rgb,format))return [...rgb[format]!].flatMap((name,i)=>name==='X'&&!paddingAlpha?[]:[{name:(name==='X'?'A':name) as Name,plane:format==='gbrp'?i:0,step:format==='gbrp'?1:rgb[format]!.length,offset:format==='gbrp'?0:i}]);
 if(['gray','monow','monob'].includes(format))return [{name:'Y',plane:0,step:1,offset:0}];
 if(format==='rgb48be'||format==='rgba64be')return [...(format==='rgb48be'?'RGB':'RGBA')].map((name,i)=>({name:name as Name,plane:0,step:format==='rgb48be'?6:8,offset:2*i}));
 if(format==='ya16be')return [{name:'Y',plane:0,step:4,offset:0},{name:'A',plane:0,step:4,offset:2}];
 if(format==='gray16be')return [{name:'Y',plane:0,step:2,offset:0}];
 if(format==='ya8')return [{name:'Y',plane:0,step:2,offset:0},{name:'A',plane:0,step:2,offset:1}];
 if(format==='nv12'||format==='nv21')return [{name:'Y',plane:0,step:1,offset:0},{name:'U',plane:1,step:2,offset:format==='nv12'?0:1},{name:'V',plane:1,step:2,offset:format==='nv12'?1:0}];
 return [...(format==='yuva420p'?'YUVA':'YUV')].map((name,i)=>({name:name as Name,plane:i,step:1,offset:0}));
}
export function componentResizeSamples(input:PixelLayout,output:PixelLayout):readonly ResizeSample[]{
 const source=components(input.pixelFormat),rgb=isRgbResizeFormat(input.pixelFormat,true)||['rgb48be','rgba64be'].includes(input.pixelFormat),monochrome=['monow','monob'].includes(input.pixelFormat),gray=['gray','gray16be','ya8','ya16be'].includes(input.pixelFormat)||monochrome,q9=gray&&isRgbResizeFormat(output.pixelFormat);
 return components(output.pixelFormat,true).map(target=>{
  const componentQ9=q9&&target.name!=='A',name=componentQ9?'Y':target.name,previous=source.find(c=>c.name===name)??null;
  if(gray&&(name==='U'||name==='V')||name==='A'&&!previous)return {source:null,target,width:1,height:1,q6:false,paired:false,range:null,constant:name==='A'?255:128,q9:false};
  if(rgb&&name!=='A'){
   // Native chooses paired RGB chroma from the floor-shifted destination
   // width, before rounding the actual chroma plane width upward.
   const subsampled=['yuv420p','yuv422p','yuva420p','nv12','nv21'].includes(output.pixelFormat);
   const paired=!isPaletteInput(input.pixelFormat)&&(name==='U'||name==='V')&&input.width%2===0&&Math.floor(output.width/(subsampled?2:1))<=input.width/2;
   return {source:null,target,width:paired?input.width/2:input.width,height:input.height,q6:true,paired,range:['gray','ya8','gray16be','ya16be'].includes(output.pixelFormat)?'full':null,constant:null,q9:false};
  }
  if(!previous)throw new RangeError('Unsupported resize component');
  const p=input.planes[previous.plane]!;
  return {source:previous,target,width:p.width,height:p.height,q6:rgb,paired:false,range:target.name==='A'?null:monochrome?(['gray','ya8','gray16be','ya16be'].includes(output.pixelFormat)?'full':null):gray&&!['gray','gray16be','ya8','ya16be'].includes(output.pixelFormat)&&!componentQ9?'limited':['gray','gray16be','ya8','ya16be'].includes(output.pixelFormat)&&!gray?'full':null,constant:null,q9:componentQ9};
 });
}
/** ff_hyscale_fast_c / ff_hcscale_fast_c (SWS_FAST_BILINEAR on 8-bit sources): the source increment and width of the axis. */
export interface FastBilinearHorizontal {readonly xInc:number;readonly srcW:number}
/**
 * The horizontal stage of one component: the input reader, hScale (or the fast bilinear scaler) and the range conversion, as
 * the signed intermediate the vertical scaler reads. h is the horizontal axis (null when unscaled).
 */
export function componentHorizontal(frame:VideoFrameData,outputPixelFormat:string,sample:ResizeSample,h:ChromaAxis|null,signal?:AbortSignal,mapped?:MonoColors,fast?:FastBilinearHorizontal):(y:number,x:number)=>number{
 const wideInput=!!mapped||['gray16be','ya16be','rgb48be','rgba64be'].includes(frame.pixelFormat),wideOutput=outputPixelFormat==='ya16be'||outputPixelFormat==='gray16be';
 const monochrome=!mapped&&['monow','monob'].includes(frame.pixelFormat),rgb=components(mapped?'rgba64be':frame.pixelFormat),read=(name:Name,y:number,x:number)=>{if(mapped)return monoColorSample(frame,mapped,name==='A'?3:'RGB'.indexOf(name),y,x);if(frame.pixelFormat==='pal8')return paletteChannel(frame,name,y,x);const c=rgb.find(c=>c.name===name)!;const at=y*frame.linesizes[c.plane]!+x*c.step+c.offset;return wideInput?frame.planes[c.plane]![at]!*256+frame.planes[c.plane]![at+1]!:frame.planes[c.plane]![at]!;};
 const {target}=sample;
 const readSample=(y:number,x:number)=>{
  if(monochrome){const bit=(frame.planes[0]![y*frame.linesizes[0]!+(x>>3)]!>>(7-(x&7)))&1;return (bit^(frame.pixelFormat==='monow'?1:0))*16383;}
  if(!sample.q6){const c=sample.source!,at=y*frame.linesizes[c.plane]!+x*c.step+c.offset;return wideInput?frame.planes[c.plane]![at]!*256+frame.planes[c.plane]![at+1]!:frame.planes[c.plane]![at]!;}
  const name=target.name;if(name==='A'){const alpha=read('A',y,x);return wideInput?alpha:alpha*64+(alpha>>2);}
  if(isPaletteInput(frame.pixelFormat))return paletteYuv(frame,target.name,y,x)*64;
  let r=read('R',y,x*(sample.paired?2:1)),g=read('G',y,x*(sample.paired?2:1)),b=read('B',y,x*(sample.paired?2:1));
  if(sample.paired){r+=read('R',y,2*x+1);g+=read('G',y,2*x+1);b+=read('B',y,2*x+1);}
  if(wideInput){if(sample.paired){r=(r+1)>>1;g=(g+1)>>1;b=(b+1)>>1;}return Math.floor((name==='Y'?rgbLuma(r,g,b)+134234112:name==='U'?-4865*r-9528*g+14392*b+1073758208:14392*r-12061*g-2332*b+1073758208)/32768);}
  return name==='Y'?Math.floor((rgbLuma(r,g,b)+524544)/512):rgbChromaQ6(name as 'U'|'V',r,g,b,sample.paired?2:1);
 };
 // The fast scaler reads eight-bit samples directly; positions at or past the last source sample repeat it (the tail loop).
 const fastValue=fast&&!sample.q6&&!wideInput&&!monochrome?(y:number,x:number)=>{
  const xpos=x*fast.xInc,xx=Math.floor(xpos/65536),alpha=(xpos%65536)>>9;
  if(xx>=fast.srcW-1)return readSample(y,fast.srcW-1)*128;
  const left=readSample(y,xx),right=readSample(y,xx+1);
  return target.name==='Y'?(left<<7)+(right-left)*alpha:left*(alpha^127)+right*alpha;
 }:null;
 return (y:number,x:number)=>{
  let value:number;
  if(fastValue)value=fastValue(y,x);
  else{
   let sum=0;if(h)for(let k=0;k<h.taps;k++){if((k&4095)===0)signal?.throwIfAborted();const coefficient=h.coefficients[x*h.taps+k]!;if(coefficient!==0)sum+=readSample(y,h.positions[x]!+k)*coefficient;}else sum=readSample(y,x)*16384;
   value=Math.min(wideOutput?524287:32767,Math.floor(sum/(wideInput?(wideOutput?2048:32768):sample.q6||monochrome?(wideOutput?512:8192):wideOutput?8:128)));
  }
  if(sample.range==='full'&&(sample.q6||monochrome||frame.metadata.colorRange!==2))value=wideOutput?Math.min(524287,Math.floor((value*306429-10041161728)/262144)):Math.min(32767,Math.floor((value*19078-39084288)/16384));else if(sample.range==='limited')value=Math.floor((value*14071+33561472)/16384);
  return value;
 };
}
/** Sequential component evaluation with one reusable signed32 output row. */
export function renderComponentResize(frame:VideoFrameData,output:PixelLayout,samples:readonly ResizeSample[],rowWidth:number,axis:(one:number,src:number,dst:number)=>ChromaAxis|null,signal?:AbortSignal,mapped?:MonoColors,fast?:(sample:ResizeSample,targetWidth:number)=>FastBilinearHorizontal|undefined):Uint8Array{
 const wideInput=!!mapped||['gray16be','ya16be','rgb48be','rgba64be'].includes(frame.pixelFormat),packedWide=output.pixelFormat==='ya16be',wideOutput=packedWide||output.pixelFormat==='gray16be';
 const monochrome=!mapped&&['monow','monob'].includes(frame.pixelFormat),data=new Uint8Array(output.bytes).fill(['rgb0','bgr0','0rgb','0bgr'].includes(output.pixelFormat)?255:0),sums=new Int32Array(rowWidth),clip=(value:number)=>Math.max(0,Math.min(255,value));
 for(const sample of samples){
  const c=monochrome&&sample.q9?frameInverseCoefficients({...frame.metadata,colorRange:1}):null;
  const {target}=sample,q=output.planes[target.plane]!,h=sample.constant===null?axis(16384,sample.width,q.width):null,v=sample.constant===null?axis(4096,sample.height,q.height):null;
  const horizontal=sample.constant===null?componentHorizontal(frame,output.pixelFormat,sample,h,signal,mapped,fast?.(sample,q.width)):()=>0;
  for(let y=0;y<q.height;y++){
   signal?.throwIfAborted();const write=(x:number,value:number)=>{const at=q.offset+y*q.rowBytes+x*target.step+target.offset;if(wideOutput){data[at]=value>>8;data[at+1]=value&255;}else data[at]=value;};
   if(sample.constant!==null){for(let x=0;x<q.width;x++){if((x&4095)===0)signal?.throwIfAborted();write(x,wideOutput&&target.name==='A'?65535:sample.constant);}continue;}
   const orderedDither=wideInput&&!wideOutput&&output.pixelFormat!=='ya8'&&['Y','U','V'].includes(target.name)?(x:number)=>gray16Dither[y&7]![(x+(target.name==='V'?3:0))&7]!*4096:null;
   const packedSingle=packedWide&&(v===null||v.taps===1),packedOptimized=v!==null&&(v.taps===1||v.taps===2&&v.coefficients[y*v.taps]!+(v.coefficients[y*v.taps+1]??0)===4096&&(v.coefficients[y*v.taps+1]??0)>=0&&(v.coefficients[y*v.taps+1]??0)<=4096),packedGeneral=packedWide&&v!==null&&!packedOptimized;
   // Pinned yuv2ya16_1 tests alpha bit 8 before clipping; retain wrapped negative overshoot.
   const packedValue=(value:number)=>packedSingle&&target.name==='A'&&!(value&256)?value:Math.max(0,Math.min(65535,value));
   const convert=(sum:number)=>packedWide?packedValue(((sum|0)>>15)+(packedGeneral?32768+(target.name==='Y'?8:0):0)):wideOutput?32768+Math.max(-32768,Math.min(32767,(sum|0)>>15)):sample.q9?clip(((((sum|0)>>10)-(c?.yOffset??0)*512)*(c?.luma??8192)+2097152|0)>>22):clip((sum|0)>>19);
   if(!v){for(let x=0;x<q.width;x++){if((x&4095)===0)signal?.throwIfAborted();write(x,wideOutput?(packedWide?packedValue(horizontal(y,x)>>3):Math.max(0,Math.min(65535,(horizontal(y,x)+4)>>3))):convert(horizontal(y,x)*4096+(sample.q9?0:orderedDither?orderedDither(x):262144)));}continue;}
   const second=v.coefficients[y*v.taps+1]??0,optimized=v.taps===1||v.taps===2&&v.coefficients[y*v.taps]!+second===4096&&second>=0&&second<=4096;
   if(orderedDither&&!sample.q9)for(let x=0;x<q.width;x++)sums[x]=orderedDither(x);else sums.fill(packedWide?(packedGeneral?(target.name==='Y'?0:16384)-1073741824:0):wideOutput?16384-1073741824:sample.q9?(output.pixelFormat==='gbrp'||!optimized?512:0):wideInput&&output.pixelFormat==='ya8'&&optimized&&v.taps===2?0:262144);
   for(let j=0;j<v.taps;j++){
    const coefficient=v.coefficients[y*v.taps+j]!;if(coefficient===0)continue;
    for(let x=0;x<q.width;x++){if((x&4095)===0)signal?.throwIfAborted();sums[x]=sums[x]!+horizontal(v.positions[y]!+j,x)*coefficient;}
   }
   for(let x=0;x<q.width;x++)write(x,convert(sums[x]!));
  }
 }
 return data;
}
