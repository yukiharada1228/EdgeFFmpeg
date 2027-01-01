// SPDX-License-Identifier: LGPL-2.1-or-later
// Bit-exact replicas of the darwin-arm64 libsystem_m binary32 routines the pinned reference
// AAC encoder calls (expf, exp2f, logf, powf, atanf). They are not correctly rounded, so
// JavaScript's binary64 Math functions rounded to binary32 differ for a fraction of inputs.
// Each routine mirrors the reference instruction sequence (binary64 arithmetic with fused
// multiply-adds) over constants captured by tools/codecs/aac-encoder. See NOTICE-AAC-ENCODER.
import {fma32, fma64, f32} from './float32.js';
import {expTab, expCoef, logfCoef, logfTab, powfCoef, powfTab, atanfWords} from './libm-tables.js';

const fbuf = new Float32Array(1), ubuf = new Uint32Array(fbuf.buffer);
const dbuf = new Float64Array(1), dwords = new Uint32Array(dbuf.buffer);
const bitsOf = (x: number) => { fbuf[0] = x; return ubuf[0]!; };
const fromBits = (b: number) => { ubuf[0] = b >>> 0; return fbuf[0]!; };
const dbl = (lo: number, hi: number) => { dwords[0] = lo >>> 0; dwords[1] = hi >>> 0; return dbuf[0]!; };

/** 2^(i/128) as the table entry plus (i << 45), i.e. the value each routine adds k<<45 to. */
const expFull = new Float64Array(128);
{
  const b = new BigUint64Array(1), d = new Float64Array(b.buffer);
  for (let i = 0; i < 128; i++) { b[0] = (expTab[i]! + (BigInt(i) << 45n)) & 0xffffffffffffffffn; expFull[i] = d[0]!; }
}
/** T * (1 + r*(c1 + c0*r)) evaluated as the reference: fma(fma(c0,r,c1)*r, T, T). */
function expTail(n: number, r: number, c0: number, c1: number): number {
  const t = expFull[n & 127]! * 2 ** Math.floor(n / 128);
  const p = fma64(c0, r, c1);
  return f32(fma64(p * r, t, t));
}
const SHIFT52 = 6755399441055744; // 0x1.8p52
const SHIFT45 = 52776558133248; // 0x1.8p45
const EXP_C = 184.6649652337873; // 0x40671547652b82fe

export function expf(x: number): number {
  const w = bitsOf(x), e = (w >>> 23) & 0xff;
  if (e >= 0x86) { if (x !== x) return x; return x < 0 ? 0 : Infinity; }
  const z = fma64(EXP_C, x, SHIFT52), n = z - SHIFT52;
  const r = fma64(EXP_C, x, -n);
  return expTail(n, r, expCoef[2]!, expCoef[3]!);
}

export function exp2f(x: number): number {
  const w = bitsOf(x), e = (w >>> 23) & 0xff;
  if (e >= 0x87) { if (x !== x) return x; return x < 0 ? 0 : Infinity; }
  const z = x + SHIFT45, kd = z - SHIFT45, r = x - kd;
  return expTail(kd * 128, r, expCoef[0]!, expCoef[1]!);
}

export function logf(x: number): number {
  let w = bitsOf(x);
  if (((w - 0x800000) >>> 0) >= 0x7f000000) {
    if (x !== x) return x;
    if (x === 0) return -Infinity;
    if (x < 0) return NaN;
    if (x === Infinity) return x;
    // Subnormal: normalise through (x | 1.0f) - 1.0f as the reference does.
    w = (bitsOf(f32(fromBits(w | 0x3f800000) - 1)) + 0xc1000000) >>> 0;
  }
  const idx = ((w & 0x7fffff) + 0x8000) >>> 16;
  const z = dbl((w & 0x7) << 29, 0x3ff00000 | ((w & 0x7fffff) >>> 3));
  const invc = logfTab[2 * idx]!, logc = logfTab[2 * idx + 1]!;
  const r = fma64(z, invc, -1);
  const k = (w - 0x3f3f8000) >> 23;
  let y = fma64(k, logfCoef[3]!, logc);
  const p = fma64(r, logfCoef[0]!, logfCoef[1]!);
  y = fma64(r, logfCoef[2]!, y);
  return f32(fma64(r * r, p, y));
}

export function powf(x: number, y: number): number {
  if (x === 1) return 1;
  if (y === 1) return x;
  const ix = bitsOf(x), iy = bitsOf(y);
  if ((((iy & 0x7fffffff) - 1) >>> 0) >= 0x7f7fffff || ((ix - 0x800000) >>> 0) >= 0x7f000000) return f32(Math.pow(x, y));
  const tmp = (ix - 0x3f338000) | 0, i = (tmp >>> 16) & 127, top = tmp & 0xff800000, iz = (ix - top) | 0, k = top >> 16;
  const z = fromBits(iz), invc = powfTab[2 * i]!, logc = powfTab[2 * i + 1]!;
  const r = fma64(z, invc, -1), y0 = logc + k, r2 = r * r;
  let p = fma64(r, powfCoef[0]!, powfCoef[1]!);
  const q = fma64(r, powfCoef[2]!, powfCoef[3]!);
  p = fma64(p, r2, q);
  const logx = fma64(p, r, y0);
  const ylogx = Math.max(Math.min(y * logx, 32768), -32768);
  // frinta: round to nearest, ties away from zero.
  const t = Math.trunc(ylogx), kd = Math.abs(ylogx - t) >= 0.5 ? t + Math.sign(ylogx) : t;
  return expTail(kd, ylogx - kd, expCoef[2]!, expCoef[3]!);
}

