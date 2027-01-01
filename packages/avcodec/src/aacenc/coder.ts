// SPDX-License-Identifier: LGPL-2.1-or-later
// The default "twoloop" coder of pinned libavcodec/aaccoder.c, aaccoder_twoloop.h and
// aaccoder_trellis.h: scalefactor search, codebook trellis, PNS and mid/side decisions.
// See NOTICE-AAC-ENCODER.
import {f32, fma32, fma64} from './float32.js';
import {powf} from './libm.js';
import {aacCutoffFromBitrate as psyCutoffFromBitrate} from './psy.js';
import {absPow34, cacheInit, coef2minsf, findFormFactor, findMaxVal, findMinBook, initNextbandMap, lcgRandom, qResult,
  quantizeAndEncodeBandCost, quantizeBandCost, quantizeBandCostBits, quantizeBandCostCached, sfdeltaCanRemoveBand, sfdeltaCanReplace} from './quantize.js';
import {pow2sf, scalefactorBits} from './tables.js';
import type {Cpe, EncContext, Sce} from './types.js';
import {INTENSITY_BT, INTENSITY_BT2, NOISE_BT, RESERVED_BT, SCALE_DIFF_ZERO, SCALE_DIV_512, SCALE_MAX_DIFF, SCALE_MAX_POS, SCALE_ONE_POS, TYPE_CPE} from './types.js';

const NOISE_LOW_LIMIT = 4000;
const NOISE_SPREAD_THRESHOLD = f32(0.9), NOISE_LAMBDA_REPLACE = f32(1.948);
const clip = (v: number, lo: number, hi: number) => v < lo ? lo : v > hi ? hi : v;
const clipf = (v: number, lo: number, hi: number) => v < lo ? lo : v > hi ? hi : v;
const psyBand = (s: EncContext, ch: number) => s.psy.ch[ch]!;

function pnsBits(sce: Sce, w: number, g: number) {
  return (!g || !sce.zeroes[w * 16 + g - 1] || !sce.canPns[w * 16 + g - 1]) ? 9 : 5;
}

/** Bits per frame/channel used by the coders (double expression, truncated to int). */
function refBits(s: EncContext, lambda: number) {
  return Math.trunc(s.bitRate * 1024.0 / s.sampleRate / (s.qscale ? 2 : s.channels) * f32(lambda / 120));
}
function frameBitRate(s: EncContext, refbits: number) {
  return s.qscale ? Math.trunc(refbits * 1.5 * s.sampleRate / 1024) : Math.trunc(s.bitRate / s.channels);
}

