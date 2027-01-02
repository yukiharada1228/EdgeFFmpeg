// SPDX-License-Identifier: LGPL-2.1-or-later
// `ffmpeg -i in.mp4 -c copy -f hls out.m3u8`: fftools streamcopy (of_streamcopy, mux_fixup_ts),
// the libavformat/mux.c interleaver and avoid_negative_ts, then the HLS muxer with MPEG-TS
// segments. Follows the pinned sources named in ../NOTICE-HLS.
import {AV_ROUND_DOWN,AV_ROUND_NEAR_INF,AV_ROUND_UP,rescaleQRounding} from '@edge-ffmpeg/avutil';
import {compileExpression} from '@edge-ffmpeg/avutil';
import type {Rational,ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {H264BitstreamFilterError} from '@edge-ffmpeg/avcodec';
import type {Mp4TrackInfo,Mp4PacketHeader} from '@edge-ffmpeg/containers';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand,Option} from '@edge-ffmpeg/cli';
import {parseTimeDuration} from '@edge-ffmpeg/cli';
import {openMp4Input} from './open-mp4-input.js';
import {prepareMp4CopyClock} from './mp4-copy-clock.js';
import {selectMp4Tracks,validMp4Map,matchesMp4Track} from './mp4-selection.js';
import {readMp4AvcConfiguration} from './mp4-avc.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {MpegTsMuxer,MpegTsMuxError,adtsHeaderFromConfig} from './hls-mpegts-mux.js';
import type {MpegTsStream} from './hls-mpegts-mux.js';
import {HlsSegmenter,HlsMuxError,HLS_PLAYLIST_TYPE_NONE,HLS_PLAYLIST_TYPE_EVENT,HLS_PLAYLIST_TYPE_VOD,HLS_FLAG_SINGLE_FILE,HLS_FLAG_DELETE_SEGMENTS,HLS_FLAG_ROUND_DURATIONS,HLS_FLAG_DISCONT_START,HLS_FLAG_OMIT_ENDLIST,HLS_FLAG_SPLIT_BY_TIME,HLS_FLAG_APPEND_LIST,HLS_FLAG_PROGRAM_DATE_TIME,HLS_FLAG_SECOND_LEVEL_SEGMENT_INDEX,HLS_FLAG_SECOND_LEVEL_SEGMENT_DURATION,HLS_FLAG_SECOND_LEVEL_SEGMENT_SIZE,HLS_FLAG_TEMP_FILE,HLS_FLAG_PERIODIC_REKEY,HLS_FLAG_INDEPENDENT_SEGMENTS,HLS_FLAG_I_FRAMES_ONLY} from './hls-mux.js';
import type {HlsOptions} from './hls-mux.js';
import {lrint,formatFixed6} from './hls-mux.js';

const unsupported = (message: string): never => { throw new ExecutionError('unsupported-command', message); };
const TS_TIME_BASE: Rational = {num: 1n, den: 90000n}, MICROSECONDS: Rational = {num: 1n, den: 1000000n};
const AV_PKT_FLAG_KEY = 1;
/** fftools -muxdelay default 0.7 s: (int)(0.7 * AV_TIME_BASE). */
const MUX_MAX_DELAY = BigInt(Math.trunc(0.7 * 1000000));
/** -max_interleave_delta default, AV_TIME_BASE units. */
const MAX_INTERLEAVE_DELTA = 10000000n;
/** hls_mux_init: "We only require one PAT/PMT per segment." (INT_MAX / 2) - 1 seconds. */
const SEGMENT_SI_PERIOD_US = BigInt(Math.floor(2147483647 / 2) - 1) * 1000000n;

