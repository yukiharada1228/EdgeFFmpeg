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
// ../NOTICE-WEBM. Encoded mov_text streams go to the MOV family (mp4, mov, ipod) through ./mov-text-output.ts; see
// ../NOTICE-MOV-TEXT. MicroDVD, MPL2 and LRC inputs and the microdvd and lrc outputs (libavformat/microdvddec.c,
// microdvdenc.c, mpl2dec.c, lrcdec.c, lrcenc.c, the subfps and precision options, the LRC metadata through
// fftools/ffmpeg_mux_init.c copy_meta/of_add_metadata and libavformat/mux.c's encoder tag) are described in
// ../NOTICE-MICRODVD-MPL2-LRC. SAMI, SubViewer 1/2, VPlayer, RealText, JACOsub, Spruce STL, PJS, MPSub and AQTitle inputs,
// the jacosub muxer, the subfps option of the aqtitle demuxer, the matroska muxer's refusal of their codecs and
// fftools/ffmpeg_dec.c's decode error rate check are described in ../NOTICE-LEGACY-TEXT-SUBTITLES.
import {ExecutionError, InputNotFoundError} from '@edge-ffmpeg/core';
import type {BackendContext, ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseTimeDuration, rescaleQRounding, AV_ROUND_NEAR_INF, AV_ROUND_UP} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {AssDecoder, AssEncoder, JacosubDecoder, LinebreakTextDecoder, MicrodvdDecoder, MovTextDecoder, MovTextEncoder, Mpl2Decoder, RealtextDecoder, SamiDecoder, SrtEncoder, SubripDecoder, SubtitleCodecError, SubtitleConversionRefusal, SubviewerDecoder, TextSubtitleDecoder, WebvttDecoder, WebvttEncoder, utf8Check} from '@edge-ffmpeg/avcodec';
import {AssMuxer, JacosubMuxer, LEGACY_TEXT_SUBTITLE_FORMATS, LrcMuxer, MicrodvdMuxer, SrtMuxer, SubtitleDemuxError, SubtitleReadHeaderError, WebvttMuxer, createDigest, digestHex, frameCrcChecksum, muxMatroska, openAss, openLegacyTextSubtitle, openLrc, openMicrodvd, openMpl2, openSrt, openWebvtt, probeTextSubtitleWindow, stringBytes} from '@edge-ffmpeg/containers';
import type {MatroskaPacket, SubtitleInput, SubtitlePosition, SubtitleRational} from '@edge-ffmpeg/containers';
import {lrcOutputMetadata, parseKeepAssMarkup, parseLrcPrecision, parseSubfps, SubtitleOptionError} from './subtitle-text-options.js';
import {MATROSKA_MUXER_OPTIONS, failWebmCodecs, parseWebmMuxerOptions} from './webm-output.js';
import {matroskaOutputBytes, requireMatroskaBitexact} from './matroska-output.js';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup, OutputGroupError} from './output-group.js';
import {openMp4Subtitles, writeMovTextOutput} from './mov-text-output.js';
import {probeMp4Ftyp} from './matroska-mp4.js';
import type {MovTextMode, MovTextMuxPacket} from './mov-text-output.js';

const unsupported = (message: string): never => { throw new ExecutionError('unsupported-command', message); };
const EINVAL = 234, ENOSYS = 178, ENCODER_NOT_FOUND = 8;
const INT64_MAX = (1n << 63n) - 1n, NOPTS = -(1n << 63n);
const US: Rational = Object.freeze({num: 1n, den: 1000000n}), MS: Rational = Object.freeze({num: 1n, den: 1000n});
const rescale = (value: bigint, from: Rational, to: Rational) => rescaleQRounding(value, from, to, AV_ROUND_NEAR_INF);
/** `int64 *= 1.0`: the value rounded to a double (nearest, ties to even) and converted back, saturating like arm64 fcvtzs. */
function tsScale(value: bigint): bigint {
  const d = Number(value);
  return d >= 2 ** 63 ? INT64_MAX : d < -(2 ** 63) ? -(1n << 63n) : BigInt(d);
}

type Muxer = 'srt' | 'ass' | 'webvtt' | 'microdvd' | 'lrc' | 'jacosub' | 'matroska' | 'framecrc' | 'framemd5' | 'webm' | MovTextMode;
type Demuxer = 'srt' | 'ass' | 'webvtt' | 'microdvd' | 'mpl2' | 'lrc' | 'sami' | 'subviewer' | 'subviewer1' | 'vplayer' | 'realtext' | 'jacosub' | 'stl' | 'pjs' | 'mpsub' | 'aqtitle';
const DEMUXERS: readonly string[] = ['srt', 'ass', 'webvtt', 'microdvd', 'mpl2', 'lrc', ...LEGACY_TEXT_SUBTITLE_FORMATS];
/** The demuxers whose inputs feed the mov_text encoder of an MP4/MOV stream copy (encodeMovTextInput). */
const MOV_TEXT_SOURCE_DEMUXERS: readonly string[] = ['srt', 'ass', 'webvtt'];
/** The inputs added with the MicroDVD/MPL2/LRC and legacy text format ports. */
const isLegacyTextDemuxer = (format: string): boolean => format === 'microdvd' || format === 'mpl2' || format === 'lrc' || LEGACY_TEXT_SUBTITLE_FORMATS.includes(format as Demuxer);
/**
 * The subtitle codecs without a Matroska codec ID (libavformat/matroska.c ff_mkv_codec_tags) by AVCodecID: the matroska
 * muxer's mkv_write_track fails them with AVERROR(ENOSYS).
 */
const MATROSKA_UNSUPPORTED_SUBTITLE_CODECS: Readonly<Record<string, number>> = {microdvd: 94217, jacosub: 94219, sami: 94220, realtext: 94221, stl: 94222, subviewer1: 94223, subviewer: 94224, mpl2: 94227, vplayer: 94228, pjs: 94229};
const MATROSKA_REFUSAL = 'Muxing text subtitles into Matroska, MPEG-TS or AVI is not implemented (.srt, .ass/.ssa, .vtt, WebM WebVTT, mov_text in mp4/mov/ipod, framecrc and framemd5 outputs are, and the stream copy of codecs Matroska refuses fails like Native); mov_text in Matroska is refused';
/** The names of the mov,mp4,m4a,3gp,3g2,mj2 demuxer accepted for mov_text inputs. */
const MOV_DEMUXERS: readonly string[] = ['mov', 'mp4', 'm4a', '3gp', '3g2'];
type File = ParsedCommand['outputs'][number];
const formatOf = (file: File) => file.options.filter(option => option.name === '-f').at(-1)?.value ?? null;
/**
 * av_guess_format for the output: -f, else the srt, ass/ssa, vtt, sub (microdvd), lrc, jss/js (jacosub), mkv (matroska),
 * webm, mp4, mov and m4v/m4a/m4b (ipod) extensions (av_match_ext is case-insensitive; mp4 precedes psp for ".mp4").
 */
