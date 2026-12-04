import {convertVideoFrame} from '@edge-ffmpeg/swscale';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
interface Row {width:number;height:number;target:string;arithmetic:PixelArithmetic;indices:number[];palette:number[]}
export default {async fetch(request:Request){
 const rows=await request.json() as Row[],results:string[]=[];
 for(const row of rows){
  const frame={width:row.width,height:row.height,pixelFormat:'pal8',planes:[Uint8Array.from(row.indices),Uint8Array.from(row.palette)],linesizes:[row.width,1024],pts:null,metadata:{}};
  const output=convertVideoFrame(frame,row.target,{maxFrameBytes:65536,arithmetic:row.arithmetic});
  const bytes=new Uint8Array(output.planes.reduce((sum,plane)=>sum+plane.length,0));let at=0;
  for(const plane of output.planes){bytes.set(plane,at);at+=plane.length;}
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  results.push(Array.from(digest,value=>value.toString(16).padStart(2,'0')).join(''));
 }
 return Response.json(results);
}};
