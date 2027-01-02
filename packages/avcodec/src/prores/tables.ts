// SPDX-License-Identifier: LGPL-2.1-or-later
// Tables of FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavcodec/proresdata.c (the progressive and
// interlaced scans) and the codebooks of libavcodec/proresdec.c (FIRST_DC_CB, dc_codebook, run_to_cb, lev_to_cb).
// See ../../NOTICE-PRORES-DECODER.

/** ff_prores_progressive_scan (the decoder permutes it with the identity FF_IDCT_PERM_NONE). */
export const PRORES_PROGRESSIVE_SCAN=Uint8Array.from([
  0,1,8,9,2,3,10,11,
  16,17,24,25,18,19,26,27,
  4,5,12,20,13,6,7,14,
  21,28,29,22,15,23,30,31,
  32,33,40,48,41,34,35,42,
  49,56,57,50,43,36,37,44,
  51,58,59,52,45,38,39,46,
  53,60,61,54,47,55,62,63,
]);
/** ff_prores_interlaced_scan. */
export const PRORES_INTERLACED_SCAN=Uint8Array.from([
  0,8,1,9,16,24,17,25,
  2,10,3,11,18,26,19,27,
  32,40,33,34,41,48,56,49,
  42,35,43,50,57,58,51,59,
  4,12,5,6,13,20,28,21,
  14,7,15,22,29,36,44,37,
  30,23,31,38,45,52,60,53,
  46,39,47,54,61,62,55,63,
]);
export const FIRST_DC_CB=0xb8;
export const DC_CODEBOOK=Uint8Array.from([0x04,0x28,0x28,0x4d,0x4d,0x70,0x70]);
export const RUN_TO_CB=Uint8Array.from([0x06,0x06,0x05,0x05,0x04,0x29,0x29,0x29,0x29,0x28,0x28,0x28,0x28,0x28,0x28,0x4c]);
export const LEV_TO_CB=Uint8Array.from([0x04,0x0a,0x05,0x06,0x04,0x28,0x28,0x28,0x28,0x4c]);
