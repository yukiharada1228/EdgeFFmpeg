// SPDX-License-Identifier: LGPL-2.1-or-later
// Forward float MDCT of pinned libavutil/tx_template.c (ff_tx_mdct_fwd) over the split-radix
// FFT of libavutil/aarch64/tx_float_neon.S (ff_tx_fft_sr_ns_float_neon), which the pinned
// arm64 reference selects for the AAC encoder's 1024- and 128-point transforms. The NEON
// routine is emulated instruction by instruction on a 32x4 binary32 register file so the
// lane order and the fused fmla/fmls roundings match. See NOTICE-AAC-ENCODER.
import {f32, fma32} from './float32.js';
import {txTables} from './tables.js';

const V = new Float32Array(32 * 4);
let M: Float32Array = new Float32Array(0);
let x1 = 0, x2 = 0, w19 = 0, w20 = 0;
let x7tab: Float32Array = new Float32Array(0), x7 = 0, x8 = 0, x21 = 0, x22 = 0;
const x9 = -8;
const T = new Float32Array(4);

function fadd(d: number, a: number, b: number) { for (let i = 0; i < 4; i++) V[d * 4 + i] = V[a * 4 + i]! + V[b * 4 + i]!; }
function fsub(d: number, a: number, b: number) { for (let i = 0; i < 4; i++) V[d * 4 + i] = V[a * 4 + i]! - V[b * 4 + i]!; }
function fmul(d: number, a: number, b: number) { for (let i = 0; i < 4; i++) V[d * 4 + i] = V[a * 4 + i]! * V[b * 4 + i]!; }
function fmla(d: number, a: number, b: number) { for (let i = 0; i < 4; i++) V[d * 4 + i] = fma32(V[a * 4 + i]!, V[b * 4 + i]!, V[d * 4 + i]!); }
function fmls(d: number, a: number, b: number) { for (let i = 0; i < 4; i++) V[d * 4 + i] = fma32(-V[a * 4 + i]!, V[b * 4 + i]!, V[d * 4 + i]!); }
function fneg(d: number, a: number) { for (let i = 0; i < 4; i++) V[d * 4 + i] = -V[a * 4 + i]!; }
function set4(d: number) { V.set(T, d * 4); }
function rev64(d: number, a: number) { const o = a * 4; T[0] = V[o + 1]!; T[1] = V[o]!; T[2] = V[o + 3]!; T[3] = V[o + 2]!; set4(d); }
function ext(d: number, a: number, b: number, bytes: 8 | 12) {
  const k = bytes / 4;
  for (let i = 0; i < 4; i++) { const j = i + k; T[i] = j < 4 ? V[a * 4 + j]! : V[b * 4 + j - 4]!; }
  set4(d);
}
function zip1d(d: number, a: number, b: number) { T[0] = V[a * 4]!; T[1] = V[a * 4 + 1]!; T[2] = V[b * 4]!; T[3] = V[b * 4 + 1]!; set4(d); }
function zip2d(d: number, a: number, b: number) { T[0] = V[a * 4 + 2]!; T[1] = V[a * 4 + 3]!; T[2] = V[b * 4 + 2]!; T[3] = V[b * 4 + 3]!; set4(d); }
function trn1(d: number, a: number, b: number) { T[0] = V[a * 4]!; T[1] = V[b * 4]!; T[2] = V[a * 4 + 2]!; T[3] = V[b * 4 + 2]!; set4(d); }
function trn2(d: number, a: number, b: number) { T[0] = V[a * 4 + 1]!; T[1] = V[b * 4 + 1]!; T[2] = V[a * 4 + 3]!; T[3] = V[b * 4 + 3]!; set4(d); }
function dupd(d: number, a: number, k: number) { T[0] = V[a * 4 + 2 * k]!; T[1] = V[a * 4 + 2 * k + 1]!; T[2] = T[0]; T[3] = T[1]; set4(d); }
function movd(d: number, dk: number, a: number, ak: number) { V[d * 4 + 2 * dk] = V[a * 4 + 2 * ak]!; V[d * 4 + 2 * dk + 1] = V[a * 4 + 2 * ak + 1]!; }
function movs(d: number, dk: number, a: number, ak: number) { V[d * 4 + dk] = V[a * 4 + ak]!; }
function mov(d: number, a: number) { V.copyWithin(d * 4, a * 4, a * 4 + 4); }
function insZero(d: number) { V[d * 4] = 0; V[d * 4 + 1] = 0; }
/** Load one q register from byte offset of M. */
function ldq(d: number, floatOffset: number) { for (let i = 0; i < 4; i++) V[d * 4 + i] = M[floatOffset + i]!; }
function stq(s: number, floatOffset: number) { for (let i = 0; i < 4; i++) M[floatOffset + i] = V[s * 4 + i]!; }
function ldpM(a: number, b: number, base: number, byteOff: number) { ldq(a, base + byteOff / 4); ldq(b, base + byteOff / 4 + 4); }
function stpM(a: number, b: number, base: number, byteOff: number) { stq(a, base + byteOff / 4); stq(b, base + byteOff / 4 + 4); }
function ldTab(d: number, off: number) { for (let i = 0; i < 4; i++) V[d * 4 + i] = x7tab[off + i]!; }

