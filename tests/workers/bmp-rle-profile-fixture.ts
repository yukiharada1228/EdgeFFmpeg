import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import type {MediaBackendOptions} from '@edge-ffmpeg/avformat';

export default {async fetch(request:Request){
 const rows=await request.json() as {bytes:number[];configuration:MediaBackendOptions}[];
 const results=[];
 for(const row of rows){
  const input=Uint8Array.from(row.bytes),parts:Uint8Array[]=[];let committed=false;
  const api=new FFmpeg({backend:createMediaBackend(row.configuration),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(chunk){parts.push(chunk.slice());},async commit(){committed=true;},async abort(){parts.length=0;}};}}});
  const result=await api.exec(['-f','image2pipe','-c:v','bmp','-i','/input','-frames:v','1','-c:v','rawvideo','-f','rawvideo','/output']);
  const bytes=new Uint8Array(parts.reduce((sum,part)=>sum+part.length,0));let at=0;
  for(const part of parts){bytes.set(part,at);at+=part.length;}
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  results.push({exitCode:result.exitCode,committed,sha256:Array.from(digest,value=>value.toString(16).padStart(2,'0')).join('')});
 }
 return Response.json(results);
}};
