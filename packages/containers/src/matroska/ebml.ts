// SPDX-License-Identifier: LGPL-2.1-or-later
// EBML reading of pinned FFmpeg 9.0.2 libavformat/matroskadec.c (ebml_read_num, ebml_read_length, ebml_read_uint,
// ebml_read_sint, ebml_read_float, ebml_read_ascii, ebml_read_binary and the max_lengths table of ebml_parse_elem)
// and the element IDs of libavformat/matroska.h. See ../../NOTICE-MATROSKA-DEMUX.
import type {ReadHandle} from '@edge-ffmpeg/core';

export class MatroskaDemuxError extends Error {constructor(readonly code:'invalid-data'|'unsupported'|'resource-limit',message:string){super(message);}}
export const invalid=(message:string):never=>{throw new MatroskaDemuxError('invalid-data',message);};
export const refuse=(message:string):never=>{throw new MatroskaDemuxError('unsupported',message);};

/** matroska.h element IDs (the marker bit kept, as ebml_read_num(..., 4, &id, 0) | 1 << 7 * length yields them). */
export const ID=Object.freeze({
  HEADER:0x1A45DFA3,EBMLVERSION:0x4286,EBMLREADVERSION:0x42F7,EBMLMAXIDLENGTH:0x42F2,EBMLMAXSIZELENGTH:0x42F3,DOCTYPE:0x4282,DOCTYPEVERSION:0x4287,DOCTYPEREADVERSION:0x4285,
  VOID:0xEC,CRC32:0xBF,
  SEGMENT:0x18538067,INFO:0x1549A966,TRACKS:0x1654AE6B,CUES:0x1C53BB6B,TAGS:0x1254C367,SEEKHEAD:0x114D9B74,ATTACHMENTS:0x1941A469,CLUSTER:0x1F43B675,CHAPTERS:0x1043A770,
  TIMECODESCALE:0x2AD7B1,DURATION:0x4489,TITLE:0x7BA9,WRITINGAPP:0x5741,MUXINGAPP:0x4D80,DATEUTC:0x4461,SEGMENTUID:0x73A4,
  TRACKENTRY:0xAE,TRACKNUMBER:0xD7,TRACKUID:0x73C5,TRACKTYPE:0x83,TRACKVIDEO:0xE0,TRACKAUDIO:0xE1,TRACKOPERATION:0xE2,
  CODECID:0x86,CODECPRIVATE:0x63A2,CODECNAME:0x258688,CODECINFOURL:0x3B4040,CODECDOWNLOADURL:0x26B240,CODECDECODEALL:0xAA,CODECDELAY:0x56AA,SEEKPREROLL:0x56BB,
  TRACKNAME:0x536E,TRACKLANGUAGE:0x22B59C,TRACKFLAGENABLED:0xB9,TRACKFLAGDEFAULT:0x88,TRACKFLAGFORCED:0x55AA,TRACKFLAGHEARINGIMPAIRED:0x55AB,TRACKFLAGVISUALIMPAIRED:0x55AC,
  TRACKFLAGTEXTDESCRIPTIONS:0x55AD,TRACKFLAGORIGINAL:0x55AE,TRACKFLAGCOMMENTARY:0x55AF,TRACKFLAGLACING:0x9C,TRACKMINCACHE:0x6DE7,TRACKMAXCACHE:0x6DF8,
  TRACKDEFAULTDURATION:0x23E383,TRACKCONTENTENCODINGS:0x6D80,TRACKCONTENTENCODING:0x6240,TRACKTIMECODESCALE:0x23314F,TRACKMAXBLKADDID:0x55EE,TRACKBLKADDMAPPING:0x41E4,
  VIDEOFRAMERATE:0x2383E3,VIDEODISPLAYWIDTH:0x54B0,VIDEODISPLAYHEIGHT:0x54BA,VIDEOPIXELWIDTH:0xB0,VIDEOPIXELHEIGHT:0xBA,VIDEOPIXELCROPB:0x54AA,VIDEOPIXELCROPT:0x54BB,
  VIDEOPIXELCROPL:0x54CC,VIDEOPIXELCROPR:0x54DD,VIDEODISPLAYUNIT:0x54B2,VIDEOFLAGINTERLACED:0x9A,VIDEOFIELDORDER:0x9D,VIDEOSTEREOMODE:0x53B8,VIDEOALPHAMODE:0x53C0,
  VIDEOASPECTRATIO:0x54B3,VIDEOCOLORSPACE:0x2EB524,VIDEOCOLOR:0x55B0,VIDEOPROJECTION:0x7670,
  VIDEOCOLORMATRIXCOEFF:0x55B1,VIDEOCOLORBITSPERCHANNEL:0x55B2,VIDEOCOLORCHROMASUBHORZ:0x55B3,VIDEOCOLORCHROMASUBVERT:0x55B4,VIDEOCOLORCBSUBHORZ:0x55B5,VIDEOCOLORCBSUBVERT:0x55B6,
  VIDEOCOLORCHROMASITINGHORZ:0x55B7,VIDEOCOLORCHROMASITINGVERT:0x55B8,VIDEOCOLORRANGE:0x55B9,VIDEOCOLORTRANSFERCHARACTERISTICS:0x55BA,VIDEOCOLORPRIMARIES:0x55BB,
  VIDEOCOLORMAXCLL:0x55BC,VIDEOCOLORMAXFALL:0x55BD,VIDEOCOLORMASTERINGMETA:0x55D0,
  AUDIOSAMPLINGFREQ:0xB5,AUDIOOUTSAMPLINGFREQ:0x78B5,AUDIOBITDEPTH:0x6264,AUDIOCHANNELS:0x9F,
  ENCODINGORDER:0x5031,ENCODINGSCOPE:0x5032,ENCODINGTYPE:0x5033,ENCODINGCOMPRESSION:0x5034,ENCODINGCOMPALGO:0x4254,ENCODINGCOMPSETTINGS:0x4255,ENCODINGENCRYPTION:0x5035,
  SEEKENTRY:0x4DBB,SEEKID:0x53AB,SEEKPOSITION:0x53AC,
  TAG:0x7373,SIMPLETAG:0x67C8,TAGNAME:0x45A3,TAGSTRING:0x4487,TAGLANG:0x447A,TAGDEFAULT:0x4484,TAGDEFAULT_BUG:0x44B4,TAGTARGETS:0x63C0,
  TAGTARGETS_TYPE:0x63CA,TAGTARGETS_TYPEVALUE:0x68CA,TAGTARGETS_TRACKUID:0x63C5,TAGTARGETS_CHAPTERUID:0x63C4,TAGTARGETS_ATTACHUID:0x63C6,
  EDITIONENTRY:0x45B9,CHAPTERATOM:0xB6,CHAPTERTIMESTART:0x91,CHAPTERUID:0x73C4,
  CLUSTERTIMECODE:0xE7,CLUSTERPOSITION:0xA7,CLUSTERPREVSIZE:0xAB,BLOCKGROUP:0xA0,BLOCKADDITIONS:0x75A1,SIMPLEBLOCK:0xA3,BLOCK:0xA1,BLOCKDURATION:0x9B,
  BLOCKREFERENCE:0xFB,CODECSTATE:0xA4,DISCARDPADDING:0x75A2,
});

