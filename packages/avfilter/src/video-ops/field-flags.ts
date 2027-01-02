// SPDX-License-Identifier: LGPL-2.1-or-later
// Frame flag provenance for the field filters: which upstream filters set AV_FRAME_FLAG_INTERLACED and
// AV_FRAME_FLAG_TOP_FIELD_FIRST as pinned FFmpeg does (vf_weave.c, vf_telecine.c, vf_setparams.c, vf_fieldorder.c, vf_fieldmatch.c,
// vf_separatefields.c; vf_scale.c scale_frame restores the input flags on its output), and whether the frame a filter receives is writable
// (av_frame_is_writable). See ../../NOTICE-INTERLACE.
import {videoOperator} from './registry.js';
import type {VideoUpstreamNode} from './descriptor.js';
import {optionRefusal} from './native-option-values.js';
/** The field filters of this family: their frames carry the flags exactly as Native sets them. */
export const fieldFamily:ReadonlySet<string>=new Set(['separatefields','weave','doubleweave','telecine','fieldorder','setfield','setparams','fieldmatch','decimate','detelecine']);
/** Filters that may leave a frame flagged interlaced or top field first (setparams and setfield only with a field mode). */
function setsFlags(node:VideoUpstreamNode):boolean{
 if(node.name==='setfield'||node.name==='setparams')return (node.step as {readonly mode?:number}).mode!==-1;
 return node.name==='weave'||node.name==='doubleweave'||node.name==='telecine'||node.name==='fieldorder'||node.name==='fieldmatch';
}
/** Pass-through nodes that hand the same frame on (no new buffer, flags untouched or set by the field family). */
const passThrough=new Set(['setfield','setparams','setpts','#ptsfloor','format','null','trim','select']);
/**
 * Flags of frames here are exact when every node between the nearest flag setter and the reader propagates them as Native:
 * identity, frame, resize, retime and select roles keep the event flags (vf_scale.c restores them after converting);
 * yadif and bwdif clear the interlaced flag and keep cur's top-field flag (yadif_common.c); other rate operators outside
 * the family rebuild frames without them. A chain without any flag setter
 * carries progressive, bottom-field frames only.
 */
export function requireFieldFlags(filter:string,upstream:readonly VideoUpstreamNode[]):void{
 for(const [index,node]of upstream.entries()){
  if(fieldFamily.has(node.name)||['source','#ptsfloor','scale','format','fps','yadif','bwdif'].includes(node.name))continue;
  const role=videoOperator(node.name)?.role;
  if(role==='identity'||role==='frame'||role==='resize'||role==='retime'||role==='select')continue;
  if(upstream.slice(index+1).some(setsFlags))throw optionRefusal(`${filter} after ${node.name} on frames with field flags set upstream is not implemented`);
 }
}
/**
 * Whether fieldorder may receive interlaced frames, and if so whether they are writable there. Walking upstream:
 * separatefields or a prog field mode ends the interlaced flag; a setter may set it. Pass-through nodes hand the same
 * buffer on; weave, doubleweave and converting scale frames are fresh and writable; telecine keeps a reference to its
 * output buffers; the decoder's frames are writable or not depending on thread timing. Any other node ahead of a setter
 * leaves writability unknown. Both are refused.
 */
export function fieldorderWritable(upstream:readonly VideoUpstreamNode[]):boolean{
 requireFieldFlags('fieldorder',upstream);
 // Does an interlaced frame reach fieldorder at all?
 let interlaced=false;
 for(const node of upstream){
  // separatefields, yadif and bwdif clear AV_FRAME_FLAG_INTERLACED on every frame they output.
  if(node.name==='separatefields'||node.name==='yadif'||node.name==='bwdif'||node.name==='source')break;
  if((node.name==='setfield'||node.name==='setparams')&&(node.step as {readonly mode?:number}).mode===2)break;
  if(setsFlags(node)&&node.name!=='fieldorder'){interlaced=true;break;}
 }
 if(!interlaced)return true;
 for(const node of upstream){
  if(passThrough.has(node.name)||node.name==='scale'&&!node.converts)continue;
  if(node.name==='weave'||node.name==='doubleweave'||node.name==='scale')return true;
  // telecine and detelecine keep references to their output buffers.
  if(node.name==='telecine'||node.name==='detelecine')return false;
  // The decoder's frame shares the packet buffer, which the decoder thread may still reference: Native's
  // av_frame_is_writable there depends on thread timing (in place or copied varies between runs).
  if(node.name==='source')throw optionRefusal('fieldorder of interlaced frames straight from the decoder is not implemented (Native processes them in place or copied depending on thread timing)');
  throw optionRefusal(`fieldorder after ${node.name} on interlaced frames is not implemented (the frame's writability is not reproduced)`);
 }
 return true;
}