/** The HLS muxer AVOptions this port accepts, as output options. */
const HLS_OPTIONS = new Set(['-hls_time', '-hls_init_time', '-hls_list_size', '-hls_playlist_type', '-hls_segment_filename', '-start_number', '-hls_flags', '-hls_allow_cache', '-hls_segment_type']);
/** HLS muxer AVOptions that are recognised only to refuse them explicitly. */
const REFUSED_HLS_OPTIONS = new Map<string, string>([
  ['-hls_key_info_file', 'HLS encryption (-hls_key_info_file) is not supported'],
  ['-hls_enc', 'HLS encryption (-hls_enc) is not supported'],
  ['-hls_enc_key', 'HLS encryption (-hls_enc_key) is not supported'],
  ['-hls_enc_key_url', 'HLS encryption (-hls_enc_key_url) is not supported'],
  ['-hls_enc_iv', 'HLS encryption (-hls_enc_iv) is not supported'],
  ['-master_pl_name', 'HLS master playlists (-master_pl_name) are not supported'],
  ['-master_pl_publish_rate', 'HLS master playlists (-master_pl_publish_rate) are not supported'],
  ['-var_stream_map', 'HLS variant streams (-var_stream_map) are not supported'],
  ['-cc_stream_map', 'HLS closed caption groups (-cc_stream_map) are not supported'],
  ['-hls_subtitle_path', 'HLS WebVTT subtitle segmenting is not supported'],
  ['-hls_vtt_options', 'HLS WebVTT subtitle segmenting is not supported'],
  ['-hls_fmp4_init_filename', 'HLS fMP4 segments are not supported'],
  ['-hls_fmp4_init_resend', 'HLS fMP4 segments are not supported'],
  ['-method', 'HLS HTTP output is not supported'],
  ['-http_user_agent', 'HLS HTTP output is not supported'],
  ['-http_persistent', 'HLS HTTP output is not supported'],
  ['-headers', 'HLS HTTP output is not supported'],
]);
/** Option names the CLI parser accepts only for the HLS muxer. */
export const HLS_CLI_OPTIONS: readonly string[] = [...HLS_OPTIONS, ...REFUSED_HLS_OPTIONS.keys()];
/** -start_number is shared with the image2 muxer and demuxer, so only the hls-specific names select the HLS route by themselves. */
const HLS_TRIGGER_OPTIONS: readonly string[] = HLS_CLI_OPTIONS.filter(name => name !== '-start_number');
const FLAG_NAMES = new Map<string, number>([
  ['single_file', HLS_FLAG_SINGLE_FILE], ['temp_file', HLS_FLAG_TEMP_FILE], ['delete_segments', HLS_FLAG_DELETE_SEGMENTS],
  ['round_durations', HLS_FLAG_ROUND_DURATIONS], ['discont_start', HLS_FLAG_DISCONT_START], ['omit_endlist', HLS_FLAG_OMIT_ENDLIST],
  ['split_by_time', HLS_FLAG_SPLIT_BY_TIME], ['append_list', HLS_FLAG_APPEND_LIST], ['program_date_time', HLS_FLAG_PROGRAM_DATE_TIME],
  ['second_level_segment_index', HLS_FLAG_SECOND_LEVEL_SEGMENT_INDEX], ['second_level_segment_duration', HLS_FLAG_SECOND_LEVEL_SEGMENT_DURATION],
  ['second_level_segment_size', HLS_FLAG_SECOND_LEVEL_SEGMENT_SIZE], ['periodic_rekey', HLS_FLAG_PERIODIC_REKEY],
  ['independent_segments', HLS_FLAG_INDEPENDENT_SEGMENTS], ['iframes_only', HLS_FLAG_I_FRAMES_ONLY],
]);
const SUPPORTED_FLAGS = HLS_FLAG_ROUND_DURATIONS | HLS_FLAG_DISCONT_START | HLS_FLAG_OMIT_ENDLIST | HLS_FLAG_SPLIT_BY_TIME | HLS_FLAG_INDEPENDENT_SEGMENTS;
const REFUSED_FLAGS = new Map<number, string>([
  [HLS_FLAG_SINGLE_FILE, 'HLS single_file byte-range output is not supported'],
  [HLS_FLAG_TEMP_FILE, 'HLS temp_file renaming is not supported'],
  [HLS_FLAG_DELETE_SEGMENTS, 'HLS delete_segments (live sliding window deletion) is not supported'],
  [HLS_FLAG_APPEND_LIST, 'HLS append_list is not supported'],
  [HLS_FLAG_PROGRAM_DATE_TIME, 'HLS program_date_time is not supported'],
  [HLS_FLAG_SECOND_LEVEL_SEGMENT_INDEX, 'HLS second_level_segment_index is not supported'],
  [HLS_FLAG_SECOND_LEVEL_SEGMENT_DURATION, 'HLS second_level_segment_duration is not supported'],
  [HLS_FLAG_SECOND_LEVEL_SEGMENT_SIZE, 'HLS second_level_segment_size is not supported'],
  [HLS_FLAG_PERIODIC_REKEY, 'HLS periodic_rekey is not supported'],
  [HLS_FLAG_I_FRAMES_ONLY, 'HLS iframes_only is not supported'],
]);

const outputFormat = (file: {options: readonly Option[]}) => file.options.filter(option => option.name === '-f').at(-1)?.value;

/** The command names the HLS muxer (by -f or by the .m3u8 extension) or passes an HLS muxer option. */
export function wantsHlsMux(command: ParsedCommand): boolean {
  return command.outputs.some(file => {
    const format = outputFormat(file);
    return format === 'hls' || (format === undefined && /\.m3u8$/i.test(file.url)) || file.options.some(option => HLS_TRIGGER_OPTIONS.includes(option.name));
  }) || command.inputs.some(file => file.options.some(option => HLS_TRIGGER_OPTIONS.includes(option.name)));
}

const rangeError = (name: string, value: string, range: string): never => {
  throw new ExecutionError('invalid-arguments', `Value ${value} for parameter '${name}' out of range [${range}]`, {exitCode: 222});
};
function parseDurationOption(name: string, text: string): bigint {
  let value: bigint;
  try { value = parseTimeDuration(text); } catch {
    throw new ExecutionError('invalid-arguments', `Unable to parse "${name}" option value "${text}" as duration`, {exitCode: 234});
  }
  if (value < 0n) {
    const seconds = value / 1000000n, fraction = (value < 0n ? -value : value) % 1000000n;
    rangeError(name, (value < 0n && seconds === 0n ? '-' : '') + seconds.toString() + '.' + fraction.toString().padStart(6, '0'), '0 - 9.22337e+12');
  }
  return value;
}

/** An AV_OPT_TYPE_INT, INT64 or FLAGS option of a muxer class (hlsenc.c, dashenc.c options[]). */
export interface NumericAvOption {
  readonly type: 'int' | 'int64' | 'flags';
  readonly defaultValue: number;
  readonly min: number;
  readonly max: number;
  /** printf("%g - %g", min, max). */
  readonly range: string;
  /** The AV_OPT_TYPE_CONST entries of the option's unit, in table order. */
  readonly constants: readonly (readonly [string, number])[];
}
const NUMERIC_HLS_OPTIONS = new Map<string, NumericAvOption>([
  ['start_number', {type: 'int64', defaultValue: 0, min: 0, max: 2 ** 63, range: '0 - 9.22337e+18', constants: []}],
  ['hls_list_size', {type: 'int', defaultValue: 5, min: 0, max: 2147483647, range: '0 - 2.14748e+09', constants: []}],
  ['hls_allow_cache', {type: 'int', defaultValue: -1, min: -2147483648, max: 2147483647, range: '-2.14748e+09 - 2.14748e+09', constants: []}],
  ['hls_segment_type', {type: 'int', defaultValue: 0, min: 0, max: 1, range: '0 - 1', constants: [['mpegts', 0], ['fmp4', 1]]}],
  ['hls_flags', {type: 'flags', defaultValue: 0, min: 0, max: 4294967295, range: '0 - 4.29497e+09', constants: [...FLAG_NAMES]}],
  ['hls_playlist_type', {type: 'int', defaultValue: HLS_PLAYLIST_TYPE_NONE, min: 0, max: 2, range: '0 - 2', constants: [['event', HLS_PLAYLIST_TYPE_EVENT], ['vod', HLS_PLAYLIST_TYPE_VOD]]}],
]);

