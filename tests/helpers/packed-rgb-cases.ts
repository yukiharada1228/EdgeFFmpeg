import type {VideoFrameData} from '@edge-ffmpeg/avutil';
export const packedRgbFormats=['rgb555le','rgb565le','rgb444le'] as const;
export type PackedRgbFormat=typeof packedRgbFormats[number];
export function packedRgbFrame(format:PackedRgbFormat,width:number,height:number,exhaustive=false):VideoFrameData{
 const data=Uint8Array.from({length:width*height*2},(_,i)=>exhaustive?(i%2===0?(i>>>1)&255:i>>>9):(i*37+29)%256);
 return {width,height,pixelFormat:format,planes:[data],linesizes:[width*2],pts:null,metadata:{}};
}
