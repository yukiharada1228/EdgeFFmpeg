// SPDX-License-Identifier: LGPL-2.1-or-later
// Pinned format.c/graph.c mono primary inference; see ../NOTICE.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {createRelativeColorMap} from './color-map.js';
import type {ColorVector} from './color-map.js';
import type {PixelArithmetic} from './inverse.js';
export type MonoColors=readonly [ColorVector,ColorVector];
export const monoColorScratchBytes=32768;
export const monoColorTarget=(source:string,target:string)=>['monow','monob'].includes(source)&&!['monow','monob','gray','gray8','ya8','gray16be','ya16be'].includes(target);
export function needsMonoColorMapping(frame:VideoFrameData,target:string):boolean{return monoColorTarget(frame.pixelFormat,target)&&![1,2,4,5,6,7].includes(Number(frame.metadata.colorPrimaries??2));}
export function createMonoColors(frame:VideoFrameData,arithmetic:PixelArithmetic,signal?:AbortSignal):MonoColors{
 const primary=Number(frame.metadata.colorPrimaries),transfer=frame.metadata.colorTransfer==='linear'?8:Number(frame.metadata.colorTransfer??2),map=createRelativeColorMap(1,primary,transfer===2?1:transfer,{fused:arithmetic!=='x86_64',...(signal?{signal}:{})});return [map.map([0,0,0]),map.map([65535,65535,65535])];
}
export function monoColorSample(frame:VideoFrameData,colors:MonoColors,channel:number,y:number,x:number):number{if(channel===3)return 65535;const bit=((frame.planes[0]![y*frame.linesizes[0]!+(x>>3)]!>>(7-(x&7)))&1)^(frame.pixelFormat==='monow'?1:0);return colors[bit]![channel]!;}
