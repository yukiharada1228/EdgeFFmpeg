// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_mergeplanes.c (mergeplanes_options, init, query_formats, config_output,
// process_frame) with ff_framesync_init/ff_framesync_configure defaults of libavfilter/framesync.c and set_string_fmt of
// libavutil/opt.c. See ../../NOTICE-MERGEPLANES.
import {pixelLayout,resolveVideoPixelFormatName} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import type {FilterToken,FilterPads} from '../filter-topology.js';
import {defineVideoOperator} from './descriptor.js';
import type {VideoFrameOptions,VideoJoinSync,VideoShape,VideoSize} from './descriptor.js';
import {negotiableDescriptor,negotiableFormats} from './formats.js';
import {finishNativeOptions,llrint,nativeInit,nativeOptionError,nativeRealOption,optionRefusal,scanNativeOptions} from './native-option-values.js';
/** One output plane's source: the input pad and that input's plane. */
export interface MergeplanesMapping {readonly input:number;readonly plane:number}
/** format is the output pixel format; map has one entry per output plane (av_pix_fmt_count_planes); inputs is init's
 * nb_inputs, the highest mapped input plus one; shortest is the framesync default (0), which the executors read. */
export type MergeplanesStep={readonly name:'mergeplanes';readonly format:string;readonly map:readonly MergeplanesMapping[];readonly inputs:number;readonly shortest:false};
const BE=1,PLANAR=16;
const options=['mapping','format','map0s','map0p','map1s','map1p','map2s','map2p','map3s','map3p'] as const;
/** av_pix_fmt_count_planes for a table format: one plane per component for planar formats, except the semi-planar NV and
 * P0xx layouts with two; packed and single-component formats have one. */
export function mergeplanesPlaneCount(format:string):number{
 const d=negotiableDescriptor(format);if(!d)throw new Error(`Unknown pixel format ${format}`);
 if(d.components<=1||!(d.flags&PLANAR))return 1;
 return /^(nv\d|p\d)/.test(format)?2:d.components;
}
/** AV_OPT_TYPE_INT through set_string_number (av_expr_parse_and_eval with default/max/min/none/all, av_strtod's
 * hexadecimal included) and write_number's range check, stored with llrint. */
function intOption(name:string,text:string,minimum:number,maximum:number,fallback:number):number{return llrint(nativeRealOption('mergeplanes',name,text,minimum,maximum,fallback,false));}
/** set_string_fmt: av_get_pix_fmt of the name; Native then accepts a numeric strtol id, which is refused here, and 'none'
 * (-1) fails the [0, nb - 1] range check, which is refused as well. */
function formatOption(text:string):string{
 const name=resolveVideoPixelFormatName(text);if(name!==undefined&&negotiableDescriptor(name))return name;
 if(text==='none'||/^[ \t\n\v\f\r]*[+-]?(?:0[xX][0-9a-fA-F]+|\d+)$/.test(text))throw optionRefusal(`mergeplanes numeric or none format values (${text}) are not implemented`);
 if(name!==undefined)throw optionRefusal(`mergeplanes format ${name} is not implemented`);
 throw nativeOptionError(`Unable to parse "format" option value "${text}" as pixel format`,234);
}
/**
 * mergeplanes_options and init. The shorthand order is the option order (mapping, format, map0s, map0p, ...). init
 * rejects an output format that is not planar with two or more components; a mapping in [0, 0x33333333] fills the output
 * planes from the last one up, two hexadecimal digits each (plane low, input high), overriding mapNs/mapNp; a digit above
 * 3 fails. nb_inputs is the highest input an output plane maps plus one. enable= fails (no timeline flag).
 */
