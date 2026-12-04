import {decodePng} from '@edge-ffmpeg/avcodec';
import {createR2FileSystem} from '@edge-ffmpeg/storage-r2';
import type {R2Bucket} from '@cloudflare/workers-types';
export default {async fetch(request:Request,env:{MEDIA_BUCKET:R2Bucket}){
 const row=await request.json() as {bytes:number[];mode?:string},prefix='png-'+crypto.randomUUID()+'/',key=prefix+'input/source',output=prefix+'output/result';await env.MEDIA_BUCKET.put(key,Uint8Array.from(row.bytes));
 const fs=createR2FileSystem({bucket:env.MEDIA_BUCKET,mounts:{'/input':prefix+'input','/output':prefix+'output'},maxReadBytes:17,output:{writableMounts:['/output'],stagingPrefix:prefix+'stage',partBytes:5*1024*1024,maxWriteBytes:7,maxOutputBytes:1048576}}),controller=new AbortController();let reads=0,writers=0,commits=0,aborts=0,maxRead=0;let frameInfo:unknown,error:unknown;
 try{
  try{
   const source=await fs.openRead('/input/source');if(source.size>1048576n)throw Error('Fixture PNG packet limit');const input=new Uint8Array(Number(source.size));
   for(let at=0;at<input.length;){const bytes=await source.readAt(BigInt(at),Math.min(17,input.length-at));if(!bytes.length)throw Error('Unexpected fixture EOF');input.set(bytes,at);at+=bytes.length;reads++;maxRead=Math.max(maxRead,bytes.length);if(reads===1&&(row.mode==='change'||row.mode==='replace')){const next=Uint8Array.from(row.bytes);if(row.mode==='change')next[next.length-1]=next[next.length-1]!^1;await env.MEDIA_BUCKET.put(key,next);}}
   const pending=decodePng({streamIndex:0,data:input,pts:11n,dts:11n,duration:1n,timeBase:{num:1n,den:25n},flags:1},{maxFrameBytes:1048576,maxPacketBytes:1048576,maxInflatedBytes:1048576,maxResidentBytes:row.mode==='budget'?65536:4194304,signal:controller.signal});if(row.mode==='cancel')queueMicrotask(()=>controller.abort(new Error('cancel PNG')));const frame=await pending;
   frameInfo={width:frame.width,height:frame.height,pixelFormat:frame.pixelFormat,linesizes:frame.linesizes,pts:frame.pts?String(frame.pts.value):null};
   const writer=await fs.openWrite('/output/result');writers++;
   try{for(const plane of frame.planes)for(let at=0;at<plane.length;at+=7){if(row.mode==='write-failure')throw Error('PNG injected write failure');await writer.write(plane.subarray(at,at+7));}await writer.commit();commits++;}catch(reason){await writer.abort(reason);aborts++;throw reason;}
  }catch(reason){error=reason instanceof Error?reason.message:String(reason);}
  const result=await env.MEDIA_BUCKET.get(output),temporary=(await env.MEDIA_BUCKET.list({prefix:prefix+'stage/'})).objects.length;
  return Response.json({exitCode:error?1:0,error,frame:frameInfo,data:result?Array.from(new Uint8Array(await result.arrayBuffer())):null,reads,maxRead,writers,commits,aborts,temporary});
 }finally{for(const object of (await env.MEDIA_BUCKET.list({prefix})).objects)await env.MEDIA_BUCKET.delete(object.key);}
}};
