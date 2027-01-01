// SPDX-License-Identifier: LGPL-2.1-or-later
// IEEE binary32 helpers for the AAC encoder port. See NOTICE-AAC-ENCODER.
export const f32 = Math.fround;

/**
 * Single-rounding binary32 a*b+c for finite binary32 operands, as produced by the
 * arm64 fmadd/fmla instructions the pinned reference build emits. The product of two
 * binary32 values is exact in binary64, so only the binary64 sum can double round; that
 * happens only when the rounded sum lands exactly on a binary32 midpoint, which is then
 * resolved from the exact TwoSum residual.
 */
export function fma32(a: number, b: number, c: number): number {
  const p = a * b, s = p + c, r = f32(s);
  if (r === s) return r;
  const d = s - r, other = r + 2 * d;
  if (f32(other) !== other) return r;
  const bb = s - p, e = (p - (s - bb)) + (c - bb);
  if (e === 0) return r;
  // s is exactly halfway between r and other; the exact sum lies on the side of e.
  return (e > 0) === (other > r) ? other : r;
}

const SPLIT = 134217729; // 2^27 + 1
/** Exact a*b as hi+lo (Dekker/Veltkamp). */
function twoProduct(a: number, b: number): [number, number] {
  const p = a * b;
  let t = SPLIT * a; const ah = t - (t - a), al = a - ah;
  t = SPLIT * b; const bh = t - (t - b), bl = b - bh;
  return [p, ((ah * bh - p) + ah * bl + al * bh) + al * bl];
}
function twoSum(a: number, b: number): [number, number] {
  const s = a + b, bb = s - a;
  return [s, (a - (s - bb)) + (b - bb)];
}
const bigView = new DataView(new ArrayBuffer(8));
function exactParts(value: number): [bigint, number] {
  bigView.setFloat64(0, value);
  const bits = bigView.getBigUint64(0), field = Number((bits >> 52n) & 2047n);
  let mant = (bits & ((1n << 52n) - 1n)) | (field ? 1n << 52n : 0n);
  if (bits >> 63n) mant = -mant;
  return [mant, field ? field - 1075 : -1074];
}
function exactFma64(a: number, b: number, c: number): number {
  const [ma, ea] = exactParts(a), [mb, eb] = exactParts(b), [mc, ec] = exactParts(c);
  const ep = ea + eb, e = Math.min(ep, ec);
  const sum = ((ma * mb) << BigInt(ep - e)) + (mc << BigInt(ec - e));
  if (sum === 0n) return 0;
  const neg = sum < 0n, mag = neg ? -sum : sum, top = e + mag.toString(2).length - 1;
  const step = Math.max(top - 52, -1074), shift = step - e;
  let rounded: bigint;
  if (shift > 0) {
    const dist = BigInt(shift), lower = mag >> dist, rem = mag - (lower << dist), half = 1n << (dist - 1n);
    rounded = lower + (rem > half || (rem === half && (lower & 1n) !== 0n) ? 1n : 0n);
  } else rounded = mag << BigInt(-shift);
  const v = Number(rounded) * 2 ** step;
  return neg ? -v : v;
}
/** Single-rounding binary64 a*b+c (arm64 fmadd d-form) for finite operands. */
export function fma64(a: number, b: number, c: number): number {
  if (a === 0 || b === 0) return a * b + c;
  const [ph, pl] = twoProduct(a, b);
  if (!Number.isFinite(ph) || Math.abs(ph) < 1e-290 || Math.abs(c) < 1e-290 && c !== 0) return exactFma64(a, b, c);
  const [s, t] = twoSum(ph, c), [u, eu] = twoSum(t, pl), [r, er] = twoSum(s, u);
  const tail = er + eu;
  if (tail === 0) return r;
  // r is correct unless the residual reaches half an ulp of r.
  bigView.setFloat64(0, r);
  const bits = bigView.getBigUint64(0), field = Number((bits >> 52n) & 2047n);
  let half = field ? 2 ** (field - 1076) : 2 ** -1075;
  if ((bits & ((1n << 52n) - 1n)) === 0n && (tail < 0) !== (r < 0)) half /= 2;
  if (Math.abs(tail) < half * 0.999999) return r;
  return exactFma64(a, b, c);
}
