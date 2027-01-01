// SPDX-License-Identifier: LGPL-2.1-or-later
// Range coder adapted from pinned libavcodec/rangecoder.{c,h} and the FFV1
// symbol coding in ffv1.h / ffv1enc.c. See NOTICE-FFV1 for provenance.
import {GrowableBytes} from './bytes.js';

export class Ffv1DataError extends Error {}

/** ff_build_rac_states(c, 0.05 * (1LL << 32), 256 - 8): factor truncates to int. */
function buildStates(factorValue: bigint, maxP: number): {one: Uint8Array; zero: Uint8Array} {
  const one = 1n << 32n, oneState = new Uint8Array(256), zeroState = new Uint8Array(256);
  let lastP8 = 0, p = one / 2n;
  for (let i = 0; i < 128; i++) {
    let p8 = Number((256n * p + one / 2n) >> 32n);
    if (p8 <= lastP8) p8 = lastP8 + 1;
    if (lastP8 && lastP8 < 256 && p8 <= maxP) oneState[lastP8] = p8;
    p += ((one - p) * factorValue + one / 2n) >> 32n;
    lastP8 = p8;
  }
  for (let i = 256 - maxP; i <= maxP; i++) {
    if (oneState[i]) continue;
    let q = (BigInt(i) * one + 128n) >> 8n;
    q += ((one - q) * factorValue + one / 2n) >> 32n;
    let p8 = Number((256n * q + one / 2n) >> 32n);
    if (p8 <= i) p8 = i + 1;
    if (p8 > maxP) p8 = maxP;
    oneState[i] = p8;
  }
  for (let i = 1; i < 255; i++) zeroState[i] = 256 - oneState[256 - i]!;
  return {one: oneState, zero: zeroState};
}

const defaultStates = buildStates(BigInt(Math.trunc(0.05 * 2 ** 32)), 256 - 8);
/** Default one_state table (state_transition for coder 0 and range_def). */
export const defaultOneState: Readonly<Uint8Array> = defaultStates.one;

abstract class RangeCoderStates {
  readonly zeroState = new Uint8Array(256);
  readonly oneState = new Uint8Array(256);
  /** ff_build_rac_states with the FFV1 default factor. */
  buildDefaultStates(): void { this.zeroState.set(defaultStates.zero); this.oneState.set(defaultStates.one); }
  /** ffv1 custom state transition table (ff_ffv1_init_slice_state / encode_frame). */
  applyTransition(transition: Uint8Array): void {
    for (let j = 1; j < 256; j++) { this.oneState[j] = transition[j]!; this.zeroState[256 - j] = 256 - this.oneState[j]!; }
  }
}

/**
 * Range encoder over a growable byte sink. `end` is the virtual Native
 * buffer end, used only for the same capacity checks Native performs.
 */
