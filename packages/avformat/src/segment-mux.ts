// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavformat/segment.c, the segment and
// stream_segment,ssegment muxers: the private AVOptions as libavutil/opt.c sets them (set_string_number/write_number,
// set_string_bool, set_string_duration and the av_dict_set order av_opt_set_dict applies), seg_init's checks
// (parse_times, parse_frames, the list type from the list extension, select_reference_stream), set_segment_filename with
// ff_bprint_get_frame_filename and av_basename, segment_start/segment_end list bookkeeping, segment_list_open and
// segment_list_print_entry (flat, csv/ext with print_csv_escaped_str, m3u8, ffconcat with av_escape in backslash mode
// and AV_ESCAPE_FLAG_WHITESPACE), and the seg_write_packet cut decision with its timestamp offsets for
// reset_timestamps. The inner muxer and the I/O belong to the caller. Copyright (c) 2011, Luca Barbato. See
// ../NOTICE-SEGMENT.
import {AV_ROUND_NEAR_INF,compileExpression,cStrto,parseTimeDuration,rescaleQRounding} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,Rational} from '@edge-ffmpeg/avutil';
import {formatFixed6 as formatFinite,lrint} from './hls-mux.js';

/** A failure with the av_log lines Native prints before it and the ffmpeg exit status. */
export class SegmentMuxError extends Error {
  constructor(message: string, readonly exitCode: number, readonly logged: readonly string[] = [message]) { super(message); this.name = 'SegmentMuxError'; }
}
/** A request this port does not implement; refused before any output is opened. */
export class SegmentRefusal extends Error { constructor(message: string) { super(message); this.name = 'SegmentRefusal'; } }

export const LIST_TYPE_UNDEFINED = -1, LIST_TYPE_FLAT = 0, LIST_TYPE_CSV = 1, LIST_TYPE_M3U8 = 2, LIST_TYPE_EXT = 3, LIST_TYPE_FFCONCAT = 4;
export const SEGMENT_LIST_FLAG_CACHE = 1, SEGMENT_LIST_FLAG_LIVE = 2;
/** AVERROR(EINVAL) and AVERROR(ERANGE) as ffmpeg exit statuses. */
export const EINVAL_EXIT = 234, ERANGE_EXIT = 222;
const INT64_MAX = (1n << 63n) - 1n, INT64_MIN = -(1n << 63n), INT_MAX = 2147483647;
const int64 = (value: bigint): bigint => BigInt.asIntN(64, value);
const int32 = (value: number): number => value | 0;
const AV_TIME_BASE_Q: Rational = {num: 1n, den: 1000000n};

/** The segment muxer's private options after seg_init. */
export interface SegmentOptions {
  readonly referenceStream: string;
  readonly format: string | null;
  readonly list: string | null;
  /** seg->list_type, resolved from the list extension when it was left undefined. */
  readonly listType: number;
  readonly listFlags: number;
  readonly listSize: number;
  readonly entryPrefix: string | null;
  /** segment_time, segment_time_delta and min_seg_duration in microseconds (min_seg_duration is 0 with times/frames). */
  readonly time: bigint;
  readonly timeDelta: bigint;
  readonly minSegDuration: bigint;
  readonly times: readonly bigint[] | null;
  readonly frames: readonly number[] | null;
  readonly wrap: number;
  readonly startNumber: number;
  readonly wrapNumber: number;
  readonly breakNonKeyframes: boolean;
  readonly resetTimestamps: boolean;
  readonly writeEmpty: boolean;
}

