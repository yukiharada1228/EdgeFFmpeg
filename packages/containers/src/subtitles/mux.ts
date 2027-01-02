// SPDX-License-Identifier: LGPL-2.1-or-later
// Text subtitle muxing adapted from FFmpeg 9.0.2 libavformat/srtenc.c (srt_write_header, srt_write_packet),
// libavformat/assenc.c (write_header, insert_dialogue, purge_dialogues, write_packet, write_trailer) and
// libavformat/aviobuf.c (ffio_write_lines), and libavformat/webvttenc.c (webvtt_write_time, webvtt_write_header,
// webvtt_write_packet). See ../../NOTICE-SUBTITLES and ../../NOTICE-WEBVTT.
import {cStrtol, toInt32} from '@edge-ffmpeg/avutil';
import {AV_NOPTS_VALUE} from './demux.js';
import type {SubtitlePosition} from './demux.js';

/** One packet as the muxer receives it: timestamps already in the muxer's stream time base (1/1000 srt, 1/100 ass). */
export interface SubtitleMuxPacket {
  readonly data: string;
  readonly pts: bigint;
  readonly duration: bigint;
  readonly position: SubtitlePosition | null;
}

/** C printf "%0<width>d" (or "%d" for width 0) of an int. */
export function padInt(value: number, width: number): string {
  const negative = value < 0, digits = String(Math.abs(value));
  return (negative ? '-' : '') + digits.padStart(Math.max(0, width - (negative ? 1 : 0)), '0');
}
/** (int)(a / b) with C truncating division, then the int conversion. */
const cdiv = (a: bigint, b: bigint): number => toInt32(a / b);
/** C int % for ints: the sign follows the dividend. */
const cmod = (a: number, b: number): number => a % b + 0;

/** The srt muxer: one "index\nstart --> end[  X1..]\npayload\n\n" block per packet with usable timestamps. */
export class SrtMuxer {
  #index = 1;
  readonly warnings: string[] = [];
  /** srt_write_header: only subrip and text packets are accepted. */
  static checkCodec(codec: string): string | null {
    return codec === 'subrip' || codec === 'text' ? null : `Unsupported subtitles codec: ${codec}`;
  }
  header(): string { return ''; }
  packet(pkt: SubtitleMuxPacket): string {
    const s = pkt.pts, d = pkt.duration, p = pkt.position;
    if (s === AV_NOPTS_VALUE || d < 0n) {
      this.warnings.push(`Insufficient timestamps in event number ${this.#index}.`);
      return '';
    }
    const e = BigInt.asIntN(64, s + d);
    const stamp = (t: bigint) => `${padInt(cdiv(t, 3600000n), 2)}:${padInt(cmod(cdiv(t, 60000n), 60), 2)}:${padInt(cmod(cdiv(t, 1000n), 60), 2)},${padInt(toInt32(t % 1000n), 3)}`;
    let text = `${toInt32(BigInt(this.#index))}\n${stamp(s)} --> ${stamp(e)}`;
    if (p) text += `  X1:${padInt(p[0], 3)} X2:${padInt(p[2], 3)} Y1:${padInt(p[1], 3)} Y2:${padInt(p[3], 3)}`;
    text += '\n' + pkt.data + '\n\n';
    this.#index = (this.#index + 1) >>> 0;
    return text;
  }
  trailer(): string { return ''; }
}

/** C printf "%0<width>" PRId64 of an int64. */
function padInt64(value: bigint, width: number): string {
  const negative = value < 0n, digits = (negative ? -value : value).toString();
  return (negative ? '-' : '') + digits.padStart(Math.max(0, width - (negative ? 1 : 0)), '0');
}
/** webvttenc.c webvtt_write_time: [HH:]MM:SS.mmm with C truncating int64 division (hours only when positive). */
export function webvttTime(millisec: bigint): string {
  let ms = millisec;
  let sec = ms / 1000n;
  ms -= 1000n * sec;
  let min = sec / 60n;
  sec -= 60n * min;
  const hour = min / 60n;
  min -= 60n * hour;
  return (hour > 0n ? padInt64(hour, 2) + ':' : '') + `${padInt64(min, 2)}:${padInt64(sec, 2)}.${padInt64(ms, 3)}`;
}

