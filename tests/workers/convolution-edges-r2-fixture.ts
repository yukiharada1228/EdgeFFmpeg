import type {R2Bucket} from '@cloudflare/workers-types';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend,createTimedEventCodec} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {createR2FileSystem,createR2SpoolStore} from '@edge-ffmpeg/storage-r2';
const hex=(buffer:ArrayBuffer)=>Array.from(new Uint8Array(buffer),b=>b.toString(16).padStart(2,'0')).join('');
/**
 * sobel, prewitt, roberts, scharr and kirsch on workerd: R2 input, R2 spool stores for the timed backend and R2 output; one command per request.
 * fault=publication makes the staged object unreadable when the output is committed, so publication fails after the
 * frames were written and the command must roll the staging object back without touching the published key.
 */
export default {async fetch(request:Request,env:{MEDIA_BUCKET:R2Bucket}):Promise<Response>{
 const url=new URL(request.url);if(url.href.length>8192)return new Response('Fixture URL limit',{status:400});
 const args:unknown=JSON.parse(url.searchParams.get('args')??'null'),backend=url.searchParams.get('backend')??'producer',profile=url.searchParams.get('profile')??'darwin-arm64',fault=url.searchParams.get('fault')??'none';
 if(!Array.isArray(args)||args.length>64||!args.every((arg:unknown)=>typeof arg==='string'&&arg.length<=512)||!['media','pull','producer','activation','queued'].includes(backend)||!['darwin-arm64','linux-x64'].includes(profile)||!['none','publication'].includes(fault))return new Response('Invalid fixture request',{status:400});
 let faults=0;
 const bucket=fault==='none'?env.MEDIA_BUCKET:new Proxy(env.MEDIA_BUCKET,{get(target,property){const value=Reflect.get(target,property,target) as unknown;if(property==='get')return async(...get:Parameters<R2Bucket['get']>)=>{if(String(get[0]).startsWith('command-staging')){faults++;return null;}return target.get(...get);};return typeof value==='function'?value.bind(target):value;}});
 const codec=createTimedEventCodec({maxRecordBytes:8192,maxNodes:512,maxErrors:16}),filesystem=createR2FileSystem({bucket,mounts:{'/input':'source','/output':'output'},maxReadBytes:65536,output:{writableMounts:['/output'],stagingPrefix:'command-staging',partBytes:5*1024*1024,maxWriteBytes:65536,maxOutputBytes:1<<20}});
 let opens=0;const counted:typeof filesystem={openRead:path=>filesystem.openRead(path),openWrite(path,options){opens++;return filesystem.openWrite(path,options);}};
 const ffmpeg=new FFmpeg({filesystem:counted,backend:backend==='media'?createMediaBackend({pixelArithmetic:profile==='linux-x64'?'x86_64':'aarch64'}):createTimedVideoBackend({storage:()=>createR2SpoolStore(env.MEDIA_BUCKET,codec,{maxRecordBytes:8192,maxWrittenBytes:1<<20}),limits:{numericProfile:profile as 'darwin-arm64'|'linux-x64',maxEvents:1024,scheduler:backend as TimedVideoScheduler}}),budget:{maxResidentBytes:32*1024*1024,maxBufferBytes:65536,maxCpuTimeMs:30000,maxPendingPackets:32}});
 try{
  const result=await ffmpeg.exec(args as string[]),objects=(await env.MEDIA_BUCKET.list()).objects,output=await env.MEDIA_BUCKET.get('output/result.raw');
  return Response.json({exitCode:result.exitCode,outputs:result.outputs,diagnostics:result.diagnostics,sha256:output?hex(await crypto.subtle.digest('SHA-256',await output.arrayBuffer())):null,opens,faults,temporary:objects.filter(object=>!object.key.startsWith('source/')&&!object.key.startsWith('output/')).length});
 }finally{codec.close();}
}};
