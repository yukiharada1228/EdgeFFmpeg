// SPDX-License-Identifier: LGPL-2.1-or-later
// Intensity stereo decisions of pinned libavcodec/aacenc_is.c. See NOTICE-AAC-ENCODER.
import {f32, fma32} from './float32.js';
import {absPow34, findMaxVal, findMinBook, initNextbandMap, posPow34, quantizeBandCost, sfdeltaCanRemoveBand} from './quantize.js';
import type {Cpe, EncContext} from './types.js';
import {INTENSITY_BT, INTENSITY_BT2, NOISE_BT, RESERVED_BT} from './types.js';

interface IsError { pass: number; phase: number; error: number; ener01: number }

function isEncodingErr(s: EncContext, cpe: Cpe, start: number, w: number, g: number, ener0: number, ener1: number, ener01: number, phase: number): IsError {
  const sce0 = cpe.ch[0], sce1 = cpe.ch[1], L = sce0.coeffs, R = sce1.coeffs, sc = s.scoefs;
  const L34 = 0, R34 = 256, IS = 512, I34 = 768;
  let dist1 = 0, dist2 = 0;
  if (ener01 <= 0 || ener0 <= 0) return {pass: 0, phase: 0, error: 0, ener01: 0};
  const size = sce0.ics.swbSizes[g]!;
  for (let w2 = 0; w2 < sce0.ics.groupLen[w]!; w2++) {
    const bb = (w + w2) * 16 + g;
    const t0 = s.psy.ch[s.curChannel]!.threshold[bb]!, t1 = s.psy.ch[s.curChannel + 1]!.threshold[bb]!;
    const isSfIdx = Math.max(1, sce0.sfIdx[w * 16 + g]! - 4);
    const e01_34 = f32(phase * posPow34(f32(ener1 / ener0)));
    let specErr = 0;
    const minthr = Math.min(t0, t1), base = start + (w + w2) * 128;
    const scale = Math.sqrt(f32(ener0 / ener01));
    for (let i = 0; i < size; i++) sc[IS + i] = f32(fma32(phase, R[base + i]!, L[base + i]!) * scale);
    absPow34(sc, L34, L, base, size); absPow34(sc, R34, R, base, size); absPow34(sc, I34, sc, IS, size);
    const maxval = findMaxVal(1, size, sc, I34);
    const isBandType = findMinBook(maxval, isSfIdx);
    dist1 = f32(dist1 + quantizeBandCost(s, L, base, sc, L34, size, sce0.sfIdx[w * 16 + g]!, sce0.bandType[w * 16 + g]!, f32(s.lambda / t0), Infinity));
    dist1 = f32(dist1 + quantizeBandCost(s, R, base, sc, R34, sce1.ics.swbSizes[g]!, sce1.sfIdx[w * 16 + g]!, sce1.bandType[w * 16 + g]!, f32(s.lambda / t1), Infinity));
    dist2 = f32(dist2 + quantizeBandCost(s, sc, IS, sc, I34, size, isSfIdx, isBandType, f32(s.lambda / minthr), Infinity));
    for (let i = 0; i < size; i++) {
      const d = f32(sc[L34 + i]! - sc[I34 + i]!);
      specErr = fma32(d, d, specErr);
      const e = fma32(-sc[I34 + i]!, e01_34, sc[R34 + i]!);
      specErr = fma32(e, e, specErr);
    }
    specErr = f32(specErr * f32(s.lambda / minthr));
    dist2 = f32(dist2 + specErr);
  }
  return {pass: dist2 <= dist1 ? 1 : 0, phase, error: f32(dist2 - dist1), ener01};
}

export function searchForIs(s: EncContext, cpe: Cpe) {
  const sce0 = cpe.ch[0], sce1 = cpe.ch[1], ics = sce0.ics;
  let count = 0, prevSf1 = -1, prevBt = -1, prevIs = 0;
  const freqMult = f32(f32(s.sampleRate / f32(1024 / ics.numWindows)) / 2);
  const nb1 = new Uint8Array(128);
  if (!cpe.commonWindow) return;
  initNextbandMap(sce1, nb1);
  const limit = f32(6100 * f32(s.lambda / 170));
  for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!) {
    let start = 0;
    for (let g = 0; g < ics.numSwb; g++) {
      const b = w * 16 + g;
      if (f32(start * freqMult) > limit && sce0.bandType[b] !== NOISE_BT && !sce0.zeroes[b] && sce1.bandType[b] !== NOISE_BT && !sce1.zeroes[b]
        && sfdeltaCanRemoveBand(sce1, nb1, prevSf1, b)) {
        let ener0 = 0, ener1 = 0, ener01 = 0, ener01p = 0;
        for (let w2 = 0; w2 < ics.groupLen[w]!; w2++)
          for (let i = 0; i < ics.swbSizes[g]!; i++) {
            const c0 = sce0.coeffs[start + (w + w2) * 128 + i]!, c1 = sce1.coeffs[start + (w + w2) * 128 + i]!;
            ener0 = fma32(c0, c0, ener0);
            ener1 = fma32(c1, c1, ener1);
            const p = f32(c0 + c1), m = f32(c0 - c1);
            ener01 = fma32(p, p, ener01);
            ener01p = fma32(m, m, ener01p);
          }
        const e1 = isEncodingErr(s, cpe, start, w, g, ener0, ener1, ener01p, -1);
        const e2 = isEncodingErr(s, cpe, start, w, g, ener0, ener1, ener01, 1);
        const best = e1.pass && e1.error < e2.error ? e1 : e2;
        if (best.pass) {
          cpe.isMask[b] = 1; cpe.msMask[b] = 0;
          sce0.isEner[b] = f32(Math.sqrt(f32(ener0 / best.ener01)));
          sce1.isEner[b] = f32(ener0 / ener1);
          sce1.bandType[b] = best.phase > 0 ? INTENSITY_BT : INTENSITY_BT2;
          if (prevIs && prevBt !== sce1.bandType[b]) {
            cpe.msMask[b] = 1;
            sce1.bandType[b] = best.phase > 0 ? INTENSITY_BT2 : INTENSITY_BT;
          }
          prevBt = sce1.bandType[b]!;
          count++;
        }
      }
      if (!sce1.zeroes[b] && sce1.bandType[b]! < RESERVED_BT) prevSf1 = sce1.sfIdx[b]!;
      prevIs = cpe.isMask[b]!;
      start += ics.swbSizes[g]!;
    }
  }
  cpe.isMode = count ? 1 : 0;
}
