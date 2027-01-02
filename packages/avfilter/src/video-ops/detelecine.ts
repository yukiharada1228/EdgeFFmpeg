// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table, init, format query and configuration adapted from pinned FFmpeg libavfilter/vf_detelecine.c
// (detelecine_options, init, query_formats, config_input, config_output). See ../../NOTICE-IVTC.
import {createDetelecineConverter,detelecineClock,detelecineSettings} from '../video-ivtc.js';
import type {DetelecineSettings} from '../video-ivtc.js';
import {VideoFilterInitError,defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions,VideoUpstreamNode} from './descriptor.js';
import {finishNativeOptions,nativeIntOption,optionRefusal,scanNativeOptions} from './native-option-values.js';
import {fieldConstants} from './weave.js';
import {telecinePixelFormats} from './telecine.js';
import {videoOperator} from './registry.js';
export type DetelecineStep={readonly name:'detelecine';readonly settings:DetelecineSettings};
/**
 * detelecine_options: first_field (AV_OPT_TYPE_INT 0..1, default top), pattern (AV_OPT_TYPE_STRING, default "23") and
 * start_frame (AV_OPT_TYPE_INT 0..13). init fails with AVERROR_INVALIDDATA on an empty pattern, on a character outside 0-9
 * and on start_frame >= the digit sum (which a pattern of zeros only always is).
 */
export function parseDetelecineOptions(args:string|null):DetelecineStep{
 const scan=scanNativeOptions('detelecine',args,['first_field','pattern','start_frame']);let firstField=0,pattern='23',startFrame=0;
 for(const {name,value}of scan.options){
  if(name==='first_field')firstField=nativeIntOption('detelecine',name,value,0,1,0,fieldConstants);
  else if(name==='start_frame')startFrame=nativeIntOption('detelecine',name,value,0,13,0);
  else pattern=value;
 }
 finishNativeOptions('detelecine',scan,false);
 if(!pattern.length)throw new VideoFilterInitError('No pattern provided.',183);
 if(!/^[0-9]+$/.test(pattern))throw new VideoFilterInitError('Provided pattern includes non-numeric characters.',183);
 return Object.freeze({name:'detelecine' as const,settings:detelecineSettings(firstField as 0|1,pattern,startFrame)});
}
/** Nodes that hand the same frame on at once without holding it (pass-through in Native too). */
const passThrough=new Set(['null','setpts','#ptsfloor','trim','select','setfield','setparams','format','scale']);
/**
 * vf_detelecine.c overwrites its two output buffers (s->frame[0..1], handed on as av_frame_clone without
 * ff_inlink_make_frame_writable, unlike vf_telecine.c) on the next input frame. Native's pixels are therefore those of the
 * first reader after emission: a converting scale reads them at once, and the encoder thread races the next filter_frame
 * (25 differing framecrc in 25 runs of one command). The output here is the snapshot at emission, which is Native's output
 * with a copy filter after detelecine. Any other consumer reached through pass-through nodes may read the buffer after it
 * is overwritten, in an order this runtime does not reproduce, and is refused.
 */
export function detelecineDownstream(downstream:readonly VideoUpstreamNode[]):void{
 for(const node of downstream){
  if(node.name==='sink')return;
  if(node.name==='scale'&&node.converts)return;
  if(passThrough.has(node.name)&&!node.converts)continue;
  throw optionRefusal(`${node.name} after detelecine is not implemented (Native detelecine overwrites its output buffers while ${node.name} may still read them)`);
 }
}
/**
 * The same overwrite reaches a consumer inside the graph when detelecine's input queues several frames at once: the graph
 * then runs detelecine again (it precedes its consumer in the filter list) before the consumer has read the previous
 * outputs, so Native repeats frames (telecine,detelecine,copy gives A A B B where the snapshot is A A' B C). The decoder
 * and one-to-one filters hand over one frame per drain; rate operators upstream are refused.
 */
export function detelecineUpstream(upstream:readonly VideoUpstreamNode[]):void{
 for(const node of upstream){
  if(node.name==='source')return;
  const role=videoOperator(node.name)?.role;
  if(role==='identity'||role==='frame'||role==='resize'||role==='retime'||role==='select'||node.name==='#ptsfloor')continue;
  throw optionRefusal(`detelecine after ${node.name} is not implemented (Native detelecine overwrites its output buffers when several input frames are queued at once)`);
 }
}
const clock=(step:DetelecineStep,input:VideoRateClock):VideoRateClock=>{const {timeBase,frameRate}=detelecineClock(step.settings,input);return Object.freeze({timeBase,frameRate});};
/**
 * Actor and timed paths of single-input chains. The pattern digits give the fields each source frame lasted in the
 * telecined input; fields are paired back into frames and restamped in the time base times sum / 2n. Every non-paletted,
 * non-bitstream format with frame storage here runs (the same query as telecine).
 */
export const detelecineOperator=defineVideoOperator<never,DetelecineStep>({name:'detelecine',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['detelecine','detelecine=first_field=bottom:pattern=32:start_frame=1','format=gbrp,detelecine','hflip,detelecine=pattern=3322'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:parseDetelecineOptions(token.options)}),
 formats:()=>telecinePixelFormats,
 rateClock:(step,input)=>clock(step,input),
 rateConverter<F>(step:DetelecineStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
  return Object.assign(createDetelecineConverter<F>(step.settings,input,options),{outputClock:clock(step,input)});
 },
 upstreamStep:(step,upstream)=>{detelecineUpstream(upstream);return step;},
 downstreamCheck:(_step,downstream)=>detelecineDownstream(downstream),
 stateful:()=>true});
