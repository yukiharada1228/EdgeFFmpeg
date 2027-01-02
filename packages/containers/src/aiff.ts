import type {ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import type {MediaPacket,PcmCodec} from '@edge-ffmpeg/avutil';
import {openRawPcm,muxRawPcm} from './raw-pcm.js';
import type {RawPcmInfo} from './raw-pcm.js';
import {cafChanPayload} from './caf.js';
export type AiffCodec=Extract<PcmCodec,'pcm_s8'|'pcm_s16be'|'pcm_s24be'|'pcm_s32be'|'pcm_s16le'|'pcm_f32be'|'pcm_f64be'|'pcm_alaw'|'pcm_mulaw'>;
export class AiffError extends Error {constructor(readonly code:'invalid-data'|'unsupported'|'resource-limit',message:string){super(message);}}
export interface AiffOptions {readonly maxReadBytes:number;readonly maxChunks?:number;readonly signal?:AbortSignal}
export interface AiffInfo extends RawPcmInfo {readonly container:'aiff'|'aifc';readonly defaultPacketSamples:bigint;/** True when aiffdec exports global metadata (NAME/AUTH/(c) /ANNO/ID3 chunks). */readonly metadata?:boolean}
export interface AiffInput {readonly info:AiffInfo;packets(startSample?:bigint,maxPacketBytes?:number):AsyncIterable<MediaPacket>}
export interface AiffOutputFormat {readonly codec:AiffCodec;readonly sampleRate:number;readonly channels:number;readonly channelMask?:number|null}
export interface AiffMuxOptions {readonly sampleCount:bigint;readonly maxWriteBytes:number;readonly signal?:AbortSignal}
const encodings:Record<AiffCodec,{bits:number;tag:string}>={pcm_s8:{bits:8,tag:'NONE'},pcm_s16be:{bits:16,tag:'NONE'},pcm_s24be:{bits:24,tag:'NONE'},pcm_s32be:{bits:32,tag:'NONE'},pcm_s16le:{bits:16,tag:'sowt'},pcm_f32be:{bits:32,tag:'fl32'},pcm_f64be:{bits:64,tag:'fl64'},pcm_alaw:{bits:8,tag:'alaw'},pcm_mulaw:{bits:8,tag:'ulaw'}};
export function supportsAiffCodec(codec:string):codec is AiffCodec{return Object.hasOwn(encodings,codec);}
const fourcc=(data:Uint8Array,offset=0)=>String.fromCharCode(...data.subarray(offset,offset+4));
function rate80(data:Uint8Array,offset:number):number{
  const view=new DataView(data.buffer,data.byteOffset,data.byteLength),word=view.getUint16(offset,false),exponent=word-16383,mantissa=view.getBigUint64(offset+2,false);
  if(word&0x8000||exponent<0||exponent>30||!(mantissa&(1n<<63n)))throw new AiffError('unsupported','Unsupported AIFF sample rate');
  const shift=BigInt(63-exponent),rate=mantissa>>shift;
  if((rate<<shift)!==mantissa||rate<1n||rate>2147483647n)throw new AiffError('unsupported','AIFF currently requires an exact positive integer sample rate');
  return Number(rate);
}
function codecFor(tag:string,bits:number):AiffCodec{
  if(tag==='NONE'||tag==='twos'){
    const names:Record<number,AiffCodec>={8:'pcm_s8',16:'pcm_s16be',24:'pcm_s24be',32:'pcm_s32be'};
    if(Object.hasOwn(names,bits))return names[bits]!;
  }
  for(const [codec,spec]of Object.entries(encodings))if(spec.tag===tag&&spec.bits===bits)return codec as AiffCodec;
  throw new AiffError('unsupported',`Unsupported AIFF encoding: ${tag}/${bits}`);
}
function bitCount(mask:number){let count=0;for(let bits=mask>>>0;bits;bits=(bits&(bits-1))>>>0)count++;return count;}
/** Finite AIFF/AIFC parser. Unknown chunks are skipped by range, never loaded. */
export async function openAiff(input:ReadHandle,options:AiffOptions):Promise<AiffInput>{
  const {maxReadBytes,signal}=options,maxChunks=options.maxChunks??4096;
  if(!Number.isSafeInteger(maxReadBytes)||maxReadBytes<1||!Number.isSafeInteger(maxChunks)||maxChunks<1)throw new AiffError('resource-limit','Invalid AIFF read limits');
  const read=async(offset:bigint,length:number)=>{
    signal?.throwIfAborted();if(offset<0n||offset+BigInt(length)>input.size)throw new AiffError('invalid-data','AIFF read outside input');
    const data=new Uint8Array(length);let filled=0;
    while(filled<length){const requested=Math.min(length-filled,maxReadBytes),chunk=await input.readAt(offset+BigInt(filled),requested,signal);signal?.throwIfAborted();if(!chunk.length||chunk.length>requested)throw new AiffError('invalid-data','Unexpected AIFF read length');data.set(chunk,filled);filled+=chunk.length;}
    return data;
  };
  const header=await read(0n,12),kind=fourcc(header,8),size=new DataView(header.buffer).getUint32(4,false);
  if(fourcc(header)!=='FORM')throw new AiffError('invalid-data','Expected AIFF FORM');
  if(kind!=='AIFF'&&kind!=='AIFC')throw new AiffError('unsupported','Unsupported IFF FORM type');
  if(size===0xffffffff)throw new AiffError('unsupported','Unknown AIFF FORM size');
  const end=BigInt(size)+8n;if(end<12n||end>input.size)throw new AiffError('invalid-data','Invalid AIFF FORM size');
  let common:{codec:AiffCodec;channels:number;sampleRate:number;samples:bigint}|undefined,sound:{offset:bigint;bytes:bigint}|undefined,mask:number|null=null,layoutSeen=false,versionSeen=false,tags=false,position=12n,chunks=0;
  while(position<end){
    if(++chunks>maxChunks)throw new AiffError('resource-limit','AIFF chunk count exceeds limit');
    if(end-position<8n)throw new AiffError('invalid-data','Truncated AIFF chunk header');
    const chunk=await read(position,8),length=new DataView(chunk.buffer).getUint32(4,false),payload=position+8n,next=payload+BigInt(length)+BigInt(length&1),tag=fourcc(chunk);
    if(next>end)throw new AiffError('invalid-data','AIFF chunk exceeds FORM bounds');
    if(tag==='COMM'){
      if(common||length<(kind==='AIFF'?18:22))throw new AiffError('invalid-data','Invalid or duplicate AIFF COMM');
      const data=await read(payload,kind==='AIFF'?18:22),view=new DataView(data.buffer),channels=view.getUint16(0,false),samples=BigInt(view.getUint32(2,false)),bits=view.getUint16(6,false),codec=codecFor(kind==='AIFF'?'NONE':fourcc(data,18),bits);
      if(channels<1)throw new AiffError('invalid-data','Invalid AIFF channel count');
      common={codec,channels,samples,sampleRate:rate80(data,8)};
    }else if(tag==='SSND'){
      if(sound||!common||length<8)throw new AiffError('invalid-data','Invalid AIFF sound chunk/order');
      const data=await read(payload,8),view=new DataView(data.buffer),offset=view.getUint32(0,false),block=view.getUint32(4,false);
      if(block!==0)throw new AiffError('unsupported','Blocked AIFF sound data is not implemented');
      if(offset>length-8)throw new AiffError('invalid-data','AIFF sound offset exceeds chunk');
      sound={offset:payload+8n+BigInt(offset),bytes:BigInt(length-8-offset)};
    }else if(tag==='FVER'&&kind==='AIFC'){
      if(versionSeen||length!==4)throw new AiffError('invalid-data','Invalid AIFF version chunk');
      const version=await read(payload,4);if(new DataView(version.buffer).getUint32(0,false)!==0xa2805140)throw new AiffError('unsupported','Unsupported AIFC version');versionSeen=true;
    }else if(tag==='CHAN'){
      if(layoutSeen||length<12)throw new AiffError('invalid-data','Invalid AIFF channel layout');layoutSeen=true;
      const data=await read(payload,12),view=new DataView(data.buffer),layout=view.getUint32(0,false),bitmap=view.getUint32(4,false),descriptions=view.getUint32(8,false);
      const named:Record<number,number>={0x850003:0xb,0x730004:0x107,0x750005:0x607,0x790006:0x60f};
      if(descriptions!==0)throw new AiffError('unsupported','AIFF channel descriptions are not implemented');
      mask=layout===0x10000?bitmap:named[layout]??null;
      if(mask===null||mask===0)throw new AiffError('unsupported','Unsupported AIFF channel ordering');
    }
    // aiffdec get_meta stores NAME/AUTH/(c) /ANNO as title/author/copyright/comment (even when empty) and reads ID3
    // chunks into s->metadata: global metadata the AIFF, AU and Matroska muxers would write.
    else if(['NAME','AUTH','(c) ','ANNO','ID3 '].includes(tag))tags=true;
    position=next;
  }
  if(!common||!sound)throw new AiffError('invalid-data','Missing AIFF COMM or SSND');
  if(kind==='AIFC'&&!versionSeen)throw new AiffError('unsupported','AIFC version chunk is required by this profile');
  const blockAlign=common.channels*(encodings[common.codec].bits/8),expected=common.samples*BigInt(blockAlign);
  if(sound.bytes!==expected)throw new AiffError('invalid-data','AIFF sample count does not match sound bytes');
  if(mask!==null&&bitCount(mask)!==common.channels)throw new AiffError('unsupported','AIFF channel layout/count mismatch');
  if(blockAlign>4096)throw new AiffError('unsupported','AIFF sample frame exceeds native packet profile');
  const offset=sound.offset,raw=await openRawPcm({size:expected,readAt:(position,length,abort)=>input.readAt(offset+position,length,abort)},{codec:common.codec,channels:common.channels,sampleRate:common.sampleRate,channelMask:mask,maxReadBytes,...(signal?{signal}:{})});
  const info:AiffInfo=Object.freeze({...raw.info,dataOffset:offset,container:kind==='AIFF'?'aiff':'aifc',defaultPacketSamples:BigInt(Math.floor(4096/blockAlign)),...(tags?{metadata:true}:{})});
  return Object.freeze({info,packets:raw.packets});
}
function outputHeader(format:AiffOutputFormat,samples:bigint){
  if(!supportsAiffCodec(format.codec))throw new AiffError('unsupported','Unsupported AIFF output codec');
  const {channels,sampleRate}=format,spec=encodings[format.codec],mask=format.channelMask??0;
  if(!Number.isInteger(channels)||channels<1||channels>65535||!Number.isInteger(sampleRate)||sampleRate<1||sampleRate>2147483647||samples<0n||samples>0xffffffffn||!Number.isInteger(mask)||mask<0||mask>0xffffffff)throw new AiffError('invalid-data','Invalid AIFF output parameters');
  if(channels*spec.bits/8>4096)throw new AiffError('unsupported','AIFF output sample frame exceeds native packet profile');
  if(mask&&bitCount(mask)!==channels)throw new AiffError('unsupported','AIFF output layout/count mismatch');
  // aiffenc.c writes CHAN only for a native-order layout of more than two channels.
  const layout=mask!==0&&channels>2,compressed=spec.tag!=='NONE',fmtSize=compressed?24:18,headerSize=12+(compressed?12:0)+8+fmtSize+(layout?20:0)+16;
  const dataBytes=samples*BigInt(channels*spec.bits/8),formSize=BigInt(headerSize-8)+dataBytes+(dataBytes&1n);
  if(formSize>=0xffffffffn||dataBytes+8n>=0xffffffffn)throw new AiffError('unsupported','AIFF output exceeds 32-bit FORM size');
  const bytes=new Uint8Array(headerSize),view=new DataView(bytes.buffer),text=(value:string,offset:number)=>{for(let i=0;i<value.length;i++)bytes[offset+i]=value.charCodeAt(i);};
  text('FORM',0);view.setUint32(4,Number(formSize),false);text(compressed?'AIFC':'AIFF',8);let offset=12;
  if(compressed){text('FVER',offset);view.setUint32(offset+4,4,false);view.setUint32(offset+8,0xa2805140,false);offset+=12;}
  text('COMM',offset);view.setUint32(offset+4,fmtSize,false);view.setUint16(offset+8,channels,false);view.setUint32(offset+10,Number(samples),false);view.setUint16(offset+14,spec.bits,false);
  const exponent=BigInt(sampleRate).toString(2).length-1;view.setUint16(offset+16,16383+exponent,false);view.setBigUint64(offset+18,BigInt(sampleRate)<<BigInt(63-exponent),false);
  if(compressed)text(spec.tag,offset+26);offset+=8+fmtSize;
  // ff_mov_write_chan: the isom.c mov_channel_layout tag of the mask (5.1 is kCAFChannelLayoutTag_MPEG_5_1_A), else the bitmap form.
  if(layout){text('CHAN',offset);view.setUint32(offset+4,12,false);bytes.set(cafChanPayload(BigInt(mask)),offset+8);offset+=20;}
  text('SSND',offset);view.setUint32(offset+4,Number(dataBytes+8n),false);
  return {bytes,dataBytes};
}
/** Validation available before opening an output transaction. */
export function validateAiffOutput(format:AiffOutputFormat,samples:bigint):void{outputHeader(format,samples);}
/** Known-size sequential AIFF/AIFC output; raw packet validation owns the transaction. */
export async function muxAiff(output:WriteHandle,format:AiffOutputFormat,packets:AsyncIterable<MediaPacket>,options:AiffMuxOptions):Promise<void>{
  let abortAttempted=false;
  try{
    const stable={...format},{bytes,dataBytes}=outputHeader(stable,options.sampleCount),{maxWriteBytes,signal}=options;
    if(!Number.isSafeInteger(maxWriteBytes)||maxWriteBytes<1)throw new AiffError('resource-limit','Invalid AIFF write budget');
    for(let offset=0;offset<bytes.length;offset+=maxWriteBytes){signal?.throwIfAborted();await output.write(bytes.subarray(offset,offset+maxWriteBytes));}
    await muxRawPcm({write:chunk=>output.write(chunk),async commit(){signal?.throwIfAborted();if(dataBytes&1n){await output.write(new Uint8Array(1));signal?.throwIfAborted();}await output.commit();},async abort(reason){abortAttempted=true;await output.abort(reason);}},stable,packets,options);
  }catch(error){if(!abortAttempted)try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'AIFF output and abort failed');}throw error;}
}

