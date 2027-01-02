// MPEG audio (Layer I/II/III, the "mp3" demuxer) demuxing after the pinned FFmpeg 9.0.2
// libavformat/mp3dec.c, id3v2.c, id3v1.c, replaygain.c, the generic ID3v2
// handling and probing of format.c/demux.c and libavcodec/mpegaudio_parser.c.
// LGPL-2.1-or-later.
import type {ReadHandle} from '@edge-ffmpeg/core';
import {checkMpaHeader,decodeMpaHeader,emptyMpaHeader,MP3_MASK} from '@edge-ffmpeg/avcodec';
import type {MpaHeader} from '@edge-ffmpeg/avcodec';
import {id3v1Genres} from './mp3-genres.js';

export class Mp3DemuxError extends Error {
 constructor(readonly code:'invalid-data'|'unsupported'|'resource-limit',message:string){super(message);}
}
export const MP3_TIME_BASE=Object.freeze({num:1n,den:14112000n});
const ID3v1_TAG_SIZE=128,APE_TAG_FOOTER_BYTES=32,PROBE_BUF_MIN=2048,PROBE_BUF_MAX=1<<20,AVPROBE_SCORE_RETRY=25;
export interface Mp3Options {
 readonly maxReadBytes:number;readonly signal?:AbortSignal;
 /** Input URL for the extension rule of native probing. */
 readonly url?:string;
 /** Upper bound for buffered ID3v2 tag bytes. */
 readonly maxTagBytes?:number;
}
export interface Mp3ReplayGain {readonly trackGain:number|null;readonly trackPeak:number;readonly albumGain:number|null;readonly albumPeak:number}
/** What ffprobe -show_format/-show_streams reports for the scoped demuxer. */
export interface Mp3Info {
 /** Codec id the mpegaudio parser derives from the frame headers (ff_mpa_decode_header). */
 readonly codec:'mp1'|'mp2'|'mp3';
 readonly sampleRate:number;readonly channels:number;readonly samplesPerFrame:number;readonly lsf:boolean;readonly layer:number;
 readonly timeBase:Readonly<{num:bigint;den:bigint}>;
 /** Stream start_time and duration in timeBase units. */
 readonly startPts:bigint;readonly durationTs:bigint|null;
 /** Stream codec bit rate, or null where native averages parser headers over its probing window. */
 readonly bitRate:number|null;
 /** Format start_time/duration in microseconds and the file-size bit rate. */
 readonly formatStartTimeUs:bigint;readonly formatDurationUs:bigint|null;readonly formatBitRate:number|null;
 readonly size:bigint;readonly probeScore:number|null;
 /** Byte offset of the first audio frame (native data_offset). */
 readonly dataOffset:bigint;
 readonly startSkipSamples:number;readonly firstDiscardSample:bigint;readonly lastDiscardSample:bigint;
 readonly vbr:Readonly<{kind:'xing'|'info'|'vbri';frames:number;bytes:number}>|null;
 /** Format metadata (ID3v2 or ID3v1) in native dictionary order, as UTF-8
  * text: byte sequences that are not valid UTF-8 read as U+FFFD. */
 readonly tags:readonly (readonly [string,string])[];
 /** The same entries as `tags` with the exact key/value bytes of the native
  * dictionary (id3v1.c get_string copies raw bytes, e.g. Latin-1 titles). */
 readonly tagBytes:readonly (readonly [Uint8Array,Uint8Array])[];
 /** Stream metadata (the LAME/Lavc encoder string when its tag CRC is valid). */
 readonly streamTags:readonly (readonly [string,string])[];
 /** The same entries as `streamTags` as exact dictionary bytes. */
 readonly streamTagBytes:readonly (readonly [Uint8Array,Uint8Array])[];
 readonly replayGain:Mp3ReplayGain|null;
}
/** A parsed packet (one MPEG audio frame) with its skip side data. */
export interface Mp3Packet {
 readonly data:Uint8Array;readonly position:bigint;readonly pts:bigint;readonly duration:bigint;
 readonly skipSamples:number;readonly discardPadding:number;
}
export interface Mp3Input {readonly info:Mp3Info;packets():AsyncIterable<Mp3Packet>}

/** Bounded random access with avio EOF semantics (missing bytes read as zero). */
class Bytes {
 constructor(private readonly input:ReadHandle,private readonly maxRead:number,private readonly signal?:AbortSignal){}
 get size():bigint{return this.input.size;}
 async read(position:bigint,length:number):Promise<Uint8Array>{
  const size=this.input.size,available=position>=size?0:Number(size-position<BigInt(length)?size-position:BigInt(length)),out=new Uint8Array(available);
  let filled=0;
  while(filled<available){
   this.signal?.throwIfAborted();
   const want=Math.min(this.maxRead,available-filled),chunk=await this.input.readAt(position+BigInt(filled),want,this.signal);
   this.signal?.throwIfAborted();
   if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>want)throw new Mp3DemuxError('invalid-data','Invalid MP3 source read');
   out.set(chunk,filled);filled+=chunk.length;
  }
  return out;
 }
}
/** C strings are kept byte for byte: no BOM stripping. */
const utf8=new TextDecoder('utf-8',{fatal:false,ignoreBOM:true});
/* Dictionary keys and values are byte strings (one char per byte, 0..255) so
 * they carry the exact C-string bytes of AVDictionary; the UTF-8 text view is
 * derived only when the info is built. */
