// SPDX-License-Identifier: LGPL-2.1-or-later
// MicroDVD, MPL2 and LRC subtitle demuxing adapted from FFmpeg 9.0.2 libavformat/microdvddec.c (microdvd_probe, get_pts,
// get_duration, microdvd_read_header with the {1}{1}fps line, the {DEFAULT} extradata and the subfps option),
// libavformat/mpl2dec.c (mpl2_probe, read_ts, mpl2_read_header), libavformat/lrcdec.c (find_header, count_ts, read_ts,
// read_line, lrc_probe, lrc_read_header) with libavformat/lrc.c (ff_lrc_metadata_conv) and libavformat/metadata.c
// (ff_metadata_conv), libavformat/subtitles.h (ff_subtitles_next_line), libavformat/aviobuf.c (ff_get_line) and the
// libavutil/dict.c av_dict_set rules. The queue is the one of ./demux.ts (libavformat/subtitles.c). See
// ../../NOTICE-MICRODVD-MPL2-LRC.
//
// Text is handled as byte strings (one UTF-16 code unit per byte) so C string semantics carry over unchanged.
import {cSscanf, numberToBoundedRational} from '@edge-ffmpeg/avutil';
import {ByteSource, SubtitleDemuxError, SubtitleQueue, openSubtitleQueue} from './demux.js';
import type {SubtitleInput} from './demux.js';

const INT64_MAX = (1n << 63n) - 1n, INT64_MIN = -(1n << 63n);
const int64 = (value: bigint): bigint => BigInt.asIntN(64, value);
/** The C string view: everything before the first NUL. */
const cstr = (text: string, at = 0): string => { const nul = text.indexOf('\0', at); return nul < 0 ? text.slice(at) : text.slice(at, nul); };
/** strcspn(s, reject) over the C string. */
function strcspn(s: string, reject: string): number {
  let i = 0;
  while (i < s.length && s[i] !== '\0' && !reject.includes(s[i]!)) i++;
  return i;
}

/** ff_subtitles_next_line over the (NUL-padded) probe buffer from `at`: the offset of the next line. */
export function nextLine(buf: string, at: number): number {
  let n = at;
  while (n < buf.length && buf[n] !== '\0' && buf[n] !== '\r' && buf[n] !== '\n') n++;
  while (buf[n] === '\r') n++;
  if (buf[n] === '\n') n++;
  return n;
}

/**
 * ff_get_line into a `maxlen`-byte buffer: every byte up to and including a line break is stored while it fits (bytes
 * past maxlen - 1 are read and dropped), a NUL or the end of the file ends the line unstored, and a CR not followed by
 * a line feed (before the end) is pushed back after the look-ahead. Returns the stored bytes.
 */
export function getLine(src: ByteSource, maxlen: number): string {
  let line = '', c: number;
  do {
    c = src.r8();
    if (c && line.length < maxlen - 1) line += String.fromCharCode(c);
  } while (c !== 10 && c !== 13 && c);
  if (c === 13 && src.r8() !== 10 && !src.feof()) src.seek(src.tell() - 1);
  return line;
}

// ---------------------------------------------------------------------------------------------------------------------
// MicroDVD

/** microdvd_probe: three lines like {n}{}c, {n}{m}c or {DEFAULT}{}c after an optional UTF-8 BOM, else 0. */
export function microdvdProbeScore(head: Uint8Array): number {
  let buf = '';
  for (let i = 0; i < head.length; i += 8192) buf += String.fromCharCode(...head.subarray(i, Math.min(head.length, i + 8192)));
  let at = head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0;
  for (let i = 0; i < 3; i++) {
    const rest = buf.slice(at);
    if (cSscanf(rest, '{%*d}{}%c').count !== 1 && cSscanf(rest, '{%*d}{%*d}%c').count !== 1 && cSscanf(rest, '{DEFAULT}{}%c').count !== 1) return 0;
    at = nextLine(buf, at);
  }
  return 100;
}

