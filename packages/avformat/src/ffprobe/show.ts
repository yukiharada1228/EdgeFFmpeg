// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg 9.0.2 fftools/ffprobe.c (the sections table, show_stream,
// show_streams, show_programs/show_program, show_stream_groups, show_format,
// print_dispositions, show_tags, print_pkt_side_data's section) and
// fftools/textformat/avtextformat.c (avtext_print_time/ts/rational and
// value_string without units or prefixes); see NOTICE-FFPROBE.
import { reduceBoundedRational } from '@edge-ffmpeg/avutil';
import type { Dict } from './dict.js';
import { PRINT_STRING_OPTIONAL, PRINT_STRING_VALIDATE, TextFormatContext } from './textformat.js';
import type { Section } from './textformat.js';
import { section } from './sections.js';

export const AV_NOPTS_VALUE = -(1n << 63n);

export const sections = Object.freeze({
  root: section('ROOT'),
  programs: section('PROGRAMS'),
  program: section('PROGRAM'),
  programTags: section('PROGRAM_TAGS'),
  programStreams: section('PROGRAM_STREAMS'),
  streamGroups: section('STREAM_GROUPS'),
  streams: section('STREAMS'),
  stream: section('STREAM'),
  streamDisposition: section('STREAM_DISPOSITION'),
  streamTags: section('STREAM_TAGS'),
  format: section('FORMAT'),
  formatTags: section('FORMAT_TAGS'),
  streamSideDataList: section('STREAM_SIDE_DATA_LIST'),
  streamSideData: section('STREAM_SIDE_DATA'),
  packets: section('PACKETS'),
  packet: section('PACKET'),
  packetTags: section('PACKET_TAGS'),
  packetSideDataList: section('PACKET_SIDE_DATA_LIST'),
  packetSideData: section('PACKET_SIDE_DATA'),
} satisfies Record<string, Section>);

/** show_stream's section_header/section_disposition/section_tags per container (a stream of the streams array, or of a program). */
const streamContainers = {
  streams: { stream: section('STREAM'), disposition: section('STREAM_DISPOSITION'), tags: section('STREAM_TAGS') },
  program: { stream: section('PROGRAM_STREAM'), disposition: section('PROGRAM_STREAM_DISPOSITION'), tags: section('PROGRAM_STREAM_TAGS') },
} as const;

/** The do_show_* gates inside show_stream, show_program, show_format and show_packet (all true for -show_streams/-show_format/-show_packets). */
export interface ShowGates {
  readonly streamDisposition: boolean;
  readonly streamTags: boolean;
  readonly formatTags: boolean;
  readonly packetTags: boolean;
  readonly programTags: boolean;
}
export const SHOW_ALL: ShowGates = Object.freeze({ streamDisposition: true, streamTags: true, formatTags: true, packetTags: true, programTags: true });

export interface ProbeRational { readonly num: number; readonly den: number }

export interface ProbeAudioParameters {
  /** av_get_sample_fmt_name, or null for AV_SAMPLE_FMT_NONE. */
  readonly sampleFormat: string | null;
  readonly sampleRate: number;
  readonly channels: number;
  /** av_channel_layout_describe, or null for AV_CHANNEL_ORDER_UNSPEC. */
  readonly channelLayout: string | null;
  /** av_get_bits_per_sample(codec_id). */
  readonly bitsPerSample: number;
  readonly initialPadding: number;
}

