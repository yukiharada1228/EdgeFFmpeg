// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of pinned FFmpeg 9.0.2 libavformat/matroskadec.c (matroska_probe, matroska_read_header with
// matroska_execute_seekhead, the EbmlSyntax tables and their defaults, matroska_parse_tracks' sanity checks and codec
// mapping, matroska_parse_content_encodings for header stripping, matroska_convert_tag(s), matroska_parse_cluster,
// matroska_parse_block, matroska_parse_laces and the lace timestamps of matroska_parse_frame) with ff_mkv_codec_tags
// and ff_mkv_metadata_conv from libavformat/matroska.c. See ../../NOTICE-MATROSKA-DEMUX.
import type {ReadHandle} from '@edge-ffmpeg/core';
import {AV_ROUND_NEAR_INF,rescaleQRounding} from '@edge-ffmpeg/avutil';
import {ID,MatroskaDemuxError,UNKNOWN_LENGTH,WindowReader,children,invalid,readEbmlNumber,readFloat,readSint,readString,readUint,refuse} from './ebml.js';

export interface MatroskaDemuxOptions {readonly maxReadBytes:number;readonly signal?:AbortSignal;
  /** Upper bound on header element bytes held (Info, Tracks, Tags, Chapters, SeekHead). */
  readonly maxHeaderBytes?:number;
  /** Upper bound on indexed frames (about 48 bytes each). */
  readonly maxFrames?:number}
export type MatroskaCodec='h264'|'flac'|'rawvideo'|'pcm_s16le'|'pcm_s24le'|'pcm_s32le'|'pcm_u8'|'pcm_s16be'|'pcm_s24be'|'pcm_s32be'|'pcm_f32le'|'pcm_f64le'|'vp8'|'vp9'|'av1'|'opus'|'vorbis'|'other';
export interface MatroskaVideoInfo {readonly pixelWidth:number;readonly pixelHeight:number;readonly displayWidth:bigint;readonly displayHeight:bigint;readonly displayUnit:bigint;
  readonly interlaced:bigint;readonly fieldOrder:bigint;readonly stereoMode:bigint;readonly alphaMode:bigint;readonly colourSpace:Uint8Array|null;readonly frameRate:number;
  readonly crop:boolean;readonly colour:boolean;readonly projection:boolean;
  /** The element IDs inside Colour, in file order (empty without Colour). */
  readonly colourIds:readonly number[]}
export interface MatroskaAudioInfo {readonly samplingFrequency:number;readonly outputSamplingFrequency:number;readonly bitDepth:number;readonly channels:bigint}
export interface MatroskaTrackInfo {
  /** The AVStream index (tracks native skips are absent). */
  readonly index:number;readonly number:bigint;readonly uid:bigint;readonly type:'video'|'audio'|'subtitle'|'metadata';readonly codecId:string;readonly codec:MatroskaCodec;
  /** The CodecPrivate bytes after header-strip decoding (scope 2), before the extradata offset. */
  readonly codecPrivate:Uint8Array;readonly name:string|null;readonly language:string;
  /** DefaultDuration in nanoseconds (0n when absent, or derived from FrameRate as native does). */
  readonly defaultDuration:bigint;readonly flagDefault:boolean;readonly flagForced:boolean;readonly flagComment:boolean;readonly flagHearingImpaired:boolean;readonly flagVisualImpaired:boolean;
  readonly flagOriginal:boolean|null;readonly codecDelay:bigint;readonly seekPreRoll:bigint;readonly maxBlockAdditionId:bigint;readonly blockAdditionMappings:number;
  readonly timeScale:number;
  /** ContentEncoding header-stripping prefix of every frame (scope 1), null when frames are stored as is. */
  readonly stripPrefix:Uint8Array|null;
  /** Anything in ContentEncodings the port does not decode: compression other than header stripping, encryption, several encodings. */
  readonly unsupportedEncoding:string|null;
  readonly video?:MatroskaVideoInfo;readonly audio?:MatroskaAudioInfo;
  /** Stream metadata in av_dict_set order: language (not "und"), title, then converted track Tags. */
  readonly metadata:readonly (readonly [string,string])[];
}
/** One frame as matroska_parse_frame queues it: payload range, pts in the stream time base (null is AV_NOPTS_VALUE) and the lace duration. */
export interface MatroskaFrame {readonly stream:number;readonly offset:number;readonly size:number;readonly pts:bigint|null;readonly duration:bigint;readonly key:boolean;readonly position:number;
  /** The BlockGroup's nonzero DiscardPadding in nanoseconds (every lace of the block carries it). */
  readonly discardPadding?:bigint}
export interface MatroskaFile {
  readonly size:bigint;readonly docType:string;readonly webm:boolean;readonly segmentStart:number;
  /** TimecodeScale in ns (zero replaced by 1000000). */
  readonly timecodeScale:bigint;
  /** Info Duration as the double native reads (0 when absent or NaN). */
  readonly duration:number;
  readonly tracks:readonly MatroskaTrackInfo[];
  /** Global metadata in av_dict_set order: title, encoder (MuxingApp), creation_time, then converted global Tags. */
  readonly metadata:readonly (readonly [string,string])[];
  readonly chapters:number;readonly attachments:number;
  /** Every frame in file order. */
  readonly frames:readonly MatroskaFrame[];
  /** BlockGroups carrying BlockAdditions or a nonzero DiscardPadding, and blocks for unknown track numbers. */
  readonly blockAdditions:boolean;readonly discardPadding:boolean;readonly unknownTrackBlocks:boolean;
  readonly unknownSizeClusters:boolean;readonly unknownSizeSegment:boolean;
  /** si->data_offset: the first Cluster's position (the segment end when there is none). */
  readonly dataOffset:number;
}

