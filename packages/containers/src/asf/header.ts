// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of libavformat/asfdec_f.c asf_read_header and its object readers, with libavformat/riffdec.c
// ff_get_wav_header, libavformat/metadata.c ff_metadata_conv and libavutil/dict.c av_dict_set (pinned FFmpeg 946fcce0). See NOTICE-ASF.
import {AsfError,AsfIo} from './io.js';
import {asfGuids,sameGuid} from './guids.js';
import {asfVideoCodec,asfWavCodec,audioFrameDuration} from './codecs.js';
import type {AsfCodec} from './codecs.js';
import {asfLanguage} from './language.js';
export interface AsfRational {readonly num:number;readonly den:number}
export interface AsfPayloadExtension {readonly type:number;readonly size:number}
export interface AsfStreamHeader {
  /** AVStream index. */
  readonly index:number;
  /** ASF stream number (st->id). */
  readonly id:number;
  readonly type:'audio'|'video';
  readonly codec:AsfCodec;
  readonly codecTag:number;
  readonly width:number;
  readonly height:number;
  readonly bitsPerCodedSample:number;
  readonly sampleRate:number;
  readonly channels:number;
  /** Native channel mask, or null for an unspecified order. */
  readonly channelMask:bigint|null;
  readonly blockAlign:number;
  readonly bitRate:bigint;
  readonly extradata:Uint8Array|null;
  /** st->duration in 1/1000 units, or null (AV_NOPTS_VALUE). */
  readonly duration:bigint|null;
  /** st->sample_aspect_ratio from the AspectRatioX/Y metadata; 0/1 when unset. */
  readonly sampleAspectRatio:AsfRational;
  readonly metadata:readonly (readonly [string,string])[];
}
export interface AsfStreamState {readonly id:number;readonly payloadExtensions:readonly AsfPayloadExtension[];readonly dsSpan:number;readonly dsPacketSize:number;readonly dsChunkSize:number}
export interface AsfHeader {
  readonly preroll:number;
  readonly flags:number;
  readonly fileSize:bigint;
  readonly playTime:bigint;
  readonly minPacketSize:number;
  readonly maxPacketSize:number;
  readonly streams:readonly AsfStreamHeader[];
  /** Per ASF stream number (0..127): descrambling and payload extension state used while reading packets. */
  readonly streamStates:ReadonlyMap<number,AsfStreamState>;
  /** asfid2avid */
  readonly streamIndexById:ReadonlyMap<number,number>;
  /** Global metadata after ff_metadata_conv, in AVDictionary order (duplicates kept as native MULTIKEY entries). */
  readonly metadata:readonly (readonly [string,string])[];
  readonly dataObjectOffset:bigint;
  /** null when asf_read_header leaves data_object_size at (uint64_t)-1. */
  readonly dataObjectSize:bigint|null;
  readonly dataOffset:bigint;
}
export interface AsfHeaderOptions {readonly maxReadBytes:number;readonly maxHeaderBytes:number;readonly signal?:AbortSignal}
const INT_MAX=0x7fffffff,LEN=22;
const refuse=(message:string):never=>{throw new AsfError('unsupported',message);};
/** av_dict_set(..., 0) and AV_DICT_MULTIKEY|AV_DICT_DEDUP on an ordered entry list (ASCII case-insensitive keys). */
export class AsfDictionary {
  readonly entries:[string,string][]=[];
  private find(key:string,from=0):number{const upper=key.toUpperCase();for(let i=from;i<this.entries.length;i++)if(asciiUpper(this.entries[i]![0])===asciiUpper(upper))return i;return -1;}
  set(key:string,value:string):void{const i=this.find(key);if(i>=0){const last=this.entries.pop()!;if(i<this.entries.length)this.entries[i]=last;}this.entries.push([key,value]);}
  setDedup(key:string,value:string):void{for(let i=this.find(key);i>=0;i=this.find(key,i+1))if(this.entries[i]![1]===value)return;this.entries.push([key,value]);}
}
function asciiUpper(text:string):string{return text.replace(/[a-z]/g,c=>c.toUpperCase());}
const metadataConversion:readonly (readonly [string,string])[]=[
  ['WM/AlbumArtist','album_artist'],['WM/AlbumTitle','album'],['Author','artist'],['Description','comment'],['WM/Composer','composer'],['WM/EncodedBy','encoded_by'],
  ['WM/EncodingSettings','encoder'],['WM/Genre','genre'],['WM/Language','language'],['WM/OriginalFilename','filename'],['WM/PartOfSet','disc'],['WM/SetSubTitle','disc_subtitle'],
  ['WM/Publisher','publisher'],['WM/Tool','encoder'],['WM/TrackNumber','track'],['WM/MediaStationCallSign','service_provider'],['WM/MediaStationName','service_name'],
];
/** ff_metadata_conv(&s->metadata, NULL, ff_asf_metadata_conv). */
function convertMetadata(source:AsfDictionary):[string,string][]{
  const out=new AsfDictionary();
  for(const [key,value] of source.entries){const hit=metadataConversion.find(([native])=>asciiUpper(native)===asciiUpper(key));out.setDedup(hit?hit[1]:key,value);}
  return out.entries;
}
// ignoreBOM keeps a leading U+FEFF, which the C strings keep too.
const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
function text(bytes:Uint8Array):string{
  const end=bytes.indexOf(0),view=end<0?bytes:bytes.subarray(0,end);
  try{return decoder.decode(view);}catch{return refuse('ASF metadata that is not valid UTF-8 after conversion is not implemented');}
}
/** ff_dict_set_timestamp: gmtime_r, strftime("%Y-%m-%dT%H:%M:%S") and ".%06dZ" with C truncating division. */
export function asfTimestamp(timestamp:bigint):string{
  const seconds=timestamp/1000000n,micro=Number(timestamp%1000000n),ms=Number(seconds)*1000;
  if(!Number.isSafeInteger(ms)||Math.abs(ms)>8.64e15)return refuse('ASF creation_time outside the JavaScript date range is not implemented');
  const date=new Date(ms),year=date.getUTCFullYear();
  if(year<1000||year>9999)return refuse('ASF creation_time outside years 1000..9999 is not implemented');
  const two=(value:number)=>String(value).padStart(2,'0');
  const fraction=micro<0?'-'+String(-micro).padStart(5,'0'):String(micro).padStart(6,'0');
  return `${year}-${two(date.getUTCMonth()+1)}-${two(date.getUTCDate())}T${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())}.${fraction}Z`;
}
interface MutableStream {
  index:number;id:number;type:'audio'|'video';codec:AsfCodec|null;codecTag:number;width:number;height:number;bitsPerCodedSample:number;sampleRate:number;channels:number;channelMask:bigint|null;
  blockAlign:number;bitRate:bigint;extradata:Uint8Array|null;duration:bigint|null;sampleAspectRatio:AsfRational;
}
interface MutableState {payloadExtensions:AsfPayloadExtension[];dsSpan:number;dsPacketSize:number;dsChunkSize:number;languageIndex:number;bitrate:number}
class HeaderReader {
  preroll=0;flags=0;fileSize=0n;playTime=0n;minPacketSize=0;maxPacketSize=0;
  readonly streams:MutableStream[]=[];
  readonly states=new Map<number,MutableState>();
  readonly idToIndex=new Map<number,number>();
  readonly metadata=new AsfDictionary();
  readonly dar=new Map<number,{num:number;den:number}>();
  readonly languages:string[]=[];
  constructor(readonly io:AsfIo,readonly limit:bigint){}
  state(id:number):MutableState{let s=this.states.get(id);if(!s){s={payloadExtensions:[],dsSpan:0,dsPacketSize:0,dsChunkSize:0,languageIndex:128,bitrate:0};this.states.set(id,s);}return s;}
  guard(){if(this.io.pos>this.limit)refuse('ASF header larger than the header read budget is not implemented');}
  darOf(id:number){let d=this.dar.get(id);if(!d){d={num:0,den:0};this.dar.set(id,d);}return d;}
  /** get_value */
  async value(type:number):Promise<bigint>{
    switch(type){case 2:case 5:return BigInt(await this.io.rl16());case 3:return BigInt(await this.io.rl32());case 4:return this.io.rl64();default:return 0n;}
  }
  /** get_tag */
  async tag(key:string,type:number,len:number):Promise<void>{
    const off=this.io.pos;
    if(!(len>=0&&len<Math.trunc((INT_MAX-LEN)/2)))throw new AsfError('invalid-data','ASF tag length assertion',134);
    if(!key.startsWith('xmp')){
      let value:string|null=null;
      switch(type){
      case 0:value=text((await this.io.str16le(len,2*len+1)).bytes);break;
      case -1:{const bytes=await this.io.read(len);if(bytes.length===len)value=text(bytes);break;}
      case 1:if(key==='WM/Picture'||key==='ID3')refuse(`ASF ${key} byte arrays (attached pictures and ID3 tags) are not implemented`);break;
      case 2:case 3:case 4:case 5:value=String(await this.value(type));break;
      default:break;
      }
      if(value)this.metadata.set(key,value);
    }
    this.io.seek(off+BigInt(len));this.guard();
  }
  async fileProperties():Promise<void>{
    const io=this.io;await io.guid();
    this.fileSize=await io.rl64();const createTime=await io.rl64();await io.rl64();this.playTime=await io.rl64();await io.rl64();
    this.preroll=await io.rl32();await io.rl32();this.flags=await io.rl32();this.minPacketSize=await io.rl32();this.maxPacketSize=await io.rl32();
    if(this.minPacketSize>=2**29)throw new AsfError('invalid-data','Invalid ASF minimum packet size',183);
    await io.rl32();
    this.metadata.set('creation_time',asfTimestamp(BigInt.asIntN(64,createTime)/10n-11644473600000000n));
  }
  async streamProperties(size:bigint):Promise<void>{
    const io=this.io;
    if(this.streams.length===127)throw new AsfError('invalid-data','too many streams',234);
    const pos1=io.pos,index=this.streams.length;
    let duration:bigint|null=null;
    if(!(this.flags&1)){
      const fsize=io.size,declared=BigInt.asIntN(64,this.fileSize),diff=fsize-declared,min=fsize<BigInt.asUintN(64,this.fileSize)?fsize:BigInt.asUintN(64,this.fileSize);
      if(fsize<=0n||declared<=0n||(diff<0n?-diff:diff)<min/20n)duration=BigInt.asIntN(64,BigInt.asUintN(64,this.playTime/10000n-BigInt(this.preroll)));
    }
    const kind=await io.guid();let type:'audio'|'video';
    if(sameGuid(kind,asfGuids.audioStream))type='audio';
    else if(sameGuid(kind,asfGuids.videoStream))type='video';
    else if(sameGuid(kind,asfGuids.jfifMedia))return refuse('ASF JFIF (MJPEG) streams are not implemented');
    else if(sameGuid(kind,asfGuids.commandStream))return refuse('ASF command (data) streams are not implemented');
    else if(sameGuid(kind,asfGuids.extStreamEmbedStreamHeader))return refuse('ASF embedded extended streams (DVR-MS audio) are not implemented');
    // asf_read_stream_properties returns -1 (AVERROR(EPERM)), which ffmpeg exits with as 255.
    else throw new AsfError('invalid-data','Unknown ASF stream type',255);
    await io.guid();io.skip(8);const typeSpecificSize=BigInt.asIntN(32,BigInt(await io.rl32()));await io.rl32();
    const id=(await io.rl16())&0x7f;
    this.idToIndex.set(id,index);
    const state=this.state(id);
    await io.rl32();
    const stream:MutableStream={index,id,type,codec:null,codecTag:0,width:0,height:0,bitsPerCodedSample:0,sampleRate:0,channels:0,channelMask:null,blockAlign:0,bitRate:0n,extradata:null,duration,sampleAspectRatio:{num:0,den:1}};
    this.streams.push(stream);
    if(type==='audio'){
      await this.wavHeader(stream,Number(typeSpecificSize));
      const pos2=io.pos;
      if(size>=pos2+8n-pos1+24n){state.dsSpan=await io.r8();state.dsPacketSize=await io.rl16();state.dsChunkSize=await io.rl16();await io.rl16();await io.r8();}
      if(state.dsSpan>1&&(!state.dsChunkSize||Math.trunc(state.dsPacketSize/state.dsChunkSize)<=1||state.dsPacketSize%state.dsChunkSize))state.dsSpan=0;
      if(state.dsSpan>1)refuse('ASF audio descrambling (ds_span > 1) is not implemented');
    }else if(size-(io.pos-pos1+24n)>=51n){
      await io.rl32();await io.rl32();await io.r8();await io.rl16();
      const sizeX=BigInt.asIntN(32,BigInt(await io.rl32()));
      stream.width=Number(BigInt.asIntN(32,BigInt(await io.rl32())));
      stream.height=Number(BigInt.asIntN(32,BigInt(await io.rl32())));
      await io.rl16();stream.bitsPerCodedSample=await io.rl16();
      const tag1=await io.rl32();io.skip(20);
      if(sizeX>40n){
        if(size<sizeX-40n||sizeX-40n>BigInt(INT_MAX-64))throw new AsfError('invalid-data','Invalid ASF video extradata size',183);
        const length=Number(sizeX-40n);
        if(io.pos+BigInt(length)>io.size)refuse('Truncated ASF video extradata is not implemented');
        stream.extradata=await io.read(length);
      }
      if(stream.extradata?.length&&stream.bitsPerCodedSample<=8)refuse('ASF palette video (bits_per_coded_sample <= 8 with extradata) is not implemented');
      stream.codecTag=tag1;
      stream.codec=asfVideoCodec(tag1);
      if(!stream.codec)refuse(`ASF video codec tag 0x${tag1.toString(16).padStart(8,'0')} is not implemented`);
    }else refuse('ASF video stream properties without a BITMAPINFOHEADER are not implemented');
    io.seek(io.pos+(size-(io.pos-pos1+24n)));this.guard();
  }
  /** ff_get_wav_header(s, pb, par, size, 0) for the scoped tags. */
  async wavHeader(stream:MutableStream,size:number):Promise<void>{
    const io=this.io;
    if(size<14)throw new AsfError('invalid-data','wav header size < 14',183);
    const id=await io.rl16();
    if(id===0x0165)refuse('ASF XMA2 audio is not implemented');
    const channels=await io.rl16();stream.sampleRate=Number(BigInt.asIntN(32,BigInt(await io.rl32())));
    let bitrate=BigInt(await io.rl32())*8n;stream.blockAlign=await io.rl16();
    stream.bitsPerCodedSample=size===14?8:await io.rl16();
    let channelMask:bigint|null=null,extensible=false;
    if(id===0xfffe)stream.codecTag=0;else{stream.codecTag=id;stream.codec=asfWavCodec(id,stream.bitsPerCodedSample);}
    if(size>=18){
      let cbSize=await io.rl16();size-=18;cbSize=Math.min(size,cbSize);
      if(cbSize>=22&&id===0xfffe){
        const bps=await io.rl16();if(bps)stream.bitsPerCodedSample=bps;
        const mask=BigInt(await io.rl32());
        if(mask)channelMask=mask;
        extensible=true;
        const sub=await io.guid();
        const base=[0x00,0x00,0x10,0x00,0x80,0x00,0x00,0xAA,0x00,0x38,0x9B,0x71];
        if(base.every((b,i)=>sub[4+i]===b)){stream.codecTag=(sub[0]!|sub[1]!<<8|sub[2]!<<16|sub[3]!<<24)>>>0;stream.codec=asfWavCodec(stream.codecTag,stream.bitsPerCodedSample);}
        else refuse('ASF WAVEFORMATEXTENSIBLE subformats outside KSDATAFORMAT_SUBTYPE are not implemented');
        cbSize-=22;size-=22;
      }else if(cbSize>=12&&id===0x1610)refuse('ASF HE-AAC audio is not implemented');
      if(cbSize>0){
        if(io.pos+BigInt(cbSize)>io.size)throw new AsfError('invalid-data','Failed to read extradata',183);
        stream.extradata=await io.read(cbSize);size-=cbSize;
      }
      if(size>0)io.skip(size);
    }
    stream.bitRate=bitrate;
    if(stream.sampleRate<=0)throw new AsfError('invalid-data',`Invalid sample rate: ${stream.sampleRate}`,183);
    const maskChannels=channelMask===null?0:popcount(channelMask);
    if(!stream.codec)refuse(`ASF audio codec tag 0x${stream.codecTag.toString(16).padStart(4,'0')} is not implemented`);
    if(extensible&&channelMask!==null&&channels===maskChannels)stream.channelMask=channelMask;
    stream.channels=channels;
    // compute_bitrate: PCM and ADPCM nAvgBytesPerSec overridden when inconsistent with the block geometry.
    const expected=expectedBitrate(stream);
    if(expected&&bitrate/8n!==expected/8n){bitrate=expected;stream.bitRate=bitrate;}
  }
  async extStreamProperties():Promise<void>{
    const io=this.io;
    await io.rl64();await io.rl64();const leakRate=await io.rl32();for(let i=0;i<7;i++)await io.rl32();
    const streamNum=await io.rl16(),languageIndex=await io.rl16();
    if(streamNum<128)this.state(streamNum).languageIndex=languageIndex;
    await io.rl64();const streamCount=await io.rl16(),payloadCount=await io.rl16();
    if(streamNum<128){this.state(streamNum).bitrate=leakRate;this.state(streamNum).payloadExtensions=[];}
    for(let i=0;i<streamCount;i++){await io.rl16();const length=await io.rl16();io.skip(length);}
    for(let i=0;i<payloadCount;i++){
      const g=await io.guid(),size=await io.rl16(),length=BigInt.asIntN(32,BigInt(await io.rl32()));
      if(length<0n)throw new AsfError('invalid-data','Invalid ASF payload extension length',183);
      io.skip(length);
      if(streamNum<128&&i<8)this.state(streamNum).payloadExtensions.push({type:g[0]!,size});
    }
    this.guard();
  }
  async contentDescription():Promise<void>{
    const io=this.io,lengths:number[]=[];for(let i=0;i<5;i++)lengths.push(await io.rl16());
    await this.tag('title',0,lengths[0]!);await this.tag('author',0,lengths[1]!);await this.tag('copyright',0,lengths[2]!);await this.tag('comment',0,lengths[3]!);io.skip(lengths[4]!);
  }
  async extContentDescription():Promise<void>{
    const io=this.io,count=await io.rl16();
    for(let i=0;i<count;i++){
      let nameLength=await io.rl16();if(nameLength%2)nameLength++;
      const name=await io.str16le(nameLength,1024);if(name.consumed<nameLength)io.skip(nameLength-name.consumed);
      const key=text(name.bytes);
      let valueType=await io.rl16(),valueLength=await io.rl16();
      if(!valueType&&valueLength%2)valueLength++;
      if(valueType===2)valueType=3;
      if(key==='AspectRatioX')this.darOf(0).num=Number(BigInt.asIntN(32,await this.value(valueType)));
      else if(key==='AspectRatioY')this.darOf(0).den=Number(BigInt.asIntN(32,await this.value(valueType)));
      else await this.tag(key,valueType,valueLength);
      this.guard();
    }
  }
  async languageList():Promise<void>{
    const io=this.io,count=await io.rl16();
    for(let j=0;j<count;j++){
      const length=await io.r8(),lang=await io.str16le(length,6);if(lang.consumed<length)io.skip(length-lang.consumed);
      if(j<128)this.languages[j]=new TextDecoder('utf-8',{fatal:false,ignoreBOM:true}).decode(lang.bytes);
      this.guard();
    }
  }
  async metadataObject():Promise<void>{
    const io=this.io,count=await io.rl16();
    for(let i=0;i<count;i++){
      await io.rl16();const streamNum=await io.rl16(),nameLength=await io.rl16(),valueType=await io.rl16(),valueLength=await io.rl32();
      if(valueLength>=Math.trunc((INT_MAX-LEN)/2))return;
      const name=await io.str16le(nameLength,2*nameLength+1);if(name.consumed<nameLength)io.skip(nameLength-name.consumed);
      const key=text(name.bytes);
      if(key==='AspectRatioX'){const v=Number(BigInt.asIntN(32,await this.value(valueType)));if(streamNum<128)this.darOf(streamNum).num=v;}
      else if(key==='AspectRatioY'){const v=Number(BigInt.asIntN(32,await this.value(valueType)));if(streamNum<128)this.darOf(streamNum).den=v;}
      else await this.tag(key,valueType,valueLength);
      this.guard();
    }
  }
}
function popcount(mask:bigint):number{let n=0;for(let m=mask;m;m&=m-1n)n++;return n;}
/** compute_bitrate (riffdec.c) for the scoped codecs. */
function expectedBitrate(stream:MutableStream):bigint{
  const {codec,sampleRate,blockAlign,channels}=stream;
  if(sampleRate<=0||blockAlign<=0||channels<=0||!codec)return 0n;
  if(codec.startsWith('pcm_')){const align=Math.trunc((stream.bitsPerCodedSample+7)/8)*channels;return align!==blockAlign?0n:BigInt(sampleRate)*BigInt(align)*8n;}
  if(codec==='adpcm_ms'){
    const frame=audioFrameDuration({codec,sampleRate,channels,blockAlign,bitRate:stream.bitRate,frameSize:0},blockAlign);
    return frame<=0?0n:8n*BigInt(sampleRate)*BigInt(blockAlign)/BigInt(frame);
  }
  return 0n;
}
/** asf_read_header. Refuses every object and stream kind the port does not mirror before any packet is read. */
export async function readAsfHeader(io:AsfIo,options:AsfHeaderOptions):Promise<AsfHeader>{
  const limit=BigInt(options.maxHeaderBytes),reader=new HeaderReader(io,limit);
  io.seek(0n);
  if(!sameGuid(await io.guid(),asfGuids.header))throw new AsfError('invalid-data','Invalid ASF header GUID',183);
  await io.rl64();await io.rl32();await io.r8();await io.r8();
  let dataObjectOffset=0n,dataObjectSize:bigint|null=null;
  for(;;){
    options.signal?.throwIfAborted();
    const gpos=io.pos,g=await io.guid(),gsize=BigInt.asIntN(64,await io.rl64());
    reader.guard();
    if(io.eof)refuse('Truncated ASF header is not implemented');
    if(sameGuid(g,asfGuids.dataHeader)){
      dataObjectOffset=io.pos;
      dataObjectSize=!(reader.flags&1)&&gsize>=100n?BigInt.asUintN(64,gsize-24n):null;
      break;
    }
    if(gsize<24n)throw new AsfError('invalid-data','Invalid ASF object size',183);
    if(gpos+gsize>io.size)refuse('Truncated ASF header object is not implemented');
    if(sameGuid(g,asfGuids.fileHeader))await reader.fileProperties();
    else if(sameGuid(g,asfGuids.streamHeader))await reader.streamProperties(gsize);
    else if(sameGuid(g,asfGuids.commentHeader))await reader.contentDescription();
    else if(sameGuid(g,asfGuids.language))await reader.languageList();
    else if(sameGuid(g,asfGuids.extendedContentHeader))await reader.extContentDescription();
    else if(sameGuid(g,asfGuids.metadataHeader)||sameGuid(g,asfGuids.metadataLibraryHeader))await reader.metadataObject();
    else if(sameGuid(g,asfGuids.extStreamHeader)){await reader.extStreamProperties();continue;}
    else if(sameGuid(g,asfGuids.head1)){await io.guid();io.skip(6);continue;}
    else if(sameGuid(g,asfGuids.markerHeader)){/* asf_read_marker only adds chapters, which no scoped output carries. */}
    else if(sameGuid(g,asfGuids.contentEncryption))refuse('DRM protected stream detected, decoding will likely fail!');
    else if(sameGuid(g,asfGuids.extContentEncryption))refuse('Ext DRM protected stream detected, decoding will likely fail!');
    io.seek(gpos+gsize);reader.guard();
  }
  await io.guid();await io.rl64();await io.r8();await io.r8();
  if(io.eof)refuse('Truncated ASF data object header is not implemented');
  const dataOffset=io.pos;
  if(dataObjectSize===null)refuse('ASF data objects without a usable size (broadcast flag or size below 100) are not implemented');
  if(dataObjectOffset+dataObjectSize!>io.size)refuse('Truncated ASF data object is not implemented');
  if(!reader.streams.length)refuse('ASF input without audio or video streams is not implemented');
  const streams:AsfStreamHeader[]=reader.streams.map(stream=>{
    const state=reader.state(stream.id),own=reader.dar.get(stream.id),global=reader.dar.get(0);
    let sampleAspectRatio:AsfRational=stream.sampleAspectRatio;
    if(own&&own.num>0&&own.den>0)sampleAspectRatio=reduce(own.num,own.den);
    else if(global&&global.num>0&&global.den>0&&stream.type==='video')sampleAspectRatio=reduce(global.num,global.den);
    const metadata:[string,string][]=[];
    if(state.languageIndex<128){const rfc1766=reader.languages[state.languageIndex];if(rfc1766!==undefined&&rfc1766.length>1){const iso=asfLanguage(rfc1766.slice(0,2));if(iso)metadata.push(['language',iso]);}}
    return Object.freeze({...stream,codec:stream.codec!,bitRate:stream.bitRate?stream.bitRate:BigInt(state.bitrate),sampleAspectRatio,metadata:Object.freeze(metadata)});
  });
  const streamStates=new Map<number,AsfStreamState>();
  for(const [id,state] of reader.states)streamStates.set(id,Object.freeze({id,payloadExtensions:Object.freeze([...state.payloadExtensions]),dsSpan:state.dsSpan,dsPacketSize:state.dsPacketSize,dsChunkSize:state.dsChunkSize}));
  return Object.freeze({preroll:reader.preroll,flags:reader.flags,fileSize:reader.fileSize,playTime:reader.playTime,minPacketSize:reader.minPacketSize,maxPacketSize:reader.maxPacketSize,
    streams:Object.freeze(streams),streamStates,streamIndexById:reader.idToIndex,metadata:Object.freeze(convertMetadata(reader.metadata)),dataObjectOffset,dataObjectSize:dataObjectSize!,dataOffset});
}
/** av_reduce(..., INT_MAX) for positive 32-bit terms. */
function reduce(num:number,den:number):AsfRational{const gcd=(a:number,b:number):number=>b?gcd(b,a%b):a,g=gcd(num,den);return {num:num/g,den:den/g};}