/** The video codecpar/decoder-context fields show_stream prints (names as the av_*_name helpers return them). */
export interface ProbeVideoParameters {
  readonly width: number;
  readonly height: number;
  /** The opened decoder context's coded size. */
  readonly codedWidth: number;
  readonly codedHeight: number;
  /** codecpar->video_delay. */
  readonly hasBFrames: number;
  /** av_guess_sample_aspect_ratio; null when its numerator is 0. */
  readonly sampleAspectRatio: ProbeRational | null;
  /** av_get_pix_fmt_name, or null for AV_PIX_FMT_NONE. */
  readonly pixelFormat: string | null;
  readonly level: number;
  /** av_color_*_name; null for the unspecified values (printed as the optional "unknown"). */
  readonly colorRange: string | null;
  readonly colorSpace: string | null;
  readonly colorTransfer: string | null;
  readonly colorPrimaries: string | null;
  /** av_chroma_location_name; null for AVCHROMA_LOC_UNSPECIFIED. */
  readonly chromaLocation: string | null;
  /** progressive/tt/bb/tb/bt, or null for AV_FIELD_UNKNOWN. */
  readonly fieldOrder: string | null;
}

/** One codecpar coded side data entry: only types whose fields print_pkt_side_data does not expand are modelled. */
export interface ProbeSideData { readonly type: 'Replay Gain' }

/** The AVStream/AVCodecParameters/decoder-context fields show_stream reads. */
export interface ProbeStream {
  readonly index: number;
  readonly codecName: string;
  readonly codecLongName: string;
  /** avcodec_profile_name or the numeric profile; null prints the optional "unknown". */
  readonly profile: string | null;
  readonly codecType: 'audio' | 'video' | 'subtitle';
  readonly codecTag: number;
  readonly mimeCodecString: string | null;
  /** Present for audio streams. */
  readonly audio?: ProbeAudioParameters;
  /** Present for video streams. */
  readonly video?: ProbeVideoParameters;
  /** Present for subtitle streams: codecpar width/height (0 prints the optional "N/A"). */
  readonly subtitle?: { readonly width: number; readonly height: number };
  /** nb_streams_packets when packets were read (-show_packets); absent prints the optional "N/A". */
  readonly readPackets?: bigint;
  /** AV_OPT_FLAG_EXPORT options of the decoder, then of the demuxer (print_private_data), as av_opt_get strings. */
  readonly privateFields?: readonly (readonly [string, string])[];
  /** stream->id for AVFMT_SHOW_IDS demuxers; absent prints the optional "N/A". */
  readonly id?: number;
  /** dec_ctx->rc_max_rate. */
  readonly maxBitRate?: bigint;
  readonly sideData?: readonly ProbeSideData[];
  readonly rFrameRate: ProbeRational;
  readonly avgFrameRate: ProbeRational;
  readonly timeBase: ProbeRational;
  /** AV_NOPTS_VALUE when unknown. */
  readonly startTime: bigint;
  readonly duration: bigint;
  readonly bitRate: bigint;
  readonly bitsPerRawSample: number;
  readonly nbFrames: bigint;
  readonly extradataSize: number;
  readonly disposition: number;
  readonly tags: Dict | null;
}

export interface ProbeFormat {
  readonly filename: string;
  readonly nbStreams: number;
  readonly formatName: string;
  readonly formatLongName: string;
  readonly startTime: bigint;
  readonly duration: bigint;
  /** avio_size, or -1 when unknown. */
  readonly size: bigint;
  readonly bitRate: bigint;
  readonly probeScore: number;
  readonly tags: Dict | null;
  /** fmt_ctx->nb_programs (default 0). */
  readonly nbPrograms?: number;
}

/**
 * C "%f" for a binary64 value: the exact binary value rounded half-to-even to six decimals
 * (Number#toFixed rounds exact ties away from zero and switches to exponents at 1e21).
 */
