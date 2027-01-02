// SPDX-License-Identifier: LGPL-2.1-or-later
// Text subtitle demuxing adapted from FFmpeg 9.0.2 libavformat/subtitles.c (FFTextReader, ff_text_r8/peek/eof/pos,
// ff_subtitles_read_line, FFDemuxSubtitlesQueue insert/finalize/drop_dups/read/seek), libavformat/srtdec.c (srt_probe,
// get_event_info, add_event, srt_read_header) and libavformat/assdec.c (ass_probe, read_dialogue, get_line,
// ass_read_header), libavformat/webvttdec.c (webvtt_probe, read_ts, webvtt_read_header) with subtitles.c's
// ff_subtitles_read_text_chunk/ff_subtitles_read_chunk. See ../../NOTICE-SUBTITLES and ../../NOTICE-WEBVTT.
//
// Text is handled as byte strings (one UTF-16 code unit per byte) so C string semantics carry over unchanged.
import {cSscanf, cStrtol, cAtoi} from '@edge-ffmpeg/avutil';

export const AV_NOPTS_VALUE = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const int64 = (value: bigint): bigint => BigInt.asIntN(64, value);
const int32 = (value: bigint): bigint => BigInt.asIntN(32, value);

/** The byte string of raw bytes (latin1 view). */
export function byteString(bytes: Uint8Array, start = 0, end = bytes.length): string {
  let text = '';
  for (let i = start; i < end; i += 8192) text += String.fromCharCode(...bytes.subarray(i, Math.min(end, i + 8192)));
  return text;
}
export function stringBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

export class SubtitleDemuxError extends Error {
  constructor(readonly code: 'invalid-data' | 'unsupported', message: string) { super(message); }
}

/** AVIOContext read semantics over an in-memory file: avio_r8 yields 0 at the end and latches eof_reached. */
export class ByteSource {
  offset = 0;
  eofReached = false;
  constructor(readonly data: Uint8Array) {}
  r8(): number {
    if (this.offset < this.data.length) return this.data[this.offset++]!;
    this.eofReached = true;
    return 0;
  }
  /** avio_feof: a latched EOF is re-checked by refilling, which stays at the end. */
  feof(): boolean { return this.eofReached; }
  tell(): number { return this.offset; }
  /** avio_seek to an absolute offset: negative offsets fail (EINVAL) without effect; success clears eof_reached. */
  seek(offset: number): boolean {
    if (offset < 0) return false;
    this.offset = Math.min(offset, this.data.length);
    this.eofReached = false;
    return true;
  }
}

/**
 * FFTextReader for UTF-8 input. ff_text_init_avio reads two (UTF-16 BOM check) or three (UTF-8 BOM check) bytes into its
 * look-ahead buffer; a UTF-16 BOM is refused here (UTF-16 conversion is outside the scoped subset).
 */
