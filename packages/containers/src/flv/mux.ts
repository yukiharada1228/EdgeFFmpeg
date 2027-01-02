// SPDX-License-Identifier: LGPL-2.1-or-later
// FLV muxer: a port of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavformat/flvenc.c for the
// classic (non-enhanced) subset with the default flvflags: one H.264 or FLV1 (Sorenson H.263, flags byte only) video
// stream and one AAC, MP3, pcm_s16le or pcm_u8 audio stream (get_audio_flags, put_amf_string/put_amf_double/put_amf_bool, put_timestamp, put_eos_tag, write_metadata's
// onMetaData mixed array with the input metadata, flv_write_codec_header's AVC and AAC sequence headers, flv_init,
// flv_write_header, flv_write_packet and flv_write_trailer's AVC end-of-sequence tags with the duration and filesize
// backfill of a seekable output). The muxer does no I/O: it returns the bytes each call writes. Because the trailer's
// backfill needs the final duration and file size before the header is written sequentially, a first pass with
// `final: null` measures them and a second pass writes the header with them. Copyright (c) 2003 The FFmpeg Project.
// See ../../NOTICE-FLV.

/** A muxer failure with the av_log text and the ffmpeg exit status of its AVERROR (EINVAL 234, INVALIDDATA 183). */
export class FlvMuxError extends Error {constructor(message:string,readonly exitCode:number,readonly phase:'init'|'packet',readonly logged:readonly string[]=[]){super(message);this.name='FlvMuxError';}}
export const FLV_EINVAL_EXIT=234,FLV_INVALIDDATA_EXIT=183;

/** One output stream as flv_init and write_metadata see its AVStream and AVCodecParameters. */
export interface FlvMuxStream {
  readonly kind:'video'|'audio';
  readonly codec:'h264'|'flv1'|'aac'|'mp3'|'pcm_s16le'|'pcm_u8'|'adpcm_swf';
  /** codecpar->extradata: the avcC record for H.264, the AudioSpecificConfig for AAC; null for FLV1, MP3 and PCM. */
  readonly extradata:Uint8Array|null;
  /** codecpar->bit_rate (videodatarate / audiodatarate are bit_rate / 1024.0). */
  readonly bitRate:bigint;
  /** Video codecpar->width and height. */
  readonly width?:number;readonly height?:number;
  /** st->avg_frame_rate (framerate is written when both terms are nonzero). */
  readonly avgFrameRate?:{readonly num:bigint;readonly den:bigint}|null;
  /** Audio codecpar->sample_rate and channel count (1 or 2: the mono and stereo layouts need no multichannel tag). */
  readonly sampleRate?:number;readonly channels?:number;
  /**
   * The AV_CHANNEL_ORDER_NATIVE mask of codecpar->ch_layout. A layout other than mono (0x4) or stereo (0x3) gets
   * flv_write_multichannel_header's AudioPacketTypeMultichannelConfig tag, which is in scope for AAC only (the PCM and
   * MP3 branches of write_codec_fourcc assert).
   */
  readonly channelMask?:bigint;
  /** codecpar->frame_size (AAC: 1024 once a decoder ran, 0 when find_stream_info decoded nothing); only the caller's
   * duration guesses read it. */
  readonly frameSize?:number;
}
export interface FlvMuxOptions {
  /** s->metadata after the CLI's copy and libavformat/mux.c's encoder tag, as byte strings in av_dict order. */
  readonly metadata:readonly {readonly key:string;readonly value:string}[];
  /** The values flv_write_trailer backfills (flv->duration in ms and the final avio_tell), from a measuring pass; null to measure. */
  readonly final:{readonly duration:bigint;readonly fileSize:bigint}|null;
  /** The implemented flvflags: FLV_NO_SEQUENCE_END, FLV_NO_METADATA and FLV_NO_DURATION_FILESIZE (default all false). */
  readonly flags?:{readonly noSequenceEnd:boolean;readonly noMetadata:boolean;readonly noDurationFilesize:boolean};
}

