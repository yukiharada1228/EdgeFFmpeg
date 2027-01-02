// SPDX-License-Identifier: LGPL-2.1-or-later
// `ffmpeg -i in.mp4 -c copy -f dash out.mpd`: fftools streamcopy into the pinned libavformat/dashenc.c (static VOD
// manifest, one mp4 representation per stream, movenc.c segments), through mux.c's interleaver. See ../NOTICE-DASH.
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {planMp4Copy,inspectMovVariantSource,describeMovVariantStreams,checkMovVariantCodecs,MovVariantRefusal,Mp4Error,DashMovWriter} from '@edge-ffmpeg/containers';
import type {Mp4TrackInfo,Mp4MuxTrack,MovVariantStream,MovFragmentPacketRef} from '@edge-ffmpeg/containers';
import {inspectH264Sps} from '@edge-ffmpeg/avcodec';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {ParsedCommand,Option} from '@edge-ffmpeg/cli';
import {parseTimeDuration} from '@edge-ffmpeg/cli';
import {openMp4Input} from './open-mp4-input.js';
import {prepareMp4CopyClock} from './mp4-copy-clock.js';
import {selectMp4Tracks,validMp4Map,matchesMp4Track} from './mp4-selection.js';
import {mapped} from './mp4-copy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {parseAvNumericOption,hlsOptionDictionary} from './hls-copy.js';
import type {NumericAvOption} from './hls-copy.js';
import {formatFixed6} from './hls-mux.js';
import {DashMuxer,DashMuxError} from './dash-mux.js';
import type {DashOptions,DashStream} from './dash-mux.js';

const unsupported = (message: string): never => { throw new ExecutionError('unsupported-command', message); };
const INT_MAX = 2147483647;
/** -max_interleave_delta default, AV_TIME_BASE units. */
const MAX_INTERLEAVE_DELTA = 10000000n;

/** dashenc.c AVOptions accepted with their scoped values. */
const DASH_OPTIONS = new Set(['-seg_duration', '-use_template', '-use_timeline', '-single_file', '-single_file_name', '-init_seg_name', '-media_seg_name', '-window_size', '-extra_window_size', '-dash_segment_type', '-mpd_profile',
  '-streaming', '-ldash', '-lhls', '-remove_at_exit', '-global_sidx', '-hls_playlist', '-index_correction', '-ignore_io_errors', '-http_persistent', '-write_prft', '-frag_type', '-frag_duration']);
