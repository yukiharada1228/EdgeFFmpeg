// SPDX-License-Identifier: LGPL-2.1-or-later
// Band quantisation, rate-distortion cost and Huffman output of pinned libavcodec/aaccoder.c
// (quantize_and_encode_band_cost_template), aacenc_quantization*.h, aacenc_utils.h and the
// arm64 AACEncDSPContext (aarch64/aacencdsp_neon.S). See NOTICE-AAC-ENCODER.
import type {BitWriter} from './bits.js';
import {f32, fma32} from './float32.js';
import {expf, logf} from './libm.js';
import {codebookVectors, pow2sf, pow34sf, spectralBits, spectralCodes} from './tables.js';
import type {EncContext, Sce} from './types.js';
import {ESC_BT, RESERVED_BT, SCALE_MAX_DIFF} from './types.js';

export const ROUND_STANDARD = f32(0.4054), ROUND_TO_ZERO = f32(0.1054), C_QUANT = f32(0.4054);
export const CB_RANGE = [0, 3, 3, 3, 3, 9, 9, 8, 8, 13, 13, 17];
export const CB_MAXVAL = [0, 1, 1, 2, 2, 4, 4, 7, 7, 12, 12, 16];
const MAXVAL_CB = [0, 1, 3, 5, 5, 7, 7, 7, 9, 9, 9, 9, 9, 11];

export function absPow34(out: Float32Array, outOff: number, input: Float32Array, inOff: number, size: number) {
  for (let i = 0; i < size; i++) {
    const a = Math.abs(input[inOff + i]!);
    out[outOff + i] = f32(Math.sqrt(f32(a * f32(Math.sqrt(a)))));
  }
}
export function posPow34(a: number) { return f32(Math.sqrt(f32(a * f32(Math.sqrt(a))))); }
function quant(coef: number, q: number, rounding: number) {
  const a = f32(coef * q);
  return Math.trunc(f32(f32(Math.sqrt(f32(a * f32(Math.sqrt(a))))) + rounding));
}
export function findMaxVal(groupLen: number, swbSize: number, scaled: Float32Array, off: number) {
  let maxval = 0;
  for (let w2 = 0; w2 < groupLen; w2++) for (let i = 0; i < swbSize; i++) { const v = scaled[off + w2 * 128 + i]!; if (v > maxval) maxval = v; }
  return maxval;
}
export function findMinBook(maxval: number, sf: number) {
  const q34 = pow34sf[200 - sf + 140 - 36]!;
  const qmaxval = Math.trunc(fma32(maxval, q34, C_QUANT));
  return qmaxval >= MAXVAL_CB.length ? 11 : MAXVAL_CB[qmaxval]!;
}
/** find_form_factor; the variance loop is vectorised (unfused) by the reference build. */
export function findFormFactor(groupLen: number, swbSize: number, thresh: number, scaled: Float32Array, off: number, nzslope: number) {
  const iswb = f32(1 / swbSize), iswbm1 = f32(1 / (swbSize - 1)), ethresh = thresh;
  let form = 0, weight = 0;
  for (let w2 = 0; w2 < groupLen; w2++) {
    let e = 0, e2 = 0, variance = 0, maxval = 0, nzl = 0;
    for (let i = 0; i < swbSize; i++) {
      let s = Math.abs(scaled[off + w2 * 128 + i]!);
      if (s > maxval) maxval = s;
      e = f32(e + s);
      s = f32(s * s);
      e2 = f32(e2 + s);
      if (s >= ethresh) nzl = f32(nzl + 1);
      else if (nzslope === 2) { const q = f32(s / ethresh); nzl = fma32(q, q, nzl); }
      else nzl = f32(nzl + expf(f32(logf(f32(s / ethresh)) * nzslope)));
    }
    if (e2 > thresh) {
      e = f32(e * iswb);
      const vec = swbSize - (swbSize & 3);
      for (let i = 0; i < swbSize; i++) {
        const d = f32(Math.abs(scaled[off + w2 * 128 + i]!) - e);
        variance = i < vec ? f32(variance + f32(d * d)) : fma32(d, d, variance);
      }
      variance = f32(Math.sqrt(f32(variance * iswbm1)));
      e2 = f32(e2 * iswb);
      const den = fma32(variance, 4, e);
      const frm = f32(e / (den > maxval ? maxval : den));
      form = f32(form + f32(f32(e2 * f32(Math.sqrt(frm))) / (nzl < 0.5 ? 0.5 : nzl)));
      weight = f32(weight + e2);
    }
  }
  return weight > 0 ? f32(form / weight) : 1;
}
const clipU8 = (v: number) => { const t = Math.trunc(v); return t < 0 ? 0 : t > 255 ? 255 : t; };
export function coef2minsf(coef: number) { return clipU8(f32(f32(f32(f32(Math.log2(coef)) * 4) - 69) + 140 - 36)); }
export function coef2maxsf(coef: number) { return clipU8(f32(f32(f32(f32(Math.log2(coef)) * 4) + 6) + 140 - 36)); }
export function quantArrayIdx(val: number, arr: Float32Array, num: number) {
  let index = 0, minErr = Infinity;
  for (let i = 0; i < num; i++) {
    const d = f32(val - arr[i]!), err = f32(d * d);
    if (err < minErr) { minErr = err; index = i; }
  }
  return index;
}
export function initNextbandMap(sce: Sce, nextband: Uint8Array) {
  let prevband = 0;
  for (let g = 0; g < 128; g++) nextband[g] = g;
  for (let w = 0; w < sce.ics.numWindows; w += sce.ics.groupLen[w]!)
    for (let g = 0; g < sce.ics.numSwb; g++)
      if (!sce.zeroes[w * 16 + g] && sce.bandType[w * 16 + g]! < RESERVED_BT) prevband = nextband[prevband] = w * 16 + g;
  nextband[prevband] = prevband;
}
export function sfdeltaCanRemoveBand(sce: Sce, nextband: Uint8Array, prevSf: number, band: number) {
  return prevSf >= 0 && sce.sfIdx[nextband[band]!]! >= prevSf - SCALE_MAX_DIFF && sce.sfIdx[nextband[band]!]! <= prevSf + SCALE_MAX_DIFF;
}
export function sfdeltaCanReplace(sce: Sce, nextband: Uint8Array, prevSf: number, newSf: number, band: number) {
  return newSf >= prevSf - SCALE_MAX_DIFF && newSf <= prevSf + SCALE_MAX_DIFF
    && sce.sfIdx[nextband[band]!]! >= newSf - SCALE_MAX_DIFF && sce.sfIdx[nextband[band]!]! <= newSf + SCALE_MAX_DIFF;
}
export function lcgRandom(previous: number) { return (Math.imul(previous, 1664525) + 1013904223) | 0; }
const log2i = (v: number) => 31 - Math.clz32(v);

