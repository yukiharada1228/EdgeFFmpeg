// SPDX-License-Identifier: LGPL-2.1-or-later
// 3GPP TS26.403-inspired psychoacoustic model and LAME block switching of pinned
// libavcodec/aacpsy.c and psymodel.c, binary32 as the arm64 reference compiles them
// (fused multiply-adds where the object code fuses). See NOTICE-AAC-ENCODER.
import {f32, fma32, fma64} from './float32.js';
import {atanf, exp2f} from './libm.js';

export const ONLY_LONG_SEQUENCE = 0, LONG_START_SEQUENCE = 1, EIGHT_SHORT_SEQUENCE = 2, LONG_STOP_SEQUENCE = 3;
const AH_NONE = 0, AH_INACTIVE = 1, AH_ACTIVE = 2;
const C1 = 3.0, C2 = f32(1.3219281), C3 = f32(0.55935729);
const SNR_1DB = f32(7.9432821e-1), SNR_25DB = f32(3.1622776e-3);
const SAVE_SLOPE = [f32(-0.46666667), f32(-0.36363637)], SAVE_ADD = [f32(-0.84285712), -0.75];
const SPEND_SLOPE = [f32(0.66666669), f32(0.81818181)], SPEND_ADD = [f32(-0.35), f32(-0.26111111)];
const CLIP_LO = [f32(0.2), f32(0.2)], CLIP_HI = [f32(0.95), f32(0.75)];
const AH_THR = [0.5, f32(0.63)];
const F118 = f32(1.18);
const bitsToPe = (b: number) => f32(b * F118);
const peToBits = (b: number) => f32(b / F118);
const ABR_MAP: readonly [number, number][] = [[8, 7.6], [16, 7.6], [24, 7.6], [32, 7.6], [40, 7.6], [48, 7.6], [56, 7.6], [64, 7.4], [80, 7.0], [96, 6.6], [112, 6.2], [128, 6.2], [160, 6.2]];
const FIR = [-8.65163e-18 * 2, -0.00851586 * 2, -6.74764e-18 * 2, 0.0209036 * 2, -3.36639e-17 * 2, -0.0438162 * 2, -1.54175e-17 * 2, 0.0931738 * 2, -5.52212e-17 * 2, -0.313819 * 2].map(f32);
const WINDOW_GROUPING = [0xB6, 0x6C, 0xD8, 0xB2, 0x66, 0xC6, 0x96, 0x36, 0x36];

export interface PsyWindowInfo { windowType: [number, number, number]; windowShape: number; numWindows: number; grouping: number[]; clipping: number[] }

interface Coeffs { ath: number; barks: number; spreadLow: [number, number]; spreadHi: [number, number]; minSnr: number }
class Band { energy = 0; thr = 0; thrQuiet = 0; nzLines = 0; activeLines = 0; pe = 0; peConst = 0; normFac = 0; avoidHoles = 0;
  copy(o: Band) { this.energy = o.energy; this.thr = o.thr; this.thrQuiet = o.thrQuiet; this.nzLines = o.nzLines; this.activeLines = o.activeLines; this.pe = o.pe; this.peConst = o.peConst; this.normFac = o.normFac; this.avoidHoles = o.avoidHoles; } }
class Channel {
  band = Array.from({length: 128}, () => new Band());
  prevBand = Array.from({length: 128}, () => new Band());
  nextGrouping = 0; nextWindowSeq = ONLY_LONG_SEQUENCE; attackThreshold = 0;
  prevEnergySubshort = new Float32Array(16).fill(10); prevAttack = 0; nextAttack0Zero = 0;
}
/** FFPsyBand for one channel (PSY_MAX_BANDS = 128). */
export class PsyBands { bits = new Int32Array(128); energy = new Float32Array(128); threshold = new Float32Array(128); spread = new Float32Array(128); entropy = 0 }

