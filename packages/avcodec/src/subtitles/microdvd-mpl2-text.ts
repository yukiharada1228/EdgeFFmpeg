// SPDX-License-Identifier: LGPL-2.1-or-later
// MicroDVD, MPL2 and raw text subtitle decoders adapted from FFmpeg 9.0.2 libavcodec/microdvddec.c (microdvd_load_tags
// with the italic slash marker, microdvd_open_tags, microdvd_close_no_persistent_tags, microdvd_decode_frame and the
// {DEFAULT} header of microdvd_init), libavcodec/mpl2dec.c (mpl2_event_to_ass, mpl2_decode_frame), libavcodec/textdec.c
// (text_decode_frame with keep_ass_markup, text_flush) and libavcodec/ass.c (ff_ass_subtitle_header,
// ff_ass_bprint_text_event). Byte strings throughout. See ../../NOTICE-MICRODVD-MPL2-TEXT.
import {cStrto, toInt32, toUint32} from '@edge-ffmpeg/avutil';
import {ASS_DEFAULT_ALIGNMENT, ASS_DEFAULT_BACK_COLOR, ASS_DEFAULT_BOLD, ASS_DEFAULT_BORDERSTYLE, ASS_DEFAULT_COLOR, ASS_DEFAULT_FONT, ASS_DEFAULT_FONT_SIZE, ASS_DEFAULT_ITALIC, ASS_DEFAULT_PLAYRESX, ASS_DEFAULT_PLAYRESY, ASS_DEFAULT_UNDERLINE, assDialog, assSubtitleHeaderDefault, assSubtitleHeaderFull} from './ass.js';

/** The C string view of a packet (decoders stop at the first NUL). */
const cstr = (text: string): string => { const nul = text.indexOf('\0'); return nul < 0 ? text : text.slice(0, nul); };

// Color, Font, Size, cHarset, stYle, Position, cOordinate
const MICRODVD_TAGS = 'cfshyYpo';
// italic, bold, underline, strike-through
const MICRODVD_STYLES = 'ibus';
const PERSISTENT_OFF = 0, PERSISTENT_ON = 1, PERSISTENT_OPENED = 2;
interface MicrodvdTag { key: string; persistent: number; data1: number; data2: number; dataString: string }
const emptyTag = (): MicrodvdTag => ({key: '', persistent: PERSISTENT_OFF, data1: 0, data2: 0, dataString: ''});

function setTag(tags: MicrodvdTag[], tag: MicrodvdTag): void {
  const index = tag.key ? MICRODVD_TAGS.indexOf(tag.key) : -1;
  if (index < 0) return;
  tags[index] = {...tag};
}
/** check_for_italic_slash_marker: a leading '/' adds the italic bit to the y tag. */
function italicSlash(tags: MicrodvdTag[], s: string, at: number): number {
  if (s[at] !== '/') return at;
  const tag = {...tags[MICRODVD_TAGS.indexOf('y')]!};
  tag.key = 'y';
  tag.data1 = (tag.data1 | 1) >>> 0;
  setTag(tags, tag);
  return at + 1;
}
/** strtol(s + at, &end, base): the long value and the end index (at when nothing converts). */
const strtol = (s: string, at: number, base: 10 | 16) => cStrto(s, at, base, false);

/** microdvd_load_tags over the C string `s` from `at`: the index after the leading tags. */
function loadTags(tags: MicrodvdTag[], s: string, at: number): number {
  let p = italicSlash(tags, s, at);
  while (s[p] === '{') {
    const start = p, tagChar = s[p + 1];
    const tag = emptyTag();
    if (tagChar === undefined || s[p + 2] !== ':') break;
    p += 3;
    switch (tagChar) {
      case 'Y': case 'y': {
        if (tagChar === 'Y') tag.persistent = PERSISTENT_ON;
        while (p < s.length && s[p] !== '}' && p - start < 256) {
          const styleIndex = MICRODVD_STYLES.indexOf(s[p]!);
          if (styleIndex >= 0) tag.data1 = (tag.data1 | (1 << styleIndex)) >>> 0;
          p++;
        }
        if (s[p] !== '}') break;
        tag.key = tagChar;
        break;
      }
      case 'C': case 'c': {
        if (tagChar === 'C') tag.persistent = PERSISTENT_ON;
        while (s[p] === '$' || s[p] === '#') p++;
        const value = strtol(s, p, 16);
        tag.data1 = toUint32(value.value & 0xffffffn);
        p = value.end;
        if (s[p] !== '}') break;
        tag.key = 'c';
        break;
      }
      case 'F': case 'f': {
        if (tagChar === 'F') tag.persistent = PERSISTENT_ON;
        const len = s.indexOf('}', p);
        if (len < 0) break;
        tag.dataString = s.slice(p, len);
        p = len;
        tag.key = 'f';
        break;
      }
      case 'S': case 's': {
        if (tagChar === 'S') tag.persistent = PERSISTENT_ON;
        const value = strtol(s, p, 10);
        tag.data1 = toUint32(value.value);
        p = value.end;
        if (s[p] !== '}') break;
        tag.key = 's';
        break;
      }
      case 'H': {
        const len = s.indexOf('}', p);
        if (len < 0) break;
        tag.dataString = s.slice(p, len);
        p = len;
        tag.key = 'h';
        break;
      }
      case 'P': {
        if (p >= s.length) break;
        tag.persistent = PERSISTENT_ON;
        tag.data1 = s[p++] === '1' ? 1 : 0;
        if (s[p] !== '}') break;
        tag.key = 'p';
        break;
      }
      case 'o': {
        tag.persistent = PERSISTENT_ON;
        const x = strtol(s, p, 10);
        tag.data1 = toUint32(x.value);
        p = x.end;
        if (s[p] !== ',') break;
        p++;
        const y = strtol(s, p, 10);
        tag.data2 = toUint32(y.value);
        p = y.end;
        if (s[p] !== '}') break;
        tag.key = 'o';
        break;
      }
      default:
        break;
    }
    if (!tag.key) return start;
    setTag(tags, tag);
    p++;
  }
  return italicSlash(tags, s, p);
}

