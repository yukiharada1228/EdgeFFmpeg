// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg 9.0.2 fftools/ffprobe.c (main, probe_file's section order,
// open_input_file's error reporting) and libavformat/avformat.c
// (avformat_match_stream_specifier for type/index specifiers); see NOTICE-FFPROBE.
import { InputNotFoundError, InputReadError, PathNotDirectoryError, PermissionDeniedError } from '@edge-ffmpeg/core';
import type { ReadHandle, VirtualFileSystem } from '@edge-ffmpeg/core';
import { flacProbeScore, probeFlac } from './flac.js';
import { ProbeInvalidData, ProbeReader, utf8ByteString } from './io.js';
import { FFprobeRefusal, FFprobeUsageError, parseFFprobeArgv, pcmDemuxers } from './options.js';
import type { FFprobeCommand } from './options.js';
import { probeRawPcm } from './raw-pcm.js';
import { probeMatroska } from './matroska.js';
import { matroskaProbeScore } from '@edge-ffmpeg/containers';
import { sections, showFormat, showPackets, showPrograms, showStreamGroups, showStreams } from './show.js';
import type { ShowGates } from './show.js';
import { probeOgg } from './ogg.js';
import { oggProbeScore } from '@edge-ffmpeg/containers';
import { TextFormatContext } from './textformat.js';
import { probeWav, wavProbeScore } from './wav.js';
import { movProbeScore, probeMp4 } from './mp4.js';
import { probeMpegTs } from './mpegts.js';
import { h264ProbeFramerate, probeH264Raw } from './h264.js';
import { probeH264RawInput } from '../h264-raw-input.js';
import { probeHevcRaw } from './hevc.js';
import { probeHevcRawInput } from '../hevc-raw-input.js';
import { probeMp3File } from './mp3.js';
import { probeSubtitles } from './subtitles.js';
import type { ProbedSubtitleFormat } from './subtitles.js';
import { LEGACY_TEXT_SUBTITLE_FORMATS, probeTextSubtitleWindow } from '@edge-ffmpeg/containers';
import { probeMpegTsInput } from '../mpegts-input-cli.js';
import { probeMp3 } from '@edge-ffmpeg/containers';
import { image2UnopenedProbeScore } from '@edge-ffmpeg/containers';
import type { ExpressionNumericProfile } from '@edge-ffmpeg/avutil';
import { probeImage2 } from './image2.js';
import { probeYuv4mpeg } from './yuv4mpeg.js';
import { probeApe } from './ape.js';
import { probeCaf } from './caf.js';
import { cafProbeScore } from '@edge-ffmpeg/containers';
import { apeProbeScore } from '@edge-ffmpeg/containers';
import { yuv4mpegProbe } from '@edge-ffmpeg/containers';
import type { ProbedFile } from './wav.js';

/** -show_packets reads packets through the srt/ass/webvtt and ogg demuxer ports only; other inputs are refused before any output. */
const SHOW_PACKETS_SCOPE = '-show_packets is implemented for Ogg and text subtitle (SRT/ASS/WebVTT/MicroDVD/MPL2/LRC/SAMI/SubViewer/VPlayer/RealText/JACOsub/STL/PJS/MPSub/AQTitle) inputs only';
const TEXT_SUBTITLE_FORMATS: readonly string[] = ['srt', 'ass', 'webvtt', 'microdvd', 'mpl2', 'lrc', ...LEGACY_TEXT_SUBTITLE_FORMATS];
/**
 * The text subtitle probes of the first 2048 bytes (av_probe_input_format3 over them: the unique best score), when it
 * beats AVPROBE_SCORE_RETRY.
 */
function textSubtitleProbe(head: Uint8Array, url: string): {readonly format: ProbedSubtitleFormat; readonly score: number} | null {
  const probed = probeTextSubtitleWindow(head, url);
  if (probed?.format === 'tty' && probed.score > 25) throw new FFprobeRefusal(`'${url}' is plain ASCII text over 400 bytes with a tty extension, which Native reads with the tty (ANSI art) demuxer; that demuxer is not implemented (declare the subtitle format with -f)`);
  return probed && probed.format !== null && probed.format !== 'tty' && probed.score > 25 ? {format: probed.format, score: probed.score} : null;
}