const TAG_AUDIO=0x08,TAG_VIDEO=0x09,TAG_META=0x12;
const AMF_NUMBER=0x00,AMF_BOOL=0x01,AMF_STRING=0x02,AMF_MIXEDARRAY=0x08,AMF_END_OF_OBJECT=0x09;
const FLV_FRAME_KEY=0x10,FLV_FRAME_INTER=0x20,FLV_CODECID_H263=2,FLV_CODECID_H264=7;
/** ff_codec_get_tag(flv_video_codec_ids, ...) for the scoped video codecs. */
const videoTag=(codec:FlvMuxStream['codec'])=>codec==='flv1'?FLV_CODECID_H263:FLV_CODECID_H264;
/** The ff_codec_get_tag(flv_audio_codec_ids, ...) codec tags (codecpar->codec_tag after init_muxer). */
const AUDIO_TAGS:Readonly<Record<string,number>>={mp3:2,pcm_u8:0,pcm_s16le:3,aac:10,adpcm_swf:1};
/** Metadata keys write_metadata skips (exact strcmp). */
const RESERVED_KEYS=new Set(['width','height','videodatarate','framerate','videocodecid','audiodatarate','audiosamplerate','audiosamplesize','stereo','audiocodecid','duration','onMetaData','datasize','lasttimestamp','totalframes','hasAudio','hasVideo','hasCuePoints','hasMetadata','hasKeyframes']);
const MAX_UINT16=0xffff;

/** get_audio_flags for the scoped codecs, or the av_log message of its failure. */
export function flvAudioFlags(stream:Pick<FlvMuxStream,'codec'|'sampleRate'|'channels'>):number|string{
  if(stream.codec==='aac')return 0xa0|0x0c|0x02|0x01;
  let flags=stream.codec==='pcm_s16le'?0x02:0;// bits_per_coded_sample 16 only for s16le among the scoped codecs
  const rate=stream.sampleRate??0;
  switch(rate){
    case 48000:if(stream.codec==='mp3'){flags|=0x0c;break;}return `FLV does not support sample rate ${rate}, choose from (44100, 22050, 11025)`;
    case 44100:flags|=0x0c;break;
    case 22050:flags|=0x08;break;
    case 11025:flags|=0x04;break;
    case 16000:case 8000:case 5512:if(stream.codec!=='mp3')break;return `FLV does not support sample rate ${rate}, choose from (44100, 22050, 11025)`;
    default:return `FLV does not support sample rate ${rate}, choose from (44100, 22050, 11025)`;
  }
  if((stream.channels??0)>1)flags|=0x01;
  switch(stream.codec){
    case 'mp3':flags|=0x20|0x02;break;
    case 'pcm_u8':flags|=0x00;break;
    case 'pcm_s16le':flags|=0x30|0x02;break;
    // FLV_CODECID_ADPCM | FLV_SAMPLESSIZE_16BIT (bits_per_coded_sample 4 leaves the 8-bit flag, which this ORs over).
    case 'adpcm_swf':flags|=0x10|0x02;break;
  }
  return flags;
}

/** av_channel_layout_compare against AV_CHANNEL_LAYOUT_MONO and AV_CHANNEL_LAYOUT_STEREO both differ. */
function flvMultichannel(stream:Pick<FlvMuxStream,'channels'|'channelMask'>):boolean{
  const mask=stream.channelMask??(stream.channels===1?0x4n:stream.channels===2?0x3n:0n);
  return !(stream.channels===1&&mask===0x4n||stream.channels===2&&mask===0x3n);
}
/** A growable big-endian byte writer (the AVIOContext subset the muxer uses). */
class Bytes {
  private buf=new Uint8Array(256);length=0;
  private ensure(extra:number){if(this.length+extra<=this.buf.length)return;let size=this.buf.length*2;while(size<this.length+extra)size*=2;const next=new Uint8Array(size);next.set(this.buf.subarray(0,this.length));this.buf=next;}
  w8(v:number){this.ensure(1);this.buf[this.length++]=v&0xff;}
  wb16(v:number){this.w8(v>>>8);this.w8(v);}
  wb24(v:number){this.w8(v>>>16);this.w8(v>>>8);this.w8(v);}
  wb32(v:number){this.w8(v>>>24);this.w8(v>>>16);this.w8(v>>>8);this.w8(v);}
  write(data:Uint8Array){this.ensure(data.length);this.buf.set(data,this.length);this.length+=data.length;}
  at(offset:number,fn:(bytes:Bytes)=>void){const saved=this.length;this.length=offset;fn(this);this.length=Math.max(saved,this.length);}
  take():Uint8Array{const out=this.buf.slice(0,this.length);this.length=0;return out;}
}
/** put_amf_string: a 16-bit length (strlen truncated to 16 bits by avio_wb16) and the C string bytes. */
function putAmfString(out:Bytes,text:string){
  const end=text.indexOf('\0'),str=end<0?text:text.slice(0,end);
  out.wb16(str.length&MAX_UINT16);
  for(let i=0;i<str.length;i++)out.w8(str.charCodeAt(i));
}
/** put_amf_double: AMF_DATA_TYPE_NUMBER and the IEEE 754 double. */
function putAmfDouble(out:Bytes,value:number){
  out.w8(AMF_NUMBER);const bytes=new Uint8Array(8);new DataView(bytes.buffer).setFloat64(0,value,false);out.write(bytes);
}
function putAmfBool(out:Bytes,value:boolean){out.w8(AMF_BOOL);out.w8(value?1:0);}
/** put_timestamp: 24 low bits, then bits 24..30 (the signed 32-bit FLV timestamp). */
function putTimestamp(out:Bytes,ts:bigint){const value=BigInt.asUintN(64,ts);out.wb24(Number(value&0xffffffn));out.w8(Number((value>>24n)&0x7fn));}

