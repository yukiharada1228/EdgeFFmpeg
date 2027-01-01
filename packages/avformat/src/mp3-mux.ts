// SPDX-License-Identifier: LGPL-2.1-or-later
// The MP3 muxer of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavformat/mp3enc.c for one MPEG audio
// layer III stream (no attached pictures): mp3_init, mp3_write_header, mp3_write_xing (the dummy header's bit-rate search,
// the Xing/LAME frame), mp3_xing_add_frame (lame's VbrTag.c bag table), mp3_write_audio_packet (the variable bit-rate flag,
// the audio CRC and size, encoder delay/padding from AV_PKT_DATA_SKIP_SAMPLES), mp3_update_xing (Info for CBR, frames,
// size, TOC, ReplayGain, delay/padding, music length and CRCs) and id3v1_create_tag; libavformat/id3v2enc.c
// (ff_id3v2_start, write_metadata with ff_id3v2_34/4_metadata_conv and id3v2_3_metadata_split_date, id3v2_put_ttag with
// the ISO-8859/UTF-16 choice, id3v2_put_priv, ff_id3v2_finish), libavformat/aviobuf.c avio_put_str16le and
// libavutil/crc.c AV_CRC_16_ANSI_LE. It does no I/O: the route feeds every packet once to account() and then writes the
// header bytes (with the Xing frame as mp3_update_xing rewrites it at the trailer), the packets and the ID3v1 tail.
// Copyright (c) 2003 Fabrice Bellard. See ../NOTICE-MP3-MUXER.
import {decodeMpaHeader,emptyMpaHeader} from '@edge-ffmpeg/avcodec';
import {id3v1Genres} from '@edge-ffmpeg/containers';
import {Dict,AV_DICT_MULTIKEY,AV_DICT_DEDUP,strcasecmp} from './ffprobe/dict.js';
import type {MetadataConv} from './ffprobe/dict.js';

/** A muxer failure with Native's logged line and the avformat_write_header status (exit code). */
export class Mp3MuxError extends Error {
 constructor(message:string,readonly exitCode:number,readonly reason:string){super(message);this.name='Mp3MuxError';}
}
const EINVAL=234;
const einval=(message:string)=>new Mp3MuxError(message,EINVAL,'Invalid argument');

/** Byte strings: every UTF-16 code unit holds one byte, as in ./ffprobe/dict.ts. */
export const bytesToByteString=(bytes:Uint8Array):string=>{let out='';for(let i=0;i<bytes.length;i+=8192)out+=String.fromCharCode(...bytes.subarray(i,i+8192));return out;};
export const byteStringToBytes=(text:string):Uint8Array=>{const out=new Uint8Array(text.length);for(let i=0;i<text.length;i++)out[i]=text.charCodeAt(i)&255;return out;};
/** UTF-8 text as a byte string (the C char sequence the CLI stores for an argv value). */
export const utf8ByteString=(text:string):string=>bytesToByteString(new TextEncoder().encode(text));

