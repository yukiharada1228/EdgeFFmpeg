// SPDX-License-Identifier: LGPL-2.1-or-later
// MPEG-4 Part 2 video input on the ffmpeg CLI, adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8:
// libavformat/m4vdec.c (mpeg4video_probe and the raw m4v demuxer of rawdec.c: AVSTREAM_PARSE_FULL_RAW with the
// mpeg4video parser's frame split, AVFMT_NOTIMESTAMPS), the MPEG-4 streams of the avi (FourCC tags, AVI_HANDLER XVID,
// AVSTREAM_PARSE_HEADERS), mov (mp4v sample entries with the esds DecoderSpecificInfo extradata) and matroska
// (V_MPEG4/ISO/SP|ASP|AP with CodecPrivate) demuxers, decoded by ../../avcodec/src/mpeg4/decoder.ts, and the CLI pieces the
// decoded frames go through: libavformat/demux.c compute_pkt_fields (AVI presentation delay), libavcodec/decode.c
// (ff_decode_frame_props on the allocating packet, pkt_dts of the outputting packet, guess_correct_pts),
// fftools/ffmpeg_demux.c (DECODER_FLAG_TS_UNRELIABLE for AVFMT_NOTIMESTAMPS demuxers, the ts_offset),
// fftools/ffmpeg_dec.c (video_frame_process and video_duration_estimate), av_guess_frame_rate, ffmpeg_filter.c
// video_sync_process (cfr for rawvideo, vfr for framecrc/framemd5) and the rawvideo/framecrc/framemd5 muxers. Anything
// whose output these do not reproduce is refused before the output is opened. See ../NOTICE-MPEG4-DECODER.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {AV_ROUND_NEAR_INF,reduceBoundedRational,rescaleQRounding} from '@edge-ffmpeg/avutil';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {H263VideoDecoder,Mpeg4DecodeError,Mpeg4UnsupportedError,Mpeg4VideoDecoder,splitMpeg4Frames} from '@edge-ffmpeg/avcodec';
import type {H263DecoderCodec,Mpeg4DecodedFrame,Mpeg4Idct,Mpeg4StreamInfo} from '@edge-ffmpeg/avcodec';
import {AviError,MatroskaDemuxError,Mp4Error,frameHashListing,isAviHead,openAviFile,openMatroskaFile,resolveHashAlgorithm} from '@edge-ffmpeg/containers';
import type {AviVideoInfo,Mp4Input,Mp4PacketHeader,Mp4TrackInfo} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openMp4Input} from './open-mp4-input.js';
import {probeMp4Ftyp} from './matroska-mp4.js';
import {probeMatroskaInput,readMatroskaFrame} from './matroska-input.js';
import {probeH264OutputClock} from './h264-framecrc.js';
import {wantsMp4H264Decode} from './mp4-h264.js';
import {createH264RateProbe} from './h264-rate-probe.js';
import {rawVideoOutputClock} from './video-output/output-clock.js';
import {createVideoEncoderSync} from './video-output/sync.js';
import {videoPacketDuration} from './video-output/packet-duration.js';
import {muxTimedRawVideo} from './multi-video-mux.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const declaredFormat=(options:readonly Option[])=>options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
const videoCodecOption=(name:string)=>name==='-vcodec'||/^-(c|codec)(?::v(?::0)?|:0)?$/.test(name);
const anyCodecOption=(name:string)=>name==='-vcodec'||name==='-acodec'||name==='-scodec'||/^-(c|codec)(?::[vas](?::\d+)?|:\d+)?$/.test(name);
const bitexactOption=(option:Option)=>option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'');
const threadOption=(name:string)=>/^-threads(?::[v0](?::0)?)?$/.test(name)||/^-thread_type(?::[v0](?::0)?)?$/.test(name);
const frameLimitOption=(name:string)=>['-frames','-frames:v','-frames:v:0','-frames:0','-vframes'].includes(name);
const decoderOverride=(name:string)=>/^-(flags|flags2|skip_frame|skip_idct|skip_loop_filter|lowres|gray|bug|err_detect|ec|strict|hwaccel|hwaccel_device|hwaccel_output_format|codec_tag|tag)(?::.*)?$/.test(name);
const DECODE_FORMATS=['rawvideo','framecrc','framemd5'];
const MOV_NAMES:readonly string[]=['mov','mp4','m4a','3gp','3g2','mj2','mov,mp4,m4a,3gp,3g2,mj2'];
const MATROSKA_NAMES:readonly string[]=['matroska','webm','matroska,webm'];
const MATROSKA_MPEG4=['V_MPEG4/ISO/ASP','V_MPEG4/ISO/SP','V_MPEG4/ISO/AP'];
/** The FourCCs ff_codec_bmp_tags maps to AV_CODEC_ID_MPEG4 (libavformat/riff.c), without WV1F (whose "WV0" prefix mpeg4videodec.c skips). */
const AVI_MPEG4_TAGS=['FMP4','DIVX','DX50','XVID','MP4S','M4S2','\x04\0\0\0','ZMP4','DIV1','BLZ0','mp4v','UMP4','SEDG','RMP4','3IV2','WAWV','FFDS','FVFW','DCOD','MVXM','PM4V','SMP4','DXGM','VIDM','M4T3','GEOX','G264','HDX4','DM4V','DMK2','DYM4','DIGI','EPHV','EM4A','M4CC','SN40','VSPX','ULDX','GEOV','SIPP','SM4V','XVIX','DreX','QMP4','PLV1','GLV4','GMP4','MNM4','GTM4'];
const US:Rational={num:1n,den:1000000n};
const NOPTS=null;
const fourcc=(tag:number)=>String.fromCharCode(tag&255,(tag>>8)&255,(tag>>16)&255,(tag>>>24)&255);
const rl32=(s:string)=>(s.charCodeAt(0)|s.charCodeAt(1)<<8|s.charCodeAt(2)<<16|s.charCodeAt(3)<<24)>>>0;

const VOP_STARTCODE=0x1b6,VISUAL_OBJ_STARTCODE=0x1b5,SLICE_STARTCODE=0x1b7,EXT_STARTCODE=0x1b8,VOS_STARTCODE=0x1b0,USER_DATA_STARTCODE=0x1b2,GOP_STARTCODE=0x1b3;
/** mpeg4video_probe (libavformat/m4vdec.c). */
export function m4vProbe(buf:Uint8Array):number{
 let temp=0xffffffff,vo=0,vol=0,vop=0,viso=0,res=0,resMain=0;
 for(let i=0;i<buf.length;i++){
  temp=((temp<<8)+buf[i]!)>>>0;
  if(temp&0xfffffe00)continue;
  if(temp<2)continue;
  if(temp===VOP_STARTCODE)vop++;
  else if(temp===VISUAL_OBJ_STARTCODE)viso++;
  else if(temp>=0x100&&temp<0x120)vo++;
  else if(temp>=0x120&&temp<0x130)vol++;
  else if(temp===SLICE_STARTCODE||temp===EXT_STARTCODE)resMain++;
  else if(!(0x1af<temp&&temp<0x1b7)&&!(0x1b9<temp&&temp<0x1c4))res++;
 }
 if(resMain&&2*resMain<vop)res+=resMain;
 if(vop>=viso&&vop>=vol&&vo>=vol&&vol>0&&res===0)return vop+vo>4?50:25;
 if(vop>=viso&&vop>=vol&&vo>=vol&&vol>0&&vop+vo>4)return 5;
 return 0;
}

