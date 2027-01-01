// SPDX-License-Identifier: LGPL-2.1-or-later
// Stream-copy codec parameters as pinned libavformat/mov.c (+ ffmpeg stream copy)
// presents them to libavformat/movenc.c, and movenc.c's per-mode codec refusals. See NOTICE-MOVENC.
import {inspectH264AnnexB} from '@edge-ffmpeg/avcodec';
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {Mp4Error} from './boxes.js';
import {aacConfiguration} from './aac.js';
import type {Mp4TrackInfo} from './index.js';
import type {MovVariantSource} from './mov-variant-source.js';
import type {MovWriterMode,MovVariantStream} from './mov-variant.js';

/** A Native-visible refusal (message and exit status reproduce ffmpeg's). */
export class MovVariantRefusal extends Error {constructor(message:string,readonly exitCode:number){super(message);this.name='MovVariantRefusal';}}
const unsupported=(message:string):never=>{throw new Mp4Error('unsupported',message);};
const invalid=(message:string):never=>{throw new Mp4Error('invalid-data',message);};

interface EntryChild {readonly type:string;readonly body:Uint8Array}
function entryChildren(entry:Uint8Array,start:number):EntryChild[]{
 const view=new DataView(entry.buffer,entry.byteOffset,entry.byteLength),out:EntryChild[]=[];
 for(let at=start;at<entry.length;){if(entry.length-at<8)invalid('Truncated MP4 sample entry child');const size=view.getUint32(at);if(size<8||size>entry.length-at)invalid('Invalid MP4 sample entry child size');out.push({type:String.fromCharCode(...entry.subarray(at+4,at+8)),body:entry.subarray(at+8,at+size)});at+=size;}
 return out;
}
/** ff_mov_read_esds + ff_mp4_parse_es_descr + ff_mp4_read_dec_config_descr. */
function readEsds(body:Uint8Array):{objectType:number;extradata:Uint8Array}{
 let at=4;const descriptor=()=>{if(at>=body.length)invalid('Truncated MP4 esds');const tag=body[at++]!;let length=0;for(let i=0;i<4;i++){if(at>=body.length)invalid('Truncated MP4 esds');const c=body[at++]!;length=(length<<7)|(c&0x7f);if(!(c&0x80))break;}return {tag,length};};
 let d=descriptor();if(d.tag===3){if(at+3>body.length)invalid('Truncated MP4 ES descriptor');const flags=body[at+2]!;at+=3;if(flags&0x80)at+=2;if(flags&0x40){const n=body[at]??0;at+=1+n;}if(flags&0x20)at+=2;}else at+=2;
 d=descriptor();if(d.tag!==4)unsupported('MP4 esds without a decoder configuration is not implemented');if(at+13>body.length)invalid('Truncated MP4 decoder configuration');const objectType=body[at]!;at+=13;
 if(at>=body.length)return {objectType,extradata:new Uint8Array(0)};
 d=descriptor();if(d.tag!==5)return {objectType,extradata:new Uint8Array(0)};if(!d.length||at+d.length>body.length)invalid('Invalid MP4 decoder specific info');
 return {objectType,extradata:body.slice(at,at+d.length)};
}
type EntryCodec='h264'|'mpeg4'|'aac'|'mjpeg';

/** Codec named by the sample entry alone (avcodec_get_name), as far as this path recognises it. */
function entryCodec(info:Mp4TrackInfo):EntryCodec|undefined{if(info.type==='video')return info.codecTag==='avc1'?'h264':info.codecTag==='mp4v'?'mpeg4':info.codecTag==='jpeg'?'mjpeg':undefined;return info.codecTag==='mp4a'?'aac':undefined;}
/**
 * Native-visible refusals that precede every source inspection: mov_init's
 * per-mode codec tag tables in stream order, then PSP's stream-count check
 * (mov_write_identification). Both exit with AVERROR(EINVAL) (234).
 */
export function checkMovVariantCodecs(selected:readonly Mp4TrackInfo[],mode:MovWriterMode):void{
 for(const[index,info]of selected.entries()){
  const codec=entryCodec(info);
  // codec_3gp_tags and codec_ipod_tags have no MJPEG entry; mov and mp4 (psp) tag tables do.
  if(codec==='mjpeg'&&(mode==='ipod'||mode==='3gp'||mode==='3g2'))throw new MovVariantRefusal('Could not find tag for codec mjpeg in stream #'+index+', codec not currently supported in container',234);
 }
 if(mode==='psp'){const video=selected.filter(info=>info.type==='video').length,audio=selected.length-video;if(video!==1||audio!==1)throw new MovVariantRefusal('PSP mode need one video and one audio stream',234);if(selected[0]!.type!=='video')unsupported('PSP copy requires the video stream before the audio stream');if(selected.some(info=>entryCodec(info)==='mjpeg'))unsupported('PSP copy of MJPEG is not implemented');}
}
/**
 * Codec parameters for selected tracks (mapped order). Every property that the
 * pinned Native derives from data this path does not reproduce is refused.
 * `firstPacket` returns the first packet payload of a selected track.
 */
