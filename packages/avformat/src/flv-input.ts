// SPDX-License-Identifier: LGPL-2.1-or-later
// FLV input for the scoped classic subset, adapted from pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8):
// the demuxing layer above flvdec.c (@edge-ffmpeg/containers flv/demux.ts) as libavformat/demux.c drives it —
// read_frame_internal with the h264 parser (AVSTREAM_PARSE_HEADERS: key_frame, and the frame duration from the SPS VUI
// timing through compute_frame_duration with the parser's repeat_pict) and the mpegaudio parser (AVSTREAM_PARSE_FULL),
// compute_pkt_fields' durations for AAC (the decoder's frame size after find_stream_info's first decode, with
// update_initial_durations filling the first packet) and PCM, update_initial_timestamps' start times and
// update_stream_timings' start time — then the ffmpeg CLI (fftools/ffmpeg_demux.c ts_offset, ffmpeg_mux_init.c
// map_auto_video/map_auto_audio, ffmpeg_mux.c of_streamcopy and mux_fixup_ts, libavformat/mux.c
// ff_interleave_packet_per_dts) for -c copy into framecrc/framemd5 (framecrcenc.c, hashenc.c, framehash.c) and the flv
// muxer. See ../NOTICE-FLV-INPUT.
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {channelLayoutName,defaultChannelLayout} from '@edge-ffmpeg/avutil';
import type {AudioFrameData,Rational} from '@edge-ffmpeg/avutil';
import {AacDecoder,AacError,H264ParserKeyFrames,H264ParserRefusal,Mp3Decoder,Mp3Error,getPcmFormat} from '@edge-ffmpeg/avcodec';
import {convertFloatPlanarToS16} from '@edge-ffmpeg/swresample';
import {FlvDemuxError,createDigest,demuxFlv,digestHex,ffmpegReferenceMuxerSoftware,flvProbeScore,frameCrcChecksum,liveFlvProbeScore} from '@edge-ffmpeg/containers';
import type {FlvDemuxStream,FlvFile,FlvMuxStream} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {MpegAudioParser,ParserState,parseH264Sps,reduce} from './mpegts-input-parse.js';
import type {AudioContext,H264Sps} from './mpegts-input-parse.js';
import {MpegTsError} from './mpegts-input-ts.js';
import {assertFlvCopy,createFlvCopyClock,flvAudioFrameDuration,flvCodecFor,flvCopyTimestamps,flvGlobalMetadata,flvOutputFormat,interleaveFlv,preflightFlvOutput,writeFlv} from './flv-output.js';
import type {FlvOrderedPacket} from './flv-output.js';
import {aacDecodeOutputRequested,executeAacFlvDecode} from './aac-decode.js';
import {executeAdpcmFlvDecode} from './adpcm-decode.js';
import {resolveFlacOutput} from './flac-output.js';
import {compileFlacTransform,executeDecodedAudioTransform} from './flac-transform.js';
import type {DecodedAudioMetadata,DecodedAudioSource,DecodedAudioSourceOptions} from './decoded-audio-source.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const einval=(message:string)=>new ExecutionError('invalid-arguments',message,{exitCode:234});
const NOPTS=-(1n<<63n);
const MS:Rational=Object.freeze({num:1n,den:1000n});
const declaredFormat=(options:readonly {readonly name:string;readonly value:string|null}[])=>options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
/** find_stream_info's window this port requires every stream to start in: well inside probesize (5 MB) and max_analyze_duration (5 s). */
const STREAM_START_WINDOW_BYTES=4000000n,STREAM_START_WINDOW_MS=4000n;

/** One selected-able AVStream with the parameters avformat_find_stream_info leaves. */
export interface FlvInputStream {
 readonly index:number;readonly kind:'video'|'audio';readonly codec:FlvDemuxStream['codec'];
 readonly extradata:Uint8Array|null;readonly bitRate:bigint;
 /** st->avg_frame_rate ({0, x} without onMetaData framerate: find_stream_info's estimate is not modeled). */
 readonly avgFrameRate:{readonly num:bigint;readonly den:bigint};
 /** Video: the H.264 decoder's cropped dimensions and VUI sample aspect ratio. */
 readonly width:number;readonly height:number;readonly sampleAspectRatio:Rational;
 /** Audio: the decoder-reported sample rate, channel count and native channel mask. */
 readonly sampleRate:number;readonly channels:number;readonly channelMask:bigint;
 /** The first packet's pts (st->start_time), in ms. */
 readonly startTime:bigint|null;
 /** MP3: the common frame bit rate when every frame has the same one (CBR), else null. */
 readonly constantBitRate:number|null;
 /** codecpar->frame_size after find_stream_info (AAC: 1024 once decoded, 0 when no frame was decoded). */
 readonly frameSize:number;
}
/** One packet as av_read_frame returns it, in ms. */
export interface FlvInputPacket {readonly streamIndex:number;readonly data:Uint8Array;readonly pts:bigint;readonly dts:bigint;readonly duration:bigint;readonly key:boolean}
export interface FlvInput {
 readonly file:FlvFile;readonly streams:readonly FlvInputStream[];readonly packets:readonly FlvInputPacket[];
 /** ic->start_time in AV_TIME_BASE units (null without timestamps). */
 readonly startTimeUs:bigint|null;
}

function translate(error:unknown):unknown{
 if(error instanceof FlvDemuxError)return new ExecutionError(error.code==='unsupported'?'unsupported-command':error.code==='resource-limit'?'resource-budget':'invalid-data',error.message);
 if(error instanceof H264ParserRefusal||error instanceof MpegTsError&&error.code==='unsupported')return new ExecutionError('unsupported-command',error.message);
 if(error instanceof MpegTsError)return new ExecutionError('invalid-data',error.message);
 return error;
}

/**
 * The frame duration compute_frame_duration gives an H.264 packet with the parser's codec frame rate: the SPS VUI
 * timing as h264_parser.c reduces it (num_units_in_tick * 2 over time_scale, doubled for x264 builds before 44), the
 * AV_CODEC_PROP_FIELDS factor 2, repeat_pict 1 for a frame picture, and av_rescale_rnd(..., AV_ROUND_DOWN) into 1/1000.
 */
