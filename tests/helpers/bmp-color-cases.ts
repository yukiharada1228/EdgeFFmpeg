import {encodeBmp} from '@edge-ffmpeg/avcodec';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
export const bmpColorSources=['bgr24','bgra','gray','pal8','bgr0'] as const;
export const bmpColorTargets=['bgr24','bgra','rgb24','rgba','argb','abgr','gbrp','gray','yuv420p','yuva420p','yuv422p','yuv444p','nv12','nv21'] as const;
export function bmpColorInput(source:typeof bmpColorSources[number],width:number,height:number):Uint8Array{
 const components=source==='bgr24'?3:source==='bgra'||source==='bgr0'?4:1;
 const pixels=Uint8Array.from({length:width*height*components},(_,i)=>source==='bgr0'&&i%4===3?0:(i*37+29)%256);
 return encodeBmp({width,height,pixelFormat:source==='bgr0'?'bgra':source,planes:[pixels,...(source==='pal8'?[Uint8Array.from({length:1024},(_,i)=>(i*71+23)%256)]:[])],linesizes:[width*components,...(source==='pal8'?[1024]:[])],pts:null,metadata:{}},{maxFrameBytes:65536,maxPacketBytes:65536}).data;
}
export function palettedColorFrame(width:number,height:number,seed?:number):VideoFrameData{
 let state=seed??0;const next=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state>>>24;};
 return {width,height,pixelFormat:'pal8',planes:[Uint8Array.from({length:width*height},(_,i)=>seed===undefined?(i*37+29)%256:seed===0?i&255:next()),Uint8Array.from({length:1024},(_,i)=>seed===undefined?(i*71+23)%256:seed===0?i&255:next())],linesizes:[width,1024],pts:null,metadata:{}};
}