const subadd = new Float32Array([-1, 1, -1, 1]);
const tab8 = new Float32Array([f32(Math.SQRT1_2), -f32(Math.SQRT1_2), -f32(Math.SQRT1_2), f32(Math.SQRT1_2)]);
const C1 = 0.92387950420379638671875, C3 = 0.3826834261417388916015625, S2 = f32(0.707106781186547524401);
const tab16 = new Float32Array([-C1, C1, -C3, C3, C3, C3, C1, C1, 1, 1, S2, S2]);
function loadConst(d: number, src: Float32Array, off: number) { for (let i = 0; i < 4; i++) V[d * 4 + i] = src[off + i]!; }

/** LOAD_INPUT, no_lut=1 (the _ns variant reads its preshuffled input linearly). */
function loadInput(d1: number, d2: number, d3: number, d4: number, discont = false) {
  if (discont) { ldq(d1, x2); ldq(d2, x2 + 4); ldq(d3, x2 + 8); ldq(d4, x2 + 12); }
  else { ldq(d1, x2); ldq(d2, x2 + 4); ldq(d3, x2 + 8); ldq(d4, x2 + 12); }
  x2 += 16;
}

function fft4x2(e0: number, o0: number, e1: number, o1: number, t0: number, t1: number, t2: number, t3: number, t4: number, t5: number) {
  fadd(t0, e0, o0); fadd(t2, e1, o1); fsub(e0, e0, o0); fsub(e1, e1, o1);
  rev64(t4, e0); rev64(t5, e1);
  zip2d(o0, t0, t4); zip2d(o1, t2, t5);
  fneg(t3, t4); fneg(t4, t5);
  movs(o0, 3, t3, 3); movs(o1, 3, t4, 3);
  zip1d(t1, t0, e0); zip1d(t3, t2, e1);
  fsub(t4, t1, o0); fadd(t5, t1, o0); fsub(t2, t3, o1); fadd(t3, t3, o1);
  zip1d(e0, t5, t4); zip2d(o0, t5, t4); zip1d(e1, t3, t2); zip2d(o1, t3, t2);
}

function fft8(e0: number, e1: number, o0: number, o1: number, t0: number, t1: number, t2: number, t3: number, t4: number, t5: number, t6: number) {
  fsub(t1, e1, o1); fadd(o1, e1, o1); fsub(t0, e0, o0); fadd(o0, e0, o0);
  loadConst(t5, tab8, 0);
  ext(t4, o1, o1, 12); rev64(t4, t4);
  ext(t2, o0, t4, 8); movd(o0, 1, t4, 1);
  fsub(e1, o0, t2); fadd(t2, o0, t2);
  rev64(t6, 31); dupd(o0, t0, 0); dupd(o1, t0, 1);
  rev64(t4, e1); rev64(o1, o1);
  ext(t6, 31, t6, 8); zip1d(t3, t2, e1); zip2d(t2, t2, t4);
  fadd(e0, t3, t2); fsub(e1, t3, t2);
  fmul(t1, t1, t5); fmls(o0, o1, t6);
  rev64(t4, t1); fmla(t1, t4, 31);
  rev64(t4, t1); ext(t4, t4, t4, 8);
  fmla(t4, t1, 31);
  fadd(o1, o0, t4); fsub(o0, o0, t4);
}