type OptionType = 'int' | 'flags' | 'bool' | 'duration' | 'string' | 'dict';
interface OptionSpec {
  readonly type: OptionType;
  readonly defaultValue?: number;
  readonly min?: number;
  readonly max?: number;
  /** printf("%g - %g", min, max) for the range message. */
  readonly range?: string;
  readonly constants?: readonly (readonly [string, number])[];
}
/** segment.c options[] in table order. */
const OPTIONS = new Map<string, OptionSpec>([
  ['reference_stream', {type: 'string'}],
  ['segment_format', {type: 'string'}],
  ['segment_format_options', {type: 'dict'}],
  ['segment_list', {type: 'string'}],
  ['segment_header_filename', {type: 'string'}],
  ['segment_list_flags', {type: 'flags', defaultValue: SEGMENT_LIST_FLAG_CACHE, min: 0, max: 4294967295, range: '0 - 4.29497e+09', constants: [['cache', SEGMENT_LIST_FLAG_CACHE], ['live', SEGMENT_LIST_FLAG_LIVE]]}],
  ['segment_list_size', {type: 'int', defaultValue: 0, min: 0, max: INT_MAX, range: '0 - 2.14748e+09'}],
  ['segment_list_type', {type: 'int', defaultValue: LIST_TYPE_UNDEFINED, min: -1, max: 4, range: '-1 - 4', constants: [['flat', LIST_TYPE_FLAT], ['csv', LIST_TYPE_CSV], ['ext', LIST_TYPE_EXT], ['ffconcat', LIST_TYPE_FFCONCAT], ['m3u8', LIST_TYPE_M3U8], ['hls', LIST_TYPE_M3U8]]}],
  ['segment_atclocktime', {type: 'bool'}],
  ['segment_clocktime_offset', {type: 'duration', range: '0 - 86400'}],
  ['segment_clocktime_wrap_duration', {type: 'duration', range: '0 - 9.22337e+12'}],
  ['segment_time', {type: 'duration', range: '-9.22337e+12 - 9.22337e+12'}],
  ['segment_time_delta', {type: 'duration', range: '0 - 9.22337e+12'}],
  ['min_seg_duration', {type: 'duration', range: '0 - 9.22337e+12'}],
  ['segment_times', {type: 'string'}],
  ['segment_frames', {type: 'string'}],
  ['segment_wrap', {type: 'int', defaultValue: 0, min: 0, max: INT_MAX, range: '0 - 2.14748e+09'}],
  ['segment_list_entry_prefix', {type: 'string'}],
  ['segment_start_number', {type: 'int', defaultValue: 0, min: 0, max: INT_MAX, range: '0 - 2.14748e+09'}],
  ['segment_wrap_number', {type: 'int', defaultValue: 0, min: 0, max: INT_MAX, range: '0 - 2.14748e+09'}],
  ['strftime', {type: 'bool'}],
  ['increment_tc', {type: 'bool'}],
  ['break_non_keyframes', {type: 'bool'}],
  ['individual_header_trailer', {type: 'bool'}],
  ['write_header_trailer', {type: 'bool'}],
  ['reset_timestamps', {type: 'bool'}],
  ['initial_offset', {type: 'duration', range: '-9.22337e+12 - 9.22337e+12'}],
  ['write_empty_segments', {type: 'bool'}],
]);
/** The segment muxer option names, as CLI output options. */
export const SEGMENT_OPTION_NAMES: readonly string[] = [...OPTIONS.keys()].map(name => '-' + name);
const DURATION_RANGES = new Map<string, readonly [bigint, bigint]>([
  ['segment_clocktime_offset', [0n, 86400000000n]], ['segment_clocktime_wrap_duration', [0n, INT64_MAX]], ['segment_time', [INT64_MIN, INT64_MAX]],
  ['segment_time_delta', [0n, INT64_MAX]], ['min_seg_duration', [0n, INT64_MAX]], ['initial_offset', [-INT64_MAX, INT64_MAX]],
]);

/** printf("%f"): hlsenc's exact six-decimal formatting, with the C library spellings of non-finite values. */
export function formatFixed6(value: number): string {
  if (Number.isNaN(value)) return 'nan';
  if (value === Infinity) return 'inf';
  if (value === -Infinity) return '-inf';
  return formatFinite(value);
}

const settingError = (name: string, value: string, line: string, exitCode: number): never => {
  throw new SegmentMuxError(line, exitCode, [line, `Error setting option ${name} to value ${value}.`]);
};