export interface PsyConfig { sampleRate: number; channels: number; bitRate: number; qscale: boolean; globalQuality: number; cutoff: number; bands: [Uint8Array, Uint8Array]; numBands: [number, number]; groups: number[] }

function calcBark(f: number) { return fma32(f32(13.3), atanf(f32(f32(0.00076) * f)), f32(3.5 * atanf(f32(f32(f / 7500) * f32(f / 7500))))); }
function ath(f: number, add: number) {
  f = f32(f / 1000);
  const a = fma64(3.64, Math.pow(f, -0.8), -(6.8 * Math.exp(-0.6 * (f - 3.4) * (f - 3.4))));
  const b = fma64(6.0, Math.exp(-0.15 * (f - 8.7) * (f - 8.7)), a);
  return f32(fma64((0.6 + 0.04 * add) * 0.001 * f * f * f, f, b));
}
export function aacCutoffFromBitrate(bitRate: number, channels: number, sampleRate: number): number {
  if (!bitRate) return Math.trunc(sampleRate / 2);
  const per = Math.trunc(bitRate / channels);
  return Math.min(Math.min(Math.max(Math.trunc(per / 5), Math.trunc(per * 15 / 32) - 5500), 3000 + Math.trunc(per / 4), 12000 + Math.trunc(per / 16)), 22000, Math.trunc(sampleRate / 2));
}

export class Psy {
  readonly ch: PsyBands[];
  private readonly pch: Channel[];
  private readonly coef: [Coeffs[], Coeffs[]];
  cutoff: number;
  bitres = {size: 0, bits: 0, alloc: -1};
  private chanBitrate: number; private frameBits: number; private fillLevel: number;
  private pe = {min: 0, max: 0, previous: 0, correction: 0};
  constructor(private readonly c: PsyConfig) {
    this.ch = Array.from({length: c.channels * 2}, () => new PsyBands());
    this.cutoff = c.cutoff;
    let chanBitrate = Math.trunc(f32(f32(c.bitRate) / (c.qscale ? 2 : c.channels)));
    const bandwidth = this.cutoff ? this.cutoff : this.aacCutoff();
    const numBark = calcBark(bandwidth);
    if (c.qscale) chanBitrate = Math.trunc(chanBitrate / 120.0 * (c.globalQuality ? c.globalQuality : 120));
    this.chanBitrate = chanBitrate;
    this.frameBits = Math.min(2560, Math.trunc(chanBitrate * 1024 / c.sampleRate));
    this.pe.min = f32(f32(8192 * bandwidth) / f32(c.sampleRate * 2));
    this.pe.max = f32(f32(12288 * bandwidth) / f32(c.sampleRate * 2));
    let size = 6144 - this.frameBits; size -= size % 8;
    this.bitres.size = size; this.fillLevel = size;
    const minath = ath(f32(3410 - 0.733 * 4), 4);
    this.coef = [[], []];
    for (let j = 0; j < 2; j++) {
      const coeffs: Coeffs[] = Array.from({length: 64}, () => ({ath: 0, barks: 0, spreadLow: [0, 0], spreadHi: [0, 0], minSnr: 0}));
      this.coef[j] = coeffs;
      const sizes = c.bands[j]!, nb = c.numBands[j]!;
      const ltf = f32(c.sampleRate / (j ? 256 : 2048));
      const avgChanBits = f32(f32(chanBitrate * (j ? 128 : 1024)) / c.sampleRate);
      const barkPe = f32(f32(f32(0.024) * bitsToPe(avgChanBits)) / numBark);
      const enSpreadLow = j ? 2 : 3;
      const enSpreadHi = (j || chanBitrate <= 22) ? 1.5 : 2;
      let i = 0, prev = 0;
      for (let g = 0; g < nb; g++) {
        i += sizes[g]!;
        const bark = calcBark(f32((i - 1) * ltf));
        coeffs[g]!.barks = f32((f32(bark + prev)) / 2.0);
        prev = bark;
      }
      for (let g = 0; g < nb - 1; g++) {
        const co = coeffs[g]!, bw = f32(coeffs[g + 1]!.barks - coeffs[0]!.barks);
        const exp10 = (x: number) => f32(Math.pow(2, 3.32192809488736234787 * x));
        co.spreadLow[0] = exp10(f32(-bw * 3));
        co.spreadHi[0] = exp10(f32(-bw * 1.5));
        co.spreadLow[1] = exp10(f32(-bw * enSpreadLow));
        co.spreadHi[1] = exp10(f32(-bw * enSpreadHi));
        const peMin = f32(barkPe * bw);
        const minsnr = f32(Math.pow(2, f32(peMin / sizes[g]!)) - 1.5);
        co.minSnr = Math.min(Math.max(f32(1 / minsnr), SNR_25DB), SNR_1DB);
      }
      let start = 0;
      for (let g = 0; g < nb; g++) {
        let minscale = ath(f32(start * ltf), 4);
        for (let k = 1; k < sizes[g]!; k++) minscale = Math.min(minscale, ath(f32((start + k) * ltf), 4));
        coeffs[g]!.ath = f32(minscale - minath);
        start += sizes[g]!;
      }
    }
    this.pch = Array.from({length: c.channels}, () => new Channel());
    for (const p of this.pch) {
      if (c.qscale) p.attackThreshold = f32(4.2);
      else p.attackThreshold = f32(lameAttackThreshold(Math.trunc(Math.trunc(c.bitRate / c.channels) / 1000)));
    }
  }
  private aacCutoff() { return this.c.qscale ? Math.trunc(this.c.sampleRate / 2) : aacCutoffFromBitrate(this.c.bitRate, this.c.channels, this.c.sampleRate); }

