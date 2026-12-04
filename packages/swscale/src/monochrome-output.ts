import {paletteYuv} from './palette.js';
import {lowColorFormats} from './low-color.js';
// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned output.c yuv2mono_{1,2,X}, yuv2rgb.c ordered mono,
// input.c, swscale.c and slice.c fill_ones. See ../NOTICE.
import type {VideoFrameData,PixelLayout} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {PixelArithmetic} from './inverse.js';
import type {ChromaAxis} from './chroma-filter.js';
import {rgbLuma} from './color.js';
import {table} from './inverse.js';
import {frameInverseCoefficients} from './inverse-coefficients.js';
export const monochromeOutputFormats=['monow','monob'] as const;
export const monochromeInputFormats=['gray16be','ya16be','rgb48be','rgba64be','ya8','gray','rgb24','bgr24','rgba','bgra','argb','abgr','gbrp','yuv420p','yuv422p','yuv444p','yuva420p','nv12','nv21','monow','monob',...lowColorFormats] as const;
export const monochromeChromaHeight=(format:string,height:number)=>['yuv420p','yuva420p','nv12','nv21'].includes(format)?Math.ceil(height/2):height;
const dither=[[117,62,158,103,113,58,155,100],[34,199,21,186,31,196,17,182],[144,89,131,76,141,86,127,72],[0,165,41,206,10,175,52,217],[110,55,151,96,120,65,162,107],[28,193,14,179,38,203,24,189],[138,83,124,69,148,93,134,79],[7,172,48,213,3,168,45,210]];
const rgbOrders:Record<string,string>={rgb48be:'RGB',rgba64be:'RGBA',rgb24:'RGB',bgr24:'BGR',rgba:'RGBA',bgra:'BGRA',argb:'ARGB',abgr:'ABGR',gbrp:'GBR'};
/** Ordered default dither. Non-visible tail bits deliberately follow Native's
 * distinct optimized/general writers, including initialized neutral row padding. */