function outputMuxer(file: File): Muxer | 'other' | null {
  const format = formatOf(file);
  if (format !== null) return ['srt', 'ass', 'webvtt', 'microdvd', 'lrc', 'jacosub', 'matroska', 'framecrc', 'framemd5', 'webm', 'mp4', 'mov', 'ipod'].includes(format) ? format as Muxer : 'other';
  if (/\.srt$/i.test(file.url)) return 'srt';
  if (/\.sub$/i.test(file.url)) return 'microdvd';
  if (/\.lrc$/i.test(file.url)) return 'lrc';
  if (/\.(jss|js)$/i.test(file.url)) return 'jacosub';
  if (/\.mkv$/i.test(file.url)) return 'matroska';
  if (/\.(ass|ssa)$/i.test(file.url)) return 'ass';
  if (/\.vtt$/i.test(file.url)) return 'webvtt';
  if (/\.webm$/i.test(file.url)) return 'webm';
  if (/\.mp4$/i.test(file.url)) return 'mp4';
  if (/\.mov$/i.test(file.url)) return 'mov';
  if (/\.(m4v|m4a|m4b)$/i.test(file.url)) return 'ipod';
  return null;
}
const isMovFamily = (kind: Muxer | 'other' | null): kind is MovTextMode => kind === 'mp4' || kind === 'mov' || kind === 'ipod';
/**
 * The demuxer extensions (srt; ass, ssa; vtt, webvtt; txt, mpl2; smi, sami; rt; stl; pjs; aqt) plus the customary .sub
 * (MicroDVD, SubViewer, MPSub), .lrc and .jss/.js (JACOsub) names, and the muxer ones (srt; ass, ssa; vtt; sub; lrc; jss,
 * js).
 */
const subtitleInputName = (url: string) => /\.(srt|ass|ssa|vtt|webvtt|sub|txt|mpl2|lrc|smi|sami|rt|jss|js|stl|pjs|aqt)$/i.test(url);
const subtitleOutputName = (url: string) => /\.(srt|ass|ssa|vtt|sub|lrc|jss|js)$/i.test(url);
/** The single-stream text subtitle muxers (FF_OFMT_FLAG_MAX_ONE_OF_EACH). */
const isTextMuxer = (kind: Muxer | 'other' | null): kind is 'srt' | 'ass' | 'webvtt' | 'microdvd' | 'lrc' | 'jacosub' => kind === 'srt' || kind === 'ass' || kind === 'webvtt' || kind === 'microdvd' || kind === 'lrc' || kind === 'jacosub';
/** The muxers without a usable default subtitle encoder (microdvd and jacosub have none in libavcodec). */
const noDefaultSubtitleEncoder = (kind: Muxer): boolean => kind === 'microdvd' || kind === 'jacosub';

/**
 * The request names a text subtitle file or format somewhere: a declared -f srt/ass input or output, or a .srt/.ass/.ssa
 * input or output name. The route then decides by probing whether it owns the request.
 */
export function subtitleRouteCandidate(command: ParsedCommand): boolean {
  if (command.inputs.some(file => DEMUXERS.includes(formatOf(file) ?? '') || subtitleInputName(file.url))) return true;
  return command.outputs.some(file => DEMUXERS.includes(formatOf(file) ?? '') || (formatOf(file) === null && subtitleOutputName(file.url))) || mp4SubtitleMapped(command);
}
/**
 * A checksum or WebM output that maps only subtitle streams (-map 0:s, -map 0:s:N): the mov_text track of an MP4/MOV
 * input is this route's when the input turns out to be one.
 */
function mp4SubtitleMapped(command: ParsedCommand): boolean {
  if (command.inputs.length !== 1 || command.outputs.length !== 1) return false;
  const output = command.outputs[0]!, kind = outputMuxer(output), maps = output.options.filter(option => option.name === '-map').map(option => option.value ?? '');
  if (kind !== 'framecrc' && kind !== 'framemd5' && kind !== 'webm') return false;
  if (maps.length) return maps.every(map => /^0:s(?::\d+)?$/.test(map));
  // Without maps: -vn -an and a named subtitle encoder (map_auto_subtitle).
  const names = output.options.map(option => option.name);
  return names.includes('-vn') && names.includes('-an') && names.some(name => name === '-scodec' || /^-(?:c|codec):s$/.test(name));
}

