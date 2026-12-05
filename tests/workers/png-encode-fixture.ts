import module from './edge-zlib.wasm';
import {encodePng} from '@edge-ffmpeg/avcodec';
import {createR2FileSystem} from '@edge-ffmpeg/storage-r2';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {R2Bucket} from '@cloudflare/workers-types';
interface RequestData {format:string;width:number;height:number;bytes:number[];prediction:0|1|2|3|4|5;interlace:boolean;level:number;mode?:string;headers?:{colorTransfer?:string|number;colorPrimaries?:number;colorRange?:number;dpi?:number;dpm?:number;bitsPerRawSample?:number;compressionLevel?:number;sampleAspectRatio?:{num:string;den:string}}}
export default {async fetch(request:Request,env:{MEDIA_BUCKET:R2Bucket}){
 const spec=await request.json() as RequestData,prefix=crypto.randomUUID()+'/',key=prefix+'input/raw';await env.MEDIA_BUCKET.put(key,Uint8Array.from(spec.bytes));
 const fs=createR2FileSystem({bucket:env.MEDIA_BUCKET,mounts:{'/input':prefix+'input','/output':prefix+'output'},maxReadBytes:4096,output:{writableMounts:['/output'],stagingPrefix:prefix+'stage',partBytes:5*1024*1024,maxWriteBytes:4096,maxOutputBytes:1048576}});
 let live=0,peak=0,reads=0,commits=0,aborts=0,error:string|undefined;const controller=new AbortController();
 try{
  try{
   const source=await fs.openRead('/input/raw');if(source.size>1048576n)throw Error('PNG fixture input budget');const data=new Uint8Array(Number(source.size));
   for(let at=0;at<data.length;){const bytes=await source.readAt(BigInt(at),Math.min(4096,data.length-at));if(!bytes.length)throw Error('PNG fixture EOF');data.set(bytes,at);at+=bytes.length;reads++;if(reads===1&&['change','replace'].includes(spec.mode??'')){const replacement=Uint8Array.from(spec.bytes);if(spec.mode==='change')replacement[replacement.length-1]=replacement[replacement.length-1]!^1;await env.MEDIA_BUCKET.put(key,replacement);}}
   const layout=pixelLayout(spec.format,spec.width,spec.height),frame={width:spec.width,height:spec.height,pixelFormat:spec.format,planes:layout.planes.map(p=>data.subarray(p.offset,p.offset+p.bytes)),linesizes:layout.planes.map(p=>p.rowBytes),pts:{value:9007199254740993n,timeBase:{num:1001n,den:30000n}},metadata:{...(spec.headers?.colorTransfer===undefined?{}:{colorTransfer:spec.headers.colorTransfer}),...(spec.headers?.colorPrimaries===undefined?{}:{colorPrimaries:spec.headers.colorPrimaries}),...(spec.headers?.colorRange===undefined?{}:{colorRange:spec.headers.colorRange})}};
   const headers=spec.headers??{},aspect=headers.sampleAspectRatio;
   const pending=encodePng(frame,{...headers,...(aspect?{sampleAspectRatio:{num:BigInt(aspect.num),den:BigInt(aspect.den)}}:{sampleAspectRatio:{num:0n,den:1n}}),module,maxFrameBytes:1048576,maxPacketBytes:spec.mode==='packet-budget'?100:1048576,prediction:spec.prediction,interlace:spec.interlace,compressionLevel:headers.compressionLevel??spec.level,signal:controller.signal,reserveExternalMemory:bytes=>{if(live+bytes>(spec.mode==='memory-budget'?8388608:16777216))throw Error('PNG fixture resident budget');live+=bytes;peak=Math.max(peak,live);return()=>{live-=bytes;};}});
   if(spec.mode==='cancel')queueMicrotask(()=>controller.abort(new Error('PNG encode cancelled')));const encoded=await pending;
   const writer=await fs.openWrite('/output/png');try{for(let at=0;at<encoded.data.length;at+=4096){if(spec.mode==='write-failure')throw Error('PNG injected write failure');await writer.write(encoded.data.subarray(at,at+4096));}await writer.commit();commits++;}catch(reason){await writer.abort(reason);aborts++;throw reason;}
  }catch(reason){error=reason instanceof Error?reason.message:String(reason);}
  const output=await env.MEDIA_BUCKET.get(prefix+'output/png'),temporary=(await env.MEDIA_BUCKET.list({prefix:prefix+'stage/'})).objects.length;
  return Response.json({error,data:output?Array.from(new Uint8Array(await output.arrayBuffer())):null,live,peak,reads,commits,aborts,temporary});
 }finally{for(const item of (await env.MEDIA_BUCKET.list({prefix})).objects)await env.MEDIA_BUCKET.delete(item.key);}
}};
