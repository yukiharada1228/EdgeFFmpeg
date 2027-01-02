// SPDX-License-Identifier: LGPL-2.1-or-later
// QuickTime (MODE_MOV) single video track layout adapted from pinned
// libavformat/movenc.c. See NOTICE-MOV-VIDEO for provenance and scope.
import type {WriteHandle} from '@edge-ffmpeg/core';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {ffmpegReferenceMuxerSoftware} from '../reference-metadata.js';

export class MovMuxError extends Error {
  constructor(readonly code:'invalid-data'|'unsupported'|'resource-budget',message:string){super(message);this.name='MovMuxError';}
}
export interface MovVideoStream {
  /** Sample-entry fourcc written byte-swapped from codec_tag, e.g. 'apch'. */
  readonly codecTag:string;
  readonly width:number;
  readonly height:number;
  /** Encoder/stream time base; every packet lasts one unit of it. */
  readonly timeBase:Rational;
  /** Stream "encoder" metadata copied into the sample-entry compressor name (31 bytes kept). */
  readonly compressorName:string;
  /** AVCodecParameters.bits_per_coded_sample; 0 writes the default depth 0x18. */
  readonly bitsPerCodedSample:number;
  /** AVFieldOrder of the codec parameters: 0 unknown (no fiel box), 1 progressive, 2 TT, 3 BB, 4 TB, 5 BT. */
  readonly fieldOrder:0|1|2|3|4|5;
}
export interface MovVideoMuxOptions {
  /** AVFMT_FLAG_BITEXACT: omit the udta software string. */
  readonly bitexact:boolean;
  /** Muxer identity for the udta software string when not bitexact. */
  readonly software?:string;
  readonly maxWriteBytes:number;
  readonly maxSamples:number;
  readonly signal?:AbortSignal;
}

const fielData=[0x0000,0x0100,0x0201,0x0206,0x0209,0x020e];
const MOV_TIMESCALE=1000n,UINT32=0xffffffffn,INT32_MAX=0x7fffffffn;
const ascii=(text:string)=>Uint8Array.from(text,c=>c.charCodeAt(0));
function concat(parts:readonly Uint8Array[]):Uint8Array{const size=parts.reduce((sum,part)=>sum+part.length,0),out=new Uint8Array(size);let at=0;for(const part of parts){out.set(part,at);at+=part.length;}return out;}
function u32(value:number|bigint):Uint8Array{const n=BigInt(value);if(n<0n||n>UINT32)throw new MovMuxError('unsupported','MOV field exceeds 32 bits');const out=new Uint8Array(4);new DataView(out.buffer).setUint32(0,Number(n));return out;}
function u16(value:number):Uint8Array{return Uint8Array.of((value>>8)&255,value&255);}
function box(type:string,...parts:Uint8Array[]):Uint8Array{const body=concat(parts);return concat([u32(body.length+8),ascii(type),body]);}
/** write_matrix(1, 0, 0, 1, 0, 0). */
const identityMatrix=()=>concat([u32(0x10000),u32(0),u32(0),u32(0),u32(0x10000),u32(0),u32(0),u32(0),u32(0x40000000)]);
/** av_rescale_rnd(a, b, c, AV_ROUND_UP) for non-negative operands. */
const rescaleUp=(a:bigint,b:bigint,c:bigint)=>(a*b+c-1n)/c;

/** Chunk assignment from build_chunks: contiguous samples merge while a chunk stays below 1 MiB. */
export function movChunkPlan(sizes:readonly number[]):{readonly chunkOffsets:readonly bigint[];readonly samplesPerChunk:readonly number[]}{
  const chunkOffsets:bigint[]=[],samplesPerChunk:number[]=[];let position=0n,chunkSize=0n;
  for(const [index,size] of sizes.entries()){
    if(index>0&&chunkSize+BigInt(size)<1n<<20n){chunkSize+=BigInt(size);samplesPerChunk[samplesPerChunk.length-1]!++;}
    else{chunkOffsets.push(position);samplesPerChunk.push(1);chunkSize=BigInt(size);}
    position+=BigInt(size);
  }
  return {chunkOffsets,samplesPerChunk};
}

