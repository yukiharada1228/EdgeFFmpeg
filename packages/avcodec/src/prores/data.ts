// SPDX-License-Identifier: LGPL-2.1-or-later
// ProRes scan orders and VLC codebook tables from pinned libavcodec/proresdata.c
// and proresdata.h. See NOTICE-PRORES for upstream provenance.

export const PRORES_FRAME_ID = 0x69637066; // 'icpf'
/** rice_order = 5, exp_golomb_order = 6, switch_bits = 0. */
export const PRORES_FIRST_DC_CB = 0xb8;

export const proresProgressiveScan: readonly number[] = Object.freeze([
  0, 1, 8, 9, 2, 3, 10, 11,
  16, 17, 24, 25, 18, 19, 26, 27,
  4, 5, 12, 20, 13, 6, 7, 14,
  21, 28, 29, 22, 15, 23, 30, 31,
  32, 33, 40, 48, 41, 34, 35, 42,
  49, 56, 57, 50, 43, 36, 37, 44,
  51, 58, 59, 52, 45, 38, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63
]);

export const proresInterlacedScan: readonly number[] = Object.freeze([
  0, 8, 1, 9, 16, 24, 17, 25,
  2, 10, 3, 11, 18, 26, 19, 27,
  32, 40, 33, 34, 41, 48, 56, 49,
  42, 35, 43, 50, 57, 58, 51, 59,
  4, 12, 5, 6, 13, 20, 28, 21,
  14, 7, 15, 22, 29, 36, 44, 37,
  30, 23, 31, 38, 45, 52, 60, 53,
  46, 39, 47, 54, 61, 62, 55, 63
]);

export const proresDcCodebook: readonly number[] = Object.freeze([0x04, 0x28, 0x28, 0x4d, 0x4d, 0x70, 0x70]);
export const proresRunToCodebook: readonly number[] = Object.freeze([0x06, 0x06, 0x05, 0x05, 0x04, 0x29, 0x29, 0x29, 0x29, 0x28, 0x28, 0x28, 0x28, 0x28, 0x28, 0x4c]);
export const proresLevelToCodebook: readonly number[] = Object.freeze([0x04, 0x0a, 0x05, 0x06, 0x04, 0x28, 0x28, 0x28, 0x28, 0x4c]);