const DOCTYPES=['matroska','webm'];
const LEVEL1=[ID.INFO,ID.TRACKS,ID.TAGS,ID.CHAPTERS,ID.ATTACHMENTS,ID.SEEKHEAD],SEGMENT_CHILDREN=[ID.CLUSTER,ID.INFO,ID.TRACKS,ID.TAGS,ID.CHAPTERS,ID.ATTACHMENTS,ID.SEEKHEAD,ID.CUES];
/** matroska_probe: 100 for an EBML header naming a known DocType within the probe buffer, 50 for another EBML header, else 0. */
export function matroskaProbeScore(buffer:Uint8Array):number{
  if(buffer.length<5||((buffer[0]!<<24|buffer[1]!<<16|buffer[2]!<<8|buffer[3]!)>>>0)!==ID.HEADER)return 0;
  let total=BigInt(buffer[4]!),lenMask=0x80,size=1;
  while(size<=8&&!(Number(total)&lenMask)){size++;lenMask>>=1;}
  if(size>8)return 0;
  total&=BigInt(lenMask-1);
  for(let n=1;n<size;n++)total=(total<<8n)|BigInt(buffer[4+n]??0);
  let end:bigint;
  if(total+1n===1n<<BigInt(7*size))end=BigInt(buffer.length-4-size);
  else{if(BigInt(buffer.length)<4n+BigInt(size)+total)return 0;end=total;}
  for(const doctype of DOCTYPES){
    const length=BigInt(doctype.length);if(end<length)continue;
    const bytes=new TextEncoder().encode(doctype);
    for(let n=4+size;BigInt(n)<=4n+BigInt(size)+end-length;n++){let match=true;for(let i=0;i<bytes.length;i++)if(buffer[n+i]!==bytes[i]){match=false;break;}if(match)return 100;}
  }
  return 50;
}

/** ff_mkv_codec_tags, matched with av_strstart in table order (only the entries the port names). */
const CODEC_TAGS:readonly (readonly [string,MatroskaCodec])[]=[
  ['A_FLAC','flac'],['A_OPUS','opus'],['A_PCM/FLOAT/IEEE','pcm_f32le'],['A_PCM/INT/BIG','pcm_s16be'],['A_PCM/INT/LIT','pcm_s16le'],['A_VORBIS','vorbis'],
  ['V_AV1','av1'],['V_MPEG4/ISO/AVC','h264'],['V_UNCOMPRESSED','rawvideo'],['V_VP8','vp8'],['V_VP9','vp9'],
];
/** The remaining ff_mkv_codec_tags prefixes, so a track native maps to another codec is reported as such. */
const OTHER_TAGS=['A_AAC','A_AC3','A_ALAC','A_ATRAC/AT1','A_DTS','A_EAC3','A_MLP','A_MPEG/L2','A_MPEG/L1','A_MPEG/L3','A_QUICKTIME','A_REAL/','A_TRUEHD','A_TTA1','A_WAVPACK4','A_MS/ACM',
  'D_WEBVTT/','S_','V_AVS2','V_AVS3','V_DIRAC','V_FFV1','V_JPEG2000','V_MJPEG','V_MPEG1','V_MPEG2','V_MPEG4/ISO/ASP','V_MPEG4/ISO/AP','V_MPEG4/ISO/SP','V_MPEGH/ISO/HEVC',
  'V_MPEGI/ISO/VVC','V_MPEG4/MS/V3','V_PRORES','V_REAL/','V_SNOW','V_THEORA','V_MS/VFW/FOURCC','V_QUICKTIME'];
export function matroskaCodecOf(codecId:string,bitDepth:number):MatroskaCodec{
  const entry=CODEC_TAGS.find(([prefix])=>codecId.startsWith(prefix));
  if(!entry)return 'other';
  const codec=entry[1];
  // mka_parse_audio_codec: A_PCM/INT/* follow BitDepth, A_PCM/FLOAT/IEEE 64 is f64.
  if(codec==='pcm_s16le')return bitDepth===8?'pcm_u8':bitDepth===24?'pcm_s24le':bitDepth===32?'pcm_s32le':codec;
  if(codec==='pcm_s16be')return bitDepth===8?'pcm_u8':bitDepth===24?'pcm_s24be':bitDepth===32?'pcm_s32be':codec;
  if(codec==='pcm_f32le'&&bitDepth===64)return 'pcm_f64le';
  return codec;
}
export const otherMatroskaCodecPrefix=(codecId:string)=>OTHER_TAGS.find(prefix=>codecId.startsWith(prefix))??null;

