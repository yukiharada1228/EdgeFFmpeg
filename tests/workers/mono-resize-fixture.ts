import {decodeRawVideo,encodeRawVideo} from '@edge-ffmpeg/avcodec';
import {resizeVideoFrame} from '@edge-ffmpeg/swscale';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {createR2FileSystem} from '@edge-ffmpeg/storage-r2';
import type {R2Bucket} from '@cloudflare/workers-types';
export default {async fetch(request:Request,env:{MEDIA_BUCKET:R2Bucket}){
 const spec=await request.json() as {bytes:number[];source:string;target:string;sw:number;sh:number;dw:number;dh:number;arithmetic:PixelArithmetic;mode?:string},prefix=crypto.randomUUID()+'/',inputKey=prefix+'input/source',outputKey=prefix+'output/result';await env.MEDIA_BUCKET.put(inputKey,Uint8Array.from(spec.bytes));
 const fs=createR2FileSystem({bucket:env.MEDIA_BUCKET,mounts:{'/input':prefix+'input','/output':prefix+'output'},maxReadBytes:4096,output:{writableMounts:['/output'],stagingPrefix:prefix+'stage',partBytes:5*1024*1024,maxWriteBytes:4096,maxOutputBytes:1048576}}),controller=new AbortController();let commits=0,aborts=0,error:string|undefined,pts:string|undefined;
 try{
  try{
   const source=await fs.openRead('/input/source');if(source.size>1048576n)throw Error('Mono resize input budget');const bytes=new Uint8Array(Number(source.size));for(let at=0;at<bytes.length;){const chunk=await source.readAt(BigInt(at),Math.min(4096,bytes.length-at),controller.signal);if(!chunk.length)throw Error('EOF');bytes.set(chunk,at);at+=chunk.length;}
   const maxFrameBytes=spec.mode==='budget'?1:1048576,options={maxFrameBytes,maxStateBytes:spec.mode==='state-budget'?0:1048576,arithmetic:spec.arithmetic,signal:controller.signal};if(spec.mode==='cancel')controller.abort(new Error('stop mono resize'));
   const frame=decodeRawVideo({streamIndex:0,data:bytes,pts:9007199254740993n,dts:null,duration:1n,timeBase:{num:1001n,den:30000n},flags:1},{width:spec.sw,height:spec.sh,pixelFormat:spec.source},options),resized=resizeVideoFrame(frame,spec.dw,spec.dh,{...options,outputPixelFormat:spec.target}),packet=encodeRawVideo(resized,{num:30000n,den:1001n},options);pts=String(resized.pts!.value);
   const writer=await fs.openWrite('/output/result');try{if(spec.mode==='change'||spec.mode==='replace'){const replacement=Uint8Array.from(spec.bytes);if(spec.mode==='change')replacement[replacement.length-1]=replacement[replacement.length-1]!^1;await env.MEDIA_BUCKET.put(inputKey,replacement);}for(let at=0;at<packet.data.length;at+=4096){if(spec.mode==='write-failure')throw Error('resize write failure');await writer.write(packet.data.subarray(at,at+4096));}await source.readAt(0n,1,controller.signal);controller.signal.throwIfAborted();await writer.commit();commits++;}catch(reason){await writer.abort(reason);aborts++;throw reason;}
  }catch(reason){error=reason instanceof Error?reason.message:String(reason);}
  const result=await env.MEDIA_BUCKET.get(outputKey),temporary=(await env.MEDIA_BUCKET.list({prefix:prefix+'stage/'})).objects.length;return Response.json({error,data:result?Array.from(new Uint8Array(await result.arrayBuffer())):null,pts,commits,aborts,temporary});
 }finally{for(const item of (await env.MEDIA_BUCKET.list({prefix})).objects)await env.MEDIA_BUCKET.delete(item.key);}
}};
