// SPDX-License-Identifier: LGPL-2.1-or-later
// The WebVTT subtitle decoder and encoder adapted from FFmpeg 9.0.2 libavcodec/webvttdec.c (webvtt_tag_replace,
// webvtt_valid_tags, parse_webvtt_timestamp, read_cue_timestamp, flush_segment, webvtt_event_to_ass, webvtt_decode_frame)
// and libavcodec/webvttenc.c (the tag stack, webvtt_style_apply, the ASS override callbacks and webvtt_encode_frame).
// Byte strings throughout (one UTF-16 code unit per byte). See ../../NOTICE-WEBVTT.
import {cSscanf, toInt32} from '@edge-ffmpeg/avutil';
import {ASS_DEFAULT_BOLD, ASS_DEFAULT_ITALIC, ASS_DEFAULT_UNDERLINE, assDialog, assSubtitleHeaderDefault} from './ass.js';
import {AssSplitContext, assSplitDialog, assSplitOverrideCodes} from './ass-split.js';
import type {AssCodesCallbacks} from './ass-split.js';
import {SUBTITLE_OUT_MAX_SIZE, SubtitleCodecError} from './codecs.js';

/** webvtt_tag_replace in table order: ASS escapes for '{' and '\', and the character references. */
const TAG_REPLACE: readonly (readonly [string, string])[] = [
  ['{', '\\{{}'], ['\\', '\\\xe2\x81\xa0'],
  ['&gt;', '>'], ['&lt;', '<'],
  ['&lrm;', '\xe2\x80\x8e'], ['&rlm;', '\xe2\x80\x8f'],
  ['&amp;', '&'], ['&nbsp;', '\\h'],
];
/** webvtt_valid_tags: a prefix match on the tag body (so "<b.loud>" and "<in>" match too). */
const VALID_TAGS: readonly (readonly [string, string])[] = [
  ['i', '{\\i1}'], ['/i', '{\\i0}'],
  ['b', '{\\b1}'], ['/b', '{\\b0}'],
  ['u', '{\\u1}'], ['/u', '{\\u0}'],
];

/** parse_webvtt_timestamp: "%d:%2d:%2d.%3d" or "%2d:%2d.%3d" (minutes and seconds up to 59) in milliseconds, or -1. */
export function parseWebvttTimestamp(buf: string): bigint {
  const long = cSscanf(buf, '%d:%2d:%2d.%3d');
  if (long.count === 4) {
    const [h, m, s, ms] = long.values as [number, number, number, number];
    if (m > 59 || s > 59) return -1n;
    // (int64_t)h * 3600000 + (int)(m * 60000 + s * 1000 + ms)
    return BigInt(h) * 3600000n + BigInt(toInt32(BigInt(m * 60000 + s * 1000 + ms)));
  }
  const short = cSscanf(buf, '%2d:%2d.%3d');
  if (short.count === 3) {
    const [m, s, ms] = short.values as [number, number, number];
    if (m > 59 || s > 59) return -1n;
    return BigInt(toInt32(BigInt(m * 60000 + s * 1000 + ms)));
  }
  return -1n;
}

const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';
/** read_cue_timestamp: the tag body (the rest of the string, `len` bytes before '>') as an inline cue timestamp. */
function readCueTimestamp(body: string, len: number, cueStart: bigint, cueEnd: bigint, prevTs: bigint): bigint | null {
  if (len < 1 || !isDigit(body[0])) return null;
  let span = 0;
  while (span < body.length && '0123456789:.'.includes(body[span]!)) span++;
  if (span !== len) return null;
  const ts = parseWebvttTimestamp(body);
  if (ts <= cueStart || ts >= cueEnd) return null;
  if (prevTs >= 0n && ts <= prevTs) return null;
  return ts;
}

/** C int64 division (truncating toward zero), which BigInt division already is. */
const div = (a: bigint, b: bigint) => a / b;

/**
 * webvtt_event_to_ass: WebVTT cue text to ASS dialogue text. <i>/<b>/<u> (and their closers) become ASS overrides, other
 * tags are dropped, '{' and '\' are escaped, the listed character references are decoded, a line feed followed by more
 * text is \N, CR is dropped, an unterminated '<' ends the text, and inline cue timestamps strictly inside the cue split
 * it into {\kf} karaoke segments (centiseconds rounded against the cue start).
 */
