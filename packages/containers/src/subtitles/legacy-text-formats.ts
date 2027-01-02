// SPDX-License-Identifier: LGPL-2.1-or-later
// Legacy text subtitle demuxers adapted from FFmpeg 9.0.2 libavformat/samidec.c (sami_probe, sami_read_header),
// subviewerdec.c (subviewer_probe, get_multiplier, read_ts, subviewer_read_header), subviewer1dec.c, vplayerdec.c,
// realtextdec.c, jacosubdec.c (timed_line, jacosub_probe, get_jss_cmd, read_ts, get_shift, jacosub_read_header),
// stldec.c, pjsdec.c, mpsubdec.c (mpsub_probe, parse_line with av_sscanf, mpsub_read_header's common factor) and
// aqtitledec.c (aqt_probe, aqt_read_header and its subfps option), with libavformat/subtitles.c
// (ff_smil_extract_next_text_chunk, ff_smil_get_attr_ptr, ff_subtitles_read_chunk and the queue of ./demux.ts),
// libavformat/utils.c (ff_bprint_to_codecpar_extradata), libavutil/mathematics.c (av_gcd) and libavcodec/jacosub.h
// (jss_whitespace). The probe scores are combined as libavformat/format.c av_probe_input_format3 does. See
// ../../NOTICE-LEGACY-TEXT-SUBTITLES.
//
// Text is handled as byte strings (one UTF-16 code unit per byte) so C string semantics carry over unchanged.
import {cSscanf, cStrtol, cString, toInt32} from '@edge-ffmpeg/avutil';
import {AV_NOPTS_VALUE, ByteSource, SubtitleDemuxError, SubtitleQueue, TextReader, assProbeScore, byteString, openSubtitleQueue, readChunk, srtProbeScore, webvttProbeScore} from './demux.js';
import type {QueueEntry, SubtitleFormat, SubtitleInput} from './demux.js';
import {SubtitleDict, getLine, lrcProbeScore, microdvdProbeScore, mpl2ProbeScore, nextLine, setPtsInfo} from './text-formats.js';
import type {SubtitleRational} from './text-formats.js';

const INT64_MAX = (1n << 63n) - 1n, INT64_MIN = -(1n << 63n);
const int64 = (value: bigint): bigint => BigInt.asIntN(64, value);
const int32 = (value: bigint): bigint => BigInt.asIntN(32, value);
const AVPROBE_SCORE_MAX = 100, AVPROBE_SCORE_EXTENSION = 50;

/**
 * A read_header failure Native reports as "Error opening input: <reason>" (the AVERROR text) with the AVERROR's exit
 * status: AVERROR_INVALIDDATA (183), AVERROR(ENOMEM) (244) or AVERROR_PATCHWELCOME (176).
 */
export class SubtitleReadHeaderError extends SubtitleDemuxError {
  constructor(readonly reason: string, readonly exitCode: number) { super('invalid-data', reason); }
}
const invalidData = (): SubtitleReadHeaderError => new SubtitleReadHeaderError('Invalid data found when processing input', 183);

/** The NUL-padded probe buffer (AVProbeData buffers carry AVPROBE_PADDING_SIZE zero bytes). */
const probeBuffer = (head: Uint8Array): string => byteString(head) + '\0'.repeat(32);
const skipBom = (head: Uint8Array): number => (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0);
/** av_tolower/av_toupper: ASCII letters only. */
const lower = (c: string): string => (c >= 'A' && c <= 'Z' ? String.fromCharCode(c.charCodeAt(0) + 32) : c);
const upper = (c: string): string => (c >= 'a' && c <= 'z' ? String.fromCharCode(c.charCodeAt(0) - 32) : c);
/** av_strncasecmp(s + at, prefix, prefix.length) == 0 over a C string. */
function startsWithCase(s: string, at: number, prefix: string): boolean {
  for (let i = 0; i < prefix.length; i++) {
    const c = s[at + i];
    if (c === undefined || c === '\0' || lower(c) !== lower(prefix[i]!)) return false;
  }
  return true;
}
/** av_isspace. */
const isSpace = (c: string | undefined): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\v' || c === '\f' || c === '\r';
/** strcspn(s + at, reject) over a C string. */
function strcspn(s: string, at: number, reject: string): number {
  let i = at;
  while (i < s.length && s[i] !== '\0' && !reject.includes(s[i]!)) i++;
  return i - at;
}
/** line[strcspn(line, "\r\n")] = 0: the C string up to the first line break. */
const cutLine = (line: string): string => line.slice(0, strcspn(line, 0, '\r\n'));
/** A %u field stored in an int (the unsigned conversion reinterpreted as signed). */
const asInt = (value: unknown): number => toInt32(BigInt(value as number));

// ---------------------------------------------------------------------------------------------------------------------
// subtitles.c SMIL helpers

/**
 * ff_smil_extract_next_text_chunk: a "<...>" tag (closed with '>' even at the end of the file) or the text up to the
 * next '<', starting from the cached character. Returns the chunk length without the closing '>' (0 at the end), the
 * chunk, and the new cached character (the '<' that ended a text chunk, else 0).
 */
function smilNextChunk(tr: TextReader, cached: number): {readonly n: number; readonly chunk: string; readonly cached: number} {
  let c = cached;
  if (!c) c = tr.r8();
  if (!c) return {n: 0, chunk: '', cached: 0};
  const endChr = c === 60 ? 62 : 60;
  let chunk = '', i = 0;
  do {
    chunk += String.fromCharCode(c);
    c = tr.r8();
    i++;
  } while (c !== endChr && c);
  if (endChr === 62) { chunk += '>'; c = 0; }
  return {n: i, chunk, cached: c};
}
/** ff_smil_get_attr_ptr: the index of the attribute value (after an opening quote) in the C string `s`, or -1. */
export function smilAttr(s: string, attr: string): number {
  let inQuotes = false, p = 0;
  const at = (i: number): string => s[i] ?? '\0';
  while (at(p) !== '\0') {
    while (at(p) !== '\0') {
      if (!inQuotes && isSpace(at(p))) break;
      if (at(p) === '"') inQuotes = !inQuotes;
      p++;
    }
    while (isSpace(at(p))) p++;
    if (startsWithCase(s, p, attr) && at(p + attr.length) === '=') return p + attr.length + 1 + (at(p + attr.length + 1) === '"' ? 1 : 0);
  }
  return -1;
}

