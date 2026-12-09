import {ExecutionError} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {filterTopologyNames,chainOnlyVideoOperator} from '@edge-ffmpeg/avfilter';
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
