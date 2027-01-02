// SPDX-License-Identifier: LGPL-2.1-or-later
// Legacy text subtitle decoders adapted from FFmpeg 9.0.2 libavcodec/samidec.c (sami_paragraph_to_ass,
// sami_decode_frame), libavcodec/subviewerdec.c (subviewer_event_to_ass), libavcodec/realtextdec.c (rt_event_to_ass),
// libavcodec/jacosubdec.c (the ass_codes_map table, jacosub_to_ass with its directives, jacosub_decode_frame) and
// libavcodec/textdec.c (the vplayer, stl, pjs and subviewer1 decoders: text_decode_frame with the '|' line break), with
// libavcodec/htmlsubtitles.c (./html.ts), libavcodec/ass.c and libavutil/bprint.c (the bounded AVBPrint buffers these
// decoders use, which keep a prefix of size_max - 1 bytes). Byte strings throughout. See
// ../../NOTICE-LEGACY-TEXT-SUBTITLES.
import {toInt32} from '@edge-ffmpeg/avutil';
import {assDialog, assSubtitleHeaderDefault} from './ass.js';
import {SubtitleCodecError} from './codecs.js';
import {SubtitleConversionRefusal, htmlMarkupToAssBounded} from './html.js';
import {TextSubtitleDecoder} from './microdvd-mpl2-text.js';

/** The C string view of a packet (decoders stop at the first NUL). */
const cstr = (text: string): string => { const nul = text.indexOf('\0'); return nul < 0 ? text : text.slice(0, nul); };
/** av_isspace. */
const isSpace = (c: string | undefined): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\v' || c === '\f' || c === '\r';
const lower = (c: string): string => (c >= 'A' && c <= 'Z' ? String.fromCharCode(c.charCodeAt(0) + 32) : c);
const upper = (c: string): string => (c >= 'a' && c <= 'z' ? String.fromCharCode(c.charCodeAt(0) - 32) : c);
/** av_strncasecmp(s + at, prefix, prefix.length) == 0 over a C string. */
function startsWithCase(s: string, at: number, prefix: string): boolean {
  for (let i = 0; i < prefix.length; i++) {
    const c = s[at + i];
    if (c === undefined || lower(c) !== lower(prefix[i]!)) return false;
  }
  return true;
}
/** av_stristr(s + at, needle): the index of the first case-insensitive occurrence, or -1. */
function stristr(s: string, at: number, needle: string): number {
  for (let i = at; i + needle.length <= s.length; i++) if (startsWithCase(s, i, needle)) return i;
  return -1;
}
/** An AVBPrint's string with a size_max bound: the prefix of size_max - 1 bytes. */
const bounded = (text: string, sizeMax: number): string => (text.length < sizeMax ? text : text.slice(0, sizeMax - 1));
/** The next read order (an int incremented after each rect). */
const nextReadorder = (value: number): number => toInt32(BigInt(value) + 1n);

/**
 * The sami decoder: each packet's <P> paragraphs (the "Source" paragraph, kept across packets, as an italic speaker line)
 * through ff_htmlmarkup_to_ass, one dialogue per packet. A paragraph starting with "&nbsp;" fails the packet with
 * AVERROR(EPERM) ("Operation not permitted"), an ASS conversion reaching its buffer with AVERROR(ENOMEM) ("Cannot
 * allocate memory"). Its AVBPrint buffers hold 2047 bytes.
 */
