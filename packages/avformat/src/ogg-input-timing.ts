// SPDX-License-Identifier: LGPL-2.1-or-later
// Packet timing of Ogg input as the pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) tools see it:
// libavformat/demux.c (parse_packet with the complete-frame flac parser, compute_pkt_fields, update_initial_timestamps,
// update_stream_timings' start time), libavcodec/flac.c ff_flac_decode_frame_header and flac_parser.c
// frame_header_is_valid, fftools/ffmpeg_demux.c (ts_fixup, ts_discontinuity_detect for AVFMT_TS_DISCONT inputs,
// ist_dts_update) and fftools/ffmpeg_mux.c (of_streamcopy, mux_fixup_ts with av_rescale_delta). See ../NOTICE-OGG.
import type {Rational} from '@edge-ffmpeg/avutil';
import {AV_ROUND_DOWN,AV_ROUND_NEAR_INF,rescaleQRounding} from '@edge-ffmpeg/avutil';
import type {OggPacket,OggSideData} from '@edge-ffmpeg/containers';

const NOPTS=-(1n<<63n),INT64_MAX=(1n<<63n)-1n,RELATIVE_TS_BASE=INT64_MAX-(1n<<48n),US:Rational={num:1n,den:1000000n};
export class OggTimingRefusal extends Error {}
const refuse=(message:string):never=>{throw new OggTimingRefusal(message);};

/** GET_UTF8 as ff_flac_decode_frame_header reads the frame/sample number; -1 on an invalid sequence. */
function utf8Number(bytes:Uint8Array,at:{value:number}):bigint{
  let value=BigInt(bytes[at.value++]??0);const first=Number(value);
  let top=BigInt((first&128)>>1);
  if((first&0xc0)===0x80||first>=0xfe)return -1n;
  while(value&top){
    const tmp=(bytes[at.value++]??0)-128;
    if(tmp>>6)return -1n;
    value=(value<<6n)+BigInt(tmp);top<<=5n;
  }
  return value&((top<<1n)-1n);
}
const crc8=(bytes:Uint8Array,length:number)=>{let crc=0;for(let i=0;i<length;i++){crc^=bytes[i]??0;for(let b=0;b<8;b++)crc=crc&0x80?((crc<<1)^7)&255:(crc<<1)&255;}return crc;};
const BLOCKSIZES=[0,192,576,1152,2304,4608,0,0,256,512,1024,2048,4096,8192,16384,32768],RATES=[0,88200,176400,192000,8000,16000,22050,24000,32000,44100,48000,96000];
/**
 * flac_parser.c frame_header_is_valid (ff_flac_decode_frame_header plus the first subframe's zero bit and type): the
 * block size and sample rate of a valid frame header, or null.
 */
export function flacFrameHeader(buf:Uint8Array):{readonly blocksize:number;readonly samplerate:number}|null{
  const b=(i:number)=>buf[i]??0;
  if(((b(0)<<7)|(b(1)>>1))!==0x7ffc)return null;
  const bsCode=b(2)>>4,srCode=b(2)&15,chMode=b(3)>>4,bpsCode=(b(3)>>1)&7;
  if(chMode>=8+3)return null;
  if(bpsCode===3)return null;
  if(b(3)&1)return null;
  const at={value:4};
  if(utf8Number(buf,at)<0n)return null;
  let blocksize:number;
  if(bsCode===0)return null;
  if(bsCode===6)blocksize=b(at.value++)+1;
  else if(bsCode===7){blocksize=((b(at.value)<<8)|b(at.value+1))+1;at.value+=2;}
  else blocksize=BLOCKSIZES[bsCode]!;
  let samplerate:number;
  if(srCode<12)samplerate=RATES[srCode]!;
  else if(srCode===12)samplerate=b(at.value++)*1000;
  else if(srCode===13){samplerate=(b(at.value)<<8)|b(at.value+1);at.value+=2;}
  else if(srCode===14){samplerate=((b(at.value)<<8)|b(at.value+1))*10;at.value+=2;}
  else return null;
  at.value++;
  if(crc8(buf,at.value))return null;
  const next=b(at.value);
  if(next&0x80)return null;
  const type=(next>>1)&63;
  if(!(type===0||type===1||(type>=8&&type<=12)||type>=32))return null;
  return {blocksize,samplerate};
}