/**
 * A head that starts like an MPEG-4 Part 2 elementary stream without VOL headers: a GOP, user data or VOP start code at
 * offset 0, at least one VOP, and no visual object sequence, visual object or VOL start code (mpeg4video_probe counting).
 */
function headerlessM4v(buf:Uint8Array):boolean{
 if(buf.length<4||buf[0]!==0||buf[1]!==0||buf[2]!==1||![GOP_STARTCODE&0xff,USER_DATA_STARTCODE&0xff,VOP_STARTCODE&0xff].includes(buf[3]!))return false;
 let temp=0xffffffff,vop=0;
 for(let i=0;i<buf.length;i++){
  temp=((temp<<8)+buf[i]!)>>>0;
  if(temp&0xfffffe00||temp<2)continue;
  if(temp===VOP_STARTCODE)vop++;
  else if(temp===VISUAL_OBJ_STARTCODE||temp===VOS_STARTCODE||temp>=0x100&&temp<0x130)return false;
 }
 return vop>0;
}

/** One demuxed packet: its payload reader and the timestamps compute_pkt_fields gives it (stream time base). */
export interface Mpeg4Packet {readonly read:()=>Promise<Uint8Array>;readonly pts:bigint|null;readonly dts:bigint|null;readonly duration:bigint}
export interface Mpeg4Stream {
 readonly label:string;
 /** The h263 or flv decoder (../../avcodec/src/h263/decoder.ts) instead of mpeg4 (ff_h263_decode_frame serves all three). */
 readonly decoder?:H263DecoderCodec;readonly packets:readonly Mpeg4Packet[];readonly timeBase:Rational;
 /** AVFMT_NOTIMESTAMPS (the raw m4v demuxer): ffmpeg_dec.c drops every packet timestamp. */
 readonly tsUnreliable:boolean;
 /** The format start time (AV_TIME_BASE units) the demuxer ts_offset subtracts, or null. */
 readonly startUs:bigint|null;
 /** st->avg_frame_rate (ffmpeg_dec.c framerate_in). */
 readonly avgFrameRate:Rational;
 /** av_guess_frame_rate for the stream, given the decoder's frame rate. */
 readonly frameRate:(info:Mpeg4StreamInfo)=>Rational;
 /** The container's stream sample aspect ratio (ffmpeg_dec.c sar_override when nonzero), else null. */
 readonly sarOverride:Rational|null;
 readonly codecTag:number;readonly extradata:Uint8Array|null;
 /** The stream kinds of the input's other streams. */
 readonly others:readonly string[];
 /** compute_pkt_fields' duration for a packet the demuxer left without one (compute_frame_duration), given the VOL. */
 readonly fillDuration?:(info:Mpeg4StreamInfo)=>bigint;
}

export interface Mpeg4VideoInputOptions {readonly pixelArithmetic:PixelArithmetic}

/** A decoded-video output (rawvideo/framecrc/framemd5, or an undeclared .yuv name, with the default or rawvideo encoder). */
export function decodeOutput(command:ParsedCommand):boolean{
 if(command.outputs.length!==1)return false;
 const output=command.outputs[0]!,format=declaredFormat(output.options)??(/\.yuv$/i.test(output.url)?'rawvideo':undefined);
 const codec=output.options.filter(option=>videoCodecOption(option.name)).at(-1)?.value??null;
 return format!==undefined&&DECODE_FORMATS.includes(format)&&(codec===null||codec==='rawvideo');
}

/**
 * MPEG-4 Part 2 input decoded to rawvideo/framecrc/framemd5: -f m4v (or an undeclared input whose head mpeg4video_probe
 * claims), and AVI, MOV/MP4 and Matroska inputs (declared or probed) whose video track is MPEG-4 Part 2. Returns null for
 * every other command and file, leaving them to the other routes.
 */
export async function routeMpeg4Video(command:ParsedCommand,context:BackendContext,options:Mpeg4VideoInputOptions):Promise<readonly string[]|null>{
 if(command.inputs.length!==1||command.outputs.length!==1)return null;
 const input=command.inputs[0]!,format=declaredFormat(input.options);
 if(format!==undefined&&format!=='m4v'&&format!=='avi'&&!MOV_NAMES.includes(format)&&!MATROSKA_NAMES.includes(format))return null;
 if(!input.url.startsWith('/')||input.url==='/')return null;
 const decoding=decodeOutput(command);
 // -f m4v is always this route's (it refuses other outputs); containers only when decoding.
 if(format!=='m4v'&&!decoding)return null;
 // Frame timing options on a command the MP4 H.264 route claims (a mov/mp4 input to rawvideo or framecrc) are that route's:
 // it checks its codec module and budget reservation before any I/O, so this route leaves them alone without opening the
 // input (it refuses -fps_mode and -vsync itself).
 if(format!=='m4v'&&wantsMp4H264Decode(command)&&(command.global.some(option=>option.name.split(':')[0]==='-vsync')||command.outputs[0]!.options.some(option=>['-fps_mode','-vsync'].includes(option.name.split(':')[0]!))))return null;
 context.signal.throwIfAborted();
 let opened:ReadHandle;
 try{opened=await context.filesystem.openRead(input.url);}catch(error){if(format==='m4v')throw error;return null;}
 const probeRead=opened.probeRead?.bind(opened),source:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
 const maxRead=Math.min(65536,context.budget.maxBufferBytes);
 const head=await readHead(source,Math.min(Number(source.size),2048),context);
 let stream:Mpeg4Stream|null=null;
 if(format==='m4v')stream=await rawStream(source,context);
 else if(format==='avi'||format===undefined&&isAviHead(head))stream=await aviStream(source,context);
 else if(format!==undefined&&MOV_NAMES.includes(format)||format===undefined&&await probeMp4Ftyp(source,context.signal))stream=await mp4Stream(source,context);
 else if(format!==undefined&&MATROSKA_NAMES.includes(format)||format===undefined&&await probeMatroskaInput(source,context.signal,maxRead)>0)stream=await matroskaStream(source,context);
 else if(format===undefined){
  // av_probe_input_buffer2 over the first 2048..1 MiB bytes: only the AVPROBE_SCORE_EXTENSION scores are taken here.
  let score=m4vProbe(head);
  if(score<50&&source.size>2048n)score=m4vProbe(await readHead(source,Math.min(Number(source.size),1048576),context));
  if(score>=25)stream=await rawStream(source,context);
  // An elementary stream written with -flags +global_header starts with a GOP or VOP and carries no VOL: mpeg4video_probe
  // gives it 0 and Native's result depends on which other probe claims the bytes (no demuxer: exit 183; h261_probe can
  // take some such streams and decode them as H.261). Those probes are not ported, so this is refused explicitly.
  else if(headerlessM4v(head))unsupported('Probing an MPEG-4 elementary stream without in-band VOL headers (written with -flags +global_header) is not implemented: mpeg4video_probe rejects it and the other Native probes are not ported (declare -f m4v)');
 }
 if(!stream)return null;
 return decodeStream(command,context,options,stream);
}