/** A rational as used by the -subfps demuxer option (AV_OPT_TYPE_RATIONAL, unreduced). */
export interface SubtitleRational { readonly num: number; readonly den: number }
/**
 * avpriv_set_pts_info(st, 64, pts_num, pts_den): the reduced time base (av_reduce to INT_MAX), or null when it is
 * invalid (Native logs "Ignoring attempt to set invalid timebase" and keeps the previous one).
 */
export function setPtsInfo(ptsNum: bigint, ptsDen: bigint): {readonly num: bigint; readonly den: bigint} | null {
  const gcd = (a: bigint, b: bigint): bigint => { a = a < 0n ? -a : a; b = b < 0n ? -b : b; while (b) [a, b] = [b, a % b]; return a; };
  const g = gcd(ptsNum, ptsDen);
  const num = g ? ptsNum / g : ptsNum, den = g ? ptsDen / g : ptsDen;
  if (num <= 0n || den <= 0n) return null;
  return {num, den};
}

/**
 * microdvd_read_header over the whole file with the subfps fallback frame rate ({0, 0} when unset): lines read with
 * ff_get_line (2048 bytes), a UTF-8 BOM dropped from any line, the first three non-empty lines checked for the
 * {n}{}fps / {n}{m}fps frame rate line (n <= 1, 3 < fps < 100, av_d2q at 100000) and the first {DEFAULT}{} line kept as
 * extradata, events "{start}{end}text" with the start frame as pts and end - start (or -1) as duration.
 */
export function openMicrodvd(data: Uint8Array, subfps: SubtitleRational = {num: 0, den: 0}): SubtitleInput {
  const src = new ByteSource(data);
  const queue = new SubtitleQueue(false), warnings: string[] = [];
  let ptsInfo = {num: 2997n, den: 125n}, hasRealFps = false, extradata: string | null = null, i = 0;
  while (!src.feof()) {
    const pos = src.tell();
    const raw = getLine(src, 2048);
    if (!raw.length) break;
    let line = raw.startsWith('\xEF\xBB\xBF') ? raw.slice(3) : raw;
    line = line.slice(0, strcspn(line, '\r\n'));
    if (!line.length) continue;
    if (i++ < 3) {
      const fps = microdvdFps(line);
      if (fps !== null) { const q = numberToBoundedRational(fps, 100000); ptsInfo = {num: q.num, den: q.den}; hasRealFps = true; continue; }
      if (extradata === null && cSscanf(line, '{DEFAULT}{}%c').count === 1) { extradata = line.slice(11); continue; }
    }
    // SKIP_FRAME_ID twice: the text after the second '}'.
    let p = line.indexOf('}');
    if (p < 0) { warnings.push(`Invalid event "${line}" at line ${i}`); continue; }
    p = line.indexOf('}', p + 1);
    if (p < 0) { warnings.push(`Invalid event "${line}" at line ${i}`); continue; }
    p++;
    if (p >= line.length) continue;
    const start = cSscanf(line, '{%d}{%c');
    if (start.count !== 2) continue;
    const frames = cSscanf(line, '{%d}{%d}');
    const sub = queue.insert(line.slice(p));
    sub.pos = BigInt(pos);
    sub.pts = BigInt(start.values[0] as number);
    sub.duration = frames.count === 2 ? BigInt(frames.values[1] as number) - BigInt(frames.values[0] as number) : -1n;
  }
  queue.finalize(message => warnings.push(message));
  if (!hasRealFps && subfps.num) ptsInfo = {num: BigInt(subfps.num), den: BigInt(subfps.den)};
  // avpriv_set_pts_info(st, 64, pts_info.den, pts_info.num).
  const timeBase = setPtsInfo(ptsInfo.den, ptsInfo.num);
  if (!timeBase) throw new SubtitleDemuxError('unsupported', `MicroDVD frame rate ${ptsInfo.num}/${ptsInfo.den} gives an invalid time base (Native keeps an unset one), which is not implemented`);
  return openSubtitleQueue('microdvd', 'microdvd', timeBase, queue, extradata, warnings, []);
}
/**
 * The frame rate line of microdvd_read_header: sscanf "{%d}{}%6lf", else "{%d}{%*d}%6lf", with both fields assigned,
 * frame <= 1 and 3 < fps < 100; the fps, or null.
 */