export interface FFprobeOptions {
  readonly filesystem: VirtualFileSystem;
  /** Largest single readAt request (default 65536). */
  readonly maxReadBytes?: number;
  /** Total bytes the probe may read from the input (default 64 MiB). */
  readonly maxProbeBytes?: number;
  /** The reference whose option-expression arithmetic image2 demuxer options follow (default darwin-arm64). */
  readonly numericProfile?: ExpressionNumericProfile;
}

export interface FFprobeResult {
  readonly exitCode: number;
  /** Exact stdout bytes. */
  readonly stdout: Uint8Array;
  /** Native stderr text at the requested (error-or-quieter) log level. */
  readonly stderr: string;
  /** Set for refusals (code 'unsupported-command') and reproduced failures. */
  readonly error?: FFprobeError;
}

export class FFprobeError extends Error {
  constructor(readonly code: 'unsupported-command' | 'invalid-arguments' | 'input-error' | 'invalid-data' | 'cancelled' | 'execution-failed', message: string) { super(message); }
}

const bytesOf = (byteString: string): Uint8Array => Uint8Array.from(byteString, character => character.charCodeAt(0));

/** av_probe_input_format restricted to the probes reproduced here; refuses anything it cannot attribute. */
function detectFormat(head: Uint8Array): 'wav' | 'flac' | null {
  if (wavProbeScore(head) === 99) {
    // act_probe returns AVPROBE_SCORE_MAX for this zero-padded RIFF/WAVE shape and would win.
    const act = head.length >= 512 && head[16] === 16 && head[17] === 0 && head[18] === 0 && head[19] === 0 && head.subarray(44, 256).every(value => value === 0) && head[256] === 0x84 && head.subarray(264, 512).every(value => value === 0);
    if (act) throw new FFprobeRefusal('Input matches both the ACT and WAV probes; ACT is not supported by the ffprobe port');
    return 'wav';
  }
  if (flacProbeScore(head) === 100) return 'flac';
  return null;
}

const ascii = (bytes: Uint8Array, start: number, end: number): string => String.fromCharCode(...bytes.subarray(start, end));
/** Inputs the ffmpeg side handles but whose ffprobe fields are not reproduced yet: named refusals. */
function unsupportedContainer(head: Uint8Array): string | null {
  if (head.length >= 8 && ascii(head, 1, 4) === 'PNG') return 'PNG image pipes are not supported by the ffprobe port (the pinned main reference build has no PNG decoder)';
  if ((head.length >= 2 && ascii(head, 0, 2) === 'BM') || (head.length >= 4 && ascii(head, 0, 4) === 'qoif') || (head.length >= 2 && /^P[1-7]$/.test(ascii(head, 0, 2))))
    return 'Image pipes (bmp_pipe, qoi_pipe, pbm_pipe and friends) are not supported by the ffprobe port: image2pipe probe scoring and decoder-derived video fields are not ported yet';
  return null;
}

/** avformat_match_stream_specifier for "N", "a"/"v"/"s"/"d"/"t"/"V" and "type:N"; others are refused. */
function matchStreams(specifier: string, streams: readonly ProbedFile['streams'][number][]): boolean[] {
  const typed = /^([avsdtV])(?::(\d+))?$/.exec(specifier), indexed = /^\d+$/.test(specifier);
  if (indexed) return streams.map(stream => BigInt(stream.index) === BigInt(specifier));
  const type = typed![1]!, wanted = typed![2] === undefined ? null : Number(typed![2]);
  let ordinal = 0;
  return streams.map(stream => {
    const matches = (type === 'a' && stream.codecType === 'audio') || ((type === 'v' || type === 'V') && stream.codecType === 'video') || (type === 's' && stream.codecType === 'subtitle');
    if (!matches) return false;
    if (wanted === null) return true;
    return ordinal++ === wanted;
  });
}

async function openInput(filesystem: VirtualFileSystem, url: string): Promise<ReadHandle> {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) && !url.startsWith('file:')) throw new FFprobeRefusal(`Unsupported input protocol in '${url}': only plain virtual file paths are supported`);
  if (url.startsWith('file:')) throw new FFprobeRefusal(`Unsupported input URL '${url}': use a plain virtual file path`);
  // A relative name resolves against the virtual root, the equivalent of Native's working directory.
  const path = url.startsWith('/') ? url : '/' + url;
  const handle = await filesystem.openRead(path);
  await handle.probeRead?.();
  return handle;
}