export function parseMergeplanesOptions(args:string|null):MergeplanesStep{return nativeInit(()=>parseOptions(args));}
function parseOptions(args:string|null):MergeplanesStep{
 const scan=scanNativeOptions('mergeplanes',args,[...options]);
 let mapping=-1,format='yuva444p';const map=[0,0,0,0].map(()=>({input:0,plane:0}));
 for(const {name,value}of scan.options){
  if(name==='mapping')mapping=intOption(name,value,-1,0x33333333,-1);
  else if(name==='format')format=formatOption(value);
  else{const index=Number(name[3]),field=name[4]==='s'?'input':'plane';map[index]![field]=intOption(name,value,0,3,0);}
 }
 finishNativeOptions('mergeplanes',scan,false);
 const d=negotiableDescriptor(format)!;
 if(!(d.flags&PLANAR)||d.components<2)throw nativeOptionError('Only planar formats with more than one component are supported.',234);
 const planes=mergeplanesPlaneCount(format);let m=mapping,inputs=0;
 for(let i=planes-1;i>=0;i--){
  if(m>=0&&m<=0x33333333){map[i]!.plane=m&0xf;m>>=4;map[i]!.input=m&0xf;m>>=4;}
  if(map[i]!.plane>3||map[i]!.input>3)throw nativeOptionError('Mapping with out of range input and/or plane number.',234);
  inputs=Math.max(inputs,map[i]!.input+1);
 }
 return Object.freeze({name:'mergeplanes',format,map:Object.freeze(map.slice(0,planes).map(entry=>Object.freeze({...entry}))),inputs,shortest:false});
}
const pads=(token:FilterToken):FilterPads<MergeplanesStep>=>{const configuration=parseMergeplanesOptions(token.options);return {inputs:configuration.inputs,outputs:1,configuration};};
/** query_formats: every pixel format whose first component has the output's depth, the same endianness above eight bits,
 * and one plane per component, in AVPixelFormat order; Native references the one list from every input, so the inputs
 * negotiate a single format. */
export function mergeplanesInputFormats(format:string):readonly string[]{
 const out=negotiableDescriptor(format)!,depth=out.depths[0]!;
 return Object.freeze(negotiableFormats.filter(name=>{const d=negotiableDescriptor(name)!;return d.depths[0]===depth&&(depth<=8||(d.flags&BE)===(out.flags&BE))&&mergeplanesPlaneCount(name)===d.components;}));
}
/** The output formats whose planes the kernel writes completely: the semi-planar layouts (NV12, ...) are refused, as
 * process_frame copies planewidth[1] samples of one component into their interleaved chroma rows and leaves the rest of
 * each row uninitialized. */
const refusedOutputs=(format:string)=>/^(nv\d|p\d)/.test(format);
const ceilShift=(value:number,shift:number)=>-(-value>>shift);
/** The plane sizes of a format at a size: planes 1 and 2 are chroma subsampled, 0 and 3 are full size. */
function planeSizes(format:string,width:number,height:number):{readonly widths:readonly number[];readonly heights:readonly number[]}{
 const d=negotiableDescriptor(format)!,cw=ceilShift(width,d.log2ChromaW),ch=ceilShift(height,d.log2ChromaH);
 return {widths:[width,cw,cw,width],heights:[height,ch,ch,height]};
}
/**
 * config_output in Native's order: the output takes input 0's size and aspect; an input whose sample aspect ratio differs
 * fails, then each output plane needs its input to have that plane, the output component's depth and the plane size.
 * Every failure is EINVAL.
 */
export function mergeplanesGeometry(step:MergeplanesStep,inputs:readonly VideoShape[]):VideoSize{
 if(inputs.length!==step.inputs)throw new Error('mergeplanes input count differs from its configuration');
 if(refusedOutputs(step.format))throw optionRefusal(`mergeplanes output format ${step.format} is not implemented (Native leaves part of its interleaved chroma plane uninitialized)`);
 const first=inputs[0]!,{width,height}=first,out=negotiableDescriptor(step.format)!,output=planeSizes(step.format,width,height);
 const ratio=(shape:VideoShape)=>shape.sampleAspectRatio??{num:0n,den:1n};
 for(const [index,input]of inputs.entries()){
  const a=ratio(input),b=ratio(first);
  if(a.num!==b.num||a.den!==b.den)throw nativeOptionError(`input #${index} link in${index} SAR ${a.num}:${a.den} does not match output link default SAR ${b.num}:${b.den}`,234);
 }
 for(const [i,{input,plane}]of step.map.entries()){
  const shape=inputs[input]!,d=negotiableDescriptor(shape.format)!,sizes=planeSizes(shape.format,shape.width,shape.height);
  if(plane+1>mergeplanesPlaneCount(shape.format))throw nativeOptionError(`input ${input} does not have ${plane} plane`,234);
  if(out.depths[i]!==d.depths[plane])throw nativeOptionError(`output plane ${i} depth ${out.depths[i]} does not match input ${input} plane ${plane} depth ${d.depths[plane]}`,234);
  if(output.widths[i]!==sizes.widths[plane])throw nativeOptionError(`output plane ${i} width ${output.widths[i]} does not match input ${input} plane ${plane} width ${sizes.widths[plane]}`,234);
  if(output.heights[i]!==sizes.heights[plane])throw nativeOptionError(`output plane ${i} height ${output.heights[i]} does not match input ${input} plane ${plane} height ${sizes.heights[plane]}`,234);
 }
 return {width,height};
}
/** ff_framesync_init then ff_framesync_configure with the framesync defaults (repeatlast 1, shortest 0, eof_action repeat):
 * every input sync 1 with EXT_STOP before and after. config_output gives the output input 0's time base and frame rate; each
 * event pts is rescaled from the framesync time base into it. */