  /** psy_lame_window; `la` is the lookahead offset into `buf` or -1 when absent. */
  window(buf: Float32Array, la: number, channel: number, prevType: number): PsyWindowInfo {
    const pch = this.pch[channel]!;
    let grouping = 0, uselongblock = 1;
    const attacks = new Int32Array(9);
    const wi: PsyWindowInfo = {windowType: [0, 0, 0], windowShape: 0, numWindows: 0, grouping: [0, 0, 0, 0, 0, 0, 0, 0], clipping: [0, 0, 0, 0, 0, 0, 0, 0]};
    if (la >= 0) {
      const hp = new Float32Array(1024), attackIntensity = new Float32Array(18), energySubshort = new Float32Array(18), energyShort = new Float32Array(9);
      const fir = la + (32 - 21);
      for (let i = 0; i < 1024; i++) {
        let sum1 = buf[fir + i + 10]!, sum2 = 0;
        for (let j = 0; j < 9; j += 2) {
          const t1 = f32(buf[fir + i + j]! + buf[fir + i + 21 - j]!);
          sum1 = fma32(FIR[j]!, t1, sum1);
          const t2 = f32(buf[fir + i + j + 1]! + buf[fir + i + 21 - j - 1]!);
          sum2 = j === 0 ? f32(FIR[j + 1]! * t2) : fma32(FIR[j + 1]!, t2, sum2);
        }
        hp[i] = f32(f32(sum1 + sum2) * 32768);
      }
      for (let i = 0; i < 2; i++) {
        energySubshort[i] = pch.prevEnergySubshort[i + 14]!;
        attackIntensity[i] = f32(energySubshort[i]! / pch.prevEnergySubshort[i + 12]!);
        energyShort[0] = f32(energyShort[0]! + energySubshort[i]!);
      }
      let pf = 0;
      for (let i = 0; i < 16; i++) {
        const pfe = pf + 64;
        let p = 1;
        for (; pf < pfe; pf++) p = Math.max(p, Math.abs(hp[pf]!));
        pch.prevEnergySubshort[i] = energySubshort[i + 2] = p;
        energyShort[1 + (i >> 1)] = f32(energyShort[1 + (i >> 1)]! + p);
        const prev = energySubshort[i]!;
        if (p > prev) p = f32(p / prev);
        else if (prev > f32(p * 10)) p = f32(prev / f32(p * 10));
        else p = 0;
        attackIntensity[i + 2] = p;
      }
      for (let i = 0; i < 18; i++)
        if (!attacks[i >> 1] && attackIntensity[i]! > pch.attackThreshold) attacks[i >> 1] = (i % 2) + 1;
      let attSum = 0;
      for (let i = 1; i < 9; i++) {
        const u = energyShort[i - 1]!, v = energyShort[i]!, m = Math.max(u, v);
        if (m < 40000) {
          if (u < f32(f32(2.3) * v) && v < f32(f32(2.3) * u)) {
            if (i === 1 && attacks[0]! < attacks[i]!) attacks[0] = 0;
            attacks[i] = 0;
          }
        }
        attSum += attacks[i]!;
      }
      if (pch.nextAttack0Zero) attacks[0] = 0;
      pch.nextAttack0Zero = attacks[8] ? 0 : 1;
      if (attacks[0]! <= pch.prevAttack) attacks[0] = 0;
      attSum += attacks[0]!;
      if (pch.prevAttack === 2 || attSum) {
        uselongblock = 0;
        for (let i = 1; i < 9; i++) if (attacks[i] && attacks[i - 1]) attacks[i] = 0;
      }
    } else uselongblock = prevType === EIGHT_SHORT_SEQUENCE ? 0 : 1;
    // lame_apply_block_type
    let blocktype = ONLY_LONG_SEQUENCE;
    if (uselongblock) { if (pch.nextWindowSeq === EIGHT_SHORT_SEQUENCE) blocktype = LONG_STOP_SEQUENCE; }
    else {
      blocktype = EIGHT_SHORT_SEQUENCE;
      if (pch.nextWindowSeq === ONLY_LONG_SEQUENCE) pch.nextWindowSeq = LONG_START_SEQUENCE;
      if (pch.nextWindowSeq === LONG_STOP_SEQUENCE) pch.nextWindowSeq = EIGHT_SHORT_SEQUENCE;
    }
    wi.windowType[0] = pch.nextWindowSeq;
    pch.nextWindowSeq = blocktype;
    wi.windowType[1] = prevType;
    if (wi.windowType[0] !== EIGHT_SHORT_SEQUENCE) {
      wi.numWindows = 1; wi.grouping[0] = 1;
      wi.windowShape = wi.windowType[0] === LONG_START_SEQUENCE ? 0 : 1;
    } else {
      let lastgrp = 0;
      wi.numWindows = 8; wi.windowShape = 0;
      for (let i = 0; i < 8; i++) { if (!((pch.nextGrouping >> i) & 1)) lastgrp = i; wi.grouping[lastgrp]!++; }
    }
    for (let i = 0; i < 9; i++) if (attacks[i]) { grouping = i; break; }
    pch.nextGrouping = WINDOW_GROUPING[grouping]!;
    pch.prevAttack = attacks[7]!;
    return wi;
  }