interface Times { start: bigint | null; recording: bigint | null; stop: bigint | null }
interface Plan {
  readonly input: ParsedCommand['inputs'][number]; readonly output: File; readonly muxer: Muxer;
  readonly declared: Demuxer | 'mp4' | null;
  readonly overwrite: boolean; readonly noOverwrite: boolean;
  readonly inputTimes: Times; readonly itsoffset: bigint;
  /** Output -ss/-t/-to values, parsed with the output options after the input is opened (open_files order). */
  readonly outputTimeOptions: readonly {readonly name: string; readonly value: string | null}[];
  readonly subCharenc: boolean; readonly decoderBitexact: boolean; readonly muxerBitexact: boolean;
  readonly maps: readonly string[]; readonly codecs: readonly {readonly spec: string; readonly value: string}[]; readonly subtitleDisabled: boolean;
  readonly videoDisabled: boolean; readonly audioDisabled: boolean;
  /** The webm muxer's private options (webm output only). */
  readonly muxerOptions: readonly {readonly name: string; readonly value: string | null}[];
  /** -metadata:s:s:0 language=... of a mov_text output. */
  readonly language?: string;
  readonly isMovFamilyOutput: boolean;
  /** The microdvd demuxer's subfps option value (null when not given). */
  readonly subfps: string | null;
  /** The text decoder's keep_ass_markup option value (null when not given). */
  readonly keepAssMarkup: string | null;
  /** Global -metadata key=value options of an lrc output, in order. */
  readonly globalMetadata: readonly string[];
  /** The lrc muxer's precision option (null when not given). */
  readonly precision: string | null;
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
  // Matroska outputs are taken only for the stream copy of codecs its muxer refuses (Native's header failure).
  const copyRequested = output.options.some(option => /^-(?:c|codec|scodec)(?::s)?$/.test(option.name) && option.value === 'copy');
  if (kind === null || kind === 'other' || (kind === 'matroska' && !copyRequested)) {
    const name = formatOf(output);
    if (name !== null && ['3gp', '3g2', 'psp'].includes(name) || name === null && /\.(3gp|3g2|psp)$/i.test(output.url))
      unsupported('mov_text subtitles in the 3gp, 3g2 and psp muxers (3GPP timed text profiles) are not implemented (mp4, mov and ipod are)');
    if (name !== null && ['matroska', 'mpegts', 'avi'].includes(name) || /\.(mkv|mka|ts|m2ts|avi)$/i.test(output.url)) unsupported(MATROSKA_REFUSAL);
    if (name === 'framehash') unsupported('framehash output of subtitle streams is not implemented (framecrc and framemd5 are)');
    unsupported('Text subtitle input is implemented for .srt, .ass/.ssa, .vtt, .sub (microdvd), .lrc, .jss/.js (jacosub) (or -f srt/ass/webvtt/microdvd/lrc/jacosub), framecrc and framemd5 outputs only; subtitle burn-in (subtitles/ass filters) needs libass, which the reference build lacks');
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
  let declared: Demuxer | 'mp4' | null = null;
  const inputTimes: Times = {start: null, recording: null, stop: null};
  let itsoffset = 0n, subCharenc = false, decoderBitexact = false, muxerBitexact = false;
  let subfps: string | null = null, keepAssMarkup: string | null = null, precision: string | null = null;
  const globalMetadata: string[] = [];
  for (const option of input.options) {
    const base = option.name.split(':')[0]!;
    if (option.name === '-f') {
      if (MOV_DEMUXERS.includes(option.value ?? '')) declared = 'mp4';
      else if (!DEMUXERS.includes(option.value ?? '')) unsupported(`Text subtitle output is implemented for ${DEMUXERS.join(', ')} and MP4/MOV (mov_text) inputs only, not -f ${option.value ?? ''}`);
      else declared = option.value as Demuxer;
    } else if (option.name === '-subfps') subfps = option.value ?? '';
    else if (option.name === '-keep_ass_markup') keepAssMarkup = option.value ?? '';
    // -r applies to video streams only (ist_add); a text subtitle input has none, so any value is ignored like Native.
    else if (option.name === '-r') continue; else if (option.name === '-ss') inputTimes.start = parseTime('ss', option.value, true, report);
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
  let subtitleDisabled = false, videoDisabled = false, audioDisabled = false, language: string | undefined;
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
    else if (option.name === '-vn') videoDisabled = true;
    else if (option.name === '-an') audioDisabled = true;
    else if (option.name === '-dn') continue;
    else if (option.name === '-f') continue;
    // -r is read for video output streams only; the one subtitle stream ignores it (any value) like Native.
    else if (option.name === '-r') continue;
    else if (kind === 'lrc' && option.name === '-precision') precision = option.value ?? '';
    else if (kind === 'lrc' && (option.name === '-metadata' || option.name === '-metadata:g')) globalMetadata.push(option.value ?? '');
    else if (['-ss', '-t', '-to'].includes(option.name)) outputTimeOptions.push({name: option.name, value: option.value});
    else if (option.name === '-bitexact') muxerBitexact = true;
    else if (option.name === '-fflags') muxerBitexact = bitexactFlag(option.value, muxerBitexact, 'output -fflags');
    else if (option.name === '-flags' || option.name === '-flags:s') bitexactFlag(option.value, false, '-flags');
    else if (kind === 'webm' && MATROSKA_MUXER_OPTIONS.includes(option.name)) muxerOptions.push({name: option.name, value: option.value});
    else if (isMovFamily(kind) && /^-metadata:s(?::s)?(?::0)?$/.test(option.name)) {
      // The one output stream's "language" metadata, which movenc.c writes into mdhd.
      const value = option.value ?? '', equals = value.indexOf('=');
      if (equals < 0 || value.slice(0, equals) !== 'language') unsupported(`Only the language stream metadata is implemented for mov_text outputs, not ${JSON.stringify(value)}`);
      language = value.slice(equals + 1);
    }
    else unsupported('Unsupported output option for text subtitles: ' + option.name);
  }
  // ifile_open's -t/-to checks run before the input is opened; the output options are parsed afterwards.
  inputTimes.recording = resolveTimes(inputTimes, true, report);
  if (maps.length > 1) unsupported('Several -map options on one text subtitle output are not implemented (the srt/ass/webvtt muxers take one subtitle stream)');
  return {input, output, muxer: kind as Muxer, declared, overwrite, noOverwrite, inputTimes, outputTimeOptions, itsoffset, subCharenc, decoderBitexact, muxerBitexact, maps, codecs, subtitleDisabled, videoDisabled, audioDisabled, muxerOptions, isMovFamilyOutput: isMovFamily(kind), ...(language !== undefined ? {language} : {}),
    subfps, keepAssMarkup, globalMetadata, precision};
}
/** Runs an AVOption parser, turning its Native failure into the reported messages and `final` with the Native exit. */
function subtitleOption<T>(parse: () => T, report: (message: string) => void, final: (reason: string) => string): T {
  try { return parse(); }
  catch (error) {
    if (!(error instanceof SubtitleOptionError)) throw error;
    if (error.refusal) unsupported(error.message);
    for (const message of error.messages) report(message);
    throw new ExecutionError('invalid-arguments', final(error.reason), {exitCode: error.exitCode});
  }
}

/** One demuxed packet of the selected subtitle stream. */
interface RoutePacket {
  readonly data: string; readonly pts: bigint; readonly duration: bigint; readonly position: SubtitlePosition | null;
  readonly identifier?: string | null; readonly settings?: string | null;
  /** AVPacket flags when not AV_PKT_FLAG_KEY alone (mov.c: DISCARD on samples outside the edit list). */
  readonly flags?: number;
}
/** The opened input: an SRT/ASS/WebVTT queue, or the selected mov_text track of an MP4/MOV file. */
interface RouteInput {
  readonly format: Demuxer | 'mp4';
  readonly codec: string;
  readonly timeBase: Rational;
  readonly extradata: string | null;
  readonly warnings: readonly string[];
  packets(): readonly RoutePacket[];
  seek(timestampUs: bigint): boolean;
  /** ic->start_time in AV_TIME_BASE units (0 when unset, as for the text demuxers). */
  readonly startTimeUs: bigint;
  /** Every input stream in order, for -map and -c stream specifiers. */
  readonly streams: readonly {readonly type: 'video' | 'audio' | 'subtitle'}[];
  /** mov_text: AVCodecParameters width/height (the track header size). */
  readonly width: number; readonly height: number;
  /** The format metadata (lrc inputs only). */
  readonly metadata: readonly (readonly [string, string])[];
}
const textInput = (input: SubtitleInput): RouteInput => ({...input, packets: () => input.packets(), seek: (ts: bigint) => input.seek(ts), startTimeUs: 0n, streams: [{type: 'subtitle'}], width: 0, height: 0});

/**
 * The MP4/MOV input with its tx3g/text tracks exposed. Only the subtitle track chosen by the stream selection is read,
 * whole (timed text tracks are small), bounded by the resident budget.
 */
async function openMp4Route(context: BackendContext, handle: ReadHandle): Promise<{readonly input: RouteInput; readonly read: (stream: number) => Promise<RouteInput>}> {
  const source = await openMp4Subtitles(context, handle);
  const streams = source.info.tracks.map(track => ({type: track.type}));
  const describe = (stream: number, packets: readonly RoutePacket[]): RouteInput => {
    const track = source.info.tracks[stream]!;
    return {format: 'mp4', codec: 'mov_text', timeBase: track.timeBase, extradata: latin1(track.sampleEntry.subarray(16)), warnings: [], packets: () => packets, metadata: [],
      seek: () => unsupported('Input -ss on MP4/MOV mov_text inputs is not implemented'), startTimeUs: source.info.startTimeUs ?? 0n, streams, width: track.width, height: track.height};
  };
  const first = streams.findIndex(stream => stream.type === 'subtitle');
  return {input: describe(first < 0 ? 0 : first, []), read: async stream => {
    const limit = BigInt(Math.max(1, context.budget.maxResidentBytes)) / 4n;
    let total = 0n;
    const packets: RoutePacket[] = [];
    for await (const packet of source.packets(stream)) {
      context.signal.throwIfAborted();
      total += BigInt(packet.data.length) + 64n;
      if (total > limit) throw new ExecutionError('resource-budget', 'MP4 mov_text track exceeds the resident budget');
      packets.push({data: latin1(packet.data), pts: packet.pts ?? NOPTS, duration: packet.duration ?? 0n, position: null, ...(packet.flags !== 1 ? {flags: packet.flags} : {})});
    }
    return describe(stream, packets);
  }};
}
const latin1 = (bytes: Uint8Array): string => { let out = ''; for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192)); return out; };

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
 * av_probe_input_buffer2 restricted to the text subtitle probes (probeTextSubtitleWindow: the unique best score of a
 * window, a tie leaving none): the 2048-byte window doubling, accepting a demuxer whose score beats AVPROBE_SCORE_RETRY.
 * 'low' is a positive best score that never does (like lrc_probe's bare-bracket 5, which Native only accepts after the
 * whole probe budget with a misdetection warning, and other demuxers may claim such files) or a tie: not attributed
 * here. 'lrc-low' is the lrc case of it.
 */