export function flvH264FrameDuration(sps:Pick<H264Sps,'timingInfo'|'numUnitsInTick'|'timeScale'>,x264Build:number):bigint{
 if(!sps.timingInfo)return 0n;
 const den=sps.timeScale*(x264Build>=0&&x264Build<44?2:1);
 const framerate=reduce(sps.numUnitsInTick*2,den,1<<30);// {num: den part (framerate.den), den: framerate.num}
 const rateNum=framerate.den,rateDen=framerate.num;
 if(!(rateDen*1000>rateNum))return 0n;
 let frame=reduce(rateDen,rateNum*2,2147483647);
 frame=reduce(frame.num*2,frame.den,2147483647);
 if(!frame.num||!frame.den)return 0n;
 return BigInt(frame.num)*1000n/BigInt(frame.den);
}
/** AVC length-prefixed NAL units of one packet (nal_length_size bytes each); null when a length overruns. */
function avcNals(data:Uint8Array,lengthSize:number):Uint8Array[]|null{
 const out:Uint8Array[]=[];let at=0;
 while(at+lengthSize<=data.length){let size=0;for(let i=0;i<lengthSize;i++)size=size*256+data[at+i]!;at+=lengthSize;if(size>data.length-at)return null;out.push(data.subarray(at,at+size));at+=size;}
 return at===data.length?out:null;
}
/** The SPS and PPS NAL units of an avcC record. */
function avccParameterSets(record:Uint8Array):Uint8Array[]{
 const out:Uint8Array[]=[];let at=5;
 for(const mask of [0x1f,0xff]){
  const count=(record[at++]??0)&mask;
  for(let i=0;i<count;i++){if(at+2>record.length)return out;const size=record[at]!<<8|record[at+1]!;at+=2;out.push(record.subarray(at,at+size));at+=size;}
 }
 return out;
}
/** The x264 build number an SEI user_data_unregistered message in this packet announces ("x264 - core N"), or -1. */
function x264BuildOf(nals:readonly Uint8Array[]):number{
 for(const nal of nals){
  if((nal[0]!&0x1f)!==6)continue;
  let text='';for(let i=1;i<Math.min(nal.length,512);i++)text+=String.fromCharCode(nal[i]!);
  const match=/x264 - core (\d+)/.exec(text);if(match)return Number(match[1]);
 }
 return -1;
}

/** avformat_open_input + avformat_find_stream_info over an in-memory FLV file, then every packet av_read_frame returns. */
export async function openFlvInput(reader:ReadHandle,context:BackendContext):Promise<FlvInput>{
 const limit=BigInt(Math.floor(context.budget.maxResidentBytes/3));
 if(reader.size>limit)throw new ExecutionError('resource-budget','FLV input exceeds the resident budget');
 const bytes=new Uint8Array(Number(reader.size));
 for(let at=0;at<bytes.length;){context.signal.throwIfAborted();const chunk=await reader.readAt(BigInt(at),Math.min(context.budget.maxBufferBytes,bytes.length-at),context.signal);if(!chunk.length)throw new ExecutionError('invalid-data','FLV input ended early');bytes.set(chunk,at);at+=chunk.length;}
 let file:FlvFile;
 try{file=demuxFlv(bytes,{maxPackets:Math.max(1,Math.floor(context.budget.maxResidentBytes/128)),signal:context.signal});}catch(error){throw translate(error);}
 try{return buildInput(file);}catch(error){throw translate(error);}
}
/**
 * Whether find_stream_info certainly reads the whole file: below probesize (5 MB) and with every stream's timestamps
 * spanning less than max_analyze_duration (5 s), with margins. Packets read inside it carry the durations the demuxer
 * computes before r_frame_rate is known.
 */
