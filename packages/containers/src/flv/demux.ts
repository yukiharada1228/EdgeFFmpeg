// SPDX-License-Identifier: LGPL-2.1-or-later
// FLV demuxer: a port of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavformat/flvdec.c for the
// classic (non-enhanced) subset: flv_probe, flv_read_header, flv_read_metabody with amf_get_string and amf_parse_object
// (the onMetaData numbers, booleans and strings that reach s->metadata, duration, videodatarate/audiodatarate and
// framerate), create_stream, flv_same_audio_codec/flv_set_audio_codec for AAC, MP3, PCM (little-endian host) and
// PCM_LE, flv_set_video_codec for H.264, and flv_read_packet's tag walk (the AVC/AAC sequence headers as extradata, the
// sign-extended composition time, skipped empty tags and video info frames, the previous-tag-size check). Over an
// in-memory file it yields the streams in creation order and every packet flv_read_packet returns. Enhanced FLV
// (FourCC codecs, multitrack, ModEx), other codecs, script-data streams, codec or parameter changes, repeated sequence
// headers, concatenated files, resynchronisation and truncated tags are refused by name (FlvDemuxError 'unsupported'),
// never approximated. Copyright (c) 2003 The FFmpeg Project. See ../../NOTICE-FLV.
import {OggDict} from '../ogg/dict.js';

export class FlvDemuxError extends Error {
  constructor(readonly code:'invalid-data'|'unsupported'|'resource-limit',message:string){super(message);this.name='FlvDemuxError';}
}
const unsupported=(message:string):never=>{throw new FlvDemuxError('unsupported',message);};

const TAG_AUDIO=8,TAG_VIDEO=9,TAG_META=0x12;
const AMF_NUMBER=0x00,AMF_BOOL=0x01,AMF_STRING=0x02,AMF_OBJECT=0x03,AMF_NULL=0x05,AMF_UNDEFINED=0x06,AMF_MIXEDARRAY=0x08,AMF_END_OF_OBJECT=0x09,AMF_ARRAY=0x0a,AMF_DATE=0x0b,AMF_UNSUPPORTED=0x0d;
const MAX_DEPTH=16;
/** onMetaData keys amf_parse_object consumes without storing them in s->metadata (dump_full_metadata off). */
const CONSUMED_KEYS=new Set(['duration','filesize','width','height','videodatarate','framerate','videocodecid','audiodatarate','audiosamplerate','audiosamplesize','stereo','audiocodecid','datastream']);

export type FlvCodec='h264'|'flv1'|'aac'|'mp3'|'pcm_s16le'|'pcm_u8'|'adpcm_swf';
/** One AVStream as create_stream and the tag walk leave its codec parameters. */
export interface FlvDemuxStream {
  readonly index:number;readonly kind:'video'|'audio';readonly codec:FlvCodec;
  /** The AVC/AAC sequence header (ff_get_extradata), with the Omnia A/XE workaround applied. */
  extradata:Uint8Array|null;
  /** codecpar->bit_rate from onMetaData's videodatarate/audiodatarate at creation (0 without). */
  readonly bitRate:bigint;
  /** st->avg_frame_rate from onMetaData's framerate (av_d2q(framerate, 1000)), {0,1} without. */
  avgFrameRate:{num:bigint;den:bigint};
  /** Audio: sample_rate, channel count and bits_per_coded_sample from the first tag's flags. */
  readonly sampleRate:number;readonly channels:number;readonly bitsPerCodedSample:number;
  /** An AudioPacketTypeMultichannelConfig tag's channel order, count and (native order) FLV channel mask. */
  multichannel?:{readonly order:number;readonly channels:number;readonly mask:number|null};
}
/** One packet as flv_read_packet returns it (before demux.c's parsers and timestamp filling). */
export interface FlvRawPacket {
  readonly streamIndex:number;readonly data:Uint8Array;readonly dts:bigint;readonly pts:bigint;readonly pos:bigint;
  /** AV_PKT_FLAG_KEY as flv_read_packet sets it (audio, or a video key frame). */
  readonly key:boolean;
  /** The FLV frame type nibble of a video tag (1 key, 2 inter, 3 disposable). */
  readonly frameType:number;
}
export interface FlvFile {
  readonly streams:readonly FlvDemuxStream[];readonly packets:readonly FlvRawPacket[];
  /** The FLV header flags (FLV_HEADER_FLAG_HASVIDEO 1, FLV_HEADER_FLAG_HASAUDIO 4). */
  readonly headerFlags:number;
  /** s->metadata (byte strings) in av_dict order. */
  readonly metadata:readonly {readonly key:string;readonly value:string}[];
  /** s->duration in AV_TIME_BASE units from onMetaData (null without one). */
  readonly duration:bigint|null;
  /** Warnings flv_read_packet logs (negative composition times). */
  readonly warnings:readonly string[];
  readonly size:bigint;
  /**
   * Empty packets flv_read_packet returns for stream index 0 (after an AudioPacketTypeMultichannelConfig tag), each as the
   * number of packets returned before it.
   */
  readonly emptyPackets:readonly number[];
}
export interface FlvDemuxOptions {readonly maxPackets:number;readonly signal?:AbortSignal}