/** llrint() under round-to-nearest-even for a value already inside the int64 range. */
const llrint = (value: number): bigint => BigInt(lrint(value));
/** printf("%f") including the C library spelling of infinities. */
const printfFixed = (value: number): string => Number.isNaN(value) ? 'nan' : value === Infinity ? 'inf' : value === -Infinity ? '-inf' : formatFixed6(value);

/**
 * libavutil/opt.c set_string_number + write_number for one hls muxer option: a named constant of
 * the unit or an av_expr expression (with default/max/min/none/all), the range check on the
 * unrounded double, then llrint storage (INT64_MAX kept exact). FLAGS values are split at '+'/'-'
 * and combined with the stored unsigned value. Returns the stored integer.
 */
export function parseHlsNumericOption(name: string, text: string, profile: ExpressionNumericProfile): bigint {
  const option = NUMERIC_HLS_OPTIONS.get(name);
  if (!option) throw new Error('Not a numeric hls option: ' + name);
  return parseAvNumericOption(name, text, option, profile);
}

/** set_string_number + write_number for one numeric muxer AVOption (see parseHlsNumericOption). */
export function parseAvNumericOption(name: string, text: string, option: NumericAvOption, profile: ExpressionNumericProfile): bigint {
  const names = [...option.constants.map(([constant]) => constant), 'default', 'max', 'min', 'none', 'all'];
  const values = Float64Array.from([...option.constants.map(([, value]) => value), option.defaultValue, option.max, option.min, 0, -1]);
  const evaluate = (term: string): number => {
    const named = option.constants.find(([constant]) => constant === term);
    if (named) return named[1];
    let value = NaN;
    try { value = compileExpression(term, {numericProfile: profile, constants: names})(values); } catch { /* reported below */ }
    if (Number.isNaN(value)) throw new ExecutionError('invalid-arguments', `Unable to parse "${name}" option value "${text}"`, {exitCode: 234});
    return value;
  };
  // (int64_t) of a double: arm64 saturates (NaN -> 0), x86-64 yields INT64_MIN when out of range.
  const toInt64 = (value: number): bigint => profile === 'linux-x64'
    ? (!Number.isFinite(value) || value >= 2 ** 63 || value < -(2 ** 63) ? -(1n << 63n) : BigInt(Math.trunc(value)))
    : Number.isNaN(value) ? 0n : value >= 2 ** 63 ? (1n << 63n) - 1n : value <= -(2 ** 63) ? -(1n << 63n) : BigInt(Math.trunc(value));
  if (option.type !== 'flags') {
    const value = evaluate(text);
    if (option.max < value || option.min > value) rangeError(name, printfFixed(value), option.range);
    if (option.type === 'int64' && value === 2 ** 63) return (1n << 63n) - 1n;
    return option.type === 'int' ? BigInt.asIntN(32, llrint(value)) : llrint(value);
  }
  let stored = BigInt(option.defaultValue), at = 0;
  for (;;) {
    let command = '';
    if (text[at] === '+' || text[at] === '-') command = text[at++]!;
    let end = at;
    while (end < text.length && end - at < 255 && text[end] !== '+' && text[end] !== '-') end++;
    const length = end - at;
    let value = evaluate(length ? text.slice(at, end) : text.slice(at));
    const current = BigInt.asUintN(32, stored);
    if (command === '+') value = Number(current | toInt64(value));
    else if (command === '-') value = Number(current & ~toInt64(value));
    if (value < -1.5 || value > 4294967295.5 || (toInt64(lrint(value * 256)) & 255n) !== 0n)
      throw new ExecutionError('invalid-arguments', `Value ${printfFixed(value)} for parameter '${name}' is not a valid set of 32bit integer flags`, {exitCode: 222});
    stored = BigInt.asIntN(32, llrint(value));
    at = end;
    if (!length || at >= text.length) return stored;
  }
}

/**
 * The muxer AVDictionary fftools builds from the output options (cmdutils.c opt_default): a
 * repeated key is replaced by moving the last entry into its slot, and a FLAGS value starting
 * with '+' or '-' is appended to the previous one. av_opt_set_dict applies it in this order.
 */
export function hlsOptionDictionary(options: readonly Option[]): Option[] {
  const dictionary: Option[] = [];
  for (const option of options) {
    let value = option.value ?? '';
    const previous = dictionary.findIndex(entry => entry.name === option.name);
    if (previous >= 0) {
      if (option.name === '-hls_flags' && (value[0] === '+' || value[0] === '-')) value = (dictionary[previous]!.value ?? '') + value;
      dictionary[previous] = dictionary[dictionary.length - 1]!;
      dictionary.pop();
    }
    dictionary.push({name: option.name, value});
  }
  return dictionary;
}

/** Accepted HLS request: every field comes from the command and budget, never from the input. */
export interface HlsCopyPreflight {
  readonly input: ParsedCommand['inputs'][number];
  readonly playlist: string;
  readonly options: HlsOptions;
  readonly maps: readonly string[];
  readonly codecs: readonly Option[];
  readonly video: boolean;
  readonly audio: boolean;
  readonly maxIndexBytes: number;
  readonly maxSamples: number;
}