/** dashenc.c AVOptions refused whenever they are given (live, low-latency, HLS and HTTP features). */
const REFUSED_DASH_OPTIONS = new Map<string, string>([
  ['-adaptation_sets', 'DASH custom adaptation sets (-adaptation_sets) are not supported; each stream gets its own AdaptationSet'],
  ['-hls_master_name', 'DASH HLS playlists (-hls_master_name) are not supported'],
  ['-master_m3u8_publish_rate', 'DASH HLS master playlists (-master_m3u8_publish_rate) are not supported'],
  ['-utc_timing_url', 'DASH live timing (-utc_timing_url) is not supported'],
  ['-format_options', 'DASH segment muxer options (-format_options) are not supported'],
  ['-method', 'DASH HTTP output (-method) is not supported'],
  ['-http_user_agent', 'DASH HTTP output (-http_user_agent) is not supported'],
  ['-http_opts', 'DASH HTTP output (-http_opts) is not supported'],
  ['-timeout', 'DASH HTTP output (-timeout) is not supported'],
  ['-target_latency', 'DASH low-latency options (-target_latency) are not supported'],
  ['-min_playback_rate', 'DASH playback rate options (-min_playback_rate) are not supported'],
  ['-max_playback_rate', 'DASH playback rate options (-max_playback_rate) are not supported'],
  ['-update_period', 'DASH live manifests (-update_period) are not supported'],
  ['-availability_start_time_ms', 'DASH live manifests (-availability_start_time_ms) are not supported'],
  ['-suggested_presentation_delay', 'DASH live manifests (-suggested_presentation_delay) are not supported'],
]);
/** Option names the CLI parser accepts for the dash muxer (some are shared with the hls and mov muxers). */
export const DASH_CLI_OPTIONS: readonly string[] = [...DASH_OPTIONS, ...REFUSED_DASH_OPTIONS.keys()];
/** Names only the dash muxer defines, which select the dash route by themselves (refused there without -f dash). */
const DASH_TRIGGER_OPTIONS: readonly string[] = DASH_CLI_OPTIONS.filter(name => !['-frag_duration', '-method', '-http_user_agent', '-http_persistent', '-timeout'].includes(name));
/** Boolean options whose non-default values are refused: [default, refusal]. */
const REFUSED_BOOLEANS = new Map<string, [number, string]>([
  ['streaming', [0, 'DASH streaming mode (-streaming 1) is not supported; only static VOD manifests are']],
  ['ldash', [0, 'Low-latency DASH (-ldash 1) is not supported']],
  ['lhls', [0, 'Low-latency HLS (-lhls 1) is not supported']],
  ['remove_at_exit', [0, 'DASH -remove_at_exit is not supported']],
  ['global_sidx', [0, 'DASH global_sidx is not supported']],
  ['hls_playlist', [0, 'DASH HLS playlists (-hls_playlist 1) are not supported']],
  ['index_correction', [0, 'DASH -index_correction is not supported']],
  ['ignore_io_errors', [0, 'DASH -ignore_io_errors is not supported']],
  ['http_persistent', [0, 'DASH HTTP output (-http_persistent 1) is not supported']],
  ['write_prft', [-1, 'DASH producer reference time (-write_prft) is not supported']],
]);
const NUMERIC_DASH_OPTIONS = new Map<string, NumericAvOption>([
  ['window_size', {type: 'int', defaultValue: 0, min: 0, max: INT_MAX, range: '0 - 2.14748e+09', constants: []}],
  ['extra_window_size', {type: 'int', defaultValue: 5, min: 0, max: INT_MAX, range: '0 - 2.14748e+09', constants: []}],
  ['dash_segment_type', {type: 'int', defaultValue: 0, min: 0, max: 2, range: '0 - 2', constants: [['auto', 0], ['mp4', 1], ['webm', 2]]}],
  ['frag_type', {type: 'int', defaultValue: 0, min: 0, max: 3, range: '0 - 3', constants: [['none', 0], ['every_frame', 1], ['duration', 2], ['pframes', 3]]}],
  ['mpd_profile', {type: 'flags', defaultValue: 1, min: 0, max: 4294967295, range: '0 - 4.29497e+09', constants: [['dash', 1], ['dvb_dash', 2]]}],
]);

const outputFormat = (file: {options: readonly Option[]}) => file.options.filter(option => option.name === '-f').at(-1)?.value;
const isDashOutput = (file: {url: string; options: readonly Option[]}) => { const format = outputFormat(file); return format === 'dash' || (format === undefined && /\.mpd$/i.test(file.url)); };

/** The command names the dash muxer (by -f or the .mpd extension) or passes a dash-only muxer option. */
export function wantsDashMux(command: ParsedCommand): boolean {
  return command.outputs.some(file => isDashOutput(file) || file.options.some(option => DASH_TRIGGER_OPTIONS.includes(option.name)))
    || command.inputs.some(file => file.options.some(option => DASH_TRIGGER_OPTIONS.includes(option.name)));
}

