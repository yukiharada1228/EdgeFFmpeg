// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg 9.0.2 libavcodec/ass_split.c: the section table, the field converters, ass_split_section,
// ass_split, ff_ass_split, ff_ass_split_dialog, ff_ass_style_get and ff_ass_split_override_codes (including its sscanf
// alternatives and their shared variables). Byte strings throughout. See ../../NOTICE-SUBTITLES.
import {cSscanf, cString, toInt32} from '@edge-ffmpeg/avutil';

type FieldType = 'str' | 'int' | 'flt' | 'color' | 'timestamp' | 'algn';
interface Field { readonly name: string; readonly type: FieldType; readonly key: string }
interface Section {
  readonly section: string;
  readonly formatHeader?: string;
  readonly fieldsHeader?: string;
  readonly fields: readonly Field[];
}
const f = (name: string, type: FieldType, key: string): Field => ({name, type, key});
/** The style fields the srt encoder reads (other fields are parsed for their position but not kept). */
export interface AssStyle {
  name: string | null; font_name: string | null; font_size: number; primary_color: number; secondary_color: number;
  outline_color: number; back_color: number; bold: number; italic: number; underline: number; strikeout: number;
  border_style: number; alignment: number; margin_l: number; margin_r: number; margin_v: number; alpha_level: number; encoding: number;
  [key: string]: string | number | null;
}
const styleFields4p = [f('Name', 'str', 'name'), f('Fontname', 'str', 'font_name'), f('Fontsize', 'int', 'font_size'), f('PrimaryColour', 'color', 'primary_color'),
  f('SecondaryColour', 'color', 'secondary_color'), f('OutlineColour', 'color', 'outline_color'), f('BackColour', 'color', 'back_color'), f('Bold', 'int', 'bold'),
  f('Italic', 'int', 'italic'), f('Underline', 'int', 'underline'), f('StrikeOut', 'int', 'strikeout'), f('ScaleX', 'flt', 'scalex'), f('ScaleY', 'flt', 'scaley'),
  f('Spacing', 'flt', 'spacing'), f('Angle', 'flt', 'angle'), f('BorderStyle', 'int', 'border_style'), f('Outline', 'flt', 'outline'), f('Shadow', 'flt', 'shadow'),
  f('Alignment', 'int', 'alignment'), f('MarginL', 'int', 'margin_l'), f('MarginR', 'int', 'margin_r'), f('MarginV', 'int', 'margin_v'), f('Encoding', 'int', 'encoding')];
const styleFields4 = [f('Name', 'str', 'name'), f('Fontname', 'str', 'font_name'), f('Fontsize', 'int', 'font_size'), f('PrimaryColour', 'color', 'primary_color'),
  f('SecondaryColour', 'color', 'secondary_color'), f('TertiaryColour', 'color', 'outline_color'), f('BackColour', 'color', 'back_color'), f('Bold', 'int', 'bold'),
  f('Italic', 'int', 'italic'), f('BorderStyle', 'int', 'border_style'), f('Outline', 'flt', 'outline'), f('Shadow', 'flt', 'shadow'), f('Alignment', 'algn', 'alignment'),
  f('MarginL', 'int', 'margin_l'), f('MarginR', 'int', 'margin_r'), f('MarginV', 'int', 'margin_v'), f('AlphaLevel', 'int', 'alpha_level'), f('Encoding', 'int', 'encoding')];
const sections: readonly Section[] = [
  {section: 'Script Info', fields: [f('ScriptType', 'str', 'script_type'), f('Collisions', 'str', 'collisions'), f('PlayResX', 'int', 'play_res_x'), f('PlayResY', 'int', 'play_res_y'), f('Timer', 'flt', 'timer')]},
  {section: 'V4+ Styles', formatHeader: 'Format', fieldsHeader: 'Style', fields: styleFields4p},
  {section: 'V4 Styles', formatHeader: 'Format', fieldsHeader: 'Style', fields: styleFields4},
  {section: 'Events', formatHeader: 'Format', fieldsHeader: 'Dialogue', fields: [f('Layer', 'int', 'layer'), f('Start', 'timestamp', 'start'), f('End', 'timestamp', 'end'),
    f('Style', 'str', 'style'), f('Name', 'str', 'name'), f('MarginL', 'int', 'margin_l'), f('MarginR', 'int', 'margin_r'), f('MarginV', 'int', 'margin_v'), f('Effect', 'str', 'effect'), f('Text', 'str', 'text')]},
];
/** FF_ARRAY_ELEMS(section->fields): the fixed field array size of ASSSection. */
const FIELD_SLOTS = 24;