/** set_string_number + write_number for an INT or FLAGS option of segment.c. Returns the stored int. */
export function parseSegmentNumber(name: string, text: string, profile: ExpressionNumericProfile = 'darwin-arm64'): number {
  const option = OPTIONS.get(name);
  if (!option || (option.type !== 'int' && option.type !== 'flags')) throw new Error('Not a numeric segment option: ' + name);
  const constants = option.constants ?? [];
  const names = [...constants.map(([constant]) => constant), 'default', 'max', 'min', 'none', 'all'];
  const values = Float64Array.from([...constants.map(([, value]) => value), option.defaultValue!, option.max!, option.min!, 0, -1]);
  const evaluate = (term: string): number => {
    const named = constants.find(([constant]) => constant === term);
    if (named) return named[1];
    let value = NaN;
    try { value = compileExpression(term, {numericProfile: profile, constants: names})(values); } catch { /* reported below */ }
    if (Number.isNaN(value)) settingError(name, text, `Unable to parse "${name}" option value "${text}"`, EINVAL_EXIT);
    return value;
  };
  if (option.type === 'int') {
    const value = evaluate(text);
    if (option.max! < value || option.min! > value) settingError(name, text, `Value ${formatFixed6(value)} for parameter '${name}' out of range [${option.range}]`, ERANGE_EXIT);
    return int32(lrint(value));
  }
  // (int64_t) of a double as the pinned arm64 build converts it (saturating, NaN -> 0); x86-64 yields INT64_MIN.
  const toInt64 = (value: number): bigint => profile === 'linux-x64'
    ? (!Number.isFinite(value) || value >= 2 ** 63 || value < -(2 ** 63) ? INT64_MIN : BigInt(Math.trunc(value)))
    : Number.isNaN(value) ? 0n : value >= 2 ** 63 ? INT64_MAX : value <= -(2 ** 63) ? INT64_MIN : BigInt(Math.trunc(value));
  let stored = option.defaultValue!, at = 0;
  for (;;) {
    let command = '';
    if (text[at] === '+' || text[at] === '-') command = text[at++]!;
    let end = at;
    while (end < text.length && end - at < 255 && text[end] !== '+' && text[end] !== '-') end++;
    const length = end - at;
    let value = evaluate(length ? text.slice(at, end) : text.slice(at));
    const current = BigInt.asUintN(32, BigInt(stored));
    if (command === '+') value = Number(current | toInt64(value));
    else if (command === '-') value = Number(current & ~toInt64(value));
    if (value < -1.5 || value > 4294967295.5 || (toInt64(lrint(value * 256)) & 255n) !== 0n)
      settingError(name, text, `Value ${formatFixed6(value)} for parameter '${name}' is not a valid set of 32bit integer flags`, ERANGE_EXIT);
    stored = int32(lrint(value));
    at = end;
    if (!length || at >= text.length) return stored;
  }
}

/** av_match_name: a case-insensitive match against a comma-separated list. */
function matchName(name: string, names: string): boolean {
  const lower = (value: string) => value.replace(/[A-Z]/g, letter => letter.toLowerCase());
  return names.split(',').some(entry => lower(entry) === lower(name));
}
/** set_string_bool for a BOOL option with range [0, 1]. */
export function parseSegmentBool(name: string, text: string): boolean {
  let n: number;
  if (text === 'auto') n = -1;
  else if (matchName(text, 'true,y,yes,enable,enabled,on')) n = 1;
  else if (matchName(text, 'false,n,no,disable,disabled,off')) n = 0;
  else {
    const parsed = cStrto(text, 0, 10, false);
    n = text.length && parsed.end === text.length ? Number(BigInt.asIntN(32, parsed.value)) : NaN;
  }
  if (!(n >= 0 && n <= 1)) settingError(name, text, `Unable to parse "${name}" option value "${text}" as boolean`, EINVAL_EXIT);
  return n === 1;
}
/** set_string_duration: av_parse_time(duration) and the option range. */
export function parseSegmentDuration(name: string, text: string): bigint {
  let value: bigint;
  try { value = parseTimeDuration(text); } catch { return settingError(name, text, `Unable to parse "${name}" option value "${text}" as duration`, EINVAL_EXIT); }
  const [min, max] = DURATION_RANGES.get(name)!;
  if (value < min || value > max) settingError(name, text, `Value ${formatFixed6(Number(value) / 1000000)} for parameter '${name}' out of range [${OPTIONS.get(name)!.range}]`, ERANGE_EXIT);
  return value;
}

/**
 * The muxer AVDictionary the CLI builds from the output options (opt_default with av_dict_set): a repeated key moves the
 * last entry into its slot, and a FLAGS value starting with '+' or '-' is appended to the previous value.
 */
export function segmentOptionDictionary(options: readonly {readonly name: string; readonly value: string | null}[]): {name: string; value: string}[] {
  const dictionary: {name: string; value: string}[] = [];
  for (const option of options) {
    let value = option.value ?? '';
    const previous = dictionary.findIndex(entry => entry.name === option.name);
    if (previous >= 0) {
      if (OPTIONS.get(option.name)?.type === 'flags' && (value[0] === '+' || value[0] === '-')) value = dictionary[previous]!.value + value;
      dictionary[previous] = dictionary[dictionary.length - 1]!;
      dictionary.pop();
    }
    dictionary.push({name: option.name, value});
  }
  return dictionary;
}

/** av_match_ext: the extension after the last '.', matched case-insensitively against a comma-separated list. */
export function matchExtension(filename: string, extensions: string): boolean {
  const dot = filename.lastIndexOf('.');
  if (dot < 0) return false;
  return matchName(filename.slice(dot + 1), extensions);
}