/** The pinned flv muxer with the default flvflags for the scoped classic codecs. */
export class FlvMuxer {
  readonly #streams:readonly FlvMuxStream[];
  readonly #metadata:FlvMuxOptions['metadata'];
  readonly #final:FlvMuxOptions['final'];
  readonly #flags:NonNullable<FlvMuxOptions['flags']>;
  readonly #videoIndex:number;readonly #audioIndex:number;
  readonly #lastTs:bigint[];
  readonly #written:number[];
  #framerate=0;
  #delay:bigint|null=null;
  #duration=0n;
  #bytes=0n;
  /** The av_log warnings the muxer logged while continuing, in order. */
  readonly warnings:string[]=[];

  /** flv_init (after init_muxer's codec tags): one video and one audio stream of the scoped codecs. */
  constructor(streams:readonly FlvMuxStream[],options:FlvMuxOptions){
    if(!streams.length)throw new FlvMuxError('No streams to mux were specified',FLV_EINVAL_EXIT,'init');
    this.#streams=streams;this.#metadata=options.metadata;this.#final=options.final;this.#flags=options.flags??{noSequenceEnd:false,noMetadata:false,noDurationFilesize:false};
    let video=-1,audio=-1;
    for(const [index,stream] of streams.entries()){
      if(stream.kind==='video'){
        if(video>=0)throw new RangeError('Only one FLV video stream is in scope (a second is an enhanced multitrack stream)');
        if(stream.codec!=='h264'&&stream.codec!=='flv1')throw new RangeError('Invalid FLV video codec');
        if(stream.avgFrameRate&&stream.avgFrameRate.den&&stream.avgFrameRate.num)this.#framerate=Number(stream.avgFrameRate.num)/Number(stream.avgFrameRate.den);
        if(stream.codec==='h264'&&(!stream.extradata||stream.extradata.length<=6||stream.extradata[0]!==1))throw new RangeError('FLV H.264 requires an avcC record (AVCDecoderConfigurationRecord) as extradata');
        if(stream.codec==='flv1'&&stream.extradata?.length)throw new RangeError('FLV1 video extradata (a codec header flv_write_codec_header does not write) is not in scope');
        video=index;
      }else{
        if(audio>=0)throw new RangeError('Only one FLV audio stream is in scope (a second is an enhanced multitrack stream)');
        if(!Object.hasOwn(AUDIO_TAGS,stream.codec))throw new RangeError('Invalid FLV audio codec');
        if(!Number.isInteger(stream.channels)||stream.channels!<1||stream.channels!>255)throw new RangeError('Invalid FLV audio channel count');
        if(flvMultichannel(stream)&&(stream.codec!=='aac'||!stream.channelMask))throw new RangeError('An FLV multichannel configuration tag is in scope for AAC with a native-order layout only');
        if(stream.codec==='aac'&&!stream.extradata?.length)throw new RangeError('FLV AAC requires an AudioSpecificConfig as extradata');
        const flags=flvAudioFlags(stream);
        if(typeof flags==='string')throw new FlvMuxError(`Audio codec ${stream.codec} not compatible with flv`,FLV_ENOSYS_EXIT,'init',[flags]);
        audio=index;
      }
    }
    for(const entry of options.metadata)if(entry.key.length>MAX_UINT16||entry.value.length>MAX_UINT16)throw new RangeError('FLV metadata strings longer than 65535 bytes are not in scope');
    this.#videoIndex=video;this.#audioIndex=audio;
    this.#lastTs=streams.map(()=>-1n);this.#written=streams.map(()=>0);
  }
  /** Total bytes written so far (avio_tell). */
  get bytes():bigint{return this.#bytes;}
  /** flv->duration in ms. */
  get duration():bigint{return this.#duration;}
  #emit(out:Bytes):Uint8Array{const bytes=out.take();this.#bytes+=BigInt(bytes.length);return bytes;}

  /** flv_write_header: the FLV header, the onMetaData tag and the AVC/AAC sequence headers. */
  header():Uint8Array{
    const out=new Bytes();
    out.write(Uint8Array.of(0x46,0x4c,0x56,1));
    out.w8((this.#audioIndex>=0?4:0)+(this.#videoIndex>=0?1:0));
    out.wb32(9);out.wb32(0);
    if(!this.#flags.noMetadata)this.#writeMetadata(out);
    for(const stream of this.#streams){
      if(stream.codec!=='h264'&&stream.codec!=='aac')continue;
      const start=out.length;
      out.w8(stream.kind==='video'?TAG_VIDEO:TAG_AUDIO);
      out.wb24(0);putTimestamp(out,0n);out.wb24(0);
      const pos=out.length;
      if(stream.codec==='aac'){out.w8(flvAudioFlags(stream) as number);out.w8(0);out.write(stream.extradata!);}
      else{out.w8(FLV_CODECID_H264|FLV_FRAME_KEY);out.w8(0);out.wb24(0);out.write(stream.extradata!);}
      const dataSize=out.length-pos;
      out.at(start+1,bytes=>bytes.wb24(dataSize));
      out.wb32(dataSize+11);
      if(stream.kind==='audio'&&flvMultichannel(stream)){
        // flv_write_multichannel_header for AV_CHANNEL_ORDER_NATIVE: order, channel count and the FLV channel mask (the first
        // 18 FFmpeg channels, then AV_CHAN_LOW_FREQUENCY_2.. moved down to bit 18).
        const mask=stream.channelMask!,flvMask=Number((mask&0x3ffffn)|((mask>>17n)&0xfc0000n));
        out.w8(TAG_AUDIO);out.wb24(6+5);putTimestamp(out,0n);out.wb24(0);
        out.w8(0x90|4);out.write(Uint8Array.of(0x6d,0x70,0x34,0x61));
        out.w8(1);out.w8(stream.channels!);out.wb32(flvMask);
        out.wb32(6+5+11);
      }
    }
    return this.#emit(out);
  }
  /** write_metadata at timestamp 0 with the default flags (duration and filesize written, no keyframe index). */
  #writeMetadata(out:Bytes){
    const start=out.length;
    out.w8(TAG_META);out.wb24(0);putTimestamp(out,0n);out.wb24(0);
    out.w8(AMF_STRING);putAmfString(out,'onMetaData');
    out.w8(AMF_MIXEDARRAY);
    const countPos=out.length;
    const durationFilesize=!this.#flags.noDurationFilesize;
    let count=4*(this.#videoIndex>=0?1:0)+5*(this.#audioIndex>=0?1:0)+(durationFilesize?2:0);
    out.wb32(0);
    // The guessed s->duration / AV_TIME_BASE (0 for a muxer context) is replaced by flv->duration / 1000.0 in the trailer.
    const final=this.#final;
    if(durationFilesize){putAmfString(out,'duration');putAmfDouble(out,final?Number(final.duration)/1000:0);}
    if(this.#videoIndex>=0){
      const video=this.#streams[this.#videoIndex]!;
      putAmfString(out,'width');putAmfDouble(out,video.width??0);
      putAmfString(out,'height');putAmfDouble(out,video.height??0);
      putAmfString(out,'videodatarate');putAmfDouble(out,Number(video.bitRate)/1024.0);
      if(this.#framerate!==0){putAmfString(out,'framerate');putAmfDouble(out,this.#framerate);count++;}
      putAmfString(out,'videocodecid');putAmfDouble(out,videoTag(video.codec));
    }
    if(this.#audioIndex>=0){
      const audio=this.#streams[this.#audioIndex]!;
      putAmfString(out,'audiodatarate');putAmfDouble(out,Number(audio.bitRate)/1024.0);
      putAmfString(out,'audiosamplerate');putAmfDouble(out,audio.sampleRate??0);
      putAmfString(out,'audiosamplesize');putAmfDouble(out,audio.codec==='pcm_u8'?8:16);
      putAmfString(out,'stereo');putAmfBool(out,audio.channels===2);
      putAmfString(out,'audiocodecid');putAmfDouble(out,AUDIO_TAGS[audio.codec]!);
    }
    for(const entry of this.#metadata){
      if(RESERVED_KEYS.has(entry.key.split('\0')[0]!))continue;
      putAmfString(out,entry.key);out.w8(AMF_STRING);putAmfString(out,entry.value);count++;
    }
    if(durationFilesize){putAmfString(out,'filesize');putAmfDouble(out,final?Number(final.fileSize):0);}
    putAmfString(out,'');out.w8(AMF_END_OF_OBJECT);
    const totalSize=out.length-start-11;
    out.at(countPos,bytes=>bytes.wb32(count));
    out.at(start+1,bytes=>bytes.wb24(totalSize));
    out.wb32(totalSize+11);
  }

  /**
   * flv_write_packet for one packet after mux.c's avoid_negative_ts shift: timestamps and `duration` in ms, `key` the
   * AV_PKT_FLAG_KEY of the packet. `data` may be a byte count for the measuring pass (final null).
   */
  packet(index:number,data:Uint8Array|number,pts:bigint,dts:bigint,duration:bigint,key:boolean):Uint8Array{
    const stream=this.#streams[index];
    if(!stream)throw new RangeError('Invalid FLV stream index');
    const size=typeof data==='number'?data:data.length;
    if(typeof data==='number'&&this.#final)throw new RangeError('FLV packet data is required when writing');
    const flagsSize=stream.codec==='aac'?2:stream.codec==='h264'?5:1;// FLV1: the flags byte only
    if(this.#delay===null)this.#delay=-dts;
    if(dts< -this.#delay){this.warnings.push('Packets are not in the proper order with respect to DTS');throw new FlvMuxError('Packets are not in the proper order with respect to DTS',FLV_EINVAL_EXIT,'packet');}
    // ts = pkt->dts as an unsigned int.
    const ts=BigInt.asUintN(32,dts);
    if(stream.codec==='aac'&&typeof data!=='number'&&size>2&&((data[0]!<<8|data[1]!)&0xfff0)===0xfff0){
      if(!this.#written[index])throw new FlvMuxError("Malformed AAC bitstream detected: use the audio bitstream filter 'aac_adtstoasc' to fix it ('-bsf:a aac_adtstoasc' option with ffmpeg)",FLV_INVALIDDATA_EXIT,'packet');
      this.warnings.push('aac bitstream error');
    }
    if(this.#lastTs[index]!<ts)this.#lastTs[index]=ts;
    if(size+flagsSize>=1<<24)throw new FlvMuxError(`Too large packet with size ${size+flagsSize} >= ${1<<24}`,FLV_EINVAL_EXIT,'packet');
    const out=new Bytes();
    out.w8(stream.kind==='video'?TAG_VIDEO:TAG_AUDIO);
    out.wb24(size+flagsSize);putTimestamp(out,ts);out.wb24(0);
    if(stream.kind==='video'){
      out.w8(videoTag(stream.codec)|(key?FLV_FRAME_KEY:FLV_FRAME_INTER));
      if(stream.codec==='h264'){out.w8(1);out.wb24(Number(BigInt.asUintN(24,pts-dts)));}
    }else{
      out.w8(flvAudioFlags(stream) as number);
      if(stream.codec==='aac')out.w8(1);
    }
    let bytes:Uint8Array=new Uint8Array(0);
    if(typeof data==='number'){this.#bytes+=BigInt(out.length+size+4);out.take();}
    else{out.write(data);out.wb32(size+flagsSize+11);bytes=this.#emit(out);}
    const end=pts+this.#delay+duration;
    if(end>this.#duration)this.#duration=end;
    this.#written[index]=this.#written[index]!+1;
    return bytes;
  }

  /** flv_write_trailer: the AVC end-of-sequence tag at the stream's last timestamp; the backfill is in the header. */
  trailer():Uint8Array{
    const out=new Bytes();
    for(const [index,stream] of this.#streams.entries()){
      if(stream.codec!=='h264'||this.#flags.noSequenceEnd)continue;
      // put_eos_tag(pb, flv->last_ts[i], ...) takes the int64 last_ts as an unsigned int.
      const ts=BigInt.asUintN(32,this.#lastTs[index]!);
      out.w8(TAG_VIDEO);out.wb24(5);putTimestamp(out,ts);out.wb24(0);
      out.w8(FLV_CODECID_H264|0x10);out.w8(2);out.wb24(0);out.wb32(16);
    }
    return this.#emit(out);
  }
}
/** AVERROR(ENOSYS) as an ffmpeg exit status on the pinned darwin reference (ENOSYS 78). */
export const FLV_ENOSYS_EXIT=178;