/** flv_probe over the probe buffer: "FLV", version < 5, a zero reserved byte and a data offset above 8 within the buffer. */
export function flvProbeScore(buffer:Uint8Array):number{
  if(buffer.length<9)return 0;
  const offset=((buffer[5]!<<24)|(buffer[6]!<<16)|(buffer[7]!<<8)|buffer[8]!)>>>0;
  if(buffer[0]===0x46&&buffer[1]===0x4c&&buffer[2]===0x56&&buffer[3]!<5&&buffer[5]===0&&offset+100<buffer.length&&offset>8){
    // live_flv answers instead when "NGINX RTMP" is at offset + 40.
    const live=String.fromCharCode(...buffer.subarray(offset+40,offset+50))==='NGINX RTMP';
    return live?0:100;
  }
  return 0;
}
/** live_flv_probe: the same header with "NGINX RTMP" at offset + 40. */
export function liveFlvProbeScore(buffer:Uint8Array):number{
  if(buffer.length<9)return 0;
  const offset=((buffer[5]!<<24)|(buffer[6]!<<16)|(buffer[7]!<<8)|buffer[8]!)>>>0;
  return buffer[0]===0x46&&buffer[1]===0x4c&&buffer[2]===0x56&&buffer[3]!<5&&buffer[5]===0&&offset+100<buffer.length&&offset>8&&String.fromCharCode(...buffer.subarray(offset+40,offset+50))==='NGINX RTMP'?100:0;
}

/** av_d2q (libavutil/rational.c) with its INT_MAX retry. */
export function flvD2q(value:number,max:number):{num:bigint;den:bigint}{
  if(Number.isNaN(value))return {num:0n,den:0n};
  if(Math.abs(value)>2147483647+3)return {num:value<0?-1n:1n,den:0n};
  const view=new DataView(new ArrayBuffer(8));view.setFloat64(0,value);
  const biased=(view.getUint32(0)>>>20)&2047;
  // frexp's exponent minus one is the unbiased exponent for normal numbers (subnormals clamp to 0 either way).
  const exponent=Math.max(biased?biased-1023:0,0),den=1n<<BigInt(62-exponent),num=BigInt(Math.floor(value*Number(den)+0.5));
  let result=reduce(num,den,BigInt(max));
  if((!result.num||!result.den)&&value&&max>0&&max<2147483647)result=reduce(num,den,2147483647n);
  return result;
}
/** av_reduce. */
function reduce(num:bigint,den:bigint,max:bigint):{num:bigint;den:bigint}{
  let sign=false;
  if(num<0n){num=-num;sign=!sign;}if(den<0n){den=-den;sign=!sign;}
  const gcd=(a:bigint,b:bigint):bigint=>{while(b){[a,b]=[b,a%b];}return a;};
  const g=gcd(num,den);if(g){num/=g;den/=g;}
  let a0n=0n,a0d=1n,a1n=1n,a1d=0n;
  if(num<=max&&den<=max){a1n=num;a1d=den;den=0n;}
  while(den){
    const x=num/den,next=num-den*x,a2n=x*a1n+a0n,a2d=x*a1d+a0d;
    if(a2n>max||a2d>max){
      let xx=x;if(a1n)xx=(max-a0n)/a1n;if(a1d){const y=(max-a0d)/a1d;if(y<xx)xx=y;}
      if(den*(2n*xx*a1d+a0d)>num*a1d){a1n=xx*a1n+a0n;a1d=xx*a1d+a0d;}
      break;
    }
    a0n=a1n;a0d=a1d;a1n=a2n;a1d=a2d;num=den;den=next;
  }
  return {num:sign?-a1n:a1n,den:a1d};
}
/** snprintf("%.f", value): the exact binary value rounded half to even, with "-0", "nan" and "inf" as glibc/Apple libc print. */
export function formatAmfNumber(value:number):string{
  if(Number.isNaN(value))return value<0||Object.is(value,-NaN)?'nan':'nan';
  if(!Number.isFinite(value))return value<0?'-inf':'inf';
  const negative=value<0||Object.is(value,-0),magnitude=Math.abs(value);
  let integer=BigInt(Math.floor(magnitude));
  const fraction=magnitude-Math.floor(magnitude);
  if(fraction>0.5||fraction===0.5&&integer%2n===1n)integer+=1n;
  return (negative?'-':'')+integer.toString();
}