/** Every HLS check that needs no I/O; refusals happen before the input is opened. */
export function preflightHlsCopy(command: ParsedCommand, context: BackendContext, profile: ExpressionNumericProfile = 'darwin-arm64'): HlsCopyPreflight {
  for (const file of command.inputs) for (const option of file.options) if (HLS_CLI_OPTIONS.includes(option.name)) unsupported(`HLS muxer option ${option.name} is an output option`);
  for (const file of command.outputs) {
    const format = outputFormat(file), hls = format === 'hls' || (format === undefined && /\.m3u8$/i.test(file.url));
    if (!hls) for (const option of file.options) if (HLS_CLI_OPTIONS.includes(option.name)) unsupported(`Option ${option.name} requires the hls output format`);
  }
  if (command.inputs.length !== 1 || command.outputs.length !== 1) unsupported('HLS muxing currently requires one input and one output');
  const input = command.inputs[0]!, output = command.outputs[0]!;
  if (/^[a-z][a-z0-9+.-]*:/i.test(output.url)) unsupported('HLS HTTP and protocol outputs are not supported; use an absolute virtual path');
  for (const file of [input, output]) if (!file.url.startsWith('/') || file.url === '/') unsupported('HLS muxing requires absolute virtual paths');
  for (const option of command.global) {
    if (['-y', '-n', '-hide_banner'].includes(option.name)) continue;
    if (option.name === '-cpuflags' && option.value === '0') continue;
    unsupported('Unsupported HLS global option: ' + option.name);
  }
  for (const option of input.options) {
    if (option.name === '-f' && ['mp4', 'mov', 'm4a'].includes(option.value ?? '')) continue;
    if (option.name === '-bitexact' || (option.name === '-fflags' && ['bitexact', '+bitexact'].includes(option.value ?? ''))) continue;
    unsupported('Unsupported HLS input option: ' + option.name + ' (MP4 input only)');
  }
  const maps: string[] = [], codecs: Option[] = [];
  let video = true, audio = true;
  const hlsOptions: Option[] = [];
  for (const option of output.options) {
    const codec = /^-(c|codec)(?::(.+))?$/.exec(option.name);
    if (codec) {
      if (codec[2] !== undefined && !/^(\d+|[va](?::\d+)?)$/.test(codec[2])) unsupported('Unsupported HLS codec stream specifier');
      codecs.push({name: codec[2] ?? '', value: option.value});
    } else if (option.name === '-vcodec') codecs.push({name: 'v', value: option.value});
    else if (option.name === '-acodec') codecs.push({name: 'a', value: option.value});
    else if (option.name === '-map') maps.push(option.value ?? '');
    else if (option.name === '-vn') video = false;
    else if (option.name === '-an') audio = false;
    else if (option.name === '-f') { if (option.value !== 'hls') unsupported('HLS output requires -f hls'); }
    else if (REFUSED_HLS_OPTIONS.has(option.name)) {
      if (option.name === '-hls_enc' && ['0', 'false'].includes(option.value ?? '')) continue;
      unsupported(REFUSED_HLS_OPTIONS.get(option.name)!);
    } else if (HLS_OPTIONS.has(option.name)) hlsOptions.push(option);
    else if (['-sn', '-dn', '-bitexact'].includes(option.name) || (option.name === '-fflags' && ['bitexact', '+bitexact'].includes(option.value ?? ''))) continue;
    else unsupported('Unsupported HLS output option: ' + option.name);
  }
  for (const map of maps) if (!validMp4Map(map)) unsupported('Unsupported HLS mapping: ' + map);
  // init_muxer: av_opt_set_dict2 sets the muxer options in dictionary order and stops at the first error.
  let time = 2000000n, initTime = 0n, listSize = 5, startNumber = 0n, allowCache = -1, playlistType = HLS_PLAYLIST_TYPE_NONE, segmentType = 0, flags = 0;
  let segmentFilename: string | undefined;
  for (const entry of hlsOptionDictionary(hlsOptions)) {
    const key = entry.name.slice(1), value = entry.value ?? '';
    if (key === 'hls_time') time = parseDurationOption(key, value);
    else if (key === 'hls_init_time') initTime = parseDurationOption(key, value);
    else if (key === 'hls_segment_filename') segmentFilename = value;
    else {
      const parsed = parseHlsNumericOption(key, value, profile);
      if (key === 'hls_list_size') listSize = Number(parsed);
      else if (key === 'start_number') startNumber = parsed;
      else if (key === 'hls_allow_cache') allowCache = Number(parsed);
      else if (key === 'hls_playlist_type') playlistType = Number(parsed);
      else if (key === 'hls_segment_type') segmentType = Number(parsed);
      else flags = Number(BigInt.asUintN(32, parsed));
    }
  }
  if (segmentType !== 0) unsupported('HLS fMP4 segments (-hls_segment_type fmp4) are not supported');
  for (const [flag, message] of REFUSED_FLAGS) if (flags & flag) unsupported(message);
  // Bits above HLS_I_FRAMES_ONLY name no HLSFlags value; hlsenc.c never tests them.
  flags &= SUPPORTED_FLAGS;
  if (segmentFilename !== undefined) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(segmentFilename)) unsupported('HLS HTTP and protocol segment outputs are not supported');
    if (!segmentFilename.startsWith('/') || segmentFilename.endsWith('/')) unsupported('HLS -hls_segment_filename requires an absolute virtual file path');
    if (/%v/i.test(segmentFilename) || /%v/i.test(output.url)) unsupported('HLS %v variant names are not supported');
  }
  if (/%v/i.test(output.url)) unsupported('HLS %v variant names are not supported');
  try { HlsSegmenter.validateTemplate(segmentFilename ?? (output.url.lastIndexOf('.') >= 0 ? output.url.slice(0, output.url.lastIndexOf('.')) : output.url) + '%d.ts'); }
  catch (error) { if (error instanceof HlsMuxError) throw new ExecutionError('invalid-arguments', error.message, {exitCode: error.exitCode}); throw error; }
  const maxIndexBytes = Math.floor(context.budget.maxResidentBytes / 8), maxSamples = Math.min(1048576, Math.floor(maxIndexBytes / 128));
  if (maxSamples < 1 || maxIndexBytes < 1024) throw new ExecutionError('resource-budget', 'HLS indexing budget is too small');
  return {input, playlist: output.url, options: {time, initTime, listSize, playlistType, startNumber, flags, allowCache, playlist: output.url, ...(segmentFilename === undefined ? {} : {segmentFilename})}, maps, codecs, video, audio, maxIndexBytes, maxSamples};
}

