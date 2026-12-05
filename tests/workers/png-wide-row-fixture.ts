import module from './edge-zlib.wasm';
import {encodePng} from '@edge-ffmpeg/avcodec';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createR2FileSystem} from '@edge-ffmpeg/storage-r2';
import type {R2Bucket} from '@cloudflare/workers-types';
interface Spec {format:string;width:number;height:number;prediction:0|1|2|3|4|5;level:number;interlace:boolean;mode?:string}
export default {async fetch(request:Request,env:{MEDIA_BUCKET:R2Bucket}){
 const s=JSON.parse(new URL(request.url).searchParams.get('spec')!) as Spec,bytes=new Uint8Array(await request.arrayBuffer()),prefix=crypto.randomUUID()+'/',key=prefix+'input/raw',output=prefix+'output/png';await env.MEDIA_BUCKET.put(key,bytes);
 const fs=createR2FileSystem({bucket:env.MEDIA_BUCKET,mounts:{'/input':prefix+'input','/output':prefix+'output'},maxReadBytes:65536,output:{writableMounts:['/output'],stagingPrefix:prefix+'stage',partBytes:5*1024*1024,maxWriteBytes:65536,maxOutputBytes:8388608}}),controller=new AbortController();let live=0,peak=0,commits=0,aborts=0,reads=0,error:string|undefined;
 try{try{
  const source=await fs.openRead('/input/raw');if(source.size>8388608n)throw Error('wide fixture input budget');const data=new Uint8Array(Number(source.size));
  for(let at=0;at<data.length;){const part=await source.readAt(BigInt(at),Math.min(65536,data.length-at));if(!part.length)throw Error('wide fixture EOF');data.set(part,at);at+=part.length;reads++;if(reads===1&&['change','replace'].includes(s.mode??'')){const changed=bytes.slice();if(s.mode==='change')changed[changed.length-1]=changed[changed.length-1]!^1;await env.MEDIA_BUCKET.put(key,changed);}}
  const layout=pixelLayout(s.format,s.width,s.height),frame={width:s.width,height:s.height,pixelFormat:s.format,planes:layout.planes.map(p=>data.subarray(p.offset,p.offset+p.bytes)),linesizes:layout.planes.map(p=>p.rowBytes),pts:null,metadata:{}};
  const pending=encodePng(frame,{module,maxFrameBytes:8388608,maxPacketBytes:s.mode==='packet-budget'?100:8388608,prediction:s.prediction,compressionLevel:s.level,interlace:s.interlace,signal:controller.signal,reserveExternalMemory(size){if(s.mode==='snapshot-budget'&&size===layout.planes[0]!.rowBytes+1)throw Error('wide snapshot budget refused');if(live+size>67108864)throw Error('wide fixture memory budget');live+=size;peak=Math.max(peak,live);return()=>{live-=size;};}});
  if(s.mode==='cancel')queueMicrotask(()=>controller.abort(Error('wide encode cancelled')));const encoded=await pending,writer=await fs.openWrite('/output/png');
  try{for(let at=0;at<encoded.data.length;at+=65536){if(s.mode==='write-failure')throw Error('wide write failure');await writer.write(encoded.data.subarray(at,at+65536));}await writer.commit();commits++;}catch(reason){await writer.abort(reason);aborts++;throw reason;}
 }catch(reason){error=reason instanceof Error?reason.message:String(reason);}
 const result=await env.MEDIA_BUCKET.get(output),temporary=(await env.MEDIA_BUCKET.list({prefix:prefix+'stage/'})).objects.length,headers={'x-wide-result':JSON.stringify({error,live,peak,commits,aborts,reads,temporary})};return new Response(result?await result.arrayBuffer():null,{status:error?422:200,headers});
 }finally{for(const item of (await env.MEDIA_BUCKET.list({prefix})).objects)await env.MEDIA_BUCKET.delete(item.key);}
}};