  private calcBitDemand(pe: number, bits: number, size: number, short: number): number {
    this.fillLevel += this.frameBits - bits;
    this.fillLevel = Math.min(Math.max(this.fillLevel, 0), size);
    const fill = Math.min(Math.max(f32(this.fillLevel / size), CLIP_LO[short]!), CLIP_HI[short]!);
    const clippedPe = Math.min(Math.max(pe, this.pe.min), this.pe.max);
    const bitSave = f32(f32(fill + SAVE_ADD[short]!) * SAVE_SLOPE[short]!);
    const bitSpend = f32(f32(fill + SPEND_ADD[short]!) * SPEND_SLOPE[short]!);
    const ratio = f32(f32(bitSpend - bitSave) / f32(this.pe.max - this.pe.min));
    const bitFactor = fma32(ratio, f32(clippedPe - this.pe.min), f32(1 - bitSave));
    this.pe.max = Math.max(pe, this.pe.max);
    const forgetful = f32(fma32(this.pe.min, 511, Math.max(this.pe.min, f32(pe * f32(pe / this.pe.max)))) / 512);
    this.pe.min = Math.min(pe, forgetful);
    const a = f32(this.frameBits * bitFactor), b = Math.max(this.frameBits + size - bits, Math.trunc(this.frameBits / 8));
    return Math.trunc(Math.min(a, b));
  }