/** aiffenc.c for adpcm_ima_qt ('ima4', AIFF-C): block_align 34 * channels bytes per 64-sample packet, one packet per block. */
export interface AiffImaQtOutputFormat {readonly channels:number;readonly sampleRate:number;readonly blockAlign:number;readonly frameSize:number}
function imaQtHeader(format:AiffImaQtOutputFormat,samples:bigint){
  const {channels,sampleRate,blockAlign,frameSize}=format;
  if((channels!==1&&channels!==2)||!Number.isInteger(sampleRate)||sampleRate<1||sampleRate>2147483647||blockAlign!==34*channels||frameSize!==64||typeof samples!=='bigint'||samples<0n)throw new AiffError('invalid-data','Invalid AIFF adpcm_ima_qt output parameters');
  // aiff_write_header (aifc): FORM/AIFC, FVER, COMM of 24 bytes (channels, the block count aiff_write_trailer patches in as
  // (data_size - ssnd - 12) / block_align, bits_per_coded_sample 4, the 80-bit rate, the 'ima4' tag and an empty Pascal
  // name), then SSND with zero offset and block size. No metadata chunks (the PCM route carries none) and no ID3 trailer.
  const blocks=(samples+63n)/64n,dataBytes=blocks*BigInt(blockAlign),headerSize=12+12+8+24+16,formSize=BigInt(headerSize-8)+dataBytes;
  if(formSize>=0xffffffffn||blocks>0xffffffffn)throw new AiffError('unsupported','AIFF output exceeds 32-bit FORM size');
  const bytes=new Uint8Array(headerSize),view=new DataView(bytes.buffer),text=(value:string,offset:number)=>{for(let i=0;i<value.length;i++)bytes[offset+i]=value.charCodeAt(i);};
  text('FORM',0);view.setUint32(4,Number(formSize),false);text('AIFC',8);
  text('FVER',12);view.setUint32(16,4,false);view.setUint32(20,0xa2805140,false);
  text('COMM',24);view.setUint32(28,24,false);view.setUint16(32,channels,false);view.setUint32(34,Number(blocks),false);view.setUint16(38,4,false);
  const exponent=BigInt(sampleRate).toString(2).length-1;view.setUint16(40,16383+exponent,false);view.setBigUint64(42,BigInt(sampleRate)<<BigInt(63-exponent),false);
  text('ima4',50);
  text('SSND',56);view.setUint32(60,Number(dataBytes+8n),false);
  return {bytes,blocks};
}
export function validateAiffImaQtOutput(format:AiffImaQtOutputFormat,samples:bigint):void{imaQtHeader(format,samples);}
/** Known-size sequential AIFF-C adpcm_ima_qt output; every packet must be one block_align block. Owns the transaction. */
export async function muxAiffImaQt(output:WriteHandle,format:AiffImaQtOutputFormat,packets:AsyncIterable<MediaPacket>,options:AiffMuxOptions):Promise<void>{
  try{
    const {bytes,blocks}=imaQtHeader({...format},options.sampleCount),{maxWriteBytes,signal}=options;
    if(!Number.isSafeInteger(maxWriteBytes)||maxWriteBytes<1)throw new AiffError('resource-limit','Invalid AIFF write budget');
    const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=maxWriteBytes){signal?.throwIfAborted();await output.write(data.subarray(at,at+maxWriteBytes));}};
    await write(bytes);
    let count=0n;
    for await(const packet of packets){
      signal?.throwIfAborted();
      if(packet.streamIndex!==0||packet.data.length!==format.blockAlign||count>=blocks)throw new AiffError('invalid-data','Invalid AIFF adpcm_ima_qt packet');
      await write(packet.data);count++;
    }
    if(count!==blocks)throw new AiffError('invalid-data','AIFF adpcm_ima_qt packet count differs from the planned block count');
    signal?.throwIfAborted();await output.commit();
  }catch(error){try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'AIFF output and abort failed');}throw error;}
}