function readWithinFindStreamInfo(file:FlvFile):boolean{
 if(file.size>STREAM_START_WINDOW_BYTES)return false;
 const spans=new Map<number,{first:bigint;last:bigint}>();
 for(const packet of file.packets){const span=spans.get(packet.streamIndex);if(!span)spans.set(packet.streamIndex,{first:packet.dts,last:packet.dts});else span.last=packet.dts;}
 for(const span of spans.values())if(span.last-span.first>STREAM_START_WINDOW_MS)return false;
 return true;
}
function buildInput(file:FlvFile):FlvInput{
 const firstPacket=new Map<number,{dts:bigint;pos:bigint}>();
 for(const packet of file.packets)if(!firstPacket.has(packet.streamIndex))firstPacket.set(packet.streamIndex,{dts:packet.dts,pos:packet.pos});
 const earliest=[...firstPacket.values()].reduce<bigint|null>((min,entry)=>min===null||entry.dts<min?entry.dts:min,null);
 for(const stream of file.streams){
  const first=firstPacket.get(stream.index);
  if(!first)unsupported(`FLV ${stream.kind} stream without packets is not implemented`);
  if(first!.pos>STREAM_START_WINDOW_BYTES||earliest!==null&&first!.dts-earliest>STREAM_START_WINDOW_MS)unsupported(`An FLV ${stream.kind} stream that starts late (after find_stream_info may have stopped) is not implemented`);
 }
 const streams:FlvInputStream[]=[];const packets:FlvInputPacket[]=[];
 // The multichannel tag's empty packet on a video stream 0 that has no packet yet dies in the h264 parser.
 for(const at of file.emptyPackets){const first=file.streams[0];if(first&&first.kind==='video'&&file.packets.slice(0,at).some(packet=>packet.streamIndex===0))unsupported('FLV multichannel configuration tags after video packets are not implemented');}
 const short=readWithinFindStreamInfo(file);
 const handlers=file.streams.map(stream=>streamHandler(stream,file,short));
 for(const stream of file.streams)streams.push(handlers[stream.index]!.info);
 const lastDts=new Map<number,bigint>();
 for(const raw of file.packets){
  const previous=lastDts.get(raw.streamIndex);
  if(previous!==undefined&&raw.dts<previous)unsupported('FLV streams whose timestamps go backwards are not implemented');
  if(previous!==undefined&&raw.dts-previous>3599000n)unsupported('FLV timestamp jumps of an hour or more (the ffmpeg DTS error threshold) are not implemented');
  lastDts.set(raw.streamIndex,raw.dts);
  if(raw.dts-(1n<<31n)>raw.pts)unsupported('FLV packets that trigger demux.c\'s 32-bit timestamp wrap correction are not implemented');
  for(const packet of handlers[raw.streamIndex]!.packet(raw))packets.push(packet);
 }
 for(const handler of handlers)for(const packet of handler.flush())packets.push(packet);
 const starts=new Map<number,bigint>();
 for(const packet of packets)if(!starts.has(packet.streamIndex))starts.set(packet.streamIndex,packet.pts);
 const withStart=streams.map(stream=>({...stream,startTime:starts.get(stream.index)??null}));
 let start:bigint|null=null;for(const stream of withStart)if(stream.startTime!==null&&(start===null||stream.startTime<start))start=stream.startTime;
 return {file,streams:withStart,packets,startTimeUs:start===null?null:start*1000n};
}
interface StreamHandler {readonly info:FlvInputStream;packet(raw:FlvFile['packets'][number]):FlvInputPacket[];flush():FlvInputPacket[]}
function streamHandler(stream:FlvDemuxStream,file:FlvFile,short:boolean):StreamHandler{
 const base={index:stream.index,kind:stream.kind,codec:stream.codec,extradata:stream.extradata,bitRate:stream.bitRate,avgFrameRate:stream.avgFrameRate,width:0,height:0,sampleAspectRatio:{num:0n,den:1n},sampleRate:stream.sampleRate,channels:stream.channels,channelMask:stream.channels===1?4n:3n,startTime:null,constantBitRate:null,frameSize:stream.codec==='aac'?1024:0};
 if(stream.codec==='h264'){
  const extradata=stream.extradata;
  if(!extradata||extradata.length<8||extradata[0]!==1||(extradata[5]!&31)!==1)unsupported('FLV H.264 without an avcC sequence header holding one SPS is not implemented');
  const spsLength=extradata![6]!<<8|extradata![7]!;
  let sps:H264Sps;
  try{sps=parseH264Sps(extradata!.subarray(8,8+spsLength));}catch(error){throw translate(error);}
  // Without VUI timing the parser sets no frame rate: packets read inside find_stream_info have no duration (the muxer's
  // guess_pkt_duration then uses avg_frame_rate), later ones take ff_rfps_calculate's r_frame_rate, which is not modeled.
  if(!sps.timingInfo&&!short)unsupported('FLV H.264 without VUI timing information beyond find_stream_info\'s read window (durations from ff_rfps_calculate\'s r_frame_rate) is not implemented');
  // guess_pkt_duration then needs avg_frame_rate: without onMetaData's framerate it comes from ff_rfps_calculate.
  if(!sps.timingInfo&&!stream.avgFrameRate.num)unsupported('FLV H.264 without VUI timing information or an onMetaData framerate (avg_frame_rate from ff_rfps_calculate) is not implemented');
  if(sps.picStructPresent)unsupported('FLV H.264 with pic_struct_present_flag (repeat_pict from picture timing SEI) is not implemented');
  if(!sps.frameMbsOnly)unsupported('Interlaced (field-coded) FLV H.264 is not implemented');
  const width=sps.mbWidth*16-sps.crop.left-sps.crop.right,height=sps.mbHeight*16-sps.crop.top-sps.crop.bottom;
  const sar=sps.sar.num&&sps.sar.den?(()=>{const r=reduce(sps.sar.num,sps.sar.den,2147483647);return {num:BigInt(r.num),den:BigInt(r.den)};})():{num:0n,den:1n};
  const parser=new H264ParserKeyFrames(extradata);
  const lengthSize=(extradata![4]!&3)+1,parameterSets=avccParameterSets(extradata!);
  let x264Build=-1,durationValue:bigint|null=null;
  return {info:{...base,width,height,sampleAspectRatio:sar},packet(raw){
   const nals=avcNals(raw.data,lengthSize);
   if(!nals)unsupported('FLV H.264 packets whose NAL lengths do not add up are not implemented');
   // In-band parameter sets identical to the avcC ones change nothing the parser or the decoder report.
   for(const nal of nals!){const type=nal[0]!&0x1f;if((type===7||type===8)&&!parameterSets.some(set=>set.length===nal.length&&set.every((byte,i)=>byte===nal[i])))unsupported('FLV H.264 with in-band SPS/PPS NAL units that differ from the avcC sequence header is not implemented');}
   const build=x264BuildOf(nals!);
   if(build>=0){if(durationValue!==null&&build!==x264Build)unsupported('FLV H.264 whose x264 build changes mid-stream is not implemented');x264Build=build;}
   durationValue??=flvH264FrameDuration(sps,x264Build);
   if(!durationValue&&sps.timingInfo)unsupported('FLV H.264 frame rates of 1000 fps or more are not implemented');
   const key=parser.keyFrame(raw.data);
   return [{streamIndex:stream.index,data:raw.data,pts:raw.pts,dts:raw.dts,duration:durationValue??0n,key}];
  },flush:()=>[]};
 }
 if(stream.codec==='aac'){
  if(!stream.extradata?.length)unsupported('FLV AAC without an AudioSpecificConfig sequence header is not implemented');
  if(stream.multichannel){
   // The multichannel tag's empty packet reaches stream 0. On the AAC stream itself before its first packet, it counts as
   // the stream's first find_stream_info frame, so the AAC_CAP_CHANNEL_CONF decode never runs: the container parameters
   // (the flags' sample rate, the tag's layout, frame_size 0 and so no packet durations) stay.
   const firstIndex=file.packets.findIndex(packet=>packet.streamIndex===stream.index);
   if(stream.index!==0||file.emptyPackets.some(at=>firstIndex>=0&&at>firstIndex))unsupported('FLV multichannel configuration tags after the AAC stream\'s packets or with another stream first are not implemented');
   const tag=stream.multichannel;
   let mask:bigint;
   if(tag.order===1)mask=(BigInt(tag.mask!)&0x3ffffn)|((BigInt(tag.mask!)&0xfc0000n)<<17n);
   else if(tag.order===0){const layout=defaultChannelLayout(tag.channels);if(!layout)return unsupported('FLV multichannel tags with an unspecified order and no default layout are not implemented');mask=BigInt(layout.mask);}
   else return unsupported('FLV multichannel tags with a custom channel order are not implemented');
   let count=0;for(let bits=mask;bits;bits>>=1n)if(bits&1n)count++;
   if(count!==tag.channels||!mask)unsupported('FLV multichannel tags whose mask does not match the channel count are not implemented');
   return {info:{...base,channels:tag.channels,channelMask:mask,frameSize:0},packet(raw){return [{streamIndex:stream.index,data:raw.data,pts:raw.pts,dts:raw.dts,duration:0n,key:true}];},flush:()=>[]};
  }
  const first=file.packets.find(packet=>packet.streamIndex===stream.index);
  let decoder:AacDecoder;
  try{decoder=new AacDecoder({extradata:stream.extradata!,sampleRate:stream.sampleRate,channels:stream.channels});if(first)decoder.decode(first.data);}
  catch(error){if(error instanceof AacError)return unsupported(`FLV AAC whose first frame the decoder port does not decode is not implemented (${error.message})`);throw error;}
  if(!decoder.channelMask)unsupported('FLV AAC whose decoder layout has no native channel mask is not implemented');
  const sampleRate=decoder.sampleRate,duration=1024n*1000n/BigInt(sampleRate);
  return {info:{...base,sampleRate,channels:decoder.channels,channelMask:decoder.channelMask},packet(raw){
   // The first packet's duration is 0 until the decoder sets frame_size; update_initial_durations then gives it this one.
   return [{streamIndex:stream.index,data:raw.data,pts:raw.pts,dts:raw.dts,duration,key:true}];
  },flush:()=>[]};
 }
 if(stream.codec==='mp3'){
  const avctx:AudioContext={codec:'mp3',sampleRate:stream.sampleRate,channels:stream.channels,bitRate:Number(stream.bitRate)};
  const parser=new ParserState(mpegAudioParser(avctx));
  const frames:number[]=[];
  const parsed=file.packets.filter(packet=>packet.streamIndex===stream.index);
  // A dry parse of the stream gives the parameters find_stream_info leaves (the parser's header fields and the decoder's).
  const dry=new ParserState(mpegAudioParser({codec:'mp3',sampleRate:stream.sampleRate,channels:stream.channels,bitRate:0}));
  let info:{sampleRate:number;channels:number}|null=null;
  for(const packet of parsed){
   let data=packet.data;
   while(data.length){const result=dry.parse2(data,packet.pts,packet.dts,Number(packet.pos));data=data.subarray(result.consumed);if(result.out){const header=((result.out[0]!<<24)|(result.out[1]!<<16)|(result.out[2]!<<8)|result.out[3]!)>>>0;const rate=mpegAudioBitRate(header);if(rate)frames.push(rate);if(!info){const decoded=mpegAudioHeader(header);if(decoded)info=decoded;}}if(!result.consumed&&!result.out)break;}
  }
  if(!info)unsupported('FLV MP3 without a decodable frame header is not implemented');
  const constant=frames.length&&frames.every(rate=>rate===frames[0])?frames[0]!:null;
  const emit=(result:{out:Uint8Array|null}):FlvInputPacket[]=>{
   if(!result.out)return [];
   const duration=avctx.sampleRate>0&&parser.duration>0?BigInt(parser.duration)*1000n/BigInt(avctx.sampleRate):0n;
   return [{streamIndex:stream.index,data:result.out,pts:parser.pts,dts:parser.dts,duration,key:true}];
  };
  return {info:{...base,sampleRate:info!.sampleRate,channels:info!.channels,channelMask:info!.channels===1?4n:3n,constantBitRate:constant},packet(raw){
   const out:FlvInputPacket[]=[];let data=raw.data,pts=raw.pts,dts=raw.dts,pos=Number(raw.pos);
   while(data.length){const result=parser.parse2(data,pts,dts,pos);pts=dts=NOPTS;pos=-1;data=data.subarray(result.consumed);out.push(...emit(result));if(!result.consumed&&!result.out)break;}
   for(const packet of out)if(packet.pts===NOPTS||packet.dts===NOPTS)unsupported('FLV MP3 frames split across tags (parser output without timestamps) are not implemented');
   return out;
  },flush(){
   const out:FlvInputPacket[]=[];
   for(;;){const result=parser.parse2(new Uint8Array(0),NOPTS,NOPTS,-1);const packets=emit(result);if(!packets.length)break;out.push(...packets);}
   for(const packet of out)if(packet.pts===NOPTS||packet.dts===NOPTS)unsupported('FLV MP3 data left in the parser at the end of the file is not implemented');
   return out;
  }};
 }
 // flv1: only the decode route (./h263-video-input.ts) reads these packets: no parser, and packet durations from
 // compute_frame_duration's r_frame_rate once find_stream_info knows it, which the copy routes would need.
 if(stream.codec==='flv1')return {info:base,packet(raw){return [{streamIndex:stream.index,data:raw.data,pts:raw.pts,dts:raw.dts,duration:0n,key:raw.key}];},flush:()=>[]};
 // adpcm_swf: only the decode route reads these packets; their copy durations (av_get_audio_frame_duration2 without a
 // frame size) are not modeled, so the copy routes refuse the codec.
 if(stream.codec==='adpcm_swf')return {info:base,packet(raw){return [{streamIndex:stream.index,data:raw.data,pts:raw.pts,dts:raw.dts,duration:0n,key:true}];},flush:()=>[]};
 // PCM: compute_frame_duration from the packet size.
 const bytesPerSample=stream.codec==='pcm_s16le'?2:1;
 return {info:base,packet(raw){
  const samples=Math.floor(raw.data.length/(bytesPerSample*stream.channels));
  return [{streamIndex:stream.index,data:raw.data,pts:raw.pts,dts:raw.dts,duration:BigInt(samples)*1000n/BigInt(stream.sampleRate),key:true}];
 },flush:()=>[]};
}
/**
 * The mpegaudio parser with av_parser_init's zeroed ParseContext: its header state starts at 0 (the shared port starts
 * at 0xffffffff for the h264 parser, which would let the first frame's sync bytes form a bogus layer I header).
 */