const rangeError = (name: string, value: string, range: string): never => {
  throw new ExecutionError('invalid-arguments', `Value ${value} for parameter '${name}' out of range [${range}]`, {exitCode: 222});
};
/** AV_OPT_TYPE_DURATION in [0, INT_MAX] microseconds. */
function parseDurationOption(name: string, text: string): bigint {
  let value: bigint;
  try { value = parseTimeDuration(text); } catch {
    throw new ExecutionError('invalid-arguments', `Unable to parse "${name}" option value "${text}" as duration`, {exitCode: 234});
  }
  if (value < 0n || value > BigInt(INT_MAX)) rangeError(name, formatFixed6(Number(value) / 1000000), '0 - 2147.48');
  return value;
}
const LONG_MAX = (1n << 63n) - 1n;
/** set_string_bool with [min, max] = [0, 1] (write_prft: [-1, 1]). */
function parseBooleanOption(name: string, text: string, min: number): number {
  const lower = text.replace(/[A-Z]/g, c => String.fromCharCode(c.charCodeAt(0) + 32));
  let n: number;
  if (text === 'auto') n = -1;
  else if (['true', 'y', 'yes', 'enable', 'enabled', 'on'].includes(lower)) n = 1;
  else if (['false', 'n', 'no', 'disable', 'disabled', 'off'].includes(lower)) n = 0;
  else {
    // strtol(val, &end, 10) must consume the whole string.
    const match = /^[ \t\n\v\f\r]*([+-]?)(\d*)$/.exec(text);
    if (!match || (!match[2] && text.length)) throw new ExecutionError('invalid-arguments', `Unable to parse "${name}" option value "${text}" as boolean`, {exitCode: 234});
    // `int n = strtol(...)`: strtol saturates at LONG_MIN/LONG_MAX (64-bit long), then the long is truncated to int.
    const long = match[2] ? BigInt(match[1] + match[2]) : 0n, clamped = long > LONG_MAX ? LONG_MAX : long < -LONG_MAX - 1n ? -LONG_MAX - 1n : long;
    n = Number(BigInt.asIntN(32, clamped));
  }
  if (n < min || n > 1) throw new ExecutionError('invalid-arguments', `Unable to parse "${name}" option value "${text}" as boolean`, {exitCode: 234});
  return n;
}

export interface DashCopyPreflight {
  readonly input: ParsedCommand['inputs'][number];
  readonly manifest: string;
  readonly options: DashOptions;
  readonly maps: readonly string[];
  readonly codecs: readonly Option[];
  readonly video: boolean;
  readonly audio: boolean;
  readonly bitexact: boolean;
  readonly maxIndexBytes: number;
  readonly maxSamples: number;
}