export async function readHead(source:ReadHandle,length:number,context:BackendContext):Promise<Uint8Array>{
 const out=new Uint8Array(length);let filled=0;
 while(filled<length){
  context.signal.throwIfAborted();
  const chunk=await source.readAt(BigInt(filled),Math.min(context.budget.maxBufferBytes,length-filled),context.signal);
  if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>length-filled)throw new ExecutionError('invalid-data','Unexpected MPEG-4 read length');
  out.set(chunk,filled);filled+=chunk.length;
 }
 return out;
}

/** The raw m4v demuxer: the elementary stream split into mpeg4video parser frames; no usable timestamps. */
async function rawStream(source:ReadHandle,context:BackendContext):Promise<Mpeg4Stream>{
 const limit=Math.floor(context.budget.maxResidentBytes/2);
 if(source.size>BigInt(limit))throw new ExecutionError('resource-budget','MPEG-4 elementary stream exceeds the configured resident budget');
 const data=await readHead(source,Number(source.size),context);
 const packets=splitMpeg4Frames(data).map(([start,end])=>({read:()=>Promise.resolve(data.subarray(start,end)),pts:NOPTS,dts:NOPTS,duration:0n}));
 return {label:'Raw MPEG-4 video',packets,timeBase:{num:1n,den:1200000n},tsUnreliable:true,startUs:null,avgFrameRate:{num:25n,den:1n},sarOverride:null,codecTag:0,extradata:null,others:[],frameRate:info=>{
  // The parser timestamps (the VOP time at the VOL's vop_time_increment_resolution) give avformat's r_frame_rate; the
  // decoder clock advances by one frame of its own rate. They agree for integer rates of consecutive VOP times, the
  // ones this route accepts (validated after the decoding pass), and av_guess_frame_rate keeps r_frame_rate up to 210.
  if(info.frameRate.den!==1||info.frameRate.num>210)unsupported(`Raw MPEG-4 video with a ${info.frameRate.num}/${info.frameRate.den} VOL time base is not implemented: Native's output clock then comes from avformat's frame rate guess, not the decoder's`);
  return {num:BigInt(info.frameRate.num),den:1n};
 }};
}

/** The first VOP's coding type in a packet, as the mpeg4video parser reports it (pict_type), or -1. */
function packetPictType(data:Uint8Array):number{
 let state=0xffffffff;
 for(let i=0;i<data.length;i++){state=((state<<8)|data[i]!)>>>0;if(state===VOP_STARTCODE)return i+1<data.length?(data[i+1]!>>6):-1;}
 return -1;
}

async function aviStream(source:ReadHandle,context:BackendContext):Promise<Mpeg4Stream|null>{
 let file;
 try{file=await openAviFile(source,{maxReadBytes:context.budget.maxBufferBytes,signal:context.signal,maxChunks:Math.max(1,Math.floor(context.budget.maxResidentBytes/64))});}
 catch(error){if(error instanceof AviError)return null;throw error;}
 const video=file.streams.filter((stream):stream is AviVideoInfo=>stream.type==='video');
 const mpeg4=video.filter(stream=>AVI_MPEG4_TAGS.includes(fourcc(stream.codecTag)));
 if(!mpeg4.length)return null;
 if(video.length>1)unsupported('Decoding AVI input with several video streams is not implemented');
 const track=mpeg4[0]!;
 if(file.odml)unsupported('OpenDML AVI input (AVIF_MUSTUSEINDEX, dmlh, indx) is not implemented for MPEG-4 decoding');
 if(file.metadata)unsupported('AVI input metadata (INFO tags, strn, IDIT) is not implemented for MPEG-4 decoding');
 if(track.extradata)unsupported('AVI MPEG-4 streams with BITMAPINFOHEADER extradata are not implemented');
 if(track.start)unsupported('AVI MPEG-4 streams with a nonzero dwStart are not implemented');
 if(track.storedHeight<0)unsupported('AVI MPEG-4 streams with a negative BITMAPINFOHEADER height are not implemented');
 // avidec.c: the XVID handler overrides the codec tag of MPEG-4 streams.
 const codecTag=track.handler===rl32('XVID')?rl32('XVID'):track.codecTag;
 if(track.chunks.some(chunk=>chunk.size===0))unsupported('AVI MPEG-4 streams with empty chunks (dropped frames) are not implemented');
 const tb=track.timeBase,sar=track.sampleAspectRatio;
 const chunks=track.chunks;
 const packets:Mpeg4Packet[]=chunks.map((chunk,index)=>({read:()=>readHead({size:source.size,readAt:(offset,length,signal)=>source.readAt(offset+BigInt(chunk.offset),length,signal)},chunk.size,context),pts:NOPTS,dts:BigInt(index),duration:1n}));
 const rate=reduceBoundedRational(tb.den,tb.num);
 return {label:'AVI MPEG-4 video',packets,timeBase:tb,tsUnreliable:false,startUs:0n,avgFrameRate:rate,sarOverride:sar.num>0n?sar:null,codecTag,extradata:null,others:file.streams.filter(stream=>stream!==track).map(stream=>stream.type),frameRate:()=>{
  if(!(tb.den<101n*tb.num&&tb.den>=5n*tb.num))unsupported('AVI MPEG-4 streams with a time base outside 1/100..1/5 s are not implemented (find_stream_info estimates the frame rate)');
  return rate;
 }};
}

/**
 * The children of an mp4v sample entry: the DecoderSpecificInfo of the esds box (ff_mov_read_esds /
 * ff_mp4_read_dec_config_descr) and the mov_read_pasp spacing.
 */