/** ff_id3v2_34_metadata_conv (libavformat/id3v2.c). */
const ID3V2_34_CONV:readonly MetadataConv[]=[
 ['TALB','album'],['TCOM','composer'],['TCON','genre'],['TCOP','copyright'],['TENC','encoded_by'],['TIT2','title'],['TLAN','language'],
 ['TPE1','artist'],['TPE2','album_artist'],['TPE3','performer'],['TPOS','disc'],['TPUB','publisher'],['TRCK','track'],['TSSE','encoder'],['USLT','lyrics'],
].map(([native,generic])=>({native:native!,generic:generic!}));
/** ff_id3v2_4_metadata_conv. */
const ID3V2_4_CONV:readonly MetadataConv[]=[
 ['TCMP','compilation'],['TDRC','date'],['TDRL','date'],['TDEN','creation_time'],['TSOA','album-sort'],['TSOP','artist-sort'],['TSOT','title-sort'],['TSST','disc_subtitle'],['TIT1','grouping'],
].map(([native,generic])=>({native:native!,generic:generic!}));
/** ff_id3v2_tags, ff_id3v2_4_tags and ff_id3v2_3_tags. */
const ID3V2_TAGS=new Set(['TALB','TBPM','TCOM','TCON','TCOP','TDLY','TENC','TEXT','TFLT','TIT1','TIT2','TIT3','TKEY','TLAN','TLEN','TMED','TOAL','TOFN','TOLY','TOPE','TOWN','TPE1','TPE2','TPE3','TPE4','TPOS','TPUB','TRCK','TRSN','TRSO','TSRC','TSSE']);
const ID3V2_4_TAGS=new Set(['TDEN','TDOR','TDRC','TDRL','TDTG','TIPL','TMCL','TMOO','TPRO','TSOA','TSOP','TSOT','TSST']);
const ID3V2_3_TAGS=new Set(['TDAT','TIME','TORY','TRDA','TSIZ','TYER']);
const ID3V2_PRIV_METADATA_PREFIX='id3v2_priv.';
const ID3V2_ENCODING_ISO8859=0,ID3V2_ENCODING_UTF16BOM=1,ID3V2_ENCODING_UTF8=3;
const ID3V2_HEADER_SIZE=10,ID3V1_TAG_SIZE=128,ID3V1_GENRE_MAX=191;

/** ff_metadata_conv(pm, d_conv, NULL): generic keys to the native frame ids, rebuilt with MULTIKEY|DEDUP. */
function metadataConvTo(source:Dict,dConv:readonly MetadataConv[]):Dict{
 const destination=new Dict();
 for(const entry of source.entries){
  let key=entry.key;
  for(const conv of dConv)if(strcasecmp(key,conv.generic)===0){key=conv.native;break;}
  destination.set(key,entry.value,AV_DICT_MULTIKEY|AV_DICT_DEDUP);
 }
 return destination;
}
/** id3v2_3_metadata_split_date: "date" as TYER (and TDAT for YYYY-MM-DD), every entry set again with flags 0. */
function splitDate(source:Dict):Dict{
 const destination=new Dict(),digit=(c:string|undefined,lo:string,hi:string)=>c!==undefined&&c>=lo&&c<=hi;
 for(const entry of source.entries){
  if(strcasecmp(entry.key,'date')!==0){destination.set(entry.key,entry.value,0);continue;}
  const value=entry.value;let i=0;
  while(i<value.length&&value[i]!>='0'&&value[i]!<='9')i++;
  if(i===value.length||value[i]==='-'){
   destination.set('TYER',value.slice(0,4),0);
   if(value[i]==='-'&&digit(value[i+1],'0','1')&&digit(value[i+2],'0','9')&&value[i+3]==='-'&&digit(value[i+4],'0','3')&&digit(value[i+5],'0','9')&&(i+6===value.length||value[i+6]===' '))
    destination.set('TDAT',value.slice(i+4,i+6)+value.slice(i+1,i+3),0);
  }else destination.set(entry.key,value,0);
 }
 return destination;
}

