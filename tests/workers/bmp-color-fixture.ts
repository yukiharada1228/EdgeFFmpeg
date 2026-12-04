import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createR2FileSystem} from '@edge-ffmpeg/storage-r2';
import type {R2Bucket} from '@cloudflare/workers-types';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
export default {async fetch(request:Request,env:{MEDIA_BUCKET:R2Bucket}){
 const row=await request.json() as {bytes:number[];options:string[];arithmetic:PixelArithmetic;mode?:'cancel'|'write-failure'|'input-change'|'input-replace'};
 const prefix='bmp-color-'+crypto.randomUUID()+'/',inputKey=prefix+'input/source.bmp',outputKey=prefix+'output/result';
 await env.MEDIA_BUCKET.put(inputKey,Uint8Array.from(row.bytes));
 const fs=createR2FileSystem({bucket:env.MEDIA_BUCKET,mounts:{'/input':prefix+'input','/output':prefix+'output'},maxReadBytes:17,output:{writableMounts:['/output'],stagingPrefix:prefix+'stage',partBytes:5*1024*1024,maxWriteBytes:7,maxOutputBytes:65536}});
 const controller=new AbortController();let writes=0,maxWrite=0,commits=0,aborts=0,readers=0;
 try{
  const api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:row.arithmetic}),filesystem:{async openRead(path){readers++;const source=await fs.openRead(path);return {...source,async readAt(at,length,signal){return source.readAt(at,Math.min(length,17),signal);}};},async openWrite(path,options){if(row.mode==='input-change'||row.mode==='input-replace'){const bytes=Uint8Array.from(row.bytes);if(row.mode==='input-change')bytes[bytes.length-1]=bytes[bytes.length-1]!^1;await env.MEDIA_BUCKET.put(inputKey,bytes);}const writer=await fs.openWrite(path,options);return {...writer,async write(chunk){for(let at=0;at<chunk.length;at+=7){const part=chunk.subarray(at,at+7);writes++;maxWrite=Math.max(maxWrite,part.length);if(row.mode==='write-failure')throw Error('injected color write failure');await writer.write(part);if(row.mode==='cancel')controller.abort(new Error('injected color cancellation'));controller.signal.throwIfAborted();}},async commit(){await writer.commit();commits++;},async abort(reason){aborts++;await writer.abort(reason);}};}}});
  const result=await api.exec(['-f','image2pipe','-c:v','bmp','-i','/input/source.bmp',...row.options,'/output/result'],{signal:controller.signal});
  const output=await env.MEDIA_BUCKET.get(outputKey),temporary=(await env.MEDIA_BUCKET.list({prefix:prefix+'stage/'})).objects.length;
  return Response.json({exitCode:result.exitCode,outputs:result.outputs,diagnostics:result.diagnostics,data:output?Array.from(new Uint8Array(await output.arrayBuffer())):null,temporary,writes,maxWrite,commits,aborts,readers});
 }finally{const objects=await env.MEDIA_BUCKET.list({prefix});for(const object of objects.objects)await env.MEDIA_BUCKET.delete(object.key);}
}};