export function renderMonochromeOutput(frame:VideoFrameData,output:PixelLayout,axis:(one:number,src:number,dst:number)=>ChromaAxis|null,signal?:AbortSignal,arithmetic:PixelArithmetic='aarch64'):Uint8Array{
 const input=pixelLayout(frame.pixelFormat,frame.width,frame.height),format=input.pixelFormat,{width,height}=output,data=new Uint8Array(output.bytes),rowBytes=output.planes[0]!.rowBytes,invert=output.pixelFormat==='monow';
 const put=(at:number,value:number)=>{data[at]=(invert?~value:value)&255;};
 if(format===output.pixelFormat&&frame.width===width&&frame.height===height){for(let y=0;y<height;y++){signal?.throwIfAborted();data.set(frame.planes[0]!.subarray(y*frame.linesizes[0]!,y*frame.linesizes[0]!+rowBytes),y*rowBytes);}return data;}
 // Legacy planar unscaled monoblack uses its own table and paired-row tail.
 if(output.pixelFormat==='monob'&&['yuv420p','yuv422p','yuva420p'].includes(format)&&frame.width===width&&frame.height===height&&height%2===0){
  const c=frameInverseCoefficients(frame.metadata),wire=(offset:number)=>{for(const [i,p]of input.planes.entries())if(offset>=p.offset&&offset<p.offset+p.bytes){const local=offset-p.offset;return frame.planes[i]![Math.floor(local/p.rowBytes)*frame.linesizes[i]!+local%p.rowBytes]!;}return 0;},bit=(y:number,x:number)=>table(1,wire(y*width+x)+dither[y&7]![x&7]!-110,128,128,c)>>7;
  for(let y=0;y<height;y+=2){signal?.throwIfAborted();const blocks=Math.floor(width/8);for(let block=0;block<blocks;block++){let a=0,b=0;for(let i=0;i<8;i++){a=2*a+bit(y,block*8+i);b=2*b+bit(y+1,block*8+i);}put(y*rowBytes+block,a);put((y+1)*rowBytes+block,b);}
   let left=width&7;if(left){let a=0,b=0;const pair=(row:number,i:number,old:number)=>{if(left){left--;return 4*old+2*bit(row,blocks*8+i)+bit(row,blocks*8+i+1);}return 4*old;};a=pair(y,0,a);b=pair(y+1,0,b);b=pair(y+1,2,b);a=pair(y,2,a);a=pair(y,4,a);b=pair(y+1,4,b);b=pair(y+1,6,b);a=pair(y,6,a);put(y*rowBytes+blocks,a);put((y+1)*rowBytes+blocks,b);}
  }return data;
 }
 const h=axis(16384,frame.width,width),v=axis(4096,frame.height,height),cv=axis(4096,monochromeChromaHeight(format,frame.height),height),wide=['gray16be','ya16be','rgb48be','rgba64be'].includes(format),mono=format==='monow'||format==='monob',order=rgbOrders[format],rgb=order!==undefined;
 const read=(y:number,x:number)=>{if(mono){const bit=(frame.planes[0]![y*frame.linesizes[0]!+(x>>3)]!>>(7-(x&7)))&1;return (bit^(format==='monow'?1:0))*16383;}
  if(rgb){const component=(name:string)=>{const i=order.indexOf(name);if(wide){const at=y*frame.linesizes[0]!+2*(x*order.length+i);return frame.planes[0]![at]!*256+frame.planes[0]![at+1]!;}return format==='gbrp'?frame.planes[i]![y*frame.linesizes[i]!+x]!:frame.planes[0]![y*frame.linesizes[0]!+x*order.length+i]!;};return Math.floor((rgbLuma(component('R'),component('G'),component('B'))+(wide?134234112:524544))/(wide?32768:512));}
  if(format==='pal8')return paletteYuv(frame,'Y',y,x);
  if(lowColorFormats.includes(format as 'rgb8')){const i=frame.planes[0]![y*frame.linesizes[0]!+x]!,r=format==='rgb8'?(i>>5)*36:format==='bgr8'?(i&7)*36:format==='rgb4_byte'?(i>>3)*255:(i&1)*255,g=(format==='rgb8'?(i>>2)&7:format==='bgr8'?(i>>3)&7:(i>>1)&3)*(format.endsWith('8')?36:85),b=format==='rgb8'?(i&3)*85:format==='bgr8'?(i>>6)*85:format==='rgb4_byte'?(i&1)*255:(i>>3)*255;return Math.max(0,Math.min(255,Math.floor((rgbLuma(r,g,b)+16384)/32768)+16));}
  const at=y*frame.linesizes[0]!+x*(format==='ya16be'?4:format==='ya8'||wide?2:1);return wide?frame.planes[0]![at]!*256+frame.planes[0]![at+1]!:frame.planes[0]![at]!;
 };
 const horizontal=(y:number,x:number)=>{if(x>=width){if(arithmetic==='aarch64'&&h&&h.taps>4&&x<Math.ceil(width/4)*4)x=width-1;else return 16384;}let sum=0;if(h){for(let k=0;k<h.taps;k++){const coeff=h.coefficients[x*h.taps+k]!;if(coeff)sum+=read(y,h.positions[x]!+k)*coeff;}}else sum=read(y,x)*16384;return Math.min(32767,Math.floor(sum/(wide?32768:mono||rgb?8192:128)));};
 const valid2=(filter:ChromaAxis|null,y:number)=>{if(!filter||filter.taps===1)return true;if(filter.taps!==2)return false;const a=filter.coefficients[y*2]!,b=filter.coefficients[y*2+1]!;return a+b===4096&&b>=0&&b<=4096;};
 for(let y=0;y<height;y++){
  signal?.throwIfAborted();const taps=v?.taps??1,first=v?.positions[y]??y,mode=taps===1&&valid2(cv,y)?1:taps===2&&(cv?.taps??1)===2&&valid2(v,y)&&valid2(cv,y)?2:3;
  const sample=(x:number)=>{if(mode===1)return (horizontal(first,x)+64)>>7;let sum=mode===3?262144:0;for(let j=0;j<taps;j++){const coefficient=v?.coefficients[y*taps+j]??4096;if(coefficient)sum+=horizontal(first+j,x)*coefficient;}const value=(sum|0)>>19;return mode===3&&(value&256)?Math.max(0,Math.min(255,value)):value;};
  if(mode!==3){for(let start=0;start<width;start+=8){let acc=0;for(let i=0;i<8;i++)acc=2*acc+Number(sample(start+i)+dither[y&7]![i]!>=234);put(y*rowBytes+(start>>3),acc);}}
  else{let acc=0;const end=Math.ceil(width/2)*2;for(let x=0;x<end;x++){if((x&4095)===0)signal?.throwIfAborted();acc=(2*acc+Number(sample(x)+dither[y&7]![x&7]!>=234))>>>0;if((x&7)===7)put(y*rowBytes+(x>>3),acc);}if(end&6)put(y*rowBytes+((end-1)>>3),acc);}
 }
 return data;
}
