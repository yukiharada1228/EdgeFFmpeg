// SPDX-License-Identifier: LGPL-2.1-or-later
// ffprobe fields of Monkey's Audio inputs: the stream ape_read_header builds (libavformat/ape.c, through
// @edge-ffmpeg/containers), the APEv2 format tags (apetag.c), the decoder parameters avformat_find_stream_info takes
// from ape_decode_init (sample_fmt, bits_per_raw_sample) and demux.c's timing estimates, printed by
// fftools/ffprobe.c show_stream/show_format; see NOTICE-FFPROBE.
import type { ReadHandle } from '@edge-ffmpeg/core';
import { ApeContainerError, openApeDemux } from '@edge-ffmpeg/containers';
import type { ApeDemux } from '@edge-ffmpeg/containers';
import { Dict } from './dict.js';
import { ProbeInvalidData } from './io.js';
import type { ProbeReader } from './io.js';
import { FFprobeRefusal } from './options.js';
import { AV_NOPTS_VALUE } from './show.js';
import type { ProbedFile } from './wav.js';
import { estimateTimings } from './timing.js';
import type { FormatTiming, StreamTiming } from './timing.js';

/** MKTAG('A', 'P', 'E', ' '). */
const APE_TAG = 0x20455041;
const SAMPLE_FORMATS: Readonly<Record<number, string>> = { 8: 'u8p', 16: 's16p', 24: 's32p' };

export async function probeApe(reader: ProbeReader, probeScore: number): Promise<ProbedFile> {
  const handle: ReadHandle = { size: reader.size, readAt: (offset, length) => reader.read(offset, length) };
  let demux: ApeDemux;
  try {
    demux = await openApeDemux(handle, { maxReadBytes: reader.maxReadBytes, maxPacketBytes: 1, maxFrames: 1 << 22, ...(reader.signal ? { signal: reader.signal } : {}) });
  } catch (error) {
    if (error instanceof ApeContainerError) {
      // ape_read_header's AVERROR_INVALIDDATA failures print the demuxer line, then the file name and the error.
      if (error.code === 'invalid-data' && error.message !== 'Invalid data found when processing input') throw new ProbeInvalidData(error.message, 'ape');
      throw new FFprobeRefusal(`APE input is not supported by the ffprobe port: ${error.message}`);
    }
    throw error;
  }
  const { stream } = demux;
  // ape_decode_init: without an opened decoder Native leaves sample_fmt and bits_per_raw_sample unset.
  const sampleFormat = SAMPLE_FORMATS[stream.bitsPerCodedSample];
  if (!sampleFormat || stream.channels < 1 || stream.channels > 2) throw new FFprobeRefusal('APE streams the ape decoder cannot open (more than two channels or other sample sizes) are not supported by the ffprobe port');
  const level = stream.compressionType;
  if (level % 1000 || level > 5000 || !level || (stream.fileVersion < 3930 && level === 5000)) throw new FFprobeRefusal('APE streams with a compression level the ape decoder rejects are not supported by the ffprobe port');
  if (stream.sampleRate <= 0 || stream.sampleRate > 0x7fffffff) throw new FFprobeRefusal('APE streams without a valid sample rate are not supported by the ffprobe port');
  const timing: StreamTiming = { timeBase: { num: 1, den: stream.sampleRate }, startTime: 0n, duration: stream.durationSamples, bitRate: 0n };
  const format: FormatTiming = { startTime: AV_NOPTS_VALUE, duration: AV_NOPTS_VALUE, bitRate: 0n };
  estimateTimings([timing], format, reader.size, 0n);
  const tags = new Dict();
  for (const entry of demux.metadata.entries) tags.entries.push({ key: entry.key, value: entry.value });
  return {
    streams: [{
      index: 0, codecName: 'ape', codecLongName: "Monkey's Audio", profile: null, codecType: 'audio', codecTag: APE_TAG, mimeCodecString: null,
      audio: { sampleFormat, sampleRate: stream.sampleRate, channels: stream.channels, channelLayout: stream.channels === 1 ? 'mono' : 'stereo', bitsPerSample: 0, initialPadding: 0 },
      rFrameRate: { num: 0, den: 0 }, avgFrameRate: { num: 0, den: 0 }, timeBase: timing.timeBase, startTime: timing.startTime, duration: timing.duration,
      bitRate: 0n, bitsPerRawSample: stream.bitsPerCodedSample, nbFrames: BigInt(stream.totalFrames), extradataSize: 6, disposition: 0, tags: null,
    }],
    format: { nbStreams: 1, formatName: 'ape', formatLongName: "Monkey's Audio", startTime: format.startTime, duration: format.duration, size: reader.size, bitRate: format.bitRate, probeScore, tags: tags.count ? tags : null },
  };
}
