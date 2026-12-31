// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of libavformat/avidec.c (get_riff, avi_read_header, avi_load_index, avi_read_idx1,
// avi_read_packet's packet sizing and timestamps, calculate_bitrate) and riffdec.c (ff_get_bmp_header,
// ff_get_wav_header for PCM) (pinned FFmpeg 946fcce0). See ../../NOTICE-AVI.
import type {ReadHandle} from '@edge-ffmpeg/core';
import type {Rational} from '@edge-ffmpeg/avutil';
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {AviError,aviKeyFlag,aviRawVideoPixelFormat,fourccText} from './avi-header.js';
export interface AviReadOptions {readonly maxReadBytes:number;readonly signal?:AbortSignal;
  /** Upper bound on movi chunks held in the chunk table (16 bytes each). */
  readonly maxChunks?:number}
/** One movi chunk of a stream: payload offset and size; empty chunks are skipped video frames. */
export interface AviChunkEntry {readonly offset:number;readonly size:number;readonly key:boolean}
interface StreamBase {readonly index:number;readonly scale:number;readonly rate:number;readonly start:number;readonly length:number;readonly sampleSize:number;readonly chunks:readonly AviChunkEntry[];
  /** st->time_base: avpriv_set_pts_info(scale, rate). */
  readonly timeBase:Rational}
export interface AviVideoInfo extends StreamBase {readonly type:'video';readonly codecTag:number;readonly handler:number;readonly width:number;
  /** Signed BITMAPINFOHEADER height: positive BI_RGB is stored bottom-up (avidec appends "BottomUp"). */
  readonly storedHeight:number;readonly height:number;readonly bitsPerCodedSample:number;
  /** The rawvideo pixel format the decoder would pick, or null outside the scoped set. */
  readonly pixelFormat:string|null;readonly sampleAspectRatio:Rational;readonly extradata:number}
export interface AviAudioInfo extends StreamBase {readonly type:'audio';readonly formatTag:number;readonly channels:number;readonly sampleRate:number;readonly byteRate:number;readonly blockAlign:number;readonly bitsPerSample:number;
  /** WAVEFORMATEXTENSIBLE dwChannelMask; null for plain WAVEFORMAT. */
  readonly channelMask:number|null;readonly subFormat:number|null;readonly extraBytes:number}
export interface AviOtherInfo extends StreamBase {readonly type:'other';readonly fccType:string}
export type AviStreamInfo=AviVideoInfo|AviAudioInfo|AviOtherInfo;
export interface AviFile {
  readonly size:bigint;readonly streams:readonly AviStreamInfo[];
  /** Tags beyond ISFT (which the CLI's encoder key replaces): LIST INFO entries, strn, IDIT. Native carries them to the output. */
  readonly metadata:boolean;
  readonly moviList:number;readonly moviEnd:number;readonly hasIndex:boolean;
  /** avih dwFlags & AVIF_MUSTUSEINDEX, OpenDML markers (dmlh, indx) and anything else outside the scoped layout. */
  readonly odml:boolean;
}
const u32=(view:DataView,offset:number)=>view.getUint32(offset,true),u16=(view:DataView,offset:number)=>view.getUint16(offset,true);
async function readExact(input:ReadHandle,offset:number,length:number,options:AviReadOptions):Promise<Uint8Array>{
  const {maxReadBytes,signal}=options,result=new Uint8Array(length);let filled=0;
  if(offset<0||offset+length>Number(input.size))throw new AviError('invalid-data','Truncated AVI file');
  while(filled<length){
    signal?.throwIfAborted();const requested=Math.min(maxReadBytes,length-filled),chunk=await input.readAt(BigInt(offset+filled),requested,signal);signal?.throwIfAborted();
    if(!(chunk instanceof Uint8Array)||chunk.length<1||chunk.length>requested)throw new AviError('invalid-data','Unexpected AVI read length');
    result.set(chunk,filled);filled+=chunk.length;
  }
  return result;
}
const view=(bytes:Uint8Array)=>new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
/** avi_probe/get_riff for the scoped form type: "RIFF" .... "AVI ". */
export function isAviHead(bytes:Uint8Array):boolean{return bytes.length>=12&&String.fromCharCode(...bytes.subarray(0,4))==='RIFF'&&String.fromCharCode(...bytes.subarray(8,12))==='AVI ';}
/** get_stream_idx: two ASCII digits. */
const streamIndexOf=(tag:string)=>{const a=tag.charCodeAt(0)-48,b=tag.charCodeAt(1)-48;return a>=0&&a<=9&&b>=0&&b<=9?a*10+b:100;};
const maxHeaderChunk=1000000;
/**
 * Parses the header lists, the movi chunk sequence and idx1. Header chunks are read with bounded reads;
 * the movi list is walked chunk header by chunk header (8 bytes each), payloads are never read.
 */