type Record_ = Record<string, string | number | null>;
/** The ASSConvertFunc table. Floats are only parsed for position: their values are never read by the encoders here. */
function convert(type: FieldType, dest: Record_, key: string, buf: string, len: number): void {
  const scanInt = (text: string): number | null => { const r = cSscanf(text, '%d'); return r.count === 1 ? r.values[0] as number : null; };
  switch (type) {
    case 'str': dest[key] = cString(buf.slice(0, len)); return;
    case 'int': { const v = scanInt(buf); if (v !== null) dest[key] = v; return; }
    case 'flt': return;
    case 'color': {
      const hex = cSscanf(buf, '&H%8x');
      if (hex.count === 1) { dest[key] = toInt32(BigInt(hex.values[0] as number)); return; }
      const v = scanInt(buf); if (v !== null) dest[key] = v;
      return;
    }
    case 'timestamp': {
      const r = cSscanf(buf, '%d:%02d:%02d.%02d');
      if (r.count === 4) { const [h, m, s, cs] = r.values as number[]; dest[key] = toInt32(BigInt(360000 * h! + 6000 * m! + 100 * s! + cs!)); }
      return;
    }
    case 'algn': {
      const v = scanInt(buf);
      if (v !== null) dest[key] = toInt32(BigInt(v + ((v & 4) >> 1) - 5 * (v & 8 ? 1 : 0)));
      return;
    }
  }
}
const emptyStyle = (): AssStyle => ({name: null, font_name: null, font_size: 0, primary_color: 0, secondary_color: 0, outline_color: 0, back_color: 0, bold: 0, italic: 0, underline: 0,
  strikeout: 0, border_style: 0, alignment: 0, margin_l: 0, margin_r: 0, margin_v: 0, alpha_level: 0, encoding: 0});

const isEol = (c: string | undefined) => c === '\r' || c === '\n' || c === undefined || c === '\0';
const skipSpace = (buf: string, at: number) => { while (buf[at] === ' ') at++; return at; };
/** strcspn over a C string. */
function strcspn(buf: string, at: number, reject: string): number {
  let i = at;
  while (i < buf.length && buf[i] !== '\0' && !reject.includes(buf[i]!)) i++;
  return i - at;
}
/** strncmp(a + at, b, len) === 0 where b is a C string literal. */
function strnEq(buf: string, at: number, b: string, len: number): boolean {
  for (let i = 0; i < len; i++) {
    const x = buf[at + i] ?? '\0', y = b[i] ?? '\0';
    if (x !== y) return false;
    if (x === '\0') return true;
  }
  return true;
}

/** ASSSplitContext: the parsed script info, styles and the per-section field orders. */
export class AssSplitContext {
  readonly scriptInfo: Record_ = {};
  readonly styles: AssStyle[] = [];
  readonly dialogs: Record_[] = [];
  #current = -1;
  readonly #fieldNumber = new Array<number>(sections.length).fill(0);
  readonly #fieldOrder: (number[] | null)[] = new Array(sections.length).fill(null);