export function webvttEventToAss(text: string, cueStartMs: bigint, cueEndMs: bigint): string {
  const nul = text.indexOf('\0'), s = nul < 0 ? text : text.slice(0, nul);
  let out = '', seg = '', prevTs = -1n, startCs = 0n, p = 0, again = false;
  const flush = (durCs: bigint) => { if (durCs > 0n) out += `{\\kf${durCs}}`; out += seg; seg = ''; };
  while (p < s.length) {
    if (s[p] === '<') {
      const tagEnd = s.indexOf('>', p);
      if (tagEnd < 0) break;
      const len = tagEnd - p + 1;
      if (len > 2) {
        const ts = readCueTimestamp(s.slice(p + 1), len - 2, cueStartMs, cueEndMs, prevTs);
        if (ts !== null) {
          const endCs = div(ts - cueStartMs + 5n, 10n);
          flush(endCs - startCs);
          startCs = endCs;
          prevTs = ts;
          p += len;
          again = true;
          continue;
        }
      }
      for (const [from, to] of VALID_TAGS) if (s.startsWith(from, p + 1)) { seg += to; break; }
      p += len;
      again = true;
    }
    for (const [from, to] of TAG_REPLACE) {
      if (s.startsWith(from, p)) { seg += to; p += from.length; again = true; break; }
    }
    if (again) { again = false; continue; }
    if (s[p] === '\n' && p + 1 < s.length) seg += '\\N';
    else if (s[p] !== '\r') seg += s[p];
    p++;
  }
  flush(prevTs < 0n ? 0n : div(cueEndMs - cueStartMs + 5n, 10n) - startCs);
  return out;
}

/** The webvtt decoder: one ASS dialogue rect per non-empty packet, against the default ASS script header. */
export class WebvttDecoder {
  #readorder = 0;
  /** ff_ass_subtitle_header_default (decoder init); bitexact is the decoder context's AV_CODEC_FLAG_BITEXACT. */
  constructor(readonly bitexact = false) {}
  get subtitleHeader(): string { return assSubtitleHeaderDefault(this.bitexact); }
  /**
   * webvtt_decode_frame: the rect, or null for an empty packet. startMs/endMs are the packet pts and pts + duration in
   * milliseconds (av_rescale_q through pkt_timebase), both 0 when the pts is unknown.
   */
  decode(data: string, startMs: bigint, endMs: bigint): string | null {
    if (data.length <= 0) return null;
    const dialog = assDialog(this.#readorder, 0, null, null, webvttEventToAss(data, startMs, endMs));
    this.#readorder = toInt32(BigInt(this.#readorder) + 1n);
    return dialog;
  }
  /** ff_ass_decoder_flush without AV_CODEC_FLAG2_RO_FLUSH_NOOP. */
  flush(): void { this.#readorder = 0; }
}

const WEBVTT_STACK_SIZE = 64;
/** The webvtt encoder, created from the decoder's subtitle_header (ff_ass_split). */
export class WebvttEncoder {
  readonly #ass: AssSplitContext;
  #buffer = '';
  readonly #stack: string[] = [];
  /** av_log errors in order ("tag stack overflow"). */
  readonly errors: string[] = [];
  constructor(subtitleHeader: string | null) { this.#ass = new AssSplitContext(subtitleHeader); }
  #push(c: string): boolean { if (this.#stack.length >= WEBVTT_STACK_SIZE) return false; this.#stack.push(c); return true; }
  #pop(): string { return this.#stack.pop() ?? '\0'; }
  #find(c: string): number { for (let i = this.#stack.length - 1; i >= 0; i--) if (this.#stack[i] === c) return i; return -1; }
  #pushPop(c: string, close: boolean): void {
    if (close) {
      const i = c !== '\0' ? this.#find(c) : 0;
      if (i < 0) return;
      while (this.#stack.length !== i) this.#buffer += `</${this.#pop()}>`;
    } else if (!this.#push(c)) this.errors.push('tag stack overflow');
  }
  /** webvtt_style_apply: <b>, <i>, <u> for a style that differs from the ASS defaults (pushes ignore overflow). */
  #styleApply(style: string | null): void {
    const st = this.#ass.style(style);
    if (!st) return;
    if (st.bold !== ASS_DEFAULT_BOLD) { this.#buffer += '<b>'; this.#push('b'); }
    if (st.italic !== ASS_DEFAULT_ITALIC) { this.#buffer += '<i>'; this.#push('i'); }
    if (st.underline !== ASS_DEFAULT_UNDERLINE) { this.#buffer += '<u>'; this.#push('u'); }
  }
  readonly #callbacks: AssCodesCallbacks = {
    text: value => { this.#buffer += value; },
    newLine: () => { this.#buffer += '\n'; },
    style: (style, close) => {
      if (style === 's') return; // strikethrough unsupported
      this.#pushPop(style, close !== 0);
      if (!close) this.#buffer += `<${style}>`;
    },
    cancelOverrides: style => { this.#pushPop('\0', true); this.#styleApply(style); },
    end: () => { this.#pushPop('\0', true); },
  };
  /** webvtt_encode_frame over the AVSubtitle's ASS rects: the packet payload (possibly empty). */
  encode(rects: readonly string[]): string {
    this.#buffer = '';
    for (const ass of rects) {
      const dialog = assSplitDialog(ass);
      this.#styleApply(dialog.style);
      assSplitOverrideCodes(this.#callbacks, dialog.text);
    }
    if (!this.#buffer.length) return '';
    if (this.#buffer.length > SUBTITLE_OUT_MAX_SIZE - 1) throw new SubtitleCodecError('buffer-too-small', 'Buffer too small for ASS event.');
    return this.#buffer;
  }
}
