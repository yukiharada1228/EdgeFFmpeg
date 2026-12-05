import type {VideoFrameData} from '@edge-ffmpeg/avutil';
export const packedRgbFormats=['rgb555le','rgb555be','rgb565le','rgb565be','rgb444le','rgb444be','bgr555le','bgr555be','bgr565le','bgr565be','bgr444le','bgr444be'] as const;
export function packedRgbFrame(format:typeof packedRgbFormats[number],width:number,height:number,exhaustive=false):VideoFrameData{
 const data=Uint8Array.from({length:width*height*2},(_,i)=>{const source=format.endsWith('be')?i^1:i;return exhaustive?(source%2===0?(source>>>1)&255:source>>>9):(source*37+29)%256;});
 return {width,height,pixelFormat:format,planes:[data],linesizes:[width*2],pts:null,metadata:{}};
}