function mpegAudioParser(avctx:AudioContext):MpegAudioParser{const parser=new MpegAudioParser(avctx);parser.pc.state=0;return parser;}
const MPA_BITRATES=[[0,32,64,96,128,160,192,224,256,288,320,352,384,416,448],[0,32,48,56,64,80,96,112,128,160,192,224,256,320,384],[0,32,40,48,56,64,80,96,112,128,160,192,224,256,320],[0,32,48,56,64,80,96,112,128,144,160,176,192,224,256],[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160]];
const MPA_RATES=[44100,48000,32000];
/** ff_mpa_decode_header's sample rate and channel count (the decoder's parameters) for a layer III header. */
function mpegAudioHeader(header:number):{sampleRate:number;channels:number}|null{
 if((header&0xffe00000)>>>0!==0xffe00000)return null;
 const lsf=header&(1<<20)?((header>>19)&1)^1:1,mpeg25=header&(1<<20)?0:1,index=(header>>10)&3;
 if(index===3)return null;
 return {sampleRate:(MPA_RATES[index]!>>(lsf+mpeg25)),channels:((header>>6)&3)===3?1:2};
}
function mpegAudioBitRate(header:number):number{
 const lsf=header&(1<<20)?((header>>19)&1)^1:1,layer=4-((header>>17)&3),index=(header>>12)&15;
 if(layer!==3||!index||index===15)return 0;
 return MPA_BITRATES[lsf?4:2]![index]!*1000;
}

