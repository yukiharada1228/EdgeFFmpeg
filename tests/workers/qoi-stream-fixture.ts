import {openQoiStream} from '@edge-ffmpeg/containers';
import {createR2FileSystem} from '@edge-ffmpeg/storage-r2';
import type {R2Bucket} from '@cloudflare/workers-types';
export default {async fetch(request:Request,env:{MEDIA_BUCKET:R2Bucket}){
 const row=await request.json() as {bytes:number[];page:number;num:string;den:string;mode?:string},key='qoi-'+crypto.randomUUID()+'/source';await env.MEDIA_BUCKET.put(key,Uint8Array.from(row.bytes));
 try{const fs=createR2FileSystem({bucket:env.MEDIA_BUCKET,mounts:{'/input':key.slice(0,key.lastIndexOf('/'))},maxReadBytes:17}),source=await fs.openRead('/input/source'),controller=new AbortController();let reads=0,maxRead=0;const result=[];
  try{for await(const packet of openQoiStream({...source,async readAt(at,length,signal){reads++;maxRead=Math.max(maxRead,length);const bytes=await source.readAt(at,length,signal);if(reads===1&&row.mode){if(row.mode==='cancel')controller.abort(new Error('qoi-r2-cancel'));else{const next=Uint8Array.from(row.bytes);if(row.mode==='change')next[next.length-1]=next[next.length-1]!^1;await env.MEDIA_BUCKET.put(key,next);}}return bytes;}},{frameRate:{num:BigInt(row.num),den:BigInt(row.den)},maxPacketBytes:1048576,maxReadBytes:row.page,signal:controller.signal}))result.push({data:Array.from(packet.data),pts:packet.pts!.toString(),dts:packet.dts!.toString(),duration:packet.duration!.toString(),num:packet.timeBase.num.toString(),den:packet.timeBase.den.toString()});return Response.json({packets:result,reads,maxRead});}
  catch(error){return Response.json({error:error instanceof Error?error.message:String(error),reads,maxRead});}
 }finally{await env.MEDIA_BUCKET.delete(key);}
}};
