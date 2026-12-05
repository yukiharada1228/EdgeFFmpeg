import {monoColorSample} from './mono-color.js';
import type {MonoColors} from './mono-color.js';
// SPDX-License-Identifier: LGPL-2.1-or-later
// Copyright (C) 2001-2012 Michael Niedermayer <michaelni@gmx.at>
// See ../NOTICE and ../LICENSES/LGPL-2.1-or-later.txt.
// Adapted from pinned input.c rgb48/64ToY/UV, swscale.c hScale16To15/19,
// and output.c yuv2rgba64_full_1/2/X at 946fcce07b6dcd0331c8cc609192aeff5e1924f8.
import {pixelLayout,scaleSampleAspectRatio} from '@edge-ffmpeg/avutil';
import type {VideoFrameData,Rational} from '@edge-ffmpeg/avutil';
import {bicubicAxis,bicubicAxisBound} from './chroma-filter.js';
import {renderComponentResize,componentResizeSamples} from './component-resize.js';
import {paletteChannel,paletteYuv} from './palette.js';
import {rgbLuma,rgbChromaQ6} from './color.js';
import {convertedColorMetadata} from './inverse-coefficients.js';
import type {PixelArithmetic} from './inverse.js';
const orders:Record<string,string>={rgb48be:'RGB',rgba64be:'RGBA',rgb24:'RGB',bgr24:'BGR',rgba:'RGBA',bgra:'BGRA',argb:'ARGB',abgr:'ABGR',gbrp:'GBR'};
export const isWideRgb=(format:string)=>format==='rgb48be'||format==='rgba64be';
const graySources=['gray','gray8','ya8','gray16be','ya16be'],monoSources=['monow','monob'];
const sourceHasAlpha=(source:string)=>['ya8','ya16be','pal8'].includes(source)||orders[source]?.includes('A')===true;
export const canResizeWideRgb=(source:string,target:string)=>isWideRgb(source)&&(Object.hasOwn(orders,target)||['gray','gray8','ya8','gray16be','ya16be'].includes(target))||isWideRgb(target)&&(Object.hasOwn(orders,source)||graySources.includes(source)||monoSources.includes(source)||source==='pal8');
export function wideRgbStateBytes(source:string,sw:number,sh:number,dw:number,dh:number,target:string,arithmetic:PixelArithmetic='aarch64'):number{
 if(!canResizeWideRgb(source,target)||!['scalar','aarch64','x86_64'].includes(arithmetic))throw new RangeError('Unsupported wide RGB configuration');
 pixelLayout(source==='gray8'?'gray':source,sw,sh);pixelLayout(target,dw,dh);if(sw===dw&&sh===dh&&isWideRgb(source)&&isWideRgb(target))return 0;
 const cw=sw%2===0&&dw<=sw/2?sw/2:sw,keys=new Set<string>();let bytes=0n;
 for(const [src,dst,one]of [[sw,dw,16384],[cw,dw,16384],[sh,dh,4096]]){const key=`${src}/${dst}/${one}`;if(keys.has(key))continue;keys.add(key);bytes+=BigInt(bicubicAxisBound(src!,dst!,one!,arithmetic==='scalar'?1:undefined).bytes);}
 bytes+=BigInt(Object.hasOwn(orders,target)?(sourceHasAlpha(source)&&orders[target]!.includes('A')?16:12)*dw:sh===dh?0:4*dw);
 if(bytes>BigInt(Number.MAX_SAFE_INTEGER))throw new RangeError('Wide RGB state exceeds safe size');return Number(bytes);
}
export function resizeWideRgb(frame:VideoFrameData,width:number,height:number,options:{maxFrameBytes:number;maxStateBytes?:number;outputPixelFormat?:string;arithmetic?:PixelArithmetic;signal?:AbortSignal}):VideoFrameData{
 const target=options.outputPixelFormat??frame.pixelFormat,arithmetic=options.arithmetic??'aarch64',signal=options.signal;signal?.throwIfAborted();
 const state=wideRgbStateBytes(frame.pixelFormat,frame.width,frame.height,width,height,target,arithmetic),input=pixelLayout(frame.pixelFormat==='gray8'?'gray':frame.pixelFormat,frame.width,frame.height),output=pixelLayout(target,width,height),max=options.maxFrameBytes,maxState=options.maxStateBytes??max;
 if(!Number.isSafeInteger(max)||max<1||input.bytes>max||output.bytes>max)throw new RangeError('Wide RGB frame exceeds allocation limit');
 if(frame.planes.length!==input.planes.length||frame.linesizes.length!==input.planes.length)throw new RangeError('Invalid wide RGB plane count');let storage=0;for(const [i,p]of input.planes.entries()){const data=frame.planes[i],stride=frame.linesizes[i];if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<p.rowBytes||stride!>2147483647||data.length<stride!*(p.height-1)+p.rowBytes)throw new RangeError('Invalid wide RGB plane storage');storage+=data.length;if(!Number.isSafeInteger(storage)||storage>max)throw new RangeError('Invalid wide RGB plane storage');}
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new RangeError('Invalid wide RGB timestamp');
 if(!Number.isSafeInteger(maxState)||maxState<state)throw new RangeError('Wide RGB state exceeds allocation limit');
 const axes=new Map<string,ReturnType<typeof bicubicAxis>>(),axis=(one:number,src:number,dst:number)=>{const key=`${one}/${src}/${dst}`;if(!axes.has(key))axes.set(key,bicubicAxis(src,dst,one,maxState,signal,arithmetic==='scalar'?1:undefined));return axes.get(key)!;};
 const bytes=Object.hasOwn(orders,output.pixelFormat)?renderWideRgb(frame,output.pixelFormat,width,height,axis,signal):renderComponentResize(frame,output,componentResizeSamples(input,output),frame.height===height?0:width,axis,signal);
 const metadata=convertedColorMetadata(frame.metadata,Object.hasOwn(orders,frame.pixelFormat)||frame.pixelFormat==='pal8',Object.hasOwn(orders,output.pixelFormat),['gray','ya8','gray16be','ya16be'].includes(output.pixelFormat),width!==frame.width||height!==frame.height||input.pixelFormat!==output.pixelFormat);if(metadata.sampleAspectRatio!==undefined&&(width!==frame.width||height!==frame.height))metadata.sampleAspectRatio=scaleSampleAspectRatio(metadata.sampleAspectRatio as Rational,frame.width,frame.height,width,height);
 return {width,height,pixelFormat:output.pixelFormat,planes:output.planes.map(p=>bytes.subarray(p.offset,p.offset+p.bytes)),linesizes:output.planes.map(p=>p.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata};
}
export function renderWideRgb(frame:VideoFrameData,target:string,dw:number,dh:number,axis:(one:number,src:number,dst:number)=>ReturnType<typeof bicubicAxis>,signal?:AbortSignal,mapped?:MonoColors):Uint8Array{
 const sw=frame.width,sh=frame.height,order=orders[frame.pixelFormat],sourceWide=isWideRgb(frame.pixelFormat)||!!mapped,gray=graySources.includes(frame.pixelFormat)&&!mapped,mono=monoSources.includes(frame.pixelFormat)&&!mapped,palette=frame.pixelFormat==='pal8',word=sourceWide||['gray16be','ya16be'].includes(frame.pixelFormat),destination=orders[target]!,wide=isWideRgb(target),planar=target==='gbrp',hasAlpha=sourceHasAlpha(frame.pixelFormat)&&destination.includes('A'),data=new Uint8Array(dw*dh*destination.length*(wide?2:1)),clip=(n:number,max=255)=>Math.max(0,Math.min(max,n));
 const read=(channel:number,y:number,x:number)=>{if(mapped)return monoColorSample(frame,mapped,channel,y,x);if(palette)return paletteChannel(frame,channel===3?'A':'RGB'[channel]!,y,x);if(mono){const bit=(frame.planes[0]![y*frame.linesizes[0]!+(x>>3)]!>>(7-(x&7)))&1;return (bit^(frame.pixelFormat==='monow'?1:0))*16383;}const plane=frame.pixelFormat==='gbrp'?order!.indexOf('RGB'[channel]!):0,step=gray?frame.pixelFormat==='ya16be'?4:frame.pixelFormat==='ya8'||word?2:1:frame.pixelFormat==='gbrp'?1:order!.length*(word?2:1),offset=gray?(channel===3?(word?2:1):0):frame.pixelFormat==='gbrp'?0:order!.indexOf(channel===3?'A':'RGB'[channel]!)*(word?2:1),at=y*frame.linesizes[plane]!+x*step+offset;return word?frame.planes[plane]![at]!*256+frame.planes[plane]![at+1]!:frame.planes[plane]![at]!;};
 const write=(channel:number,y:number,x:number,value:number)=>{const at=planar?channel*dw*dh+y*dw+x:(y*dw*destination.length+x*destination.length+channel)*(wide?2:1);if(wide){data[at]=value>>8;data[at+1]=value&255;}else data[at]=value;};
 if(sw===dw&&sh===dh&&wide&&sourceWide){for(let y=0;y<dh;y++){signal?.throwIfAborted();for(let x=0;x<dw;x++){if((x&4095)===0)signal?.throwIfAborted();for(let c=0;c<destination.length;c++)write(c,y,x,c<3?read(c,y,x):hasAlpha?read(3,y,x):65535);}}return data;}
 const half=!gray&&!mono&&!palette&&sw%2===0&&dw<=sw/2,h=axis(16384,sw,dw),hc=axis(16384,half?sw/2:sw,dw),v=axis(4096,sh,dh),rows=Array.from({length:hasAlpha?4:3},()=>new Int32Array(dw));
 const sample=(c:number,y:number,x:number)=>{if(c===3){const alpha=read(3,y,x);return word||gray?alpha:alpha*64+(alpha>>2);}if(gray||mono)return c===0?read(0,y,x):word?32768:mono?8192:128;if(palette)return paletteYuv(frame,c===0?'Y':c===1?'U':'V',y,x)*64;let r=read(0,y,x*(c&&half?2:1)),g=read(1,y,x*(c&&half?2:1)),b=read(2,y,x*(c&&half?2:1));if(c&&half){r+=read(0,y,2*x+1);g+=read(1,y,2*x+1);b+=read(2,y,2*x+1);if(word){r=(r+1)>>1;g=(g+1)>>1;b=(b+1)>>1;}}return word?Math.floor((c===0?rgbLuma(r,g,b)+134234112:c===1?-4865*r-9528*g+14392*b+1073758208:14392*r-12061*g-2332*b+1073758208)/32768):c===0?Math.floor((rgbLuma(r,g,b)+524544)/512):rgbChromaQ6(c===1?'U':'V',r,g,b,c&&half?2:1);};
 for(let y=0;y<dh;y++){
  signal?.throwIfAborted();const taps=v?.taps??1,first=v?.positions[y]??y,second=v?.coefficients[y*taps+1]??0,optimized=taps===1||taps===2&&v!.coefficients[y*taps]!+second===4096&&second>=0&&second<=4096;
  for(let c=0;c<rows.length;c++){
   const a=c===1||c===2?hc:h,row=rows[c]!;row.fill(wide?(optimized?0:-1073741824):c===3?262144:planar||!optimized?512:0);
   for(let j=0;j<taps;j++){const coefficient=v?.coefficients[y*taps+j]??4096;if(!coefficient)continue;for(let x=0;x<dw;x++){if((x&4095)===0)signal?.throwIfAborted();let sum=0;if(a)for(let k=0;k<a.taps;k++){if((k&4095)===0)signal?.throwIfAborted();const weight=a.coefficients[x*a.taps+k]!;if(weight)sum+=sample(c,first+j,a.positions[x]!+k)*weight;}else sum=sample(c,first+j,x)*16384;row[x]=row[x]!+Math.min(wide?524287:32767,Math.floor(sum/(word?(wide?2048:32768):gray?8:512)))*coefficient;}}
   for(let x=0;x<dw;x++)row[x]=wide?(c===3?clip(((row[x]!>>1)+(optimized?8192:536879104))|0,1073741823)>>14:(row[x]!>>14)+(optimized?0:65536)):c===3?clip(row[x]!>>19):row[x]!>>10;
  }
  for(let x=0;x<dw;x++){
   if((x&4095)===0)signal?.throwIfAborted();const Y=(rows[0]![x]!-(gray?0:8192))*(gray?8192:9539)+(wide?8192-536870912:2097152),U=rows[1]![x]!-65536,V=rows[2]![x]!-65536,r=clip((((Y+V*13075)|0)>>(wide?14:22))+(wide?32768:0),wide?65535:255),g=clip((((Y+U*-3209+V*-6660)|0)>>(wide?14:22))+(wide?32768:0),wide?65535:255),b=clip((((Y+U*16525)|0)>>(wide?14:22))+(wide?32768:0),wide?65535:255);
   for(let c=0;c<destination.length;c++)write(c,y,x,destination[c]==='R'?r:destination[c]==='G'?g:destination[c]==='B'?b:hasAlpha?rows[3]![x]!:wide?65535:255);
  }
 }
 return data;
}
