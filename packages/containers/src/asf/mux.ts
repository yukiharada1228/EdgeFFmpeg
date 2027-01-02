// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of the `asf` muxer of the pinned FFmpeg 9.0.2 libavformat/asfenc.c (asf_write_header, asf_write_header1,
// put_payload_parsing_info, flush_packet, put_payload_header, put_frame, asf_write_packet, asf_write_trailer) for audio
// streams written to a seekable output, plus the WAVEFORMATEX writer of libavformat/riffenc.c (ff_put_wav_header with
// FF_PUT_WAV_HEADER_FORCE_WAVEFORMATEX) for the WMA codecs and avio_put_str16le. Audio packets never carry the key flag in
// this muxer, so no simple index object is written; video streams, chapters (markers), stream languages and the
// asf_stream variant are not ported. See ../../NOTICE-ASF-MUXER.
import {asfGuids} from './guids.js';

export class AsfMuxError extends Error {
 /** exitCode: Native's process status for the same failure, when it has one. */
 constructor(message:string,readonly exitCode?:number){super(message);}
}
/** One audio stream of the muxer (its AVCodecParameters). */
export interface AsfMuxAudioStream {
 /** WAVEFORMATEX format tag (ff_codec_wav_tags). */
 readonly codecTag:number;
 /** The codec id name: the codec list writes "Windows Media Audio V8" for wmav2 and the descriptor name otherwise. */
 readonly codecName:string;
 readonly channels:number;readonly sampleRate:number;readonly bitRate:number;readonly blockAlign:number;
 readonly extradata:Uint8Array;
}
export interface AsfMuxOptions {
 /** The packet_size option (3200 by default, 100..65536). */
 readonly packetSize?:number;
 /** s->metadata after ff_metadata_conv(ff_asf_metadata_conv) and mux.c's encoder tag, in dictionary order. */
 readonly metadata:readonly (readonly [string,string])[];
}
/** A muxer packet in the 1/1000 stream time base, after avoid_negative_ts. */
export interface AsfMuxPacket {readonly streamIndex:number;readonly data:Uint8Array;readonly pts:bigint;readonly dts:bigint;readonly duration:bigint;readonly key:boolean}
/** The values asf_write_trailer rewrites into the header. */
export interface AsfMuxSummary {readonly fileSize:bigint;readonly dataChunkSize:bigint;readonly nbPackets:bigint;readonly duration:bigint}

const PREROLL_TIME=3100n,DATA_HEADER_SIZE=50;
const PACKET_HEADER_MIN_SIZE=11,PAYLOAD_HEADER_SIZE_SINGLE_PAYLOAD=15,PAYLOAD_HEADER_SIZE_MULTIPLE_PAYLOADS=17;
const SINGLE_PAYLOAD_HEADERS=PACKET_HEADER_MIN_SIZE+PAYLOAD_HEADER_SIZE_SINGLE_PAYLOAD;
const MULTI_PAYLOAD_HEADERS=PACKET_HEADER_MIN_SIZE+1+2*PAYLOAD_HEADER_SIZE_MULTIPLE_PAYLOADS;
const ASF_PAYLOADS_PER_PACKET=63,ASF_PPI_PROPERTY_FLAGS=0x5d,ASF_PACKET_ERROR_CORRECTION_FLAGS=0x82,ASF_PAYLOAD_FLAGS=0x80;
const ASF_PPI_FLAG_MULTIPLE_PAYLOADS_PRESENT=0x01,ASF_PPI_FLAG_PADDING_LENGTH_FIELD_IS_BYTE=0x08,ASF_PPI_FLAG_PADDING_LENGTH_FIELD_IS_WORD=0x10;
const ASF_PL_FLAG_KEY_FRAME=0x80;
const ASF_INDEXED_INTERVAL=10000000n,INT_MAX=2147483647n,INT64_MAX=(1n<<63n)-1n,UINT16_MAX=65535n;
/** ff_asf_avtime_to_filetime(0): the creation time without a creation_time tag. */
const CREATION_FILETIME=116444736000000000n;

