// SPDX-License-Identifier: LGPL-2.1-or-later
// The text subtitle pipeline of the pinned FFmpeg 9.0.2 CLI (946fcce07b6dcd0331c8cc609192aeff5e1924f8) for one SRT,
// ASS or WebVTT input and one srt/ass/webvtt/framecrc/framemd5 output: option handling of fftools/ffmpeg_opt.c and ffmpeg_mux_init.c
// (map_auto_subtitle, map_manual, choose_encoder, -t/-to/-ss resolution, -bitexact), fftools/ffmpeg_demux.c (ifile_open's
// seek and ts_offset, ts_fixup, ist_dts_update, the streamcopy EOF of input -t), fftools/ffmpeg_dec.c
// (transcode_subtitles with libavcodec/decode.c avcodec_decode_subtitle2: pts/end_display_time, utf8_check and the
// iconv-less -sub_charenc failure), fftools/ffmpeg_enc.c (do_subtitle_out: the output -ss drop, check_recording_time,
// the unshifted packet pts), fftools/ffmpeg_mux.c (of_streamcopy, mux_fixup_ts) and libavformat/mux.c
// (prepare_input_packet's intra-only key flag, handle_avoid_negative_ts), with libavformat/framecrcenc.c,
// libavformat/hashenc.c (framemd5) and libavformat/framehash.c for the checksum listings, and the webm muxer
// (libavformat/matroskaenc.c: D_WEBVTT tracks with webm_reformat_vtt blocks). See ../NOTICE-SUBTITLES, ../NOTICE-WEBVTT and
// ../NOTICE-WEBM.
import {ExecutionError, InputNotFoundError} from '@edge-ffmpeg/core';
import type {BackendContext, ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseTimeDuration, rescaleQRounding, AV_ROUND_NEAR_INF, AV_ROUND_UP} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {AssDecoder, AssEncoder, SrtEncoder, SubripDecoder, SubtitleCodecError, SubtitleConversionRefusal, WebvttDecoder, WebvttEncoder, utf8Check} from '@edge-ffmpeg/avcodec';
import {AssMuxer, SrtMuxer, SubtitleDemuxError, WebvttMuxer, assProbeScore, createDigest, digestHex, frameCrcChecksum, muxMatroska, openAss, openSrt, openWebvtt, srtProbeScore, stringBytes, webvttProbeScore} from '@edge-ffmpeg/containers';
import type {MatroskaPacket, SubtitleInput, SubtitlePosition} from '@edge-ffmpeg/containers';
import {MATROSKA_MUXER_OPTIONS, failWebmCodecs, parseWebmMuxerOptions} from './webm-output.js';
import {matroskaOutputBytes, requireMatroskaBitexact} from './matroska-output.js';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup, OutputGroupError} from './output-group.js';

const unsupported = (message: string): never => { throw new ExecutionError('unsupported-command', message); };
const EINVAL = 234, ENOSYS = 178, ENCODER_NOT_FOUND = 8;
const INT64_MAX = (1n << 63n) - 1n, NOPTS = -(1n << 63n);
const US: Rational = Object.freeze({num: 1n, den: 1000000n}), MS: Rational = Object.freeze({num: 1n, den: 1000n});
const rescale = (value: bigint, from: Rational, to: Rational) => rescaleQRounding(value, from, to, AV_ROUND_NEAR_INF);

type Muxer = 'srt' | 'ass' | 'webvtt' | 'framecrc' | 'framemd5' | 'webm';
type Demuxer = 'srt' | 'ass' | 'webvtt';
const DEMUXERS: readonly string[] = ['srt', 'ass', 'webvtt'];
type File = ParsedCommand['outputs'][number];
const formatOf = (file: File) => file.options.filter(option => option.name === '-f').at(-1)?.value ?? null;
/** av_guess_format for the output: -f, else the srt, ass/ssa, vtt and webm extensions (av_match_ext is case-insensitive). */
function outputMuxer(file: File): Muxer | 'other' | null {
  const format = formatOf(file);
  if (format !== null) return format === 'srt' || format === 'ass' || format === 'webvtt' || format === 'framecrc' || format === 'framemd5' || format === 'webm' ? format : 'other';
  if (/\.srt$/i.test(file.url)) return 'srt';
  if (/\.(ass|ssa)$/i.test(file.url)) return 'ass';
  if (/\.vtt$/i.test(file.url)) return 'webvtt';
  if (/\.webm$/i.test(file.url)) return 'webm';
  return null;
}
/** The demuxer extensions (srt; ass, ssa; vtt, webvtt) and the muxer ones (srt; ass, ssa; vtt). */
const subtitleInputName = (url: string) => /\.(srt|ass|ssa|vtt|webvtt)$/i.test(url);
const subtitleOutputName = (url: string) => /\.(srt|ass|ssa|vtt)$/i.test(url);
const isTextMuxer = (kind: Muxer | 'other' | null): kind is 'srt' | 'ass' | 'webvtt' => kind === 'srt' || kind === 'ass' || kind === 'webvtt';

/**
 * The request names a text subtitle file or format somewhere: a declared -f srt/ass input or output, or a .srt/.ass/.ssa
 * input or output name. The route then decides by probing whether it owns the request.
 */