export function searchForQuantizersTwoloop(s: EncContext, sce: Sce, lambda: number) {
  const ics = sce.ics, pb = psyBand(s, s.curChannel);
  let destbits = refBits(s, lambda);
  const refbits = destbits;
  let toomanybits: number, toofewbits: number;
  const nzs = new Int8Array(128), nextband = new Uint8Array(128), maxsf = new Int32Array(128), minsf = new Int32Array(128);
  const dists = new Float32Array(128), qenergies = new Float32Array(128), uplims = new Float32Array(128), euplims = new Float32Array(128), energies = new Float32Array(128);
  const maxvals = new Float32Array(128), spreadThrR = new Float32Array(128);
  let minSpreadThrR: number, maxSpreadThrR: number;
  let rdlambda = clipf(f32(240 / lambda), 0.0625, 16);
  const nzslope = 1.5, rdmin = 0.03125, rdmax = 1;
  let sfoffs = clipf(f32(f32(Math.log2(f32(120 / lambda))) * 4), -5, 10);
  let fflag: number, minscaler: number, nminscaler: number, its = 0, maxits = 30, allz = 0, tbits = 0, cutoff = 1024, prev: number;
  const zeroscale = lambda > 120 ? clipf(powf(f32(120 / lambda), 0.25), 0.0625, 1) : 1;
  if (s.psy.bitres.alloc >= 0) destbits = Math.trunc(s.psy.bitres.alloc * f32(lambda / (s.globalQuality ? s.globalQuality : 120)));
  if (s.qscale) {
    if (s.options.midSide && s.curType === TYPE_CPE) destbits *= 2;
    toomanybits = 5800; toofewbits = Math.trunc(destbits / 16);
    sfoffs = ics.numWindows - 1;
    rdlambda = f32(Math.sqrt(rdlambda));
    maxits *= 2;
  } else {
    toomanybits = destbits + Math.trunc(destbits / 8);
    toofewbits = destbits - Math.trunc(destbits / 8);
    sfoffs = 0;
    rdlambda = f32(Math.sqrt(rdlambda));
  }
  let pnsStartPos: number;
  {
    const wlen = 1024 / ics.numWindows;
    let fbr = frameBitRate(s, refbits);
    if (s.options.pns || s.options.intensityStereo) fbr = Math.trunc(f32(fbr * f32(1.15)));
    let bandwidth: number;
    if (s.cutoff > 0) bandwidth = s.cutoff;
    else { bandwidth = Math.max(3000, psyCutoffFromBitrate(fbr, 1, s.sampleRate)); s.psy.cutoff = bandwidth; }
    cutoff = Math.trunc(bandwidth * 2 * wlen / s.sampleRate);
    pnsStartPos = Math.trunc(NOISE_LOW_LIMIT * 2 * wlen / s.sampleRate);
  }
  destbits = Math.min(destbits, 5800); toomanybits = Math.min(toomanybits, 5800); toofewbits = Math.min(toofewbits, 5800);
  minSpreadThrR = -1; maxSpreadThrR = -1;
  for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!) {
    for (let g = 0, start = 0; g < ics.numSwb; start += ics.swbSizes[g++]!) {
      let nz = 0, uplim = 0, energy = 0, spread = 0;
      for (let w2 = 0; w2 < ics.groupLen[w]!; w2++) {
        const b = (w + w2) * 16 + g;
        if (start >= cutoff || pb.energy[b]! <= f32(pb.threshold[b]! * zeroscale) || pb.threshold[b] === 0) { sce.zeroes[b] = 1; continue; }
        nz = 1;
      }
      if (!nz) uplim = 0;
      else {
        nz = 0;
        for (let w2 = 0; w2 < ics.groupLen[w]!; w2++) {
          const b = (w + w2) * 16 + g;
          if (pb.energy[b]! <= f32(pb.threshold[b]! * zeroscale) || pb.threshold[b] === 0) continue;
          uplim = f32(uplim + pb.threshold[b]!); energy = f32(energy + pb.energy[b]!); spread = f32(spread + pb.spread[b]!); nz++;
        }
      }
      const i = w * 16 + g;
      uplims[i] = uplim; energies[i] = energy; nzs[i] = nz; sce.zeroes[i] = nz ? 0 : 1; allz |= nz;
      if (nz && sce.canPns[i]) {
        spreadThrR[i] = f32(f32(energy * nz) / f32(uplim * spread));
        if (minSpreadThrR < 0) minSpreadThrR = maxSpreadThrR = spreadThrR[i]!;
        else { minSpreadThrR = Math.min(minSpreadThrR, spreadThrR[i]!); maxSpreadThrR = Math.max(maxSpreadThrR, spreadThrR[i]!); }
      }
    }
  }
  minscaler = 65535;
  for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!)
    for (let g = 0; g < ics.numSwb; g++) {
      const i = w * 16 + g;
      if (sce.zeroes[i]) { sce.sfIdx[i] = SCALE_ONE_POS; continue; }
      const l2 = f32(Math.log2(f32(Math.max(f32(0.00125), uplims[i]!) / ics.swbSizes[g]!)));
      sce.sfIdx[i] = clip(Math.trunc(fma64(1.75, l2, SCALE_ONE_POS) + sfoffs), 60, SCALE_MAX_POS);
      minscaler = Math.min(minscaler, sce.sfIdx[i]!);
    }
  minscaler = clip(minscaler, SCALE_ONE_POS - SCALE_DIV_512, SCALE_MAX_POS - SCALE_DIV_512);
  for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!)
    for (let g = 0; g < ics.numSwb; g++)
      if (!sce.zeroes[w * 16 + g]) sce.sfIdx[w * 16 + g] = clip(sce.sfIdx[w * 16 + g]!, minscaler, minscaler + SCALE_MAX_DIFF - 1);
  if (!allz) return;
  absPow34(s.scoefs, 0, sce.coeffs, 0, 1024);
  cacheInit(s);
  for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!) {
    let start = w * 128;
    for (let g = 0; g < ics.numSwb; g++) {
      const i = w * 16 + g;
      maxvals[i] = findMaxVal(ics.groupLen[w]!, ics.swbSizes[g]!, s.scoefs, start);
      if (maxvals[i]! > 0) {
        const m = coef2minsf(maxvals[i]!);
        for (let w2 = 0; w2 < ics.groupLen[w]!; w2++) minsf[(w + w2) * 16 + g] = m;
      }
      start += ics.swbSizes[g]!;
    }
  }
  euplims.set(uplims);
  for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!) {
    const dePsy = ics.numWindows > 1 ? f32(8 / ics.groupLen[w]!) : 1;
    let start = w * 128;
    for (let g = 0; g < ics.numSwb; g++) {
      if (nzs[g]! > 0) {
        const i = w * 16 + g;
        const cf0 = clipf(f32(start / f32(cutoff * f32(0.75))), 1, 2), cleanup = f32(cf0 * cf0);
        let e2u = findFormFactor(ics.groupLen[w]!, ics.swbSizes[g]!, f32(uplims[i]! / f32(nzs[g]! * ics.swbSizes[w]!)), sce.coeffs, start, f32(nzslope * cleanup));
        e2u = f32(e2u * dePsy);
        if (!s.qscale) e2u = f32(Math.sqrt(e2u));
        e2u = Math.max(0.015625, Math.min(1, e2u));
        uplims[i] = f32(uplims[i]! * f32(clipf(f32(rdlambda * e2u), rdmin, rdmax) * ics.groupLen[w]!));
        e2u = findFormFactor(ics.groupLen[w]!, ics.swbSizes[g]!, f32(uplims[i]! / f32(nzs[g]! * ics.swbSizes[w]!)), sce.coeffs, start, 2);
        e2u = f32(e2u * dePsy);
        if (!s.qscale) e2u = f32(Math.sqrt(e2u));
        e2u = Math.max(0.015625, Math.min(1, e2u));
        euplims[i] = f32(euplims[i]! * clipf(f32(f32(rdlambda * e2u) * ics.groupLen[w]!), 0.5, 1));
      }
      start += ics.swbSizes[g]!;
    }
  }
  maxsf.fill(SCALE_MAX_POS);
  const bandCost = (w: number, g: number, start: number, sf: number, cb: number) => {
    let dist = 0, bits = 0, qenergy = 0;
    for (let w2 = 0; w2 < ics.groupLen[w]!; w2++) {
      dist = f32(dist + quantizeBandCostCached(s, w + w2, g, sce.coeffs, start + w2 * 128, s.scoefs, start + w2 * 128, ics.swbSizes[g]!, sf, cb, 1, Infinity, 0));
      bits += qResult.bits; qenergy = f32(qenergy + qResult.energy);
    }
    return {dist, bits, qenergy};
  };
  const recompute = () => {
    prev = -1; tbits = 0;
    for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!) {
      let start = w * 128;
      for (let g = 0; g < ics.numSwb; g++) {
        const i = w * 16 + g;
        if (sce.zeroes[i] || sce.sfIdx[i]! >= 218) {
          start += ics.swbSizes[g]!;
          if (sce.canPns[i]) tbits += pnsBits(sce, w, g);
          continue;
        }
        const cb = findMinBook(maxvals[i]!, sce.sfIdx[i]!);
        const r = bandCost(w, g, start, sce.sfIdx[i]!, cb);
        let bits = r.bits;
        dists[i] = f32(r.dist - bits);
        qenergies[i] = r.qenergy;
        if (prev !== -1) bits += scalefactorBits[clip(sce.sfIdx[i]! - prev + SCALE_DIFF_ZERO, 0, 2 * SCALE_MAX_DIFF)]!;
        tbits += bits;
        start += ics.swbSizes[g]!;
        prev = sce.sfIdx[i]!;
      }
    }
  };
  do {
    let overdist: number, recomprd: number;
    let qstep = its ? 1 : 32;
    do {
      let changed = 0;
      recomprd = 0;
      recompute();
      if (tbits > toomanybits) {
        recomprd = 1;
        for (let i = 0; i < 128; i++) {
          if (sce.sfIdx[i]! < SCALE_MAX_POS - SCALE_DIV_512) {
            const maxsfI = tbits > 5800 ? SCALE_MAX_POS : maxsf[i]!;
            const newSf = Math.min(maxsfI, sce.sfIdx[i]! + qstep);
            if (newSf !== sce.sfIdx[i]) { sce.sfIdx[i] = newSf; changed = 1; }
          }
        }
      } else if (tbits < toofewbits) {
        recomprd = 1;
        for (let i = 0; i < 128; i++) {
          if (sce.sfIdx[i]! > SCALE_ONE_POS) {
            const newSf = Math.max(minsf[i]!, SCALE_ONE_POS, sce.sfIdx[i]! - qstep);
            if (newSf !== sce.sfIdx[i]) { sce.sfIdx[i] = newSf; changed = 1; }
          }
        }
      }
      qstep >>= 1;
      if (!qstep && tbits > toomanybits && sce.sfIdx[0]! < 217 && changed) qstep = 1;
    } while (qstep);
    overdist = 1;
    fflag = tbits < toofewbits ? 1 : 0;
    for (let i = 0; i < 2 && (overdist || recomprd); ++i) {
      if (recomprd) recompute();
      if (!i && s.options.pns && its > maxits / 2 && tbits > toofewbits) {
        let maxoverdist = 0;
        const ovrfactor = f32(1 + f32(f32((maxits - its) * 16) / maxits));
        overdist = recomprd = 0;
        for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!)
          for (let g = 0, start = 0; g < ics.numSwb; start += ics.swbSizes[g++]!) {
            const b = w * 16 + g;
            if (!sce.zeroes[b] && sce.sfIdx[b]! > SCALE_ONE_POS && dists[b]! > f32(uplims[b]! * ovrfactor)) {
              const ovrdist = f32(dists[b]! / Math.max(uplims[b]!, euplims[b]!));
              maxoverdist = Math.max(maxoverdist, ovrdist);
              overdist++;
            }
          }
        if (overdist) {
          let minspread = maxSpreadThrR, maxspread = minSpreadThrR, zeroable = 0, zeroed = 0;
          for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!)
            for (let g = 0, start = 0; g < ics.numSwb; start += ics.swbSizes[g++]!) {
              const b = w * 16 + g;
              if (start >= pnsStartPos && !sce.zeroes[b] && sce.canPns[b]) {
                minspread = Math.min(minspread, spreadThrR[b]!); maxspread = Math.max(maxspread, spreadThrR[b]!); zeroable++;
              }
            }
          let zspread = fma32(f32(maxspread - minspread), f32(0.0125), minspread);
          const mix = f32(fma32(toomanybits - tbits, minSpreadThrR, f32((tbits - toofewbits) * maxSpreadThrR)) / (toomanybits - toofewbits + 1));
          zspread = Math.min(f32(minSpreadThrR * 8), zspread, mix);
          const maxzeroed = Math.min(zeroable, Math.max(1, Math.trunc((zeroable * its + maxits - 1) / (2 * maxits))));
          for (let zloop = 0; zloop < 2; zloop++) {
            const loopovr = zloop ? 1 : ovrfactor, loopminsf = zloop ? SCALE_ONE_POS - SCALE_DIV_512 : SCALE_ONE_POS;
            for (let g = ics.numSwb - 1; g > 0 && zeroed < maxzeroed; g--) {
              if (ics.swbOffset[g]! < pnsStartPos) continue;
              for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!) {
                const b = w * 16 + g;
                if (!sce.zeroes[b] && sce.canPns[b] && spreadThrR[b]! <= zspread && sce.sfIdx[b]! > loopminsf) {
                  let mcb = 0;
                  if (dists[b]! > f32(loopovr * uplims[b]!) || !(mcb = findMinBook(maxvals[b]!, sce.sfIdx[b]!))
                    || (mcb <= 1 && dists[b]! > Math.min(uplims[b]!, euplims[b]!))) {
                    sce.zeroes[b] = 1; sce.bandType[b] = 0; zeroed++;
                  }
                }
              }
            }
          }
          if (zeroed) recomprd = fflag = 1;
        } else overdist = 0;
      }
    }
    minscaler = SCALE_MAX_POS;
    for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!)
      for (let g = 0; g < ics.numSwb; g++) if (!sce.zeroes[w * 16 + g]) minscaler = Math.min(minscaler, sce.sfIdx[w * 16 + g]!);
    minscaler = nminscaler = clip(minscaler, SCALE_ONE_POS - SCALE_DIV_512, SCALE_MAX_POS - SCALE_DIV_512);
    prev = -1;
    for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!) {
      const depth = its > maxits / 2 ? (its > Math.trunc(maxits * 2 / 3) ? 1 : 3) : 10;
      const edepth = depth + 2;
      let uplmax = f32(f32(its / f32(maxits * 0.25)) + 1);
      uplmax = f32(uplmax * (tbits > destbits ? Math.min(2, f32(tbits / f32(Math.max(1, destbits)))) : 1));
      let start = w * 128;
      for (let g = 0; g < ics.numSwb; g++) {
        const b = w * 16 + g, prevsc = sce.sfIdx[b]!;
        if (prev < 0 && !sce.zeroes[b]) prev = sce.sfIdx[0]!;
        if (!sce.zeroes[b]) {
          const cmb = findMinBook(maxvals[b]!, sce.sfIdx[b]!);
          const mindeltasf = Math.max(0, prev - SCALE_MAX_DIFF), maxdeltasf = Math.min(SCALE_MAX_POS - SCALE_DIV_512, prev + SCALE_MAX_DIFF);
          if ((!cmb || dists[b]! > uplims[b]!) && sce.sfIdx[b]! > Math.max(mindeltasf, minsf[b]!)) {
            for (let i = 0; i < edepth && sce.sfIdx[b]! > mindeltasf; ++i) {
              const mb = findMinBook(maxvals[b]!, sce.sfIdx[b]! - 1);
              const cb = findMinBook(maxvals[b]!, sce.sfIdx[b]!);
              if (!cb) maxsf[b] = Math.min(sce.sfIdx[b]! - 1, maxsf[b]!);
              else if (i >= depth && dists[b]! < euplims[b]!) break;
              if (!g && ics.numWindows > 1 && dists[b]! >= euplims[b]!) maxsf[b] = Math.min(sce.sfIdx[b]!, maxsf[b]!);
              const r = bandCost(w, g, start, sce.sfIdx[b]! - 1, cb);
              sce.sfIdx[b]!--;
              dists[b] = f32(r.dist - r.bits);
              qenergies[b] = r.qenergy;
              if (mb && (sce.sfIdx[b]! < mindeltasf || ((dists[b]! < Math.min(f32(uplmax * uplims[b]!), euplims[b]!))
                && (Math.abs(f32(qenergies[b]! - energies[b]!)) < euplims[b]!)))) break;
            }
          } else if (tbits > toofewbits && sce.sfIdx[b]! < Math.min(maxdeltasf, maxsf[b]!)
            && (dists[b]! < Math.min(euplims[b]!, uplims[b]!))
            && (Math.abs(f32(qenergies[b]! - energies[b]!)) < euplims[b]!)) {
            for (let i = 0; i < depth && sce.sfIdx[b]! < maxdeltasf; ++i) {
              const cb = findMinBook(maxvals[b]!, sce.sfIdx[b]! + 1);
              if (cb > 0) {
                const r = bandCost(w, g, start, sce.sfIdx[b]! + 1, cb);
                const dist = f32(r.dist - r.bits);
                if (dist < Math.min(euplims[b]!, uplims[b]!)) { sce.sfIdx[b]!++; dists[b] = dist; qenergies[b] = r.qenergy; }
                else break;
              } else { maxsf[b] = Math.min(sce.sfIdx[b]!, maxsf[b]!); break; }
            }
          }
          prev = sce.sfIdx[b] = clip(sce.sfIdx[b]!, mindeltasf, maxdeltasf);
          if (sce.sfIdx[b] !== prevsc) fflag = 1;
          nminscaler = Math.min(nminscaler, sce.sfIdx[b]!);
          sce.bandType[b] = findMinBook(maxvals[b]!, sce.sfIdx[b]!);
        }
        start += ics.swbSizes[g]!;
      }
    }
    prev = -1;
    for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!)
      for (let g = 0; g < ics.numSwb; g++) {
        const b = w * 16 + g;
        if (!sce.zeroes[b]) {
          const prevsf = sce.sfIdx[b]!;
          if (prev < 0) prev = prevsf;
          sce.sfIdx[b] = clip(sce.sfIdx[b]!, prev - SCALE_MAX_DIFF, prev + SCALE_MAX_DIFF);
          sce.bandType[b] = findMinBook(maxvals[b]!, sce.sfIdx[b]!);
          prev = sce.sfIdx[b]!;
          if (!fflag && prevsf !== sce.sfIdx[b]) fflag = 1;
        }
      }
    its++;
  } while (fflag && its < maxits);
  initNextbandMap(sce, nextband);
  prev = -1;
  for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!)
    for (let g = 0; g < ics.numSwb; g++) {
      const b = w * 16 + g;
      if (!sce.zeroes[b]) {
        sce.bandType[b] = findMinBook(maxvals[b]!, sce.sfIdx[b]!);
        if (sce.bandType[b]! <= 0) {
          if (!sfdeltaCanRemoveBand(sce, nextband, prev, b)) sce.bandType[b] = 1;
          else { sce.zeroes[b] = 1; sce.bandType[b] = 0; }
        }
      } else sce.bandType[b] = 0;
      if (!sce.zeroes[b]) {
        if (prev === -1 && sce.zeroes[0]) sce.sfIdx[0] = sce.sfIdx[b]!;
        prev = sce.sfIdx[b]!;
      }
    }
}

