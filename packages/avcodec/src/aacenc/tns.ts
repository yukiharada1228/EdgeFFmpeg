// SPDX-License-Identifier: LGPL-2.1-or-later
// Temporal noise shaping of pinned libavcodec/aacenc_tns.c with the binary64 reflection
// coefficient search of lpc.c (ff_lpc_calc_ref_coefs_f, compute_ref_coefs) and the
// Levinson recursion of lpc_functions.h. See NOTICE-AAC-ENCODER.
import {f32, fma32, fma64} from './float32.js';
import {cos} from './libm.js';
import {quantArrayIdx} from './quantize.js';
import {tnsTmp2Map} from './tables.js';
import type {EncContext, Sce} from './types.js';
import {EIGHT_SHORT_SEQUENCE, LONG_START_SEQUENCE, LONG_STOP_SEQUENCE} from './psy.js';
import {TNS_MAX_ORDER} from './types.js';

const TNS_MIN_SFB = [[12, 13, 15, 16, 17, 20, 25, 26, 24, 28, 30, 31, 31, 31, 31, 31], [2, 2, 2, 3, 3, 4, 6, 6, 8, 10, 10, 12, 12, 12, 12, 12]];
const GAIN_LOW = f32(1.4), GAIN_HIGH = f32(f32(1.16) * GAIN_LOW);
const windowed = new Float64Array(2049);

/** ff_lpc_calc_ref_coefs_f; returns the prediction gain, writes `order` reflection coefficients. */
export function lpcCalcRefCoefs(samples: Float32Array, off: number, len: number, order: number, ref: Float64Array): number {
  const data = windowed; // data[k + 1] holds sample k; data[0] is the zero before the buffer
  data.fill(0, 0, len + 2);
  for (let i = 0; i <= (len >> 1); i++) {
    const weight = fma64(cos((2 * Math.PI * i) / (len - 1)), -0.5, 0.5);
    data[i + 1] = weight * samples[off + i]!;
    data[len - i] = weight * samples[off + len - 1 - i]!;
  }
  const autoc = new Float64Array(order + 2);
  let j = 0;
  for (; j < order; j += 2) {
    let sum0 = 1, sum1 = 1;
    for (let i = j; i < len; i++) {
      sum0 = fma64(data[i + 1]!, data[i - j + 1]!, sum0);
      sum1 = fma64(data[i + 1]!, data[i - j]!, sum1);
    }
    autoc[j] = sum0; autoc[j + 1] = sum1;
  }
  if (j === order) {
    // Vectorised by eight elements (separate multiply and ordered add), scalar fused tail.
    let sum = 1;
    const count = len - (j - 1), vec = count >= 8 ? count - (count & 7) : 0;
    for (let k = 0; k < count; k++) {
      const i = j - 1 + k, a = data[i + 1]!, b = data[i - j + 1]!;
      sum = k < vec ? sum + a * b : fma64(a, b, sum);
    }
    autoc[j] = sum;
  }
  const signal = autoc[0]!;
  const gen0 = new Float64Array(order), gen1 = new Float64Array(order), error = new Float64Array(order);
  for (let i = 0; i < order; i++) gen0[i] = gen1[i] = autoc[i + 1]!;
  let err = autoc[0]!;
  ref[0] = -gen1[0]! / (err ? err : 1);
  err = fma64(gen1[0]!, ref[0]!, err);
  error[0] = err;
  for (let i = 1; i < order; i++) {
    for (let k = 0; k < order - i; k++) {
      const next = gen1[k + 1]!;
      gen1[k] = fma64(ref[i - 1]!, gen0[k]!, next);
      gen0[k] = fma64(next, ref[i - 1]!, gen0[k]!);
    }
    ref[i] = -gen1[0]! / (err ? err : 1);
    err = fma64(gen1[0]!, ref[i]!, err);
    error[i] = err;
  }
  let avgErr = 0;
  for (let i = 0; i < order; i++) avgErr = (avgErr + error[i]!) * 0.5;
  return avgErr ? signal / avgErr : NaN;
}

