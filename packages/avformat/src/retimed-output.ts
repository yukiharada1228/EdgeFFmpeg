import {ExecutionError} from '@edge-ffmpeg/core';
import {AudioTimestampRefusal} from '@edge-ffmpeg/avfilter';
import {rawPcmCodec} from '@edge-ffmpeg/containers';
import type {AudioFrameData,MediaPacket,PcmCodec} from '@edge-ffmpeg/avutil';

/**
 * How Native output bytes of a retimed (asetpts) stream depend on packet timestamps:
 * 'framecrc' prints them after the ffmpeg_mux monotonic-DTS fix-up (AVFMT_TS_NONSTRICT; also framemd5 and framehash, whose hashenc.c
 * rows print the same dts and pts); 'samples' ignores them
 * (raw PCM is AVFMT_NOTIMESTAMPS, WAV writes no fact chunk for codec tag 1, and the md5/hash/streamhash (hashenc.c) and crc
 * (crcenc.c) muxers hash only packet data, and null (nullenc.c, AVFMT_NOTIMESTAMPS) discards packets); 'contiguous' covers every other muxer, which may use timestamps (the WAV fact count
 * from maxpts-minpts+last_duration, ...) and is only reproduced for gapless timestamps; 'timestamped' (nut) stores every packet
 * timestamp, so gapless packets keep the first frame's timestamp, shifted to zero when negative (the muxer's avoid_negative_ts
 * make_non_negative default).
 */
export type RetimedOutputMode = 'framecrc'|'samples'|'contiguous'|'timestamped';
const integerWav:ReadonlySet<string>=new Set(['pcm_u8','pcm_s16le','pcm_s24le','pcm_s32le']);
const dataHash:ReadonlySet<string>=new Set(['md5','hash','streamhash','crc','null']),frameListing:ReadonlySet<string>=new Set(['framecrc','framemd5','framehash']);
export function retimedOutputMode(format:string,codec:PcmCodec):RetimedOutputMode {
  if(frameListing.has(format))return 'framecrc';
  if(format==='nut')return 'timestamped';
  if(rawPcmCodec(format)===codec||format==='wav'&&integerWav.has(codec)||dataHash.has(format))return 'samples';
  return 'contiguous';
}
const INT64_MAX=(1n<<63n)-1n;
/**
 * Filtered frames before output time selection, when Native converts the chain output for the encoder (sample format, channels or
 * rate): fftools links the chain to its encoder aformat, so negotiation inserts aresample after asetpts, ahead of the output trim.
 * af_aresample.c filter_frame rescales each timestamp by in_rate*out_rate (av_rescale on the 1/rate link), which returns INT64_MIN
 * past int64, and swr_next_pts then substitutes its internal state. Such timestamps are refused rather than reproduced.
 */
export async function* refuseConvertedTimestampOverflow(frames:AsyncIterable<AudioFrameData>,converted:boolean,filter='asetpts'):AsyncIterable<AudioFrameData> {
  for await(const frame of frames){
    if(converted&&frame.pts){
      const {value,timeBase:{num,den}}=frame.pts,rate=BigInt(frame.sampleRate),ticks=value*num*rate;
      const scaled=(ticks<0n?-ticks:ticks)*rate/(den<1n?1n:den);
      if(scaled>INT64_MAX)throw new ExecutionError('unsupported-filter',`${filter} timestamps whose sample-rate rescale overflows int64 before an automatic sample format, channel or rate conversion are not implemented`);
    }
    yield frame;
  }
}
/** Report Native-valid timestamp results this implementation does not reproduce as unsupported-filter. */
export async function* mapTimestampRefusals(frames:AsyncIterable<AudioFrameData>):AsyncIterable<AudioFrameData> {
  try{yield* frames;}
  catch(error){if(error instanceof AudioTimestampRefusal)throw new ExecutionError('unsupported-filter',error.message);throw error;}
}
/**
 * Final retimed frames (filter names the last retiming step), before encoding: timestamp refusals become unsupported-filter, and for 'contiguous' outputs every frame must
 * start where the previous one ended. Callers run this in a planning pass so the refusal precedes any output.
 */
export async function* checkRetimedFrames(frames:AsyncIterable<AudioFrameData>,mode:RetimedOutputMode,format:string,filter='asetpts'):AsyncIterable<AudioFrameData> {
  let next:bigint|undefined;
  for await(const frame of mapTimestampRefusals(frames)){
    if(mode==='contiguous'||mode==='timestamped'){
      if(!frame.pts)throw new ExecutionError('unsupported-filter',`${filter} output without timestamps is not implemented for ${format} output`);
      const {value,timeBase:{num,den}}=frame.pts,ticks=value*num*BigInt(frame.sampleRate);
      if(den<1n||ticks%den!==0n)throw new ExecutionError('unsupported-filter',`${filter} timestamps that are not whole samples are not implemented for ${format} output`);
      const pts=ticks/den;
      if(next!==undefined&&pts!==next)throw new ExecutionError('unsupported-filter',`${filter} timestamps with gaps, overlaps or reordering are not implemented for ${format} output (not verified against how this muxer uses timestamps); use framecrc, framemd5, framehash, raw PCM, integer PCM WAV, null or a data hash (md5, crc, hash, streamhash) output`);
      next=pts+BigInt(frame.samples);
    }
    yield frame;
  }
}
/**
 * Packet timestamps as the muxer receives them. framecrc: ffmpeg_mux.c write_packet with AVFMT_TS_NONSTRICT, so a DTS below the
 * previous one becomes the previous one (PTS too, as PTS equals DTS for PCM), and equal DTS stay. Other outputs: timestamps are
 * either ignored by the muxer or were checked contiguous, so packets are restamped from zero for the sample-position muxers.
 */
export async function* retimedPackets(packets:AsyncIterable<MediaPacket>,mode:RetimedOutputMode):AsyncIterable<MediaPacket> {
  let last:bigint|null=null,position:bigint|null=mode==='timestamped'?null:0n;
  for await(const packet of packets){
    if(mode==='framecrc'){
      let {pts,dts}=packet;
      if(dts!==null&&last!==null&&dts<last){if(pts!==null&&pts>=dts)pts=pts>last?pts:last;dts=last;}
      if(dts!==null)last=dts;
      yield pts===packet.pts&&dts===packet.dts?packet:{...packet,pts,dts};
    }else{
      const duration=packet.duration??0n,scale=packet.timeBase;
      if(scale.num!==1n)throw new ExecutionError('invalid-arguments','Retimed PCM packets require a sample time base');
      if(position===null){if(packet.pts===null)throw new ExecutionError('invalid-arguments','Retimed PCM packets require timestamps');position=packet.pts<0n?0n:packet.pts;}
      yield {...packet,pts:position,dts:position};
      position+=duration;
    }
  }
}
/** Encoder input frame limit (-frames): Native counts frames into the sync queue before encoding, one packet each for PCM. */
export async function* limitAudioFrames(frames:AsyncIterable<AudioFrameData>,limit:bigint|null):AsyncIterable<AudioFrameData> {
  if(limit===0n)return;
  let count=0n;
  for await(const frame of frames){yield frame;if(limit!==null&&++count>=limit)return;}
}