const RUN_BITS_LONG = [5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 10,
  10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 15];
const RUN_BITS_SHORT = [3, 3, 3, 3, 3, 3, 3, 6, 6, 6, 6, 6, 6, 6, 6, 9];
const CB_OUT_MAP = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 15];
const CB_IN_MAP = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0, 12, 13, 14];
const CB_TOT_ALL = 15;

/** codebook_trellis_rate (encode_window_bands_info). */
export function codebookTrellisRate(s: EncContext, sce: Sce, win: number, groupLen: number) {
  const ics = sce.ics, maxSfb = ics.maxSfb, runBits = ics.numWindows === 1 ? 5 : 3, runEsc = (1 << runBits) - 1;
  const rvb = ics.numWindows === 8 ? RUN_BITS_SHORT : RUN_BITS_LONG;
  const cost = new Float32Array(121 * CB_TOT_ALL), prevIdx = new Int32Array(121 * CB_TOT_ALL), run = new Int32Array(121 * CB_TOT_ALL);
  let nextMinbits = Infinity, nextMincb = 0;
  absPow34(s.scoefs, 0, sce.coeffs, 0, 1024);
  let start = win * 128;
  for (let cb = 0; cb < CB_TOT_ALL; cb++) { cost[cb] = runBits + 4; prevIdx[cb] = -1; run[cb] = 0; }
  for (let swb = 0; swb < maxSfb; swb++) {
    const size = ics.swbSizes[swb]!, p = swb * CB_TOT_ALL, n = (swb + 1) * CB_TOT_ALL;
    if (sce.zeroes[win * 16 + swb]) {
      let stay = cost[p]!;
      const getHere = f32(f32(nextMinbits + runBits) + 4);
      if (rvb[run[p]!] !== rvb[run[p]! + 1]) stay = f32(stay + runBits);
      if (getHere < stay) { prevIdx[n] = nextMincb; cost[n] = getHere; run[n] = 1; }
      else { prevIdx[n] = 0; cost[n] = stay; run[n] = run[p]! + 1; }
      nextMinbits = cost[n]!; nextMincb = 0;
      for (let cb = 1; cb < CB_TOT_ALL; cb++) { cost[n + cb] = 61450; prevIdx[n + cb] = -1; run[n + cb] = 0; }
    } else {
      const minbits = nextMinbits, mincb = nextMincb;
      const startcb = CB_IN_MAP[sce.bandType[win * 16 + swb]!]!;
      nextMinbits = Infinity; nextMincb = 0;
      for (let cb = 0; cb < startcb; cb++) { cost[n + cb] = 61450; prevIdx[n + cb] = -1; run[n + cb] = 0; }
      for (let cb = startcb; cb < CB_TOT_ALL; cb++) {
        if (cb >= 12 && sce.bandType[win * 16 + swb] !== CB_OUT_MAP[cb]) { cost[n + cb] = 61450; prevIdx[n + cb] = -1; run[n + cb] = 0; continue; }
        let bits = 0;
        for (let w = 0; w < groupLen; w++)
          bits = f32(bits + quantizeBandCostBits(s, sce.coeffs, start + w * 128, s.scoefs, start + w * 128, size, sce.sfIdx[win * 16 + swb]!, CB_OUT_MAP[cb]!, Infinity));
        let stay = f32(cost[p + cb]! + bits);
        const getHere = f32(f32(f32(minbits + bits) + runBits) + 4);
        if (rvb[run[p + cb]!] !== rvb[run[p + cb]! + 1]) stay = f32(stay + runBits);
        if (getHere < stay) { prevIdx[n + cb] = mincb; cost[n + cb] = getHere; run[n + cb] = 1; }
        else { prevIdx[n + cb] = cb; cost[n + cb] = stay; run[n + cb] = run[p + cb]! + 1; }
        if (cost[n + cb]! < nextMinbits) { nextMinbits = cost[n + cb]!; nextMincb = cb; }
      }
    }
    start += ics.swbSizes[swb]!;
  }
  const stackrun: number[] = [], stackcb: number[] = [];
  let idx = 0;
  for (let cb = 1; cb < CB_TOT_ALL; cb++) if (cost[maxSfb * CB_TOT_ALL + cb]! < cost[maxSfb * CB_TOT_ALL + idx]!) idx = cb;
  let ppos = maxSfb;
  while (ppos > 0) {
    const cb = idx, r = run[ppos * CB_TOT_ALL + cb]!;
    stackrun.push(r); stackcb.push(cb);
    idx = prevIdx[(ppos - r + 1) * CB_TOT_ALL + cb]!;
    ppos -= r;
  }
  start = 0;
  for (let i = stackrun.length - 1; i >= 0; i--) {
    const cb = CB_OUT_MAP[stackcb[i]!]!;
    s.pb.put(4, cb);
    let count = stackrun[i]!;
    sce.zeroes.fill(cb ? 0 : 1, win * 16 + start, win * 16 + start + count);
    for (let j = 0; j < count; j++) { sce.bandType[win * 16 + start] = cb; start++; }
    while (count >= runEsc) { s.pb.put(runBits, runEsc); count -= runEsc; }
    s.pb.put(runBits, count);
  }
}