/** parse_times: comma-separated av_parse_time durations, non-decreasing. */
export function parseSegmentTimes(text: string): bigint[] {
  const count = text.split(',').length, times: bigint[] = [];
  // av_strtok skips empty tokens: the count of commas decides how many tokens must exist.
  const tokens = text.split(',').filter(token => token.length > 0);
  for (let i = 0; i < count; i++) {
    const token = tokens[i];
    if (token === undefined) throw new SegmentMuxError(`Empty time specification in times list ${text}`, EINVAL_EXIT);
    let value: bigint;
    try { value = parseTimeDuration(token); } catch { throw new SegmentMuxError(`Invalid time duration specification '${token}' in times list ${text}`, EINVAL_EXIT); }
    times.push(value);
    if (i && times[i - 1]! > value) {
      const f = (us: bigint) => formatFixed6(Math.fround(Math.fround(Number(us)) / 1000000));
      throw new SegmentMuxError(`Specified time ${f(value)} is smaller than the last time ${f(times[i - 1]!)}`, EINVAL_EXIT);
    }
  }
  return times;
}

/** parse_frames: comma-separated positive frame numbers below INT_MAX, non-decreasing. */
export function parseSegmentFrames(text: string): number[] {
  const count = text.split(',').length, frames: number[] = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p >= text.length || text[p] === ',') throw new SegmentMuxError(`Empty frame specification in frame list ${text}`, EINVAL_EXIT);
    const parsed = cStrto(text, p, 10, false), tail = text[parsed.end];
    const f = parsed.value;
    if ((tail !== undefined && tail !== ',') || f <= 0n || f >= BigInt(INT_MAX))
      throw new SegmentMuxError(`Invalid argument '${text.slice(p)}', must be a positive integer < INT_MAX`, EINVAL_EXIT);
    p = tail === ',' ? parsed.end + 1 : parsed.end;
    frames.push(Number(f));
    if (i && frames[i - 1]! > frames[i]!) throw new SegmentMuxError(`Specified frame ${frames[i]} is smaller than the last frame ${frames[i - 1]}`, EINVAL_EXIT);
  }
  return frames;
}

/** The segment muxer option values as av_opt_set_dict leaves them, before seg_init. */
export interface SegmentSettings {
  referenceStream: string; format: string | null; list: string | null; listType: number; listFlags: number; listSize: number;
  entryPrefix: string | null; time: bigint; timeDelta: bigint; minSegDuration: bigint; timesText: string | null; framesText: string | null;
  wrap: number; startNumber: number; wrapNumber: number; breakNonKeyframes: boolean; resetTimestamps: boolean; writeEmpty: boolean;
  atClockTime: boolean; strftime: boolean; incrementTc: boolean; individualHeaderTrailer: boolean; writeHeaderTrailer: boolean;
  headerFilename: string | null; initialOffset: bigint; formatOptions: boolean;
}

