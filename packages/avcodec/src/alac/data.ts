// SPDX-License-Identifier: LGPL-2.1-or-later
// Port of the pinned FFmpeg 9.0.2 libavcodec/alac_data.c and alac_data.h (commit 946fcce0). See ../../NOTICE-ALAC.

/** enum AlacRawDataBlockType. */
export const ALAC_TYPE_SCE=0,ALAC_TYPE_CPE=1,ALAC_TYPE_CCE=2,ALAC_TYPE_LFE=3,ALAC_TYPE_DSE=4,ALAC_TYPE_PCE=5,ALAC_TYPE_FIL=6,ALAC_TYPE_END=7;
export const ALAC_MAX_CHANNELS=8;
export const ALAC_EXTRADATA_SIZE=36;
/** ff_alac_channel_layout_offsets: the frame channel of the n-th coded channel. */
export const ALAC_CHANNEL_LAYOUT_OFFSETS:readonly (readonly number[])[]=Object.freeze([
 [0],[0,1],[2,0,1],[2,0,1,3],[2,0,1,3,4],[2,0,1,4,5,3],[2,0,1,4,5,6,3],[2,6,7,0,1,4,5,3]
].map(row=>Object.freeze(row)));
/** ff_alac_channel_elements: SCE/CPE order per channel count. */
export const ALAC_CHANNEL_ELEMENTS:readonly (readonly number[])[]=Object.freeze([
 [ALAC_TYPE_SCE],[ALAC_TYPE_CPE],[ALAC_TYPE_SCE,ALAC_TYPE_CPE],[ALAC_TYPE_SCE,ALAC_TYPE_CPE,ALAC_TYPE_SCE],
 [ALAC_TYPE_SCE,ALAC_TYPE_CPE,ALAC_TYPE_CPE],[ALAC_TYPE_SCE,ALAC_TYPE_CPE,ALAC_TYPE_CPE,ALAC_TYPE_SCE],
 [ALAC_TYPE_SCE,ALAC_TYPE_CPE,ALAC_TYPE_CPE,ALAC_TYPE_SCE,ALAC_TYPE_SCE],[ALAC_TYPE_SCE,ALAC_TYPE_CPE,ALAC_TYPE_CPE,ALAC_TYPE_CPE,ALAC_TYPE_SCE]
].map(row=>Object.freeze(row)));
/**
 * ff_alac_ch_layouts as native channel masks and names: mono, stereo, surround (3.0), 4.0, 5.0(back), 5.1(back),
 * 6.1(back) and 7.1(wide) (AV_CHANNEL_LAYOUT_7POINT1_WIDE_BACK).
 */
export const ALAC_CHANNEL_LAYOUTS:readonly {readonly mask:number;readonly name:string}[]=Object.freeze([
 {mask:0x4,name:'mono'},{mask:0x3,name:'stereo'},{mask:0x7,name:'3.0'},{mask:0x107,name:'4.0'},{mask:0x37,name:'5.0'},
 {mask:0x3f,name:'5.1'},{mask:0x13f,name:'6.1(back)'},{mask:0xff,name:'7.1(wide)'}
].map(layout=>Object.freeze(layout)));
