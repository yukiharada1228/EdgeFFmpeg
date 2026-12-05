import {ResourceContext} from '@edge-ffmpeg/core';
import {readFlacSeekTimestamp,seekFlacTimestamp} from '@edge-ffmpeg/containers';
import {createR2FileSystem} from '@edge-ffmpeg/storage-r2';
export default {async fetch(request:Request,env:Env):Promise<Response>{
 const url=new URL(request.url),value=url.searchParams.get('value')??'',offset=url.searchParams.get('offset')??'0',kind=url.searchParams.get('kind')??'timestamp',mode=url.searchParams.get('mode')??'normal';
 if(url.href.length>2048||!/^(-?[1-9]\d*|0)$/.test(value)||!/^([1-9]\d*|0)$/.test(offset)||!['timestamp','seek'].includes(kind)||!['normal','cancel-read','read-budget'].includes(mode))return new Response('Invalid seek fixture request',{status:400});
 const controller=new AbortController(),reason=Error('cancel FLAC seek lookup'),resources=new ResourceContext({maxResidentBytes:65536,maxBufferBytes:4096,maxPendingPackets:128,maxCpuTimeMs:30000},controller.signal);
 const fs=createR2FileSystem({bucket:env.MEDIA_BUCKET,mounts:{'/input':'source'},maxReadBytes:31});let reads=0,maxRead=0,result:null|{position:bigint;timestamp:bigint}=null,error:unknown;
 try{const source=await fs.openRead('/input/in.flac');if(source.size>1048576n)throw RangeError('Seek fixture input bound');
  const reader={size:source.size,async readAt(at:bigint,n:number,signal?:AbortSignal){reads++;maxRead=Math.max(maxRead,n);const bytes=await source.readAt(at,Math.min(n,7),signal);if(mode==='cancel-read')controller.abort(reason);return bytes;}};
  const options={resources,signal:controller.signal,maxScanBytes:source.size,maxReadBytes:31,maxCandidates:4096};
  result=kind==='timestamp'?await readFlacSeekTimestamp(reader,BigInt(value),options):await seekFlacTimestamp(reader,BigInt(value),{...options,dataOffset:BigInt(offset),maxTotalReadBytes:mode==='read-budget'?0n:source.size*256n});
 }catch(cause){error=cause;}
 return Response.json({result:result?{position:String(result.position),timestamp:String(result.timestamp)}:null,failed:error!==undefined,error:error instanceof Error?error.message:null,cancelReasonPreserved:error===reason,owned:resources.allocatedBytes,reads,maxRead});
}} satisfies ExportedHandler<Env>;