function probeSubtitle(data: Uint8Array, url: string): Demuxer | 'tty' | 'low' | 'lrc-low' | null {
  let low: 'low' | 'lrc-low' | null = null;
  for (let size = 2048; ; size *= 2) {
    const window = data.subarray(0, Math.min(size, data.length));
    const probed = probeTextSubtitleWindow(window, url);
    if (probed && probed.format !== null && probed.score > 25) return probed.format as Demuxer | 'tty';
    if (probed) low = probed.format === 'lrc' ? 'lrc-low' : 'low';
    if (size >= data.length || size >= 1 << 20) return low;
  }
}
const probedSubtitle = (data: Uint8Array, url: string): Demuxer | 'tty' | null => { const format = probeSubtitle(data, url); return format === 'low' || format === 'lrc-low' ? null : format; };
/** The refusal of an input Native reads with the tty (ANSI art) demuxer. */
const refuseTty = (url: string): never => unsupported(`'${url}' is plain ASCII text over 400 bytes with a tty extension, which Native reads with the tty (ANSI art) demuxer (tty_probe outscores the text subtitle probes); that demuxer is not implemented (declare the subtitle format with -f to read it as subtitles)`);

/** The output stream selection: null when no stream is created. */
type StreamType = 'video' | 'audio' | 'subtitle';
/** The streams a stream specifier ('', v/a/s/d/t with an optional ordinal, or an index) matches. */
function matchSpecifier(spec: string, streams: readonly {readonly type: StreamType}[]): number[] {
  if (spec === '') return streams.map((_, i) => i);
  if (/^\d+$/.test(spec)) { const index = Number(spec); return index < streams.length ? [index] : []; }
  const typed = /^([vasdt])(?::(\d+))?$/.exec(spec)!, type = ({v: 'video', a: 'audio', s: 'subtitle'} as Record<string, StreamType | undefined>)[typed[1]!];
  const matching = streams.flatMap((stream, i) => (stream.type === type ? [i] : []));
  return typed[2] === undefined ? matching : matching.slice(Number(typed[2]), Number(typed[2]) + 1);
}
/**
 * opt_map while the output options are parsed (maps that match nothing fail with EINVAL), then create_streams: the one
 * subtitle stream that gets an output stream, or null. -sn also drops mapped subtitle streams; mapping video or audio
 * streams (which would need their own encoders and muxing) is refused.
 */
function selectStream(plan: Plan, streams: readonly {readonly type: StreamType}[], report: (message: string) => void): readonly number[] {
  const mapped: number[] = [];
  for (const map of plan.maps) {
    if (map.endsWith('?')) unsupported('Optional (?) stream maps are not implemented for text subtitles');
    if (map.startsWith('-')) { report("Stream map '' matches no streams."); report("To ignore this, add a trailing '?' to the map."); throw new ExecutionError('invalid-arguments', "Stream map '' matches no streams.", {exitCode: EINVAL}); }
    const parsed = /^(\d+)(?::(.*))?$/.exec(map);
    if (!parsed) unsupported(`Unsupported -map value for text subtitles: ${map}`);
    if (parsed![1] !== '0') { report(`Invalid input file index: ${parsed![1]}.`); throw new ExecutionError('invalid-arguments', 'Error opening output files: Invalid argument', {exitCode: EINVAL}); }
    const spec = parsed![2] ?? '';
    if (!/^(|[vasdt](?::\d+)?|\d+)$/.test(spec)) unsupported(`Unsupported -map stream specifier for text subtitles: ${spec}`);
    const matched = matchSpecifier(spec, streams);
    if (!matched.length) { report("Stream map '' matches no streams."); report("To ignore this, add a trailing '?' to the map."); throw new ExecutionError('invalid-arguments', "Stream map '' matches no streams.", {exitCode: EINVAL}); }
    mapped.push(...matched);
  }
  const firstSubtitle = streams.findIndex(stream => stream.type === 'subtitle');
  if (!plan.maps.length) {
    // map_auto_video/audio: the checksum and webm muxers have default video/audio codecs for the other streams of an MP4 input.
    if (streams.some(stream => stream.type !== 'subtitle') && !isTextMuxer(plan.muxer) && !(plan.videoDisabled && plan.audioDisabled))
      unsupported('Mapping the video/audio streams of an MP4/MOV input into a subtitle output is not implemented (map the subtitle stream, e.g. -map 0:s)');
    if (plan.subtitleDisabled || firstSubtitle < 0) return [];
    // map_auto_subtitle: the muxer's default subtitle encoder (webm: webvtt, matroska: ass; microdvd and jacosub have
    // none), or a -c:s/-scodec name.
    const named = plan.codecs.some(codec => codec.spec === 's');
    return (isTextMuxer(plan.muxer) && !noDefaultSubtitleEncoder(plan.muxer)) || plan.muxer === 'webm' || plan.muxer === 'matroska' || named ? [firstSubtitle] : [];
  }
  const kept = mapped.filter(index => !(streams[index]!.type === 'subtitle' ? plan.subtitleDisabled : streams[index]!.type === 'video' ? plan.videoDisabled : plan.audioDisabled));
  // choose_encoder in stream order: a mapped video/audio stream without a codec option has no default encoder in the
  // srt/ass/webvtt muxers.
  for (const index of kept) {
    if (streams[index]!.type === 'subtitle') continue;
    if (isTextMuxer(plan.muxer) && codecFor(plan, streams, index) === null) {
      report(`Automatic encoder selection failed Default encoder for format ${plan.muxer} (codec none) is probably disabled. Please choose an encoder manually.`);
      report('Error selecting an encoder');
      throw new ExecutionError('invalid-arguments', 'Error opening output files: Encoder not found', {exitCode: ENCODER_NOT_FOUND});
    }
    break;
  }
  if (kept.some(index => streams[index]!.type !== 'subtitle')) unsupported('Mapping the video/audio streams of an MP4/MOV input into a subtitle output is not implemented (map the subtitle stream, e.g. -map 0:s)');
  // The srt, ass and webvtt muxers fail on a second subtitle stream (FF_OFMT_FLAG_MAX_ONE_OF_EACH); other outputs are refused.
  if (kept.length > 1 && !isTextMuxer(plan.muxer)) unsupported('Several subtitle streams on one subtitle output are not implemented');
  return kept;
}
/** The codec option that applies to a stream (its index, type and ordinal within the type). */
function codecFor(plan: Plan, streams: readonly {readonly type: StreamType}[], index: number): string | null {
  const type = streams[index]!.type, letter = type === 'subtitle' ? 's' : type === 'video' ? 'v' : 'a';
  const ordinal = streams.slice(0, index).filter(stream => stream.type === type).length;
  let codec: string | null = null;
  for (const option of plan.codecs) if (['', letter, `${letter}:${ordinal}`, String(index)].includes(option.spec)) codec = option.value;
  return codec;
}