export async function describeMovVariantStreams(selected:readonly Mp4TrackInfo[],sourceIds:readonly number[],source:MovVariantSource,mode:MovWriterMode,firstPacket:(streamIndex:number)=>Promise<Uint8Array|undefined>):Promise<readonly MovVariantStream[]>{
 checkMovVariantCodecs(selected,mode);const described:MovVariantStream[]=[];
 for(const[index,info]of selected.entries()){
  const facts=source.tracks.find(track=>track.id===sourceIds[index]);if(!facts)invalid('MOV source track facts are missing');
  const entry=info.sampleEntry,view=new DataView(entry.buffer,entry.byteOffset,entry.byteLength),tag=info.codecTag;
  const bitRate=(()=>{const duration=facts!.stDuration;return duration>0n?facts!.streamBytes*8n*BigInt(facts!.mediaTimescale)/duration:0n;})();
  const language=info.language;
  if(info.type==='video'){
   if(entry.length<86)invalid('Truncated MP4 visual sample entry');
   const children=entryChildren(entry,86),depth=view.getUint16(82),width=view.getUint16(32),height=view.getUint16(34);
   if(depth!==0x18)unsupported('MOV-family copy of a visual sample entry depth other than 24 is not implemented');
   if(view.getInt16(84)!==-1)unsupported('MOV-family copy of a visual sample entry color table is not implemented');
   if(width!==facts!.tkhdWidth||height!==facts!.tkhdHeight)unsupported('MOV-family copy with differing track and sample entry dimensions is not implemented');
   let sar:{num:number;den:number}|undefined,fieldOrder:number|undefined;
   for(const c of children){if(c.type==='pasp'){if(c.body.length<8)invalid('Truncated MP4 pasp');const num=new DataView(c.body.buffer,c.body.byteOffset,8).getInt32(0),den=new DataView(c.body.buffer,c.body.byteOffset,8).getInt32(4);if(den!==0&&num!==0){const q=reduceBoundedRational(BigInt(num),BigInt(den));sar={num:Number(q.num),den:Number(q.den)};}}else if(c.type==='fiel'){if(c.body.length<2)invalid('Truncated MP4 fiel');if(((c.body[0]!<<8)|c.body[1]!)!==0x0100)unsupported('MOV-family copy of interlaced field order is not implemented');fieldOrder=1;}}
   // mov_parse_stsd_video: a Pascal compressor name becomes "encoder" stream metadata.
   const nameLength=Math.min(entry[50]!,31),rawName=entry.subarray(51,51+nameLength),nul=rawName.indexOf(0),compressorName=rawName.slice(0,nul<0?rawName.length:nul);if(compressorName.some(byte=>byte>=0x80))unsupported('MOV-family copy of a non-ASCII compressor name is not implemented');
   // mov_read_packet marks sdtp sample_is_depended_on==2 AV_PKT_FLAG_DISPOSABLE by index entry; with an edit list the index no longer maps to stbl samples 1:1.
   const dependencies=facts!.sampleDependencies;if(dependencies&&info.packetCount!==undefined)unsupported('MOV-family copy of sdtp sample dependencies on an edited track is not implemented');
   const base={bitRate,compressorName,...(facts!.handlerName?{handlerName:facts!.handlerName}:{}),...(language?{language}:{}),...(dependencies?{sampleDependencies:dependencies}:{})};
   if(sar&&sar.num!==sar.den)unsupported('MOV-family copy of a non-square sample aspect ratio is not implemented');
   if(tag==='avc1'){
    for(const c of children)if(!['avcC','pasp','btrt'].includes(c.type)&&!(c.type==='uuid'&&c.body.length===20&&c.body[0]===0x6b&&c.body[1]===0x68))unsupported('MOV-family copy of AVC sample entry child '+c.type+' is not implemented');
    const avcc=children.filter(c=>c.type==='avcC');if(avcc.length!==1)unsupported('MOV-family copy requires exactly one avcC');const extradata=avcc[0]!.body.slice();if(extradata.length<=6||extradata[0]!==1)unsupported('MOV-family copy of a non-ISO avcC is not implemented');
    const spsCount=extradata[5]!&31;if(!spsCount||extradata.length<8)unsupported('MOV-family copy requires an avcC SPS');const spsLength=(extradata[6]!<<8)|extradata[7]!;if(8+spsLength>extradata.length)invalid('Truncated avcC SPS');
    const annexB=new Uint8Array(4+spsLength);annexB.set([0,0,0,1]);annexB.set(extradata.subarray(8,8+spsLength),4);let sps;try{sps=inspectH264AnnexB(annexB,0x7fffffff,4).parameterSets[0];}catch{sps=undefined;}if(!sps)unsupported('MOV-family copy requires a parsable avcC SPS');
    if(sps!.chroma===0)unsupported('MOV-family copy of monochrome H.264 is not implemented');
    if(sps!.matrix!==null)unsupported('MOV-family copy of H.264 colour description is not implemented');
    if(sps!.width!==width||sps!.height!==height)unsupported('MOV-family copy with differing SPS and sample entry dimensions is not implemented');
    // ffmpeg stream copy: container SAR, else the decoder (SPS VUI) SAR.
    if(!sar&&sps!.sarNum){const q=reduceBoundedRational(BigInt(sps!.sarNum),BigInt(sps!.sarDen));sar={num:Number(q.num),den:Number(q.den)};if(sar.num!==sar.den)unsupported('MOV-family copy of a non-square sample aspect ratio is not implemented');}
    described.push(Object.freeze({codec:'h264',tag:'avc1',extradata,width,height,...(sar?{sampleAspectRatio:sar}:{}),...base}));
   }else if(tag==='mp4v'){
    for(const c of children)if(!['esds','pasp','btrt'].includes(c.type))unsupported('MOV-family copy of MPEG-4 sample entry child '+c.type+' is not implemented');
    const esds=children.filter(c=>c.type==='esds');if(esds.length!==1)unsupported('MOV-family copy requires exactly one esds');const config=readEsds(esds[0]!.body);if(config.objectType!==0x20)unsupported('MOV-family copy of MPEG-4 object type '+config.objectType+' is not implemented');
    // ffmpeg stream copy: container SAR, else the MPEG-4 decoder's VOL aspect_ratio_info.
    // mpeg4_decode_visual_object: a VOS colour description reaches codecpar, and movenc.c writes 'colr' in MODE_MOV.
    if(mode==='mov'||mode==='mp4'){const frame=await firstPacket(index);if(mpeg4ColourDescription(config.extradata)||(frame&&mpeg4ColourDescription(frame)))unsupported('MOV-family copy of MPEG-4 colour description is not implemented');}
    if(!sar){const decoded=mpeg4VolAspect(config.extradata);if(decoded===undefined)unsupported('MOV-family copy of MPEG-4 without a parsable VOL header is not implemented');if(decoded!.num&&decoded!.den){const q=reduceBoundedRational(BigInt(decoded!.num),BigInt(decoded!.den));sar={num:Number(q.num),den:Number(q.den)};if(sar.num!==sar.den)unsupported('MOV-family copy of a non-square sample aspect ratio is not implemented');}}
    described.push(Object.freeze({codec:'mpeg4',tag:'mp4v',extradata:config.extradata,width,height,...(sar?{sampleAspectRatio:sar}:{}),...base}));
   }else if(tag==='jpeg'){
    for(const c of children)if(!['fiel','pasp'].includes(c.type))unsupported('MOV-family copy of MJPEG sample entry child '+c.type+' is not implemented');
    if(fieldOrder===undefined)unsupported('MOV-family copy of MJPEG without a progressive fiel box is not implemented');
    const frame=await firstPacket(index);if(!frame||jpegComponents(frame)!==3)unsupported('MOV-family copy of non-YCbCr MJPEG is not implemented');
    described.push(Object.freeze({codec:'mjpeg',tag:'jpeg',extradata:new Uint8Array(0),width,height,...(sar?{sampleAspectRatio:sar}:{}),fieldOrder:fieldOrder!,...base}));
   }else unsupported('MOV-family copy of video sample entry '+JSON.stringify(tag)+' is not implemented');
   // mov_read_header: avg_frame_rate = av_reduce(time_scale*nb_frames_for_fps, duration_for_fps); otherwise find_stream_info guesses one.
   if(mode==='psp'){if(!facts!.sttsDuration||!facts!.sttsSamples)unsupported('PSP copy of a video track without stts frame-rate totals is not implemented');const reduced=reduceBoundedRational(BigInt(facts!.mediaTimescale)*facts!.sttsSamples,facts!.sttsDuration);described[described.length-1]={...described[described.length-1]!,averageFrameRate:{num:reduced.num,den:reduced.den}};}
  }else if(info.type==='subtitle'){
   // mov.c: 'tx3g' and QuickTime 'text' are mov_text, the extradata everything after the entry header. Stream copy keeps a
   // codec tag the output tag table knows for mov_text (MOV and iPod: both, MP4: tx3g only); init_muxer sets tx3g otherwise.
   if(tag!=='tx3g'&&tag!=='text')unsupported('MOV-family copy of subtitle sample entry '+JSON.stringify(tag)+' is not implemented');
   if(mode!=='mp4'&&mode!=='mov'&&mode!=='ipod')unsupported('mov_text subtitles in the 3gp, 3g2 and psp muxers are not implemented');
   described.push(Object.freeze({codec:'mov_text',tag:mode==='mp4'?'tx3g':tag,extradata:entry.slice(16),bitRate,width:info.width,height:info.height,compressorName:new Uint8Array(0),...(facts!.handlerName?{handlerName:facts!.handlerName}:{}),...(language?{language}:{})}));
  }else{
   if(tag!=='mp4a')unsupported('MOV-family copy of audio sample entry '+JSON.stringify(tag)+' is not implemented');
   const children=entryChildren(entry,36);for(const c of children)if(!['esds','btrt'].includes(c.type))unsupported('MOV-family copy of AAC sample entry child '+c.type+' is not implemented');
   const esds=children.filter(c=>c.type==='esds');if(esds.length!==1)unsupported('MOV-family copy requires exactly one esds');const config=readEsds(esds[0]!.body),aac=aacConfiguration(entry);
   if(config.objectType!==0x40||!aac||aac.frameSamples!==1024)unsupported('MOV-family copy supports AAC-LC with 1024-sample frames only');
   if(aac!.channels<1||aac!.channels>2)unsupported('MOV-family copy of AAC with more than two channels is not implemented');
   if(facts!.mediaTimescale!==aac!.sampleRate)unsupported('MOV-family copy of AAC whose media timescale differs from its sample rate is not implemented');
   described.push(Object.freeze({codec:'aac',tag:'mp4a',extradata:config.extradata,bitRate,width:0,height:0,compressorName:new Uint8Array(0),...(facts!.handlerName?{handlerName:facts!.handlerName}:{}),...(language?{language}:{}),channels:aac!.channels,sampleRate:aac!.sampleRate,frameSize:1024}));
  }
 }
 return Object.freeze(described);
}
/** Component count of the first SOF marker (mjpeg decoder pixel format gray vs YCbCr). */
function jpegComponents(frame:Uint8Array):number|undefined{
 for(let at=2;at+4<frame.length;){if(frame[at]!==0xff){at++;continue;}const marker=frame[at+1]!;if(marker===0xff){at++;continue;}if(marker===0xd8||(marker>=0xd0&&marker<=0xd7)||marker===0x01){at+=2;continue;}const length=(frame[at+2]!<<8)|frame[at+3]!;if(marker>=0xc0&&marker<=0xcf&&marker!==0xc4&&marker!==0xc8&&marker!==0xcc)return at+9<frame.length?frame[at+9]:undefined;if(marker===0xda)return undefined;at+=2+length;}
 return undefined;
}
/** mpeg4videodec.c mpeg4_decode_visual_object: true when any visual object start code carries colour_description. */
function mpeg4ColourDescription(data:Uint8Array):boolean{
 for(let at=0;at+4<data.length;at++){
  if(data[at]!==0||data[at+1]!==0||data[at+2]!==1||data[at+3]!==0xb5)continue;
  let bit=(at+4)*8;const read=(count:number)=>{let value=0;for(let i=0;i<count;i++,bit++)value=value*2+(bit<data.length*8?(data[bit>>>3]!>>>(7-(bit&7)))&1:0);return value;};
  if(read(1))read(7);const type=read(4);if((type===1||type===2)&&read(1)){read(4);if(read(1))return true;}
 }
 return false;
}
/** mpeg4videodec.c decode_vol_header up to aspect_ratio_info (ff_h263_pixel_aspect). */
function mpeg4VolAspect(extradata:Uint8Array):{num:number;den:number}|undefined{
 const table=[[0,1],[1,1],[12,11],[10,11],[16,11],[40,33]];
 for(let at=0;at+4<extradata.length;at++){
  if(extradata[at]!==0||extradata[at+1]!==0||extradata[at+2]!==1||(extradata[at+3]!&0xf0)!==0x20)continue;
  let bit=(at+4)*8;const read=(count:number)=>{let value=0;for(let i=0;i<count;i++,bit++){if(bit>=extradata.length*8)throw new Mp4Error('invalid-data','Truncated MPEG-4 VOL header');value=value*2+((extradata[bit>>>3]!>>>(7-(bit&7)))&1);}return value;};
  read(1);const type=read(8);if(type===14||type===15)return undefined;if(read(1)){read(4);read(3);}const info=read(4);
  if(info===15)return {num:read(8),den:read(8)};const entry=table[info]??[0,1];return {num:entry[0]!,den:entry[1]!};
 }
 return undefined;
}