export function subtitleRouteCandidate(command: ParsedCommand): boolean {
  if (command.inputs.some(file => DEMUXERS.includes(formatOf(file) ?? '') || subtitleInputName(file.url))) return true;
  return command.outputs.some(file => DEMUXERS.includes(formatOf(file) ?? '') || (formatOf(file) === null && subtitleOutputName(file.url)));
}

interface Times { start: bigint | null; recording: bigint | null; stop: bigint | null }
interface Plan {
  readonly input: ParsedCommand['inputs'][number]; readonly output: File; readonly muxer: Muxer;
  readonly declared: Demuxer | null;
  readonly overwrite: boolean; readonly noOverwrite: boolean;
  readonly inputTimes: Times; readonly itsoffset: bigint;
  /** Output -ss/-t/-to values, parsed with the output options after the input is opened (open_files order). */
  readonly outputTimeOptions: readonly {readonly name: string; readonly value: string | null}[];
  readonly subCharenc: boolean; readonly decoderBitexact: boolean; readonly muxerBitexact: boolean;
  readonly maps: readonly string[]; readonly codecs: readonly {readonly spec: string; readonly value: string}[]; readonly subtitleDisabled: boolean;
  /** The webm muxer's private options (webm output only). */
  readonly muxerOptions: readonly {readonly name: string; readonly value: string | null}[];
}

/** av_parse_time for -ss/-t/-to/-itsoffset; a syntax error is Native's "Invalid duration for option" (EINVAL). */
function parseTime(name: string, value: string | null, isInput: boolean, report: (message: string) => void): bigint {
  try { return parseTimeDuration(value ?? ''); }
  catch {
    report(`Invalid duration for option ${name}: ${value ?? ''}`);
    throw new ExecutionError('invalid-arguments', `Error opening ${isInput ? 'input' : 'output'} files: Invalid argument`, {exitCode: EINVAL});
  }
}
/** The -t/-to resolution of ifile_open and of_open. */
function resolveTimes(times: Times, isInput: boolean, report: (message: string) => void): bigint | null {
  let recording = times.recording, stop = times.stop;
  if (stop !== null && recording !== null) { stop = null; report('-t and -to cannot be used together; using -t.'); }
  if (stop !== null && recording === null) {
    const start = times.start ?? 0n;
    if (stop <= start) { report('-to value smaller than -ss; aborting.'); throw new ExecutionError('invalid-arguments', `Error opening ${isInput ? 'input' : 'output'} files: Invalid argument`, {exitCode: EINVAL}); }
    recording = stop - start;
  }
  if (recording !== null && recording < 0n) { report('-t value must be non-negative; aborting.'); throw new ExecutionError('invalid-arguments', `Error opening ${isInput ? 'input' : 'output'} files: Invalid argument`, {exitCode: EINVAL}); }
  return recording;
}
/** The AVOption "flags" value restricted to the bitexact token ("bitexact", "+bitexact", "-bitexact" chains). */
function bitexactFlag(value: string | null, current: boolean, what: string): boolean {
  const text = value ?? '';
  if (!/^([+-]?bitexact)+$/.test(text)) unsupported(`Unsupported ${what} value ${JSON.stringify(text)} for text subtitles: only bitexact is implemented`);
  let result = current;
  // A signless token replaces the value (only bitexact left), '+' sets and '-' clears it.
  for (const token of text.match(/[+-]?bitexact/g)!) result = !token.startsWith('-');
  return result;
}