type OutputCodec = 'copy' | 'subrip' | 'text' | 'ass' | 'webvtt' | 'mov_text';
/** choose_encoder: the named encoder (subrip/srt, text, ass/ssa, webvtt) or the muxer's default. */
function chooseCodec(plan: Plan, name: string | null, report: (message: string) => void): OutputCodec {
  if (name === null) {
    if (plan.muxer === 'srt' || plan.muxer === 'lrc') return 'subrip';
    if (plan.muxer === 'ass') return 'ass';
    if (plan.muxer === 'webvtt' || plan.muxer === 'webm') return 'webvtt';
    if (plan.muxer === 'matroska') unsupported(MATROSKA_REFUSAL);
    report(`Automatic encoder selection failed Default encoder for format ${plan.muxer} (codec ${noDefaultSubtitleEncoder(plan.muxer) ? plan.muxer : 'none'}) is probably disabled. Please choose an encoder manually.`);
    report('Error selecting an encoder');
    throw new ExecutionError('invalid-arguments', 'Error opening output files: Encoder not found', {exitCode: ENCODER_NOT_FOUND});
  }
  if (name === 'copy') return 'copy';
  // Decoder-only codecs: avcodec_find_encoder_by_name finds nothing.
  if (['microdvd', 'mpl2', 'sami', 'subviewer', 'subviewer1', 'vplayer', 'realtext', 'jacosub', 'stl', 'pjs'].includes(name)) {
    report(`Unknown encoder '${name}'`);
    report('Error selecting an encoder');
    throw new ExecutionError('invalid-arguments', 'Error opening output files: Encoder not found', {exitCode: ENCODER_NOT_FOUND});
  }
  if (name === 'subrip' || name === 'srt') return 'subrip';
  if (name === 'text') return 'text';
  if (name === 'ass' || name === 'ssa') return 'ass';
  if (name === 'webvtt') return 'webvtt';
  if (name === 'mov_text') return 'mov_text';
  return unsupported(`Subtitle encoder '${name}' is not implemented for text subtitles (subrip/srt, text, ass/ssa, webvtt, mov_text and copy are)`);
}

