// SPDX-License-Identifier: LGPL-2.1-or-later
// Slow-but-accurate integer forward DCT, BIT_DEPTH 10 instantiation of pinned
// libavcodec/jfdctint_template.c (ff_jpeg_fdct_islow_10). This software is
// based in part on the work of the Independent JPEG Group. See NOTICE-PRORES.
//
// The reference selects this C routine for bits_per_raw_sample 10 on every
// architecture (aarch64 NEON only replaces the 8-bit transform). The template
// keeps int32 sums, multiplies through unsigned 32-bit products and stores
// truncated int16 results; Math.imul and |0 restate those wrapping rules and
// the Int16Array stores restate the int16_t truncation.

const CONST_BITS = 13, PASS1_BITS = 1, OUT_SHIFT = PASS1_BITS + 1;
const FIX_0_298631336 = 2446, FIX_0_390180644 = 3196, FIX_0_541196100 = 4433, FIX_0_765366865 = 6270;
const FIX_0_899976223 = 7373, FIX_1_175875602 = 9633, FIX_1_501321110 = 12299, FIX_1_847759065 = 15137;
const FIX_1_961570560 = 16069, FIX_2_053119869 = 16819, FIX_2_562915447 = 20995, FIX_3_072711026 = 25172;

/** DESCALE(x, n): ((int)x + (1 << (n - 1))) >> n with int32 wrapping. */
function descale(x: number, n: number): number {
  return ((x | 0) + (1 << (n - 1)) | 0) >> n;
}

/** In-place 8x8 transform of block[offset .. offset + 63]. */
export function jpegFdctIslow10(block: Int16Array, offset = 0): void {
  // Pass 1: rows, scaled up by sqrt(8) and 2**PASS1_BITS.
  for (let row = 0; row < 8; row++) {
    const p = offset + row * 8;
    const d0 = block[p]!, d1 = block[p + 1]!, d2 = block[p + 2]!, d3 = block[p + 3]!;
    const d4 = block[p + 4]!, d5 = block[p + 5]!, d6 = block[p + 6]!, d7 = block[p + 7]!;
    const tmp0 = d0 + d7, tmp7 = d0 - d7, tmp1 = d1 + d6, tmp6 = d1 - d6;
    const tmp2 = d2 + d5, tmp5 = d2 - d5, tmp3 = d3 + d4, tmp4 = d3 - d4;
    const tmp10 = tmp0 + tmp3, tmp13 = tmp0 - tmp3, tmp11 = tmp1 + tmp2, tmp12 = tmp1 - tmp2;
    block[p] = (tmp10 + tmp11) * (1 << PASS1_BITS);
    block[p + 4] = (tmp10 - tmp11) * (1 << PASS1_BITS);
    const e1 = Math.imul(tmp12 + tmp13, FIX_0_541196100);
    block[p + 2] = descale(e1 + Math.imul(tmp13, FIX_0_765366865), CONST_BITS - PASS1_BITS);
    block[p + 6] = descale(e1 + Math.imul(tmp12, -FIX_1_847759065), CONST_BITS - PASS1_BITS);
    let z1 = tmp4 + tmp7, z2 = tmp5 + tmp6, z3 = tmp4 + tmp6, z4 = tmp5 + tmp7;
    const z5 = Math.imul(z3 + z4 | 0, FIX_1_175875602);
    const o4 = Math.imul(tmp4, FIX_0_298631336), o5 = Math.imul(tmp5, FIX_2_053119869);
    const o6 = Math.imul(tmp6, FIX_3_072711026), o7 = Math.imul(tmp7, FIX_1_501321110);
    z1 = Math.imul(z1, -FIX_0_899976223); z2 = Math.imul(z2, -FIX_2_562915447);
    z3 = Math.imul(z3, -FIX_1_961570560); z4 = Math.imul(z4, -FIX_0_390180644);
    z3 = z3 + z5 | 0; z4 = z4 + z5 | 0;
    block[p + 7] = descale(o4 + z1 + z3, CONST_BITS - PASS1_BITS);
    block[p + 5] = descale(o5 + z2 + z4, CONST_BITS - PASS1_BITS);
    block[p + 3] = descale(o6 + z2 + z3, CONST_BITS - PASS1_BITS);
    block[p + 1] = descale(o7 + z1 + z4, CONST_BITS - PASS1_BITS);
  }
  // Pass 2: columns, removing PASS1_BITS but leaving an overall factor of 8.
  for (let column = 0; column < 8; column++) {
    const p = offset + column;
    const d0 = block[p]!, d1 = block[p + 8]!, d2 = block[p + 16]!, d3 = block[p + 24]!;
    const d4 = block[p + 32]!, d5 = block[p + 40]!, d6 = block[p + 48]!, d7 = block[p + 56]!;
    const tmp0 = d0 + d7, tmp7 = d0 - d7, tmp1 = d1 + d6, tmp6 = d1 - d6;
    const tmp2 = d2 + d5, tmp5 = d2 - d5, tmp3 = d3 + d4, tmp4 = d3 - d4;
    const tmp10 = tmp0 + tmp3, tmp13 = tmp0 - tmp3, tmp11 = tmp1 + tmp2, tmp12 = tmp1 - tmp2;
    block[p] = descale(tmp10 + tmp11, OUT_SHIFT);
    block[p + 32] = descale(tmp10 - tmp11, OUT_SHIFT);
    const e1 = Math.imul(tmp12 + tmp13, FIX_0_541196100);
    block[p + 16] = descale(e1 + Math.imul(tmp13, FIX_0_765366865), CONST_BITS + OUT_SHIFT);
    block[p + 48] = descale(e1 + Math.imul(tmp12, -FIX_1_847759065), CONST_BITS + OUT_SHIFT);
    let z1 = tmp4 + tmp7, z2 = tmp5 + tmp6, z3 = tmp4 + tmp6, z4 = tmp5 + tmp7;
    const z5 = Math.imul(z3 + z4 | 0, FIX_1_175875602);
    const o4 = Math.imul(tmp4, FIX_0_298631336), o5 = Math.imul(tmp5, FIX_2_053119869);
    const o6 = Math.imul(tmp6, FIX_3_072711026), o7 = Math.imul(tmp7, FIX_1_501321110);
    z1 = Math.imul(z1, -FIX_0_899976223); z2 = Math.imul(z2, -FIX_2_562915447);
    z3 = Math.imul(z3, -FIX_1_961570560); z4 = Math.imul(z4, -FIX_0_390180644);
    z3 = z3 + z5 | 0; z4 = z4 + z5 | 0;
    block[p + 56] = descale(o4 + z1 + z3, CONST_BITS + OUT_SHIFT);
    block[p + 40] = descale(o5 + z2 + z4, CONST_BITS + OUT_SHIFT);
    block[p + 24] = descale(o6 + z2 + z3, CONST_BITS + OUT_SHIFT);
    block[p + 8] = descale(o7 + z1 + z4, CONST_BITS + OUT_SHIFT);
  }
}