function fft8x2(e0: number, e1: number, o0: number, o1: number, e2: number, e3: number, o2: number, o3: number) {
  fadd(19, e3, o3); fadd(17, e1, o1); fadd(18, e2, o2); fadd(16, e0, o0);
  loadConst(23, tab8, 0);
  ext(22, 19, 19, 12); ext(21, 17, 17, 12);
  rev64(22, 22); rev64(21, 21);
  ext(19, 18, 22, 8); ext(17, 16, 21, 8);
  movd(18, 1, 22, 1); movd(21, 0, 16, 0);
  fadd(22, 18, 19); fsub(19, 18, 19); fsub(18, 21, 17); fadd(16, 21, 17);
  fsub(e0, e0, o0); fsub(20, e1, o1); fsub(e2, e2, o2); fsub(21, e3, o3);
  rev64(24, 31); zip1d(17, 16, 18); zip1d(e1, 22, 19);
  rev64(18, 18); rev64(19, 19);
  zip2d(16, 16, 18); zip2d(e3, 22, 19);
  dupd(o0, e0, 0); dupd(o1, e0, 1); dupd(o2, e2, 0); dupd(o3, e2, 1);
  fadd(e2, e1, e3); fsub(e3, e1, e3); fadd(e0, 17, 16); fsub(e1, 17, 16);
  ext(24, 31, 24, 8); rev64(o1, o1); rev64(o3, o3);
  fmul(19, 20, 23); fmul(21, 21, 23);
  rev64(20, 19); rev64(18, 21);
  fmls(o0, o1, 24); fmls(o2, o3, 24);
  fmla(19, 20, 31); fmla(21, 18, 31);
  rev64(20, 19); rev64(18, 21); ext(20, 20, 20, 8); ext(18, 18, 18, 8);
  fmla(20, 19, 31); fmla(18, 21, 31);
  fadd(o1, o0, 20); fadd(o3, o2, 18); fsub(o0, o0, 20); fsub(o2, o2, 18);
}

function fft16(e0: number, e1: number, e2: number, e3: number, o0: number, o1: number, o2: number, o3: number,
  t0 = 16, t1 = 17, t2 = 18, t3 = 19, t4 = 20, t5 = 21, t6 = 22) {
  fft8(e0, e1, e2, e3, t0, t1, t2, t3, t4, t5, t6);
  fft4x2(o0, o1, o2, o3, t0, t1, t2, t3, t4, t5);
  rev64(t0, o0); rev64(t1, o2);
  insZero(t0); insZero(t1);
  loadConst(t4, tab16, 0); loadConst(t5, tab16, 4); loadConst(t6, tab16, 8);
  fmla(o2, t1, 31); fmls(o0, t0, 31);
  fmul(t2, o1, t4); fmul(t3, o3, t4);
  rev64(o3, o3); rev64(o1, o1);
  fmla(t3, o3, t5); fmls(t2, o1, t5);
  fmul(t1, o2, t6); fmul(t0, o0, t6);
  mov(o1, t3); mov(o2, t1);
  fsub(t3, t3, t2); fsub(t1, t1, t0);
  fadd(t2, t2, o1); rev64(t3, t3); fadd(t0, t0, o2); rev64(t1, t1);
  fmul(t2, t2, 31); fmul(t1, t1, 31);
  fadd(o3, e3, t3); fsub(o2, e3, t3); fsub(o1, e2, t2); fadd(o0, e2, t2);
  fsub(e2, e0, t0); fadd(e0, e0, t0); fsub(e3, e1, t1); fadd(e1, e1, t1);
}

function setupRecomb(len: number) {
  x7tab = tabFor(len); x7 = 0; x8 = (len - 28) / 4;
  if (len > 32) { x21 = 2 * len / 4; x22 = 3 * x21; }
}