const byteString=(bytes:ArrayLike<number>)=>{let s='';for(let i=0;i<bytes.length;i++)s+=String.fromCharCode(bytes[i]!);return s;};
const bytesOf=(s:string)=>Uint8Array.from(s,ch=>ch.charCodeAt(0));
const textOf=(s:string)=>utf8.decode(bytesOf(s));
/** av_toupper: ASCII only, as av_strcasecmp compares dictionary keys. */
const asciiUpper=(s:string)=>s.replace(/[a-z]/g,ch=>String.fromCharCode(ch.charCodeAt(0)-32));
const rb32=(b:Uint8Array,i:number)=>(((b[i]??0)<<24)|((b[i+1]??0)<<16)|((b[i+2]??0)<<8)|(b[i+3]??0))>>>0;
function id3v2Match(b:Uint8Array,i=0):boolean{
 return b[i]===0x49&&b[i+1]===0x44&&b[i+2]===0x33&&b[i+3]!==0xff&&b[i+4]!==0xff&&((b[i+6]??0)&0x80)===0&&((b[i+7]??0)&0x80)===0&&((b[i+8]??0)&0x80)===0&&((b[i+9]??0)&0x80)===0;
}
function id3v2TagLen(b:Uint8Array,i=0):number{
 let len=((b[i+6]!&0x7f)<<21)+((b[i+7]!&0x7f)<<14)+((b[i+8]!&0x7f)<<7)+(b[i+9]!&0x7f)+10;
 if(b[i+5]!&0x10)len+=10;
 return len;
}
/** mp3_read_probe over buf[start, start+size) with AVPROBE_PADDING_SIZE zeros after. */
function mp3ReadProbe(buf:Uint8Array,start:number,size:number):number{
 const end=start+size-4,h=emptyMpaHeader();
 let buf0=start;while(buf0<end&&!buf[buf0])buf0++;
 let maxFrames=0,maxFramesizes=0,firstFrames=0,wholeUsed=0;
 for(let b=buf0,b2=b;b<end;b=b2+1){
  b2=b;let frames=0,framesizes=0;
  for(;b2<end;frames++){
   const header=rb32(buf,b2);
   if(decodeMpaHeader(h,header)!==0)break;
   const available=Math.min(h.frameSize,end-b2);let emu=0;
   for(let b3=b2+4;b3<b2+available;b3++)if(((rb32(buf,b3)&MP3_MASK)>>>0)===((header&MP3_MASK)>>>0))emu++;
   if(emu>2)break;
   framesizes+=h.frameSize;
   if(available<h.frameSize){frames++;break;}
   b2+=h.frameSize;
  }
  maxFrames=Math.max(maxFrames,frames);maxFramesizes=Math.max(maxFramesizes,framesizes);
  if(b===buf0){firstFrames=frames;if(b2===end+4)wholeUsed=1;}
 }
 if(firstFrames>=7)return 52;
 if(maxFrames>200&&size<2*maxFramesizes)return 50;
 if(maxFrames>=4&&size<2*maxFramesizes)return 25;
 if(id3v2Match(buf,buf0)&&2*id3v2TagLen(buf,buf0)>=size)return size<PROBE_BUF_MAX?12:48;
 if(firstFrames>1&&wholeUsed)return 5;
 if(maxFrames>=1&&size<10*maxFramesizes)return 1;
 return 0;
}
/** av_probe_input_format3 restricted to the mp3 demuxer (ID3v2 skipping and the extension floor). */
function probeScore(buf:Uint8Array,size:number,url:string|undefined):number{
 let start=0,length=size,nodat=0;
 while(length>10&&id3v2Match(buf,start)){
  const id3len=id3v2TagLen(buf,start);
  if(length>id3len+16){if(length<2*id3len+16)nodat=1;start+=id3len;length-=id3len;}
  else if(id3len>=PROBE_BUF_MAX){nodat=3;break;}
  else{nodat=2;break;}
 }
 let score=mp3ReadProbe(buf,start,length);
 if(url!==undefined&&/\.(mp2|mp3|m2a|mpa)$/i.test(url.split('/').pop()??''))score=Math.max(score,nodat===0?1:nodat===3?50:24);
 if(nodat===2)score=Math.min(24,score);
 return score;
}
/** The mp3 demuxer's av_probe_input_format3 score for one probe buffer (other raw probes compare against it). */
export function mp3ProbeBufferScore(buf:Uint8Array,url?:string):number{return probeScore(buf,buf.length,url);}
/** av_probe_input_buffer2 for mp3 alone: the score native reports once it
 * exceeds AVPROBE_SCORE_RETRY, or any positive score at end of file. */