export function mergeplanesJoinSync(inputs:number):VideoJoinSync{
 return Object.freeze({inputs:Object.freeze(Array.from({length:inputs},()=>Object.freeze({sync:1,before:'stop' as const,after:'stop' as const}))),clock:'first' as const});
}
/**
 * process_frame: a new frame (ff_get_video_buffer: no properties copied but the output link's sample aspect ratio, which
 * is input 0's, and the rescaled pts) whose plane i is
 * av_image_copy_plane of planewidth[i] * ((depth + 7) / 8) bytes (the depth of the input's component with the plane's
 * index) by planeheight[i] rows of the mapped input plane.
 */
export function mergeplanesVideoFrame(frames:readonly (VideoFrameData|null)[],step:MergeplanesStep,options:VideoFrameOptions):VideoFrameData{
 options.signal?.throwIfAborted();
 if(frames.length!==step.inputs||frames.some(frame=>!frame))throw new Error('mergeplanes requires a frame from every input');
 const first=frames[0]!,target=pixelLayout(step.format,first.width,first.height);
 if(!Number.isSafeInteger(options.maxFrameBytes)||target.bytes>options.maxFrameBytes)throw new Error('mergeplanes frame exceeds allocation limit');
 const out=new Uint8Array(target.bytes);
 for(const [i,{input,plane}]of step.map.entries()){
  const frame=frames[input]!,layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),d=negotiableDescriptor(layout.pixelFormat)!,source=layout.planes[plane],destination=target.planes[i]!;
  const data=frame.planes[plane],stride=frame.linesizes[plane],rowBytes=destination.width*((d.depths[plane]!+7)>>3);
  if(!source||!data||stride===undefined||frame.planes.length!==layout.planes.length||source.rowBytes<rowBytes||source.height<destination.height||rowBytes!==destination.rowBytes||data.length<stride*(destination.height-1)+rowBytes)throw new Error('mergeplanes input plane differs from the configured link');
  for(let y=0;y<destination.height;y++){options.signal?.throwIfAborted();out.set(data.subarray(y*stride,y*stride+rowBytes),destination.offset+y*rowBytes);}
 }
 return {width:first.width,height:first.height,pixelFormat:target.pixelFormat,planes:target.planes.map(plane=>out.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:target.planes.map(plane=>plane.rowBytes),pts:first.pts===null?null:{value:first.pts.value,timeBase:{...first.pts.timeBase}},metadata:first.metadata.sampleAspectRatio===undefined?{}:{sampleAspectRatio:first.metadata.sampleAspectRatio}};
}
/** N-input mergeplanes through framesync on the graph, stream, actor and timed paths (no linear path: several inputs).
 * Runtime commands are refused (the filter has no process_command). */
export const mergeplanesOperator=defineVideoOperator<MergeplanesStep>({name:'mergeplanes',role:'join',paths:['graph','stream','actor','timed'],refusesCommands:true,
 examples:['split=3[a][b][c];[a]format=gray[x];[b]format=gray,negate[y];[c]format=gray,hflip[z];[x][y][z]mergeplanes=0x001020:yuv444p','format=yuv420p,mergeplanes=0x000102:yuv420p'],
 parse:pads,
 formats:step=>mergeplanesInputFormats(step.format),
 outputFormats:step=>[step.format],
 geometry:(step,inputs)=>mergeplanesGeometry(step,inputs),
 combine:(frames,step,options)=>mergeplanesVideoFrame(frames,step,options),
 joinSync:(_step,inputs)=>mergeplanesJoinSync(inputs),
 stateful:()=>true});
