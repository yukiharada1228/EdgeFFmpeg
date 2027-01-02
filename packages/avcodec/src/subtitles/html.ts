// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg 9.0.2 libavcodec/htmlsubtitles.c (html_color_parse, rstrip_spaces_buf, scanbraces,
// handle_open_brace, scantag, ff_htmlmarkup_to_ass) and libavutil/parseutils.c (av_parse_color with the shared name
// table). Byte strings throughout. See ../../NOTICE-SUBTITLES.
import {cSscanf, cStrto, cString, colorNameLookup, hexFloatLiteral, toUint32} from '@edge-ffmpeg/avutil';

/** A subtitle whose conversion has no deterministic Native result (av_parse_color's random colours). */
export class SubtitleConversionRefusal extends Error {}

const isSpace = (c: string | undefined) => c === ' ' || c === '\t' || c === '\n' || c === '\v' || c === '\f' || c === '\r';
/** strtod's subject sequence: the end index (start when nothing converts) and the value. */
function strtod(text: string, start: number): {readonly value: number; readonly end: number} {
  let i = start;
  while (isSpace(text[i])) i++;
  let sign = 1;
  if (text[i] === '+' || text[i] === '-') { sign = text[i] === '-' ? -1 : 1; i++; }
  const rest = text.slice(i), lower = rest.toLowerCase();
  if (lower.startsWith('infinity')) return {value: sign * Infinity, end: i + 8};
  if (lower.startsWith('inf')) return {value: sign * Infinity, end: i + 3};
  if (lower.startsWith('nan')) {
    let end = i + 3;
    if (text[end] === '(') { let k = end + 1; while (k < text.length && /[A-Za-z0-9_]/.test(text[k]!)) k++; if (text[k] === ')') end = k + 1; }
    return {value: NaN, end};
  }
  const hex = /^0[xX](?:[0-9a-fA-F]+\.?[0-9a-fA-F]*|\.[0-9a-fA-F]+)(?:[pP][+-]?\d+)?/.exec(rest);
  if (hex) return {value: sign * hexFloatLiteral(hex[0], 'linux-x64'), end: i + hex[0].length};
  const decimal = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest);
  if (decimal) return {value: sign * Number(decimal[0]), end: i + decimal[0].length};
  return {value: 0, end: start};
}
const strcasecmpEq = (a: string, b: string): boolean => a.length === b.length && a.replace(/[A-Z]/g, c => c.toLowerCase()) === b.replace(/[A-Z]/g, c => c.toLowerCase());

/** av_parse_color(rgba, str, slen): the RGB bytes, or null on failure (the colour is then ignored by the caller). */
export function parseColor(str: string, slen: number): readonly [number, number, number] | null {
  const hexOffset = str[0] === '#' ? 1 : str.startsWith('0x') ? 2 : 0;
  // av_strlcpy(color_string2, str + hex_offset, FFMIN(slen - hex_offset + 1, 128)): at most 127 bytes, stopping at NUL.
  const copy = Math.min(slen - hexOffset + 1, 128) - 1;
  let color = cString(str.slice(hexOffset, hexOffset + Math.max(0, copy)));
  const at = color.indexOf('@');
  let tail: string | null = null;
  if (at >= 0) { tail = color.slice(at + 1); color = color.slice(0, at); }
  const len = color.length;
  let rgb: [number, number, number];
  if (strcasecmpEq(color, 'random') || strcasecmpEq(color, 'bikeshed'))
    throw new SubtitleConversionRefusal(`The subtitle font colour '${color}' draws a random colour in Native; it is not implemented`);
  if (hexOffset || /^[0-9A-Fa-f]*$/.test(color)) {
    const r = cStrto(color, 0, 16, true);
    if (r.end !== color.length || (len !== 6 && len !== 8)) return null;
    let value = toUint32(r.value);
    if (len === 8) value >>>= 8;
    rgb = [value >>> 16 & 255, value >>> 8 & 255, value & 255];
  } else {
    const entry = colorNameLookup(color);
    if (!entry) return null;
    rgb = [entry[0], entry[1], entry[2]];
  }
  if (tail !== null) {
    let alpha: number, end: number;
    if (tail.startsWith('0x')) { const r = cStrto(tail, 0, 16, true); alpha = Number(r.value); end = r.end; }
    else { const r = strtod(tail, 0); alpha = r.value < 0 || r.value > 1 ? 256 : 255 * r.value; end = r.end; }
    if (end === 0 || end !== tail.length || alpha > 255 || alpha < 0) return null;
  }
  return rgb;
}

