import {ExecutionError} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {filterTopologyNames,chainOnlyVideoOperator,videoOperator} from '@edge-ffmpeg/avfilter';
/** Filter graph options whose value is a graph description. */
const graphOption=(name:string)=>name==='-vf'||name==='-af'||name==='-lavfi'||name==='-filter_complex'||name==='-filter'||name.startsWith('-filter:');
/**
 * Frame-selecting operators (trim) and chain-only operators (pad) run on the activation actors and the timed executor only, reached through
 * createTimedVideoBackend. The media backend's linear, frame graph and replay paths have no Native evidence for
 * them, so the command is refused before any input or output opens instead of failing as an unknown filter.
 */
export function refuseMediaFrameSelection(command:ParsedCommand):void {
 for(const option of [...command.global,...command.inputs.flatMap(file=>file.options),...command.outputs.flatMap(file=>file.options)]){
  if(!graphOption(option.name)||!option.value)continue;
  let names:readonly string[];try{names=filterTopologyNames(option.value);}catch{continue;}
  const selecting=names.find(name=>chainOnlyVideoOperator(name));
  if(selecting)throw new ExecutionError('unsupported-filter',`${selecting} is implemented only on the timed video backend with declared rawvideo input`);
 }
}
/** Muxers whose rawvideo packets carry no colour property (frame hashes and raw planes). */
const colorFreeMuxers=new Set(['rawvideo','framecrc','framemd5']);
/**
 * Operators writing the frame colour properties (colorspace): Native's encoder takes them from the first filtered frame and
 * the muxers and encoders that record them (yuv4mpegpipe's XCOLORRANGE, the MPEG-1/2 sequence display extension, the PNG
 * colour chunks, Matroska Colour, MOV colr, ...) would differ here, where those outputs take their colour properties from
 * the input or the options. Every output of such a command must be rawvideo in a rawvideo, framecrc or framemd5 muxer.
 */
export function refuseColorPropertyOutputs(command:ParsedCommand):void {
 for(const option of [...command.global,...command.outputs.flatMap(file=>file.options)]){
  if(!graphOption(option.name)||!option.value)continue;
  let names:readonly string[];try{names=filterTopologyNames(option.value);}catch{continue;}
  const writer=names.find(name=>videoOperator(name)?.colorPropertyConversion!==undefined);
  if(!writer)continue;
  for(const file of command.outputs){
   const format=file.options.filter(entry=>entry.name==='-f').at(-1)?.value??null;
   const codec=file.options.filter(entry=>['-c:v','-vcodec','-codec:v','-c','-codec'].includes(entry.name)).at(-1)?.value??'rawvideo';
   if(format===null||!colorFreeMuxers.has(format)||codec!=='rawvideo')throw new ExecutionError('unsupported-filter',`${writer} with ${format===null?`output ${file.url}`:`-f ${format}`}${codec==='rawvideo'?'':` -c:v ${codec}`} is not implemented (Native's encoder and muxer record the colour properties ${writer} sets); use -f rawvideo, framecrc or framemd5 with the rawvideo encoder`);
  }
 }
}