/** The complete moov box for the planned samples (exported for layout tests). */
export function buildMovVideoMoov(stream:MovVideoStream,sizes:readonly number[],dataOffset:bigint,options:Pick<MovVideoMuxOptions,'bitexact'|'software'>):Uint8Array{
  const {num,den}=stream.timeBase;
  if(typeof num!=='bigint'||typeof den!=='bigint'||num<1n||den<1n)throw new MovMuxError('invalid-data','Invalid MOV stream time base');
  let timescale=den,delta=num;while(timescale<10000n){timescale*=2n;delta*=2n;}
  if(timescale>UINT32)throw new MovMuxError('unsupported','MOV track timescale exceeds 32 bits');
  // mov_init: av_gcd_q over the stream time bases (one stream: its reduced denominator, INT_MAX bounded), at least MOV_TIMESCALE.
  const movieTimescale=den<2147483647n&&den>MOV_TIMESCALE?den:MOV_TIMESCALE;
  const count=BigInt(sizes.length),trackDuration=count*delta,movieDuration=rescaleUp(trackDuration,movieTimescale,timescale);
  // Version-1 (64-bit) duration boxes are outside the implemented layout.
  if(trackDuration>=INT32_MAX||movieDuration>=INT32_MAX||delta>INT32_MAX)throw new MovMuxError('unsupported','MOV track duration requires 64-bit boxes');
  const mvhd=box('mvhd',u32(0),u32(0),u32(0),u32(movieTimescale),u32(movieDuration),u32(0x10000),u16(0x100),new Uint8Array(10),identityMatrix(),new Uint8Array(24),u32(2));
  const parts=[mvhd];
  if(sizes.length>0){
    const tag=ascii(stream.codecTag);if(tag.length!==4||/[^\x20-\x7e]/.test(stream.codecTag))throw new MovMuxError('invalid-data','Invalid MOV codec tag');
    if(!Number.isSafeInteger(stream.width)||!Number.isSafeInteger(stream.height)||stream.width<1||stream.height<1||stream.width>65535||stream.height>65535)throw new MovMuxError('unsupported','Resolution too large for mov');
    if(!Number.isSafeInteger(stream.bitsPerCodedSample)||stream.bitsPerCodedSample<0||stream.bitsPerCodedSample>0xffff)throw new MovMuxError('invalid-data','Invalid MOV coded sample depth');
    const tkhd=box('tkhd',u32(3),u32(0),u32(0),u32(1),u32(0),u32(movieDuration),u32(0),u32(0),u16(0),u16(0),u16(0),u16(0),identityMatrix(),u32(stream.width*0x10000),u32(stream.height*0x10000));
    const edts=box('edts',box('elst',u32(0),u32(1),u32(movieDuration),u32(0),u32(0x10000)));
    const mdhd=box('mdhd',u32(0),u32(0),u32(0),u32(timescale),u32(trackDuration),u16(32767),u16(0));
    const hdlr=(handler:string,type:string,name:string)=>box('hdlr',u32(0),ascii(handler),ascii(type),u32(0),u32(0),u32(0),Uint8Array.of(name.length),ascii(name));
    const vmhd=box('vmhd',u32(1),new Uint8Array(8)),dinf=box('dinf',box('dref',u32(0),u32(1),box('url ',u32(1))));
    if(!Number.isInteger(stream.fieldOrder)||stream.fieldOrder<0||stream.fieldOrder>5)throw new MovMuxError('invalid-data','Invalid MOV field order');
    const name=new TextEncoder().encode(stream.compressorName).subarray(0,31),compressor=new Uint8Array(32);compressor[0]=name.length;compressor.set(name,1);
    const entry=box(stream.codecTag,new Uint8Array(6),u16(1),u16(0),u16(0),ascii('FFMP'),u32(0x200),u32(0x200),u16(stream.width),u16(stream.height),u32(0x480000),u32(0x480000),u32(0),u16(1),compressor,u16(stream.bitsPerCodedSample||0x18),u16(0xffff),
      // mov_write_fiel_tag: written for every known field order.
      ...(stream.fieldOrder===0?[]:[box('fiel',u16(fielData[stream.fieldOrder]!))]));
    const stsd=box('stsd',u32(0),u32(1),entry);
    const stts=box('stts',u32(0),u32(1),u32(count),u32(delta));
    const {chunkOffsets,samplesPerChunk}=movChunkPlan(sizes),stscEntries:Uint8Array[]=[];let previous=-1;
    for(const [index,samples] of samplesPerChunk.entries())if(samples!==previous){stscEntries.push(u32(index+1),u32(samples),u32(1));previous=samples;}
    const stsc=box('stsc',u32(0),u32(stscEntries.length/3),...stscEntries);
    const equal=sizes.every(size=>size===sizes[0]);
    const stsz=equal?box('stsz',u32(0),u32(Math.max(1,sizes[0]!)),u32(count)):box('stsz',u32(0),u32(0),u32(count),...sizes.map(size=>u32(size)));
    const lastChunk=chunkOffsets[chunkOffsets.length-1]!+dataOffset;if(lastChunk>UINT32)throw new MovMuxError('unsupported','MOV co64 chunk offsets are not implemented');
    const stco=box('stco',u32(0),u32(chunkOffsets.length),...chunkOffsets.map(offset=>u32(offset+dataOffset)));
    const stbl=box('stbl',stsd,stts,stsc,stsz,stco);
    const minf=box('minf',vmhd,hdlr('dhlr','url ','DataHandler'),dinf,stbl);
    const mdia=box('mdia',mdhd,hdlr('mhlr','vide','VideoHandler'),minf);
    parts.push(box('trak',tkhd,edts,mdia));
  }
  if(!options.bitexact){const software=ascii(options.software??ffmpegReferenceMuxerSoftware);parts.push(box('udta',box('\xa9swr',u16(software.length),u16(0x55c4),software)));}
  return box('moov',...parts);
}

