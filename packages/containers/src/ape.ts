// SPDX-License-Identifier: LGPL-2.1-or-later
// Port of the pinned FFmpeg 9.0.2 (commit 946fcce0) Monkey's Audio demuxer, libavformat/ape.c (ape_probe,
// ape_read_header with the 3800-3990 descriptor/header layouts, the seek table and the pre-3810 bit table,
// ape_read_packet, ape_read_seek over av_index_search_timestamp), with the APEv2 tag reader of apetag.c
// (ff_ape_parse_tag, shared with wv.ts) over a seekable input. Binary (cover art) tag items and inputs starting with an
// ID3v2 tag are refused. Copyright (c) 2007 Benjamin Zores, based upon libdemac from Dave Chapman. See NOTICE-APE.
import type {ReadHandle} from '@edge-ffmpeg/core';
import {OggDict} from './ogg/dict.js';
import {AvioReader,WvContainerError,parseApeTag} from './wv.js';

export class ApeContainerError extends Error {
 constructor(readonly code:'invalid-data'|'unsupported'|'resource-limit'|'patch-welcome'|'einval',message:string){super(message);}
}
/** The earliest and latest file formats supported by ape.c. */
export const APE_MIN_VERSION=3800,APE_MAX_VERSION=3990;
const MAC_FORMAT_FLAG_8_BIT=1,MAC_FORMAT_FLAG_HAS_PEAK_LEVEL=4,MAC_FORMAT_FLAG_24_BIT=8,MAC_FORMAT_FLAG_HAS_SEEK_ELEMENTS=16,MAC_FORMAT_FLAG_CREATE_WAV_HEADER=32;
const INT_MAX=2147483647,UINT_MAX=4294967295,APE_FRAME_STRUCT_BYTES=32;

/** ape_probe on the probe buffer: 100 for 'MAC ' with a supported version, 25 for other versions, else 0. */
export function apeProbeScore(buf:Uint8Array):number{
 if(buf.length<6||buf[0]!==0x4d||buf[1]!==0x41||buf[2]!==0x43||buf[3]!==0x20)return 0;
 const version=buf[4]!|buf[5]!<<8;
 return version<APE_MIN_VERSION||version>APE_MAX_VERSION?25:100;
}
/** One APEFrame of the demuxer. */
export interface ApeFrame {readonly pos:bigint;readonly size:number;readonly nblocks:number;readonly skip:number;readonly pts:bigint}
/** The stream ape_read_header builds. */
export interface ApeStreamInfo {
 readonly fileVersion:number;readonly compressionType:number;readonly formatFlags:number;
 readonly blocksPerFrame:number;readonly finalFrameBlocks:number;readonly totalFrames:number;
 readonly bitsPerCodedSample:number;readonly channels:number;readonly sampleRate:number;
 /** st->duration: (totalframes - 1) * blocksperframe + finalframeblocks. */
 readonly durationSamples:bigint;
 /** The 6-byte codec extradata (version, compression level, format flags). */
 readonly extradata:Uint8Array;
 readonly junkLength:number;
}
/** How a packet read stopped: cleanly (AVERROR_EOF) or with a demuxer error Native logs as "Error during demuxing". */
export type ApeReadEnd={readonly kind:'eof'}|{readonly kind:'error';readonly message:string};
export interface ApePacket {
 /** The packet ape_read_packet builds: nblocks and skip (little-endian), then the frame bytes. */
 readonly data:Uint8Array;readonly pts:bigint;readonly duration:number;readonly frame:number;
}
export interface ApeDemuxOptions {readonly maxReadBytes:number;readonly maxPacketBytes:number;readonly maxFrames:number;readonly signal?:AbortSignal}
export interface ApeDemux {
 readonly stream:ApeStreamInfo;
 readonly frames:readonly ApeFrame[];
 /** Global metadata from the APEv2 tag, in AVDictionary order (byte strings). */
 readonly metadata:OggDict;
 /** Messages of the header read (tag warnings, the verbose version line is not included), in order. */
 readonly messages:readonly string[];
 /**
  * ape_read_seek's frame for a stream timestamp (1/sample_rate) with AVSEEK_FLAG_BACKWARD: the last index entry whose
  * pts is at most the timestamp, or -1 (the seek fails) before the first entry.
  */
 seekFrame(timestamp:bigint):number;
 /** ape_read_packet from a frame (0, or a seekFrame result) until EOF or a demuxer error. */
 packets(startFrame?:number):AsyncGenerator<ApePacket,ApeReadEnd>;
}