  analyze(channel: number, numCh: number, coeffs: Float32Array[], wi: PsyWindowInfo[]) {
    for (let ch = 0; ch < numCh; ch++) this.analyzeChannel(channel + ch, coeffs[ch]!, wi[ch]!);
  }

  private analyzeChannel(channel: number, coefs: Float32Array, wi: PsyWindowInfo) {
    const pch = this.pch[channel]!, c = this.c, short = wi.numWindows === 8 ? 1 : 0;
    let desiredBits: number, desiredPe: number, deltaPe = 0, reduction = NaN;
    const spreadEn = new Float32Array(128);
    let a = 0, activeLines = 0, normFac = 0;
    let pe = this.chanBitrate > 32000 ? 0 : Math.max(50, f32(100 - f32(f32(this.chanBitrate * 100) / 32000)));
    const numBands = c.numBands[short]!, bandSizes = c.bands[short]!, coeffs = this.coef[short]!;
    const avoidHoleThr = AH_THR[short]!;
    const bandwidth = this.cutoff ? this.cutoff : this.aacCutoff();
    const cutoff = Math.trunc(Math.trunc(bandwidth * 2048 / wi.numWindows) / c.sampleRate);
    // calc_thr_3gpp
    let start = 0;
    for (let w = 0; w < wi.numWindows * 16; w += 16) {
      let wstart = 0;
      for (let g = 0; g < numBands; g++) {
        const band = pch.band[w + g]!;
        let formFactor = 0, energy = 0;
        if (wstart < cutoff) {
          for (let i = 0; i < bandSizes[g]!; i++) {
            const v = coefs[start + i]!;
            energy = fma32(v, v, energy);
            formFactor = f32(formFactor + f32(Math.sqrt(Math.abs(v))));
          }
        }
        band.energy = energy;
        const temp = energy > 0 ? f32(Math.sqrt(f32(bandSizes[g]! / energy))) : 0;
        band.thr = f32(energy * f32(0.001258925));
        band.nzLines = f32(formFactor * f32(Math.sqrt(temp)));
        start += bandSizes[g]!; wstart += bandSizes[g]!;
      }
    }
    for (let w = 0; w < wi.numWindows * 16; w += 16) {
      const bands = pch.band;
      spreadEn[0] = bands[w]!.energy;
      for (let g = 1; g < numBands; g++) {
        bands[w + g]!.thr = Math.max(bands[w + g]!.thr, f32(bands[w + g - 1]!.thr * coeffs[g]!.spreadHi[0]));
        spreadEn[w + g] = Math.max(bands[w + g]!.energy, f32(spreadEn[w + g - 1]! * coeffs[g]!.spreadHi[1]));
      }
      for (let g = numBands - 2; g >= 0; g--) {
        bands[w + g]!.thr = Math.max(bands[w + g]!.thr, f32(bands[w + g + 1]!.thr * coeffs[g]!.spreadLow[0]));
        spreadEn[w + g] = Math.max(spreadEn[w + g]!, f32(spreadEn[w + g + 1]! * coeffs[g]!.spreadLow[1]));
      }
      for (let g = 0; g < numBands; g++) {
        const band = bands[w + g]!;
        band.thrQuiet = band.thr = Math.max(band.thr, coeffs[g]!.ath);
        if (!(wi.windowType[0] === LONG_STOP_SEQUENCE || (!w && wi.windowType[1] === LONG_START_SEQUENCE)))
          band.thr = Math.max(f32(f32(0.01) * band.thr), Math.min(band.thr, f32(2 * pch.prevBand[w + g]!.thrQuiet)));
        pe = f32(pe + calcPe(band));
        a = f32(a + band.peConst);
        activeLines = f32(activeLines + band.activeLines);
        if (f32(spreadEn[w + g]! * avoidHoleThr) > band.energy || coeffs[g]!.minSnr > 1) band.avoidHoles = AH_NONE;
        else band.avoidHoles = AH_INACTIVE;
      }
    }
    this.ch[channel]!.entropy = pe;
    if (c.qscale) {
      desiredPe = f32(f32(pe * (c.globalQuality ? c.globalQuality : 120)) / f32(2 * 2.5 * 120));
      desiredBits = Math.min(2560, peToBits(desiredPe));
      desiredPe = bitsToPe(desiredBits);
      if (this.bitres.bits > 0) { desiredBits = Math.min(2560, peToBits(desiredPe)); desiredPe = bitsToPe(desiredBits); }
      this.pe.max = Math.max(pe, this.pe.max);
      this.pe.min = Math.min(pe, this.pe.min);
    } else {
      desiredBits = this.calcBitDemand(pe, this.bitres.bits, this.bitres.size, short);
      desiredPe = bitsToPe(desiredBits);
      if (this.bitres.bits > 0)
        desiredPe = f32(desiredPe * Math.min(Math.max(f32(this.pe.previous / bitsToPe(this.bitres.bits)), f32(0.85)), f32(1.15)));
    }
    this.pe.previous = bitsToPe(desiredBits);
    this.bitres.alloc = Math.trunc(desiredBits);
    if (desiredPe < pe) {
      for (let w = 0; w < wi.numWindows * 16; w += 16) {
        reduction = calcReduction(a, desiredPe, pe, activeLines);
        pe = 0; a = 0; activeLines = 0;
        for (let g = 0; g < numBands; g++) {
          const band = pch.band[w + g]!;
          band.thr = calcReducedThr(band, coeffs[g]!.minSnr, reduction);
          pe = f32(pe + calcPe(band));
          a = f32(a + band.peConst);
          activeLines = f32(activeLines + band.activeLines);
        }
      }
      for (let i = 0; i < 2; i++) {
        let peNoAh = 0;
        activeLines = a = 0;
        for (let w = 0; w < wi.numWindows * 16; w += 16)
          for (let g = 0; g < numBands; g++) {
            const band = pch.band[w + g]!;
            if (band.avoidHoles !== AH_ACTIVE) {
              peNoAh = f32(peNoAh + band.pe); a = f32(a + band.peConst); activeLines = f32(activeLines + band.activeLines);
            }
          }
        const desiredPeNoAh = Math.max(f32(desiredPe - f32(pe - peNoAh)), 0);
        if (activeLines > 0) reduction = calcReduction(a, desiredPeNoAh, peNoAh, activeLines);
        pe = 0;
        for (let w = 0; w < wi.numWindows * 16; w += 16)
          for (let g = 0; g < numBands; g++) {
            const band = pch.band[w + g]!;
            if (activeLines > 0) band.thr = calcReducedThr(band, coeffs[g]!.minSnr, reduction);
            pe = f32(pe + calcPe(band));
            band.normFac = band.thr > 0 ? f32(band.activeLines / band.thr) : 0;
            normFac = f32(normFac + band.normFac);
          }
        deltaPe = f32(desiredPe - pe);
        if (Math.abs(deltaPe) > f32(f32(0.05) * desiredPe)) break;
      }
      if (pe < f32(f32(1.15) * desiredPe)) {
        normFac = normFac ? f32(1 / normFac) : 0;
        for (let w = 0; w < wi.numWindows * 16; w += 16)
          for (let g = 0; g < numBands; g++) {
            const band = pch.band[w + g]!;
            if (band.activeLines > 0.5) {
              const deltaSfbPe = f32(f32(band.normFac * normFac) * deltaPe);
              let thr = band.thr;
              thr = f32(thr * exp2f(f32(deltaSfbPe / band.activeLines)));
              if (thr > f32(coeffs[g]!.minSnr * band.energy) && band.avoidHoles === AH_INACTIVE)
                thr = Math.max(band.thr, f32(coeffs[g]!.minSnr * band.energy));
              band.thr = thr;
            }
          }
      } else {
        let g = numBands;
        while (pe > desiredPe && g--) {
          for (let w = 0; w < wi.numWindows * 16; w += 16) {
            const band = pch.band[w + g]!;
            if (band.avoidHoles !== AH_NONE && coeffs[g]!.minSnr < SNR_1DB) {
              coeffs[g]!.minSnr = SNR_1DB;
              band.thr = f32(band.energy * SNR_1DB);
              pe = f32(pe + f32(fma32(band.activeLines, 1.5, -band.pe)));
            }
          }
        }
      }
    }
    const out = this.ch[channel]!;
    for (let w = 0; w < wi.numWindows * 16; w += 16)
      for (let g = 0; g < numBands; g++) {
        const band = pch.band[w + g]!;
        out.threshold[w + g] = band.thr;
        out.energy[w + g] = band.energy;
        out.spread[w + g] = f32(f32(band.activeLines * 2) / bandSizes[g]!);
        out.bits[w + g] = Math.trunc(peToBits(band.pe));
      }
    for (let i = 0; i < 128; i++) pch.prevBand[i]!.copy(pch.band[i]!);
  }
}