/** AIFF-C 'ima4' input as aiffdec.c reads it: block_align 34 * channels, one block per packet (aiff_read_packet), 64 samples each. */
export interface AiffImaQtInfo {
  readonly channels:number;readonly sampleRate:number;readonly blockAlign:number;
  /** COMM numSampleFrames (the block count for ima4). */
  readonly frames:bigint;
  readonly dataOffset:bigint;readonly dataBytes:bigint;
  /** NAME/AUTH/copyright/ANNO/ID3 chunks: global metadata aiffdec exports. */
  readonly metadata:boolean;
}
const AIFF_META_CHUNKS=['NAME','AUTH','(c) ','ANNO','ID3 '];
/**
 * The AIFF-C header when its COMM compression type is 'ima4' (mono or stereo, exact integer rate, FVER version 1); null
 * for any other FORM, so the PCM AIFF reader keeps every other file.
 */
export async function openAiffImaQt(input:ReadHandle,options:AiffOptions):Promise<AiffImaQtInfo|null>{
  const {maxReadBytes,signal}=options,maxChunks=options.maxChunks??4096;
  if(!Number.isSafeInteger(maxReadBytes)||maxReadBytes<1)throw new AiffError('resource-limit','Invalid AIFF read limits');
  const read=async(offset:bigint,length:number)=>{
    signal?.throwIfAborted();if(offset<0n||offset+BigInt(length)>input.size)throw new AiffError('invalid-data','AIFF read outside input');
    const data=new Uint8Array(length);let filled=0;
    while(filled<length){const requested=Math.min(length-filled,maxReadBytes),chunk=await input.readAt(offset+BigInt(filled),requested,signal);signal?.throwIfAborted();if(!chunk.length||chunk.length>requested)throw new AiffError('invalid-data','Unexpected AIFF read length');data.set(chunk,filled);filled+=chunk.length;}
    return data;
  };
  if(input.size<12n)return null;
  const header=await read(0n,12);
  if(fourcc(header)!=='FORM'||fourcc(header,8)!=='AIFC')return null;
  const size=new DataView(header.buffer).getUint32(4,false),end=BigInt(size)+8n;
  if(size===0xffffffff||end<12n||end>input.size)return null;
  let common:{channels:number;sampleRate:number;frames:bigint}|undefined,sound:{offset:bigint;bytes:bigint}|undefined,version=false,metadata=false,position=12n,chunks=0;
  while(position+8n<=end){
    if(++chunks>maxChunks)throw new AiffError('resource-limit','AIFF chunk count exceeds limit');
    const chunk=await read(position,8),length=new DataView(chunk.buffer).getUint32(4,false),payload=position+8n,next=payload+BigInt(length)+BigInt(length&1),tag=fourcc(chunk);
    if(next>end)throw new AiffError('invalid-data','AIFF chunk exceeds FORM bounds');
    if(tag==='COMM'){
      if(common||length<22)throw new AiffError('invalid-data','Invalid or duplicate AIFF COMM');
      const data=await read(payload,22);
      if(fourcc(data,18)!=='ima4')return null;
      const view=new DataView(data.buffer),channels=view.getUint16(0,false);
      if(channels!==1&&channels!==2)throw new AiffError('unsupported',`AIFF-C ima4 with ${channels} channels is not supported (the adpcm_ima_qt decoder takes one or two)`);
      common={channels,frames:BigInt(view.getUint32(2,false)),sampleRate:rate80(data,8)};
    }else if(tag==='SSND'){
      if(sound||length<8)throw new AiffError('invalid-data','Invalid AIFF sound chunk');
      const data=await read(payload,8),offset=new DataView(data.buffer).getUint32(0,false);
      if(offset>length-8)throw new AiffError('invalid-data','AIFF sound offset exceeds chunk');
      sound={offset:payload+8n+BigInt(offset),bytes:BigInt(length-8-offset)};
    }else if(tag==='FVER'){
      if(length!==4)throw new AiffError('invalid-data','Invalid AIFF version chunk');
      const data=await read(payload,4);if(new DataView(data.buffer).getUint32(0,false)!==0xa2805140)throw new AiffError('unsupported','Unsupported AIFC version');version=true;
    }else if(tag==='CHAN'||tag==='wave')throw new AiffError('unsupported',`AIFF-C ima4 with a ${tag} chunk is not implemented`);
    else if(AIFF_META_CHUNKS.includes(tag))metadata=true;
    position=next;
  }
  if(!common)return null;
  if(!version)throw new AiffError('unsupported','AIFC version chunk is required by this profile');
  if(!sound)throw new AiffError('invalid-data','Missing AIFF SSND');
  const blockAlign=34*common.channels;
  if(sound.bytes%BigInt(blockAlign)!==0n)throw new AiffError('unsupported','AIFF-C ima4 sound data ending inside a block (a short last packet the decoder rejects) is not implemented');
  return Object.freeze({channels:common.channels,sampleRate:common.sampleRate,blockAlign,frames:common.frames,dataOffset:sound.offset,dataBytes:sound.bytes,metadata});
}