interface RawTag {readonly name:string|null;readonly string:string|null;readonly lang:string;readonly def:boolean;readonly sub:readonly RawTag[]}
interface RawTags {readonly type:string|null;readonly trackUid:bigint;readonly chapterUid:bigint;readonly attachUid:bigint;readonly tags:readonly RawTag[]}
function parseSimpleTag(data:Uint8Array):RawTag{
  let name:string|null=null,value:string|null=null,lang='und',def=false;const sub:RawTag[]=[];
  for(const child of children(data)){
    if(child.id===ID.TAGNAME)name=readString(child.data);
    else if(child.id===ID.TAGSTRING)value=readString(child.data);
    else if(child.id===ID.TAGLANG)lang=readString(child.data);
    else if(child.id===ID.TAGDEFAULT||child.id===ID.TAGDEFAULT_BUG)def=readUint(child.data)!==0n;
    else if(child.id===ID.SIMPLETAG)sub.push(parseSimpleTag(child.data));
  }
  return {name,string:value,lang,def,sub};
}
function parseTags(data:Uint8Array,out:RawTags[]):void{
  for(const tag of children(data)){
    if(tag.id!==ID.TAG)continue;
    let type:string|null=null,trackUid=0n,chapterUid=0n,attachUid=0n;const tags:RawTag[]=[];
    for(const child of children(tag.data)){
      if(child.id===ID.SIMPLETAG)tags.push(parseSimpleTag(child.data));
      else if(child.id===ID.TAGTARGETS)for(const target of children(child.data)){
        if(target.id===ID.TAGTARGETS_TYPE)type=readString(target.data);
        else if(target.id===ID.TAGTARGETS_TRACKUID)trackUid=readUint(target.data);
        else if(target.id===ID.TAGTARGETS_CHAPTERUID)chapterUid=readUint(target.data);
        else if(target.id===ID.TAGTARGETS_ATTACHUID)attachUid=readUint(target.data);
      }
    }
    out.push({type,trackUid,chapterUid,attachUid,tags});
  }
}
const lowerAscii=(text:string)=>text.replace(/[A-Z]/g,c=>c.toLowerCase());
/** av_dict_set without flags: the first case-insensitive match is removed by moving the last entry into its slot, then the value is appended (NULL deletes). */
function dictSet(dict:[string,string][],key:string,value:string|null):void{
  const at=dict.findIndex(([name])=>lowerAscii(name)===lowerAscii(key));
  if(at>=0){const last=dict.pop()!;if(at<dict.length)dict[at]=last;}
  if(value!==null)dict.push([key,value]);
}
/** ff_metadata_conv(pm, NULL, ff_mkv_metadata_conv): a rebuilt dictionary with AV_DICT_MULTIKEY | AV_DICT_DEDUP. */
function metadataConv(dict:[string,string][]):void{
  const out:[string,string][]=[];
  for(const [raw,value] of dict){
    const lower=lowerAscii(raw),key=lower==='lead_performer'?'performer':lower==='part_number'?'track':raw;
    if(out.some(([name,existing])=>lowerAscii(name)===lowerAscii(key)&&existing===value))continue;
    out.push([key,value]);
  }
  dict.splice(0,dict.length,...out);
}
/** matroska_convert_tag: prefixed keys, language suffixes for non-default tags, nested tags, then the metadata conversion. */
function convertTag(tags:readonly RawTag[],dict:[string,string][],prefix:string|null):void{
  for(const tag of tags){
    const lang=tag.lang&&tag.lang!=='und'?tag.lang:null;
    if(tag.name===null)continue;
    let key=prefix!==null?`${prefix}/${tag.name}`:tag.name;
    if(tag.def||!lang){dictSet(dict,key,tag.string);if(tag.sub.length)convertTag(tag.sub,dict,key);}
    if(lang){key+=`-${lang}`;dictSet(dict,key,tag.string);if(tag.sub.length)convertTag(tag.sub,dict,key);}
  }
  metadataConv(dict);
}

interface ParsedTrack {number:bigint;uid:bigint;type:bigint;codecId:string|null;codecPrivate:Uint8Array;name:string|null;language:string;defaultDuration:bigint;timeScale:number;
  flagDefault:bigint;flagForced:bigint;flagComment:bigint;flagHearing:bigint;flagVisual:bigint;flagText:bigint;flagOriginal:bigint|null;codecDelay:bigint;seekPreRoll:bigint;maxBlockAdditionId:bigint;mappings:number;
  encodings:{scope:bigint;type:bigint;algo:bigint|null;settings:Uint8Array;encryption:boolean}[];video:MatroskaVideoInfo|null;audio:MatroskaAudioInfo|null;operation:boolean}