// ---------------------------------------------------------------------------------------------------------------------
// Probes

/** sami_probe: "<SAMI>" at the start of the text (after a UTF-8 BOM). */
export function samiProbeScore(head: Uint8Array): number {
  let tr: TextReader;
  try { tr = new TextReader(head); } catch { return 0; }
  return tr.read(6) === '<SAMI>' ? AVPROBE_SCORE_MAX : 0;
}
/** subviewer_probe: a "h:m:s.f,h:m:s.f" line followed by a character (50), or "[INFORMATION]" (33). */
export function subviewerProbeScore(head: Uint8Array): number {
  const buf = probeBuffer(head).slice(skipBom(head));
  if (cSscanf(buf, '%*u:%*u:%*u.%*u,%*u:%*u:%*u.%*u%c').count === 1) return AVPROBE_SCORE_EXTENSION;
  if (buf.startsWith('[INFORMATION]')) return Math.floor(AVPROBE_SCORE_MAX / 3);
  return 0;
}
/** subviewer1_probe: the "******** START SCRIPT ********" marker anywhere in the probe C string. */
export function subviewer1ProbeScore(head: Uint8Array): number {
  return cString(probeBuffer(head)).includes('******** START SCRIPT ********') ? AVPROBE_SCORE_EXTENSION : 0;
}
/** vplayer_probe: "h:mm:ss.ff" or "h:mm:ss" (width-limited) followed by ':', ' ' or '='. */
export function vplayerProbeScore(head: Uint8Array): number {
  const buf = probeBuffer(head);
  let scan = cSscanf(buf, '%*3d:%*2d:%*2d.%*2d%c');
  if (scan.count !== 1) scan = cSscanf(buf, '%*3d:%*2d:%*2d%c');
  return scan.count === 1 && ': ='.includes(scan.values[0] as string) ? AVPROBE_SCORE_MAX : 0;
}
/** realtext_probe: "<window" (any case) at the start of the text. */
export function realtextProbeScore(head: Uint8Array): number {
  let tr: TextReader;
  try { tr = new TextReader(head); } catch { return 0; }
  return startsWithCase(tr.read(7), 0, '<window') ? AVPROBE_SCORE_EXTENSION : 0;
}
/** jss_whitespace. */
const jssWhitespace = (c: string | undefined): boolean => c === ' ' || (c !== undefined && c >= '\t' && c <= '\r');
/** timed_line: a "h:m:s.f h:m:s.f c" or "@start @end c" (start < end) line. */
function timedLine(s: string): boolean {
  if (cSscanf(s, '%*u:%*u:%*u.%*u %*u:%*u:%*u.%*u %c').count === 1) return true;
  const stamps = cSscanf(s, '@%u @%u %c');
  return stamps.count === 3 && asInt(stamps.values[0]) < asInt(stamps.values[1]);
}
/** jacosub_probe: the first line that is not blank or a '#' directive must be a timed line (51). */
export function jacosubProbeScore(head: Uint8Array): number {
  const buf = probeBuffer(head);
  let p = skipBom(head);
  while (p < head.length) {
    while (jssWhitespace(buf[p])) p++;
    if (buf[p] !== '#' && buf[p] !== '\n') return timedLine(buf.slice(p)) ? AVPROBE_SCORE_EXTENSION + 1 : 0;
    p = nextLine(buf, p);
  }
  return 0;
}
/** stl_probe: after blank, '$' and "//" lines, "h:m:s:f , h:m:s:f , c". */
export function stlProbeScore(head: Uint8Array): number {
  const buf = probeBuffer(head);
  let p = skipBom(head);
  while (buf[p] === '\r' || buf[p] === '\n' || buf[p] === '$' || buf.startsWith('//', p)) p = nextLine(buf, p);
  return cSscanf(buf.slice(p), '%*d:%*d:%*d:%*d , %*d:%*d:%*d:%*d , %c').count === 1 ? AVPROBE_SCORE_MAX : 0;
}
/** pjs_probe: "start,end,c" with the second quote before the first line break (the strcspn scans run on past NULs). */
export function pjsProbeScore(head: Uint8Array): number {
  const buf = probeBuffer(head);
  if (cSscanf(buf, '%lld,%lld,%c').count !== 3) return 0;
  const q1pos = strcspn(buf, 0, '"');
  const q2pos = q1pos + strcspn(buf, q1pos + 1, '"') + 1;
  return strcspn(buf, 0, '\r\n') > q2pos ? AVPROBE_SCORE_MAX : 0;
}
/** mpsub_probe: a line starting with "FORMAT=TIME" (50) or another "FORMAT=" (16). */
export function mpsubProbeScore(head: Uint8Array): number {
  const buf = probeBuffer(head);
  for (let p = 0; p < head.length;) {
    if (buf.startsWith('FORMAT=TIME', p)) return AVPROBE_SCORE_EXTENSION;
    if (buf.startsWith('FORMAT=', p)) return Math.floor(AVPROBE_SCORE_EXTENSION / 3);
    const inc = nextLine(buf, p) - p;
    if (!inc) break;
    p += inc;
  }
  return 0;
}
/** aqt_probe: "-->> <frame>" at the start. */
export function aqtitleProbeScore(head: Uint8Array): number {
  return cSscanf(probeBuffer(head), '-->> %d').count === 1 ? AVPROBE_SCORE_EXTENSION : 0;
}

