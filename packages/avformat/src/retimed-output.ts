import {ExecutionError} from '@edge-ffmpeg/core';
import {AudioTimestampRefusal} from '@edge-ffmpeg/avfilter';
import {rawPcmCodec} from '@edge-ffmpeg/containers';
import type {AudioFrameData,MediaPacket,PcmCodec} from '@edge-ffmpeg/avutil';

/**
 * How Native output bytes of a retimed (asetpts) stream depend on packet timestamps:
 * 'framecrc' prints them after the ffmpeg_mux monotonic-DTS fix-up (AVFMT_TS_NONSTRICT); 'samples' ignores them
 * (raw PCM is AVFMT_NOTIMESTAMPS, and WAV writes no fact chunk for codec tag 1); 'contiguous' covers every other muxer,
 * whose timestamp use (the WAV fact count from maxpts-minpts+last_duration, ...) is only reproduced for gapless timestamps.
 */
export type RetimedOutputMode = 'framecrc'|'samples'|'contiguous';
const integerWav:ReadonlySet<string>=new Set(['pcm_u8','pcm_s16le','pcm_s24le','pcm_s32le']);
export function retimedOutputMode(format:string,codec:PcmCodec):RetimedOutputMode {
  if(format==='framecrc')return 'framecrc';
  if(rawPcmCodec(format)===codec||format==='wav'&&integerWav.has(codec))return 'samples';
  return 'contiguous';
}
/** Report Native-valid timestamp results this implementation does not reproduce as unsupported-filter. */
export async function* mapTimestampRefusals(frames:AsyncIterable<AudioFrameData>):AsyncIterable<AudioFrameData> {
  try{yield* frames;}
  catch(error){if(error instanceof AudioTimestampRefusal)throw new ExecutionError('unsupported-filter',error.message);throw error;}
}
/**
 * Final retimed frames, before encoding: timestamp refusals become unsupported-filter, and for 'contiguous' outputs every frame must
 * start where the previous one ended. Callers run this in a planning pass so the refusal precedes any output.
 */
export async function* checkRetimedFrames(frames:AsyncIterable<AudioFrameData>,mode:RetimedOutputMode,format:string):AsyncIterable<AudioFrameData> {
  let next:bigint|undefined;
  for await(const frame of mapTimestampRefusals(frames)){
    if(mode==='contiguous'){
      if(!frame.pts)throw new ExecutionError('unsupported-filter',`asetpts output without timestamps is not implemented for ${format} output`);
      const {value,timeBase:{num,den}}=frame.pts,ticks=value*num*BigInt(frame.sampleRate);
      if(den<1n||ticks%den!==0n)throw new ExecutionError('unsupported-filter',`asetpts timestamps that are not whole samples are not implemented for ${format} output`);
      const pts=ticks/den;
      if(next!==undefined&&pts!==next)throw new ExecutionError('unsupported-filter',`asetpts timestamps with gaps, overlaps or reordering are not implemented for ${format} output (Native writes them into the container); use framecrc, raw PCM or integer PCM WAV output`);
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
  let last:bigint|null=null,position=0n;
  for await(const packet of packets){
    if(mode==='framecrc'){
      let {pts,dts}=packet;
      if(dts!==null&&last!==null&&dts<last){if(pts!==null&&pts>=dts)pts=pts>last?pts:last;dts=last;}
      if(dts!==null)last=dts;
      yield pts===packet.pts&&dts===packet.dts?packet:{...packet,pts,dts};
    }else{
      const duration=packet.duration??0n,scale=packet.timeBase;
      if(scale.num!==1n)throw new ExecutionError('invalid-arguments','Retimed PCM packets require a sample time base');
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