function srCombine(e0: number, e1: number, e2: number, e3: number, e4: number, e5: number, e6: number, e7: number,
  o0: number, o1: number, o2: number, o3: number, o4: number, o5: number, o6: number, o7: number,
  t0 = 16, t1 = 17, t2 = 18, t3 = 19, t4 = 20, t5 = 21, t6 = 22, t7 = 23, t8 = 24, t9 = 25, ta = 26, tb = 27) {
  ldTab(t8, x8); ldTab(t9, x8 + 4); x8 += x9;
  ldTab(t0, x7); ldTab(t1, x7 + 4); x7 += 8;
  ext(t2, t8, t8, 8); ext(t3, t9, t9, 8);
  trn1(t4, t0, t0); trn2(t0, t0, t0); trn1(t5, t1, t1); trn2(t1, t1, t1);
  rev64(t6, o0); rev64(t7, o2); rev64(t8, o4); rev64(t9, o6);
  fmul(t6, t6, t4); fmul(t7, t7, t0); fmul(t8, t8, t4); fmul(t9, t9, t0);
  rev64(ta, o1); rev64(tb, o3); rev64(t4, o5); rev64(t0, o7);
  fmul(ta, ta, t5); fmul(tb, tb, t1); fmul(t4, t4, t5); fmul(t0, t0, t1);
  trn1(t5, t3, t3); trn2(t3, t3, t3); trn1(t1, t2, t2); trn2(t2, t2, t2);
  fmul(t5, t5, 31); fmul(t3, t3, 31); fmul(t1, t1, 31); fmul(t2, t2, 31);
  fmla(t7, o2, t5); fmls(t9, o6, t5); fmla(t6, o0, t3); fmls(t8, o4, t3);
  fmla(ta, o1, t2); fmla(tb, o3, t1); fmls(t4, o5, t2); fmls(t0, o7, t1);
  fsub(t2, t7, t9); fsub(t1, t8, t6); fsub(t3, t4, ta); fsub(t5, t0, tb);
  fadd(t6, t8, t6); fadd(t7, t9, t7); fadd(t8, t4, ta); fadd(t9, t0, tb);
  fmul(t1, t1, 31); fmul(t2, t2, 31); fmul(t3, t3, 31); fmul(t5, t5, 31);
  rev64(t6, t6); rev64(t8, t8); rev64(t7, t7); rev64(t9, t9);
  fsub(o0, e0, t6); fsub(o1, e1, t8); fsub(o2, e2, t1); fsub(o3, e3, t3);
  fsub(o4, e4, t7); fsub(o5, e6, t9); fadd(o6, e5, t2); fsub(o7, e7, t5);
  fadd(e0, e0, t6); fadd(e1, e1, t8); fadd(e2, e2, t1); fadd(e3, e3, t3);
  fadd(e4, e4, t7); fsub(e5, e5, t2); fadd(e6, e6, t9); fadd(e7, e7, t5);
}

function srCombineHalf(e0: number, e1: number, e2: number, e3: number, o0: number, o1: number, o2: number, o3: number,
  c0: number, c1: number, c2: number, c3: number, t0: number, t1: number, t2: number, t3: number, t4: number, t5: number, part: 0 | 1) {
  if (part === 0) { trn1(t4, c0, c0); trn1(c1, c1, c1); trn2(t5, c2, c2); trn2(c3, c3, c3); }
  else { trn2(t4, c0, c0); trn2(c1, c1, c1); trn1(t5, c2, c2); trn1(c3, c3, c3); }
  fmul(t5, t5, 31); fmul(c3, c3, 31);
  rev64(t0, o0); rev64(t1, o2); rev64(t2, o1); rev64(t3, o3);
  fmul(o0, o0, c3); fmul(o1, o1, t5); fmla(o0, t0, t4); fmla(o1, t2, c1);
  fmul(t1, t1, t4); fmul(t3, t3, c1); fmls(t1, o2, c3); fmls(t3, o3, t5);
  fsub(t0, t1, o0); fadd(t1, t1, o0); fadd(t2, t3, o1); fsub(t3, t3, o1);
  fmul(t0, t0, 31); fmul(t3, t3, 31);
  rev64(t1, t1); rev64(t2, t2);
  if (part === 0) { fsub(o0, e0, t1); fsub(o1, e1, t2); fsub(o2, e2, t0); fsub(o3, e3, t3); }
  else { fsub(o0, e0, t1); fadd(o2, e1, t2); fsub(o1, e2, t0); fadd(o3, e3, t3); }
  if (part === 0) { fadd(e0, e0, t1); fadd(e1, e1, t2); fadd(e2, e2, t0); fadd(e3, e3, t3); }
  else { fadd(e0, e0, t1); fsub(e1, e1, t2); fadd(e2, e2, t0); fsub(e3, e3, t3); }
}