function parseVideo(data:Uint8Array):MatroskaVideoInfo{
  let pixelWidth=0n,pixelHeight=0n,displayWidth=-1n,displayHeight=-1n,displayUnit=0n,interlaced=0n,fieldOrder=2n,stereoMode=15n,alphaMode=0n,frameRate=0;let colourSpace:Uint8Array|null=null,crop=false,colour=false,projection=false;const colourIds:number[]=[];
  for(const child of children(data)){
    switch(child.id){
      case ID.VIDEOPIXELWIDTH:pixelWidth=readUint(child.data);break;
      case ID.VIDEOPIXELHEIGHT:pixelHeight=readUint(child.data);break;
      case ID.VIDEODISPLAYWIDTH:displayWidth=BigInt.asIntN(64,readUint(child.data));break;
      case ID.VIDEODISPLAYHEIGHT:displayHeight=BigInt.asIntN(64,readUint(child.data));break;
      case ID.VIDEODISPLAYUNIT:displayUnit=readUint(child.data);break;
      case ID.VIDEOFLAGINTERLACED:interlaced=readUint(child.data);break;
      case ID.VIDEOFIELDORDER:fieldOrder=readUint(child.data);break;
      case ID.VIDEOSTEREOMODE:stereoMode=readUint(child.data);break;
      case ID.VIDEOALPHAMODE:alphaMode=readUint(child.data);break;
      case ID.VIDEOCOLORSPACE:colourSpace=child.data.slice();break;
      case ID.VIDEOFRAMERATE:frameRate=readFloat(child.data);break;
      case ID.VIDEOPIXELCROPB:case ID.VIDEOPIXELCROPT:case ID.VIDEOPIXELCROPL:case ID.VIDEOPIXELCROPR:if(readUint(child.data)!==0n)crop=true;break;
      case ID.VIDEOCOLOR:colour=true;for(const field of children(child.data))colourIds.push(field.id);break;
      case ID.VIDEOPROJECTION:projection=true;break;
    }
  }
  if(pixelWidth>0x7fffffffn||pixelHeight>0x7fffffffn)invalid('Invalid Matroska video dimensions');
  return {pixelWidth:Number(pixelWidth),pixelHeight:Number(pixelHeight),displayWidth,displayHeight,displayUnit,interlaced,fieldOrder,stereoMode,alphaMode,colourSpace,frameRate,crop,colour,projection,colourIds};
}
function parseAudio(data:Uint8Array):MatroskaAudioInfo{
  let samplingFrequency=8000,outputSamplingFrequency=0,bitDepth=0n,channels=1n;
  for(const child of children(data)){
    if(child.id===ID.AUDIOSAMPLINGFREQ)samplingFrequency=readFloat(child.data);
    else if(child.id===ID.AUDIOOUTSAMPLINGFREQ)outputSamplingFrequency=readFloat(child.data);
    else if(child.id===ID.AUDIOBITDEPTH)bitDepth=readUint(child.data);
    else if(child.id===ID.AUDIOCHANNELS)channels=readUint(child.data);
  }
  return {samplingFrequency,outputSamplingFrequency,bitDepth:bitDepth>64n?65:Number(bitDepth),channels};
}
function parseTrack(data:Uint8Array):ParsedTrack{
  const track:ParsedTrack={number:0n,uid:0n,type:0n,codecId:null,codecPrivate:new Uint8Array(0),name:null,language:'eng',defaultDuration:0n,timeScale:1,flagDefault:1n,flagForced:0n,flagComment:0n,
    flagHearing:0n,flagVisual:0n,flagText:0n,flagOriginal:null,codecDelay:0n,seekPreRoll:0n,maxBlockAdditionId:0n,mappings:0,encodings:[],video:null,audio:null,operation:false};
  for(const child of children(data)){
    switch(child.id){
      case ID.TRACKNUMBER:track.number=readUint(child.data);break;
      case ID.TRACKUID:track.uid=readUint(child.data);break;
      case ID.TRACKTYPE:track.type=readUint(child.data);break;
      case ID.CODECID:track.codecId=readString(child.data);break;
      case ID.CODECPRIVATE:track.codecPrivate=child.data.slice();break;
      case ID.TRACKNAME:track.name=readString(child.data);break;
      case ID.TRACKLANGUAGE:track.language=readString(child.data);break;
      case ID.TRACKDEFAULTDURATION:track.defaultDuration=readUint(child.data);break;
      case ID.TRACKTIMECODESCALE:track.timeScale=readFloat(child.data);break;
      case ID.TRACKFLAGDEFAULT:track.flagDefault=readUint(child.data);break;
      case ID.TRACKFLAGFORCED:track.flagForced=readUint(child.data);break;
      case ID.TRACKFLAGCOMMENTARY:track.flagComment=readUint(child.data);break;
      case ID.TRACKFLAGHEARINGIMPAIRED:track.flagHearing=readUint(child.data);break;
      case ID.TRACKFLAGVISUALIMPAIRED:track.flagVisual=readUint(child.data);break;
      case ID.TRACKFLAGTEXTDESCRIPTIONS:track.flagText=readUint(child.data);break;
      case ID.TRACKFLAGORIGINAL:track.flagOriginal=readUint(child.data);break;
      case ID.CODECDELAY:track.codecDelay=readUint(child.data);break;
      case ID.SEEKPREROLL:track.seekPreRoll=readUint(child.data);break;
      case ID.TRACKMAXBLKADDID:track.maxBlockAdditionId=readUint(child.data);break;
      case ID.TRACKBLKADDMAPPING:track.mappings++;break;
      case ID.TRACKVIDEO:track.video=parseVideo(child.data);break;
      case ID.TRACKAUDIO:track.audio=parseAudio(child.data);break;
      case ID.TRACKOPERATION:track.operation=true;break;
      case ID.TRACKCONTENTENCODINGS:
        for(const encoding of children(child.data)){
          if(encoding.id!==ID.TRACKCONTENTENCODING)continue;
          const entry={scope:1n,type:0n,algo:null as bigint|null,settings:new Uint8Array(0),encryption:false};
          for(const field of children(encoding.data)){
            if(field.id===ID.ENCODINGSCOPE)entry.scope=readUint(field.data);
            else if(field.id===ID.ENCODINGTYPE)entry.type=readUint(field.data);
            else if(field.id===ID.ENCODINGCOMPRESSION){entry.algo=0n;for(const compression of children(field.data)){if(compression.id===ID.ENCODINGCOMPALGO)entry.algo=readUint(compression.data);else if(compression.id===ID.ENCODINGCOMPSETTINGS)entry.settings=compression.data.slice();}}
            else if(field.id===ID.ENCODINGENCRYPTION)entry.encryption=true;
          }
          track.encodings.push(entry);
        }
        break;
    }
  }
  return track;
}

