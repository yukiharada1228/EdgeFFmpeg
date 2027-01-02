// SPDX-License-Identifier: LGPL-2.1-or-later
// Single-video-stream subset of pinned libavformat/avidec.c (avi_read_header
// hdrl/strl/strh/strf parsing, ff_get_bmp_header extradata rules, idx1) for
// HuffYUV/FFVHuff. See ../../NOTICE-AVI.
import type {ReadHandle} from '@edge-ffmpeg/core';

export class AviDemuxError extends Error {constructor(readonly code:'invalid-data'|'unsupported'|'resource-budget',message:string){super(message);}}
export interface AviDemuxOptions {readonly maxHeaderBytes:number;readonly maxPacketBytes:number;readonly maxReadBytes:number;readonly signal?:AbortSignal}
export interface AviVideoInfo {
 /** ff_codec_bmp_tags mapping of the strf compression tag (case-insensitive). */
 readonly codec:'huffyuv'|'ffvhuff';
 readonly codecTag:string;
 readonly width:number;readonly height:number;
 readonly bitsPerCodedSample:number;
 readonly extradata:Uint8Array;
 /** strh dwScale/dwRate reduced, as avpriv_set_pts_info stores them. */
 readonly timeBase:{readonly num:bigint;readonly den:bigint};
 readonly frameCount:number;
}
export interface AviVideoInput {readonly info:AviVideoInfo;packets(maxFrames?:number):AsyncIterable<{readonly index:number;readonly data:Uint8Array}>}
interface Chunk {readonly id:string;readonly offset:number;readonly size:number}
const gcd=(a:bigint,b:bigint):bigint=>{while(b){[a,b]=[b,a%b];}return a;};
const fourcc=(data:Uint8Array,at:number)=>String.fromCharCode(data[at]!,data[at+1]!,data[at+2]!,data[at+3]!);
const u32=(data:Uint8Array,at:number)=>(data[at]!|(data[at+1]!<<8)|(data[at+2]!<<16)|(data[at+3]!<<24))>>>0;
const u16=(data:Uint8Array,at:number)=>data[at]!|(data[at+1]!<<8);
const codecs:Readonly<Record<string,'huffyuv'|'ffvhuff'>>={HFYU:'huffyuv',FFVH:'ffvhuff'};

/** True when the first bytes carry the RIFF/AVI signature avi_probe accepts for plain AVI. */
export function isAviSignature(head:Uint8Array):boolean{
 return head.length>=12&&fourcc(head,0)==='RIFF'&&fourcc(head,8)==='AVI ';
}

