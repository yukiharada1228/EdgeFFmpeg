// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg 9.0.2 fftools/cmdutils.c (parse_options/parse_option,
// "no" boolean prefixes, the "--" terminator), fftools/opt_common.c
// (opt_loglevel level names) and fftools/ffprobe.c (real_options, opt_input_file,
// opt_format, the -of name=args split); see NOTICE-FFPROBE.
import type { FormatterName, FormatterOptions } from './textformat.js';

/** A request outside the scoped subset: refused before any output. */
export class FFprobeRefusal extends Error {}

/** A Native-reproduced command-line failure: Native prints `message` at error level and exits 1. */
export class FFprobeUsageError extends Error {
  /** The AV_LOG level in effect when the reference reports the failure. */
  logLevel = 32;
  constructor(readonly nativeMessage: string) { super(nativeMessage); }
}

export interface FFprobeCommand {
  /** AV_LOG level after every -v/-loglevel: -8 quiet, 0 panic, 8 fatal, 16 error. */
  readonly logLevel: number;
  readonly showFormat: boolean;
  readonly showStreams: boolean;
  /** -show_packets (implemented for Ogg and text subtitle inputs only). */
  readonly showPackets: boolean;
  readonly formatter: FormatterName;
  readonly formatterOptions: FormatterOptions;
  readonly selectStreams: string | null;
  readonly inputFormat: string | null;
  readonly inputFilename: string | null;
  /** Demuxer private options (raw PCM sample_rate/ch_layout), in command order. */
  readonly formatOptions: ReadonlyMap<string, string>;
}

const logLevels = new Map<string, number>([['quiet', -8], ['panic', 0], ['fatal', 8], ['error', 16], ['warning', 24], ['info', 32], ['verbose', 40], ['debug', 48], ['trace', 56]]);

/** Raw PCM demuxers (libavformat/pcmdec.c PCMDEF list) handled by the probe. */
export const pcmDemuxers: ReadonlyMap<string, { readonly codec: string; readonly longName: string }> = new Map([
  ['f64be', { codec: 'pcm_f64be', longName: 'PCM 64-bit floating-point big-endian' }],
  ['f64le', { codec: 'pcm_f64le', longName: 'PCM 64-bit floating-point little-endian' }],
  ['f32be', { codec: 'pcm_f32be', longName: 'PCM 32-bit floating-point big-endian' }],
  ['f32le', { codec: 'pcm_f32le', longName: 'PCM 32-bit floating-point little-endian' }],
  ['s32be', { codec: 'pcm_s32be', longName: 'PCM signed 32-bit big-endian' }],
  ['s32le', { codec: 'pcm_s32le', longName: 'PCM signed 32-bit little-endian' }],
  ['s24be', { codec: 'pcm_s24be', longName: 'PCM signed 24-bit big-endian' }],
  ['s24le', { codec: 'pcm_s24le', longName: 'PCM signed 24-bit little-endian' }],
  ['s16be', { codec: 'pcm_s16be', longName: 'PCM signed 16-bit big-endian' }],
  ['s16le', { codec: 'pcm_s16le', longName: 'PCM signed 16-bit little-endian' }],
  ['s8', { codec: 'pcm_s8', longName: 'PCM signed 8-bit' }],
  ['u32be', { codec: 'pcm_u32be', longName: 'PCM unsigned 32-bit big-endian' }],
  ['u32le', { codec: 'pcm_u32le', longName: 'PCM unsigned 32-bit little-endian' }],
  ['u24be', { codec: 'pcm_u24be', longName: 'PCM unsigned 24-bit big-endian' }],
  ['u24le', { codec: 'pcm_u24le', longName: 'PCM unsigned 24-bit little-endian' }],
  ['u16be', { codec: 'pcm_u16be', longName: 'PCM unsigned 16-bit big-endian' }],
  ['u16le', { codec: 'pcm_u16le', longName: 'PCM unsigned 16-bit little-endian' }],
  ['u8', { codec: 'pcm_u8', longName: 'PCM unsigned 8-bit' }],
  ['alaw', { codec: 'pcm_alaw', longName: 'PCM A-law' }],
  ['mulaw', { codec: 'pcm_mulaw', longName: 'PCM mu-law' }],
]);

