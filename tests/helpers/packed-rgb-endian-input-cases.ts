import type {VideoFrameData} from '@edge-ffmpeg/avutil';
export const packedRgbFormats=['rgb555be','rgb565be','rgb444be'] as const;
export function packedRgbFrame(format:typeof packedRgbFormats[number],width:number,height:number,exhaustive=false):VideoFrameData{
 const data=Uint8Array.from({length:width*height*2},(_,i)=>{const source=i^1;return exhaustive?(source%2===0?(source>>>1)&255:source>>>9):(source*37+29)%256;});
 return {width,height,pixelFormat:format,planes:[data],linesizes:[width*2],pts:null,metadata:{}};
}