/** What the timing needs from the one audio stream. */
export interface OggTimingStream {readonly codec:'flac'|'vorbis'|'opus';readonly timeBase:Rational;
  /** sti->avctx->sample_rate once find_stream_info opened the decoder (the STREAMINFO/identification rate). */
  readonly decoderSampleRate:number}
/** A packet as av_read_frame returns it. */
export interface OggDemuxedPacket {readonly data:Uint8Array;readonly pts:bigint;readonly dts:bigint;readonly duration:bigint;readonly flags:number;readonly pos:bigint;readonly sideData:readonly OggSideData[]}

/** av_add_stable(ts_tb, ts, inc_tb, 1) for an integer increment in ts_tb units. */
function addStable(ts:bigint,increment:bigint):bigint{return increment>=0n&&ts<=INT64_MAX-increment?ts+increment:ts;}

/**
 * compute_pkt_fields over the packets of the one audio stream (delay 0, one-in-one-out), with parse_packet's flac
 * parser duration for FLAC; returns the packets and the stream start_time update_initial_timestamps leaves.
 */
export function oggDemuxClock(packets:readonly OggPacket[],stream:OggTimingStream,demuxerStart:bigint|null):{packets:OggDemuxedPacket[];startTime:bigint|null}{
  let curDts=RELATIVE_TS_BASE,firstDts=NOPTS,startTime=demuxerStart===null?NOPTS:demuxerStart,parserDuration=0n;
  const out:OggDemuxedPacket[]=[];
  for(const packet of packets){
    let pts=packet.pts===null?NOPTS:packet.pts,dts=packet.dts===null?NOPTS:packet.dts,duration=packet.duration,flags=packet.flags;
    if(stream.codec==='flac'){
      // PARSER_FLAG_COMPLETE_FRAMES: the parser keeps the last valid frame header's block size.
      const header=flacFrameHeader(packet.data);
      if(!header)refuse('Ogg FLAC packets whose frame header the flac parser rejects are not implemented');
      parserDuration=BigInt(header!.blocksize);
      duration=0n;
      if(stream.decoderSampleRate>0&&parserDuration>0n)duration=rescaleQRounding(parserDuration,{num:1n,den:BigInt(stream.decoderSampleRate)},stream.timeBase,AV_ROUND_DOWN);
    }
    if(duration<=0n&&out.length===0&&pts===NOPTS)refuse('Ogg streams whose first packet has neither a timestamp nor a duration are not implemented');
    if(pts===NOPTS&&firstDts===NOPTS)refuse('Ogg streams whose first packet has no timestamp are not implemented (update_initial_durations)');
    if(pts!==NOPTS||dts!==NOPTS||duration>0n){
      if(pts===NOPTS)pts=dts;
      // update_initial_timestamps.
      if(firstDts===NOPTS&&pts!==NOPTS){
        firstDts=pts-(curDts-RELATIVE_TS_BASE);curDts=pts;
        if(startTime===NOPTS)startTime=pts;
      }
      if(pts===NOPTS)pts=curDts;
      dts=pts;
      if(pts!==NOPTS)curDts=addStable(pts,duration);
    }else refuse('Ogg packets with neither a timestamp nor a duration are not implemented');
    if(dts>curDts)curDts=dts;
    // ff_is_intra_only: FLAC, Vorbis and Opus are intra-only audio codecs.
    flags|=1;
    out.push({data:packet.data,pts,dts,duration,flags,pos:packet.pos,sideData:packet.sideData});
  }
  return {packets:out,startTime:startTime===NOPTS?null:startTime};
}

/** update_stream_timings' start time in AV_TIME_BASE units over the streams that have one. */
export function oggFormatStartUs(starts:readonly {readonly start:bigint|null;readonly timeBase:Rational}[]):bigint|null{
  let best:bigint|null=null;
  for(const {start,timeBase} of starts){if(start===null)continue;const us=rescaleQRounding(start,timeBase,US,AV_ROUND_NEAR_INF);if(best===null||us<best)best=us;}
  return best;
}