/** Every dash check that needs no I/O; refusals and Native option errors happen before the input is opened. */
export function preflightDashCopy(command: ParsedCommand, context: BackendContext, profile: ExpressionNumericProfile = 'darwin-arm64'): DashCopyPreflight {
  for (const file of command.inputs) for (const option of file.options) if (DASH_TRIGGER_OPTIONS.includes(option.name)) unsupported(`DASH muxer option ${option.name} is an output option`);
  for (const file of command.outputs) if (!isDashOutput(file)) for (const option of file.options) if (DASH_TRIGGER_OPTIONS.includes(option.name)) unsupported(`Option ${option.name} requires the dash output format`);
  if (command.inputs.length !== 1 || command.outputs.length !== 1) unsupported('DASH muxing currently requires one input and one output');
  const input = command.inputs[0]!, output = command.outputs[0]!;
  if (/^[a-z][a-z0-9+.-]*:/i.test(output.url)) unsupported('DASH HTTP and protocol outputs are not supported; use an absolute virtual path');
  for (const file of [input, output]) if (!file.url.startsWith('/') || file.url === '/') unsupported('DASH muxing requires absolute virtual paths');
  for (const option of command.global) {
    if (['-y', '-n', '-hide_banner'].includes(option.name)) continue;
    if (option.name === '-cpuflags' && option.value === '0') continue;
    unsupported('Unsupported DASH global option: ' + option.name);
  }
  for (const option of input.options) {
    if (option.name === '-f' && ['mp4', 'mov', 'm4a'].includes(option.value ?? '')) continue;
    if (option.name === '-bitexact' || (option.name === '-fflags' && ['bitexact', '+bitexact'].includes(option.value ?? ''))) continue;
    unsupported('Unsupported DASH input option: ' + option.name + ' (MP4 input only)');
  }
  const maps: string[] = [], codecs: Option[] = [], dashOptions: Option[] = [];
  let video = true, audio = true, bitexact = false;
  for (const option of output.options) {
    const codec = /^-(c|codec)(?::(.+))?$/.exec(option.name);
    if (codec) {
      if (codec[2] !== undefined && !/^(\d+|[va](?::\d+)?)$/.test(codec[2])) unsupported('Unsupported DASH codec stream specifier');
      codecs.push({name: codec[2] ?? '', value: option.value});
    } else if (option.name === '-vcodec') codecs.push({name: 'v', value: option.value});
    else if (option.name === '-acodec') codecs.push({name: 'a', value: option.value});
    else if (option.name === '-map') maps.push(option.value ?? '');
    else if (option.name === '-vn') video = false;
    else if (option.name === '-an') audio = false;
    else if (option.name === '-f') { if (option.value !== 'dash') unsupported('DASH output requires -f dash'); }
    else if (REFUSED_DASH_OPTIONS.has(option.name)) unsupported(REFUSED_DASH_OPTIONS.get(option.name)!);
    else if (DASH_OPTIONS.has(option.name)) dashOptions.push(option);
    else if (option.name === '-bitexact' || (option.name === '-fflags' && ['bitexact', '+bitexact'].includes(option.value ?? ''))) bitexact = true;
    else if (['-sn', '-dn'].includes(option.name)) continue;
    else unsupported('Unsupported DASH output option: ' + option.name);
  }
  for (const map of maps) if (!validMp4Map(map)) unsupported('Unsupported DASH mapping: ' + map);
  // init_muxer: av_opt_set_dict2 applies the muxer options in dictionary order and stops at the first error.
  let segDuration = 5000000n, useTemplate = 1, useTimeline = 1, singleFile = 0, windowSize = 0n, segmentType = 0n, fragType = 0n, fragDuration = 0n, mpdProfile = 1n;
  let singleFileName: string | undefined, initSegName = 'init-stream$RepresentationID$.$ext$', mediaSegName = 'chunk-stream$RepresentationID$-$Number%05d$.$ext$';
  const refusedBooleans = new Map<string, number>();
  for (const entry of hlsOptionDictionary(dashOptions)) {
    const key = entry.name.slice(1), value = entry.value ?? '';
    if (key === 'seg_duration') segDuration = parseDurationOption(key, value);
    else if (key === 'frag_duration') fragDuration = parseDurationOption(key, value);
    else if (key === 'use_template') useTemplate = parseBooleanOption(key, value, 0);
    else if (key === 'use_timeline') useTimeline = parseBooleanOption(key, value, 0);
    else if (key === 'single_file') singleFile = parseBooleanOption(key, value, 0);
    else if (key === 'single_file_name') singleFileName = value;
    else if (key === 'init_seg_name') initSegName = value;
    else if (key === 'media_seg_name') mediaSegName = value;
    else if (REFUSED_BOOLEANS.has(key)) refusedBooleans.set(key, parseBooleanOption(key, value, REFUSED_BOOLEANS.get(key)![0]));
    else {
      const parsed = parseAvNumericOption(key, value, NUMERIC_DASH_OPTIONS.get(key)!, profile);
      if (key === 'window_size') windowSize = parsed;
      else if (key === 'dash_segment_type') segmentType = parsed;
      else if (key === 'frag_type') fragType = parsed;
      else if (key === 'mpd_profile') mpdProfile = BigInt.asUintN(32, parsed);
    }
  }
  for (const [key, value] of refusedBooleans) { const [initial, message] = REFUSED_BOOLEANS.get(key)!; if (value !== initial) unsupported(message); }
  if (windowSize !== 0n) unsupported('DASH live sliding windows (-window_size above 0) are not supported; only static VOD manifests are');
  if (segmentType === 2n) unsupported('DASH WebM segments (-dash_segment_type webm) are not supported');
  if (fragType !== 0n) unsupported('DASH sub-segment fragments (-frag_type other than none) are not supported');
  if (fragDuration !== 0n) unsupported('DASH -frag_duration is not supported');
  if (mpdProfile === 0n) throw new ExecutionError('invalid-arguments', 'At least one profile must be enabled.', {exitCode: 234});
  if (mpdProfile !== 1n) unsupported('DASH manifest profiles other than dash (-mpd_profile dvb_dash) are not supported');
  // dash_init: a single_file_name implies single_file, and single_file disables templates.
  if (singleFileName !== undefined) singleFile = 1;
  if (singleFile) useTemplate = 0;
  for (const name of [initSegName, mediaSegName, ...(singleFileName === undefined ? [] : [singleFileName])]) {
    if (name.includes('/')) unsupported('DASH segment name templates with directories are not supported');
    if (/^[a-z][a-z0-9+.-]*:/i.test(name)) unsupported('DASH HTTP and protocol segment outputs are not supported');
  }
  const maxIndexBytes = Math.floor(context.budget.maxResidentBytes / 8), maxSamples = Math.min(1048576, Math.floor(maxIndexBytes / 128));
  if (maxSamples < 1 || maxIndexBytes < 1024) throw new ExecutionError('resource-budget', 'DASH indexing budget is too small');
  return {input, manifest: output.url, options: Object.freeze({segDuration, useTemplate: !!useTemplate, useTimeline: !!useTimeline, singleFile: !!singleFile, ...(singleFileName === undefined ? {} : {singleFileName}), initSegName, mediaSegName}), maps, codecs, video, audio, bitexact, maxIndexBytes, maxSamples};
}

