// SPDX-License-Identifier: LGPL-2.1-or-later
// Port of the scoped pinned FFmpeg 9.0.2 libavformat/matroskaenc.c (the matroska muxer: Matroska v4, write_crc32=1; the
// webm muxer: MODE_WEBM with DocType webm, no CRC32 and its element omissions; both seekable, live=0, default
// reserve_index_space, cluster_size_limit/cluster_time_limit options, passthrough default_mode)
// plus the packet clock of fftools/ffmpeg_mux.c mux_fixup_ts and libavformat/mux.c avoid_negative_ts.
// Copyright (c) 2007 David Conrad and the FFmpeg developers. See ../../NOTICE-MATROSKA.
import type {WriteHandle} from '@edge-ffmpeg/core';
import {ExecutionError} from '@edge-ffmpeg/core';
import {AV_ROUND_NEAR_INF,reduceBoundedRational,rescaleQRounding,rescaleRounding} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {splitXiphHeaders,xiphLacing} from '../ogg/xiph.js';

export class MatroskaMuxError extends ExecutionError {
 constructor(message:string,code='invalid-data'){super(code,message);}
}
/** Native AVCOL_* / AVCHROMA_LOC_* values that mkv_write_video_color writes when present. */
export interface MatroskaColour {
 readonly transfer?:number;readonly matrix?:number;readonly primaries?:number;readonly range?:number;
 /** AVChromaLocation; only 1..4 (LEFT..TOP) are written, as par->chroma_location <= AVCHROMA_LOC_TOP. */
 readonly chromaLocation?:number;
}
export interface MatroskaVideo {
 readonly width:number;readonly height:number;
 /** AVFieldOrder: only unknown and progressive are in scope. */
 readonly fieldOrder:'unknown'|'progressive';
 /** V_UNCOMPRESSED ColourSpace: the little-endian codec tag. */
 readonly colourSpace?:Uint8Array;
 readonly colour:MatroskaColour;
 /** st->sample_aspect_ratio; absent or a zero numerator writes DisplayUnit unknown (4). */
 readonly sampleAspectRatio?:Rational;
}
export interface MatroskaAudio {readonly channels:number;readonly sampleRate:number;readonly bitDepth:number}
export interface MatroskaTrack {
 readonly type:'video'|'audio'|'subtitle';
 /** ff_mkv_codec_tags name, for example V_MPEG4/ISO/AVC. */
 readonly codecId:string;
 /** mkv_assemble_native_codecprivate output; empty writes no CodecPrivate. */
 readonly codecPrivate:Uint8Array;
 /** Stream "language" metadata; empty or absent writes und. */
 readonly language:string;
 /** AV_DISPOSITION_DEFAULT (default_mode passthrough). */
 readonly isDefault:boolean;
 /** Frame duration in seconds (1 / avg_frame_rate, or frame_size / sample_rate); null writes no DefaultDuration. */
 readonly defaultDuration:Rational|null;
 readonly video?:MatroskaVideo;
 readonly audio?:MatroskaAudio;
 /** Subtitle TrackType (MATROSKA_TRACK_TYPE_SUBTITLE 17 or METADATA 33 for the WebM D_WEBVTT kinds). */
 readonly subtitleTrackType?:17|33;
 /** par->initial_padding in samples of audio.sampleRate: CodecDelay, the track ts_offset and lowest_ts_allowed. */
 readonly initialPadding?:number;
 /** Output stream metadata in AVDictionary order, before ff_mkv_metadata_conv and the muxer's own name filter. */
 readonly tags:readonly (readonly [string,string])[];
}
/** One packet in the 1/1000 stream time base, after the generic muxing layer. */
export interface MatroskaPacket {
 readonly track:number;readonly pts:bigint;readonly dts:bigint;readonly duration:bigint;readonly keyframe:boolean;readonly data:Uint8Array;
 /** AV_RL32(side_data + 4) of AV_PKT_DATA_SKIP_SAMPLES (the end trim in samples), written as DiscardPadding when nonzero. */
 readonly discardPadding?:number;
}
export interface MatroskaMuxOptions {
 /** Output file "metadata" in AVDictionary order (after fftools removed encoder under bitexact). */
 readonly globalTags:readonly (readonly [string,string])[];
 /** The webm muxer (mkv->mode == MODE_WEBM): DocType webm, write_crc forced off, the WebM element omissions. */
 readonly webm?:boolean;
 /** -cluster_size_limit (bytes, default 5 MiB when seekable). */
 readonly clusterSizeLimit?:number;
 /** -cluster_time_limit (milliseconds, default 5000 when seekable). */
 readonly clusterTimeLimit?:bigint;
 /** Whole output held until the trailer: the native seek-back updates need random access. */
 readonly maxOutputBytes:number;
 readonly maxWriteBytes:number;
 readonly signal?:AbortSignal;
}