/** av_opt_set_dict on the segment muxer: options in dictionary order, the first failure wins. */
export function applySegmentOptions(options: readonly {readonly name: string; readonly value: string | null}[], profile: ExpressionNumericProfile = 'darwin-arm64'): SegmentSettings {
  const s: SegmentSettings = {referenceStream: 'auto', format: null, list: null, listType: LIST_TYPE_UNDEFINED, listFlags: SEGMENT_LIST_FLAG_CACHE, listSize: 0, entryPrefix: null,
    time: 2000000n, timeDelta: 0n, minSegDuration: 0n, timesText: null, framesText: null, wrap: 0, startNumber: 0, wrapNumber: 0, breakNonKeyframes: false,
    resetTimestamps: false, writeEmpty: false, atClockTime: false, strftime: false, incrementTc: false, individualHeaderTrailer: true, writeHeaderTrailer: true,
    headerFilename: null, initialOffset: 0n, formatOptions: false};
  for (const {name, value} of segmentOptionDictionary(options.map(option => ({name: option.name.replace(/^-/, ''), value: option.value})))) {
    const spec = OPTIONS.get(name);
    if (!spec) throw new Error('Not a segment muxer option: ' + name);
    switch (name) {
      case 'reference_stream': s.referenceStream = value; break;
      case 'segment_format': s.format = value; break;
      case 'segment_format_options': s.formatOptions = true; break;
      case 'segment_list': s.list = value; break;
      case 'segment_header_filename': s.headerFilename = value; break;
      case 'segment_list_flags': s.listFlags = parseSegmentNumber(name, value, profile); break;
      case 'segment_list_size': s.listSize = parseSegmentNumber(name, value, profile); break;
      case 'segment_list_type': s.listType = parseSegmentNumber(name, value, profile); break;
      case 'segment_atclocktime': s.atClockTime = parseSegmentBool(name, value); break;
      case 'segment_clocktime_offset': case 'segment_clocktime_wrap_duration': parseSegmentDuration(name, value); break;
      case 'segment_time': s.time = parseSegmentDuration(name, value); break;
      case 'segment_time_delta': s.timeDelta = parseSegmentDuration(name, value); break;
      case 'min_seg_duration': s.minSegDuration = parseSegmentDuration(name, value); break;
      case 'segment_times': s.timesText = value; break;
      case 'segment_frames': s.framesText = value; break;
      case 'segment_wrap': s.wrap = parseSegmentNumber(name, value, profile); break;
      case 'segment_list_entry_prefix': s.entryPrefix = value; break;
      case 'segment_start_number': s.startNumber = parseSegmentNumber(name, value, profile); break;
      case 'segment_wrap_number': s.wrapNumber = parseSegmentNumber(name, value, profile); break;
      case 'strftime': s.strftime = parseSegmentBool(name, value); break;
      case 'increment_tc': s.incrementTc = parseSegmentBool(name, value); break;
      case 'break_non_keyframes': s.breakNonKeyframes = parseSegmentBool(name, value); break;
      case 'individual_header_trailer': s.individualHeaderTrailer = parseSegmentBool(name, value); break;
      case 'write_header_trailer': s.writeHeaderTrailer = parseSegmentBool(name, value); break;
      case 'reset_timestamps': s.resetTimestamps = parseSegmentBool(name, value); break;
      case 'initial_offset': s.initialOffset = parseSegmentDuration(name, value); break;
      case 'write_empty_segments': s.writeEmpty = parseSegmentBool(name, value); break;
    }
  }
  return s;
}

/** Refuse the option values whose behaviour this port does not implement (wall clock, header files, timecodes). */
export function refuseUnportedSegmentSettings(s: SegmentSettings): void {
  if (s.atClockTime) throw new SegmentRefusal('segment_atclocktime (cutting at wall-clock time) is not supported: its output depends on the current time');
  if (s.strftime) throw new SegmentRefusal('strftime segment filenames are not supported: they depend on the current local time');
  if (s.incrementTc) throw new SegmentRefusal('increment_tc (timecode metadata increments) is not supported');
  if (s.headerFilename !== null) throw new SegmentRefusal('segment_header_filename is not supported');
  if (!s.individualHeaderTrailer || !s.writeHeaderTrailer) throw new SegmentRefusal('individual_header_trailer 0 and write_header_trailer 0 (one inner muxer across segments) are not supported');
  if (s.initialOffset !== 0n) throw new SegmentRefusal('initial_offset (deprecated) is not supported; use output_ts_offset');
  if (s.formatOptions) throw new SegmentRefusal('segment_format_options is not supported (only the default inner muxer options are)');
}

/** seg_init's option checks; returns the resolved options. */
export function initSegmentOptions(s: SegmentSettings): SegmentOptions {
  if (Number(s.time !== 2000000n) + Number(s.timesText !== null) + Number(s.framesText !== null) > 1)
    throw new SegmentMuxError('segment_time, segment_times, and segment_frames options are mutually exclusive, select just one of them', EINVAL_EXIT);
  let minSegDuration = s.minSegDuration, times: bigint[] | null = null, frames: number[] | null = null;
  if (s.timesText !== null || s.framesText !== null) minSegDuration = 0n;
  if (s.timesText !== null) times = parseSegmentTimes(s.timesText);
  else if (s.framesText !== null) frames = parseSegmentFrames(s.framesText);
  else if (minSegDuration > s.time) throw new SegmentMuxError('min_seg_duration cannot be greater than segment_time', EINVAL_EXIT);
  // end_pts + reference_stream_first_pts would overflow (undefined behaviour in the reference) for a negative split point.
  if (times?.some(time => time < 0n)) throw new SegmentRefusal('Negative segment_times entries are not supported');
  let listType = s.listType;
  if (s.list !== null && listType === LIST_TYPE_UNDEFINED) {
    if (matchExtension(s.list, 'csv')) listType = LIST_TYPE_CSV;
    else if (matchExtension(s.list, 'ext')) listType = LIST_TYPE_EXT;
    else if (matchExtension(s.list, 'm3u8')) listType = LIST_TYPE_M3U8;
    else if (matchExtension(s.list, 'ffcat,ffconcat')) listType = LIST_TYPE_FFCONCAT;
    else listType = LIST_TYPE_FLAT;
  }
  return {referenceStream: s.referenceStream, format: s.format, list: s.list, listType, listFlags: s.listFlags, listSize: s.listSize, entryPrefix: s.entryPrefix,
    time: s.time, timeDelta: s.timeDelta, minSegDuration, times, frames, wrap: s.wrap, startNumber: s.startNumber, wrapNumber: s.wrapNumber,
    breakNonKeyframes: s.breakNonKeyframes, resetTimestamps: s.resetTimestamps, writeEmpty: s.writeEmpty};
}