/** Side outputs of the last quantizeAndEncodeBandCost call (C's *bits and *energy). */
export const qResult = {bits: 0, energy: 0};

/**
 * ff_quantize_and_encode_band_cost and the rtz variant used by quantize_and_encode_band.
 * `out` receives dequantised values when given; `pb` receives the Huffman codes when given.
 */
export function quantizeAndEncodeBandCost(s: EncContext, pb: BitWriter | null, input: Float32Array, inOff: number,
  out: Float32Array | null, outOff: number, scaled: Float32Array | null, scaledOff: number, size: number, scaleIdx: number,
  cb: number, lambda: number, uplim: number, rtz = false): number {
  const qIdx = 200 - scaleIdx + 140 - 36;
  const Q = pow2sf[qIdx]!, Q34 = pow34sf[qIdx]!, IQ = pow2sf[200 + scaleIdx - 140 + 36]!;
  const clippedEscape = f32(165140 * IQ);
  const rounding = cb === ESC_BT && rtz ? ROUND_TO_ZERO : ROUND_STANDARD;
  let cost = 0, qenergy = 0, resbits = 0;
  if (cb === 0 || cb === 13 || cb === 14 || cb === 15) {
    const vec = size - (size & 3);
    for (let i = 0; i < size; i++) { const v = input[inOff + i]!; cost = i < vec ? f32(cost + f32(v * v)) : fma32(v, v, cost); }
    qResult.bits = 0; qResult.energy = 0;
    if (out) for (let i = 0; i < size; i++) out[outOff + i] = 0;
    return f32(cost * lambda);
  }
  if (cb === 12) throw new Error('AAC codebook 12 does not exist');
  const unsigned = cb === 3 || cb === 4 || cb >= 7, pair = cb >= 5, esc = cb === ESC_BT, dim = pair ? 2 : 4;
  if (!scaled) { absPow34(s.scoefs, 0, input, inOff, size); scaled = s.scoefs; scaledOff = 0; }
  const maxval = CB_MAXVAL[cb]!, qc = s.qcoefs;
  for (let i = 0; i < size; i++) {
    let t = Math.trunc(Math.min(f32(f32(scaled[scaledOff + i]! * Q34) + rounding), maxval));
    if (!unsigned && input[inOff + i]! < 0) t = -t;
    qc[i] = t;
  }
  const off = unsigned ? 0 : maxval, range = CB_RANGE[cb]!;
  const bitsTab = spectralBits[cb - 1]!, codes = spectralCodes[cb - 1]!, vectors = codebookVectors[cb - 1]!;
  for (let i = 0; i < size; i += dim) {
    let curidx = 0;
    for (let j = 0; j < dim; j++) curidx = curidx * range + qc[i + j]! + off;
    let curbits = bitsTab[curidx]!, rd = 0;
    const vb = curidx * dim;
    if (unsigned) {
      for (let j = 0; j < dim; j++) {
        const v = input[inOff + i + j]!, t = Math.abs(v), vj = vectors[vb + j]!;
        let quantized: number;
        if (esc && vj === 64) {
          if (t >= clippedEscape) { quantized = clippedEscape; curbits += 21; }
          else {
            let c = quant(t, Q, rounding); c = c < 0 ? 0 : c > 8191 ? 8191 : c;
            quantized = f32(f32(c * f32(Math.cbrt(c))) * IQ);
            curbits += log2i(c) * 2 - 4 + 1;
          }
        } else quantized = f32(vj * IQ);
        const di = f32(t - quantized);
        if (out) out[outOff + i + j] = v >= 0 ? quantized : -quantized;
        if (vj !== 0) curbits++;
        qenergy = fma32(quantized, quantized, qenergy);
        rd = j === 0 ? f32(di * di) : fma32(di, di, rd);
      }
    } else {
      for (let j = 0; j < dim; j++) {
        const quantized = f32(vectors[vb + j]! * IQ);
        qenergy = fma32(quantized, quantized, qenergy);
        if (out) out[outOff + i + j] = quantized;
        const d = f32(input[inOff + i + j]! - quantized);
        rd = j === 0 ? f32(d * d) : fma32(d, d, rd);
      }
    }
    cost = f32(cost + fma32(rd, lambda, curbits));
    resbits += curbits;
    if (cost >= uplim) return uplim;
    if (pb) {
      pb.put(bitsTab[curidx]!, codes[curidx]!);
      if (unsigned) for (let j = 0; j < dim; j++) if (vectors[vb + j] !== 0) pb.put(1, input[inOff + i + j]! < 0 ? 1 : 0);
      if (esc) {
        for (let j = 0; j < 2; j++) {
          if (vectors[vb + j] === 64) {
            let coef = quant(Math.abs(input[inOff + i + j]!), Q, rounding);
            coef = coef < 16 ? 16 : coef > 8191 ? 8191 : coef;
            const len = log2i(coef);
            pb.put(len - 4 + 1, (1 << (len - 4 + 1)) - 2);
            pb.putSigned(len, coef);
          }
        }
      }
    }
  }
  qResult.bits = resbits; qResult.energy = qenergy;
  return cost;
}

