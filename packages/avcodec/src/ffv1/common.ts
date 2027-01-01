// SPDX-License-Identifier: LGPL-2.1-or-later
// Shared FFV1 state adapted from pinned libavcodec/ffv1.{c,h} and
// ffv1_template.c. See NOTICE-FFV1 for provenance.
export const CONTEXT_SIZE = 32;
export const MAX_QUANT_TABLES = 8;
export const MAX_SLICES = 1024;
export const AC_GOLOMB_RICE = 0;
export const AC_RANGE_DEFAULT_TAB = 1;
export const AC_RANGE_CUSTOM_TAB = 2;

/** Per-context VlcState arrays (uint32 error_sum, int16 drift, int8 bias, uint8 count). */
export class VlcStates {
  readonly errorSum: Uint32Array;
  readonly drift: Int16Array;
  readonly bias: Int8Array;
  readonly count: Uint8Array;
  constructor(size: number) {
    this.errorSum = new Uint32Array(size).fill(4);
    this.drift = new Int16Array(size);
    this.bias = new Int8Array(size);
    this.count = new Uint8Array(size).fill(1);
  }
  reset(): void { this.errorSum.fill(4); this.drift.fill(0); this.bias.fill(0); this.count.fill(1); }
  /** update_vlc_state. */
  update(context: number, v: number): void {
    let drift = this.drift[context]!, count = this.count[context]!;
    this.errorSum[context] = this.errorSum[context]! + Math.abs(v);
    drift += v;
    if (count === 128) { count >>= 1; drift >>= 1; this.errorSum[context] = this.errorSum[context]! >>> 1; }
    count++;
    if (drift <= -count) {
      this.bias[context] = Math.max(this.bias[context]! - 1, -128);
      drift = Math.max(drift + count, -count + 1);
    } else if (drift > 0) {
      this.bias[context] = Math.min(this.bias[context]! + 1, 127);
      drift = Math.min(drift - count, 0);
    }
    this.drift[context] = drift;
    this.count[context] = count;
  }
  /** k selection shared by put_vlc_symbol and get_vlc_symbol. */
  golombK(context: number): number {
    let i = this.count[context]!, k = 0;
    const errorSum = this.errorSum[context]!;
    while (i < errorSum) { k++; i += i; }
    return k;
  }
}

export interface PlaneContext {
  quantTableIndex: number;
  contextCount: number;
  state: Uint8Array | null;
  vlc: VlcStates | null;
}
export const newPlanes = (): PlaneContext[] => Array.from({length: 4}, () => ({quantTableIndex: 0, contextCount: 0, state: null, vlc: null}));

export interface SliceGeometry { x: number; y: number; width: number; height: number; sx: number; sy: number }

export interface Ffv1Shared {
  ac: number;
  planeCount: number;
  quantTableCount: number;
  contextCount: number[];
  quantTables: Int16Array[];
  initialStates: (Uint8Array | null)[];
  stateTransition: Uint8Array;
}

/** ff_ffv1_init_slice_state allocation part. */
export function initPlaneStates(f: Ffv1Shared, planes: PlaneContext[]): void {
  for (let j = 0; j < f.planeCount; j++) {
    const p = planes[j]!;
    if (f.ac !== AC_GOLOMB_RICE) { if (!p.state || p.state.length < p.contextCount * CONTEXT_SIZE) p.state = new Uint8Array(p.contextCount * CONTEXT_SIZE); }
    else if (!p.vlc || p.vlc.count.length < p.contextCount) p.vlc = new VlcStates(p.contextCount);
  }
}

/** ff_ffv1_clear_slice_state. */
export function clearPlaneStates(f: Ffv1Shared, planes: PlaneContext[]): void {
  for (let i = 0; i < f.planeCount; i++) {
    const p = planes[i]!;
    if (f.ac !== AC_GOLOMB_RICE) {
      const initial = f.initialStates[p.quantTableIndex];
      if (initial) p.state!.set(initial.subarray(0, CONTEXT_SIZE * p.contextCount));
      else p.state!.fill(128, 0, CONTEXT_SIZE * p.contextCount);
    } else p.vlc!.reset();
  }
}

