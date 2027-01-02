// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of libavformat/nutenc.c (pinned FFmpeg 946fcce0) for one PCM audio stream: nut_write_header, build_frame_code,
// build_elision_headers, write_mainheader, write_streamheader, write_globalinfo, write_streaminfo, put_packet, nut_write_packet,
// get_needed_flags, find_best_header_idx, write_index and nut_write_trailer. See ../../NOTICE-NUT.
import type {WriteHandle} from '@edge-ffmpeg/core';
import type {MediaPacket,PcmCodec} from '@edge-ffmpeg/avutil';
import {getPcmFormat} from '@edge-ffmpeg/avcodec';
import type {ContainerFraming} from '../registry-descriptor.js';
import {nativePcmPacketSizes} from '../pcm-native-packets.js';
import {ELISION_HEADERS,FLAG_CHECKSUM,FLAG_CODED,FLAG_CODED_PTS,FLAG_HEADER_IDX,FLAG_INVALID,FLAG_KEY,FLAG_SIZE_MSB,FLAG_STREAM_ID,ID_STRING,INDEX_STARTCODE,INFO_STARTCODE,MAIN_STARTCODE,
  MAX_DISTANCE,NUT_BROADCAST,NUT_PCM_TAGS,NUT_PIPE,NUT_STABLE_VERSION,NutError,STREAM_STARTCODE,SYNCPOINT_STARTCODE,blankFrameCode,lsb2full,nutCrc,putBe32,putBe64,putS,putStr,putV,varLength} from './common.js';
import type {FrameCode} from './common.js';
/** LIBAVFORMAT_IDENT and LIBAVCODEC_IDENT of the pinned reference. */
export const NUT_LAVF_IDENT='Lavf63.1.102',NUT_LAVC_IDENT='Lavc63.1.102';
export interface NutMuxFormat {
  readonly codec:PcmCodec;readonly channels:number;readonly sampleRate:number;
  /** Global `encoder` info (LIBAVFORMAT_IDENT), absent when the format context is bitexact. */
  readonly bitexact:boolean;
  /** The stream's `encoder` metadata ("Lavc63.1.102 pcm_s16le", "Lavc pcm_s16le" under -bitexact, the input's tag on stream copy), or null. */
  readonly streamEncoder:string|null;
  /** NUTContext.flags (syncpoints option); NUT_BROADCAST is refused before muxing. */
  readonly flags:number;
  readonly writeIndex:boolean;
}
export interface NutMuxOptions {readonly maxWriteBytes:number;readonly signal?:AbortSignal;readonly sampleCount:bigint;readonly framing?:ContainerFraming}
const INT_MIN=-2147483648,INT64_MAX=(1n<<63n)-1n,NOPTS=-(1n<<63n);
/** build_frame_code for a single audio stream: av_get_audio_frame_duration2(par, 0) is 0 for PCM, so frame_size is 1, and
 * frame_bytes is the block align. Fields are stored in the FrameCode widths (uint16 size_mul/size_lsb). */
