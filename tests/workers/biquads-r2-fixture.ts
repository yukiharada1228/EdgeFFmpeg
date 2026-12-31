import type {R2Bucket} from '@cloudflare/workers-types';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createR2FileSystem} from '@edge-ffmpeg/storage-r2';
const hex=(buffer:ArrayBuffer)=>Array.from(new Uint8Array(buffer),b=>b.toString(16).padStart(2,'0')).join('');
/** Biquad EQ filters on workerd: R2 input, the PCM media backend and R2 output; one command per request. */
export default {async fetch(request:Request,env:{MEDIA_BUCKET:R2Bucket}):Promise<Response>{
 const url=new URL(request.url);if(url.href.length>8192)return new Response('Fixture URL limit',{status:400});
 const args:unknown=JSON.parse(url.searchParams.get('args')??'null');
 if(!Array.isArray(args)||args.length>64||!args.every((arg:unknown)=>typeof arg==='string'&&arg.length<=512))return new Response('Invalid fixture request',{status:400});
 const filesystem=createR2FileSystem({bucket:env.MEDIA_BUCKET,mounts:{'/input':'source','/output':'output'},maxReadBytes:1<<20,output:{writableMounts:['/output'],stagingPrefix:'command-staging',partBytes:5*1024*1024,maxWriteBytes:1<<20,maxOutputBytes:1<<22}});
 let opens=0;const counted:typeof filesystem={openRead:path=>filesystem.openRead(path),openWrite(path,options){opens++;return filesystem.openWrite(path,options);}};
 const ffmpeg=new FFmpeg({filesystem:counted,backend:createMediaBackend(),budget:{maxResidentBytes:32*1024*1024,maxBufferBytes:1<<20,maxCpuTimeMs:30000,maxPendingPackets:32}});
 const result=await ffmpeg.exec(args as string[]),objects=(await env.MEDIA_BUCKET.list()).objects,output=await env.MEDIA_BUCKET.get('output/result.raw');
 return Response.json({exitCode:result.exitCode,outputs:result.outputs,diagnostics:result.diagnostics,sha256:output?hex(await crypto.subtle.digest('SHA-256',await output.arrayBuffer())):null,opens,temporary:objects.filter(object=>!object.key.startsWith('source/')&&!object.key.startsWith('output/')).length});
}};