/** ff_bprint_get_frame_filename(path, number, 0); null where it fails. */
export function segmentFrameFilename(path: string, number: number): string | null {
  let out = '', found = false, p = 0;
  const digit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';
  for (;;) {
    let c = path[p++];
    if (c === undefined || c === '\0') break;
    if (c === '%') {
      let nd = 0;
      do {
        nd = 0;
        while (digit(path[p])) {
          if (nd >= Math.floor(INT_MAX / 10) - 255) return null;
          nd = nd * 10 + Number(path[p++]);
        }
        c = path[p++];
      } while (digit(c));
      if (c === '%') { out += '%'; continue; }
      if (c !== 'd' || found) return null;
      found = true;
      if (number < 0) nd += 1;
      // A width this large would need gigabytes of filename; the reference would fail to allocate it.
      if (nd > 4096) throw new SegmentRefusal('Segment filename field width is too large');
      const text = Math.abs(number).toString();
      out += (number < 0 ? '-' : '') + text.padStart(Math.max(0, nd - (number < 0 ? 1 : 0)), '0');
    } else out += c;
  }
  return found ? out : null;
}

/** av_basename on POSIX. */
export function avBasename(path: string): string {
  if (!path) return '.';
  const slash = path.lastIndexOf('/');
  return slash >= 0 ? path.slice(slash + 1) : path;
}

