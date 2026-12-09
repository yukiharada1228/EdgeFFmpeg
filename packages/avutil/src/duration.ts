export class TimeSyntaxError extends Error {}
/** av_parse_time's AVERROR(ERANGE): the value does not fit signed 64-bit microseconds. */
export class TimeRangeError extends TimeSyntaxError {}
const INT64_MIN = -(1n << 63n), INT64_MAX = (1n << 63n) - 1n;
const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';
const isSpace = (c: string | undefined) => c !== undefined && ' \t\n\v\f\r'.includes(c);
/** libavutil date_get_num: at most `width` digits, within [0, max]; returns [value, end] or null. */
function number(text: string, at: number, width: number, max: number): readonly [number, number] | null {
  let end = at, value = 0;
  while (end - at < width && isDigit(text[end])) value = value * 10 + Number(text[end++]);
  return end === at || value > max ? null : [value, end];
}
/** av_small_strptime for "%J:%M:%S" (clock) or "%M:%S"; returns [seconds, end] or null. */
function clock(text: string, at: number, hours: boolean): readonly [bigint, number] | null {
  const fields: number[] = [];
  for (const [index, [width, max]] of (hours ? [[4, 2147483647], [2, 59], [2, 59]] : [[2, 59], [2, 59]]).entries()) {
    if (index > 0) { if (text[at] !== ':') return null; at++; }
    const parsed = number(text, at, width!, max!);
    if (!parsed) return null;
    fields.push(parsed[0]); at = parsed[1];
  }
  return [fields.reduce((sum, field) => sum * 60n + BigInt(field), 0n), at];
}
/** libavutil av_parse_time(duration=1) in integer microseconds. Excess fractional precision is truncated. */
export function parseTimeDuration(text: string): bigint {
  if (text.length > 128) throw new TimeSyntaxError('Time value is too long');
  const invalid = () => new TimeSyntaxError(`Invalid time duration: ${text}`);
  // Only a leading '-' negates the whole value; strtoll below may read its own sign after whitespace.
  const negative = text[0] === '-', start = negative ? 1 : 0;
  let t: bigint, q: number;
  const parsed = clock(text, start, true) ?? clock(text, start, false);
  if (parsed) [t, q] = parsed;
  else {
    let p = start;
    while (isSpace(text[p])) p++;
    const sign = text[p] === '-' || text[p] === '+' ? text[p++] : '';
    const digits = p;
    while (isDigit(text[p])) p++;
    if (p === digits) throw invalid();
    t = BigInt(sign + text.slice(digits, p));
    if (t < INT64_MIN || t > INT64_MAX) throw new TimeRangeError('Time duration exceeds signed 64-bit microseconds');
    q = p;
  }
  let microseconds = 0n, suffix = 1000000n;
  if (text[q] === '.') {
    q++;
    for (let n = 100000n; n >= 1n && isDigit(text[q]); n /= 10n, q++) microseconds += n * BigInt(text[q]!);
    while (isDigit(text[q])) q++;
  }
  if (text.startsWith('ms', q)) { suffix = 1000n; microseconds /= 1000n; q += 2; }
  else if (text.startsWith('us', q)) { suffix = 1n; microseconds = 0n; q += 2; }
  else if (text[q] === 's') q++;
  if (q !== text.length) throw invalid();
  if (INT64_MAX / suffix < t || t < INT64_MIN / suffix) throw new TimeRangeError('Time duration exceeds signed 64-bit microseconds');
  t *= suffix;
  if (INT64_MAX - microseconds < t) throw new TimeRangeError('Time duration exceeds signed 64-bit microseconds');
  t += microseconds;
  if (t === INT64_MIN && negative) throw new TimeRangeError('Time duration exceeds signed 64-bit microseconds');
  return negative ? -t : t;
}
