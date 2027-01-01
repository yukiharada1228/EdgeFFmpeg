// SPDX-License-Identifier: LGPL-2.1-or-later
// ffprobe fields of scoped MPEG-TS inputs, adapted from FFmpeg 9.0.2
// fftools/ffprobe.c show_stream/show_format over the AVStream state MpegTsInput
// reproduces (libavformat/mpegts.c, demux.c find_stream_info and the PTS
// duration estimate), the H.264 decoder-derived values (libavcodec/h264_slice.c,
// h2645_vui.c, h264_parse.c ff_h264_get_profile), the exported h264 decoder
// options (is_avc, nal_length_size) and mpegts demuxer options (ts_id,
// ts_packetsize), and libavcodec/codec_par.c ff_make_codec_str. See
// NOTICE-FFPROBE and ../../NOTICE-MPEGTS.
import type { ReadHandle } from '@edge-ffmpeg/core';
import { MpegTsInput } from '../mpegts-input-demux.js';
import type { TsInputInfo } from '../mpegts-input-demux.js';
import { MpegTsError } from '../mpegts-input-ts.js';
import { Dict } from './dict.js';
import { ProbeInvalidData } from './io.js';
import type { ProbeReader } from './io.js';
import { FFprobeRefusal } from './options.js';
import { AV_NOPTS_VALUE } from './show.js';
import type { ProbeStream } from './show.js';
import type { ProbedFile } from './wav.js';

/** ff_h264_get_profile names (avcodec_profile_name for AV_CODEC_ID_H264). */
export const H264_PROFILES: Readonly<Record<number, string>> = { 66: 'Baseline', [66 | 0x200]: 'Constrained Baseline', 77: 'Main', 88: 'Extended', 100: 'High', 110: 'High 10', [110 | 0x800]: 'High 10 Intra', 122: 'High 4:2:2', [122 | 0x800]: 'High 4:2:2 Intra', 244: 'High 4:4:4 Predictive', [244 | 0x800]: 'High 4:4:4 Intra', 44: 'CAVLC 4:4:4' };
/** av_chroma_location_name for AVCHROMA_LOC_LEFT..BOTTOM (index 0, unspecified, prints the optional fallback). */
export const CHROMA_LOCATIONS: readonly (string | null)[] = [null, 'left', 'center', 'topleft', 'top', 'bottomleft', 'bottom'];
export const FIELD_ORDERS: readonly (string | null)[] = [null, 'progressive', 'tt', 'bb', 'tb', 'bt'];
export const H264_LONG_NAME = 'H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10';
export const MPEG_AUDIO_LONG_NAMES: Readonly<Record<'mp1' | 'mp2' | 'mp3', string>> = { mp3: 'MP3 (MPEG audio layer 3)', mp2: 'MP2 (MPEG audio layer 2)', mp1: 'MP1 (MPEG audio layer 1)' };
/** ff_make_codec_str: "mp4a.40.<object type>" with the MPEG-1 audio object types 32..34. */
export const MPEG_AUDIO_MIME: Readonly<Record<'mp1' | 'mp2' | 'mp3', string>> = { mp3: 'mp4a.40.34', mp2: 'mp4a.40.33', mp1: 'mp4a.40.32' };
const hex2 = (value: number): string => value.toString(16).padStart(2, '0');

const unsupported = (message: string): never => { throw new FFprobeRefusal(message); };