/** ff_slice_coord without the Bayer alignment (Bayer is refused). */
export function sliceCoord(combinedVersion: number, width: number, sx: number, numHSlices: number, chromaShift: number): number {
  const mpw = 1 << chromaShift, awidth = Math.ceil(width / mpw) * mpw;
  if (combinedVersion <= 0x40002) return Math.floor(width * sx / numHSlices);
  let value = Math.floor((2 * awidth * sx + numHSlices * mpw) / (2 * numHSlices * mpw)) * mpw;
  if (value === awidth) value = width;
  return value;
}

/** ff_need_new_slices. */
export function needNewSlices(width: number, numHSlices: number, chromaShift: number): boolean {
  const mpw = 1 << chromaShift, i = Math.floor(width * (numHSlices - 1) / numHSlices);
  return width % mpw !== 0 && (width - i) % mpw === 0;
}

export function sliceGeometry(combinedVersion: number, width: number, height: number, numH: number, numV: number, hShift: number, vShift: number): SliceGeometry[] {
  const slices: SliceGeometry[] = [];
  for (let i = 0; i < numH * numV; i++) {
    const sx = i % numH, sy = Math.floor(i / numH);
    const sxs = sliceCoord(combinedVersion, width, sx, numH, hShift), sxe = sliceCoord(combinedVersion, width, sx + 1, numH, hShift);
    const sys = sliceCoord(combinedVersion, height, sy, numV, vShift), sye = sliceCoord(combinedVersion, height, sy + 1, numV, vShift);
    slices.push({x: sxs, y: sys, width: sxe - sxs, height: sye - sys, sx, sy});
  }
  return slices;
}

/** fold(): int8_t for 8 bits, sign_extend otherwise. */
export function fold(diff: number, bits: number): number {
  const shift = 32 - bits;
  return (diff << shift) >> shift;
}

export function midPred(a: number, b: number, c: number): number {
  if (a > b) { if (c > b) b = c > a ? a : c; }
  else if (b > c) b = c > a ? c : a;
  return b;
}

/** predict() over one Int16/Int32 sample array: src and last are element offsets. */
export function predict(buffer: Int16Array | Int32Array, src: number, last: number): number {
  const LT = buffer[last - 1]!, T = buffer[last]!, L = buffer[src - 1]!;
  return midPred(L, L + T - LT, T);
}

/** get_context() over one sample array with a flattened [5][256] quant table. */
export function getContext(quant: Int16Array, buffer: Int16Array | Int32Array, src: number, last: number, last2: number): number {
  const LT = buffer[last - 1]!, T = buffer[last]!, RT = buffer[last + 1]!, L = buffer[src - 1]!;
  if (quant[3 * 256 + 127] || quant[4 * 256 + 127]) {
    const TT = buffer[last2]!, LL = buffer[src - 2]!;
    return quant[(L - LT) & 255]! + quant[256 + ((LT - T) & 255)]! + quant[512 + ((T - RT) & 255)]! + quant[768 + ((LL - L) & 255)]! + quant[1024 + ((TT - T) & 255)]!;
  }
  return quant[(L - LT) & 255]! + quant[256 + ((LT - T) & 255)]! + quant[512 + ((T - RT) & 255)]!;
}

export const ceilRShift = (value: number, shift: number): number => -((-value) >> shift);
export const ceilLog2 = (value: number): number => value <= 1 ? 0 : 32 - Math.clz32(value - 1);

/** ff_ffv1_compute_bits_per_plane for 8-bit RGB without remap. */
export function rgbBitsPerPlane(combinedVersion: number, transparency: boolean, bitsPerRawSample: number): {bits: number[]; offset: number} {
  const count = 1 << (bitsPerRawSample > 0 ? bitsPerRawSample : 8), bits = [ceilLog2(count), ceilLog2(count), ceilLog2(count), ceilLog2(count)];
  const offset = count;
  bits[0] = ceilLog2(count);
  bits[1] = ceilLog2(count + count);
  bits[2] = ceilLog2(count + count);
  if (combinedVersion < 0x40008) { bits[0]!++; if (transparency) bits[3]!++; }
  return {bits, offset};
}
