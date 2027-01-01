// SPDX-License-Identifier: LGPL-2.1-or-later
// A mov_text stream encoded from a second (SRT/ASS/WebVTT) input muxed next to the stream-copied tracks of an MP4/MOV
// input, as the pinned FFmpeg 9.0.2 CLI (946fcce07b6dcd0331c8cc609192aeff5e1924f8) does: libavformat/mux.c's
// interleave_packet_per_dts order (av_compare_ts on the muxer dts, ties by stream index) over both inputs, then
// libavformat/movenc.c. See ../NOTICE-MOV-TEXT.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {MediaPacket, Rational} from '@edge-ffmpeg/avutil';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import type {Mp4MuxSample, Mp4MuxTrack, Mp4TrackInfo} from '@edge-ffmpeg/containers';
import {stringBytes} from '@edge-ffmpeg/containers';
import type {EncodedMovText} from './subtitle-output.js';

const US: Rational = Object.freeze({num: 1n, den: 1000000n});
type File = ParsedCommand['inputs'][number];
const formatOf = (file: File) => file.options.filter(option => option.name === '-f').at(-1)?.value ?? null;
/** A text subtitle input: declared srt/ass/webvtt, or an undeclared .srt/.ass/.ssa/.vtt name. */
export const isTextSubtitleInput = (file: File) => ['srt', 'ass', 'webvtt'].includes(formatOf(file) ?? '') || (formatOf(file) === null && /\.(srt|ass|ssa|vtt)$/i.test(file.url));

/** The encoded mov_text stream added to a copy plan as the last output stream. */
export interface MergedTextPlan {
  readonly plan: readonly Mp4MuxTrack[];
  /** Muxer input order: a copied packet (in the copy plan's order) or the index of an encoded mov_text packet. */
  readonly order: readonly (number | null)[];
}

/**
 * Appends the encoded stream to `plan` (samples positioned from 44 in interleave order) and re-positions every sample in
 * the muxer's interleaved order. Zero-size encoded packets are kept as samples so that applyMovTextSamples can refuse
 * them like the copied ones (movenc.c discards them after check_pkt; only the encoder produces them here).
 */
export function mergeEncodedText(plan: readonly Mp4MuxTrack[], encoded: EncodedMovText, width: number, height: number): MergedTextPlan {
  const copied = plan.flatMap((track, streamIndex) => track.samples.map((sample, index) => ({sample, streamIndex, index}))).sort((a, b) => (a.sample.position < b.sample.position ? -1 : a.sample.position > b.sample.position ? 1 : 0));
  const textIndex = plan.length, packets = encoded.packets.filter(packet => packet.data.length > 0);
  const timeBaseOf = (streamIndex: number): Rational => streamIndex === textIndex ? US : plan[streamIndex]!.info.timeBase;
  /** interleave_compare_dts: av_compare_ts of the muxer dts (exact for these magnitudes), ties by stream index. */
  const before = (a: {dts: bigint; stream: number}, b: {dts: bigint; stream: number}) => {
    const ta = timeBaseOf(a.stream), tb = timeBaseOf(b.stream), left = a.dts * ta.num * tb.den, right = b.dts * tb.num * ta.den;
    return left < right || left === right && a.stream < b.stream;
  };
  const order: (number | null)[] = [], moved: Mp4MuxSample[][] = plan.map(() => []), text: Mp4MuxSample[] = [];
  let position = 44n, i = 0, k = 0;
  while (i < copied.length || k < packets.length) {
    const takeText = k < packets.length && (i >= copied.length || before({dts: packets[k]!.dts, stream: textIndex}, {dts: copied[i]!.sample.dts, stream: copied[i]!.streamIndex}));
    if (takeText) {
      const packet = packets[k]!;
      text.push({size: packet.data.length, position, pts: packet.dts, dts: packet.dts, duration: Number(packet.duration), flags: 1});
      order.push(k++); position += BigInt(packet.data.length);
    } else {
      const {sample, streamIndex} = copied[i++]!;
      moved[streamIndex]!.push({...sample, position});
      order.push(null); position += BigInt(sample.size);
    }
  }
  const info: Mp4TrackInfo = {index: textIndex, id: textIndex + 1, type: 'subtitle', codecTag: 'tx3g', width, height, timeBase: US, duration: 0n, sampleCount: BigInt(text.length), defaultDisposition: false,
    sampleEntry: new Uint8Array([0, 0, 0, 8, ...stringBytes('tx3g')])};
  return {plan: [...plan.map((track, streamIndex) => ({...track, samples: moved[streamIndex]!})), {info, samples: text}], order};
}

/** The muxer input packets of a merged plan: copied packets from `copied` (plan order) and the encoded ones. */
export async function* mergedPackets(merged: MergedTextPlan, encoded: EncodedMovText, textIndex: number, copied: AsyncIterable<MediaPacket>): AsyncGenerator<MediaPacket> {
  const iterator = copied[Symbol.asyncIterator](), packets = encoded.packets.filter(packet => packet.data.length > 0);
  for (const entry of merged.order) {
    if (entry === null) {
      const next = await iterator.next();
      if (next.done) throw new ExecutionError('invalid-data', 'MP4 copy packets ended before the merged plan');
      yield next.value;
    } else {
      const packet = packets[entry]!;
      yield {streamIndex: textIndex, data: packet.data, pts: packet.dts, dts: packet.dts, duration: packet.duration, timeBase: US, flags: 1};
    }
  }
  if (!(await iterator.next()).done) throw new ExecutionError('invalid-data', 'Excess MP4 copy packets after the merged plan');
}