const aw = (byteOffset: number) => dbl(atanfWords[byteOffset / 4]!, atanfWords[byteOffset / 4 + 1]!);
export function atanf(x: number): number {
  const a = Math.abs(x), neg = bitsOf(x) >>> 31 !== 0;
  const sign = (v: number) => neg ? -Math.abs(v) : Math.abs(v);
  if (a !== a) return x;
  if (a >= fromBits(atanfWords[0x150 / 4]!)) return sign(f32(aw(0x160)));
  if (a > 1) {
    const d1 = a * a, inv = 1 / a;
    let d30 = inv * inv;
    const d2 = d1 + aw(0x170), d3 = d1 + aw(0x178), d4 = d1 + aw(0x180), d5 = d1 + aw(0x188);
    d30 *= d30;
    let d6 = fma64(d1, d2, aw(0x190));
    const d7 = fma64(d1, d3, aw(0x198));
    let d16 = fma64(d1, d4, aw(0x1a0));
    const d17 = fma64(d1, d5, aw(0x1a8));
    d6 *= d7; d30 *= d30; d16 *= d17; d30 *= d30; d6 *= d16;
    const d0 = inv * d6;
    return sign(f32(fma64(-d0, d30, aw(0x168))));
  }
  if (a < fromBits(atanfWords[0x158 / 4]!)) return f32(fma32(x, fromBits(atanfWords[0x154 / 4]!), x) * fromBits(atanfWords[0x158 / 4]!));
  const d1 = x * x;
  const d2 = d1 + aw(0x1b0), d3 = d1 + aw(0x1b8), d4 = d1 + aw(0x1c0), d5 = d1 + aw(0x1c8);
  let d6 = fma64(d1, d2, aw(0x1d0));
  const d7 = fma64(d1, d3, aw(0x1d8));
  let d16 = fma64(d1, d4, aw(0x1e0));
  const d17 = fma64(d1, d5, aw(0x1e8));
  d6 *= d7; d16 *= d17;
  let d0 = x * aw(0x1f0);
  d6 *= d16; d0 *= d6;
  return f32(d0);
}

// Constants of the darwin-arm64 libsystem_m binary64 cos for |x| < 524288.6 (Cody-Waite
// reduction by pi/2 in three parts, then the sine or cosine kernel).
const hex = (h: string) => { const b = new BigUint64Array([BigInt('0x' + h)]); return new Float64Array(b.buffer)[0]!; };
const COS_PI4 = hex('3fe921fb54442d18'), COS_MAX = hex('412000013be57a40');
const COS_2PI = hex('3fe45f306dc9c883'), COS_C1 = hex('3ff921fb54440000'), COS_C2 = hex('3d868c234c4c0000'), COS_C3 = hex('3b298a2e03707345');
const SIN_K = ['3de5d8fd1fd19ccd', 'be5ae5e5a9291f5d', '3ec71de3567d48a1', 'bf2a01a019bfdf03', '3f8111111110f7d0', 'bfc5555555555548'].map(hex);
const COS_K = ['bda8fa49a0861a9b', '3e21ee9d7b4e3f05', 'be927e4f7eac4bc6', '3efa01a019c844f5', 'bf56c16c16c14f91', '3fa555555555554b', 'bfe0000000000000'].map(hex);
function cosKernel(hi: number, lo: number): number {
  const t = fma64(hi, hi, 2 * (hi * lo));
  let p = fma64(t, COS_K[0]!, COS_K[1]!);
  for (let i = 2; i < 7; i++) p = fma64(t, p, COS_K[i]!);
  return fma64(t, p, 1);
}
function sinKernel(hi: number, lo: number): number {
  const x = hi + lo, t = x * x;
  let p = fma64(t, SIN_K[0]!, SIN_K[1]!);
  for (let i = 2; i < 6; i++) p = fma64(t, p, SIN_K[i]!);
  return fma64(x, t * p, lo) + hi;
}
function roundEven(q: number): number {
  const f = Math.floor(q), d = q - f;
  return d > 0.5 ? f + 1 : d < 0.5 ? f : (f % 2 === 0 ? f : f + 1);
}
/** darwin-arm64 binary64 cos (used by the LPC window of the TNS search). */
export function cos(x: number): number {
  const a = Math.abs(x);
  if (!(a < COS_MAX)) return Math.cos(x);
  if (a <= COS_PI4) return cosKernel(a, 0);
  const n = roundEven(a * COS_2PI);
  const d0 = a - n * COS_C1, d1 = n * COS_C2, hi = d0 - d1, lo = ((d0 - hi) - d1) - n * COS_C3;
  const v = n % 2 === 0 ? cosKernel(hi, lo) : sinKernel(hi, lo);
  return ((n ^ (n >> 1)) & 1) ? -v : v;
}