function lameAttackThreshold(bitrate: number): number {
  let lower = 12, upper = 12, lowerKbps = ABR_MAP[12]![0], upperKbps = ABR_MAP[12]![0];
  for (let i = 1; i < 13; i++) {
    if (Math.max(bitrate, ABR_MAP[i]![0]) !== bitrate) { upper = i; upperKbps = ABR_MAP[i]![0]; lower = i - 1; lowerKbps = ABR_MAP[i - 1]![0]; break; }
  }
  return (upperKbps - bitrate) > (bitrate - lowerKbps) ? ABR_MAP[lower]![1] : ABR_MAP[upper]![1];
}

function calcPe(band: Band): number {
  band.pe = 0; band.peConst = 0; band.activeLines = 0;
  if (band.energy > band.thr) {
    let a = f32(Math.log2(band.energy));
    let pe = f32(a - f32(Math.log2(band.thr)));
    band.activeLines = band.nzLines;
    if (pe < C1) {
      pe = fma32(pe, C3, C2);
      a = fma32(a, C3, C2);
      band.activeLines = f32(band.activeLines * C3);
    }
    band.pe = f32(pe * band.nzLines);
    band.peConst = f32(a * band.nzLines);
  }
  return band.pe;
}
function calcReduction(a: number, desiredPe: number, pe: number, activeLines: number): number {
  if (activeLines === 0) return 0;
  const thrAvg = exp2f(f32(f32(a - pe) / f32(4 * activeLines)));
  const reduction = f32(exp2f(f32(f32(a - desiredPe) / f32(4 * activeLines))) - thrAvg);
  return Math.max(reduction, 0);
}
function calcReducedThr(band: Band, minSnr: number, reduction: number): number {
  let thr = band.thr;
  if (band.energy > thr) {
    thr = f32(Math.sqrt(thr));
    thr = f32(f32(Math.sqrt(thr)) + reduction);
    thr = f32(thr * thr);
    thr = f32(thr * thr);
    if (thr > f32(band.energy * minSnr) && band.avoidHoles !== AH_NONE) {
      thr = Math.max(band.thr, f32(band.energy * minSnr));
      band.avoidHoles = AH_ACTIVE;
    }
  }
  return thr;
}
