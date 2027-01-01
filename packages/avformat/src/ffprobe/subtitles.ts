// SPDX-License-Identifier: LGPL-2.1-or-later
// ffprobe fields of SRT ("srt" demuxer, subrip decoder), ASS ("ass" demuxer, ass decoder) and WebVTT ("webvtt" demuxer
// and decoder) inputs: the single subtitle stream of libavformat/srtdec.c, assdec.c and webvttdec.c (time bases 1/1000,
// 1/100 and 1/1000, the ASS header as extradata, the WebVTT identifier and settings packet side data, no
// start time or duration after avformat_find_stream_info), and, with -show_packets, the queued packets read in order
// (libavformat/demux.c update_initial_timestamps setting the stream start time from the first packet). MicroDVD
// (frame time base, {DEFAULT} extradata), MPL2 (1/10) and LRC (1/1000000, format tags) inputs follow
// libavformat/microdvddec.c, mpl2dec.c and lrcdec.c. See ../../NOTICE-SUBTITLES, ../../NOTICE-WEBVTT,
// ../../NOTICE-MICRODVD-MPL2-LRC and NOTICE-FFPROBE.
import {openAss, openLrc, openMicrodvd, openMpl2, openSrt, openWebvtt, SubtitleDemuxError} from '@edge-ffmpeg/containers';
import type {SubtitlePacket} from '@edge-ffmpeg/containers';
import type {ProbeReader} from './io.js';
import {FFprobeRefusal} from './options.js';
import {Dict} from './dict.js';
import {AV_NOPTS_VALUE} from './show.js';
import type {ProbePacket} from './show.js';
import type {ProbedFile} from './wav.js';

const INT32_MIN = -2147483648n;

/** Reads a whole text subtitle input (bounded by the probe budget). */
async function readAll(reader: ProbeReader): Promise<Uint8Array> {
  if (reader.size > BigInt(reader.maxTotalBytes)) throw new FFprobeRefusal('Text subtitle input exceeds the ffprobe read budget');
  return reader.read(0n, Number(reader.size));
}

const NAMES = {
  srt: {codec: 'subrip', codecLong: 'SubRip subtitle', formatLong: 'SubRip subtitle', den: 1000},
  ass: {codec: 'ass', codecLong: 'ASS (Advanced SSA) subtitle', formatLong: 'SSA (SubStation Alpha) subtitle', den: 100},
  webvtt: {codec: 'webvtt', codecLong: 'WebVTT subtitle', formatLong: 'WebVTT subtitle', den: 1000},
  microdvd: {codec: 'microdvd', codecLong: 'MicroDVD subtitle', formatLong: 'MicroDVD subtitle format', den: 0},
  mpl2: {codec: 'mpl2', codecLong: 'MPL2 subtitle', formatLong: 'MPL2 subtitles', den: 10},
  lrc: {codec: 'text', codecLong: 'raw UTF-8 text', formatLong: 'LRC lyrics', den: 1000000},
} as const;
export type ProbedSubtitleFormat = keyof typeof NAMES;

export async function probeSubtitles(reader: ProbeReader, format: ProbedSubtitleFormat, probeScore: number, readPackets: boolean): Promise<ProbedFile> {
  const data = await readAll(reader);
  let input;
  try {
    input = format === 'srt' ? openSrt(data) : format === 'ass' ? openAss(data) : format === 'webvtt' ? openWebvtt(data)
      : format === 'microdvd' ? openMicrodvd(data) : format === 'mpl2' ? openMpl2(data) : openLrc(data);
  }
  catch (error) { if (error instanceof SubtitleDemuxError) throw new FFprobeRefusal(error.message); throw error; }
  const packets: SubtitlePacket[] = readPackets ? [...input.all] : [];
  let startTime = AV_NOPTS_VALUE;
  if (readPackets && packets.length) {
    // update_initial_timestamps on the first packet: first_dts needs dts >= INT_MIN relative to the initial cur_dts.
    if (packets[0]!.pts < INT32_MIN) throw new FFprobeRefusal('Subtitle packets before INT_MIN ticks are not supported with -show_packets (Native defers the stream start time)');
    startTime = packets[0]!.pts;
  }
  const probePackets: ProbePacket[] = packets.map(packet => ({
    streamIndex: 0, pts: packet.pts, dts: packet.pts, duration: packet.duration, size: packet.data.length, pos: packet.pos, flags: 1,
    sideData: [
      ...(packet.position ? [{type: 'Subtitle Position' as const}] : []),
      ...(packet.identifier ? [{type: 'WebVTT ID' as const}] : []),
      ...(packet.settings ? [{type: 'WebVTT Settings' as const}] : []),
    ],
  }));
  const names = NAMES[format];
  let tags: Dict | null = null;
  if (input.metadata.length) { tags = new Dict(); for (const [key, value] of input.metadata) tags.entries.push({key, value}); }
  return {
    streams: [{
      index: 0, codecName: names.codec, codecLongName: names.codecLong, profile: null, codecType: 'subtitle', codecTag: 0,
      mimeCodecString: null, subtitle: {width: 0, height: 0},
      rFrameRate: {num: 0, den: 0}, avgFrameRate: {num: 0, den: 0}, timeBase: {num: Number(input.timeBase.num), den: Number(input.timeBase.den)},
      startTime, duration: AV_NOPTS_VALUE, bitRate: 0n, bitsPerRawSample: 0, nbFrames: 0n,
      extradataSize: input.extradata?.length ?? 0, disposition: 0, tags: null,
      ...(readPackets ? {readPackets: BigInt(packets.length)} : {}),
    }],
    format: {
      nbStreams: 1, formatName: format, formatLongName: names.formatLong, startTime: AV_NOPTS_VALUE, duration: AV_NOPTS_VALUE,
      size: reader.size, bitRate: 0n, probeScore, tags,
    },
    packets: probePackets,
  };
}
