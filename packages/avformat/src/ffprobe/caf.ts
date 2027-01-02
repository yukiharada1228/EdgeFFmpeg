// SPDX-License-Identifier: LGPL-2.1-or-later
// ffprobe fields of Apple CAF inputs: the stream cafdec.c read_header builds (through @edge-ffmpeg/containers), the
// info chunk as format tags, the decoder parameters avformat_find_stream_info takes from the PCM, ALAC, AAC and
// adpcm_ima_qt decoders (sample_fmt, bits_per_raw_sample, the ALAC and AAC output layouts when the file has no chan
// chunk) and demux.c's timing estimates, printed by fftools/ffprobe.c show_stream/show_format; see NOTICE-FFPROBE.
import type { ReadHandle } from '@edge-ffmpeg/core';
import { channelLayoutName } from '@edge-ffmpeg/avutil';
import { ALAC_CHANNEL_LAYOUTS } from '@edge-ffmpeg/avcodec';
import { CafError, aacCookieParameters, openCafDemux } from '@edge-ffmpeg/containers';
import type { CafDemux } from '@edge-ffmpeg/containers';
import { audioCodecs } from './codecs.js';
import { Dict } from './dict.js';
import { ProbeInvalidData, utf8ByteString } from './io.js';
import type { ProbeReader } from './io.js';
import { FFprobeRefusal } from './options.js';
import { AV_NOPTS_VALUE } from './show.js';
import type { ProbedFile } from './wav.js';
import { estimateTimings } from './timing.js';
import type { FormatTiming, StreamTiming } from './timing.js';

const tagValue = (tag: string) => (tag.charCodeAt(0) | tag.charCodeAt(1) << 8 | tag.charCodeAt(2) << 16 | tag.charCodeAt(3) << 24) >>> 0;

/** cafProbeScore claimed the head (AVPROBE_SCORE_MAX), or -f caf (score 0). */
export async function probeCaf(reader: ProbeReader, probeScore: number): Promise<ProbedFile> {
  const handle: ReadHandle = { size: reader.size, readAt: (offset, length) => reader.read(offset, length) };
  let demux: CafDemux;
  try {
    demux = await openCafDemux(handle, { maxReadBytes: reader.maxReadBytes, maxIndexEntries: 1 << 20, ...(reader.signal ? { signal: reader.signal } : {}) });
  } catch (error) {
    if (error instanceof CafError) {
      // read_header's AVERROR_INVALIDDATA: the demuxer's own log line (when it prints one), then the file name and the error.
      if (error.code === 'invalid-data') throw new ProbeInvalidData(error.message === 'Invalid data found when processing input' ? null : error.message, 'caf');
      throw new FFprobeRefusal(`CAF input is not supported by the ffprobe port: ${error.message}`);
    }
    throw error;
  }
  const stream = demux.stream, codec = stream.codec;
  let codecName: string, codecLongName: string, sampleFormat: string, bitsPerSample = 0, bitsPerRawSample = 0, profile: string | null = null, mimeCodecString: string | null = null;
  // avformat_find_stream_info copies the opened decoder's parameters back: the ALAC and AAC decoders set their own layouts.
  let layoutMask = stream.layout.kind === 'native' ? stream.layout.mask : null;
  const pcm = codec === null ? undefined : audioCodecs.get(codec);
  if ((pcm || codec === 'adpcm_ima_qt') && stream.layout.kind === 'custom') throw new FFprobeRefusal(`${stream.layout.reason} by the ffprobe port`);
  if (pcm) { codecName = pcm.name; codecLongName = pcm.longName; sampleFormat = pcm.sampleFormat; bitsPerSample = pcm.bitsPerSample; bitsPerRawSample = pcm.bitsPerRawSample; }
  else if (codec === 'alac') {
    const extradata = stream.extradata;
    if (!extradata || extradata.length < 36) throw new FFprobeRefusal('ALAC in CAF without a 36-byte magic cookie is not supported by the ffprobe port');
    const sampleSize = extradata[17]!, channels = extradata[21]!;
    if (![16, 20, 24, 32].includes(sampleSize) || channels < 1 || channels > 8 || channels !== stream.channels) throw new FFprobeRefusal('ALAC cookies the alac decoder rejects or that disagree with the CAF channel count are not supported by the ffprobe port');
    codecName = 'alac'; codecLongName = 'ALAC (Apple Lossless Audio Codec)'; sampleFormat = sampleSize === 16 ? 's16p' : 's32p'; bitsPerRawSample = sampleSize;
    layoutMask = BigInt(ALAC_CHANNEL_LAYOUTS[channels - 1]!.mask);
  } else if (codec === 'aac') {
    const extradata = stream.extradata!;
    if ((extradata[0]! >> 3) !== 2) throw new FFprobeRefusal('AAC in CAF other than AAC-LC is not supported by the ffprobe port');
    // cfg.sbr == 1 from the sync extension: the profile avformat_find_stream_info takes from the decoder is HE-AAC when the
    // first frames carry SBR data (aacdec.c decode_extension_payload), which needs the SBR decoder this port does not have.
    if (aacCookieParameters(extradata).sbr) throw new FFprobeRefusal('AAC in CAF with SBR signalled by the AudioSpecificConfig sync extension is not supported by the ffprobe port');
    codecName = 'aac'; codecLongName = 'AAC (Advanced Audio Coding)'; sampleFormat = 'fltp'; profile = 'LC'; mimeCodecString = 'mp4a.40.2';
    layoutMask = stream.channels === 1 ? 0x4n : 0x3n;
  } else if (codec === 'adpcm_ima_qt') {
    codecName = 'adpcm_ima_qt'; codecLongName = 'ADPCM IMA QuickTime'; sampleFormat = 's16p'; bitsPerSample = 4;
  } else throw new FFprobeRefusal(`CAF ${codec ?? `tag '${stream.codecTag}'`} streams are not supported by the ffprobe port`);
  const timing: StreamTiming = { timeBase: { num: 1, den: stream.sampleRate }, startTime: 0n, duration: stream.duration ?? AV_NOPTS_VALUE, bitRate: stream.bitRate };
  const format: FormatTiming = { startTime: AV_NOPTS_VALUE, duration: AV_NOPTS_VALUE, bitRate: 0n };
  estimateTimings([timing], format, reader.size, demux.dataOffset);
  const tags = new Dict();
  for (const [key, value] of demux.metadata) tags.entries.push({ key: utf8ByteString(key), value: utf8ByteString(value) });
  return {
    streams: [{
      index: 0, codecName, codecLongName, profile, codecType: 'audio', codecTag: tagValue(stream.codecTag), mimeCodecString,
      audio: { sampleFormat, sampleRate: stream.decodedSampleRate, channels: stream.channels, channelLayout: layoutMask === null ? null : channelLayoutName(layoutMask), bitsPerSample, initialPadding: stream.initialPadding },
      rFrameRate: { num: 0, den: 0 }, avgFrameRate: { num: 0, den: 0 }, timeBase: timing.timeBase, startTime: timing.startTime, duration: timing.duration,
      bitRate: stream.bitRate, bitsPerRawSample, nbFrames: stream.nbFrames, extradataSize: stream.extradata?.length ?? 0, disposition: 0, tags: null,
    }],
    format: { nbStreams: 1, formatName: 'caf', formatLongName: 'Apple CAF (Core Audio Format)', startTime: format.startTime, duration: format.duration, size: reader.size, bitRate: format.bitRate, probeScore, tags: tags.count ? tags : null },
  };
}
