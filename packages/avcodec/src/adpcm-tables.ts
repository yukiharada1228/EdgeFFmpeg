/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavcodec/adpcm_data.c tables shared by the IMA-family ADPCM codecs (adpcm_ima_wav,
 * adpcm_ima_qt, adpcm_swf) and adpcm_yamaha, plus the swf_index_tables of libavcodec/adpcm.c.
 * See ../NOTICE-ADPCM-QT-SWF-YAMAHA and ../COPYING.LGPLv2.1.
 */
/** ff_adpcm_step_table (89 entries). */
export const ADPCM_STEP_TABLE:readonly number[]=Object.freeze([7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767]);
/** ff_adpcm_index_table. */
export const ADPCM_INDEX_TABLE:readonly number[]=Object.freeze([-1,-1,-1,-1,2,4,6,8,-1,-1,-1,-1,2,4,6,8]);
/** ff_adpcm_yamaha_difflookup. */
export const ADPCM_YAMAHA_DIFFLOOKUP:readonly number[]=Object.freeze([1,3,5,7,9,11,13,15,-1,-3,-5,-7,-9,-11,-13,-15]);
/** ff_adpcm_yamaha_indexscale. */
export const ADPCM_YAMAHA_INDEXSCALE:readonly number[]=Object.freeze([230,230,230,230,307,409,512,614,230,230,230,230,307,409,512,614]);
/** adpcm.c swf_index_tables, indexed by code size - 2 (2- to 5-bit codes). */
export const ADPCM_SWF_INDEX_TABLES:readonly (readonly number[])[]=Object.freeze([
 Object.freeze([-1,2]),
 Object.freeze([-1,-1,2,4]),
 Object.freeze([-1,-1,-1,-1,2,4,6,8]),
 Object.freeze([-1,-1,-1,-1,-1,-1,-1,-1,1,2,4,6,8,10,13,16])
]);
export const clipInt16=(value:number):number=>value<-32768?-32768:value>32767?32767:value;
export const clipStepIndex=(value:number):number=>value<0?0:value>88?88:value;
/**
 * adpcm_ima_compress_sample (adpcmenc.c): C int arithmetic, truncating division, av_clip_int16 and av_clip(…, 0, 88).
 * Shared by adpcm_ima_wav and adpcm_swf.
 */
export function imaCompressSample(status:{prevSample:number;stepIndex:number},sample:number):number{
 const delta=sample-status.prevSample,step=ADPCM_STEP_TABLE[status.stepIndex]!;
 const nibble=Math.min(7,Math.trunc(Math.abs(delta)*4/step))+(delta<0?8:0);
 status.prevSample=clipInt16(status.prevSample+Math.trunc(step*ADPCM_YAMAHA_DIFFLOOKUP[nibble]!/8));
 status.stepIndex=clipStepIndex(status.stepIndex+ADPCM_INDEX_TABLE[nibble]!);
 return nibble;
}
