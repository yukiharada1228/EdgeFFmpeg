import {openPbmStream,frameCrcChecksum} from '@edge-ffmpeg/containers';
import {createR2FileSystem} from '@edge-ffmpeg/storage-r2';
import type {R2Bucket} from '@cloudflare/workers-types';
export default {async fetch(request:Request,env:{MEDIA_BUCKET:R2Bucket}){
 const spec=await request.json() as {bytes:number[];mode?:string},prefix=crypto.randomUUID()+'/',input=prefix+'input/source',output=prefix+'output/result';await env.MEDIA_BUCKET.put(input,Uint8Array.from(spec.bytes));
 const fs=createR2FileSystem({bucket:env.MEDIA_BUCKET,mounts:{'/input':prefix+'input','/output':prefix+'output'},maxReadBytes:4096,output:{writableMounts:['/output'],stagingPrefix:prefix+'stage',partBytes:5*1024*1024,maxWriteBytes:4096,maxOutputBytes:1048576}}),controller=new AbortController();let reads=0,commits=0,aborts=0,error:string|undefined;const packets:{pts:string;bytes:number;sum:number}[]=[];
 try{
  try{
   const source=await fs.openRead('/input/source');if(source.size>1048576n)throw Error('PBM fixture input budget');
   const reader={...source,async readAt(at:bigint,length:number,signal?:AbortSignal){const data=await source.readAt(at,length,signal);reads++;if(reads===1){if(spec.mode==='cancel')controller.abort(new Error('stop native PBM'));if(spec.mode==='change'||spec.mode==='replace'){const replacement=Uint8Array.from(spec.bytes);if(spec.mode==='change')replacement[replacement.length-1]=replacement[replacement.length-1]!^1;await env.MEDIA_BUCKET.put(input,replacement);}}return data;}};
   const chunks:Uint8Array[]=[];for await(const packet of openPbmStream(reader,{parserMode:'native',frameRate:{num:25n,den:1n},maxReadBytes:4096,maxPacketBytes:spec.mode==='budget'?1024:1048576,maxHeaderBytes:spec.mode==='header-budget'?5:4096,signal:controller.signal})){packets.push({pts:String(packet.pts),bytes:packet.data.length,sum:frameCrcChecksum(packet.data)});chunks.push(packet.data);}
   const writer=await fs.openWrite('/output/result');try{for(const chunk of chunks)for(let at=0;at<chunk.length;at+=4096){if(spec.mode==='write-failure')throw Error('native PBM injected write failure');await writer.write(chunk.subarray(at,at+4096));}await writer.commit();commits++;}catch(reason){await writer.abort(reason);aborts++;throw reason;}
  }catch(reason){error=reason instanceof Error?reason.message:String(reason);}
  const result=await env.MEDIA_BUCKET.get(output),temporary=(await env.MEDIA_BUCKET.list({prefix:prefix+'stage/'})).objects.length;return Response.json({error,data:result?Array.from(new Uint8Array(await result.arrayBuffer())):null,packets,reads,commits,aborts,temporary});
 }finally{for(const item of (await env.MEDIA_BUCKET.list({prefix})).objects)await env.MEDIA_BUCKET.delete(item.key);}
}};