function mp4vEntry(track:Mp4TrackInfo):{readonly extradata:Uint8Array|null;readonly spacing:readonly [number,number]|null}{
 const entry=track.sampleEntry,view=new DataView(entry.buffer,entry.byteOffset,entry.byteLength);
 let at=86,extradata:Uint8Array|null=null,spacing:[number,number]|null=null;
 while(at+8<=entry.length){
  let size=view.getUint32(at);const type=String.fromCharCode(entry[at+4]!,entry[at+5]!,entry[at+6]!,entry[at+7]!);
  if(size===0)size=entry.length-at;
  if(size<8||size>entry.length-at)unsupported('MOV MPEG-4 sample entry with an invalid child box size is not implemented');
  if(type==='esds'){
   const body=entry.subarray(at+12,at+size);let p=0;
   const descriptor=()=>{const tag=body[p++]??-1;let length=0;for(let i=0;i<4;i++){const c=body[p++]??0;length=(length<<7)|(c&0x7f);if(!(c&0x80))break;}return {tag,length};};
   let d=descriptor();
   if(d.tag===3){p+=2;const flags=body[p++]??0;if(flags&0x80)p+=2;if(flags&0x40)p+=1+(body[p]??0);if(flags&0x20)p+=2;d=descriptor();}
   if(d.tag!==4)unsupported('MOV MPEG-4 esds without a decoder configuration is not implemented');
   const objectType=body[p]??0;p+=13;
   if(objectType!==0x20)unsupported(`MOV mp4v esds object type 0x${objectType.toString(16)} is not implemented (MPEG-4 Part 2 is 0x20)`);
   const s=descriptor();
   if(s.tag===5){if(p+s.length>body.length)unsupported('Truncated MOV MPEG-4 DecoderSpecificInfo is not implemented');extradata=body.slice(p,p+s.length);}
  }else if(type==='pasp'){
   if(size<16)unsupported('Truncated MOV pasp box is not implemented');
   // mov_read_pasp: signed 32-bit spacings, kept when the vertical one is nonzero.
   const num=view.getInt32(at+8),den=view.getInt32(at+12);
   if(den!==0){if(num<0||den<0)unsupported('Negative MOV pasp spacings are not implemented');spacing=[num,den];}
  }else if(type!=='btrt')unsupported(`MOV MPEG-4 sample entries with a ${JSON.stringify(type)} box are not implemented`);
  at+=size;
 }
 return {extradata,spacing};
}

async function mp4Stream(source:ReadHandle,context:BackendContext):Promise<Mpeg4Stream|null>{
 const maxIndexBytes=Math.floor(context.budget.maxResidentBytes/8),maxSamples=Math.min(1048576,Math.floor(maxIndexBytes/128));
 if(maxSamples<1||maxIndexBytes<1024)return null;
 let mp4:Mp4Input;
 try{mp4=await openMp4Input(source,{maxReadBytes:context.budget.maxBufferBytes,maxMoovBytes:maxIndexBytes,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxSamples,maxTracks:64,maxBoxes:Math.max(64,maxSamples*8),maxDepth:32,signal:context.signal});}
 catch(error){if(error instanceof Mp4Error||error instanceof ExecutionError){context.signal.throwIfAborted();return null;}throw error;}
 const video=mp4.info.tracks.filter(track=>track.type==='video');
 const mpeg4=video.filter(track=>track.codecTag==='mp4v');
 if(!mpeg4.length)return null;
 if(video.length>1)unsupported('Decoding MOV input with several video tracks is not implemented (the MPEG-4 decoder takes one MPEG-4 track)');
 const track=mpeg4[0]!;
 const probe=track.probe;
 if(!probe)unsupported('MOV MPEG-4 track without track header facts is not implemented');
 if(probe!.matrix.some((value,i)=>value!==[65536,0,0,0,65536,0,0,0,1073741824][i]))unsupported('MOV MPEG-4 tracks with a non-identity display matrix are not implemented (Native rotates or flips the decoded frames)');
 const {extradata,spacing}=mp4vEntry(track);
 // mov_read_trak's stream sample aspect ratio: pasp, else the tkhd display size against the sample entry size.
 let sar:Rational={num:0n,den:1n};
 if(spacing&&spacing[0]&&spacing[1])sar=reduceBoundedRational(BigInt(spacing[0]),BigInt(spacing[1]));
 if(!sar.num&&probe!.displayWidth&&probe!.displayHeight&&(track.width!==probe!.displayWidth||track.height!==probe!.displayHeight))
  sar=reduceBoundedRational(BigInt(track.height)*BigInt(probe!.displayWidth),BigInt(track.width)*BigInt(probe!.displayHeight));
 const headers:Mp4PacketHeader[]=[];
 for(const header of mp4.interleavedPacketHeaders())if(header.streamIndex===track.index)headers.push(header);
 for(const header of headers){
  if(header.flags&4)unsupported('MOV MPEG-4 samples an edit list discards are not implemented');
  if(!header.size)unsupported('Empty MOV MPEG-4 samples are not implemented');
  if(header.pts===null)unsupported('MOV MPEG-4 samples without timestamps are not implemented');
 }
 const read=async(header:Mp4PacketHeader):Promise<Uint8Array>=>{
  for await(const packet of mp4.packets(track.index,header.sampleIndex,1n))return packet.data;
  throw new ExecutionError('invalid-data','MOV MPEG-4 sample read failed');
 };
 const packets=headers.map(header=>({read:()=>read(header),pts:header.pts,dts:header.dts,duration:header.duration??0n}));
 const count=BigInt(headers.length),total=headers.reduce((sum,header)=>sum+(header.duration??0n),0n);
 const avg=count&&total>0n?reduceBoundedRational(count*track.timeBase.den,total*track.timeBase.num):{num:0n,den:1n};
 return {label:'MOV MPEG-4 video',packets,timeBase:track.timeBase,tsUnreliable:false,startUs:mp4.info.startTimeUs??null,avgFrameRate:avg,sarOverride:sar.num>0n&&sar.den>0n?sar:null,codecTag:0,extradata,others:mp4.info.tracks.filter(entry=>entry!==track).map(entry=>entry.type),frameRate:()=>{
  const rate=probeH264OutputClock(mp4.interleavedPacketHeaders(),track.index,maxSamples*64,context.signal,{num:0n,den:1n}).frameRate;
  if(rate.num<=0n||rate.den<=0n)unsupported('MOV MPEG-4 track without a usable frame rate is not implemented');
  return rate;
 }};
}

/** av_rescale_rnd(1, num * tb.den, den * tb.num, AV_ROUND_DOWN): a num/den second duration in the stream time base. */
function rescaleRoundDown(num:bigint,den:bigint,tb:Rational):bigint{return num*tb.den/(den*tb.num);}

