// SPDX-License-Identifier: LGPL-2.1-or-later
// The C library conversions FFmpeg's text subtitle code relies on (sscanf, strtol, strtoul, atoi) for byte strings, as
// the darwin-arm64 reference's libc (FreeBSD-derived vfscanf and strtol) performs them on LP64: integer conversions
// collect the longest valid prefix (bounded by the field width, a bare "0x" keeps the 0 and pushes the x back), convert
// it with strtoimax/strtoumax saturation and narrow to 32 bits (or keep 64 bits with the ll modifier), and %lf collects
// the longest floating prefix of FreeBSD's parsefloat state machine before strtod. Used by the ports of
// libavformat/srtdec.c, assdec.c, assenc.c, microdvddec.c, mpl2dec.c, lrcdec.c and libavcodec/ass_split.c,
// htmlsubtitles.c; see ../NOTICE.
//
// Strings are "byte strings": one UTF-16 code unit per byte (0-255). A NUL byte ends the input as in C.

const INT64_MAX = (1n << 63n) - 1n, INT64_MIN = -(1n << 63n), UINT64_MAX = (1n << 64n) - 1n;

/** C isspace in the "C" locale. */
export const cIsSpace = (c: string | undefined): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\v' || c === '\f' || c === '\r';
const digitValue = (c: string | undefined, base: number): number => {
  if (c === undefined) return -1;
  const code = c.charCodeAt(0);
  const value = code >= 48 && code <= 57 ? code - 48 : code >= 97 && code <= 122 ? code - 87 : code >= 65 && code <= 90 ? code - 55 : 99;
  return value < base ? value : -1;
};
/** The C string view of a byte string: everything before the first NUL. */
export const cString = (text: string): string => { const nul = text.indexOf('\0'); return nul < 0 ? text : text.slice(0, nul); };

/** Signed 32-bit narrowing (the implementation-defined int conversion of LP64 compilers: modulo 2^32). */
export const toInt32 = (value: bigint): number => Number(BigInt.asIntN(32, value));
export const toUint32 = (value: bigint): number => Number(BigInt.asUintN(32, value));

interface StrtoResult { readonly value: bigint; readonly end: number }
/**
 * strtol/strtoll (signed, LP64 long) or strtoul/strtoull (unsigned) for base 10 or 16: whitespace, sign, an optional 0x
 * prefix for base 16 (only when a hex digit follows), digits; saturates at the type limits. end is the index after the
 * converted text, or `start` when nothing converts (endptr == nptr).
 */
export function cStrto(text: string, start: number, base: 10 | 16, unsigned: boolean): StrtoResult {
  const s = cString(text);
  let i = start;
  while (cIsSpace(s[i])) i++;
  let negative = false;
  if (s[i] === '+' || s[i] === '-') { negative = s[i] === '-'; i++; }
  if (base === 16 && s[i] === '0' && (s[i + 1] === 'x' || s[i + 1] === 'X') && digitValue(s[i + 2], 16) >= 0) i += 2;
  const digits = i;
  let magnitude = 0n, overflow = false;
  const limit = unsigned ? UINT64_MAX : negative ? -INT64_MIN : INT64_MAX;
  for (; digitValue(s[i], base) >= 0; i++) {
    if (overflow) continue;
    magnitude = magnitude * BigInt(base) + BigInt(digitValue(s[i], base));
    if (magnitude > limit) overflow = true;
  }
  if (i === digits) return { value: 0n, end: start };
  let value: bigint;
  if (unsigned) value = overflow ? UINT64_MAX : negative ? (UINT64_MAX + 1n - magnitude) & UINT64_MAX : magnitude;
  else value = overflow ? (negative ? INT64_MIN : INT64_MAX) : negative ? -magnitude : magnitude;
  return { value, end: i };
}
/** strtol(nptr, &endptr, 10) on LP64: the long value and the end index. */
export const cStrtol = (text: string, start = 0): StrtoResult => cStrto(text, start, 10, false);
/** atoi: (int)strtol(nptr, NULL, 10). */
export const cAtoi = (text: string, start = 0): number => toInt32(cStrtol(text, start).value);

