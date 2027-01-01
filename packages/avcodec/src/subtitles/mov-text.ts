// SPDX-License-Identifier: LGPL-2.1-or-later
// The 3GPP TS 26.245 timed text (mov_text, tx3g) encoder and decoder adapted from FFmpeg 9.0.2
// libavcodec/movtextenc.c (encode_sample_description, the style record state machine mov_text_style_start, the ASS
// override callbacks, encode_styl/encode_hlit/encode_hclr and mov_text_encode_frame) and libavcodec/movtextdec.c
// (mov_text_tx3g, decode_styl/decode_hlit/decode_hclr/decode_twrp, text_to_ass, mov_text_init and
// mov_text_decode_frame). Byte strings throughout (one UTF-16 code unit per byte). See ../../NOTICE-MOV-TEXT.
import {toInt32} from '@edge-ffmpeg/avutil';
import {ASS_DEFAULT_BORDERSTYLE, ASS_DEFAULT_FONT, ASS_DEFAULT_PLAYRESX, ASS_DEFAULT_PLAYRESY, assDialog, assSubtitleHeaderDefault, assSubtitleHeaderFull} from './ass.js';
import {AssSplitContext, assSplitDialog, assSplitOverrideCodes} from './ass-split.js';
import type {AssCodesCallbacks, AssStyle} from './ass-split.js';
import {SUBTITLE_OUT_MAX_SIZE, SubtitleCodecError} from './codecs.js';

const STYLE_FLAG_BOLD = 1, STYLE_FLAG_ITALIC = 2, STYLE_FLAG_UNDERLINE = 4;
const STYL_BOX = 1, HLIT_BOX = 2, HCLR_BOX = 4, TWRP_BOX = 8;
const UINT16_MAX = 0xffff;