export class TextReader {
  readonly #src: ByteSource;
  readonly #buf: number[] = [];
  #bufPos = 0;
  constructor(data: Uint8Array) {
    this.#src = new ByteSource(data);
    for (let i = 0; i < 2; i++) this.#buf.push(this.#src.r8());
    if ((this.#buf[0] === 0xff && this.#buf[1] === 0xfe) || (this.#buf[0] === 0xfe && this.#buf[1] === 0xff))
      throw new SubtitleDemuxError('unsupported', 'UTF-16 subtitle input is not supported (only UTF-8 text is implemented)');
    this.#buf.push(this.#src.r8());
    if (this.#buf[0] === 0xef && this.#buf[1] === 0xbb && this.#buf[2] === 0xbf) this.#bufPos = 3;
  }
  pos(): number { return this.#src.tell() - this.#buf.length + this.#bufPos; }
  r8(): number {
    if (this.#bufPos < this.#buf.length) return this.#buf[this.#bufPos++]!;
    return this.#src.r8();
  }
  eof(): boolean { return this.#bufPos >= this.#buf.length && this.#src.feof(); }
  peek(): number {
    if (this.#bufPos < this.#buf.length) return this.#buf[this.#bufPos]!;
    const c = this.r8();
    if (!this.#src.feof()) { this.#buf.length = 0; this.#buf.push(c); this.#bufPos = 0; }
    return c;
  }
  /** ff_text_read: exactly `size` bytes (zeros past the end). */
  read(size: number): string { let text = ''; for (let i = 0; i < size; i++) text += String.fromCharCode(this.r8()); return text; }
  /** ff_subtitles_read_line into a `size`-byte buffer: the line (or -1 for AVERROR_INVALIDDATA on an early NUL). */
  readLine(size: number): {readonly length: number; readonly line: string} {
    let line = '';
    let result = -2;
    while (line.length + 1 < size) {
      const c = this.r8();
      if (!c) { result = this.eof() ? line.length : -1; break; }
      if (c === 13 || c === 10) break;
      line += String.fromCharCode(c);
    }
    if (result !== -2) return {length: result, line};
    while (this.peek() === 13) this.r8();
    if (this.peek() === 10) this.r8();
    return {length: line.length, line};
  }
}

/** AV_PKT_DATA_SUBTITLE_POSITION: x1, y1, x2, y2 as signed 32-bit values (written little-endian). */
export type SubtitlePosition = readonly [number, number, number, number];
/** One demuxed subtitle event (AVPacket fields the text subtitle path uses). */
export interface SubtitlePacket {
  /** Payload bytes as a byte string. */
  readonly data: string;
  /** In the stream time base; AV_NOPTS_VALUE when unknown. */
  readonly pts: bigint;
  readonly duration: bigint;
  /** File position of the event. */
  readonly pos: bigint;
  readonly position: SubtitlePosition | null;
  /** AV_PKT_DATA_WEBVTT_IDENTIFIER (webvtt only; absent or null when the cue has no identifier). */
  readonly identifier?: string | null;
  /** AV_PKT_DATA_WEBVTT_SETTINGS (webvtt only; absent or null when the cue has no settings). */
  readonly settings?: string | null;
  /** True when the demuxer's pts was in libavformat's relative range: pts has been moved down by RELATIVE_TS_BASE. */
  readonly relative?: boolean;
}
export interface QueueEntry { data: string; pts: bigint; duration: bigint; pos: bigint; position: SubtitlePosition | null; identifier?: string | null; settings?: string | null }
/** The C string view of a payload (strcmp stops at the first NUL). */
const cPayload = (data: string): string => { const nul = data.indexOf('\0'); return nul < 0 ? data : data.slice(0, nul); };

/**
 * qsort(3) of the darwin-arm64 reference's libc (Apple Libc stdlib/FreeBSD/qsort.c: Bentley and McIlroy's "Engineering a
 * Sort Function" with Apple's changes): a recursion depth limit of 2 * (flsl(n) - 1) that falls back to heapsort(3),
 * insertion sort up to 7 elements, median of three (ninther above 40), the split-end partition with equal elements
 * swapped to the ends and then to the middle, a bounded switch to insertion sort (at most 1 + n / 4 swaps, else the
 * recursion continues on the partly sorted array) when a partition pass swapped nothing, recursion on the left part and
 * iteration on the right one. It is not stable, so the order of elements that compare equal is the one Native gets.
 * The algorithm was pinned against the reference host's qsort (same comparison sequence on tests/fixtures/subtitles/
 * qsort-order.txt's arrays, including heapsort fallbacks).
 */
export function libcQsort<T>(items: T[], cmp: (a: T, b: T) => number): void {
  const swap = (i: number, j: number): void => { const t = items[i]!; items[i] = items[j]!; items[j] = t; };
  const vecswap = (i: number, j: number, n: number): void => { for (let k = 0; k < n; k++) swap(i + k, j + k); };
  const c = (i: number, j: number): number => cmp(items[i]!, items[j]!);
  const med3 = (a: number, b: number, d: number): number => (c(a, b) < 0 ? (c(b, d) < 0 ? b : c(a, d) < 0 ? d : a) : c(b, d) > 0 ? b : c(a, d) < 0 ? a : d);
  /** The bounded insertion sort: true when it finished, false when it gave up after `limit` swaps. */
  const boundedInsertion = (a: number, n: number, limit: number): boolean => {
    let swaps = 0;
    for (let pm = a + 1; pm < a + n; pm++) {
      for (let pl = pm; pl > a && c(pl - 1, pl) > 0; pl--) {
        swap(pl, pl - 1);
        if (++swaps > limit) return false;
      }
    }
    return true;
  };
  const sort = (start: number, count: number, depth: number): void => {
    let a = start, n = count, depthLimit = depth;
    for (;;) {
      if (depthLimit-- <= 0) { libcHeapsort(items, a, n, cmp); return; }
      let swapped = false;
      if (n <= 7) { boundedInsertion(a, n, Infinity); return; }
      let pm = a + (n >> 1);
      if (n > 7) {
        let pl = a, pn = a + n - 1;
        if (n > 40) {
          const d = n >> 3;
          pl = med3(pl, pl + d, pl + 2 * d);
          pm = med3(pm - d, pm, pm + d);
          pn = med3(pn - 2 * d, pn - d, pn);
        }
        pm = med3(pl, pm, pn);
      }
      swap(a, pm);
      let pa = a + 1, pb = a + 1, pc = a + n - 1, pd = a + n - 1;
      for (;;) {
        let r: number;
        while (pb <= pc && (r = c(pb, a)) <= 0) {
          if (r === 0) { swapped = true; swap(pa, pb); pa++; }
          pb++;
        }
        while (pb <= pc && (r = c(pc, a)) >= 0) {
          if (r === 0) { swapped = true; swap(pc, pd); pd--; }
          pc--;
        }
        if (pb > pc) break;
        swap(pb, pc);
        swapped = true;
        pb++; pc--;
      }
      const pn = a + n;
      let d = Math.min(pa - a, pb - pa);
      vecswap(a, pb - d, d);
      d = Math.min(pd - pc, pn - pd - 1);
      vecswap(pb, pn - d, d);
      // Switch to insertion sort, abandoned ("nevermind") after 1 + n / 4 swaps.
      if (!swapped && boundedInsertion(a, n, 1 + Math.floor(n / 4))) return;
      let r = pb - pa;
      if (r > 1) sort(a, r, depthLimit);
      r = pd - pc;
      if (r <= 1) return;
      a = pn - r; n = r;
    }
  };
  const flsl = (x: number): number => (x ? 32 - Math.clz32(x) : 0);
  sort(0, items.length, 2 * (flsl(items.length) - 1));
}
/** heapsort(3) of FreeBSD heapsort.c over items[start, start + n) (the depth-limit fallback of the Apple qsort). */
function libcHeapsort<T>(items: T[], start: number, nmemb: number, cmp: (a: T, b: T) => number): void {
  if (nmemb <= 1) return;
  // Items are numbered from 1 to nmemb.
  const at = (i: number): T => items[start + i - 1]!;
  const set = (i: number, value: T): void => { items[start + i - 1] = value; };
  let n = nmemb;
  for (let l = Math.floor(n / 2) + 1; --l;) {
    for (let parI = l, childI = parI * 2; childI <= n; parI = childI, childI = parI * 2) {
      if (childI < n && cmp(at(childI), at(childI + 1)) < 0) childI++;
      if (cmp(at(childI), at(parI)) <= 0) break;
      const t = at(parI); set(parI, at(childI)); set(childI, t);
    }
  }
  while (n > 1) {
    const k = at(n);
    set(n, at(1));
    --n;
    let parI = 1;
    for (let childI = 2; childI <= n; parI = childI, childI = parI * 2) {
      if (childI < n && cmp(at(childI), at(childI + 1)) < 0) childI++;
      set(parI, at(childI));
    }
    for (;;) {
      const childI = parI;
      parI = Math.floor(childI / 2);
      if (childI === 1 || cmp(k, at(parI)) < 0) { set(childI, k); break; }
      set(childI, at(parI));
    }
  }
}

/** FFDemuxSubtitlesQueue with SUB_SORT_TS_POS. */
export class SubtitleQueue {
  subs: QueueEntry[] = [];
  current = 0;
  constructor(readonly keepDuplicates: boolean) {}
  insert(data: string): QueueEntry {
    const entry: QueueEntry = {data, pts: 0n, duration: 0n, pos: -1n, position: null};
    this.subs.push(entry);
    return entry;
  }
  /**
   * ff_subtitles_queue_insert with merge: the data is appended to the last event, or (on an empty queue) becomes a new
   * event with av_packet_alloc's pts 0, duration 0 and pos -1.
   */
  insertMerged(data: string): QueueEntry {
    const last = this.subs.at(-1);
    if (!last) return this.insert(data);
    last.data += data;
    return last;
  }
  /**
   * ff_subtitles_queue_finalize: the libc qsort by (pts, pos) (the reference's FreeBSD-derived qsort, so events with
   * equal pts and pos keep Native's order), duration repair, drop_dups.
   */
  finalize(warn: (message: string) => void): void {
    if (!this.subs.length) return;
    const sign = (a: bigint, b: bigint) => (a > b ? 1 : a < b ? -1 : 0);
    libcQsort(this.subs, (a, b) => (a.pts === b.pts ? sign(a.pos, b.pos) : sign(a.pts, b.pts)));
    for (let i = 0; i < this.subs.length; i++) {
      const sub = this.subs[i]!, next = this.subs[i + 1];
      if (sub.duration < 0n && next && BigInt.asUintN(64, next.pts - sub.pts) <= INT64_MAX) sub.duration = int64(next.pts - sub.pts);
    }
    if (!this.keepDuplicates) {
      let drop = 0;
      const kept: QueueEntry[] = [];
      for (const sub of this.subs) {
        const last = kept.at(-1);
        // strcmp of the payloads: C strings end at the first NUL (only lrc payloads can contain one).
        if (last && sub.pts === last.pts && sub.duration === last.duration && cPayload(sub.data) === cPayload(last.data)) drop++;
        else kept.push(sub);
      }
      if (drop) { this.subs = kept; warn(`Dropping ${drop} duplicated subtitle events`); }
    }
  }
  /** ff_subtitles_queue_seek for stream 0 without AVSEEK_FLAG_BYTE/FRAME; false for AVERROR(ERANGE). */
  seek(minTs: bigint, ts: bigint, maxTs: bigint): boolean {
    const q = this.subs;
    if (!q.length) return false;
    let s1 = 0, s2 = q.length - 1, idx: number;
    for (;;) {
      if (s1 === s2) { idx = s1; break; }
      if (s1 === s2 - 1) { idx = q[s1]!.pts <= q[s2]!.pts ? s1 : s2; break; }
      const mid = (s1 + s2) >> 1;
      if (q[mid]!.pts <= ts) s1 = mid; else s2 = mid;
    }
    for (let i = idx; i < q.length && q[i]!.pts < minTs; i++) idx = i;
    for (let i = idx; i > 0 && q[i]!.pts > maxTs; i--) idx = i;
    const selected = q[idx]!.pts;
    if (selected < minTs || selected > maxTs) return false;
    for (let i = idx - 1; i >= 0; i--) {
      const sub = q[i]!;
      if (sub.duration <= 0n) continue;
      if (sub.pts >= minTs && sub.pts > selected - sub.duration) idx = i;
      else break;
    }
    this.current = idx;
    return true;
  }
}

export type SubtitleFormat = 'srt' | 'ass' | 'webvtt' | 'microdvd' | 'mpl2' | 'lrc' | 'sami' | 'subviewer' | 'subviewer1' | 'vplayer' | 'realtext' | 'jacosub' | 'stl' | 'pjs' | 'mpsub' | 'aqtitle';
export type SubtitleCodec = 'subrip' | 'ass' | 'webvtt' | 'microdvd' | 'mpl2' | 'text' | 'sami' | 'subviewer' | 'subviewer1' | 'vplayer' | 'realtext' | 'jacosub' | 'stl' | 'pjs';
/** An opened text subtitle input: one subtitle stream whose packets come from the finalized queue. */
export interface SubtitleInput {
  readonly format: SubtitleFormat;
  readonly codec: SubtitleCodec;
  /** 1/1000 for srt and webvtt, 1/100 for ass, 1/10 for mpl2, 1/1000000 for lrc, the frame duration for microdvd. */
  readonly timeBase: {readonly num: bigint; readonly den: bigint};
  /** Codec extradata: the ASS script header, the MicroDVD {DEFAULT} tags; null when absent. */
  readonly extradata: string | null;
  /** The format (global) metadata in AVDictionary order, after the demuxer's metadata conversion (lrc only). */
  readonly metadata: readonly (readonly [string, string])[];
  /** Demuxer warnings in order (av_log WARNING level). */
  readonly warnings: readonly string[];
  /** The queue from its current read position (after seek). */
  packets(): readonly SubtitlePacket[];
  /** avformat_seek_file(ic, -1, INT64_MIN, ts, ts, 0) for the single stream, ts in AV_TIME_BASE units; false when it fails. */
  seek(timestampUs: bigint): boolean;
  /** Every queued packet regardless of the read position. */
  readonly all: readonly SubtitlePacket[];
}

function openQueue(format: 'srt' | 'ass' | 'webvtt', queue: SubtitleQueue, extradata: string | null, warnings: string[]): SubtitleInput {
  const timeBase = format === 'ass' ? {num: 1n, den: 100n} : {num: 1n, den: 1000n};
  return openSubtitleQueue(format, format === 'srt' ? 'subrip' : format, timeBase, queue, extradata, warnings, []);
}
/** libavformat/avformat_internal.h RELATIVE_TS_BASE. */
export const RELATIVE_TS_BASE = (1n << 63n) - 1n - (1n << 48n);
/** The opened input over a finalized queue, with avformat_seek_file for its single stream in `timeBase`. */
export function openSubtitleQueue(format: SubtitleFormat, codec: SubtitleCodec, timeBase: {readonly num: bigint; readonly den: bigint}, queue: SubtitleQueue,
  extradata: string | null, warnings: string[], metadata: readonly (readonly [string, string])[]): SubtitleInput {
  // read_frame_internal's return_packet: a pts (and the dts ff_subtitles_queue_read_packet copies from it) in
  // libavformat's relative range (is_relative) is moved down by RELATIVE_TS_BASE. compute_pkt_fields leaves a known pts
  // of a subtitle stream unchanged (pts_wrap_bits 64, no delay) and the queue (seeking) keeps the raw values.
  const freeze = (entry: QueueEntry): SubtitlePacket => Object.freeze(entry.pts > RELATIVE_TS_BASE - (1n << 48n) ? {...entry, pts: entry.pts - RELATIVE_TS_BASE, relative: true} : {...entry});
  const all = Object.freeze(queue.subs.map(freeze));
  return Object.freeze({
    format, codec, timeBase: Object.freeze({...timeBase}), extradata, warnings: Object.freeze(warnings), all,
    metadata: Object.freeze(metadata.map(entry => Object.freeze([entry[0], entry[1]] as const))),
    packets: () => all.slice(queue.current),
    seek(timestampUs: bigint): boolean {
      // avformat_seek_file with one stream: ts with av_rescale_q, min_ts INT64_MIN passes through (PASS_MINMAX), max_ts rounded down.
      const c = timeBase.num * 1000000n;
      const ts = rescaleNear(timestampUs, timeBase.den, c), maxTs = rescaleDown(timestampUs, timeBase.den, c);
      return queue.seek(-(1n << 63n), ts, maxTs);
    },
  });
}
/** av_rescale_rnd(a, b, c, AV_ROUND_NEAR_INF) for c > 0, b > 0 (av_rescale_q with 1/1000000 -> 1/den). */
function rescaleNear(a: bigint, b: bigint, c: bigint): bigint {
  const r = c / 2n;
  if (a < 0n) return -(((-a) * b + r) / c);
  return (a * b + r) / c;
}
function rescaleDown(a: bigint, b: bigint, c: bigint): bigint {
  if (a < 0n) return -(((-a) * b + c - 1n) / c);
  return (a * b) / c;
}

/** srt_probe over the probe buffer (the first 2048 bytes, av_probe_input_buffer's first window): 100 or 0. */
export function srtProbeScore(head: Uint8Array): number {
  let tr: TextReader;
  try { tr = new TextReader(head); } catch { return 0; }
  while (tr.peek() === 13 || tr.peek() === 10) tr.r8();
  const first = tr.readLine(64);
  if (first.length < 0) return 0;
  const number = cStrtol(first.line);
  if (number.value < 0n || number.end === 0) return 0;
  const second = tr.readLine(64);
  if (second.length < 0) return 0;
  const buf = second.line;
  const p = buf[0] === '-' ? buf.slice(1) : buf;
  if (p[0] !== undefined && p[0] >= '0' && p[0] <= '9' && buf.includes(' --> ') && cSscanf(buf, '%*d:%*d:%*d%*1[,.]%*d --> %*d:%*d:%*d%*1[,.]%d').count === 1) return 100;
  return 0;
}
/** ass_probe: "[Script Info]" after leading line breaks. */
export function assProbeScore(head: Uint8Array): number {
  let tr: TextReader;
  try { tr = new TextReader(head); } catch { return 0; }
  while (tr.peek() === 13 || tr.peek() === 10) tr.r8();
  return tr.read(13) === '[Script Info]' ? 100 : 0;
}

interface EventInfo { x1: number; x2: number; y1: number; y2: number; duration: bigint; pts: bigint; pos: bigint }
function getEventInfo(line: string): EventInfo | null {
  const scan = cSscanf(line, '%d:%d:%d%*1[,.]%d --> %d:%d:%d%*1[,.]%d%*[ ]X1:%d X2:%d Y1:%d Y2:%d');
  if (scan.count < 8) return null;
  const v = scan.values.map(value => BigInt(value as number));
  const [hh1, mm1, ss1, ms1, hh2, mm2, ss2, ms2] = v as [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint];
  const start = int64((hh1 * 3600n + mm1 * 60n + ss1) * 1000n + ms1), end = int64((hh2 * 3600n + mm2 * 60n + ss2) * 1000n + ms2);
  const coordinate = (i: number) => (scan.values[8 + i] as number | undefined) ?? -1;
  return {x1: coordinate(0), x2: coordinate(1), y1: coordinate(2), y2: coordinate(3), duration: int32(end - start), pts: start, pos: -1n};
}

const LINE_SIZE = 4096;
/** strtol(s, &end, 10) < 0 || end == s: the line is not (a possible) event number. */
const notANumber = (line: string): boolean => { const r = cStrtol(line); return r.value < 0n || r.end === 0; };

/** srt_read_header over the whole file. */
export function openSrt(data: Uint8Array): SubtitleInput {
  const tr = new TextReader(data);
  const queue = new SubtitleQueue(false), warnings: string[] = [];
  let buf = '', lineCache = '', hasEventInfo = false, ei: EventInfo | null = null;
  const addEvent = (info: EventInfo, appendCache: boolean): void => {
    if (appendCache && lineCache) buf += lineCache + '\n';
    lineCache = '';
    while (buf.endsWith('\n')) buf = buf.slice(0, -1);
    if (buf.length) {
      const sub = queue.insert(buf);
      buf = '';
      sub.pos = info.pos; sub.pts = info.pts; sub.duration = info.duration;
      if (info.x1 !== -1) sub.position = Object.freeze([info.x1, info.y1, info.x2, info.y2]) as SubtitlePosition;
    }
  };
  while (!tr.eof()) {
    const pos = tr.pos();
    const {length, line} = tr.readLine(LINE_SIZE);
    if (length < 0) break;
    if (!length || !line[0]) continue;
    const info = getEventInfo(line);
    if (!info) {
      if (!hasEventInfo) continue;
      if (lineCache) { buf += lineCache + '\n'; lineCache = ''; }
      if (notANumber(line)) buf += line + '\n';
      else lineCache = line;
    } else {
      if (hasEventInfo) {
        const cached = cStrtol(lineCache);
        const standaloneNumber = cached.value >= 0n && cached.end === lineCache.length;
        addEvent(ei!, !buf.length && !standaloneNumber);
      } else hasEventInfo = true;
      info.pos = BigInt(pos);
      ei = info;
    }
  }
  if (hasEventInfo) addEvent(ei!, true);
  queue.finalize(message => warnings.push(message));
  return openQueue('srt', queue, null, warnings);
}

/** ass_read_header over the whole file. */
export function openAss(data: Uint8Array): SubtitleInput {
  const tr = new TextReader(data);
  const queue = new SubtitleQueue(true), warnings: string[] = [];
  let header = '', readorder = 0;
  const getLine = (): {readonly pos: number; readonly line: string} => {
    const pos = tr.pos();
    let line = '';
    for (;;) {
      const c = tr.r8();
      if (!c) break;
      line += String.fromCharCode(c);
      if (c === 10) break;
    }
    return {pos, line};
  };
  for (;;) {
    const {pos, line} = getLine();
    if (!line) break;
    const scan = cSscanf(line, 'Dialogue: %*[^,],%d:%d:%d%*c%d,%d:%d:%d%*c%d,%n');
    const textPos = scan.values[8] as number | undefined;
    if (scan.count >= 8 && textPos !== undefined && textPos > 0) {
      const layer = cAtoi(line, 10);
      const v = scan.values.slice(0, 8).map(value => BigInt(value as number)) as [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint];
      const end = int64((v[4] * 3600n + v[5] * 60n + v[6]) * 100n + v[7]);
      const start = int64((v[0] * 3600n + v[1] * 60n + v[2]) * 100n + v[3]);
      const duration = int32(end - start);
      if (duration > 0n) {
        let dst = `${readorder >>> 0},${layer},${line.slice(textPos)}`;
        readorder = (readorder + 1) >>> 0;
        // The upstream strip loop: (len > 0 && last == '\r') || last == '\n'.
        while ((dst.length > 0 && dst.endsWith('\r')) || dst.endsWith('\n')) dst = dst.slice(0, -1);
        const sub = queue.insert(dst);
        sub.pos = BigInt(pos); sub.pts = start; sub.duration = duration;
        continue;
      }
    }
    header += line;
  }
  queue.finalize(message => warnings.push(message));
  return openQueue('ass', queue, header, warnings);
}

/** webvtt_probe: AVPROBE_SCORE_MAX for "WEBVTT" (after an optional UTF-8 BOM) followed by NUL, a line break, tab or space. */
export function webvttProbeScore(head: Uint8Array): number {
  let at = 0;
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) at = 3;
  // AVProbeData buffers carry AVPROBE_PADDING_SIZE zero bytes, so reads past the end see NUL.
  const byte = (i: number): number => head[at + i] ?? 0;
  for (let i = 0; i < 6; i++) if (byte(i) !== 'WEBVTT'.charCodeAt(i)) return 0;
  const next = byte(6);
  return next === 0 || next === 10 || next === 13 || next === 9 || next === 32 ? 100 : 0;
}

/**
 * ff_subtitles_read_chunk on the raw AVIOContext (no FFTextReader BOM handling): leading line breaks are skipped, a blank
 * line (two line feeds, or a CR counted after a CR), a NUL or the end of the file ends the chunk, a run of four buffered
 * line-break characters ends it too, and trailing line breaks are not kept.
 */
export function readChunk(src: ByteSource): string {
  let buf = '', eol = '', n = 0, nbEol = 0, lastWasCr = false;
  for (;;) {
    const c = src.r8();
    if (!c) break;
    const isEol = c === 13 || c === 10;
    if (n === 0 && isEol) continue;
    if (isEol) {
      nbEol += c === 10 || lastWasCr ? 1 : 0;
      if (nbEol === 2) break;
      eol += String.fromCharCode(c);
      // eol_buf[5]: the chunk ends once four characters are buffered.
      if (eol.length === 4) break;
      lastWasCr = c === 13;
      continue;
    }
    // A single line break followed by data is flushed; last_was_cr is deliberately not reset (as upstream).
    if (eol.length) { buf += eol; eol = ''; nbEol = 0; }
    buf += String.fromCharCode(c);
    n++;
  }
  return buf;
}

/** webvttdec.c read_ts: "%u:%u:%u.%u" or "%u:%u.%u" into ints, in milliseconds; null for AV_NOPTS_VALUE. */
function readWebvttTs(s: string): bigint | null {
  const int = (value: unknown): bigint => BigInt((value as number) | 0);
  const long = cSscanf(s, '%u:%u:%u.%u');
  if (long.count === 4) {
    const [hh, mm, ss, ms] = long.values.map(int) as [bigint, bigint, bigint, bigint];
    return (hh * 3600n + mm * 60n + ss) * 1000n + ms;
  }
  const short = cSscanf(s, '%u:%u.%u');
  if (short.count === 3) {
    const [mm, ss, ms] = short.values.map(int) as [bigint, bigint, bigint];
    return (mm * 60n + ss) * 1000n + ms;
  }
  return null;
}
/** strcspn over a C string from `at`: the length of the prefix without any of `reject`. */
function strcspn(s: string, at: number, reject: string): number {
  let i = at;
  while (i < s.length && !reject.includes(s[i]!)) i++;
  return i - at;
}

/**
 * webvtt_read_header over the whole file: the header, STYLE, REGION and NOTE blocks are skipped, each cue becomes one
 * packet (pts/duration in milliseconds, pos after the cue's chunk) carrying its identifier and settings as side data, and
 * the first block whose timing line does not parse ends reading. The queue drops consecutive duplicates.
 */
export function openWebvtt(data: Uint8Array): SubtitleInput {
  const src = new ByteSource(data);
  const queue = new SubtitleQueue(false), warnings: string[] = [];
  for (;;) {
    const cue = readChunk(src);
    if (!cue.length) break;
    const pos = src.tell();
    if (cue.startsWith('\xEF\xBB\xBFWEBVTT') || cue.startsWith('WEBVTT') || cue.startsWith('STYLE') || cue.startsWith('REGION') || cue.startsWith('NOTE')) continue;
    let p = 0, hasIdentifier = true;
    // An optional cue identifier: the first line, unless it contains "-->".
    for (let i = 0; i < cue.length && cue[i] !== '\n' && cue[i] !== '\r'; i++) if (cue.startsWith('-->', i)) { hasIdentifier = false; break; }
    let identifier = '';
    if (hasIdentifier) {
      const length = strcspn(cue, 0, '\r\n');
      identifier = cue.slice(0, length);
      p = length;
      if (cue[p] === '\r') p++;
      if (cue[p] === '\n') p++;
    }
    const start = readWebvttTs(cue.slice(p));
    if (start === null) break;
    const arrow = cue.indexOf('-->', p);
    if (arrow < 0) break;
    p = arrow + 2;
    do p++; while (cue[p] === ' ' || cue[p] === '\t');
    const end = readWebvttTs(cue.slice(p));
    if (end === null) break;
    p += strcspn(cue, p, '\n\r\t ');
    while (cue[p] === '\t' || cue[p] === ' ') p++;
    const settingsLength = strcspn(cue, p, '\r\n');
    const settings = cue.slice(p, p + settingsLength);
    p += settingsLength;
    if (cue[p] === '\r') p++;
    if (cue[p] === '\n') p++;
    const sub = queue.insert(cue.slice(p));
    sub.pos = BigInt(pos); sub.pts = start; sub.duration = end - start;
    sub.identifier = identifier.length ? identifier : null;
    sub.settings = settings.length ? settings : null;
  }
  queue.finalize(message => warnings.push(message));
  return openQueue('webvtt', queue, null, warnings);
}