export function formatFixed6(value: number): string {
  if (Number.isNaN(value)) return value < 0 ? '-nan' : 'nan';
  if (!Number.isFinite(value)) return value < 0 ? '-inf' : 'inf';
  const negative = value < 0 || Object.is(value, -0);
  const magnitude = Math.abs(value);
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, magnitude);
  const high = view.getUint32(0), low = view.getUint32(4);
  const exponentBits = (high >>> 20) & 0x7ff;
  let mantissa = (BigInt(high & 0xfffff) << 32n) | BigInt(low);
  let exponent: number;
  if (exponentBits === 0) exponent = -1074;
  else { mantissa |= 1n << 52n; exponent = exponentBits - 1075; }
  // value = mantissa * 2^exponent; scaled = value * 10^6, rounded half-even.
  let scaled: bigint;
  if (exponent >= 0) scaled = (mantissa << BigInt(exponent)) * 1000000n;
  else {
    const numerator = mantissa * 1000000n, denominator = 1n << BigInt(-exponent);
    scaled = numerator / denominator;
    const remainder = numerator - scaled * denominator, twice = remainder * 2n;
    if (twice > denominator || (twice === denominator && (scaled & 1n) === 1n)) scaled++;
  }
  const digits = scaled.toString().padStart(7, '0');
  return (negative ? '-' : '') + digits.slice(0, -6) + '.' + digits.slice(-6);
}

function printTime(context: TextFormatContext, key: string, ts: bigint, timeBase: ProbeRational): void {
  if (ts === AV_NOPTS_VALUE) context.printString(key, 'N/A', PRINT_STRING_OPTIONAL);
  else context.printString(key, formatFixed6((timeBase.num / timeBase.den) * Number(ts)));
}

function printTs(context: TextFormatContext, key: string, ts: bigint): void {
  if (ts === AV_NOPTS_VALUE) context.printString(key, 'N/A', PRINT_STRING_OPTIONAL);
  else context.printInteger(key, ts);
}

const narrow = (q: { readonly num: bigint; readonly den: bigint }): ProbeRational => ({ num: Number(q.num), den: Number(q.den) });

const printRational = (context: TextFormatContext, key: string, value: ProbeRational, separator: string): void =>
  context.printString(key, `${value.num}${separator}${value.den}`);

