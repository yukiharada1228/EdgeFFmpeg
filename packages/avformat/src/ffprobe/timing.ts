// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg 9.0.2 libavformat/demux.c (has_duration,
// update_stream_timings, fill_all_stream_timings, estimate_timings_from_bit_rate,
// estimate_timings) for single-program audio files; see NOTICE-FFPROBE.
import { AV_ROUND_NEAR_INF, AV_ROUND_PASS_MINMAX, rescaleQRounding, rescaleRounding } from '@edge-ffmpeg/avutil';
import { AV_NOPTS_VALUE } from './show.js';

const INT64_MAX = (1n << 63n) - 1n, INT64_MIN = -(1n << 63n);
const TIME_BASE = { num: 1n, den: 1000000n };

/** The mutable AVStream timing fields estimate_timings reads and writes. */
export interface StreamTiming {
  timeBase: { readonly num: number; readonly den: number };
  startTime: bigint;
  duration: bigint;
  /** codecpar->bit_rate (after the decoder-context fallback). */
  bitRate: bigint;
}

export interface FormatTiming {
  startTime: bigint;
  duration: bigint;
  bitRate: bigint;
}

const q = (timeBase: { readonly num: number; readonly den: number }) => ({ num: BigInt(timeBase.num), den: BigInt(timeBase.den) });
const rescaleQ = (value: bigint, from: { readonly num: number; readonly den: number }, to: { num: bigint; den: bigint }) => rescaleQRounding(value, q(from), to, AV_ROUND_NEAR_INF);

function updateStreamTimings(streams: readonly StreamTiming[], format: FormatTiming, fileSize: bigint): void {
  let startTime = INT64_MAX, endTime = INT64_MIN, duration = INT64_MIN;
  // Only audio streams are probed, so the text/data branches never contribute.
  for (const stream of streams) {
    if (stream.startTime !== AV_NOPTS_VALUE && stream.timeBase.den) {
      const start1 = rescaleQ(stream.startTime, stream.timeBase, TIME_BASE);
      if (start1 < startTime) startTime = start1;
      let end1 = rescaleQRounding(stream.duration, q(stream.timeBase), TIME_BASE, AV_ROUND_NEAR_INF | AV_ROUND_PASS_MINMAX);
      if (end1 !== AV_NOPTS_VALUE && (end1 > 0n ? start1 <= INT64_MAX - end1 : start1 >= INT64_MIN - end1)) {
        end1 += start1;
        if (end1 > endTime) endTime = end1;
      }
    }
    if (stream.duration !== AV_NOPTS_VALUE) {
      const duration1 = rescaleQ(stream.duration, stream.timeBase, TIME_BASE);
      if (duration1 > duration) duration = duration1;
    }
  }
  if (startTime !== INT64_MAX) {
    format.startTime = startTime;
    if (endTime !== INT64_MIN && endTime >= startTime && endTime - startTime <= INT64_MAX && endTime - startTime > duration) duration = endTime - startTime;
  }
  if (duration !== INT64_MIN && duration > 0n && format.duration === AV_NOPTS_VALUE) format.duration = duration;
  if (fileSize > 0n && format.duration > 0n) {
    // double bitrate = (double)filesize * 8.0 * AV_TIME_BASE / (double)ic->duration; ic->bit_rate = bitrate;
    const bitrate = Number(fileSize) * 8.0 * 1000000 / Number(format.duration);
    if (bitrate >= 0 && bitrate <= 9223372036854775807) format.bitRate = BigInt(Math.trunc(bitrate));
  }
}

function fillAllStreamTimings(streams: StreamTiming[], format: FormatTiming, fileSize: bigint): void {
  updateStreamTimings(streams, format, fileSize);
  for (const stream of streams) {
    if (stream.startTime === AV_NOPTS_VALUE) {
      if (format.startTime !== AV_NOPTS_VALUE) stream.startTime = rescaleQRounding(format.startTime, TIME_BASE, q(stream.timeBase), AV_ROUND_NEAR_INF);
      if (format.duration !== AV_NOPTS_VALUE) stream.duration = rescaleQRounding(format.duration, TIME_BASE, q(stream.timeBase), AV_ROUND_NEAR_INF);
    }
  }
}

function estimateFromBitRate(streams: StreamTiming[], format: FormatTiming, fileSize: bigint, dataOffset: bigint): void {
  if (format.bitRate <= 0n) {
    let bitRate = 0n;
    for (const stream of streams) {
      if (stream.bitRate > 0n) {
        if (INT64_MAX - stream.bitRate < bitRate) { bitRate = 0n; break; }
        bitRate += stream.bitRate;
      }
    }
    format.bitRate = bitRate;
  }
  if (format.duration === AV_NOPTS_VALUE && format.bitRate !== 0n && fileSize > dataOffset) {
    const payload = fileSize - dataOffset;
    for (const stream of streams)
      if (BigInt(stream.timeBase.num) <= INT64_MAX / format.bitRate && stream.duration === AV_NOPTS_VALUE)
        stream.duration = rescaleRounding(payload, 8n * BigInt(stream.timeBase.den), format.bitRate * BigInt(stream.timeBase.num), AV_ROUND_NEAR_INF);
  }
}

/** estimate_timings for a seekable file of known size (never the mpeg/mpegts PTS path). */
export function estimateTimings(streams: StreamTiming[], format: FormatTiming, fileSize: bigint, dataOffset: bigint): void {
  const size = fileSize > 0n ? fileSize : 0n;
  if (streams.some(stream => stream.duration !== AV_NOPTS_VALUE) || format.duration !== AV_NOPTS_VALUE) fillAllStreamTimings(streams, format, size);
  else estimateFromBitRate(streams, format, size, dataOffset);
  updateStreamTimings(streams, format, size);
}