/** One packet for the webvtt muxer: pts/duration in 1/1000 plus the WebVTT identifier and settings side data. */
export interface WebvttMuxPacket {
  readonly data: string;
  readonly pts: bigint;
  readonly duration: bigint;
  readonly identifier?: string | null;
  readonly settings?: string | null;
}
/** The webvtt muxer (webvttenc.c): "WEBVTT\n", then "\n[id\n]start --> end[ settings]\npayload\n" per packet. */
export class WebvttMuxer {
  /** FF_OFMT_FLAG_ONLY_DEFAULT_CODECS: only webvtt. */
  static checkCodec(codec: string): string | null {
    return codec === 'webvtt' ? null : 'webvtt muxer supports only codec webvtt for type subtitle';
  }
  header(): string { return 'WEBVTT\n'; }
  packet(pkt: WebvttMuxPacket): string {
    let text = '\n';
    if (pkt.identifier) text += pkt.identifier + '\n';
    text += `${webvttTime(pkt.pts)} --> ${webvttTime(BigInt.asIntN(64, pkt.pts + pkt.duration))}`;
    if (pkt.settings) text += ' ' + pkt.settings;
    return text + '\n' + pkt.data + '\n';
  }
  trailer(): string { return ''; }
}

/** ffio_write_lines(s, buf, size, NULL): every CR, LF or CRLF-terminated segment (and a final unterminated one) + "\n". */
export function writeLines(buf: string): string {
  let out = '', rest = buf;
  while (rest.length > 0) {
    let len = 0, last = '';
    for (; len < rest.length; len++) { last = rest[len]!; if (last === '\r' || last === '\n') break; }
    if (len === rest.length) last = rest[len - 1] ?? '';
    out += rest.slice(0, len) + '\n';
    rest = rest.slice(len + 1);
    if (rest.length > 0 && last === '\r' && rest[0] === '\n') rest = rest.slice(1);
  }
  return out;
}

interface DialogueLine { readorder: number; line: string; next: DialogueLine | null }

