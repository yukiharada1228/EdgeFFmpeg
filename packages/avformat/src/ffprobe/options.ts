// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg 9.0.2 fftools/cmdutils.c (parse_options/parse_option,
// "no" boolean prefixes, the "--" terminator), fftools/opt_common.c
// (opt_loglevel level names) and fftools/ffprobe.c (real_options, opt_input_file,
// opt_format, opt_show_entries, the opt_show_* section options, the -of name=args
// split and the SET_DO_SHOW pass of main); see NOTICE-FFPROBE.
import { FORMATTER_NAMES, FormatterOpenError, FormatterOptionUnsupported, parseFormatterOptions } from './textformat.js';
import type { FormatterName, FormatterOptions } from './textformat.js';
import { EntrySelections, parseShowEntries, showFlags } from './sections.js';
import type { ShowFlags } from './sections.js';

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
  /** do_show_format, from -show_format or -show_entries. */
  readonly showFormat: boolean;
  /** do_show_streams, from -show_streams or -show_entries. */
  readonly showStreams: boolean;
  /** do_show_packets (implemented for Ogg, text subtitle and raw H.264 inputs only). */
  readonly showPackets: boolean;
  /** Every do_show_* flag main derives from the section selections. */
  readonly show: ShowFlags;
  /** selected_entries: which keys of which sections print. */
  readonly selections: EntrySelections;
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
  ['read_intervals', 'read intervals'], ['show_error', 'error sections'], ['show_data', 'data dumps'],
  ['show_data_hash', 'data hashes'], ['data_dump_format', 'data dumps'], ['show_chapters', 'chapter sections'],
  ['show_private_data', 'private data toggling'], ['private', 'private data toggling'],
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

/** C strings of the command line: the UTF-8 bytes of each argument, one byte per UTF-16 code unit. */
const byteString = (text: string): string => String.fromCharCode(...new TextEncoder().encode(text));

/** -of/-print_format/-output_format: av_strtok on '=', avtext_get_formatter_by_name, then avtext_context_open's options. */
function parseFormatter(value: string): { readonly name: FormatterName; readonly options: FormatterOptions } {
  // av_strtok(output_format, "=", &buf): leading delimiters are skipped, the rest after the next '=' is the argument string.
  const start = value.search(/[^=]/);
  if (start < 0) throw new FFprobeUsageError('No name specified for the output format');
  const end = value.indexOf('=', start);
  const name = end < 0 ? value.slice(start) : value.slice(start, end), args = end < 0 ? null : value.slice(end + 1);
  const formatter = FORMATTER_NAMES.find(candidate => candidate === name);
  if (formatter === undefined) {
    if (name === 'mermaid' || name === 'mermaidhtml') throw new FFprobeRefusal(`Unsupported ffprobe writer '${name}': only ${FORMATTER_NAMES.join(', ')} are implemented`);
    throw new FFprobeUsageError(`Unknown output format with name '${byteString(name)}'`);
  }
  try { return { name: formatter, options: parseFormatterOptions(formatter, args === null ? null : byteString(args)) }; }
  catch (error) {
    if (error instanceof FormatterOpenError) throw new FFprobeUsageError(error.lines.join('\n'));
    if (error instanceof FormatterOptionUnsupported) throw new FFprobeRefusal(error.message);
    throw error;
  }
}

/** do_show_* flags for sections the port does not print: refused before any output. */
const unsupportedSections: readonly (readonly [keyof ShowFlags, string])[] = [
  ['frames', 'frame listing (-show_frames, or -show_entries naming frame, subtitle or tags sections)'],
  ['chapters', 'chapter sections (-show_chapters, or -show_entries naming chapter or tags sections)'],
  ['error', 'error sections'], ['programVersion', 'version sections'], ['libraryVersions', 'version sections'], ['pixelFormats', 'pixel format sections'],
];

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
  let logLevel = 32, formatter: FormatterName = 'default', formatterOptions: FormatterOptions = {};
  const selections = new EntrySelections();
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
      // DEFINE_OPT_SHOW_SECTION: every entry of the section and of its children, at this point of the command line.
      case 'show_format': selections.mark('FORMAT', true, null); break;
      case 'show_streams': selections.mark('STREAMS', true, null); break;
      case 'show_packets': selections.mark('PACKETS', true, null); break;
      case 'show_programs': selections.mark('PROGRAMS', true, null); break;
      case 'show_stream_groups': selections.mark('STREAM_GROUPS', true, null); break;
      case 'show_entries': {
        const value = needArg(), unmatched = parseShowEntries(selections, byteString(value));
        if (unmatched !== null) throw new FFprobeUsageError(`No match for section '${unmatched}'\nFailed to set value '${byteString(value)}' for option '${name}': Invalid argument`);
        break;
      }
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
        if (!['wav', 'flac', 'matroska', 'mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2', 'mpegts', 'mp3', 'srt', 'ass', 'webvtt', 'microdvd', 'mpl2', 'lrc', 'sami', 'subviewer', 'subviewer1', 'vplayer', 'realtext', 'jacosub', 'stl', 'pjs', 'mpsub', 'aqtitle', 'ogg', 'image2', 'h264', 'hevc', 'yuv4mpegpipe', 'ape', 'caf'].includes(value) && !pcmDemuxers.has(value)) throw new FFprobeRefusal(`Unsupported input format '${value}': only wav, flac, matroska, mov/mp4/m4a/3gp/3g2/mj2, mpegts, mp3, srt, ass, webvtt, microdvd, mpl2, lrc, sami, subviewer, subviewer1, vplayer, realtext, jacosub, stl, pjs, mpsub, aqtitle, ogg, image2, h264, hevc, yuv4mpegpipe, ape, caf and raw PCM (${[...pcmDemuxers.keys()].join(', ')}) can be forced`);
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
  const show = showFlags(selections);
  for (const [flag, reason] of unsupportedSections) if (show[flag]) throw new FFprobeRefusal(`Unsupported ffprobe request, not implemented in the ffprobe port: ${reason}`);
  const keys = [...formatOptions.keys()];
  const pcmOptions = keys.some(name => ['sample_rate', 'ch_layout'].includes(name)), image2Options = keys.some(name => !['sample_rate', 'ch_layout', 'framerate'].includes(name));
  if (pcmOptions && (inputFormat === null || !pcmDemuxers.has(inputFormat))) throw new FFprobeRefusal('-sample_rate and -ch_layout are supported only with a forced raw PCM input format (-f s16le etc.)');
  if (image2Options && (pcmOptions || (inputFormat !== null && inputFormat !== 'image2'))) throw new FFprobeRefusal('-loop, -start_number, -start_number_range and -pattern_type are supported only for image2 inputs');
  if (formatOptions.has('framerate') && (pcmOptions || (inputFormat !== null && inputFormat !== 'image2' && inputFormat !== 'h264' && inputFormat !== 'hevc'))) throw new FFprobeRefusal('-framerate is supported only for image2, raw H.264 or raw HEVC input (-f image2, -f h264, -f hevc or a probed image2/h264/hevc input)');
  return { logLevel, showFormat: show.format, showStreams: show.streams, showPackets: show.packets, show, selections, formatter, formatterOptions, selectStreams, inputFormat, inputFilename, formatOptions };
}