/** av_mul_q(avctx->framerate, 1/1): the VOL rate reduced (av_reduce turns n/0 into 1/0). */
function volFrameRate(info:Mpeg4StreamInfo):Rational{
 const a=BigInt(info.frameRate.num),b=BigInt(info.frameRate.den);
 if(!a)return {num:0n,den:1n};
 if(!b)return {num:1n,den:0n};
 let x=a,y=b;while(y){const t=x%y;x=y;y=t;}
 return {num:a/x,den:b/x};
}

async function matroskaStream(source:ReadHandle,context:BackendContext):Promise<Mpeg4Stream|null>{
 const maxRead=Math.min(65536,context.budget.maxBufferBytes);
 let file;
 try{file=await openMatroskaFile(source,{maxReadBytes:maxRead,signal:context.signal});}
 catch(error){if(error instanceof MatroskaDemuxError)return null;throw error;}
 const video=file.tracks.filter(track=>track.type==='video');
 const mpeg4=video.filter(track=>MATROSKA_MPEG4.includes(track.codecId));
 if(!mpeg4.length)return null;
 if(video.length>1)unsupported('Decoding Matroska input with several video tracks is not implemented');
 const track=mpeg4[0]!;
 if(file.webm)unsupported('WebM input with an MPEG-4 track is not implemented');
 if(file.attachments)unsupported('Matroska attachments (attachment streams) are not implemented');
 if(file.blockAdditions)unsupported('Matroska BlockAdditions are not implemented');
 if(track.unsupportedEncoding)unsupported(`Matroska ContentEncoding ${track.unsupportedEncoding} is not supported`);
 const v=track.video;
 if(!v||v.pixelWidth<1||v.pixelHeight<1)unsupported('Matroska MPEG-4 video without PixelWidth/PixelHeight is not implemented');
 if(v!.crop)unsupported('Matroska video pixel cropping (frame cropping side data) is not implemented');
 if(v!.stereoMode!==15n)unsupported('Matroska StereoMode (stereo3d side data) is not implemented');
 if(v!.projection)unsupported('Matroska video Projection (spherical side data) is not implemented');
 let sarOverride:Rational|null=null;
 if(v!.displayUnit<4n&&v!.displayWidth&&v!.displayHeight&&v!.displayWidth!==-1n&&v!.displayHeight!==-1n){
  const reduced=reduceBoundedRational(BigInt(v!.pixelHeight)*v!.displayWidth,BigInt(v!.pixelWidth)*v!.displayHeight);
  if(reduced.num>0n)sarOverride={num:reduced.num,den:reduced.den};
 }
 const frames=file.frames.filter(frame=>frame.stream===track.index);
 if(!frames.length)unsupported('The Matroska MPEG-4 track has no frames');
 if(frames.some(frame=>frame.pts===null))unsupported('Matroska MPEG-4 blocks without timestamps are not implemented');
 const tb:Rational={num:file.timecodeScale,den:1000000000n};
 const packets=frames.map(frame=>({read:()=>readMatroskaFrame(source,frame,track.stripPrefix,maxRead,context.signal),pts:frame.pts,dts:NOPTS,duration:frame.duration}));
 // matroskadec.c: av_reduce(1000000000 / div, default_duration / div, 30000), div = 2 above INT64_MAX.
 const avg=track.defaultDuration>0n?track.defaultDuration<=0x7fffffffffffffffn?reduceBoundedRational(1000000000n,track.defaultDuration,30000n):reduceBoundedRational(500000000n,track.defaultDuration/2n,30000n):{num:0n,den:1n};
 const sorted=frames.map(frame=>frame.pts!).sort((a,b)=>a<b?-1:a>b?1:0);
 // compute_frame_duration for blocks without BlockDuration or DefaultDuration: the mpeg4video parser is set
 // (AVSTREAM_PARSE_HEADERS) and the VOL gives avctx->framerate, so r_frame_rate is not used; a time base coarser than
 // 1/1000 is one tick, else one frame of the VOL rate (ticks_per_frame 1), rounded down.
 const fillDuration=(info:Mpeg4StreamInfo):bigint=>{
  if(tb.num*1000n>tb.den)return rescaleRoundDown(tb.num,tb.den,tb);
  const num=BigInt(info.frameRate.num),den=BigInt(info.frameRate.den);
  return den*1000n>num&&num>0n?rescaleRoundDown(den,num,tb):0n;
 };
 const startUs=rescaleQRounding(sorted[0]!,tb,US,AV_ROUND_NEAR_INF);
 return {label:'Matroska MPEG-4 video',packets,timeBase:tb,tsUnreliable:false,startUs,avgFrameRate:avg,sarOverride,codecTag:0,extradata:track.codecPrivate.length?track.codecPrivate:null,others:file.tracks.filter(entry=>entry!==track).map(entry=>entry.type),frameRate:info=>{
  // matroska_parse_tracks (FF_API_R_FRAME_RATE): a DefaultDuration rate strictly between 5 and 1000 per second is already
  // r_frame_rate, so avformat_find_stream_info neither analyses more frames for it nor lets ff_rfps_calculate replace it,
  // whatever the block timestamps (wider gaps, uneven spacing) say.
  if(avg.num<avg.den*1000n&&avg.num>avg.den*5n)return avg;
  // Without it, avformat_find_stream_info: tb_unreliable judges the decoder's VOL rate (avctx->framerate = vop_time_increment_resolution
  // / fixed_vop_time_increment, reduced by av_mul_q) when it is set, not the Matroska time base; ff_rfps_calculate only
  // guesses from the block timestamps when that rate is unreliable. Otherwise r_frame_rate is the VOL rate when the stream
  // time base is at least as fine, else 1/time_base. The mpeg4 descriptor has no AV_CODEC_PROP_FIELDS (mul = 1).
  const fr=volFrameRate(info);
  const codecTb:Rational=fr.num?{num:fr.den,den:fr.num}:tb;
  let rate:Rational={num:0n,den:1n};
  if(codecTb.den>=101n*codecTb.num||codecTb.den<5n*codecTb.num){
   // ff_rfps_calculate over the demuxed (in-order) timestamps of the analysed packets; codec_info_duration sums their
   // pkt->duration (BlockDuration, else DefaultDuration * laces / TimestampScale as matroska_parse_frame sets it).
   const probe=createH264RateProbe(tb);
   for(let i=0;i<sorted.length;i++)probe.feed(sorted[i]!,frames[i]!.duration>0n?frames[i]!.duration:fillDuration(info));
   rate=probe.rfps(null);
  }
  if(!rate.num)rate=fr.num&&fr.den&&tb.num*fr.num<=fr.den*tb.den?fr:{num:tb.den,den:tb.num};
  // av_guess_frame_rate.
  if(avg.num>0n&&avg.den>0n&&rate.num>0n&&rate.den>0n&&Number(avg.num)/Number(avg.den)<70&&Number(rate.num)/Number(rate.den)>210)rate=avg;
  if(rate.num<=0n||rate.den<=0n)unsupported('Matroska MPEG-4 track without a usable frame rate is not implemented');
  // av_guess_frame_rate falls back to avg_frame_rate above 210, and without DefaultDuration that is find_stream_info's
  // estimate over the analysed packets, which is not modelled.
  if(Number(rate.num)/Number(rate.den)>210)unsupported(`Matroska MPEG-4 track without DefaultDuration whose frame rate guess is ${rate.num}/${rate.den} is not implemented (av_guess_frame_rate then depends on find_stream_info's average frame rate estimate)`);
  return rate;
 },fillDuration};
}