export async function probeMp3(input:ReadHandle,options:Mp3Options):Promise<{score:number;strong:boolean}>{
 const bytes=new Bytes(input,checkRead(options.maxReadBytes),options.signal);
 let data=new Uint8Array(0);
 for(let probeSize=PROBE_BUF_MIN;;probeSize=Math.min(probeSize<<1,Math.max(PROBE_BUF_MAX,probeSize+1))){
  const more=await bytes.read(BigInt(data.length),probeSize-data.length),eof=more.length===0;
  const next=new Uint8Array(data.length+more.length+32);next.set(data);next.set(more,data.length);data=next.subarray(0,data.length+more.length);
  const score=probeScore(next,data.length,options.url);
  if(score>AVPROBE_SCORE_RETRY&&probeSize<PROBE_BUF_MAX&&!eof)return {score,strong:true};
  if(eof||probeSize>=PROBE_BUF_MAX)return {score,strong:score>AVPROBE_SCORE_RETRY};
 }
}
function checkRead(value:number):number{if(!Number.isSafeInteger(value)||value<1)throw new Mp3DemuxError('resource-limit','Invalid MP3 read limit');return Math.min(value,1<<20);}

/** AVDictionary with the insertion/overwrite order of libavutil/dict.c. */
class Dict {
 readonly entries:[string,string][]=[];
 private find(key:string,matchCase:boolean,from=0):number{for(let i=from;i<this.entries.length;i++){const k=this.entries[i]![0];if(matchCase?k===key:asciiUpper(k)===asciiUpper(key))return i;}return -1;}
 get(key:string,matchCase=false):string|undefined{const i=this.find(key,matchCase);return i<0?undefined:this.entries[i]![1];}
 set(key:string,value:string|null,flags:{dontOverwrite?:boolean;multikeyDedup?:boolean}={}):void{
  let index=-1;
  if(flags.multikeyDedup){for(let i=this.find(key,false);i>=0;i=this.find(key,false,i+1))if(this.entries[i]![1]===value)return;}
  else index=this.find(key,false);
  if(index>=0){
   if(flags.dontOverwrite)return;
   const last=this.entries.pop()!;if(index<this.entries.length)this.entries[index]=last;
  }
  if(value!==null)this.entries.push([key,value]);
 }
}
const conv34:Record<string,string>={TALB:'album',TCOM:'composer',TCON:'genre',TCOP:'copyright',TENC:'encoded_by',TIT2:'title',TLAN:'language',TPE1:'artist',TPE2:'album_artist',TPE3:'performer',TPOS:'disc',TPUB:'publisher',TRCK:'track',TSSE:'encoder',USLT:'lyrics'};
const conv4:Record<string,string>={TCMP:'compilation',TDRC:'date',TDRL:'date',TDEN:'creation_time',TSOA:'album-sort',TSOP:'artist-sort',TSOT:'title-sort',TSST:'disc_subtitle',TIT1:'grouping'};
const conv22:Record<string,string>={TAL:'album',TCO:'genre',TCP:'compilation',TT2:'title',TEN:'encoded_by',TP1:'artist',TP2:'album_artist',TP3:'performer',TRK:'track'};
function metadataConv(dict:Dict,table:Record<string,string>):Dict{
 const out=new Dict(),upper=new Map(Object.entries(table).map(([k,v])=>[asciiUpper(k),v]));
 for(const [key,value] of dict.entries)out.set(upper.get(asciiUpper(key))??key,value,{multikeyDedup:true});
 return out;
}
/** UTF-8 bytes of a code point (PUT_UTF8). */
function putUtf8(out:number[],ch:number):void{
 if(ch<0x80)out.push(ch);
 else if(ch<0x800)out.push(0xc0|(ch>>6),0x80|(ch&0x3f));
 else if(ch<0x10000)out.push(0xe0|(ch>>12),0x80|((ch>>6)&0x3f),0x80|(ch&0x3f));
 else out.push(0xf0|(ch>>18),0x80|((ch>>12)&0x3f),0x80|((ch>>6)&0x3f),0x80|(ch&0x3f));
}
class Cursor {
 constructor(readonly data:Uint8Array,public pos:number,readonly end:number){}
 r8():number{return this.pos<this.end?this.data[this.pos++]!:(this.pos++,0);}
 rb16():number{return (this.r8()<<8)|this.r8();}
 rl16():number{const a=this.r8();return a|(this.r8()<<8);}
}
/** decode_str: returns the UTF-8 bytes (C string up to the first NUL) as a byte string, or null on error. Encoding 3 bytes are copied unchecked, as in id3v2.c. */
function decodeStr(c:Cursor,encoding:number,left:{value:number}):string|null{
 const out:number[]=[];let ch=1;
 if(left.value===0)return '';
 if(encoding===0){while(left.value&&ch){ch=c.r8();if(ch)putUtf8(out,ch);left.value--;}}
 else if(encoding===1||encoding===2){
  let get=()=>c.rb16();
  if(encoding===1){
   if((left.value-=2)<0)return null;
   const bom=c.rb16();
   if(bom===0xfffe)get=()=>c.rl16();
   else if(bom===0)return '';
   else if(bom!==0xfeff)return null;
  }
  while(left.value>1&&ch){
   const next=()=>(left.value-=2)>=0?get():0;
   ch=next();
   const hi=ch-0xD800;
   if(hi>=0&&hi<0x800){
    if(hi<0x400){const low=next()-0xDC00;if(low>0x3FF)break;ch=(hi<<10)+low+0x10000;}
    else break;
   }
   if(ch)putUtf8(out,ch);
  }
  if(left.value<0)left.value+=2;
 }else if(encoding===3){while(left.value&&ch){ch=c.r8();if(ch)out.push(ch);left.value--;}}
 return byteString(out);
}
function parseGenre(text:string):number|null{
 const m=/^\((-?\d+)\)/.exec(text)??/^\s*([-+]?\d+)/.exec(text);
 if(!m)return null;const value=Number(m[1]);
 return value>=0&&value<=191?value:null;
}
/** id3v2_parse for text, comment and lyrics frames. Frames that create
 * streams, chapters or private metadata in native output are refused. */