/**
 * Finite MOV output for one video stream whose packet sizes are planned in advance
 * (the WriteHandle is sequential, so the mdat size precedes the payload). Packets
 * must carry pts = dts = index and duration 1 in the stream time base, as keyframes.
 */
export async function muxMovVideo(output:WriteHandle,stream:MovVideoStream,sampleSizes:readonly number[],packets:AsyncIterable<MediaPacket>,options:MovVideoMuxOptions):Promise<void>{
  try{
    const settings={...options},signal=settings.signal;signal?.throwIfAborted();
    for(const key of ['maxWriteBytes','maxSamples'] as const)if(!Number.isSafeInteger(settings[key])||settings[key]<1||settings[key]>0x7fffffff)throw new MovMuxError('resource-budget','Invalid MOV mux '+key);
    const sizes=[...sampleSizes];if(sizes.length>settings.maxSamples)throw new MovMuxError('resource-budget','MOV mux sample budget');
    let media=0n;for(const size of sizes){if(!Number.isSafeInteger(size)||size<1||size>0xffffffff)throw new MovMuxError('invalid-data','Invalid MOV sample size');media+=BigInt(size);}
    const header=concat([box('ftyp',ascii('qt  '),u32(0x200),ascii('qt  ')),box('wide')]),dataOffset=BigInt(header.length)+8n;
    if(media+8n>UINT32)throw new MovMuxError('unsupported','64-bit MOV mdat sizes are not implemented');
    const moov=buildMovVideoMoov(stream,sizes,dataOffset,settings);
    const timeBase={...stream.timeBase};
    async function write(data:Uint8Array){for(let at=0;at<data.length;at+=settings.maxWriteBytes){signal?.throwIfAborted();await output.write(data.subarray(at,at+settings.maxWriteBytes));signal?.throwIfAborted();}}
    await write(concat([header,u32(media+8n),ascii('mdat')]));
    let index=0;
    for await(const packet of packets){
      signal?.throwIfAborted();const expected=sizes[index];
      if(expected===undefined)throw new MovMuxError('invalid-data','Excess MOV mux packet');
      const at=BigInt(index);
      if(packet.streamIndex!==0||packet.data.length!==expected||packet.timeBase.num!==timeBase.num||packet.timeBase.den!==timeBase.den||packet.pts!==at||packet.dts!==at||packet.duration!==1n||(packet.flags&1)!==1)throw new MovMuxError('invalid-data','MOV mux packet does not match the sample plan');
      await write(packet.data);index++;
    }
    if(index!==sizes.length)throw new MovMuxError('invalid-data','Missing MOV mux packets');
    await write(moov);signal?.throwIfAborted();await output.commit();
  }catch(error){try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'MOV mux failed and output abort failed');}throw error;}
}