/** The ffmpeg_dec.c / idctdsp choice of -idct and -cpuflags for the profile: [idct, idct_algo is auto]. */
function chooseIdct(command:ParsedCommand,arithmetic:PixelArithmetic):[Mpeg4Idct,boolean]{
 let name='auto';
 for(const option of command.inputs[0]!.options)if(option.name==='-idct')name=option.value??'';
 const cpuflagsOff=command.global.some(option=>option.name==='-cpuflags'&&option.value==='0');
 if(['int','faani','xvid','xvidmmx'].includes(name))unsupported(`The ${name} IDCT is not implemented for MPEG-4 decoding (auto and the simple IDCTs are)`);
 if(!['auto','simple','simplemmx','simpleauto','simplearm','simplearmv5te','simplearmv6','simpleneon','arm','altivec'].includes(name)){
  if(/^[A-Za-z_]+$/.test(name))throw new ExecutionError('invalid-arguments',`Unable to parse "idct" option value "${name}"`,{exitCode:234});
  unsupported(`-idct value ${name} is not implemented (use a named IDCT)`);
 }
 const auto=name==='auto';
 if(arithmetic==='x86_64'&&!cpuflagsOff&&(auto||name==='simpleauto'||name==='simplemmx'))unsupported('MPEG-4 decoding on the linux-x64 profile is not implemented: its SSE2 IDCTs and dequantizers are not ported (use -cpuflags 0 for the C path)');
 return [arithmetic==='aarch64'&&!cpuflagsOff&&(auto||name==='simpleauto'||name==='simpleneon')?'neon':'c',auto];
}

interface Plan {readonly overwrite:boolean;readonly noOverwrite:boolean;readonly format:'rawvideo'|'framecrc'|'framemd5';readonly bitexact:boolean;readonly limit:bigint|null}
function planDecode(command:ParsedCommand,stream:Mpeg4Stream):Plan{
 let overwrite=false,noOverwrite=false;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;
  else if(option.name==='-n')noOverwrite=true;
  else if(option.name==='-hide_banner'||option.name==='-filter_threads'||option.name==='-cpuflags'&&option.value==='0')continue;
  else if(option.name==='-filter_complex'||option.name==='-lavfi'||option.name==='-filter_complex_script')unsupported(`${stream.label} input with -filter_complex graphs is not implemented`);
  else unsupported(`Unsupported global option for ${stream.label} input: ${option.name}`);
 }
 for(const option of command.inputs[0]!.options){
  if(option.name==='-f'||option.name==='-idct'||threadOption(option.name))continue;
  const decoderName=stream.decoder??'mpeg4';
  if(videoCodecOption(option.name)){if(option.value===decoderName)continue;unsupported(`The ${option.value} decoder is not implemented for ${stream.label} input (the native ${decoderName} decoder is)`);}
  if(decoderOverride(option.name))unsupported(`${option.name} on ${stream.label} input is not implemented (the default ${decoderName} decoder settings are)`);
  if(['-ss','-t','-to','-sseof','-itsoffset'].includes(option.name))unsupported(`${option.name} on ${stream.label} input is not implemented`);
  if(option.name==='-r'||option.name==='-framerate')unsupported(`${option.name} on ${stream.label} input is not implemented (the stream's own clock is)`);
  unsupported(`Unsupported ${stream.label} input option: ${option.name}`);
 }
 const output=command.outputs[0]!;
 const format=declaredFormat(output.options)??(/\.yuv$/i.test(output.url)?'rawvideo':undefined);
 const codec=output.options.filter(option=>videoCodecOption(option.name)).at(-1)?.value??null;
 if(codec==='copy')unsupported(`Stream copy of ${stream.label} input is not implemented (decoding to rawvideo, framecrc and framemd5 is)`);
 if(format===undefined||!DECODE_FORMATS.includes(format))unsupported(`${stream.label} input is implemented for ${DECODE_FORMATS.join(', ')} outputs only`);
 if(codec!==null&&codec!=='rawvideo')unsupported(`Decoded ${stream.label} input is implemented for the rawvideo encoder only, not ${codec}`);
 let bitexact=false,limit:bigint|null=null;
 const maps:string[]=[];
 for(const option of output.options){
  const base=option.name.split(':')[0]!;
  if(option.name==='-f'||threadOption(option.name)||videoCodecOption(option.name))continue;
  if(anyCodecOption(option.name))unsupported(`${option.name} ${option.value} on decoded ${stream.label} input is not implemented`);
  if(bitexactOption(option)){bitexact=true;continue;}
  if(option.name==='-map'){maps.push(option.value??'');continue;}
  if(['-an','-sn','-dn'].includes(option.name))continue;
  if(frameLimitOption(option.name)){try{limit=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}continue;}
  if(base==='-pix_fmt'){if(option.value?.replace(/^\+/,'')!=='yuv420p')unsupported(`Converting decoded ${stream.decoder?stream.label:'MPEG-4 video'} to ${option.value} is not implemented (the decoder's yuv420p is)`);continue;}
  if(['-vf','-filter','-s','-r','-aspect','-enc_time_base'].includes(base))unsupported(`${option.name} on decoded ${stream.label} input is not implemented (the decoder's chroma location and colour description are not carried)`);
  if(['-ss','-t','-to'].includes(base))unsupported(`${option.name} on decoded ${stream.label} input is not implemented`);
  if(option.name==='-vn')unsupported(`-vn on ${stream.label} input is not implemented`);
  if(base==='-fps_mode'||base==='-vsync')unsupported(`${option.name} on decoded ${stream.label} input is not implemented (the default video sync method is)`);
  unsupported(`Unsupported output option for decoded ${stream.label} input: ${option.name}`);
 }
 if(maps.length>1)unsupported(`Several -map options for decoded ${stream.label} input are not implemented`);
 if(maps.length&&!['0:v','0:v:0','0:v?','0:v:0?','0','0:0'].includes(maps[0]!))unsupported(`Unsupported stream mapping for decoded ${stream.label} input: ${maps[0]}`);
 const audioDisabled=output.options.some(option=>option.name==='-an');
 const others=stream.others.filter(kind=>!(kind==='audio'&&(audioDisabled||format==='rawvideo'||maps.length&&maps[0]!.startsWith('0:v'))));
 if(others.length)unsupported(`Decoding ${stream.label} whose track is accompanied by other streams is not implemented for this output (use -an for audio)`);
 return {overwrite,noOverwrite,format:format as Plan['format'],bitexact,limit};
}