/** A growable little-endian byte writer (the AVIOContext calls the header writer uses). */
class ByteWriter {
 private bytes=new Uint8Array(1024);length=0;
 private ensure(n:number){if(this.length+n>this.bytes.length){const next=new Uint8Array(Math.max(this.bytes.length*2,this.length+n));next.set(this.bytes.subarray(0,this.length));this.bytes=next;}}
 w8(v:number){this.ensure(1);this.bytes[this.length++]=v&255;}
 wl16(v:number){this.w8(v);this.w8(v>>>8);}
 wl32(v:number){this.wl16(v&0xffff);this.wl16((v>>>16)&0xffff);}
 wl64(v:bigint){const u=BigInt.asUintN(64,v);this.wl32(Number(u&0xffffffffn));this.wl32(Number(u>>32n));}
 write(data:Uint8Array){this.ensure(data.length);this.bytes.set(data,this.length);this.length+=data.length;}
 patch32(at:number,v:number){const saved=this.length;this.length=at;this.wl32(v);this.length=saved;}
 patch64(at:number,v:bigint){const saved=this.length;this.length=at;this.wl64(v);this.length=saved;}
 result():Uint8Array{return this.bytes.slice(0,this.length);}
}
/** avio_put_str16le into a buffer: UTF-16LE code units plus the terminating zero; the byte count is returned. */
function str16(text:string):Uint8Array{
 const out=new Uint8Array(2*text.length+2);
 for(let i=0;i<text.length;i++){const unit=text.charCodeAt(i);out[2*i]=unit&255;out[2*i+1]=unit>>>8;}
 return out;
}
function putHeader(pb:ByteWriter,guid:Uint8Array):number{const at=pb.length;pb.write(guid);pb.wl64(24n);return at;}
function endHeader(pb:ByteWriter,at:number){pb.patch64(at+16,BigInt(pb.length-at));}

/** ff_put_wav_header(s, pb, par, FF_PUT_WAV_HEADER_FORCE_WAVEFORMATEX) for a WMA-style stream: its size. */
function putWavHeader(pb:ByteWriter,stream:AsfMuxAudioStream):number{
 const start=pb.length;
 if(!stream.codecTag||stream.codecTag>0xffff)throw new AsfMuxError('Invalid ASF audio codec tag');
 // WAVEFORMATEXTENSIBLE is chosen for layouts other than mono/stereo or rates above 48000; neither is reachable here.
 if(stream.channels<1||stream.channels>2||stream.sampleRate>48000)throw new AsfMuxError('ASF audio streams are implemented for mono and stereo up to 48000 Hz');
 pb.wl16(stream.codecTag);pb.wl16(stream.channels);pb.wl32(stream.sampleRate);
 // No fixed bits per sample for the WMA codecs and no bits_per_coded_sample: 16. bytespersec is bit_rate / 8.
 pb.wl32(Math.trunc(stream.bitRate/8));pb.wl16(stream.blockAlign);pb.wl16(16);
 pb.wl16(stream.extradata.length);pb.write(stream.extradata);
 return pb.length-start;
}

/**
 * asf_write_header1: the header object through the data object header. `summary` is null for the first call from
 * asf_write_header (file size 0, data chunk size 50, no packets, duration 0) and the trailer's values for the rewrite.
 */
