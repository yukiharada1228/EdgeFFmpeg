// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg 9.0.2 fftools/textformat/avtextformat.c (section
// bookkeeping, optional fields, key selection, string validation, the option
// string of avtext_context_open), tf_default.c, tf_compact.c (compact and csv),
// tf_flat.c, tf_ini.c, tf_json.c and tf_xml.c, with libavutil/dict.c
// (av_dict_parse_string), libavutil/opt.c (set_string_bool), libavutil/avstring.c
// (av_utf8_decode, av_match_name) and libavutil/bprint.c (AV_ESCAPE_MODE_XML);
// see NOTICE-FFPROBE.
//
// All text is a byte string: one UTF-16 code unit per output byte.
import { Dict } from './dict.js';

export const SECTION_FLAG_IS_WRAPPER = 1;
export const SECTION_FLAG_IS_ARRAY = 2;
export const SECTION_FLAG_HAS_VARIABLE_FIELDS = 4;
export const SECTION_FLAG_HAS_TYPE = 8;
export const SECTION_FLAG_NUMBERING_BY_TYPE = 16;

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

export type FormatterName = 'default' | 'compact' | 'csv' | 'flat' | 'ini' | 'json' | 'xml';
/** The registered_formatters list of avtextformat.c, in order (mermaid and mermaidhtml are not ported). */
export const FORMATTER_NAMES: readonly FormatterName[] = ['default', 'compact', 'csv', 'flat', 'ini', 'json', 'xml'];

/** Formatter private options, as set from -of name=key=value:key=value (absent fields take the writer's default). */
export interface FormatterOptions {
  /** default: noprint_wrappers/nw. */
  readonly noprintWrappers?: boolean;
  /** default, compact, csv: nokey/nk. */
  readonly nokey?: boolean;
  /** json: compact/c. */
  readonly compact?: boolean;
  /** compact, csv: item_sep/s. */
  readonly itemSep?: string;
  /** compact, csv: escape/e (none, c or csv). */
  readonly escape?: string;
  /** compact, csv: print_section/p. */
  readonly printSection?: boolean;
  /** flat: sep_char/s. */
  readonly sepChar?: string;
  /** flat, ini: hierarchical/h. */
  readonly hierarchical?: boolean;
  /** xml: fully_qualified/q. */
  readonly fullyQualified?: boolean;
  /** xml: xsd_strict/x. */
  readonly xsdStrict?: boolean;
}

/** avtext_context_open failed: `lines` are the Native error-level messages (heap addresses printed as 0x0). */
export class FormatterOpenError extends Error {
  constructor(readonly lines: readonly string[]) { super(lines.join('\n')); }
}
/** A writer option outside the ported subset (the AVTextContext string validation options). */
export class FormatterOptionUnsupported extends Error {}

const SECTION_MAX_NB_LEVELS = 12;
const REPLACEMENT = '\xEF\xBF\xBD';
const UTF8_FLAG_EXCLUDE_XML_INVALID_CONTROL_CODES = 8;

interface Formatter {
  readonly supportsOptionalFields: boolean;
  header(context: TextFormatContext, type: string | undefined): void;
  footer(context: TextFormatContext): void;
  printInteger(context: TextFormatContext, key: string, value: bigint): void;
  printString(context: TextFormatContext, key: string, value: string): void;
}

const wrapperOrArray = SECTION_FLAG_IS_WRAPPER | SECTION_FLAG_IS_ARRAY;
const isAlnum = (code: number): boolean => (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a);
const upcase = (value: string): string => value.slice(0, 31).replace(/[a-z]/g, character => character.toUpperCase());

function createDefault(options: FormatterOptions): Formatter {
  const nested = new Array<boolean>(SECTION_MAX_NB_LEVELS).fill(false);
  const noprintWrappers = options.noprintWrappers ?? false, nokey = options.nokey ?? false;
  return {
    supportsOptionalFields: true,
    header(context) {
      const section = context.section(context.level), parent = context.parentSection(context.level);
      context.prefix[context.level] = '';
      if (parent && !(parent.flags & wrapperOrArray)) {
        nested[context.level] = true;
        context.prefix[context.level] = context.prefix[context.level - 1]! + upcase(section.elementName ?? section.name) + ':';
      }
      if (noprintWrappers || nested[context.level]) return;
      if (!(section.flags & wrapperOrArray)) context.write('[' + upcase(section.name) + ']\n');
    },
    footer(context) {
      const section = context.section(context.level);
      if (noprintWrappers || nested[context.level]) return;
      if (!(section.flags & wrapperOrArray)) context.write('[/' + upcase(section.name) + ']\n');
    },
    printString(context, key, value) {
      if (!nokey) context.write(context.prefix[context.level]! + key + '=');
      context.write(value + '\n');
    },
    printInteger(context, key, value) {
      if (!nokey) context.write(context.prefix[context.level]! + key + '=');
      context.write(value.toString() + '\n');
    },
  };
}