function parseId3v2(tag:Uint8Array,version:number,flags:number,dict:Dict):void{
 let len=tag.length,taghdrlen:number,isv34:boolean,comm:string;
 if(version===2){if(flags&0x40)return;isv34=false;taghdrlen=6;comm='COM';}
 else if(version===3||version===4){isv34=true;taghdrlen=10;comm='COMM';}
 else return;
 const unsync=flags&0x80,c=new Cursor(tag,0,tag.length);
 if(isv34&&flags&0x40){
  let extlen=0;for(let i=0;i<4;i++)extlen=(extlen<<7)+(c.r8()&0x7f);
  if(version===4)extlen-=4;
  if(extlen<0)return;
  c.pos+=extlen;len-=extlen+4;if(len<0)return;
 }
 const isTag=(bytes:Uint8Array)=>bytes.length>0&&[...bytes].every(b=>(b>=0x41&&b<=0x5a)||(b>=0x30&&b<=0x39));
 while(len>=taghdrlen){
  let tlen:number,tflags=0;
  if(c.pos+(isv34?4:3)>tag.length)break;
  const idBytes=tag.subarray(c.pos,c.pos+(isv34?4:3));c.pos+=isv34?4:3;
  const id=String.fromCharCode(...idBytes);
  if(isv34){
   tlen=(c.rb16()*65536+c.rb16())>>>0;
   if(version===4&&tlen>0x7f){
    const syncsafe=(tlen&0x7f)+((tlen&0x7f00)>>1)+((tlen&0x7f0000)>>2)+((tlen&0x7f000000)>>>3);
    if(tlen<len){
     const cur=c.pos,check=(at:number)=>{if(at+4>tag.length)return -1;const b=tag.subarray(at,at+4);return rb32(b,0)===0||isTag(b)?1:0;};
     if(check(cur+2+syncsafe)===1)tlen=syncsafe;else if(check(cur+2+tlen)!==1)break;
    }else tlen=syncsafe;
   }
   tflags=c.rb16();
  }else tlen=(c.r8()<<16)|(c.r8()<<8)|c.r8();
  if(tlen>(1<<28))break;
  len-=taghdrlen+tlen;if(len<0)break;
  const next=c.pos+tlen;
  if(!tlen)continue;
  let dataStart=c.pos,dataLen=tlen;
  if(tflags&0x0001){if(tlen<4)break;dataStart+=4;dataLen-=4;}
  const compressed=tflags&0x0008,encrypted=tflags&0x0004;
  if(['APIC','PIC','CHAP','PRIV','CTOC'].includes(id)&&!encrypted)throw new Mp3DemuxError('unsupported',`ID3v2 ${id} frames (attached pictures, chapters, private data) are not supported`);
  if(encrypted){/* native skips */}
  else if(id[0]==='T'||id==='USLT'||id===comm){
   if(compressed)throw new Mp3DemuxError('unsupported','Compressed ID3v2 frames are not supported');
   let body=tag.subarray(dataStart,dataStart+dataLen);
   if(unsync||tflags&0x0002){const out:number[]=[];for(let i=0;i<body.length;){out.push(body[i]!);i++;if(i<body.length&&body[i-1]===0xff&&body[i]===0)i++;}body=Uint8Array.from(out);}
   const pc=new Cursor(body,0,body.length);
   if(id[0]==='T')readTtag(pc,body.length,dict,id);
   else if(id==='USLT')throw new Mp3DemuxError('unsupported','ID3v2 USLT lyrics frames are not supported');
   else readComment(pc,body.length,dict);
  }else if(!idBytes[0]){break;}
  c.pos=next;
 }
}
function readTtag(c:Cursor,taglen:number,dict:Dict,key:string):void{
 if(taglen<1)return;
 const encoding=c.r8(),left={value:taglen-1};
 let text=decodeStr(c,encoding,left);if(text===null)return;
 if(key==='TCON'||key==='TCO'){const genre=parseGenre(text);if(genre!==null)text=id3v1Genres[genre]!;else if(!text)return;}
 else if(key==='TXXX'||key==='TXX'){const value=decodeStr(c,encoding,left);if(value===null)return;dict.set(text,value,{dontOverwrite:true});return;}
 else if(!text)return;
 dict.set(key,text,{dontOverwrite:true});
}
function readComment(c:Cursor,taglen:number,dict:Dict):void{
 if(taglen<4)return;
 const encoding=c.r8();c.r8();c.r8();c.r8();
 const left={value:taglen-4};
 let key='comment';const description=decodeStr(c,encoding,left);if(description===null)return;
 if(description)key=description;
 const value=decodeStr(c,encoding,left);if(value===null)return;
 dict.set(key,value,{dontOverwrite:true});
}
function mergeDate(dict:Dict):void{
 const dateTag=(key:string)=>{const v=dict.get(key,true);return v!==undefined&&v.length===4&&/^\d{4}$/.test(v)?v:undefined;};
 let t=dateTag('TYER')??dateTag('TYE');if(t===undefined)return;
 let date=t.slice(0,4);dict.set('TYER',null);dict.set('TYE',null);
 t=dateTag('TDAT')??dateTag('TDA');
 if(t!==undefined){
  date+=`-${t.slice(2,4)}-${t.slice(0,2)}`;dict.set('TDAT',null);dict.set('TDA',null);
  t=dateTag('TIME')??dateTag('TIM');
  if(t!==undefined){date+=` ${t.slice(0,2)}:${t.slice(2,4)}`;dict.set('TIME',null);dict.set('TIM',null);}
 }
 if(date)dict.set('date',date);
}
function parseId3v1(b:Uint8Array,dict:Dict):void{
 if(!(b[0]===0x54&&b[1]===0x41&&b[2]===0x47))return;
 const str=(key:string,at:number,size:number)=>{
  let s='',firstSpace=-1;
  for(let i=0;i<size;i++){const c=b[at+i]!;if(c===0)break;if(c===0x20){if(firstSpace<0)firstSpace=s.length;}else firstSpace=-1;s+=String.fromCharCode(c);}
  if(firstSpace>=0)s=s.slice(0,firstSpace);
  if(s)dict.set(key,s);
 };
 str('title',3,30);str('artist',33,30);str('album',63,30);str('date',93,4);str('comment',97,30);
 if(b[125]===0&&b[126]!==0)dict.set('track',String(b[126]));
 if(b[127]!<=191)dict.set('genre',id3v1Genres[b[127]!]!);
}
const textEntries=(entries:readonly (readonly [string,string])[])=>Object.freeze(entries.map(([key,value])=>Object.freeze([textOf(key),textOf(value)] as const)));
const byteEntries=(entries:readonly (readonly [string,string])[])=>Object.freeze(entries.map(([key,value])=>Object.freeze([bytesOf(key),bytesOf(value)] as const)));
const crcArc=(()=>{const t=new Uint16Array(256);for(let i=0;i<256;i++){let c=i;for(let j=0;j<8;j++)c=(c>>>1)^(c&1?0xA001:0);t[i]=c;}return t;})();
const rescale=(a:bigint,b:bigint,c:bigint)=>{const r=c/2n;return a<0n?-((-a*b+r)/c):(a*b+r)/c;};

