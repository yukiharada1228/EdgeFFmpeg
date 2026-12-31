// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg 9.0.2 libavformat/flacdec.c (flac_probe, flac_read_header),
// libavformat/oggparsevorbis.c (ff_vorbis_comment, vorbis_parse_single_comment),
// libavformat/vorbiscomment.c (ff_vorbiscomment_metadata_conv),
// libavcodec/flac.c (ff_flac_parse_streaminfo, ff_flac_set_channel_layout) and
// libavcodec/flacdec.c (flac_decode_init, flac_set_bps); see NOTICE-FFPROBE.
import { channelLayoutName } from '@edge-ffmpeg/avutil';
import { FLAC_CODEC } from './codecs.js';
import { AV_DICT_APPEND, Dict, metadataConv, strcasecmp } from './dict.js';
import { cString, fourcc, ProbeInvalidData, rb24, rl32 } from './io.js';
import type { ProbeReader } from './io.js';
import { FFprobeRefusal } from './options.js';
import { AV_NOPTS_VALUE } from './show.js';
import { estimateTimings } from './timing.js';
import type { FormatTiming, StreamTiming } from './timing.js';
import type { ProbedFile } from './wav.js';

const vorbisCommentConv = [
  { native: 'ALBUMARTIST', generic: 'album_artist' }, { native: 'TRACKNUMBER', generic: 'track' }, { native: 'DISCNUMBER', generic: 'disc' },
  { native: 'DISCSUBTITLE', generic: 'disc_subtitle' }, { native: 'DESCRIPTION', generic: 'comment' },
];
/** ff_flac_set_channel_layout's flac_channel_layouts: mono, stereo, 3.0, quad, 5.0, 5.1, 6.1, 7.1. */
const flacLayouts = [0x4n, 0x3n, 0x7n, 0x33n, 0x37n, 0x3fn, 0x70fn, 0x63fn];
const replayGainKeys = ['REPLAYGAIN_TRACK_GAIN', 'REPLAYGAIN_TRACK_PEAK', 'REPLAYGAIN_ALBUM_GAIN', 'REPLAYGAIN_ALBUM_PEAK'];
const MAX_METADATA_BLOCK = 1 << 24;

/** flac_probe for a file starting with "fLaC" (raw frame streams are refused before this). */
export function flacProbeScore(head: Uint8Array): number {
  if (head.length < 21 || fourcc(head, 0) !== 'fLaC') return 0;
  const type = head[4]! & 0x7f, size = rb24(head, 5), minBlock = (head[8]! << 8) | head[9]!, maxBlock = (head[10]! << 8) | head[11]!, sampleRate = rb24(head, 18) >> 4;
  return type === 0 && size === 34 && minBlock >= 16 && maxBlock >= minBlock && sampleRate && sampleRate <= 655350 ? 100 : 25;
}

/** C strtol(value, NULL, 0) on a 64-bit long, reinterpreted as uint64_t. */
export function strtolBase0(value: string): bigint {
  let i = 0;
  while (i < value.length && ' \t\n\v\f\r'.includes(value[i]!)) i++;
  let negative = false;
  if (value[i] === '+' || value[i] === '-') { negative = value[i] === '-'; i++; }
  let base = 10;
  if (value[i] === '0' && (value[i + 1] === 'x' || value[i + 1] === 'X') && /[0-9a-fA-F]/.test(value[i + 2] ?? '')) { base = 16; i += 2; }
  else if (value[i] === '0') base = 8;
  let result = 0n, overflow = false;
  const limit = negative ? 1n << 63n : (1n << 63n) - 1n;
  for (; i < value.length; i++) {
    const digit = parseInt(value[i]!, 36);
    if (Number.isNaN(digit) || digit >= base) break;
    result = result * BigInt(base) + BigInt(digit);
    if (result > limit) overflow = true;
  }
  if (overflow) result = limit;
  return BigInt.asUintN(64, negative ? -result : result);
}

