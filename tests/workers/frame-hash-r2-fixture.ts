import type {R2Bucket} from '@cloudflare/workers-types';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createR2FileSystem} from '@edge-ffmpeg/storage-r2';
/**
 * framemd5, framehash, -hash and null on workerd: R2 input and staged R2 output, one command per request. Reports the published
 * object, every R2 key outside source/, and how often the command checked or opened an output.
 */
export default {async fetch(request:Request,env:{MEDIA_BUCKET:R2Bucket}):Promise<Response>{
 const url=new URL(request.url);if(url.href.length>8192)return new Response('Fixture URL limit',{status:400});
 const args:unknown=JSON.parse(url.searchParams.get('args')??'null');
 if(!Array.isArray(args)||args.length>64||!args.every((arg:unknown)=>typeof arg==='string'&&arg.length<=512))return new Response('Invalid fixture request',{status:400});
 const filesystem=createR2FileSystem({bucket:env.MEDIA_BUCKET,mounts:{'/input':'source','/output':'output'},maxReadBytes:256,output:{writableMounts:['/output'],stagingPrefix:'command-staging',partBytes:5*1024*1024,maxWriteBytes:256,maxOutputBytes:1<<20}});
 let opens=0,checks=0;
 const counted:typeof filesystem={openRead:path=>filesystem.openRead(path),openWrite(path,options){opens++;return filesystem.openWrite(path,options);},...(filesystem.outputExists?{outputExists(path:string,signal?:AbortSignal,options?:{overwrite?:boolean}){checks++;return filesystem.outputExists!(path,signal,options);}}:{})};
 const ffmpeg=new FFmpeg({filesystem:counted,backend:createMediaBackend(),budget:{maxResidentBytes:1<<20,maxBufferBytes:256,maxCpuTimeMs:30000,maxPendingPackets:4}});
 const result=await ffmpeg.exec(args as string[]),objects=(await env.MEDIA_BUCKET.list()).objects.filter(object=>!object.key.startsWith('source/')),output=await env.MEDIA_BUCKET.get('output/result.txt');
 return Response.json({exitCode:result.exitCode,outputs:result.outputs,diagnostics:result.diagnostics,text:output?await output.text():null,keys:objects.map(object=>object.key),opens,checks});
}};