/** A growable byte sink (the avio dynamic buffer). */
class Sink {
 private chunks:number[]=[];
 get length():number{return this.chunks.length;}
 w8(value:number):void{this.chunks.push(value&255);}
 wb16(value:number):void{this.w8(value>>>8);this.w8(value);}
 wl16(value:number):void{this.w8(value);this.w8(value>>>8);}
 wb24(value:number):void{this.w8(value>>>16);this.wb16(value);}
 wb32(value:number):void{this.wb16(value>>>16);this.wb16(value);}
 fill(value:number,count:number):void{for(let i=0;i<count;i++)this.w8(value);}
 write(bytes:Uint8Array|readonly number[]):void{for(const b of bytes)this.w8(b);}
 /** avio_put_str over a byte string: the bytes up to the first NUL, then NUL. */
 putStr(text:string):void{for(let i=0;i<text.length;i++){const c=text.charCodeAt(i)&255;if(!c)break;this.w8(c);}this.w8(0);}
 bytes():Uint8Array{return Uint8Array.from(this.chunks);}
}
const byteAt=(text:string,i:number)=>i<text.length?text.charCodeAt(i)&255:0;
/** avio_put_str16le (put_str16 with GET_UTF8 and PUT_UTF16): invalid sequences are skipped with a logged error. */
function putStr16le(sink:Sink,text:string,warnings:string[]):void{
 let q=0;
 while(byteAt(text,q)){
  let val=byteAt(text,q++),invalid=false;
  const top0=(val&128)>>1;
  if((val&0xc0)===0x80||val>=0xfe)invalid=true;
  else{
   let top=top0;
   while(val&top){const tmp=byteAt(text,q++)-128;if(tmp>>6||tmp<0){invalid=true;break;}val=(val<<6)+tmp;top<<=5;}
   if(!invalid)val&=(top<<1)-1;
  }
  if(invalid){warnings.push('Invalid UTF8 sequence in avio_put_str16le');if(!byteAt(text,q-1))break;continue;}
  val>>>=0;
  if(val<0x10000)sink.wl16(val);else{sink.wl16(0xd800|((val-0x10000)>>>10));sink.wl16(0xdc00|((val-0x10000)&0x3ff));}
 }
 sink.wl16(0);
}
const isAscii=(text:string)=>{for(let i=0;i<text.length;i++){const c=text.charCodeAt(i)&255;if(!c)break;if(c>=128)return false;}return true;};
function encodeString(sink:Sink,text:string,enc:number,warnings:string[]):void{
 if(enc===ID3V2_ENCODING_UTF16BOM){sink.wl16(0xfeff);putStr16le(sink,text,warnings);}else sink.putStr(text);
}
/** id3v2_put_size: a 28-bit sync-safe integer. */
const putSize=(sink:Sink,size:number)=>{sink.w8(size>>>21&0x7f);sink.w8(size>>>14&0x7f);sink.w8(size>>>7&0x7f);sink.w8(size&0x7f);};
const fourcc=(tag:string)=>((tag.charCodeAt(0)<<24)|(tag.charCodeAt(1)<<16)|(tag.charCodeAt(2)<<8)|tag.charCodeAt(3))>>>0;

/** The ID3v2 tag mp3_write_header writes (ff_id3v2_start, ff_id3v2_write_metadata, ff_id3v2_finish with the default
 * metadata_header_padding -1, so 10 bytes of padding). `metadata` is converted in place like s->metadata. */