/** The ffprobe view of an analysed transport stream. */
export function mpegTsProbedFile(info: TsInputInfo): ProbedFile {
  const privateDemuxer: [string, string][] = [['ts_id', String(info.transportStreamId)], ['ts_packetsize', String(info.packetSize)]];
  const streams: ProbeStream[] = info.streams.map(stream => {
    if (!stream.supported) unsupported(`ffprobe fields of MPEG-TS ${stream.codec} streams (stream type 0x${stream.streamType.toString(16)}) are not implemented`);
    const tags = new Dict();
    if (stream.language !== null) tags.entries.push({ key: 'language', value: stream.language });
    const common = {
      index: stream.index, codecTag: stream.streamType, id: stream.pid, timeBase: { num: Number(stream.timeBase.num), den: Number(stream.timeBase.den) },
      startTime: stream.startTime ?? AV_NOPTS_VALUE, duration: stream.duration ?? AV_NOPTS_VALUE, nbFrames: 0n, disposition: 0, tags: tags.count ? tags : null,
    };
    if (stream.video) {
      const v = stream.video, sps = v.sps, profile = H264_PROFILES[v.profile];
      if (profile === undefined) unsupported(`ffprobe H.264 profile ${v.profile} is not implemented`);
      if (sps.colourDescription) unsupported('ffprobe fields of H.264 streams with a VUI colour description are not implemented');
      const full = sps.videoSignalType && sps.fullRange;
      return {
        ...common, codecName: 'h264', codecLongName: H264_LONG_NAME, profile: profile!, codecType: 'video', mimeCodecString: `avc1.${hex2(sps.profileIdc)}${hex2(sps.constraintFlags)}${hex2(sps.levelIdc)}`,
        video: {
          width: v.width, height: v.height, codedWidth: v.width, codedHeight: v.height, hasBFrames: v.hasBFrames,
          sampleAspectRatio: sps.sar.num && sps.sar.den ? { num: sps.sar.num, den: sps.sar.den } : null,
          pixelFormat: full ? 'yuvj420p' : 'yuv420p', level: v.level, colorRange: sps.videoSignalType ? (sps.fullRange ? 'pc' : 'tv') : null,
          colorSpace: null, colorTransfer: null, colorPrimaries: null, chromaLocation: CHROMA_LOCATIONS[sps.chromaLocation] ?? null, fieldOrder: FIELD_ORDERS[v.fieldOrder] ?? null,
        },
        privateFields: [['is_avc', 'false'], ['nal_length_size', '0'], ...privateDemuxer],
        rFrameRate: { num: Number(v.rFrameRate.num), den: Number(v.rFrameRate.den) }, avgFrameRate: { num: Number(v.avgFrameRate.num), den: Number(v.avgFrameRate.den) },
        bitRate: 0n, bitsPerRawSample: sps.bitDepth, extradataSize: v.extradata?.length ?? 0,
      };
    }
    const a = stream.audio!;
    if (a.channels !== 1 && a.channels !== 2) unsupported('ffprobe fields of MPEG-TS audio with more than two channels are not implemented');
    return {
      ...common, codecName: a.codec, codecLongName: MPEG_AUDIO_LONG_NAMES[a.codec], profile: null, codecType: 'audio', mimeCodecString: MPEG_AUDIO_MIME[a.codec],
      audio: { sampleFormat: 'fltp', sampleRate: a.sampleRate, channels: a.channels, channelLayout: a.channels === 1 ? 'mono' : 'stereo', bitsPerSample: 0, initialPadding: 0 },
      privateFields: privateDemuxer, rFrameRate: { num: 0, den: 0 }, avgFrameRate: { num: 0, den: 0 }, bitRate: BigInt(a.bitRate > 0 ? a.bitRate : 0), bitsPerRawSample: 0, extradataSize: 0,
    };
  });
  // The PAT program (av_new_program with the service id) and every PMT stream added by av_program_add_stream_index in
  // PMT order; update_av_program_info records the PCR PID. Program metadata (the SDT service names) is not modelled.
  const programs = info.programNumber !== null && info.pmtPid !== null && info.pcrPid !== null
    ? [{ id: info.programNumber, programNum: info.programNumber, pmtPid: info.pmtPid, pcrPid: info.pcrPid, streamIndexes: streams.map(stream => stream.index) }]
    : undefined;
  return {
    streams,
    ...(programs ? { programs } : {}),
    format: {
      nbStreams: streams.length, nbPrograms: info.programNumber === null ? 0 : 1, formatName: 'mpegts', formatLongName: 'MPEG-TS (MPEG-2 Transport Stream)',
      startTime: info.startTime ?? AV_NOPTS_VALUE, duration: info.duration ?? AV_NOPTS_VALUE, size: info.size, bitRate: info.bitRate ?? 0n, probeScore: info.probeScore, tags: null,
    },
  };
}

export async function probeMpegTs(reader: ProbeReader, probeScore: number): Promise<ProbedFile> {
  const handle: ReadHandle = { size: reader.size, readAt: (offset, length) => reader.read(offset, length) };
  let info: TsInputInfo;
  try {
    info = (await MpegTsInput.open(handle, { maxReadBytes: reader.maxReadBytes, signal: reader.signal ?? new AbortController().signal, probeScore })).info;
  } catch (error) {
    if (error instanceof MpegTsError) {
      if (error.code === 'invalid-data') throw new ProbeInvalidData(null, 'mpegts');
      throw new FFprobeRefusal(`MPEG-TS input is not supported by the ffprobe port: ${error.message}`);
    }
    throw error;
  }
  return mpegTsProbedFile(info);
}
