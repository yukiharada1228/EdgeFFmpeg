// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg 9.0.2 fftools/ffprobe.c (the sections table, show_stream,
// show_streams, show_format, print_dispositions, show_tags) and
// fftools/textformat/avtextformat.c (avtext_print_time/ts/rational and
// value_string without units or prefixes); see NOTICE-FFPROBE.
import type { Dict } from './dict.js';
import { PRINT_STRING_OPTIONAL, PRINT_STRING_VALIDATE, SECTION_FLAG_HAS_VARIABLE_FIELDS, SECTION_FLAG_IS_ARRAY, SECTION_FLAG_IS_WRAPPER, TextFormatContext } from './textformat.js';
import type { Section } from './textformat.js';

export const AV_NOPTS_VALUE = -(1n << 63n);

export const sections = Object.freeze({
  root: { id: 0, name: 'root', flags: SECTION_FLAG_IS_WRAPPER },
  streams: { id: 1, name: 'streams', flags: SECTION_FLAG_IS_ARRAY },
  stream: { id: 2, name: 'stream', flags: 0 },
  streamDisposition: { id: 3, name: 'disposition', flags: 0, uniqueName: 'stream_disposition' },
  streamTags: { id: 4, name: 'tags', flags: SECTION_FLAG_HAS_VARIABLE_FIELDS, elementName: 'tag', uniqueName: 'stream_tags' },
  format: { id: 5, name: 'format', flags: 0 },
  formatTags: { id: 6, name: 'tags', flags: SECTION_FLAG_HAS_VARIABLE_FIELDS, elementName: 'tag', uniqueName: 'format_tags' },
} satisfies Record<string, Section>);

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

/** The AVStream/AVCodecParameters/decoder-context fields show_stream reads. */
export interface ProbeStream {
  readonly index: number;
  readonly codecName: string;
  readonly codecLongName: string;
  /** avcodec_profile_name or the numeric profile; null prints the optional "unknown". */
  readonly profile: string | null;
  readonly codecType: 'audio';
  readonly codecTag: number;
  readonly mimeCodecString: string | null;
  readonly audio: ProbeAudioParameters;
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

export function showStream(context: TextFormatContext, stream: ProbeStream): void {
  context.sectionHeader(sections.stream);
  context.printInteger('index', stream.index);
  context.printString('codec_name', stream.codecName);
  context.printString('codec_long_name', stream.codecLongName);
  if (stream.profile !== null) context.printString('profile', stream.profile);
  else context.printString('profile', 'unknown', PRINT_STRING_OPTIONAL);
  context.printString('codec_type', stream.codecType);
  context.printString('codec_tag_string', fourccString(stream.codecTag));
  context.printString('codec_tag', '0x' + stream.codecTag.toString(16).padStart(4, '0'));
  if (stream.mimeCodecString !== null) context.printString('mime_codec_string', stream.mimeCodecString);
  const audio = stream.audio;
  if (audio.sampleFormat !== null) context.printString('sample_fmt', audio.sampleFormat);
  else context.printString('sample_fmt', 'unknown', PRINT_STRING_OPTIONAL);
  context.printString('sample_rate', String(audio.sampleRate));
  context.printInteger('channels', audio.channels);
  if (audio.channelLayout !== null) context.printString('channel_layout', audio.channelLayout);
  else context.printString('channel_layout', 'unknown', PRINT_STRING_OPTIONAL);
  context.printInteger('bits_per_sample', audio.bitsPerSample);
  context.printInteger('initial_padding', audio.initialPadding);
  // No supported demuxer sets AVFMT_SHOW_IDS, and no supported decoder exports private options.
  context.printString('id', 'N/A', PRINT_STRING_OPTIONAL);
  printRational(context, 'r_frame_rate', stream.rFrameRate, '/');
  printRational(context, 'avg_frame_rate', stream.avgFrameRate, '/');
  printRational(context, 'time_base', stream.timeBase, '/');
  printTs(context, 'start_pts', stream.startTime);
  printTime(context, 'start_time', stream.startTime, stream.timeBase);
  printTs(context, 'duration_ts', stream.duration);
  printTime(context, 'duration', stream.duration, stream.timeBase);
  if (stream.bitRate > 0n) context.printString('bit_rate', stream.bitRate.toString());
  else context.printString('bit_rate', 'N/A', PRINT_STRING_OPTIONAL);
  context.printString('max_bit_rate', 'N/A', PRINT_STRING_OPTIONAL);
  if (stream.bitsPerRawSample > 0) context.printString('bits_per_raw_sample', String(stream.bitsPerRawSample));
  else context.printString('bits_per_raw_sample', 'N/A', PRINT_STRING_OPTIONAL);
  if (stream.nbFrames) context.printString('nb_frames', stream.nbFrames.toString());
  else context.printString('nb_frames', 'N/A', PRINT_STRING_OPTIONAL);
  // -count_frames/-count_packets and packet/frame reading are refused, so nothing is ever read.
  context.printString('nb_read_frames', 'N/A', PRINT_STRING_OPTIONAL);
  context.printString('nb_read_packets', 'N/A', PRINT_STRING_OPTIONAL);
  if (stream.extradataSize > 0) context.printInteger('extradata_size', stream.extradataSize);
  context.sectionHeader(sections.streamDisposition);
  for (let i = 0; i < 32; i++) {
    const name = dispositionNames[i];
    if (name !== undefined) context.printInteger(name, (stream.disposition >>> i) & 1);
  }
  context.sectionFooter();
  showTags(context, stream.tags, sections.streamTags);
  context.sectionFooter();
}

export function showStreams(context: TextFormatContext, streams: readonly ProbeStream[], selected: readonly boolean[]): void {
  context.sectionHeader(sections.streams);
  streams.forEach((stream, i) => { if (selected[i]) showStream(context, stream); });
  context.sectionFooter();
}

export function showFormat(context: TextFormatContext, format: ProbeFormat): void {
  context.sectionHeader(sections.format);
  context.printString('filename', format.filename, PRINT_STRING_VALIDATE);
  context.printInteger('nb_streams', format.nbStreams);
  context.printInteger('nb_programs', 0);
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
  showTags(context, format.tags, sections.formatTags);
  context.sectionFooter();
}