  /** ff_ass_split: skips a UTF-8 BOM, then ass_split. Never fails except on allocation (not modelled). */
  constructor(header: string | null) {
    let buf = header === null ? '' : cString(header);
    if (buf.startsWith('\xef\xbb\xbf')) buf = buf.slice(3);
    this.#split(buf);
  }
  #split(buf: string): void {
    let at = 0;
    if (this.#current >= 0) at = this.#section(buf, at);
    while (at < buf.length) {
      const scan = cSscanf(buf.slice(at), '[%15[0-9A-Za-z+ ]]%c');
      at += strcspn(buf, at, '\n');
      if (at < buf.length) at++;
      if (scan.count === 2) {
        const name = scan.values[0] as string;
        for (let i = 0; i < sections.length; i++) if (name === sections[i]!.section) { this.#current = i; at = this.#section(buf, at); }
      }
    }
  }
  #records(index: number): Record_[] { return index === 3 ? this.dialogs : this.styles as unknown as Record_[]; }
  #section(buf: string, at: number): number {
    let section = sections[this.#current]!;
    let index = this.#current;
    while (at < buf.length) {
      if (buf[at] === '[') { this.#current = -1; break; }
      const comment = buf[at] === ';' || (buf[at] === '!' && buf[at + 1] === ':');
      if (!comment) {
        let len = strcspn(buf, at, ':\r\n');
        if (buf[at + len] === ':' && (!section.fieldsHeader || !strnEq(buf, at, section.fieldsHeader, len))) {
          for (let i = 0; i < sections.length; i++) {
            const header = sections[i]!.fieldsHeader;
            if (header && strnEq(buf, at, header, len)) { this.#current = index = i; section = sections[i]!; break; }
          }
        }
        let order = this.#fieldOrder[index]!;
        let handled = false;
        if (section.formatHeader && !order) {
          len = section.formatHeader.length;
          if (strnEq(buf, at, section.formatHeader, len) && buf[at + len] === ':') {
            at += len + 1;
            order = [];
            while (!isEol(buf[at])) {
              at = skipSpace(buf, at);
              len = strcspn(buf, at, ', \r\n');
              let field = -1;
              for (let i = 0; i < section.fields.length; i++) if (strnEq(buf, at, section.fields[i]!.name, len)) { field = i; break; }
              order.push(field);
              this.#fieldNumber[index]!++;
              at = skipSpace(buf, at + len + (buf[at + len] === ',' ? 1 : 0));
            }
            this.#fieldOrder[index] = order;
            handled = true;
          }
        }
        if (!handled) {
          if (section.fieldsHeader) {
            len = section.fieldsHeader.length;
            if (strnEq(buf, at, section.fieldsHeader, len) && buf[at + len] === ':') {
              const record: Record_ = index === 3 ? {} : emptyStyle();
              this.#records(index).push(record);
              if (!order) {
                // get_default_field_orders: every declared field in table order.
                order = section.fields.map((_, i) => i);
                while (order.length < FIELD_SLOTS) order.push(-1);
                this.#fieldNumber[index] = section.fields.length;
                this.#fieldOrder[index] = order;
              }
              at += len + 1;
              const number = this.#fieldNumber[index]!;
              for (let i = 0; !isEol(buf[at]) && i < number; i++) {
                const last = i === number - 1;
                at = skipSpace(buf, at);
                len = strcspn(buf, at, last ? '\r\n' : ',\r\n');
                const slot = order[i]!;
                if (slot >= 0) { const field = section.fields[slot]!; convert(field.type, record, field.key, buf.slice(at), len); }
                at += len;
                if (!last && at < buf.length && buf[at] !== '\0') at++;
                at = skipSpace(buf, at);
              }
            }
          } else {
            len = strcspn(buf, at, ':\r\n');
            if (buf[at + len] === ':') {
              for (const field of section.fields) {
                if (strnEq(buf, at, field.name, len)) {
                  at = skipSpace(buf, at + len + 1);
                  convert(field.type, this.scriptInfo, field.key, buf.slice(at), strcspn(buf, at, '\r\n'));
                  break;
                }
              }
            }
          }
        }
      }
      at += strcspn(buf, at, '\n');
      if (at < buf.length && buf[at] !== '\0') at++;
    }
    return at;
  }
  /** ff_ass_style_get: the first style named `style` ("Default" for an empty or missing name). */
  style(style: string | null): AssStyle | null {
    const name = !style ? 'Default' : style;
    return this.styles.find(entry => entry.name !== null && entry.name === name) ?? null;
  }
}

/** The ASSDialog fields of ff_ass_split_dialog (ReadOrder, Layer, Style, Name, MarginL/R/V, Effect, Text). */
export interface AssDialog { readorder: number; layer: number; style: string; name: string; margin_l: number; margin_r: number; margin_v: number; effect: string; text: string }
export function assSplitDialog(buf0: string): AssDialog {
  const buf = cString(buf0);
  const fields: readonly [string, FieldType][] = [['readorder', 'int'], ['layer', 'int'], ['style', 'str'], ['name', 'str'], ['margin_l', 'int'], ['margin_r', 'int'], ['margin_v', 'int'], ['effect', 'str'], ['text', 'str']];
  const dialog: Record_ = {readorder: 0, layer: 0, style: null, name: null, margin_l: 0, margin_r: 0, margin_v: 0, effect: null, text: null};
  let at = 0;
  for (let i = 0; i < fields.length; i++) {
    const last = i === fields.length - 1;
    at = skipSpace(buf, at);
    const len = last ? buf.length - at : strcspn(buf, at, ',');
    convert(fields[i]![1], dialog, fields[i]![0], buf.slice(at), len);
    at += len;
    if (at < buf.length) at++;
  }
  return dialog as unknown as AssDialog;
}

/** ASSCodesCallbacks: absent members are NULL. */
export interface AssCodesCallbacks {
  text?(text: string): void;
  newLine?(forced: boolean): void;
  style?(style: string, close: number): void;
  color?(color: number, colorId: number): void;
  alpha?(alpha: number, alphaId: number): void;
  fontName?(name: string | null): void;
  fontSize?(size: number): void;
  alignment?(alignment: number): void;
  cancelOverrides?(style: string): void;
  move?(x1: number, y1: number, x2: number, y2: number, t1: number, t2: number): void;
  origin?(x: number, y: number): void;
  end?(): void;
}

/**
 * ff_ass_split_override_codes: 0, or -1 for AVERROR_INVALIDDATA (an override block not closed by '}'), in which case
 * the end callback is not called.
 */
export function assSplitOverrideCodes(callbacks: AssCodesCallbacks, buf0: string): number {
  const buf = cString(buf0);
  let at = 0, textStart = -1, textLen = 0;
  const isNewLine = (): string | null => { const r = cSscanf(buf.slice(at), '\\%1[nN]'); return r.count === 1 ? r.values[0] as string : null; };
  while (at < buf.length) {
    if (textStart >= 0 && callbacks.text && (isNewLine() !== null || buf.startsWith('{\\', at))) { callbacks.text(buf.slice(textStart, textStart + textLen)); textStart = -1; }
    const newLine = isNewLine();
    if (newLine !== null) {
      callbacks.newLine?.(newLine === 'N');
      at += 2;
    } else if (buf.startsWith('{\\', at)) {
      at++;
      while (buf[at] === '\\') {
        // Per-iteration locals shared by the alternatives: a failed sscanf may still have stored into them.
        let style = '', c = '', cNum = '0', tmp = '';
        let color = 0xffffffff, len = 0, size = -1, an = -1, alpha = -1;
        let x1 = 0, y1 = 0, x2 = 0, y2 = 0, t1 = -1, t2 = -1;
        const rest = buf.slice(at);
        /** Runs one alternative, storing the assigned values in order through `stores`, and returns the sscanf count. */
        const scan = (format: string, stores: readonly ((value: number | string) => void)[]): number => {
          const r = cSscanf(rest, format);
          r.values.forEach((value, i) => stores[i]!(value as number | string));
          return r.count;
        };
        const sStyle = (v: number | string) => { style = v as string; }, sC = (v: number | string) => { c = v as string; }, sSep = () => {};
        const sLen = (v: number | string) => { len = v as number; }, sColor = (v: number | string) => { color = v as number; }, sCNum = (v: number | string) => { cNum = v as string; };
        const sAlpha = (v: number | string) => { alpha = toInt32(BigInt(v as number)); }, sTmp = (v: number | string) => { tmp = v as string; };
        const sSize = (v: number | string) => { size = toInt32(BigInt(v as number)); }, sAn = (v: number | string) => { an = toInt32(BigInt(v as number)); };
        const sX1 = (v: number | string) => { x1 = v as number; }, sY1 = (v: number | string) => { y1 = v as number; }, sX2 = (v: number | string) => { x2 = v as number; }, sY2 = (v: number | string) => { y2 = v as number; };
        const sT1 = (v: number | string) => { t1 = v as number; }, sT2 = (v: number | string) => { t2 = v as number; };
        if (scan('\\%1[bisu]%1[01\\}]%n', [sStyle, sC, sLen]) > 1) {
          const close = c === '0' ? 1 : c === '1' ? 0 : -1;
          len += close !== -1 ? 1 : 0;
          callbacks.style?.(style, close);
        } else if (scan('\\c%1[\\}]%n', [sSep, sLen]) > 0 || scan('\\c&H%X&%1[\\}]%n', [sColor, sSep, sLen]) > 1
          || scan('\\%1[1234]c%1[\\}]%n', [sCNum, sSep, sLen]) > 1 || scan('\\%1[1234]c&H%X&%1[\\}]%n', [sCNum, sColor, sSep, sLen]) > 2) {
          callbacks.color?.(color >>> 0, cNum.charCodeAt(0) - 48);
        } else if (scan('\\alpha%1[\\}]%n', [sSep, sLen]) > 0 || scan('\\alpha&H%2X&%1[\\}]%n', [sAlpha, sSep, sLen]) > 1
          || scan('\\%1[1234]a%1[\\}]%n', [sCNum, sSep, sLen]) > 1 || scan('\\%1[1234]a&H%2X&%1[\\}]%n', [sCNum, sAlpha, sSep, sLen]) > 2) {
          callbacks.alpha?.(alpha, cNum.charCodeAt(0) - 48);
        } else if (scan('\\fn%1[\\}]%n', [sSep, sLen]) > 0 || scan('\\fn%127[^\\}]%1[\\}]%n', [sTmp, sSep, sLen]) > 1) {
          callbacks.fontName?.(tmp ? tmp : null);
        } else if (scan('\\fs%1[\\}]%n', [sSep, sLen]) > 0 || scan('\\fs%u%1[\\}]%n', [sSize, sSep, sLen]) > 1) {
          callbacks.fontSize?.(size);
        } else if (scan('\\a%1[\\}]%n', [sSep, sLen]) > 0 || scan('\\a%2u%1[\\}]%n', [sAn, sSep, sLen]) > 1
          || scan('\\an%1[\\}]%n', [sSep, sLen]) > 0 || scan('\\an%1u%1[\\}]%n', [sAn, sSep, sLen]) > 1) {
          if (an !== -1 && rest[2] !== 'n') an = (an & 3) + (an & 4 ? 6 : an & 8 ? 3 : 0);
          callbacks.alignment?.(an);
        } else if (scan('\\r%1[\\}]%n', [sSep, sLen]) > 0 || scan('\\r%127[^\\}]%1[\\}]%n', [sTmp, sSep, sLen]) > 1) {
          callbacks.cancelOverrides?.(tmp);
        } else if (scan('\\move(%d,%d,%d,%d)%1[\\}]%n', [sX1, sY1, sX2, sY2, sSep, sLen]) > 4
          || scan('\\move(%d,%d,%d,%d,%d,%d)%1[\\}]%n', [sX1, sY1, sX2, sY2, sT1, sT2, sSep, sLen]) > 6) {
          callbacks.move?.(x1, y1, x2, y2, t1, t2);
        } else if (scan('\\pos(%d,%d)%1[\\}]%n', [sX1, sY1, sSep, sLen]) > 2) {
          callbacks.move?.(x1, y1, x1, y1, -1, -1);
        } else if (scan('\\org(%d,%d)%1[\\}]%n', [sX1, sY1, sSep, sLen]) > 2) {
          callbacks.origin?.(x1, y1);
        } else {
          len = strcspn(buf, at + 1, '\\}') + 2;
        }
        at += len - 1;
      }
      const closing = buf[at];
      at++;
      if (closing !== '}') return -1;
    } else {
      if (textStart < 0) { textStart = at; textLen = 1; } else textLen++;
      at++;
    }
  }
  if (textStart >= 0 && callbacks.text) callbacks.text(buf.slice(textStart, textStart + textLen));
  callbacks.end?.();
  return 0;
}