/** ff_make_codec_str for the scoped codecs. */
function codecString(stream: MovVariantStream): string {
  if (stream.codec === 'h264') {
    const data = stream.extradata;
    if (data.length < 4 || data[0] !== 1) return unsupported('DASH H.264 codec strings need an avcC configuration');
    const hex = (value: number) => value.toString(16).padStart(2, '0');
    return 'avc1.' + hex(data[1]!) + hex(data[2]!) + hex(data[3]!);
  }
  if (stream.codec === 'mpeg4') return 'mp4v.20';
  if (stream.codec === 'aac') {
    const data = stream.extradata;
    if (data.length < 2) return unsupported('DASH AAC codec strings without an AudioSpecificConfig are not implemented');
    let aot = data[0]! >> 3;
    if (aot === 31) aot = ((((data[0]! << 8) | data[1]!) >> 5) & 0x3f) + 32;
    return 'mp4a.40.' + aot;
  }
  return unsupported(`DASH output of ${stream.codec} streams is not implemented (H.264, MPEG-4 Part 2 and AAC are)`);
}

/** H.264 codecpar->field_order after probing: progressive only when every picture is a frame without field POC offsets. */
function h264Progressive(stream: MovVariantStream, maxBytes: number): boolean {
  const data = stream.extradata;
  if (data.length < 8) return unsupported('Truncated avcC');
  const count = data[5]! & 31;
  let at = 6;
  for (let i = 0; i < count; i++) {
    if (at + 2 > data.length) return unsupported('Truncated avcC');
    const size = (data[at]! << 8) | data[at + 1]!;
    at += 2;
    if (at + size > data.length) return unsupported('Truncated avcC');
    const sps = inspectH264Sps(data.subarray(at, at + size), maxBytes);
    if (!sps.frameOnly) return false;
    at += size;
  }
  return count > 0;
}

/** ff_interleave_packet_per_dts over the demuxer order (exact av_compare_ts, ties by stream index, 10 s delta, trailer flush). */
export function interleaveDashPackets(plan: readonly Mp4MuxTrack[], demuxOrder: readonly MovFragmentPacketRef[]): MovFragmentPacketRef[] {
  const output: MovFragmentPacketRef[] = [], queue: MovFragmentPacketRef[] = [], lastIn: (MovFragmentPacketRef | null)[] = plan.map(() => null);
  const dts = (ref: MovFragmentPacketRef) => plan[ref.stream]!.samples[ref.sample]!.dts, den = (ref: MovFragmentPacketRef) => plan[ref.stream]!.info.timeBase.den;
  const compare = (a: MovFragmentPacketRef, b: MovFragmentPacketRef) => { const left = dts(a) * den(b), right = dts(b) * den(a); return left < right ? -1 : left > right ? 1 : 0; };
  const before = (next: MovFragmentPacketRef, packet: MovFragmentPacketRef) => { const comp = compare(next, packet); return comp === 0 ? packet.stream < next.stream : comp > 0; };
  const micro = (ref: MovFragmentPacketRef) => { const n = dts(ref) * 1000000n, d = den(ref), q = n / d, r = n % d; return r === 0n ? q : 2n * (r < 0n ? -r : r) >= d ? (n < 0n ? q - 1n : q + 1n) : q; };
  const drain = (flushAll: boolean) => {
    for (;;) {
      const present = new Set(queue.map(ref => ref.stream));
      let force = flushAll || present.size === plan.length;
      if (!force && queue.length) {
        const top = micro(queue[0]!);
        let delta: bigint | null = null;
        for (const last of lastIn) if (last) { const value = micro(last) - top; if (delta === null || value > delta) delta = value; }
        if (delta !== null && delta > MAX_INTERLEAVE_DELTA) force = true;
      }
      if (!present.size || !force) return;
      const ref = queue.shift()!;
      if (lastIn[ref.stream] === ref) lastIn[ref.stream] = null;
      output.push(ref);
    }
  };
  for (const ref of demuxOrder) {
    const last = lastIn[ref.stream];
    let index = last ? queue.indexOf(last) + 1 : 0;
    if (index < queue.length) {
      if (before(queue[queue.length - 1]!, ref)) { while (index < queue.length && !before(queue[index]!, ref)) index++; }
      else index = queue.length;
    }
    queue.splice(index, 0, ref);
    lastIn[ref.stream] = ref;
    drain(false);
  }
  drain(true);
  return output;
}