/** The AudioSpecificConfig of an mp4a entry with an MPEG-4 audio (0x40) decoder config; anything else is refused. */
export function mp4aDecoderSpecificInfo(entry: Uint8Array): Uint8Array {
  const view = new DataView(entry.buffer, entry.byteOffset, entry.byteLength);
  const fail = (message: string): never => unsupported(message);
  function descriptors(start: number, end: number, depth: number): Uint8Array | null {
    if (depth > 16) fail('MP4 descriptor nesting limit');
    for (let at = start; at < end;) {
      const tag = entry[at++]!;
      let size = 0, done = false;
      for (let i = 0; i < 4 && at < end; i++) { const byte = entry[at++]!; size = size * 128 + (byte & 127); if (!(byte & 128)) { done = true; break; } }
      if (!done || size > end - at) fail('Invalid MP4 descriptor bounds');
      const finish = at + size;
      if (tag === 3) {
        if (size < 3) fail('Truncated ES descriptor');
        const flags = entry[at + 2]!;
        let nested = at + 3;
        if (flags & 128) nested += 2;
        if (flags & 64) { if (nested >= finish) fail('Truncated ES URL'); nested += 1 + entry[nested]!; }
        if (flags & 32) nested += 2;
        if (nested > finish) fail('Truncated ES descriptor');
        const found = descriptors(nested, finish, depth + 1);
        if (found) return found;
      } else if (tag === 4) {
        if (size < 13) fail('Truncated MP4 decoder config descriptor');
        const objectType = entry[at]!;
        if (objectType !== 0x40) fail(`MP4 audio object type 0x${objectType.toString(16)} is not supported by HLS stream copy (AAC only; MP3 needs the MPEG audio parser)`);
        const found = descriptors(at + 13, finish, depth + 1);
        if (found) return found;
      } else if (tag === 5) return entry.slice(at, finish);
      at = finish;
    }
    return null;
  }
  for (let at = 36; at + 8 <= entry.length;) {
    const size = view.getUint32(at);
    if (size < 8 || size > entry.length - at) fail('Invalid MP4 audio sample entry extension');
    if (String.fromCharCode(...entry.subarray(at + 4, at + 8)) === 'esds') {
      if (size < 12) fail('Truncated esds');
      const found = descriptors(at + 12, at + size, 0);
      if (!found || !found.length) return fail('AAC stream copy to HLS requires an AudioSpecificConfig');
      return found;
    }
    at += size;
  }
  return fail('MP4 audio sample entry has no esds; only AAC audio is supported by HLS stream copy');
}

async function readBytes(handle: ReadHandle, at: bigint, length: number, signal: AbortSignal): Promise<Uint8Array> {
  const out = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    signal.throwIfAborted();
    const part = await handle.readAt(at + BigInt(filled), length - filled);
    if (!part.length) throw new ExecutionError('invalid-data', 'Truncated MP4 metadata box');
    out.set(part.subarray(0, length - filled), filled);
    filled += Math.min(part.length, length - filled);
  }
  return out;
}

/**
 * The MPEG-TS service name comes from the global "title" (or "service_name") metadata that
 * fftools copies from the input. The MP4 reader here does not expose udta metadata, so any
 * box that mov.c could map to a title, or to an arbitrary key, is refused rather than ignored.
 * mov_read_default dispatches udta, meta, ilst and '----' by type at every level, and
 * mov_read_header keeps reading root boxes after moov, so both the root and moov are scanned.
 */
async function refuseGlobalTitleMetadata(handle: ReadHandle, maxBytes: number, signal: AbortSignal): Promise<void> {
  const type = (data: Uint8Array, at: number) => String.fromCharCode(data[at]!, data[at + 1]!, data[at + 2]!, data[at + 3]!);
  const refuse = (): never => unsupported('MP4 global title or custom metadata would name the MPEG-TS service; HLS output does not support it');
  async function scanBoxes(start: bigint, end: bigint, root: boolean): Promise<void> {
    for (let at = start, count = 0; at + 8n <= end; count++) {
      if (count > 65536) unsupported('Too many MP4 boxes for the HLS metadata scan');
      const header = await readBytes(handle, at, 8, signal), name = type(header, 4);
      let size = BigInt(new DataView(header.buffer).getUint32(0)), headerSize = 8n;
      if (size === 1n) {
        if (at + 16n > end) break;
        size = new DataView((await readBytes(handle, at + 8n, 8, signal)).buffer).getBigUint64(0);
        headerSize = 16n;
      } else if (size === 0n) size = end - at;
      if (size < headerSize) break;
      // mov.c clamps a box that runs past its parent (or EOF) to the bytes that remain.
      if (size > end - at) size = end - at;
      if (name === '----') refuse();
      if (name === 'moov' && root) await scanBoxes(at + headerSize, at + size, false);
      else if (name === 'udta' || name === 'meta' || name === 'ilst') {
        if (size - headerSize > BigInt(maxBytes)) unsupported('MP4 metadata box exceeds the HLS budget');
        scanMetadata(await readBytes(handle, at + headerSize, Number(size - headerSize), signal), name, 0);
      }
      at += size;
    }
  }
  await scanBoxes(0n, handle.size, true);
  function scanMetadata(data: Uint8Array, parent: string, depth: number): void {
    if (depth > 8) unsupported('MP4 metadata nesting is too deep for HLS');
    let offset = 0;
    // ISO meta is a FullBox (version/flags before its children); QuickTime meta is not.
    if (parent === 'meta' && data.length >= 8 && data[0] === 0 && data[1] === 0 && data[2] === 0 && data[3] === 0) offset = 4;
    for (let p = offset; p + 8 <= data.length;) {
      const size = new DataView(data.buffer, data.byteOffset + p, 4).getUint32(0), name = type(data, p + 4);
      if (size < 8 || p + size > data.length) break;
      if (name === '©nam' || name === 'titl' || name === '----' || name === 'keys') refuse();
      if (name === 'meta' || name === 'ilst') scanMetadata(data.subarray(p + 8, p + size), name, depth + 1);
      p += size;
    }
  }
}