const hex6 = (value: number): string => (value >>> 0).toString(16).toUpperCase().padStart(6, '0');
/** microdvd_open_tags. */
function openTags(tags: MicrodvdTag[]): string {
  let out = '';
  for (const tag of tags) {
    if (tag.persistent === PERSISTENT_OPENED) continue;
    switch (tag.key) {
      case 'Y': case 'y':
        for (let sidx = 0; sidx < MICRODVD_STYLES.length; sidx++) if (tag.data1 & (1 << sidx)) out += `{\\${MICRODVD_STYLES[sidx]}1}`;
        break;
      case 'c': out += `{\\c&H${hex6(tag.data1)}&}`; break;
      case 'f': out += `{\\fn${tag.dataString}}`; break;
      case 's': out += `{\\fs${toInt32(BigInt(tag.data1))}}`; break;
      case 'p': if (tag.data1 === 0) out += '{\\an8}'; break;
      case 'o': out += `{\\pos(${toInt32(BigInt(tag.data1))},${toInt32(BigInt(tag.data2))})}`; break;
    }
    if (tag.persistent === PERSISTENT_ON) tag.persistent = PERSISTENT_OPENED;
  }
  return out;
}
/** microdvd_close_no_persistent_tags. */
function closeNoPersistentTags(tags: MicrodvdTag[]): string {
  let out = '';
  for (let i = tags.length - 1; i >= 0; i--) {
    const tag = tags[i]!;
    if (tag.persistent !== PERSISTENT_OFF) continue;
    switch (tag.key) {
      case 'y':
        for (let sidx = MICRODVD_STYLES.length - 1; sidx >= 0; sidx--) if (tag.data1 & (1 << sidx)) out += `{\\${MICRODVD_STYLES[sidx]}0}`;
        break;
      case 'c': out += '{\\c}'; break;
      case 'f': out += '{\\fn}'; break;
      case 's': out += '{\\fs}'; break;
    }
    tag.key = '';
  }
  return out;
}

/** microdvd_event_to_ass: the ASS text of a packet (empty when nothing is produced). */
export function microdvdEventToAss(data: string): string {
  const line = cstr(data);
  const tags = Array.from({length: MICRODVD_TAGS.length}, emptyTag);
  let out = '', p = 0;
  while (p < line.length) {
    p = loadTags(tags, line, p);
    out += openTags(tags);
    const bar = line.indexOf('|', p), stop = bar < 0 ? line.length : bar;
    out += line.slice(p, stop);
    p = stop;
    if (p < line.length && line[p] === '|') {
      out += closeNoPersistentTags(tags);
      out += '\\N';
      p++;
    }
  }
  return out;
}