export async function openAviVideo(input:ReadHandle,options:AviDemuxOptions):Promise<AviVideoInput>{
 const {signal}=options;signal?.throwIfAborted();
 for(const key of ['maxHeaderBytes','maxPacketBytes','maxReadBytes'] as const)if(!Number.isSafeInteger(options[key])||options[key]<1)throw new AviDemuxError('resource-budget','Invalid AVI demux budget');
 const fileSize=Number(input.size);
 if(!Number.isSafeInteger(fileSize))throw new AviDemuxError('resource-budget','AVI input is too large');
 async function read(offset:number,length:number):Promise<Uint8Array>{
  const out=new Uint8Array(length);let filled=0;
  while(filled<length){
   signal?.throwIfAborted();const want=Math.min(options.maxReadBytes,length-filled),chunk=await input.readAt(BigInt(offset+filled),want,signal);signal?.throwIfAborted();
   if(!(chunk instanceof Uint8Array)||chunk.length>want)throw new AviDemuxError('invalid-data','Unexpected AVI read length');
   if(chunk.length===0)throw new AviDemuxError('invalid-data','Truncated AVI input');
   out.set(chunk,filled);filled+=chunk.length;
  }
  return out;
 }
 async function children(start:number,end:number):Promise<Chunk[]>{
  const list:Chunk[]=[];
  for(let at=start;at+8<=end;){
   const head=await read(at,8),id=fourcc(head,0),size=u32(head,4);
   if(at+8+size>end)throw new AviDemuxError('invalid-data','AVI chunk exceeds its parent');
   list.push({id,offset:at,size});at+=8+size+(size&1);
   if(list.length>1_000_000)throw new AviDemuxError('resource-budget','Too many AVI chunks');
  }
  return list;
 }
 if(fileSize<12)throw new AviDemuxError('invalid-data','Invalid AVI header');
 const riff=await read(0,12);
 if(!isAviSignature(riff))throw new AviDemuxError('unsupported','Only plain RIFF AVI input is supported');
 const riffEnd=Math.min(fileSize,8+u32(riff,4));
 if(riffEnd<fileSize){const next=fileSize-riffEnd>=12?await read(riffEnd+(riffEnd&1),Math.min(12,fileSize-riffEnd-(riffEnd&1))):new Uint8Array();if(next.length>=4&&fourcc(next,0)==='RIFF')throw new AviDemuxError('unsupported','OpenDML AVI (RIFF AVIX segments) is not supported');}
 const top=await children(12,riffEnd);
 const listType=async(chunk:Chunk)=>fourcc(await read(chunk.offset+8,4),0);
 let hdrl:Chunk|undefined,movi:Chunk|undefined,idx1:Chunk|undefined;
 for(const chunk of top){
  if(chunk.id==='LIST'&&chunk.size>=4){const type=await listType(chunk);if(type==='hdrl'&&!hdrl)hdrl=chunk;else if(type==='movi'&&!movi)movi=chunk;}
  else if(chunk.id==='idx1'&&!idx1)idx1=chunk;
 }
 if(!hdrl||!movi)throw new AviDemuxError('invalid-data','AVI header or movi list is missing');
 if(hdrl.size>options.maxHeaderBytes)throw new AviDemuxError('resource-budget','AVI header exceeds the header budget');
 let strl:Chunk|undefined;
 for(const chunk of await children(hdrl.offset+12,hdrl.offset+8+hdrl.size)){
  if(chunk.id==='LIST'&&chunk.size>=4){const type=await listType(chunk);if(type==='strl'){if(strl)throw new AviDemuxError('unsupported','AVI input with more than one stream is not supported');strl=chunk;}else if(type==='odml')continue;}
 }
 if(!strl)throw new AviDemuxError('invalid-data','AVI stream list is missing');
 let strh:Uint8Array|undefined,strf:Uint8Array|undefined;
 for(const chunk of await children(strl.offset+12,strl.offset+8+strl.size)){
  if(chunk.id==='strh'&&!strh)strh=await read(chunk.offset+8,chunk.size);
  else if(chunk.id==='strf'&&!strf)strf=await read(chunk.offset+8,chunk.size);
 }
 if(!strh||strh.length<36||!strf)throw new AviDemuxError('invalid-data','AVI stream header is missing');
 if(fourcc(strh,0)!=='vids')throw new AviDemuxError('unsupported','Only an AVI video stream is supported');
 const scale=BigInt(u32(strh,20)),rate=BigInt(u32(strh,24)),start=u32(strh,28);
 if(scale===0n||rate===0n)throw new AviDemuxError('unsupported','AVI stream without a valid scale/rate is not supported');
 if(start!==0)throw new AviDemuxError('unsupported','AVI streams with a nonzero start are not supported');
 if(strf.length<40)throw new AviDemuxError('invalid-data','Invalid AVI BITMAPINFOHEADER');
 const biSize=u32(strf,0),width=u32(strf,4)|0,height=u32(strf,8)|0,bitCount=u16(strf,14),tag=fourcc(strf,16);
 const codec=codecs[tag.toUpperCase()];
 if(!codec)throw new AviDemuxError('unsupported',`AVI video codec tag ${JSON.stringify(tag)} is not supported`);
 if(width<1||height<1||width>65535||height>65535)throw new AviDemuxError('unsupported','AVI video dimensions outside the supported range');
 // avidec.c: extradata is the strf remainder, or biSize-40 when biSize is odd and one byte short.
 const size=strf.length,extradataSize=size>40&&size<(1<<30)&&size<fileSize?(biSize===size-1&&(biSize&1)?biSize-40:size-40):0;
 const extradata=strf.slice(40,40+extradataSize);
 const packets:Chunk[]=[];
 for(const chunk of await children(movi.offset+12,movi.offset+8+movi.size)){
  if(chunk.id==='00dc'||chunk.id==='00db'){if(chunk.size===0)throw new AviDemuxError('unsupported','Empty AVI video chunks (dropped frames) are not supported');if(chunk.size>options.maxPacketBytes)throw new AviDemuxError('resource-budget','AVI packet exceeds the packet budget');packets.push(chunk);}
  else if(chunk.id==='JUNK'||chunk.id==='ix00')continue;
  else throw new AviDemuxError('unsupported',`AVI movi chunk ${JSON.stringify(chunk.id)} is not supported`);
 }
 if(idx1){
  // The index must describe exactly the sequential chunks (movi-relative or absolute offsets).
  if(idx1.size!==16*packets.length)throw new AviDemuxError('unsupported','AVI idx1 that differs from the movi chunks is not supported');
  const index=idx1.size?await read(idx1.offset+8,idx1.size):new Uint8Array(),moviBase=movi.offset+8;
  let base:number|undefined;
  for(let i=0;i<packets.length;i++){
   const chunk=packets[i]!,at=16*i,pos=u32(index,at+8),len=u32(index,at+12),id=fourcc(index,at);
   base??=pos===chunk.offset-moviBase?moviBase:pos===chunk.offset?0:-1;
   if(id!==chunk.id||len!==chunk.size||base<0||pos+base!==chunk.offset||(u32(index,at+4)&0x10)===0)throw new AviDemuxError('unsupported','AVI idx1 that differs from the movi chunks is not supported');
  }
 }
 const divisor=gcd(scale,rate);
 const info:AviVideoInfo=Object.freeze({codec,codecTag:tag,width,height,bitsPerCodedSample:bitCount,extradata,timeBase:Object.freeze({num:scale/divisor,den:rate/divisor}),frameCount:packets.length});
 return {info,async *packets(maxFrames=packets.length){for(let i=0;i<packets.length&&i<maxFrames;i++){const chunk=packets[i]!;yield {index:i,data:await read(chunk.offset+8,chunk.size)};}}};
}
