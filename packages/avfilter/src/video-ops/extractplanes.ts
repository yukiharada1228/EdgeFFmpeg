// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_extractplanes.c (the extractplanes filter: extractplanes_options, init,
// query_formats, config_input, config_output, extract_from_packed, extract_plane and activate) and the packed and planar
// branches of libavfilter/drawutils.c ff_fill_rgba_map. See ../../NOTICE-EXTRACTPLANES.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import type {FilterToken,FilterPads} from '../filter-topology.js';
import {VideoFilterInitError,defineVideoOperator} from './descriptor.js';
import type {VideoFrameOptions,VideoShape,VideoSize} from './descriptor.js';
import {alphaextractPixelFormats} from './alphaextract.js';
import {negotiableDescriptor} from './formats.js';
import {finishNativeOptions,nativeFlagsOption,nativeInit,optionRefusal,scanNativeOptions} from './native-option-values.js';
/** requested is the planes flags value as the option stores it; planes is init's map: the plane index (0..3) behind each
 * output pad, in pad order, before config_input remaps RGB inputs through ff_fill_rgba_map. */
export type ExtractplanesStep={readonly name:'extractplanes';readonly requested:number;readonly planes:readonly number[]};
const PLANE_R=0x01,PLANE_G=0x02,PLANE_B=0x04,PLANE_A=0x08,PLANE_Y=0x10,PLANE_U=0x20,PLANE_V=0x40;
const BE=1,PLANAR=16,RGB=32,ALPHA=128;
/** The AV_OPT_TYPE_CONST entries of the "flags" unit. */
const planeConstants:ReadonlyMap<string,number>=new Map([['y',PLANE_Y],['u',PLANE_U],['v',PLANE_V],['r',PLANE_R],['g',PLANE_G],['b',PLANE_B],['a',PLANE_A]]);
/** query_formats' in_pixfmts_le (EIGHTBIT_FORMATS, HIGHDEPTH_FORMATS(LE), FLOAT_FORMATS(LE)) in declared order; the list
 * alphaextract shares. */
export const extractplanesPixelFormats:readonly string[]=alphaextractPixelFormats;
/** The output lists of query_formats for a little-endian input depth (out8_pixfmts .. out32le_pixfmts): any other depth
 * takes out32le_pixfmts, as the else branch does. */
const outputByDepth:Readonly<Record<number,string>>=Object.freeze({8:'gray',9:'gray9le',10:'gray10le',12:'gray12le',14:'gray14le',16:'gray16le'});
/** The input formats whose frames the kernels here read: the eight-bit packed and planar layouts and the planar
 * 10/16-bit layouts with frame storage. yuvj links carry their planar storage name. */
const kernelFormats:ReadonlySet<string>=new Set(['yuv420p','yuva420p','yuv422p','yuv444p','gray','ya8','rgb24','bgr24','rgba','bgra','argb','abgr','rgb0','bgr0','0rgb','0bgr','gbrp','yuv420p10le','yuv422p10le','yuv444p10le','yuv420p16le','gray10le','gray16le']);
/** ff_fill_rgba_map: byte offsets (packed) or planes (GBRP) of R, G, B and A; A is 3 when no component sits at offset 0. */
const rgbaMaps:Readonly<Record<string,readonly [number,number,number,number]>>=Object.freeze({rgb24:[0,1,2,3],bgr24:[2,1,0,3],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0],rgb0:[0,1,2,3],bgr0:[2,1,0,3],'0rgb':[1,2,3,0],'0bgr':[3,2,1,0],gbrp:[2,0,1,3]});
/**
 * extractplanes_options and init: planes is AV_OPT_TYPE_FLAGS (default 1, the r constant; flags skip the range check),
 * the only shorthand. init appends one output pad per bit of (planes & 0xf) | (planes >> 4), in bit order, so y and r
 * (and u/g, v/b) name the same plane index. enable= fails (no timeline flag) and the generic options are refused. A value
 * selecting no plane would give a filter without outputs, which is refused.
 */