/** The microdvd decoder: its ASS header comes from the {DEFAULT} extradata tags, one dialogue per non-empty event. */
export class MicrodvdDecoder {
  #readorder = 0;
  readonly subtitleHeader: string;
  constructor(extradata: string | null, readonly bitexact = false) {
    let fontSize = ASS_DEFAULT_FONT_SIZE, color = ASS_DEFAULT_COLOR, bold = ASS_DEFAULT_BOLD, italic = ASS_DEFAULT_ITALIC, underline = ASS_DEFAULT_UNDERLINE, alignment = ASS_DEFAULT_ALIGNMENT;
    let font = ASS_DEFAULT_FONT;
    if (extradata !== null) {
      const tags = Array.from({length: MICRODVD_TAGS.length}, emptyTag);
      loadTags(tags, cstr(extradata), 0);
      for (const tag of tags) {
        switch (tag.key.toLowerCase()) {
          case 'y':
            for (let sidx = 0; sidx < MICRODVD_STYLES.length; sidx++) {
              if (!(tag.data1 & (1 << sidx))) continue;
              if (MICRODVD_STYLES[sidx] === 'i') italic = 1;
              else if (MICRODVD_STYLES[sidx] === 'b') bold = 1;
              else if (MICRODVD_STYLES[sidx] === 'u') underline = 1;
            }
            break;
          case 'c': color = toInt32(BigInt(tag.data1)); break;
          case 's': fontSize = toInt32(BigInt(tag.data1)); break;
          case 'p': alignment = 8; break;
          case 'f': font = tag.dataString; break;
        }
      }
    }
    // ff_ass_subtitle_header: primary and secondary colours are `color`, outline and back colours the default back colour.
    this.subtitleHeader = assSubtitleHeaderFull({playResX: ASS_DEFAULT_PLAYRESX, playResY: ASS_DEFAULT_PLAYRESY, font, fontSize, primaryColor: color, secondaryColor: color,
      outlineColor: ASS_DEFAULT_BACK_COLOR, backColor: ASS_DEFAULT_BACK_COLOR, bold, italic, underline, borderStyle: ASS_DEFAULT_BORDERSTYLE, alignment}, bitexact);
  }
  /** microdvd_decode_frame: the rect's ASS dialogue, or null when the event produces no text. */
  decode(data: string): string | null {
    if (data.length <= 0) return null;
    const text = microdvdEventToAss(data);
    if (!text.length) return null;
    const dialog = assDialog(this.#readorder, 0, null, null, text);
    this.#readorder = toInt32(BigInt(this.#readorder) + 1n);
    return dialog;
  }
}

/** mpl2_event_to_ass: one leading space dropped, leading / \ _ markers as {\i1} {\b1} {\u1} per line, | as \N. */
export function mpl2EventToAss(data: string): string {
  const p = cstr(data);
  let out = '', i = p[0] === ' ' ? 1 : 0;
  while (i < p.length) {
    let gotStyle = false;
    while (i < p.length && '/\\_'.includes(p[i]!)) {
      out += p[i] === '/' ? '{\\i1}' : p[i] === '\\' ? '{\\b1}' : '{\\u1}';
      gotStyle = true;
      i++;
    }
    while (i < p.length && p[i] !== '|') {
      if (p[i] !== '\r' && p[i] !== '\n') out += p[i];
      i++;
    }
    if (p[i] === '|') {
      if (gotStyle) out += '{\\r}';
      out += '\\N';
      i++;
    }
  }
  return out;
}

/** The mpl2 decoder: the default ASS header, one dialogue per packet with a non-empty C string. */
export class Mpl2Decoder {
  #readorder = 0;
  constructor(readonly bitexact = false) {}
  get subtitleHeader(): string { return assSubtitleHeaderDefault(this.bitexact); }
  decode(data: string): string | null {
    if (data.length <= 0 || !data[0] || data[0] === '\0') return null;
    const dialog = assDialog(this.#readorder, 0, null, null, mpl2EventToAss(data));
    this.#readorder = toInt32(BigInt(this.#readorder) + 1n);
    return dialog;
  }
}

/**
 * ff_ass_bprint_text_event: the custom line break characters (the '|' of the vplayer, stl, pjs and subviewer1 decoders)
 * as \N, { escaped as \{{} and \ followed by U+2060 (unless keep_ass_markup, or the word joiner already follows), a line
 * feed before more data as \N, CR LF pairs and a final line feed dropped; the packet ends at its size or its first NUL.
 */
export function textEventToAss(data: string, keepAssMarkup: boolean, linebreaks: string | null = null): string {
  let out = '';
  const end = data.length;
  for (let p = 0; p < end && data[p] !== '\0'; p++) {
    const c = data[p]!;
    if (linebreaks !== null && linebreaks.includes(c)) out += '\\N';
    else if (!keepAssMarkup && c === '{') out += '\\{{}';
    else if (!keepAssMarkup && c === '\\') out += end - p <= 3 || data.slice(p + 1, p + 4) !== '\xe2\x81\xa0' ? '\\\xe2\x81\xa0' : '\\';
    else if (c === '\n') { if (p < end - 1) out += '\\N'; }
    else if (c === '\r' && p < end - 1 && data[p + 1] === '\n') continue;
    else out += c;
  }
  return out;
}

/**
 * The text decoder (raw UTF-8 text): the default ASS header, one dialogue per packet with a non-empty C string.
 * `linebreaks` is the TextContext.linebreaks string of the decoders sharing text_decode_frame.
 */
export class TextSubtitleDecoder {
  #readorder = 0;
  constructor(readonly keepAssMarkup = false, readonly bitexact = false, readonly linebreaks: string | null = null) {}
  get subtitleHeader(): string { return assSubtitleHeaderDefault(this.bitexact); }
  decode(data: string): string | null {
    if (data.length <= 0 || data[0] === '\0') return null;
    const dialog = assDialog(this.#readorder, 0, null, null, textEventToAss(data, this.keepAssMarkup, this.linebreaks));
    this.#readorder = toInt32(BigInt(this.#readorder) + 1n);
    return dialog;
  }
}