/** html_color_parse: BGR packed (rgba[0] | rgba[1] << 8 | rgba[2] << 16), or -1. */
function htmlColorParse(str: string): number {
  let sharps = 0;
  while (str[sharps] === '#') sharps++;
  const s = str.slice(Math.max(0, sharps - 1));
  let slen = 0;
  while (slen < s.length && !'" >'.includes(s[slen]!) && s[slen] !== '\0') slen++;
  const rgb = parseColor(s, slen);
  return rgb === null ? -1 : rgb[0] | rgb[1] << 8 | rgb[2] << 16;
}

interface FontTag { face: string; size: number; color: number }
const lower = (c: string) => (c >= 'A' && c <= 'Z' ? String.fromCharCode(c.charCodeAt(0) + 32) : c);
const likelyTagChar = (c: string) => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '/';
const hexUpper = (value: number) => (value >>> 0).toString(16).toUpperCase();

/** ff_htmlmarkup_to_ass: appends the ASS conversion of `input` to `dst` and returns the new text (warnings collected). */
export function htmlMarkupToAss(input: string, dst: string, warnings: string[] = []): string {
  return htmlMarkupToAssInto(input, dst, Infinity, warnings)!;
}

/**
 * ff_htmlmarkup_to_ass into an AVBPrint whose size_max is `sizeMax`: null when the buffer ends incomplete (its virtual
 * length reaching sizeMax, checked before the trailing \N strip), which Native returns as AVERROR(ENOMEM). Once the
 * buffer is incomplete rstrip_spaces_buf no longer trims, so the virtual length only grows.
 */
export function htmlMarkupToAssBounded(input: string, sizeMax: number, warnings: string[] = []): string | null {
  return htmlMarkupToAssInto(input, '', sizeMax, warnings);
}