export function writeId3v2(version:3|4,metadata:{dict:Dict},warnings:string[]):Uint8Array{
 const sink=new Sink();
 sink.wb32(((0x49<<24)|(0x44<<16)|(0x33<<8)|version)>>>0);sink.w8(0);sink.w8(0);
 const sizePos=sink.length;sink.wb32(0);
 const enc=version===3?ID3V2_ENCODING_UTF16BOM:ID3V2_ENCODING_UTF8;
 let len=0;
 const putFrameHeader=(tag:number,size:number)=>{sink.wb32(tag);if(version===3)sink.wb32(size);else putSize(sink,size);sink.wb16(0);};
 const putTtag=(str1:string,str2:string|null,tag:number):number=>{
  const body=new Sink();let encoding=enc;
  if(encoding===ID3V2_ENCODING_UTF16BOM&&isAscii(str1)&&(str2===null||isAscii(str2)))encoding=ID3V2_ENCODING_ISO8859;
  body.w8(encoding);encodeString(body,str1,encoding,warnings);if(str2!==null)encodeString(body,str2,encoding,warnings);
  const bytes=body.bytes();putFrameHeader(tag,bytes.length);sink.write(bytes);
  return bytes.length+ID3V2_HEADER_SIZE;
 };
 let dict=metadataConvTo(metadata.dict,ID3V2_34_CONV);
 dict=version===3?splitDate(dict):metadataConvTo(dict,ID3V2_4_CONV);
 metadata.dict=dict;
 const cKey=(key:string)=>{const at=key.indexOf('\0');return at<0?key:key.slice(0,at);};
 for(const entry of dict.entries){
  const key=cKey(entry.key);
  if(key[0]==='T'&&key.length===4){
   if(ID3V2_TAGS.has(key)){len+=putTtag(entry.value,null,fourcc(key));continue;}
   if((version===3?ID3V2_3_TAGS:ID3V2_4_TAGS).has(key)){len+=putTtag(entry.value,null,fourcc(key));continue;}
  }
  if(key.startsWith(ID3V2_PRIV_METADATA_PREFIX)){
   const owner=key.slice(ID3V2_PRIV_METADATA_PREFIX.length),body=new Sink(),data=cKey(entry.value);
   body.putStr(owner);
   for(let i=0;i<data.length;){
    if(data.startsWith('\\x',i)){
     i+=2;const hex=/^[0-9a-fA-F]{2}/.exec(data.slice(i,i+2));
     if(!hex)throw einval(`Invalid escape '\\x${data.slice(i,i+2)}' in metadata tag '${ID3V2_PRIV_METADATA_PREFIX}${owner}'.`);
     body.w8(parseInt(hex[0],16));i+=2;
    }else body.w8(data.charCodeAt(i++));
   }
   const bytes=body.bytes();putFrameHeader(fourcc('PRIV'),bytes.length);sink.write(bytes);
   len+=bytes.length+ID3V2_HEADER_SIZE;continue;
  }
  len+=putTtag(key,entry.value,fourcc('TXXX'));
 }
 // ff_id3v2_finish: av_clip(-1 -> 10, 10, 268435455 - len) bytes of padding, then the sync-safe tag size.
 const padding=10>268435455-len?268435455-len:10;
 sink.fill(0,padding);len+=padding;
 const out=sink.bytes();
 out[sizePos]=len>>>21&0x7f;out[sizePos+1]=len>>>14&0x7f;out[sizePos+2]=len>>>7&0x7f;out[sizePos+3]=len&0x7f;
 return out;
}

/** atoi over a byte string (strtol with its long clamp, narrowed to int). */
function atoi(text:string):number{
 const match=/^[ \t\n\v\f\r]*([+-]?)(\d+)/.exec(text);if(!match)return 0;
 let value=BigInt(match[1]+match[2]!);const max=(1n<<63n)-1n;value=value>max?max:value< -max-1n?-max-1n:value;
 return Number(BigInt.asIntN(32,value));
}
/** id3v1_create_tag over the format metadata as the ID3v2 writer left it; null when no field was set (count 0). */
export function id3v1Tag(metadata:Dict):Uint8Array|null{
 const buf=new Uint8Array(ID3V1_TAG_SIZE);buf[0]=0x54;buf[1]=0x41;buf[2]=0x47;
 let count=0;
 // av_strlcpy(buf + offset, value, size): at most size-1 bytes and a NUL.
 const strlcpy=(offset:number,value:string,size:number)=>{let i=0;for(;i<size-1&&i<value.length;i++){const c=value.charCodeAt(i)&255;if(!c)break;buf[offset+i]=c;}buf[offset+i]=0;};
 const set=(key:string,offset:number,size:number)=>{const value=metadata.get(key);if(value!==null){strlcpy(offset,value,size);count++;}};
 set('TIT2',3,31);set('TPE1',33,31);set('TALB',63,31);
 const year=metadata.get('TYER')??metadata.get('TDRC')??metadata.get('TDAT');
 if(year!==null){strlcpy(93,year,5);count++;}
 set('comment',97,31);
 const track=metadata.get('TRCK');
 if(track!==null){buf[125]=0;buf[126]=atoi(track)&255;count++;}
 buf[127]=0xff;
 const genre=metadata.get('TCON');
 if(genre!==null)for(let i=0;i<=ID3V1_GENRE_MAX;i++)if(strcasecmp(genre,id3v1Genres[i]!)===0){buf[127]=i;count++;break;}
 return count>0?buf:null;
}

