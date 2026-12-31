import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createR2FileSystem} from '@edge-ffmpeg/storage-r2';
function encoded(data:Uint8Array){let text='';for(let i=0;i<data.length;i+=4096)text+=String.fromCharCode(...data.subarray(i,i+4096));return btoa(text);}
/** One yuv4mpegpipe job over public R2: bounded reads, staged multipart output, transactional publication. */
export default {async fetch(request:Request,env:Env){
 let row:{bytes:number[];before:string[];after:string[];output:string};
 try{row=await request.json() as typeof row;if(!Array.isArray(row.bytes)||row.bytes.length>65536||!row.bytes.every(n=>Number.isInteger(n)&&n>=0&&n<=255)||![row.before,row.after].every(list=>Array.isArray(list)&&list.length<=32&&list.every(value=>typeof value==='string'&&value.length<=64))||typeof row.output!=='string'||!/^[a-z0-9.]{1,32}$/i.test(row.output))throw Error();}catch{return new Response('Invalid',{status:400});}
 const prefix='y4m-'+crypto.randomUUID()+'/',outputKey=prefix+'output/'+row.output;await env.MEDIA_BUCKET.put(prefix+'input/source.bin',Uint8Array.from(row.bytes));let writes=0,maxWrite=0,opens=0;
 const fs=createR2FileSystem({bucket:env.MEDIA_BUCKET,mounts:{'/input':prefix+'input','/output':prefix+'output'},maxReadBytes:23,output:{writableMounts:['/output'],stagingPrefix:prefix+'stage',partBytes:5*1024*1024,maxWriteBytes:4096,maxOutputBytes:1<<20}});
 try{
  const filesystem={async openRead(path:string){const source=await fs.openRead(path);return {size:source.size,readAt:(offset:bigint,length:number,signal?:AbortSignal)=>source.readAt(offset,Math.min(length,23),signal)};},async openWrite(path:string,options?:{overwrite?:boolean}){opens++;const writer=await fs.openWrite(path,options);return {...writer,async write(data:Uint8Array){writes++;maxWrite=Math.max(maxWrite,data.length);await writer.write(data);}};}};
  const result=await new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'scalar'}),budget:{maxResidentBytes:8*1024*1024,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:10000}}).exec([...row.before,'-i','/input/source.bin',...row.after,'/output/'+row.output]);
  const output=await env.MEDIA_BUCKET.get(outputKey);
  return Response.json({exitCode:result.exitCode,diagnostics:result.diagnostics,data:output?encoded(new Uint8Array(await output.arrayBuffer())):null,opens,writes,maxWrite,temporary:(await env.MEDIA_BUCKET.list({prefix:prefix+'stage/'})).objects.length});
 }finally{const objects=await env.MEDIA_BUCKET.list({prefix});for(const object of objects.objects)await env.MEDIA_BUCKET.delete(object.key);}
}};