/** Native ffprobe options that are deliberately outside the scoped subset. */
const refused = new Map<string, string>([
  ['show_frames', 'frame listing'], ['count_frames', 'frame counting'], ['count_packets', 'packet counting'],
  ['show_entries', 'entry selection'], ['read_intervals', 'read intervals'], ['show_error', 'error sections'], ['show_data', 'data dumps'],
  ['show_data_hash', 'data hashes'], ['data_dump_format', 'data dumps'], ['show_programs', 'program sections'], ['show_chapters', 'chapter sections'],
  ['show_stream_groups', 'stream group sections'], ['show_private_data', 'private data toggling'], ['private', 'private data toggling'],
  ['show_log', 'frame logs'], ['show_program_version', 'version sections'], ['show_library_versions', 'version sections'], ['show_versions', 'version sections'],
  ['show_pixel_formats', 'pixel format sections'], ['sections', 'section listing'], ['unit', 'value units'], ['prefix', 'SI prefixes'],
  ['byte_binary_prefix', 'binary prefixes'], ['sexagesimal', 'sexagesimal times'], ['pretty', 'pretty values'], ['show_optional_fields', 'optional field selection'],
  ['analyze_frames', 'frame analysis'], ['bitexact', 'bitexact output'], ['find_stream_info', 'disabling stream analysis'], ['c', 'forced decoders'],
  ['codec', 'forced decoders'], ['o', 'output files'], ['print_filename', 'printed filename overrides'], ['report', 'report files'],
  ['L', 'informational listings'], ['h', 'help'], ['?', 'help'], ['help', 'help'], ['version', 'informational listings'], ['buildconf', 'informational listings'],
  ['formats', 'informational listings'], ['muxers', 'informational listings'], ['demuxers', 'informational listings'], ['devices', 'informational listings'],
  ['codecs', 'informational listings'], ['decoders', 'informational listings'], ['encoders', 'informational listings'], ['bsfs', 'informational listings'],
  ['protocols', 'informational listings'], ['filters', 'informational listings'], ['pix_fmts', 'informational listings'], ['layouts', 'informational listings'],
  ['sample_fmts', 'informational listings'], ['dispositions', 'informational listings'], ['colors', 'informational listings'], ['max_alloc', 'allocation limits'],
  ['cpuflags', 'CPU flag overrides'], ['cpucount', 'CPU count overrides'], ['sources', 'informational listings'], ['sinks', 'informational listings'],
]);

/** Text formatters Native knows but this port does not reproduce. */
const knownFormatters = ['compact', 'csv', 'flat', 'ini', 'xml', 'mermaid', 'mermaidhtml'];

function parseFormatterArgs(name: FormatterName, args: string | null): FormatterOptions {
  if (args === null || args === '') return {};
  const allowed: Record<string, keyof FormatterOptions> = name === 'json' ? { compact: 'compact', c: 'compact' } : { noprint_wrappers: 'noprintWrappers', nw: 'noprintWrappers', nokey: 'nokey', nk: 'nokey' };
  const options: Record<string, boolean> = {};
  for (const pair of args.split(':')) {
    const separator = pair.indexOf('=');
    const key = separator < 0 ? pair : pair.slice(0, separator), value = separator < 0 ? null : pair.slice(separator + 1);
    const field = allowed[key];
    if (!field || (value !== '0' && value !== '1')) throw new FFprobeRefusal(`Unsupported ${name} writer option '${pair}': only ${Object.keys(allowed).join('/')} with 0 or 1 are supported`);
    options[field] = value === '1';
  }
  return options;
}

/** -of/-print_format/-output_format: av_strtok on '=' then avtext_get_formatter_by_name. */
function parseFormatter(value: string): { readonly name: FormatterName; readonly options: FormatterOptions } {
  // av_strtok(output_format, "=", &buf): leading delimiters are skipped, the rest after the next '=' is the argument string.
  const start = value.search(/[^=]/);
  if (start < 0) throw new FFprobeUsageError('No name specified for the output format');
  const end = value.indexOf('=', start);
  const name = end < 0 ? value.slice(start) : value.slice(start, end), args = end < 0 ? null : value.slice(end + 1);
  if (name === 'default' || name === 'json') return { name, options: parseFormatterArgs(name, args) };
  if (knownFormatters.includes(name)) throw new FFprobeRefusal(`Unsupported ffprobe writer '${name}': only default and json are implemented`);
  throw new FFprobeUsageError(`Unknown output format with name '${name}'`);
}

function parseLogLevel(value: string): number {
  if (/^[+-]?(repeat|level|time|datetime)/.test(value)) throw new FFprobeRefusal(`Unsupported log flags in '${value}': only plain error-or-quieter levels are supported`);
  const named = logLevels.get(value);
  const level = named ?? (/^-?\d+$/.test(value) ? Number(value) : NaN);
  if (Number.isNaN(level)) throw new FFprobeRefusal(`Unsupported log level '${value}'`);
  return level;
}

/** parse_loglevel: the first -loglevel, else the first -v, applied before parse_options runs. */
function initialLogLevel(argv: readonly string[]): number {
  let index = argv.indexOf('-loglevel');
  if (index < 0) index = argv.indexOf('-v');
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (value === undefined) return 32;
  const level = logLevels.get(value) ?? (/^-?\d+$/.test(value) ? Number(value) : NaN);
  return Number.isNaN(level) ? 32 : level;
}

export function parseFFprobeArgv(argv: readonly string[]): FFprobeCommand {
  let logLevel = initialLogLevel(argv);
  try { return parseWithLevel(argv, level => { logLevel = level; }); }
  catch (error) { if (error instanceof FFprobeUsageError) error.logLevel = logLevel; throw error; }
}

const streamSpecifier = /^(?:0|[1-9]\d*|[avsdtV](?::(?:0|[1-9]\d*))?)$/;