/** Every refusal and Native option error that needs no I/O. */
function preflight(command: ParsedCommand, report: (message: string) => void): Plan {
  if (command.inputs.length !== 1 || command.outputs.length !== 1) unsupported('Text subtitle (SRT/ASS/WebVTT) processing is implemented for one input and one output only; mixing subtitle streams with audio/video files is not scheduled');
  const input = command.inputs[0]!, output = command.outputs[0]!;
  const kind = outputMuxer(output);
  if (kind === null || kind === 'other') {
    const name = formatOf(output);
    if (name !== null && ['mp4', 'mov', 'matroska', 'webm', 'mpegts', 'avi'].includes(name) || /\.(mp4|m4v|mov|mkv|mka|webm|ts|m2ts|avi)$/i.test(output.url))
      unsupported('Muxing text subtitles into MP4/MOV, Matroska, MPEG-TS or AVI is not implemented (only .srt, .ass/.ssa, .vtt, framecrc and framemd5 outputs)');
    if (name === 'framehash') unsupported('framehash output of subtitle streams is not implemented (framecrc and framemd5 are)');
    unsupported('Text subtitle input is implemented for .srt, .ass/.ssa, .vtt (or -f srt/ass/webvtt), framecrc and framemd5 outputs only; subtitle burn-in (subtitles/ass filters) needs libass, which the reference build lacks');
  }
  for (const file of [input, output]) if (!file.url.startsWith('/') || file.url === '/') unsupported('Text subtitle processing requires absolute virtual paths (pipes are not virtual files)');
  if (input.url.replace(/\/{2,}/g, '/') === output.url.replace(/\/{2,}/g, '/')) unsupported('Subtitle input and output paths must differ');
  let overwrite = false, noOverwrite = false;
  for (const option of command.global) {
    if (option.name === '-y') overwrite = true;
    else if (option.name === '-n') noOverwrite = true;
    else if (['-hide_banner', '-loglevel', '-v'].includes(option.name)) continue;
    else if (['-copyts', '-nocopyts', '-start_at_zero', '-nostart_at_zero'].includes(option.name.split(':')[0]!)) unsupported(`${option.name} is not implemented for text subtitles`);
    else if (['-filter_complex', '-lavfi'].includes(option.name)) unsupported('Filter graphs on subtitle streams (burn-in) need libass, which the reference build lacks');
    else unsupported('Unsupported global option for text subtitles: ' + option.name);
  }
  let declared: Demuxer | null = null;
  const inputTimes: Times = {start: null, recording: null, stop: null};
  let itsoffset = 0n, subCharenc = false, decoderBitexact = false, muxerBitexact = false;
  for (const option of input.options) {
    const base = option.name.split(':')[0]!;
    if (option.name === '-f') {
      if (!DEMUXERS.includes(option.value ?? '')) unsupported(`Text subtitle output is implemented for srt, ass and webvtt inputs only, not -f ${option.value ?? ''}`);
      declared = option.value as Demuxer;
    } else if (option.name === '-ss') inputTimes.start = parseTime('ss', option.value, true, report);
    else if (option.name === '-t') inputTimes.recording = parseTime('t', option.value, true, report);
    else if (option.name === '-to') inputTimes.stop = parseTime('to', option.value, true, report);
    else if (option.name === '-itsoffset') itsoffset = parseTime('itsoffset', option.value, true, report);
    else if (base === '-sub_charenc') subCharenc = true;
    else if (option.name === '-bitexact') decoderBitexact = true;
    else if (option.name === '-flags' || option.name === '-flags:s') decoderBitexact = bitexactFlag(option.value, decoderBitexact, '-flags');
    else if (option.name === '-fflags') bitexactFlag(option.value, false, 'input -fflags');
    else unsupported('Unsupported input option for text subtitles: ' + option.name);
  }
  const maps: string[] = [], codecs: {spec: string; value: string}[] = [], outputTimeOptions: {name: string; value: string | null}[] = [], muxerOptions: {name: string; value: string | null}[] = [];
  let subtitleDisabled = false;
  for (const option of output.options) {
    const codec = /^-(?:c|codec)(?::(.+))?$/.exec(option.name);
    if (codec) {
      if (codec[1] !== undefined && !/^(\d+|[vasdt](?::\d+)?)$/.test(codec[1])) unsupported(`Unsupported codec stream specifier for text subtitles: ${codec[1]}`);
      codecs.push({spec: codec[1] ?? '', value: option.value ?? ''});
    } else if (option.name === '-scodec') codecs.push({spec: 's', value: option.value ?? ''});
    else if (option.name === '-vcodec') codecs.push({spec: 'v', value: option.value ?? ''});
    else if (option.name === '-acodec') codecs.push({spec: 'a', value: option.value ?? ''});
    else if (option.name === '-map') maps.push(option.value ?? '');
    else if (option.name === '-sn') subtitleDisabled = true;
    else if (['-vn', '-an', '-dn'].includes(option.name)) continue;
    else if (option.name === '-f') continue;
    else if (['-ss', '-t', '-to'].includes(option.name)) outputTimeOptions.push({name: option.name, value: option.value});
    else if (option.name === '-bitexact') muxerBitexact = true;
    else if (option.name === '-fflags') muxerBitexact = bitexactFlag(option.value, muxerBitexact, 'output -fflags');
    else if (option.name === '-flags' || option.name === '-flags:s') bitexactFlag(option.value, false, '-flags');
    else if (kind === 'webm' && MATROSKA_MUXER_OPTIONS.includes(option.name)) muxerOptions.push({name: option.name, value: option.value});
    else unsupported('Unsupported output option for text subtitles: ' + option.name);
  }
  // ifile_open's -t/-to checks run before the input is opened; the output options are parsed afterwards.
  inputTimes.recording = resolveTimes(inputTimes, true, report);
  if (maps.length > 1) unsupported('Several -map options on one text subtitle output are not implemented (the srt/ass/webvtt muxers take one subtitle stream)');
  return {input, output, muxer: kind as Muxer, declared, overwrite, noOverwrite, inputTimes, outputTimeOptions, itsoffset, subCharenc, decoderBitexact, muxerBitexact, maps, codecs, subtitleDisabled, muxerOptions};
}

/** Opens the input (Native's avio_open happens before probing). */
async function openInput(context: BackendContext, url: string): Promise<ReadHandle> {
  context.signal.throwIfAborted();
  const handle = await context.filesystem.openRead(url);
  await handle.probeRead?.(context.signal);
  return handle;
}
/** The first `count` bytes through the VFS in bounded chunks. */
async function readPrefix(context: BackendContext, handle: ReadHandle, count: number): Promise<Uint8Array> {
  const out = new Uint8Array(count), step = Math.max(1, Math.min(65536, context.budget.maxBufferBytes));
  for (let offset = 0; offset < count;) {
    const chunk = await handle.readAt(BigInt(offset), Math.min(step, count - offset), context.signal);
    if (!chunk.length) throw new ExecutionError('invalid-data', 'Text subtitle input ended early');
    out.set(chunk.subarray(0, count - offset), offset);
    offset += chunk.length;
  }
  return out;
}
/** The probe window: at most 1 MiB (av_probe_input_buffer2's PROBE_BUF_MAX). */
const readHead = (context: BackendContext, handle: ReadHandle) => readPrefix(context, handle, Number(handle.size < 1048576n ? handle.size : 1048576n));
/** The whole (small) text file, bounded by the resident budget. */
async function readWhole(context: BackendContext, handle: ReadHandle): Promise<Uint8Array> {
  const limit = BigInt(Math.max(1, context.budget.maxResidentBytes));
  if (handle.size > limit / 4n) throw new ExecutionError('resource-budget', 'Text subtitle input exceeds the resident budget');
  return readPrefix(context, handle, Number(handle.size));
}