/** AV_CRC_16_ANSI_LE (reflected 0xA001), as av_crc continues a running value. */
const CRC16_LE=(()=>{const table=new Uint16Array(256);for(let i=0;i<256;i++){let c=i;for(let k=0;k<8;k++)c=c&1?(c>>>1)^0xa001:c>>>1;table[i]=c;}return table;})();
export function crc16AnsiLe(crc:number,data:Uint8Array,length=data.length):number{for(let i=0;i<length;i++)crc=(crc>>>8)^CRC16_LE[(crc^data[i]!)&255]!;return crc&0xffff;}

/** ff_mpa_freq_tab and ff_mpa_bitrate_tab[lsf][layer 3 - 1]. */
const MPA_FREQ=[44100,48000,32000];
const MPA_BITRATE_L3=[[0,32,40,48,56,64,80,96,112,128,160,192,224,256,320],[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160]];
const XING_NUM_BAGS=400,XING_TOC_SIZE=100,XING_SIZE=156;
/** xing_offtbl[lsf][mono]. */
const XING_OFFTBL=[[32,17],[17,9]];

/** AVReplayGain as the stream's coded side data carries it (gains in microbels, INT32_MIN for unknown). */
export interface Mp3MuxReplayGain {readonly trackGain:number|null;readonly trackPeak:number;readonly albumGain:number|null}
export interface Mp3MuxOptions {
 /** -id3v2_version (0 disables the tag), -write_id3v1 and -write_xing, already parsed. */
 readonly id3v2Version:0|3|4;readonly writeId3v1:boolean;readonly writeXing:boolean;
 /** The output format metadata after copy_meta, of_add_metadata and init_muxer's encoder entry. */
 readonly metadata:Dict;
 /** The output stream's "encoder" metadata value (byte string), or null. */
 readonly streamEncoder:string|null;
 readonly sampleRate:number;readonly channels:number;readonly bitRate:number;
 readonly replayGain:Mp3MuxReplayGain|null;
}
/** The AV_PKT_DATA_SKIP_SAMPLES side data of one packet (present when either value is nonzero), or null. */
export interface Mp3SkipSideData {readonly skipSamples:number;readonly discardPadding:number}

/**
 * One mp3 muxer instance. The constructor runs mp3_write_header (ID3v2 and the empty Xing frame); account() is
 * mp3_write_audio_packet without the write; finish() is mp3_write_trailer. header() then returns the bytes before the
 * first packet exactly as they stand in the finished file.
 */