function srCombineLite(e0: number, e1: number, e2: number, e3: number, o0: number, o1: number, o2: number, o3: number,
  c0: number, c1: number, c2: number, c3: number, t0: number, t1: number, t2: number, part: 0 | 1) {
  rev64(t0, o0); rev64(t1, o2);
  if (part === 0) trn2(t2, c3, c3); else trn1(t2, c3, c3);
  fmul(t2, t2, 31); fmul(o2, o2, t2); fmul(o0, o0, t2);
  if (part === 0) trn1(t2, c0, c0); else trn2(t2, c0, c0);
  fmul(t1, t1, t2); fmla(o0, t0, t2); fsub(t1, t1, o2);
  rev64(t2, o1); rev64(o2, o3);
  if (part === 0) trn2(t0, c2, c2); else trn1(t0, c2, c2);
  fmul(t0, t0, 31);
  fmul(o1, o1, t0); fmul(o3, o3, t0);
  if (part === 0) trn1(t0, c1, c1); else trn2(t0, c1, c1);
  fmul(o2, o2, t0); fmla(o1, t2, t0); fsub(o2, o2, o3);
  fsub(t0, t1, o0); fadd(o0, t1, o0); fadd(t2, o2, o1); fsub(t1, o2, o1);
  fmul(t0, t0, 31); fmul(t1, t1, 31);
  rev64(t2, t2); rev64(o0, o0);
  if (part === 0) { fsub(o1, e1, t2); fsub(o2, e2, t0); fsub(o3, e3, t1); }
  else { fadd(o2, e1, t0); fsub(o1, e2, t2); fadd(o3, e3, t1); }
  if (part === 0) { fadd(e1, e1, t2); fadd(e2, e2, t0); fadd(e3, e3, t1); }
  else { fsub(e1, e1, t0); fadd(e2, e2, t2); fsub(e3, e3, t1); }
  mov(t1, o0);
  fsub(o0, e0, t1); fadd(e0, e0, t1);
}

function srCombine4(part: number, off: number) {
  const x10 = x1 + x21, x11 = x1 + 2 * x21, x12 = x1 + x22;
  const a = (0 + part) * 32 + off, b = (2 + part) * 32 + off;
  ldpM(0, 1, x1, a); ldpM(4, 5, x1, b); ldpM(2, 3, x10, a); ldpM(6, 7, x10, b);
  ldpM(8, 9, x11, a); ldpM(10, 11, x11, b); ldpM(12, 13, x12, a); ldpM(14, 15, x12, b);
  srCombine(0, 1, 2, 3, 4, 6, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15);
  stpM(0, 1, x1, a); stpM(4, 5, x1, b); stpM(2, 3, x10, a); stpM(6, 7, x10, b);
  stpM(8, 9, x11, a); stpM(12, 13, x11, b); stpM(10, 11, x12, a); stpM(14, 15, x12, b);
}
function srCombineFull(off = 0) { srCombine4(0, off); srCombine4(1, off); srCombine4(4, off); srCombine4(5, off); }

function st1x4(a: number, b: number, c: number, d: number, at: number) { stq(a, at); stq(b, at + 4); stq(c, at + 8); stq(d, at + 12); }

