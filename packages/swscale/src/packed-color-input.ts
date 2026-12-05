// SPDX-License-Identifier: LGPL-2.1-or-later
// Pinned input.c byte/mono/palette ingestion for packed RGB output. See NOTICE.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {isPaletteInput,paletteYuv} from './palette.js';
export const packedColorInput=(format:string)=>['gray16be','ya16be','gray','ya8','monow','monob','yuv420p','yuva420p','yuv422p','yuv444p','nv12','nv21'].includes(format)||isPaletteInput(format);
export function packedColorGeometry(format:string,sw:number,sh:number,dw:number){const sub=['yuv420p','yuva420p','yuv422p','nv12','nv21'].includes(format);return {cw:Math.ceil(dw/2),paired:false,sw:sub?Math.ceil(sw/2):sw,sh:['yuv420p','yuva420p','nv12','nv21'].includes(format)?Math.ceil(sh/2):sh};}
export function packedColorRead(frame:VideoFrameData,name:'Y'|'U'|'V',y:number,x:number):number{
 const format=frame.pixelFormat;
 if(isPaletteInput(format))return paletteYuv(frame,name,y,x);
 if(format==='monow'||format==='monob')return name==='Y'?(((frame.planes[0]![y*frame.linesizes[0]!+(x>>3)]!>>(7-(x&7)))&1)^(format==='monow'?1:0))*16383:128;
 if(['gray','ya8','gray16be','ya16be'].includes(format)){if(name!=='Y')return 128;const wide=format==='gray16be'||format==='ya16be',at=y*frame.linesizes[0]!+x*(format==='ya16be'?4:format==='ya8'||wide?2:1);return wide?frame.planes[0]![at]!*256+frame.planes[0]![at+1]!:frame.planes[0]![at]!;}
 const semi=format==='nv12'||format==='nv21',plane=name==='Y'?0:semi?1:name==='U'?1:2,offset=name==='Y'||!semi?0:format==='nv12'?name==='U'?0:1:name==='U'?1:0;
 return frame.planes[plane]![y*frame.linesizes[plane]!+x*(name!=='Y'&&semi?2:1)+offset]!;
}