function inputErrorText(error: unknown): string | null {
  if (error instanceof InputNotFoundError) return 'No such file or directory';
  if (error instanceof PermissionDeniedError) return 'Permission denied';
  if (error instanceof PathNotDirectoryError) return 'Not a directory';
  if (error instanceof InputReadError && error.message === 'Is a directory') return 'Is a directory';
  return null;
}

export class FFprobe {
  readonly #filesystem: VirtualFileSystem;
  readonly #maxReadBytes: number;
  readonly #maxProbeBytes: number;
  readonly #numericProfile: ExpressionNumericProfile;
  constructor(options: FFprobeOptions) {
    this.#numericProfile = options.numericProfile ?? 'darwin-arm64';
    this.#filesystem = options.filesystem;
    this.#maxReadBytes = options.maxReadBytes ?? 65536;
    this.#maxProbeBytes = options.maxProbeBytes ?? 64 * 1024 * 1024;
    for (const limit of [this.#maxReadBytes, this.#maxProbeBytes]) if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid ffprobe read limit');
  }

  /** Runs one ffprobe command. Cancellation resolves with exit status 1 and error code 'cancelled', like FFmpeg#exec. */
  async exec(argv: readonly string[], options: { readonly signal?: AbortSignal } = {}): Promise<FFprobeResult> {
    try { return await this.#exec(argv, options.signal); }
    catch (error) {
      const message = (value: unknown): string => value instanceof Error ? value.message : String(value);
      if (options.signal?.aborted) return { exitCode: 1, stdout: new Uint8Array(), stderr: '', error: new FFprobeError('cancelled', message(options.signal.reason)) };
      // Adapter or programming failures outside the reproduced error set: no stdout, the reason on stderr.
      return { exitCode: 1, stdout: new Uint8Array(), stderr: message(error) + '\n', error: new FFprobeError('execution-failed', message(error)) };
    }
  }

  async #exec(argv: readonly string[], signal: AbortSignal | undefined): Promise<FFprobeResult> {
    let command: FFprobeCommand;
    try {
      signal?.throwIfAborted();
      command = parseFFprobeArgv(argv);
    } catch (error) {
      if (error instanceof FFprobeRefusal) return { exitCode: 1, stdout: new Uint8Array(), stderr: error.message + '\n', error: new FFprobeError('unsupported-command', error.message) };
      if (error instanceof FFprobeUsageError) {
        return { exitCode: 1, stdout: new Uint8Array(), stderr: error.logLevel >= 16 ? error.nativeMessage + '\n' : '', error: new FFprobeError('invalid-arguments', error.message) };
      }
      throw error;
    }
    const errors: string[] = [];
    const logError = (message: string): void => { if (command.logLevel >= 16) errors.push(message + '\n'); };
    const context = new TextFormatContext(command.formatter, command.formatterOptions, -1, () => {}, (section, key) => command.selections.isKeySelected(section, key));
    const gates: ShowGates = { streamDisposition: command.show.streamDisposition, streamTags: command.show.streamTags, formatTags: command.show.formatTags, packetTags: command.show.packetTags, programTags: command.show.programTags };
    let probed: ProbedFile | null = null, failure: FFprobeError | undefined;
    // Probe before writing: a refusal must not leave partial Native-looking output.
    if (command.inputFilename !== null) {
      const url = command.inputFilename;
      try {
        probed = await this.#probe(command, url, signal);
        if (command.showPackets && !('packets' in probed)) throw new FFprobeRefusal(SHOW_PACKETS_SCOPE);
        if (command.show.programs && probed.format.nbPrograms) {
          // -show_programs, or -show_entries naming a program section (stream, disposition and tags also name the program stream sections).
          if (!probed.programs) throw new FFprobeRefusal(`Program sections of ${probed.format.formatName} inputs are not implemented in the ffprobe port`);
          if (command.show.programTags) throw new FFprobeRefusal('Program tags (the MPEG-TS SDT service_name/service_provider) are not implemented in the ffprobe port; select program entries with -show_entries program=... instead');
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof FFprobeRefusal) return { exitCode: 1, stdout: new Uint8Array(), stderr: error.message + '\n', error: new FFprobeError('unsupported-command', error.message) };
        const text = error instanceof ProbeInvalidData ? error.text : inputErrorText(error);
        if (text === null) throw error;
        // Native prints the demuxer context's heap address; the port has none and prints 0x0.
        if (error instanceof ProbeInvalidData && error.log !== null) logError(`[${error.demuxer} @ 0x0] ${error.log}`);
        logError(`${url}: ${text}`);
        failure = new FFprobeError(error instanceof ProbeInvalidData ? 'invalid-data' : 'input-error', `${url}: ${text}`);
      }
    }
    const selected = probed ? (command.selectStreams === null ? probed.streams.map(() => true) : matchStreams(command.selectStreams, probed.streams)) : [];
    context.sectionHeader(sections.root);
    if (command.inputFilename === null) {
      logError('You have to specify one input file.');
      logError("Use -h to get full help or, even better, run 'man ffprobe'.");
      failure = new FFprobeError('invalid-arguments', 'You have to specify one input file.');
    } else if (probed) {
      // read_packets: every packet in demuxing order, printed when its stream is selected; nb_read_packets counts them.
      const packetRows = probed.packets ?? [];
      if (command.showPackets) showPackets(context, packetRows, probed.streams, selected, gates);
      const streams = command.showPackets ? probed.streams.map((stream, i) => selected[i] ? { ...stream, readPackets: BigInt(packetRows.filter(row => row.streamIndex === stream.index).length) } : stream) : probed.streams;
      if (command.show.programs) showPrograms(context, probed.format.nbPrograms ? probed.programs! : [], streams, selected, gates);
      if (command.show.streamGroups) showStreamGroups(context);
      if (command.showStreams) showStreams(context, streams, selected, gates);
      if (command.showFormat) showFormat(context, { ...probed.format, filename: utf8ByteString(command.inputFilename) }, gates);
    }
    context.sectionFooter();
    return { exitCode: failure ? 1 : 0, stdout: bytesOf(context.output()), stderr: errors.join(''), ...(failure ? { error: failure } : {}) };
  }

  async #probe(command: FFprobeCommand, url: string, signal: AbortSignal | undefined): Promise<ProbedFile> {
    // image2 (AVFMT_NOFILE) is selected before any file is opened: -f image2, or img_read_probe's score above
    // AVPROBE_SCORE_RETRY for a numbered pattern (or glob characters) with an image extension.
    const unopened = command.inputFormat === null ? image2UnopenedProbeScore(url) : 0;
    if (command.inputFormat === 'image2' || unopened > 25) {
      if (command.showPackets) throw new FFprobeRefusal(SHOW_PACKETS_SCOPE);
      return probeImage2(this.#filesystem, { url, probeScore: command.inputFormat === 'image2' ? 25 : unopened, options: command.formatOptions, numericProfile: this.#numericProfile, maxReadBytes: this.#maxReadBytes, maxProbeBytes: this.#maxProbeBytes, signal });
    }
    if ([...command.formatOptions.keys()].some(name => name !== 'sample_rate' && name !== 'ch_layout' && name !== 'framerate')) throw new FFprobeRefusal('-loop, -start_number, -start_number_range and -pattern_type are supported only for image2 inputs');
    const handle = await openInput(this.#filesystem, url);
    const reader = new ProbeReader(handle, this.#maxReadBytes, this.#maxProbeBytes, signal);
    const forced = command.inputFormat;
    if (command.showPackets && !TEXT_SUBTITLE_FORMATS.includes(forced ?? '') && forced !== 'ogg' && forced !== 'h264' && forced !== 'hevc') {
      const head = forced === null ? await reader.read(0n, 2048) : new Uint8Array();
      if (textSubtitleProbe(head, url) === null && oggProbeScore(head) !== 100 && (forced !== null || !await this.#h264Score(reader, signal) && !await this.#hevcScore(reader, signal))) throw new FFprobeRefusal(SHOW_PACKETS_SCOPE);
    }
    return this.#probeFormat(command, reader, handle, forced, url, signal);
  }

  /** av_probe_input_buffer2 with the h264 probe alone (0 or AVPROBE_SCORE_EXTENSION + 1). */
  async #h264Score(reader: ProbeReader, signal: AbortSignal | undefined): Promise<number> {
    const view: ReadHandle = { size: reader.size, readAt: (offset, length) => reader.read(offset, length) };
    return probeH264RawInput(view, signal ?? new AbortController().signal, this.#maxReadBytes);
  }

  /** av_probe_input_buffer2 with the hevc probe alone (0 or AVPROBE_SCORE_EXTENSION + 1). */
  async #hevcScore(reader: ProbeReader, signal: AbortSignal | undefined): Promise<number> {
    const view: ReadHandle = { size: reader.size, readAt: (offset, length) => reader.read(offset, length) };
    return probeHevcRawInput(view, signal ?? new AbortController().signal, this.#maxReadBytes);
  }

  async #probeFormat(command: FFprobeCommand, reader: ProbeReader, handle: ReadHandle, forced: string | null, url: string, signal: AbortSignal | undefined): Promise<ProbedFile> {
    const probed = await this.#detect(command, reader, handle, forced, url, signal);
    // The raw demuxers' framerate AVOption: another demuxer would leave it unconsumed, which is not reproduced.
    if (command.formatOptions.has('framerate') && probed.format.formatName !== 'h264' && probed.format.formatName !== 'hevc') throw new FFprobeRefusal('-framerate is supported only for image2, raw H.264 or raw HEVC input (-f image2, -f h264, -f hevc or a probed image2/h264/hevc input)');
    return probed;
  }

  async #detect(command: FFprobeCommand, reader: ProbeReader, handle: ReadHandle, forced: string | null, url: string, signal: AbortSignal | undefined): Promise<ProbedFile> {
    const framerateOption = command.formatOptions.get('framerate');
    if (forced === 'h264') return probeH264Raw(reader, 0, h264ProbeFramerate(framerateOption), command.showPackets);
    if (forced === 'hevc') return probeHevcRaw(reader, 0, h264ProbeFramerate(framerateOption), command.showPackets);
    if (forced !== null && TEXT_SUBTITLE_FORMATS.includes(forced)) return probeSubtitles(reader, forced as ProbedSubtitleFormat, 0, command.showPackets);
    if (forced !== null && pcmDemuxers.has(forced)) return probeRawPcm(reader, forced, command.formatOptions);
    if (forced === 'wav') return probeWav(reader, 0);
    if (forced === 'flac') return probeFlac(reader, 0);
    if (forced === 'matroska') return probeMatroska(reader, 0);
    // mov, mp4, m4a, 3gp, 3g2 and mj2 all name the one mov demuxer (format_name "mov,mp4,m4a,3gp,3g2,mj2").
    if (forced === 'mov' || forced === 'mp4' || forced === 'm4a' || forced === '3gp' || forced === '3g2' || forced === 'mj2') return probeMp4(reader, 0);
    if (forced === 'mpegts') return probeMpegTs(reader, 0);
    if (forced === 'mp3') return probeMp3File(reader, url, 0);
    if (forced === 'ogg') return probeOgg(reader, 0);
    if (forced === 'yuv4mpegpipe') return probeYuv4mpeg(reader, 0);
    if (forced === 'ape') return probeApe(reader, 0);
    if (forced === 'caf') return probeCaf(reader, 0);
    if (handle.size === 0n) throw new ProbeInvalidData(null);
    const head = await reader.read(0n, 2048);
    // The srt, ass, webvtt, microdvd, mpl2, sami, vplayer, stl and pjs probes return AVPROBE_SCORE_MAX on their text
    // signatures, which no other reproduced probe reaches; lrc_probe's 50/40, jacosub's 51 and the 50/33/16 of subviewer,
    // subviewer1, realtext, mpsub and aqtitle need plain text lines that none of the binary container probes matches.
    const text = textSubtitleProbe(head, url);
    if (text) return probeSubtitles(reader, text.format, text.score, command.showPackets);
    // ogg_probe: AVPROBE_SCORE_MAX for "OggS" and a version byte up to 7; no other reproduced probe matches that head.
    if (oggProbeScore(head) === 100) return probeOgg(reader, 100);
    // yuv4_probe: AVPROBE_SCORE_MAX for the "YUV4MPEG2" magic, which no other reproduced probe matches.
    if (yuv4mpegProbe(head) === 100) return probeYuv4mpeg(reader, 100);
    // ape_probe: AVPROBE_SCORE_MAX for "MAC " with a supported file version, which no other reproduced probe matches;
    // the score 25 of other versions leaves the pick to probes that are not ported.
    // read_probe of caf: AVPROBE_SCORE_MAX for 'caff', version 1 and a 32-byte desc chunk, which no other reproduced probe matches.
    if (cafProbeScore(head) === 100) return probeCaf(reader, 100);
    const ape = apeProbeScore(head);
    if (ape === 100) return probeApe(reader, 100);
    if (ape > 0) throw new FFprobeRefusal('Monkey\'s Audio input with an unsupported file version (ape_probe score 25) is not supported by the ffprobe port');
    // av_probe_input_buffer2 skips a leading ID3v2 tag: a Monkey's Audio stream after one is not attributed to mp3.
    if (head.length >= 10 && head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33 && !((head[6]! | head[7]! | head[8]! | head[9]!) & 0x80)) {
      const after = BigInt(((head[6]! << 21) | (head[7]! << 14) | (head[8]! << 7) | head[9]!) + 10 + (head[5]! & 0x10 ? 10 : 0));
      if (apeProbeScore(await reader.read(after, 6)) > 0) throw new FFprobeRefusal('Monkey\'s Audio input with a leading ID3v2 tag is not supported by the ffprobe port');
    }
    const detected = detectFormat(head);
    if (detected === 'wav') return probeWav(reader, 99);
    if (detected === 'flac') return probeFlac(reader, 100);
    // matroska_probe: 100 for an EBML header naming matroska or webm within the probe buffer; 50 (an unknown DocType) is not attributed.
    const matroska = matroskaProbeScore(head);
    if (matroska === 100) return probeMatroska(reader, 100);
    if (matroska === 50) throw new FFprobeRefusal('EBML input with an unknown DocType is not supported by the ffprobe port');
    // mov_probe: AVPROBE_SCORE_MAX for ftyp/moov/mdat headers (95 for free/wide/junk), which no other reproduced probe reaches on such data.
    const mov = movProbeScore(head);
    if (mov >= 95) return probeMp4(reader, mov);
    if (mov > 25) throw new FFprobeRefusal(`MP4/MOV detected only with the probe score ${mov}; Native probing against other formats is not reproduced`);
    const view: ReadHandle = { size: reader.size, readAt: (offset, length) => reader.read(offset, length) };
    const ts = await probeMpegTsInput(view, signal ?? new AbortController().signal, this.#maxReadBytes);
    if (ts > 25) return probeMpegTs(reader, ts);
    if (ts > 0) throw new FFprobeRefusal(`MPEG-TS detected only with the low probe score ${ts}; Native probing against other formats is not reproduced`);
    const mp3 = await probeMp3(view, { maxReadBytes: this.#maxReadBytes, url, ...(signal ? { signal } : {}) });
    if (mp3.strong) return probeMp3File(reader, url, mp3.score);
    // h264_probe: AVPROBE_SCORE_EXTENSION + 1 (the .h264 extension match adds nothing to a nonzero score); it wins over the
    // weaker MP3 and MOV scores below. Other raw video probes (mpegvideo, m4v) are not ported.
    const h264 = await this.#h264Score(reader, signal);
    if (h264 > mp3.score && h264 > mov && h264 > 0) return probeH264Raw(reader, h264, h264ProbeFramerate(framerateOption), command.showPackets);
    // hevc_probe: AVPROBE_SCORE_EXTENSION + 1 as well; the h264 demuxer is registered first, so it keeps an equal score.
    const hevc = await this.#hevcScore(reader, signal);
    if (hevc > mp3.score && hevc > mov && hevc > h264 && hevc > 0) return probeHevcRaw(reader, hevc, h264ProbeFramerate(framerateOption), command.showPackets);
    if (mp3.score > 0) throw new FFprobeRefusal(`MP3 detected only with the low probe score ${mp3.score}; Native probing against other formats is not reproduced`);
    // mov_probe's low scores (5 for a MOV-packed MPEG-PS or a JPEG 2000/XL ftyp brand): Native widens the probe window and may still pick mov.
    if (mov > 0) throw new FFprobeRefusal(`MP4/MOV detected only with the low probe score ${mov} (a MOV-packed MPEG-PS or a JPEG 2000/XL ftyp brand); Native probing against other formats is not reproduced`);
    throw new FFprobeRefusal(unsupportedContainer(head) ?? `Cannot attribute '${url}' to a supported input format (WAV, FLAC, Matroska, MP4/MOV, MPEG-TS, MP3, Ogg); use -f for raw PCM. Native probing of other formats is not reproduced`);
  }
}