export class Mp3Muxer {
 readonly warnings:string[]=[];
 private readonly id3:Uint8Array;
 private readonly metadata:{dict:Dict};
 private xingFrame:Uint8Array|null=null;
 private xingOffset=0;
 private audioCrc=0;private audioSize=0;
 private frames=0;private size=0;private want=1;private seen=0;private pos=0;
 private readonly bag=new Array<number>(XING_NUM_BAGS).fill(0);
 private initialBitrate=0;private variableBitrate=false;
 private delay=0;private padding=0;
 private tail:Uint8Array|null=null;private finished=false;
 constructor(private readonly options:Mp3MuxOptions){
  this.metadata={dict:options.metadata.clone()};
  this.id3=options.id3v2Version?writeId3v2(options.id3v2Version,this.metadata,this.warnings):new Uint8Array(0);
  this.writeXing();
 }
 /** mp3_write_xing for a seekable output. */
 private writeXing():void{
  const o=this.options;
  if(!o.writeXing)return;
  let ver=0,srateIdx=-1;
  for(let i=0;i<MPA_FREQ.length;i++){
   const base=MPA_FREQ[i]!;
   if(o.sampleRate===base)ver=3;else if(o.sampleRate===base>>1)ver=2;else if(o.sampleRate===base>>2)ver=0;else continue;
   srateIdx=i;break;
  }
  if(srateIdx<0){this.warnings.push('Unsupported sample rate, not writing Xing header.');return;}
  let channels:number;
  if(o.channels===1)channels=3;else if(o.channels===2)channels=0;else{this.warnings.push('Unsupported number of channels, not writing Xing header.');return;}
  let header=((0xff<<24)|((0x7<<5|ver<<3|0x1<<1|0x1)<<16)|((srateIdx<<2)<<8)|(channels<<6))>>>0;
  let best=-1,bestError=Infinity;
  for(let idx=1;idx<15;idx++){
   const error=Math.abs(1000*MPA_BITRATE_L3[ver!==3?1:0]![idx]!-o.bitRate);
   if(error<bestError){bestError=error;best=idx;}
  }
  const mpah=emptyMpaHeader();let bytesNeeded=0;
  for(let idx=best;;idx++){
   if(idx===15)return;
   const mask=idx<<12;header=(header|mask)>>>0;
   if(decodeMpaHeader(mpah,header)<0)throw new Error('mp3 muxer: invalid dummy MPEG audio header');
   this.xingOffset=XING_OFFTBL[mpah.lsf===1?1:0]![mpah.nbChannels===1?1:0]!+4;
   bytesNeeded=this.xingOffset+XING_SIZE;
   if(bytesNeeded<=mpah.frameSize)break;
   header=(header&~mask)>>>0;
  }
  const s=new Sink();
  s.wb32(header);s.fill(0,this.xingOffset-4);s.write([0x58,0x69,0x6e,0x67]);s.wb32(0x0f);
  this.size=mpah.frameSize;this.want=1;this.seen=0;this.pos=0;
  s.wb32(0);s.wb32(0);
  for(let i=0;i<XING_TOC_SIZE;i++)s.w8(Math.trunc(255*i/XING_TOC_SIZE));
  s.wb32(0);
  const enc=o.streamEncoder;
  if(enc!==null){
   const str=enc.indexOf('\0')<0?enc:enc.slice(0,enc.indexOf('\0')),encoder=new Uint8Array(9);
   if(str.length>9&&str==='Lavc libmp3lame')encoder.set([0x4c,0x61,0x76,0x66,0x20,0x6c,0x61,0x6d,0x65]);
   else for(let i=0;i<Math.min(str.length,9);i++)encoder[i]=str.charCodeAt(i)&255;
   s.write(encoder);
  }else s.write([0x4c,0x61,0x76,0x66,0,0,0,0,0]);
  s.w8(0);s.w8(0);s.fill(0,8);s.w8(0);s.w8(0);s.wb24(0);
  s.w8(0);s.w8(0);s.wb16(0);
  s.wb32(0);s.wb16(0);s.wb16(0);
  s.fill(0,mpah.frameSize-bytesNeeded);
  this.xingFrame=s.bytes();
  this.audioSize=this.xingFrame.length;
 }
 /** mp3_xing_add_frame. */
 private addFrame(size:number):void{
  this.frames=(this.frames+1)|0;this.seen=(this.seen+1)>>>0;this.size=(this.size+size)|0;
  if(this.want===this.seen){
   this.bag[this.pos]=this.size;
   if(XING_NUM_BAGS===++this.pos){
    for(let i=1;i<XING_NUM_BAGS;i+=2)this.bag[i>>1]=this.bag[i]!;
    this.want=(this.want*2)>>>0;this.pos=XING_NUM_BAGS/2;
   }
   this.seen=0;
  }
 }
 /** mp3_write_audio_packet, accounting only (ff_raw_write_packet writes the data unchanged). */
 account(data:Uint8Array,side:Mp3SkipSideData|null):void{
  if(this.finished)throw new Error('mp3 muxer: packet after the trailer');
  if(data.length<4)return;
  const h=((data[0]!<<24)|(data[1]!<<16)|(data[2]!<<8)|data[3]!)>>>0,mpah=emptyMpaHeader();
  if(decodeMpaHeader(mpah,h)>=0){
   if(!this.initialBitrate)this.initialBitrate=mpah.bitRate;
   if(mpah.bitRate===0||this.initialBitrate!==mpah.bitRate)this.variableBitrate=true;
  }else this.warnings.push(`Audio packet of size ${data.length} (starting with ${h.toString(16).toUpperCase().padStart(8,'0')}...) is invalid, writing it anyway.`);
  if(this.xingOffset){
   this.addFrame(data.length);
   this.audioSize=(this.audioSize+data.length)>>>0;
   this.audioCrc=crc16AnsiLe(this.audioCrc,data);
   if(side){
    this.padding=Math.max(side.discardPadding+528+1,0);
    if(!this.delay)this.delay=Math.max(side.skipSamples-528-1,0);
   }else this.padding=0;
  }
 }
 /** mp3_write_trailer: the ID3v1 tag (with -write_id3v1) and the mp3_update_xing rewrite. */
 finish():void{
  if(this.finished)return;
  this.finished=true;
  if(this.options.writeId3v1)this.tail=id3v1Tag(this.metadata.dict);
  if(this.xingOffset&&this.xingFrame)this.updateXing(this.xingFrame);
 }
 private updateXing(frame:Uint8Array):void{
  const at=this.xingOffset,view=new DataView(frame.buffer,frame.byteOffset,frame.byteLength);
  if(!this.variableBitrate)frame.set([0x49,0x6e,0x66,0x6f],at);
  view.setUint32(at+8,this.frames>>>0);view.setUint32(at+12,this.size>>>0);
  const toc=at+16;frame[toc]=0;
  for(let i=1;i<XING_TOC_SIZE;i++){
   const j=Math.trunc(i*this.pos/XING_TOC_SIZE),seekPoint=Number(256n*BigInt(this.bag[j]!)/BigInt(this.size));
   frame[toc+i]=Math.min(seekPoint,255)&255;
  }
  const rg=this.options.replayGain;
  if(rg){
   view.setUint32(at+131,Number(rescaleNearInf(BigInt(rg.trackPeak),1n<<23n,100000n))>>>0);
   const gainWord=(gain:number,flag:number)=>{let val=Math.abs(Math.trunc(gain/10000))&511;val|=(gain<0?1:0)<<9;val|=flag;return val&0xffff;};
   if(rg.trackGain!==null)view.setUint16(at+135,gainWord(rg.trackGain,1<<13));
   if(rg.albumGain!==null)view.setUint16(at+137,gainWord(rg.albumGain,1<<14));
  }
  if(this.delay>=1<<12){this.delay=(1<<12)-1;this.warnings.push('Too many samples of initial padding.');}
  if(this.padding>=1<<12){this.padding=(1<<12)-1;this.warnings.push('Too many samples of trailing padding.');}
  const delays=((this.delay<<12)+this.padding)>>>0;
  frame[at+141]=delays>>>16&255;frame[at+142]=delays>>>8&255;frame[at+143]=delays&255;
  view.setUint32(at+XING_SIZE-8,this.audioSize>>>0);view.setUint16(at+XING_SIZE-4,this.audioCrc);
  view.setUint16(at+XING_SIZE-2,crc16AnsiLe(0,frame,190));
 }
 /** The bytes before the first packet: the ID3v2 tag and the (final) Xing frame. */
 header():Uint8Array{
  if(!this.finished)throw new Error('mp3 muxer: header before the trailer');
  const xing=this.xingFrame??new Uint8Array(0),out=new Uint8Array(this.id3.length+xing.length);
  out.set(this.id3,0);out.set(xing,this.id3.length);return out;
 }
 /** The ID3v1 tag after the last packet, or null. */
 trailer():Uint8Array|null{return this.tail;}
}
/** av_rescale (AV_ROUND_NEAR_INF) for non-negative operands. */
const rescaleNearInf=(a:bigint,b:bigint,c:bigint)=>(a*b+c/2n)/c;