function htmlMarkupToAssInto(input: string, dst: string, sizeMax: number, warnings: string[]): string | null {
  const text = cString(input);
  let out = dst;
  // rstrip_spaces_buf: only while av_bprint_is_complete.
  const rstrip = () => { if (out.length < sizeMax) while (out.length > 0 && out.endsWith(' ')) out = out.slice(0, -1); };
  let sptr = 0, lineStart = true, an = 0, end = false, closingBraceMissing = false;
  const stack: FontTag[] = [{face: '', size: 0, color: 0}];
  for (let i = 0; i < 15; i++) stack.push({face: '', size: 0, color: 0});
  let at = 0;
  for (; !end && at < text.length; at++) {
    const c = text[at]!;
    switch (c) {
      case '\r': break;
      case '\n':
        if (lineStart) { end = true; break; }
        rstrip();
        out += '\\N';
        lineStart = true;
        break;
      case ' ':
        if (!lineStart) out += c;
        break;
      case '{': {
        // scanbraces: "{\an<digit>}".
        if (text.startsWith('{\\an', at) && text[at + 4] !== undefined && text[at + 4]! >= '0' && text[at + 4]! <= '9' && text[at + 5] === '}') an++;
        let skipped = false;
        if (!closingBraceMissing) {
          const c1 = text[at + 1];
          if ((an !== 1 && c1 === '\\') || (c1 !== undefined && 'CcFfoPSsYy'.includes(c1) && text[at + 2] === ':')) {
            const brace = text.indexOf('}', at + 2);
            if (brace >= 0) { at = brace; skipped = true; } else closingBraceMissing = true;
          }
        }
        if (!skipped) out += text[at];
        break;
      }
      case '<': {
        let likelyATag = true;
        while (text[at + 1] === '<') { out += '<'; likelyATag = false; at++; }
        const tagClose = text[at + 1] === '/';
        if (tagClose) likelyATag = true;
        // scantag: up to 127 bytes before '>', failing on NUL or '<'.
        const from = at + (tagClose ? 1 : 0) + 1;
        let len = 0, found = false, buffer = '';
        for (let k = 0; k < 128; k++) {
          const ch = text[from + k];
          if (ch === undefined || ch === '<') break;
          if (ch === '>') { buffer = text.slice(from, from + k); len = k + 1; found = true; break; }
        }
        if (found && len > 0) {
          const skip = len + (tagClose ? 1 : 0);
          let tagStart = 0;
          while (buffer[tagStart] === ' ') { likelyATag = false; tagStart++; }
          let tagname = buffer.slice(tagStart), param: string | null = null;
          const space = tagname.indexOf(' ');
          if (space >= 0) { param = tagname.slice(space + 1); tagname = tagname.slice(0, space); }
          for (const ch of tagname) if (!likelyTagChar(ch)) { likelyATag = false; break; }
          if (strcasecmpEq(tagname, 'font')) {
            if (tagClose && sptr > 0) {
              const cur = stack[sptr--]!, last = stack[sptr]!;
              if (cur.size) {
                if (!last.size) out += '{\\fs}';
                else if (last.size !== cur.size) out += `{\\fs${last.size}}`;
              }
              if (cur.color & 0xff000000) {
                if (!(last.color & 0xff000000)) out += '{\\c}';
                else if (last.color !== cur.color) out += `{\\c&H${hexUpper(last.color & 0xffffff)}&}`;
              }
              if (cur.face) {
                if (!last.face) out += '{\\fn}';
                else if (last.face !== cur.face) out += `{\\fn${last.face}}`;
              }
            } else if (!tagClose && sptr < stack.length - 1) {
              const base = stack[sptr++]!, tag = stack[sptr]!;
              tag.face = base.face; tag.size = base.size; tag.color = base.color;
              let p: string | null = param;
              while (p !== null) {
                if (strcasecmpEq(p.slice(0, 5), 'size=')) {
                  p = p.slice(5 + (p[5] === '"' ? 1 : 0));
                  const r = cSscanf(p, '%u');
                  if (r.count === 1) { tag.size = (r.values[0] as number) | 0; out += `{\\fs${(r.values[0] as number) >>> 0}}`; }
                } else if (strcasecmpEq(p.slice(0, 6), 'color=')) {
                  p = p.slice(6 + (p[6] === '"' ? 1 : 0));
                  const color = htmlColorParse(p);
                  if (color >= 0) { tag.color = (0xff000000 | color) >>> 0; out += `{\\c&H${hexUpper(tag.color & 0xffffff)}&}`; }
                } else if (strcasecmpEq(p.slice(0, 5), 'face=')) {
                  const quoted = p[5] === '"';
                  p = p.slice(5 + (quoted ? 1 : 0));
                  // strcspn(param, param[-1] == '"' ? "\"" : " "): param[-1] is the byte before the value.
                  const stop = quoted ? '"' : ' ';
                  let flen = 0;
                  while (flen < p.length && p[flen] !== stop) flen++;
                  // av_strlcpy(face, param, FFMIN(128, len + 1)).
                  tag.face = p.slice(0, Math.min(127, flen));
                  p = p.slice(flen);
                  out += `{\\fn${tag.face}}`;
                }
                const next = p.indexOf(' ');
                p = next >= 0 ? p.slice(next + 1) : null;
              }
            }
            at += skip;
          } else if (tagname.length === 1 && 'bisu'.includes(lower(tagname))) {
            out += `{\\${lower(tagname)}${tagClose ? 0 : 1}}`;
            at += skip;
          } else if (strcasecmpEq(tagname.slice(0, 2), 'br') && tagname.length >= 2 && (tagname.length === 2 || (tagname[2] === '/' && tagname.length === 3))) {
            out += '\\N';
            at += skip;
          } else if (likelyATag) {
            if (!tagClose) warnings.push(`Unrecognized tag ${tagname}`);
            at += skip;
          } else out += '<';
        } else out += text[at];
        break;
      }
      default:
        out += c;
    }
    const now = text[at];
    if (now !== ' ' && now !== '\r' && now !== '\n') lineStart = false;
  }
  if (out.length >= sizeMax) return null;
  while (out.length >= 2 && out.endsWith('\\N')) out = out.slice(0, -2);
  rstrip();
  return out;
}
