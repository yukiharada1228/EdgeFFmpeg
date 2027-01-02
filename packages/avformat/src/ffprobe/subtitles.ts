// SPDX-License-Identifier: LGPL-2.1-or-later
// ffprobe fields of SRT ("srt" demuxer, subrip decoder), ASS ("ass" demuxer, ass decoder) and WebVTT ("webvtt" demuxer
// and decoder) inputs: the single subtitle stream of libavformat/srtdec.c, assdec.c and webvttdec.c (time bases 1/1000,
// 1/100 and 1/1000, the ASS header as extradata, the WebVTT identifier and settings packet side data, no
// start time or duration after avformat_find_stream_info), and, with -show_packets, the queued packets read in order
// (libavformat/demux.c update_initial_timestamps setting the stream start time from the first packet). MicroDVD
// (frame time base, {DEFAULT} extradata), MPL2 (1/10) and LRC (1/1000000, format tags) inputs follow
// libavformat/microdvddec.c, mpl2dec.c and lrcdec.c; SAMI, SubViewer 1/2, VPlayer, RealText, JACOsub, Spruce STL, PJS,
// MPSub and AQTitle inputs their libavformat demuxers (samidec.c ... aqtitledec.c). See ../../NOTICE-SUBTITLES,
// ../../NOTICE-WEBVTT, ../../NOTICE-MICRODVD-MPL2-LRC, ../../NOTICE-LEGACY-TEXT-SUBTITLES and NOTICE-FFPROBE.
import {openAss, openLegacyTextSubtitle, openLrc, openMicrodvd, openMpl2, openSrt, openWebvtt, RELATIVE_TS_BASE, SubtitleDemuxError, SubtitleReadHeaderError} from '@edge-ffmpeg/containers';
import type {SubtitlePacket} from '@edge-ffmpeg/containers';
import {ProbeInvalidData} from './io.js';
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
  sami: {codec: 'sami', codecLong: 'SAMI subtitle', formatLong: 'SAMI subtitle format', den: 1000},
  subviewer: {codec: 'subviewer', codecLong: 'SubViewer subtitle', formatLong: 'SubViewer subtitle format', den: 1000},
  subviewer1: {codec: 'subviewer1', codecLong: 'SubViewer v1 subtitle', formatLong: 'SubViewer v1 subtitle format', den: 1},
  vplayer: {codec: 'vplayer', codecLong: 'VPlayer subtitle', formatLong: 'VPlayer subtitles', den: 100},
  realtext: {codec: 'realtext', codecLong: 'RealText subtitle', formatLong: 'RealText subtitle format', den: 100},
  jacosub: {codec: 'jacosub', codecLong: 'JACOsub subtitle', formatLong: 'JACOsub subtitle format', den: 100},
  stl: {codec: 'stl', codecLong: 'Spruce subtitle format', formatLong: 'Spruce subtitle format', den: 100},
  pjs: {codec: 'pjs', codecLong: 'PJS (Phoenix Japanimation Society) subtitle', formatLong: 'PJS (Phoenix Japanimation Society) subtitles', den: 10},
  mpsub: {codec: 'text', codecLong: 'raw UTF-8 text', formatLong: 'MPlayer subtitles', den: 0},
  aqtitle: {codec: 'text', codecLong: 'raw UTF-8 text', formatLong: 'AQTitle subtitles', den: 25},
} as const;
export type ProbedSubtitleFormat = keyof typeof NAMES;

export async function probeSubtitles(reader: ProbeReader, format: ProbedSubtitleFormat, probeScore: number, readPackets: boolean): Promise<ProbedFile> {
  const data = await readAll(reader);
  let input;
  try {
    input = format === 'srt' ? openSrt(data) : format === 'ass' ? openAss(data) : format === 'webvtt' ? openWebvtt(data)
      : format === 'microdvd' ? openMicrodvd(data) : format === 'mpl2' ? openMpl2(data) : format === 'lrc' ? openLrc(data) : openLegacyTextSubtitle(format, data);
  }
  catch (error) {
    // A failing read_header: "<file>: <AVERROR text>".
    if (error instanceof SubtitleReadHeaderError) throw new ProbeInvalidData(null, format, error.reason);
    if (error instanceof SubtitleDemuxError) throw new FFprobeRefusal(error.message);
    throw error;
  }
  const packets: SubtitlePacket[] = readPackets ? [...input.all] : [];
  let startTime = AV_NOPTS_VALUE;
  // update_initial_timestamps on the packets with a pts (compute_pkt_fields skips packets without pts, dts and a
  // positive duration, like the aqtitle text before any marker), from the initial cur_dts RELATIVE_TS_BASE: first_dts
  // needs dts >= INT_MIN relative to cur_dts and a dts outside the relative range; a packet failing that still advances
  // cur_dts by its duration (av_add_stable) when the duration is not negative, and the next packet tries again.
  if (readPackets) {
    let curDts = RELATIVE_TS_BASE;
    for (const packet of packets) {
      if (packet.pts === AV_NOPTS_VALUE) continue;
      const raw = packet.relative ? packet.pts + RELATIVE_TS_BASE : packet.pts;
      if (curDts >= INT32_MIN + RELATIVE_TS_BASE && raw >= INT32_MIN + (curDts - RELATIVE_TS_BASE) && !packet.relative) { startTime = raw; break; }
      if (!packet.relative && curDts === RELATIVE_TS_BASE) throw new FFprobeRefusal('Subtitle packets before INT_MIN ticks are not supported with -show_packets (Native defers the stream start time)');
      if (packet.duration < 0n) continue;
      // av_add_stable(time_base, pts, duration * time_base, 1): exact for an int duration that does not overflow.
      if (packet.duration > 0x7fffffffn || raw > ((1n << 63n) - 1n) - packet.duration) throw new FFprobeRefusal('Subtitle packets in the relative timestamp range (or after one) with a duration that overflows the stream cur_dts are not supported with -show_packets');
      curDts = raw + packet.duration;
    }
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