/**
 * av_probe_input_buffer2 restricted to the srt, ass and webvtt probes (AVPROBE_SCORE_MAX or 0, and their signatures
 * exclude each other): the 2048-byte window doubling.
 */
function probeSubtitle(data: Uint8Array): Demuxer | null {
  for (let size = 2048; ; size *= 2) {
    const window = data.subarray(0, Math.min(size, data.length));
    if (assProbeScore(window) === 100) return 'ass';
    if (srtProbeScore(window) === 100) return 'srt';
    if (webvttProbeScore(window) === 100) return 'webvtt';
    if (size >= data.length || size >= 1 << 20) return null;
  }
}

/** The output stream selection: null when no stream is created. */
/** opt_map while the output options are parsed: maps that match nothing fail with EINVAL. */
function checkMaps(plan: Plan, report: (message: string) => void): void {
  for (const map of plan.maps) {
    if (map.endsWith('?')) unsupported('Optional (?) stream maps are not implemented for text subtitles');
    if (map.startsWith('-')) { report("Stream map '' matches no streams."); report("To ignore this, add a trailing '?' to the map."); throw new ExecutionError('invalid-arguments', "Stream map '' matches no streams.", {exitCode: EINVAL}); }
    const parsed = /^(\d+)(?::(.*))?$/.exec(map);
    if (!parsed) unsupported(`Unsupported -map value for text subtitles: ${map}`);
    if (parsed![1] !== '0') { report(`Invalid input file index: ${parsed![1]}.`); throw new ExecutionError('invalid-arguments', 'Error opening output files: Invalid argument', {exitCode: EINVAL}); }
    const spec = parsed![2];
    if (spec !== undefined && !/^(s|0|s:0|[vadt](?::\d+)?|[1-9]\d*|s:[1-9]\d*)$/.test(spec)) unsupported(`Unsupported -map stream specifier for text subtitles: ${spec}`);
    if (spec !== undefined && !['s', '0', 's:0'].includes(spec)) { report("Stream map '' matches no streams."); report("To ignore this, add a trailing '?' to the map."); throw new ExecutionError('invalid-arguments', "Stream map '' matches no streams.", {exitCode: EINVAL}); }
  }
}
/** create_streams: whether the one subtitle stream gets an output stream (-sn also drops mapped subtitle streams). */
function selectStream(plan: Plan): boolean {
  if (plan.subtitleDisabled) return false;
  if (plan.maps.length) return true;
  // map_auto_subtitle: the muxer's default subtitle encoder (webm: webvtt), or a -c:s/-scodec name.
  const named = plan.codecs.some(codec => codec.spec === 's');
  return isTextMuxer(plan.muxer) || plan.muxer === 'webm' || named;
}
/** The codec option that applies to the one subtitle stream (input index 0, subtitle ordinal 0). */
function codecFor(plan: Plan): string | null {
  let codec: string | null = null;
  for (const option of plan.codecs) if (['', 's', 's:0', '0'].includes(option.spec)) codec = option.value;
  return codec;
}

type OutputCodec = 'copy' | 'subrip' | 'text' | 'ass' | 'webvtt';
/** choose_encoder: the named encoder (subrip/srt, text, ass/ssa, webvtt) or the muxer's default. */
function chooseCodec(plan: Plan, report: (message: string) => void): OutputCodec {
  const name = codecFor(plan);
  if (name === null) {
    if (plan.muxer === 'srt') return 'subrip';
    if (plan.muxer === 'ass') return 'ass';
    if (plan.muxer === 'webvtt' || plan.muxer === 'webm') return 'webvtt';
    report(`Automatic encoder selection failed Default encoder for format ${plan.muxer} (codec none) is probably disabled. Please choose an encoder manually.`);
    report('Error selecting an encoder');
    throw new ExecutionError('invalid-arguments', 'Error opening output files: Encoder not found', {exitCode: ENCODER_NOT_FOUND});
  }
  if (name === 'copy') return 'copy';
  if (name === 'subrip' || name === 'srt') return 'subrip';
  if (name === 'text') return 'text';
  if (name === 'ass' || name === 'ssa') return 'ass';
  if (name === 'webvtt') return 'webvtt';
  return unsupported(`Subtitle encoder '${name}' is not implemented for text subtitles (subrip/srt, text, ass/ssa, webvtt and copy are)`);
}

interface OutPacket {
  readonly data: string; pts: bigint; dts: bigint; duration: bigint; readonly position: SubtitlePosition | null;
  /** WebVTT identifier and settings side data (stream copy of webvtt only). */
  readonly identifier?: string | null; readonly settings?: string | null;
}
/** The packet's side data in insertion order: Subtitle Position (srt), or WebVTT ID then WebVTT Settings (webvtt). */
function sideDataOf(pkt: OutPacket): readonly {readonly name: string; readonly bytes: Uint8Array}[] {
  const out: {name: string; bytes: Uint8Array}[] = [];
  if (pkt.position) out.push({name: 'Subtitle Position', bytes: positionBytes(pkt.position)});
  if (pkt.identifier) out.push({name: 'WebVTT ID', bytes: stringBytes(pkt.identifier)});
  if (pkt.settings) out.push({name: 'WebVTT Settings', bytes: stringBytes(pkt.settings)});
  return out;
}

