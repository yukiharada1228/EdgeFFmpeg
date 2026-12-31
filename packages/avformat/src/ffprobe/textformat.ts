// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg 9.0.2 fftools/textformat/avtextformat.c, tf_default.c and
// tf_json.c (section bookkeeping, optional fields, string validation, the
// default and json formatters); see NOTICE-FFPROBE.
//
// All text is a byte string: one UTF-16 code unit per output byte.

export const SECTION_FLAG_IS_WRAPPER = 1;
export const SECTION_FLAG_IS_ARRAY = 2;
export const SECTION_FLAG_HAS_VARIABLE_FIELDS = 4;

export interface Section {
  readonly id: number;
  readonly name: string;
  readonly flags: number;
  readonly elementName?: string;
  readonly uniqueName?: string;
}

export const PRINT_STRING_OPTIONAL = 1;
export const PRINT_STRING_VALIDATE = 2;

/** show_optional_fields: -1 auto (the default), 0 never, 1 always. */
export type OptionalFields = -1 | 0 | 1;

export type FormatterName = 'default' | 'json';

/** Formatter private options, as parsed from -of name=key=value:key=value. */
export interface FormatterOptions {
  readonly noprintWrappers?: boolean;
  readonly nokey?: boolean;
  readonly compact?: boolean;
}

const SECTION_MAX_NB_LEVELS = 12;
const REPLACEMENT = '\xEF\xBF\xBD';

interface Formatter {
  readonly supportsOptionalFields: boolean;
  header(context: TextFormatContext): void;
  footer(context: TextFormatContext): void;
  printInteger(context: TextFormatContext, key: string, value: bigint): void;
  printString(context: TextFormatContext, key: string, value: string): void;
}

const upcase = (value: string): string => value.slice(0, 31).replace(/[a-z]/g, character => character.toUpperCase());

function createDefault(options: FormatterOptions): Formatter {
  const nested = new Array<boolean>(SECTION_MAX_NB_LEVELS).fill(false);
  return {
    supportsOptionalFields: true,
    header(context) {
      const section = context.section(context.level), parent = context.parentSection(context.level);
      context.prefix[context.level] = '';
      if (parent && !(parent.flags & (SECTION_FLAG_IS_WRAPPER | SECTION_FLAG_IS_ARRAY))) {
        nested[context.level] = true;
        context.prefix[context.level] = context.prefix[context.level - 1]! + upcase(section.elementName ?? section.name) + ':';
      }
      if (options.noprintWrappers || nested[context.level]) return;
      if (!(section.flags & (SECTION_FLAG_IS_WRAPPER | SECTION_FLAG_IS_ARRAY))) context.write('[' + upcase(section.name) + ']\n');
    },
    footer(context) {
      const section = context.section(context.level);
      if (options.noprintWrappers || nested[context.level]) return;
      if (!(section.flags & (SECTION_FLAG_IS_WRAPPER | SECTION_FLAG_IS_ARRAY))) context.write('[/' + upcase(section.name) + ']\n');
    },
    printString(context, key, value) {
      if (!options.nokey) context.write(context.prefix[context.level]! + key + '=');
      context.write(value + '\n');
    },
    printInteger(context, key, value) {
      if (!options.nokey) context.write(context.prefix[context.level]! + key + '=');
      context.write(value.toString() + '\n');
    },
  };
}