export function parseExtractplanesOptions(args:string|null):ExtractplanesStep{
 let requested=1;
 nativeInit(()=>{
  const scan=scanNativeOptions('extractplanes',args,['planes']);
  for(const {value}of scan.options)requested=nativeFlagsOption('extractplanes','planes',value,requested,1,0xff,1,planeConstants);
  finishNativeOptions('extractplanes',scan,false);
 });
 const mask=(requested&0xf)|(requested>>4),planes:number[]=[];
 for(let i=0;i<4;i++)if(mask&(1<<i))planes.push(i);
 if(!planes.length)throw optionRefusal(`extractplanes planes=${requested} selects no output plane, which is not implemented`);
 return Object.freeze({name:'extractplanes',requested,planes:Object.freeze(planes)});
}
const pads=(token:FilterToken):FilterPads<ExtractplanesStep>=>{const configuration=parseExtractplanesOptions(token.options);return {inputs:1,outputs:configuration.planes.length,configuration};};
/**
 * query_formats' output list. Native reads the formats its input link's source offers (incfg): the depth and endianness of
 * the first one choose the list, and any other depth or endianness among them returns EAGAIN (undefined here) until format
 * merging narrows them. A big-endian first candidate selects in_pixfmts_be and the big-endian gray outputs, which are not
 * implemented.
 */
export function extractplanesOutputFormats(candidates:readonly string[]):readonly string[]|undefined{
 const first=candidates[0]===undefined?undefined:negotiableDescriptor(candidates[0]);if(!first)return undefined;
 const depth=first.depths[0]!,be=first.flags&BE;
 for(const name of candidates.slice(1)){const d=negotiableDescriptor(name);if(!d||d.depths[0]!==depth||(d.flags&BE)!==be)return undefined;}
 if(be)throw optionRefusal(`extractplanes input offering the big-endian ${first.name} first is not implemented (Native selects in_pixfmts_be and big-endian gray outputs)`);
 return Object.freeze([outputByDepth[depth]??'grayf32le']);
}
/** config_input and init for one negotiated input format: the plane (planar) or byte offset (packed) each output reads. */
export interface ExtractplanesLayout {readonly format:string;readonly map:readonly number[];readonly packed:boolean;readonly depth:number;readonly step:number;readonly log2ChromaW:number;readonly log2ChromaH:number;readonly output:string}
/**
 * config_input: the planes a format offers (R|G|B for RGB formats, else Y and U|V with three or more components, A with
 * the alpha flag); any other requested bit fails with EINVAL. depth is comp[0].depth >> 3, step the padded bytes per
 * pixel, packed a non-planar format with several components; RGB inputs remap each pad's plane index through
 * ff_fill_rgba_map. Formats without a kernel here are refused, and so is ya8's alpha plane: ya8 is packed but not RGB,
 * so map stays 3 and extract_from_packed reads src[x * 2 + 3], the next pixel's alpha and past the row for the last one.
 */
export function extractplanesLayout(format:string,step:ExtractplanesStep):ExtractplanesLayout{
 const d=negotiableDescriptor(format);if(!d)throw new Error(`Unknown extractplanes input format ${format}`);
 const available=(d.flags&RGB?PLANE_R|PLANE_G|PLANE_B:PLANE_Y|(d.components>2?PLANE_U|PLANE_V:0))|(d.flags&ALPHA?PLANE_A:0);
 if(step.requested&~available)throw new VideoFilterInitError('Requested planes not available.',234);
 if(!kernelFormats.has(format))throw optionRefusal(`extractplanes input ${format} is not implemented`);
 const packed=!(d.flags&PLANAR)&&d.components>1,rgba=rgbaMaps[format];
 if(format==='ya8'&&step.planes.includes(3))throw optionRefusal('extractplanes alpha plane of a ya8 input is not implemented (Native reads the next pixel\'s alpha and past the row)');
 const map=step.planes.map(plane=>d.flags&RGB?rgba![plane]!:plane);
 return Object.freeze({format,map:Object.freeze(map),packed,depth:d.depths[0]!>>3,step:d.paddedBits>>3,log2ChromaW:d.log2ChromaW,log2ChromaH:d.log2ChromaH,output:outputByDepth[d.depths[0]!]??'grayf32le'});
}
/** config_output: pads reading plane 1 or 2 (after the remap) get AV_CEIL_RSHIFT of the input size by the chroma shifts. */
export function extractplanesPadGeometry(step:ExtractplanesStep,input:VideoShape,pad:number):VideoSize{
 const layout=extractplanesLayout(input.format,step),index=layout.map[pad];if(index===undefined)throw new Error('extractplanes output pad out of range');
 if(index===1||index===2)return {width:-(-input.width>>layout.log2ChromaW),height:-(-input.height>>layout.log2ChromaH)};
 return {width:input.width,height:input.height};
}
/**
 * extract_plane for one output pad: a gray frame of the pad size with the input's properties (av_frame_copy_props) and
 * AVCOL_RANGE_JPEG when the remapped index is 3 (the alpha plane, or the packed byte 3: abgr's and 0bgr's red), from extract_from_packed (depth bytes at x * step + comp * depth) or
 * av_image_copy_plane of the input plane's av_image_fill_linesizes width.
 */
