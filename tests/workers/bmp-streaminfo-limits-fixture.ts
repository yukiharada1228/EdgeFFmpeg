import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createR2FileSystem} from '@edge-ffmpeg/storage-r2';
import type {R2Bucket} from '@cloudflare/workers-types';
export default {async fetch(request:Request,env:{MEDIA_BUCKET:R2Bucket}){
 const row=await request.json() as {prefix:string;rate:string};
 const fs=createR2FileSystem({bucket:env.MEDIA_BUCKET,mounts:{'/input':row.prefix+'input','/output':row.prefix+'output'},maxReadBytes:65536,output:{writableMounts:['/output'],stagingPrefix:row.prefix+'stage',partBytes:5*1024*1024,maxWriteBytes:65536,maxOutputBytes:65536}});
 let furthest=0n,maxRead=0;
 const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:64000000,maxBufferBytes:6000000,maxPendingPackets:1,maxCpuTimeMs:10000},filesystem:{async openRead(path){const source=await fs.openRead(path);return {...source,async readAt(at,length,signal){const size=Math.min(length,65536);maxRead=Math.max(maxRead,size);const bytes=await source.readAt(at,size,signal);furthest=at+BigInt(bytes.length)>furthest?at+BigInt(bytes.length):furthest;return bytes;}};},openWrite:fs.openWrite}});
 const result=await api.exec(['-f','image2pipe','-c:v','bmp','-framerate',row.rate,'-i','/input/source','-c:v','copy','-frames:v','0','-bitexact','-f','framecrc','/output/result']);
 const output=await env.MEDIA_BUCKET.get(row.prefix+'output/result');
 return Response.json({exitCode:result.exitCode,diagnostics:result.diagnostics,data:output?Array.from(new Uint8Array(await output.arrayBuffer())):null,furthest:String(furthest),maxRead,temporary:(await env.MEDIA_BUCKET.list({prefix:row.prefix+'stage/'})).objects.length});
}};