export function quantizeBandCost(s: EncContext, input: Float32Array, inOff: number, scaled: Float32Array | null, scaledOff: number,
  size: number, scaleIdx: number, cb: number, lambda: number, uplim: number) {
  return quantizeAndEncodeBandCost(s, null, input, inOff, null, 0, scaled, scaledOff, size, scaleIdx, cb, lambda, uplim);
}
export function quantizeBandCostBits(s: EncContext, input: Float32Array, inOff: number, scaled: Float32Array | null, scaledOff: number,
  size: number, scaleIdx: number, cb: number, uplim: number) {
  quantizeAndEncodeBandCost(s, null, input, inOff, null, 0, scaled, scaledOff, size, scaleIdx, cb, 0, uplim);
  return qResult.bits;
}
export function cacheInit(s: EncContext) {
  s.cacheGeneration = (s.cacheGeneration + 1) & 0xffff;
  if (s.cacheGeneration === 0) { s.cacheGen.fill(0); s.cacheRd.fill(0); s.cacheEnergy.fill(0); s.cacheBits.fill(0); s.cacheCb.fill(0); s.cacheRtz.fill(0); s.cacheGeneration = 1; }
}
export function quantizeBandCostCached(s: EncContext, w: number, g: number, input: Float32Array, inOff: number, scaled: Float32Array, scaledOff: number,
  size: number, scaleIdx: number, cb: number, lambda: number, uplim: number, rtz: number) {
  const e = scaleIdx * 128 + w * 16 + g;
  if (s.cacheGen[e] !== s.cacheGeneration || s.cacheCb[e] !== cb || s.cacheRtz[e] !== rtz) {
    s.cacheRd[e] = quantizeBandCost(s, input, inOff, scaled, scaledOff, size, scaleIdx, cb, lambda, uplim);
    s.cacheBits[e] = qResult.bits; s.cacheEnergy[e] = qResult.energy;
    s.cacheCb[e] = cb; s.cacheRtz[e] = rtz; s.cacheGen[e] = s.cacheGeneration;
  }
  qResult.bits = s.cacheBits[e]!; qResult.energy = s.cacheEnergy[e]!;
  return s.cacheRd[e]!;
}