export function quantizeAndEncodeBand(s: EncContext, input: Float32Array, inOff: number, size: number, scaleIdx: number, cb: number, lambda: number, rtz: number) {
  quantizeAndEncodeBandCost(s, s.pb, input, inOff, null, 0, null, 0, size, scaleIdx, cb, lambda, Infinity, rtz !== 0);
}

export function setSpecialBandScalefactors(sce: Sce) {
  const ics = sce.ics;
  let prevscalerN = -255, prevscalerI = 0, bands = 0;
  for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!)
    for (let g = 0; g < ics.numSwb; g++) {
      const b = w * 16 + g;
      if (sce.zeroes[b]) continue;
      if (sce.bandType[b] === INTENSITY_BT || sce.bandType[b] === INTENSITY_BT2) {
        sce.sfIdx[b] = clip(Math.trunc(roundf(f32(f32(Math.log2(sce.isEner[b]!)) * 2))), -155, 100); bands++;
      } else if (sce.bandType[b] === NOISE_BT) {
        sce.sfIdx[b] = clip(Math.trunc(f32(3 + Math.ceil(f32(f32(Math.log2(sce.pnsEner[b]!)) * 2)))), -100, 155);
        if (prevscalerN === -255) prevscalerN = sce.sfIdx[b]!;
        bands++;
      }
    }
  if (!bands) return;
  for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!)
    for (let g = 0; g < ics.numSwb; g++) {
      const b = w * 16 + g;
      if (sce.zeroes[b]) continue;
      if (sce.bandType[b] === INTENSITY_BT || sce.bandType[b] === INTENSITY_BT2)
        sce.sfIdx[b] = prevscalerI = clip(sce.sfIdx[b]!, prevscalerI - SCALE_MAX_DIFF, prevscalerI + SCALE_MAX_DIFF);
      else if (sce.bandType[b] === NOISE_BT)
        sce.sfIdx[b] = prevscalerN = clip(sce.sfIdx[b]!, prevscalerN - SCALE_MAX_DIFF, prevscalerN + SCALE_MAX_DIFF);
    }
}
/** C roundf: half away from zero. */
export function roundf(x: number) { return x < 0 ? -Math.round(-x) : Math.round(x); }