export class RangeEncoder extends RangeCoderStates {
  low = 0;
  range = 0xFF00;
  outstandingCount = 0;
  outstandingByte = -1;
  position = 0;
  constructor(readonly bytes: GrowableBytes, readonly start: number, public end: number) { super(); this.position = start; }
  private renorm(): void {
    if ((this.low - 0xFF01) >>> 0 >= (0x10000 - 0xFF01) >>> 0) {
      const mask = (this.low - 0xFF01) >> 31;
      this.bytes.set(this.position, (this.outstandingByte + 1 + mask) & 0xFF);
      if (this.outstandingByte >= 0) this.position++;
      for (; this.outstandingCount; this.outstandingCount--) this.bytes.set(this.position++, mask & 0xFF);
      this.outstandingByte = this.low >> 8;
    } else this.outstandingCount++;
    this.low = (this.low & 0xFF) << 8;
    this.range <<= 8;
  }
  putBit(state: Uint8Array, index: number, bit: number): void {
    const s = state[index]!, range1 = (this.range * s) >> 8;
    if (!bit) { this.range -= range1; state[index] = this.zeroState[s]!; }
    else { this.low += this.range - range1; this.range = range1; state[index] = this.oneState[s]!; }
    if (this.range < 0x100) this.renorm();
  }
  /** put_symbol_inline without rc_stat (two-pass statistics are refused). */
  putSymbol(state: Uint8Array, offset: number, v: number, signed: boolean): void {
    if (v) {
      const a = (signed ? Math.abs(v) : v) >>> 0, e = 31 - Math.clz32(a);
      this.putBit(state, offset, 0);
      if (e <= 9) {
        let i = 0;
        for (; i < e; i++) this.putBit(state, offset + 1 + i, 1);
        this.putBit(state, offset + 1 + i, 0);
        for (i = e - 1; i >= 0; i--) this.putBit(state, offset + 22 + i, (a >>> i) & 1);
        if (signed) this.putBit(state, offset + 11 + e, v < 0 ? 1 : 0);
      } else {
        for (let i = 0; i < e; i++) this.putBit(state, offset + 1 + Math.min(i, 9), 1);
        this.putBit(state, offset + 1 + 9, 0);
        for (let i = e - 1; i >= 0; i--) this.putBit(state, offset + 22 + Math.min(i, 9), (a >>> i) & 1);
        if (signed) this.putBit(state, offset + 11 + 10, v < 0 ? 1 : 0);
      }
    } else this.putBit(state, offset, 1);
  }
  /** ff_rac_terminate: returns bytes written since start. */
  terminate(version: 0 | 1): number {
    if (version === 1) this.putBit(Uint8Array.of(129), 0, 0);
    this.range = 0xFF;
    this.low += 0xFF;
    this.renorm();
    this.range = 0xFF;
    this.renorm();
    return this.position - this.start;
  }
  /** c->bytestream_end - c->bytestream in bytes. */
  remaining(): number { return this.end - this.position; }
}

/** Range decoder reading [start, end) of an immutable buffer. */
export class RangeDecoder extends RangeCoderStates {
  low = 0;
  range = 0xFF00;
  position: number;
  overread = 0;
  constructor(readonly data: Uint8Array, readonly start: number, public end: number) {
    super();
    this.position = start;
    this.low = ((data[this.position] ?? 0) << 8) | (data[this.position + 1] ?? 0);
    this.position += 2;
    if (this.low >= 0xFF00) { this.low = 0xFF00; this.end = this.position; }
  }
  private refill(): void {
    this.range <<= 8;
    this.low <<= 8;
    if (this.position < this.end) { this.low += this.data[this.position]!; this.position++; }
    else this.overread++;
  }
  getBit(state: Uint8Array, index: number): number {
    const s = state[index]!, range1 = (this.range * s) >> 8;
    this.range -= range1;
    if (this.low < this.range) {
      state[index] = this.zeroState[s]!;
      if (this.range < 0x100) this.refill();
      return 0;
    }
    this.low -= this.range;
    state[index] = this.oneState[s]!;
    this.range = range1;
    if (this.range < 0x100) this.refill();
    return 1;
  }
  /** get_symbol_inline. Native returns AVERROR_INVALIDDATA as a symbol for e > 31; that stream is refused. */
  getSymbol(state: Uint8Array, offset: number, signed: boolean): number {
    if (this.getBit(state, offset)) return 0;
    let e = 0;
    while (this.getBit(state, offset + 1 + Math.min(e, 9))) {
      e++;
      if (e > 31) throw new Ffv1DataError('Invalid FFV1 range coded symbol');
    }
    let a = 1;
    for (let i = e - 1; i >= 0; i--) a = (a + a + this.getBit(state, offset + 22 + Math.min(i, 9))) >>> 0;
    const negative = signed && this.getBit(state, offset + 11 + Math.min(e, 10)) ? -1 : 0;
    return ((a ^ negative) - negative) | 0;
  }
}
