// SPDX-License-Identifier: LGPL-2.1-or-later
// Ogg muxer: a port of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavformat/oggenc.c for one
// FLAC, Vorbis or Opus stream (ogg_init's serial number and header packets, ogg_write_vorbiscomment with
// vorbiscomment.c, ogg_buffer_data's page filling with the page_duration flush, ogg_buffer_page/ogg_compare_granule,
// ogg_write_pages, ogg_write_page's CRC, the packet granule positions and ogg_write_trailer's EOS page). The muxer
// does no I/O: it returns the bytes each call writes. See ../../NOTICE-OGG.
import {oggCrc,splitXiphHeaders} from './xiph.js';
import {OggDict,DICT_DONT_OVERWRITE,byteStringBytes,vorbisMetadataConv} from './dict.js';
import type {OggDictEntry} from './dict.js';

export class OggMuxError extends Error {
  constructor(readonly code:'invalid-data'|'invalid-arguments',message:string,readonly exitCode:number){super(message);}
}
const MAX_PAGE_SIZE=65025,NOPTS=-(1n<<63n);
/** LIBAVFORMAT_IDENT of the pinned reference. */
export const OGG_LAVF_IDENT='Lavf63.1.102';

export interface OggMuxStream {
  readonly codec:'flac'|'vorbis'|'opus';
  /** codecpar extradata: the 34-byte STREAMINFO (or more), the xiph-laced Vorbis headers, or the OpusHead packet. */
  readonly extradata:Uint8Array;
  /** codecpar sample_rate (ogg_init's time base 1/sample_rate; Opus always uses 1/48000). */
  readonly sampleRate:number;
  /** codecpar initial_padding (Opus pre-skip), in 1/sample_rate units. */
  readonly initialPadding:number;
  /** Stream metadata (byte strings) in av_dict order. */
  readonly metadata:readonly OggDictEntry[];
}
export interface OggMuxOptions {
  /** AVFMT_FLAG_BITEXACT: vendor "ffmpeg" and serial number index + serial_offset. */
  readonly bitexact:boolean;
  /** Global metadata after libavformat/mux.c's encoder tag handling, in av_dict order. */
  readonly globalMetadata:readonly OggDictEntry[];
  /** -serial_offset (default 0). */
  readonly serialOffset?:number;
  /** -page_duration in microseconds (default 1000000). */
  readonly pageDuration?:bigint;
  /** av_get_random_seed for the serial number without bitexact. */
  readonly randomSeed?:()=>number;
}
/** One packet in the stream time base. */
export interface OggMuxPacket {readonly data:Uint8Array;readonly pts:bigint;readonly duration:bigint;readonly hasSideData?:boolean}

interface Page {startGranule:bigint;granule:bigint;flags:number;segmentsCount:number;segments:Uint8Array;data:Uint8Array;size:number}
const newPage=():Page=>({startGranule:0n,granule:-1n,flags:0,segmentsCount:0,segments:new Uint8Array(255),data:new Uint8Array(MAX_PAGE_SIZE),size:0});

/** ff_vorbiscomment_write: vendor, then the comments in dictionary order. */
export function vorbisCommentBytes(entries:readonly OggDictEntry[],vendor:string):Uint8Array{
  const parts:Uint8Array[]=[],vendorBytes=byteStringBytes(vendor);let size=8+vendorBytes.length;
  for(const entry of entries){const bytes=byteStringBytes(entry.key+'='+entry.value);parts.push(bytes);size+=4+bytes.length;}
  const out=new Uint8Array(size),view=new DataView(out.buffer);let at=0;
  view.setUint32(at,vendorBytes.length,true);at+=4;out.set(vendorBytes,at);at+=vendorBytes.length;
  view.setUint32(at,entries.length,true);at+=4;
  for(const part of parts){view.setUint32(at,part.length,true);at+=4;out.set(part,at);at+=part.length;}
  return out;
}

/** rescale to AV_TIME_BASE_Q with av_rescale_q's round-to-nearest (ties away from zero). */
function toUs(value:bigint,den:bigint):bigint{
  const a=value*1000000n,b=den;
  if(a>=0n)return (a+b/2n)/b;
  return -((-a+b/2n)/b);
}