export function buildNutFrameCodes(frameBytes:number):FrameCode[]{
  if(!Number.isInteger(frameBytes)||frameBytes<1||frameBytes+2>0xffff)throw new NutError('unsupported','NUT block align outside the frame-code field width is not implemented');
  const table=Array.from({length:256},blankFrameCode),frameSize=1,keyframe0Esc=false;
  let start=1;const end=254;
  Object.assign(table[start]!,{flags:FLAG_CODED,sizeMul:1,ptsDelta:1});start++;
  // nb_streams is 1: start2..end2 covers the whole range.
  let start2=start;const end2=start+(end-start);
  const intraOnly=true;
  for(let keyFrame=0;keyFrame<2;keyFrame++)if(!intraOnly||!keyframe0Esc||keyFrame!==0){Object.assign(table[start2]!,{flags:FLAG_KEY*keyFrame|FLAG_SIZE_MSB|FLAG_CODED_PTS,streamId:0,sizeMul:1,headerIdx:0});start2++;}
  const keyFrame=intraOnly?1:0;
  for(let pts=0;pts<2;pts++)for(let pred=0;pred<2;pred++){Object.assign(table[start2]!,{flags:FLAG_KEY*keyFrame,streamId:0,sizeMul:(frameBytes+2)&0xffff,sizeLsb:(frameBytes+pred)&0xffff,ptsDelta:pts*frameSize,headerIdx:0});start2++;}
  const predTable=[1*frameSize],predCount=1;
  for(let pred=0;pred<predCount;pred++){
    const start3=start2+Math.trunc((end2-start2)*pred/predCount),end3=start2+Math.trunc((end2-start2)*(pred+1)/predCount);
    for(let index=start3;index<end3;index++)Object.assign(table[index]!,{flags:FLAG_KEY*keyFrame|FLAG_SIZE_MSB,streamId:0,sizeMul:end3-start3,sizeLsb:index-start3,ptsDelta:predTable[pred]!,headerIdx:0});
  }
  // memmove(&frame_code['N'+1], &frame_code['N'], 255-'N' entries)
  const N=0x4e;for(let i=255;i>N;i--)table[i]={...table[i-1]!};
  table[0]!.flags=table[255]!.flags=table[N]!.flags=FLAG_INVALID;
  return table;
}
function mainHeader(version:number,sampleRate:number,table:readonly FrameCode[],flags:number):number[]{
  const out:number[]=[];
  putV(out,version);if(version>3)putV(out,1);
  putV(out,1);putV(out,MAX_DISTANCE);putV(out,1);putV(out,1);putV(out,sampleRate);
  let tmpPts=0,tmpMul=1,tmpStream=0,tmpHeadIdx=0,tmpSize=0,tmpFlags=0;const tmpMatch=1n-(1n<<62n);
  for(let i=0;i<256;){
    let tmpFields=0;tmpSize=0;const code=table[i]!;
    if(tmpPts!==code.ptsDelta)tmpFields=1;
    if(tmpMul!==code.sizeMul)tmpFields=2;
    if(tmpStream!==code.streamId)tmpFields=3;
    if(tmpSize!==code.sizeLsb)tmpFields=4;
    if(tmpHeadIdx!==code.headerIdx)tmpFields=8;
    tmpPts=code.ptsDelta;tmpFlags=code.flags;tmpStream=code.streamId;tmpMul=code.sizeMul;tmpSize=code.sizeLsb;tmpHeadIdx=code.headerIdx;
    let j=0;
    for(;i<256;j++,i++){
      if(i===0x4e){j--;continue;}
      const next=table[i]!;
      if(next.ptsDelta!==tmpPts||next.flags!==tmpFlags||next.streamId!==tmpStream||next.sizeMul!==tmpMul||next.sizeLsb!==tmpSize+j||next.headerIdx!==tmpHeadIdx)break;
    }
    if(j!==tmpMul-tmpSize)tmpFields=6;
    putV(out,tmpFlags);putV(out,tmpFields);
    if(tmpFields>0)putS(out,tmpPts);
    if(tmpFields>1)putV(out,tmpMul);
    if(tmpFields>2)putV(out,tmpStream);
    if(tmpFields>3)putV(out,tmpSize);
    if(tmpFields>4)putV(out,0);
    if(tmpFields>5)putV(out,j);
    if(tmpFields>6)putV(out,tmpMatch);
    if(tmpFields>7)putV(out,tmpHeadIdx);
  }
  putV(out,ELISION_HEADERS.length-1);
  for(let i=1;i<ELISION_HEADERS.length;i++){putV(out,ELISION_HEADERS[i]!.length);out.push(...ELISION_HEADERS[i]!);}
  if(version>3)putV(out,flags);
  return out;
}
/** put_packet: startcode, forward pointer (header checksum past 4096 bytes) and the payload with its checksum. */
function packet(startcode:bigint,payload:readonly number[]):number[]{
  const out:number[]=[],forwPtr=payload.length+4;
  putBe64(out,startcode);putV(out,forwPtr);
  if(forwPtr>4096)putBe32(out,nutCrc(0,out));
  out.push(...payload);putBe32(out,nutCrc(0,payload));
  return out;
}
function info(streamIdPlus1:number,entries:readonly (readonly [string,string])[]):number[]{
  const out:number[]=[];putV(out,streamIdPlus1);putV(out,0);putV(out,0);putV(out,0);putV(out,entries.length);
  for(const [key,value] of entries){putStr(out,key);putS(out,-1);putStr(out,value);}
  return out;
}
/** Everything nut_write_header writes before the first packet. */
export function nutHeaderBytes(format:NutMuxFormat):Uint8Array{
  const {codec,channels,sampleRate,flags}=format,version=Math.max(NUT_STABLE_VERSION,3+(flags?1:0)),frameBytes=getPcmFormat(codec).bytesPerSample*channels;
  const table=buildNutFrameCodes(frameBytes),out:number[]=[...ID_STRING];
  out.push(...packet(MAIN_STARTCODE,mainHeader(version,sampleRate,table,flags)));
  const stream:number[]=[];
  putV(stream,0);putV(stream,1);putV(stream,4);const codecTag=NUT_PCM_TAGS[codec];stream.push(codecTag&255,codecTag>>>8&255,codecTag>>>16&255,codecTag>>>24&255);
  putV(stream,0);putV(stream,1000>=sampleRate?7:14);putV(stream,sampleRate);putV(stream,0);stream.push(0);putV(stream,0);
  putV(stream,sampleRate);putV(stream,1);putV(stream,channels);
  out.push(...packet(STREAM_STARTCODE,stream));
  out.push(...packet(INFO_STARTCODE,info(0,format.bitexact?[]:[['encoder',NUT_LAVF_IDENT]])));
  if(format.streamEncoder!==null)out.push(...packet(INFO_STARTCODE,info(1,[['encoder',format.streamEncoder]])));
  return Uint8Array.from(out);
}
/** Checks every output parameter nut_write_header would see, before any output exists. */
export function validateNutOutput(format:NutMuxFormat):void{
  const {codec,channels,sampleRate,flags}=format;
  if(!Object.hasOwn(NUT_PCM_TAGS,codec))throw new NutError('unsupported',`NUT muxing of ${codec} is not implemented`);
  if(!Number.isInteger(channels)||channels<1||channels>65535||!Number.isInteger(sampleRate)||sampleRate<1||sampleRate>2147483647)throw new NutError('invalid-data','Invalid NUT output parameters');
  if(!Number.isInteger(flags)||flags<0||flags>2147483647)throw new NutError('unsupported','Negative NUT syncpoints flags are not implemented');
  if(flags&NUT_BROADCAST)throw new NutError('unsupported','NUT broadcast (timestamped) syncpoints are not implemented: they record the wallclock');
  if(format.streamEncoder!==null&&(format.streamEncoder.length>255||/[^\x20-\x7e]/.test(format.streamEncoder)))throw new NutError('unsupported','NUT stream encoder tag is not implemented');
  buildNutFrameCodes(getPcmFormat(codec).bytesPerSample*channels);
}
class Output {
  position=0n;private pending:number[]=[];
  constructor(private readonly handle:WriteHandle,private readonly maxWriteBytes:number,private readonly signal?:AbortSignal){}
  async bytes(data:ArrayLike<number>):Promise<void>{for(let i=0;i<data.length;i++)this.pending.push(data[i]!);this.position+=BigInt(data.length);if(this.pending.length>=this.maxWriteBytes)await this.flush();}
  async raw(data:Uint8Array):Promise<void>{
    await this.flush();
    for(let offset=0;offset<data.length;offset+=this.maxWriteBytes){this.signal?.throwIfAborted();await this.handle.write(data.subarray(offset,offset+this.maxWriteBytes));this.signal?.throwIfAborted();}
    this.position+=BigInt(data.length);
  }
  async flush():Promise<void>{
    const data=Uint8Array.from(this.pending);this.pending=[];
    for(let offset=0;offset<data.length;offset+=this.maxWriteBytes){this.signal?.throwIfAborted();await this.handle.write(data.subarray(offset,offset+this.maxWriteBytes));this.signal?.throwIfAborted();}
  }
}
/** Validated contiguous PCM chunks with a lookahead deque: peek() reads ahead without consuming, take() consumes. */
class ChunkReader {
  private readonly queue:Uint8Array[]=[];private offset=0;private received=0n;private ended=false;
  private readonly iterator:AsyncIterator<MediaPacket>;
  constructor(packets:AsyncIterable<MediaPacket>,private readonly blockAlign:number,private readonly sampleRate:number,private readonly sampleCount:bigint,private readonly signal?:AbortSignal){this.iterator=packets[Symbol.asyncIterator]();}
  private async pull():Promise<void>{
    const step=await this.iterator.next();this.signal?.throwIfAborted();
    if(step.done){this.ended=true;throw new NutError('invalid-data','NUT packet source ended before the declared sample count');}
    const packet=step.value,samples=BigInt(packet.data.length/this.blockAlign);
    if(!packet.data.length||packet.data.length%this.blockAlign!==0||packet.streamIndex!==0||packet.timeBase.num<=0n||packet.timeBase.den!==packet.timeBase.num*BigInt(this.sampleRate)||packet.pts!==this.received||packet.dts!==this.received||packet.duration!==samples||this.received+samples>this.sampleCount)throw new NutError('invalid-data','Invalid contiguous PCM chunks for NUT');
    this.received+=samples;this.queue.push(packet.data);
  }
  async peek(length:number):Promise<Uint8Array>{
    const out=new Uint8Array(length);let filled=0,index=0,start=this.offset;
    while(filled<length){
      if(index===this.queue.length)await this.pull();
      const chunk=this.queue[index]!,take=Math.min(length-filled,chunk.length-start);
      out.set(chunk.subarray(start,start+take),filled);filled+=take;index++;start=0;
    }
    return out;
  }
  async take(length:number,sink:(bytes:Uint8Array,position:number)=>Promise<void>):Promise<void>{
    let done=0;
    while(done<length){
      if(!this.queue.length)await this.pull();
      const chunk=this.queue[0]!,take=Math.min(length-done,chunk.length-this.offset);
      await sink(chunk.subarray(this.offset,this.offset+take),done);done+=take;this.offset+=take;
      if(this.offset===chunk.length){this.queue.shift();this.offset=0;}
    }
  }
  async finish():Promise<void>{
    if(this.queue.length||this.received!==this.sampleCount)throw new NutError('invalid-data','NUT sample count mismatch');
    if(!this.ended&&!(await this.iterator.next()).done)throw new NutError('invalid-data','NUT packet source exceeds the declared sample count');
  }
}
interface NativePacket {readonly pts:bigint;readonly size:number;readonly key:boolean;head(length:number):Promise<Uint8Array>;payload(sink:(bytes:Uint8Array)=>Promise<void>,skip:number):Promise<void>}
async function* nativePackets(packets:AsyncIterable<MediaPacket>,format:NutMuxFormat,options:NutMuxOptions):AsyncIterable<NativePacket>{
  const blockAlign=getPcmFormat(format.codec).bytesPerSample*format.channels,{framing,signal}=options,rate=BigInt(format.sampleRate);
  if(!framing){
    // Each packet is one native packet with its own timestamps (asetpts output), rescaled exactly to 1/sample_rate.
    for await(const packet of packets){
      signal?.throwIfAborted();const {num,den}=packet.timeBase;
      if(packet.streamIndex!==0||num<=0n||den<=0n||packet.pts===null||packet.pts!==packet.dts||(packet.pts*num*rate)%den!==0n||!packet.data.length||packet.data.length%blockAlign!==0)throw new NutError('invalid-data','Invalid PCM packet for NUT');
      const data=packet.data;
      yield {pts:packet.pts*num*rate/den,size:data.length,key:(packet.flags&1)===1,head:async length=>data.slice(0,length),payload:async(sink,skip)=>{if(data.length>skip)await sink(data.subarray(skip));}};
    }
    return;
  }
  if(framing.blockAlign!==blockAlign||framing.sampleCount!==options.sampleCount)throw new NutError('invalid-data','Invalid NUT packet framing');
  const reader=new ChunkReader(packets,blockAlign,format.sampleRate,framing.sampleCount,signal);let emitted=0n;
  for(const samples of nativePcmPacketSizes(framing)){
    signal?.throwIfAborted();
    const size=Number(samples)*blockAlign;if(!Number.isSafeInteger(size)||size>0x7fffffff)throw new NutError('unsupported','NUT packet size is not implemented');
    let consumed=false;
    yield {pts:(framing.startPts??0n)+emitted,size,key:true,head:length=>reader.peek(length),payload:async(sink,skip)=>{consumed=true;await reader.take(size,async(bytes,position)=>{const from=Math.max(0,skip-position);if(from<bytes.length)await sink(bytes.subarray(from));});}};
    if(!consumed)throw new NutError('invalid-data','NUT packet payload was not written');
    emitted+=samples;
  }
  await reader.finish();
}
/** nut_write_header, nut_write_packet for every packet and nut_write_trailer, written sequentially; the output commits on success and aborts once on failure. */
export async function muxNut(output:WriteHandle,format:NutMuxFormat,packets:AsyncIterable<MediaPacket>,options:NutMuxOptions):Promise<void>{
  try{
    const {maxWriteBytes,signal}=options;signal?.throwIfAborted();
    if(!Number.isSafeInteger(maxWriteBytes)||maxWriteBytes<1)throw new NutError('resource-limit','Invalid NUT write budget');
    validateNutOutput(format);
    const out=new Output(output,maxWriteBytes,signal),{flags,writeIndex,sampleRate}=format,pipe=(flags&NUT_PIPE)!==0;
    const table=buildNutFrameCodes(getPcmFormat(format.codec).bytesPerSample*format.channels),msbPtsShift=1000>=sampleRate?7:14,maxPtsDistance=BigInt(sampleRate);
    await out.bytes(nutHeaderBytes(format));
    let lastSyncpointPos=BigInt(INT_MIN),lastFlags=0,lastPts=0n,maxPts:bigint|null=null,spCount=0;
    // The stream's index entries (av_add_index_entry): timestamps strictly increase, so the backward search hits the last one.
    let lastEntry:{readonly pos:bigint;readonly ts:bigint}|null=null,previousPts:bigint|null=null;
    const syncpoints:bigint[]=[],keyframePts=new Map<number,bigint>(),keyframe=(index:number)=>keyframePts.get(index)??NOPTS;
    for await(const pkt of nativePackets(packets,format,options)){
      signal?.throwIfAborted();
      const {pts,size,key}=pkt;
      if(pts<0n)throw new NutError('invalid-data',`Negative pts not supported stream 0, pts ${pts}`);
      if(pts>INT64_MAX>>1n)throw new NutError('unsupported','NUT timestamps beyond 2^62 are not implemented');
      if(previousPts!==null&&pts<=previousPts)throw new NutError('invalid-data','Application provided invalid, non monotonically increasing dts to muxer');
      previousPts=pts;
      // header_count is 8 after the header, so the repeated headers would start at 2^44 bytes.
      if(out.position>=1n<<44n)throw new NutError('unsupported','NUT repeated headers past 2^44 bytes are not implemented');
      let storeSp=key&&!(lastFlags&FLAG_KEY);
      if(BigInt(size)+30n+out.position>=lastSyncpointPos+BigInt(MAX_DISTANCE))storeSp=true;
      if(storeSp&&(!pipe||lastSyncpointPos===BigInt(INT_MIN))){
        lastPts=pts;
        const spPos=lastEntry&&lastEntry.ts<=pts?lastEntry.pos:null;
        lastSyncpointPos=out.position;
        const payload:number[]=[];putV(payload,pts);putV(payload,spPos!==null?(lastSyncpointPos-spPos)>>4n:0n);
        await out.bytes(packet(SYNCPOINT_STARTCODE,payload));
        if(writeIndex){spCount++;syncpoints.push(lastSyncpointPos);}
      }
      let codedPts=pts&((1n<<BigInt(msbPtsShift))-1n);
      if(lsb2full(lastPts,msbPtsShift,codedPts)!==pts)codedPts=pts+(1n<<BigInt(msbPtsShift));
      const head=await pkt.head(Math.min(size,4));
      const matches=(index:number)=>{const elision=ELISION_HEADERS[index]!;return size>=elision.length&&elision.every((byte,i)=>head[i]===byte);};
      let bestHeaderIdx=0,bestLength=0;
      if(size<=4096)for(let i=1;i<ELISION_HEADERS.length;i++)if(ELISION_HEADERS[i]!.length>bestLength&&matches(i)){bestHeaderIdx=i;bestLength=ELISION_HEADERS[i]!.length;}
      const needed=(code:FrameCode)=>{
        let result=0;const distance=pts-lastPts<0n?lastPts-pts:pts-lastPts;
        if(key)result|=FLAG_KEY;
        if(code.streamId!==0)result|=FLAG_STREAM_ID;
        if(Math.trunc(size/code.sizeMul))result|=FLAG_SIZE_MSB;
        if(pts-lastPts!==BigInt(code.ptsDelta))result|=FLAG_CODED_PTS;
        if(size>2*MAX_DISTANCE)result|=FLAG_CHECKSUM;
        if(distance>maxPtsDistance)result|=FLAG_CHECKSUM;
        if(code.headerIdx&&(size>4096||!matches(code.headerIdx)))result|=FLAG_HEADER_IDX;
        return result|(code.flags&FLAG_CODED);
      };
      let best=Number.MAX_SAFE_INTEGER,frameCode=-1;
      for(let i=0;i<256;i++){
        const code=table[i]!;let length=0,codeFlags=code.flags;
        if(codeFlags&FLAG_INVALID)continue;
        const neededFlags=needed(code);
        if(codeFlags&FLAG_CODED){length++;codeFlags=neededFlags;}
        if((codeFlags&neededFlags)!==neededFlags)continue;
        if((codeFlags^neededFlags)&FLAG_KEY)continue;
        if(codeFlags&FLAG_STREAM_ID)length+=varLength(0n);
        if(size%code.sizeMul!==code.sizeLsb)continue;
        if(codeFlags&FLAG_SIZE_MSB)length+=varLength(BigInt(Math.trunc(size/code.sizeMul)));
        if(codeFlags&FLAG_CHECKSUM)length+=4;
        if(codeFlags&FLAG_CODED_PTS)length+=varLength(codedPts);
        if(codeFlags&FLAG_CODED&&ELISION_HEADERS[bestHeaderIdx]!.length>ELISION_HEADERS[code.headerIdx]!.length+1)codeFlags|=FLAG_HEADER_IDX;
        if(codeFlags&FLAG_HEADER_IDX)length+=1-ELISION_HEADERS[bestHeaderIdx]!.length;
        else length-=ELISION_HEADERS[code.headerIdx]!.length;
        length*=4;
        length+=codeFlags&FLAG_CODED_PTS?0:1;
        length+=codeFlags&FLAG_CHECKSUM?0:1;
        if(length<best){best=length;frameCode=i;}
      }
      if(frameCode<0)throw new NutError('invalid-data','No NUT frame code fits the packet');
      const code=table[frameCode]!,neededFlags=needed(code);let codeFlags=code.flags,headerIdx=code.headerIdx;
      const header:number[]=[frameCode];
      if(codeFlags&FLAG_CODED){putV(header,(codeFlags^neededFlags)&~FLAG_CODED);codeFlags=neededFlags;}
      if(codeFlags&FLAG_STREAM_ID)putV(header,0);
      if(codeFlags&FLAG_CODED_PTS)putV(header,codedPts);
      if(codeFlags&FLAG_SIZE_MSB)putV(header,Math.trunc(size/code.sizeMul));
      if(codeFlags&FLAG_HEADER_IDX){headerIdx=bestHeaderIdx;putV(header,headerIdx);}
      if(codeFlags&FLAG_CHECKSUM)putBe32(header,nutCrc(0,header));
      await out.bytes(header);
      await pkt.payload(bytes=>out.raw(bytes),ELISION_HEADERS[headerIdx]!.length);
      lastFlags=codeFlags;lastPts=pts;
      if(codeFlags&FLAG_KEY&&!pipe){
        lastEntry={pos:lastSyncpointPos,ts:pts};
        // keyframe_pts is indexed by sp_count after ff_nut_add_sp incremented it, as natively.
        if(writeIndex&&spCount>0&&keyframe(spCount)===NOPTS)keyframePts.set(spCount,pts);
      }
      if(maxPts===null||maxPts<pts)maxPts=pts;
    }
    if(spCount){
      const index:number[]=[];
      putV(index,maxPts!);putV(index,spCount);
      let previous=0n;for(const position of syncpoints){putV(index,(position>>4n)-(previous>>4n));previous=position;}
      let lastKeyPts=-1n;
      for(let j=0;j<spCount;j++){
        let n=0;
        if(j&&keyframe(j)===keyframe(j-1))keyframePts.set(j,NOPTS);
        const flag=(keyframe(j)!==NOPTS?1:0)^(j+1===spCount?1:0);
        for(;j<spCount&&(keyframe(j)!==NOPTS?1:0)===flag;j++)n++;
        putV(index,1+2*flag+4*n);
        for(let k=j-n;k<=j&&k<spCount;k++){
          const value=keyframe(k);if(value===NOPTS)continue;
          if(value<=lastKeyPts)throw new NutError('invalid-data','NUT index keyframes out of order');
          putV(index,value-lastKeyPts);lastKeyPts=value;
        }
      }
      const payloadSize=index.length+8+4;
      putBe64(index,BigInt(8+payloadSize+Math.trunc((31-Math.clz32(payloadSize))/7)+1+4*(payloadSize>4096?1:0)));
      await out.bytes(packet(INDEX_STARTCODE,index));
    }
    await out.flush();
    signal?.throwIfAborted();await output.commit();
  }catch(error){
    try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'NUT output and abort failed');}
    throw error;
  }
}