interface OutPacket {
  readonly data: string; pts: bigint; dts: bigint; duration: bigint; readonly position: SubtitlePosition | null;
  /** WebVTT identifier and settings side data (stream copy of webvtt only). */
  readonly identifier?: string | null; readonly settings?: string | null;
  /** AVPacket flags when not AV_PKT_FLAG_KEY alone (stream copy of MP4 mov_text only). */
  readonly flags?: number;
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
      if (pkt.flags !== undefined && pkt.flags !== 1) line += `, F=0x${pkt.flags.toString(16).toUpperCase()}`;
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
    const probed = probeSubtitle(head, loneInput.url);
    // No other route reads Native's tty (ANSI art) demuxer either.
    if (probed === 'tty') refuseTty(loneInput.url);
    if ((probed === null || probed === 'low' || probed === 'lrc-low') && !(mp4SubtitleMapped(command) && await probeMp4Ftyp(await openInput(context, loneInput.url), context.signal))) return null;
  }
  const plan = preflight(command, report);
  const handle = await openInput(context, plan.input.url);
  let detected: Demuxer | 'mp4' | 'tty' | 'low' | 'lrc-low' | null = plan.declared;
  if (detected === null) {
    detected = probeSubtitle(await readHead(context, handle), plan.input.url);
    if (detected === 'tty') refuseTty(plan.input.url);
    if (detected === 'lrc-low') unsupported(`'${plan.input.url}' only starts with a bracket (lrc_probe score 5, which Native accepts with a misdetection warning when no other demuxer claims the file); declare -f lrc to read it as LRC`);
    if (detected === 'low') unsupported(`'${plan.input.url}' is matched by the text subtitle probes only with a score of at most AVPROBE_SCORE_RETRY or a tie (Native then depends on demuxers that are not ported, or fails); declare the input format with -f`);
    if (detected === null && await probeMp4Ftyp(handle, context.signal)) detected = 'mp4';
    if (detected === null) unsupported(`Cannot attribute '${plan.input.url}' to a text subtitle demuxer (${DEMUXERS.join(', ')}); subtitle outputs are implemented for those text inputs and MP4/MOV mov_text tracks only (declare the format with -f, or use an audio/video route)`);
  }
  const format = detected as Demuxer | 'mp4';
  // Demuxer private options: subfps exists only in the microdvd and aqtitle demuxers; elsewhere avformat_open_input
  // leaves it unused.
  let subfps: SubtitleRational = format === 'aqtitle' ? {num: 25, den: 1} : {num: 0, den: 0};
  if (plan.subfps !== null) {
    if (format !== 'microdvd' && format !== 'aqtitle') {
      report('Option subfps not found.');
      throw new ExecutionError('invalid-arguments', 'Error opening input files: Option not found', {exitCode: ENCODER_NOT_FOUND});
    }
    const value = plan.subfps;
    subfps = subtitleOption(() => parseSubfps(value), report, reason => `Error opening input files: ${reason}`);
  }
  if (format !== 'mp4' && isLegacyTextDemuxer(format) && (isMovFamily(plan.muxer) || plan.muxer === 'webm'))
    unsupported(`${format} input into ${plan.muxer} outputs is not implemented (srt, ass, webvtt, microdvd, lrc, jacosub, framecrc and framemd5 outputs are)`);
  if (format === 'mp4' && (plan.muxer === 'microdvd' || plan.muxer === 'lrc' || plan.muxer === 'jacosub' || plan.muxer === 'matroska')) unsupported(`The mov_text track of an MP4/MOV input into the ${plan.muxer} muxer is not implemented`);
  let input: RouteInput, readMp4: ((stream: number) => Promise<RouteInput>) | null = null;
  if (format === 'mp4') {
    if (plan.isMovFamilyOutput) unsupported('Re-encoding the mov_text track of an MP4/MOV input into the MOV family is not implemented (-c:s copy is)');
    if (plan.inputTimes.start !== null) unsupported('Input -ss on MP4/MOV mov_text inputs is not implemented');
    if (plan.subCharenc) unsupported('-sub_charenc on MP4/MOV mov_text inputs is not implemented');
    // The matroska muxer writes the input stream metadata (handler_name, language) as tags, which is not ported.
    if (plan.muxer === 'webm') unsupported('WebM output of the mov_text track of an MP4/MOV input is not implemented');
    ({input, read: readMp4} = await openMp4Route(context, handle));
  } else {
    const data = await readWhole(context, handle);
    let text: SubtitleInput;
    try {
      text = format === 'srt' ? openSrt(data) : format === 'ass' ? openAss(data) : format === 'webvtt' ? openWebvtt(data)
        : format === 'microdvd' ? openMicrodvd(data, subfps) : format === 'mpl2' ? openMpl2(data) : format === 'lrc' ? openLrc(data)
        : openLegacyTextSubtitle(format, data, subfps);
    }
    catch (error) {
      // A failing read_header: avformat_open_input's error, reported by ifile_open.
      if (error instanceof SubtitleReadHeaderError) {
        report(`Error opening input: ${error.reason}`);
        report(`Error opening input file ${plan.input.url}.`);
        throw new ExecutionError('invalid-data', `Error opening input files: ${error.reason}`, {exitCode: error.exitCode});
      }
      if (error instanceof SubtitleDemuxError) throw new ExecutionError(error.code === 'unsupported' ? 'unsupported-command' : 'invalid-data', error.message);
      throw error;
    }
    input = textInput(text);
  }
  for (const warning of input.warnings) report(warning);
  // The output group after every input is open: its options are parsed (times, maps), then of_open checks -t/-to and
  // creates the streams and encoders.
  const outputTimes: Times = {start: null, recording: null, stop: null};
  for (const option of plan.outputTimeOptions) {
    const value = parseTime(option.name.slice(1), option.value, false, report);
    if (option.name === '-ss') outputTimes.start = value; else if (option.name === '-t') outputTimes.recording = value; else outputTimes.stop = value;
  }
  const streamsOut = selectStream(plan, input.streams, report);
  outputTimes.recording = resolveTimes(outputTimes, false, report);

  if (!streamsOut.length) throw new ExecutionError('invalid-arguments', 'Output file does not contain any stream', {exitCode: EINVAL});
  const selected = streamsOut[0]!;
  const codec = chooseCodec(plan, codecFor(plan, input.streams, selected), report);
  if (streamsOut.length > 1) {
    // Every stream gets its encoder, then init_muxer checks the streams in order: the codec (ass, webvtt), then the count.
    const codecs = streamsOut.map((index, i) => (i ? chooseCodec(plan, codecFor(plan, input.streams, index), report) : codec));
    if (codecs.some(name => name !== 'copy') && plan.subCharenc) unsupported('-sub_charenc with several subtitle streams is not implemented');
    for (const [i, name] of codecs.entries()) {
      const error = plan.muxer === 'ass' ? AssMuxer.checkCodec(name === 'copy' ? input.codec : name) : plan.muxer === 'webvtt' ? WebvttMuxer.checkCodec(name === 'copy' ? input.codec : name) : null;
      if (error !== null) { report(error); break; }
      if (i) { report(`${plan.muxer} muxer does not support more than one stream of type subtitle`); break; }
    }
    throw new ExecutionError('invalid-arguments', 'Could not write header (incorrect codec parameters ?): Invalid argument', {exitCode: EINVAL});
  }
  if (readMp4) input = await readMp4(selected);
  const copy = codec === 'copy';
  if (!copy && plan.subCharenc) {
    report('Character encoding subtitles conversion needs a libavcodec built with iconv support for this codec');
    report('Error while opening decoder: Function not implemented');
    report('Error binding an input stream');
    throw new ExecutionError('unsupported-command', 'Error opening output files: Function not implemented', {exitCode: ENOSYS});
  }
  // keep_ass_markup is an option of textdec.c's decoders only (text, vplayer, stl, pjs, subviewer1); other decoders and
  // stream copy leave it unused, with a warning.
  let keepAssMarkup = false;
  const textDecoder = ['text', 'vplayer', 'stl', 'pjs', 'subviewer1'].includes(input.codec);
  if (!copy && textDecoder && plan.keepAssMarkup !== null) {
    const value = plan.keepAssMarkup;
    keepAssMarkup = subtitleOption(() => parseKeepAssMarkup(value), report, () => 'Error opening output files: Invalid argument');
  }
  const bitexact = plan.decoderBitexact;
  const decoder = copy ? null : input.format === 'srt' ? new SubripDecoder(bitexact) : input.format === 'webvtt' ? new WebvttDecoder(bitexact)
    : input.format === 'mp4' ? new MovTextDecoder(input.extradata ?? '', bitexact) : input.format === 'microdvd' ? new MicrodvdDecoder(input.extradata, bitexact)
    : input.format === 'mpl2' ? new Mpl2Decoder(bitexact) : input.codec === 'text' ? new TextSubtitleDecoder(keepAssMarkup, bitexact)
    : textDecoder ? new LinebreakTextDecoder(keepAssMarkup, bitexact) : input.codec === 'sami' ? new SamiDecoder(bitexact)
    : input.codec === 'subviewer' ? new SubviewerDecoder(bitexact) : input.codec === 'realtext' ? new RealtextDecoder(bitexact)
    : input.codec === 'jacosub' ? new JacosubDecoder(bitexact) : new AssDecoder(input.extradata ?? '');
  const encoder = copy ? null : codec === 'ass' ? new AssEncoder(decoder!.subtitleHeader) : codec === 'webvtt' ? new WebvttEncoder(decoder!.subtitleHeader)
    : codec === 'mov_text' ? new MovTextEncoder(decoder!.subtitleHeader) : new SrtEncoder(codec === 'text' ? 'text' : 'subrip', decoder!.subtitleHeader);
  const streamCodec = copy ? input.codec : codec;
  const extradata = copy ? input.extradata : encoder instanceof AssEncoder || encoder instanceof MovTextEncoder ? encoder.extradata : null;
  // avformat_write_header: the srt/ass/webvtt muxers refuse other codecs (FF_OFMT_FLAG_ONLY_DEFAULT_CODECS for ass and webvtt).
  let webmSettings: {readonly clusterSizeLimit: number; readonly clusterTimeLimit: bigint} | null = null;
  const headerError = plan.muxer === 'srt' ? SrtMuxer.checkCodec(streamCodec) : plan.muxer === 'ass' ? AssMuxer.checkCodec(streamCodec) : plan.muxer === 'webvtt' ? WebvttMuxer.checkCodec(streamCodec)
    : plan.muxer === 'microdvd' ? MicrodvdMuxer.checkCodec(streamCodec) : plan.muxer === 'lrc' ? LrcMuxer.checkCodec(streamCodec)
    : plan.muxer === 'jacosub' ? JacosubMuxer.checkCodec(streamCodec)
    // mov_init: codecs without a tag in the muxer's table (only mov_text has one among these subtitle codecs).
    : isMovFamily(plan.muxer) && streamCodec !== 'mov_text' ? `Could not find tag for codec ${streamCodec} in stream #0, codec not currently supported in container` : null;
  await assertOutputPolicy(context, plan.output.url, plan.overwrite, plan.noOverwrite);
  if (plan.muxer === 'matroska') {
    // mkv_write_track: a subtitle codec without a Matroska codec ID fails the header with AVERROR(ENOSYS).
    const codecId = copy ? MATROSKA_UNSUPPORTED_SUBTITLE_CODECS[streamCodec] : undefined;
    if (codecId === undefined) unsupported(MATROSKA_REFUSAL);
    report(`Subtitle codec ${streamCodec} (${codecId}) is not supported.`);
    throw new ExecutionError('unsupported-command', 'Could not write header (incorrect codec parameters ?): Function not implemented', {exitCode: ENOSYS});
  }
  if (plan.muxer === 'webm') {
    // init_muxer applies the muxer options, then mkv_write_track checks the codec; the random UIDs need bitexact.
    const settings = parseWebmMuxerOptions(plan.muxerOptions, context);
    if (streamCodec === 'mov_text') unsupported('mov_text in Matroska/WebM is not implemented');
    if (streamCodec !== 'webvtt') failWebmCodecs(context);
    requireMatroskaBitexact(plan.muxerBitexact, true);
    webmSettings = settings;
  }
  // init_muxer applies the lrc muxer's private options before write_header checks the codec.
  let precision = 2;
  if (plan.muxer === 'lrc' && plan.precision !== null) {
    const value = plan.precision;
    precision = subtitleOption(() => parseLrcPrecision(value), report, reason => `Could not write header (incorrect codec parameters ?): ${reason}`);
  }
  if (headerError !== null) {
    report(headerError);
    throw new ExecutionError('invalid-arguments', 'Could not write header (incorrect codec parameters ?): Invalid argument', {exitCode: EINVAL});
  }
  // microdvd_write_header sets the time base from avg_frame_rate, which is 0/0 for a subtitle stream: it keeps the one set
  // by ffmpeg (the input's, on stream copy).
  if (plan.muxer === 'microdvd') report('Ignoring attempt to set invalid timebase 0/0 for st:0');
  // The output stream time base after the muxer's init: srt and webvtt 1/1000, ass 1/100, lrc 1/1000000, microdvd and
  // framecrc/framemd5 keep the input time base for stream copy (the encoder's AV_TIME_BASE_Q otherwise).
  const outTb: Rational = plan.muxer === 'srt' || plan.muxer === 'webvtt' ? MS : plan.muxer === 'ass' ? Object.freeze({num: 1n, den: 100n}) : plan.muxer === 'lrc' ? US : copy ? input.timeBase : US;
  // Neither srt nor webvtt sets AVFMT_TS_NEGATIVE, so avoid_negative_ts auto shifts their first dts to zero; lrc sets it
  // and ass/microdvd are AVFMT_NOTIMESTAMPS (no mux_fixup_ts either).
  const avoidNegative = plan.muxer === 'srt' || plan.muxer === 'webvtt' || plan.muxer === 'jacosub';
  const noTimestamps = plan.muxer === 'ass' || plan.muxer === 'microdvd';

  // ifile_open: seek, then ts_offset = itsoffset - (timestamp + ic->start_time) (start_time is unset for the text demuxers).
  const timestamp = plan.inputTimes.start ?? 0n;
  if (plan.inputTimes.start !== null && !input.seek(timestamp)) report(`could not seek to position ${(Number(timestamp) / 1e6).toFixed(3)}`);
  const tsOffset = plan.itsoffset - (timestamp + input.startTimeUs);
  const inTb = input.timeBase;
  const offsetTb = rescale(tsOffset, US, inTb);
  const outStart = outputTimes.start, outRecording = outputTimes.recording, inRecording = plan.inputTimes.recording;

  const packets: OutPacket[] = [];
  let started = false, sawFirst = false;
  let dsDts = 0n, decodeErrors = 0, framesDecoded = 0;
  for (const source of input.packets()) {
    context.signal.throwIfAborted();
    // ts_fixup: ts_offset in the stream time base (no wrap correction with 64 pts bits), then `pts *= ts_scale` with the
    // default 1.0, which rounds through a double.
    const pts = source.pts === NOPTS ? NOPTS : tsScale(BigInt.asIntN(64, source.pts + offsetTb));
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
      // of_streamcopy: a packet without a dts (the aqtitle text before any marker) takes the dts estimate.
      const copyDts = dts === NOPTS ? rescale(dsDts, US, inTb) : dts;
      packets.push({data: source.data, pts: pts === NOPTS ? NOPTS : pts - shift, dts: copyDts - shift, duration: source.duration, position: source.position, identifier: source.identifier ?? null, settings: source.settings ?? null, ...(source.flags !== undefined ? {flags: source.flags} : {})});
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
    catch (error) {
      if (error instanceof SubtitleConversionRefusal) unsupported(error.message);
      // A failing avcodec_decode_subtitle2 (mov_text: a short or malformed sample; sami: an "&nbsp;" paragraph or an ASS
      // conversion reaching its 2048-byte buffer) is logged,
      // counted as a decode error and the packet dropped.
      if (error instanceof SubtitleCodecError && (decoder instanceof MovTextDecoder || decoder instanceof SamiDecoder)) {
        if (decoder instanceof MovTextDecoder) for (const message of decoder.errors.splice(0)) report(message);
        report(`Error decoding subtitles: ${error.message}`);
        decodeErrors++;
        continue;
      }
      throw error;
    }
    if (decoder instanceof MovTextDecoder) for (const message of decoder.errors.splice(0)) report(message);
    if (rect === null) continue;
    const subPts = pts !== NOPTS ? rescale(pts, inTb, US) : NOPTS;
    const endDisplay = source.duration !== 0n ? BigInt.asUintN(32, rescale(source.duration, inTb, MS)) : 0n;
    if (!utf8Check(rect)) {
      report('Invalid UTF-8 in decoded subtitles text; maybe missing -sub_charenc option');
      report('Error decoding subtitles: Invalid data found when processing input');
      decodeErrors++;
      continue;
    }
    framesDecoded++;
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

  // dec_thread's final check: a decode error rate above -max_error_rate (2/3 as a float) fails the run with status 69
  // after the output is complete.
  const errorRate = Math.fround(Math.fround(decodeErrors) / Math.fround(framesDecoded + decodeErrors || 1));
  const finish = (outputs: readonly string[]): readonly string[] => {
    if (copy || errorRate <= MAX_ERROR_RATE) return outputs;
    report(`Decode error rate ${formatG(errorRate)} exceeds maximum ${formatG(MAX_ERROR_RATE)}`);
    throw new DecodeErrorRateExceeded(`Decode error rate ${formatG(errorRate)} exceeds maximum ${formatG(MAX_ERROR_RATE)}`, outputs);
  };
  // mux_fixup_ts, then mux.c's avoid_negative_ts for srt, and the muxer.
  const packetTb = copy ? inTb : US;
  if (webmSettings) return finish(await writeWebm(plan, context, packets, packetTb, webmSettings, copy, report));
  if (isMovFamily(plan.muxer)) return finish(await writeMovFamily(plan, plan.muxer, context, packets, outTb, extradata ?? '', report));
  let lastMuxDts = NOPTS, avoidKnown = false, muxOffset = 0n;
  const srt = new SrtMuxer(), ass = new AssMuxer(), vtt = new WebvttMuxer(), hash = plan.muxer === 'framecrc' || plan.muxer === 'framemd5' ? new FrameHashWriter(plan.muxer, plan.muxerBitexact) : null;
  const microdvd = new MicrodvdMuxer(), lrc = new LrcMuxer(precision), jacosub = new JacosubMuxer();
  let text = plan.muxer === 'ass' ? ass.header(extradata) : hash ? hash.header(outTb, streamCodec, extradata) : plan.muxer === 'webvtt' ? vtt.header()
    : plan.muxer === 'microdvd' ? microdvd.header(extradata) : plan.muxer === 'jacosub' ? jacosub.header(extradata)
    : plan.muxer === 'lrc' ? lrc.header(lrcOutputMetadata({input: input.metadata, inputMetadata: true, recordingTime: outputTimes.recording !== null, globalMetadata: plan.globalMetadata, bitexact: plan.muxerBitexact}, report)) : srt.header();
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
    // compute_muxer_pkt_fields (FF_API_COMPUTE_PKT_FIELDS2): a packet without a pts takes its dts.
    if (pts === NOPTS && dts !== NOPTS) pts = dts;
    if (avoidNegative) {
      if (!avoidKnown && dts !== NOPTS) {
        if (dts < 0n) muxOffset = rescaleQRounding(-dts, outTb, outTb, AV_ROUND_UP);
        avoidKnown = true;
      }
      if (dts !== NOPTS) dts += muxOffset;
      if (pts !== NOPTS) pts += muxOffset;
    }
    const out: OutPacket = {data: pkt.data, pts, dts, duration, position: pkt.position, identifier: pkt.identifier ?? null, settings: pkt.settings ?? null, ...(pkt.flags !== undefined ? {flags: pkt.flags} : {})};
    if (hash) text += hash.packet(out);
    else if (plan.muxer === 'ass') text += ass.packet(out);
    else if (plan.muxer === 'webvtt') text += vtt.packet(out);
    else if (plan.muxer === 'microdvd') text += microdvd.packet(out);
    else if (plan.muxer === 'lrc') text += lrc.packet(out);
    else if (plan.muxer === 'jacosub') text += jacosub.packet(out);
    else text += srt.packet(out);
  }
  text += plan.muxer === 'ass' ? ass.trailer() : '';
  for (const warning of [...srt.warnings, ...ass.warnings, ...lrc.warnings]) report(warning);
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
  } catch (error) {
    if (error instanceof OutputGroupError) throw error;
    try { await group.abort(error); } catch (cleanup) { throw new OutputGroupError('Subtitle output cleanup failed', group.effects(), error, [cleanup]); }
    throw error;
  }
  return finish([plan.output.url]);
}