/** oggenc.c for one stream; header(), packet() and trailer() return the bytes written by each call. */
export class OggMuxer {
  readonly serial:number;
  readonly headers:readonly Uint8Array[];
  readonly timeBaseDen:bigint;
  readonly metadata:readonly OggDictEntry[];
  #page:Page=newPage();
  #list:Page[]=[];
  #pageCount=0;#pageCounter=0;#lastGranule=0n;
  readonly #preferred:bigint;
  readonly #padding:bigint;
  constructor(readonly stream:OggMuxStream,options:OggMuxOptions){
    const offset=options.serialOffset??0;
    this.#preferred=options.pageDuration??1000000n;
    if(stream.codec!=='opus'&&(!Number.isSafeInteger(stream.sampleRate)||stream.sampleRate<1))throw new OggMuxError('invalid-arguments','Invalid Ogg stream sample rate',234);
    this.timeBaseDen=stream.codec==='opus'?48000n:BigInt(stream.sampleRate);
    if(!stream.extradata.length)throw new OggMuxError('invalid-data','No extradata present',183);
    let serial=offset>>>0;
    if(!options.bitexact)serial=(options.randomSeed??defaultSeed)()>>>0;
    this.serial=serial;
    // av_dict_copy(&st->metadata, s->metadata, AV_DICT_DONT_OVERWRITE), then ff_metadata_conv to the Vorbis names.
    const dict=new OggDict();for(const entry of stream.metadata)dict.set(entry.key,entry.value,0x40);
    for(const entry of options.globalMetadata)dict.set(entry.key,entry.value,DICT_DONT_OVERWRITE);
    const converted=vorbisMetadataConv(dict,'mux');this.metadata=converted.entries;
    const vendor=options.bitexact?'ffmpeg':OGG_LAVF_IDENT,comment=vorbisCommentBytes(converted.entries,vendor);
    if(stream.codec==='flac'){
      if(stream.extradata.length<34)throw new OggMuxError('invalid-arguments','Error writing FLAC headers',234);
      const first=new Uint8Array(51);first.set([0x7f,0x46,0x4c,0x41,0x43,1,0,0,1,0x66,0x4c,0x61,0x43,0,0,0,34]);first.set(stream.extradata.subarray(0,34),17);
      const second=new Uint8Array(4+comment.length);second.set([0x84,comment.length>>16&255,comment.length>>8&255,comment.length&255]);second.set(comment,4);
      this.headers=[first,second];
    }else if(stream.codec==='opus'){
      if(stream.extradata.length<19)throw new OggMuxError('invalid-data','Error writing Opus headers',183);
      const second=new Uint8Array(8+comment.length);second.set(byteStringBytes('OpusTags'));second.set(comment,8);
      this.headers=[stream.extradata.slice(),second];
    }else{
      const split=splitXiphHeaders(stream.extradata,30);
      if(!split)throw new OggMuxError('invalid-data','Extradata corrupted',183);
      const second=new Uint8Array(7+comment.length+1);second.set([3,0x76,0x6f,0x72,0x62,0x69,0x73]);second.set(comment,7);second[second.length-1]=1;
      this.headers=[split[0].slice(),second,split[2].slice()];
    }
    this.#padding=stream.codec==='opus'?rescaleNearest(BigInt(stream.initialPadding),BigInt(stream.sampleRate||48000),48000n):0n;
  }

