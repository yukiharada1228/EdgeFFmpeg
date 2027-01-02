// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of libavformat/nutdec.c (pinned FFmpeg 946fcce0) for one PCM audio stream: nut_probe, get_packetheader,
// decode_main_header, decode_stream_header, decode_info_header, decode_syncpoint, find_and_decode_index, decode_frame_header,
// decode_frame, nut_read_packet and read_seek through the index. See ../../NOTICE-NUT.
import type {ReadHandle} from '@edge-ffmpeg/core';
import type {MediaPacket,PcmCodec} from '@edge-ffmpeg/avutil';
import {getPcmFormat} from '@edge-ffmpeg/avcodec';
import {containerRefusal} from '../registry-descriptor.js';
import type {ContainerInput,ContainerStreamInfo} from '../registry-descriptor.js';
import {FLAG_CHECKSUM,FLAG_CODED,FLAG_CODED_PTS,FLAG_HEADER_IDX,FLAG_INVALID,FLAG_KEY,FLAG_MATCH_TIME,FLAG_RESERVED,FLAG_SIZE_MSB,FLAG_SM_DATA,FLAG_STREAM_ID,ID_STRING,INDEX_STARTCODE,
  INFO_STARTCODE,MAIN_STARTCODE,NUT_BROADCAST,NUT_MAX_VERSION,NUT_MIN_VERSION,NUT_PIPE,NutError,STREAM_STARTCODE,SYNCPOINT_STARTCODE,blankFrameCode,lsb2full,nutAudioCodec,nutCrc} from './common.js';
import type {FrameCode} from './common.js';
import {NutReader} from './reader.js';
export interface NutInfo extends ContainerStreamInfo {
  readonly codec:PcmCodec;readonly container:'nut';readonly version:number;readonly codecTag:number;
  /** Uniform native packet duration in samples (the last packet may be shorter). */
  readonly packetSamples:bigint;
  readonly packetCount:number;readonly syncpointCount:number;
  /** Main header flags (version 4): NUT_PIPE files carry a single syncpoint and native read_seek fails with ENOSYS. */
  readonly flags:number;
  /** Index entries (syncpoint position, keyframe pts) of a valid trailing index, positions resolved to their syncpoint startcodes, else empty. */
  readonly index:readonly {readonly pos:bigint;readonly ts:bigint}[];
  /** The stream's `encoder` info value, carried to a NUT output on stream copy as fftools copies stream metadata. */
  readonly streamEncoder?:string;
}
export interface NutInput extends ContainerInput<NutInfo> {readonly info:NutInfo}
export interface NutOpenOptions {readonly maxReadBytes:number;readonly signal?:AbortSignal;readonly maxPackets?:number;
  /** Input -ss in microseconds: refused for NUT_PIPE files, where native's failed seek then drops more than the trim. */
  readonly seek?:bigint}
