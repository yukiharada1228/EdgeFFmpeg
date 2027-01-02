// SPDX-License-Identifier: LGPL-2.1-or-later
// The MPEG program stream muxers of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavformat/mpegenc.c:
// mpeg (MPEG-1 system stream), vcd, vob, svcd and dvd. put_pack_header, put_system_header (the DVD-Video fixed
// stream_bound entries and the VCD per-stream variant), get_system_header_size, mpeg_mux_init (stream ids, P-STD buffer
// sizes from the CPB properties or the 230 KiB default, the mux_rate estimate with its 5% + 10000 margin, the VCD padding
// bit rate, pack and system header frequencies), put_timestamp, get_vcd_padding_size, put_padding_packet, get_nb_frames,
// flush_packet (PES headers with MPEG-2 extension and P-STD buffer fields, stuffing versus padding, AC-3 and LPCM
// private_stream_1 sub-headers, the DVD navigation packs and VOBU alignment, the VCD and SVCD first packs), the VCD zero
// padding sectors, remove_decoded_packets, output_packet (the buffer-model scheduler with its SCR bumping), and
// mpeg_mux_write_packet/mpeg_mux_end with the preload handling. It does no I/O: packs accumulate until take().
// Copyright (c) 2000, 2001, 2002 Fabrice Bellard. See ../NOTICE-MPEGPS.
import {rescaleRounding,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';

/** The program stream muxer names (ff_mpeg1system_muxer, ff_mpeg1vcd_muxer, ff_mpeg2vob_muxer, ff_mpeg2svcd_muxer, ff_mpeg2dvd_muxer). */
export type MpegPsFormat='mpeg'|'vcd'|'vob'|'svcd'|'dvd';
export const MPEG_PS_FORMATS:readonly MpegPsFormat[]=Object.freeze(['mpeg','vcd','vob','svcd','dvd']);
/** The scoped codec ids a stream may carry; pcm_s16le stands for the audio codecs mpeg_mux_init refuses. */
export type MpegPsCodec='mpeg1video'|'mpeg2video'|'h264'|'mp1'|'mp2'|'mp3'|'ac3'|'pcm_dvd'|'pcm_s16le';
/** AV_NOPTS_VALUE. */
export const MPEG_PS_NOPTS=-(1n<<63n);
const PACK_START_CODE=0x000001ba,SYSTEM_HEADER_START_CODE=0x000001bb,PRIVATE_STREAM_1=0x1bd,PADDING_STREAM=0x1be,PRIVATE_STREAM_2=0x1bf;
const AUDIO_ID=0xc0,VIDEO_ID=0xe0,H264_ID=0xe2,AC3_ID=0x80,LPCM_ID=0xa0;
const AV_TIME_BASE=1000000n;
const INT64_MAX=(1n<<63n)-1n,INT_MIN=-2147483648;
const i32=(value:number)=>value|0;
const i64=(value:bigint)=>BigInt.asIntN(64,value);

/** A muxer failure with the av_log text and the ffmpeg exit status of its AVERROR (EINVAL 234, AVERROR_PATCHWELCOME 176). */
export class MpegPsMuxError extends Error {constructor(message:string,readonly exitCode:number){super(message);this.name='MpegPsMuxError';}}

/** One output stream as mpeg_mux_init sees its AVStream and AVCodecParameters. */
export interface MpegPsMuxStream {
 readonly kind:'video'|'audio';
 readonly codec:MpegPsCodec;
 /** codecpar->bit_rate. */
 readonly bitRate:number;
 /** The AV_PKT_DATA_CPB_PROPERTIES coded side data (max_bitrate and buffer_size), or null without it. */
 readonly cpb:{readonly maxBitrate:number;readonly bufferSize:number}|null;
 /** pcm_dvd: codecpar->sample_rate, ch_layout.nb_channels and bits_per_coded_sample (the LPCM sub-header and alignment). */
 readonly sampleRate?:number;readonly channels?:number;readonly bitsPerCodedSample?:number;
}
export interface MpegPsMuxOptions {
 /** AVFormatContext packet_size (0 for the 2048-byte default). */
 readonly packetSize?:number;
 /** AVFormatContext max_delay in AV_TIME_BASE units, or -1 when not set by the caller (0.7 s then). */
 readonly maxDelay:number;
 /** The muxrate AVOption in bits/s (0: estimated from the stream bit rates). */
 readonly muxRate?:number;
 /** The preload AVOption in microseconds (500000 by default). */
 readonly preload?:number;
 /** AVFormatContext avoid_negative_ts as the muxer reads it (mux.c resolves auto to make_non_negative, 1, for these muxers). */
 readonly avoidNegativeTs?:number;
 /** The largest number of bytes that may accumulate before take(). */
 readonly maxPendingBytes:number;
 /** The largest number of bytes one stream's FIFO may hold. */
 readonly maxFifoBytes?:number;
}
interface PacketDesc {pts:bigint;dts:bigint;size:number;unwrittenSize:number;next:PacketDesc|null}
/** The AVFifo of one stream: queued payload bytes, read from the front. */
class ByteFifo {
 private chunks:Uint8Array[]=[];private head=0;private offset=0;size=0;
 write(data:Uint8Array):void{if(data.length){this.chunks.push(data);this.size+=data.length;}}
 /** Removes and returns the first `count` bytes. */
 read(count:number):Uint8Array[]{
  const out:Uint8Array[]=[];
  while(count>0){
   const chunk=this.chunks[this.head]!,available=chunk.length-this.offset,take=available<count?available:count;
   out.push(chunk.subarray(this.offset,this.offset+take));
   this.offset+=take;count-=take;this.size-=take;
   if(this.offset===chunk.length){this.chunks[this.head]=undefined as unknown as Uint8Array;this.head++;this.offset=0;if(this.head>64&&this.head*2>this.chunks.length){this.chunks=this.chunks.slice(this.head);this.head=0;}}
  }
  return out;
 }
}
interface StreamInfo {
 readonly kind:'video'|'audio';readonly codec:MpegPsCodec;readonly fifo:ByteFifo;
 id:number;maxBufferSize:number;bufferIndex:number;
 predecodePacket:PacketDesc|null;lastPacket:PacketDesc|null;premuxPacket:PacketDesc|null;
 packetNumber:number;readonly lpcmHeader:Uint8Array;lpcmAlign:number;bytesToIframe:number;alignIframe:number;vobuStartPts:bigint;
}
/** PutBitContext over a fixed buffer (put_bits / put_bits32 / flush_put_bits, big-endian). */
class BitWriter {
 readonly bytes:number[]=[];private acc=0;private bits=0;
 put(count:number,value:number):void{
  for(let i=count-1;i>=0;i--){this.acc=(this.acc<<1)|((value>>>i)&1);if(++this.bits===8){this.bytes.push(this.acc);this.acc=0;this.bits=0;}}
 }
 put32(value:number):void{this.put(16,(value>>>16)&0xffff);this.put(16,value&0xffff);}
 flush():number[]{if(this.bits){this.bytes.push((this.acc<<(8-this.bits))&0xff);this.acc=0;this.bits=0;}return this.bytes;}
}
const low=(value:bigint,shift:bigint,mask:bigint)=>Number((value>>shift)&mask);

/**
 * mpegenc.c for one output: construct (mpeg_mux_init), writePacket (mpeg_mux_write_packet) with the packets in mux.c's
 * interleaved order and timestamps in 1/90000 (MPEG_PS_NOPTS for none), end (mpeg_mux_end). Warnings collects the
 * AV_LOG_WARNING and AV_LOG_ERROR lines the muxer logs without failing.
 */
export class MpegPsMuxer {
 readonly warnings:string[]=[];
 readonly packetSize:number;
 /** The mux_rate field in units of 50 bytes/s. */
 readonly muxRate:number;
 private readonly streams:StreamInfo[];
 private readonly isMpeg2:boolean;private readonly isVcd:boolean;private readonly isSvcd:boolean;private readonly isDvd:boolean;
 private packetNumber=0;private readonly packHeaderFreq:number;private readonly systemHeaderFreq:number;
 private readonly audioBound:number;private readonly videoBound:number;
 private lastScr=MPEG_PS_NOPTS;
 private readonly vcdPaddingBitrateNum:bigint;private vcdPaddingBytesWritten=0n;
 private preload:number;private readonly maxDelay:number;private readonly avoidNegativeTs:number;
 private out:Uint8Array[]=[];pendingBytes=0;
 private readonly maxPendingBytes:number;private readonly maxFifoBytes:number;
 constructor(readonly format:MpegPsFormat,streams:readonly MpegPsMuxStream[],options:MpegPsMuxOptions){
  this.isVcd=format==='vcd';this.isSvcd=format==='svcd';
  this.isMpeg2=format==='vob'||format==='dvd'||format==='svcd';
  this.isDvd=format==='dvd';
  this.maxPendingBytes=options.maxPendingBytes;this.maxFifoBytes=options.maxFifoBytes??Number.MAX_SAFE_INTEGER;
  const requested=options.packetSize??0;
  if(requested){
   if(requested<20||requested>(1<<23)+10)throw new MpegPsMuxError(`Invalid packet size ${requested}`,234);
   this.packetSize=requested;
  }else this.packetSize=2048;
  this.maxDelay=options.maxDelay<0?Number(AV_TIME_BASE)*7/10:options.maxDelay;
  this.preload=options.preload??500000;this.avoidNegativeTs=options.avoidNegativeTs??1;
  let audioBound=0,videoBound=0;
  let mpaId=AUDIO_ID,ac3Id=AC3_ID,mpvId=VIDEO_ID,h264Id=H264_ID,lpcmId=LPCM_ID;
  this.streams=[];
  for(const [i,st] of streams.entries()){
   const stream:StreamInfo={kind:st.kind,codec:st.codec,fifo:new ByteFifo(),id:0,maxBufferSize:0,bufferIndex:0,predecodePacket:null,lastPacket:null,premuxPacket:null,packetNumber:0,lpcmHeader:new Uint8Array(3),lpcmAlign:0,bytesToIframe:0,alignIframe:0,vobuStartPts:0n};
   if(st.kind==='audio'){
    if(!this.isMpeg2&&(st.codec==='ac3'||st.codec==='pcm_dvd'))this.warnings.push(`${st.codec} in MPEG-1 system streams is not widely supported, consider using the vob or the dvd muxer to force a MPEG-2 program stream.`);
    if(st.codec==='ac3')stream.id=ac3Id++;
    else if(st.codec==='pcm_dvd'){
     const freq=st.sampleRate===48000?0:st.sampleRate===96000?1:st.sampleRate===44100?2:st.sampleRate===32000?3:-1;
     if(freq<0)throw new MpegPsMuxError('Unsupported sample rate.',234);
     const channels=st.channels??0,bits=st.bitsPerCodedSample??0;
     stream.lpcmHeader[0]=0x0c;
     stream.lpcmHeader[1]=((freq<<4)|(((bits-16)/4)<<6)|(channels-1))&0xff;
     stream.lpcmHeader[2]=0x80;
     stream.id=lpcmId++;
     stream.lpcmAlign=Math.trunc(channels*bits/8);
    }
    else if(st.codec!=='mp1'&&st.codec!=='mp2'&&st.codec!=='mp3')throw new MpegPsMuxError('Unsupported audio codec. Must be one of mp1, mp2, mp3, 16-bit pcm_dvd, pcm_s16be, ac3 or dts.',234);
    else stream.id=mpaId++;
    stream.maxBufferSize=4*1024;
    audioBound++;
   }else if(st.kind==='video'){
    if(st.codec==='h264')stream.id=h264Id++;else stream.id=mpvId++;
    if(st.cpb&&st.cpb.bufferSize)stream.maxBufferSize=i32(6*1024+Math.trunc(st.cpb.bufferSize/8));
    else{
     this.warnings.push('VBV buffer size not set, using default size of 230KB\nIf you want the mpeg file to be compliant to some specification\nLike DVD, VCD or others, make sure you set the correct buffer size');
     stream.maxBufferSize=230*1024;
    }
    if(stream.maxBufferSize>1024*8191){this.warnings.push(`buffer size ${stream.maxBufferSize}, too large`);stream.maxBufferSize=1024*8191;}
    videoBound++;
   }else throw new MpegPsMuxError(`Invalid media type ${String(st.kind)} for output stream #${i}`,234);
   this.streams.push(stream);
  }
  this.audioBound=audioBound;this.videoBound=videoBound;
  if(this.systemHeaderSize()>128-14)throw new MpegPsMuxError('Too many streams to fit the MPEG program stream system header',234);
  let bitrate=0,audioBitrate=0,videoBitrate=0;
  for(const [i,st] of streams.entries()){
   let codecRate=st.cpb?st.cpb.maxBitrate:st.bitRate;
   if(!codecRate)codecRate=Math.trunc((1<<21)*8*50/streams.length);
   bitrate=i32(bitrate+codecRate);
   if((this.streams[i]!.id&0xe0)===AUDIO_ID)audioBitrate=i32(audioBitrate+codecRate);
   else if(st.kind==='video')videoBitrate=i32(videoBitrate+codecRate);
  }
  let muxRate:number;
  if(options.muxRate)muxRate=Math.trunc((options.muxRate+(8*50)-1)/(8*50));
  else{
   bitrate=i32(bitrate+Math.trunc(bitrate/20));
   bitrate=i32(bitrate+10000);
   muxRate=Math.trunc(i32(bitrate+(8*50)-1)/(8*50));
   if(muxRate>=(1<<22)){this.warnings.push(`mux rate ${muxRate} is too large`);muxRate=(1<<22)-1;}
  }
  this.muxRate=muxRate;
  if(this.isVcd){
   let overheadRate=BigInt(audioBitrate)*2294n*BigInt(2324-2279);
   overheadRate+=BigInt(videoBitrate)*2279n*BigInt(2324-2294);
   this.vcdPaddingBitrateNum=i64((2324n*75n*8n-BigInt(bitrate))*2279n*2294n-overheadRate);
  }else this.vcdPaddingBitrateNum=0n;
  let packHeaderFreq=this.isVcd||this.isMpeg2?1:Math.trunc(Math.trunc(i32(2*bitrate)/this.packetSize)/8);
  if(packHeaderFreq===0)packHeaderFreq=1;
  this.packHeaderFreq=packHeaderFreq;
  this.systemHeaderFreq=this.isMpeg2?i32(packHeaderFreq*40):this.isVcd?0x7fffffff:i32(packHeaderFreq*5);
 }
 /** get_system_header_size. */
 private systemHeaderSize():number{
  if(this.isDvd)return 18;
  let index=12,privateCoded=false;
  for(const stream of this.streams){
   if(stream.id<0xc0){if(privateCoded)continue;privateCoded=true;}
   index+=3;
  }
  return index;
 }
 private packHeader(timestamp:bigint):number[]{
  const pb=new BitWriter();
  pb.put32(PACK_START_CODE);
  if(this.isMpeg2)pb.put(2,0x1);else pb.put(4,0x2);
  pb.put(3,low(timestamp,30n,7n));pb.put(1,1);
  pb.put(15,low(timestamp,15n,0x7fffn));pb.put(1,1);
  pb.put(15,low(timestamp,0n,0x7fffn));pb.put(1,1);
  if(this.isMpeg2)pb.put(9,0);
  pb.put(1,1);pb.put(22,this.muxRate);pb.put(1,1);
  if(this.isMpeg2){pb.put(1,1);pb.put(5,0x1f);pb.put(3,0);}
  return pb.flush();
 }
 private systemHeader(onlyForStreamId:number):number[]{
  const pb=new BitWriter();
  pb.put32(SYSTEM_HEADER_START_CODE);pb.put(16,0);pb.put(1,1);
  pb.put(22,this.muxRate);pb.put(1,1);
  if(this.isVcd&&onlyForStreamId===VIDEO_ID)pb.put(6,0);else pb.put(6,this.audioBound);
  if(this.isVcd){pb.put(1,0);pb.put(1,1);}else{pb.put(1,0);pb.put(1,0);}
  if(this.isVcd||this.isDvd){pb.put(1,1);pb.put(1,1);}else{pb.put(1,0);pb.put(1,0);}
  pb.put(1,1);
  if(this.isVcd&&(onlyForStreamId&0xe0)===AUDIO_ID)pb.put(5,0);else pb.put(5,this.videoBound);
  if(this.isDvd){pb.put(1,0);pb.put(7,0x7f);}else pb.put(8,0xff);
  if(this.isDvd){
   let maxVideo=0,maxMpegAudio=0,maxPs1=0;
   for(const stream of this.streams){
    const id=stream.id;
    if(id===0xbd&&stream.maxBufferSize>maxPs1)maxPs1=stream.maxBufferSize;
    else if(id>=0xc0&&id<=0xc7&&stream.maxBufferSize>maxMpegAudio)maxMpegAudio=stream.maxBufferSize;
    else if(id===0xe0&&stream.maxBufferSize>maxVideo)maxVideo=stream.maxBufferSize;
   }
   pb.put(8,0xb9);pb.put(2,3);pb.put(1,1);pb.put(13,Math.trunc(maxVideo/1024));
   if(maxMpegAudio===0)maxMpegAudio=4096;
   pb.put(8,0xb8);pb.put(2,3);pb.put(1,0);pb.put(13,Math.trunc(maxMpegAudio/128));
   pb.put(8,0xbd);pb.put(2,3);pb.put(1,0);pb.put(13,Math.trunc(maxPs1/128));
   pb.put(8,0xbf);pb.put(2,3);pb.put(1,1);pb.put(13,2);
  }else{
   let privateCoded=false;
   for(const stream of this.streams){
    if(!this.isVcd||stream.id===onlyForStreamId||onlyForStreamId===0){
     let id=stream.id;
     if(id<0xc0){if(privateCoded)continue;privateCoded=true;id=0xbd;}
     pb.put(8,id);pb.put(2,3);
     if(id<0xe0){pb.put(1,0);pb.put(13,Math.trunc(stream.maxBufferSize/128)&0x1fff);}
     else{pb.put(1,1);pb.put(13,Math.trunc(stream.maxBufferSize/1024)&0x1fff);}
    }
   }
  }
  const bytes=pb.flush(),size=bytes.length;
  bytes[4]=((size-6)>>8)&0xff;bytes[5]=(size-6)&0xff;
  return bytes;
 }
 private emit(bytes:Uint8Array):void{
  if(!bytes.length)return;
  this.pendingBytes+=bytes.length;
  if(this.pendingBytes>this.maxPendingBytes)throw new RangeError('MPEG program stream output exceeds the pending byte budget');
  this.out.push(bytes);
 }
 private emitBytes(bytes:readonly number[]):void{this.emit(Uint8Array.from(bytes));}
 private fill(value:number,count:number):void{if(count>0)this.emit(new Uint8Array(count).fill(value));}
 private wb32(value:number):void{this.emitBytes([(value>>>24)&0xff,(value>>>16)&0xff,(value>>>8)&0xff,value&0xff]);}
 private wb16(value:number):void{this.emitBytes([(value>>>8)&0xff,value&0xff]);}
 private w8(value:number):void{this.emitBytes([value&0xff]);}
 private timestamp(id:number,timestamp:bigint):void{
  const a=(id<<4)|(low(timestamp,30n,7n)<<1)|1,b=((low(timestamp,15n,0x7fffn)<<1)|1)&0xffff,c=((low(timestamp,0n,0x7fffn)<<1)|1)&0xffff;
  this.emitBytes([a&0xff,b>>8,b&0xff,c>>8,c&0xff]);
 }
 /** The bytes written since the last call. */
 take():Uint8Array{
  const total=this.pendingBytes,out=new Uint8Array(total);let at=0;
  for(const chunk of this.out){out.set(chunk,at);at+=chunk.length;}
  this.out=[];this.pendingBytes=0;return out;
 }
 private vcdPaddingSize(pts:bigint):number{
  let padBytes=0;
  if(this.vcdPaddingBitrateNum>0n&&pts!==MPEG_PS_NOPTS){
   const full=rescaleRounding(this.vcdPaddingBitrateNum,pts,90000n*8n*(2279n*2294n),AV_ROUND_NEAR_INF);
   padBytes=Number(BigInt.asIntN(32,full-this.vcdPaddingBytesWritten));
   if(padBytes<0)padBytes=0;
  }
  return padBytes;
 }
 private paddingPacket(packetBytes:number):void{
  this.wb32(PADDING_STREAM);this.wb16(packetBytes-6);
  if(!this.isMpeg2){this.w8(0x0f);packetBytes-=7;}else packetBytes-=6;
  this.fill(0xff,packetBytes);
 }
 private nbFrames(stream:StreamInfo,len:number):number{
  let frames=0,desc=stream.premuxPacket;
  while(len>0){
   if(!desc)throw new RangeError('MPEG program stream frame accounting ran past the queued packets');
   if(desc.size===desc.unwrittenSize)frames++;
   len-=desc.unwrittenSize;desc=desc.next;
  }
  return frames;
 }
 /** flush_packet. */
 private flushPacket(index:number,pts:bigint,dts:bigint,scr:bigint,trailerSize:number):number{
  const stream=this.streams[index]!,id=stream.id;
  let buffer:number[]=[],zeroTrailBytes=0,padPacketBytes=0,generalPack=false,size:number;
  if(this.packetNumber%this.packHeaderFreq===0||this.lastScr!==scr){
   let header=this.packHeader(scr);buffer.push(...header);size=header.length;this.lastScr=scr;
   if(this.isVcd){
    if(stream.packetNumber===0)buffer.push(...this.systemHeader(id));
   }else if(this.isDvd){
    if(stream.alignIframe||this.packetNumber===0){
     let pesBytesToFill=this.packetSize-size-10;
     if(pts!==MPEG_PS_NOPTS){if(dts!==pts)pesBytesToFill-=5+5;else pesBytesToFill-=5;}
     if(stream.bytesToIframe===0||this.packetNumber===0){
      buffer.push(...this.systemHeader(0));
      this.emitBytes(buffer);
      this.wb32(PRIVATE_STREAM_2);this.wb16(0x03d4);this.w8(0x00);this.fill(0x00,979);
      this.wb32(PRIVATE_STREAM_2);this.wb16(0x03fa);this.w8(0x01);this.fill(0x00,1017);
      buffer=[];
      this.packetNumber++;
      stream.alignIframe=0;
      scr+=BigInt(this.packetSize)*90000n/(BigInt(this.muxRate)*50n);
      header=this.packHeader(scr);this.lastScr=scr;buffer.push(...header);
     }else if(stream.bytesToIframe<pesBytesToFill)padPacketBytes=pesBytesToFill-stream.bytesToIframe;
    }
   }else if(this.packetNumber%this.systemHeaderFreq===0)buffer.push(...this.systemHeader(0));
  }
  size=buffer.length;
  this.emitBytes(buffer);
  let packetSize=this.packetSize-size;
  if(this.isVcd&&(id&0xe0)===AUDIO_ID)zeroTrailBytes+=20;
  if(this.isVcd&&stream.packetNumber===0||this.isSvcd&&this.packetNumber===0){
   if(this.isSvcd)generalPack=true;
   padPacketBytes=packetSize-zeroTrailBytes;
  }
  packetSize-=padPacketBytes+zeroTrailBytes;
  let payloadSize:number,stuffingSize:number;
  if(packetSize>0){
   packetSize-=6;
   let headerLen:number;
   if(this.isMpeg2){headerLen=3;if(stream.packetNumber===0)headerLen+=3;headerLen+=1;}else headerLen=0;
   if(pts!==MPEG_PS_NOPTS){if(dts!==pts)headerLen+=5+5;else headerLen+=5;}
   else if(!this.isMpeg2)headerLen++;
   payloadSize=packetSize-headerLen;
   let startcode:number;
   if(id<0xc0){
    startcode=PRIVATE_STREAM_1;payloadSize-=1;
    if(id>=0x40){payloadSize-=3;if(id>=0xa0)payloadSize-=3;}
   }else startcode=0x100+id;
   stuffingSize=payloadSize-stream.fifo.size;
   if(payloadSize<=trailerSize&&pts!==MPEG_PS_NOPTS){
    let timestampLen=0;
    if(dts!==pts)timestampLen+=5;
    if(pts!==MPEG_PS_NOPTS)timestampLen+=this.isMpeg2?5:4;
    pts=dts=MPEG_PS_NOPTS;
    headerLen-=timestampLen;
    if(this.isDvd&&stream.alignIframe){padPacketBytes+=timestampLen;packetSize-=timestampLen;}
    else payloadSize+=timestampLen;
    stuffingSize+=timestampLen;
    if(payloadSize>trailerSize)stuffingSize+=payloadSize-trailerSize;
   }
   if(padPacketBytes>0&&padPacketBytes<=7){
    packetSize+=padPacketBytes;payloadSize+=padPacketBytes;
    if(stuffingSize<0)stuffingSize=padPacketBytes;else stuffingSize+=padPacketBytes;
    padPacketBytes=0;
   }
   if(stuffingSize<0)stuffingSize=0;
   if(startcode===PRIVATE_STREAM_1&&id>=0xa0){
    if(payloadSize<stream.fifo.size)stuffingSize+=payloadSize%stream.lpcmAlign;
   }
   if(stuffingSize>16){
    padPacketBytes+=stuffingSize;packetSize-=stuffingSize;payloadSize-=stuffingSize;stuffingSize=0;
   }
   const nbFrames=this.nbFrames(stream,payloadSize-stuffingSize);
   this.wb32(startcode);
   this.wb16(packetSize);
   if(!this.isMpeg2)this.fill(0xff,stuffingSize);
   if(this.isMpeg2){
    this.w8(0x80);
    let pesFlags=0;
    if(pts!==MPEG_PS_NOPTS){pesFlags|=0x80;if(dts!==pts)pesFlags|=0x40;}
    if(stream.packetNumber===0)pesFlags|=0x01;
    this.w8(pesFlags);
    this.w8(headerLen-3+stuffingSize);
    if(pesFlags&0x80)this.timestamp(pesFlags&0x40?0x03:0x02,pts);
    if(pesFlags&0x40)this.timestamp(0x01,dts);
    if(pesFlags&0x01){
     this.w8(0x10);
     if((id&0xe0)===AUDIO_ID)this.wb16(0x4000|Math.trunc(stream.maxBufferSize/128));
     else this.wb16(0x6000|Math.trunc(stream.maxBufferSize/1024));
    }
   }else if(pts!==MPEG_PS_NOPTS){
    if(dts!==pts){this.timestamp(0x03,pts);this.timestamp(0x01,dts);}
    else this.timestamp(0x02,pts);
   }else this.w8(0x0f);
   if(this.isMpeg2){this.w8(0xff);this.fill(0xff,stuffingSize);}
   if(startcode===PRIVATE_STREAM_1){
    this.w8(id);
    if(id>=0xa0){this.w8(7);this.wb16(4);this.w8(stream.lpcmHeader[0]!);this.w8(stream.lpcmHeader[1]!);this.w8(stream.lpcmHeader[2]!);}
    else if(id>=0x40){this.w8(nbFrames);this.wb16(trailerSize+1);}
   }
   const fifoData=payloadSize-stuffingSize;
   if(fifoData>stream.fifo.size||fifoData<0)throw new RangeError('MPEG program stream FIFO underrun');
   for(const chunk of stream.fifo.read(fifoData))this.emit(chunk);
   stream.bytesToIframe-=fifoData;
  }else{payloadSize=0;stuffingSize=0;}
  if(padPacketBytes>0)this.paddingPacket(padPacketBytes);
  this.fill(0x00,zeroTrailBytes);
  this.packetNumber++;
  if(!generalPack)stream.packetNumber++;
  return payloadSize-stuffingSize;
 }
 private vcdPaddingSector():void{
  this.fill(0,this.packetSize);
  this.vcdPaddingBytesWritten+=BigInt(this.packetSize);
  this.packetNumber++;
 }
 private removeDecodedPackets(scr:bigint):void{
  for(const [i,stream] of this.streams.entries()){
   let desc:PacketDesc|null;
   while((desc=stream.predecodePacket)&&scr>desc.dts){
    if(stream.bufferIndex<desc.size||stream.predecodePacket===stream.premuxPacket){
     this.warnings.push(`buffer underflow st=${i} bufi=${stream.bufferIndex} size=${desc.size}`);
     break;
    }
    stream.bufferIndex-=desc.size;
    stream.predecodePacket=desc.next;
    if(!stream.predecodePacket)stream.lastPacket=null;
   }
  }
 }
 /** output_packet: 1 when a pack was written, 0 when the scheduler waits. */
 private outputPacket(flush:boolean):number{
  let bestI=-1,bestScore=INT_MIN,ignoreConstraints=false,ignoreDelay=false,availSpace=0,scr=this.lastScr;
  const maxDelay=rescaleRounding(BigInt(this.maxDelay),90000n,AV_TIME_BASE,AV_ROUND_NEAR_INF);
  for(;;){
   let waiting=false;
   for(const [i,stream] of this.streams.entries()){
    const availData=stream.fifo.size,space=stream.maxBufferSize-stream.bufferIndex;
    let relSpace=Math.trunc(1024*space/stream.maxBufferSize);
    const next=stream.premuxPacket;
    if(this.packetSize>availData&&!flush){waiting=true;break;}
    if(availData===0)continue;
    if(space<this.packetSize&&!ignoreConstraints)continue;
    if(next&&i64(next.dts-scr)>maxDelay&&!ignoreDelay)continue;
    if(stream.predecodePacket&&stream.predecodePacket.size>stream.bufferIndex)relSpace+=1<<28;
    if(relSpace>bestScore){bestScore=relSpace;bestI=i;availSpace=space;}
   }
   if(waiting)return 0;
   if(bestI>=0)break;
   let bestDts=INT64_MAX,hasPremux=false;
   for(const stream of this.streams){
    const desc=stream.predecodePacket;
    if(desc&&desc.dts<bestDts)bestDts=desc.dts;
    hasPremux||=stream.premuxPacket!==null;
   }
   if(bestDts<INT64_MAX){
    if(scr>=bestDts+1n&&!ignoreConstraints){this.warnings.push('packet too large, ignoring buffer limits to mux it');ignoreConstraints=true;}
    scr=bestDts+1n>scr?bestDts+1n:scr;
    this.removeDecodedPackets(scr);
   }else if(hasPremux&&flush){
    this.warnings.push('delay too large, ignoring ...');
    ignoreDelay=true;ignoreConstraints=true;
   }else return 0;
  }
  const stream=this.streams[bestI]!;
  if(!(availSpace>=this.packetSize||ignoreConstraints))throw new RangeError('MPEG program stream scheduler invariant failed');
  const timestampPacket=stream.premuxPacket!;let trailerSize:number;
  let stamped:PacketDesc|null=timestampPacket;
  if(timestampPacket.unwrittenSize===timestampPacket.size)trailerSize=0;
  else{trailerSize=timestampPacket.unwrittenSize;stamped=timestampPacket.next;}
  let esSize:number;
  if(stamped)esSize=this.flushPacket(bestI,stamped.pts,stamped.dts,scr,trailerSize);
  else{
   if(stream.fifo.size!==trailerSize)throw new RangeError('MPEG program stream trailer accounting failed');
   esSize=this.flushPacket(bestI,MPEG_PS_NOPTS,MPEG_PS_NOPTS,scr,trailerSize);
  }
  if(this.isVcd){
   while(this.vcdPaddingSize(stream.premuxPacket!.pts)>=this.packetSize){
    this.vcdPaddingSector();
    this.lastScr+=BigInt(this.packetSize)*90000n/(BigInt(this.muxRate)*50n);
   }
  }
  stream.bufferIndex+=esSize;
  this.lastScr+=BigInt(this.packetSize)*90000n/(BigInt(this.muxRate)*50n);
  while(stream.premuxPacket&&stream.premuxPacket.unwrittenSize<=esSize){
   esSize-=stream.premuxPacket.unwrittenSize;
   stream.premuxPacket=stream.premuxPacket.next;
  }
  if(esSize){
   if(!stream.premuxPacket)throw new RangeError('MPEG program stream packet accounting failed');
   stream.premuxPacket.unwrittenSize-=esSize;
  }
  this.removeDecodedPackets(this.lastScr);
  return 1;
 }
 /** mpeg_mux_write_packet: `key` is AV_PKT_FLAG_KEY. */
 writePacket(index:number,data:Uint8Array,pts:bigint,dts:bigint,key:boolean):void{
  const stream=this.streams[index];
  if(!stream)throw new RangeError('Invalid MPEG program stream index');
  const isIframe=stream.kind==='video'&&key;
  let preload=rescaleRounding(BigInt(this.preload),90000n,AV_TIME_BASE,AV_ROUND_NEAR_INF);
  if(this.lastScr===MPEG_PS_NOPTS){
   if(dts===MPEG_PS_NOPTS||dts<preload&&this.avoidNegativeTs||this.isDvd){
    if(dts!==MPEG_PS_NOPTS)this.preload=i32(this.preload+Number(rescaleRounding(-dts,AV_TIME_BASE,90000n,AV_ROUND_NEAR_INF)));
    this.lastScr=0n;
   }else{this.lastScr=dts-preload;this.preload=0;}
   preload=rescaleRounding(BigInt(this.preload),90000n,AV_TIME_BASE,AV_ROUND_NEAR_INF);
  }
  if(dts!==MPEG_PS_NOPTS)dts+=preload;
  if(pts!==MPEG_PS_NOPTS)pts+=preload;
  if(stream.codec==='pcm_dvd'){
   // The first 3 bytes are the encoder's PCM header; flush_packet writes the muxer's own.
   if(data.length<3)throw new MpegPsMuxError(`Invalid packet size ${data.length}`,234);
   data=data.subarray(3);
  }
  const size=data.length;
  if(stream.fifo.size+size>this.maxFifoBytes)throw new RangeError('MPEG program stream FIFO exceeds the buffer budget');
  const desc:PacketDesc={pts,dts,size,unwrittenSize:size,next:null};
  if(!stream.predecodePacket)stream.predecodePacket=desc;else stream.lastPacket!.next=desc;
  stream.lastPacket=desc;
  if(!stream.premuxPacket)stream.premuxPacket=desc;
  if(this.isDvd){
   if(isIframe&&(this.packetNumber===0||pts!==MPEG_PS_NOPTS&&pts-stream.vobuStartPts>=36000n)){
    stream.bytesToIframe=stream.fifo.size;
    stream.alignIframe=1;
    stream.vobuStartPts=pts;
   }
  }
  stream.fifo.write(data.slice());
  while(this.outputPacket(false)>0){/* drain */}
 }
 /** mpeg_mux_end. */
 end():void{
  while(this.outputPacket(true)>0){/* drain */}
  for(const stream of this.streams)if(stream.fifo.size!==0)throw new RangeError('MPEG program stream FIFO not drained');
 }
}