export function asfHeader(streams:readonly AsfMuxAudioStream[],options:AsfMuxOptions,summary:AsfMuxSummary|null):Uint8Array{
 const packetSize=options.packetSize??3200,metadata=options.metadata;
 if(!Number.isInteger(packetSize)||packetSize<100||packetSize>65536)throw new AsfMuxError('Invalid ASF packet_size');
 if(streams.length<1||streams.length>127)throw new AsfMuxError('ASF can only handle 127 streams',234);
 const fileSize=summary?.fileSize??0n,dataChunkSize=summary?.dataChunkSize??BigInt(DATA_HEADER_SIZE),nbPackets=summary?.nbPackets??0n,asfDuration=summary?.duration??0n;
 const find=(key:string)=>metadata.find(([name])=>name===key);
 const tags=['title','author','copyright','comment','rating'].map(find);
 const hasTitle=tags.some(tag=>tag!==undefined);
 const duration=asfDuration+PREROLL_TIME*10000n;
 // mux.c's creation_time handling: a creation_time tag is parsed and removed in the first call; not ported.
 if(find('creation_time'))throw new AsfMuxError('ASF creation_time metadata is not implemented');
 const metadataCount=metadata.length;
 let bitRate=0;for(const stream of streams)bitRate+=stream.bitRate;
 const pb=new ByteWriter();
 pb.write(asfGuids.header);pb.wl64(-1n);
 pb.wl32(3+(hasTitle?1:0)+(metadataCount?1:0)+streams.length);pb.w8(1);pb.w8(2);
 const headerOffset=pb.length;
 // file header
 let hpos=putHeader(pb,asfGuids.fileHeader);
 pb.write(new Uint8Array(16));// ff_asf_my_guid
 pb.wl64(fileSize);pb.wl64(CREATION_FILETIME);pb.wl64(nbPackets);pb.wl64(duration);pb.wl64(asfDuration);pb.wl64(PREROLL_TIME);
 pb.wl32(2);// seekable output, not streamed
 pb.wl32(packetSize);pb.wl32(packetSize);pb.wl32(bitRate?bitRate:-1);
 endHeader(pb,hpos);
 // header extension: no language list, no aspect ratio metadata
 hpos=putHeader(pb,asfGuids.head1);
 pb.write(HEAD2_GUID);pb.wl16(6);pb.wl32(0);
 pb.patch32(hpos+42,pb.length-hpos-46);
 endHeader(pb,hpos);
 if(hasTitle){
  hpos=putHeader(pb,asfGuids.commentHeader);
  const strings=tags.map(tag=>tag?str16(tag[1]):new Uint8Array(0));
  for(const text of strings)pb.wl16(text.length);
  for(const text of strings)pb.write(text);
  endHeader(pb,hpos);
 }
 if(metadataCount){
  hpos=putHeader(pb,asfGuids.extendedContentHeader);
  pb.wl16(metadataCount);
  for(const [key,value] of metadata){const k=str16(key),v=str16(value);pb.wl16(k.length);pb.write(k);pb.wl16(0);pb.wl16(v.length);pb.write(v);}
  endHeader(pb,hpos);
 }
 for(const [n,stream] of streams.entries()){
  hpos=putHeader(pb,asfGuids.streamHeader);
  pb.write(asfGuids.audioStream);pb.write(AUDIO_CONCEAL_SPREAD_GUID);
  pb.wl64(0n);
  const esPos=pb.length;
  pb.wl32(18);pb.wl32(8);pb.wl16(n+1);pb.wl32(0);
  const wavsize=putWavHeader(pb,stream);
  if(wavsize!==18)pb.patch32(esPos,wavsize);
  // ERROR Correction
  pb.w8(1);
  const span=stream.blockAlign||0x190;pb.wl16(span);pb.wl16(span);
  pb.wl16(1);pb.w8(0);
  endHeader(pb,hpos);
 }
 // media comments (codec list)
 hpos=putHeader(pb,CODEC_COMMENT_HEADER_GUID);
 pb.write(CODEC_COMMENT1_HEADER_GUID);
 pb.wl32(streams.length);
 for(const stream of streams){
  pb.wl16(2);
  const desc=str16(stream.codecName==='wmav2'?'Windows Media Audio V8':stream.codecName);
  pb.wl16(desc.length/2);pb.write(desc);
  pb.wl16(0);
  pb.wl16(2);pb.wl16(stream.codecTag);
 }
 endHeader(pb,hpos);
 // patch the header size
 const curPos=pb.length;
 pb.patch64(headerOffset-14,BigInt(curPos-headerOffset+24+6));
 // movie chunk, followed by packets of packet_size
 pb.write(asfGuids.dataHeader);pb.wl64(dataChunkSize);pb.write(new Uint8Array(16));pb.wl64(nbPackets);pb.w8(1);pb.w8(1);
 return pb.result();
}
const HEAD2_GUID=Uint8Array.of(0x11,0xd2,0xd3,0xab,0xBA,0xA9,0xCF,0x11,0x8e,0xe6,0x00,0xc0,0x0c,0x20,0x53,0x65);
const AUDIO_CONCEAL_SPREAD_GUID=Uint8Array.of(0x50,0xCD,0xC3,0xBF,0x8F,0x61,0xCF,0x11,0x8B,0xB2,0x00,0xAA,0x00,0xB4,0xE2,0x20);
const CODEC_COMMENT_HEADER_GUID=Uint8Array.of(0x40,0x52,0xD1,0x86,0x1D,0x31,0xD0,0x11,0xA3,0xA4,0x00,0xA0,0xC9,0x03,0x48,0xF6);
const CODEC_COMMENT1_HEADER_GUID=Uint8Array.of(0x41,0x52,0xd1,0x86,0x1D,0x31,0xD0,0x11,0xa3,0xa4,0x00,0xa0,0xc9,0x03,0x48,0xf6);