export class SamiDecoder {
  #readorder = 0;
  #source = '';
  readonly warnings: string[] = [];
  constructor(readonly bitexact = false) {}
  get subtitleHeader(): string { return assSubtitleHeaderDefault(this.bitexact); }
  decode(data: string): string | null {
    if (data.length <= 0) return null;
    const full = this.#paragraphToAss(cstr(data));
    const dialog = assDialog(this.#readorder, 0, null, null, full);
    this.#readorder = nextReadorder(this.#readorder);
    return dialog;
  }
  /** sami_paragraph_to_ass: the full text, or a SubtitleCodecError for AVERROR(EPERM) or AVERROR(ENOMEM). */
  #paragraphToAss(src: string): string {
    const SIZE = 2048;
    let content = '', p = 0;
    for (;;) {
      let dst: 'content' | 'source' = 'content', prevSpace = false;
      p = stristr(src, p, '<P');
      if (p < 0) break;
      const after = src[p + 2];
      if (after !== '>' && !isSpace(after)) { p++; continue; }
      if (content.length) content = bounded(content + '\\N', SIZE);
      // av_strtok(p, ">", &saveptr): no delimiter after the tag ends the parse.
      const close = src.indexOf('>', p + 1);
      if (close < 0) break;
      const tag = src.slice(p, close);
      p = close + 1;
      if (stristr(tag, 0, 'ID=Source') >= 0 || stristr(tag, 0, 'ID="Source"') >= 0) { dst = 'source'; this.#source = ''; }
      let out = dst === 'source' ? this.#source : content;
      const append = (text: string): void => { out = bounded(out + text, SIZE); };
      while (isSpace(src[p])) p++;
      if (src.startsWith('&nbsp;', p)) {
        if (dst === 'source') this.#source = out;
        throw new SubtitleCodecError('not-permitted', 'Operation not permitted');
      }
      while (p < src.length) {
        if (src[p] === '<' && startsWithCase(src, p, '<P') && (src[p + 2] === '>' || isSpace(src[p + 2]))) break;
        if (startsWithCase(src, p, '<BR')) {
          append('\\N');
          p++;
          while (p < src.length && src[p] !== '>') p++;
          if (p >= src.length) break;
          p++;
          continue;
        }
        const c = src[p]!;
        if (!isSpace(c)) append(c);
        else if (!prevSpace) append(' ');
        prevSpace = isSpace(c);
        p++;
      }
      if (dst === 'source') this.#source = out; else content = out;
    }
    const html = (text: string): string => {
      // ff_htmlmarkup_to_ass checks av_bprint_is_complete before its trailing \N strip: an encoded text reaching the
      // 2048-byte AVBPrint fails the packet with AVERROR(ENOMEM).
      const encoded = htmlMarkupToAssBounded(text, SIZE, this.warnings);
      if (encoded === null) throw new SubtitleCodecError('out-of-memory', 'Cannot allocate memory');
      return encoded;
    };
    let full = '';
    if (this.#source.length) full = `{\\i1}${html(this.#source)}{\\i0}\\N`;
    full += html(content);
    return bounded(full, SIZE);
  }
  /** sami_flush without AV_CODEC_FLAG2_RO_FLUSH_NOOP. */
  flush(): void { this.#readorder = 0; }
}

/** subviewer_event_to_ass: "[br]" and inner line feeds as \N, CR and final line feeds dropped. */
export function subviewerEventToAss(data: string): string {
  const p = cstr(data);
  let out = '';
  for (let i = 0; i < p.length;) {
    if (p.startsWith('[br]', i)) { out += '\\N'; i += 4; continue; }
    if (p[i] === '\n' && i + 1 < p.length) out += '\\N';
    else if (p[i] !== '\n' && p[i] !== '\r') out += p[i];
    i++;
  }
  return out;
}
/** The subviewer decoder: the default ASS header, one dialogue per non-empty packet. */
export class SubviewerDecoder {
  #readorder = 0;
  constructor(readonly bitexact = false) {}
  get subtitleHeader(): string { return assSubtitleHeaderDefault(this.bitexact); }
  decode(data: string): string | null {
    if (data.length <= 0) return null;
    const dialog = assDialog(this.#readorder, 0, null, null, subviewerEventToAss(data));
    this.#readorder = nextReadorder(this.#readorder);
    return dialog;
  }
}

/**
 * rt_event_to_ass: tags dropped (<br> and <br/> as \N, an unterminated tag ends the text), white space runs collapsed to
 * one space (leading ones dropped), in a 4096-byte AVBPrint.
 */
export function realtextEventToAss(data: string): string {
  const p = cstr(data);
  let out = '', prevSpace = true;
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (c !== '<') {
      if (!isSpace(c)) out += c;
      else if (!prevSpace) out += ' ';
      prevSpace = isSpace(c);
      continue;
    }
    const end = p.indexOf('>', i);
    if (end < 0) break;
    if (startsWithCase(p, i, '<br/>') || startsWithCase(p, i, '<br>')) out += '\\N';
    i = end;
  }
  return bounded(out, 4096);
}
/** The realtext decoder: the default ASS header, one dialogue per non-empty packet. */
export class RealtextDecoder {
  #readorder = 0;
  constructor(readonly bitexact = false) {}
  get subtitleHeader(): string { return assSubtitleHeaderDefault(this.bitexact); }
  decode(data: string): string | null {
    if (data.length <= 0) return null;
    const dialog = assDialog(this.#readorder, 0, null, null, realtextEventToAss(data));
    this.#readorder = nextReadorder(this.#readorder);
    return dialog;
  }
}

const jssWhitespace = (c: string | undefined): boolean => c === ' ' || (c !== undefined && c >= '\t' && c <= '\r');
/** jacosubdec.c ass_codes_map: the code, its replacement and the characters skipped after it (\C and \F skip one). */
const JACOSUB_CODES: readonly (readonly [string, string | null, number])[] = [
  ['\\~', '~', 0], ['~', '{\\h}', 0], ['\\n', '\\N', 0], ['\\D', null, 0], ['\\T', null, 0], ['\\N', '{\\r}', 0],
  ['\\I', '{\\i1}', 0], ['\\i', '{\\i0}', 0], ['\\B', '{\\b1}', 0], ['\\b', '{\\b0}', 0], ['\\U', '{\\u1}', 0], ['\\u', '{\\u0}', 0],
  ['\\C', '', 1], ['\\F', '', 1],
];
/**
 * jacosub_to_ass on the C string from `at` (reads past its end see the packet padding's zeros): optional leading
 * directives (upper-cased, at most 127 bytes) whose VB/VM/VT and JC/JL/JR set an {\anN} alignment, then the timed line
 * up to its line feed with backslash-newline continuations and the special codes. \D and \T insert the current local
 * date and time, which is not deterministic: they are refused.
 */
export function jacosubEventToAss(src: string, at = 0): string {
  const ch = (i: number): string => src[i] ?? '\0';
  let p = at, out = '';
  const c = upper(ch(p));
  let directives = '';
  if ((c >= 'A' && c <= 'Z') || c === '[') {
    do directives += upper(ch(p++));
    while (ch(p) !== '\0' && !jssWhitespace(ch(p)) && directives.length < 127);
    while (jssWhitespace(ch(p))) p++;
  }
  const valign = directives.includes('VB') ? 1 : directives.includes('VM') ? 2 : directives.includes('VT') ? 3 : 0;
  const halign = directives.includes('JC') ? 2 : directives.includes('JL') ? 1 : directives.includes('JR') ? 3 : 0;
  if (valign || halign) {
    const v = valign || 1, h = halign || 2;
    out += `{\\an${(v === 1 ? 0 : v === 2 ? 3 : 6) + h}}`;
  }
  while (ch(p) !== '\0' && ch(p) !== '\n') {
    if (ch(p) === '\\' && ch(p + 1) === '\n') {
      p += 2;
      while (jssWhitespace(ch(p))) p++;
      continue;
    }
    const code = JACOSUB_CODES.find(([from]) => src.startsWith(from, p));
    if (code) {
      if (code[1] === null) throw new SubtitleConversionRefusal(`The JACOsub ${code[0]} code inserts the current date or time in Native, which is not deterministic; it is not implemented`);
      out += code[1];
      p += code[0].length + code[2];
      continue;
    }
    out += ch(p++);
  }
  return out;
}
/** The jacosub decoder: the two timing fields skipped, then jacosub_to_ass into a 512-byte AVBPrint. */
export class JacosubDecoder {
  #readorder = 0;
  constructor(readonly bitexact = false) {}
  get subtitleHeader(): string { return assSubtitleHeaderDefault(this.bitexact); }
  decode(data: string): string | null {
    if (data.length <= 0) return null;
    const s = cstr(data);
    if (!s.length) return null;
    let p = 0;
    while (jssWhitespace(s[p])) p++;
    for (let field = 0; field < 2; field++) {
      const space = s.indexOf(' ', p);
      if (space < 0) return null;
      p = space + 1;
    }
    // The packet's C string continues into AV_INPUT_BUFFER_PADDING_SIZE zero bytes.
    const dialog = assDialog(this.#readorder, 0, null, null, bounded(jacosubEventToAss(s, p), 512));
    this.#readorder = nextReadorder(this.#readorder);
    return dialog;
  }
}

/** The vplayer, stl, pjs and subviewer1 decoders: textdec.c's text decoder with '|' as a forced line break. */
export class LinebreakTextDecoder extends TextSubtitleDecoder {
  constructor(keepAssMarkup = false, bitexact = false) { super(keepAssMarkup, bitexact, '|'); }
}