function srCombineD2(part: number, off: number, x14: number, x15: number, x16: number) {
  let x10 = x1 + (part * 32 + off) / 4, x11 = x14 + (part * 32 + off) / 4;
  let x12 = x15 + (part * 32 + off) / 4, x13 = x16 + (part * 32 + off) / 4;
  const t = [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27] as const;
  ldpM(0, 1, x10, 0); ldpM(4, 5, x10, 64); ldpM(2, 3, x11, 0); ldpM(6, 7, x11, 64);
  ldpM(8, 9, x12, 0); ldpM(10, 11, x12, 64); ldpM(12, 13, x13, 0); ldpM(14, 15, x13, 64);
  srCombine(0, 1, 2, 3, 4, 6, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, ...t);
  zip1d(16, 0, 4); zip2d(17, 0, 4); zip1d(18, 1, 5); zip2d(19, 1, 5);
  zip1d(20, 2, 6); zip2d(21, 2, 6); zip1d(22, 3, 7); zip2d(23, 3, 7);
  ldpM(0, 1, x10, 32); ldpM(4, 5, x10, 96); ldpM(2, 3, x11, 32); ldpM(6, 7, x11, 96);
  st1x4(16, 17, 18, 19, x10); x10 += 16;
  st1x4(20, 21, 22, 23, x11); x11 += 16;
  zip1d(20, 8, 12); zip2d(21, 8, 12); zip1d(22, 9, 13); zip2d(23, 9, 13);
  zip1d(24, 10, 14); zip2d(25, 10, 14); zip1d(26, 11, 15); zip2d(27, 11, 15);
  ldpM(8, 9, x12, 32); ldpM(10, 11, x12, 96); ldpM(12, 13, x13, 32); ldpM(14, 15, x13, 96);
  st1x4(20, 21, 22, 23, x12); x12 += 16;
  st1x4(24, 25, 26, 27, x13); x13 += 16;
  srCombine(0, 1, 2, 3, 4, 6, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, ...t);
  zip1d(16, 0, 4); zip2d(17, 0, 4); zip1d(18, 1, 5); zip2d(19, 1, 5); st1x4(16, 17, 18, 19, x10);
  zip1d(16, 2, 6); zip2d(17, 2, 6); zip1d(18, 3, 7); zip2d(19, 3, 7); st1x4(16, 17, 18, 19, x11);
  zip1d(20, 8, 12); zip2d(21, 8, 12); zip1d(22, 9, 13); zip2d(23, 9, 13); st1x4(20, 21, 22, 23, x12);
  zip1d(24, 10, 14); zip2d(25, 10, 14); zip1d(26, 11, 15); zip2d(27, 11, 15); st1x4(24, 25, 26, 27, x13);
}

function deinterleaveGeneral() {
  while (true) {
    const x14 = x1 + x21, x15 = x1 + 2 * x21, x16 = x1 + x22;
    srCombineD2(0, 0, x14, x15, x16);
    srCombineD2(4, 0, x14, x15, x16);
    x1 += 64; w19 -= 128;
    if (w19 <= 0) return;
  }
}

