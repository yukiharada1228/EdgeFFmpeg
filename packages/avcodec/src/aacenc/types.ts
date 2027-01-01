// SPDX-License-Identifier: LGPL-2.1-or-later
// Encoder state mirroring pinned libavcodec/aacenc.h. See NOTICE-AAC-ENCODER.
import type {BitWriter} from './bits.js';
import type {Psy} from './psy.js';

export const ZERO_BT = 0, ESC_BT = 11, RESERVED_BT = 12, NOISE_BT = 13, INTENSITY_BT2 = 14, INTENSITY_BT = 15;
export const SCALE_DIV_512 = 36, SCALE_ONE_POS = 140, SCALE_MAX_POS = 255, SCALE_MAX_DIFF = 60, SCALE_DIFF_ZERO = 60, POW_SF2_ZERO = 200;
export const NOISE_PRE = 256, NOISE_PRE_BITS = 9, NOISE_OFFSET = 90;
export const TYPE_SCE = 0, TYPE_CPE = 1, TYPE_LFE = 3, TYPE_FIL = 6, TYPE_END = 7;
export const TNS_MAX_ORDER = 20;

export class Ics {
  maxSfb = 0;
  windowSequence = [0, 0];
  useKbWindow = [0, 0];
  groupLen = new Uint8Array(8);
  swbOffset: Uint16Array = new Uint16Array(0);
  swbSizes: Uint8Array = new Uint8Array(0);
  numSwb = 0;
  numWindows = 0;
  tnsMaxBands = 0;
  windowClipping = new Uint8Array(8);
  clipAvoidanceFactor = 0;
}
export class Tns {
  present = 0;
  nFilt = new Int32Array(8);
  length = new Int32Array(32);
  direction = new Int32Array(32);
  order = new Int32Array(32);
  coefIdx = new Int32Array(32 * TNS_MAX_ORDER);
  coef = new Float32Array(32 * TNS_MAX_ORDER);
  clear() { this.present = 0; this.nFilt.fill(0); this.length.fill(0); this.direction.fill(0); this.order.fill(0); this.coefIdx.fill(0); this.coef.fill(0); }
}
export class Sce {
  ics = new Ics();
  tns = new Tns();
  bandType = new Int32Array(128);
  bandAlt = new Int32Array(128);
  sfIdx = new Int32Array(128);
  zeroes = new Uint8Array(128);
  canPns = new Uint8Array(128);
  isEner = new Float32Array(128);
  pnsEner = new Float32Array(128);
  pcoeffs = new Float32Array(1024);
  coeffs = new Float32Array(1024);
  retBuf = new Float32Array(2048);
}
export class Cpe {
  commonWindow = 0;
  msMode = 0;
  isMode = 0;
  msMask = new Uint8Array(128);
  isMask = new Uint8Array(128);
  ch: [Sce, Sce] = [new Sce(), new Sce()];
}
export interface CoderOptions { pns: number; tns: number; midSide: number; intensityStereo: number }

/** Fields of AACEncContext and AVCodecContext the coders read. */
export interface EncContext {
  options: CoderOptions;
  pb: BitWriter;
  psy: Psy;
  curChannel: number;
  curType: number;
  randomState: number;
  lambda: number;
  samplerateIndex: number;
  qcoefs: Int32Array;
  scoefs: Float32Array;
  cacheGeneration: number;
  cacheRd: Float32Array;
  cacheEnergy: Float32Array;
  cacheBits: Int32Array;
  cacheCb: Int8Array;
  cacheRtz: Int8Array;
  cacheGen: Uint16Array;
  // AVCodecContext
  sampleRate: number;
  channels: number;
  bitRate: number;
  qscale: boolean;
  globalQuality: number;
  cutoff: number;
}
