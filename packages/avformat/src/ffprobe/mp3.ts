// SPDX-License-Identifier: LGPL-2.1-or-later
// ffprobe fields of scoped MP3/MP2/MP1 ("mp3" demuxer) inputs: the Mp3Info
// that @edge-ffmpeg/containers reproduces from FFmpeg 9.0.2 libavformat/mp3dec.c
// (Xing/Info/LAME and VBRI headers, the duration and bit-rate estimates),
// id3v2.c/id3v1.c (format tags), replaygain.c (the Replay Gain coded side data)
// and the mpegaudio decoder's planar float sample format, printed by
// fftools/ffprobe.c show_stream/show_format; see NOTICE-FFPROBE.
import type { ReadHandle } from '@edge-ffmpeg/core';
import { Mp3DemuxError, openMp3 } from '@edge-ffmpeg/containers';
import type { Mp3Info } from '@edge-ffmpeg/containers';
import { Dict } from './dict.js';

import type { ProbeReader } from './io.js';
import { MPEG_AUDIO_LONG_NAMES, MPEG_AUDIO_MIME } from './mpegts.js';
import { FFprobeRefusal } from './options.js';
import { AV_NOPTS_VALUE } from './show.js';
import type { ProbedFile } from './wav.js';

const byteString = (bytes: Uint8Array): string => { let text = ''; for (const byte of bytes) text += String.fromCharCode(byte); return text; };
function dict(entries: readonly (readonly [Uint8Array, Uint8Array])[]): Dict | null {
  const out = new Dict();
  for (const [key, value] of entries) out.entries.push({ key: byteString(key), value: byteString(value) });
  return out.count ? out : null;
}

/** The ffprobe view of an opened mp3 demuxer. */
export function mp3ProbedFile(info: Mp3Info, probeScore: number): ProbedFile {
  if (info.bitRate === null) throw new FFprobeRefusal('MP3 inputs whose stream bit rate Native averages over its probing window are not supported by the ffprobe port');
  if (info.channels !== 1 && info.channels !== 2) throw new FFprobeRefusal('MPEG audio with more than two channels is not supported by the ffprobe port');
  return {
    streams: [{
      index: 0, codecName: info.codec, codecLongName: MPEG_AUDIO_LONG_NAMES[info.codec], profile: null, codecType: 'audio', codecTag: 0, mimeCodecString: MPEG_AUDIO_MIME[info.codec],
      audio: { sampleFormat: 'fltp', sampleRate: info.sampleRate, channels: info.channels, channelLayout: info.channels === 1 ? 'mono' : 'stereo', bitsPerSample: 0, initialPadding: 0 },
      rFrameRate: { num: 0, den: 0 }, avgFrameRate: { num: 0, den: 0 }, timeBase: { num: Number(info.timeBase.num), den: Number(info.timeBase.den) },
      startTime: info.startPts, duration: info.durationTs ?? AV_NOPTS_VALUE, bitRate: BigInt(info.bitRate), bitsPerRawSample: 0, nbFrames: 0n, extradataSize: 0, disposition: 0,
      tags: dict(info.streamTagBytes), ...(info.replayGain !== null ? { sideData: [{ type: 'Replay Gain' as const }] } : {}),
    }],
    format: {
      nbStreams: 1, formatName: 'mp3', formatLongName: 'MP2/3 (MPEG audio layer 2/3)', startTime: info.formatStartTimeUs, duration: info.formatDurationUs ?? AV_NOPTS_VALUE,
      size: info.size, bitRate: BigInt(info.formatBitRate ?? 0), probeScore, tags: dict(info.tagBytes),
    },
  };
}

export async function probeMp3File(reader: ProbeReader, url: string, probeScore: number | null): Promise<ProbedFile> {
  const handle: ReadHandle = { size: reader.size, readAt: (offset, length) => reader.read(offset, length) };
  let info: Mp3Info;
  try {
    info = (await openMp3(handle, { maxReadBytes: reader.maxReadBytes, url, ...(reader.signal ? { signal: reader.signal } : {}) })).info;
  } catch (error) {
    if (error instanceof Mp3DemuxError) {
      if (error.code === 'invalid-data') throw new FFprobeRefusal(`MP3 input the ffprobe port cannot attribute: ${error.message}`);
      throw new FFprobeRefusal(`MP3 input is not supported by the ffprobe port: ${error.message}`);
    }
    throw error;
  }
  return mp3ProbedFile(info, probeScore ?? info.probeScore ?? 0);
}