/** matroska-style routing check: declared -f flv, or an undeclared input flv_probe scores 100 on the first 2048 bytes. */
export async function wantsFlvInput(command:ParsedCommand,accepted:ReadHandle|undefined,context:BackendContext):Promise<boolean>{
 if(command.inputs.length!==1)return false;
 const declared=declaredFormat(command.inputs[0]!.options);
 if(declared==='flv')return true;
 if(declared==='live_flv')unsupported('The live_flv demuxer (live RTMP FLV) is not implemented');
 if(declared!==undefined||!accepted)return false;
 const size=Number(accepted.size<2048n?accepted.size:2048n);if(size<9)return false;
 const head=new Uint8Array(size);
 for(let at=0;at<size;){context.signal.throwIfAborted();const chunk=await accepted.readAt(BigInt(at),Math.min(context.budget.maxBufferBytes,size-at),context.signal);if(!chunk.length)return false;head.set(chunk,at);at+=chunk.length;}
 if(liveFlvProbeScore(head))unsupported('Live RTMP FLV input (the live_flv demuxer chosen by its NGINX RTMP probe) is not implemented');
 return flvProbeScore(head)===100;
}

/** map_auto_video then map_auto_audio (one stream of each kind at most), or the explicit maps in command order. */
function selectFlvStreams(input:FlvInput,maps:readonly string[],flags:{video:boolean;audio:boolean}):FlvInputStream[]{
 const selected=selectFlvStreamList(input,maps,flags);
 if(selected.some(stream=>stream.codec==='flv1'))unsupported('Stream copy and remuxing of FLV1 (Sorenson H.263) video is not implemented; it is decoded to rawvideo, framecrc and framemd5 outputs');
 return selected;
}
function selectFlvStreamList(input:FlvInput,maps:readonly string[],flags:{video:boolean;audio:boolean}):FlvInputStream[]{
 if(!maps.length){
  const out:FlvInputStream[]=[];
  const video=input.streams.find(stream=>stream.kind==='video'),audio=input.streams.find(stream=>stream.kind==='audio');
  if(flags.video&&video)out.push(video);
  if(flags.audio&&audio)out.push(audio);
  return out;
 }
 const out:FlvInputStream[]=[];
 for(const map of maps){
  const match=/^0(?::(?:(\d+)|([va])(?::(\d+))?))?(\?)?$/.exec(map);
  if(!match)return unsupported('Unsupported FLV stream mapping: '+map);
  let picked:FlvInputStream[];
  if(match[1]!==undefined)picked=input.streams.filter(stream=>stream.index===Number(match[1]));
  else if(match[2]!==undefined){const kind=match[2]==='v'?'video':'audio';picked=input.streams.filter(stream=>stream.kind===kind);if(match[3]!==undefined)picked=picked.slice(Number(match[3]),Number(match[3])+1);}
  else picked=[...input.streams];
  if(!picked.length&&!match[4])throw einval(`Stream map '${map}' matches no streams.`);
  for(const stream of picked){if(stream.kind==='video'&&!flags.video||stream.kind==='audio'&&!flags.audio)continue;out.push(stream);}
 }
 return out;
}

/** FLV input (declared or probed): -c copy into framecrc/framemd5 or the flv muxer. */
export async function executeFlvInput(command:ParsedCommand,context:BackendContext,options:{accepted?:ReadHandle}):Promise<readonly string[]>{
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('FLV input requires one input and one output');
 const output=command.outputs[0]!,format=declaredFormat(output.options)??null;
 if(flvOutputFormat(output)!==null)return executeFlvRemux(command,context,options);
 const copyCodec=output.options.filter(option=>/^-(?:c|codec)(?::.*)?$|^-[av]codec$/.test(option.name)).some(option=>option.value==='copy');
 if((format==='framecrc'||format==='framemd5')&&copyCodec)return executeFlvCopyListing(command,context,options,format);
 if(aacDecodeOutputRequested(command))return executeFlvAudioDecode(command,context,options);
 if(format==='mp4'||format===null&&/\.(mp4|mov|m4a|m4v)$/i.test(output.url))unsupported('MP4/MOV output from FLV input is not implemented (the MP4 muxer takes MP4/MOV sources only)');
 if(format==='mpegts'||format===null&&/\.(ts|m2t|m2ts|mts)$/i.test(output.url))unsupported('MPEG-TS output from FLV input is not implemented');
 return unsupported('FLV input is implemented for -c copy into framecrc/framemd5 and FLV, and for AAC decoding to PCM outputs');
}

async function openSource(command:ParsedCommand,context:BackendContext,accepted?:ReadHandle):Promise<FlvInput>{
 context.signal.throwIfAborted();
 const handle=accepted??await context.filesystem.openRead(command.inputs[0]!.url);
 return openFlvInput(Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)}),context);
}