/** C "%<width>" PRId64 / "%d" right alignment. */
const right = (value: bigint | number, width: number) => String(value).padStart(width);
/** The checksum listing muxers (framecrc_write_header/packet, framehash_write_header/packet of framemd5). */
class FrameHashWriter {
  constructor(readonly muxer: 'framecrc' | 'framemd5', readonly bitexact: boolean) {}
  header(timeBase: Rational, codec: string, extradata: string | null): string {
    let out = '';
    const md5 = (text: string) => { const digest = createDigest('md5')!; digest.update(stringBytes(text)); return digestHex(digest); };
    if (this.muxer === 'framecrc') {
      if (extradata !== null) out += `#extradata 0: ${right(extradata.length, 8)}, 0x${frameCrcChecksum(stringBytes(extradata)).toString(16).padStart(8, '0')}\n`;
    } else {
      out += '#format: frame checksums\n#version: 2\n#hash: MD5\n';
      if (extradata !== null) out += `#extradata 0, ${right(extradata.length, 31)}, ${md5(extradata)}\n`;
    }
    if (!this.bitexact) out += '#software: Lavf63.1.102\n';
    out += `#tb 0: ${timeBase.num}/${timeBase.den}\n#media_type 0: subtitle\n#codec_id 0: ${codec}\n`;
    if (this.muxer === 'framemd5') out += '#stream#, dts,        pts, duration,     size, hash\n';
    return out;
  }
  packet(pkt: OutPacket): string {
    const bytes = stringBytes(pkt.data);
    const prefix = `0, ${right(pkt.dts, 10)}, ${right(pkt.pts, 10)}, ${right(pkt.duration, 8)}, ${right(bytes.length, 8)}, `;
    const sides = sideDataOf(pkt);
    if (this.muxer === 'framecrc') {
      let line = prefix + '0x' + frameCrcChecksum(bytes).toString(16).padStart(8, '0');
      if (sides.length) line += `, S=${sides.length}`;
      for (const side of sides) line += `, ${side.name}, ${right(side.bytes.length, 8)}, 0x${frameCrcChecksum(side.bytes).toString(16).padStart(8, '0')}`;
      return line + '\n';
    }
    const digest = createDigest('md5')!;
    digest.update(bytes);
    let line = prefix + digestHex(digest);
    if (sides.length) line += `, S=${sides.length}`;
    for (const side of sides) { const sideDigest = createDigest('md5')!; sideDigest.update(side.bytes); line += `, ${right(side.bytes.length, 8)}, ${digestHex(sideDigest)}`; }
    return line + '\n';
  }
}
/** AV_PKT_DATA_SUBTITLE_POSITION payload: AV_WL32 x1, y1, x2, y2. */
function positionBytes(position: SubtitlePosition): Uint8Array {
  const out = new Uint8Array(16), view = new DataView(out.buffer);
  position.forEach((value, i) => view.setInt32(4 * i, value, true));
  return out;
}

/**
 * Runs the text subtitle route. Returns null (without side effects beyond reading the input) when an undeclared input is
 * not SRT/ASS and no subtitle output was requested, so other routes can take the request.
 */
