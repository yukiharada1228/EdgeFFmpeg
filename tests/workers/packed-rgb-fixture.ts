import {convertVideoFrame} from '@edge-ffmpeg/swscale';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
export default {async fetch(request:Request){
 const row=await request.json() as {width:number;height:number;format:string;data:number[];targets:string[];arithmetic:PixelArithmetic};
 const frame={width:row.width,height:row.height,pixelFormat:row.format,planes:[Uint8Array.from(row.data)],linesizes:[row.width*2],pts:null,metadata:{}},hashes:string[]=[];
 for(const target of row.targets){
  const output=convertVideoFrame(frame,target,{maxFrameBytes:1048576,arithmetic:row.arithmetic});
  const bytes=new Uint8Array(output.planes.reduce((sum,plane)=>sum+plane.length,0));let at=0;
  for(const plane of output.planes){bytes.set(plane,at);at+=plane.length;}
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));hashes.push(Array.from(digest,value=>value.toString(16).padStart(2,'0')).join(''));
 }
 return Response.json(hashes);
}};