const EBML_ID_HEADER=0x1A45DFA3,EBML_ID_EBMLVERSION=0x4286,EBML_ID_EBMLREADVERSION=0x42F7,EBML_ID_EBMLMAXIDLENGTH=0x42F2,EBML_ID_EBMLMAXSIZELENGTH=0x42F3,EBML_ID_DOCTYPE=0x4282,EBML_ID_DOCTYPEVERSION=0x4287,EBML_ID_DOCTYPEREADVERSION=0x4285,EBML_ID_VOID=0xEC,EBML_ID_CRC32=0xBF;
const ID={SEGMENT:0x18538067,SEEKHEAD:0x114D9B74,SEEKENTRY:0x4DBB,SEEKID:0x53AB,SEEKPOSITION:0x53AC,INFO:0x1549A966,TIMECODESCALE:0x2AD7B1,TITLE:0x7BA9,MUXINGAPP:0x4D80,WRITINGAPP:0x5741,DURATION:0x4489,TRACKS:0x1654AE6B,TRACKENTRY:0xAE,TRACKNUMBER:0xD7,TRACKUID:0x73C5,TRACKFLAGLACING:0x9C,TRACKNAME:0x536E,TRACKLANGUAGE:0x22B59C,TRACKFLAGDEFAULT:0x88,CODECID:0x86,TRACKTYPE:0x83,TRACKDEFAULTDURATION:0x23E383,TRACKVIDEO:0xE0,CODECDELAY:0x56AA,SEEKPREROLL:0x56BB,DISCARDPADDING:0x75A2,CUEDURATION:0xB2,VIDEOPIXELWIDTH:0xB0,VIDEOPIXELHEIGHT:0xBA,VIDEOFLAGINTERLACED:0x9A,VIDEODISPLAYUNIT:0x54B2,VIDEODISPLAYWIDTH:0x54B0,VIDEODISPLAYHEIGHT:0x54BA,VIDEOCOLORSPACE:0x2EB524,VIDEOCOLOR:0x55B0,VIDEOCOLORMATRIXCOEFF:0x55B1,VIDEOCOLORTRANSFERCHARACTERISTICS:0x55BA,VIDEOCOLORPRIMARIES:0x55BB,VIDEOCOLORRANGE:0x55B9,VIDEOCOLORCHROMASITINGHORZ:0x55B7,VIDEOCOLORCHROMASITINGVERT:0x55B8,TRACKAUDIO:0xE1,AUDIOCHANNELS:0x9F,AUDIOSAMPLINGFREQ:0xB5,AUDIOBITDEPTH:0x6264,TRACKMAXBLKADDID:0x55EE,CODECPRIVATE:0x63A2,TAGS:0x1254C367,TAG:0x7373,TAGTARGETS:0x63C0,TAGTARGETS_TRACKUID:0x63C5,SIMPLETAG:0x67C8,TAGNAME:0x45A3,TAGSTRING:0x4487,CLUSTER:0x1F43B675,CLUSTERTIMECODE:0xE7,SIMPLEBLOCK:0xA3,BLOCKGROUP:0xA0,BLOCK:0xA1,BLOCKDURATION:0x9B,BLOCKREFERENCE:0xFB,CUES:0x1C53BB6B,POINTENTRY:0xBB,CUETIME:0xB3,CUETRACKPOSITION:0xB7,CUETRACK:0xF7,CUECLUSTERPOSITION:0xF1,CUERELATIVEPOSITION:0xF0} as const;
const MAX_SEEKHEAD_ENTRIES=7,MAX_SEEKENTRY_SIZE=21,MAX_CUETRACKPOS_SIZE=40,DURATION_STRING_LENGTH=19,DURATION_SIMPLETAG_SIZE=2+1+(2+1+8)+(2+1+DURATION_STRING_LENGTH);
const INT64_MIN=-(1n<<63n),INT64_MAX=(1n<<63n)-1n;

