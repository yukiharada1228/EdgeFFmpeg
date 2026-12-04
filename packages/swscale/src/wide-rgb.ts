// SPDX-License-Identifier: LGPL-2.1-or-later
// Copyright (C) 2001-2012 Michael Niedermayer <michaelni@gmx.at>
// See ../NOTICE and ../LICENSES/LGPL-2.1-or-later.txt.
// Adapted from pinned input.c rgb48/64ToY/UV, swscale.c hScale16To15/19,
// and output.c yuv2rgba64_full_1/2/X at 946fcce07b6dcd0331c8cc609192aeff5e1924f8.
import {pixelLayout,scaleSampleAspectRatio} from '@edge-ffmpeg/avutil';
import type {VideoFrameData,Rational} from '@edge-ffmpeg/avutil';
import {bicubicAxis,bicubicAxisBound} from './chroma-filter.js';
import {renderComponentResize,componentResizeSamples} from './component-resize.js';
import {convertedColorMetadata} from './inverse-coefficients.js';
import type {PixelArithmetic} from './inverse.js';
const orders:Record<string,string>={rgb48be:'RGB',rgba64be:'RGBA',rgb24:'RGB',bgr24:'BGR',rgba:'RGBA',bgra:'BGRA',argb:'ARGB',abgr:'ABGR',gbrp:'GBR'};
export const isWideRgb=(format:string)=>format==='rgb48be'||format==='rgba64be';
export const canResizeWideRgb=(source:string,target:string)=>isWideRgb(source)&&(Object.hasOwn(orders,target)||['gray','gray8','ya8','gray16be','ya16be'].includes(target));
export function wideRgbStateBytes(source:string,sw:number,sh:number,dw:number,dh:number,target:string,arithmetic:PixelArithmetic='aarch64'):number{
 if(!canResizeWideRgb(source,target)||!['scalar','aarch64','x86_64'].includes(arithmetic))throw new RangeError('Unsupported wide RGB configuration');
 pixelLayout(source,sw,sh);pixelLayout(target,dw,dh);if(sw===dw&&sh===dh&&isWideRgb(target))return 0;
 const cw=sw%2===0&&dw<=sw/2?sw/2:sw,keys=new Set<string>();let bytes=0n;
 for(const [src,dst,one]of [[sw,dw,16384],[cw,dw,16384],[sh,dh,4096]]){const key=`${src}/${dst}/${one}`;if(keys.has(key))continue;keys.add(key);bytes+=BigInt(bicubicAxisBound(src!,dst!,one!,arithmetic==='scalar'?1:undefined).bytes);}
 bytes+=BigInt(Object.hasOwn(orders,target)?(source==='rgba64be'&&orders[target]!.includes('A')?16:12)*dw:sh===dh?0:4*dw);
 if(bytes>BigInt(Number.MAX_SAFE_INTEGER))throw new RangeError('Wide RGB state exceeds safe size');return Number(bytes);
}
export function resizeWideRgb(frame:VideoFrameData,width:number,height:number,options:{maxFrameBytes:number;maxStateBytes?:number;outputPixelFormat?:string;arithmetic?:PixelArithmetic;signal?:AbortSignal}):VideoFrameData{
 const target=options.outputPixelFormat??frame.pixelFormat,arithmetic=options.arithmetic??'aarch64',signal=options.signal;signal?.throwIfAborted();
 const state=wideRgbStateBytes(frame.pixelFormat,frame.width,frame.height,width,height,target,arithmetic),input=pixelLayout(frame.pixelFormat,frame.width,frame.height),output=pixelLayout(target,width,height),max=options.maxFrameBytes,maxState=options.maxStateBytes??max;
 if(!Number.isSafeInteger(max)||max<1||input.bytes>max||output.bytes>max)throw new RangeError('Wide RGB frame exceeds allocation limit');
 const data=frame.planes[0],stride=frame.linesizes[0];if(frame.planes.length!==1||frame.linesizes.length!==1||!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<input.planes[0]!.rowBytes||stride!>2147483647||data.length<stride!*(frame.height-1)+input.planes[0]!.rowBytes||data.length>max)throw new RangeError('Invalid wide RGB plane storage');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new RangeError('Invalid wide RGB timestamp');
 if(!Number.isSafeInteger(maxState)||maxState<state)throw new RangeError('Wide RGB state exceeds allocation limit');
 const axes=new Map<string,ReturnType<typeof bicubicAxis>>(),axis=(one:number,src:number,dst:number)=>{const key=`${one}/${src}/${dst}`;if(!axes.has(key))axes.set(key,bicubicAxis(src,dst,one,maxState,signal,arithmetic==='scalar'?1:undefined));return axes.get(key)!;};
 const bytes=Object.hasOwn(orders,output.pixelFormat)?renderWideRgb(frame,output.pixelFormat,width,height,axis,signal):renderComponentResize(frame,output,componentResizeSamples(input,output),frame.height===height?0:width,axis,signal);
 const metadata=convertedColorMetadata(frame.metadata,true,Object.hasOwn(orders,output.pixelFormat),['gray','ya8','gray16be','ya16be'].includes(output.pixelFormat));if(metadata.sampleAspectRatio!==undefined&&(width!==frame.width||height!==frame.height))metadata.sampleAspectRatio=scaleSampleAspectRatio(metadata.sampleAspectRatio as Rational,frame.width,frame.height,width,height);
 return {width,height,pixelFormat:output.pixelFormat,planes:output.planes.map(p=>bytes.subarray(p.offset,p.offset+p.bytes)),linesizes:output.planes.map(p=>p.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata};
}
function renderWideRgb(frame:VideoFrameData,target:string,dw:number,dh:number,axis:(one:number,src:number,dst:number)=>ReturnType<typeof bicubicAxis>,signal?:AbortSignal):Uint8Array{
 const sw=frame.width,sh=frame.height,order=orders[frame.pixelFormat]!,destination=orders[target]!,wide=isWideRgb(target),planar=target==='gbrp',hasAlpha=order.includes('A')&&destination.includes('A'),data=new Uint8Array(dw*dh*destination.length*(wide?2:1)),clip=(n:number,max=255)=>Math.max(0,Math.min(max,n));
 const read=(channel:number,y:number,x:number)=>{const at=y*frame.linesizes[0]!+2*(x*order.length+channel);return frame.planes[0]![at]!*256+frame.planes[0]![at+1]!;};
 const write=(channel:number,y:number,x:number,value:number)=>{const at=planar?channel*dw*dh+y*dw+x:(y*dw*destination.length+x*destination.length+channel)*(wide?2:1);if(wide){data[at]=value>>8;data[at+1]=value&255;}else data[at]=value;};
 if(sw===dw&&sh===dh&&wide){for(let y=0;y<dh;y++){signal?.throwIfAborted();for(let x=0;x<dw;x++){if((x&4095)===0)signal?.throwIfAborted();for(let c=0;c<destination.length;c++)write(c,y,x,c<3?read(c,y,x):hasAlpha?read(3,y,x):65535);}}return data;}
 const half=sw%2===0&&dw<=sw/2,h=axis(16384,sw,dw),hc=axis(16384,half?sw/2:sw,dw),v=axis(4096,sh,dh),rows=Array.from({length:hasAlpha?4:3},()=>new Int32Array(dw));
 const sample=(c:number,y:number,x:number)=>{if(c===3)return read(3,y,x);let r=read(0,y,x*(c&&half?2:1)),g=read(1,y,x*(c&&half?2:1)),b=read(2,y,x*(c&&half?2:1));if(c&&half){r=(r+read(0,y,2*x+1)+1)>>1;g=(g+read(1,y,2*x+1)+1)>>1;b=(b+read(2,y,2*x+1)+1)>>1;}return Math.floor((c===0?8414*r+16519*g+3208*b+134234112:c===1?-4865*r-9528*g+14392*b+1073758208:14392*r-12061*g-2332*b+1073758208)/32768);};
 for(let y=0;y<dh;y++){
  signal?.throwIfAborted();const taps=v?.taps??1,first=v?.positions[y]??y,second=v?.coefficients[y*taps+1]??0,optimized=taps===1||taps===2&&v!.coefficients[y*taps]!+second===4096&&second>=0&&second<=4096;
  for(let c=0;c<rows.length;c++){
   const a=c===1||c===2?hc:h,row=rows[c]!;row.fill(wide?(optimized?0:-1073741824):c===3?262144:planar||!optimized?512:0);
   for(let j=0;j<taps;j++){const coefficient=v?.coefficients[y*taps+j]??4096;if(!coefficient)continue;for(let x=0;x<dw;x++){if((x&4095)===0)signal?.throwIfAborted();let sum=0;if(a)for(let k=0;k<a.taps;k++){if((k&4095)===0)signal?.throwIfAborted();const weight=a.coefficients[x*a.taps+k]!;if(weight)sum+=sample(c,first+j,a.positions[x]!+k)*weight;}else sum=sample(c,first+j,x)*16384;row[x]=row[x]!+Math.min(wide?524287:32767,Math.floor(sum/(wide?2048:32768)))*coefficient;}}
   for(let x=0;x<dw;x++)row[x]=wide?(c===3?clip(((row[x]!>>1)+(optimized?8192:536879104))|0,1073741823)>>14:(row[x]!>>14)+(optimized?0:65536)):c===3?clip(row[x]!>>19):row[x]!>>10;
  }
  for(let x=0;x<dw;x++){
   if((x&4095)===0)signal?.throwIfAborted();const Y=(rows[0]![x]!-8192)*9539+(wide?8192-536870912:2097152),U=rows[1]![x]!-65536,V=rows[2]![x]!-65536,r=clip((((Y+V*13075)|0)>>(wide?14:22))+(wide?32768:0),wide?65535:255),g=clip((((Y+U*-3209+V*-6660)|0)>>(wide?14:22))+(wide?32768:0),wide?65535:255),b=clip((((Y+U*16525)|0)>>(wide?14:22))+(wide?32768:0),wide?65535:255);
   for(let c=0;c<destination.length;c++)write(c,y,x,destination[c]==='R'?r:destination[c]==='G'?g:destination[c]==='B'?b:hasAlpha?rows[3]![x]!:wide?65535:255);
  }
 }
 return data;
}