export async function executeSubtitle(command: ParsedCommand, context: BackendContext): Promise<readonly string[] | null> {
  const diagnostics: string[] = [];
  const report = (message: string) => { diagnostics.push(message); context.reportDiagnostic?.({code: 'subtitle', message}); };
  // An undeclared non-subtitle input with a non-subtitle output is left to the other routes before any refusal.
  const loneInput = command.inputs.length === 1 ? command.inputs[0]! : null;
  const subtitleOutput = command.outputs.some(file => isTextMuxer(outputMuxer(file)));
  if (loneInput && formatOf(loneInput) === null && !subtitleOutput && loneInput.url.startsWith('/') && command.outputs.length === 1) {
    let head: Uint8Array;
    try { head = await readHead(context, await openInput(context, loneInput.url)); } catch (error) { if (error instanceof InputNotFoundError) throw error; return null; }
    if (probeSubtitle(head) === null) return null;
  }
  const plan = preflight(command, report);
  const handle = await openInput(context, plan.input.url);
  let format = plan.declared;
  if (format === null) {
    format = probeSubtitle(await readHead(context, handle));
    if (format === null) unsupported(`Cannot attribute '${plan.input.url}' to the srt, ass or webvtt demuxer; subtitle outputs are implemented for SRT/ASS/WebVTT text inputs only (declare -f srt, -f ass or -f webvtt, or use an audio/video route)`);
  }
  const data = await readWhole(context, handle);
  let input: SubtitleInput;
  try { input = format === 'srt' ? openSrt(data) : format === 'ass' ? openAss(data) : openWebvtt(data); }
  catch (error) { if (error instanceof SubtitleDemuxError) throw new ExecutionError(error.code === 'unsupported' ? 'unsupported-command' : 'invalid-data', error.message); throw error; }
  for (const warning of input.warnings) report(warning);
  // The output group after every input is open: its options are parsed (times, maps), then of_open checks -t/-to and
  // creates the streams and encoders.
  const outputTimes: Times = {start: null, recording: null, stop: null};
  for (const option of plan.outputTimeOptions) {
    const value = parseTime(option.name.slice(1), option.value, false, report);
    if (option.name === '-ss') outputTimes.start = value; else if (option.name === '-t') outputTimes.recording = value; else outputTimes.stop = value;
  }
  checkMaps(plan, report);
  outputTimes.recording = resolveTimes(outputTimes, false, report);

  const selected = selectStream(plan);
  if (!selected) throw new ExecutionError('invalid-arguments', 'Output file does not contain any stream', {exitCode: EINVAL});
  const codec = chooseCodec(plan, report);
  const copy = codec === 'copy';
  if (!copy && plan.subCharenc) {
    report('Character encoding subtitles conversion needs a libavcodec built with iconv support for this codec');
    report('Error while opening decoder: Function not implemented');
    report('Error binding an input stream');
    throw new ExecutionError('unsupported-command', 'Error opening output files: Function not implemented', {exitCode: ENOSYS});
  }
  const decoder = copy ? null : input.format === 'srt' ? new SubripDecoder(plan.decoderBitexact) : input.format === 'webvtt' ? new WebvttDecoder(plan.decoderBitexact) : new AssDecoder(input.extradata ?? '');
  const encoder = copy ? null : codec === 'ass' ? new AssEncoder(decoder!.subtitleHeader) : codec === 'webvtt' ? new WebvttEncoder(decoder!.subtitleHeader) : new SrtEncoder(codec === 'text' ? 'text' : 'subrip', decoder!.subtitleHeader);
  const streamCodec = copy ? input.codec : codec;
  const extradata = copy ? input.extradata : encoder instanceof AssEncoder ? encoder.extradata : null;
  // avformat_write_header: the srt/ass/webvtt muxers refuse other codecs (FF_OFMT_FLAG_ONLY_DEFAULT_CODECS for ass and webvtt).
  let webmSettings: {readonly clusterSizeLimit: number; readonly clusterTimeLimit: bigint} | null = null;
  const headerError = plan.muxer === 'srt' ? SrtMuxer.checkCodec(streamCodec) : plan.muxer === 'ass' ? AssMuxer.checkCodec(streamCodec) : plan.muxer === 'webvtt' ? WebvttMuxer.checkCodec(streamCodec) : null;
  await assertOutputPolicy(context, plan.output.url, plan.overwrite, plan.noOverwrite);
  if (plan.muxer === 'webm') {
    // init_muxer applies the muxer options, then mkv_write_track checks the codec; the random UIDs need bitexact.
    const settings = parseWebmMuxerOptions(plan.muxerOptions, context);
    if (streamCodec !== 'webvtt') failWebmCodecs(context);
    requireMatroskaBitexact(plan.muxerBitexact, true);
    webmSettings = settings;
  }
  if (headerError !== null) {
    report(headerError);
    throw new ExecutionError('invalid-arguments', 'Could not write header (incorrect codec parameters ?): Invalid argument', {exitCode: EINVAL});
  }
  // The output stream time base after the muxer's init: srt and webvtt 1/1000, ass 1/100; framecrc/framemd5 keep the input
  // time base for stream copy and the encoder's AV_TIME_BASE_Q otherwise.
  const outTb: Rational = plan.muxer === 'srt' || plan.muxer === 'webvtt' ? MS : plan.muxer === 'ass' ? Object.freeze({num: 1n, den: 100n}) : copy ? input.timeBase : US;
  // Neither srt nor webvtt sets AVFMT_TS_NEGATIVE, so avoid_negative_ts auto shifts their first dts to zero.
  const avoidNegative = plan.muxer === 'srt' || plan.muxer === 'webvtt';
  const noTimestamps = plan.muxer === 'ass';

  // ifile_open: seek, then ts_offset = itsoffset - timestamp (ic->start_time is unset for these demuxers).
  const timestamp = plan.inputTimes.start ?? 0n;
  if (plan.inputTimes.start !== null && !input.seek(timestamp)) report(`could not seek to position ${(Number(timestamp) / 1e6).toFixed(3)}`);
  const tsOffset = plan.itsoffset - timestamp;
  const inTb = input.timeBase;
  const offsetTb = rescale(tsOffset, US, inTb);
  const outStart = outputTimes.start, outRecording = outputTimes.recording, inRecording = plan.inputTimes.recording;

  const packets: OutPacket[] = [];
  let started = false, sawFirst = false;
  let dsDts = 0n;
  for (const source of input.packets()) {
    context.signal.throwIfAborted();
    // ts_fixup: ts_offset in the stream time base (no wrap correction with 64 pts bits, ts_scale 1).
    const pts = source.pts === NOPTS ? NOPTS : source.pts + offsetTb;
    const dts = pts;
    // ist_dts_update for a subtitle stream: dts_est is the packet dts in AV_TIME_BASE.
    if (!sawFirst) { dsDts = pts !== NOPTS ? rescale(pts, inTb, US) : 0n; sawFirst = true; }
    if (dts !== NOPTS) dsDts = rescale(dts, inTb, US);
    if (copy) {
      // input -t: DEMUX_SEND_STREAMCOPY_EOF ends the stream copy.
      if (inRecording !== null && dsDts >= inRecording) break;
      const start = outStart ?? 0n;
      if (outRecording !== null && dsDts >= outRecording + start) break;
      if (!started && outStart !== null && dsDts < outStart) continue;
      const shift = rescale(start, US, inTb);
      packets.push({data: source.data, pts: pts === NOPTS ? NOPTS : pts - shift, dts: dts - shift, duration: source.duration, position: source.position, identifier: source.identifier ?? null, settings: source.settings ?? null});
      started = true;
      continue;
    }
    // avcodec_decode_subtitle2.
    let rect: string | null;
    try {
      if (decoder instanceof SubripDecoder) rect = decoder.decode(source.data, source.position);
      else if (decoder instanceof WebvttDecoder) {
        // webvtt_decode_frame: the cue span in milliseconds through pkt_timebase (the stream time base), 0/0 without a pts.
        const startMs = pts !== NOPTS ? rescale(pts, inTb, MS) : 0n;
        rect = decoder.decode(source.data, startMs, pts !== NOPTS ? startMs + rescale(source.duration, inTb, MS) : 0n);
      } else rect = decoder!.decode(source.data);
    }
    catch (error) { if (error instanceof SubtitleConversionRefusal) unsupported(error.message); throw error; }
    if (rect === null) continue;
    const subPts = pts !== NOPTS ? rescale(pts, inTb, US) : NOPTS;
    const endDisplay = source.duration !== 0n ? BigInt.asUintN(32, rescale(source.duration, inTb, MS)) : 0n;
    if (!utf8Check(rect)) {
      report('Invalid UTF-8 in decoded subtitles text; maybe missing -sub_charenc option');
      report('Error decoding subtitles: Invalid data found when processing input');
      continue;
    }
    // do_subtitle_out.
    if (subPts === NOPTS) { report('Subtitle packets must have a pts'); continue; }
    if (outStart !== null && subPts < outStart) continue;
    const shifted = subPts - (outStart ?? 0n);
    if (outRecording !== null && shifted >= outRecording) break;
    let payload: string;
    try { payload = encoder!.encode([rect]); }
    // A failing avcodec_encode_subtitle (an event beyond the 1 MiB subtitle_out_max_size buffer) ends Native with
    // "Subtitle encoding failed"; its exit path is not reproduced, so the request is refused before any output.
    catch (error) { if (error instanceof SubtitleCodecError) unsupported(`Subtitle encoding failed (${error.message}): events beyond the 1 MiB encoder buffer are not implemented`); throw error; }
    packets.push({data: payload, pts: subPts, dts: subPts, duration: endDisplay * 1000n, position: null});
  }

  // mux_fixup_ts, then mux.c's avoid_negative_ts for srt, and the muxer.
  const packetTb = copy ? inTb : US;
  if (webmSettings) return writeWebm(plan, context, packets, packetTb, webmSettings, copy, report);
  let lastMuxDts = NOPTS, avoidKnown = false, muxOffset = 0n;
  const srt = new SrtMuxer(), ass = new AssMuxer(), vtt = new WebvttMuxer(), hash = plan.muxer === 'framecrc' || plan.muxer === 'framemd5' ? new FrameHashWriter(plan.muxer, plan.muxerBitexact) : null;
  let text = plan.muxer === 'ass' ? ass.header(extradata) : hash ? hash.header(outTb, streamCodec, extradata) : plan.muxer === 'webvtt' ? vtt.header() : srt.header();
  for (const pkt of packets) {
    let pts = pkt.pts === NOPTS ? NOPTS : rescale(pkt.pts, packetTb, outTb);
    let dts = pkt.dts === NOPTS ? NOPTS : rescale(pkt.dts, packetTb, outTb);
    const duration = pkt.duration > 0n ? rescale(pkt.duration, packetTb, outTb) : pkt.duration;
    if (!noTimestamps) {
      if (dts !== NOPTS && pts !== NOPTS && dts > pts) {
        report(`Invalid DTS: ${dts} PTS: ${pts}, replacing by guess`);
        const last = lastMuxDts + 1n, min = [pts, dts, last].reduce((a, b) => (a < b ? a : b)), max = [pts, dts, last].reduce((a, b) => (a > b ? a : b));
        pts = dts = pts + dts + last - min - max;
      }
      if (dts !== NOPTS && lastMuxDts !== NOPTS && dts < lastMuxDts) {
        // AVFMT_TS_NONSTRICT muxers: max is the previous dts.
        report(`Non-monotonic DTS; previous: ${lastMuxDts}, current: ${dts}; changing to ${lastMuxDts}. This may result in incorrect timestamps in the output file.`);
        if (pts >= dts) pts = pts > lastMuxDts ? pts : lastMuxDts;
        dts = lastMuxDts;
      }
    }
    lastMuxDts = dts;
    if (avoidNegative) {
      if (!avoidKnown && dts !== NOPTS) {
        if (dts < 0n) muxOffset = rescaleQRounding(-dts, outTb, outTb, AV_ROUND_UP);
        avoidKnown = true;
      }
      if (dts !== NOPTS) dts += muxOffset;
      if (pts !== NOPTS) pts += muxOffset;
    }
    const out: OutPacket = {data: pkt.data, pts, dts, duration, position: pkt.position, identifier: pkt.identifier ?? null, settings: pkt.settings ?? null};
    if (hash) text += hash.packet(out);
    else if (plan.muxer === 'ass') text += ass.packet(out);
    else if (plan.muxer === 'webvtt') text += vtt.packet(out);
    else text += srt.packet(out);
  }
  text += plan.muxer === 'ass' ? ass.trailer() : '';
  for (const warning of [...srt.warnings, ...ass.warnings]) report(warning);
  if (encoder instanceof SrtEncoder || encoder instanceof WebvttEncoder) for (const error of encoder.errors) report(error);

  const bytes = stringBytes(text);
  if (INT64_MAX < BigInt(bytes.length)) throw new ExecutionError('resource-budget', 'Subtitle output is too large');
  const group = await openOutputGroup(context.filesystem, [plan.output.url], plan.overwrite, context.signal), writer = group.writers[0]!;
  try {
    const step = Math.max(1, Math.min(65536, context.budget.maxBufferBytes));
    for (let offset = 0; offset < bytes.length; offset += step) await writer.write(bytes.subarray(offset, offset + step));
    context.signal.throwIfAborted();
    await writer.commit();
    await group.commit();
    return [plan.output.url];
  } catch (error) {
    if (error instanceof OutputGroupError) throw error;
    try { await group.abort(error); } catch (cleanup) { throw new OutputGroupError('Subtitle output cleanup failed', group.effects(), error, [cleanup]); }
    throw error;
  }
}