/** Every text subtitle demuxer probe of the port. */
const TEXT_SUBTITLE_PROBES: readonly (readonly [SubtitleFormat, (head: Uint8Array) => number])[] = [
  ['aqtitle', aqtitleProbeScore], ['ass', assProbeScore], ['jacosub', jacosubProbeScore], ['lrc', lrcProbeScore], ['microdvd', microdvdProbeScore],
  ['mpl2', mpl2ProbeScore], ['mpsub', mpsubProbeScore], ['pjs', pjsProbeScore], ['realtext', realtextProbeScore], ['sami', samiProbeScore],
  ['srt', srtProbeScore], ['stl', stlProbeScore], ['subviewer1', subviewer1ProbeScore], ['subviewer', subviewerProbeScore], ['vplayer', vplayerProbeScore],
  ['webvtt', webvttProbeScore],
];
/** av_match_ext: the extension after the last '.' of `filename` is one of the comma-separated `extensions` (any case). */
function matchExtension(filename: string, extensions: string): boolean {
  const dot = filename.lastIndexOf('.');
  if (dot < 0) return false;
  const ext = filename.slice(dot + 1).toLowerCase();
  return extensions.split(',').includes(ext);
}
/**
 * libavformat/tty.c read_probe (the ANSI art demuxer): the first 8 bytes and over 400 of the window printable ASCII, ESC,
 * LF or CR, scoring their share of 99, with a tty extension (tty_extensions, which include "txt").
 */
export function ttyProbeScore(head: Uint8Array, filename: string): number {
  if (!head.length) return 0;
  const ansi = (x: number): boolean => x === 0x1b || x === 0x0a || x === 0x0d || (x >= 0x20 && x < 0x7f);
  let cnt = 0;
  for (let i = 0; i < 8 && i < head.length; i++) if (ansi(head[i]!)) cnt++;
  if (cnt !== 8) return 0;
  for (let i = 8; i < head.length; i++) if (ansi(head[i]!)) cnt++;
  return cnt > 400 && matchExtension(filename, 'ans,art,asc,diz,ice,nfo,txt,vt') ? Math.floor((cnt * 99) / head.length) : 0;
}
/**
 * av_probe_input_format3 over the text subtitle probes and tty_probe (the one other Native demuxer that claims plain
 * text, by the file name) for one probe window: the best score and its demuxer, where a tie at the best score leaves no
 * demuxer (format is null); null when every probe returns 0. 'tty' is not ported: callers refuse it.
 */