/** -c copy of the selected streams into framecrc/framemd5 (NONSTRICT, TS_NEGATIVE: no avoid_negative_ts shift). */
async function executeFlvCopyListing(command:ParsedCommand,context:BackendContext,options:{accepted?:ReadHandle},format:'framecrc'|'framemd5'):Promise<readonly string[]>{
 const input=command.inputs[0]!,output=command.outputs[0]!;
 if(!input.url.startsWith('/')||input.url==='/'||!output.url.startsWith('/')||output.url==='/')unsupported('FLV stream copy requires absolute virtual paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('FLV input/output paths must differ');
 let overwrite=false,noOverwrite=false,bitexact=false,video=true,audio=true;const maps:string[]=[],codecs:{spec:string;value:string}[]=[];
 for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name!=='-hide_banner')unsupported('Unsupported FLV global option: '+option.name);}
 for(const option of input.options){if(option.name==='-f'||option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))continue;if(['-ss','-sseof','-t','-to','-itsoffset'].includes(option.name))unsupported('Input time selection and offsets are not implemented for FLV input');unsupported('Unsupported FLV input option: '+option.name);}
 for(const option of output.options){
  const codec=/^-(?:c|codec)(?::(.+))?$/.exec(option.name);
  if(codec){if(codec[1]!==undefined&&!/^(\d+|[vas](?::\d+)?)$/.test(codec[1]))unsupported(`Unsupported codec stream specifier: ${codec[1]}`);codecs.push({spec:codec[1]??'',value:option.value??''});}
  else if(option.name==='-vcodec')codecs.push({spec:'v',value:option.value??''});
  else if(option.name==='-acodec')codecs.push({spec:'a',value:option.value??''});
  else if(option.name==='-map')maps.push(option.value??'');
  else if(option.name==='-vn')video=false;else if(option.name==='-an')audio=false;
  else if(option.name==='-sn'||option.name==='-dn')continue;
  else if(option.name==='-f')continue;
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else unsupported('Unsupported FLV copy listing output option: '+option.name);
 }
 const flv=await openSource(command,context,options.accepted);
 const selected=selectFlvStreams(flv,maps,{video,audio});
 if(selected.some(stream=>stream.codec==='adpcm_swf'))unsupported('Frame listings of copied FLV adpcm_swf audio are not implemented (its packet durations are not modeled); decode it to a PCM output');
 if(!selected.length)throw einval('Output file does not contain any stream');
 const ordinals=new Map<string,number>();
 for(const [index,stream] of selected.entries()){const ordinal=ordinals.get(stream.kind)??0;ordinals.set(stream.kind,ordinal+1);const codec=flvCodecFor({codecs},stream.kind,ordinal,index);if(codec!=='copy')unsupported(codec===null?`Decoding FLV ${stream.kind} for ${format} output is not implemented; use -c copy`:`Encoding for ${format} output of FLV input is not implemented: only stream copy is supported`);}
 await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
 const indexOf=new Map(selected.map((stream,i)=>[stream.index,i]));
 const offset=flv.startTimeUs===null?0n:-(flv.startTimeUs/1000n);
 const started=new Set<number>(),lastMux=new Map<number,bigint>();
 const queue:{stream:number;dts:bigint;pts:bigint;duration:bigint;data:Uint8Array;key:boolean}[]=[];
 for(const packet of flv.packets){
  context.signal.throwIfAborted();
  const out=indexOf.get(packet.streamIndex);if(out===undefined)continue;
  // of_streamcopy: leading non-key packets are dropped (copy_initial_nonkeyframes off).
  if(!started.has(out)&&!packet.key)continue;
  started.add(out);
  let dts=packet.dts+offset,pts=packet.pts+offset;
  if(selected[out]!.kind==='audio')pts=dts;
  const last=lastMux.get(out)??null;
  if(dts>pts){const c=(last??NOPTS)+1n,min=[pts,dts,c].reduce((x,y)=>x<y?x:y),max=[pts,dts,c].reduce((x,y)=>x>y?x:y);pts=dts=pts+dts+c-min-max;}
  if(last!==null&&dts<last){if(pts>=dts)pts=pts>last?pts:last;dts=last;}
  lastMux.set(out,dts);
  queue.push({stream:out,dts,pts,duration:guessListingDuration(selected[out]!,packet),data:packet.data,key:packet.key||selected[out]!.kind==='audio'});
 }
 const ordered=interleaveFlv(queue,selected.length);
 const writer=await context.filesystem.openWrite(output.url,{overwrite});
 const encoder=new TextEncoder(),max=context.budget.maxBufferBytes;
 const write=async(text:string)=>{const bytes=encoder.encode(text);for(let at=0;at<bytes.length;at+=max){context.signal.throwIfAborted();await writer.write(bytes.subarray(at,at+max));}};
 const md5=(data:Uint8Array)=>{const digest=createDigest('md5')!;digest.update(data,context.signal);return digestHex(digest);};
 try{
  let header=format==='framemd5'?'#format: frame checksums\n#version: 2\n#hash: MD5\n':'';
  selected.forEach((stream,i)=>{const extradata=stream.extradata;if(!extradata?.length)return;header+=format==='framecrc'?`#extradata ${i}: ${String(extradata.length).padStart(8)}, 0x${frameCrcChecksum(extradata).toString(16).padStart(8,'0')}\n`:`#extradata ${i}, ${String(extradata.length).padStart(31)}, ${md5(extradata)}\n`;});
  if(!bitexact)header+=`#software: ${ffmpegReferenceMuxerSoftware}\n`;
  selected.forEach((stream,i)=>{
   header+=`#tb ${i}: 1/1000\n#media_type ${i}: ${stream.kind}\n#codec_id ${i}: ${stream.codec}\n`;
   header+=stream.kind==='audio'?`#sample_rate ${i}: ${stream.sampleRate}\n#channel_layout_name ${i}: ${channelLayoutName(stream.channelMask)}\n`:`#dimensions ${i}: ${stream.width}x${stream.height}\n#sar ${i}: ${stream.sampleAspectRatio.num}/${stream.sampleAspectRatio.den}\n`;
  });
  if(format==='framemd5')header+='#stream#, dts,        pts, duration,     size, hash\n';
  await write(header);
  for(const packet of ordered){
   const columns=`${packet.stream}, ${String(packet.dts).padStart(10)}, ${String(packet.pts).padStart(10)}, ${String(packet.duration).padStart(8)}, ${String(packet.data.length).padStart(8)}, `;
   if(format==='framecrc')await write(columns+`0x${frameCrcChecksum(packet.data,context.signal).toString(16).padStart(8,'0')}${packet.key?'':', F=0x0'}\n`);
   else await write(columns+md5(packet.data)+'\n');
  }
  context.signal.throwIfAborted();await writer.commit();return [output.url];
 }catch(error){try{await writer.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'FLV copy listing and abort failed');}throw error;}
}