/** ape_read_header over a seekable input positioned at offset 0 (no leading ID3v2 tag). */
export async function openApeDemux(input:ReadHandle,options:ApeDemuxOptions):Promise<ApeDemux>{
 const {signal}=options;
 const pb=new AvioReader(input,Math.max(1,options.maxReadBytes),signal),messages:string[]=[];
 try{return await open();}
 catch(error){if(error instanceof WvContainerError)throw new ApeContainerError(error.code==='patch-welcome'?'patch-welcome':error.code,error.message.replace('WavPack','APE'));throw error;}
 async function open():Promise<ApeDemux>{
  const head=await pb.read(3);
  pb.seek(0n);
  if(head.length===3&&head[0]===0x49&&head[1]===0x44&&head[2]===0x33)throw new ApeContainerError('unsupported','APE inputs with a leading ID3v2 tag are not implemented');
  // Skip any leading junk such as id3v2 tags
  const junklength=0;
  const tag=await pb.rl32();
  if(tag!==0x2043414d)throw new ApeContainerError('invalid-data','Invalid data found when processing input');
  const fileversion=(await pb.rl16())<<16>>16;
  if(fileversion<APE_MIN_VERSION||fileversion>APE_MAX_VERSION)
   throw new ApeContainerError('patch-welcome',`Unsupported file version - ${Math.trunc(fileversion/1000)}.${String(Math.trunc((fileversion%1000)/10)).padStart(2,'0')}`);
  let descriptorlength=0,headerlength=0,seektablelength=0,wavheaderlength=0,wavtaillength=0;
  let compressiontype=0,formatflags=0,blocksperframe=0,finalframeblocks=0,totalframes=0,bps=0,channels=0,samplerate=0;
  if(fileversion>=3980){
   await pb.rl16();// padding1
   descriptorlength=await pb.rl32();headerlength=await pb.rl32();seektablelength=await pb.rl32();wavheaderlength=await pb.rl32();
   await pb.rl32();await pb.rl32();// audiodatalength, audiodatalength_high
   wavtaillength=await pb.rl32();
   await pb.read(16);// md5
   // Skip any unknown bytes at the end of the descriptor. This is for future compatibility
   if(descriptorlength>52)pb.skip(descriptorlength-52);
   // Read header data
   compressiontype=await pb.rl16();formatflags=await pb.rl16();blocksperframe=await pb.rl32();finalframeblocks=await pb.rl32();
   totalframes=await pb.rl32();bps=await pb.rl16();channels=await pb.rl16();samplerate=await pb.rl32();
  }else{
   descriptorlength=0;headerlength=32;
   compressiontype=await pb.rl16();formatflags=await pb.rl16();channels=await pb.rl16();samplerate=await pb.rl32();
   wavheaderlength=await pb.rl32();wavtaillength=await pb.rl32();totalframes=await pb.rl32();finalframeblocks=await pb.rl32();
   if(formatflags&MAC_FORMAT_FLAG_HAS_PEAK_LEVEL){pb.skip(4);headerlength+=4;}// Skip the peak level
   if(formatflags&MAC_FORMAT_FLAG_HAS_SEEK_ELEMENTS){
    seektablelength=await pb.rl32();headerlength+=4;
    seektablelength=Math.imul(seektablelength,4)>>>0;
   }else seektablelength=Math.imul(totalframes,4)>>>0;
   if(formatflags&MAC_FORMAT_FLAG_8_BIT)bps=8;
   else if(formatflags&MAC_FORMAT_FLAG_24_BIT)bps=24;
   else bps=16;
   if(fileversion>=3950)blocksperframe=73728*4;
   else if(fileversion>=3900||(fileversion>=3800&&compressiontype>=4000))blocksperframe=73728;
   else blocksperframe=9216;
   // Skip any stored wav header
   if(!(formatflags&MAC_FORMAT_FLAG_CREATE_WAV_HEADER))pb.skip(wavheaderlength);
  }
  if(!totalframes||pb.eof)throw new ApeContainerError('einval','No frames in the file!');
  if(totalframes>Math.floor(UINT_MAX/APE_FRAME_STRUCT_BYTES))throw new ApeContainerError('invalid-data',`Too many frames: ${totalframes}`);
  if(Math.floor(seektablelength/4)<totalframes)throw new ApeContainerError('invalid-data',`Number of seek entries is less than number of frames: ${Math.floor(seektablelength/4)} vs. ${totalframes}`);
  if(totalframes>options.maxFrames)throw new ApeContainerError('resource-limit','APE frame table exceeds the index budget');
  const pos:bigint[]=new Array(totalframes),size:bigint[]=new Array(totalframes),nblocksOf:number[]=new Array(totalframes),skip:number[]=new Array(totalframes);
  // uint32_t firstframe: the sum wraps as the C field does.
  let firstframe=(junklength+descriptorlength+headerlength+seektablelength+wavheaderlength)>>>0;
  if(fileversion<3810)firstframe=(firstframe+totalframes)>>>0;
  let totalsamples=finalframeblocks;
  if(totalframes>1)totalsamples=(totalsamples+Math.imul(blocksperframe,totalframes-1))>>>0;
  void totalsamples;
  pos[0]=BigInt(firstframe);nblocksOf[0]=blocksperframe;skip[0]=0;
  await pb.rl32();// seektable[0]
  for(let i=1;i<totalframes;i++){
   signal?.throwIfAborted();
   const entry=await pb.rl32();
   pos[i]=BigInt(entry)+BigInt(junklength);
   nblocksOf[i]=blocksperframe;
   size[i-1]=pos[i]!-pos[i-1]!;
   skip[i]=Number(BigInt.asUintN(2,pos[i]!-pos[0]!));
   if(pb.eof)throw new ApeContainerError('invalid-data','seektable truncated');
  }
  pb.skip(Math.floor(seektablelength/4)-totalframes);
  nblocksOf[totalframes-1]=finalframeblocks;
  // calculate final packet size from total file size, if available
  const fileSize=input.size;let finalSize=0n;
  if(fileSize>0n){
   finalSize=fileSize-pos[totalframes-1]!-BigInt(wavtaillength);
   finalSize-=finalSize&3n;
  }
  if(fileSize<=0n||finalSize<=0n)finalSize=BigInt(finalframeblocks)*8n;
  size[totalframes-1]=finalSize;
  for(let i=0;i<totalframes;i++){
   if(skip[i]){pos[i]=pos[i]!-BigInt(skip[i]!);size[i]=size[i]!+BigInt(skip[i]!);}
   if(size[i]!>BigInt(INT_MAX-3))throw new ApeContainerError('invalid-data','Invalid data found when processing input (APE frame size above INT_MAX)');
   size[i]=(size[i]!+3n)&~3n;
  }
  if(fileversion<3810){
   for(let i=0;i<totalframes;i++){
    const bits=await pb.r8();
    if(i&&bits)size[i-1]=size[i-1]!+4n;
    skip[i]=(skip[i]!<<3)+bits;
    if(pb.eof)throw new ApeContainerError('invalid-data','bittable truncated');
   }
  }
  const durationSamples=BigInt(totalframes-1)*BigInt(blocksperframe)+BigInt(finalframeblocks);
  const extradata=new Uint8Array(6),view=new DataView(extradata.buffer);
  view.setUint16(0,fileversion&0xffff,true);view.setUint16(2,compressiontype,true);view.setUint16(4,formatflags,true);
  const frames:ApeFrame[]=[];
  for(let i=0;i<totalframes;i++)frames.push(Object.freeze({pos:pos[i]!,size:Number(size[i]!),nblocks:nblocksOf[i]!,skip:skip[i]!,pts:BigInt(i)*BigInt(blocksperframe)}));
  const stream:ApeStreamInfo=Object.freeze({fileVersion:fileversion,compressionType:compressiontype,formatFlags:formatflags,blocksPerFrame:blocksperframe,finalFrameBlocks:finalframeblocks,totalFrames:totalframes,bitsPerCodedSample:bps,channels,sampleRate:samplerate,durationSamples,extradata,junkLength:junklength});
  // try to read APE tags
  const metadata=new OggDict();
  await parseApeTag(pb,metadata,messages);
  pb.seek(0n);
  function seekFrame(timestamp:bigint):number{
   // av_index_search_timestamp(st, timestamp, AVSEEK_FLAG_BACKWARD) over the keyframe entries pts = i * blocksperframe.
   let a=-1,b=frames.length;
   if(b&&frames[b-1]!.pts<timestamp)a=b-1;
   while(b-a>1){const m=(a+b)>>1,ts=frames[m]!.pts;if(ts>=timestamp)b=m;if(ts<=timestamp)a=m;}
   return a;
  }
  async function* packets(startFrame=0):AsyncGenerator<ApePacket,ApeReadEnd>{
   let current=startFrame,eof=false;
   for(;;){
    signal?.throwIfAborted();
    if(eof)return {kind:'eof'};
    if(current>=totalframes)return {kind:'eof'};
    const frame=frames[current]!;
    if(frame.pos<0n)return {kind:'error',message:'Invalid argument'};
    pb.seek(frame.pos);
    // Calculate how many blocks there are in this frame
    const nblocks=current===totalframes-1?finalframeblocks:blocksperframe;
    if(frame.size<=0||frame.size>INT_MAX-8){
     current++;
     return {kind:'error',message:`invalid packet size: ${String(frame.size).padStart(8,' ')}`};
    }
    if(frame.size+8>options.maxPacketBytes)throw new ApeContainerError('resource-limit','APE packet exceeds the buffer budget');
    const body=await pb.read(frame.size);
    eof=pb.eof;
    // avio_read returns AVERROR_EOF when nothing is read: ape_read_packet returns it (a clean end).
    if(!body.length)return {kind:'eof'};
    const data=new Uint8Array(8+body.length),out=new DataView(data.buffer);
    out.setUint32(0,nblocks>>>0,true);out.setUint32(4,frame.skip>>>0,true);data.set(body,8);
    current++;
    yield {data,pts:frame.pts,duration:nblocks,frame:current-1};
   }
  }
  return {stream,frames,metadata,messages,seekFrame,packets};
 }
}