/** c_escape_str: C-like backslash escapes plus the item separator. */
function cEscape(value: string, separator: string): string {
  let result = '';
  for (const character of value) {
    switch (character) {
      case '\b': result += '\\b'; break;
      case '\f': result += '\\f'; break;
      case '\n': result += '\\n'; break;
      case '\r': result += '\\r'; break;
      case '\\': result += '\\\\'; break;
      default: result += (character === separator ? '\\' : '') + character;
    }
  }
  return result;
}

/** csv_escape_str: RFC 4180 quoting when the value holds the separator, a quote or a line break. */
function csvEscape(value: string, separator: string): string {
  const quote = [...value].some(character => character === separator || character === '"' || character === '\n' || character === '\r');
  const body = value.replace(/"/g, '""');
  return quote ? '"' + body + '"' : body;
}

/** tf_compact.c: the compact formatter and its csv alias (different option defaults only). */
function createCompact(options: FormatterOptions, csv: boolean): Formatter {
  const separator = options.itemSep ?? (csv ? ',' : '|'), nokey = options.nokey ?? csv, printSection = options.printSection ?? true;
  const mode = options.escape ?? (csv ? 'csv' : 'c');
  const escape = mode === 'none' ? (value: string): string => value : mode === 'csv' ? csvEscape : cEscape;
  const nested = new Array<boolean>(SECTION_MAX_NB_LEVELS).fill(false), terminateLine = new Array<boolean>(SECTION_MAX_NB_LEVELS).fill(false);
  const separate = (context: TextFormatContext): void => { if (context.items[context.level]) context.write(separator); };
  return {
    supportsOptionalFields: true,
    header(context, type) {
      const level = context.level, section = context.section(level), parent = context.parentSection(level);
      terminateLine[level] = true;
      context.prefix[level] = '';
      if (parent && (section.flags & SECTION_FLAG_HAS_TYPE || (!(section.flags & SECTION_FLAG_IS_ARRAY) && !(parent.flags & wrapperOrArray)))) {
        // A prefix for elements not contained in an array or a wrapper, or for array elements with a type.
        nested[level] = true;
        let prefix = context.prefix[level - 1]! + (section.elementName ?? section.name);
        if (section.flags & SECTION_FLAG_HAS_TYPE) {
          prefix += '/';
          for (let i = 0; i < type!.length; i++) {
            const code = type!.charCodeAt(i);
            prefix += isAlnum(code) ? type![i]!.toLowerCase() : '_';
          }
        }
        context.prefix[level] = prefix + ':';
        context.items[level] = context.items[level - 1]!;
      } else {
        if (parent && !(parent.flags & wrapperOrArray) && level && context.items[level - 1]) context.write(separator);
        if (printSection && !(section.flags & wrapperOrArray)) context.write(section.name + separator);
      }
    },
    footer(context) {
      const section = context.section(context.level);
      if (!nested[context.level] && terminateLine[context.level] && !(section.flags & wrapperOrArray)) context.write('\n');
    },
    printString(context, key, value) {
      separate(context);
      if (!nokey) context.write(context.prefix[context.level]! + key + '=');
      context.write(escape(value, separator));
    },
    printInteger(context, key, value) {
      separate(context);
      if (!nokey) context.write(context.prefix[context.level]! + key + '=');
      context.write(value.toString());
    },
  };
}

/** flat_escape_key_str: every byte outside [0-9a-zA-Z] becomes '_'. */
const flatEscapeKey = (key: string): string => key.replace(/[^0-9a-zA-Z]/g, '_');
const flatValueEscapes: Readonly<Record<string, string>> = { '\n': '\\n', '\r': '\\r', '\\': '\\\\', '"': '\\"', '`': '\\`', $: '\\$' };
const flatEscapeValue = (value: string): string => value.replace(/[\n\r\\"`$]/g, character => flatValueEscapes[character]!);

function createFlat(options: FormatterOptions): Formatter {
  const separator = options.sepChar ?? '.', hierarchical = options.hierarchical ?? true;
  return {
    supportsOptionalFields: true,
    header(context) {
      const level = context.level, section = context.section(level), parent = context.parentSection(level);
      context.prefix[level] = '';
      if (!parent) return;
      let prefix = context.prefix[level - 1]!;
      if (hierarchical || !(section.flags & wrapperOrArray)) {
        prefix += section.name + separator;
        if (parent.flags & SECTION_FLAG_IS_ARRAY) prefix += String(context.items[level - 1]) + separator;
      }
      context.prefix[level] = prefix;
    },
    footer() { /* tf_flat.c has no section footer */ },
    printInteger(context, key, value) { context.write(context.prefix[context.level]! + key + '=' + value.toString() + '\n'); },
    printString(context, key, value) { context.write(context.prefix[context.level]! + flatEscapeKey(key) + '="' + flatEscapeValue(value) + '"\n'); },
  };
}

/** ini_escape_str. */
function iniEscape(value: string): string {
  let result = '';
  for (const character of value) {
    switch (character) {
      case '\b': result += '\\b'; break;
      case '\f': result += '\\f'; break;
      case '\n': result += '\\n'; break;
      case '\r': result += '\\r'; break;
      case '\t': result += '\\t'; break;
      case '\\': case '#': case '=': case ':': result += '\\' + character; break;
      default: {
        const code = character.charCodeAt(0);
        result += code < 32 ? '\\x00' + code.toString(16).padStart(2, '0') : character;
      }
    }
  }
  return result;
}

function createIni(options: FormatterOptions): Formatter {
  const hierarchical = options.hierarchical ?? true;
  return {
    supportsOptionalFields: true,
    header(context) {
      const level = context.level, section = context.section(level), parent = context.parentSection(level);
      context.prefix[level] = '';
      if (!parent) { context.write('# ffprobe output\n\n'); return; }
      if (context.items[level - 1]) context.write('\n');
      let prefix = context.prefix[level - 1]!;
      if (hierarchical || !(section.flags & wrapperOrArray)) {
        prefix += (prefix ? '.' : '') + section.name;
        if (parent.flags & SECTION_FLAG_IS_ARRAY) prefix += '.' + String(context.items[level - 1]);
      }
      context.prefix[level] = prefix;
      if (!(section.flags & wrapperOrArray)) context.write('[' + prefix + ']\n');
    },
    footer() { /* tf_ini.c has no section footer */ },
    printString(context, key, value) { context.write(iniEscape(key) + '=' + iniEscape(value) + '\n'); },
    printInteger(context, key, value) { context.write(key + '=' + value.toString() + '\n'); },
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

/** "%*c" with ' ' prints the space right-justified in the field width, so never fewer than one character. */
const indentation = (level: number): string => ' '.repeat(Math.max(1, level * 4));

function createJson(options: FormatterOptions): Formatter {
  let indentLevel = 0;
  const compact = options.compact === true, itemSeparator = compact ? ', ' : ',\n', itemStartEnd = compact ? ' ' : '\n';
  const indent = (context: TextFormatContext): void => context.write(indentation(indentLevel));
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

const xmlEscapes: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
/** av_bprint_escape with AV_ESCAPE_MODE_XML and AV_ESCAPE_FLAG_XML_DOUBLE_QUOTES. */
const xmlEscape = (value: string): string => value.replace(/[&<>"]/g, character => xmlEscapes[character]!);

function createXml(options: FormatterOptions): Formatter {
  // xml_init: xsd_strict implies fully_qualified (-unit and -prefix, which it rejects, are refused by the port).
  const fullyQualified = options.xsdStrict === true || options.fullyQualified === true;
  let withinTag = false, indentLevel = 0;
  const indent = (context: TextFormatContext): void => context.write(indentation(indentLevel));
  return {
    supportsOptionalFields: false,
    header(context, type) {
      const level = context.level, section = context.section(level), parent = context.parentSection(level);
      if (level === 0) {
        const qualified = ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:ffprobe="http://www.ffmpeg.org/schema/ffprobe" xsi:schemaLocation="http://www.ffmpeg.org/schema/ffprobe ffprobe.xsd"';
        context.write('<?xml version="1.0" encoding="UTF-8"?>\n');
        context.write(`<${fullyQualified ? 'ffprobe:' : ''}ffprobe${fullyQualified ? qualified : ''}>\n`);
        return;
      }
      if (withinTag) { withinTag = false; context.write('>\n'); }
      if (parent && parent.flags & SECTION_FLAG_IS_WRAPPER && level && context.items[level - 1]) context.write('\n');
      indentLevel++;
      indent(context);
      if (section.flags & (SECTION_FLAG_IS_ARRAY | SECTION_FLAG_HAS_VARIABLE_FIELDS)) {
        context.write('<' + section.name);
        if (section.flags & SECTION_FLAG_HAS_TYPE) context.write(' type="' + xmlEscape(type!) + '"');
        context.write('>\n');
      } else {
        context.write('<' + section.name + ' ');
        withinTag = true;
      }
    },
    footer(context) {
      const section = context.section(context.level);
      if (context.level === 0) context.write(`</${fullyQualified ? 'ffprobe:' : ''}ffprobe>\n`);
      else if (withinTag) { withinTag = false; context.write('/>\n'); indentLevel--; }
      else { indent(context); context.write('</' + section.name + '>\n'); indentLevel--; }
    },
    printString(context, key, value) { printXmlValue(context, key, '"' + xmlEscape(value) + '"'); },
    printInteger(context, key, value) { printXmlValue(context, key, '"' + value.toString() + '"'); },
  };
  function printXmlValue(context: TextFormatContext, key: string, quoted: string): void {
    const section = context.section(context.level);
    if (section.flags & SECTION_FLAG_HAS_VARIABLE_FIELDS) {
      indentLevel++;
      indent(context);
      context.write('<' + section.elementName! + ' key="' + xmlEscape(key) + '" value=' + quoted + '/>\n');
      indentLevel--;
    } else {
      if (context.items[context.level]) context.write(' ');
      context.write(key + '=' + quoted);
    }
  }
}

interface OptionDefinition { readonly field: keyof FormatterOptions; readonly type: 'bool' | 'string' }
const bool = (field: keyof FormatterOptions): OptionDefinition => ({ field, type: 'bool' });
const text = (field: keyof FormatterOptions): OptionDefinition => ({ field, type: 'string' });
const compactOptions: Readonly<Record<string, OptionDefinition>> = { item_sep: text('itemSep'), s: text('itemSep'), nokey: bool('nokey'), nk: bool('nokey'), escape: text('escape'), e: text('escape'), print_section: bool('printSection'), p: bool('printSection') };
/** Each formatter's AVOption table (priv_class), by option name. */
const formatterOptionTables: Readonly<Record<FormatterName, Readonly<Record<string, OptionDefinition>>>> = {
  default: { nokey: bool('nokey'), nk: bool('nokey'), noprint_wrappers: bool('noprintWrappers'), nw: bool('noprintWrappers') },
  compact: compactOptions,
  csv: compactOptions,
  flat: { sep_char: text('sepChar'), s: text('sepChar'), hierarchical: bool('hierarchical'), h: bool('hierarchical') },
  ini: { hierarchical: bool('hierarchical'), h: bool('hierarchical') },
  json: { compact: bool('compact'), c: bool('compact') },
  xml: { fully_qualified: bool('fullyQualified'), q: bool('fullyQualified'), xsd_strict: bool('xsdStrict'), x: bool('xsdStrict') },
};
/** textcontext_options, searched before the formatter's own options. */
const contextOptions = ['string_validation', 'sv', 'string_validation_replacement', 'svr'];

const WHITESPACES = ' \n\t\r';
/** av_get_token: a token up to any character of `term`, with backslash escapes, '...' quoting and outer whitespace trimmed. */
export function getToken(value: string, position: number, term: string): { readonly token: string; readonly next: number } {
  let p = position;
  while (p < value.length && WHITESPACES.includes(value[p]!)) p++;
  let out = '', end = 0;
  while (p < value.length && !term.includes(value[p]!)) {
    const c = value[p++]!;
    if (c === '\\' && p < value.length) { out += value[p++]!; end = out.length; }
    else if (c === '\'') {
      while (p < value.length && value[p] !== '\'') out += value[p++]!;
      if (p < value.length) { p++; end = out.length; }
    } else out += c;
  }
  let length = out.length;
  while (length > end && WHITESPACES.includes(out[length - 1]!)) length--;
  return { token: out.slice(0, length), next: p };
}

/** av_dict_parse_string(&opts, args, "=", ":", 0); null when a pair has an empty key or value. */
function parseOptionString(args: string): Dict | null {
  const dict = new Dict();
  let p = 0;
  while (p < args.length) {
    const key = getToken(args, p, '=');
    p = key.next;
    let value: string | null = null;
    if (key.token && p < args.length && args[p] === '=') { const parsed = getToken(args, p + 1, ':'); value = parsed.token; p = parsed.next; }
    if (!key.token || !value) return null;
    dict.set(key.token, value);
    if (p < args.length) p++;
  }
  return dict;
}

/** set_string_bool for an AV_OPT_TYPE_BOOL option with the range [0, 1]. */
function parseBool(value: string): boolean | null {
  const names = (list: string): boolean => list.split(',').some(name => name.toLowerCase() === value.toLowerCase());
  if (value === 'auto') return null;
  if (names('true,y,yes,enable,enabled,on')) return true;
  if (names('false,n,no,disable,disabled,off')) return false;
  // strtol(val, &end, 10) must consume the whole string: optional leading isspace, sign and decimal digits.
  const match = /^[ \t\n\v\f\r]*([+-]?)(\d+)$/.exec(value);
  if (!match) return null;
  const n = BigInt(match[1] === '-' ? '-' + match[2] : match[2]!);
  return n === 0n ? false : n === 1n ? true : null;
}

/**
 * avtext_context_open's option handling and the formatter init checks: `args` (a byte string, the text after the
 * first '=' of -of) sets the formatter's AVOptions in dictionary order. Throws FormatterOpenError with Native's
 * messages, or FormatterOptionUnsupported for the AVTextContext string validation options.
 */
export function parseFormatterOptions(name: FormatterName, args: string | null): FormatterOptions {
  const options: Record<string, boolean | string> = {};
  if (args !== null) {
    const dict = parseOptionString(args);
    if (!dict) throw new FormatterOpenError([`[${name} @ 0x0] Failed to parse option string '${args}' provided to textformat context`]);
    for (const { key, value } of dict.entries) {
      if (contextOptions.includes(key)) throw new FormatterOptionUnsupported(`Unsupported ${name} writer option '${key}': string validation modes are not implemented`);
      const definition = formatterOptionTables[name][key];
      const failed = `[${name} @ 0x0] Failed to set option '${key}' with value '${value}' provided to textformat context`;
      if (!definition) throw new FormatterOpenError([failed]);
      if (definition.type === 'string') { options[definition.field] = value; continue; }
      const parsed = parseBool(value);
      if (parsed === null) throw new FormatterOpenError([`[${name} @ 0x0] Unable to parse "${key}" option value "${value}" as boolean`, failed]);
      options[definition.field] = parsed;
    }
  }
  if (name === 'compact' || name === 'csv') {
    const separator = (options.itemSep as string | undefined) ?? (name === 'csv' ? ',' : '|');
    if (separator.length !== 1) throw new FormatterOpenError([`[${name} @ 0x0] Item separator '${separator}' specified, but must contain a single character`]);
    const mode = (options.escape as string | undefined) ?? (name === 'csv' ? 'csv' : 'c');
    if (mode !== 'none' && mode !== 'c' && mode !== 'csv') throw new FormatterOpenError([`[${name} @ 0x0] Unknown escape mode '${mode}'`]);
  }
  if (name === 'flat') {
    const separator = (options.sepChar as string | undefined) ?? '.';
    if (separator.length !== 1) throw new FormatterOpenError([`[flat @ 0x0] Item separator '${separator}' specified, but must contain a single character`]);
  }
  return options as FormatterOptions;
}

/**
 * av_utf8_decode: returns the number of bytes consumed and whether the sequence was valid.
 * Mirrors the reference's consumption on error (one byte for a bad continuation, the whole sequence otherwise).
 */
function utf8Decode(bytes: string, position: number, flags: number): { readonly next: number; readonly valid: boolean } {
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
  // code &= (top << 1) - 1: a single-byte sequence (top 0) keeps every bit.
  if (top) code = code % (top * 2);
  const overlong = [0, 0x80, 0x800, 0x10000, 0x200000, 0x4000000][tail]!;
  if (code < overlong || code >= 2 ** 31) return { next: p, valid: false };
  let valid = !(code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) || code === 0xfffe || code === 0xffff);
  if (code < 0x20 && code !== 0x9 && code !== 0xa && code !== 0xd && flags & UTF8_FLAG_EXCLUDE_XML_INVALID_CONTROL_CODES) valid = false;
  return { next: p, valid };
}

/** validate_string in the default replace mode: each invalid sequence becomes U+FFFD. `xml` adds AV_UTF8_FLAG_EXCLUDE_XML_INVALID_CONTROL_CODES. */
export function validateUtf8(value: string, xml = false): { readonly text: string; readonly invalid: number } {
  let text = '', invalid = 0;
  const flags = xml ? UTF8_FLAG_EXCLUDE_XML_INVALID_CONTROL_CODES : 0;
  for (let p = 0; p < value.length;) {
    const { next, valid } = utf8Decode(value, p, flags);
    if (valid) text += value.slice(p, next);
    else { invalid++; text += REPLACEMENT; }
    p = next;
  }
  return { text, invalid };
}

function createFormatter(name: FormatterName, options: FormatterOptions): Formatter {
  switch (name) {
    case 'compact': return createCompact(options, false);
    case 'csv': return createCompact(options, true);
    case 'flat': return createFlat(options);
    case 'ini': return createIni(options);
    case 'json': return createJson(options);
    case 'xml': return createXml(options);
    default: return createDefault(options);
  }
}

/** The AVTextFormatOptions.is_key_selected callback: whether `key` of the section printing now is shown. */
export type KeySelector = (section: Section, key: string) => boolean;

export class TextFormatContext {
  level = -1;
  /** nb_item per level (the compact formatter also writes it). */
  readonly items = new Array<number>(SECTION_MAX_NB_LEVELS).fill(0);
  /** section_pbuf per level. */
  readonly prefix = new Array<string>(SECTION_MAX_NB_LEVELS).fill('');
  readonly #stack: Section[] = [];
  readonly #formatter: Formatter;
  readonly #chunks: string[] = [];
  readonly #warn: (message: string) => void;
  readonly #xml: boolean;
  readonly #isKeySelected: KeySelector | null;

  constructor(name: FormatterName, options: FormatterOptions, readonly optionalFields: OptionalFields, warn: (message: string) => void, isKeySelected: KeySelector | null = null) {
    this.#formatter = createFormatter(name, options);
    this.#warn = warn;
    this.#xml = name === 'xml';
    this.#isKeySelected = isKeySelected;
  }

  section(level: number): Section { return this.#stack[level]!; }
  parentSection(level: number): Section | undefined { return level > 0 ? this.#stack[level - 1] : undefined; }
  write(text: string): void { this.#chunks.push(text); }
  output(): string { return this.#chunks.join(''); }

  /** avtext_print_section_header; `type` is the section's get_type(data) for SECTION_FLAG_HAS_TYPE sections. */
  sectionHeader(section: Section, type?: string): void {
    this.level++;
    if (this.level >= SECTION_MAX_NB_LEVELS) throw new RangeError('Section nesting exceeds the reference limit');
    if (section.flags & SECTION_FLAG_HAS_TYPE && type === undefined) throw new TypeError(`Section ${section.name} needs a type`);
    this.items[this.level] = 0;
    this.#stack[this.level] = section;
    this.#formatter.header(this, type);
  }

  sectionFooter(): void {
    if (this.level > 0) this.items[this.level - 1]!++;
    this.#formatter.footer(this);
    this.level--;
  }

  #skipped(key: string, flags: number): boolean {
    if (this.optionalFields === 0) return true;
    if (this.optionalFields === -1 && (flags & PRINT_STRING_OPTIONAL) !== 0 && !this.#formatter.supportsOptionalFields) return true;
    return this.#isKeySelected !== null && !this.#isKeySelected(this.#stack[this.level]!, key);
  }

  printInteger(key: string, value: bigint | number, flags = 0): void {
    if (this.#skipped(key, flags)) return;
    this.#formatter.printInteger(this, key, BigInt(value));
    this.items[this.level]!++;
  }

  printString(key: string, value: string, flags = 0): void {
    if (this.#skipped(key, flags)) return;
    if (flags & PRINT_STRING_VALIDATE) {
      const validatedKey = validateUtf8(key, this.#xml), validatedValue = validateUtf8(value, this.#xml);
      // The reference logs these at warning level; only error-or-quieter levels are supported here.
      if (validatedKey.invalid) this.#warn(`${validatedKey.invalid} invalid UTF-8 sequence(s) found in string '${key}', replaced with '${REPLACEMENT}'`);
      if (validatedValue.invalid) this.#warn(`${validatedValue.invalid} invalid UTF-8 sequence(s) found in string '${value}', replaced with '${REPLACEMENT}'`);
      this.#formatter.printString(this, validatedKey.text, validatedValue.text);
    } else this.#formatter.printString(this, key, value);
    this.items[this.level]!++;
  }
}
