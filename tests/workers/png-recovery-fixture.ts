import module from './edge-zlib.wasm';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createR2FileSystem} from '@edge-ffmpeg/storage-r2';
import type {R2Bucket} from '@cloudflare/workers-types';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
export default {async fetch(request:Request,env:{MEDIA_BUCKET:R2Bucket}){
 const row=await request.json() as {bytes:number[];before:string[];after:string[];arithmetic:PixelArithmetic;mode?:string;faultWrite?:number};
 const prefix='raw-video-'+crypto.randomUUID()+'/',inputKey=prefix+'input/source',outputKey=prefix+'output/result';
 await env.MEDIA_BUCKET.put(inputKey,Uint8Array.from(row.bytes));
 const fs=createR2FileSystem({bucket:env.MEDIA_BUCKET,mounts:{'/input':prefix+'input','/output':prefix+'output'},maxReadBytes:4096,output:{writableMounts:['/output'],stagingPrefix:prefix+'stage',partBytes:5*1024*1024,maxWriteBytes:4096,maxOutputBytes:1048576}});
 const controller=new AbortController();let writes=0,commits=0,aborts=0;
 try{
  const api=new FFmpeg({budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8},backend:createMediaBackend({png:{module},pixelArithmetic:row.arithmetic}),filesystem:{openRead:fs.openRead.bind(fs),async openWrite(path,options){const writer=await fs.openWrite(path,options);if(['source-change-on-open','source-replace-on-open'].includes(row.mode??'')){const bytes=Uint8Array.from(row.bytes);if(row.mode==='source-change-on-open')bytes[bytes.length-1]=bytes[bytes.length-1]!^1;await env.MEDIA_BUCKET.put(inputKey,bytes);}if(row.mode==='cancel-on-open')controller.abort(new Error('Injected cancellation on open'));return {...writer,async write(data){if(++writes===(row.faultWrite??3)){if(row.mode==='write-failure')throw Error('Injected write failure');if(row.mode==='cancel')controller.abort(new Error('Injected cancellation'));}controller.signal.throwIfAborted();await writer.write(data);if(writes===(row.faultWrite??3)&&['source-change','source-replace'].includes(row.mode??'')){const bytes=Uint8Array.from(row.bytes);if(row.mode==='source-change')bytes[bytes.length-1]=bytes[bytes.length-1]!^1;await env.MEDIA_BUCKET.put(inputKey,bytes);}},async commit(){if(row.mode==='commit-failure')throw Error('Injected commit failure');await writer.commit();commits++;},async abort(reason){aborts++;await writer.abort(reason);}};}}}),result=await api.exec([...row.before,'-i','/input/source',...row.after,'/output/result'],{signal:controller.signal});
  const output=await env.MEDIA_BUCKET.get(outputKey);return Response.json({exitCode:result.exitCode,outputs:result.outputs,diagnostics:result.diagnostics,data:output?Array.from(new Uint8Array(await output.arrayBuffer())):null,temporary:(await env.MEDIA_BUCKET.list({prefix:prefix+'stage'})).objects.length,commits,aborts});
 }finally{const objects=await env.MEDIA_BUCKET.list({prefix});for(const object of objects.objects)await env.MEDIA_BUCKET.delete(object.key);}
}};