function deinterleave64() {
  // mov x10/x11, v23 ... (v23 is saved and restored around the first half)
  const saved = V.slice(23 * 4, 23 * 4 + 4);
  srCombineLite(0, 1, 8, 9, 2, 3, 16, 17, 24, 25, 26, 27, 28, 29, 30, 0);
  srCombineHalf(4, 5, 12, 13, 6, 7, 20, 21, 24, 25, 26, 27, 28, 29, 30, 23, 24, 26, 1);
  zip1d(23, 0, 4); zip2d(24, 0, 4); zip1d(25, 1, 20); zip2d(26, 1, 20);
  zip1d(27, 8, 12); zip2d(28, 8, 12); zip1d(29, 9, 21); zip2d(30, 9, 21);
  mov(20, 5); mov(21, 7);
  const x12 = x1, x13 = x1 + 32, x14 = x1 + 64, x15 = x1 + 96;
  zip1d(4, 2, 6); zip2d(5, 2, 6); zip1d(6, 3, 20); zip2d(7, 3, 20);
  zip1d(0, 16, 21); zip2d(1, 16, 21); zip1d(2, 17, 13); zip2d(3, 17, 13);
  ldpM(8, 9, x1, 32); ldpM(12, 13, x1, 160);
  st1x4(23, 24, 25, 26, x12); st1x4(27, 28, 29, 30, x13); st1x4(4, 5, 6, 7, x14); st1x4(0, 1, 2, 3, x15);
  V.set(saved, 23 * 4);
  ldpM(6, 7, x1, 96); ldpM(16, 17, x1, 224);
  srCombine(8, 9, 12, 13, 6, 16, 7, 17, 10, 11, 14, 15, 18, 19, 22, 23, 24, 25, 26, 27, 28, 29, 30, 4, 0, 1, 5, 20);
  zip1d(0, 8, 6); zip2d(1, 8, 6); zip1d(2, 9, 7); zip2d(3, 9, 7); st1x4(0, 1, 2, 3, x12 + 16);
  zip1d(4, 12, 16); zip2d(5, 12, 16); zip1d(6, 13, 17); zip2d(7, 13, 17); st1x4(4, 5, 6, 7, x13 + 16);
  zip1d(0, 10, 18); zip2d(1, 10, 18); zip1d(2, 11, 19); zip2d(3, 11, 19); st1x4(0, 1, 2, 3, x14 + 16);
  zip1d(4, 14, 22); zip2d(5, 14, 22); zip1d(6, 15, 23); zip2d(7, 15, 23); st1x4(4, 5, 6, 7, x15 + 16);
}

/** Returns true when the top-level deinterleave ran (the transform is complete). */
function sr(): boolean {
  setupRecomb(32);
  loadInput(0, 1, 2, 3); loadInput(4, 6, 5, 7, true); loadInput(8, 9, 10, 11); loadInput(12, 13, 14, 15);
  fft8x2(8, 9, 10, 11, 12, 13, 14, 15);
  fft16(0, 1, 2, 3, 4, 6, 5, 7);
  srCombine(0, 1, 2, 3, 4, 6, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15);
  stpM(2, 3, x1, 32); stpM(6, 7, x1, 96); stpM(10, 11, x1, 160); stpM(14, 15, x1, 224);
  if (!(w20 > 32)) {
    stpM(0, 1, x1, 0); stpM(4, 5, x1, 64); stpM(8, 9, x1, 128); stpM(12, 13, x1, 192);
    return false;
  }
  // 64:
  setupRecomb(64);
  loadInput(2, 3, 10, 11, true); loadInput(6, 14, 7, 15, true);
  fft16(2, 3, 10, 11, 6, 14, 7, 15);
  loadInput(16, 17, 18, 19); loadInput(20, 22, 21, 23, true);
  fft16(16, 17, 18, 19, 20, 22, 21, 23, 24, 25, 26, 27, 28, 29, 30);
  ldTab(26, x8); ldTab(27, x8 + 4); x8 += x9;
  ldTab(24, x7); ldTab(25, x7 + 4); x7 += 8;
  ext(26, 26, 26, 8); ext(27, 27, 27, 8);
  if (w19 === 64) { deinterleave64(); return true; }
  srCombineLite(0, 1, 8, 9, 2, 3, 16, 17, 24, 25, 26, 27, 28, 29, 30, 0);
  stpM(0, 1, x1, 0); stpM(8, 9, x1, 128); stpM(2, 3, x1, 256); stpM(16, 17, x1, 384);
  srCombineHalf(4, 5, 12, 13, 6, 7, 20, 21, 24, 25, 26, 27, 28, 29, 30, 0, 1, 8, 1);
  stpM(4, 20, x1, 64); stpM(12, 21, x1, 192); stpM(6, 5, x1, 320); stpM(7, 13, x1, 448);
  ldpM(2, 3, x1, 32); ldpM(6, 7, x1, 96); ldpM(12, 13, x1, 160); ldpM(16, 17, x1, 224);
  srCombine(2, 3, 12, 13, 6, 16, 7, 17, 10, 11, 14, 15, 18, 19, 22, 23, 24, 25, 26, 27, 28, 29, 30, 8, 0, 1, 4, 5);
  stpM(2, 3, x1, 32); stpM(6, 7, x1, 96); stpM(12, 13, x1, 160); stpM(16, 17, x1, 224);
  stpM(10, 11, x1, 288); stpM(18, 19, x1, 352); stpM(14, 15, x1, 416); stpM(22, 23, x1, 480);
  if (!(w20 > 64)) return false;
  // 128, 256, 512: recursive halves then recombination
  for (const len of [128, 256, 512]) {
    const saved = w20;
    w20 = len / 4;
    x1 += len; // (len/8)*32 bytes = len floats
    if (sr()) return true;
    x1 += len / 2;
    if (sr()) return true;
    w20 = saved;
    x1 -= len * 3 / 2;
    setupRecomb(len);
    if (w19 === len) { deinterleaveGeneral(); return true; }
    if (len === 128) srCombineFull();
    else if (len === 256) { srCombineFull(); srCombineFull(256); }
    else { for (let k = 0; k < 4; k++) { srCombineFull(); x1 += 64; } x1 -= 256; }
    if (!(w20 > len)) return false;
  }
  throw new RangeError('Unsupported FFT length');
}