export function probeTextSubtitleWindow(head: Uint8Array, filename = ''): {readonly format: SubtitleFormat | 'tty' | null; readonly score: number} | null {
  let best: SubtitleFormat | 'tty' | null = null, bestScore = 0;
  const probes: readonly (readonly [SubtitleFormat | 'tty', (head: Uint8Array) => number])[] = [...TEXT_SUBTITLE_PROBES, ['tty', window => ttyProbeScore(window, filename)]];
  for (const [format, probe] of probes) {
    const score = probe(head);
    if (score > bestScore) { bestScore = score; best = format; }
    else if (score && score === bestScore) best = null;
  }
  return bestScore ? {format: best, score: bestScore} : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// SAMI

/**
 * sami_read_header: SMIL chunks until "</BODY"; chunks before the first <SYNC form the header (extradata), each <SYNC
 * starts an event (pts from its Start attribute, duration -1) and later chunks are merged into it.
 */
export function openSami(data: Uint8Array): SubtitleInput {
  const tr = new TextReader(data);
  const queue = new SubtitleQueue(false), warnings: string[] = [];
  let header = '', cached = 0, gotFirstSync = false;
  while (!tr.eof()) {
    const pos = tr.pos() - (cached !== 0 ? 1 : 0);
    const next = smilNextChunk(tr, cached);
    cached = next.cached;
    if (next.n === 0) break;
    const buf = next.chunk;
    if (startsWithCase(buf, 0, '</BODY')) break;
    const isSync = startsWithCase(buf, 0, '<SYNC');
    if (isSync) gotFirstSync = true;
    if (!gotFirstSync) { header += buf; continue; }
    const sub = isSync ? queue.insert(buf) : queue.insertMerged(buf);
    if (isSync) {
      const p = smilAttr(buf, 'Start');
      sub.pos = BigInt(pos);
      sub.pts = p >= 0 ? cStrtol(buf, p).value : 0n;
      if (sub.pts <= INT64_MIN / 2n || sub.pts >= INT64_MAX / 2n) throw new SubtitleReadHeaderError('Not yet implemented in FFmpeg, patches welcome', 176);
      sub.duration = -1n;
    }
  }
  queue.finalize(message => warnings.push(message));
  return openSubtitleQueue('sami', 'sami', {num: 1n, den: 1000n}, queue, header, warnings, []);
}

// ---------------------------------------------------------------------------------------------------------------------
// SubViewer

const multiplier = (digits: number): number => (digits === 1 ? 100 : digits === 2 ? 10 : digits === 3 ? 1 : -1);
/** subviewerdec.c read_ts: start and (int) duration in milliseconds, or null. */
function subviewerReadTs(s: string): {readonly start: bigint; readonly duration: bigint} | null {
  const scan = cSscanf(s, '%u:%u:%u.%n%u%n,%u:%u:%u.%n%u%n');
  if (scan.count !== 8) return null;
  const v = scan.values;
  const [hh1, mm1, ss1] = [asInt(v[0]), asInt(v[1]), asInt(v[2])], ms1p1 = v[3] as number, ms1 = asInt(v[4]), ms1p2 = v[5] as number;
  const [hh2, mm2, ss2] = [asInt(v[6]), asInt(v[7]), asInt(v[8])], ms2p1 = v[9] as number, ms2 = asInt(v[10]), ms2p2 = v[11] as number;
  const m1 = multiplier(ms1p2 - ms1p1), m2 = multiplier(ms2p2 - ms2p1);
  if (m1 <= 0 || m2 <= 0) return null;
  // ms * multiplier is an int product.
  const end = int64((BigInt(hh2) * 3600n + BigInt(mm2) * 60n + BigInt(ss2)) * 1000n + BigInt(toInt32(BigInt(ms2) * BigInt(m2))));
  const start = int64((BigInt(hh1) * 3600n + BigInt(mm1) * 60n + BigInt(ss1)) * 1000n + BigInt(toInt32(BigInt(ms1) * BigInt(m1))));
  return {start, duration: int32(end - start)};
}
/**
 * subviewer_read_header: an optional UTF-8 BOM, "[KEY]value" header lines into the format metadata until
 * "[END INFORMATION]" or "[SUBTITLE]" (the header lines are the extradata; style lines are skipped), then timing lines
 * and text lines joined with line feeds. Every event keeps pos 0 (upstream's pos is reset on each line). Text before the
 * first timing line is AVERROR_INVALIDDATA.
 */
export function openSubviewer(data: Uint8Array): SubtitleInput {
  const src = new ByteSource(data);
  const queue = new SubtitleQueue(false), warnings: string[] = [], metadata = new SubtitleDict();
  const bom = (src.r8() << 16) | (src.r8() << 8) | src.r8();
  if (bom !== 0xefbbbf) src.seek(src.tell() - 3);
  let header = '', extradata: string | null = null, newEvent = true, ptsStart = AV_NOPTS_VALUE, duration = -1n;
  while (!src.feof()) {
    const raw = getLine(src, 2048);
    if (!raw.length) break;
    const line = cutLine(raw);
    if (line[0] === '[' && !line.startsWith('[br]')) {
      if (line.includes('[COLF]') || line.includes('[SIZE]') || line.includes('[FONT]') || line.includes('[STYLE]')) continue;
      if (extradata !== null) continue;
      header += line + '\n';
      if (line.startsWith('[END INFORMATION]') || line.startsWith('[SUBTITLE]')) extradata = header;
      else if (!line.startsWith('[INFORMATION]')) {
        let i = 1, key = '', value = '';
        for (; i < 31 && i < line.length && line[i] !== ']'; i++) key += lower(line[i]!);
        if (line[i] === ']') i++;
        while (line[i] === ' ') i++;
        while (value.length < 127 && i < line.length && line[i] !== ']') value += line[i++];
        metadata.set(key, value);
      }
    } else {
      const ts = subviewerReadTs(line);
      if (ts) { newEvent = true; ptsStart = ts.start; duration = ts.duration; }
      else if (line.length) {
        if (ptsStart === AV_NOPTS_VALUE) throw invalidData();
        if (!newEvent) queue.insertMerged('\n');
        const sub = newEvent ? queue.insert(line) : queue.insertMerged(line);
        if (newEvent) { sub.pos = 0n; sub.pts = ptsStart; sub.duration = duration; }
        newEvent = false;
      }
    }
  }
  queue.finalize(message => warnings.push(message));
  return openSubtitleQueue('subviewer', 'subviewer', {num: 1n, den: 1000n}, queue, extradata, warnings, metadata.entries);
}

/**
 * subviewer1_read_header: time base 1/1 s, "[DELAY]" followed by a delay line, "[h:m:s]" lines followed by a text line
 * (an empty one sets the previous event's duration). The payload is the text line's ff_get_line bytes with its line
 * break replaced by a NUL.
 */
export function openSubviewer1(data: Uint8Array): SubtitleInput {
  const src = new ByteSource(data);
  const queue = new SubtitleQueue(false), warnings: string[] = [];
  let delay = 0, sub: QueueEntry | null = null;
  while (!src.feof()) {
    let line = getLine(src, 4096);
    if (!line.length) break;
    if (line.startsWith('[DELAY]')) {
      line = getLine(src, 4096);
      const scan = cSscanf(line, '%d');
      if (scan.count === 1) delay = scan.values[0] as number;
    }
    const stamp = cSscanf(line, '[%d:%d:%d]');
    if (stamp.count !== 3) continue;
    const pos = src.tell();
    const [hh, mm, ss] = stamp.values as number[];
    const ptsStart = BigInt(hh!) * 3600n + BigInt(mm!) * 60n + BigInt(ss!) + BigInt(delay);
    const text = getLine(src, 4096), cut = strcspn(text, 0, '\r\n');
    if (!cut) { if (sub) sub.duration = int64(ptsStart - sub.pts); continue; }
    // The packet is `len` bytes of the line buffer after line[strcspn(line, "\r\n")] = 0.
    sub = queue.insert(cut < text.length ? text.slice(0, cut) + '\0' + text.slice(cut + 1) : text);
    sub.pos = BigInt(pos); sub.pts = ptsStart; sub.duration = -1n;
  }
  queue.finalize(message => warnings.push(message));
  return openSubtitleQueue('subviewer1', 'subviewer1', {num: 1n, den: 1n}, queue, null, warnings, []);
}

// ---------------------------------------------------------------------------------------------------------------------
// VPlayer, RealText

/** vplayerdec.c read_ts: the text offset and pts in centiseconds, or null. */
function vplayerReadTs(line: string): {readonly at: number; readonly pts: bigint} | null {
  let scan = cSscanf(line, '%d:%d:%d.%d%c%n');
  let n = scan.count;
  if (n < 5) { scan = cSscanf(line, '%d:%d:%d%c%n'); n = scan.count; if (n < 4) return null; }
  const c = scan.values[n === 5 ? 4 : 3] as string;
  if (!': ='.includes(c)) return null;
  const v = scan.values as number[];
  const ms = n < 5 ? 0n : BigInt(v[3]!);
  return {at: v[n === 5 ? 5 : 4]!, pts: int64((BigInt(v[0]!) * 3600n + BigInt(v[1]!) * 60n + BigInt(v[2]!)) * 100n + ms)};
}
/** vplayer_read_header: time base 1/100, "h:m:s[.cs]<sep>text" lines, duration -1 (repaired from the next event). */
export function openVplayer(data: Uint8Array): SubtitleInput {
  const src = new ByteSource(data);
  const queue = new SubtitleQueue(false), warnings: string[] = [];
  while (!src.feof()) {
    const pos = src.tell();
    const raw = getLine(src, 4096);
    if (!raw.length) break;
    const line = cutLine(raw);
    const ts = vplayerReadTs(line);
    if (!ts) continue;
    const sub = queue.insert(line.slice(ts.at));
    sub.pos = BigInt(pos); sub.pts = ts.pts; sub.duration = -1n;
  }
  queue.finalize(message => warnings.push(message));
  return openSubtitleQueue('vplayer', 'vplayer', {num: 1n, den: 100n}, queue, null, warnings, []);
}

/** realtextdec.c read_ts on the C string from `at`: centiseconds (the strtoll fallback times 100 as uint64). */
function realtextReadTs(text: string, at: number): bigint {
  const s = cString(text.slice(at));
  const scan = (format: string, count: number): number[] | null => { const r = cSscanf(s, format); return r.count === count ? r.values.map(asInt) : null; };
  let v: number[] | null;
  if ((v = scan('%u:%u:%u.%u', 4))) return int64((BigInt(v[0]!) * 3600n + BigInt(v[1]!) * 60n + BigInt(v[2]!)) * 100n + BigInt(v[3]!));
  if ((v = scan('%u:%u:%u', 3))) return int64((BigInt(v[0]!) * 3600n + BigInt(v[1]!) * 60n + BigInt(v[2]!)) * 100n);
  if ((v = scan('%u:%u.%u', 3))) return int64((BigInt(v[0]!) * 60n + BigInt(v[1]!)) * 100n + BigInt(v[2]!));
  if ((v = scan('%u:%u', 2))) return int64((BigInt(v[0]!) * 60n + BigInt(v[1]!)) * 100n);
  if ((v = scan('%u.%u', 2))) return int64(BigInt(v[0]!) * 100n + BigInt(v[1]!));
  return int64(cStrtol(s).value * 100n);
}
/**
 * realtext_read_header: SMIL chunks; the <window> tag is the extradata (with its NUL) and sets the default duration,
 * each <time> tag starts an event (begin/end attributes) and other chunks are merged into the current event (or
 * start an untimed one). A second <window> is AVERROR_INVALIDDATA.
 */
export function openRealtext(data: Uint8Array): SubtitleInput {
  const tr = new TextReader(data);
  const queue = new SubtitleQueue(false), warnings: string[] = [];
  let cached = 0, extradata: string | null = null, duration = int32(realtextReadTs('60', 0));
  while (!tr.eof()) {
    const pos = tr.pos() - (cached !== 0 ? 1 : 0);
    const next = smilNextChunk(tr, cached);
    cached = next.cached;
    if (next.n === 0) break;
    const buf = next.chunk;
    if (startsWithCase(buf, 0, '<window')) {
      const p = smilAttr(buf, 'duration');
      if (extradata !== null) throw invalidData();
      if (p >= 0) duration = int32(realtextReadTs(buf, p));
      extradata = buf + '\0';
      continue;
    }
    const merge = !startsWithCase(buf, 0, '<time');
    const sub = merge ? queue.insertMerged(buf) : queue.insert(buf);
    if (!merge) {
      const begin = smilAttr(buf, 'begin'), end = smilAttr(buf, 'end');
      const endi = end >= 0 ? realtextReadTs(buf, end) : 0n;
      sub.pos = BigInt(pos);
      sub.pts = begin >= 0 ? realtextReadTs(buf, begin) : 0n;
      sub.duration = end >= 0 && endi > sub.pts && BigInt.asUintN(64, endi - sub.pts) <= INT64_MAX ? endi - sub.pts : duration;
    }
  }
  queue.finalize(message => warnings.push(message));
  return openSubtitleQueue('realtext', 'realtext', {num: 1n, den: 100n}, queue, extradata, warnings, []);
}

// ---------------------------------------------------------------------------------------------------------------------
// JACOsub

const JSS_MAX_LINESIZE = 512;
const JSS_COMMANDS = ['CLOCKPAUSE', 'DIRECTIVE', 'FONT', 'HRES', 'INCLUDE', 'PALETTE', 'QUANTIZE', 'RAMP', 'SHIFT', 'TIMERES'];
const skipJssWhitespace = (s: string, at: number): number => { let p = at; while (jssWhitespace(s[p])) p++; return p; };
/** get_shift: the SHIFT directive in timeres units (0 when it does not fit an int). */
export function jacosubShift(timeres: bigint, buf: string): number {
  const scan = cSscanf(buf, '%d%*1[.:]%d%*1[.:]%d%*1[.:]%d');
  const n = scan.count, v = scan.values as number[];
  let h = v[0] ?? 0, m = v[1] ?? 0, s = v[2] ?? 0, d = v[3] ?? 0, sign = 1n;
  if (h === -2147483648) return 0;
  if (buf[0] === '-' || h < 0) { sign = -1n; h = Math.abs(h); }
  // The switch falls through: a single value clears everything.
  if (n === 1) h = 0;
  if (n === 1 || n === 2) { s = m; m = h; h = 0; }
  if (n >= 1 && n <= 3) { d = s; s = m; m = h; h = 0; }
  let ret = BigInt(h) * 3600n + BigInt(m) * 60n + BigInt(s);
  const abs = (x: bigint): bigint => (x < 0n ? -x : x);
  if (abs(ret) > (INT64_MAX - abs(BigInt(d))) / timeres) return 0;
  ret = int64(sign * (ret * timeres + BigInt(d)));
  return BigInt(toInt32(ret)) !== ret ? 0 : Number(ret);
}
/** jacosubdec.c read_ts on a queued packet: pts and duration in centiseconds, or null (the packet keeps 0 and 0). */
function jacosubReadTs(buf: string, shift: number, timeres: bigint): {readonly start: bigint; readonly duration: bigint} | null {
  let tsStart: number, tsEnd: number;
  const timed = cSscanf(buf, '%u:%u:%u.%u %u:%u:%u.%u %n');
  if (timed.count === 8) {
    const v = timed.values.map(value => BigInt(value as number));
    // Unsigned 32-bit arithmetic, then the int conversion.
    const uint = (value: bigint): bigint => BigInt.asUintN(32, value);
    tsStart = toInt32(uint(uint(v[0]! * 3600n + v[1]! * 60n + v[2]!) * timeres + v[3]!));
    tsEnd = toInt32(uint(uint(v[4]! * 3600n + v[5]! * 60n + v[6]!) * timeres + v[7]!));
  } else {
    const stamps = cSscanf(buf, '@%u @%u %n');
    if (stamps.count !== 2) return null;
    tsStart = asInt(stamps.values[0]); tsEnd = asInt(stamps.values[1]);
  }
  const start = int64((BigInt(tsStart) + BigInt(shift)) * 100n / timeres), end = int64((BigInt(tsEnd) + BigInt(shift)) * 100n / timeres);
  return {start, duration: int64(end - start)};
}
/**
 * jacosub_read_header: lines of at most 511 bytes; timed lines (and the lines after a trailing backslash) are queued
 * whole, #SHIFT (the first one) and #TIMERES directives go into the extradata (a header beyond 4095 bytes is
 * AVERROR(ENOMEM)), then every packet is timed with the final shift and timeres.
 */
export function openJacosub(data: Uint8Array): SubtitleInput {
  const src = new ByteSource(data);
  const queue = new SubtitleQueue(false), warnings: string[] = [];
  let header = '', shiftSet = false, mergeLine = false, shift = 0, timeres = 30n;
  while (!src.feof()) {
    const pos = src.tell();
    const line = getLine(src, JSS_MAX_LINESIZE), len = line.length;
    let p = skipJssWhitespace(line, 0);
    if (mergeLine || timedLine(line.slice(p))) {
      const sub = mergeLine ? queue.insertMerged(line) : queue.insert(line);
      sub.pos = BigInt(pos);
      mergeLine = len > 1 && line.endsWith('\\\n');
      continue;
    }
    if (line[p] !== '#') continue;
    p++;
    const k = upper(line[p] ?? '\0');
    const index = JSS_COMMANDS.findIndex(command => command[0] === k);
    if (index < 0) continue;
    const command = JSS_COMMANDS[index]!;
    p = startsWithCase(line, p, command) ? p + command.length : p + 1;
    p = skipJssWhitespace(line, p);
    const rest = line.slice(p);
    if (command[0] === 'S') {
      if (!shiftSet) { shift = jacosubShift(timeres, rest); shiftSet = true; }
      header += '#S ' + rest;
    } else if (command[0] === 'T') {
      const value = cStrtol(rest).value;
      if (value <= 0n || value > 0xffffffffn) timeres = 30n;
      else { timeres = value; header += '#T ' + rest; }
    }
  }
  // av_bprint_init(&header, 1024 + AV_INPUT_BUFFER_PADDING_SIZE, 4096): an incomplete header fails the extradata.
  if (header.length > 4095) throw new SubtitleReadHeaderError('Cannot allocate memory', 244);
  for (const sub of queue.subs) {
    const ts = jacosubReadTs(sub.data, shift, timeres);
    if (ts) { sub.pts = ts.start; sub.duration = ts.duration; }
  }
  queue.finalize(message => warnings.push(message));
  return openSubtitleQueue('jacosub', 'jacosub', {num: 1n, den: 100n}, queue, header, warnings, []);
}

// ---------------------------------------------------------------------------------------------------------------------
// Spruce STL, PJS

/** stldec.c get_pts: "hh:mm:ss:ff , hh:mm:ss:ff , " (two-digit fields) in centiseconds, or null. */
function stlReadTs(line: string): {readonly at: number; readonly start: bigint; readonly duration: bigint} | null {
  const scan = cSscanf(line, '%2d:%2d:%2d:%2d , %2d:%2d:%2d:%2d , %n');
  const len = (scan.values[8] as number | undefined) ?? 0;
  if (scan.count < 8 || len <= 0) return null;
  const v = scan.values.map(value => BigInt(value as number));
  const start = (v[0]! * 3600n + v[1]! * 60n + v[2]!) * 100n + v[3]!, end = (v[4]! * 3600n + v[5]! * 60n + v[6]!) * 100n + v[7]!;
  return {at: len, start, duration: int32(end - start)};
}
/** stl_read_header: time base 1/100, one event per timed line. */
export function openStl(data: Uint8Array): SubtitleInput {
  const src = new ByteSource(data);
  const queue = new SubtitleQueue(false), warnings: string[] = [];
  while (!src.feof()) {
    const pos = src.tell();
    const raw = getLine(src, 4096);
    if (!raw.length) break;
    const line = cutLine(raw);
    const ts = stlReadTs(line);
    if (!ts) continue;
    const sub = queue.insert(line.slice(ts.at));
    sub.pos = BigInt(pos); sub.pts = ts.start; sub.duration = ts.duration;
  }
  queue.finalize(message => warnings.push(message));
  return openSubtitleQueue('stl', 'stl', {num: 1n, den: 100n}, queue, null, warnings, []);
}

/** pjs_read_header: time base 1/10, `start,end,"text"` lines (0 <= end - start <= INT_MAX), the text up to the next quote. */
export function openPjs(data: Uint8Array): SubtitleInput {
  const src = new ByteSource(data);
  const queue = new SubtitleQueue(false), warnings: string[] = [];
  while (!src.feof()) {
    const pos = src.tell();
    const raw = getLine(src, 4096);
    if (!raw.length) break;
    const line = cutLine(raw);
    const scan = cSscanf(line, '%lld,%lld');
    if (scan.count !== 2) continue;
    let p = strcspn(line, 0, '"');
    if (p < line.length) p++;
    const start = scan.values[0] as bigint, end = scan.values[1] as bigint;
    if (end < start || BigInt.asUintN(64, end - start) > 0x7fffffffn) continue;
    const sub = queue.insert(line.slice(p, p + strcspn(line, p, '"')));
    sub.pos = BigInt(pos); sub.pts = start; sub.duration = end - start;
  }
  queue.finalize(message => warnings.push(message));
  return openSubtitleQueue('pjs', 'pjs', {num: 1n, den: 10n}, queue, null, warnings, []);
}

// ---------------------------------------------------------------------------------------------------------------------
// MPSub

const TSBASE = 10000000n;
/**
 * The "%lld" conversion of av_sscanf (libavutil/avsscanf.c, musl's intscan with the ULLONG_MAX limit) from `at`: blanks,
 * a sign, decimal digits (an overflowing value becomes ULLONG_MAX before the sign), the result wrapped to 64 bits.
 * null for a matching failure (no digit), else the value and the end index.
 */
function avScanInt64(s: string, at: number): {readonly value: bigint; readonly end: number} | null {
  let i = at;
  while (isSpace(s[i])) i++;
  let negative = false;
  if (s[i] === '+' || s[i] === '-') { negative = s[i] === '-'; i++; }
  const digit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';
  if (!digit(s[i])) return null;
  let y = 0n;
  const ULLONG_MAX = (1n << 64n) - 1n;
  for (; digit(s[i]); i++) {
    const next = y * 10n + BigInt(s.charCodeAt(i) - 48);
    y = next > ULLONG_MAX ? ULLONG_MAX : next;
    if (y === ULLONG_MAX) { while (digit(s[i + 1])) i++; }
  }
  return {value: int64(negative ? -y : y), end: i};
}
/** av_sscanf(line, "%lld%n.%lld%n"): the count and the assigned values. */
export function avScanMpsubValue(line: string): {readonly n: number; readonly intval: bigint; readonly p1: number; readonly fracval: bigint; readonly p2: number} {
  const s = cString(line);
  let i = 0;
  while (isSpace(s[i])) i++;
  if (i >= s.length) return {n: -1, intval: 0n, p1: 0, fracval: 0n, p2: 0};
  const first = avScanInt64(s, 0);
  if (!first) return {n: 0, intval: 0n, p1: 0, fracval: 0n, p2: 0};
  const p1 = first.end;
  if (s[p1] !== '.') return {n: 1, intval: first.value, p1, fracval: 0n, p2: 0};
  const second = avScanInt64(s, p1 + 1);
  if (!second) return {n: 1, intval: first.value, p1, fracval: 0n, p2: 0};
  return {n: 2, intval: first.value, p1, fracval: second.value, p2: second.end};
}
const satAdd = (a: bigint, b: bigint): bigint => (a + b > INT64_MAX ? INT64_MAX : a + b < INT64_MIN ? INT64_MIN : a + b);
/** mpsubdec.c parse_line: two decimal values in TSBASE units (the fraction scaled to 7 digits), or null. */
export function mpsubParseLine(text: string): readonly [bigint, bigint] | null {
  let line = text;
  const out: bigint[] = [];
  for (let vi = 0; vi < 2; vi++) {
    const scan = avScanMpsubValue(line);
    let {p1} = scan;
    if (scan.n <= 0 || scan.intval < INT64_MIN / TSBASE || scan.intval > INT64_MAX / TSBASE) return null;
    let intval = scan.intval * TSBASE;
    if (scan.n === 2) {
      let fracval = scan.fracval;
      if (fracval < 0n) return null;
      for (; scan.p2 - p1 < 8; p1--) fracval = int64(fracval * 10n);
      for (; scan.p2 - p1 > 8; p1++) fracval /= 10n;
      intval = intval > 0n ? satAdd(intval, fracval) : satAdd(intval, -fracval);
      line = line.slice(scan.p2);
    } else line = line.slice(scan.p1);
    out.push(intval);
  }
  return [out[0]!, out[1]!];
}
/** av_gcd. */
function avGcd(a: bigint, b: bigint): bigint {
  if (a === 0n) return b;
  if (b === 0n) return a;
  const ctz = (x: bigint): bigint => { let n = 0n; let y = BigInt.asUintN(64, x); while (!(y & 1n)) { y >>= 1n; n++; } return n; };
  const za = ctz(a), zb = ctz(b), k = za < zb ? za : zb;
  const abs = (x: bigint): bigint => (x < 0n ? -x : x);
  let u = abs(a >> za), v = abs(b >> zb);
  while (u !== v) {
    if (u > v) [u, v] = [v, u];
    v -= u;
    v >>= ctz(v);
  }
  return int64(u << k);
}
/**
 * mpsub_read_header: "FORMAT=<fps>" (3 < fps < 100) switches to frame timing, each "start duration" line (relative to
 * the previous event's end) is followed by a text chunk, the time base is 1/(TSBASE * fps) reduced by the common
 * factor of every pts and duration (an int, as upstream truncates it). Timestamp overflows are AVERROR_INVALIDDATA.
 */
export function openMpsub(data: Uint8Array): SubtitleInput {
  const src = new ByteSource(data);
  const queue = new SubtitleQueue(false), warnings: string[] = [];
  let ptsNum = TSBASE, currentPts = 0n, commonFactor = 0n;
  while (!src.feof()) {
    const raw = getLine(src, 1024);
    if (!raw.length) break;
    const line = cutLine(raw);
    const fps = cSscanf(line, 'FORMAT=%d');
    if (fps.count === 1 && (fps.values[0] as number) > 3 && (fps.values[0] as number) < 100) { ptsNum = TSBASE * BigInt(fps.values[0] as number); continue; }
    const values = mpsubParseLine(line);
    if (!values) continue;
    const [start, duration] = values;
    const pos = src.tell();
    const chunk = readChunk(src);
    if (!chunk.length) continue;
    const sub = queue.insert(chunk);
    if ((currentPts < 0n && start < INT64_MIN - currentPts) || (currentPts > 0n && start > INT64_MAX - currentPts)) throw invalidData();
    sub.pts = currentPts + start;
    if (duration < 0n || sub.pts > INT64_MAX - duration) throw invalidData();
    sub.duration = duration;
    commonFactor = BigInt(toInt32(avGcd(duration, commonFactor)));
    commonFactor = BigInt(toInt32(avGcd(sub.pts, commonFactor)));
    currentPts = sub.pts + duration;
    sub.pos = BigInt(pos);
  }
  if (commonFactor > 1n) {
    commonFactor = BigInt(toInt32(avGcd(ptsNum, commonFactor)));
    for (const sub of queue.subs) { sub.pts /= commonFactor; sub.duration /= commonFactor; }
    ptsNum /= commonFactor;
  }
  // avpriv_set_pts_info(st, 64, 1, pts_info.num).
  const timeBase = setPtsInfo(1n, ptsNum)!;
  queue.finalize(message => warnings.push(message));
  return openSubtitleQueue('mpsub', 'text', timeBase, queue, null, warnings, []);
}

// ---------------------------------------------------------------------------------------------------------------------
// AQTitle

/**
 * aqt_read_header with the subfps frame rate (default 25): time base 1/fps, "-->> frame" markers, text lines joined with
 * line feeds into the event after the marker (the next marker sets its duration).
 */
export function openAqtitle(data: Uint8Array, subfps: SubtitleRational = {num: 25, den: 1}): SubtitleInput {
  const timeBase = setPtsInfo(BigInt(subfps.den), BigInt(subfps.num));
  if (!timeBase) throw new SubtitleDemuxError('unsupported', `AQTitle frame rate ${subfps.num}/${subfps.den} gives an invalid time base (Native keeps an unset one), which is not implemented`);
  const src = new ByteSource(data);
  const queue = new SubtitleQueue(false), warnings: string[] = [];
  let newEvent = true, pos = 0n, frame = AV_NOPTS_VALUE, sub: QueueEntry | null = null;
  while (!src.feof()) {
    const raw = getLine(src, 4096);
    if (!raw.length) break;
    const line = cutLine(raw);
    const marker = cSscanf(line, '-->> %lld');
    if (marker.count === 1) {
      frame = marker.values[0] as bigint;
      newEvent = true;
      pos = BigInt(src.tell());
      if (sub) {
        if (frame >= sub.pts && BigInt.asUintN(64, frame - sub.pts) < INT64_MAX) sub.duration = frame - sub.pts;
        sub = null;
      }
    } else if (line.length) {
      if (!newEvent) sub = queue.insertMerged('\n');
      sub = newEvent ? queue.insert(line) : queue.insertMerged(line);
      if (newEvent) { sub.pts = frame; sub.duration = -1n; sub.pos = pos; }
      newEvent = false;
    }
  }
  queue.finalize(message => warnings.push(message));
  // The untimed event before the first marker gets a positive duration from a marker below -1: libavformat's
  // compute_pkt_fields would then make up its pts from the stream's cur_dts, which is not reproduced.
  if (queue.subs.some(entry => entry.pts === AV_NOPTS_VALUE && entry.duration > 0n)) throw new SubtitleDemuxError('unsupported', 'An AQTitle event before the first marker that gets a duration (a following marker below -1) is not implemented');
  return openSubtitleQueue('aqtitle', 'text', timeBase, queue, null, warnings, []);
}

/** The legacy demuxers of this module by name. */
export const LEGACY_TEXT_SUBTITLE_FORMATS: readonly SubtitleFormat[] = ['sami', 'subviewer', 'subviewer1', 'vplayer', 'realtext', 'jacosub', 'stl', 'pjs', 'mpsub', 'aqtitle'];
/** Opens one of LEGACY_TEXT_SUBTITLE_FORMATS (subfps applies to aqtitle only). */
export function openLegacyTextSubtitle(format: SubtitleFormat, data: Uint8Array, subfps?: SubtitleRational): SubtitleInput {
  switch (format) {
    case 'sami': return openSami(data);
    case 'subviewer': return openSubviewer(data);
    case 'subviewer1': return openSubviewer1(data);
    case 'vplayer': return openVplayer(data);
    case 'realtext': return openRealtext(data);
    case 'jacosub': return openJacosub(data);
    case 'stl': return openStl(data);
    case 'pjs': return openPjs(data);
    case 'mpsub': return openMpsub(data);
    case 'aqtitle': return openAqtitle(data, subfps);
    default: throw new Error(`${format} is not a legacy text subtitle format`);
  }
}