function microdvdFps(line: string): number | null {
  let scan = cSscanf(line, '{%d}{}%6lf');
  if (scan.count !== 2) scan = cSscanf(line, '{%d}{%*d}%6lf');
  if (scan.count !== 2) return null;
  const frame = scan.values[0] as number, fps = scan.values[1] as number;
  return frame <= 1 && fps > 3 && fps < 100 ? fps : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// MPL2

/** mpl2_probe: two lines "[start][end]c" or "[start][]c" (int64 fields) after an optional UTF-8 BOM, more data after them. */
export function mpl2ProbeScore(head: Uint8Array): number {
  let buf = '';
  for (let i = 0; i < head.length; i += 8192) buf += String.fromCharCode(...head.subarray(i, Math.min(head.length, i + 8192)));
  let at = head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0;
  for (let i = 0; i < 2; i++) {
    const rest = buf.slice(at);
    if (cSscanf(rest, '[%lld][%lld]%c').count !== 3 && cSscanf(rest, '[%lld][]%c').count !== 2) return 0;
    at = nextLine(buf, at);
    if (at >= head.length) return 0;
  }
  return 100;
}

/** mpl2dec.c read_ts: the text offset, pts and duration of an event line, or null. */
function mpl2ReadTs(line: string): {readonly at: number; readonly start: bigint; readonly duration: bigint} | null {
  const open = cSscanf(line, '[%lld][]%c%n');
  if (open.count >= 2) return {at: (open.values[2] as number) - 1, start: open.values[0] as bigint, duration: -1n};
  const closed = cSscanf(line, '[%lld][%lld]%c%n');
  if (closed.count >= 3) {
    const start = closed.values[0] as bigint, end = closed.values[1] as bigint;
    const duration = end < start || BigInt.asUintN(64, end - start) > INT64_MAX ? -1n : int64(end - start);
    return {at: (closed.values[3] as number) - 1, start, duration};
  }
  return null;
}

/** mpl2_read_header over the whole file: time base 1/10, lines of up to 4095 bytes, a leading UTF-8 BOM skipped. */
export function openMpl2(data: Uint8Array): SubtitleInput {
  const src = new ByteSource(data);
  const queue = new SubtitleQueue(false), warnings: string[] = [];
  // avio_rb24 != 0xefbbbf: seek back 3 (which fails before offset 3, keeping the latched end of a short file).
  const bom = (src.r8() << 16) | (src.r8() << 8) | src.r8();
  if (bom !== 0xefbbbf) src.seek(src.tell() - 3);
  while (!src.feof()) {
    const pos = src.tell();
    const raw = getLine(src, 4096);
    if (!raw.length) break;
    const line = raw.slice(0, strcspn(raw, '\r\n'));
    const ts = mpl2ReadTs(line);
    if (!ts) continue;
    const sub = queue.insert(cstr(line, ts.at));
    sub.pos = BigInt(pos); sub.pts = ts.start; sub.duration = ts.duration;
  }
  queue.finalize(message => warnings.push(message));
  return openSubtitleQueue('mpl2', 'mpl2', {num: 1n, den: 10n}, queue, null, warnings, []);
}

// ---------------------------------------------------------------------------------------------------------------------
// LRC

/** ff_lrc_metadata_conv (native, generic) in table order. */
export const LRC_METADATA_CONV: readonly (readonly [string, string])[] = [['ti', 'title'], ['al', 'album'], ['ar', 'artist'], ['au', 'author'], ['by', 'creator'], ['re', 'encoder'], ['ve', 'encoder_version']];

const upper = (c: number): number => (c >= 97 && c <= 122 ? c - 32 : c);
/** av_strcasecmp. */
export function strcasecmp(a: string, b: string): number {
  for (let i = 0; ; i++) {
    const x = i < a.length ? upper(a.charCodeAt(i)) : 0, y = i < b.length ? upper(b.charCodeAt(i)) : 0;
    if (x !== y || !x) return x - y;
  }
}
/**
 * An AVDictionary of C strings in entry order: av_dict_get without AV_DICT_MATCH_CASE, av_dict_set replacing (or
 * deleting with a null value) the first match by moving the last entry into its slot, AV_DICT_DONT_OVERWRITE,
 * AV_DICT_MULTIKEY with AV_DICT_DEDUP.
 */
export class SubtitleDict {
  readonly entries: [string, string][] = [];
  constructor(entries: readonly (readonly [string, string])[] = []) { for (const [key, value] of entries) this.entries.push([key, value]); }
  find(key: string, after = -1, ignoreSuffix = false): number {
    for (let i = after + 1; i < this.entries.length; i++) {
      const candidate = this.entries[i]![0];
      if (ignoreSuffix ? candidate.length >= key.length && strcasecmp(candidate.slice(0, key.length), key) === 0 : strcasecmp(candidate, key) === 0) return i;
    }
    return -1;
  }
  set(key: string, value: string | null, options: {readonly dontOverwrite?: boolean; readonly multikeyDedup?: boolean} = {}): void {
    let index = -1;
    if (!options.multikeyDedup) index = this.find(key);
    else for (let at = this.find(key); at >= 0; at = this.find(key, at)) if (value !== null && this.entries[at]![1] === value) return;
    if (index >= 0) {
      if (options.dontOverwrite) return;
      const last = this.entries.pop()!;
      if (index < this.entries.length) this.entries[index] = last;
    }
    if (value !== null) this.entries.push([key, value]);
  }
}
/** ff_metadata_conv(pm, d_conv, s_conv): the entries rebuilt in order through the tables with MULTIKEY|DEDUP. */
export function metadataConv(source: readonly (readonly [string, string])[], toNative: boolean): SubtitleDict {
  const destination = new SubtitleDict();
  for (const [entryKey, value] of source) {
    let key = entryKey;
    for (const [native, generic] of LRC_METADATA_CONV) {
      if (!toNative && strcasecmp(key, native) === 0) { key = generic; break; }
      if (toNative && strcasecmp(key, generic) === 0) { key = native; break; }
    }
    destination.set(key, value, {multikeyDedup: true});
  }
  return destination;
}

/** lrc_probe: 50 for a timestamp, 40 for an offset: or known metadata item, 5 for any other leading bracket, else 0. */
export function lrcProbeScore(head: Uint8Array): number {
  // AVProbeData buffers are followed by AVPROBE_PADDING_SIZE zero bytes.
  const byte = (i: number): number => head[i] ?? 0;
  let offset = 0;
  if (byte(0) === 0xef && byte(1) === 0xbb && byte(2) === 0xbf) offset += 3;
  while (byte(offset) === 10 || byte(offset) === 13) offset++;
  if (byte(offset) !== 91) return 0;
  offset++;
  const text = (at: number, length: number): string => { let out = ''; for (let i = 0; i < length; i++) out += String.fromCharCode(byte(at + i)); return out; };
  if (text(offset, 7) === 'offset:') return 40;
  let rest = '';
  for (let i = offset; i < head.length && head[i] !== 0; i += 1) rest += String.fromCharCode(head[i]!);
  if (cSscanf(rest, '%lld:%llu.%llu]').count === 3) return 50;
  for (const [native] of LRC_METADATA_CONV) if (byte(offset + native.length) === 58 && text(offset, native.length) === native) return 40;
  return 5;
}

/** find_header: the offset of "[" + a lowercase letter after leading blanks, or -1. */
function findHeader(p: string): number {
  let offset = 0;
  while (p[offset] === ' ' || p[offset] === '\t') offset++;
  const next = p[offset + 1];
  return p[offset] === '[' && next !== undefined && next >= 'a' && next <= 'z' ? offset : -1;
}
/** count_ts: the length of the leading blanks and bracketed timestamp characters. */
function countTs(p: string): number {
  let offset = 0, inBrackets = 0;
  for (;;) {
    const c = p[offset];
    if (c === ' ' || c === '\t') offset++;
    else if (c === '[') { offset++; inBrackets++; }
    else if (c === ']' && inBrackets) { offset++; inBrackets--; }
    else if (inBrackets && c !== undefined && (c === ':' || c === '.' || c === '-' || (c >= '0' && c <= '9'))) offset++;
    else break;
  }
  return offset;
}

export class LrcTimestampRefusal extends SubtitleDemuxError {
  constructor(message: string) { super('unsupported', message); }
}
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';
const isHexDigit = (c: string | undefined): boolean => c !== undefined && /^[0-9a-fA-F]$/.test(c);
/**
 * The %lf conversion of av_sscanf (libavutil/avsscanf.c, musl's floatscan in scanf mode) from `at`: blanks, a sign, then
 * inf/infinity, nan[(chars)] or a decimal mantissa (digits with one radix point) with an optional exponent that must have
 * digits. Returns the value and the end index, or null for a matching failure. Hexadecimal mantissas are refused.
 */
function avScanDouble(s: string, at: number): {readonly value: number; readonly end: number} | null {
  let i = at;
  while (i < s.length && ' \t\n\v\f\r'.includes(s[i]!)) i++;
  const begin = i;
  let sign = 1;
  if (s[i] === '+' || s[i] === '-') { if (s[i] === '-') sign = -1; i++; }
  let k = 0;
  while (k < 8 && s[i + k]?.toLowerCase() === 'infinity'[k]) k++;
  if (k === 3 || k === 8) return {value: sign * Infinity, end: i + k};
  if (k) return null;
  while (k < 3 && s[i + k]?.toLowerCase() === 'nan'[k]) k++;
  if (k === 3) {
    i += 3;
    if (s[i] !== '(') return {value: NaN, end: i};
    for (let j = i + 1; ; j++) {
      const c = s[j];
      if (c !== undefined && /^[0-9A-Za-z_]$/.test(c)) continue;
      return c === ')' ? {value: NaN, end: j + 1} : null;
    }
  }
  if (k) return null;
  if (s[i] === '0' && (s[i + 1] === 'x' || s[i + 1] === 'X')) {
    if (isHexDigit(s[i + 2]) || (s[i + 2] === '.' && isHexDigit(s[i + 3]))) throw new LrcTimestampRefusal('Hexadecimal LRC timestamp seconds are not implemented');
    return null;
  }
  let digits = 0;
  while (isDigit(s[i])) { i++; digits++; }
  if (s[i] === '.') { i++; while (isDigit(s[i])) { i++; digits++; } }
  if (!digits) return null;
  if (s[i] === 'e' || s[i] === 'E') {
    let e = i + 1;
    if (s[e] === '+' || s[e] === '-') e++;
    if (!isDigit(s[e])) return null;
    while (isDigit(s[e])) e++;
    i = e;
  }
  return {value: Number(s.slice(begin, i)), end: i};
}
/**
 * av_sscanf(p, "%2[[-]%" SCNu32 ":%lf]") as lrcdec.c read_ts calls it: the conversion count (-1 for an empty input) and the
 * assigned prefix (one or two of '[' and '-', no blank skipping), minutes (%u: blanks, sign, decimal digits, narrowed to
 * 32 bits) and seconds.
 */
export function avScanLrcTimestamp(p: string): {readonly count: number; readonly prefix: string; readonly mm: number; readonly ss: number} {
  if (!p.length) return {count: -1, prefix: '', mm: 0, ss: 0};
  let k = 0;
  while (k < 2 && (p[k] === '[' || p[k] === '-')) k++;
  if (!k) return {count: 0, prefix: '', mm: 0, ss: 0};
  const prefix = p.slice(0, k);
  const mmScan = cSscanf(p.slice(k), '%u%n');
  if (mmScan.count !== 1) return {count: 1, prefix, mm: 0, ss: 0};
  const mm = mmScan.values[0] as number;
  const at = k + (mmScan.values[1] as number);
  if (p[at] !== ':') return {count: 2, prefix, mm, ss: 0};
  const ss = avScanDouble(p, at + 1);
  return ss === null ? {count: 2, prefix, mm, ss: 0} : {count: 3, prefix, mm, ss: ss.value};
}
/**
 * lrcdec.c read_ts on the C string `p`: the length up to and including the first ']' after a "[mm:ss.xx]" timestamp
 * (seconds in [0, 60], llrint((mm * 60 + ss) * AV_TIME_BASE), negated after "[-"), or null for 0.
 */
export function lrcReadTs(p: string): {readonly length: number; readonly start: bigint} | null {
  let offset = 0;
  while (p[offset] === ' ' || p[offset] === '\t') offset++;
  if (p[offset] !== '[') return null;
  const scan = avScanLrcTimestamp(p);
  const seconds = scan.ss;
  if (scan.count !== 3 || scan.prefix[0] !== '[' || seconds < 0 || seconds > 60 || !Number.isFinite(seconds)) return null;
  // uint32_t mm * 60 wraps, then the double sum is scaled by AV_TIME_BASE and rounded half to even (llrint).
  const minutes = Number(BigInt.asUintN(32, BigInt(scan.mm) * 60n));
  let start = llrint((minutes + seconds) * 1000000);
  if (scan.prefix[1] === '-') start = -start;
  do offset++; while (offset < p.length && p[offset] !== '\0' && p[offset - 1] !== ']');
  return {length: offset, start};
}
/** llrint in the default rounding mode (half to even) for values in the int64 range. */
function llrint(value: number): bigint {
  const floor = Math.floor(value), diff = value - floor;
  let rounded = diff > 0.5 ? floor + 1 : diff < 0.5 ? floor : (floor % 2 === 0 ? floor : floor + 1);
  if (!Number.isFinite(rounded)) rounded = 0;
  return BigInt(rounded);
}
const clip64 = (value: bigint): bigint => (value < INT64_MIN / 4n ? INT64_MIN / 4n : value > INT64_MAX / 4n ? INT64_MAX / 4n : value);

/**
 * lrc_read_header over the whole file: time base 1/1000000, lines read byte by byte without CR (the line feed kept, a
 * NUL byte appended at the end of the file), "[key:value]" header lines into the metadata (offset read as the
 * timestamp offset in ticks), one event per leading timestamp with the rest of the line as payload and duration -1,
 * then the queue and the native-to-generic metadata conversion.
 */
export function openLrc(data: Uint8Array): SubtitleInput {
  const src = new ByteSource(data);
  const queue = new SubtitleQueue(false), warnings: string[] = [];
  const metadata = new SubtitleDict();
  let tsOffset = 0n;
  while (!src.feof()) {
    const pos = src.tell();
    let line = '';
    while (!src.feof()) {
      const c = src.r8();
      if (c !== 13) line += String.fromCharCode(c);
      if (c === 10) break;
    }
    const str = cstr(line);
    if (findHeader(str) >= 0) {
      const colon = str.indexOf(':');
      if (colon < 0) continue;
      const bracket = str.indexOf(']');
      if (bracket < 0) continue;
      const cut = (text: string, index: number) => text.slice(0, index) + '\0' + text.slice(index + 1);
      const split = cut(cut(str, bracket), colon);
      const key = cstr(split, 1), value = cstr(split, colon + 1);
      let parsed = false;
      if (key === 'offset') {
        const scan = cSscanf(value, '%lld');
        if (scan.count === 1) { tsOffset = scan.values[0] as bigint; parsed = true; }
      }
      if (!parsed) metadata.set(key, value);
      tsOffset = clip64(tsOffset);
    } else {
      const length = countTs(str);
      let at = 0;
      for (;;) {
        const ts = lrcReadTs(str.slice(at));
        if (!ts) break;
        const start = clip64(ts.start);
        at += ts.length;
        const sub = queue.insert(line.slice(length));
        sub.pos = BigInt(pos); sub.pts = start - tsOffset; sub.duration = -1n;
      }
    }
  }
  queue.finalize(message => warnings.push(message));
  const converted = metadataConv(metadata.entries, false);
  return openSubtitleQueue('lrc', 'text', {num: 1n, den: 1000000n}, queue, null, warnings, converted.entries);
}