/**
 * The packet filling of asfenc.c after the header: asf_write_packet's pts checks and duration, put_frame's payload
 * layout and flush_packet. Every completed data packet (packet_size bytes) is handed to `sink`.
 */
export class AsfPacketWriter {
 readonly packetSize:number;
 private nbPackets=0n;private duration=0n;private dataBytes=0n;
 private multiPayloadsPresent=false;private packetSizeLeft=0;private packetTimestampStart=-1n;private packetTimestampEnd=-1n;private packetNbPayloads=0;
 private readonly packetBuf:Uint8Array;private fill=0;
 private readonly seq:number[];
 constructor(private readonly streams:readonly AsfMuxAudioStream[],options:Pick<AsfMuxOptions,'packetSize'>,private readonly sink:(packet:Uint8Array)=>void){
  this.packetSize=options.packetSize??3200;
  if(!Number.isInteger(this.packetSize)||this.packetSize<100||this.packetSize>65536)throw new AsfMuxError('Invalid ASF packet_size');
  this.packetBuf=new Uint8Array(this.packetSize);this.seq=streams.map(()=>1);
 }
 /** asf_write_packet. Timestamps are in milliseconds. */
 write(packet:AsfMuxPacket):void{
  const stream=this.streams[packet.streamIndex];
  if(!stream)throw new AsfMuxError('Invalid ASF stream index');
  // Audio packets never keep AV_PKT_FLAG_KEY in this muxer (so the index is never updated for them).
  const key=false;
  let pts=packet.pts;
  if(pts< -PREROLL_TIME||pts>(INT_MAX-3n)/10000n*ASF_INDEXED_INTERVAL-PREROLL_TIME)throw new AsfMuxError(`input pts ${pts} is invalid`,234);
  pts*=10000n;
  const end=pts+packet.duration*10000n;
  if(end>this.duration)this.duration=end;
  this.putFrame(packet.streamIndex,packet.dts,packet.data,key);
 }
 private putPayloadHeader(streamIndex:number,presentationTime:bigint,mObjSize:number,mObjOffset:number,payloadLen:number,key:boolean){
  const b=this.packetBuf;let at=this.fill;
  b[at++]=(streamIndex+1)|(key?ASF_PL_FLAG_KEY_FRAME:0);
  b[at++]=this.seq[streamIndex]!&255;
  const w32=(v:number)=>{b[at++]=v&255;b[at++]=(v>>>8)&255;b[at++]=(v>>>16)&255;b[at++]=(v>>>24)&255;};
  w32(mObjOffset);
  b[at++]=8;
  w32(mObjSize);w32(Number(BigInt.asUintN(32,presentationTime)));
  if(this.multiPayloadsPresent){b[at++]=payloadLen&255;b[at++]=(payloadLen>>>8)&255;}
  this.fill=at;
 }
 private putFrame(streamIndex:number,timestamp:bigint,buf:Uint8Array,key:boolean){
  const mObjSize=buf.length;let mObjOffset=0,payloadLen:number,fragLen1:number;
  while(mObjOffset<mObjSize){
   payloadLen=mObjSize-mObjOffset;
   if(this.packetTimestampStart===-1n){
    const multiPayloadConstant=this.packetSize-MULTI_PAYLOAD_HEADERS;
    this.multiPayloadsPresent=payloadLen<multiPayloadConstant;
    this.packetSizeLeft=this.packetSize;
    fragLen1=this.multiPayloadsPresent?multiPayloadConstant-1:this.packetSize-SINGLE_PAYLOAD_HEADERS;
    this.packetTimestampStart=timestamp;
   }else{
    fragLen1=this.packetSizeLeft-PAYLOAD_HEADER_SIZE_MULTIPLE_PAYLOADS-PACKET_HEADER_MIN_SIZE-1;
    // Audio stream: a payload that does not fit starts a new packet.
    if(fragLen1<payloadLen){this.flushPacket();continue;}
    if(this.packetTimestampStart>INT64_MAX-UINT16_MAX||timestamp>this.packetTimestampStart+UINT16_MAX){this.flushPacket();continue;}
   }
   if(fragLen1>0){
    if(payloadLen>fragLen1)payloadLen=fragLen1;
    else if(payloadLen===fragLen1-1)payloadLen=fragLen1-2;
    this.putPayloadHeader(streamIndex,timestamp+PREROLL_TIME,mObjSize,mObjOffset,payloadLen,key);
    this.packetBuf.set(buf.subarray(mObjOffset,mObjOffset+payloadLen),this.fill);this.fill+=payloadLen;
    this.packetSizeLeft-=payloadLen+(this.multiPayloadsPresent?PAYLOAD_HEADER_SIZE_MULTIPLE_PAYLOADS:PAYLOAD_HEADER_SIZE_SINGLE_PAYLOAD);
    this.packetTimestampEnd=timestamp;
    this.packetNbPayloads++;
   }else payloadLen=0;
   mObjOffset+=payloadLen;
   if(!this.multiPayloadsPresent)this.flushPacket();
   else if(this.packetSizeLeft<=PAYLOAD_HEADER_SIZE_MULTIPLE_PAYLOADS+PACKET_HEADER_MIN_SIZE+1)this.flushPacket();
   else if(this.packetNbPayloads===ASF_PAYLOADS_PER_PACKET)this.flushPacket();
  }
  this.seq[streamIndex]=(this.seq[streamIndex]!+1)&255;
 }
 /** put_payload_parsing_info + flush_packet. */
 private flushPacket(){
  if(this.packetTimestampEnd<this.packetTimestampStart)throw new AsfMuxError('ASF packet timestamps went backwards');
  const out=new Uint8Array(this.packetSize);let at=0;
  let padsize=this.packetSizeLeft-PACKET_HEADER_MIN_SIZE;
  if(this.multiPayloadsPresent)padsize--;
  if(padsize<0)throw new AsfMuxError('ASF packet overflow');
  out[at++]=ASF_PACKET_ERROR_CORRECTION_FLAGS;out[at++]=0;out[at++]=0;
  let lengthTypeFlags=0;
  if(this.multiPayloadsPresent)lengthTypeFlags|=ASF_PPI_FLAG_MULTIPLE_PAYLOADS_PRESENT;
  if(padsize>0)lengthTypeFlags|=padsize<256?ASF_PPI_FLAG_PADDING_LENGTH_FIELD_IS_BYTE:ASF_PPI_FLAG_PADDING_LENGTH_FIELD_IS_WORD;
  out[at++]=lengthTypeFlags;out[at++]=ASF_PPI_PROPERTY_FLAGS;
  if(lengthTypeFlags&ASF_PPI_FLAG_PADDING_LENGTH_FIELD_IS_WORD){out[at++]=(padsize-2)&255;out[at++]=((padsize-2)>>>8)&255;}
  if(lengthTypeFlags&ASF_PPI_FLAG_PADDING_LENGTH_FIELD_IS_BYTE)out[at++]=(padsize-1)&255;
  const send=Number(BigInt.asUintN(32,this.packetTimestampStart)),span=Number(BigInt.asUintN(16,this.packetTimestampEnd-this.packetTimestampStart));
  out[at++]=send&255;out[at++]=(send>>>8)&255;out[at++]=(send>>>16)&255;out[at++]=(send>>>24)&255;
  out[at++]=span&255;out[at++]=(span>>>8)&255;
  if(this.multiPayloadsPresent)out[at++]=this.packetNbPayloads|ASF_PAYLOAD_FLAGS;
  const hdrSize=at;
  if(hdrSize>this.packetSizeLeft)throw new AsfMuxError('ASF packet header overflow');
  // packet_buf beyond the payloads is zeroed; packet_size - hdr_size bytes of it follow the header.
  out.set(this.packetBuf.subarray(0,Math.min(this.fill,this.packetSize-hdrSize)),hdrSize);
  this.sink(out);
  this.nbPackets++;this.dataBytes+=BigInt(this.packetSize);
  this.packetNbPayloads=0;this.packetTimestampStart=-1n;this.packetTimestampEnd=-1n;this.fill=0;
 }
 /** asf_write_trailer's flush of the pending packet; returns the header values of the rewrite. */
 finish(headerBytes:number):AsfMuxSummary{
  if(this.fill>0)this.flushPacket();
  const dataChunkSize=BigInt(DATA_HEADER_SIZE)+this.dataBytes;
  return {fileSize:BigInt(headerBytes)+this.dataBytes,dataChunkSize,nbPackets:this.nbPackets,duration:this.duration};
 }
}