export const UNKNOWN_LENGTH=-1;
/** One element header: the ID with its marker, the data offset and the data size (UNKNOWN_LENGTH for all-ones sizes). */
export interface EbmlElement {readonly id:number;readonly offset:number;readonly dataOffset:number;readonly size:number}

/**
 * ebml_read_num over a byte array: the length descriptor is the leading one bit of the first byte (at most maxSize bytes).
 * Returns the value without the marker and its length, or throws the upstream "Invalid EBML number size tag" condition.
 */
export function readEbmlNumber(bytes:Uint8Array,at:number,maxSize:number):{readonly value:bigint;readonly length:number;readonly allOnes:boolean}{
  const first=bytes[at];
  if(first===undefined)return invalid('Truncated EBML number');
  const length=first===0?9:Math.clz32(first)-23;
  if(length>maxSize)return invalid(`Invalid EBML number size tag 0x${first.toString(16).padStart(2,'0')}`);
  if(at+length>bytes.length)return invalid('Truncated EBML number');
  let value=BigInt(first&(0xff>>length)),ones=((first|(0xff<<(8-length)))&0xff)===0xff;
  for(let i=1;i<length;i++){const byte=bytes[at+i]!;value=value<<8n|BigInt(byte);if(byte!==0xff)ones=false;}
  return {value,length,allOnes:ones};
}
/** ebml_read_length: an all-ones size is EBML_UNKNOWN_LENGTH. */
export function readElementHeader(bytes:Uint8Array,at:number,base=0):EbmlElement{
  const id=readEbmlNumber(bytes,at,4),size=readEbmlNumber(bytes,at+id.length,8);
  const fullId=Number(id.value|(1n<<BigInt(7*id.length)));
  if(!size.allOnes&&size.value>BigInt(Number.MAX_SAFE_INTEGER))refuse('Matroska element sizes beyond 2^53 are not supported');
  return {id:fullId,offset:base+at,dataOffset:base+at+id.length+size.length,size:size.allOnes?UNKNOWN_LENGTH:Number(size.value)};
}
/** ebml_read_uint: big-endian, at most eight bytes, zero for an empty element. */
export function readUint(bytes:Uint8Array):bigint{
  if(bytes.length>8)invalid('Invalid EBML unsigned integer size');
  let value=0n;for(const byte of bytes)value=value<<8n|BigInt(byte);return value;
}
/** ebml_read_sint: sign-extended big-endian. */
export function readSint(bytes:Uint8Array):bigint{
  if(bytes.length>8)invalid('Invalid EBML signed integer size');
  return bytes.length?BigInt.asIntN(bytes.length*8,readUint(bytes)):0n;
}
/** ebml_read_float: empty, binary32 or binary64. */
export function readFloat(bytes:Uint8Array):number{
  if(bytes.length===0)return 0;
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if(bytes.length===4)return view.getFloat32(0);
  if(bytes.length===8)return view.getFloat64(0);
  return invalid('Invalid EBML float size');
}
/** ebml_read_ascii/EBML_UTF8: the C string (up to the first NUL) of the element, UTF-8 decoded for display. */
export function readString(bytes:Uint8Array):string{
  const end=bytes.indexOf(0);return new TextDecoder().decode(end<0?bytes:bytes.subarray(0,end));
}
/** Children of a fully buffered master element, in order; unknown sizes are not allowed inside buffered masters. */
export function* children(bytes:Uint8Array,start=0,end=bytes.length):Generator<{readonly id:number;readonly data:Uint8Array;readonly offset:number}>{
  let at=start;
  while(at<end){
    const element=readElementHeader(bytes,at);
    if(element.size===UNKNOWN_LENGTH)refuse('Unknown-size EBML elements inside Matroska header elements are not supported');
    const dataEnd=element.dataOffset+element.size;
    if(dataEnd>end)invalid('Matroska element extends beyond its parent');
    yield {id:element.id,data:bytes.subarray(element.dataOffset,dataEnd),offset:element.offset};
    at=dataEnd;
  }
}