/** ff_vorbis_comment(as, &s->metadata, buf, size, 1); returns false where the reference returns AVERROR_INVALIDDATA (a warning only). */
function parseVorbisComment(block: Uint8Array, metadata: Dict): Dict {
  const size = block.length;
  if (size < 8) return metadata;
  const vendor = rl32(block, 0) | 0;
  let p = 4;
  if (size - p - 4 < vendor || vendor < 0) return metadata;
  p += vendor;
  let count = rl32(block, p); p += 4;
  while (size - p >= 4 && count > 0) {
    const length = rl32(block, p) | 0; p += 4;
    if (size - p < length || length < 0) break;
    const entry = block.subarray(p, p + length);
    const equals = entry.indexOf(0x3d);
    if (equals >= 0 && equals > 0 && length - equals - 1 > 0) {
      const key = cString(entry.subarray(0, equals)), value = cString(entry.subarray(equals + 1));
      if (strcasecmp(key, 'METADATA_BLOCK_PICTURE') === 0) throw new FFprobeRefusal('FLAC METADATA_BLOCK_PICTURE comments (attached pictures) are not supported by the ffprobe port');
      if (key.length >= 9 && strcasecmp(key.slice(0, 7), 'CHAPTER') === 0) throw new FFprobeRefusal('FLAC CHAPTERxxx comments are not supported by the ffprobe port');
      if (metadata.get(key) !== null) metadata.set(key, ';', AV_DICT_APPEND);
      metadata.set(key, value, AV_DICT_APPEND);
    }
    p += length;
    count--;
  }
  return metadataConv(metadata, vorbisCommentConv);
}