/** av_fourcc2str. */
export function fourccString(tag: number): string {
  let result = '';
  for (let i = 0; i < 4; i++) {
    const c = (tag >>> (8 * i)) & 0xff;
    const printable = (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x2e || c === 0x20 || c === 0x2d || c === 0x5f;
    result += printable ? String.fromCharCode(c) : `[${c}]`;
  }
  return result;
}

/** av_disposition_to_string for bits 0-31; unnamed bits are skipped. */
const dispositionNames: readonly (string | undefined)[] = ['default', 'dub', 'original', 'comment', 'lyrics', 'karaoke', 'forced', 'hearing_impaired', 'visual_impaired', 'clean_effects', 'attached_pic', 'timed_thumbnails', 'non_diegetic', undefined, undefined, undefined, 'captions', 'descriptions', 'metadata', 'dependent', 'still_image', 'multilayer'];

function showTags(context: TextFormatContext, tags: Dict | null, section: Section): void {
  if (!tags || tags.count === 0) return;
  context.sectionHeader(section);
  for (const entry of tags.entries) context.printString(entry.key, entry.value, PRINT_STRING_VALIDATE);
  context.sectionFooter();
}

export function showStream(context: TextFormatContext, stream: ProbeStream, gates: ShowGates = SHOW_ALL, container: keyof typeof streamContainers = 'streams'): void {
  const ids = streamContainers[container];
  context.sectionHeader(ids.stream);
  context.printInteger('index', stream.index);
  context.printString('codec_name', stream.codecName);
  context.printString('codec_long_name', stream.codecLongName);
  if (stream.profile !== null) context.printString('profile', stream.profile);
  else context.printString('profile', 'unknown', PRINT_STRING_OPTIONAL);
  context.printString('codec_type', stream.codecType);
  context.printString('codec_tag_string', fourccString(stream.codecTag));
  context.printString('codec_tag', '0x' + stream.codecTag.toString(16).padStart(4, '0'));
  if (stream.mimeCodecString !== null) context.printString('mime_codec_string', stream.mimeCodecString);
  const optional = (key: string, value: string | null, fallback: string): void => {
    if (value !== null) context.printString(key, value);
    else context.printString(key, fallback, PRINT_STRING_OPTIONAL);
  };
  if (stream.codecType === 'video') {
    const video = stream.video!;
    context.printInteger('width', video.width);
    context.printInteger('height', video.height);
    context.printInteger('coded_width', video.codedWidth);
    context.printInteger('coded_height', video.codedHeight);
    context.printInteger('has_b_frames', video.hasBFrames);
    const sar = video.sampleAspectRatio;
    if (sar !== null) {
      printRational(context, 'sample_aspect_ratio', sar, ':');
      printRational(context, 'display_aspect_ratio', narrow(reduceBoundedRational(BigInt(video.width) * BigInt(sar.num), BigInt(video.height) * BigInt(sar.den), 1024n * 1024n)), ':');
    } else {
      context.printString('sample_aspect_ratio', 'N/A', PRINT_STRING_OPTIONAL);
      context.printString('display_aspect_ratio', 'N/A', PRINT_STRING_OPTIONAL);
    }
    optional('pix_fmt', video.pixelFormat, 'unknown');
    context.printInteger('level', video.level);
    optional('color_range', video.colorRange, 'unknown');
    optional('color_space', video.colorSpace, 'unknown');
    optional('color_transfer', video.colorTransfer, 'unknown');
    optional('color_primaries', video.colorPrimaries, 'unknown');
    optional('chroma_location', video.chromaLocation, 'unspecified');
    optional('field_order', video.fieldOrder, 'unknown');
  } else if (stream.codecType === 'subtitle') {
    const subtitle = stream.subtitle!;
    if (subtitle.width) context.printInteger('width', subtitle.width); else context.printString('width', 'N/A', PRINT_STRING_OPTIONAL);
    if (subtitle.height) context.printInteger('height', subtitle.height); else context.printString('height', 'N/A', PRINT_STRING_OPTIONAL);
  } else {
    const audio = stream.audio!;
    optional('sample_fmt', audio.sampleFormat, 'unknown');
    context.printString('sample_rate', String(audio.sampleRate));
    context.printInteger('channels', audio.channels);
    optional('channel_layout', audio.channelLayout, 'unknown');
    context.printInteger('bits_per_sample', audio.bitsPerSample);
    context.printInteger('initial_padding', audio.initialPadding);
  }
  for (const [key, value] of stream.privateFields ?? []) context.printString(key, value);
  if (stream.id !== undefined) context.printString('id', '0x' + (stream.id >>> 0).toString(16));
  else context.printString('id', 'N/A', PRINT_STRING_OPTIONAL);
  printRational(context, 'r_frame_rate', stream.rFrameRate, '/');
  printRational(context, 'avg_frame_rate', stream.avgFrameRate, '/');
  printRational(context, 'time_base', stream.timeBase, '/');
  printTs(context, 'start_pts', stream.startTime);
  printTime(context, 'start_time', stream.startTime, stream.timeBase);
  printTs(context, 'duration_ts', stream.duration);
  printTime(context, 'duration', stream.duration, stream.timeBase);
  if (stream.bitRate > 0n) context.printString('bit_rate', stream.bitRate.toString());
  else context.printString('bit_rate', 'N/A', PRINT_STRING_OPTIONAL);
  if (stream.maxBitRate !== undefined && stream.maxBitRate > 0n) context.printString('max_bit_rate', stream.maxBitRate.toString());
  else context.printString('max_bit_rate', 'N/A', PRINT_STRING_OPTIONAL);
  if (stream.bitsPerRawSample > 0) context.printString('bits_per_raw_sample', String(stream.bitsPerRawSample));
  else context.printString('bits_per_raw_sample', 'N/A', PRINT_STRING_OPTIONAL);
  if (stream.nbFrames) context.printString('nb_frames', stream.nbFrames.toString());
  else context.printString('nb_frames', 'N/A', PRINT_STRING_OPTIONAL);
  // -count_frames/-count_packets and frame reading are refused; -show_packets (Ogg and text subtitle inputs) counts the packets it lists.
  context.printString('nb_read_frames', 'N/A', PRINT_STRING_OPTIONAL);
  if (stream.readPackets) context.printString('nb_read_packets', stream.readPackets.toString());
  else context.printString('nb_read_packets', 'N/A', PRINT_STRING_OPTIONAL);
  if (stream.extradataSize > 0) context.printInteger('extradata_size', stream.extradataSize);
  if (gates.streamDisposition) {
    context.sectionHeader(ids.disposition);
    for (let i = 0; i < 32; i++) {
      const name = dispositionNames[i];
      if (name !== undefined) context.printInteger(name, (stream.disposition >>> i) & 1);
    }
    context.sectionFooter();
  }
  if (gates.streamTags) showTags(context, stream.tags, ids.tags);
  if (stream.sideData?.length) {
    context.sectionHeader(sections.streamSideDataList);
    for (const entry of stream.sideData) {
      // get_packet_side_data_type: av_packet_side_data_name, the section's type for compact and xml.
      context.sectionHeader(sections.streamSideData, entry.type);
      context.printString('side_data_type', entry.type);
      context.sectionFooter();
    }
    context.sectionFooter();
  }
  context.sectionFooter();
}

export function showStreams(context: TextFormatContext, streams: readonly ProbeStream[], selected: readonly boolean[], gates: ShowGates = SHOW_ALL): void {
  context.sectionHeader(sections.streams);
  streams.forEach((stream, i) => { if (selected[i]) showStream(context, stream, gates); });
  context.sectionFooter();
}

/** One AVProgram as show_program prints it (MPEG-TS: the PAT/PMT program). */
export interface ProbeProgram {
  readonly id: number;
  readonly programNum: number;
  readonly pmtPid: number;
  readonly pcrPid: number;
  /** program->stream_index, in av_program_add_stream_index order. */
  readonly streamIndexes: readonly number[];
}

/** show_programs: every program with its selected streams (program tags are refused by the caller when they would print). */
export function showPrograms(context: TextFormatContext, programs: readonly ProbeProgram[], streams: readonly ProbeStream[], selected: readonly boolean[], gates: ShowGates): void {
  context.sectionHeader(sections.programs);
  for (const program of programs) {
    context.sectionHeader(sections.program);
    context.printInteger('program_id', program.id);
    context.printInteger('program_num', program.programNum);
    context.printInteger('nb_streams', program.streamIndexes.length);
    context.printInteger('pmt_pid', program.pmtPid);
    context.printInteger('pcr_pid', program.pcrPid);
    if (gates.programTags) throw new TypeError('Program tags are not modelled');
    context.sectionHeader(sections.programStreams);
    for (const index of program.streamIndexes) {
      const position = streams.findIndex(stream => stream.index === index);
      if (position >= 0 && selected[position]) showStream(context, streams[position]!, gates, 'program');
    }
    context.sectionFooter();
    context.sectionFooter();
  }
  context.sectionFooter();
}

/** show_stream_groups for an input without stream groups (nb_stream_groups is 0 for every ported demuxer). */
export function showStreamGroups(context: TextFormatContext): void {
  context.sectionHeader(sections.streamGroups);
  context.sectionFooter();
}

export function showFormat(context: TextFormatContext, format: ProbeFormat, gates: ShowGates = SHOW_ALL): void {
  context.sectionHeader(sections.format);
  context.printString('filename', format.filename, PRINT_STRING_VALIDATE);
  context.printInteger('nb_streams', format.nbStreams);
  context.printInteger('nb_programs', format.nbPrograms ?? 0);
  context.printInteger('nb_stream_groups', 0);
  context.printString('format_name', format.formatName);
  context.printString('format_long_name', format.formatLongName);
  const microseconds = { num: 1, den: 1000000 };
  printTime(context, 'start_time', format.startTime, microseconds);
  printTime(context, 'duration', format.duration, microseconds);
  if (format.size >= 0n) context.printString('size', format.size.toString());
  else context.printString('size', 'N/A', PRINT_STRING_OPTIONAL);
  if (format.bitRate > 0n) context.printString('bit_rate', format.bitRate.toString());
  else context.printString('bit_rate', 'N/A', PRINT_STRING_OPTIONAL);
  context.printInteger('probe_score', format.probeScore);
  if (gates.formatTags) showTags(context, format.tags, sections.formatTags);
  context.sectionFooter();
}

/** One demuxed packet as show_packet prints it (timestamps in the stream time base). */
export interface ProbePacket {
  readonly streamIndex: number; readonly pts: bigint; readonly dts: bigint; readonly duration: bigint; readonly size: number;
  /** -1 prints the optional "N/A". */
  readonly pos: bigint;
  /** AVPacket flags: K (key), D (discard), C (corrupt). */
  readonly flags: number;
  /** Tags unpacked from AV_PKT_DATA_STRINGS_METADATA, printed when the packet has side data. */
  readonly tags?: Dict | null;
  /** print_pkt_side_data expands Skip Samples only; the other types print their name. */
  readonly sideData: readonly ({ readonly type: 'Skip Samples'; readonly skip: number; readonly discard: number; readonly skipReason: number; readonly discardReason: number } | { readonly type: 'Strings Metadata' | 'New Extradata' | 'Subtitle Position' | 'WebVTT ID' | 'WebVTT Settings' })[];
}

/** read_packets' packet section: show_packet for every packet of a selected stream, in demux order. */
export function showPackets(context: TextFormatContext, packets: readonly ProbePacket[], streams: readonly ProbeStream[], selected: readonly boolean[], gates: ShowGates = SHOW_ALL): void {
  context.sectionHeader(sections.packets);
  for (const packet of packets) {
    const position = streams.findIndex(stream => stream.index === packet.streamIndex);
    if (position < 0 || !selected[position]) continue;
    const stream = streams[position]!;
    context.sectionHeader(sections.packet);
    context.printString('codec_type', stream.codecType);
    context.printInteger('stream_index', packet.streamIndex);
    printTs(context, 'pts', packet.pts);
    printTime(context, 'pts_time', packet.pts, stream.timeBase);
    printTs(context, 'dts', packet.dts);
    printTime(context, 'dts_time', packet.dts, stream.timeBase);
    // print_duration_ts/print_duration_time: a zero duration is the optional N/A.
    if (packet.duration === 0n) { context.printString('duration', 'N/A', PRINT_STRING_OPTIONAL); context.printString('duration_time', 'N/A', PRINT_STRING_OPTIONAL); }
    else { context.printInteger('duration', packet.duration); context.printString('duration_time', formatFixed6((stream.timeBase.num / stream.timeBase.den) * Number(packet.duration))); }
    context.printString('size', String(packet.size));
    if (packet.pos !== -1n) context.printString('pos', packet.pos.toString());
    else context.printString('pos', 'N/A', PRINT_STRING_OPTIONAL);
    context.printString('flags', `${packet.flags & 1 ? 'K' : '_'}${packet.flags & 4 ? 'D' : '_'}${packet.flags & 2 ? 'C' : '_'}`);
    if (packet.sideData.length) {
      if (gates.packetTags) showTags(context, packet.tags ?? null, sections.packetTags);
      context.sectionHeader(sections.packetSideDataList);
      for (const side of packet.sideData) {
        context.sectionHeader(sections.packetSideData, side.type);
        context.printString('side_data_type', side.type);
        if (side.type === 'Skip Samples') {
          context.printInteger('skip_samples', BigInt(side.skip));
          context.printInteger('discard_padding', BigInt(side.discard));
          context.printInteger('skip_reason', BigInt(side.skipReason));
          context.printInteger('discard_reason', BigInt(side.discardReason));
        }
        context.sectionFooter();
      }
      context.sectionFooter();
    }
    context.sectionFooter();
  }
  context.sectionFooter();
}