/** mux.c guess_pkt_duration for a copied packet without a duration (the output stream keeps the input avg_frame_rate). */
function guessListingDuration(stream:FlvInputStream,packet:FlvInputPacket):bigint{
 if(packet.duration)return packet.duration;
 if(stream.kind==='video'){const rate=stream.avgFrameRate;return rate.num>0n&&rate.den>0n?(rate.den*1000n*2n+rate.num)/(2n*rate.num):0n;}
 const frame=flvAudioFrameDuration({codec:stream.codec,sampleRate:stream.sampleRate,channels:stream.channels,frameSize:stream.frameSize},packet.data.length);
 return frame?(BigInt(frame)*1000n*2n+BigInt(stream.sampleRate))/(2n*BigInt(stream.sampleRate)):0n;
}
/** FLV input into the flv muxer (-c copy): the input metadata and stream parameters carried over as the CLI does. */
async function executeFlvRemux(command:ParsedCommand,context:BackendContext,options:{accepted?:ReadHandle}):Promise<readonly string[]>{
 const plan=preflightFlvOutput(command);
 const flv=await openSource(command,context,options.accepted);
 const selected=selectFlvStreams(flv,plan.maps,{video:plan.video,audio:plan.audio});
 if(!selected.length)throw einval('Output file does not contain any stream');
 if(selected.some(stream=>stream.codec==='adpcm_swf'))unsupported('FLV to FLV copy of adpcm_swf audio is not implemented (its packet durations are not modeled); decode it to a PCM output');
 const ordinals=new Map<string,number>();
 for(const [index,stream] of selected.entries()){const ordinal=ordinals.get(stream.kind)??0;ordinals.set(stream.kind,ordinal+1);assertFlvCopy(flvCodecFor(plan,stream.kind,ordinal,index),stream.kind);}
 if(selected.filter(stream=>stream.kind==='video').length>1||selected.filter(stream=>stream.kind==='audio').length>1)unsupported('FLV output of more than one video or audio stream (enhanced FLV multitrack) is not implemented');
 const streams:FlvMuxStream[]=selected.map(stream=>{
  if(stream.kind==='video'){
   if(!stream.avgFrameRate.num||!stream.avgFrameRate.den)unsupported('FLV to FLV copy of video without an onMetaData framerate (find_stream_info\'s average frame rate estimate) is not implemented');
   return {kind:'video',codec:'h264',extradata:stream.extradata,bitRate:stream.bitRate,width:stream.width,height:stream.height,avgFrameRate:stream.avgFrameRate};
  }
  // codecpar->bit_rate: onMetaData's audiodatarate, which the stream's context takes before the mpegaudio parser runs
  // (the parser then keeps it); without one the parser averages the frame bit rates it sees inside find_stream_info,
  // which equals the common rate of a CBR stream.
  let bitRate=stream.bitRate;
  if(stream.codec==='mp3'&&!bitRate){if(stream.constantBitRate===null)unsupported('FLV to FLV copy of VBR MP3 without an onMetaData audiodatarate (the parser-averaged bit rate) is not implemented');bitRate=BigInt(stream.constantBitRate!);}
  return {kind:'audio',codec:stream.codec,extradata:stream.extradata,bitRate,sampleRate:stream.sampleRate,channels:stream.channels,channelMask:stream.channelMask,frameSize:stream.frameSize};
 });
 const indexOf=new Map(selected.map((stream,i)=>[stream.index,i]));
 const clocks=selected.map((stream,i)=>createFlvCopyClock(stream.kind,MS,{sampleRate:stream.sampleRate,frameDuration:size=>flvAudioFrameDuration(streams[i]!,size)}));
 const offset=flv.startTimeUs===null?0n:-(flv.startTimeUs/1000n);
 const prepare=async():Promise<readonly FlvOrderedPacket[]>=>{
  const entries:{stream:number;pts:bigint|null;dts:bigint;duration:bigint;key:boolean;size:number;data:Uint8Array}[]=[];
  for(const packet of flv.packets){
   context.signal.throwIfAborted();
   const out=indexOf.get(packet.streamIndex);if(out===undefined)continue;
   const stamp=flvCopyTimestamps(clocks[out]!,{pts:packet.pts+offset,dts:packet.dts+offset,duration:packet.duration,key:packet.key,size:packet.data.length});
   if(!stamp)continue;
   entries.push({stream:out,pts:stamp.pts,dts:stamp.dts,duration:stamp.duration,key:selected[out]!.kind==='audio'?true:packet.key,size:packet.data.length,data:packet.data});
  }
  return interleaveFlv(entries,streams.length).map(entry=>({stream:entry.stream,pts:entry.pts,dts:entry.dts,duration:entry.duration,key:entry.key,size:entry.size,read:()=>entry.data}));
 };
 return writeFlv(context,plan,streams,flvGlobalMetadata(flv.file.metadata,plan.bitexact),prepare);
}

/**
 * Decoding of the FLV audio stream to a PCM output (WAV, AIFF, AU or raw PCM, whose muxers write the samples without
 * their timestamps): AAC through the aac decoder route, MP3 through mp3float. framecrc/framemd5 of the decoded audio
 * would print ffmpeg_dec.c audio_ts_process's timestamps, which av_rescale_delta clamps from the millisecond packet
 * times; they are refused.
 */