const jsonEscapes: Readonly<Record<string, string>> = { '"': '\\"', '\\': '\\\\', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t' };
function jsonEscape(value: string): string {
  let result = '';
  for (const character of value) {
    const code = character.charCodeAt(0);
    result += jsonEscapes[character] ?? (code < 32 ? '\\u00' + code.toString(16).padStart(2, '0') : character);
  }
  return result;
}

function createJson(options: FormatterOptions): Formatter {
  let indentLevel = 0;
  const compact = options.compact === true, itemSeparator = compact ? ', ' : ',\n', itemStartEnd = compact ? ' ' : '\n';
  // "%*c" with ' ' prints the space right-justified in the field width, so never fewer than one character.
  const indent = (context: TextFormatContext): void => context.write(' '.repeat(Math.max(1, indentLevel * 4)));
  return {
    supportsOptionalFields: false,
    header(context) {
      const section = context.section(context.level), parent = context.parentSection(context.level);
      if (context.level && context.items[context.level - 1]) context.write(',\n');
      if (section.flags & SECTION_FLAG_IS_WRAPPER) { context.write('{\n'); indentLevel++; return; }
      const name = jsonEscape(section.name);
      indent(context);
      indentLevel++;
      if (section.flags & SECTION_FLAG_IS_ARRAY) context.write('"' + name + '": [\n');
      else if (parent && !(parent.flags & SECTION_FLAG_IS_ARRAY)) context.write('"' + name + '": {' + itemStartEnd);
      else context.write('{' + itemStartEnd);
    },
    footer(context) {
      const section = context.section(context.level);
      if (context.level === 0) { indentLevel--; context.write('\n}\n'); }
      else if (section.flags & SECTION_FLAG_IS_ARRAY) { context.write('\n'); indentLevel--; indent(context); context.write(']'); }
      else { context.write(itemStartEnd); indentLevel--; if (!compact) indent(context); context.write('}'); }
    },
    printString(context, key, value) {
      if (context.items[context.level]) context.write(itemSeparator);
      if (!compact) indent(context);
      context.write('"' + jsonEscape(key) + '": "' + jsonEscape(value) + '"');
    },
    printInteger(context, key, value) {
      if (context.items[context.level]) context.write(itemSeparator);
      if (!compact) indent(context);
      context.write('"' + jsonEscape(key) + '": ' + value.toString());
    },
  };
}

/**
 * av_utf8_decode with flags 0: returns the number of bytes consumed and whether the sequence was valid.
 * Mirrors the reference's consumption on error (one byte for a bad continuation, the whole sequence otherwise).
 */
function utf8Decode(bytes: string, position: number): { readonly next: number; readonly valid: boolean } {
  const first = bytes.charCodeAt(position);
  let p = position + 1, code = first;
  if ((code & 0xc0) === 0x80 || code >= 0xfe) return { next: p, valid: false };
  let top = (code & 128) >> 1, tail = 0;
  while (code & top) {
    tail++;
    if (p >= bytes.length) return { next: position + 1, valid: false };
    const continuation = bytes.charCodeAt(p++) - 128;
    if (continuation >> 6) return { next: position + 1, valid: false };
    code = code * 64 + continuation;
    top *= 32;
  }
  code = code % (top * 2);
  const overlong = [0, 0x80, 0x800, 0x10000, 0x200000, 0x4000000][tail]!;
  if (code < overlong || code >= 2 ** 31) return { next: p, valid: false };
  const valid = !(code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) || code === 0xfffe || code === 0xffff);
  return { next: p, valid };
}

/** validate_string in the default replace mode: each invalid sequence becomes U+FFFD. */
export function validateUtf8(value: string): { readonly text: string; readonly invalid: number } {
  let text = '', invalid = 0;
  for (let p = 0; p < value.length;) {
    const { next, valid } = utf8Decode(value, p);
    if (valid) text += value.slice(p, next);
    else { invalid++; text += REPLACEMENT; }
    p = next;
  }
  return { text, invalid };
}

export class TextFormatContext {
  level = -1;
  readonly items = new Array<number>(SECTION_MAX_NB_LEVELS).fill(0);
  readonly prefix = new Array<string>(SECTION_MAX_NB_LEVELS).fill('');
  readonly #stack: Section[] = [];
  readonly #formatter: Formatter;
  readonly #chunks: string[] = [];
  readonly #warn: (message: string) => void;

  constructor(name: FormatterName, options: FormatterOptions, readonly optionalFields: OptionalFields, warn: (message: string) => void) {
    this.#formatter = name === 'json' ? createJson(options) : createDefault(options);
    this.#warn = warn;
  }

  section(level: number): Section { return this.#stack[level]!; }
  parentSection(level: number): Section | undefined { return level > 0 ? this.#stack[level - 1] : undefined; }
  write(text: string): void { this.#chunks.push(text); }
  output(): string { return this.#chunks.join(''); }

  sectionHeader(section: Section): void {
    this.level++;
    if (this.level >= SECTION_MAX_NB_LEVELS) throw new RangeError('Section nesting exceeds the reference limit');
    this.items[this.level] = 0;
    this.#stack[this.level] = section;
    this.#formatter.header(this);
  }

  sectionFooter(): void {
    if (this.level > 0) this.items[this.level - 1]!++;
    this.#formatter.footer(this);
    this.level--;
  }

  #skipped(flags: number): boolean {
    if (this.optionalFields === 0) return true;
    return this.optionalFields === -1 && (flags & PRINT_STRING_OPTIONAL) !== 0 && !this.#formatter.supportsOptionalFields;
  }

  printInteger(key: string, value: bigint | number, flags = 0): void {
    if (this.#skipped(flags)) return;
    this.#formatter.printInteger(this, key, BigInt(value));
    this.items[this.level]!++;
  }

  printString(key: string, value: string, flags = 0): void {
    if (this.#skipped(flags)) return;
    if (flags & PRINT_STRING_VALIDATE) {
      const validatedKey = validateUtf8(key), validatedValue = validateUtf8(value);
      // The reference logs these at warning level; only error-or-quieter levels are supported here.
      if (validatedKey.invalid) this.#warn(`${validatedKey.invalid} invalid UTF-8 sequence(s) found in string '${key}', replaced with '${REPLACEMENT}'`);
      if (validatedValue.invalid) this.#warn(`${validatedValue.invalid} invalid UTF-8 sequence(s) found in string '${value}', replaced with '${REPLACEMENT}'`);
      this.#formatter.printString(this, validatedKey.text, validatedValue.text);
    } else this.#formatter.printString(this, key, value);
    this.items[this.level]!++;
  }
}
