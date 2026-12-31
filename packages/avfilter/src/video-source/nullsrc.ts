// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vsrc_testsrc.c (nullsrc_init, nullsrc_fill_picture, the nullsrc/yuvtestsrc class).
// See ../../NOTICE-VIDEO-SOURCES and docs/contributing/video-sources.md.

/**
 * nullsrc has no query_formats (every format negotiates) and an empty fill_picture: frames carry the untouched
 * ff_get_video_buffer pool memory. The pinned reference hands out freshly allocated, zero pages for these frames, so
 * the port emits zero bytes, and only for byte-addressed formats without a palette, alpha-free padding semantics or
 * bitstream packing questions.
 */
export const nullsrcPixelFormats:readonly string[]=Object.freeze(['yuv420p','yuv422p','yuv444p','yuva420p','nv12','nv21','gray','rgb24','bgr24','rgba','bgra','argb','abgr','rgb0','bgr0','0rgb','0bgr','gbrp','ya8','gray16be','rgb48be','rgba64be','rgb565le','bgr565le','rgb555le','bgr555le','rgb444le','bgr444le']);
export function createNullsrcRenderer():(index:bigint,output:Uint8Array)=>void {
 return (_index,output)=>{output.fill(0);};
}
