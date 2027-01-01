// SPDX-License-Identifier: LGPL-2.1-or-later
// ffprobe fields of raw H.264 inputs, adapted from FFmpeg 9.0.2 fftools/ffprobe.c show_stream/show_format/show_packet
// over the AVStream state H264RawInput reproduces (libavformat/h264dec.c, rawdec.c ff_raw_video_read_header and the
// demux.c find_stream_info of a stream without timestamps), the H.264 decoder-derived values shared with the MPEG-TS
// port (./mpegts.ts) and the exported h264 decoder options (is_avc, nal_length_size). See NOTICE-FFPROBE and
// ../../NOTICE-H264-RAW-DEMUXER.
import type { ReadHandle } from '@edge-ffmpeg/core';
import { parseVideoFrameRate } from '@edge-ffmpeg/avutil';
import type { Rational } from '@edge-ffmpeg/avutil';
import { H264RawInput } from '../h264-raw-input.js';
import type { H264RawInputInfo, H264RawPacket } from '../h264-raw-input.js';
import { MpegTsError } from '../mpegts-input-ts.js';
import { ProbeInvalidData } from './io.js';
import type { ProbeReader } from './io.js';
import { FFprobeRefusal } from './options.js';
import { AV_NOPTS_VALUE } from './show.js';
import type { ProbePacket, ProbeStream } from './show.js';
import type { ProbedFile } from './wav.js';
import { CHROMA_LOCATIONS, FIELD_ORDERS, H264_LONG_NAME, H264_PROFILES } from './mpegts.js';

const hex2 = (value: number): string => value.toString(16).padStart(2, '0');
const unsupported = (message: string): never => { throw new FFprobeRefusal(message); };

/** The ffprobe view of an opened raw H.264 input and, with -show_packets, its packets in demuxing order. */
export function h264RawProbedFile(info: H264RawInputInfo, packets: readonly H264RawPacket[] | null): ProbedFile {
  const v = info.stream, sps = v.sps, profile = H264_PROFILES[v.profile];
  if (profile === undefined) unsupported(`ffprobe H.264 profile ${v.profile} is not implemented`);
  if (sps.colourDescription) unsupported('ffprobe fields of H.264 streams with a VUI colour description are not implemented');
  if (sps.bitDepth !== 8 || sps.chromaFormatIdc !== 1) unsupported('ffprobe fields of H.264 streams other than 8-bit 4:2:0 are not implemented');
  const full = sps.videoSignalType && sps.fullRange, q = (r: Rational) => ({ num: Number(r.num), den: Number(r.den) });
  const stream: ProbeStream = {
    index: 0, codecName: 'h264', codecLongName: H264_LONG_NAME, profile: profile!, codecType: 'video', codecTag: 0,
    mimeCodecString: `avc1.${hex2(sps.profileIdc)}${hex2(sps.constraintFlags)}${hex2(sps.levelIdc)}`,
    video: {
      width: v.width, height: v.height, codedWidth: v.width, codedHeight: v.height, hasBFrames: v.hasBFrames,
      sampleAspectRatio: sps.sar.num && sps.sar.den ? { num: sps.sar.num, den: sps.sar.den } : null,
      pixelFormat: full ? 'yuvj420p' : 'yuv420p', level: v.level, colorRange: sps.videoSignalType ? (sps.fullRange ? 'pc' : 'tv') : null,
      colorSpace: null, colorTransfer: null, colorPrimaries: null, chromaLocation: CHROMA_LOCATIONS[sps.chromaLocation] ?? null, fieldOrder: FIELD_ORDERS[v.fieldOrder] ?? null,
    },
    privateFields: [['is_avc', 'false'], ['nal_length_size', '0']],
    rFrameRate: q(v.rFrameRate), avgFrameRate: q(v.avgFrameRate), timeBase: q(v.timeBase),
    startTime: AV_NOPTS_VALUE, duration: AV_NOPTS_VALUE, bitRate: 0n, bitsPerRawSample: sps.bitDepth, nbFrames: 0n,
    extradataSize: v.extradata.length, disposition: 0, tags: null,
  };
  const rows: ProbePacket[] | undefined = packets?.map(packet => ({ streamIndex: 0, pts: packet.pts, dts: packet.dts, duration: packet.duration, size: packet.data.length, pos: BigInt(packet.pos), flags: packet.flags, sideData: [] }));
  return {
    streams: [stream],
    format: { nbStreams: 1, nbPrograms: 0, formatName: 'h264', formatLongName: 'raw H.264 video', startTime: AV_NOPTS_VALUE, duration: AV_NOPTS_VALUE, size: info.size, bitRate: 0n, probeScore: info.probeScore, tags: null },
    ...(rows ? { packets: rows } : {}),
  };
}

/** -framerate as the raw demuxer's AVOption (av_parse_video_rate), refused like av_opt_set. */
export function h264ProbeFramerate(value: string | undefined): Rational {
  if (value === undefined) return { num: 25n, den: 1n };
  try { return parseVideoFrameRate(value); }
  // Native logs the AVOption errors on the "generic raw video demuxer" context and fails with EINVAL: refused here.
  catch { throw new FFprobeRefusal(`Invalid -framerate value '${value}': Native fails to open the input (Unable to parse "framerate" option value as video rate)`); }
}

export async function probeH264Raw(reader: ProbeReader, probeScore: number, framerate: Rational, showPackets: boolean): Promise<ProbedFile> {
  const handle: ReadHandle = { size: reader.size, readAt: (offset, length) => reader.read(offset, length) };
  try {
    const input = await H264RawInput.open(handle, { framerate, maxReadBytes: reader.maxReadBytes, signal: reader.signal ?? new AbortController().signal, probeScore });
    if (!showPackets) return h264RawProbedFile(input.info, null);
    const packets: H264RawPacket[] = [];
    for await (const packet of input.packets()) packets.push(packet);
    return h264RawProbedFile(input.info, packets);
  } catch (error) {
    if (error instanceof MpegTsError) {
      if (error.code === 'invalid-data') throw new ProbeInvalidData(null, 'h264');
      throw new FFprobeRefusal(`Raw H.264 input is not supported by the ffprobe port: ${error.message}`);
    }
    throw error;
  }
}