const refBuf = new Float64Array(32);
export function searchForTns(s: EncContext, sce: Sce) {
  const tns = sce.tns, ics = sce.ics, pb = s.psy.ch[s.curChannel]!;
  const mmm = Math.min(ics.tnsMaxBands, ics.maxSfb);
  const is8 = ics.windowSequence[0] === EIGHT_SHORT_SEQUENCE ? 1 : 0;
  const clip = (v: number, lo: number, hi: number) => v < lo ? lo : v > hi ? hi : v;
  const sfbStart = clip(TNS_MIN_SFB[is8]![s.samplerateIndex]!, 0, mmm), sfbEnd = clip(ics.numSwb, 0, mmm);
  const order = is8 ? 7 : 12;
  const slant = ics.windowSequence[0] === LONG_STOP_SEQUENCE ? 1 : ics.windowSequence[0] === LONG_START_SEQUENCE ? 0 : 2;
  const sfbLen = sfbEnd - sfbStart, coefLen = ics.swbOffset[sfbEnd]! - ics.swbOffset[sfbStart]!;
  const nFilt = is8 ? 1 : 2;
  let count = 0;
  if (coefLen <= 0 || sfbLen <= 0) { tns.present = 0; return; }
  for (let w = 0; w < ics.numWindows; w++) {
    const en = [0, 0, 0, 0];
    let ocStart = 0;
    const coefStart = ics.swbOffset[sfbStart]!;
    if (nFilt === 2) {
      for (let g = sfbStart; g < ics.numSwb && g <= sfbEnd; g++) {
        const e = pb.energy[w * 16 + g]!;
        if (g > sfbStart + (sfbLen >> 1)) en[1] = f32(en[1]! + e); else en[0] = f32(en[0]! + e);
      }
      en[2] = en[0]!;
    } else {
      for (let g = sfbStart; g < ics.numSwb && g <= sfbEnd; g++) {
        const e = pb.energy[w * 16 + g]!;
        if (g > sfbStart + (sfbLen >> 1) + (sfbLen >> 2)) en[2] = f32(en[2]! + e);
        else if (g > sfbStart + (sfbLen >> 1) - (sfbLen >> 2)) en[1] = f32(en[1]! + e);
        else en[0] = f32(en[0]! + e);
      }
      en[3] = en[0]!;
    }
    const gain = lpcCalcRefCoefs(sce.coeffs, w * 128 + coefStart, coefLen, order, refBuf);
    if (!Number.isFinite(gain) || gain < GAIN_LOW || gain > GAIN_HIGH) continue;
    tns.nFilt[w] = nFilt;
    for (let g = 0; g < nFilt; g++) {
      const k = w * 4 + g;
      tns.direction[k] = slant !== 2 ? slant : (en[g]! < en[g + 1]! ? 1 : 0);
      tns.order[k] = Math.trunc(order / nFilt);
      tns.length[k] = Math.trunc(sfbLen / nFilt);
      const arr = tnsTmp2Map[1]!;
      for (let i = 0; i < tns.order[k]!; i++) {
        const idx = quantArrayIdx(f32(refBuf[ocStart + i]!), arr, 16);
        tns.coefIdx[k * TNS_MAX_ORDER + i] = idx;
        tns.coef[k * TNS_MAX_ORDER + i] = arr[idx]!;
      }
      ocStart += tns.order[k]!;
    }
    count++;
  }
  tns.present = count ? 1 : 0;
}

export function applyTns(sce: Sce) {
  const tns = sce.tns, ics = sce.ics;
  const mmm = Math.min(ics.tnsMaxBands, ics.maxSfb), lpc = new Float32Array(TNS_MAX_ORDER);
  for (let w = 0; w < ics.numWindows; w++) {
    let bottom = ics.numSwb;
    for (let filt = 0; filt < tns.nFilt[w]!; filt++) {
      const k = w * 4 + filt, top = bottom;
      bottom = Math.max(0, top - tns.length[k]!);
      const order = tns.order[k]!;
      if (order === 0) continue;
      for (let i = 0; i < order; i++) {
        const r = -tns.coef[k * TNS_MAX_ORDER + i]!;
        lpc[i] = r;
        for (let j = 0; j < (i + 1) >> 1; j++) {
          const f = lpc[j]!, b = lpc[i - 1 - j]!;
          lpc[j] = fma32(r, b, f);
          lpc[i - 1 - j] = fma32(r, f, b);
        }
      }
      let start = ics.swbOffset[Math.min(bottom, mmm)]!;
      const end = ics.swbOffset[Math.min(top, mmm)]!, size = end - start;
      if (size <= 0) continue;
      let inc = 1;
      if (tns.direction[k]) { inc = -1; start = end - 1; }
      start += w * 128;
      for (let m = 0; m < size; m++, start += inc)
        for (let i = 1; i <= Math.min(m, order); i++)
          sce.coeffs[start] = fma32(lpc[i - 1]!, sce.pcoeffs[start - i * inc]!, sce.coeffs[start]!);
    }
  }
}

function compressCoeffs(coef: Int32Array, base: number, order: number, cBits: number) {
  const lowIdx = cBits ? 4 : 2, shift = cBits ? 8 : 4, highIdx = cBits ? 11 : 5;
  for (let i = 0; i < order; i++) if (coef[base + i]! >= lowIdx && coef[base + i]! <= highIdx) return 0;
  for (let i = 0; i < order; i++) coef[base + i]! -= coef[base + i]! > highIdx ? shift : 0;
  return 1;
}
export function encodeTnsInfo(s: EncContext, sce: Sce) {
  const tns = sce.tns, is8 = sce.ics.windowSequence[0] === EIGHT_SHORT_SEQUENCE ? 1 : 0, cBits = 1;
  if (!tns.present) return;
  for (let i = 0; i < sce.ics.numWindows; i++) {
    s.pb.put(2 - is8, tns.nFilt[i]!);
    if (!tns.nFilt[i]) continue;
    s.pb.put(1, cBits);
    for (let filt = 0; filt < tns.nFilt[i]!; filt++) {
      const k = i * 4 + filt;
      s.pb.put(6 - 2 * is8, tns.length[k]!);
      s.pb.put(5 - 2 * is8, tns.order[k]!);
      if (!tns.order[k]) continue;
      s.pb.put(1, tns.direction[k]!);
      const compress = compressCoeffs(tns.coefIdx, k * TNS_MAX_ORDER, tns.order[k]!, cBits);
      s.pb.put(1, compress);
      const len = cBits + 3 - compress;
      for (let w = 0; w < tns.order[k]!; w++) s.pb.put(len, tns.coefIdx[k * TNS_MAX_ORDER + w]! & ((1 << len) - 1));
    }
  }
}
