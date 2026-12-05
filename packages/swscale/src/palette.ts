// SPDX-License-Identifier: LGPL-2.1-or-later
// Pinned libswscale/swscale.c ff_update_palette and libavutil/imgutils.c
// avpriv_set_systematic_pal2 (BGR8), commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8.
// See ../NOTICE for original authors and licensing.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {rgbLuma} from './color.js';
export const isPaletteInput=(format:string)=>['pal8','rgb8','bgr8','rgb4_byte','bgr4_byte'].includes(format);
/** Unclipped Native systematic palette entries, including high index bits. */
export function systematicChannel(format:string,index:number,name:'R'|'G'|'B'):number{
 if(format==='rgb8')return name==='R'?(index>>5)*36:name==='G'?((index>>2)&7)*36:(index&3)*85;
 if(format==='bgr8')return name==='B'?(index>>6)*85:name==='G'?((index>>3)&7)*36:(index&7)*36;
 if(format==='rgb4_byte')return name==='R'?(index>>3)*255:name==='G'?((index>>1)&3)*85:(index&1)*255;
 return name==='B'?(index>>3)*255:name==='G'?((index>>1)&3)*85:(index&1)*255;
}
export function paletteChannel(frame:VideoFrameData,name:string,y:number,x:number):number{const index=frame.planes[0]![y*frame.linesizes[0]!+x]!,offset=name==='B'?0:name==='G'?1:name==='R'?2:3;return frame.planes[1]![index*4+offset]!;}
export function paletteYuv(frame:VideoFrameData,name:string,y:number,x:number):number{const systematic=frame.pixelFormat!=='pal8',index=systematic?frame.planes[0]![y*frame.linesizes[0]!+x]!:0,r=systematic?systematicChannel(frame.pixelFormat,index,'R'):paletteChannel(frame,'R',y,x),g=systematic?systematicChannel(frame.pixelFormat,index,'G'):paletteChannel(frame,'G',y,x),b=systematic?systematicChannel(frame.pixelFormat,index,'B'):paletteChannel(frame,'B',y,x),sum=name==='Y'?rgbLuma(r,g,b):name==='U'?-4865*r-9528*g+14392*b:14392*r-12061*g-2332*b;return Math.max(0,Math.min(255,Math.floor((sum+16384)/32768)+(name==='Y'?16:128)));}
export function writeBgr8Palette(data:Uint8Array,offset:number):void{for(let i=0;i<256;i++){data[offset+4*i]=(i>>6)*85;data[offset+4*i+1]=((i>>3)&7)*36;data[offset+4*i+2]=(i&7)*36;data[offset+4*i+3]=255;}}