const TYPES:Readonly<Record<string,MatroskaTrackInfo['type']>>={'1':'video','2':'audio','17':'subtitle','33':'metadata'};
/**
 * matroska_parse_tracks: the sanity checks, content encodings and stream creation for the tracks native keeps.
 * Returns the tracks in AVStream order; metadata keys follow av_dict_set order.
 */
function buildTracks(parsed:readonly ParsedTrack[],timecodeScale:bigint):MatroskaTrackInfo[]{
  const tracks:MatroskaTrackInfo[]=[];
  for(const track of parsed){
    const type=TYPES[String(track.type)];
    if(!type||track.codecId===null)continue;
    const first=track.codecId[0];
    if(type==='audio'&&first!=='A'||type==='video'&&first!=='V'||(type==='subtitle'||type==='metadata')&&first!=='D'&&first!=='S')continue;
    let audio=track.audio;
    if(type==='audio'){
      audio??={samplingFrequency:8000,outputSamplingFrequency:0,bitDepth:0,channels:1n};
      let rate=audio.samplingFrequency;
      if(rate<0||rate>2147483647||Number.isNaN(rate))rate=8000;
      audio={...audio,samplingFrequency:rate,outputSamplingFrequency:audio.outputSamplingFrequency||rate};
    }
    let defaultDuration=track.defaultDuration,video=track.video;
    if(type==='video'){
      video??=parseVideo(new Uint8Array(0));
      if(!defaultDuration&&video.frameRate>0){const value=1000000000/video.frameRate;if(value<=18446744073709551615&&value>=0)defaultDuration=BigInt(Math.trunc(value));}
      if(video.displayUnit===0n){
        if(video.displayWidth===-1n)video={...video,displayWidth:BigInt(video.pixelWidth)};
        if(video.displayHeight===-1n)video={...video,displayHeight:BigInt(video.pixelHeight)};
      }
    }
    // matroska_parse_content_encodings.
    let stripPrefix:Uint8Array|null=null,unsupportedEncoding:string|null=null,codecPrivate=track.codecPrivate;
    if(track.encodings.length>1)unsupportedEncoding='several combined ContentEncodings';
    else if(track.encodings.length===1){
      const encoding=track.encodings[0]!;
      if(encoding.type!==0n||encoding.encryption)unsupportedEncoding='ContentEncryption (encrypted tracks)';
      else if(encoding.algo!==3n)unsupportedEncoding=encoding.algo===0n||encoding.algo===null?'zlib ContentCompression (zlib is disabled in the reference build, which passes the compressed bytes through)':encoding.algo===1n?'bzlib ContentCompression (bzlib is disabled in the reference build)':encoding.algo===2n?'lzo ContentCompression':'an unknown ContentCompression algorithm';
      else{
        if(codecPrivate.length&&encoding.scope&2n&&encoding.settings.length){const joined=new Uint8Array(encoding.settings.length+codecPrivate.length);joined.set(encoding.settings);joined.set(codecPrivate,encoding.settings.length);codecPrivate=joined;}
        if(encoding.scope&1n&&encoding.settings.length)stripPrefix=encoding.settings;
        if(encoding.scope&~3n)unsupportedEncoding='ContentEncodingScope values beyond frames and CodecPrivate';
      }
    }
    if(track.timeScale<0.01)track.timeScale=1;
    if(Number(timecodeScale)*track.timeScale>4294967295)invalid('Matroska TimecodeScale times TrackTimecodeScale exceeds UINT_MAX');
    const codec=matroskaCodecOf(track.codecId,audio?.bitDepth??0);
    const metadata:[string,string][]=[];
    if(track.language!=='und')dictSet(metadata,'language',track.language);
    if(track.name!==null)dictSet(metadata,'title',track.name);
    tracks.push({index:tracks.length,number:track.number,uid:track.uid,type,codecId:track.codecId,codec,codecPrivate,name:track.name,language:track.language,defaultDuration,
      flagDefault:track.flagDefault!==0n,flagForced:track.flagForced!==0n,flagComment:track.flagComment!==0n,flagHearingImpaired:track.flagHearing!==0n,flagVisualImpaired:track.flagVisual!==0n,
      flagOriginal:track.flagOriginal===null?null:track.flagOriginal!==0n,codecDelay:track.codecDelay,seekPreRoll:track.seekPreRoll,maxBlockAdditionId:track.maxBlockAdditionId,blockAdditionMappings:track.mappings,
      timeScale:track.timeScale,stripPrefix,unsupportedEncoding,...(video&&type==='video'?{video}:{}),...(audio&&type==='audio'?{audio}:{}),metadata});
  }
  return tracks;
}

/**
 * Reads the EBML header, the Segment's level-1 elements (native parses those before the first Cluster plus those a
 * SeekHead entry points to) and indexes every frame of every cluster. Payloads are never read.
 */