/** -max_error_rate's default, 2/3, as the float ffmpeg_opt.c stores. */
const MAX_ERROR_RATE = Math.fround(2 / 3);
/** printf "%g" of a float value (6 significant digits, trailing zeros removed). */
function formatG(value: number): string {
  const text = value.toPrecision(6);
  return text.includes('e') ? text : text.includes('.') ? text.replace(/\.?0+$/, '') : text;
}
/** FFMPEG_ERROR_RATE_EXCEEDED: the output is complete and published, the run exits with status 69. */
class DecodeErrorRateExceeded extends ExecutionError {
  constructor(message: string, readonly publishedOutputs: readonly string[]) { super('invalid-data', message, {exitCode: 69}); }
}

/**
 * The MOV-family muxers for the one encoded mov_text stream: mux_fixup_ts in the 1/1000000 stream time base (dts at least
 * the previous one plus one), then movenc.c. Zero-size packets (events the encoder turns into nothing) take part in
 * mux_fixup_ts but are discarded by the muxer.
 */
async function writeMovFamily(plan: Plan, mode: MovTextMode, context: BackendContext, packets: readonly OutPacket[], outTb: Rational, extradata: string, report: (message: string) => void): Promise<readonly string[]> {
  const muxed = movTextMuxFixup(packets, outTb, report);
  return writeMovTextOutput(context, plan.output.url, plan.overwrite, mode, plan.muxerBitexact, {extradata: stringBytes(extradata), width: 0, height: 0, ...(plan.language !== undefined ? {language: plan.language} : {})}, muxed, report);
}
/** mux_fixup_ts for the encoded mov_text stream of a MOV-family output (not AVFMT_TS_NONSTRICT: dts + 1 at least). */
function movTextMuxFixup(packets: readonly OutPacket[], outTb: Rational, report: (message: string) => void): MovTextMuxPacket[] {
  const muxed: MovTextMuxPacket[] = [];
  let lastMuxDts = NOPTS;
  for (const pkt of packets) {
    if (pkt.pts === NOPTS || pkt.dts === NOPTS) unsupported('mov_text output of subtitle packets without timestamps is not implemented');
    let pts = rescale(pkt.pts, US, outTb), dts = rescale(pkt.dts, US, outTb);
    const duration = pkt.duration > 0n ? rescale(pkt.duration, US, outTb) : pkt.duration;
    if (dts > pts) unsupported('mov_text packets with a dts after their pts are not implemented');
    if (lastMuxDts !== NOPTS && dts < lastMuxDts + 1n) {
      const max = lastMuxDts + 1n;
      report(`Non-monotonic DTS; previous: ${lastMuxDts}, current: ${dts}; changing to ${max}. This may result in incorrect timestamps in the output file.`);
      if (pts >= dts) pts = pts > max ? pts : max;
      dts = max;
    }
    lastMuxDts = dts;
    muxed.push({data: stringBytes(pkt.data), dts, duration});
  }
  return muxed;
}