/** Growable AVIOContext model with avio_tell/avio_seek overwrite semantics (dynamic buffers and the seekable file). */
class ByteBuffer {
 #data:Uint8Array;#length=0;#position=0;
 constructor(private readonly limit:number,initial=256){this.#data=new Uint8Array(Math.min(initial,Math.max(1,limit)));}
 get length():number{return this.#length;}
 tell():number{return this.#position;}
 seek(position:number):void{if(!Number.isSafeInteger(position)||position<0||position>this.#length)throw new MatroskaMuxError('Invalid Matroska seek');this.#position=position;}
 #reserve(bytes:number):void{
  const end=this.#position+bytes;if(end>this.limit)throw new MatroskaMuxError('Matroska output exceeds the configured resident-byte budget','resource-budget');
  if(end<=this.#data.length)return;let size=this.#data.length;while(size<end)size=Math.min(this.limit,size*2);const grown=new Uint8Array(size);grown.set(this.#data.subarray(0,this.#length));this.#data=grown;
 }
 w8(value:number):void{this.#reserve(1);this.#data[this.#position++]=value&255;if(this.#position>this.#length)this.#length=this.#position;}
 write(bytes:Uint8Array):void{this.#reserve(bytes.length);this.#data.set(bytes,this.#position);this.#position+=bytes.length;if(this.#position>this.#length)this.#length=this.#position;}
 fill(value:number,count:number):void{for(let i=0;i<count;i++)this.w8(value);}
 wb16(value:number):void{this.w8(value>>8);this.w8(value);}
 wb64(value:bigint):void{for(let i=7;i>=0;i--)this.w8(Number((value>>BigInt(i*8))&255n));}
 bytes():Uint8Array{return this.#data.subarray(0,this.#length);}
 reset():void{this.#length=0;this.#position=0;}
}
const CRC_TABLE=(()=>{const table=new Uint32Array(256);for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=c&1?0xEDB88320^(c>>>1):c>>>1;table[n]=c>>>0;}return table;})();
/** av_crc(AV_CRC_32_IEEE_LE, UINT32_MAX, buf) ^ UINT32_MAX. */
function crc32(bytes:Uint8Array):number{let crc=0xFFFFFFFF;for(const byte of bytes)crc=CRC_TABLE[(crc^byte)&255]!^(crc>>>8);return (crc^0xFFFFFFFF)>>>0;}

function log2(value:number):number{return 31-Math.clz32(value);}
function ebmlIdSize(id:number):number{return Math.floor((log2(id)+7)/8);}
function putEbmlId(pb:ByteBuffer,id:number):void{for(let i=ebmlIdSize(id)-1;i>=0;i--)pb.w8(Math.floor(id/2**(i*8)));}
function putEbmlSizeUnknown(pb:ByteBuffer,bytes:number):void{pb.w8(0x1ff>>bytes);pb.fill(0xff,bytes-1);}
function ebmlNumSize(num:bigint):number{let bytes=0;do{bytes++;}while((num>>=7n)!==0n);return bytes;}
function ebmlLengthSize(length:bigint|number):number{return ebmlNumSize(BigInt(length)+1n);}
function putEbmlNum(pb:ByteBuffer,num:bigint,bytes:number):void{num|=1n<<BigInt(bytes*7);for(let i=bytes-1;i>=0;i--)pb.w8(Number((num>>BigInt(i*8))&255n));}
function putEbmlLength(pb:ByteBuffer,length:bigint|number,bytes:number):void{
 const value=BigInt(length),needed=ebmlLengthSize(value);if(value>=(1n<<56n)-1n)throw new MatroskaMuxError('Matroska element length overflow');
 if(bytes===0)bytes=needed;if(bytes<needed)throw new MatroskaMuxError('Matroska element length field too small');putEbmlNum(pb,value,bytes);
}
function putEbmlUid(pb:ByteBuffer,id:number,uid:bigint):void{putEbmlId(pb,id);putEbmlLength(pb,8,0);pb.wb64(uid);}
function putEbmlUint(pb:ByteBuffer,id:number,value:bigint|number):void{const v=BigInt(value);let bytes=1,tmp=v;while((tmp>>=8n)!==0n)bytes++;putEbmlId(pb,id);putEbmlLength(pb,bytes,0);for(let i=bytes-1;i>=0;i--)pb.w8(Number((v>>BigInt(i*8))&255n));}
function doubleBits(value:number):bigint{const view=new DataView(new ArrayBuffer(8));view.setFloat64(0,value);return view.getBigUint64(0);}
function putEbmlFloat(pb:ByteBuffer,id:number,value:number):void{putEbmlId(pb,id);putEbmlLength(pb,8,0);pb.wb64(doubleBits(value));}
function putEbmlBinary(pb:ByteBuffer,id:number,bytes:Uint8Array):void{putEbmlId(pb,id);putEbmlLength(pb,bytes.length,0);pb.write(bytes);}
const text=new TextEncoder();
function putEbmlString(pb:ByteBuffer,id:number,value:string):void{putEbmlBinary(pb,id,text.encode(value));}
function putEbmlVoid(pb:ByteBuffer,size:number):void{
 if(size<2)throw new MatroskaMuxError('Matroska void element too small');putEbmlId(pb,EBML_ID_VOID);
 if(size<10){size-=2;putEbmlLength(pb,size,0);}else{size-=9;putEbmlLength(pb,size,8);}pb.fill(0,size);
}
interface EbmlMaster {readonly pos:number;readonly sizebytes:number}
function startEbmlMaster(pb:ByteBuffer,id:number,expected:number):EbmlMaster{const bytes=expected?ebmlLengthSize(expected):8;putEbmlId(pb,id);putEbmlSizeUnknown(pb,bytes);return {pos:pb.tell(),sizebytes:bytes};}
function endEbmlMaster(pb:ByteBuffer,master:EbmlMaster):void{const pos=pb.tell();pb.seek(master.pos-master.sizebytes);putEbmlLength(pb,pos-master.pos,master.sizebytes);pb.seek(pos);}

/** The EbmlWriter of matroskaenc.c: elements sized before writing, masters with minimal length fields. */
type Element={id:number;type:'uint';value:bigint}|{id:number;type:'sint';value:bigint}|{id:number;type:'float';value:number}|{id:number;type:'uid';value:bigint}|{id:number;type:'str'|'bin';value:Uint8Array}|{id:number;type:'block';write:(pb:ByteBuffer)=>void;size:number}|{id:number;type:'master';children:Element[]};
function uintSize(value:bigint):number{let bytes=0;do{bytes++;}while((value>>=8n)!==0n);return bytes;}
function sintSize(value:bigint):number{return uintSize(BigInt.asUintN(64,2n*(value<0n?value^-1n:value)));}
function elementSize(element:Element):number{
 switch(element.type){
  case 'float':case 'uid':return 8;
  case 'str':case 'bin':return element.value.length;
  case 'uint':return uintSize(element.value);
  case 'sint':return sintSize(element.value);
  case 'block':return element.size;
  case 'master':{let total=0;for(const child of element.children){const size=elementSize(child);total+=ebmlIdSize(child.id)+ebmlLengthSize(size)+size;if(total>0x7fffffff)throw new MatroskaMuxError('Matroska element exceeds INT_MAX');}return total;}
 }
}
function writeElement(pb:ByteBuffer,element:Element):void{
 const size=elementSize(element);putEbmlId(pb,element.id);putEbmlNum(pb,BigInt(size),ebmlLengthSize(size));
 switch(element.type){
  case 'uid':pb.wb64(element.value);break;
  case 'float':pb.wb64(doubleBits(element.value));break;
  case 'uint':case 'sint':{const value=BigInt.asUintN(64,element.value);for(let i=size-1;i>=0;i--)pb.w8(Number((value>>BigInt(i*8))&255n));break;}
  case 'str':case 'bin':pb.write(element.value);break;
  case 'block':element.write(pb);break;
  case 'master':for(const child of element.children)writeElement(pb,child);break;
 }
}
const uint=(id:number,value:bigint|number):Element=>({id,type:'uint',value:BigInt(value)});

interface TrackState {
 readonly info:MatroskaTrack;readonly uid:bigint;readonly trackNum:number;readonly trackNumSize:number;
 /** track->ts_offset and lowest_ts_allowed (-ts_offset) in milliseconds, from the initial padding. */
 readonly tsOffset:bigint;
 defaultDurationLow:bigint;defaultDurationHigh:bigint;lastTimestamp:bigint;duration:bigint;durationOffset:number;hasCue:boolean;
}
interface CuePoint {readonly pts:bigint;readonly stream:number;readonly clusterPos:number;readonly relativePos:number;readonly duration:bigint}
interface StoredMaster {bc:ByteBuffer|null;pos:number}

/** ff_mkv_metadata_conv applied by ff_metadata_conv_ctx(s, ff_mkv_metadata_conv, NULL). */
function convertMetadata(tags:readonly (readonly [string,string])[]):[string,string][]{
 const conv:readonly (readonly [string,string])[]=[['LEAD_PERFORMER','performer'],['PART_NUMBER','track']];
 return tags.map(([key,value])=>{const match=conv.find(([,generic])=>generic.toLowerCase()===key.toLowerCase());return [match?match[0]:key,value];});
}
/** mkv_check_tag_name for TagTargets none (global) or TrackUID. */
function keepTag(name:string,track:boolean):boolean{
 const lower=name.toLowerCase();
 return !['title','stereo_mode','creation_time','encoding_tool','duration'].includes(lower)&&!(track&&lower==='language');
}
/** Refusals mkv_write_simpletag would resolve through ff_convert_lang_to or a non-C-string value. */
export function validateMatroskaTags(tags:readonly (readonly [string,string])[],label:string):void{
 const seen=new Set<string>();
 for(const [key,value] of tags){
  if(!/^[\x20-\x7e]+$/.test(key)||key.includes('-'))throw new MatroskaMuxError(`Unsupported ${label} metadata key for Matroska output: ${JSON.stringify(key)}`,'unsupported-command');
  if(value.includes('\0'))throw new MatroskaMuxError(`Unsupported ${label} metadata value for Matroska output`,'unsupported-command');
  if(seen.has(key.toLowerCase()))throw new MatroskaMuxError(`Duplicate ${label} metadata key for Matroska output: ${key}`,'unsupported-command');seen.add(key.toLowerCase());
 }
}
function simpleTagKey(key:string):string{let out='';for(const ch of key)out+=ch===' '?'_':ch>='a'&&ch<='z'?ch.toUpperCase():ch;return out;}
/** snprintf("%02d:%02d:%012.9f", (int)s / 3600, ((int)s / 60) % 60, fmod(s, 60)) on s = ms * (1/1000). */
export function matroskaDurationString(durationMs:bigint):string{
 if(durationMs<0n||durationMs>0x7fffffffn*1000n)throw new MatroskaMuxError('Matroska track duration out of range');
 const seconds=Number(durationMs)*(1/1000),whole=Math.trunc(seconds);
 const formatted=String(Math.trunc(whole/3600)).padStart(2,'0')+':'+String(Math.trunc(whole/60)%60).padStart(2,'0')+':'+(seconds%60).toFixed(9).padStart(12,'0');
 return formatted.slice(0,DURATION_STRING_LENGTH);
}

function validateTrack(track:MatroskaTrack,index:number):void{
 const fail=(message:string):never=>{throw new MatroskaMuxError(`Invalid Matroska track ${index}: ${message}`,'invalid-arguments');};
 if(track.type!=='video'&&track.type!=='audio'&&track.type!=='subtitle')fail('type');
 if(!/^[A-Z][A-Z0-9_/.]{1,63}$/.test(track.codecId))fail('codec id');
 if(track.type==='subtitle'&&(track.video||track.audio||track.subtitleTrackType!==17&&track.subtitleTrackType!==33))fail('subtitle parameters');
 if(track.type!=='subtitle'&&track.subtitleTrackType!==undefined)fail('subtitle track type');
 if(track.initialPadding!==undefined&&(track.type!=='audio'||!Number.isSafeInteger(track.initialPadding)||track.initialPadding<0||track.initialPadding>0x7fffffff))fail('initial padding');
 if(!(track.codecPrivate instanceof Uint8Array)||track.codecPrivate.length>0x7fffff)fail('codec private');
 if(typeof track.language!=='string'||!/^[\x20-\x7e]*$/.test(track.language))fail('language');
 if(track.defaultDuration!==null&&(track.defaultDuration.num<=0n||track.defaultDuration.den<=0n||track.defaultDuration.num>0x7fffffffn||track.defaultDuration.den>0x7fffffffn))fail('default duration');
 if(track.type==='video'){const video=track.video;if(!video||track.audio||!Number.isSafeInteger(video.width)||!Number.isSafeInteger(video.height)||video.width<1||video.height<1||video.width>0xffff||video.height>0xffff||video.colourSpace&&video.colourSpace.length!==4||video.sampleAspectRatio&&(video.sampleAspectRatio.num<0n||video.sampleAspectRatio.den<=0n||video.sampleAspectRatio.num>0x7fffffffn||video.sampleAspectRatio.den>0x7fffffffn))fail('video parameters');}
 else if(track.type==='audio'){const audio=track.audio;if(!audio||track.video||!Number.isSafeInteger(audio.channels)||audio.channels<1||audio.channels>255||!Number.isSafeInteger(audio.sampleRate)||audio.sampleRate<1||audio.sampleRate>0x7fffffff||!Number.isSafeInteger(audio.bitDepth)||audio.bitDepth<0||audio.bitDepth>64)fail('audio parameters');}
 validateMatroskaTags(track.tags,'stream');
}

/**
 * Seekable Matroska output for the scoped codecs: header, clusters of SimpleBlocks (BlockGroups with BlockDuration when a
 * packet duration disagrees with DefaultDuration), Cues, Tags with per-track DURATION, the trailer updates and CRC32
 * elements, exactly as mkv_write_header/mkv_write_flush_packet/mkv_write_trailer with AVFMT_FLAG_BITEXACT.
 * Owns the output transaction: commits on success, aborts on any failure.
 */
export async function muxMatroska(output:WriteHandle,tracks:readonly MatroskaTrack[],packets:AsyncIterable<MatroskaPacket>,options:MatroskaMuxOptions):Promise<void>{
 try{
  const {maxOutputBytes,maxWriteBytes,signal}=options;signal?.throwIfAborted();
  if(!Number.isSafeInteger(maxOutputBytes)||maxOutputBytes<1024||!Number.isSafeInteger(maxWriteBytes)||maxWriteBytes<1)throw new MatroskaMuxError('Invalid Matroska mux budget','resource-budget');
  if(!tracks.length||tracks.length>64)throw new MatroskaMuxError('Matroska output requires between 1 and 64 tracks','invalid-arguments');
  tracks.forEach(validateTrack);validateMatroskaTags(options.globalTags,'global');
  const bytes=await buildMatroska(tracks,packets,options);
  for(let at=0;at<bytes.length;at+=maxWriteBytes){signal?.throwIfAborted();await output.write(bytes.slice(at,Math.min(bytes.length,at+maxWriteBytes)));}
  signal?.throwIfAborted();await output.commit();
 }catch(error){
  try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'Matroska output and abort failed');}
  throw error;
 }
}

async function buildMatroska(inputTracks:readonly MatroskaTrack[],packets:AsyncIterable<MatroskaPacket>,options:MatroskaMuxOptions):Promise<Uint8Array>{
 const limit=options.maxOutputBytes,signal=options.signal,pb=new ByteBuffer(limit,4096),tmp=new ByteBuffer(limit);
 // mkv_init with AVFMT_FLAG_BITEXACT: uid = i + 1; no attachments, so track numbers follow the stream index.
 const webm=options.webm===true,writeCrc=!webm;
 const tracks:TrackState[]=inputTracks.map((info,i)=>({info,uid:BigInt(i+1),trackNum:i+1,trackNumSize:ebmlNumSize(BigInt(i+1)),
  tsOffset:info.initialPadding?rescaleQRounding(BigInt(info.initialPadding),{num:1n,den:BigInt(info.audio!.sampleRate)},{num:1n,den:1000n},AV_ROUND_NEAR_INF):0n,defaultDurationLow:0n,defaultDurationHigh:0n,lastTimestamp:0n,duration:0n,durationOffset:0,hasCue:false}));
 const haveVideo=inputTracks.some(track=>track.type==='video');
 const seekhead={filepos:0,entries:[] as {id:number;segmentpos:number}[],reservedSize:0};
 const info:StoredMaster={bc:null,pos:0},track:StoredMaster={bc:null,pos:0},tags:StoredMaster={bc:null,pos:0};
 let segmentOffset=0,durationOffset=0,muxDuration=0n,clusterBc:ByteBuffer|null=null,clusterPos=-1,clusterPts=0n;
 const cues:CuePoint[]=[];let curAudio:MatroskaPacket|null=null;
 // mkv_write_header: -1 (the option default) becomes 5000 ms / 5 MiB for seekable output.
 const clusterTimeLimit=options.clusterTimeLimit===undefined||options.clusterTimeLimit<0n?5000n:options.clusterTimeLimit,clusterSizeLimit=options.clusterSizeLimit===undefined||options.clusterSizeLimit<0?5*1024*1024:options.clusterSizeLimit;

 const addSeekEntry=(id:number,filepos:number)=>{if(seekhead.entries.length>=MAX_SEEKHEAD_ENTRIES)throw new MatroskaMuxError('Matroska SeekHead overflow');seekhead.entries.push({id,segmentpos:filepos-segmentOffset});};
 const startCrc=(bc:ByteBuffer|null):ByteBuffer=>{const buffer=bc??new ByteBuffer(limit);if(writeCrc)putEbmlVoid(buffer,6);return buffer;};
 const endCrc=(dest:ByteBuffer,bc:ByteBuffer,id:number,lengthSize:number,addSeekentry:boolean)=>{
  const buf=bc.bytes();if(addSeekentry)addSeekEntry(id,dest.tell());
  putEbmlId(dest,id);putEbmlLength(dest,buf.length,lengthSize);
  if(!writeCrc){dest.write(buf);return;}
  const content=buf.subarray(6),crc=crc32(content),crcBytes=Uint8Array.of(crc&255,(crc>>>8)&255,(crc>>>16)&255,crc>>>24);
  putEbmlBinary(dest,EBML_ID_CRC32,crcBytes);dest.write(content);
 };
 const endCrcTentatively=(stored:StoredMaster,id:number)=>{const buf=stored.bc!.bytes();stored.pos=pb.tell();addSeekEntry(id,stored.pos);putEbmlId(pb,id);putEbmlLength(pb,buf.length,0);pb.write(buf);};

 // mkv_write_header: DocTypeVersion 4, or 2 for WebM without Opus and without stereo_mode/alpha_mode metadata.
 const hasModeTag=(tags:readonly (readonly [string,string])[])=>tags.some(([key])=>['stereo_mode','alpha_mode'].includes(key.toLowerCase()));
 const version=!webm||hasModeTag(options.globalTags)||inputTracks.some(entry=>entry.codecId==='A_OPUS'||hasModeTag(entry.tags))?4:2;
 writeElement(pb,{id:EBML_ID_HEADER,type:'master',children:[uint(EBML_ID_EBMLVERSION,1),uint(EBML_ID_EBMLREADVERSION,1),uint(EBML_ID_EBMLMAXIDLENGTH,4),uint(EBML_ID_EBMLMAXSIZELENGTH,8),{id:EBML_ID_DOCTYPE,type:'str',value:text.encode(webm?'webm':'matroska')},uint(EBML_ID_DOCTYPEVERSION,version),uint(EBML_ID_DOCTYPEREADVERSION,2)]});
 putEbmlId(pb,ID.SEGMENT);putEbmlSizeUnknown(pb,8);segmentOffset=pb.tell();
 seekhead.filepos=pb.tell();seekhead.reservedSize=MAX_SEEKHEAD_ENTRIES*MAX_SEEKENTRY_SIZE+14;putEbmlVoid(pb,seekhead.reservedSize);
 // mkv_write_info
 const globalTags=convertMetadata(options.globalTags);
 {
  const bc=info.bc=startCrc(null);putEbmlUint(bc,ID.TIMECODESCALE,1000000);
  const title=globalTags.find(([key])=>key.toLowerCase()==='title');if(title)putEbmlString(bc,ID.TITLE,title[1]);
  putEbmlString(bc,ID.MUXINGAPP,'Lavf');putEbmlString(bc,ID.WRITINGAPP,'Lavf');
  if(globalTags.some(([key])=>key.toLowerCase()==='creation_time'))throw new MatroskaMuxError('Matroska DateUTC from creation_time metadata is not implemented','unsupported-command');
  durationOffset=bc.tell();putEbmlVoid(bc,11);
  endCrcTentatively(info,ID.INFO);
 }
 // mkv_write_tracks
 {
  const bc=track.bc=startCrc(null);
  tracks.forEach(state=>writeTrack(bc,state,tmp,webm));
  endCrcTentatively(track,ID.TRACKS);
 }
 // mkv_write_tags
 {
  const writeTag=(entries:readonly (readonly [string,string])[],reserved:number,trackUid:bigint|null)=>{
   tmp.reset();const targets=startEbmlMaster(tmp,ID.TAGTARGETS,4+1+8);if(trackUid!==null)putEbmlUid(tmp,ID.TAGTARGETS_TRACKUID,trackUid);endEbmlMaster(tmp,targets);
   let written=false;
   for(const [key,value] of entries)if(keepTag(key,trackUid!==null)){writeElement(tmp,{id:ID.SIMPLETAG,type:'master',children:[{id:ID.TAGNAME,type:'str',value:text.encode(simpleTagKey(key))},{id:ID.TAGSTRING,type:'str',value:text.encode(value)}]});written=true;}
   if(reserved)putEbmlVoid(tmp,reserved);else if(!written)return;
   tags.bc??=startCrc(null);putEbmlBinary(tags.bc,ID.TAG,tmp.bytes().slice());tmp.reset();
  };
  writeTag(globalTags,0,null);
  for(const state of tracks){writeTag(convertMetadata(state.info.tags),DURATION_SIMPLETAG_SIZE,state.uid);state.durationOffset=tags.bc!.tell()-DURATION_SIMPLETAG_SIZE;}
  if(tags.bc)endCrcTentatively(tags,ID.TAGS);
 }

 const endCluster=()=>{if(!haveVideo)for(const state of tracks)state.hasCue=false;clusterPos=-1;endCrc(pb,clusterBc!,ID.CLUSTER,0,false);clusterBc=null;};
 const writePacketInternal=(packet:MatroskaPacket)=>{
  // All subtitle blocks are keyframes; ts = pts + track->ts_offset.
  const state=tracks[packet.track]!,isSub=state.info.type==='subtitle',keyframe=isSub||packet.keyframe,duration=packet.duration>0n?packet.duration:0n,ts=packet.pts+state.tsOffset;
  if(clusterPos!==-1){const clusterTime=ts-clusterPts;if(BigInt.asIntN(16,clusterTime)!==clusterTime)endCluster();}
  if(clusterPos===-1){clusterBc=startCrc(null);clusterPos=pb.tell();const start=ts>0n?ts:0n;putEbmlUint(clusterBc,ID.CLUSTERTIMECODE,start);clusterPts=start;}
  const bc=clusterBc!,relativePacketPos=bc.tell(),relTs=Number(BigInt.asIntN(16,ts-clusterPts));
  writeBlock(bc,state,packet,keyframe,ts,duration,relTs);
  if(keyframe&&(state.info.type==='video'||isSub||!haveVideo&&!state.hasCue)){if(ts>=0n){let idx=cues.length;while(idx>0&&cues[idx-1]!.pts>ts)idx--;cues.splice(idx,0,{pts:ts,stream:packet.track,clusterPos:clusterPos-segmentOffset,relativePos:relativePacketPos,duration:isSub?duration:0n});}state.hasCue=true;}
  state.lastTimestamp=ts;if(ts+duration>muxDuration)muxDuration=ts+duration;if(ts+duration>state.duration)state.duration=ts+duration;
 };
 let count=0;
 let tsOffset:bigint|null=null;
 for await(let packet of packets){
  if((++count&255)===0)signal?.throwIfAborted();
  const state=tracks[packet.track];
  if(!state||typeof packet.pts!=='bigint'||typeof packet.dts!=='bigint'||typeof packet.duration!=='bigint'||packet.pts<INT64_MIN||packet.pts>INT64_MAX||!(packet.data instanceof Uint8Array)||packet.discardPadding!==undefined&&(state.info.type!=='audio'||!Number.isSafeInteger(packet.discardPadding)||packet.discardPadding<0||packet.discardPadding>0xffffffff))throw new MatroskaMuxError('Invalid Matroska packet');
  // libavformat handle_avoid_negative_ts (make_non_negative, use_pts): the offset is fixed by the first written packet,
  // measured from the stream's lowest_ts_allowed (-ts_offset).
  if(tsOffset===null){const ts=packet.pts+state.tsOffset;if(tracks.length>1&&ts<0n)throw new MatroskaMuxError('Negative multi-track Matroska timestamps are not implemented','unsupported-command');tsOffset=ts<0n?-ts:0n;}
  if(tsOffset!==0n)packet={...packet,pts:packet.pts+tsOffset,dts:packet.dts+tsOffset};
  // mkv_write_packet
  if(clusterPos!==-1){
   const clusterTime=packet.pts-clusterPts+state.tsOffset,clusterSize=clusterBc!.tell();
   if(clusterSize>clusterSizeLimit||clusterTime>clusterTimeLimit||state.info.type==='video'&&packet.keyframe&&clusterSize>4*1024)endCluster();
  }
  if(curAudio){writePacketInternal(curAudio);curAudio=null;}
  if(state.info.type==='audio'){if(packet.data.length>0)curAudio=packet;}else writePacketInternal(packet);
 }
 signal?.throwIfAborted();
 // mkv_write_trailer
 if(curAudio){writePacketInternal(curAudio);curAudio=null;}
 if(clusterPos!==-1){endCrc(pb,clusterBc!,ID.CLUSTER,0,false);clusterBc=null;}
 let endpos=pb.tell();
 if(cues.length){
  const cuesBc=startCrc(null);
  for(let i=0;i<cues.length;){
   const pts=cues[i]!.pts;tmp.reset();putEbmlUint(tmp,ID.CUETIME,pts);
   for(const state of tracks)state.hasCue=false;
   // Subtitle entries sharing a timestamp are all kept; other tracks get one CueTrackPositions per CuePoint.
   do{const entry=cues[i]!,state=tracks[entry.stream]!;if(!state.hasCue||state.info.type==='subtitle'){state.hasCue=true;const positions=startEbmlMaster(tmp,ID.CUETRACKPOSITION,MAX_CUETRACKPOS_SIZE);putEbmlUint(tmp,ID.CUETRACK,state.trackNum);putEbmlUint(tmp,ID.CUECLUSTERPOSITION,entry.clusterPos);putEbmlUint(tmp,ID.CUERELATIVEPOSITION,entry.relativePos);if(entry.duration>0n)putEbmlUint(tmp,ID.CUEDURATION,entry.duration);endEbmlMaster(tmp,positions);}}while(++i<cues.length&&cues[i]!.pts===pts);
   putEbmlBinary(cuesBc,ID.POINTENTRY,tmp.bytes().slice());tmp.reset();
  }
  endCrc(pb,cuesBc,ID.CUES,0,true);endpos=pb.tell();
 }
 if(BigInt(endpos-segmentOffset)<(1n<<56n)-1n){pb.seek(segmentOffset-8);putEbmlLength(pb,endpos-segmentOffset,8);}
 // mkv_write_seekhead(pb, mkv, 1, mkv->info.pos)
 pb.seek(seekhead.filepos);
 {
  const bc=startCrc(null);
  for(const entry of seekhead.entries){const seekentry=startEbmlMaster(bc,ID.SEEKENTRY,MAX_SEEKENTRY_SIZE);putEbmlId(bc,ID.SEEKID);putEbmlLength(bc,ebmlIdSize(entry.id),0);putEbmlId(bc,entry.id);putEbmlUint(bc,ID.SEEKPOSITION,entry.segmentpos);endEbmlMaster(bc,seekentry);}
  endCrc(pb,bc,ID.SEEKHEAD,0,false);putEbmlVoid(pb,seekhead.filepos+seekhead.reservedSize-pb.tell());pb.seek(info.pos);
 }
 info.bc!.seek(durationOffset);putEbmlFloat(info.bc!,ID.DURATION,Number(muxDuration));endCrc(pb,info.bc!,ID.INFO,0,false);
 pb.seek(track.pos);endCrc(pb,track.bc!,ID.TRACKS,0,false);
 if(tags.bc){
  for(const state of tracks)if(state.durationOffset>0){
   tags.bc.seek(state.durationOffset);const simpletag=startEbmlMaster(tags.bc,ID.SIMPLETAG,2+1+8+23);putEbmlString(tags.bc,ID.TAGNAME,'DURATION');
   const value=new Uint8Array(DURATION_STRING_LENGTH);value.set(text.encode(matroskaDurationString(state.duration)).subarray(0,DURATION_STRING_LENGTH));
   putEbmlBinary(tags.bc,ID.TAGSTRING,value);endEbmlMaster(tags.bc,simpletag);
  }
  pb.seek(tags.pos);endCrc(pb,tags.bc,ID.TAGS,0,false);
 }
 pb.seek(endpos);
 return pb.bytes();
}

function writeTrack(pb:ByteBuffer,state:TrackState,tmp:ByteBuffer,webm:boolean):void{
 const track=state.info,master=startEbmlMaster(pb,ID.TRACKENTRY,0);
 putEbmlUint(pb,ID.TRACKNUMBER,state.trackNum);putEbmlUid(pb,ID.TRACKUID,state.uid);putEbmlUint(pb,ID.TRACKFLAGLACING,0);
 const title=track.tags.find(([key])=>key.toLowerCase()==='title');if(title)putEbmlString(pb,ID.TRACKNAME,title[1]);
 putEbmlString(pb,ID.TRACKLANGUAGE,track.language?track.language:'und');
 if(!track.isDefault)putEbmlUint(pb,ID.TRACKFLAGDEFAULT,0);
 putEbmlString(pb,ID.CODECID,track.codecId);
 const defaultDuration=(duration:Rational)=>{putEbmlUint(pb,ID.TRACKDEFAULTDURATION,1000000000n*duration.num/duration.den);state.defaultDurationLow=1000n*duration.num/duration.den;state.defaultDurationHigh=state.defaultDurationLow+(1000n*duration.num%duration.den?1n:0n);};
 if(track.type==='video'){
  const video=track.video!;putEbmlUint(pb,ID.TRACKTYPE,1);if(track.defaultDuration)defaultDuration(track.defaultDuration);
  const children:Element[]=[uint(ID.VIDEOPIXELWIDTH,video.width),uint(ID.VIDEOPIXELHEIGHT,video.height)];
  if(video.fieldOrder==='progressive')children.push(uint(ID.VIDEOFLAGINTERLACED,2));
  const sar=video.sampleAspectRatio;
  if(sar&&sar.num>0n){
   const width=BigInt(video.width),dWidth=rescaleRounding(width,sar.num,sar.den,AV_ROUND_NEAR_INF);
   if(dWidth>0x7fffffffn)throw new MatroskaMuxError('Overflow in display width','invalid-arguments');
   // WebM stores the display size in pixels (no DisplayUnit); Matroska the reduced DAR with DisplayUnit 3.
   if(dWidth!==width){
    if(webm)children.push(uint(ID.VIDEODISPLAYWIDTH,dWidth),uint(ID.VIDEODISPLAYHEIGHT,video.height));
    else{const dar=reduceBoundedRational(width*sar.num,BigInt(video.height)*sar.den,1024n*1024n);children.push(uint(ID.VIDEODISPLAYWIDTH,dar.num),uint(ID.VIDEODISPLAYHEIGHT,dar.den),uint(ID.VIDEODISPLAYUNIT,3));}
   }
  }else if(!webm)children.push(uint(ID.VIDEODISPLAYUNIT,4));
  if(video.colourSpace)children.push({id:ID.VIDEOCOLORSPACE,type:'bin',value:video.colourSpace});
  const colour:Element[]=[],c=video.colour;
  if(c.transfer!==undefined&&c.transfer!==2&&c.transfer>=0&&c.transfer<19)colour.push(uint(ID.VIDEOCOLORTRANSFERCHARACTERISTICS,c.transfer));
  if(c.matrix!==undefined&&c.matrix!==2&&c.matrix>=0&&c.matrix<18)colour.push(uint(ID.VIDEOCOLORMATRIXCOEFF,c.matrix));
  if(c.primaries!==undefined&&c.primaries!==2&&c.primaries>=0&&c.primaries<23)colour.push(uint(ID.VIDEOCOLORPRIMARIES,c.primaries));
  if(c.range!==undefined&&c.range!==0&&c.range>0&&c.range<3)colour.push(uint(ID.VIDEOCOLORRANGE,c.range));
  if(c.chromaLocation!==undefined&&c.chromaLocation>0&&c.chromaLocation<=4){
   // av_chroma_location_enum_to_pos: xpos = (pos & 1) * 128, ypos = ((pos >> 1) ^ (pos < 4)) * 128 on pos = location - 1.
   const pos=c.chromaLocation-1,xpos=(pos&1)*128,ypos=((pos>>1)^(pos<4?1:0))*128;
   colour.push(uint(ID.VIDEOCOLORCHROMASITINGHORZ,(xpos>>7)+1),uint(ID.VIDEOCOLORCHROMASITINGVERT,(ypos>>7)+1));
  }
  if(colour.length)children.push({id:ID.VIDEOCOLOR,type:'master',children:colour});
  writeElement(pb,{id:ID.TRACKVIDEO,type:'master',children});
 }else if(track.type==='audio'){
  const audio=track.audio!;
  if(track.initialPadding){
   // CodecDelay = av_rescale_q(initial_padding, 1/sample_rate, 1/1000000000).
   putEbmlUint(pb,ID.CODECDELAY,rescaleQRounding(BigInt(track.initialPadding),{num:1n,den:BigInt(audio.sampleRate)},{num:1n,den:1000000000n},AV_ROUND_NEAR_INF));
  }
  if(track.codecId==='A_OPUS')putEbmlUint(pb,ID.SEEKPREROLL,OPUS_SEEK_PREROLL);
  putEbmlUint(pb,ID.TRACKTYPE,2);if(track.defaultDuration)defaultDuration(track.defaultDuration);
  const subinfo=startEbmlMaster(pb,ID.TRACKAUDIO,6+4*9);putEbmlUint(pb,ID.AUDIOCHANNELS,audio.channels);putEbmlFloat(pb,ID.AUDIOSAMPLINGFREQ,audio.sampleRate);if(audio.bitDepth)putEbmlUint(pb,ID.AUDIOBITDEPTH,audio.bitDepth);endEbmlMaster(pb,subinfo);
 }else putEbmlUint(pb,ID.TRACKTYPE,track.subtitleTrackType!);
 // mkv_write_blockadditionmapping (seekable)
 putEbmlUint(pb,ID.TRACKMAXBLKADDID,0);if(track.type==='video')putEbmlVoid(pb,3+4+4);
 // mkv_put_codecprivate (WebM WebVTT tracks have none).
 const size=webm&&isWebvtt(track)?0:track.codecPrivate.length;
 if(size){const total=2+ebmlLengthSize(size)+size;let lengthSize=ebmlLengthSize(size),written=2+lengthSize+size;if(written+1===total){lengthSize++;written++;}putEbmlId(pb,ID.CODECPRIVATE);putEbmlLength(pb,size,lengthSize);pb.write(track.codecPrivate);if(written<total)putEbmlVoid(pb,total-written);}
 endEbmlMaster(pb,master);tmp.reset();
}

function writeBlock(pb:ByteBuffer,state:TrackState,packet:MatroskaPacket,keyframe:boolean,ts:bigint,duration:bigint,relTs:number):void{
 const data=packet.data,blockSize=state.trackNumSize+3+data.length,track=state.info;
 let flags=0;
 const block:Element={id:ID.BLOCK,type:'block',size:blockSize,write:buffer=>{putEbmlNum(buffer,BigInt(state.trackNum),state.trackNumSize);buffer.wb16(relTs&0xffff);buffer.w8(flags);buffer.write(data);}};
 const children:Element[]=[block];
 if(duration>0n&&(track.type==='subtitle'||state.defaultDurationHigh>0n&&duration!==state.defaultDurationHigh&&duration!==state.defaultDurationLow))children.push(uint(ID.BLOCKDURATION,duration));
 else if(track.codecId==='A_OPUS'){
  // parse_opus_packet_duration: an explicit duration when the TOC's differs (in the 1/1000 stream time base).
  const samples=opusPacketSamples(data);
  if(samples!==null&&rescaleQRounding(BigInt(samples),{num:1n,den:48000n},{num:1n,den:1000n},AV_ROUND_NEAR_INF)!==duration)children.push(uint(ID.BLOCKDURATION,duration));
 }
 if(packet.discardPadding)children.push({id:ID.DISCARDPADDING,type:'sint',value:rescaleQRounding(BigInt(packet.discardPadding),{num:1n,den:BigInt(track.audio!.sampleRate)},{num:1n,den:1000000000n},AV_ROUND_NEAR_INF)});
 // The WebM spec requires WebVTT in BlockGroups (force_blockgroup).
 if(children.length===1&&!isWebvtt(track)){(block as {id:number}).id=ID.SIMPLEBLOCK;if(keyframe)flags|=0x80;writeElement(pb,block);return;}
 if(!keyframe)children.push({id:ID.BLOCKREFERENCE,type:'sint',value:state.lastTimestamp-ts});
 writeElement(pb,{id:ID.BLOCKGROUP,type:'master',children});
}

/** Per-stream state of fftools mux_fixup_ts and libavformat avoid_negative_ts (make_non_negative, use_pts). */
export interface MatroskaClock {
 /** Rescale one packet to 1/1000 and apply the native fixups; null timestamps are refused. */
 packet(track:number,packet:{readonly pts:bigint|null;readonly dts:bigint|null;readonly duration:bigint|null;readonly timeBase:Rational;readonly keyframe:boolean;readonly data:Uint8Array},kind:'video'|'audio'|'subtitle',streamCopy:boolean):MatroskaPacket;
}
const MS:Rational={num:1n,den:1000n};
const OPUS_SEEK_PREROLL=80000000;
/** ff_opus_frame_duration (48 kHz samples per frame for each TOC config). */
const OPUS_FRAME_DURATION=[480,960,1920,2880,480,960,1920,2880,480,960,1920,2880,480,960,480,960,120,240,480,960,120,240,480,960,120,240,480,960,120,240,480,960];
/** parse_opus_packet_duration: frame count from the TOC code times the config's frame duration; null is AVERROR_INVALIDDATA. */
export function opusPacketSamples(buf:Uint8Array):number|null{
 if(!buf.length)return null;
 const code=buf[0]!&3,config=buf[0]!>>3;let frames:number;
 if(code===0)frames=1;else if(code<3)frames=2;else{if(buf.length<=1)return null;frames=buf[1]!&0x3f;}
 return frames*OPUS_FRAME_DURATION[config]!;
}
function isWebvtt(track:MatroskaTrack):boolean{return track.codecId.startsWith('D_WEBVTT/');}
export function createMatroskaClock(tracks:number):MatroskaClock{
 const lastMuxDts:(bigint|null)[]=Array.from({length:tracks},()=>null);
 return {packet(track,packet,kind,streamCopy){
  if(!Number.isInteger(track)||track<0||track>=tracks)throw new MatroskaMuxError('Invalid Matroska packet track');
  if(packet.pts===null||packet.dts===null)throw new MatroskaMuxError("Can't write packet with unknown timestamp",'invalid-arguments');
  const tb=packet.timeBase;if(tb.num<=0n||tb.den<=0n)throw new MatroskaMuxError('Invalid Matroska packet time base');
  let pts:bigint,dts:bigint;const duration=packet.duration===null?0n:rescaleQRounding(packet.duration,tb,MS,AV_ROUND_NEAR_INF);
  if(kind==='audio'&&streamCopy){
   // av_rescale_delta takes its simple_round branch whenever in_tb is not coarser than 1/1000.
   if(tb.num*1000n>tb.den)throw new MatroskaMuxError('Audio stream copy from a time base coarser than 1/1000 is not implemented','unsupported-command');
   dts=rescaleQRounding(packet.dts,tb,MS,AV_ROUND_NEAR_INF);pts=dts;
  }else{pts=rescaleQRounding(packet.pts,tb,MS,AV_ROUND_NEAR_INF);dts=rescaleQRounding(packet.dts,tb,MS,AV_ROUND_NEAR_INF);}
  if(dts>pts){const last=lastMuxDts[track]??null,next=(last??INT64_MIN)+1n;const min=[pts,dts,next].reduce((a,b)=>a<b?a:b),max=[pts,dts,next].reduce((a,b)=>a>b?a:b);pts=dts=pts+dts+next-min-max;}
  const last=lastMuxDts[track]??null;
  // AVFMT_TS_NONSTRICT: equal DTS pass.
  if(last!==null&&dts<last){if(pts>=dts)pts=pts>last?pts:last;dts=last;}
  lastMuxDts[track]=dts;
  if(pts<INT64_MIN||pts>INT64_MAX||dts<INT64_MIN||dts>INT64_MAX||duration<INT64_MIN||duration>INT64_MAX)throw new MatroskaMuxError('Matroska timestamp overflow');
  return {track,pts,dts,duration,keyframe:packet.keyframe,data:packet.data};
 }};
}

/**
 * put_xiph_codecpriv: the Vorbis (first header size 30) or Theora (42) extradata split by avpriv_split_xiph_headers and
 * written as 2, the Xiph lacing of the first two header sizes, then the three headers. null is "Extradata corrupt."
 */
export function matroskaXiphCodecPrivate(extradata:Uint8Array,firstHeaderSize:number):Uint8Array|null{
 const headers=splitXiphHeaders(extradata,firstHeaderSize);if(!headers)return null;
 const lacing=[...xiphLacing(headers[0].length),...xiphLacing(headers[1].length)],out=new Uint8Array(1+lacing.length+headers[0].length+headers[1].length+headers[2].length);
 out[0]=2;out.set(lacing,1);let at=1+lacing.length;for(const header of headers){out.set(header,at);at+=header.length;}
 return out;
}