export async function openMatroskaFile(input:ReadHandle,options:MatroskaDemuxOptions):Promise<MatroskaFile>{
  const {signal}=options;signal?.throwIfAborted();
  const reader=new WindowReader(input,options.maxReadBytes,signal),maxHeader=options.maxHeaderBytes??16777216,maxFrames=options.maxFrames??4194304,fileSize=reader.size;
  const readMaster=async(offset:number,size:number)=>{if(size>maxHeader)throw new MatroskaDemuxError('resource-limit','Matroska header element exceeds the header budget');return (await reader.exact(offset,size)).slice();};
  // EBML header (ebml_syntax/ebml_header with their defaults).
  const head=await reader.header(0);
  if(head.id!==ID.HEADER)invalid('EBML header parsing failed');
  if(head.size===UNKNOWN_LENGTH)refuse('Unknown-size EBML headers are not supported');
  const header=await readMaster(head.dataOffset,head.size);
  let version=1n,maxSize=8n,idLength=4n,docType='(none)',docTypeReadVersion=1n;
  for(const child of children(header)){
    if(child.id===ID.EBMLREADVERSION)version=readUint(child.data);
    else if(child.id===ID.EBMLMAXSIZELENGTH)maxSize=readUint(child.data);
    else if(child.id===ID.EBMLMAXIDLENGTH)idLength=readUint(child.data);
    else if(child.id===ID.DOCTYPE)docType=readString(child.data);
    else if(child.id===ID.DOCTYPEREADVERSION)docTypeReadVersion=readUint(child.data);
  }
  if(version>1n||maxSize>8n||idLength>4n||docTypeReadVersion>3n)refuse(`EBML version ${version}, doctype ${docType}, doc version ${docTypeReadVersion} is not implemented`);
  if(!DOCTYPES.includes(docType))refuse(`Unknown EBML doctype '${docType}' is not supported`);
  // The Segment must follow the header directly (matroska_resync is not ported).
  const segmentAt=head.dataOffset+head.size,segment=await reader.header(segmentAt);
  if(segment.id!==ID.SEGMENT)refuse('Matroska data before the Segment (resynchronisation) is not supported');
  const segmentStart=segment.dataOffset,unknownSizeSegment=segment.size===UNKNOWN_LENGTH;
  let segmentEnd=unknownSizeSegment?fileSize:segmentStart+segment.size;
  if(segmentEnd>fileSize){if(segmentEnd-fileSize>0)refuse('Truncated Matroska segments are not supported');segmentEnd=fileSize;}
  let timecodeScale=1000000n,duration=0,title:string|null=null,muxingApp:string|null=null,dateUtc:Uint8Array|null=null;
  const parsedTracks:ParsedTrack[]=[],rawTags:RawTags[]=[],seekEntries:{id:bigint;position:bigint}[]=[];
  let chapters=0,attachments=0,infoSeen=false,tracksSeen=false;
  const parsedPositions=new Set<number>();
  const parseLevel1=async(id:number,offset:number,dataOffset:number,size:number)=>{
    if(parsedPositions.has(offset))return;parsedPositions.add(offset);
    if(size===UNKNOWN_LENGTH)refuse('Unknown-size Matroska level-1 elements other than Clusters are not supported');
    if(dataOffset+size>segmentEnd)refuse('Truncated Matroska level-1 element');
    switch(id){
      case ID.INFO:{
        if(infoSeen)refuse('Several Matroska Info elements are not supported');infoSeen=true;
        for(const child of children(await readMaster(dataOffset,size))){
          if(child.id===ID.TIMECODESCALE)timecodeScale=readUint(child.data);
          else if(child.id===ID.DURATION)duration=readFloat(child.data);
          else if(child.id===ID.TITLE)title=readString(child.data);
          else if(child.id===ID.MUXINGAPP)muxingApp=readString(child.data);
          else if(child.id===ID.DATEUTC)dateUtc=child.data.slice();
        }
        break;
      }
      case ID.TRACKS:{
        if(tracksSeen)refuse('Several Matroska Tracks elements are not supported');tracksSeen=true;
        for(const child of children(await readMaster(dataOffset,size)))if(child.id===ID.TRACKENTRY)parsedTracks.push(parseTrack(child.data));
        break;
      }
      case ID.TAGS:parseTags(await readMaster(dataOffset,size),rawTags);break;
      case ID.CHAPTERS:
        for(const edition of children(await readMaster(dataOffset,size)))if(edition.id===ID.EDITIONENTRY)for(const atom of children(edition.data))if(atom.id===ID.CHAPTERATOM)chapters++;
        break;
      case ID.ATTACHMENTS:
        for(const file of children(await readMaster(dataOffset,size)))if(file.id===0x61A7)attachments++;
        break;
      case ID.SEEKHEAD:
        for(const entry of children(await readMaster(dataOffset,size))){
          if(entry.id!==ID.SEEKENTRY)continue;let seekId=0n,position=-1n;
          for(const field of children(entry.data)){if(field.id===ID.SEEKID)seekId=readUint(field.data);else if(field.id===ID.SEEKPOSITION)position=readUint(field.data);}
          seekEntries.push({id:seekId,position});
        }
        break;
    }
  };
  // Header pass: level-1 elements up to the first Cluster (EBML_STOP).
  let at=segmentStart,firstCluster=-1;
  while(at<segmentEnd){
    const element=await reader.header(at);
    if(element.id===ID.CLUSTER){firstCluster=at;break;}
    if(element.size===UNKNOWN_LENGTH)refuse('Unknown-size Matroska level-1 elements other than Clusters are not supported');
    if((LEVEL1 as readonly number[]).includes(element.id))await parseLevel1(element.id,element.offset,element.dataOffset,element.size);
    at=element.dataOffset+element.size;
  }
  // matroska_execute_seekhead: SeekHead targets other than Clusters and Cues, in entry order.
  for(const entry of seekEntries){
    const id=Number(entry.id);if(BigInt(id)!==entry.id||entry.position<0n)continue;
    const position=Number(entry.position)+segmentStart;
    if(id===ID.CLUSTER||id===ID.CUES||parsedPositions.has(position)||position>=segmentEnd)continue;
    if(!(LEVEL1 as readonly number[]).includes(id))continue;
    const element=await reader.header(position);
    if(element.id!==id)continue;
    if(id===ID.SEEKHEAD)refuse('Nested Matroska SeekHeads are not supported');
    await parseLevel1(id,element.offset,element.dataOffset,element.size);
  }
  if(!timecodeScale)timecodeScale=1000000n;
  if(Number.isNaN(duration))duration=0;
  const tracks=buildTracks(parsedTracks,timecodeScale);
  // Global metadata: title, encoder, creation_time, then matroska_convert_tags.
  const metadata:[string,string][]=[];
  if(title!==null)dictSet(metadata,'title',title);
  if(muxingApp!==null)dictSet(metadata,'encoder',muxingApp);
  if(dateUtc&&(dateUtc as Uint8Array).length===8)refuse('Matroska DateUTC (creation_time metadata) is not supported');
  const trackMetadata=tracks.map(track=>track.metadata.map(([key,value]):[string,string]=>[key,value]));
  for(const tags of rawTags){
    if(tags.attachUid||tags.chapterUid)continue;
    if(tags.trackUid){
      parsedTracks.forEach(track=>{if(track.uid!==tags.trackUid)return;const stream=tracks.find(entry=>entry.number===track.number&&entry.uid===track.uid);if(stream)convertTag(tags.tags,trackMetadata[stream.index]!,null);});
    }else convertTag(tags.tags,metadata,tags.type);
  }
  const finalTracks=tracks.map((track,index)=>Object.freeze({...track,metadata:Object.freeze(trackMetadata[index]!.map(entry=>Object.freeze(entry)))}));
  // Cluster pass.
  const frames:MatroskaFrame[]=[];
  const byNumber=new Map<bigint,MatroskaTrackInfo>();for(const track of [...finalTracks].reverse())byNumber.set(track.number,track);
  let blockAdditions=false,discardPadding=false,unknownTrackBlocks=false,unknownSizeClusters=false;
  const pushFrame=(frame:MatroskaFrame)=>{if(frames.length>=maxFrames)throw new MatroskaDemuxError('resource-limit','Matroska frame index exceeds budget');frames.push(frame);};
  /** matroska_parse_block for a Block/SimpleBlock payload at [offset, offset+size). */
  const parseBlock=async(offset:number,size:number,clusterTime:bigint,blockDuration:bigint|null,keyframe:boolean|null,discard:bigint)=>{
    const head=await reader.upTo(offset,Math.min(size,12));
    const number=readEbmlNumber(head,0,8);
    if(head.length<number.length+3)invalid('Matroska block is too short');
    const track=byNumber.get(number.value);
    if(!track){if(!parsedTracks.some(entry=>entry.number===number.value))unknownTrackBlocks=true;return;}
    if(size<number.length+3)invalid('Matroska block is too short');
    const blockTime=BigInt((head[number.length]!<<24>>16)|head[number.length+1]!),flags=head[number.length+2]!;
    const key=keyframe===null?(flags&0x80)!==0:keyframe;
    let timecode:bigint|null=null;
    if(blockTime>=0n||clusterTime>=-blockTime){
      const clusterInTrack=track.timeScale===1?clusterTime:BigInt(Math.trunc(Number(clusterTime)/track.timeScale));
      // codec_delay_in_track_tb = av_rescale_q(CodecDelay, 1/1000000000, time base).
      const delay=track.codecDelay?rescaleQRounding(track.codecDelay,{num:1n,den:1000000000n},{num:timecodeScale,den:1000000000n},AV_ROUND_NEAR_INF):0n;
      timecode=BigInt.asUintN(64,clusterInTrack+blockTime-delay);
    }
    let dataAt=offset+number.length+3,dataSize=size-number.length-3;const laceType=(flags&0x06)>>1,sizes:number[]=[];
    if(!laceType)sizes.push(dataSize);
    else{
      if(dataSize<=0)invalid('Error parsing frame sizes.');
      const count=(await reader.exact(dataAt,1))[0]!+1;dataAt++;dataSize--;
      if(laceType===1){
        let total=0;let cursor=dataAt;
        for(let n=0;n<count-1;n++){let lace=0,byte:number;do{if(dataSize<=total)invalid('Error parsing frame sizes.');byte=(await reader.exact(cursor,1))[0]!;total+=byte;lace+=byte;cursor++;dataSize--;}while(byte===0xff);sizes.push(lace);}
        if(dataSize<total)invalid('Error parsing frame sizes.');
        sizes.push(dataSize-total);dataAt=cursor;
      }else if(laceType===2){
        if(dataSize%count)invalid('Error parsing frame sizes.');
        for(let n=0;n<count;n++)sizes.push(dataSize/count);
      }else{
        const bytes=await reader.upTo(dataAt,Math.min(dataSize,8*count));let cursor=0;
        const first=readEbmlNumber(bytes,cursor,8);if(first.value>0x7fffffffn)invalid('Error parsing frame sizes.');
        let total=Number(first.value);sizes.push(total);cursor+=first.length;
        for(let n=1;n<count-1;n++){
          const raw=readEbmlNumber(bytes,cursor,8);cursor+=raw.length;
          // matroska_ebmlnum_sint: unsigned minus ((1 << (7 * length - 1)) - 1).
          const delta=raw.value-((1n<<BigInt(7*raw.length-1))-1n);
          const lace=BigInt(sizes[n-1]!)+delta;if(lace<0n||lace>0x7fffffffn)invalid('Error parsing frame sizes.');
          sizes.push(Number(lace));total+=Number(lace);
        }
        dataAt+=cursor;dataSize-=cursor;
        if(dataSize<total)invalid('Error parsing frame sizes.');
        sizes.push(dataSize-total);
      }
    }
    const laces=BigInt(sizes.length);
    let duration=blockDuration??0n;
    if(duration>0x7fffffffffffffffn)duration=0x7fffffffffffffffn;
    if(!duration&&track.defaultDuration)duration=track.defaultDuration*laces/timecodeScale;
    for(let n=0;n<sizes.length;n++){
      const lace=duration*BigInt(n+1)/laces-duration*BigInt(n)/laces;
      pushFrame({stream:track.index,offset:dataAt,size:sizes[n]!,pts:timecode===null?null:BigInt.asIntN(64,timecode),duration:lace,key,position:offset-0,...(discard?{discardPadding:discard}:{})});
      if(timecode!==null)timecode=lace?timecode+lace:null;
      dataAt+=sizes[n]!;
    }
  };
  at=firstCluster;
  while(firstCluster>=0&&at<segmentEnd){
    signal?.throwIfAborted();
    const element=await reader.header(at);
    if(element.id!==ID.CLUSTER){
      if(element.size===UNKNOWN_LENGTH)refuse('Unknown-size Matroska level-1 elements other than Clusters are not supported');
      if(element.dataOffset+element.size>segmentEnd)refuse('Truncated Matroska level-1 element');
      // Level-1 elements after the first cluster are parsed during demuxing, too late for the stream setup they would change.
      if(element.id===ID.TRACKS&&!parsedPositions.has(element.offset))refuse('Matroska Tracks after the first Cluster are not supported');
      at=element.dataOffset+element.size;continue;
    }
    const unknown=element.size===UNKNOWN_LENGTH;if(unknown)unknownSizeClusters=true;
    const clusterEnd=unknown?segmentEnd:element.dataOffset+element.size;
    if(clusterEnd>segmentEnd)refuse('Truncated Matroska clusters are not supported');
    let cursor=element.dataOffset,clusterTime:bigint|null=null;
    while(cursor<clusterEnd){
      signal?.throwIfAborted();
      const child=await reader.header(cursor);
      if(unknown&&(SEGMENT_CHILDREN as readonly number[]).includes(child.id))break;
      if(child.size===UNKNOWN_LENGTH)refuse('Unknown-size elements inside Matroska clusters are not supported');
      const childEnd=child.dataOffset+child.size;
      if(childEnd>clusterEnd)refuse('Truncated Matroska blocks are not supported');
      if(child.id===ID.CLUSTERTIMECODE)clusterTime=readUint(await reader.exact(child.dataOffset,child.size));
      else if(child.id===ID.SIMPLEBLOCK||child.id===ID.BLOCKGROUP){
        if(clusterTime===null)refuse('Matroska blocks before the cluster Timecode are not supported');
        if(child.id===ID.SIMPLEBLOCK)await parseBlock(child.dataOffset,child.size,clusterTime!,null,null,0n);
        else{
          if(child.size>maxHeader)throw new MatroskaDemuxError('resource-limit','Matroska BlockGroup exceeds the header budget');
          let block:{offset:number;size:number}|null=null,blockDuration:bigint|null=null,references=0,groupAt=child.dataOffset,discard=0n;
          while(groupAt<childEnd){
            const field=await reader.header(groupAt);
            if(field.size===UNKNOWN_LENGTH||field.dataOffset+field.size>childEnd)invalid('Invalid Matroska BlockGroup');
            if(field.id===ID.BLOCK)block={offset:field.dataOffset,size:field.size};
            else if(field.id===ID.BLOCKDURATION)blockDuration=readUint(await reader.exact(field.dataOffset,field.size));
            else if(field.id===ID.BLOCKREFERENCE)references++;
            else if(field.id===ID.BLOCKADDITIONS)blockAdditions=true;
            else if(field.id===ID.DISCARDPADDING){discard=readSint(await reader.exact(field.dataOffset,field.size));if(discard!==0n)discardPadding=true;}
            groupAt=field.dataOffset+field.size;
          }
          if(block&&block.size>0)await parseBlock(block.offset,block.size,clusterTime!,blockDuration,references===0,discard);
        }
      }
      cursor=childEnd;
    }
    at=cursor;
  }
  return Object.freeze({size:input.size,docType,webm:docType==='webm',segmentStart,timecodeScale,duration,tracks:Object.freeze(finalTracks),metadata:Object.freeze(metadata.map(entry=>Object.freeze(entry))),
    chapters,attachments,frames,blockAdditions,discardPadding,unknownTrackBlocks,unknownSizeClusters,unknownSizeSegment,dataOffset:firstCluster>=0?firstCluster:segmentEnd});
}