async function executeFlvAudioDecode(command:ParsedCommand,context:BackendContext,options:{accepted?:ReadHandle}):Promise<readonly string[]>{
 const output=command.outputs[0]!,format=declaredFormat(output.options)??null;
 const maps=output.options.filter(option=>option.name==='-map').map(option=>option.value??'');
 const videoCapable=format==='framecrc'||format==='framemd5',video=!output.options.some(option=>option.name==='-vn');
 if(videoCapable)unsupported(`${format} of decoded FLV audio (frame timestamps from audio_ts_process's av_rescale_delta over millisecond packet times) is not implemented; use -c copy or a PCM output`);
 context.signal.throwIfAborted();
 const handle=options.accepted??await context.filesystem.openRead(command.inputs[0]!.url),reader:ReadHandle=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)});
 const flv=await openFlvInput(reader,context);
 const selected=selectFlvStreams(flv,maps,{video:videoCapable&&video,audio:true});
 if(selected.some(stream=>stream.kind==='video'))unsupported('Decoding FLV H.264 video is not implemented; use -vn or -c copy');
 if(selected.length!==1)unsupported('FLV audio decoding requires exactly one selected audio stream');
 const stream=selected[0]!;
 const outCodec=output.options.filter(option=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(option.name)||option.name==='-acodec').at(-1)?.value??null;
 if((format==='wav'||format===null&&/\.wav$/i.test(output.url))&&outCodec!==null&&!['pcm_u8','pcm_s16le','pcm_s24le','pcm_s32le'].includes(outCodec))unsupported('WAV output of decoded FLV audio with a fact chunk (codec tag other than PCM: its sample count comes from the frame timestamps audio_ts_process clamps) is not implemented');
 if(stream.frameSize===0&&stream.codec==='aac')unsupported('Decoding FLV AAC whose parameters find_stream_info took from the container (a multichannel configuration tag) is not implemented');
 const packets=flv.packets.filter(packet=>packet.streamIndex===stream.index);
 if(stream.codec==='adpcm_swf')return executeAdpcmFlvDecode(command,context,reader,stream,packets.map(packet=>packet.data),flv.file.metadata);
 if(stream.codec==='aac')return executeAacFlvDecode(command,context,reader,{index:stream.index,extradata:stream.extradata!,sampleRate:stream.sampleRate,channels:stream.channels,packets,metadata:flv.file.metadata});
 if(stream.codec!=='mp3')unsupported(`Decoding FLV ${stream.codec} audio is not implemented (AAC and MP3 are)`);
 let overwrite=false,noOverwrite=false,bitexact=false;let codec:string|null=null;
 for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name!=='-hide_banner')unsupported('Unsupported FLV MP3 decoding global option: '+option.name);}
 for(const option of command.inputs[0]!.options)if(!(option.name==='-f'&&option.value==='flv'))unsupported('Unsupported FLV MP3 decoding input option: '+option.name);
 for(const option of output.options){
  if(/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(option.name)||option.name==='-acodec')codec=option.value;
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
 }
 const label=format==='wav'||format===null&&/\.wav$/i.test(output.url)?'WAV':null;
 if(label&&flv.file.metadata.some(entry=>!['encoder','major_brand','minor_version','compatible_brands'].includes(entry.key)))unsupported('Input metadata for the WAV muxer is not implemented for FLV MP3 decoding');
 const outputConfiguration=resolveFlacOutput(format,codec,output.url,'FLV MP3');
 const s16=getPcmFormat(outputConfiguration.codec).sampleFormat==='s16';
 const filtered:ParsedCommand={global:command.global,inputs:command.inputs.map(file=>({url:file.url,options:file.options.filter(option=>option.name!=='-f')})),outputs:[{url:output.url,options:output.options.filter((option:Option)=>!['-map','-vn','-sn','-dn','-an','-map_metadata'].includes(option.name))}]};
 const transform=compileFlacTransform(filtered,outputConfiguration,true,'FLV MP3')!;
 const resources=new ResourceContext(Object.freeze({...context.budget}),context.signal);
 return executeDecodedAudioTransform(reader,context,resources,{label:'FLV MP3',maxReadBytes:65536,maxFrameBytes:4194304,createSource:limits=>decodeFlvMp3Frames(stream,packets,s16,limits)},transform,outputConfiguration,{input:command.inputs[0]!.url,output:output.url},{frameLimit:null,overwrite,noOverwrite,bitexact});
}
/** mp3float frames of the FLV MP3 stream, timed contiguously from 0. */
function decodeFlvMp3Frames(stream:FlvInputStream,packets:readonly FlvInputPacket[],s16:boolean,options:DecodedAudioSourceOptions):DecodedAudioSource{
 const {resources,signal}=options;let metadata:DecodedAudioMetadata|null=null,index=0,decoder:Mp3Decoder|undefined,held:AudioFrameData|undefined,release:(()=>void)|undefined,at=0,position=0n,closed=false;
 const sampleFormat=s16?'s16' as const:'fltp' as const,width=s16?2:4;
 const drop=()=>{release?.();release=undefined;held=undefined;at=0;};
 const prepare=async():Promise<DecodedAudioMetadata>=>{
  if(metadata)return metadata;
  decoder=new Mp3Decoder({arithmetic:'float',scalar:false});
  metadata=Object.freeze({channels:stream.channels,sampleRate:stream.sampleRate,bitsPerSample:s16?16:32,totalSamples:0n,maxBlockSamples:1152,channelMask:stream.channelMask,channelLayout:channelLayoutName(stream.channelMask),sampleFormat,timeBase:Object.freeze({num:1n,den:BigInt(stream.sampleRate)}),sourceStartUs:0n});
  return metadata;
 };
 const little=new Uint8Array(Uint16Array.of(1).buffer)[0]===1,asBytes=(plane:Float32Array|Int16Array)=>{if(!little)unsupported('MP3 decoding requires a little-endian host');return new Uint8Array(plane.buffer,plane.byteOffset,plane.byteLength);};
 const decodeNext=async(meta:DecodedAudioMetadata):Promise<boolean>=>{
  for(;;){
   signal.throwIfAborted();if(index>=packets.length)return false;const packet=packets[index++]!;
   if(packet.data.length>resources.budget.maxBufferBytes)throw new ExecutionError('resource-budget','MP3 packet exceeds the buffer budget');
   let frame;try{frame=decoder!.decode(packet.data.slice());}catch(error){if(error instanceof Mp3Error)throw new ExecutionError('invalid-data',error.message);throw error;}
   if(!frame)continue;
   if(frame.sampleRate!==meta.sampleRate||frame.channels!==meta.channels)unsupported('FLV MP3 stream parameters changed');
   const count=frame.samples;let planes:Uint8Array[];
   if(sampleFormat==='s16')planes=[asBytes(convertFloatPlanarToS16(frame.planes.map(plane=>plane as Float32Array),count,'aarch64'))];
   else planes=frame.planes.map(plane=>asBytes(plane.slice(0,count)));
   release=resources.reserveExternalMemory(count*meta.channels*width);
   held={sampleRate:meta.sampleRate,channels:meta.channels,channelLayout:meta.channelLayout,sampleFormat,samples:count,planes,pts:{value:position,timeBase:meta.timeBase}};
   return true;
  }
 };
 const next=async():Promise<IteratorResult<AudioFrameData>>=>{
  if(closed)return {done:true,value:undefined};
  const meta=await prepare();if(held&&at===held.samples)drop();
  if(!held&&!await decodeNext(meta)){closed=true;return {done:true,value:undefined};}
  const frame=held!,packed=sampleFormat==='s16',count=Math.min(frame.samples-at,Math.floor(resources.budget.maxBufferBytes/(frame.channels*Math.max(width,options.maxBytesPerSample??1))));
  if(count<1)throw new ExecutionError('resource-budget','MP3 converted sample exceeds the buffer budget');
  const planes=packed?[frame.planes[0]!.subarray(at*2*frame.channels,(at+count)*2*frame.channels)]:frame.planes.map(plane=>plane.subarray(at*width,(at+count)*width));
  const out={...frame,samples:count,planes,pts:{value:position,timeBase:meta.timeBase}};at+=count;position+=BigInt(count);return {done:false,value:out};
 };
 const close=async()=>{closed=true;drop();};
 return {[Symbol.asyncIterator](){return this;},get metadata(){return metadata;},prepare,next,close,async return(){await close();return {done:true,value:undefined};},async throw(reason?:unknown){await close();throw reason;}};
}