export function extractplanesVideoFrame(frame:VideoFrameData,step:ExtractplanesStep,pad:number,options:VideoFrameOptions):VideoFrameData{
 options.signal?.throwIfAborted();
 const source=pixelLayout(frame.pixelFormat,frame.width,frame.height),layout=extractplanesLayout(source.pixelFormat,step),index=layout.map[pad];
 if(index===undefined)throw new Error('extractplanes output pad out of range');
 if(frame.planes.length!==source.planes.length||frame.linesizes.length!==source.planes.length)throw new Error('Invalid extractplanes plane count');
 for(const [p,plane]of source.planes.entries()){const data=frame.planes[p],stride=frame.linesizes[p];if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||data.length<stride!*(plane.height-1)+plane.rowBytes)throw new Error('Invalid extractplanes plane storage');}
 const {width,height}=extractplanesPadGeometry(step,{format:source.pixelFormat,width:frame.width,height:frame.height},pad),target=pixelLayout(layout.output,width,height);
 if(!Number.isSafeInteger(options.maxFrameBytes)||target.bytes>options.maxFrameBytes)throw new Error('extractplanes frame exceeds allocation limit');
 const out=new Uint8Array(target.bytes),rowBytes=target.planes[0]!.rowBytes;
 if(layout.packed){
  const data=frame.planes[0]!,stride=frame.linesizes[0]!,size=layout.depth,stepBytes=layout.step,offset=index*size;
  for(let y=0;y<height;y++){options.signal?.throwIfAborted();const row=y*stride,to=y*rowBytes;for(let x=0;x<width;x++)for(let b=0;b<size;b++)out[to+x*size+b]=data[row+x*stepBytes+offset+b]!;}
 }else{
  const data=frame.planes[index],stride=frame.linesizes[index],plane=source.planes[index];if(!data||stride===undefined||!plane||plane.rowBytes!==rowBytes||plane.height!==height)throw new Error('extractplanes plane differs from the configured output');
  for(let y=0;y<height;y++){options.signal?.throwIfAborted();out.set(data.subarray(y*stride,y*stride+rowBytes),y*rowBytes);}
 }
 return {width,height,pixelFormat:target.pixelFormat,planes:[out],linesizes:[rowBytes],pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata,...(index===3?{colorRange:2}:{})}};
}
/**
 * One gray output pad per selected plane from a single input; each output pad's size and the shared output format follow
 * the negotiated input (query_formats' depth-matched gray list). Single-plane selections run on linear chains; several
 * planes need a filter graph. Runtime commands are refused (the filter has no process_command).
 */
export const extractplanesOperator=defineVideoOperator<ExtractplanesStep>({name:'extractplanes',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,
 examples:['extractplanes=y','format=rgba,extractplanes=a','format=yuv420p,extractplanes=u,hflip','format=gbrp,extractplanes=g'],
 parse:pads,
 formats:()=>extractplanesPixelFormats,
 dynamicOutputFormats:(_step,candidates)=>extractplanesOutputFormats(candidates),
 validate:(pixelFormat,step)=>{extractplanesLayout(pixelFormat,step);},
 geometry:(step,[input])=>{if(!input)throw new Error('extractplanes needs one input');return extractplanesPadGeometry(step,input,0);},
 padGeometry:(step,[input],pad)=>{if(!input)throw new Error('extractplanes needs one input');return extractplanesPadGeometry(step,input,pad);},
 frame:(frame,step,options)=>extractplanesVideoFrame(frame,step,0,options),
 padFrame:(frame,step,pad,options)=>extractplanesVideoFrame(frame,step,pad,options)});