function pnsCutoff(s: EncContext, wlen: number) {
  const refbits = refBits(s, s.lambda);
  let fbr = frameBitRate(s, refbits);
  fbr = Math.trunc(f32(fbr * f32(1.15)));
  const bandwidth = s.cutoff > 0 ? s.cutoff : Math.max(3000, psyCutoffFromBitrate(fbr, 1, s.sampleRate));
  return Math.trunc(bandwidth * 2 * wlen / s.sampleRate);
}

export function searchForPns(s: EncContext, sce: Sce) {
  const ics = sce.ics, pb = psyBand(s, s.curChannel);
  const wlen = 1024 / ics.numWindows, lambda = s.lambda;
  const PNS = s.scoefs, PNS34 = 128, NOR34 = 3 * 128;
  const nextband = new Uint8Array(128);
  const freqMult = f32(f32(s.sampleRate * 0.5) / wlen);
  const thrMult = f32(NOISE_LAMBDA_REPLACE * f32(100 / lambda));
  const spreadThreshold = Math.min(0.75, f32(NOISE_SPREAD_THRESHOLD * Math.max(0.5, f32(lambda / 100))));
  const distBias = clipf(f32(f32(480) / lambda), 0.25, 4);
  const pnsTransientEnergyR = Math.min(f32(0.7), f32(lambda / 140));
  let prev = -1000, prevSf = -1;
  const cutoff = pnsCutoff(s, wlen);
  sce.bandAlt.set(sce.bandType);
  initNextbandMap(sce, nextband);
  for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!) {
    const wstart = w * 128;
    for (let g = 0; g < ics.numSwb; g++) {
      const b = w * 16 + g;
      let dist1 = 0, dist2 = 0, pnsEnergy = 0, sfbEnergy = 0, threshold = 0, spread = 2, minEnergy = -1, maxEnergy = 0;
      const start = wstart + ics.swbOffset[g]!;
      const freq = f32((start - wstart) * freqMult);
      const freqBoost = Math.max(f32(f32(f32(0.88) * freq) / NOISE_LOW_LIMIT), 1);
      if (freq < NOISE_LOW_LIMIT || (start - wstart) >= cutoff) { if (!sce.zeroes[b]) prevSf = sce.sfIdx[b]!; continue; }
      for (let w2 = 0; w2 < ics.groupLen[w]!; w2++) {
        const bb = (w + w2) * 16 + g;
        sfbEnergy = f32(sfbEnergy + pb.energy[bb]!);
        spread = Math.min(spread, pb.spread[bb]!);
        threshold = f32(threshold + pb.threshold[bb]!);
        if (!w2) minEnergy = maxEnergy = pb.energy[bb]!;
        else { minEnergy = Math.min(minEnergy, pb.energy[bb]!); maxEnergy = Math.max(maxEnergy, pb.energy[bb]!); }
      }
      const distThresh = f32(clipf(f32(f32(2.5 * NOISE_LOW_LIMIT) / freq), 0.5, 2.5) * distBias);
      if ((!sce.zeroes[b] && !sfdeltaCanRemoveBand(sce, nextband, prevSf, b)) ||
        ((sce.zeroes[b] || !sce.bandAlt[b]) && sfbEnergy < f32(threshold * f32(Math.sqrt(f32(1 / freqBoost))))) || spread < spreadThreshold ||
        (!sce.zeroes[b] && sce.bandAlt[b] && sfbEnergy > f32(f32(threshold * thrMult) * freqBoost)) ||
        minEnergy < f32(pnsTransientEnergyR * maxEnergy)) {
        sce.pnsEner[b] = sfbEnergy;
        if (!sce.zeroes[b]) prevSf = sce.sfIdx[b]!;
        continue;
      }
      const pnsTgtEnergy = f32(sfbEnergy * Math.min(1, f32(spread * spread)));
      const noiseSfi = clip(Math.trunc(roundf(f32(f32(Math.log2(pnsTgtEnergy)) * 2))), -100, 155);
      const noiseAmp = -pow2sf[noiseSfi + 200]!;
      if (prev !== -1000) {
        const d = noiseSfi - prev + SCALE_DIFF_ZERO;
        if (d < 0 || d > 2 * SCALE_MAX_DIFF) { if (!sce.zeroes[b]) prevSf = sce.sfIdx[b]!; continue; }
      }
      for (let w2 = 0; w2 < ics.groupLen[w]!; w2++) {
        const startC = (w + w2) * 128 + ics.swbOffset[g]!, bb = (w + w2) * 16 + g, sz = ics.swbSizes[g]!;
        for (let i = 0; i < sz; i++) { s.randomState = lcgRandom(s.randomState); PNS[i] = f32(s.randomState); }
        const bandEnergy = scalarproduct(PNS, 0, PNS, 0, sz);
        const scale = f32(noiseAmp / f32(Math.sqrt(bandEnergy)));
        for (let i = 0; i < sz; i++) PNS[i] = f32(PNS[i]! * scale);
        pnsEnergy = f32(pnsEnergy + scalarproduct(PNS, 0, PNS, 0, sz));
        absPow34(s.scoefs, NOR34, sce.coeffs, startC, sz);
        absPow34(s.scoefs, PNS34, PNS, 0, sz);
        dist1 = f32(dist1 + quantizeBandCost(s, sce.coeffs, startC, s.scoefs, NOR34, sz, sce.sfIdx[bb]!, sce.bandAlt[bb]!, f32(lambda / pb.threshold[bb]!), Infinity));
        dist2 = f32(dist2 + f32(f32(f32(f32(pb.energy[bb]! / f32(pb.spread[bb]! * pb.spread[bb]!)) * lambda) * distThresh) / pb.threshold[bb]!));
      }
      dist2 = f32(dist2 + (g && sce.bandType[b - 1] === NOISE_BT ? 5 : 9));
      const energyRatio = f32(pnsTgtEnergy / pnsEnergy);
      sce.pnsEner[b] = f32(energyRatio * pnsTgtEnergy);
      if (sce.zeroes[b] || !sce.bandAlt[b] || (energyRatio > f32(0.85) && energyRatio < f32(1.25) && dist2 < dist1)) {
        sce.bandType[b] = NOISE_BT; sce.zeroes[b] = 0; prev = noiseSfi;
      } else if (!sce.zeroes[b]) prevSf = sce.sfIdx[b]!;
    }
  }
}

