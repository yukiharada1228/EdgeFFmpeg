import type {R2Bucket} from '@cloudflare/workers-types';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createR2FileSystem} from '@edge-ffmpeg/storage-r2';
/**
 * data:, md5:, concat: and subfile on workerd: R2 inputs read through the URL protocols and staged R2 outputs, one command
 * per POST request (the argv in the JSON body, data: URLs included). Reports the published object and every R2 key
 * outside source/.
 */
export default {async fetch(request:Request,env:{MEDIA_BUCKET:R2Bucket}):Promise<Response>{
 const body:unknown=await request.json();
 if(!body||typeof body!=='object'||!('args' in body)||!('key' in body))return new Response('Invalid fixture request',{status:400});
 const {args,key}=body as {args:unknown;key:unknown};
 if(!Array.isArray(args)||args.length>64||!args.every((arg:unknown)=>typeof arg==='string'&&arg.length<=65536)||typeof key!=='string')return new Response('Invalid fixture request',{status:400});
 const filesystem=createR2FileSystem({bucket:env.MEDIA_BUCKET,mounts:{'/input':'source','/output':'output'},maxReadBytes:65536,output:{writableMounts:['/output'],stagingPrefix:'command-staging',partBytes:5*1024*1024,maxWriteBytes:65536,maxOutputBytes:1<<22}});
 const ffmpeg=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:64<<20,maxBufferBytes:65536,maxCpuTimeMs:30000,maxPendingPackets:16}});
 const result=await ffmpeg.exec(args as string[]),objects=(await env.MEDIA_BUCKET.list()).objects.filter(object=>!object.key.startsWith('source/')),output=await env.MEDIA_BUCKET.get(key);
 let data:string|null=null;
 if(output){const bytes=new Uint8Array(await output.arrayBuffer());let text='';for(const byte of bytes)text+=String.fromCharCode(byte);data=btoa(text);}
 return Response.json({exitCode:result.exitCode,outputs:result.outputs,diagnostics:result.diagnostics,data,keys:objects.map(object=>object.key)});
}};
