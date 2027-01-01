// SPDX-License-Identifier: LGPL-2.1-or-later
// Format selection for undeclared JPEG inputs: img2dec.c jpeg_probe and img_read_probe, rawdec.c mjpeg_probe, and
// format.c av_probe_input_format3 / av_probe_input_buffer2 (2048-byte rounds doubling to 1 MiB, the
// AVPROBE_SCORE_RETRY threshold, ties dropping the candidate) restricted to the demuxers that score FFD8 data:
// jpeg_pipe, image2 (by file name) and the raw mjpeg demuxer. See ../NOTICE-MJPEG.
import type {ReadHandle} from '@edge-ffmpeg/core';
import {image2CodecForPath,image2NumberTest} from '@edge-ffmpeg/containers';
const SOF0=0xc0,SOF1=0xc1,SOF2=0xc2,SOF3=0xc3,SOF5=0xc5,SOF6=0xc6,SOF7=0xc7,JPG=0xc8,TEM=0x01,SOI=0xd8,EOI=0xd9,SOS=0xda,DQT=0xdb,APP0=0xe0,APP1=0xe1,APP15=0xef,COM=0xfe;
const AVPROBE_SCORE_EXTENSION=50,AVPROBE_SCORE_RETRY=25,AVPROBE_SCORE_MAX=100;
/** readAt raced against the abort signal (as the PNG/BMP probes do): a stalled host read cannot hold the probe. */
function abortableRead(input:ReadHandle,offset:bigint,length:number,signal:AbortSignal):Promise<Uint8Array>{
 return new Promise<Uint8Array>((resolve,reject)=>{
  const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});
  void Promise.resolve().then(()=>{signal.throwIfAborted();return input.readAt(offset,length,signal);}).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});
  if(signal.aborted){signal.removeEventListener('abort',abort);abort();}
 });
}
/** jpeg_probe over buf (AVProbeData with its zero padding). */
export function jpegProbeScore(buf:Uint8Array):number{
 const at=(index:number)=>index>=0&&index<buf.length?buf[index]!:0,rb16=(index:number)=>(at(index)<<8)|at(index+1);
 if(rb16(0)!==0xffd8||((rb16(0)<<16)|rb16(2))>>>0===0xffd8fff7)return 0;
 let state=SOI,gotHeader=0;
 const b=(index:number)=>at(2+index);
 for(let i=0;i<buf.length-3;i++){
  if(b(i)!==0xff)continue;
  const c=b(i+1);
  switch(c){
  case SOI:return 0;
  case SOF0:case SOF1:case SOF2:case SOF3:case SOF5:case SOF6:case SOF7:
   i+=((b(i+2)<<8)|b(i+3))+1;
   if(state!==SOI)return 0;
   state=SOF0;break;
  case SOS:
   i+=((b(i+2)<<8)|b(i+3))+1;
   if(state!==SOF0&&state!==SOS)return 0;
   state=SOS;break;
  case EOI:
   if(state!==SOS)return 0;
   state=EOI;break;
  default:
   if(c>=APP0&&c<=APP15||c===DQT||c===COM){
    // AV_RL32(&b[i + 4]) == MKTAG('J','F','I','F') / ('E','x','i','f')
    const tag=String.fromCharCode(b(i+4),b(i+5),b(i+6),b(i+7));
    if(c===APP0&&tag==='JFIF')gotHeader=1;
    if(c===APP1&&tag==='Exif')gotHeader=1;
    i+=((b(i+2)<<8)|b(i+3))+1;
   }else if(c>TEM&&c<SOF0||c===JPG)return 0;
  }
 }
 if(state===EOI)return AVPROBE_SCORE_EXTENSION+1;
 if(state===SOS)return Math.floor(AVPROBE_SCORE_EXTENSION/2)+gotHeader;
 return Math.floor(AVPROBE_SCORE_EXTENSION/8)+1;
}
/** rawdec.c mjpeg_probe (the raw "mjpeg" demuxer), without the multipart Content-Type scan's effect on FFD8 data. */
export function mjpegRawProbeScore(buf:Uint8Array):number{
 let state=-1,invalid=0,frames=0;
 for(let i=0;i<buf.length-1;i++){
  if(buf[i]!==0xff)continue;
  const c=buf[i+1]!;
  if(c===0xd8)state=0xd8;
  else if(c>=0xc0&&c<=0xc3||c>=0xc5&&c<=0xc7||c===0xf7){if(state===0xd8)state=0xc0;else invalid++;}
  else if(c===0xda){if(state===0xc0)state=0xda;else invalid++;}
  else if(c===0xd9){if(state===0xda){state=0xd9;frames++;}else invalid++;}
  else if(c>=0x02&&c<=0xbf||c===0xc8)invalid++;
 }
 if(invalid*4+1<frames){
  const marker='\r\nContent-Type: image/jpeg\r\n';
  for(let i=0;i<Math.min(buf.length-marker.length,100);i++){let match=true;for(let k=0;k<marker.length-1&&match;k++)match=buf[i+k]===marker.charCodeAt(k);if(match)return AVPROBE_SCORE_EXTENSION;}
  if(invalid===0&&frames>2)return Math.floor(AVPROBE_SCORE_EXTENSION/2);
  return Math.floor(AVPROBE_SCORE_EXTENSION/4);
 }
 if(!invalid&&frames)return Math.floor(AVPROBE_SCORE_EXTENSION/4);
 return 0;
}
const extensionOf=(url:string)=>{const dot=url.lastIndexOf('.');return dot<0?null:url.slice(dot+1).toLowerCase();};
/** img_read_probe for a probe buffer of size bytes. */
function image2ProbeScore(url:string,size:number):number{
 if(!image2CodecForPath(url))return 0;
 if(image2NumberTest(url))return AVPROBE_SCORE_MAX;
 if(/[*?{]/.test(url))return AVPROBE_SCORE_EXTENSION+2;
 if(size===0)return 0;
 const extension=extensionOf(url);
 if(extension==='raw'||extension==='gif')return 5;
 return AVPROBE_SCORE_EXTENSION;
}
export type JpegProbeResult={readonly demuxer:'jpeg_pipe'|'image2'|'mjpeg';readonly score:number}|null;
/**
 * The demuxer av_probe_input_buffer2 selects for data starting with FFD8, or null when none of jpeg_pipe, image2 and
 * mjpeg wins (other demuxers are not scored here, so only an FFD8 SOI start is considered).
 */
export async function probeJpegInput(input:ReadHandle,url:string,signal:AbortSignal,maxProbeBytes=1<<20):Promise<JpegProbeResult>{
 signal.throwIfAborted();
 if(typeof input.size!=='bigint'||input.size<0n||input.size>(1n<<63n)-1n)throw new RangeError('Invalid JPEG probe size');
 if(input.size<2n)return null;
 const readAll=async(length:number)=>{
  const data=new Uint8Array(length);let filled=0;
  while(filled<length){signal.throwIfAborted();const part=await abortableRead(input,BigInt(filled),length-filled,signal);signal.throwIfAborted();if(!(part instanceof Uint8Array)||!part.length||part.length>length-filled)throw new Error('Invalid JPEG probe read');data.set(part,filled);filled+=part.length;}
  return data;
 };
 const head=await readAll(2);
 if(head[0]!==0xff||head[1]!==0xd8)return null;
 const fileSize=input.size,mjpegExtension=['mjpg','mjpeg','mpo'].includes(extensionOf(url)??'');
 let have=0,eof=false,buffer=new Uint8Array(0);
 for(let probeSize=2048;probeSize<=maxProbeBytes&&!eof;probeSize=Math.min(probeSize*2,Math.max(maxProbeBytes,probeSize+1))){
  let threshold=probeSize<maxProbeBytes?AVPROBE_SCORE_RETRY:0;
  const available=Number(fileSize<BigInt(probeSize)?fileSize:BigInt(probeSize));
  if(available<=have){threshold=0;eof=true;}else{buffer=await readAll(available);have=available;}
  // av_demuxer_iterate order: image2 (allformats.c image2_demuxer), jpeg_pipe (image_jpeg_pipe), mjpeg (raw).
  const scores:{demuxer:'jpeg_pipe'|'image2'|'mjpeg';score:number}[]=[
   {demuxer:'image2',score:image2ProbeScore(url,buffer.length)},
   {demuxer:'mjpeg',score:mjpegExtension?Math.max(mjpegRawProbeScore(buffer),1):mjpegRawProbeScore(buffer)},
   {demuxer:'jpeg_pipe',score:jpegProbeScore(buffer)},
  ];
  let best:{demuxer:'jpeg_pipe'|'image2'|'mjpeg';score:number}|null=null,bestScore=0;
  for(const entry of scores){if(entry.score>bestScore){bestScore=entry.score;best=entry;}else if(entry.score===bestScore)best=null;}
  if(best&&bestScore>threshold)return {demuxer:best.demuxer,score:bestScore};
 }
 return null;
}
/**
 * img_read_header's image2pipe codec probe on the first (up to) 2048 bytes: true when jpeg_probe is positive, null for
 * SOI-led data it rejects (no other image pipe probe accepts 0xFFD8), false otherwise.
 */
export async function image2PipeJpeg(input:ReadHandle,signal:AbortSignal):Promise<boolean|null>{
 signal.throwIfAborted();
 if(typeof input.size!=='bigint'||input.size<0n)throw new RangeError('Invalid JPEG probe size');
 const length=Number(input.size<2048n?input.size:2048n);if(length<2)return false;
 const data=new Uint8Array(length);let filled=0;
 while(filled<length){signal.throwIfAborted();const part=await abortableRead(input,BigInt(filled),length-filled,signal);signal.throwIfAborted();if(!(part instanceof Uint8Array)||!part.length||part.length>length-filled)throw new Error('Invalid JPEG probe read');data.set(part,filled);filled+=part.length;}
 if(jpegProbeScore(data)>0)return true;
 return data[0]===0xff&&data[1]===0xd8?null:false;
}
/** MOV/MP4 sample entry types the pinned build maps to the MJPEG decoders (isom_tags.c: jpeg, mjpa, mjpb, AVDJ, AVRn, dmb1). */
const mp4JpegEntries=new Set(['jpeg','mjpa','mjpb','AVDJ','AVRn','dmb1']);
/**
 * True when an ISO BMFF input has a video sample entry coded as (M)JPEG. Walks top-level boxes to moov and the
 * trak/mdia/minf/stbl/stsd path inside it; anything malformed simply answers false.
 */
export async function mp4HasJpegVideo(input:ReadHandle,signal:AbortSignal,maxMoovBytes:number):Promise<boolean>{
 const read=async(offset:bigint,length:number)=>{const data=new Uint8Array(length);let filled=0;while(filled<length){signal.throwIfAborted();const part=await abortableRead(input,offset+BigInt(filled),length-filled,signal);signal.throwIfAborted();if(!(part instanceof Uint8Array)||!part.length||part.length>length-filled)return null;data.set(part,filled);filled+=part.length;}return data;};
 const type=(data:Uint8Array,at:number)=>String.fromCharCode(data[at]!,data[at+1]!,data[at+2]!,data[at+3]!);
 const u32=(data:Uint8Array,at:number)=>((data[at]!<<24)|(data[at+1]!<<16)|(data[at+2]!<<8)|data[at+3]!)>>>0;
 let moov:Uint8Array|null=null;
 for(let offset=0n,boxes=0;offset+8n<=input.size&&boxes<4096;boxes++){
  const head=await read(offset,8);if(!head)return false;
  let size=BigInt(u32(head,0)),header=8n;
  if(size===1n){const large=await read(offset+8n,8);if(!large)return false;size=new DataView(large.buffer).getBigUint64(0);header=16n;}
  else if(size===0n)size=input.size-offset;
  if(size<header)return false;
  if(type(head,4)==='moov'){if(size-header>BigInt(maxMoovBytes))return false;moov=await read(offset+header,Number(size-header));break;}
  offset+=size;
 }
 if(!moov)return false;
 const walk=(data:Uint8Array,start:number,end:number):boolean=>{
  for(let at=start;at+8<=end;){
   const size=u32(data,at),name=type(data,at+4);
   if(size<8||at+size>end)return false;
   if(name==='stsd'&&size>=24){
    let entry=at+16;
    for(let n=0;n<u32(data,at+12)&&entry+8<=at+size;n++){if(mp4JpegEntries.has(type(data,entry+4)))return true;const entrySize=u32(data,entry);if(entrySize<8)break;entry+=entrySize;}
   }else if(['trak','mdia','minf','stbl'].includes(name)&&walk(data,at+8,at+size))return true;
   at+=size;
  }
  return false;
 };
 return walk(moov,0,moov.length);
}