/**
 * A bounded reader over a ReadHandle with one cached window, so element headers and block headers cost one request per
 * window. Every request is at most maxReadBytes; the signal is checked around each await.
 */
export class WindowReader {
  #start=0;#bytes:Uint8Array=new Uint8Array(0);readonly #window:number;
  constructor(readonly input:ReadHandle,readonly maxReadBytes:number,readonly signal?:AbortSignal){
    if(!Number.isSafeInteger(maxReadBytes)||maxReadBytes<1)throw new MatroskaDemuxError('resource-limit','Invalid Matroska read budget');
    if(input.size>BigInt(Number.MAX_SAFE_INTEGER))refuse('Matroska inputs beyond 2^53 bytes are not supported');
    this.#window=Math.max(64,Math.min(maxReadBytes,65536));
  }
  get size():number{return Number(this.input.size);}
  /** Exactly length bytes at offset (throws on truncation). */
  async exact(offset:number,length:number):Promise<Uint8Array>{
    if(offset<0||length<0||offset+length>this.size)invalid('Truncated Matroska input');
    if(offset>=this.#start&&offset+length<=this.#start+this.#bytes.length)return this.#bytes.subarray(offset-this.#start,offset-this.#start+length);
    if(length<=this.#window){
      const span=Math.min(this.#window,this.size-offset);
      this.#bytes=await this.#load(offset,span);this.#start=offset;
      return this.#bytes.subarray(0,length);
    }
    return this.#load(offset,length);
  }
  /** Up to length bytes at offset (fewer at end of file). */
  async upTo(offset:number,length:number):Promise<Uint8Array>{return this.exact(offset,Math.max(0,Math.min(length,this.size-offset)));}
  async #load(offset:number,length:number):Promise<Uint8Array>{
    const result=new Uint8Array(length);let filled=0;
    while(filled<length){
      this.signal?.throwIfAborted();
      const requested=Math.min(this.maxReadBytes,length-filled),chunk=await this.input.readAt(BigInt(offset+filled),requested,this.signal);
      this.signal?.throwIfAborted();
      if(!(chunk instanceof Uint8Array)||chunk.length<1||chunk.length>requested)invalid('Unexpected Matroska read length');
      result.set(chunk,filled);filled+=chunk.length;
    }
    return result;
  }
  /** The element header at offset (at most 12 bytes are needed). */
  async header(offset:number):Promise<EbmlElement>{
    const bytes=await this.upTo(offset,12);
    return readElementHeader(bytes,0,offset);
  }
}
