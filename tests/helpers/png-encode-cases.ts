import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
export const pngEncoderFormats=['gray','gray16be','ya8','ya16be','rgb24','rgb48be','rgba','rgba64be','pal8','monob'] as const;
export function pngEncoderFrame(format:string,width:number,height:number,alpha=false,padding=0):VideoFrameData{
 const layout=pixelLayout(format,width,height);let state=123456789;
 const planes=layout.planes.map((shape,index)=>{
  const stride=shape.rowBytes+padding,data=new Uint8Array(stride*shape.height).fill(0xa5);
  for(let row=0;row<shape.height;row++)for(let col=0;col<shape.rowBytes;col++){state=(Math.imul(state,1664525)+1013904223)>>>0;data[row*stride+col]=state>>>24;}
  if(format==='pal8'&&index===1)for(let i=0;i<256;i++)data[i*4+3]=alpha?(i*31)&255:255;
  return data;
 });
 return {width,height,pixelFormat:format,planes,linesizes:layout.planes.map(p=>p.rowBytes+padding),pts:{value:9007199254740993n,timeBase:{num:1001n,den:30000n}},metadata:{}};
}
export function pngEncoderWire(frame:VideoFrameData):Uint8Array{
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),data=new Uint8Array(layout.bytes);
 for(let i=0;i<layout.planes.length;i++){const plane=layout.planes[i]!;for(let y=0;y<plane.height;y++)data.set(frame.planes[i]!.subarray(y*frame.linesizes[i]!,y*frame.linesizes[i]!+plane.rowBytes),plane.offset+y*plane.rowBytes);}
 return data;
}
