// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vsrc_testsrc.c (color_options, color_init, color_query_formats,
// color_config_props, color_fill_picture) with libavfilter/drawutils.c through ../video-pad.js.
// See ../../NOTICE-VIDEO-SOURCES and docs/contributing/video-sources.md.
import {padColorBytes,padFilledFrame,padNativePixelFormats,padPixelFormats} from '../video-pad.js';
import {commonVideoSourceOptions} from './options.js';
import type {VideoSourceOption} from './options.js';

/** color_options in AVOption order: color/c, then COMMON_OPTIONS. */
export const colorOptions:readonly VideoSourceOption[]=Object.freeze([
 {name:'color',field:'color',type:{kind:'color',defaultValue:[0,0,0,255]}},
 {name:'c',field:'color',type:{kind:'color',defaultValue:[0,0,0,255]}},
 ...commonVideoSourceOptions
] as const);
/** color_query_formats: ff_draw_supported_pixel_formats(0) of the pinned build, in AVPixelFormat order. */
export const colorNativePixelFormats:readonly string[]=padNativePixelFormats;
/** The members drawn here: ff_draw_color and ff_fill_rectangle as ported for pad (BT.601 MPEG-range YUV, full-range gray, RGB as is). */
export const colorPixelFormats:readonly string[]=Object.freeze(padNativePixelFormats.filter(format=>padPixelFormats.includes(format)));
/**
 * color_config_props draws the color once (draw_once): ff_draw_color for the negotiated link, then ff_fill_rectangle over the
 * whole frame. Every frame repeats the same bytes.
 */
export function createColorRenderer(format:string,width:number,height:number,rgba:readonly [number,number,number,number]):(index:bigint,output:Uint8Array)=>void {
 const frame=padFilledFrame(format,width,height,padColorBytes(format,rgba),{maxFrameBytes:2147483647});
 let offset=0;const picture=new Uint8Array(frame.planes.reduce((sum,plane)=>sum+plane.length,0));
 for(const plane of frame.planes){picture.set(plane,offset);offset+=plane.length;}
 return (_index,output)=>{output.set(picture);};
}