/**
 * One sscanf result value: numbers for %d/%u/%x/%n (already narrowed to int/unsigned) and %lf, bigints for %lld/%llu
 * (int64/uint64), strings for %[ and %c.
 */
export type CScanValue = number | string | bigint;
export interface CScanResult {
  /** The sscanf return value: assigned conversions, or -1 (EOF) for an input failure before any assigned conversion (the darwin libc does not count suppressed ones). */
  readonly count: number;
  /** Assigned values (and %n positions) in format order. */
  readonly values: readonly CScanValue[];
}

/** Parses a %[ scanset starting after '[': returns the membership test and the index after the closing ']'. */
function scanset(format: string, at: number): { readonly test: (c: string) => boolean; readonly end: number } {
  let i = at, negate = false;
  if (format[i] === '^') { negate = true; i++; }
  const members = new Set<number>();
  // A ']' right after '[' or '[^' is a member.
  if (format[i] === ']') { members.add(93); i++; }
  for (; i < format.length && format[i] !== ']'; i++) {
    const c = format.charCodeAt(i);
    // FreeBSD __sccl: "a-z" is a range when the character after '-' is not ']' and is not smaller than the start.
    if (format[i + 1] === '-' && format[i + 2] !== undefined && format[i + 2] !== ']' && format.charCodeAt(i + 2) >= c) {
      for (let k = c; k <= format.charCodeAt(i + 2); k++) members.add(k);
      i += 2;
    } else members.add(c);
  }
  if (format[i] !== ']') throw new Error('Unterminated scanset in sscanf format');
  return { test: (c: string) => members.has(c.charCodeAt(0)) !== negate, end: i + 1 };
}

/**
 * sscanf over a byte string with the conversions FFmpeg's text subtitle code uses: %d %u %x %X (optionally width-limited,
 * suppressed with * and 64-bit with ll), %lf (optionally width-limited), %c, %[...] (ranges and ^), %n and
 * literal/whitespace directives.
 */
