// SPDX-License-Identifier: LGPL-2.1-or-later
// Text subtitle decoders and encoders adapted from FFmpeg 9.0.2 libavcodec/srtdec.c (srt_to_ass, srt_decode_frame for
// the subrip/srt decoders), libavcodec/assdec.c (ass/ssa decoders), libavcodec/srtenc.c (subrip/srt/text encoders with
// their tag stack and callbacks), libavcodec/assenc.c (ass/ssa encoders) and libavcodec/decode.c (utf8_check).
// Byte strings throughout. See ../../NOTICE-SUBTITLES.
import {toInt32} from '@edge-ffmpeg/avutil';
import {ASS_DEFAULT_ALIGNMENT, ASS_DEFAULT_BOLD, ASS_DEFAULT_COLOR, ASS_DEFAULT_FONT, ASS_DEFAULT_FONT_SIZE, ASS_DEFAULT_ITALIC, ASS_DEFAULT_PLAYRESX, ASS_DEFAULT_PLAYRESY, ASS_DEFAULT_UNDERLINE, assDialog, assSubtitleHeaderDefault} from './ass.js';
import {AssSplitContext, assSplitDialog, assSplitOverrideCodes} from './ass-split.js';
import type {AssCodesCallbacks} from './ass-split.js';
import {htmlMarkupToAss} from './html.js';

/** The subtitle_out_max_size buffer ffmpeg_enc.c hands to avcodec_encode_subtitle. */
export const SUBTITLE_OUT_MAX_SIZE = 1024 * 1024;

export class SubtitleCodecError extends Error {
  constructor(readonly code: 'invalid-data' | 'buffer-too-small' | 'invalid-argument' | 'not-permitted' | 'out-of-memory', message: string) { super(message); }
}

/** decode.c utf8_check over a C string (GET_UTF8 with its overlong, range, BOM and surrogate checks). */
export function utf8Check(text: string): boolean {
  let i = 0;
  const byteAt = (k: number) => (k < text.length ? text.charCodeAt(k) & 0xff : 0);
  while (byteAt(i)) {
    let k = i;
    let val = byteAt(k++);
    let top = (val & 128) >> 1;
    if ((val & 0xc0) === 0x80 || val >= 0xfe) return false;
    while (val & top) {
      const tmp = (byteAt(k++) - 128) >>> 0;
      if (tmp >>> 6) return false;
      val = ((val << 6) + tmp) >>> 0;
      top = (top << 5) >>> 0;
    }
    val = (val & (((top << 1) >>> 0) - 1)) >>> 0;
    const n = k - i;
    const min = n === 1 ? 0 : n === 2 ? 0x80 : 2 ** (5 * n - 4);
    if (val < min || val >= 0x110000 || val === 0xfffe || (val >= 0xd800 && val <= 0xdfff)) return false;
    i = k;
  }
  return true;
}