/**
 * The webm muxer for the one WebVTT stream: mux_fixup_ts in the 1/1000 stream time base, then muxMatroska with a
 * D_WEBVTT/SUBTITLES track (no CodecPrivate, BlockGroups with BlockDuration, CueDuration) whose blocks are
 * webm_reformat_vtt's identifier, newline, settings, newline and cue payload. avoid_negative_ts (make_non_negative on the
 * first pts) is the muxer's. An encoded stream carries the ENCODER tag fftools sets under bitexact.
 */
async function writeWebm(plan: Plan, context: BackendContext, packets: readonly OutPacket[], packetTb: Rational, settings: {readonly clusterSizeLimit: number; readonly clusterTimeLimit: bigint}, copy: boolean, report: (message: string) => void): Promise<readonly string[]> {
  const muxed: MatroskaPacket[] = [];
  let lastMuxDts = NOPTS;
  for (const pkt of packets) {
    if (pkt.pts === NOPTS || pkt.dts === NOPTS) unsupported('WebM output of subtitle packets without timestamps is not implemented');
    let pts = rescale(pkt.pts, packetTb, MS), dts = rescale(pkt.dts, packetTb, MS);
    const duration = pkt.duration > 0n ? rescale(pkt.duration, packetTb, MS) : pkt.duration;
    if (dts > pts) {
      report(`Invalid DTS: ${dts} PTS: ${pts}, replacing by guess`);
      const last = lastMuxDts + 1n, min = [pts, dts, last].reduce((a, b) => (a < b ? a : b)), max = [pts, dts, last].reduce((a, b) => (a > b ? a : b));
      pts = dts = pts + dts + last - min - max;
    }
    if (lastMuxDts !== NOPTS && dts < lastMuxDts) {
      report(`Non-monotonic DTS; previous: ${lastMuxDts}, current: ${dts}; changing to ${lastMuxDts}. This may result in incorrect timestamps in the output file.`);
      if (pts >= dts) pts = pts > lastMuxDts ? pts : lastMuxDts;
      dts = lastMuxDts;
    }
    lastMuxDts = dts;
    const id = stringBytes(pkt.identifier ?? ''), cueSettings = stringBytes(pkt.settings ?? ''), payload = stringBytes(pkt.data);
    const data = new Uint8Array(id.length + cueSettings.length + payload.length + 2);
    data.set(id); data[id.length] = 10; data.set(cueSettings, id.length + 1); data[id.length + 1 + cueSettings.length] = 10; data.set(payload, id.length + cueSettings.length + 2);
    muxed.push({track: 0, pts, dts, duration, keyframe: true, data});
  }
  async function* source(): AsyncGenerator<MatroskaPacket> { for (const packet of muxed) { context.signal.throwIfAborted(); yield packet; } }
  const group = await openOutputGroup(context.filesystem, [plan.output.url], plan.overwrite, context.signal);
  try {
    await muxMatroska(group.writers[0]!, [{type: 'subtitle', codecId: 'D_WEBVTT/SUBTITLES', subtitleTrackType: 17, codecPrivate: new Uint8Array(0), language: 'und', isDefault: false, defaultDuration: null, tags: copy ? [] : [['encoder', 'Lavc webvtt']]}], source(),
      {globalTags: [], webm: true, clusterSizeLimit: settings.clusterSizeLimit, clusterTimeLimit: settings.clusterTimeLimit, maxOutputBytes: matroskaOutputBytes(context.budget.maxResidentBytes), maxWriteBytes: Math.max(1, Math.min(65536, context.budget.maxBufferBytes)), signal: context.signal});
    await group.commit();
    return [plan.output.url];
  } catch (error) {
    if (error instanceof OutputGroupError) throw error;
    try { await group.abort(error); } catch (cleanup) { throw new OutputGroupError('WebM output cleanup failed', group.effects(), error, [cleanup]); }
    throw error;
  }
}