/** print_csv_escaped_str. */
export function csvEscape(text: string): string {
  const quote = /[",\n\r]/.test(text);
  return (quote ? '"' : '') + text.replace(/"/g, '""') + (quote ? '"' : '');
}
/** av_escape(AV_ESCAPE_MODE_AUTO -> backslash, AV_ESCAPE_FLAG_WHITESPACE) with no extra special characters. */
export function ffconcatEscape(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!, whitespace = ' \n\t\r'.includes(c);
    if ("'\\".includes(c) || whitespace) out += '\\';
    out += c;
  }
  return out;
}

export interface SegmentListEntry {
  index: number;
  startTime: number;
  endTime: number;
  startPts: bigint;
  filename: string;
  lastDuration: bigint;
}

/** segment_list_print_entry. */
export function segmentListEntryText(type: number, entry: SegmentListEntry): string {
  switch (type) {
    case LIST_TYPE_FLAT: return entry.filename + '\n';
    case LIST_TYPE_CSV: case LIST_TYPE_EXT: return csvEscape(entry.filename) + ',' + formatFixed6(entry.startTime) + ',' + formatFixed6(entry.endTime) + '\n';
    case LIST_TYPE_M3U8: return '#EXTINF:' + formatFixed6(entry.endTime - entry.startTime) + ',\n' + entry.filename + '\n';
    case LIST_TYPE_FFCONCAT: return 'file ' + ffconcatEscape(entry.filename) + '\n';
    default: throw new Error('Invalid list type');
  }
}

/** The stream facts select_reference_stream and the cut decision use. */
export interface SegmentStream {
  readonly type: 'video' | 'audio' | 'subtitle' | 'data' | 'attachment';
  readonly attachedPic?: boolean;
  /** The outer stream time base (the inner muxer's, set by seg_init). */
  readonly timeBase: Rational;
}
/** One segment file the muxer opens, in order. */
export interface SegmentFile { readonly url: string; readonly index: number }

/**
 * select_reference_stream for "auto" (the first video, else audio, subtitle, data, attachment stream that is not an
 * attached picture) or a stream index / type specifier matched by `match`.
 */
export function selectReferenceStream(streams: readonly SegmentStream[], specifier: string, match: (index: number) => boolean): number {
  if (specifier === 'auto') {
    // type_index_map: the first stream of each type that is not an attached picture, then the type priority list.
    for (const type of ['video', 'audio', 'subtitle', 'data', 'attachment'] as const) {
      const index = streams.findIndex(stream => stream.type === type && !stream.attachedPic);
      if (index >= 0) return index;
    }
  } else {
    for (let i = 0; i < streams.length; i++) if (match(i)) return i;
  }
  throw new SegmentMuxError(`Could not select stream matching identifier '${specifier}'`, EINVAL_EXIT);
}

/** The per-packet outcome of seg_write_packet. */
export interface SegmentPacketResult {
  /** Segments that end before this packet (more than one only with write_empty_segments). */
  readonly cuts: number;
  /** The offset seg_write_packet adds to pts and dts before ff_write_chained, in the stream time base. */
  readonly offset: bigint;
  /** The segment (index into files) this packet is written to. */
  readonly segment: number;
}

/**
 * The SegmentContext state from seg_init to seg_write_trailer: segment numbering and filenames, the list entries and the
 * list file text, and the cut decision. Packets are the outer muxer's packets after interleaving and avoid_negative_ts.
 */
export class SegmentMuxer {
  readonly files: SegmentFile[] = [];
  private segmentIdx: number;
  private segmentIdxWrapNb: number;
  private segmentCount = 0;
  private frameCount = 0;
  private segmentFrameCount = 0;
  private referenceFirstPts: bigint | null = null;
  private readonly cur: SegmentListEntry = {index: 0, startTime: 0, endTime: 0, startPts: 0n, filename: '', lastDuration: 0n};
  private readonly entries: SegmentListEntry[] = [];
  /** The list file as last written (the incremental list grows; the windowed list is rewritten each segment). */
  private listText: string | null = null;
  private finished = false;
  readonly warnings: string[] = [];

  constructor(private readonly options: SegmentOptions, private readonly url: string, private readonly streams: readonly SegmentStream[], readonly referenceStream: number) {
    this.segmentIdx = options.startNumber;
    this.segmentIdxWrapNb = options.wrapNumber;
    if (options.listType === LIST_TYPE_EXT) this.warnings.push("'ext' list type option is deprecated in favor of 'csv'");
    // seg_init: the incremental list is opened before the first segment.
    if (options.list !== null && !options.listSize && options.listType !== LIST_TYPE_M3U8) this.listText = this.listHeader();
    this.setSegmentFilename();
  }

  /** Check the output template the way set_segment_filename does, before any output exists. */
  static validateTemplate(url: string, startNumber: number, wrap: number): void {
    if (segmentFrameFilename(url, wrap ? startNumber % wrap : startNumber) === null)
      throw new SegmentMuxError(`Invalid segment filename template '${url}'`, EINVAL_EXIT);
  }

  private setSegmentFilename(): void {
    if (this.options.wrap) this.segmentIdx %= this.options.wrap;
    const name = segmentFrameFilename(this.url, this.segmentIdx);
    if (name === null) throw new SegmentMuxError(`Invalid segment filename template '${this.url}'`, EINVAL_EXIT);
    this.files.push({url: name, index: this.segmentIdx});
    this.cur.filename = (this.options.entryPrefix ?? '') + avBasename(name);
  }

  private listHeader(): string {
    const options = this.options;
    if (options.listType === LIST_TYPE_M3U8 && this.entries.length) {
      let max = 0;
      for (const entry of this.entries) { const duration = entry.endTime - entry.startTime; max = max > duration ? max : duration; }
      return '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA-SEQUENCE:' + this.entries[0]!.index + '\n#EXT-X-ALLOW-CACHE:' +
        (options.listFlags & SEGMENT_LIST_FLAG_CACHE ? 'YES' : 'NO') + '\n#EXT-X-TARGETDURATION:' + ceilInt64(max) + '\n';
    }
    if (options.listType === LIST_TYPE_FFCONCAT) return 'ffconcat version 1.0\n';
    return '';
  }

  /** segment_end's list bookkeeping. */
  private segmentEnd(isLast: boolean): void {
    const options = this.options;
    if (options.list !== null) {
      if (options.listSize || options.listType === LIST_TYPE_M3U8) {
        this.entries.push({...this.cur});
        if (options.listSize && this.segmentCount >= options.listSize) this.entries.shift();
        let text = this.listHeader();
        for (const entry of this.entries) text += segmentListEntryText(options.listType, entry);
        if (options.listType === LIST_TYPE_M3U8 && isLast) text += '#EXT-X-ENDLIST\n';
        this.listText = text;
      } else this.listText += segmentListEntryText(options.listType, this.cur);
    }
    this.segmentCount++;
  }

  /** segment_start's numbering. */
  private segmentStart(): void {
    this.segmentIdx = int32(this.segmentIdx + 1);
    if (this.options.wrap && this.segmentIdx % this.options.wrap === 0) this.segmentIdxWrapNb = int32(this.segmentIdxWrapNb + 1);
    this.setSegmentFilename();
    this.segmentFrameCount = 0;
  }

  /** seg_write_packet up to ff_write_chained. Timestamps are in the stream time base; null is AV_NOPTS_VALUE. */
  packet(streamIndex: number, pts: bigint | null, duration: bigint, key: boolean): SegmentPacketResult {
    if (this.finished) throw new Error('Segment muxer already finished');
    const options = this.options, stream = this.streams[streamIndex];
    if (!stream) throw new Error('Invalid segment stream index');
    const tb = stream.timeBase, isReference = streamIndex === this.referenceStream;
    let cuts = 0;
    for (;;) {
      let endPts = INT64_MAX, startFrame = INT_MAX;
      if (options.times) endPts = this.segmentCount < options.times.length ? options.times[this.segmentCount]! : INT64_MAX;
      else if (options.frames) startFrame = this.segmentCount < options.frames.length ? options.frames[this.segmentCount]! : INT_MAX;
      else endPts = int64(options.time * BigInt(this.segmentCount + 1));
      if (this.referenceFirstPts === null && isReference && pts !== null) this.referenceFirstPts = rescaleQRounding(pts, tb, AV_TIME_BASE_Q, AV_ROUND_NEAR_INF);
      if (this.referenceFirstPts !== null) endPts += INT64_MAX - endPts >= this.referenceFirstPts ? this.referenceFirstPts : INT64_MAX - endPts;
      const ptsAvtb = pts === null ? 0n : rescaleQRounding(pts, tb, AV_TIME_BASE_Q, AV_ROUND_NEAR_INF);
      const cut = isReference && (key || options.breakNonKeyframes) && (this.segmentFrameCount > 0 || options.writeEmpty) &&
        (this.frameCount >= startFrame || (pts !== null && ptsAvtb - this.cur.startPts >= options.minSegDuration && compareTs(pts, tb, endPts - options.timeDelta, AV_TIME_BASE_Q) >= 0));
      if (!cut) break;
      // sanitize end time in case last packet didn't have a defined duration
      if (this.cur.lastDuration === 0n) this.cur.endTime = Number(pts!) * q2d(tb);
      this.segmentEnd(false);
      this.segmentStart();
      cuts++;
      this.cur.index = int32(this.segmentIdx + int32(options.wrap * this.segmentIdxWrapNb));
      this.cur.startTime = Number(pts!) * q2d(tb);
      this.cur.startPts = rescaleQRounding(pts!, tb, AV_TIME_BASE_Q, AV_ROUND_NEAR_INF);
      this.cur.endTime = this.cur.startTime;
      if (!(options.times || (!options.frames && options.writeEmpty))) break;
    }
    if (isReference) {
      if (pts !== null) {
        const end = Number(pts + duration) * q2d(tb);
        this.cur.endTime = this.cur.endTime > end ? this.cur.endTime : end;
      }
      this.cur.lastDuration = duration;
    }
    const offset = options.resetTimestamps ? rescaleQRounding(-this.cur.startPts, AV_TIME_BASE_Q, tb, AV_ROUND_NEAR_INF) : 0n;
    if (isReference) { this.frameCount++; this.segmentFrameCount++; }
    return {cuts, offset, segment: this.files.length - 1};
  }

  /** seg_write_trailer: segment_end(s, 1, 1). */
  finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.segmentEnd(true);
  }

  /** The list file contents once finished, or null without -segment_list. */
  get list(): string | null { return this.listText; }
}

/** av_q2d. */
const q2d = (tb: Rational): number => Number(tb.num) / Number(tb.den);
/** (int64_t)ceil(x) for the non-negative durations of the m3u8 list. */
function ceilInt64(value: number): bigint {
  const c = Math.ceil(value);
  if (!Number.isFinite(c)) throw new SegmentRefusal('Non-finite segment duration in the m3u8 list');
  return BigInt(c);
}
/** av_compare_ts for the exact rationals (the reference's rounding-down comparison is exact for integers). */
function compareTs(a: bigint, tbA: Rational, b: bigint, tbB: Rational): number {
  const left = a * tbA.num * tbB.den, right = b * tbB.num * tbA.den;
  return left > right ? 1 : left < right ? -1 : 0;
}