/** A packet as the streamcopy muxer receives it, in the output stream time base. */
export interface OggCopyPacket {readonly data:Uint8Array;readonly pts:bigint;readonly dts:bigint;readonly duration:bigint;readonly flags:number;readonly sideData:readonly OggSideData[]}
export interface OggCopyOptions {
  /** -ic->start_time (AV_TIME_BASE units), 0 when unknown. */
  readonly startUs:bigint|null;
  /** The output stream time base (ogg_init: 1/sample_rate, 1/48000 for Opus; framecrc: the input time base). */
  readonly outputTimeBase:Rational;
  /** The output stream sample rate (the av_rescale_delta clock). */
  readonly sampleRate:number;
  /** The muxer lacks AVFMT_TS_NONSTRICT: each DTS must exceed the previous one. */
  readonly strict:boolean;
  /** -frames limit for the stream. */
  readonly limit?:bigint|null;
}
/**
 * The -c copy packets of the one audio stream: ts_fixup's ts_offset, ts_discontinuity_detect (AVFMT_TS_DISCONT with the
 * 10 s dts_delta_threshold; the demuxer's last_ts starts at 0), ist_dts_update (frame_size 0), of_streamcopy (audio PTS
 * = DTS) and mux_fixup_ts (av_rescale_delta's simple branch, as no scoped codec has a frame duration, then the
 * monotonic DTS repair).
 */
export function oggCopyClock(packets:readonly OggDemuxedPacket[],timeBase:Rational,options:OggCopyOptions):OggCopyPacket[]{
  const offsetUs=options.startUs===null?0n:-options.startUs,offset=rescaleQRounding(offsetUs,US,timeBase,AV_ROUND_NEAR_INF);
  const threshold=10n*1000000n,out:OggCopyPacket[]=[];
  let discont=0n,lastTs:bigint|null=0n,nextDts:bigint|null=null,dsDts=0n,saw=false,lastMux:bigint|null=null;
  for(const packet of packets){
    if(options.limit!==undefined&&options.limit!==null&&BigInt(out.length)>=options.limit)break;
    let pts=packet.pts+offset,dts=packet.dts+offset;
    // ts_discontinuity_process: the accumulated offset, then the detection.
    const shift=rescaleQRounding(discont,US,timeBase,AV_ROUND_NEAR_INF);pts+=shift;dts+=shift;
    const pktDts=rescaleQRounding(dts,timeBase,US,AV_ROUND_NEAR_INF);
    if(nextDts!==null){
      const delta=pktDts-nextDts;
      if((delta<0n?-delta:delta)>threshold||pktDts+100000n<dsDts){
        discont-=delta;const back=rescaleQRounding(delta,US,timeBase,AV_ROUND_NEAR_INF);dts-=back;pts-=back;
      }
    }else if(lastTs!==null){
      const delta=pktDts-lastTs;
      if((delta<0n?-delta:delta)>threshold){discont-=delta;const back=rescaleQRounding(delta,US,timeBase,AV_ROUND_NEAR_INF);dts-=back;pts-=back;}
    }
    lastTs=rescaleQRounding(dts,timeBase,US,AV_ROUND_NEAR_INF);
    // ist_dts_update (audio with a sample rate and frame_size 0: next_dts does not advance).
    if(!saw){dsDts=rescaleQRounding(pts,timeBase,US,AV_ROUND_NEAR_INF);saw=true;}
    if(nextDts===null)nextDts=dsDts;
    nextDts=dsDts=rescaleQRounding(dts,timeBase,US,AV_ROUND_NEAR_INF);
    // of_streamcopy: audio PTS follows DTS; mux_fixup_ts: simple av_rescale_delta rounding and the DTS repair.
    let outDts=rescaleQRounding(dts,timeBase,options.outputTimeBase,AV_ROUND_NEAR_INF);
    const duration=rescaleQRounding(packet.duration,timeBase,options.outputTimeBase,AV_ROUND_NEAR_INF);
    let outPts=outDts;
    if(lastMux!==null){
      const max=lastMux+(options.strict?1n:0n);
      if(outDts<max){if(outPts>=outDts)outPts=outPts>max?outPts:max;outDts=max;}
    }
    lastMux=outDts;
    out.push({data:packet.data,pts:outPts,dts:outDts,duration,flags:packet.flags,sideData:packet.sideData});
  }
  return out;
}