/** Open an MP3 file: ID3v2 tags, ID3v1 tail, Xing/Info/LAME or VBRI header,
 * resynchronization and the packet timeline of the native demuxer + parser. */
export async function openMp3(input:ReadHandle,options:Mp3Options):Promise<Mp3Input>{
 const maxRead=checkRead(options.maxReadBytes),signal=options.signal,maxTagBytes=options.maxTagBytes??(16<<20);
 input=Object.freeze({size:input.size,readAt:input.readAt.bind(input)});
 const bytes=new Bytes(input,maxRead,signal),size=input.size;
 if(size<4n)throw new Mp3DemuxError('invalid-data','MP3 input is too short');
 const probe=await probeMp3(input,{maxReadBytes:maxRead,...(signal?{signal}:{}),...(options.url!==undefined?{url:options.url}:{})});
 // ID3v2 tags (FF_INFMT_FLAG_ID3V2_AUTO): consecutive tags at the start.
 let dict=new Dict(),position=0n;
 for(;;){
  const head=await bytes.read(position,10);
  if(head.length<10||!id3v2Match(head))break;
  const len=((head[6]!&0x7f)<<21)|((head[7]!&0x7f)<<14)|((head[8]!&0x7f)<<7)|(head[9]!&0x7f);
  if(len>maxTagBytes)throw new Mp3DemuxError('resource-limit','ID3v2 tag exceeds the metadata budget');
  const body=await bytes.read(position+10n,len);
  parseId3v2(body,head[3]!,head[5]!,dict);
  position+=10n+BigInt(len)+(head[3]===4&&head[5]!&0x10?10n:0n);
 }
 dict=metadataConv(metadataConv(metadataConv(dict,conv34),conv22),conv4);mergeDate(dict);
 let off=position;
 if(!dict.entries.length&&size>128n){const tail=await bytes.read(size-128n,ID3v1_TAG_SIZE);if(tail.length===ID3v1_TAG_SIZE)parseId3v1(tail,dict);}
 if(dict.entries.some(([key])=>/^REPLAYGAIN_(TRACK|ALBUM)_(GAIN|PEAK)$/i.test(key)))throw new Mp3DemuxError('unsupported','ID3 ReplayGain tags are not supported');
 // mp3_parse_vbr_tags
 const frame=await bytes.read(off,4096);
 const first=emptyMpaHeader();let vbr:Mp3Info['vbr']=null,startPad=0,endPad=0,startSkip=0,firstDiscard=0n,lastDiscard=0n,startPts=0n,durationTs:bigint|null=null,bitRate:number|null=null,isCbr=false;
 const streamTags:[string,string][]=[];let replayGain:Mp3ReplayGain|null=null;
 {
  const v=rb32(frame,0),ret=decodeMpaHeader(first,v);
  let vbrtagSize=0;
  if(ret>=0&&first.layer===3){
   if(ret===0)vbrtagSize=first.frameSize;
   const spf=first.lsf?576:1152;
   let frames=0,headerFilesize=0,kind:'xing'|'info'|'vbri'|null=null;
   const c=new Cursor(frame,4,frame.length);
   const fsizeAll=size,pos=off+4n,fsize=fsizeAll>=pos?fsizeAll-pos:0n;
   c.pos+=[[32,17],[17,9]][first.lsf===1?1:0]![first.nbChannels===1?1:0]!;
   const tagId=(c.rb16()*65536+c.rb16())>>>0;
   isCbr=tagId===0x496e666f;
   if(tagId===0x58696e67||isCbr){
    kind=isCbr?'info':'xing';
    const flags=(c.rb16()*65536+c.rb16())>>>0;
    if(flags&1)frames=(c.rb16()*65536+c.rb16())>>>0;
    if(flags&2)headerFilesize=(c.rb16()*65536+c.rb16())>>>0;
    if(fsize&&headerFilesize){
     const a=fsize,b=BigInt(headerFilesize),min=a<b?a:b,delta=(a>b?a:b)-min;
     if(a>b&&delta>min>>4n)frames=0;
    }
    if(flags&4)c.pos+=100;
    if(flags&8)c.pos+=4;
    const version=frame.subarray(c.pos,c.pos+9);c.pos+=9;
    c.pos+=2;
    const peakRaw=(c.rb16()*65536+c.rb16())>>>0,peak=Number(rescale(BigInt(peakRaw),100000n,1n<<23n));
    let r=c.rb16(),rGain:number|null=null,aGain:number|null=null;
    if(((r>>13)&7)===1){rGain=(r&0x1ff)*10000;if(r&(1<<9))rGain=-rGain;}
    r=c.rb16();
    if(((r>>13)&7)===2){aGain=(r&0x1ff)*10000;if(r&(1<<9))aGain=-aGain;}
    c.pos+=2;
    const delays=(c.r8()<<16)|(c.r8()<<8)|c.r8();
    const tag4=String.fromCharCode(...version.subarray(0,4));
    if(tag4==='LAME'||tag4==='Lavf'||tag4==='Lavc'){
     startPad=delays>>12;endPad=delays&4095;startSkip=startPad+528+1;
     if(frames){firstDiscard=BigInt(-endPad+528+1)+BigInt(frames)*BigInt(spf);lastDiscard=BigInt(frames)*BigInt(spf);}
     startPts=rescale(BigInt(startSkip),14112000n,BigInt(first.sampleRate));
    }
    c.pos+=1+1+2+4+2;
    let crc=0;for(let i=0;i<c.pos;i++)crc=(crc>>>8)^crcArc[(crc^(frame[i]??0))&0xff]!;
    if(c.rb16()===crc){
     if(rGain!==null||aGain!==null)replayGain=Object.freeze({trackGain:rGain,trackPeak:peak,albumGain:aGain,albumPeak:0});
     let text='';for(const b of version){if(!b)break;text+=String.fromCharCode(b);}
     streamTags.push(['encoder',text]);
    }
   }
   // mp3_parse_vbri_tag: always 32 bytes after the header.
   if(rb32(frame,36)===0x56425249&&((frame[40]??0)<<8|(frame[41]??0))===1){
    kind='vbri';headerFilesize=rb32(frame,46);frames=rb32(frame,50);
   }
   if(frames||headerFilesize){
    off+=BigInt(vbrtagSize);
    vbr=Object.freeze({kind:kind!,frames,bytes:headerFilesize});
    if(frames){
     const full=BigInt(frames)*BigInt(spf);
     durationTs=rescale(full-BigInt(startPad)-BigInt(endPad),14112000n,BigInt(first.sampleRate));
     if(headerFilesize&&!isCbr)bitRate=Number(rescale(BigInt(headerFilesize),8n*BigInt(first.sampleRate),full));
    }
   }
  }
 }
 // Resynchronize: the first frame whose successor has the same fixed header bits.
 let dataOffset=off;
 {
  const window=await bytes.read(off,65536+4+1792*2+8),check=(i:number):number=>{
   if(off+BigInt(i)+4n>size)return -2;
   const header=rb32(window,i);if(!checkMpaHeader(header))return -1;
   const h=emptyMpaHeader();if(decodeMpaHeader(h,header)===1)return -1;return h.frameSize;
  };
  let i=0;
  for(;i<65536;i++){
   const frameSize=check(i);
   if(frameSize>0){
    if(i+frameSize+4>window.length)throw new Mp3DemuxError('resource-limit','MP3 resynchronization window exceeded');
    const ret=check(i+frameSize);
    if(ret>=0&&((rb32(window,i)&MP3_MASK)>>>0)===((rb32(window,i+frameSize)&MP3_MASK)>>>0))break;
   }else if(frameSize===-2)throw new Mp3DemuxError('invalid-data','Failed to find two consecutive MPEG audio frames');
  }
  if(i<65536)dataOffset=off+BigInt(i);
 }
 // The first audio frame fixes the stream parameters (the decoder/parser view).
 const head=await bytes.read(dataOffset,4),stream=emptyMpaHeader();
 if(head.length<4||decodeMpaHeader(stream,rb32(head,0))!==0){
  if(head.length>=4&&decodeMpaHeader(stream,rb32(head,0))===1)throw new Mp3DemuxError('unsupported','Free-format MP3 bitrate is not supported');
  throw new Mp3DemuxError('invalid-data','No MPEG audio frame at the MP3 data offset');
 }
 const samplesPerFrame=mpaFrameSamples(stream);
 // Stream bit rate: Xing VBR header value, else the parser's running mean of
 // frame bit rates, which is exact only when every frame shares one bit rate.
 const constantRate=await isConstantBitRate(bytes,dataOffset,stream.bitRate);
 const streamBitRate=bitRate??(constantRate?stream.bitRate:null);
 if(durationTs===null&&streamBitRate!==null){
  const filesize=size-dataOffset;
  if(filesize>0n)durationTs=rescale(filesize,8n*14112000n,BigInt(streamBitRate));
 }
 const startUs=rescale(startPts,1000000n,14112000n);
 let formatDurationUs:bigint|null=null,formatBitRate:number|null=null;
 if(durationTs!==null){
  const duration=rescale(durationTs,1000000n,14112000n),end=startUs+duration;
  formatDurationUs=duration>end-startUs?duration:end-startUs;
  if(formatDurationUs>0n)formatBitRate=Math.trunc(Number(size)*8*1000000/Number(formatDurationUs));
 }
 const info:Mp3Info=Object.freeze({
  codec:stream.layer===1?'mp1':stream.layer===2?'mp2':'mp3',sampleRate:stream.sampleRate,channels:stream.nbChannels,samplesPerFrame,lsf:stream.lsf===1,layer:stream.layer,timeBase:MP3_TIME_BASE,
  startPts,durationTs,bitRate:streamBitRate,formatStartTimeUs:startUs,formatDurationUs,formatBitRate,size,probeScore:probe.score>0?probe.score:null,
  dataOffset,startSkipSamples:startSkip,firstDiscardSample:firstDiscard,lastDiscardSample:lastDiscard,vbr,
  tags:textEntries(dict.entries),tagBytes:byteEntries(dict.entries),streamTags:textEntries(streamTags),streamTagBytes:byteEntries(streamTags),replayGain
 });
 return Object.freeze({info,packets:()=>mp3Packets(bytes,info,stream)});
}
async function isConstantBitRate(bytes:Bytes,start:bigint,rate:number):Promise<boolean>{
 const h=emptyMpaHeader(),chunk=1<<16;let at=start,base=start,window:Uint8Array=new Uint8Array(0);
 for(;;){
  if(at+4n>base+BigInt(window.length)){base=at;window=await bytes.read(at,chunk);if(window.length<4)return true;}
  const index=Number(at-base);
  if(decodeMpaHeader(h,rb32(window,index))!==0)return true;
  if(h.bitRate!==rate)return false;
  at+=BigInt(h.frameSize);
 }
}
/** Samples per frame as ff_mpa_decode_header reports them. */
const mpaFrameSamples=(h:MpaHeader)=>h.layer===1?384:h.layer===2||!h.lsf?1152:576;
const SAME_HEADER_MASK=(0xffe00000|(3<<17)|(3<<10)|(3<<19))>>>0;
/** The mpegaudio parser over the demuxer byte stream from data_offset. */
async function* mp3Packets(bytes:Bytes,info:Mp3Info,stream:MpaHeader):AsyncIterable<Mp3Packet>{
 const size=bytes.size,h=emptyMpaHeader();
 let at=info.dataOffset,pts=0n,firstHeader:number|null=null,skip=0;
 const rate=BigInt(info.sampleRate),toSamples=(ts:bigint)=>rescale(ts,rate,14112000n);
 while(at<size){
  const head=await bytes.read(at,4);
  const header=head.length===4?rb32(head,0):0;
  if(head.length<4||decodeMpaHeader(h,header)!==0){
   // Trailing bytes without a frame: an ID3v1/APE tag (dropped by the
   // parser at flush) or junk the decoder would reject and drop.
   const rest=await bytes.read(at,Number(size-at<256n?size-at:256n));
   const text=String.fromCharCode(...rest.subarray(0,8));
   // A tag followed by further frames (a concatenation of tagged files) is junk the parser resyncs past in Native, where
   // only the tags at the end of the file are excluded; that resync is not ported.
   if(text.startsWith('TAG')&&size-at>=BigInt(ID3v1_TAG_SIZE)){if(await hasLaterFrame(bytes,at+BigInt(ID3v1_TAG_SIZE),stream.layer))throw new Mp3DemuxError('unsupported','Junk between MP3 frames is not supported (an ID3v1 tag followed by more frames)');return;}
   if(text==='APETAGEX'&&size-at>=BigInt(APE_TAG_FOOTER_BYTES)){
    const flags=rest.length>=24?(rest[20]!|rest[21]!<<8|rest[22]!<<16|rest[23]!<<24)>>>0:0,tagSize=rest.length>=16?BigInt((rest[12]!|rest[13]!<<8|rest[14]!<<16|rest[15]!<<24)>>>0):0n;
    if(await hasLaterFrame(bytes,at+BigInt(APE_TAG_FOOTER_BYTES)+(flags&0x20000000?tagSize:0n),stream.layer))throw new Mp3DemuxError('unsupported','Junk between MP3 frames is not supported (an APE tag followed by more frames)');
    return;
   }
   if(await hasLaterFrame(bytes,at,stream.layer))throw new Mp3DemuxError('unsupported','Junk between MP3 frames is not supported');
   return;
  }
  if(firstHeader!==null&&((header&SAME_HEADER_MASK)>>>0)!==((firstHeader&SAME_HEADER_MASK)>>>0))throw new Mp3DemuxError('unsupported','MPEG audio parameter changes within the stream are not supported');
  if(h.nbChannels!==stream.nbChannels)throw new Mp3DemuxError('unsupported','MPEG audio channel count changes within the stream are not supported');
  firstHeader??=header;
  const length=Number(size-at<BigInt(h.frameSize)?size-at:BigInt(h.frameSize)),data=await bytes.read(at,length);
  const duration=rescale(BigInt(mpaFrameSamples(h)),14112000n,rate);
  let discard=0;
  if(info.firstDiscardSample){
   const sample=toSamples(pts),dur=toSamples(duration),endSample=sample+dur;
   if(dur>0n&&endSample>=info.firstDiscardSample&&sample<info.lastDiscardSample)discard=Number(endSample-info.firstDiscardSample<dur?endSample-info.firstDiscardSample:dur);
  }
  if(info.startSkipSamples&&pts===0n)skip=info.startSkipSamples;
  yield Object.freeze({data,position:at,pts,duration,skipSamples:skip,discardPadding:discard});
  skip=0;pts+=duration;at+=BigInt(length);
 }
}
async function hasLaterFrame(bytes:Bytes,at:bigint,layer:number):Promise<boolean>{
 if(at>=bytes.size)return false;
 const rest=await bytes.read(at,Number(bytes.size-at<65536n?bytes.size-at:65536n));
 for(let i=0;i+4<=rest.length;i++){const h=emptyMpaHeader();if(decodeMpaHeader(h,rb32(rest,i))===0&&h.layer===layer)return true;}
 return false;
}