  #granuleUs(granule:bigint):bigint{return toUs(granule,this.timeBaseDen);}
  #bufferPage():void{
    const page=this.#page,copy:Page={...page,segments:page.segments.slice(),data:page.data.slice(0,page.size)};
    this.#page.startGranule=page.granule;
    this.#pageCount++;
    this.#page={...newPage(),startGranule:this.#page.startGranule};
    // ogg_compare_granule: insert before the first buffered page whose granule time is later (no -1 granules).
    let at=0;
    for(;at<this.#list.length;at++){const next=this.#list[at]!;if(next.granule!==-1n&&copy.granule!==-1n&&this.#granuleUs(next.granule)>this.#granuleUs(copy.granule))break;}
    this.#list.splice(at,0,copy);
  }
  #bufferData(data:Uint8Array,granule:bigint,header:boolean):void{
    const totalSegments=Math.floor(data.length/255)+1;let size=data.length,p=0;
    if(!header&&this.#page.size>0&&MAX_PAGE_SIZE-this.#page.size<size)this.#bufferPage();
    for(let i=0;i<totalSegments;){
      const page=this.#page,segments=Math.min(totalSegments-i,255-page.segmentsCount);
      if(i&&!page.segmentsCount)page.flags|=1;
      page.segments.fill(255,page.segmentsCount,page.segmentsCount+segments-1);page.segmentsCount+=segments-1;
      const length=Math.min(size,segments*255);
      page.segments[page.segmentsCount++]=length-(segments-1)*255;
      if(length)page.data.set(data.subarray(p,p+length),page.size);
      p+=length;size-=length;i+=segments;page.size+=length;
      if(i===totalSegments)page.granule=granule;
      const start=this.#granuleUs(page.startGranule),next=this.#granuleUs(page.granule);
      if(page.segmentsCount===255)this.#bufferPage();
      else if(!header&&this.#preferred>0n&&next-start>=this.#preferred)this.#bufferPage();
    }
  }
  #writePage(page:Page,extraFlags:number):Uint8Array{
    const out=new Uint8Array(27+page.segmentsCount+page.size),view=new DataView(out.buffer);
    out.set([0x4f,0x67,0x67,0x53,0,page.flags|extraFlags]);
    view.setBigUint64(6,BigInt.asUintN(64,page.granule),true);view.setUint32(14,this.serial,true);view.setUint32(18,this.#pageCounter>>>0,true);this.#pageCounter++;
    out[26]=page.segmentsCount;out.set(page.segments.subarray(0,page.segmentsCount),27);out.set(page.data.subarray(0,page.size),27+page.segmentsCount);
    view.setUint32(22,oggCrc(out),true);
    this.#pageCount--;
    return out;
  }
  #writePages(flush:number):Uint8Array[]{
    const out:Uint8Array[]=[];
    while(this.#list.length){
      if(this.#pageCount<2&&!flush)break;
      out.push(this.#writePage(this.#list[0]!,flush===1&&this.#pageCount===1?4:0));
      this.#list.shift();
    }
    return out;
  }

  /** ogg_write_header: the BOS page with the first header, then the other headers. */
  header():Uint8Array[]{
    this.#bufferData(this.headers[0]!,0n,true);this.#page.flags|=2;this.#bufferPage();
    for(let i=1;i<this.headers.length;i++)if(this.headers[i]!.length)this.#bufferData(this.headers[i]!,0n,true);
    this.#bufferPage();
    this.#page.startGranule=NOPTS;
    return this.#writePages(2);
  }
  /** ogg_write_packet: the granule is pts + duration (plus the Opus pre-skip). */
  packet(packet:OggMuxPacket):Uint8Array[]{
    if(!packet.data.length&&packet.hasSideData)return [];
    const granule=packet.pts+packet.duration+this.#padding;
    if(this.#page.startGranule===NOPTS)this.#page.startGranule=packet.pts;
    this.#bufferData(packet.data,granule,false);
    const out=this.#writePages(0);
    this.#lastGranule=granule;
    return out;
  }
  get lastGranule():bigint{return this.#lastGranule;}
  /** ogg_write_trailer: the current page, then every buffered page with EOS on the last. */
  trailer():Uint8Array[]{
    if(this.#page.segmentsCount)this.#bufferPage();
    return this.#writePages(1);
  }
}
/** av_rescale_q(a, 1/from, 1/to) with round-to-nearest. */
function rescaleNearest(value:bigint,from:bigint,to:bigint):bigint{
  const a=value*to,b=from;
  return a>=0n?(a+b/2n)/b:-((-a+b/2n)/b);
}
/** av_get_random_seed: Web Crypto random bits (Workers and Node both provide them). */
function defaultSeed():number{const value=new Uint32Array(1);(globalThis as unknown as {crypto:{getRandomValues(array:Uint32Array):Uint32Array}}).crypto.getRandomValues(value);return value[0]!;}