interface OuterPacket {
  readonly stream: number;
  readonly track: number;
  readonly sampleIndex: bigint;
  readonly size: number;
  pts: bigint | null;
  dts: bigint | null;
  readonly duration: bigint;
  readonly flags: number;
}

/** av_rescale_delta for audio streamcopy in mux_fixup_ts. */
function rescaleDelta(inTb: Rational, inTs: bigint, fsTb: Rational, duration: bigint, state: {last: bigint | null}, outTb: Rational): bigint {
  const q = (value: bigint, from: Rational, to: Rational, rnd = AV_ROUND_NEAR_INF) => rescaleQRounding(value, from, to, rnd);
  if (state.last === null || !duration || inTb.num * outTb.den <= outTb.num * inTb.den) {
    state.last = q(inTs, inTb, fsTb) + duration;
    return q(inTs, inTb, outTb);
  }
  const a = q(2n * inTs - 1n, inTb, fsTb, AV_ROUND_DOWN) >> 1n, b = (q(2n * inTs + 1n, inTb, fsTb, AV_ROUND_UP) + 1n) >> 1n;
  if (state.last < 2n * a - b || state.last > 2n * b - a) {
    state.last = q(inTs, inTb, fsTb) + duration;
    return q(inTs, inTb, outTb);
  }
  const current = state.last < a ? a : state.last > b ? b : state.last;
  state.last = current + duration;
  return q(current, fsTb, outTb);
}

interface StreamPlan {
  readonly track: Mp4TrackInfo;
  readonly type: 'video' | 'audio';
  readonly mpegts: MpegTsStream;
  /** AAC: 1/sample_rate and the frame duration av_get_audio_frame_duration2 falls back to. */
  readonly sampleRate: number;
  readonly frameSamples: number;
}

/**
 * Timestamps and order of the packets the HLS muxer receives: of_streamcopy, mux_fixup_ts,
 * guess_pkt_duration, ff_interleave_packet_per_dts and handle_avoid_negative_ts.
 */
export function planHlsPackets(headers: Iterable<{readonly stream: number;readonly header: Mp4PacketHeader}>, streams: readonly {readonly type: 'video' | 'audio';readonly sampleRate: number;readonly frameSamples: number}[], maxPackets: number): OuterPacket[] {
  const started = streams.map(() => false), lastMuxDts: (bigint | null)[] = streams.map(() => null), delta = streams.map(() => ({last: null as bigint | null}));
  const queue: OuterPacket[] = [], lastInBuffer: (OuterPacket | null)[] = streams.map(() => null), output: OuterPacket[] = [];
  let offset: bigint | null = null, count = 0;
  const q = (value: bigint, from: Rational) => rescaleQRounding(value, from, TS_TIME_BASE, AV_ROUND_NEAR_INF);
  const emit = (packet: OuterPacket) => {
    if (offset === null) {
      // handle_avoid_negative_ts (make_non_negative): the lowest dts among this packet and the queue.
      let ts = packet.dts!;
      for (const queued of queue) if (queued.dts !== null && queued.dts < ts) ts = queued.dts;
      offset = ts < 0n ? -ts : 0n;
    }
    if (packet.dts !== null) packet.dts += offset;
    if (packet.pts !== null) packet.pts += offset;
    output.push(packet);
  };
  const compare = (next: OuterPacket, packet: OuterPacket) => next.dts! === packet.dts! ? packet.stream < next.stream : next.dts! > packet.dts!;
  const drain = (flushAll: boolean) => {
    for (;;) {
      const streamCount = lastInBuffer.filter(Boolean).length;
      let flush = flushAll || streamCount === streams.length;
      const head = queue[0];
      if (!flush && head && head.dts !== null) {
        const top = rescaleQRounding(head.dts, TS_TIME_BASE, MICROSECONDS, AV_ROUND_NEAR_INF);
        let maxDelta: bigint | null = null;
        for (const last of lastInBuffer) if (last) { const value = rescaleQRounding(last.dts!, TS_TIME_BASE, MICROSECONDS, AV_ROUND_NEAR_INF) - top; if (maxDelta === null || value > maxDelta) maxDelta = value; }
        if (maxDelta !== null && maxDelta > MAX_INTERLEAVE_DELTA) flush = true;
      }
      if (!streamCount || !flush) return;
      const packet = queue.shift()!;
      if (lastInBuffer[packet.stream] === packet) lastInBuffer[packet.stream] = null;
      emit(packet);
    }
  };
  for (const {stream, header} of headers) {
    const plan = streams[stream]!;
    if (++count > maxPackets) throw new ExecutionError('resource-budget', 'HLS packet budget exceeded');
    // of_streamcopy: initial non-key packets are dropped; audio pts is replaced by dts.
    if (!started[stream] && !(header.flags & AV_PKT_FLAG_KEY)) continue;
    started[stream] = true;
    if (header.dts === null) unsupported('HLS stream copy requires packet dts');
    let pts = plan.type === 'audio' ? header.dts : header.pts, dts: bigint | null = header.dts, duration: bigint;
    const tb = header.timeBase;
    // mux_fixup_ts
    if (plan.type === 'audio') {
      dts = rescaleDelta(tb, dts!, {num: 1n, den: BigInt(plan.sampleRate)}, BigInt(plan.frameSamples), delta[stream]!, TS_TIME_BASE);
      pts = dts;
      duration = q(header.duration ?? 0n, tb);
    } else {
      pts = pts === null ? null : q(pts, tb);
      dts = q(dts!, tb);
      duration = q(header.duration ?? 0n, tb);
    }
    if (pts !== null && dts > pts) {
      const last = (lastMuxDts[stream] ?? -(1n << 63n)) + 1n, values = [pts, dts, last];
      const min = values.reduce((a, b) => a < b ? a : b), max = values.reduce((a, b) => a > b ? a : b);
      pts = dts = pts + dts + last - min - max;
    }
    const previous = lastMuxDts[stream];
    if (previous !== null && previous !== undefined && dts < previous + 1n) {
      const max = previous + 1n;
      if (pts !== null && pts >= dts) pts = pts > max ? pts : max;
      dts = max;
    }
    lastMuxDts[stream] = dts;
    // guess_pkt_duration
    if (duration < 0n) duration = 0n;
    if (!duration) {
      if (plan.type === 'audio') duration = rescaleQRounding(BigInt(plan.frameSamples), {num: 1n, den: BigInt(plan.sampleRate)}, TS_TIME_BASE, AV_ROUND_NEAR_INF);
      else unsupported('HLS stream copy of zero-duration video packets is not supported');
    }
    if (pts === null) unsupported('HLS stream copy requires packet pts');
    const packet: OuterPacket = {stream, track: header.streamIndex, sampleIndex: header.sampleIndex, size: header.size, pts, dts, duration, flags: header.flags};
    if (streams.length === 1) { emit(packet); continue; }
    // ff_interleave_add_packet with interleave_compare_dts
    const last = lastInBuffer[stream];
    let at = last ? queue.indexOf(last) + 1 : 0;
    if (at < queue.length) {
      if (compare(queue[queue.length - 1]!, packet)) { while (at < queue.length && !compare(queue[at]!, packet)) at++; }
      else at = queue.length;
    }
    queue.splice(at, 0, packet);
    lastInBuffer[stream] = packet;
    drain(false);
  }
  drain(true);
  return output;
}

