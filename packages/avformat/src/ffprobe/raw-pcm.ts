// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg 9.0.2 libavformat/pcmdec.c (pcm_read_header and the
// sample_rate/ch_layout demuxer options) and libavcodec/avcodec.c get_bit_rate;
// see NOTICE-FFPROBE.
import { channelLayoutMaskByName, channelLayoutName } from '@edge-ffmpeg/avutil';
import { audioCodecs } from './codecs.js';
import type { ProbeReader } from './io.js';
import { FFprobeRefusal, pcmDemuxers } from './options.js';
import { AV_NOPTS_VALUE } from './show.js';
import { estimateTimings } from './timing.js';
import type { FormatTiming, StreamTiming } from './timing.js';
import type { ProbedFile } from './wav.js';

export function probeRawPcm(reader: ProbeReader, demuxer: string, options: ReadonlyMap<string, string>): ProbedFile {
  const declared = pcmDemuxers.get(demuxer)!, codec = audioCodecs.get(declared.codec)!;
  let sampleRate = 44100, layoutName = 'mono';
  const rate = options.get('sample_rate');
  if (rate !== undefined) {
    if (!/^\d+$/.test(rate) || Number(rate) < 1 || Number(rate) > 2147483647) throw new FFprobeRefusal(`Unsupported -sample_rate '${rate}': only decimal integers from 1 to 2147483647 are supported`);
    sampleRate = Number(rate);
  }
  const layout = options.get('ch_layout');
  if (layout !== undefined) layoutName = layout;
  const mask = channelLayoutMaskByName(layoutName);
  if (mask === null) throw new FFprobeRefusal(`Unsupported -ch_layout '${layoutName}': only named standard layouts (mono, stereo, 5.1, ...) are supported`);
  const channels = mask.toString(2).replaceAll('0', '').length;
  // find_stream_info copies the opened decoder's get_bit_rate() back into codecpar.
  const bitRate = BigInt(sampleRate) * BigInt(channels) * BigInt(codec.bitsPerSample);
  const stream: StreamTiming = { timeBase: { num: 1, den: sampleRate }, startTime: AV_NOPTS_VALUE, duration: AV_NOPTS_VALUE, bitRate };
  const timing: FormatTiming = { startTime: AV_NOPTS_VALUE, duration: AV_NOPTS_VALUE, bitRate: 0n };
  estimateTimings([stream], timing, reader.size, 0n);
  return {
    streams: [{
      index: 0, codecName: codec.name, codecLongName: codec.longName, profile: null, codecType: 'audio', codecTag: 0, mimeCodecString: null,
      audio: { sampleFormat: codec.sampleFormat, sampleRate, channels, channelLayout: channelLayoutName(mask), bitsPerSample: codec.bitsPerSample, initialPadding: 0 },
      rFrameRate: { num: 0, den: 0 }, avgFrameRate: { num: 0, den: 0 }, timeBase: stream.timeBase, startTime: stream.startTime, duration: stream.duration,
      bitRate: stream.bitRate, bitsPerRawSample: codec.bitsPerRawSample, nbFrames: 0n, extradataSize: 0, disposition: 0, tags: null,
    }],
    format: { nbStreams: 1, formatName: demuxer, formatLongName: declared.longName, startTime: timing.startTime, duration: timing.duration, size: reader.size, bitRate: timing.bitRate, probeScore: 0, tags: null },
  };
}
