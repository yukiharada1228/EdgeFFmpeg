// SPDX-License-Identifier: LGPL-2.1-or-later
// DV constant tables, adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavcodec/dvdata.c
// (ff_dv_zigzag248_direct, ff_dv_quant_shifts, ff_dv_quant_offset, ff_dv_vlc_len/run/level) and the inverse weight tables
// of libavcodec/dvdec.c (dv_iweight_88, dv_iweight_248 and the DV100 spec weights). See ../../NOTICE-DV.

/** Specific zigzag scan for the 2-4-8 IDCT, fields interleaved (ff_dv_zigzag248_direct). */
export const DV_ZIGZAG248_DIRECT:readonly number[]=Object.freeze([
 0,8,1,9,16,24,2,10,17,25,32,40,48,56,33,41,18,26,3,11,4,12,19,27,34,42,49,57,50,58,35,43,
 20,28,5,13,6,14,21,29,36,44,51,59,52,60,37,45,22,30,7,15,23,31,38,46,53,61,54,62,39,47,55,63,
]);

/** ff_dv_quant_shifts[22][4]. */
export const DV_QUANT_SHIFTS:readonly (readonly number[])[]=Object.freeze([
 [3,3,4,4],[3,3,4,4],[2,3,3,4],[2,3,3,4],[2,2,3,3],[2,2,3,3],[1,2,2,3],[1,2,2,3],[1,1,2,2],[1,1,2,2],[0,1,1,2],
 [0,1,1,2],[0,0,1,1],[0,0,1,1],[0,0,0,1],[0,0,0,0],[0,0,0,0],[0,0,0,0],[0,0,0,0],[0,0,0,0],[0,0,0,0],[0,0,0,0],
].map(row=>Object.freeze(row)));

/** ff_dv_quant_offset[4]. */
export const DV_QUANT_OFFSET:readonly number[]=Object.freeze([6,3,0,1]);

/** NB_DV_VLC: entries of ff_dv_vlc_len/run/level. */
export const NB_DV_VLC=409;
// The first 89 entries of the three tables; the rest are 64 thirteen-bit zero runs (run 0..63, level 0) and 256
// fifteen-bit levels (run 0, level 0..255), exactly as listed in dvdata.c.
const HEAD_LEN=[2,3,4,4,4,4,5,5,5,5,6,6,6,6,7,7,7,7,7,7,7,7,8,8,8,8,8,8,8,8,8,8,8,8,8,8,8,8,9,9,9,9,9,9,9,9,9,9,9,9,9,9,9,9,10,10,10,10,10,10,10,11,11,11,11,11,11,11,11,12,12,12,12,12,12,12,12,12,12,12,12,12,12,12,12,12,12,12,12];
const HEAD_RUN=[0,0,127,1,0,0,2,1,0,0,3,4,0,0,5,6,2,1,1,0,0,0,7,8,9,10,3,4,2,1,1,1,0,0,0,0,0,0,11,12,13,14,5,6,3,4,2,2,1,0,0,0,0,0,5,3,3,2,1,1,1,0,1,6,4,3,1,1,1,2,3,4,5,7,8,9,10,7,8,4,3,2,2,2,2,2,1,1,1];
const HEAD_LEVEL=[1,2,0,1,3,4,1,2,5,6,1,1,7,8,1,1,2,3,4,9,10,11,1,1,1,1,2,2,3,5,6,7,12,13,14,15,16,17,1,1,1,1,2,2,3,3,4,5,8,18,19,20,21,22,3,4,5,6,9,10,11,0,0,3,4,6,12,13,14,0,0,0,0,2,2,2,2,3,3,5,7,7,8,9,10,11,15,16,17];
function table(head:readonly number[],zeroRun:(i:number)=>number,level:(i:number)=>number):readonly number[]{
 const out=[...head];
 for(let i=0;i<64;i++)out.push(zeroRun(i));
 for(let i=0;i<256;i++)out.push(level(i));
 return Object.freeze(out);
}
/** ff_dv_vlc_len. */
export const DV_VLC_LEN=table(HEAD_LEN,()=>13,()=>15);
/** ff_dv_vlc_run. */
export const DV_VLC_RUN=table(HEAD_RUN,i=>i,()=>0);
/** ff_dv_vlc_level. */
export const DV_VLC_LEVEL=table(HEAD_LEVEL,()=>0,i=>i);

/** dv_iweight_88 (dvdec.c). */
export const DV_IWEIGHT_88:readonly number[]=Object.freeze([
 32768,16705,16705,17734,17032,17734,18205,18081,18081,18205,18725,18562,19195,18562,18725,19266,
 19091,19705,19705,19091,19266,21407,19643,20267,20228,20267,19643,21407,22725,21826,20853,20806,
 20806,20853,21826,22725,23170,23170,21407,21400,21407,23170,23170,24598,23786,22018,22018,23786,
 24598,25251,24465,22654,24465,25251,25972,25172,25172,25972,26722,27969,26722,29692,29692,31521,
]);
/** dv_iweight_248 (dvdec.c). */
export const DV_IWEIGHT_248:readonly number[]=Object.freeze([
 32768,16384,16705,16705,17734,17734,17734,17734,18081,18081,18725,18725,21407,21407,19091,19091,
 19195,19195,18205,18205,18725,18725,19705,19705,20267,20267,21826,21826,23170,23170,20806,20806,
 20267,20267,19266,19266,21407,21407,20853,20853,21400,21400,23786,23786,24465,24465,22018,22018,
 23170,23170,22725,22725,24598,24598,24465,24465,25172,25172,27969,27969,25972,25972,29692,29692,
]);
/** The DV100 "inverse" weights, the zig-zagged spec weights (dv_iweight_1080_y/c, dv_iweight_720_y/c). */
export const DV_IWEIGHT_1080_Y:readonly number[]=Object.freeze([
 128,16,16,17,17,17,18,18,18,18,18,18,19,18,18,19,19,19,19,19,19,42,38,40,40,40,38,42,44,43,41,41,
 41,41,43,44,45,45,42,42,42,45,45,48,46,43,43,46,48,49,48,44,48,49,101,98,98,101,104,109,104,116,116,123,
]);
export const DV_IWEIGHT_1080_C:readonly number[]=Object.freeze([
 128,16,16,17,17,17,25,25,25,25,26,25,26,25,26,26,26,27,27,26,26,42,38,40,40,40,38,42,44,43,41,41,
 41,41,43,44,91,91,84,84,84,91,91,96,93,86,86,93,96,197,191,177,191,197,203,197,197,203,209,219,209,232,232,246,
]);
export const DV_IWEIGHT_720_Y:readonly number[]=Object.freeze([
 128,16,16,17,17,17,18,18,18,18,18,18,19,18,18,19,19,19,19,19,19,42,38,40,40,40,38,42,44,43,41,41,
 41,41,43,44,68,68,63,63,63,68,68,96,92,86,86,92,96,98,96,88,96,98,202,196,196,202,208,218,208,232,232,246,
]);
export const DV_IWEIGHT_720_C:readonly number[]=Object.freeze([
 128,24,24,26,26,26,36,36,36,36,36,36,38,36,36,38,38,38,38,38,38,84,76,80,80,80,76,84,88,86,82,82,
 82,82,86,88,182,182,168,168,168,182,182,192,186,192,172,186,192,394,382,354,382,394,406,394,394,406,418,438,418,464,464,492,
]);
/** DV100 quantization quanta by QNO (dv100_qstep). */
export const DV100_QSTEP:readonly number[]=Object.freeze([1,1,2,3,4,5,6,7,8,16,18,20,22,24,28,52]);