/** The subrip (and deprecated srt) decoder: SubRip markup to one ASS dialogue rect per packet. */
export class SubripDecoder {
  #readorder = 0;
  readonly warnings: string[] = [];
  /** ff_ass_subtitle_header_default (decoder init); bitexact is the decoder context's AV_CODEC_FLAG_BITEXACT. */
  constructor(readonly bitexact = false) {}
  get subtitleHeader(): string { return assSubtitleHeaderDefault(this.bitexact); }
  /** srt_decode_frame: the rect's ASS dialogue, or null for an empty packet. position is the Subtitle Position side data. */
  decode(data: string, position: readonly [number, number, number, number] | null): string | null {
    if (data.length <= 0) return null;
    let x1 = -1, y1 = -1, x2 = -1, y2 = -1;
    if (position) [x1, y1, x2, y2] = position;
    let dst = '';
    if (x1 >= 0 && y1 >= 0) {
      if (x2 >= 0 && y2 >= 0 && (x2 !== x1 || y2 !== y1) && x2 >= x1 && y2 >= y1) {
        const cx = toInt32(BigInt(x1) + BigInt(toInt32(BigInt(x2 - x1) / 2n))), cy = toInt32(BigInt(y1) + BigInt(toInt32(BigInt(y2 - y1) / 2n)));
        const sx = toInt32(BigInt(cx) * BigInt(ASS_DEFAULT_PLAYRESX) / 720n), sy = toInt32(BigInt(cy) * BigInt(ASS_DEFAULT_PLAYRESY) / 480n);
        dst += `{\\an5}{\\pos(${sx},${sy})}`;
      } else {
        const sx = toInt32(BigInt(x1) * BigInt(ASS_DEFAULT_PLAYRESX) / 720n), sy = toInt32(BigInt(y1) * BigInt(ASS_DEFAULT_PLAYRESY) / 480n);
        dst += `{\\an1}{\\pos(${sx},${sy})}`;
      }
    }
    const text = htmlMarkupToAss(data, dst, this.warnings);
    const dialog = assDialog(this.#readorder, 0, null, null, text);
    this.#readorder = toInt32(BigInt(this.#readorder) + 1n);
    return dialog;
  }
  /** ff_ass_decoder_flush without AV_CODEC_FLAG2_RO_FLUSH_NOOP. */
  flush(): void { this.#readorder = 0; }
}

/** The ass (and ssa) decoder: subtitle_header is the extradata, each packet one rect with its text (strdup). */
export class AssDecoder {
  constructor(readonly extradata: string) {}
  get subtitleHeader(): string { return this.extradata; }
  decode(data: string): string | null {
    if (data.length <= 0) return null;
    const nul = data.indexOf('\0');
    return nul < 0 ? data : data.slice(0, nul);
  }
}

const SRT_STACK_SIZE = 64;
/** The subrip/srt encoder (codec 'subrip') or the text encoder (codec 'text'), created from the decoder's subtitle_header. */
export class SrtEncoder {
  readonly #ass: AssSplitContext;
  #buffer = '';
  readonly #stack: string[] = [];
  #alignmentApplied = false;
  readonly errors: string[] = [];
  constructor(readonly codec: 'subrip' | 'text', subtitleHeader: string | null) {
    this.#ass = new AssSplitContext(subtitleHeader);
  }
  #print(text: string): void { this.#buffer += text; }
  #push(c: string): boolean { if (this.#stack.length >= SRT_STACK_SIZE) return false; this.#stack.push(c); return true; }
  #pop(): string { return this.#stack.pop() ?? '\0'; }
  #find(c: string): number { for (let i = this.#stack.length - 1; i >= 0; i--) if (this.#stack[i] === c) return i; return -1; }
  #closeTag(tag: string): void { this.#print(`</${tag}${tag === 'f' ? 'ont' : ''}>`); }
  #pushPop(c: string, close: boolean): void {
    if (close) {
      const i = c !== '\0' ? this.#find(c) : 0;
      if (i < 0) return;
      while (this.#stack.length !== i) this.#closeTag(this.#pop());
    } else if (!this.#push(c)) this.errors.push('tag stack overflow');
  }
  #styleApply(style: string | null): void {
    const st = this.#ass.style(style);
    if (!st) return;
    const c = st.primary_color & 0xffffff;
    const fontDiffers = st.font_name !== null && st.font_name !== ASS_DEFAULT_FONT;
    if (fontDiffers || st.font_size !== ASS_DEFAULT_FONT_SIZE || c !== ASS_DEFAULT_COLOR) {
      this.#print('<font');
      if (fontDiffers) this.#print(` face="${st.font_name}"`);
      if (st.font_size !== ASS_DEFAULT_FONT_SIZE) this.#print(` size="${st.font_size}"`);
      if (c !== ASS_DEFAULT_COLOR) this.#print(` color="#${(((c & 0xff0000) >> 16) | (c & 0xff00) | ((c & 0xff) << 16)).toString(16).padStart(6, '0')}"`);
      this.#print('>');
      this.#push('f');
    }
    if (st.bold !== ASS_DEFAULT_BOLD) { this.#print('<b>'); this.#push('b'); }
    if (st.italic !== ASS_DEFAULT_ITALIC) { this.#print('<i>'); this.#push('i'); }
    if (st.underline !== ASS_DEFAULT_UNDERLINE) { this.#print('<u>'); this.#push('u'); }
    if (st.alignment !== ASS_DEFAULT_ALIGNMENT) { this.#print(`{\\an${st.alignment}}`); this.#alignmentApplied = true; }
  }
  #callbacks(): AssCodesCallbacks {
    const text = (value: string) => this.#print(value), newLine = () => this.#print('\n');
    if (this.codec === 'text') return {text, newLine};
    return {
      text, newLine,
      style: (style, close) => { this.#pushPop(style, close !== 0); if (!close) this.#print(`<${style}>`); },
      color: (color, colorId) => {
        if (colorId > 1) return;
        this.#pushPop('f', color === 0xffffffff);
        if (color !== 0xffffffff) this.#print(`<font color="#${((((color & 0xff0000) >>> 16) | (color & 0xff00) | ((color & 0xff) << 16)) >>> 0).toString(16).padStart(6, '0')}">`);
      },
      fontName: name => { this.#pushPop('f', name === null); if (name !== null) this.#print(`<font face="${name}">`); },
      fontSize: size => { this.#pushPop('f', size < 0); if (size >= 0) this.#print(`<font size="${size}">`); },
      alignment: alignment => { if (!this.#alignmentApplied && alignment >= 0) { this.#print(`{\\an${alignment}}`); this.#alignmentApplied = true; } },
      cancelOverrides: style => { this.#pushPop('\0', true); this.#styleApply(style); },
      move: () => {},
      end: () => { this.#pushPop('\0', true); },
    };
  }
  /** encode_frame over the AVSubtitle's ASS rects: the packet payload (possibly empty). */
  encode(rects: readonly string[]): string {
    this.#buffer = '';
    const callbacks = this.#callbacks();
    for (const ass of rects) {
      const dialog = assSplitDialog(ass);
      this.#alignmentApplied = false;
      if (this.codec === 'subrip') this.#styleApply(dialog.style);
      assSplitOverrideCodes(callbacks, dialog.text);
    }
    if (this.#buffer.length > SUBTITLE_OUT_MAX_SIZE - 1) throw new SubtitleCodecError('buffer-too-small', 'Buffer too small for ASS event.');
    return this.#buffer;
  }
}

/** The ass/ssa encoder: extradata is the subtitle_header; one rect per AVSubtitle, copied verbatim. */
export class AssEncoder {
  constructor(readonly subtitleHeader: string | null) {}
  get extradata(): string { return this.subtitleHeader ?? ''; }
  encode(rects: readonly string[]): string {
    if (rects.length !== 1) throw new SubtitleCodecError('invalid-data', 'Only one rect per AVSubtitle is supported in ASS.');
    const text = rects[0]!;
    if (text.length >= SUBTITLE_OUT_MAX_SIZE) throw new SubtitleCodecError('buffer-too-small', 'Buffer too small for ASS event.');
    return text;
  }
}