function tabFor(len: number): Float32Array {
  switch (len) {
    case 32: return txTables.tab32;
    case 64: return txTables.tab64;
    case 128: return txTables.tab128;
    case 256: return txTables.tab256;
    case 512: return txTables.tab512;
  }
  throw new RangeError('Unsupported FFT table');
}

/** In-place preshuffled split-radix FFT of `len` complex values (64 or 512). */
export function fftSrNs(z: Float32Array, len: number) {
  if (len !== 64 && len !== 512) throw new RangeError('Unsupported FFT length');
  M = z; x1 = 0; x2 = 0; w19 = len; w20 = len;
  loadConst(31, subadd, 0);
  sr();
  M = new Float32Array(0);
}

/** ff_tx_mdct_fwd_float_c with scale 32768 (len = output coefficients: 1024 or 128). */
export function mdctForward(dst: Float32Array, dstOffset: number, src: Float32Array, srcOffset: number, len: 1024 | 128, z: Float32Array) {
  const exp = len === 1024 ? txTables.exp1024 : txTables.exp128, map = len === 1024 ? txTables.map1024 : txTables.map128;
  const len2 = len >> 1, len4 = len >> 2, len3 = len2 * 3, s = srcOffset;
  for (let i = 0; i < len2; i++) {
    const k = 2 * i, idx = map[i]!;
    let re: number, im: number;
    if (k < len2) {
      re = f32(src[s + len2 - 1 - k]! - src[s + len2 + k]!);
      im = -f32(src[s + len3 + k]! + src[s + len3 - 1 - k]!);
    } else {
      re = -f32(src[s + len2 + k]! + src[s + 5 * len2 - 1 - k]!);
      im = f32(src[s - len2 + k]! - src[s + len3 - 1 - k]!);
    }
    const er = exp[2 * i]!, ei = exp[2 * i + 1]!;
    z[2 * idx + 1] = fma32(re, er, -f32(im * ei));
    z[2 * idx] = fma32(re, ei, f32(im * er));
  }
  fftSrNs(z, len2);
  const d = dstOffset;
  for (let i = 0; i < len4; i++) {
    const i0 = len4 + i, i1 = len4 - i - 1;
    const s0r = z[2 * i0]!, s0i = z[2 * i0 + 1]!, s1r = z[2 * i1]!, s1i = z[2 * i1 + 1]!;
    const e0r = exp[2 * i0]!, e0i = exp[2 * i0 + 1]!, e1r = exp[2 * i1]!, e1i = exp[2 * i1 + 1]!;
    dst[d + 2 * i1 + 1] = fma32(s0r, e0i, -f32(e0r * s0i));
    dst[d + 2 * i0] = fma32(s0r, e0r, f32(s0i * e0i));
    dst[d + 2 * i0 + 1] = fma32(s1r, e1i, -f32(e1r * s1i));
    dst[d + 2 * i1] = fma32(s1r, e1r, f32(s1i * e1i));
  }
}