export async function executeDashCopy(command: ParsedCommand, context: BackendContext, profile: ExpressionNumericProfile = 'darwin-arm64'): Promise<readonly string[]> {
  const preflight = preflightDashCopy(command, context, profile), {input, maxIndexBytes, maxSamples} = preflight, signal = context.signal;
  const maxPacketBytes = context.budget.maxBufferBytes, maxMetadataBytes = maxIndexBytes, maxFrameBytes = Math.floor(context.budget.maxResidentBytes / 2);
  const handle = await context.filesystem.openRead(input.url);
  const source = await openMp4Input(handle, {maxReadBytes: maxPacketBytes, maxMoovBytes: maxIndexBytes, maxIndexBytes, maxPacketBytes, maxSamples, maxTracks: 64, maxBoxes: Math.max(64, maxSamples * 8), maxDepth: 32, signal});
  let selected: Mp4TrackInfo[];
  try { selected = selectMp4Tracks(source.info.tracks, preflight.maps, maxSamples, preflight.video, preflight.audio); } catch (error) {
    if (error instanceof ExecutionError && error.message === 'MP4 map matches no streams') throw new ExecutionError('invalid-arguments', 'Stream map matches no streams.', {exitCode: 234});
    throw error;
  }
  if (!selected.length) throw new ExecutionError('invalid-arguments', 'Output file does not contain any stream', {exitCode: 234});
  if (selected.length > 64) throw new ExecutionError('resource-budget', 'DASH output stream budget exceeded');
  const selectedInfo = selected.map((track, index) => ({...track, index}));
  for (const track of selectedInfo) {
    let codec: string | null = null;
    for (const option of preflight.codecs) if (matchesMp4Track(track, option.name, selectedInfo)) codec = option.value;
    if (codec !== 'copy') unsupported('DASH encoding is not implemented; selected streams require -c copy');
    if (track.type === 'subtitle') unsupported('DASH output of subtitle streams is not implemented');
    if (track.type === 'audio' && (track.sampleRate === undefined || track.sampleRate <= 0)) throw new ExecutionError('invalid-arguments', 'sample rate not set', {exitCode: 234});
  }
  const clockSource = await prepareMp4CopyClock(source, {selectedTracks: selected.map(track => track.index), maxSamples, maxIndexBytes, maxPacketBytes, maxFrameBytes: Math.floor(context.budget.maxResidentBytes / 2), signal});
  const view = mapped(clockSource, selected, maxSamples);
  let plan: readonly Mp4MuxTrack[];
  // Each representation's movenc.c picks its own track clock: mov_init doubles a video time base below 10000 (the stream
  // copy then rescales every timestamp into it), and audio uses the sample rate.
  try {
    plan = selected.map(track => {
      let timeBase: {num: bigint; den: bigint} | undefined;
      if (track.type === 'video' && track.timeBase.num === 1n && track.timeBase.den < 10000n && track.timeBase.den > 0n) { let den = track.timeBase.den; while (den < 10000n) den *= 2n; timeBase = {num: 1n, den}; }
      return planMp4Copy(mapped(clockSource, [track], maxSamples), {maxIndexBytes, maxSamples, signal, ...(timeBase ? {timeBase} : {})})[0]!;
    });
  } catch (error) { if (error instanceof Mp4Error && error.code === 'unsupported') unsupported(error.message); throw error; }
  let described: readonly MovVariantStream[], facts: Awaited<ReturnType<typeof inspectMovVariantSource>>;
  try {
    checkMovVariantCodecs(view.info.tracks, 'mp4');
    facts = await inspectMovVariantSource(handle, {maxReadBytes: maxPacketBytes, maxMoovBytes: maxMetadataBytes, maxBoxes: Math.max(64, Math.floor(maxMetadataBytes / 8)), signal});
    described = await describeMovVariantStreams(view.info.tracks, selected.map(track => track.id), facts, 'mp4', async index => { for await (const packet of view.packets(index, 0n, 1n)) return packet.data; return undefined; });
  } catch (error) {
    if (error instanceof MovVariantRefusal) throw new ExecutionError('invalid-arguments', error.message, {exitCode: error.exitCode});
    if (error instanceof Mp4Error && error.code === 'unsupported') unsupported(error.message);
    throw error;
  }
  // The outer AVStream fields the manifest prints, and the inner movenc.c stream (codec parameters only: no metadata).
  const streams: DashStream[] = described.map((stream, index) => {
    const info = selected[index]!, track = plan[index]!, video = info.type === 'video';
    let avgFrameRate = {num: 0, den: 0}, fieldOrderUnknown = false;
    const sar = stream.sampleAspectRatio ?? {num: 0, den: 1};
    if (video) {
      const trackFacts = facts.tracks.find(entry => entry.id === info.id)!;
      if (trackFacts.sttsDuration > 0n && trackFacts.sttsSamples > 0n) { const rate = reduceBoundedRational(BigInt(trackFacts.mediaTimescale) * trackFacts.sttsSamples, trackFacts.sttsDuration); avgFrameRate = {num: Number(rate.num), den: Number(rate.den)}; }
      else unsupported('DASH copy of a video track without stts frame-rate totals is not implemented');
      if (stream.codec === 'h264') {
        if (stream.fieldOrder === undefined && !h264Progressive(stream, maxFrameBytes)) unsupported('DASH copy of H.264 that may be field coded (frame_mbs_only_flag 0) is not implemented');
        if (!stream.sampleAspectRatio) {
          // The probing decoder's sample aspect ratio from the SPS VUI becomes the stream's.
          const data = stream.extradata, size = (data[6]! << 8) | data[7]!, sps = inspectH264Sps(data.subarray(8, 8 + size), maxFrameBytes);
          if (sps.sarNum > 0 && sps.sarDen > 0) { const reduced = reduceBoundedRational(BigInt(sps.sarNum), BigInt(sps.sarDen)); if (reduced.num !== 1n || reduced.den !== 1n) unsupported('DASH copy of H.264 with a VUI sample aspect ratio other than 1:1 is not implemented'); }
        }
      } else if (stream.codec === 'mpeg4') fieldOrderUnknown = stream.fieldOrder === undefined;
    }
    return {type: video ? 'video' : 'audio', den: track.info.timeBase.den, bitRate: stream.bitRate, codecs: codecString(stream), width: stream.width, height: stream.height, sampleAspectRatio: sar, avgFrameRate, fieldOrderUnknown, sampleRate: stream.sampleRate ?? 0, channels: stream.channels ?? 0, ...(info.language === undefined ? {} : {language: info.language})};
  });
  const inner = described.map(stream => {
    const {language: _language, handlerName: _handler, ...rest} = stream;
    void _language; void _handler;
    return Object.freeze({...rest, compressorName: new Uint8Array(0)});
  });
  // mov_find_next_sample order of the selected tracks, then the dash context's interleaver.
  // A source track mapped more than once feeds every output stream that uses it (the scheduler sends each demuxed
  // packet to its destinations in output stream order).
  const outputsOf = new Map<number, number[]>();
  for (const [index, track] of selected.entries()) { const list = outputsOf.get(track.index); if (list) list.push(index); else outputsOf.set(track.index, [index]); }
  const demuxOrder: MovFragmentPacketRef[] = [];
  for (const header of clockSource.interleavedPacketHeaders()) for (const stream of outputsOf.get(header.streamIndex) ?? []) demuxOrder.push({stream, sample: Number(header.sampleIndex)});
  const order = interleaveDashPackets(plan, demuxOrder);
  let muxer: DashMuxer, manifest: string;
  try {
    const writers = plan.map((track, index) => new DashMovWriter(track, inner[index]!, {bitexact: preflight.bitexact, maxMetadataBytes}));
    muxer = new DashMuxer(preflight.manifest, preflight.options, streams, writers, (stream, sample) => plan[stream]!.samples[sample]!.size);
    for (const ref of order) {
      signal.throwIfAborted();
      const sample = plan[ref.stream]!.samples[ref.sample]!;
      if (!sample.duration) unsupported('DASH stream copy of zero-duration packets is not implemented');
      if (sample.size > maxPacketBytes) throw new ExecutionError('resource-budget', 'DASH packet exceeds the buffer budget');
      const skip = sample.sourceSkipSamples;
      muxer.packet({stream: ref.stream, ref, dts: sample.dts, pts: sample.pts, duration: BigInt(sample.duration), size: sample.size, key: (sample.flags & 1) !== 0, discard: (sample.flags & 4) !== 0, discardPadding: skip ? skip.discardPadding : null});
    }
    manifest = muxer.finish();
  } catch (error) {
    if (error instanceof DashMuxError) throw new ExecutionError(error.exitCode === 234 ? 'invalid-arguments' : 'unsupported-command', error.message, {exitCode: error.exitCode});
    if (error instanceof Mp4Error && error.code === 'unsupported') unsupported(error.message);
    throw error;
  }
  const files = muxer.files, paths = [...files.map(file => file.path), preflight.manifest];
  if (new Set(paths).size !== paths.length) unsupported('DASH segment, init and manifest paths must be distinct (name templates need $RepresentationID$ and $Number$ or $Time$)');
  if (paths.some(path => path.replace(/\/{2,}/g, '/') === input.url.replace(/\/{2,}/g, '/'))) unsupported('DASH outputs must differ from the input');
  // The dash muxer is AVFMT_NOFILE: fftools never runs assert_file_overwrite, so existing files are replaced.
  const group = await openOutputGroup(context.filesystem, paths, true, signal);
  try {
    for (const [index, file] of files.entries()) {
      const writer = group.writers[index]!;
      let pending: Uint8Array[] = [], pendingBytes = 0;
      const drain = async (all: boolean) => {
        if (!pendingBytes || (!all && pendingBytes < maxPacketBytes)) return;
        const block = new Uint8Array(pendingBytes);
        let at = 0;
        for (const part of pending) { block.set(part, at); at += part.length; }
        pending = []; pendingBytes = 0;
        for (let offset = 0; offset < block.length; offset += maxPacketBytes) await writer.write(block.subarray(offset, offset + maxPacketBytes));
      };
      for (const piece of file.pieces) {
        signal.throwIfAborted();
        let data: Uint8Array;
        if (piece instanceof Uint8Array) data = piece;
        else {
          let read: Uint8Array | undefined;
          for await (const packet of view.packets(piece.stream, BigInt(piece.sample), 1n)) read = packet.data;
          if (!read || read.length !== plan[piece.stream]!.samples[piece.sample]!.size) throw new ExecutionError('invalid-data', 'DASH input packet changed while muxing');
          data = read;
        }
        pending.push(data); pendingBytes += data.length;
        await drain(false);
      }
      await drain(true);
      await writer.commit();
    }
    const text = new TextEncoder().encode(manifest), writer = group.writers[files.length]!;
    for (let offset = 0; offset < text.length; offset += maxPacketBytes) await writer.write(text.subarray(offset, offset + maxPacketBytes));
    await writer.commit();
    await group.commit();
    return paths;
  } catch (error) {
    if (error instanceof OutputGroupError) throw error;
    try { await group.abort(error); } catch (cleanup) { throw new OutputGroupError('DASH output cleanup failed', group.effects(), error, [cleanup]); }
    throw error;
  }
}