function parseWithLevel(argv: readonly string[], setLevel: (level: number) => void): FFprobeCommand {
  let logLevel = 32, showFormat = false, showStreams = false, showPackets = false, formatter: FormatterName = 'default', formatterOptions: FormatterOptions = {};
  let formatterValue: string | null = null, selectStreams: string | null = null, inputFormat: string | null = null, inputFilename: string | null = null;
  const formatOptions = new Map<string, string>();
  const setInput = (url: string): void => {
    if (inputFilename !== null) throw new FFprobeUsageError(`Argument '${url}' provided as input filename, but '${inputFilename}' was already specified.`);
    if (url === '-') throw new FFprobeRefusal('Standard input (fd:) is not supported; name a file in the virtual filesystem');
    inputFilename = url;
  };
  let handleOptions = true;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!(handleOptions && token.startsWith('-') && token.length > 1)) { setInput(token); continue; }
    if (token === '--') { handleOptions = false; continue; }
    const name = token.slice(1), arg = argv[i + 1];
    if (name.includes(':')) throw new FFprobeRefusal(`Unsupported option '${token}': stream-specifier suffixes are not supported`);
    const needArg = (): string => {
      if (arg === undefined) throw new FFprobeUsageError(`Missing argument for option '${name}'`);
      i++;
      return arg;
    };
    switch (name) {
      case 'v': case 'loglevel': logLevel = parseLogLevel(needArg()); setLevel(logLevel); break;
      case 'hide_banner': case 'nohide_banner': break;
      case 'show_format': showFormat = true; break;
      case 'show_streams': showStreams = true; break;
      case 'show_packets': showPackets = true; break;
      case 'of': case 'print_format': case 'output_format': formatterValue = needArg(); break;
      case 'select_streams': {
        const value = needArg();
        if (!streamSpecifier.test(value)) throw new FFprobeRefusal(`Unsupported stream specifier '${value}': only N, a, v, s, d, t, V and type:N are supported`);
        selectStreams = value;
        break;
      }
      case 'i': setInput(needArg()); break;
      case 'f': {
        const value = needArg();
        if (!['wav', 'flac', 'matroska', 'mov', 'mp4', 'mpegts', 'mp3', 'srt', 'ass', 'webvtt', 'microdvd', 'mpl2', 'lrc', 'ogg', 'image2', 'h264', 'yuv4mpegpipe'].includes(value) && !pcmDemuxers.has(value)) throw new FFprobeRefusal(`Unsupported input format '${value}': only wav, flac, matroska, mov/mp4, mpegts, mp3, srt, ass, webvtt, microdvd, mpl2, lrc, ogg, image2, h264, yuv4mpegpipe and raw PCM (${[...pcmDemuxers.keys()].join(', ')}) can be forced`);
        inputFormat = value;
        break;
      }
      case 'sample_rate': case 'ch_layout': formatOptions.set(name, needArg()); break;
      // image2 demuxer AVOptions (img2dec.c ff_img_options) and the raw video demuxers' framerate; refused at probe time when
      // the input is neither image2 nor (for -framerate) raw H.264.
      case 'framerate': case 'loop': case 'start_number': case 'start_number_range': case 'pattern_type': formatOptions.set(name, needArg()); break;
      default: {
        const base = name.startsWith('no') && refused.has(name.slice(2)) ? name.slice(2) : name;
        const reason = refused.get(base);
        throw new FFprobeRefusal(reason ? `Unsupported ffprobe option '-${name}': ${reason} is not implemented in the ffprobe port` : `Unsupported ffprobe option '-${name}'`);
      }
    }
  }
  // main() resolves the writer only after parse_options has consumed every argument.
  if (formatterValue !== null) { const parsed = parseFormatter(formatterValue); formatter = parsed.name; formatterOptions = parsed.options; }
  if (logLevel > 16) throw new FFprobeRefusal('Only -v error, fatal, panic or quiet (or numeric levels up to 16) are supported: Native banner, stream dump and warnings on stderr are not reproduced');
  const keys = [...formatOptions.keys()];
  const pcmOptions = keys.some(name => ['sample_rate', 'ch_layout'].includes(name)), image2Options = keys.some(name => !['sample_rate', 'ch_layout', 'framerate'].includes(name));
  if (pcmOptions && (inputFormat === null || !pcmDemuxers.has(inputFormat))) throw new FFprobeRefusal('-sample_rate and -ch_layout are supported only with a forced raw PCM input format (-f s16le etc.)');
  if (image2Options && (pcmOptions || (inputFormat !== null && inputFormat !== 'image2'))) throw new FFprobeRefusal('-loop, -start_number, -start_number_range and -pattern_type are supported only for image2 inputs');
  if (formatOptions.has('framerate') && (pcmOptions || (inputFormat !== null && inputFormat !== 'image2' && inputFormat !== 'h264'))) throw new FFprobeRefusal('-framerate is supported only for image2 or raw H.264 input (-f image2, -f h264 or a probed image2/h264 input)');
  return { logLevel, showFormat, showStreams, showPackets, formatter, formatterOptions, selectStreams, inputFormat, inputFilename, formatOptions };
}