/** ff_scalarproduct_float_neon: four 4-lane fused accumulators. */
export function scalarproduct(a: Float32Array, ao: number, b: Float32Array, bo: number, len: number) {
  const acc = new Float32Array(16);
  let i = 0;
  for (; i + 16 <= len; i += 16) for (let k = 0; k < 16; k++) acc[k] = fma32(a[ao + i + k]!, b[bo + i + k]!, acc[k]!);
  for (; i < len; i += 4) for (let k = 0; k < 4; k++) acc[k] = fma32(a[ao + i + k]!, b[bo + i + k]!, acc[k]!);
  const v = [0, 1, 2, 3].map(k => f32(f32(acc[k]! + acc[4 + k]!) + f32(acc[8 + k]! + acc[12 + k]!)));
  return f32(f32(v[0]! + v[1]!) + f32(v[2]! + v[3]!));
}

export function markPns(s: EncContext, sce: Sce) {
  const ics = sce.ics, pb = psyBand(s, s.curChannel);
  const wlen = 1024 / ics.numWindows, lambda = s.lambda;
  const freqMult = f32(f32(s.sampleRate * 0.5) / wlen);
  const spreadThreshold = Math.min(0.75, f32(NOISE_SPREAD_THRESHOLD * Math.max(0.5, f32(lambda / 100))));
  const pnsTransientEnergyR = Math.min(f32(0.7), f32(lambda / 140));
  const cutoff = pnsCutoff(s, wlen);
  sce.bandAlt.set(sce.bandType);
  for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!)
    for (let g = 0; g < ics.numSwb; g++) {
      const b = w * 16 + g;
      let sfbEnergy = 0, threshold = 0, spread = 2, minEnergy = -1, maxEnergy = 0;
      const start = ics.swbOffset[g]!, freq = f32(start * freqMult);
      const freqBoost = Math.max(f32(f32(f32(0.88) * freq) / NOISE_LOW_LIMIT), 1);
      if (freq < NOISE_LOW_LIMIT || start >= cutoff) { sce.canPns[b] = 0; continue; }
      for (let w2 = 0; w2 < ics.groupLen[w]!; w2++) {
        const bb = (w + w2) * 16 + g;
        sfbEnergy = f32(sfbEnergy + pb.energy[bb]!);
        spread = Math.min(spread, pb.spread[bb]!);
        threshold = f32(threshold + pb.threshold[bb]!);
        if (!w2) minEnergy = maxEnergy = pb.energy[bb]!;
        else { minEnergy = Math.min(minEnergy, pb.energy[bb]!); maxEnergy = Math.max(maxEnergy, pb.energy[bb]!); }
      }
      sce.pnsEner[b] = sfbEnergy;
      sce.canPns[b] = (sfbEnergy < f32(threshold * f32(Math.sqrt(f32(1.5 / freqBoost)))) || spread < spreadThreshold || minEnergy < f32(pnsTransientEnergyR * maxEnergy)) ? 0 : 1;
    }
}