const be16 = (value: number) => String.fromCharCode((value >>> 8) & 0xff, value & 0xff);
const be32 = (value: number) => String.fromCharCode((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
/** BGR_TO_RGB of movtextenc.c on a uint32_t. */
const bgrToRgb = (c: number) => ((((c & 0xff) << 16) | (c & 0xff00) | ((c >>> 16) & 0xff)) >>> 0);
/** FONTSIZE_SCALE with the font scale factor 1 (no -height option): (fs) * 1.0 + 0.5, truncated toward zero by the int conversion. */
const fontSizeScale = (size: number) => toInt32(BigInt(Math.trunc(size + 0.5)));
/** The ASS style's face flags (!!bold * STYLE_FLAG_BOLD | ...). */
const styleFlags = (style: AssStyle) => (style.bold ? STYLE_FLAG_BOLD : 0) | (style.italic ? STYLE_FLAG_ITALIC : 0) | (style.underline ? STYLE_FLAG_UNDERLINE : 0);

/** movtextenc.c StyleBox (uint16_t start/end/fontID, uint8_t flag/fontsize, uint32_t color). */
interface EncStyle { start: number; end: number; flag: number; fontId: number; fontSize: number; color: number }
const copyStyle = (style: EncStyle): EncStyle => ({...style});

/**
 * The mov_text encoder. The sample description (the tx3g extradata) is built from the ASS header the decoder hands over
 * (AVCodecContext.subtitle_header); encode() is mov_text_encode_frame for one AVSubtitle, returning the sample bytes.
 */
export class MovTextEncoder {
  readonly #ass: AssSplitContext;
  /** The tx3g sample description body (AVCodecContext.extradata). */
  readonly extradata: string;
  readonly #fonts: string[] = [];
  readonly #d: EncStyle = {start: 0, end: 0, flag: 0, fontId: 0, fontSize: 0, color: 0};
  /** style_attributes_temp: zero until the first encode_styl resets it to the default style (priv_data is zeroed). */
  #temp: EncStyle = {start: 0, end: 0, flag: 0, fontId: 0, fontSize: 0, color: 0};
  #styles: EncStyle[] = [];
  #buffer = '';
  #boxFlags = 0;
  #textPos = 0;
  #hlit = {start: 0, end: 0};
  #hclr = 0;
  #dialogStyle: AssStyle | null = null;

  /** mov_text_encode_init: ff_ass_split of the subtitle header, then encode_sample_description. */
  constructor(subtitleHeader: string | null) {
    this.#ass = new AssSplitContext(subtitleHeader);
    this.extradata = this.#sampleDescription();
  }

  #sampleDescription(): string {
    const ass = this.#ass;
    let style = ass.style('Default');
    if (!style && ass.styles.length) style = ass.styles[0]!;
    const d = this.#d;
    d.fontId = 1; d.fontSize = 0x12; d.color = 0xffffffff; d.flag = 0;
    let backColor = 0;
    if (style) {
      d.fontSize = fontSizeScale(style.font_size) & 0xff;
      d.color = ((bgrToRgb(style.primary_color & 0xffffff) << 8) | (255 - (style.primary_color >>> 24))) >>> 0;
      d.flag = styleFlags(style);
      backColor = ((bgrToRgb(style.back_color & 0xffffff) << 8) | (255 - (style.back_color >>> 24))) >>> 0;
    }
    // displayFlags, horizontal/vertical justification, background-color-rgba, BoxRecord, StyleRecord.
    let out = be32(0) + be16(0x01ff) + be32(backColor) + be32(0) + be32(0);
    out += be16(d.start) + be16(d.end) + be16(d.fontId) + String.fromCharCode(d.flag, d.fontSize) + be32(d.color);
    // The font table: the default style's font, then every other distinct style font (strcmp), or "Serif".
    let namesLength = 0;
    if (style && ass.styles.length) {
      if (style.font_name !== null) { this.#fonts.push(style.font_name); namesLength += style.font_name.length; }
      for (const entry of ass.styles) {
        if (entry.font_name === null) continue;
        if (!this.#fonts.includes(entry.font_name)) { this.#fonts.push(entry.font_name); namesLength += entry.font_name.length; }
      }
    } else this.#fonts.push('Serif');
    out += be32(10 + 3 * this.#fonts.length + namesLength) + 'ftab' + be16(this.#fonts.length);
    // FontRecord: the font-name-length byte is the size_t length narrowed to uint8_t; the whole name follows.
    this.#fonts.forEach((name, i) => { out += be16(i + 1) + String.fromCharCode(name.length & 0xff) + name; });
    return out;
  }

  /** mov_text_cleanup. */
  #cleanup(): void { this.#styles = []; this.#temp = copyStyle(this.#d); }
  /** mov_text_style_start: 1 when the caller may modify the current entry, 0 after the UINT16_MAX failure. */
  #styleStart(): number {
    const temp = this.#temp, d = this.#d;
    if (temp.start === this.#textPos) return 1;
    if (temp.flag !== d.flag || temp.color !== d.color || temp.fontId !== d.fontId || temp.fontSize !== d.fontSize) {
      if (this.#styles.length + 1 > UINT16_MAX) {
        this.#cleanup();
        this.#buffer = '';
        this.#boxFlags &= ~STYL_BOX;
        return 0;
      }
      temp.end = this.#textPos;
      this.#styles.push(copyStyle(temp));
      this.#boxFlags |= STYL_BOX;
      this.#temp = copyStyle(d);
      this.#temp.start = this.#textPos;
    } else {
      this.#temp = copyStyle(d);
      this.#temp.start = this.#textPos;
    }
    return 1;
  }
  #styleSet(flags: number): void {
    if (!((this.#temp.flag & flags) ^ flags)) return;
    if (this.#styleStart()) this.#temp.flag |= flags;
  }
  #colorSet(color: number): void {
    if (((this.#temp.color & 0xffffff00) >>> 0) === color) return;
    if (this.#styleStart()) this.#temp.color = ((color & 0xffffff00) | (this.#temp.color & 0xff)) >>> 0;
  }
  #alphaSet(alpha: number): void {
    if ((this.#temp.color & 0xff) === alpha) return;
    if (this.#styleStart()) this.#temp.color = ((this.#temp.color & 0xffffff00) | alpha) >>> 0;
  }
  /** find_font_id: the 1-based index of the font table entry, 1 when absent. */
  #fontId(name: string | null): number {
    if (name === null) return 1;
    const index = this.#fonts.indexOf(name);
    return index < 0 ? 1 : index + 1;
  }
  #fontNameSet(name: string | null): void {
    const id = this.#fontId(name);
    if (this.#temp.fontId === id) return;
    if (this.#styleStart()) this.#temp.fontId = id;
  }
  #fontSizeSet(size0: number): void {
    const size = fontSizeScale(size0);
    if (this.#temp.fontSize === size) return;
    if (this.#styleStart()) this.#temp.fontSize = size & 0xff;
  }
  /** mov_text_ass_style_set. */
  #assStyleSet(style: AssStyle | null): void {
    if (style) {
      this.#styleSet(styleFlags(style));
      this.#colorSet((bgrToRgb(style.primary_color & 0xffffff) << 8) >>> 0);
      this.#alphaSet((255 - (style.primary_color >>> 24)) & 0xff);
      this.#fontSizeSet(style.font_size);
      this.#fontNameSet(style.font_name);
    } else this.#styleStart();
  }
  /** Highlight (secondary colour or alpha) changes: only one hlit/hclr pair per sample. */
  #highlight(update: (color: number) => number): void {
    if (!(this.#boxFlags & HCLR_BOX)) this.#hclr = this.#temp.color;
    if (!(this.#boxFlags & HLIT_BOX) || this.#hlit.start === this.#textPos) {
      this.#boxFlags |= HCLR_BOX | HLIT_BOX;
      this.#hlit.start = this.#textPos;
      this.#hclr = update(this.#hclr) >>> 0;
    } else this.#hlit.end = this.#textPos;
  }
  #callbacks(): AssCodesCallbacks {
    return {
      text: text => {
        const length = utf8Strlen(text);
        this.#buffer += text;
        this.#textPos = (this.#textPos + (length ? length : text.length)) & 0xffff;
      },
      newLine: () => { this.#textPos = (this.#textPos + 1) & 0xffff; this.#buffer += '\n'; },
      style: (style, close) => {
        const flag = style === 'b' ? STYLE_FLAG_BOLD : style === 'i' ? STYLE_FLAG_ITALIC : style === 'u' ? STYLE_FLAG_UNDERLINE : 0;
        if ((this.#temp.flag & flag ? 1 : 0) !== close) return;
        if (this.#styleStart()) {
          if (!close) this.#temp.flag |= flag;
          else this.#temp.flag &= ~flag & 0xff;
        }
      },
      color: (color0, colorId) => {
        const color = (bgrToRgb(color0) << 8) >>> 0;
        if (colorId === 1) this.#colorSet(color);
        else if (colorId === 2) this.#highlight(hclr => color | (hclr & 0xff));
      },
      alpha: (alpha0, alphaId) => {
        const alpha = toInt32(BigInt(255 - alpha0));
        if (alphaId === 1) this.#alphaSet(alpha & 0xff);
        // The highlight alpha is ORed in as the int 255 - alpha (256 for a bare \2a).
        else if (alphaId === 2) this.#highlight(hclr => (hclr & 0xffffff00) | alpha);
      },
      fontName: name => this.#fontNameSet(name),
      fontSize: size => this.#fontSizeSet(size),
      cancelOverrides: name => this.#assStyleSet(!name ? this.#dialogStyle : this.#ass.style(name)),
      end: () => { this.#styleStart(); },
    };
  }
  /** encode_styl, encode_hlit, encode_hclr in box_types order. */
  #boxes(): void {
    if ((this.#boxFlags & STYL_BOX) && this.#styles.length) {
      this.#buffer += be32(this.#styles.length * 12 + 10) + 'styl' + be16(this.#styles.length);
      for (const style of this.#styles) this.#buffer += be16(style.start) + be16(style.end) + be16(style.fontId) + String.fromCharCode(style.flag, style.fontSize) + be32(style.color);
    }
    this.#cleanup();
    if (this.#boxFlags & HLIT_BOX) this.#buffer += be32(12) + 'hlit' + be16(this.#hlit.start) + be16(this.#hlit.end);
    if (this.#boxFlags & HCLR_BOX) this.#buffer += be32(12) + 'hclr' + be32(this.#hclr);
  }
  /**
   * mov_text_encode_frame over the AVSubtitle's ASS rects: the sample (a big-endian text length, the text and the
   * modifier boxes), or '' when nothing was written (a zero-size packet).
   */
  encode(rects: readonly string[]): string {
    this.#textPos = 0;
    this.#styles = [];
    this.#boxFlags = 0;
    this.#buffer = '';
    const callbacks = this.#callbacks();
    for (const ass of rects) {
      const dialog = assSplitDialog(ass);
      this.#dialogStyle = this.#ass.style(dialog.style);
      this.#assStyleSet(this.#dialogStyle);
      assSplitOverrideCodes(callbacks, dialog.text);
    }
    if (this.#buffer.length > UINT16_MAX) throw new SubtitleCodecError('invalid-argument', 'Result too large');
    const textLength = this.#buffer.length;
    this.#boxes();
    if (!this.#buffer.length) return '';
    if (this.#buffer.length >= SUBTITLE_OUT_MAX_SIZE - 2) throw new SubtitleCodecError('buffer-too-small', 'Buffer too small for ASS event.');
    return be16(textLength) + this.#buffer;
  }
}

/** movtextenc.c utf8_strlen: characters by lead byte, 0 for an invalid lead byte (a truncated final sequence still counts). */
export function utf8Strlen(text: string): number {
  let i = 0, count = 0;
  while (i < text.length) {
    const c = text.charCodeAt(i) & 0xff;
    if ((c & 0x80) === 0) i += 1;
    else if ((c & 0xe0) === 0xc0) i += 2;
    else if ((c & 0xf0) === 0xe0) i += 3;
    else if ((c & 0xf8) === 0xf0) i += 4;
    else return 0;
    count++;
  }
  return count;
}

/** movtextdec.c StyleBox. */
interface DecStyle { start: number; end: number; flags: number; bold: number; italic: number; underline: number; color: number; alpha: number; fontSize: number; fontId: number }
const emptyDecStyle = (): DecStyle => ({start: 0, end: 0, flags: 0, bold: 0, italic: 0, underline: 0, color: 0, alpha: 0, fontSize: 0, fontId: 0});
const byteAt = (data: string, at: number) => data.charCodeAt(at) & 0xff;
const rb16 = (data: string, at: number) => (byteAt(data, at) << 8) | byteAt(data, at + 1);
const rb24 = (data: string, at: number) => (byteAt(data, at) << 16) | (byteAt(data, at + 1) << 8) | byteAt(data, at + 2);
const rb32 = (data: string, at: number) => ((rb16(data, at) << 16) | rb16(data, at + 2)) >>> 0;
/** RGB_TO_BGR of movtextdec.c. */
const rgbToBgr = (c: number) => (((c & 0xff) << 16) | (c & 0xff00) | ((c >> 16) & 0xff));
/** mov_text_parse_style_record: font-ID, face-style-flags, font-size, text-color-rgba (12 bytes with start/end). */
function parseStyleRecord(style: DecStyle, data: string, at: number): void {
  style.fontId = rb16(data, at);
  style.flags = byteAt(data, at + 2);
  style.bold = style.flags & STYLE_FLAG_BOLD ? 1 : 0;
  style.italic = style.flags & STYLE_FLAG_ITALIC ? 1 : 0;
  style.underline = style.flags & STYLE_FLAG_UNDERLINE ? 1 : 0;
  style.fontSize = byteAt(data, at + 3);
  style.color = rgbToBgr(rb24(data, at + 4));
  style.alpha = byteAt(data, at + 7);
}
const stylesEquivalent = (a: DecStyle, b: DecStyle) => a.bold === b.bold && a.italic === b.italic && a.underline === b.underline && a.color === b.color
  && a.alpha === b.alpha && a.fontSize === b.fontSize && a.fontId === b.fontId;
/** get_utf8_length_at: GET_UTF8's sequence length, 0 on an invalid lead or continuation byte or the end of the text. */
function utf8LengthAt(text: string, at: number, end: number): number {
  let k = at;
  const next = () => (k < end ? byteAt(text, k++) : -1);
  let val = next();
  if (val < 0) return 0;
  let top = (val & 128) >> 1;
  if ((val & 0xc0) === 0x80 || val >= 0xfe) return 0;
  while (val & top) {
    const byte = next();
    if (byte < 0) return 0;
    const tmp = byte - 128;
    if (tmp < 0 || tmp >> 6) return 0;
    val = ((val << 6) + tmp) >>> 0;
    top = (top << 5) >>> 0;
  }
  return k - at;
}
/** '%X' / '%02X' / '%02x' of non-negative ints. */
const hexUpper = (value: number) => (value >>> 0).toString(16).toUpperCase();
const hex2 = (value: number, upper: boolean) => { const text = (value >>> 0).toString(16).padStart(2, '0'); return upper ? text.toUpperCase() : text; };

/**
 * The mov_text decoder: the tx3g extradata gives the default style and the ASS header (ff_ass_subtitle_header_full, or
 * the default header when the sample description is short or its font table is truncated); each sample becomes one
 * ASS dialogue rect.
 */
export class MovTextDecoder {
  readonly subtitleHeader: string;
  readonly errors: string[] = [];
  #readorder = 0;
  readonly #d = {style: emptyDecStyle(), font: '', backColor: 0, backAlpha: 0, alignment: 0};
  #ftab: {fontId: number; font: string}[] = [];
  #styles: DecStyle[] = [];
  #boxFlags = 0;
  readonly #hlit = {start: 0, end: 0};
  readonly #hclr = [0, 0, 0, 0];
  #wrap = 0;

  /** mov_text_init; bitexact is the decoder context's AV_CODEC_FLAG_BITEXACT. */
  constructor(extradata: string, bitexact = false) {
    if (this.#tx3g(extradata) === 0) {
      const d = this.#d, style = d.style;
      this.subtitleHeader = assSubtitleHeaderFull({
        playResX: ASS_DEFAULT_PLAYRESX, playResY: ASS_DEFAULT_PLAYRESY, font: d.font, fontSize: style.fontSize,
        primaryColor: (((255 - style.alpha) << 24) | style.color) >>> 0, secondaryColor: (((255 - style.alpha) << 24) | style.color) >>> 0,
        outlineColor: (((255 - d.backAlpha) << 24) | d.backColor) >>> 0, backColor: (((255 - d.backAlpha) << 24) | d.backColor) >>> 0,
        bold: style.bold, italic: style.italic, underline: style.underline, borderStyle: ASS_DEFAULT_BORDERSTYLE, alignment: d.alignment,
      }, bitexact);
    } else this.subtitleHeader = assSubtitleHeaderDefault(bitexact);
  }

  /** mov_text_tx3g: 0, or nonzero when the default header applies. */
  #tx3g(data: string): number {
    const d = this.#d;
    let remaining = data.length - 40;
    this.#ftab = [];
    if (remaining < 0) return -1;
    const h = (byteAt(data, 4) << 24) >> 24, v = (byteAt(data, 5) << 24) >> 24;
    const table: Record<string, number> = {'0,0': 7, '0,1': 4, '0,-1': 1, '1,0': 8, '1,1': 5, '1,-1': 2, '-1,0': 9, '-1,1': 6, '-1,-1': 3};
    const alignment = table[`${h},${v}`];
    if (alignment !== undefined) d.alignment = alignment;
    d.backColor = rgbToBgr(rb24(data, 6));
    d.backAlpha = byteAt(data, 9);
    parseStyleRecord(d.style, data, 22);
    d.font = ASS_DEFAULT_FONT;
    const entries = rb16(data, 38);
    if (!entries) return 0;
    remaining -= 3 * entries;
    if (remaining < 0) return -2;
    let at = 40, j = -1;
    const fonts: {fontId: number; font: string}[] = [];
    for (let i = 0; i < entries; i++) {
      const fontId = rb16(data, at), length = byteAt(data, at + 2);
      at += 3;
      if (fontId === d.style.fontId) j = i;
      remaining -= length;
      if (remaining < 0) { this.#ftab = []; return -1; }
      // The name is a C string: av_bprintf stops at an embedded NUL.
      const raw = data.slice(at, at + length), nul = raw.indexOf('\0');
      fonts.push({fontId, font: nul < 0 ? raw : raw.slice(0, nul)});
      at += length;
    }
    this.#ftab = fonts;
    if (j >= 0) d.font = fonts[j]!.font;
    return 0;
  }

  /** decode_styl: 0, -1 (too short) or -2 (AVERROR_INVALIDDATA after mov_text_cleanup). */
  #decodeStyl(data: string, at: number, size: number): number {
    let entries = rb16(data, at);
    at += 2;
    if (2 + entries * 12 > size) return -1;
    const styles: DecStyle[] = Array.from({length: entries}, emptyDecStyle);
    this.#styles = styles;
    this.#boxFlags |= STYL_BOX;
    for (let i = 0; i < entries; i++) {
      const style = styles[i]!;
      style.start = rb16(data, at);
      style.end = rb16(data, at + 2);
      at += 4;
      if (style.end < style.start || (i && style.start < styles[i - 1]!.end)) {
        this.#styles = [];
        return -2;
      }
      if (style.start === style.end) { at += 8; entries--; i--; continue; }
      parseStyleRecord(style, data, at);
      at += 8;
      if (stylesEquivalent(style, this.#d.style)) { entries--; i--; continue; }
      if (i && style.start === styles[i - 1]!.end && stylesEquivalent(style, styles[i - 1]!)) { styles[i - 1]!.end = style.end; entries--; i--; continue; }
    }
    this.#styles = styles.slice(0, entries);
    return 0;
  }

  /** text_to_ass over text[at, end). */
  #textToAss(text: string, at: number, end: number): string {
    const d = this.#d.style;
    let out = '', textPos = 0, entry = 0, color = d.color;
    if (at < end && this.#boxFlags & TWRP_BOX) out += this.#wrap === 1 ? '{\\q1}' : '{\\q2}';
    while (at < end) {
      if ((this.#boxFlags & STYL_BOX) && entry < this.#styles.length) {
        let style = this.#styles[entry]!;
        if (textPos === style.end) { out += '{\\r}'; color = d.color; entry++; style = this.#styles[entry]!; }
        if (entry < this.#styles.length && textPos === style.start) {
          if (style.bold ^ d.bold) out += `{\\b${style.bold}}`;
          if (style.italic ^ d.italic) out += `{\\i${style.italic}}`;
          if (style.underline ^ d.underline) out += `{\\u${style.underline}}`;
          if (style.fontSize !== d.fontSize) out += `{\\fs${style.fontSize}}`;
          if (style.fontId !== d.fontId) for (const font of this.#ftab) if (style.fontId === font.fontId) out += `{\\fn${font.font}}`;
          if (d.color !== style.color) { color = style.color; out += `{\\1c&H${hexUpper(color)}&}`; }
          if (d.alpha !== style.alpha) out += `{\\1a&H${hex2(255 - style.alpha, true)}&}`;
        }
      }
      if (this.#boxFlags & HLIT_BOX) {
        if (textPos === this.#hlit.start) {
          if (this.#boxFlags & HCLR_BOX) out += `{\\2c&H${hex2(this.#hclr[2]!, false)}${hex2(this.#hclr[1]!, false)}${hex2(this.#hclr[0]!, false)}&}`;
          else out += '{\\1c&H000000&}{\\2c&HFFFFFF&}';
        }
        if (textPos === this.#hlit.end) {
          if (this.#boxFlags & HCLR_BOX) out += `{\\2c&H${hexUpper(d.color)}&}`;
          else out += `{\\1c&H${hexUpper(color)}&}{\\2c&H${hexUpper(d.color)}&}`;
        }
      }
      let len = utf8LengthAt(text, at, end);
      if (len < 1) { this.errors.push('invalid UTF-8 byte in subtitle'); len = 1; }
      const c = text[at];
      if (c === '\r') { /* dropped */ } else if (c === '\n') out += '\\N';
      else out += text.slice(at, at + len);
      at += len;
      textPos = (textPos + 1) | 0;
    }
    return out;
  }

  /**
   * mov_text_decode_frame: the rect's ASS dialogue, null when nothing is produced (a two-byte empty sample), or a
   * SubtitleCodecError for AVERROR_INVALIDDATA (a packet shorter than two bytes, a nonzero two-byte packet or a box
   * whose size is smaller than its header).
   */
  decode(data: string): string | null {
    if (data.length < 2) throw new SubtitleCodecError('invalid-data', 'Invalid data found when processing input');
    if (data.length === 2) {
      if (rb16(data, 0) === 0) return null;
      throw new SubtitleCodecError('invalid-data', 'Invalid data found when processing input');
    }
    const textLength = rb16(data, 0), end = Math.min(2 + textLength, data.length);
    this.#styles = [];
    this.#boxFlags = 0;
    let text: string;
    if (textLength + 2 < data.length) {
      let at = end;
      const tsmbEnd = data.length;
      while (tsmbEnd - at >= 8) {
        let size = BigInt(rb32(data, at));
        const type = data.slice(at + 4, at + 8);
        at += 8;
        let sizeVar: bigint;
        if (size === 1n) {
          if (tsmbEnd - at < 8) break;
          size = (BigInt(rb32(data, at)) << 32n) | BigInt(rb32(data, at + 4));
          at += 8;
          sizeVar = 16n;
        } else sizeVar = 8n;
        if (size < sizeVar) { this.errors.push('tsmb_size invalid'); throw new SubtitleCodecError('invalid-data', 'Invalid data found when processing input'); }
        size -= sizeVar;
        if (BigInt(tsmbEnd - at) < size) break;
        const n = Number(size);
        if (type === 'styl') { if (n >= 2) this.#decodeStyl(data, at, n); }
        else if (type === 'hlit') { if (n >= 4) { this.#boxFlags |= HLIT_BOX; this.#hlit.start = rb16(data, at); this.#hlit.end = rb16(data, at + 2); } }
        else if (type === 'hclr') { if (n >= 4) { this.#boxFlags |= HCLR_BOX; for (let i = 0; i < 4; i++) this.#hclr[i] = byteAt(data, at + i); } }
        else if (type === 'twrp') { if (n >= 1) { this.#boxFlags |= TWRP_BOX; this.#wrap = byteAt(data, at); } }
        at += n;
      }
      text = this.#textToAss(data, 2, end);
    } else text = this.#textToAss(data, 2, end);
    const dialog = assDialog(this.#readorder, 0, null, null, text);
    this.#readorder = toInt32(BigInt(this.#readorder) + 1n);
    return dialog;
  }
  /** mov_text_flush without AV_CODEC_FLAG2_RO_FLUSH_NOOP. */
  flush(): void { this.#readorder = 0; }
}
