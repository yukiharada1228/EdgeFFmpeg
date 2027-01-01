// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_extractplanes.c (the alphaextract filter only). See ../../NOTICE-KEYING.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {frameStorageFormat,negotiableDescriptors} from './formats.js';
import {checkFrame} from './keying-common.js';
export type AlphaextractStep={readonly name:'alphaextract'};
const eight='yuv410p yuv411p yuv440p yuv420p yuva420p yuv422p yuva422p yuvj420p yuvj422p yuvj440p yuvj444p yuvj411p yuv444p yuva444p gray ya8 rgb24 bgr24 rgba bgra argb abgr rgb0 bgr0 0rgb 0bgr gbrp gbrap';
const high='ya16le gray9le gray10le gray12le gray14le gray16le yuv420p16le yuva420p16le yuv422p16le yuva422p16le yuv444p16le yuva444p16le rgb48le bgr48le rgba64le bgra64le gbrp16le gbrap16le yuv420p10le yuv422p10le yuv444p10le yuv440p10le yuva420p10le yuva422p10le yuva444p10le yuv420p12le yuv422p12le yuv444p12le yuv440p12le yuva422p12le yuva444p12le gbrp10le gbrap10le gbrp12le gbrap12le yuv420p9le yuv422p9le yuv444p9le yuva420p9le yuva422p9le yuva444p9le gbrp9le gbrp14le gbrap14le yuv420p14le yuv422p14le yuv444p14le';
const floats='grayf32le rgbf32le rgbaf32le gbrpf32le gbrapf32le';
/** query_formats' in_pixfmts_le (EIGHTBIT_FORMATS, HIGHDEPTH_FORMATS(LE), FLOAT_FORMATS(LE)) in declared order. */
export const alphaextractPixelFormats:readonly string[]=Object.freeze(`${eight} ${high} ${floats}`.split(' '));
/** The output list for an eight-bit input link (out8_pixfmts). Deeper inputs have no frame storage here and are refused
 * before their gray9..grayf32 outputs would matter. */
export const alphaextractOutputFormats:readonly string[]=Object.freeze(['gray']);
/** The packed and planar eight-bit alpha sources with frame storage here: the alpha byte offset (rgba_map[A]) of the
 * packed layouts, or plane 3 of yuva420p. */
const alphaSources:Readonly<Record<string,number>>=Object.freeze({rgba:3,bgra:3,argb:0,abgr:0,yuva420p:-1});
const ALPHA=128;
/** alphaextract has no private class: any option but the generic ones fails like avfilter_init_dict; enable= fails as
 * the filter has no timeline flag, and the generic thread options are refused. */
export function parseAlphaextractOptions(options:string|null):AlphaextractStep{
 for(const {key}of filterOptions(options,[],rest=>new VideoFilterParseError(`No option name near '${rest}'`))){
  if(key==='enable')throw new VideoFilterParseError("Timeline ('enable' option) not supported with filter 'alphaextract'",176);
  if(['threads','thread_type','extra_hw_frames'].includes(key))throw new VideoFilterParseError(`alphaextract generic option ${key} is not implemented`,1,'unsupported-filter');
  throw new VideoFilterParseError(`Error applying option '${key}' to filter 'alphaextract': Option not found`,8);
 }
 return Object.freeze({name:'alphaextract'});
}
/** config_input: requested_planes is PLANE_A, so a negotiated format without AV_PIX_FMT_FLAG_ALPHA fails with EINVAL.
 * Any other alpha format with frame storage here but no extraction port is refused before output. That is ya8: it is
 * packed but not RGB, so map[0] stays 3 and extract_from_packed reads src[x * 2 + 3], the next pixel's alpha, and for the
 * last column the byte past the row, whose value depends on the upstream buffer's linesize and padding. */
export function validateAlphaextractFormat(pixelFormat:string):void{
 const descriptor=negotiableDescriptors.find(entry=>entry.name===pixelFormat);
 if(descriptor&&!(descriptor.flags&ALPHA))throw new VideoFilterParseError('Requested planes not available.',234);
 if(descriptor&&frameStorageFormat(pixelFormat)&&!Object.hasOwn(alphaSources,pixelFormat))throw new VideoFilterParseError(`alphaextract input ${pixelFormat} is not implemented`,1,'unsupported-filter');
}
/** extract_plane for output 0 (map[0] = 3): a gray frame of the input size with the input's properties and
 * AVCOL_RANGE_JPEG, from the packed alpha byte (extract_from_packed, depth 1, step 4) or the alpha plane. */
export function alphaextractVideoFrame(frame:VideoFrameData,options:VideoFrameOptions):VideoFrameData{
 options.signal?.throwIfAborted();
 const layout=checkFrame(frame,Object.keys(alphaSources),options.maxFrameBytes,'Alphaextract'),offset=alphaSources[layout.pixelFormat]!,{width,height}=frame,out=new Uint8Array(width*height);
 if(offset>=0){const data=frame.planes[0]!,stride=frame.linesizes[0]!;for(let y=0;y<height;y++){options.signal?.throwIfAborted();for(let x=0;x<width;x++)out[y*width+x]=data[y*stride+x*4+offset]!;}}
 else{const data=frame.planes[3]!,stride=frame.linesizes[3]!;for(let y=0;y<height;y++){options.signal?.throwIfAborted();out.set(data.subarray(y*stride,y*stride+width),y*width);}}
 return {width,height,pixelFormat:'gray',planes:[out],linesizes:[width],pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata,colorRange:2}};
}
/** A stateless format-changing frame operator: every alpha-capable input negotiates its own format and the output is gray.
 * Runtime commands are refused (the filter has no process_command). */
export const alphaextractOperator=defineVideoOperator<AlphaextractStep>({name:'alphaextract',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,
 examples:['format=rgba,alphaextract','format=yuva420p,alphaextract','format=argb,alphaextract,hflip'],
 parse:(token:FilterToken)=>singlePad(parseAlphaextractOptions(token.options)),
 formats:()=>alphaextractPixelFormats,
 outputFormats:()=>alphaextractOutputFormats,
 validate:pixelFormat=>validateAlphaextractFormat(pixelFormat),
 geometry:(_step,[input])=>{if(!input)throw new Error('alphaextract needs one input');return {width:input.width,height:input.height};},
 frame:(frame,_step,options)=>alphaextractVideoFrame(frame,options)});