/** A failure after Native has already opened (and published) its output. */
class Mpeg4Failure extends ExecutionError {constructor(code:string,message:string,exitCode:number,readonly publishedOutputs:readonly string[]){super(code,message,{exitCode});}}
function translate(error:unknown):unknown{
 if(error instanceof Mpeg4UnsupportedError)return new ExecutionError('unsupported-command',error.message);
 if(error instanceof Mpeg4DecodeError)return new ExecutionError('unsupported-command',`Damaged MPEG-4 Part 2 or H.263 video data (${error.message}): error concealment is not implemented`);
 if(error instanceof RangeError)return new ExecutionError('resource-budget',error.message);
 return error;
}
const pack=(frame:Mpeg4DecodedFrame)=>{let total=0;for(const plane of frame.planes)total+=plane.length;const out=new Uint8Array(total);let at=0;for(const plane of frame.planes){out.set(plane,at);at+=plane.length;}return out;};

/** libavcodec/decode.c guess_correct_pts. */
function createPtsCorrection(){
 let faultyPts=0,faultyDts=0,lastPts:bigint|null=null,lastDts:bigint|null=null;
 return (reordered:bigint|null,dts:bigint|null):bigint|null=>{
  if(dts!==null){if(lastDts!==null&&dts<=lastDts)faultyDts++;lastDts=dts;}
  else if(reordered!==null)lastDts=reordered;
  if(reordered!==null){if(lastPts!==null&&reordered<=lastPts)faultyPts++;lastPts=reordered;}
  else if(dts!==null)lastPts=dts;
  return (faultyPts<=faultyDts||dts===null)&&reordered!==null?reordered:dts;
 };
}

