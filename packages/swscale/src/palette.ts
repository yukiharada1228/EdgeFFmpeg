// SPDX-License-Identifier: LGPL-2.1-or-later
// Pinned libswscale/swscale.c ff_update_palette and libavutil/imgutils.c
// avpriv_set_systematic_pal2 (BGR8), commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8.
// See ../NOTICE for original authors and licensing.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {rgbLuma} from './color.js';
export function paletteChannel(frame:VideoFrameData,name:string,y:number,x:number):number{const index=frame.planes[0]![y*frame.linesizes[0]!+x]!,offset=name==='B'?0:name==='G'?1:name==='R'?2:3;return frame.planes[1]![index*4+offset]!;}
export function paletteYuv(frame:VideoFrameData,name:string,y:number,x:number):number{const r=paletteChannel(frame,'R',y,x),g=paletteChannel(frame,'G',y,x),b=paletteChannel(frame,'B',y,x),sum=name==='Y'?rgbLuma(r,g,b):name==='U'?-4865*r-9528*g+14392*b:14392*r-12061*g-2332*b;return Math.max(0,Math.min(255,Math.floor((sum+16384)/32768)+(name==='Y'?16:128)));}
export function writeBgr8Palette(data:Uint8Array,offset:number):void{for(let i=0;i<256;i++){data[offset+4*i]=(i>>6)*85;data[offset+4*i+1]=((i>>3)&7)*36;data[offset+4*i+2]=(i&7)*36;data[offset+4*i+3]=255;}}
