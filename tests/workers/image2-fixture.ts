import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createR2FileSystem} from '@edge-ffmpeg/storage-r2';
import type {R2Bucket} from '@cloudflare/workers-types';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
/** Runs one image2 command against R2 and returns every published object under /output with the staging residue. */
export default {async fetch(request:Request,env:{MEDIA_BUCKET:R2Bucket}){
 const row=await request.json() as {bytes:number[];before:string[];after:string[];output:string;arithmetic:PixelArithmetic;preexisting?:string[]},prefix='image2-'+crypto.randomUUID()+'/';
 await env.MEDIA_BUCKET.put(prefix+'input/source',Uint8Array.from(row.bytes));
 for(const name of row.preexisting??[])await env.MEDIA_BUCKET.put(prefix+'output/'+name,Uint8Array.of(7,7,7));
 const fs=createR2FileSystem({bucket:env.MEDIA_BUCKET,mounts:{'/input':prefix+'input','/output':prefix+'output'},maxReadBytes:4096,output:{writableMounts:['/output'],stagingPrefix:prefix+'stage',partBytes:5*1024*1024,maxWriteBytes:4096,maxOutputBytes:1048576}});
 let writes=0,maxWrite=0,opens=0;
 try{
  const api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:row.arithmetic}),budget:{maxResidentBytes:33554432,maxBufferBytes:4096,maxCpuTimeMs:10000,maxPendingPackets:8},filesystem:{
   openRead:path=>fs.openRead(path),...(fs.outputExists?{outputExists:fs.outputExists.bind(fs)}:{}),
   async openWrite(path,options){opens++;const handle=await fs.openWrite(path,options);return {async write(chunk){writes++;maxWrite=Math.max(maxWrite,chunk.length);await handle.write(chunk);},commit:()=>handle.commit(),abort:reason=>handle.abort(reason)};}
  }});
  const result=await api.exec([...row.before,'-i','/input/source',...row.after,'/output/'+row.output]);
  const files:{name:string;data:number[]}[]=[];
  for(const item of (await env.MEDIA_BUCKET.list({prefix:prefix+'output/'})).objects){const stored=await env.MEDIA_BUCKET.get(item.key);files.push({name:item.key.slice((prefix+'output/').length),data:Array.from(new Uint8Array(await stored!.arrayBuffer()))});}
  const temporary=(await env.MEDIA_BUCKET.list({prefix:prefix+'stage/'})).objects.length;
  return Response.json({exitCode:result.exitCode,diagnostics:result.diagnostics,outputs:result.outputs,files,temporary,writes,maxWrite,opens});
 }finally{for(const item of (await env.MEDIA_BUCKET.list({prefix})).objects)await env.MEDIA_BUCKET.delete(item.key);}
}};