const invalid=(message:string)=>containerRefusal(message,183);
const unsupported=(message:string)=>new NutError('unsupported',message);
/** nut_probe restricted to what the muxer writes: the ID string, then the main startcode at byte 25 (native accepts the startcode anywhere in the probe buffer). */
export async function probeNut(input:ReadHandle,maxReadBytes:number,signal?:AbortSignal):Promise<boolean>{
  if(input.size<BigInt(ID_STRING.length+8))return false;
  const reader=new NutReader(input,maxReadBytes,signal),head=await reader.bytes(ID_STRING.length);
  return head.every((byte,i)=>byte===ID_STRING[i])&&await reader.rb64()===MAIN_STARTCODE;
}
interface Header {
  version:number;flags:number;maxDistance:number;timeBase:{num:number;den:number};frameCodes:FrameCode[];headerLen:number[];headers:Uint8Array[];
  codec:PcmCodec;codecTag:number;sampleRate:number;channels:number;msbPtsShift:number;maxPtsDistance:bigint;
  metadata:boolean;streamEncoder?:string;dataOffset:bigint;
}
/** get_packetheader: returns the forward size; with a size above 4096 the header checksum must be zero. */
async function packetHeader(reader:NutReader,startcode:bigint,checksum:boolean):Promise<bigint>{
  const bytes=new Uint8Array(8);for(let i=0;i<8;i++)bytes[i]=Number((startcode>>BigInt(56-8*i))&0xffn);
  reader.startChecksum(nutCrc(0,bytes));
  const size=await reader.varlen();
  if(size>4096n)await reader.rb32();
  const bad=reader.currentChecksum!==0&&size>4096n;
  reader.startChecksum(checksum?0:null);
  if(bad)throw invalid('NUT packet header checksum mismatch');
  return size;
}
/** skip_reserved followed by the ffio_get_checksum test of every decode_*_header. */
async function packetEnd(reader:NutReader,end:bigint,what:string):Promise<void>{
  if(reader.position>end)throw invalid(`${what} overruns its packet`);
  if(end-reader.position>0n)await reader.bytes(Number(end-reader.position));
  const crc=reader.currentChecksum;reader.startChecksum(null);
  if(crc!==0)throw invalid(`${what} checksum mismatch`);
}
async function str(reader:NutReader,maxlen:number):Promise<string>{
  const length=await reader.varlen();
  // get_str returns -1 once the length reaches its buffer; native then abandons the info packet.
  if(length>=BigInt(maxlen))throw unsupported('NUT info strings beyond the native buffer are not implemented');
  return new TextDecoder().decode(await reader.bytes(Number(length)));
}
async function decodeMainHeader(reader:NutReader):Promise<Omit<Header,'codec'|'codecTag'|'sampleRate'|'channels'|'msbPtsShift'|'maxPtsDistance'|'metadata'|'dataOffset'>>{
  const length=await packetHeader(reader,MAIN_STARTCODE,true),end=length+reader.position;
  const version=Number(await reader.varlen());
  if(version<NUT_MIN_VERSION||version>NUT_MAX_VERSION)throw unsupported(`NUT version ${version} is not supported (native fails with ENOSYS)`);
  if(version>3)await reader.varlen();
  const streamCount=await reader.varlen();
  if(!(streamCount>0n&&streamCount<=256n))throw invalid(`Error stream_count is (${streamCount})`);
  if(streamCount!==1n)throw unsupported('NUT inputs with more than one stream are not implemented');
  let maxDistance=Number(BigInt.asUintN(32,await reader.varlen()));if(maxDistance>65536)maxDistance=65536;
  const timeBaseCount=await reader.varlen();
  if(!(timeBaseCount>0n&&timeBaseCount<BigInt(Math.floor(2147483647/8))&&timeBaseCount<length/2n))throw invalid(`Error nut->time_base_count is (${timeBaseCount})`);
  if(timeBaseCount!==1n)throw unsupported('NUT inputs with several time bases are not implemented');
  const num=await reader.varlen();if(!(num>0n&&num<1n<<31n))throw invalid(`Error nut->time_base[i].num is (${num})`);
  const den=await reader.varlen();if(!(den>0n&&den<1n<<31n))throw invalid(`Error nut->time_base[i].den is (${den})`);
  const gcd=(a:bigint,b:bigint):bigint=>b?gcd(b,a%b):a;
  if(gcd(num,den)!==1n)throw invalid(`invalid time base ${num}/${den}`);
  const frameCodes=Array.from({length:256},blankFrameCode);
  let tmpPts=0n,tmpMul=1,tmpStream=0,tmpHeadIdx=0;
  for(let i=0;i<256;){
    const tmpFlags=Number(BigInt.asIntN(32,await reader.varlen())),tmpFields=Number(BigInt.asIntN(32,await reader.varlen()));
    if(tmpFields<0)throw invalid(`fields ${tmpFields} is invalid`);
    if(tmpFields>0)tmpPts=await reader.signed();
    if(tmpFields>1)tmpMul=Number(BigInt.asIntN(32,await reader.varlen()));
    if(tmpFields>2)tmpStream=Number(BigInt.asIntN(32,await reader.varlen()));
    const tmpSize=tmpFields>3?Number(BigInt.asIntN(32,await reader.varlen())):0;
    const tmpRes=tmpFields>4?Number(BigInt.asIntN(32,await reader.varlen())):0;
    const count=tmpFields>5?Number(BigInt.asIntN(32,await reader.varlen())):Number(BigInt.asIntN(32,BigInt(tmpMul)-BigInt(tmpSize>>>0)));
    if(tmpFields>6)await reader.signed();
    if(tmpFields>7)tmpHeadIdx=Number(BigInt.asIntN(32,await reader.varlen()));
    for(let extra=tmpFields;extra-->8;)await reader.varlen();
    if(count<=0||count>256-(i<=0x4e?1:0)-i)throw invalid(`illegal count ${count} at ${i}`);
    if(tmpStream<0||tmpStream>=1)throw invalid(`illegal stream number ${tmpStream} >= 1`);
    if(tmpSize<0||tmpSize>2147483647-count)throw invalid('illegal size');
    for(let j=0;j<count;j++,i++){
      if(i===0x4e){frameCodes[i]!.flags=FLAG_INVALID;j--;continue;}
      // FrameCode field widths: uint16 flags, size_mul, size_lsb; int16 pts_delta; uint8 stream_id, reserved_count, header_idx.
      frameCodes[i]={flags:tmpFlags&0xffff,ptsDelta:Number(BigInt.asIntN(16,tmpPts)),streamId:tmpStream&0xff,sizeMul:tmpMul&0xffff,sizeLsb:(tmpSize+j)&0xffff,reservedCount:tmpRes&0xff,headerIdx:tmpHeadIdx&0xff};
    }
  }
  const headerLen=[0],headers:Uint8Array[]=[new Uint8Array(0)];
  if(end>reader.position+4n){
    let rem=1024;const headerCount=await reader.varlen();
    if(!(headerCount<128n))throw invalid(`Error nut->header_count is (${headerCount})`);
    for(let i=1;i<=Number(headerCount);i++){
      const len=await reader.varlen();if(!(len>0n&&len<256n))throw invalid(`Error nut->header_len[i] is (${len})`);
      if(rem<Number(len))throw invalid(`invalid elision header ${i} : ${len} > ${rem}`);
      rem-=Number(len);headerLen.push(Number(len));headers.push(await reader.bytes(Number(len)));
    }
  }
  let flags=0;
  if(version>3&&end>reader.position+4n)flags=Number(BigInt.asIntN(32,await reader.varlen()));
  await packetEnd(reader,end,'main header');
  return {version,flags,maxDistance,timeBase:{num:Number(num),den:Number(den)},frameCodes,headerLen,headers};
}
/** Opens a NUT file written by the native muxer: parses the headers, the trailing index and every frame once, and keeps the syncpoint table. */
export async function openNut(input:ReadHandle,options:NutOpenOptions):Promise<NutInput>{
  const {maxReadBytes,signal}=options,maxPackets=options.maxPackets??1<<24;signal?.throwIfAborted();
  if(!Number.isSafeInteger(maxReadBytes)||maxReadBytes<1)throw new NutError('resource-limit','Invalid NUT read budget');
  if(!await probeNut(input,maxReadBytes,signal))throw unsupported('NUT input without the native ID string and leading main header is not implemented');
  const reader=new NutReader(input,maxReadBytes,signal,BigInt(ID_STRING.length+8));
  const main=await decodeMainHeader(reader);
  if(main.flags&NUT_BROADCAST)throw unsupported('NUT broadcast (timestamped) syncpoints are not implemented');
  if(main.flags&NUT_PIPE&&(options.seek??0n)>0n)throw unsupported('Input seeking in a NUT file without syncpoints (syncpoints none) is not implemented: native cannot seek it');
  if(await reader.rb64()!==STREAM_STARTCODE)throw unsupported('NUT input without its stream header after the main header is not implemented');
  // decode_stream_header
  const streamEnd=await packetHeader(reader,STREAM_STARTCODE,true)+reader.position;
  const streamId=await reader.varlen();if(!(streamId<1n))throw invalid(`Error stream_id is (${streamId})`);
  const streamClass=await reader.varlen();
  const fourccLength=await reader.varlen();
  const codecTag=fourccLength===2n?await reader.rl16():fourccLength===4n?await reader.rl32():0xffffffff;
  if(streamClass>3n)throw unsupported(`Unknown NUT stream class (${streamClass}) is not supported (native fails with ENOSYS)`);
  if(streamClass!==1n)throw unsupported(`NUT ${['video','audio','subtitle','data'][Number(streamClass)]} streams are not implemented`);
  const codec=nutAudioCodec(codecTag);
  if(!codec)throw unsupported(`NUT audio codec tag 0x${codecTag.toString(16).padStart(8,'0')} is not implemented`);
  const timeBaseId=await reader.varlen();if(!(timeBaseId<1n))throw invalid(`Error stc->time_base_id is (${timeBaseId})`);
  const msbPtsShift=await reader.varlen();if(!(msbPtsShift<16n))throw invalid(`Error stc->msb_pts_shift is (${msbPtsShift})`);
  const maxPtsDistance=await reader.varlen();
  const decodeDelay=await reader.varlen();if(!(decodeDelay<1000n))throw invalid(`Error stc->decode_delay is (${decodeDelay})`);
  await reader.varlen();
  const extradataSize=await reader.varlen();if(!(extradataSize<1n<<30n))throw invalid(`Error st->codecpar->extradata_size is (${extradataSize})`);
  if(extradataSize)throw unsupported('NUT PCM extradata is not implemented');
  if(decodeDelay)throw unsupported('NUT audio decode delay is not implemented');
  const sampleRate=await reader.varlen();if(!(sampleRate>0n))throw invalid(`Error st->codecpar->sample_rate is (${sampleRate})`);
  await reader.varlen();
  const channels=await reader.varlen();if(!(channels>0n))throw invalid(`Error st->codecpar->ch_layout.nb_channels is (${channels})`);
  await packetEnd(reader,streamEnd,'stream header 0');
  if(sampleRate>2147483647n||channels>65535n)throw unsupported('NUT audio parameters beyond the PCM path are not implemented');
  if(main.timeBase.num!==1||BigInt(main.timeBase.den)!==sampleRate)throw unsupported('NUT audio time bases other than 1/sample_rate are not implemented');
  const blockAlign=getPcmFormat(codec).bytesPerSample*Number(channels);
  // Info packets up to the first syncpoint (nut_read_header); anything else before it is not mirrored.
  let metadata=false,streamEncoder:string|undefined;
  // nut_read_header ignores decode_info_header's result: native logs a damaged info packet and keeps demuxing, which is not mirrored.
  const damagedInfo=(message:string)=>unsupported(`Damaged NUT info packet (${message}; native logs it and continues) is not implemented`);
  const decodeInfo=async()=>{
    let end:bigint;
    try{end=await packetHeader(reader,INFO_STARTCODE,true)+reader.position;}catch(error){if(error instanceof Error&&error.message==='NUT packet header checksum mismatch')throw damagedInfo(error.message);throw error;}
    const streamIdPlus1=await reader.varlen();if(!(streamIdPlus1<=1n))throw damagedInfo(`Error stream_id_plus1 is (${streamIdPlus1})`);
    const chapterId=await reader.signed();await reader.varlen();await reader.varlen();const count=await reader.varlen();
    if(chapterId&&!streamIdPlus1)throw unsupported('NUT chapters are not implemented');
    if(count>4096n)throw unsupported('NUT info packets with more than 4096 entries are not implemented');
    for(let i=0n;i<count;i++){
      const name=await str(reader,256),value=await reader.signed();
      if(value===-1n){
        const text=await str(reader,1024);
        if(['uses','depends','replaces'].includes(name.toLowerCase()))continue;
        if(streamIdPlus1&&chapterId===0n&&name==='encoder')streamEncoder=text;
        else if(!(streamIdPlus1===0n&&chapterId===0n&&name==='encoder'))metadata=true;
      }else if(value===-2n){await str(reader,256);await str(reader,1024);}
      else if(value===-3n)await reader.signed();
      else if(value===-4n)await reader.varlen();
      else if(value<-4n)await reader.signed();
    }
    try{await packetEnd(reader,end,'info header');}catch(error){if(error instanceof Error&&/^info header (overruns its packet|checksum mismatch)$/.test(error.message))throw damagedInfo(error.message);throw error;}
  };
  let dataOffset:bigint|null=null;
  while(dataOffset===null){
    if(reader.size-reader.position<8n)throw invalid('EOF before video frames');
    const startcode=await reader.rb64();
    if(startcode===SYNCPOINT_STARTCODE)dataOffset=reader.position-8n;
    else if(startcode===INFO_STARTCODE)await decodeInfo();
    else throw unsupported('NUT packets other than info before the first syncpoint are not implemented');
  }
  // find_and_decode_index: the last 12 bytes hold the index size and its checksum.
  const index:{pos:bigint;ts:bigint}[]=[];let indexStart=reader.size;
  if(reader.size>=12n){
    reader.seek(reader.size-12n);const indexSize=await reader.rb64();
    if(indexSize<=reader.size&&indexSize>=8n&&reader.size-indexSize>=dataOffset){
      reader.seek(reader.size-indexSize);
      if(await reader.rb64()===INDEX_STARTCODE){
        indexStart=reader.size-indexSize;
        // Native ignores an index it cannot decode (find_and_decode_index's result is unused); only refusals propagate.
        try{await decodeIndex(reader,index);}catch(error){signal?.throwIfAborted();if(error instanceof NutError&&error.code==="unsupported")throw error;index.length=0;}
      }
    }
  }
  // nut_read_packet over the whole file: syncpoints, frames, and the packet table the PCM path needs.
  const state={lastSyncpointPos:0n,lastPts:0n};
  const syncpoints:{pos:bigint;firstPts:bigint|null}[]=[];
  let packetCount=0,packetSamples=0n,lastSamples=0n,expectedPts=0n;
  const frames=scanFrames(reader,main,{codecTag,msbPtsShift:Number(msbPtsShift),maxPtsDistance,blockAlign},dataOffset,indexStart,state);
  for await(const frame of frames){
    if(frame.kind==='syncpoint'){syncpoints.push({pos:frame.pos,firstPts:null});continue;}
    if(++packetCount>maxPackets)throw new NutError('resource-limit','NUT packet count exceeds limit');
    if(frame.pts!==expectedPts)throw unsupported(expectedPts===0n&&packetCount===1?'NUT audio starting at a nonzero timestamp is not implemented':'NUT audio with timestamp gaps or overlaps is not implemented');
    const samples=BigInt(frame.size/blockAlign);
    if(packetCount>1&&lastSamples!==packetSamples)throw unsupported('NUT audio packets of varying durations are not implemented');
    if(packetCount===1)packetSamples=samples;
    if(samples>packetSamples)throw unsupported('NUT audio packets of varying durations are not implemented');
    lastSamples=samples;expectedPts+=samples;
    const last=syncpoints.at(-1);if(last&&last.firstPts===null)last.firstPts=frame.pts;
  }
  // The index stores positions divided by 16; read_seek searches forward from 16*pos for the syncpoint startcode. Entries are used
  // for seeking only when that search lands on a scanned syncpoint whose first keyframe is the entry's timestamp.
  const resolved=index.map(entry=>({pos:syncpoints.find(point=>point.pos>=entry.pos)?.pos??-1n,ts:entry.ts,stored:entry.pos}));
  const usable=resolved.every(entry=>entry.pos-entry.stored<16n&&syncpoints.some(point=>point.pos===entry.pos&&point.firstPts===entry.ts));
  const info:NutInfo=Object.freeze({
    container:'nut' as const,codec,channels:Number(channels),sampleRate:Number(sampleRate),channelMask:null,blockAlign,durationSamples:expectedPts,
    version:main.version,flags:main.flags,codecTag,packetSamples:packetSamples||1n,packetCount,syncpointCount:syncpoints.length,index:Object.freeze(usable?resolved.map(({pos,ts})=>Object.freeze({pos,ts})):[]),
    ...(metadata?{metadata:true}:{}),...(streamEncoder!==undefined?{streamEncoder}:{})});
  const timeBase=Object.freeze({num:1n,den:sampleRate});
  return Object.freeze({info,
    async *packets(startSample=0n,maxPacketBytes=maxReadBytes):AsyncIterable<MediaPacket>{
      signal?.throwIfAborted();
      if(startSample<0n||startSample>info.durationSamples)throw new NutError('invalid-data','NUT seek outside input');
      if(!Number.isSafeInteger(maxPacketBytes)||maxPacketBytes<blockAlign)throw new NutError('resource-limit','Invalid NUT packet budget');
      const pieceBytes=Math.floor(maxPacketBytes/blockAlign)*blockAlign;
      // read_seek with index entries: av_index_search_timestamp(AVSEEK_FLAG_BACKWARD), else the data start.
      let from=dataOffset!;
      for(const entry of info.index)if(entry.ts<=startSample)from=entry.pos;
      const packetReader=new NutReader(input,maxReadBytes,signal),scanState={lastSyncpointPos:0n,lastPts:0n};
      for await(const frame of scanFrames(packetReader,main,{codecTag,msbPtsShift:Number(msbPtsShift),maxPtsDistance,blockAlign},from,indexStart,scanState)){
        if(frame.kind==='syncpoint')continue;
        const samples=BigInt(frame.size/blockAlign);
        if(frame.pts+samples<=startSample)continue;
        let position=Number(startSample>frame.pts?(startSample-frame.pts)*BigInt(blockAlign):0n);
        const header=main.headers[frame.headerIdx]!,headerLength=header.length;
        while(position<frame.size){
          signal?.throwIfAborted();
          const length=Math.min(pieceBytes,frame.size-position),data=new Uint8Array(length);let filled=0;
          if(position<headerLength){const take=Math.min(length,headerLength-position);data.set(header.subarray(position,position+take));filled=take;}
          if(filled<length){packetReader.seek(frame.payload+BigInt(position+filled-headerLength));data.set(await packetReader.bytes(length-filled),filled);}
          const pts=frame.pts+BigInt(position/blockAlign);
          yield {streamIndex:0,data,pts,dts:pts,duration:BigInt(length/blockAlign),timeBase,flags:1};
          position+=length;
        }
        packetReader.seek(frame.payload+BigInt(frame.size-headerLength));
      }
    }
  });
}
class IndexError extends Error {}
/** find_and_decode_index after the startcode: max_pts, syncpoint positions and the keyframe run lengths of the one stream. */
async function decodeIndex(reader:NutReader,index:{pos:bigint;ts:bigint}[]):Promise<void>{
  let end:bigint;
  try{end=await packetHeader(reader,INDEX_STARTCODE,true)+reader.position;}catch{throw new IndexError('index header');}
  await reader.varlen();
  const syncpointCount=await reader.varlen();
  if(!(syncpointCount<BigInt(Math.floor(2147483647/8))&&syncpointCount>0n))throw new IndexError('syncpoint count');
  if(syncpointCount>1n<<20n)throw unsupported('NUT indexes with more than 2^20 syncpoints are not implemented');
  const count=Number(syncpointCount),positions:bigint[]=[];
  for(let i=0;i<count;i++){let value=BigInt.asIntN(64,await reader.varlen());if(value<=0n)throw new IndexError('syncpoint');if(i)value+=positions[i-1]!;positions.push(value);}
  const hasKeyframe=new Int8Array(count+1);let lastPts=-1n;
  for(let j=0;j<count;){
    let x=await reader.varlen();const type=Number(x&1n);let n=j;x>>=1n;
    if(type){
      const flag=Number(x&1n);x>>=1n;
      if(BigInt(n)+x>=BigInt(count+1))throw new IndexError('index overflow A');
      while(x--)hasKeyframe[n++]=flag;
      hasKeyframe[n++]=flag?0:1;
    }else{
      if(x<=1n)throw new IndexError('index x');
      while(x!==1n){if(n>=count+1)throw new IndexError('index overflow B');hasKeyframe[n++]=Number(x&1n);x>>=1n;}
    }
    if(hasKeyframe[0])throw new IndexError('keyframe before first syncpoint');
    for(;j<n&&j<count;j++)if(hasKeyframe[j]){
      let a=await reader.varlen(),b=0n;
      if(!a){a=await reader.varlen();b=await reader.varlen();}
      index.push({pos:16n*positions[j-1]!,ts:BigInt.asIntN(64,lastPts+a)});
      lastPts=BigInt.asIntN(64,lastPts+a+b);
    }
  }
  try{await packetEnd(reader,end,'index');}catch{throw new IndexError('index checksum');}
  // av_add_index_entry keeps entries sorted by timestamp; the native muxer writes them increasing.
  for(let i=1;i<index.length;i++)if(index[i]!.ts<=index[i-1]!.ts)throw new IndexError('index order');
}
interface StreamParameters {readonly codecTag:number;readonly msbPtsShift:number;readonly maxPtsDistance:bigint;readonly blockAlign:number}
type ScannedFrame={readonly kind:'syncpoint';readonly pos:bigint}|{readonly kind:'frame';readonly pts:bigint;readonly size:number;readonly headerIdx:number;readonly payload:bigint};
/** nut_read_packet from a syncpoint until the trailing index or EOF. Damaged data (resync), mid-stream headers and side data are refused. */
async function* scanFrames(reader:NutReader,main:Awaited<ReturnType<typeof decodeMainHeader>>,stream:StreamParameters,from:bigint,indexStart:bigint,state:{lastSyncpointPos:bigint;lastPts:bigint}):AsyncIterable<ScannedFrame>{
  reader.seek(from);
  const pipe=(main.flags&NUT_PIPE)!==0;
  while(reader.position<indexStart){
    const pos=reader.position;let frameCode=await reader.r8();
    if(frameCode===0x4e){
      if(indexStart-pos<8n)throw unsupported('Truncated NUT startcode is not implemented');
      reader.seek(pos);const startcode=await reader.rb64();
      if(startcode===INDEX_STARTCODE)throw unsupported('NUT index before the end of the file is not implemented');
      if(startcode===MAIN_STARTCODE||startcode===STREAM_STARTCODE||startcode===INFO_STARTCODE)throw unsupported('Repeated NUT headers and mid-stream info packets are not implemented');
      if(startcode!==SYNCPOINT_STARTCODE)throw unsupported('Damaged NUT input (resync) is not implemented');
      // decode_syncpoint
      state.lastSyncpointPos=pos;
      const end=await packetHeader(reader,SYNCPOINT_STARTCODE,true)+reader.position;
      const tmp=await reader.varlen(),backPtr=pos-16n*await reader.varlen();
      if(backPtr<0n)throw unsupported('Damaged NUT syncpoint (resync) is not implemented');
      state.lastPts=BigInt.asIntN(64,tmp);
      try{await packetEnd(reader,end,'sync point');}catch{throw unsupported('Damaged NUT syncpoint (resync) is not implemented');}
      yield {kind:'syncpoint',pos};
      if(reader.position>=indexStart)throw unsupported('NUT syncpoint without a frame is not implemented');
      frameCode=await reader.r8();
    }
    // decode_frame_header
    if(!pipe&&reader.position-1n>state.lastSyncpointPos+BigInt(main.maxDistance))throw unsupported('Damaged NUT frame beyond max_distance (resync) is not implemented');
    const code=main.frameCodes[frameCode]!;
    let flags=code.flags,size=code.sizeLsb,headerIdx=code.headerIdx,reservedCount=code.reservedCount;
    if(flags&FLAG_INVALID)throw unsupported('Damaged NUT frame code (resync) is not implemented');
    if(flags&FLAG_CODED)flags^=Number(BigInt.asIntN(32,await reader.varlen()));
    if(flags&FLAG_STREAM_ID){const id=await reader.varlen();if(!(id<1n))throw unsupported('Damaged NUT stream id (resync) is not implemented');}
    let pts:bigint;
    if(flags&FLAG_CODED_PTS){
      const coded=BigInt.asIntN(64,await reader.varlen());
      pts=coded<1n<<BigInt(stream.msbPtsShift)?lsb2full(state.lastPts,stream.msbPtsShift,coded):coded-(1n<<BigInt(stream.msbPtsShift));
    }else pts=state.lastPts+BigInt(code.ptsDelta);
    if(flags&FLAG_SIZE_MSB)size=Number(BigInt.asIntN(32,BigInt(size)+BigInt(code.sizeMul)*await reader.varlen()));
    if(flags&FLAG_MATCH_TIME)await reader.signed();
    if(flags&FLAG_HEADER_IDX)headerIdx=Number(BigInt.asUintN(8,await reader.varlen()));
    if(flags&FLAG_RESERVED)reservedCount=Number(BigInt.asIntN(32,await reader.varlen()));
    for(let i=0;i<reservedCount;i++)await reader.varlen();
    if(headerIdx>=main.headerLen.length)throw unsupported('Damaged NUT header_idx (resync) is not implemented');
    if(size>4096)headerIdx=0;
    size-=main.headerLen[headerIdx]!;
    if(flags&FLAG_CHECKSUM)await reader.rb32();
    else if(!pipe&&size>2*main.maxDistance||(state.lastPts-pts<0n?pts-state.lastPts:state.lastPts-pts)>stream.maxPtsDistance)throw unsupported('Damaged NUT frame without checksum (resync) is not implemented');
    state.lastPts=pts;
    if(flags&FLAG_SM_DATA)throw unsupported('NUT side and meta data are not implemented');
    if(!(flags&FLAG_KEY))throw unsupported('NUT audio frames without the keyframe flag are not implemented');
    if(size<0)throw unsupported('Damaged NUT frame size (resync) is not implemented');
    const total=size+main.headerLen[headerIdx]!,payload=reader.position;
    if(payload+BigInt(size)>indexStart)throw unsupported('Truncated NUT frame is not implemented');
    if(total%stream.blockAlign!==0||total===0)throw unsupported('NUT audio frames of partial sample frames are not implemented');
    reader.seek(payload+BigInt(size));
    yield {kind:'frame',pts,size:total,headerIdx,payload};
  }
}