export async function executeHlsCopy(command: ParsedCommand, context: BackendContext, profile: ExpressionNumericProfile = 'darwin-arm64'): Promise<readonly string[]> {
  const preflight = preflightHlsCopy(command, context, profile), {input, maxIndexBytes, maxSamples} = preflight;
  const signal = context.signal, maxPacketBytes = context.budget.maxBufferBytes;
  const handle = await context.filesystem.openRead(input.url);
  const source = await openMp4Input(handle, {maxReadBytes: context.budget.maxBufferBytes, maxMoovBytes: maxIndexBytes, maxIndexBytes, maxPacketBytes, maxSamples, maxTracks: 64, maxBoxes: Math.max(64, maxSamples * 8), maxDepth: 32, signal});
  const tracks = source.info.tracks;
  let selected: Mp4TrackInfo[];
  try { selected = selectMp4Tracks(tracks, preflight.maps, maxSamples, preflight.video, preflight.audio); } catch (error) {
    // fftools ffmpeg_mux_init: an unmatched non-optional map fails option parsing with EINVAL (exit 234).
    if (error instanceof ExecutionError && error.message === 'MP4 map matches no streams') throw new ExecutionError('invalid-arguments', 'Stream map matches no streams.', {exitCode: 234});
    throw error;
  }
  // fftools of_open: an output without streams is EINVAL before the muxer is initialised.
  if (!selected.length) throw new ExecutionError('invalid-arguments', 'Output file does not contain any stream', {exitCode: 234});
  if (selected.length > 64) throw new ExecutionError('resource-budget', 'HLS output stream budget exceeded');
  const selectedInfo = selected.map((track, index) => ({...track, index}));
  for (const track of selectedInfo) {
    let codec: string | null = null;
    for (const option of preflight.codecs) if (matchesMp4Track(track, option.name, selectedInfo)) codec = option.value;
    if (codec !== 'copy') unsupported('HLS encoding is not implemented; selected streams require -c copy');
  }
  // mux.c init_muxer on the outer HLS context runs before hls_init opens the ADTS/MPEG-TS muxers.
  for (const track of selected) if (track.type === 'audio' && (track.sampleRate === undefined || track.sampleRate <= 0)) throw new ExecutionError('invalid-arguments', 'sample rate not set', {exitCode: 234});
  const plans: StreamPlan[] = selected.map(track => {
    if (track.type === 'video') {
      if (!['avc1', 'avc3'].includes(track.codecTag)) unsupported(`HLS stream copy supports H.264 video only, not '${track.codecTag}'`);
      return {track, type: 'video', sampleRate: 0, frameSamples: 0, mpegts: {codec: 'h264', extradata: readMp4AvcConfiguration(track, maxPacketBytes, 1024, signal)}};
    }
    if (track.codecTag !== 'mp4a') unsupported(`HLS stream copy supports AAC audio only, not '${track.codecTag}'`);
    const config = mp4aDecoderSpecificInfo(track.sampleEntry);
    let header;
    try { header = adtsHeaderFromConfig(config); } catch (error) {
      if (error instanceof MpegTsMuxError && error.native) throw new ExecutionError('invalid-data', error.message, {exitCode: 183});
      if (error instanceof MpegTsMuxError) unsupported(error.message);
      throw error;
    }
    const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    const sampleRate = rates[header.sampleRateIndex];
    if (sampleRate === undefined) unsupported('Unsupported AAC sample rate index for HLS stream copy');
    return {track, type: 'audio', sampleRate: sampleRate!, frameSamples: 1024, mpegts: {codec: 'aac', extradata: config, sampleRate: sampleRate!, ...(track.language === undefined ? {} : {language: track.language})}};
  });
  await refuseGlobalTitleMetadata(handle, maxIndexBytes, signal);
  const clockSource = await prepareMp4CopyClock(source, {selectedTracks: selected.map(track => track.index), maxSamples, maxIndexBytes, maxPacketBytes, maxFrameBytes: Math.floor(context.budget.maxResidentBytes / 2), signal});
  // fftools ts_offset: -ic->start_time rescaled into each packet time base (start_at_zero off, no -ss).
  const startUs = source.info.startTimeUs ?? 0n, byTrack = new Map(selected.map((track, index) => [track.index, index]));
  function* headers(): Iterable<{stream: number;header: Mp4PacketHeader}> {
    for (const header of clockSource.interleavedPacketHeaders()) {
      signal.throwIfAborted();
      const stream = byTrack.get(header.streamIndex);
      if (stream === undefined) continue;
      if (startUs === 0n) { yield {stream, header}; continue; }
      const shift = rescaleQRounding(startUs, MICROSECONDS, header.timeBase, AV_ROUND_NEAR_INF);
      yield {stream, header: {...header, pts: header.pts === null ? null : header.pts - shift, dts: header.dts === null ? null : header.dts - shift}};
    }
  }
  const packets = planHlsPackets(headers(), plans, maxSamples);
  for (const packet of packets) {
    if (packet.size > maxPacketBytes) throw new ExecutionError('resource-budget', 'HLS packet exceeds the buffer budget');
    if (plans[packet.stream]!.type === 'audio' && packet.size < 2) unsupported('AAC packet too short for MPEG-TS');
    if (plans[packet.stream]!.type === 'audio' && packet.size + 7 > 8191) unsupported('AAC packet too large for an ADTS frame');
  }
  let segmenter: HlsSegmenter;
  const cuts = new Set<number>();
  try {
    segmenter = new HlsSegmenter(preflight.options, plans.map(plan => plan.type));
    packets.forEach((packet, index) => { if (segmenter.packet(packet.stream, packet.pts, packet.duration, (packet.flags & AV_PKT_FLAG_KEY) !== 0)) cuts.add(index); });
    segmenter.finish();
    for (const message of segmenter.warnings) context.reportDiagnostic?.({code: 'hls-muxer-warning', message});
  } catch (error) {
    if (error instanceof HlsMuxError) throw new ExecutionError('invalid-arguments', error.message, {exitCode: error.exitCode});
    throw error;
  }
  const files = segmenter.files.map(file => file.url), paths = [...files, preflight.playlist];
  if (new Set(paths).size !== paths.length) unsupported('HLS segment and playlist paths must be distinct');
  if (paths.some(path => path.replace(/\/{2,}/g, '/') === input.url.replace(/\/{2,}/g, '/'))) unsupported('HLS outputs must differ from the input');
  // The HLS muxer is AVFMT_NOFILE, so fftools never runs assert_file_overwrite: files are replaced.
  const group = await openOutputGroup(context.filesystem, paths, true, signal);
  try {
    let segment = 0, pending: Uint8Array[] = [], pendingBytes = 0;
    const writeBlock = async (flushAll: boolean) => {
      if (!pendingBytes || (!flushAll && pendingBytes < maxPacketBytes)) return;
      const block = new Uint8Array(pendingBytes);
      let at = 0;
      for (const part of pending) { block.set(part, at); at += part.length; }
      pending = [];
      pendingBytes = 0;
      for (let offset = 0; offset < block.length; offset += maxPacketBytes) await group.writers[segment]!.write(block.subarray(offset, offset + maxPacketBytes));
    };
    const muxer = new MpegTsMuxer(plans.map(plan => plan.mpegts), {maxDelay: MUX_MAX_DELAY, patPeriodUs: SEGMENT_SI_PERIOD_US, sdtPeriodUs: SEGMENT_SI_PERIOD_US, maxBsfOutputBytes: Math.max(1, Math.floor(context.budget.maxResidentBytes / 4))}, bytes => { pending.push(bytes); pendingBytes += bytes.length; });
    muxer.resendHeaders();
    for (const [index, packet] of packets.entries()) {
      signal.throwIfAborted();
      if (cuts.has(index)) {
        muxer.flush();
        await writeBlock(true);
        await group.writers[segment]!.commit();
        segment++;
        muxer.resendHeaders();
      }
      let data: Uint8Array | undefined;
      for await (const read of clockSource.packets(packet.track, packet.sampleIndex, 1n)) data = read.data;
      if (!data || data.length !== packet.size) throw new ExecutionError('invalid-data', 'HLS input packet changed while muxing');
      muxer.writePacket(packet.stream, {data, pts: packet.pts, dts: packet.dts, flags: packet.flags});
      await writeBlock(false);
    }
    muxer.flush();
    await writeBlock(true);
    await group.writers[segment]!.commit();
    if (segment !== files.length - 1) throw new ExecutionError('invalid-data', 'HLS segment plan mismatch');
    const playlist = new TextEncoder().encode(segmenter.playlist());
    const writer = group.writers[files.length]!;
    for (let offset = 0; offset < playlist.length; offset += maxPacketBytes) await writer.write(playlist.subarray(offset, offset + maxPacketBytes));
    await writer.commit();
    await group.commit();
    return paths;
  } catch (error) {
    if (error instanceof OutputGroupError) throw error;
    const failure = error instanceof H264BitstreamFilterError && error.code === 'resource-limit' ? new ExecutionError('resource-budget', error.message)
      : error instanceof MpegTsMuxError || error instanceof H264BitstreamFilterError ? new ExecutionError('invalid-data', error.message, {exitCode: 183}) : error;
    try { await group.abort(failure); } catch (cleanup) { throw new OutputGroupError('HLS output cleanup failed', group.effects(), failure, [cleanup]); }
    throw failure;
  }
}
