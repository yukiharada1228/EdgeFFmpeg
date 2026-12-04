import module from './edge-zlib.wasm';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createR2FileSystem} from '@edge-ffmpeg/storage-r2';
import type {R2Bucket} from '@cloudflare/workers-types';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
export default {async fetch(request:Request,env:{MEDIA_BUCKET:R2Bucket}){
 const row=await request.json() as {bytes:number[];before:string[];after:string[];arithmetic:PixelArithmetic;numericProfile?:ExpressionNumericProfile;mode?:string};
 const prefix='image-fence-'+crypto.randomUUID()+'/',inputKey=prefix+'input/source',outputKey=prefix+'output/result';
 await env.MEDIA_BUCKET.put(inputKey,Uint8Array.from(row.bytes));
 const fs=createR2FileSystem({bucket:env.MEDIA_BUCKET,mounts:{'/input':prefix+'input','/output':prefix+'output'},maxReadBytes:4096,output:{writableMounts:['/output'],stagingPrefix:prefix+'stage',partBytes:5*1024*1024,maxWriteBytes:4096,maxOutputBytes:65536}});
 const controller=new AbortController();let writes=0,maxWrite=0,commits=0,aborts=0,readers=0,writers=0,replaced=false,fenceReads=0;
 try{
  const api=new FFmpeg({budget:{maxResidentBytes:row.mode==='resident-budget'?4194304:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8},backend:createMediaBackend({...(row.mode==='missing-module'?{}:{png:{module}}),pixelArithmetic:row.arithmetic,...(row.numericProfile?{numericProfile:row.numericProfile}:{})}),filesystem:{async openRead(path){readers++;const source=await fs.openRead(path);return {...source,async readAt(at,length,signal){
    if(writers>0&&at===0n&&length===1){fenceReads++;if(row.mode==='fence-read-failure')throw Error('injected final source fence read failure');if(row.mode==='fence-short-read')return new Uint8Array();if(row.mode==='fence-cancel'){controller.abort(new Error('injected final source fence cancellation'));return Uint8Array.of(row.bytes[0]!);}}
    const firstSize=(row.bytes[2]??0)+256*(row.bytes[3]??0)+65536*(row.bytes[4]??0)+16777216*(row.bytes[5]??0);
    if(!replaced&&(row.mode==='probe-change'||row.mode==='probe-replace')&&at>=BigInt(firstSize)){replaced=true;const bytes=Uint8Array.from(row.bytes);if(row.mode==='probe-change')bytes[bytes.length-1]=bytes[bytes.length-1]!^1;await env.MEDIA_BUCKET.put(inputKey,bytes);}
    return source.readAt(at,Math.min(length,4096),signal);
   }};},async openWrite(path,options){
   writers++;
   if(row.mode==='input-change'||row.mode==='input-replace'){const bytes=Uint8Array.from(row.bytes);if(row.mode==='input-change')bytes[bytes.length-1]=bytes[bytes.length-1]!^1;await env.MEDIA_BUCKET.put(inputKey,bytes);}
   const writer=await fs.openWrite(path,options);return {...writer,async write(chunk){for(let at=0;at<chunk.length;at+=4096){const part=chunk.subarray(at,at+4096);writes++;maxWrite=Math.max(maxWrite,part.length);if(row.mode==='write-failure')throw Error('injected raw indexed write failure');await writer.write(part);if(!replaced&&(row.mode==='late-input-change'||row.mode==='late-input-replace')){replaced=true;const bytes=Uint8Array.from(row.bytes);if(row.mode==='late-input-change')bytes[bytes.length-1]=bytes[bytes.length-1]!^1;await env.MEDIA_BUCKET.put(inputKey,bytes);}if(row.mode==='cancel')controller.abort(new Error('injected raw indexed cancellation'));controller.signal.throwIfAborted();}},async commit(){await writer.commit();commits++;},async abort(reason){aborts++;await writer.abort(reason);}};
  }}});
  const result=await api.exec([...row.before,'-i','/input/source',...row.after,'/output/result'],{signal:controller.signal});
  const output=await env.MEDIA_BUCKET.get(outputKey),temporary=(await env.MEDIA_BUCKET.list({prefix:prefix+'stage/'})).objects.length;
  return Response.json({exitCode:result.exitCode,outputs:result.outputs,diagnostics:result.diagnostics,data:output?Array.from(new Uint8Array(await output.arrayBuffer())):null,temporary,writes,maxWrite,commits,aborts,readers,writers,fenceReads,replaced});
 }finally{const objects=await env.MEDIA_BUCKET.list({prefix});for(const object of objects.objects)await env.MEDIA_BUCKET.delete(object.key);}
}};
