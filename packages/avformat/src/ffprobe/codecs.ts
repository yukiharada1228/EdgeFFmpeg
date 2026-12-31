// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg 9.0.2 libavcodec/codec_desc.c (names and long names),
// libavcodec/utils.c av_get_bits_per_sample and libavcodec/pcm.c
// pcm_decode_init/pcm_lut_decode_init (sample formats and the S32
// bits_per_raw_sample); see NOTICE-FFPROBE.

export interface AudioCodecInfo {
  readonly name: string;
  readonly longName: string;
  /** The decoder's sample_fmt after avcodec_open2. */
  readonly sampleFormat: string;
  /** av_get_bits_per_sample(codec_id). */
  readonly bitsPerSample: number;
  /** bits_per_raw_sample set by pcm_decode_init (only for AV_SAMPLE_FMT_S32 outputs), else 0. */
  readonly bitsPerRawSample: number;
}

const pcm = (name: string, longName: string, sampleFormat: string, bitsPerSample: number): AudioCodecInfo =>
  ({ name, longName, sampleFormat, bitsPerSample, bitsPerRawSample: sampleFormat === 's32' ? bitsPerSample : 0 });

export const audioCodecs: ReadonlyMap<string, AudioCodecInfo> = new Map([
  pcm('pcm_s16le', 'PCM signed 16-bit little-endian', 's16', 16),
  pcm('pcm_s16be', 'PCM signed 16-bit big-endian', 's16', 16),
  pcm('pcm_u16le', 'PCM unsigned 16-bit little-endian', 's16', 16),
  pcm('pcm_u16be', 'PCM unsigned 16-bit big-endian', 's16', 16),
  pcm('pcm_s8', 'PCM signed 8-bit', 'u8', 8),
  pcm('pcm_u8', 'PCM unsigned 8-bit', 'u8', 8),
  pcm('pcm_mulaw', 'PCM mu-law / G.711 mu-law', 's16', 8),
  pcm('pcm_alaw', 'PCM A-law / G.711 A-law', 's16', 8),
  pcm('pcm_s32le', 'PCM signed 32-bit little-endian', 's32', 32),
  pcm('pcm_s32be', 'PCM signed 32-bit big-endian', 's32', 32),
  pcm('pcm_u32le', 'PCM unsigned 32-bit little-endian', 's32', 32),
  pcm('pcm_u32be', 'PCM unsigned 32-bit big-endian', 's32', 32),
  pcm('pcm_s24le', 'PCM signed 24-bit little-endian', 's32', 24),
  pcm('pcm_s24be', 'PCM signed 24-bit big-endian', 's32', 24),
  pcm('pcm_u24le', 'PCM unsigned 24-bit little-endian', 's32', 24),
  pcm('pcm_u24be', 'PCM unsigned 24-bit big-endian', 's32', 24),
  pcm('pcm_f32be', 'PCM 32-bit floating point big-endian', 'flt', 32),
  pcm('pcm_f32le', 'PCM 32-bit floating point little-endian', 'flt', 32),
  pcm('pcm_f64be', 'PCM 64-bit floating point big-endian', 'dbl', 64),
  pcm('pcm_f64le', 'PCM 64-bit floating point little-endian', 'dbl', 64),
].map(info => [info.name, info]));

export const FLAC_CODEC = { name: 'flac', longName: 'FLAC (Free Lossless Audio Codec)' } as const;