/** Decodes one MPEG-4 Part 2, H.263 or FLV1 stream to the rawvideo/framecrc/framemd5 output (two passes). */
export async function decodeStream(command:ParsedCommand,context:BackendContext,options:Mpeg4VideoInputOptions,stream:Mpeg4Stream):Promise<readonly string[]>{
 const input=command.inputs[0]!,output=command.outputs[0]!;
 if(!output.url.startsWith('/')||output.url==='/'||output.url.replace(/\/{2,}/g,'/')===input.url.replace(/\/{2,}/g,'/'))unsupported(`${stream.label} input requires distinct absolute virtual input and output paths`);
 const plan=planDecode(command,stream);
 const [idct,autoIdct]=chooseIdct(command,options.pixelArithmetic);
 if(!stream.packets.length)unsupported(`${stream.label} input contains no packet`);
 const maxPixels=Math.max(1,Math.floor(context.budget.maxBufferBytes*2/3));
 const h263=stream.decoder;
 const make=():Mpeg4VideoDecoder=>h263?new H263VideoDecoder({codec:h263,idct,maxPixels}):new Mpeg4VideoDecoder({idct,autoIdct,codecTag:stream.codecTag,maxPixels,...(stream.extradata?{extradata:stream.extradata}:{})});
 const tb=stream.timeBase,offset=stream.startUs===null?0n:rescaleQRounding(-stream.startUs,US,tb,AV_ROUND_NEAR_INF);
 // compute_pkt_fields for AVI (no container pts): with the VOL's presentation delay, only B-VOP packets get pts = dts.
 // Pass 1: every packet is decoded once before any output exists, fixing the size, the refusals and the frame clock.
 let decoder:Mpeg4VideoDecoder;
 try{decoder=make();}catch(error){throw translate(error);}
 const decoded:{tag:number;out:number;repeated:boolean}[]=[];
 let info:Mpeg4StreamInfo|null=null;
 const pictTypes:number[]=[];
 const check=(frames:readonly Mpeg4DecodedFrame[],out:number)=>{
  for(const frame of frames){
   if(info&&(frame.info.width!==info.width||frame.info.height!==info.height))unsupported('MPEG-4 streams that change size are not implemented');
   info??=frame.info;
   decoded.push({tag:frame.tag,out,repeated:frame.repeated});
  }
 };
 // VOPs met before any VOL header (a stream written with -flags +global_header, its VOL out of band): Native's decoder
 // rejects each such packet and decoding goes on.
 let noVol:Mpeg4DecodeError|null=null;
 try{
  for(let i=0;i<stream.packets.length;i++){
   context.signal.throwIfAborted();
   const data=await stream.packets[i]!.read();
   pictTypes.push(packetPictType(data));
   try{check(decoder.decode(data,i),i);}
   catch(error){if(!(error instanceof Mpeg4DecodeError&&error.reason==='no-vol'&&!decoder.streamInfo))throw error;noVol??=error;}
  }
  check(decoder.flush(),-1);
 }catch(error){throw translate(error);}
 if(noVol){
  // Pictures after a late VOL would follow rejected packets (the error rate then decides the status): not implemented.
  if(decoded.length||decoder.streamInfo)throw translate(noVol);
  // No packet decoded: the filter graph and encoder never open, the muxer leaves its already opened output empty
  // ("Nothing was written into output file") and the decode error rate (1 > -max_error_rate 2/3) ends the run with 69.
  await assertOutputPolicy(context,output.url,plan.overwrite,plan.noOverwrite);
  context.signal.throwIfAborted();
  const empty=await context.filesystem.openWrite(output.url,{overwrite:plan.overwrite});
  await empty.commit();
  throw new Mpeg4Failure('decode-error-rate','Decode error rate exceeds maximum (every MPEG-4 packet lacks a preceding VOL header)',69,[output.url]);
 }
 if(decoder.skippedBFrames)unsupported(`${stream.label} with B-VOPs Native skips (no forward reference, or VOP times out of order) is not implemented`);
 if(!info||!decoded.length)unsupported(`${stream.label} input contains no decodable VOP`);
 const lowDelay=decoder.streamInfo!.lowDelay;
  if(stream.tsUnreliable&&!h263){
  // The raw m4v clock: consecutive VOP times, one tick of the VOL resolution each.
  const times=[...decoder.vopTimes].sort((a,b)=>a-b);
  for(let k=1;k<times.length;k++)if(times[k]!-times[k-1]!!==1)unsupported(`Raw MPEG-4 video whose VOP times are not consecutive ticks of the VOL time base is not implemented: Native's output clock then comes from avformat's frame rate guess`);
 }
 const rate=stream.frameRate(info!);
 // The packet timestamps the decoder sees (after the ts_offset), the AVI presentation delay applied.
 const packetPts=stream.packets.map((packet,i)=>{
  if(stream.tsUnreliable)return null;
  if(packet.pts!==null)return packet.pts+offset;
  if(packet.dts===null)return null;
  // AVI: presentation is delayed for non-B packets when the parser reports has_b_frames (!low_delay).
  return lowDelay||pictTypes[i]===2?packet.dts+offset:null;
 });
 const packetDts=stream.packets.map(packet=>stream.tsUnreliable||packet.dts===null?null:packet.dts+offset);
 const correct=createPtsCorrection();
 const fr=info!.frameRate;
 const codecDuration=fr.num>0&&fr.den>0?rescaleQRounding(2n,{num:BigInt(fr.den),den:2n*BigInt(fr.num)},tb,AV_ROUND_NEAR_INF):0n;
 const avgDuration=stream.avgFrameRate.num>0n&&stream.avgFrameRate.den>0n?rescaleQRounding(1n,{num:stream.avgFrameRate.den,den:stream.avgFrameRate.num},tb,AV_ROUND_NEAR_INF):0n;
 let lastPts:bigint|null=null,lastEstimate=0n;
 const timed:{pts:bigint;duration:bigint}[]=[];
 for(const frame of decoded){
  const own=stream.packets[frame.tag]!;
  const reordered=packetPts[frame.tag]!;
  const dts=frame.out>=0?packetDts[frame.out]!:null;
  let pts=correct(reordered??null,dts??null);
  const duration=own.duration>0n?own.duration:stream.fillDuration?.(info!)??own.duration;
  if(pts===null)pts=lastPts===null?0n:lastPts+lastEstimate;
  // video_duration_estimate.
  const tsDiff=lastPts!==null?pts-lastPts:-1n;
  const durationUnreliable=duration===1n&&tsDiff>2n*duration;
  let estimate:bigint;
  if(duration>0n&&!stream.tsUnreliable&&!durationUnreliable)estimate=duration;
  else if(codecDuration>0n&&stream.tsUnreliable)estimate=codecDuration;
  else if(tsDiff>0n)estimate=tsDiff;
  else if(duration>0n)estimate=duration;
  else if(codecDuration>0n)estimate=codecDuration;
  else if(avgDuration>0n)estimate=avgDuration;
  else estimate=lastEstimate>1n?lastEstimate:1n;
  lastEstimate=estimate;lastPts=pts;
  timed.push({pts,duration});
 }
 const width=info!.width,height=info!.height,frameBytes=width*height+2*((width+1)>>1)*((height+1)>>1);
 if(frameBytes>context.budget.maxBufferBytes)throw new ExecutionError('resource-budget','MPEG-4 picture exceeds the configured buffer budget');
 // ffmpeg_mux_init.c: rawvideo syncs CFR, VSCFR (no initial duplicates) when the input has this one stream; the hash
 // muxers are AVFMT_VARIABLE_FPS (VFR).
 const mode=plan.format==='rawvideo'?stream.others.length?'cfr':'vscfr':'vfr';
 const clock=rawVideoOutputClock({mode,sinkFrameRate:rate,filterTimeBase:tb});
 const sync=createVideoEncoderSync<number>({mode,timeBase:clock.timeBase});
 const runs=[];
 // ffmpeg_filter.c: a frame leaving the graph without a duration gets one frame of the buffersink rate (the buffersrc
 // frame_rate, av_guess_frame_rate here) in the filter time base.
 const sinkDuration=rescaleQRounding(1n,{num:rate.den,den:rate.num},tb,AV_ROUND_NEAR_INF);
 for(let i=0;i<timed.length;i++)runs.push(...sync.push({payload:i,pts:{value:timed[i]!.pts,timeBase:tb},duration:timed[i]!.duration>0n?timed[i]!.duration:sinkDuration}));
 runs.push(...sync.finish());
 const outputs:{readonly index:number;readonly pts:bigint;readonly duration:bigint}[]=[];
 outer:for(const run of runs)for(let k=0n;k<run.count;k++){
  if(plan.limit!==null&&BigInt(outputs.length)>=plan.limit)break outer;
  outputs.push({index:run.payload,pts:run.firstPts+k,duration:videoPacketDuration(run.duration,clock.frameRate,clock.timeBase)});
 }
 if(!outputs.length)unsupported('MPEG-4 decoding that produces no output frame is not implemented');
 const sar=stream.sarOverride??{num:BigInt(info!.sampleAspectRatio.num),den:BigInt(info!.sampleAspectRatio.den)};
 await assertOutputPolicy(context,output.url,plan.overwrite,plan.noOverwrite);
 context.signal.throwIfAborted();
 const destination=await context.filesystem.openWrite(output.url,{overwrite:plan.overwrite});
 // Pass 2: decode again in order, emitting each picture as many times as the synchronisation asks.
 let replay:Mpeg4VideoDecoder|null=null,nextPacket=0,produced=0,flushed=false,queue:Mpeg4DecodedFrame[]=[],current:{index:number;data:Uint8Array}|null=null;
 const pictureAt=async(index:number):Promise<Uint8Array>=>{
  if(current?.index===index)return current.data;
  replay??=make();
  for(;;){
   while(queue.length){
    const frame=queue.shift()!,at=produced++;
    if(at===index){current={index,data:pack(frame)};return current.data;}
   }
   if(nextPacket<stream.packets.length){const i=nextPacket++;queue=replay.decode(await stream.packets[i]!.read(),i);}
   else if(!flushed){flushed=true;queue=replay.flush();}
   else throw new ExecutionError('invalid-data','MPEG-4 decoded picture count changed between passes');
  }
 };
 async function* mediaPackets():AsyncIterable<MediaPacket>{
  for(const out of outputs){
   context.signal.throwIfAborted();
   let data:Uint8Array;
   try{data=await pictureAt(out.index);}catch(error){throw translate(error);}
   yield {streamIndex:0,data,pts:out.pts,dts:out.pts,duration:out.duration,timeBase:clock.timeBase,flags:1};
  }
 }
 const listing=plan.format==='framemd5'?frameHashListing(resolveHashAlgorithm('framemd5',[])):undefined;
 await muxTimedRawVideo(destination,mediaPackets(),{width,height,pixelFormat:'yuv420p',timeBase:clock.timeBase,sampleAspectRatio:sar.num>0n&&sar.den>0n?sar:{num:0n,den:1n},framecrc:plan.format!=='rawvideo',...(listing?{listing}:{}),bitexact:plan.bitexact,maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});
 return [output.url];
}