export async function probeFlac(reader: ProbeReader, probeScore: number): Promise<ProbedFile> {
  const marker = await reader.read(0n, 4);
  if (marker.length < 4 || fourcc(marker, 0) !== 'fLaC') throw new FFprobeRefusal('FLAC without a fLaC header (raw frames) is not supported by the ffprobe port');
  let position = 4n, last = false, streamInfo: Uint8Array | null = null;
  let metadata = new Dict(), channelMask: bigint | null = null;
  while (!last) {
    const header = await reader.read(position, 4);
    if (header.length !== 4) throw new FFprobeRefusal('Truncated FLAC metadata is not supported by the ffprobe port');
    last = (header[0]! & 0x80) !== 0;
    const type = header[0]! & 0x7f, size = rb24(header, 1), payload = position + 4n;
    position = payload + BigInt(size);
    if (type === 5 || type === 6) throw new FFprobeRefusal(`FLAC ${type === 5 ? 'CUESHEET' : 'PICTURE'} blocks are not supported by the ffprobe port`);
    const supported = type === 0 || type === 3 || type === 4;
    let block: Uint8Array | null = null;
    if (supported) {
      if (size > MAX_METADATA_BLOCK) throw new FFprobeRefusal('FLAC metadata blocks larger than 16 MiB are not supported');
      block = await reader.read(payload, size);
      if (block.length !== size) throw new FFprobeRefusal('Truncated FLAC metadata is not supported by the ffprobe port');
    } else if (position > reader.size) throw new FFprobeRefusal('Truncated FLAC metadata is not supported by the ffprobe port');
    if (type === 0) {
      if (streamInfo) throw new ProbeInvalidData(null, 'flac');
      if (size !== 34) throw new ProbeInvalidData(null, 'flac');
      streamInfo = block;
    } else if (type !== 3) {
      if (!streamInfo) throw new ProbeInvalidData(null, 'flac');
      if (type === 4) {
        metadata = parseVorbisComment(block!, metadata);
        const mask = metadata.get('WAVEFORMATEXTENSIBLE_CHANNEL_MASK');
        if (mask !== null) {
          const value = strtolBase0(mask);
          if (value && !(value & ~0x3ffffn)) { metadata.set('WAVEFORMATEXTENSIBLE_CHANNEL_MASK', null); channelMask = value; }
        }
      }
    }
    if (position >= reader.size && !last) throw new FFprobeRefusal('Truncated FLAC metadata is not supported by the ffprobe port');
  }
  if (!streamInfo) throw new FFprobeRefusal('FLAC without STREAMINFO is not supported by the ffprobe port');
  if (replayGainKeys.some(key => metadata.get(key) !== null)) throw new FFprobeRefusal('FLAC ReplayGain comments (stream side data) are not supported by the ffprobe port');
  const maxBlock = (streamInfo[2]! << 8) | streamInfo[3]!, sampleRate = rb24(streamInfo, 10) >> 4;
  const channels = ((streamInfo[12]! >> 1) & 7) + 1, bps = (((streamInfo[12]! & 1) << 4) | (streamInfo[13]! >> 4)) + 1;
  const samples = ((BigInt(streamInfo[13]! & 0x0f) << 32n) | BigInt(((streamInfo[14]! << 24) | (streamInfo[15]! << 16) | (streamInfo[16]! << 8) | streamInfo[17]!) >>> 0));
  if (!sampleRate) throw new FFprobeRefusal('FLAC with a zero STREAMINFO sample rate is not supported by the ffprobe port');
  if (maxBlock < 16 || bps < 4) throw new FFprobeRefusal('FLAC STREAMINFO the decoder rejects (max blocksize < 16 or bps < 4) is not supported by the ffprobe port');
  // The first frame fixes the parser's start timestamp and frame parameters.
  const frame = await reader.read(position, 5);
  if (frame.length < 5 || frame[0] !== 0xff || (frame[1]! & 0xfe) !== 0xf8) throw new FFprobeRefusal('FLAC whose first frame does not directly follow the metadata is not supported by the ffprobe port');
  const assignment = frame[3]! >> 4, sizeCode = (frame[3]! >> 1) & 7;
  const frameChannels = assignment < 8 ? assignment + 1 : assignment <= 10 ? 2 : 0;
  const frameBps = [0, 8, 12, -1, 16, 20, 24, 32][sizeCode]!;
  if (frame[4] !== 0) throw new FFprobeRefusal('FLAC whose first frame is not frame/sample 0 is not supported by the ffprobe port');
  if (frameChannels !== channels || (frameBps !== 0 && frameBps !== bps)) throw new FFprobeRefusal('FLAC whose first frame disagrees with STREAMINFO is not supported by the ffprobe port');
  const layoutMask = channelMask !== null && channelMask.toString(2).replaceAll('0', '').length === channels ? channelMask : flacLayouts[channels - 1]!;
  const stream: StreamTiming = { timeBase: { num: 1, den: sampleRate }, startTime: 0n, duration: samples > 0n ? samples : AV_NOPTS_VALUE, bitRate: 0n };
  const timing: FormatTiming = { startTime: AV_NOPTS_VALUE, duration: AV_NOPTS_VALUE, bitRate: 0n };
  estimateTimings([stream], timing, reader.size, position);
  return {
    streams: [{
      index: 0, codecName: FLAC_CODEC.name, codecLongName: FLAC_CODEC.longName, profile: null, codecType: 'audio', codecTag: 0, mimeCodecString: 'flac',
      audio: { sampleFormat: bps > 16 ? 's32' : 's16', sampleRate, channels, channelLayout: channelLayoutName(layoutMask), bitsPerSample: 0, initialPadding: 0 },
      rFrameRate: { num: 0, den: 0 }, avgFrameRate: { num: 0, den: 0 }, timeBase: stream.timeBase, startTime: stream.startTime, duration: stream.duration,
      bitRate: stream.bitRate, bitsPerRawSample: bps, nbFrames: 0n, extradataSize: 34, disposition: 0, tags: null,
    }],
    format: { nbStreams: 1, formatName: 'flac', formatLongName: 'raw FLAC', startTime: timing.startTime, duration: timing.duration, size: reader.size, bitRate: timing.bitRate, probeScore, tags: metadata.count ? metadata : null },
  };
}
