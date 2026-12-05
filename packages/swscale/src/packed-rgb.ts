// SPDX-License-Identifier: LGPL-2.1-or-later
// Pinned libswscale input.c RGB16 Q6 ingestion, output.c ordered RGB16 tables
// and rgb2rgb_template.c unscaled packing. Same-depth endian swaps follow
// swscale_unscaled.c bswap_16bpc and preserve unused bits. RGB444/BGR444
// channel exchange follows rgb2rgb.c rgb12tobgr12 including high bits. See ../NOTICE.
import type {VideoFrameData,PixelLayout} from '@edge-ffmpeg/avutil';
import type {ChromaAxis} from './chroma-filter.js';
import {rgbLuma,rgbChromaQ6} from './color.js';
import {table} from './inverse.js';
import {frameInverseCoefficients} from './inverse-coefficients.js';
export const isPackedRgb=(name:string)=>['bgr555le','bgr555be','bgr565le','bgr565be','bgr444le','bgr444be','rgb555le','rgb565le','rgb444le','rgb555be','rgb565be','rgb444be'].includes(name);
const orders:Readonly<Record<string,string>>={rgb24:'RGB',bgr24:'BGR',rgba:'RGBA',bgra:'BGRA',argb:'ARGB',abgr:'ABGR',rgb0:'RGBX',bgr0:'BGRX','0rgb':'XRGB','0bgr':'XBGR',gbrp:'GBR'};
export const packedRgbSource=(name:string)=>isPackedRgb(name)||Object.hasOwn(orders,name);
const depth=(name:string)=>name.slice(3,6)==='444'?12:name.slice(3,6)==='555'?15:16;
export const packedRgbNeedsDither=(source:string,target:string)=>!isPackedRgb(source)||depth(target)<depth(source)||source.slice(3,6)==='444'&&(target.slice(3,6)==='565'||target.slice(3,6)==='555'&&source.slice(0,3)!==target.slice(0,3));
export function packedRgbChannel(frame:VideoFrameData,name:string,y:number,x:number):number{
 const at=y*frame.linesizes[0]!+2*x,word=frame.pixelFormat.endsWith('be')?256*frame.planes[0]![at]!+frame.planes[0]![at+1]!:frame.planes[0]![at]!+256*frame.planes[0]![at+1]!,four=frame.pixelFormat.slice(3,6)==='444',bits=four?4:frame.pixelFormat.slice(3,6)==='565'&&name==='G'?6:5,shift=name===(frame.pixelFormat.startsWith('bgr')?'R':'B')?0:name==='G'?(four?4:5):four?8:frame.pixelFormat.slice(3,6)==='565'?11:10;
 return ((word>>>shift)&((1<<bits)-1))*(1<<(8-bits));
}
function channel(frame:VideoFrameData,name:string,y:number,x:number){if(isPackedRgb(frame.pixelFormat))return packedRgbChannel(frame,name,y,x);const order=orders[frame.pixelFormat]!,component=order.indexOf(name);return frame.pixelFormat==='gbrp'?frame.planes[component]![y*frame.linesizes[component]!+x]!:frame.planes[0]![y*frame.linesizes[0]!+x*order.length+component]!;}
function word(format:string,r:number,g:number,b:number){if(format.startsWith('bgr'))[r,b]=[b,r];return format.slice(3,6)==='565'?((r>>3)<<11)|((g>>2)<<5)|(b>>3):format.slice(3,6)==='555'?((r>>3)<<10)|((g>>3)<<5)|(b>>3):((r>>4)<<8)|((g>>4)<<4)|(b>>4);}
export function convertPackedRgb(frame:VideoFrameData,output:PixelLayout,signal?:AbortSignal):Uint8Array{
 const data=new Uint8Array(output.bytes);if(frame.pixelFormat.slice(0,-2)===output.pixelFormat.slice(0,-2)){for(let y=0;y<frame.height;y++){signal?.throwIfAborted();if(frame.pixelFormat===output.pixelFormat)data.set(frame.planes[0]!.subarray(y*frame.linesizes[0]!,y*frame.linesizes[0]!+output.width*2),y*output.width*2);else for(let x=0;x<output.width;x++){if((x&4095)===0)signal?.throwIfAborted();const from=y*frame.linesizes[0]!+2*x,to=2*(y*output.width+x);data[to]=frame.planes[0]![from+1]!;data[to+1]=frame.planes[0]![from]!;}}return data;}for(let y=0;y<frame.height;y++){signal?.throwIfAborted();for(let x=0;x<frame.width;x++){if((x&4095)===0)signal?.throwIfAborted();let r=channel(frame,'R',y,x),g=channel(frame,'G',y,x),b=channel(frame,'B',y,x);if(frame.pixelFormat.slice(3,6)==='444'&&output.pixelFormat.slice(3,6)==='555'){r+=(r>>7)*8;g+=(g>>7)*8;b+=(b>>7)*8;}let value=word(output.pixelFormat,r,g,b);if(frame.pixelFormat.slice(3,6)==='444'&&output.pixelFormat.slice(3,6)==='444'){const from=y*frame.linesizes[0]!+2*x,a=frame.planes[0]![from]!,b=frame.planes[0]![from+1]!,raw=frame.pixelFormat.endsWith('be')?a*256+b:a+b*256;value=((raw<<8)|(raw&240)|(raw>>>8))&4095;}const at=2*(y*frame.width+x);data[at]=output.pixelFormat.endsWith('be')?value>>>8:value&255;data[at+1]=output.pixelFormat.endsWith('be')?value&255:value>>>8;}}return data;
}
export function packedRgbGeometry(sw:number,dw:number){const cw=Math.ceil(dw/2),paired=sw%2===0&&cw<=sw/2;return {cw,paired,sw:paired?sw/2:sw};}
export function renderPackedRgb(frame:VideoFrameData,output:PixelLayout,axis:(one:number,src:number,dst:number)=>ChromaAxis|null,signal?:AbortSignal):Uint8Array{
 const g=packedRgbGeometry(frame.width,output.width),h=axis(16384,frame.width,output.width),hc=axis(16384,g.sw,g.cw),v=axis(4096,frame.height,output.height),c=frameInverseCoefficients({...frame.metadata,colorRange:1}),data=new Uint8Array(output.bytes),d8=[[6,2],[0,4]],d4=[[1,3],[2,0]],d16=[[8,4,11,7],[2,14,1,13],[10,6,9,5],[0,12,3,15]];
 const read=(name:'Y'|'U'|'V',y:number,x:number)=>{const paired=name!=='Y'&&g.paired;let r=channel(frame,'R',y,x*(paired?2:1)),green=channel(frame,'G',y,x*(paired?2:1)),b=channel(frame,'B',y,x*(paired?2:1));if(paired){r+=channel(frame,'R',y,2*x+1);green+=channel(frame,'G',y,2*x+1);b+=channel(frame,'B',y,2*x+1);}return name==='Y'?Math.floor((rgbLuma(r,green,b)+524544)/512):rgbChromaQ6(name,r,green,b,paired?2:1);};
 const horizontal=(name:'Y'|'U'|'V',y:number,x:number)=>{const filter=name==='Y'?h:hc;let sum=0;if(filter)for(let k=0;k<filter.taps;k++){if((k&4095)===0)signal?.throwIfAborted();const a=filter.coefficients[x*filter.taps+k]!;if(a)sum+=read(name,y,filter.positions[x]!+k)*a;}else sum=read(name,y,x)*16384;return Math.min(32767,Math.floor(sum/8192));};
 const valid=(y:number)=>!v||v.taps===1||v.taps===2&&v.coefficients[y*2]!+v.coefficients[y*2+1]! ===4096&&v.coefficients[y*2+1]!>=0&&v.coefficients[y*2+1]!<=4096;
 for(let y=0;y<output.height;y++){signal?.throwIfAborted();const taps=v?.taps??1,mode=taps===1?1:taps===2&&valid(y)?2:3;for(let x=0;x<output.width;x++){if((x&4095)===0)signal?.throwIfAborted();
  const sample=(name:'Y'|'U'|'V')=>{const cx=name==='Y'?x:x>>1,first=v?.positions[y]??y;if(mode===1&&name==='Y')return (horizontal(name,first,cx)+64)>>7;let sum=mode===2?0:262144;for(let k=0;k<taps;k++){const a=v?.coefficients[y*taps+k]??4096;if(a)sum+=horizontal(name,first+k,cx)*a;}return (sum|0)>>19;},Y=sample('Y'),U=sample('U'),V=sample('V'),four=output.pixelFormat.slice(3,6)==='444',dr=four?d16[y&3]![x&1]!:d8[y&1]![x&1]!,dg=four?d16[y&3]![(x^1)&1]!:output.pixelFormat.slice(3,6)==='565'?d4[y&1]![x&1]!:d8[y&1]![(x^1)&1]!,db=four?d16[(y&3)^3]![x&1]!:d8[(y&1)^1]![x&1]!,value=word(output.pixelFormat,table(0,Y+dr,U,V,c),table(1,Y+dg,U,V,c),table(2,Y+db,U,V,c)),at=2*(y*output.width+x);data[at]=output.pixelFormat.endsWith('be')?value>>>8:value&255;data[at+1]=output.pixelFormat.endsWith('be')?value&255:value>>>8;
 }}return data;
}