export async function openAviFile(input:ReadHandle,options:AviReadOptions):Promise<AviFile>{
  const {signal}=options;signal?.throwIfAborted();
  if(!Number.isSafeInteger(options.maxReadBytes)||options.maxReadBytes<1)throw new AviError('resource-limit','Invalid AVI read budget');
  const fileSize=input.size;
  if(fileSize>BigInt(Number.MAX_SAFE_INTEGER))throw new AviError('unsupported','AVI input is too large');
  const size=Number(fileSize);
  if(size<12)throw new AviError('invalid-data','Truncated AVI header');
  const riff=await readExact(input,0,12,options);
  if(!isAviHead(riff))throw new AviError('unsupported','Only RIFF "AVI " files are supported by the AVI demuxer');
  const riffEnd=8+u32(view(riff),4),fsize=size<riffEnd?(riffEnd===8?Number.MAX_SAFE_INTEGER:riffEnd):riffEnd>size?size:riffEnd;
  if(riffEnd>size)throw new AviError('unsupported','Truncated AVI files (RIFF size beyond the end of the file) are not implemented');
  const streams:{index:number;fccType:string;handler:number;scale:number;rate:number;start:number;length:number;sampleSize:number;strf:Uint8Array|null;sar:Rational}[]=[];
  let position=12,moviList=-1,moviEnd=-1,metadata=false,odml=false,listEnd=0;
  const info=async(start:number,length:number)=>{
    // ff_read_riff_info: every tag but ISFT reaches the output metadata.
    const bytes=await readExact(input,start,length,options),data=view(bytes);
    for(let at=0;at+8<=bytes.length;){const tag=fourccText(u32(data,at)),chunk=u32(data,at+4);if(tag!=='ISFT')metadata=true;at+=8+chunk+(chunk&1);}
  };
  for(;;){
    signal?.throwIfAborted();
    if(position+8>size)throw new AviError('invalid-data','AVI header ends before the movi list');
    const head=view(await readExact(input,position,8,options)),tag=fourccText(u32(head,0)),chunk=u32(head,4);
    if(tag==='LIST'){
      if(position+12>size)throw new AviError('invalid-data','Truncated AVI list');
      listEnd=position+8+chunk;
      const type=fourccText(u32(view(await readExact(input,position+8,4,options)),0));
      if(type==='movi'){moviList=position+8;moviEnd=chunk?moviList+chunk+(chunk&1):fsize;break;}
      if(type==='INFO'){if(chunk<4)throw new AviError('invalid-data','Invalid AVI INFO list');await info(position+12,Math.min(chunk-4,size-position-12));position+=8+chunk+(chunk&1);continue;}
      // Other lists (hdrl, strl, odml, rec) are entered: the header loop is flat.
      if(type==='ncdt')metadata=true;
      position+=12;continue;
    }
    if(['IDIT','strn','isbj','inam','iart','icop','icmt','ignr','ipod','isof'].includes(tag))metadata=true;
    if(tag==='avih'){if(chunk<40)throw new AviError('invalid-data','Truncated avih');const data=view(await readExact(input,position+8,40,options));if(u32(data,12)&0x20)odml=true;}
    else if(tag==='strh'){
      if(chunk<48)throw new AviError('invalid-data','Truncated strh');
      const data=view(await readExact(input,position+8,48,options)),fccType=fourccText(u32(data,0));
      if(fccType!=='pads'){
        const scale=u32(data,20),rate=u32(data,24);
        // Broken scale/rate: native substitutes frame_period or 25/1 with a warning; refused here.
        if(!scale||!rate)throw new AviError('unsupported','AVI streams with a zero scale or rate are not implemented');
        const start=u32(data,28),length=u32(data,32);let sampleSize=u32(data,44);
        if(fccType==='vids')sampleSize=0;
        streams.push({index:streams.length,fccType,handler:u32(data,4),scale,rate,start,length,sampleSize,strf:null,sar:{num:0n,den:1n}});
      }
    }else if(tag==='strf'){
      const stream=streams.at(-1);
      if(stream&&!stream.strf){if(chunk>maxHeaderChunk)throw new AviError('unsupported','Oversized AVI strf chunk');stream.strf=await readExact(input,position+8,Math.min(chunk,listEnd>position+8?listEnd-position-8:chunk),options);}
    }else if(tag==='vprp'){
      const stream=streams.at(-1);
      if(stream&&chunk>36){const data=view(await readExact(input,position+8,36,options)),aspectDen=u16(data,20),aspectNum=u16(data,22),activeNum=u32(data,24),activeDen=u32(data,28);
        if(aspectNum&&aspectDen&&activeNum&&activeDen){const value=reduceBoundedRational(BigInt(aspectNum)*BigInt(activeDen),BigInt(aspectDen)*BigInt(activeNum));stream.sar={num:value.num,den:value.den};}}
    }else if(tag==='dmlh'||tag==='indx'||tag==='strd')odml=true;
    else if(tag!=='JUNK'&&tag!=='idx1'&&chunk>maxHeaderChunk)throw new AviError('unsupported','Oversized AVI header chunk');
    position+=8+chunk+(tag==='indx'?0:chunk&1);
  }
  if(moviEnd>size)throw new AviError('unsupported','Truncated AVI movi lists are not implemented');
  // avi_load_index: idx1 and trailing LIST INFO after movi.
  let idx1:Uint8Array|null=null;
  for(let at=moviEnd;at+8<=size;){
    signal?.throwIfAborted();
    const head=view(await readExact(input,at,8,options)),tag=fourccText(u32(head,0)),chunk=u32(head,4);
    if(tag==='idx1'){if(idx1)break;if(chunk/16>(options.maxChunks??1<<20))throw new AviError('resource-limit','AVI index exceeds the chunk budget');idx1=await readExact(input,at+8,Math.min(chunk,size-at-8)-((Math.min(chunk,size-at-8))%16),options);}
    else if(tag==='LIST'){if(chunk<4)break;const type=fourccText(u32(view(await readExact(input,at+8,4,options)),0));if(type==='INFO')await info(at+12,Math.min(chunk-4,size-at-12));}
    else if(idx1)break;
    at+=8+chunk+(chunk&1);
  }
  // The movi list, chunk by chunk.
  const perStream:AviChunkEntry[][]=streams.map(()=>[]),maxChunks=options.maxChunks??1<<20;let total=0;
  for(let at=moviList+4;at<moviEnd;){
    signal?.throwIfAborted();
    if(at+8>moviEnd)throw new AviError('unsupported','Trailing bytes in the AVI movi list are not implemented');
    const head=view(await readExact(input,at,8,options)),tag=fourccText(u32(head,0)),chunk=u32(head,4);
    if(at+8+chunk>moviEnd)throw new AviError('unsupported','Truncated AVI movi chunks are not implemented');
    if(tag==='LIST'){at+=12;continue;}
    if(tag==='JUNK'){at+=8+chunk+(chunk&1);continue;}
    if(tag.startsWith('ix')||tag==='idx1'||tag==='indx'){odml=true;at+=8+chunk+(chunk&1);continue;}
    const index=streamIndexOf(tag),kind=tag.slice(2);
    if(index>=streams.length||!['dc','db','wb'].includes(kind))throw new AviError('unsupported',`Unsupported AVI movi chunk ${JSON.stringify(tag)}`);
    if(++total>maxChunks)throw new AviError('resource-limit','AVI chunk table exceeds the chunk budget');
    perStream[index]!.push({offset:at+8,size:chunk,key:true});
    at+=8+chunk+(chunk&1);
  }
  // avi_read_idx1: positions relative to movi (or absolute), flags AVIIF_INDEX; packets keep the key flag of their entry.
  if(idx1){
    const data=view(idx1),firstPacket=perStream.flatMap(list=>list.length?[list[0]!.offset-8]:[]).reduce((a,b)=>Math.min(a,b),Number.MAX_SAFE_INTEGER);
    const flagged=new Map<number,boolean>();let dataOffset=0,first=true,anyKey=false;
    for(let at=0;at+16<=idx1.length;at+=16){
      const tag=u32(data,at),flags=u32(data,at+4);let pos=u32(data,at+8);const length=u32(data,at+12),index=((tag&255)-48)*10+((tag>>>8&255)-48);
      if(index<0||index>=streams.length)continue;
      if((tag>>>16&255)===0x70&&(tag>>>24&255)===0x63)continue;
      if(first&&firstPacket!==Number.MAX_SAFE_INTEGER){if(moviList+4!==pos||pos+500>firstPacket)dataOffset=firstPacket-pos;first=false;}
      pos+=dataOffset;anyKey||=(flags&aviKeyFlag)!==0;
      if(length)flagged.set(pos+8,(flags&aviKeyFlag)!==0);
    }
    for(const list of perStream)for(let i=0;i<list.length;i++){const entry=list[i]!;if(!entry.size)continue;const key=flagged.get(entry.offset);if(key===undefined)throw new AviError('unsupported','AVI idx1 does not describe the movi chunks');list[i]={...entry,key:anyKey?key:i===0};}
  }
  const parsed:AviStreamInfo[]=streams.map((stream,index)=>{
    const base={index,scale:stream.scale,rate:stream.rate,start:stream.start,length:stream.length,sampleSize:stream.sampleSize,chunks:Object.freeze(perStream[index]!),timeBase:(()=>{const value=reduceBoundedRational(BigInt(stream.scale),BigInt(stream.rate));return {num:value.num,den:value.den};})()};
    const strf=stream.strf;
    if(stream.fccType==='vids'&&strf){
      if(strf.length<40)throw new AviError('invalid-data','Truncated BITMAPINFOHEADER');
      const data=view(strf),width=data.getInt32(4,true),storedHeight=data.getInt32(8,true),bits=u16(data,14),codecTag=u32(data,16);
      if(storedHeight===-2147483648)throw new AviError('invalid-data','Invalid AVI video height');
      const height=Math.abs(storedHeight);
      return Object.freeze({...base,type:'video' as const,codecTag,handler:stream.handler,width,storedHeight,height,bitsPerCodedSample:bits,pixelFormat:aviRawVideoPixelFormat(codecTag,bits),sampleAspectRatio:stream.sar,extradata:strf.length-40});
    }
    if(stream.fccType==='auds'&&strf){
      if(strf.length<14)throw new AviError('invalid-data','Truncated WAVEFORMAT');
      const data=view(strf),formatTag=u16(data,0),channels=u16(data,2),sampleRate=u32(data,4),byteRate=u32(data,8),blockAlign=u16(data,12),bitsPerSample=strf.length>=16?u16(data,14):8;
      let channelMask:number|null=null,subFormat:number|null=null,extraBytes=strf.length>=18?u16(data,16):0;
      if(formatTag===0xfffe){if(strf.length<40||extraBytes<22)throw new AviError('invalid-data','Truncated WAVEFORMATEXTENSIBLE');channelMask=u32(data,20);subFormat=u32(data,24);extraBytes-=22;}
      // avi_read_header: a strh sample size disagreeing with block_align is replaced by block_align.
      const sampleSize=base.sampleSize&&blockAlign&&base.sampleSize!==blockAlign?blockAlign:base.sampleSize;
      return Object.freeze({...base,sampleSize,type:'audio' as const,formatTag,channels,sampleRate,byteRate,blockAlign,bitsPerSample,channelMask,subFormat,extraBytes});
    }
    return Object.freeze({...base,type:'other' as const,fccType:stream.fccType});
  });
  return Object.freeze({size:fileSize,streams:Object.freeze(parsed),metadata,moviList,moviEnd,hasIndex:idx1!==null,odml});
}
/** avi_read_packet's read size: whole chunks for sample_size <= 1, 1024 samples below 32 bytes, else one sample. */
export function aviAudioPacketLimit(sampleSize:number):number{return sampleSize<=1?Number.MAX_SAFE_INTEGER:sampleSize<32?1024*sampleSize:sampleSize;}
/** Packet sizes native's read loop produces for one audio stream, chunk by chunk. */
export function* aviAudioPacketSizes(stream:AviAudioInfo):Iterable<number>{
  const limit=aviAudioPacketLimit(stream.sampleSize);
  for(const chunk of stream.chunks)for(let left=chunk.size;left>0;){const size=Math.min(limit,left);yield size;left-=size;}
}
/** calculate_bitrate for the stream (the copied bit_rate avienc writes): 0 when the index does not cover the file. */
export function aviStreamBitRate(file:AviFile,stream:AviStreamInfo):bigint{
  if(!file.hasIndex)return 0n;
  let lensum=0n,maxpos=0;
  for(const other of file.streams){const entries=other.chunks.filter(chunk=>chunk.size>0);if(!entries.length)continue;for(const entry of entries)lensum+=BigInt(entry.size);maxpos=Math.max(maxpos,entries.at(-1)!.offset-8);}
  const fsize=file.size;
  // av_rescale(io_fsize, 9, 10) rounds to nearest.
  if(BigInt(maxpos)<(fsize*9n+5n)/10n)return 0n;
  if(lensum*9n/10n>BigInt(maxpos)||lensum<BigInt(maxpos)*9n/10n)return 0n;
  const entries=stream.chunks.filter(chunk=>chunk.size>0);if(entries.length<2)return 0n;
  // Timestamps of the first and last index entries (frame numbers, or bytes for sample-size audio).
  let timestamp=0n,first:bigint|null=null,last=0n,length=0n;
  for(const chunk of stream.chunks){if(chunk.size>0){first??=timestamp;last=timestamp;length+=BigInt(chunk.size);}timestamp+=stream.sampleSize?BigInt(chunk.size):1n;}
  const duration=last-first!;if(duration<=0n)return 0n;
  const den=duration*stream.timeBase.num,num=8n*length*stream.timeBase.den+den/2n,bitrate=num/den;
  return bitrate>0n&&bitrate<=(1n<<63n)-1n?bitrate:0n;
}