/** The mov_text stream encoded from a second, text subtitle input for a MOV-family stream copy output. */
export interface EncodedMovText { readonly extradata: Uint8Array; readonly packets: readonly MovTextMuxPacket[] }
/**
 * Demuxes, decodes and encodes one SRT/ASS/WebVTT input file (`-f srt|ass|webvtt` optional, no other input options) to
 * mov_text as ffmpeg does for an extra subtitle input of a MOV-family output: every event goes through
 * transcode_subtitles and do_subtitle_out (no output -ss/-t), then mux_fixup_ts in the 1/1000000 stream time base.
 * Zero-size packets are kept (the muxer's check_pkt sees them).
 */
export async function encodeMovTextInput(file: ParsedCommand['inputs'][number], context: BackendContext, report: (message: string) => void): Promise<EncodedMovText> {
  let declared: Demuxer | null = null;
  for (const option of file.options) {
    if (option.name === '-f' && MOV_TEXT_SOURCE_DEMUXERS.includes(option.value ?? '')) declared = option.value as Demuxer;
    else unsupported(`Unsupported option for the text subtitle input of a MOV-family copy: ${option.name}`);
  }
  if (!file.url.startsWith('/') || file.url === '/') unsupported('Text subtitle processing requires absolute virtual paths (pipes are not virtual files)');
  const handle = await openInput(context, file.url);
  const format = declared ?? probedSubtitle(await readHead(context, handle), file.url);
  if (format === 'tty') refuseTty(file.url);
  if (format !== null && !MOV_TEXT_SOURCE_DEMUXERS.includes(format)) unsupported(`${format} inputs for the mov_text stream of a MOV-family copy are not implemented (srt, ass and webvtt are)`);
  if (format === null) unsupported(`Cannot attribute '${file.url}' to the srt, ass or webvtt demuxer`);
  const data = await readWhole(context, handle);
  let input: SubtitleInput;
  try { input = format === 'srt' ? openSrt(data) : format === 'ass' ? openAss(data) : openWebvtt(data); }
  catch (error) { if (error instanceof SubtitleDemuxError) throw new ExecutionError(error.code === 'unsupported' ? 'unsupported-command' : 'invalid-data', error.message); throw error; }
  for (const warning of input.warnings) report(warning);
  const decoder = input.format === 'srt' ? new SubripDecoder(false) : input.format === 'webvtt' ? new WebvttDecoder(false) : new AssDecoder(input.extradata ?? '');
  const encoder = new MovTextEncoder(decoder.subtitleHeader), inTb = input.timeBase, packets: OutPacket[] = [];
  for (const source of input.packets()) {
    context.signal.throwIfAborted();
    let rect: string | null;
    try {
      if (decoder instanceof SubripDecoder) rect = decoder.decode(source.data, source.position);
      else if (decoder instanceof WebvttDecoder) {
        const startMs = source.pts !== NOPTS ? rescale(source.pts, inTb, MS) : 0n;
        rect = decoder.decode(source.data, startMs, source.pts !== NOPTS ? startMs + rescale(source.duration, inTb, MS) : 0n);
      } else rect = decoder.decode(source.data);
    } catch (error) { if (error instanceof SubtitleConversionRefusal) unsupported(error.message); throw error; }
    if (rect === null) continue;
    if (!utf8Check(rect)) {
      report('Invalid UTF-8 in decoded subtitles text; maybe missing -sub_charenc option');
      report('Error decoding subtitles: Invalid data found when processing input');
      continue;
    }
    const subPts = source.pts !== NOPTS ? rescale(source.pts, inTb, US) : NOPTS;
    if (subPts === NOPTS) { report('Subtitle packets must have a pts'); continue; }
    const endDisplay = source.duration !== 0n ? BigInt.asUintN(32, rescale(source.duration, inTb, MS)) : 0n;
    let payload: string;
    try { payload = encoder.encode([rect]); }
    catch (error) { if (error instanceof SubtitleCodecError) unsupported(`Subtitle encoding failed (${error.message}): events beyond the 1 MiB encoder buffer are not implemented`); throw error; }
    packets.push({data: payload, pts: subPts, dts: subPts, duration: endDisplay * 1000n, position: null});
  }
  return {extradata: stringBytes(encoder.extradata), packets: movTextMuxFixup(packets, US, report)};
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
