// SPDX-License-Identifier: LGPL-2.1-or-later
// ffprobe fields of raw HEVC inputs, adapted from FFmpeg 9.0.2 fftools/ffprobe.c show_stream/show_format/show_packet over
// the AVStream state HevcRawInput reproduces (libavformat/hevcdec.c, rawdec.c ff_raw_video_read_header and the demux.c
// find_stream_info of a stream without timestamps), the values libavcodec/hevc/hevcdec.c export_stream_params writes
// (including the coded size of the decoder ffprobe opens with the extradata), libavcodec/profiles.c ff_hevc_profiles,
// libavformat/codecstring.c (no MIME codec string without an hvc1 tag) and the exported hevc decoder options
// (view_ids_available, view_pos_available). See NOTICE-FFPROBE and ../../NOTICE-HEVC-RAW-DEMUXER.
import type { ReadHandle } from '@edge-ffmpeg/core';
import type { Rational } from '@edge-ffmpeg/avutil';
import { HevcRawInput } from '../hevc-raw-input.js';
import type { HevcRawInputInfo, HevcRawPacket } from '../hevc-raw-input.js';
import { MpegTsError } from '../mpegts-input-ts.js';
import { ProbeInvalidData } from './io.js';
import type { ProbeReader } from './io.js';
import { FFprobeRefusal } from './options.js';
import { AV_NOPTS_VALUE } from './show.js';
import type { ProbePacket, ProbeStream } from './show.js';
import type { ProbedFile } from './wav.js';
import { CHROMA_LOCATIONS } from './mpegts.js';

export const HEVC_LONG_NAME = 'H.265 / HEVC (High Efficiency Video Coding)';
/** ff_hevc_profiles. */
export const HEVC_PROFILES: Readonly<Record<number, string>> = { 1: 'Main', 2: 'Main 10', 3: 'Main Still Picture', 4: 'Rext', 6: 'Multiview Main', 9: 'Scc' };

/** The ffprobe view of an opened raw HEVC input and, with -show_packets, its packets in demuxing order. */
export function hevcRawProbedFile(info: HevcRawInputInfo, packets: readonly HevcRawPacket[] | null): ProbedFile {
  const v = info.stream, sps = v.sps, vui = sps.vui, q = (r: Rational) => ({ num: Number(r.num), den: Number(r.den) });
  // export_stream_params: AVCHROMA_LOC_LEFT without chroma location info, the signalled location otherwise (4:2:0 only).
  const chroma = sps.chromaFormatIdc !== 1 ? 0 : vui.chromaLocInfo ? (vui.chromaSampleLocTop <= 5 ? vui.chromaSampleLocTop + 1 : 0) : 1;
  const stream: ProbeStream = {
    index: 0, codecName: 'hevc', codecLongName: HEVC_LONG_NAME, profile: HEVC_PROFILES[v.profile] ?? String(v.profile), codecType: 'video', codecTag: 0, mimeCodecString: null,
    video: {
      width: v.width, height: v.height, codedWidth: sps.width, codedHeight: sps.height, hasBFrames: v.hasBFrames,
      sampleAspectRatio: vui.sar.num > 0 && vui.sar.den > 0 ? reduceSar(vui.sar) : null,
      pixelFormat: sps.pixFmt, level: v.level, colorRange: vui.videoSignalType && vui.fullRange ? 'pc' : 'tv',
      colorSpace: null, colorTransfer: null, colorPrimaries: null, chromaLocation: CHROMA_LOCATIONS[chroma] ?? null, fieldOrder: null,
    },
    privateFields: [['view_ids_available', ''], ['view_pos_available', '']],
    rFrameRate: q(v.rFrameRate), avgFrameRate: q(v.avgFrameRate), timeBase: q(v.timeBase),
    startTime: AV_NOPTS_VALUE, duration: AV_NOPTS_VALUE, bitRate: 0n, bitsPerRawSample: 0, nbFrames: 0n,
    extradataSize: v.extradata.length, disposition: 0, tags: null,
  };
  const rows: ProbePacket[] | undefined = packets?.map(packet => ({ streamIndex: 0, pts: packet.pts, dts: packet.dts, duration: packet.duration, size: packet.data.length, pos: BigInt(packet.pos), flags: packet.flags, sideData: [] }));
  return {
    streams: [stream],
    format: { nbStreams: 1, nbPrograms: 0, formatName: 'hevc', formatLongName: 'raw HEVC video', startTime: AV_NOPTS_VALUE, duration: AV_NOPTS_VALUE, size: info.size, bitRate: 0n, probeScore: info.probeScore, tags: null },
    ...(rows ? { packets: rows } : {}),
  };
}
/** ff_set_sar keeps the SPS value; av_reduce happens in av_guess_sample_aspect_ratio's callers only for display. */
function reduceSar(sar: { num: number; den: number }): { num: number; den: number } { let a = sar.num, b = sar.den; while (b) [a, b] = [b, a % b]; return { num: sar.num / a, den: sar.den / a }; }

export async function probeHevcRaw(reader: ProbeReader, probeScore: number, framerate: Rational, showPackets: boolean): Promise<ProbedFile> {
  const handle: ReadHandle = { size: reader.size, readAt: (offset, length) => reader.read(offset, length) };
  try {
    const input = await HevcRawInput.open(handle, { framerate, maxReadBytes: reader.maxReadBytes, signal: reader.signal ?? new AbortController().signal, probeScore });
    if (!showPackets) return hevcRawProbedFile(input.info, null);
    const packets: HevcRawPacket[] = [];
    for await (const packet of input.packets()) packets.push(packet);
    return hevcRawProbedFile(input.info, packets);
  } catch (error) {
    if (error instanceof MpegTsError) {
      if (error.code === 'invalid-data') throw new ProbeInvalidData(null, 'hevc');
      throw new FFprobeRefusal(`Raw HEVC input is not supported by the ffprobe port: ${error.message}`);
    }
    throw error;
  }
}