/** The demuxer over the whole file: streams in creation order and every packet flv_read_packet returns. */
export function demuxFlv(bytes:Uint8Array,options:FlvDemuxOptions):FlvFile{
  const size=bytes.length;
  const rb8=(at:number)=>at<size?bytes[at]!:0;
  const rb16=(at:number)=>(rb8(at)<<8)|rb8(at+1);
  const rb24=(at:number)=>(rb8(at)<<16)|(rb8(at+1)<<8)|rb8(at+2);
  const rb32=(at:number)=>((rb8(at)<<24)|(rb8(at+1)<<16)|(rb8(at+2)<<8)|rb8(at+3))>>>0;
  if(size<13||bytes[0]!==0x46||bytes[1]!==0x4c||bytes[2]!==0x56)throw new FlvDemuxError('invalid-data','Not an FLV file');
  // flv_read_header: the flags byte, the data offset and PreviousTagSize0.
  const headerFlags=rb8(4),offset=rb32(5);
  if(offset>=size)unsupported('An FLV data offset past the end of the file is not implemented');
  if(rb32(offset))unsupported('An FLV file whose first PreviousTagSize0 is not 0 is not implemented');
  const streams:FlvDemuxStream[]=[],packets:FlvRawPacket[]=[],warnings:string[]=[],metadata=new OggDict(),emptyPackets:number[]=[];
  let duration:bigint|null=null,videoBitRate=0n,audioBitRate=0n,framerate={num:0n,den:1n},sumTagSize=0n,wrongDts=false;
  let lastSampleRate=0,lastChannels=0;
  const createStream=(kind:'video'|'audio',codec:FlvCodec,audio:{sampleRate:number;channels:number;bits:number}|null):FlvDemuxStream=>{
    const stream:FlvDemuxStream={index:streams.length,kind,codec,extradata:null,bitRate:kind==='audio'?audioBitRate:videoBitRate,avgFrameRate:kind==='video'?{...framerate}:{num:0n,den:1n},sampleRate:audio?.sampleRate??0,channels:audio?.channels??0,bitsPerCodedSample:audio?.bits??0};
    streams.push(stream);
    return stream;
  };

  /** amf_get_string into a buffer of `limit` bytes: the string, or null where it fails (too long or short). */
  const amfString=(at:{p:number},limit:number):string|null=>{
    const length=rb16(at.p);at.p+=2;
    if(length>=limit){at.p+=length;return null;}
    if(at.p+length>size){at.p=size;return null;}
    let text='';for(let i=0;i<length;i++)text+=String.fromCharCode(bytes[at.p+i]!);
    at.p+=length;return text;
  };
  /** amf_parse_object; false where it returns an error (the metadata body is then skipped). */
  const parseObject=(at:{p:number},key:string|null,maxPos:number,depth:number,video:FlvDemuxStream|undefined):boolean=>{
    if(depth>MAX_DEPTH)unsupported('FLV metadata nested deeper than 16 levels is not implemented');
    if(at.p>=size)unsupported('FLV metadata that reaches the end of the file is not implemented');
    const type=rb8(at.p++);let number=0,text='';
    switch(type){
      case AMF_NUMBER:number=new DataView(bytes.buffer,bytes.byteOffset+at.p,8).getFloat64(0,false);at.p+=8;break;
      case AMF_BOOL:number=rb8(at.p++);break;
      case AMF_STRING:{const value=amfString(at,1024);if(value===null)unsupported('FLV metadata strings of 1024 bytes or more (amf_get_string failures) are not implemented');text=value!;break;}
      case AMF_OBJECT:
        while(at.p<maxPos-2){const name=amfString(at,1024);if(name===null)unsupported('FLV metadata keys of 1024 bytes or more are not implemented');if(!name)break;if(!parseObject(at,name,maxPos,depth+1,video))return false;}
        if(rb8(at.p++)!==AMF_END_OF_OBJECT)unsupported('FLV metadata objects without AMF_END_OF_OBJECT are not implemented');
        break;
      case AMF_NULL:case AMF_UNDEFINED:case AMF_UNSUPPORTED:break;
      case AMF_MIXEDARRAY:
        at.p+=4;
        while(at.p<maxPos-2){const name=amfString(at,1024);if(name===null)unsupported('FLV metadata keys of 1024 bytes or more are not implemented');if(!name)break;if(!parseObject(at,name,maxPos,depth+1,video))return false;}
        if(rb8(at.p++)!==AMF_END_OF_OBJECT)unsupported('FLV metadata mixed arrays without AMF_END_OF_OBJECT are not implemented');
        break;
      case AMF_ARRAY:{
        const length=rb32(at.p);at.p+=4;
        for(let i=0;i<length&&at.p<maxPos-1;i++)if(!parseObject(at,null,maxPos,depth+1,video))return false;
        break;
      }
      case AMF_DATE:unsupported('AMF date values in FLV metadata are not implemented');break;
      default:unsupported(`Unsupported AMF type ${type} in FLV metadata (amf_parse_object fails on it) is not implemented`);
    }
    if(key!==null){
      if(depth===1&&(type===AMF_NUMBER||type===AMF_BOOL)){
        if(key==='duration')duration=BigInt(Math.trunc(number*1000000));
        else if(key==='videodatarate'&&0<=Math.trunc(number*1024.0)){videoBitRate=BigInt(Math.trunc(number*1024.0));}
        else if(key==='audiodatarate'&&0<=Math.trunc(number*1024.0)){audioBitRate=BigInt(Math.trunc(number*1024.0));}
        else if(key==='framerate'){framerate=flvD2q(number,1000);if(video)video.avgFrameRate={...framerate};}
      }
      if(depth===1&&type===AMF_STRING){
        if(key==='encoder'&&/^Open Broadcaster Software v0\.\d/.test(text))unsupported('FLV files from Open Broadcaster Software v0 (broken tag sizes) are not implemented');
        if(key==='metadatacreator'&&(text==='MEGA'||text.startsWith('FlixEngine')))unsupported('FLV files with broken tag sizes (metadatacreator MEGA or FlixEngine) are not implemented');
      }
      if(CONSUMED_KEYS.has(key))return true;
      if(type===AMF_BOOL)metadata.set(key,number>0?'true':'false');
      else if(type===AMF_NUMBER)metadata.set(key,formatAmfNumber(number));
      else if(type===AMF_STRING)metadata.set(key,text);
    }
    return true;
  };

  let pos=offset+4;
  while(pos<size){
    options.signal?.throwIfAborted();
    if(pos+11>size)unsupported('A truncated FLV tag header at the end of the file is not implemented');
    const type=rb8(pos)&0x1f,tagSize=rb24(pos+1);
    if(rb8(pos)&0xe0)unsupported('FLV tags with the reserved or filter bits set are not implemented');
    const dts=BigInt(rb24(pos+4)|0)|(BigInt(rb8(pos+7))<<24n);
    sumTagSize+=BigInt(tagSize)+11n;
    const body=pos+11,next=body+tagSize;
    if(next+4>size)unsupported('A truncated FLV tag at the end of the file is not implemented');
    // The previous-tag-size check after each tag (flv_read_packet's "leave").
    const last=rb32(next);
    if(last!==tagSize+11&&last!==tagSize+10&&(last!==tagSize||!last)&&BigInt(last)!==sumTagSize)unsupported(`FLV packet size mismatch (${last} ${tagSize+11}): resynchronisation is not implemented`);
    const advance=()=>{pos=next+4;};
    if(tagSize===0){advance();continue;}
    if(type===TAG_META){
      if(tagSize>13+1+4){
        // flv_read_metabody: the first object must be a string naming the event.
        const at={p:body};
        if(rb8(at.p++)!==AMF_STRING)unsupported('FLV script data tags not starting with a string (TYPE_UNKNOWN data streams) are not implemented');
        const name=amfString(at,32);
        if(name===null)unsupported('FLV script data tags with long event names (TYPE_UNKNOWN data streams) are not implemented');
        if(name==='onTextData'||name==='onCaption')unsupported(`FLV ${name} subtitle tags are not implemented`);
        if(name==='onCaptionInfo')unsupported('FLV onCaptionInfo tags are not implemented');
        if(name!=='onMetaData'&&name!=='onCuePoint'&&name!=='|RtmpSampleAccess')unsupported(`FLV script data ${JSON.stringify(name)} (a data stream) is not implemented`);
        if(dts!==0n)unsupported('FLV onMetaData tags with a nonzero timestamp (subtitle stream packets) are not implemented');
        const video=streams.find(stream=>stream.kind==='video');
        if(!parseObject(at,name,next,0,video))unsupported('FLV metadata amf_parse_object fails on is not implemented');
        advance();continue;
      }
      unsupported('Short FLV script data tags (subtitle stream packets) are not implemented');
    }
    if(type!==TAG_AUDIO&&type!==TAG_VIDEO){advance();continue;}
    let p=body,remaining=tagSize;
    const flags=rb8(p++);remaining--;
    let stream:FlvDemuxStream|undefined;
    if(type===TAG_AUDIO){
      if((flags&0xf0)===0x90){
        // The one enhanced audio tag the classic muxer writes: AudioPacketTypeMultichannelConfig for an AAC stream ('mp4a',
        // track 0). It only sets codecpar->ch_layout, which find_stream_info's AAC decoder replaces; no packet is returned.
        const packetType=flags&0x0f,fourcc=String.fromCharCode(rb8(p),rb8(p+1),rb8(p+2),rb8(p+3));
        const aac=streams.find(s=>s.kind==='audio');
        if(packetType!==4||fourcc!=='mp4a'||!aac||aac.codec!=='aac')unsupported('Enhanced FLV audio (FourCC codecs, ModEx and multitrack audio) is not implemented');
        const order=rb8(p+4),count=rb8(p+5),bodySize=4+2+(order===1?4:order===2?count:0);
        if(remaining!==bodySize)unsupported('FLV multichannel configuration tags with a track size mismatch are not implemented');
        aac!.multichannel={order,channels:count,mask:order===1?rb32(p+6):null};
        // The tag returns 0 from flv_read_packet without filling the packet: an empty packet for stream index 0.
        emptyPackets.push(packets.length);
        advance();continue;
      }
      const channels=(flags&1)?2:1,sampleRate=44100<<((flags&0x0c)>>2)>>3,bits=(flags&2)?16:8,codecId=flags&0xf0;
      let codec:FlvCodec;
      switch(codecId){
        case 0x00:case 0x30:codec=bits===8?'pcm_u8':'pcm_s16le';break;
        case 0x20:codec='mp3';break;
        case 0x10:codec='adpcm_swf';break;
        case 0xa0:codec='aac';break;
        default:return unsupported(`FLV audio codec id ${codecId>>4} is not implemented (only PCM, ADPCM, MP3 and AAC)`);
      }
      stream=streams.find(s=>s.kind==='audio');
      if(stream){
        // flv_same_audio_codec: a different codec (or sample size) would create a second audio stream.
        if(stream.codec!==codec||stream.bitsPerCodedSample!==bits)unsupported('FLV audio whose codec or sample size changes mid-stream (a second audio stream) is not implemented');
        if(sampleRate!==lastSampleRate||channels!==lastChannels)unsupported('FLV audio whose sample rate or channel flags change mid-stream (parameter change side data) is not implemented');
      }else{
        stream=createStream('audio',codec,{sampleRate,channels,bits});
        lastSampleRate=sampleRate;lastChannels=channels;
      }
    }else{
      if(flags&0x80)unsupported('Enhanced FLV video (HEVC, AV1, VP9 and other FourCC codecs, multitrack video) is not implemented');
      const frameType=flags&0x70;
      if(frameType===0x50){advance();continue;}
      const codecId=flags&0x0f;
      // flv_set_video_codec: FLV_CODECID_H263 (2) is AV_CODEC_ID_FLV1 (Sorenson Spark), FLV_CODECID_H264 (7) H.264.
      if(codecId!==7&&codecId!==2)unsupported(`FLV video codec id ${codecId} is not implemented (only H.264 and Sorenson H.263; VP6, screen video and RealH263 are out of scope)`);
      const codec:FlvCodec=codecId===2?'flv1':'h264';
      stream=streams.find(s=>s.kind==='video');
      // flv_same_video_codec: another codec id would be a codec change (a new stream or parameter side data).
      if(stream&&stream.codec!==codec)unsupported('FLV video whose codec changes mid-stream is not implemented');
      stream??=createStream('video',codec,null);
    }
    if(remaining<=0){advance();continue;}
    let cts=0n,hasCts=false,packetType=1;
    if(stream.codec==='aac'||stream.codec==='h264'){
      packetType=rb8(p++);remaining--;
      if(remaining<0)unsupported('Truncated FLV AVC/AAC packets are not implemented');
      if(stream.codec==='h264'){
        if(remaining<3)unsupported('FLV AVC packets shorter than their composition time are not implemented');
        cts=BigInt(((rb24(p)+0xff800000)^0xff800000)|0);p+=3;remaining-=3;hasCts=true;
      }
      if(packetType===0){
        if(stream.extradata)unsupported('Repeated FLV sequence headers (new extradata side data) are not implemented');
        if(remaining>0){
          let extradata=bytes.slice(p,p+remaining);
          // Workaround for buggy Omnia A/XE encoder.
          const encoder=metadata.get('Encoder');
          if(stream.codec==='aac'&&encoder==='Omnia A/XE')extradata=extradata.slice(0,2);
          stream.extradata=extradata;
        }
        advance();continue;
      }
    }
    if(remaining<=0){advance();continue;}
    let pts=dts;
    if(hasCts){
      pts=dts+cts;
      if(cts<0n){if(!wrongDts)warnings.push('Negative cts, previous timestamps might be wrong.');wrongDts=true;}
      else if((dts>pts?dts-pts:pts-dts)>1000n*60n*15n)unsupported('FLV packets whose composition time exceeds 15 minutes (invalid timestamps) are not implemented');
    }
    if(packets.length>=options.maxPackets)throw new FlvDemuxError('resource-limit','FLV packet count exceeds the budget');
    const frameType=type===TAG_VIDEO?(flags&0x70)>>4:0;
    packets.push({streamIndex:stream.index,data:bytes.subarray(p,p+remaining),dts,pts,pos:BigInt(pos),key:type===TAG_AUDIO||frameType===1,frameType});
    advance();
  }
  return {streams,packets,headerFlags,metadata:metadata.entries.map(entry=>({...entry})),duration,warnings,size:BigInt(size),emptyPackets};
}