export function cSscanf(inputText: string, format: string): CScanResult {
  const input = cString(inputText);
  const values: CScanValue[] = [];
  let pos = 0, assigned = 0, conversions = 0;
  const inputFailure = (): CScanResult => ({ count: conversions !== 0 ? assigned : -1, values });
  const matchFailure = (): CScanResult => ({ count: assigned, values });
  for (let f = 0; f < format.length;) {
    const fc = format[f]!;
    if (cIsSpace(fc)) {
      while (cIsSpace(format[f])) f++;
      while (cIsSpace(input[pos])) pos++;
      continue;
    }
    if (fc !== '%') {
      if (pos >= input.length) return inputFailure();
      if (input[pos] !== fc) return matchFailure();
      pos++; f++;
      continue;
    }
    f++;
    if (format[f] === '%') {
      while (cIsSpace(input[pos])) pos++;
      if (pos >= input.length) return inputFailure();
      if (input[pos] !== '%') return matchFailure();
      pos++; f++;
      continue;
    }
    let suppress = false;
    if (format[f] === '*') { suppress = true; f++; }
    let width = 0;
    while (format[f] !== undefined && format[f]! >= '0' && format[f]! <= '9') width = width * 10 + Number(format[f++]);
    let size = 0;
    while (format[f] === 'l') { size++; f++; }
    const conversion = format[f++];
    if (conversion === 'f' || conversion === 'e' || conversion === 'g') {
      if (size !== 1) throw new Error('Only %lf floating conversions are implemented in the sscanf port');
      while (cIsSpace(input[pos])) pos++;
      if (pos >= input.length) return inputFailure();
      // vfscanf: a zero or oversized width becomes sizeof(buf) - 1 (512).
      const taken = parseFloatPrefix(input, pos, width === 0 || width > 512 ? 512 : width);
      if (!taken) return matchFailure();
      const value = strtod(input.slice(pos, pos + taken));
      pos += taken;
      if (!suppress) { values.push(value); assigned++; }
      if (!suppress) conversions++;
      continue;
    }
    if (size > 2 || (size && conversion !== 'd' && conversion !== 'u' && conversion !== 'x' && conversion !== 'X')) throw new Error(`Unsupported sscanf length modifier for %${conversion ?? ''}`);
    if (conversion === 'n') { if (!suppress) values.push(pos); continue; }
    if (conversion === 'c') {
      const count = width || 1;
      if (pos >= input.length) return inputFailure();
      const taken = input.slice(pos, pos + count);
      // A short %c field at end of input stores what was read (FreeBSD: n < width is accepted when n > 0).
      pos += taken.length;
      if (!suppress) { values.push(taken); assigned++; }
      if (!suppress) conversions++;
      continue;
    }
    if (conversion === '[') {
      const set = scanset(format, f);
      f = set.end;
      if (pos >= input.length) return inputFailure();
      const limit = width || Infinity;
      const begin = pos;
      while (pos < input.length && pos - begin < limit && set.test(input[pos]!)) pos++;
      if (pos === begin) return matchFailure();
      if (!suppress) { values.push(input.slice(begin, pos)); assigned++; }
      if (!suppress) conversions++;
      continue;
    }
    if (conversion === 'd' || conversion === 'i' || conversion === 'u' || conversion === 'x' || conversion === 'X') {
      if (conversion === 'i') throw new Error('%i is not implemented in the sscanf port');
      while (cIsSpace(input[pos])) pos++;
      if (pos >= input.length) return inputFailure();
      const base = conversion === 'x' || conversion === 'X' ? 16 : 10;
      let limit = width || Infinity;
      // FreeBSD parsenumber: sign, then (base 16) an optional 0x prefix, then digits, each counted against the width.
      const begin = pos;
      let p = pos, digits = 0, sawZeroX = false;
      if (limit > 0 && (input[p] === '+' || input[p] === '-')) { p++; limit--; }
      if (base === 16 && limit > 0 && input[p] === '0') {
        p++; limit--; digits++;
        if (limit > 0 && (input[p] === 'x' || input[p] === 'X')) { p++; limit--; digits = 0; sawZeroX = true; }
      }
      while (limit > 0 && digitValue(input[p], base) >= 0) { p++; limit--; digits++; }
      if (digits === 0) {
        // "0x" with no hex digit: the x is pushed back and the 0 converts.
        if (sawZeroX) p--;
        else return matchFailure();
      }
      pos = p;
      const text = input.slice(begin, p);
      const unsigned = conversion !== 'd';
      const value = cStrto(text, 0, base, unsigned).value;
      // LP64: %d/%u store int/unsigned, %ld/%lld store long/long long (64 bits).
      if (!suppress) { values.push(size ? value : unsigned ? toUint32(value) : toInt32(value)); assigned++; }
      if (!suppress) conversions++;
      continue;
    }
    throw new Error(`Unsupported sscanf conversion %${conversion ?? ''}`);
  }
  return { count: assigned, values };
}

const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';
const isXDigit = (c: string | undefined): boolean => isDigit(c) || (c !== undefined && /^[a-fA-F]$/.test(c));
const isAlnum = (c: string | undefined): boolean => c !== undefined && /^[0-9A-Za-z]$/.test(c);
/**
 * FreeBSD vfscanf parsefloat in the "C" locale: the number of characters of `input` from `start` (at most `width`) that
 * form the committed floating prefix (0 when none): sign, inf/infinity, nan[(...)], 0x hex mantissas with p exponents,
 * decimal mantissas with e exponents. Characters read past the last commit point are pushed back.
 */