function bval2bmax(b: number) { return f32(f32(0.001) + f32(f32(f32(0.0035) * f32(b * f32(b * b))) / f32(15.5 * 15.5 * 15.5))); }

export function searchForMs(s: EncContext, cpe: Cpe) {
  const M = 0, S = 128, L34 = 256, R34 = 384, M34 = 512, S34 = 640, sc = s.scoefs;
  const lambda = s.lambda, mslambda = Math.min(1, f32(lambda / 120));
  const sce0 = cpe.ch[0], sce1 = cpe.ch[1];
  if (!cpe.commonWindow) return;
  const nb0 = new Uint8Array(128), nb1 = new Uint8Array(128);
  initNextbandMap(sce0, nb0); initNextbandMap(sce1, nb1);
  let prevMid = sce0.sfIdx[0]!, prevSide = sce1.sfIdx[0]!;
  const ics = sce0.ics;
  const fillMS = (base: number, size: number) => {
    for (let i = 0; i < size; i++) {
      sc[M + i] = f32(f32(sce0.coeffs[base + i]! + sce1.coeffs[base + i]!) * 0.5);
      sc[S + i] = f32(sc[M + i]! - sce1.coeffs[base + i]!);
    }
  };
  for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!) {
    let start = 0;
    for (let g = 0; g < ics.numSwb; g++) {
      const b = w * 16 + g, size = ics.swbSizes[g]!;
      const bmax = f32(bval2bmax(f32(f32(g * 17) / ics.numSwb)) / f32(0.0045));
      if (!cpe.isMask[b]) cpe.msMask[b] = 0;
      if (!sce0.zeroes[b] && !sce1.zeroes[b] && !cpe.isMask[b]) {
        let Mmax = 0, Smax = 0;
        for (let w2 = 0; w2 < ics.groupLen[w]!; w2++) {
          fillMS(start + (w + w2) * 128, size);
          absPow34(sc, M34, sc, M, size); absPow34(sc, S34, sc, S, size);
          for (let i = 0; i < size; i++) { Mmax = Math.max(Mmax, sc[M34 + i]!); Smax = Math.max(Smax, sc[S34 + i]!); }
        }
        for (let boost = 0; boost < 4; boost++) {
          let dist1 = 0, dist2 = 0, B0 = 0, B1 = 0;
          const minidx = Math.min(sce0.sfIdx[b]!, sce1.sfIdx[b]!);
          const mididx = clip(minidx, 0, SCALE_MAX_POS - SCALE_DIV_512), sididx = clip(minidx - boost * 3, 0, SCALE_MAX_POS - SCALE_DIV_512);
          if (sce0.bandType[b] !== NOISE_BT && sce1.bandType[b] !== NOISE_BT
            && (!sfdeltaCanReplace(sce0, nb0, prevMid, mididx, b) || !sfdeltaCanReplace(sce1, nb1, prevSide, sididx, b))) continue;
          const midcb = Math.max(1, findMinBook(Mmax, mididx)), sidcb = Math.max(1, findMinBook(Smax, sididx));
          for (let w2 = 0; w2 < ics.groupLen[w]!; w2++) {
            const bb = (w + w2) * 16 + g, t0 = psyBand(s, s.curChannel).threshold[bb]!, t1 = psyBand(s, s.curChannel + 1).threshold[bb]!;
            const minthr = Math.min(t0, t1), base = start + (w + w2) * 128;
            fillMS(base, size);
            absPow34(sc, L34, sce0.coeffs, base, size); absPow34(sc, R34, sce1.coeffs, base, size);
            absPow34(sc, M34, sc, M, size); absPow34(sc, S34, sc, S, size);
            const FLT_MIN = 1.1754943508222875e-38;
            dist1 = f32(dist1 + quantizeBandCost(s, sce0.coeffs, base, sc, L34, size, sce0.sfIdx[b]!, sce0.bandType[b]!, f32(lambda / f32(t0 + FLT_MIN)), Infinity));
            const b1 = qResult.bits;
            dist1 = f32(dist1 + quantizeBandCost(s, sce1.coeffs, base, sc, R34, size, sce1.sfIdx[b]!, sce1.bandType[b]!, f32(lambda / f32(t1 + FLT_MIN)), Infinity));
            const b2 = qResult.bits;
            dist2 = f32(dist2 + quantizeBandCost(s, sc, M, sc, M34, size, mididx, midcb, f32(lambda / f32(minthr + FLT_MIN)), Infinity));
            const b3 = qResult.bits;
            dist2 = f32(dist2 + quantizeBandCost(s, sc, S, sc, S34, size, sididx, sidcb, f32(mslambda / fma32(minthr, bmax, FLT_MIN)), Infinity));
            const b4 = qResult.bits;
            B0 += b1 + b2; B1 += b3 + b4;
            dist1 = f32(dist1 - (b1 + b2)); dist2 = f32(dist2 - (b3 + b4));
          }
          cpe.msMask[b] = dist2 <= dist1 && B1 < B0 ? 1 : 0;
          if (cpe.msMask[b]) {
            if (sce0.bandType[b] !== NOISE_BT && sce1.bandType[b] !== NOISE_BT) {
              sce0.sfIdx[b] = mididx; sce1.sfIdx[b] = sididx; sce0.bandType[b] = midcb; sce1.bandType[b] = sidcb;
            } else if ((sce0.bandType[b] !== NOISE_BT) !== (sce1.bandType[b] !== NOISE_BT)) cpe.msMask[b] = 0;
            break;
          } else if (B1 > B0) break;
        }
      }
      if (!sce0.zeroes[b] && sce0.bandType[b]! < RESERVED_BT) prevMid = sce0.sfIdx[b]!;
      if (!sce1.zeroes[b] && !cpe.isMask[b] && sce1.bandType[b]! < RESERVED_BT) prevSide = sce1.sfIdx[b]!;
      start += size;
    }
  }
}