/** The ass muxer: the script header up to the [Events] Format line, dialogues in ReadOrder, then the header's tail. */
export class AssMuxer {
  #expected = 0;
  #cache: DialogueLine | null = null;
  #lastAdded: DialogueLine | null = null;
  #ssaMode = false;
  #trailer: string | null = null;
  readonly warnings: string[] = [];
  constructor(readonly ignoreReadorder = false) {}
  /** FF_OFMT_FLAG_ONLY_DEFAULT_CODECS: only ass. */
  static checkCodec(codec: string): string | null {
    return codec === 'ass' ? null : 'ass muxer supports only codec ass for type subtitle';
  }
  header(extradata: string | null): string {
    if (extradata === null || extradata.length === 0) return '';
    // The C code works on the NUL-terminated extradata string.
    const nul = extradata.indexOf('\0'), text = nul < 0 ? extradata : extradata.slice(0, nul);
    let headerSize = extradata.length;
    let at = text.indexOf('\n[Events]');
    if (at >= 0) at = text.indexOf('Format:', at);
    if (at >= 0) at = text.indexOf('\n', at);
    if (at >= 0) {
      headerSize = at + 1;
      if (extradata.length - headerSize) this.#trailer = extradata.slice(headerSize);
    }
    let out = writeLines(extradata.slice(0, headerSize));
    this.#ssaMode = !text.includes('\n[V4+ Styles]');
    if (!text.includes('\n[Events]')) out += `[Events]\nFormat: ${this.#ssaMode ? 'Marked' : 'Layer'}, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n`;
    return out;
  }
  #insert(dialogue: DialogueLine): void {
    let prev: DialogueLine | null = null, next: DialogueLine | null = null;
    if (this.#lastAdded) {
      for (let cur: DialogueLine | null = this.#lastAdded; cur; cur = cur.next) {
        if (cur.readorder > dialogue.readorder) break;
        prev = cur; next = cur.next;
      }
    }
    if (!prev) {
      next = this.#cache;
      for (let cur: DialogueLine | null = next; cur !== this.#lastAdded; cur = cur!.next) {
        if (cur!.readorder > dialogue.readorder) break;
        prev = cur; next = cur!.next;
      }
    }
    if (prev) prev.next = dialogue;
    else this.#cache = dialogue;
    if (next) dialogue.next = next;
    this.#lastAdded = dialogue;
  }
  #purge(force: boolean): string {
    let out = '';
    let dialogue = this.#cache;
    while (dialogue && (dialogue.readorder === this.#expected || force)) {
      const next: DialogueLine | null = dialogue.next;
      if (dialogue.readorder !== this.#expected) {
        this.warnings.push(`ReadOrder gap found between ${this.#expected} and ${dialogue.readorder}`);
        this.#expected = dialogue.readorder;
      }
      out += 'Dialogue: ' + dialogue.line + '\n';
      if (dialogue === this.#lastAdded) this.#lastAdded = next;
      dialogue = this.#cache = next;
      this.#expected = toInt32(BigInt(this.#expected) + 1n);
    }
    return out;
  }
  packet(pkt: SubtitleMuxPacket): string {
    const data = pkt.data, nul = data.indexOf('\0'), p0 = nul < 0 ? data : data.slice(0, nul);
    const start = pkt.pts, end = BigInt.asIntN(64, start + pkt.duration);
    const readorder = cStrtol(p0);
    const dialogueReadorder = toInt32(readorder.value);
    if (dialogueReadorder < this.#expected) this.warnings.push(`Unexpected ReadOrder ${dialogueReadorder}`);
    let p = readorder.end;
    if (p0[p] === ',') p++;
    if (this.#ssaMode && p0.startsWith('Marked=', p)) p += 7;
    const layer = cStrtol(p0, p);
    p = layer.end;
    if (p0[p] === ',') p++;
    let hh1 = cdiv(start, 360000n), mm1 = cmod(cdiv(start, 6000n), 60), hh2 = cdiv(end, 360000n), mm2 = cmod(cdiv(end, 6000n), 60);
    let ss1 = cmod(cdiv(start, 100n), 60), ms1 = toInt32(start % 100n), ss2 = cmod(cdiv(end, 100n), 60), ms2 = toInt32(end % 100n);
    if (hh1 > 9) { hh1 = 9; mm1 = 59; ss1 = 59; ms1 = 99; }
    if (hh2 > 9) { hh2 = 9; mm2 = 59; ss2 = 59; ms2 = 99; }
    let text = p0.slice(p), textLen = text.length;
    while (textLen > 0 && (text[textLen - 1] === '\r' || text[textLen - 1] === '\n')) textLen--;
    text = text.slice(0, textLen);
    const line = `${this.#ssaMode ? 'Marked=' : ''}${layer.value},${padInt(hh1, 0)}:${padInt(mm1, 2)}:${padInt(ss1, 2)}.${padInt(ms1, 2)},${padInt(hh2, 0)}:${padInt(mm2, 2)}:${padInt(ss2, 2)}.${padInt(ms2, 2)},${text}`;
    this.#insert({readorder: dialogueReadorder, line, next: null});
    return this.#purge(this.ignoreReadorder);
  }
  trailer(): string {
    let out = this.#purge(true);
    if (this.#trailer !== null) out += writeLines(this.#trailer);
    return out;
  }
}

/** One packet for the microdvd muxer: pts/duration in the stream time base (the input's, on stream copy). */
export interface MicrodvdMuxPacket { readonly data: string; readonly pts: bigint; readonly duration: bigint }
/**
 * The microdvd muxer (libavformat/microdvdenc.c): "{DEFAULT}{}" + extradata + "\n" when there is extradata, then
 * "{pts}{pts+duration}" (or "{}" for a negative duration), the payload and "\n" per packet. Only the microdvd codec is
 * accepted (FF_OFMT_FLAG_ONLY_DEFAULT_CODECS) and no encoder produces it, so only stream copy reaches the muxer.
 */
export class MicrodvdMuxer {
  static checkCodec(codec: string): string | null {
    return codec === 'microdvd' ? null : 'microdvd muxer supports only codec microdvd for type subtitle';
  }
  header(extradata: string | null): string { return extradata !== null && extradata.length > 0 ? `{DEFAULT}{}${extradata}\n` : ''; }
  packet(pkt: MicrodvdMuxPacket): string {
    return `{${pkt.pts}}` + (pkt.duration < 0n ? '{}' : `{${BigInt.asIntN(64, pkt.pts + pkt.duration)}}`) + pkt.data + '\n';
  }
  trailer(): string { return ''; }
}

/** One packet for the lrc muxer: pts in AV_TIME_BASE units (AV_NOPTS_VALUE packets write nothing). */
export interface LrcMuxPacket { readonly data: string; readonly pts: bigint }
/** lrcenc.c's precision option range. */
export const LRC_PRECISION_MIN = 1, LRC_PRECISION_MAX = 6;
/**
 * The lrc muxer (libavformat/lrcenc.c): "[key:value]\n" for every non-empty metadata entry (already converted to the LRC
 * names, line breaks replaced by spaces), a blank line, then one "[mm:ss.ff]line\n" per payload line with the fraction
 * rescaled (rounded to nearest) to `precision` digits, so a fraction can round up to 10^precision.
 */
export class LrcMuxer {
  readonly warnings: string[] = [];
  constructor(readonly precision = 2) {}
  /** lrc_write_header: subrip and text only. */
  static checkCodec(codec: string): string | null {
    return codec === 'subrip' || codec === 'text' ? null : `Unsupported subtitle codec: ${codec}`;
  }
  header(metadata: readonly (readonly [string, string])[]): string {
    let out = '';
    for (const [key, value] of metadata) {
      if (!value.length) continue;
      out += `[${key}:${value.replace(/[\r\n]/g, ' ')}]\n`;
    }
    return out + '\n';
  }
  packet(pkt: LrcMuxPacket): string {
    if (pkt.pts === AV_NOPTS_VALUE) return '';
    const data = pkt.data;
    let line = 0, end = data.length;
    while (end > line && (data[end - 1] === '\n' || data[end - 1] === '\r')) end--;
    if (line !== end) while (data[line] === '\n' || data[line] === '\r') line++;
    let fracMult = 1n;
    for (let i = 0; i < this.precision; i++) fracMult *= 10n;
    const abs = pkt.pts < 0n ? -pkt.pts : pkt.pts;
    const minutes = abs / 60000000n, seconds = (abs / 1000000n) % 60n, fraction = abs % 1000000n;
    // av_rescale_q(fraction, AV_TIME_BASE_Q, {1, frac_mult}) rounds to nearest, halves away from zero.
    const rescaled = (fraction * fracMult + 500000n) / 1000000n;
    const stamp = `[${pkt.pts < 0n ? '-' : ''}${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(rescaled).padStart(this.precision, '0')}]`;
    let out = '';
    for (let at: number | null = line; at !== null;) {
      const next = data.indexOf('\n', at);
      let size = end - at, following: number | null = null;
      if (next >= 0 && next < end) {
        size = next - at;
        if (next > at && data[next - 1] === '\r') size--;
        following = next + 1;
      }
      if (size > 0 && data[at] === '[') this.warnings.push("Subtitle starts with '[', may cause problems with LRC format.");
      out += stamp + data.slice(at, at + size) + '\n';
      at = following;
    }
    return out;
  }
  trailer(): string { return ''; }
}

/**
 * The jacosub muxer (libavformat/jacosubenc.c, adapted from FFmpeg 9.0.2; see ../../NOTICE-LEGACY-TEXT-SUBTITLES): the
 * codec extradata as the header, then every packet's bytes as they are (ff_raw_write_packet). jacosub is its only
 * codec (FF_OFMT_FLAG_ONLY_DEFAULT_CODECS).
 */
export class JacosubMuxer {
  static checkCodec(codec: string): string | null {
    return codec === 'jacosub' ? null : 'jacosub muxer supports only codec jacosub for type subtitle';
  }
  header(extradata: string | null): string { return extradata ?? ''; }
  packet(pkt: {readonly data: string}): string { return pkt.data; }
}