export function parseFloatPrefix(input: string, start: number, width: number): number {
  type State = 'start' | 'sign' | 'inf' | 'nan' | 'done' | 'maybehex' | 'digits' | 'decpt' | 'frac' | 'exp' | 'expdigits';
  let state: State = 'start', commit = -1, infnanpos = 0, gotmantdig = false, ishex = false, p = 0;
  for (; p < width && start + p < input.length; p++) {
    const c = input[start + p]!;
    let consumed = false;
    for (let again = true; again;) {
      again = false;
      switch (state) {
        case 'start': state = 'sign'; if (c === '-' || c === '+') consumed = true; else again = true; break;
        case 'sign':
          if (c === '0') { state = 'maybehex'; commit = p; consumed = true; }
          else if (c === 'I' || c === 'i') { state = 'inf'; consumed = true; }
          else if (c === 'N' || c === 'n') { state = 'nan'; consumed = true; }
          else { state = 'digits'; again = true; }
          break;
        case 'inf':
          if (infnanpos > 6 || (c !== 'nfinity'[infnanpos] && c !== 'NFINITY'[infnanpos])) return commit + 1;
          if (infnanpos === 1 || infnanpos === 6) commit = p;
          infnanpos++; consumed = true;
          break;
        case 'nan':
          if (infnanpos === 0) { if (c !== 'A' && c !== 'a') return commit + 1; }
          else if (infnanpos === 1) { if (c !== 'N' && c !== 'n') return commit + 1; commit = p; }
          else if (infnanpos === 2) { if (c !== '(') return commit + 1; }
          else if (c === ')') { commit = p; state = 'done'; }
          else if (!isAlnum(c) && c !== '_') return commit + 1;
          infnanpos++; consumed = true;
          break;
        case 'done': return commit + 1;
        case 'maybehex':
          state = 'digits';
          if (c === 'X' || c === 'x') { ishex = true; consumed = true; } else { gotmantdig = true; again = true; }
          break;
        case 'digits':
          if ((ishex && isXDigit(c)) || isDigit(c)) { gotmantdig = true; commit = p; consumed = true; }
          else { state = 'decpt'; again = true; }
          break;
        case 'decpt':
          if (c === '.') { state = 'frac'; if (gotmantdig) commit = p; consumed = true; }
          else { state = 'frac'; again = true; }
          break;
        case 'frac':
          if (((c === 'E' || c === 'e') && !ishex) || ((c === 'P' || c === 'p') && ishex)) {
            if (!gotmantdig) return commit + 1;
            state = 'exp'; consumed = true;
          } else if ((ishex && isXDigit(c)) || isDigit(c)) { commit = p; gotmantdig = true; consumed = true; }
          else return commit + 1;
          break;
        case 'exp': state = 'expdigits'; if (c === '-' || c === '+') consumed = true; else again = true; break;
        case 'expdigits': if (isDigit(c)) { commit = p; consumed = true; } else return commit + 1; break;
      }
    }
    if (!consumed) break;
  }
  return commit + 1;
}

/** strtod of a complete parsefloat prefix (correctly rounded, as the libc conversion). */
export function strtod(text: string): number {
  let i = 0, sign = 1;
  if (text[i] === '+' || text[i] === '-') { if (text[i] === '-') sign = -1; i++; }
  const body = text.slice(i);
  const lower = body.toLowerCase();
  if (lower.startsWith('inf')) return sign * Infinity;
  if (lower.startsWith('nan')) return NaN;
  if (lower.startsWith('0x')) {
    const match = /^0x([0-9a-f]*)(?:\.([0-9a-f]*))?(?:p([+-]?\d+))?$/.exec(lower);
    if (!match || (!match[1] && !match[2])) return sign * 0;
    const digits = (match[1] ?? '') + (match[2] ?? '');
    const mantissa = BigInt('0x' + (digits || '0'));
    let exponent = BigInt(match[3] ?? '0') - 4n * BigInt((match[2] ?? '').length);
    if (mantissa === 0n) return sign * 0;
    // Scale exactly with BigInts; Number(bigint) and division round to nearest even only for representable ranges.
    if (exponent > 2000n) return sign * Infinity;
    if (exponent < -2200n) return sign * 0;
    if (exponent >= 0n) return sign * Number(mantissa << exponent);
    // Round mantissa / 2^-exponent to 53 significant bits, then scale (exact power of two).
    const shift = -exponent;
    let bits = 0n, m = mantissa;
    while (m > 0n) { bits++; m >>= 1n; }
    const keep = 64n;
    let scaled = mantissa, extra = 0n;
    if (bits > keep) { extra = bits - keep; const sticky = (mantissa & ((1n << extra) - 1n)) !== 0n ? 1n : 0n; scaled = (mantissa >> extra) | sticky; }
    exponent = extra - shift;
    let value = Number(scaled);
    for (let e = exponent; e < 0n; e += 1000n) value *= 2 ** Number(e < -1000n ? -1000n : e);
    return sign * value;
  }
  return sign * Number(body);
}
