// SPDX-License-Identifier: LGPL-2.1-or-later
// The mov_text handling of the pinned libavformat/movenc.c (946fcce07b6dcd0331c8cc609192aeff5e1924f8): mov_write_packet's
// subtitle end samples (an empty two-byte sample at a mov_text track's duration whenever a later packet of any track has
// a larger raw dts), mov_write_trailer's final end sample, check_pkt's dts repair and ff_mov_write_packet's
// start_dts/track_duration/end_pts bookkeeping, applied to a planned MP4 sample layout. See NOTICE-MOVENC.
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {Mp4Error} from './boxes.js';
import type {Mp4MuxSample,Mp4MuxTrack} from './mux-metadata.js';

const PLAN_ORIGIN=44n,INT_MAX=2147483647n;
/** The two-byte empty mov_text sample (a zero text length). */
export const MOV_TEXT_END_SAMPLE=new Uint8Array(2);

/** One muxer write in mdat order: a planned packet (by stream and sample index) or a synthesized end sample. */
export interface MovTextWrite {readonly streamIndex:number;readonly sample:number|null}
export interface MovTextLayout {readonly plan:readonly Mp4MuxTrack[];readonly writes:readonly MovTextWrite[]}

interface TextState {startDts:bigint|null;trackDuration:bigint;lastDts:bigint|null;endPts:bigint|null;elstEndPts:bigint|null;lastEnd:boolean;samples:Mp4MuxSample[]}

/**
 * Applies movenc.c's mov_text sample handling to a plan whose samples are positioned in muxer input order (positions
 * from 44, contiguous). `textTracks[i]` marks mov_text streams. Their planned samples carry the muxer dts (after
 * mux_fixup_ts) and the packet duration in `duration`; non-text tracks are only moved to their new file positions.
 * Returns the rewritten plan (mov_text samples with stts deltas as durations, end_pts as presentationEnd and
 * editEnd) and the mdat write order with the synthesized end samples.
 */
export function applyMovTextSamples(plan:readonly Mp4MuxTrack[],textTracks:readonly boolean[]):MovTextLayout{
 if(plan.length!==textTracks.length)throw new Mp4Error('invalid-data','mov_text track flags do not match the plan');
 const ordered=plan.flatMap((track,streamIndex)=>track.samples.map((sample,index)=>({sample,streamIndex,index}))).sort((a,b)=>a.sample.position<b.sample.position?-1:a.sample.position>b.sample.position?1:0);
 const states=new Map<number,TextState>();textTracks.forEach((text,i)=>{if(text)states.set(i,{startDts:null,trackDuration:0n,lastDts:null,endPts:null,elstEndPts:null,lastEnd:false,samples:[]});});
 const moved:Mp4MuxSample[][]=plan.map(()=>[]),writes:MovTextWrite[]=[];let position=PLAN_ORIGIN;
 /** check_pkt and ff_mov_write_packet for one mov_text packet. */
 const writeText=(streamIndex:number,dts0:bigint,duration:bigint,size:number,flags:number,sample:number|null)=>{
  const state=states.get(streamIndex)!;
  const ref=state.lastDts!==null?state.lastDts:state.startDts!==null?state.startDts+state.trackDuration:dts0;
  let dts=dts0;if(dts<ref||dts-ref>=INT_MAX)dts=ref+1n;
  if(duration<0n||duration>INT_MAX)throw new Mp4Error('unsupported','Application provided duration: '+duration+' in stream '+streamIndex+' is invalid');
  if(state.startDts===null)state.startDts=dts;
  state.trackDuration=dts-state.startDts+duration;state.lastEnd=false;state.lastDts=dts;
  const end=dts+duration;if(state.endPts===null||end>state.endPts)state.endPts=end;
  // AV_PKT_FLAG_DISCARD samples (copied from outside a source edit) do not move the edit list end.
  if(!(flags&4))state.elstEndPts=state.endPts;
  state.samples.push({size,position,pts:dts,dts,duration:Number(duration),flags});writes.push({streamIndex,sample});position+=BigInt(size);
 };
 const endSample=(streamIndex:number)=>{const state=states.get(streamIndex)!;writeText(streamIndex,state.trackDuration,0n,MOV_TEXT_END_SAMPLE.length,0,null);state.lastEnd=true;};
 for(const {sample,streamIndex,index} of ordered){
  if(sample.size===0)throw new Mp4Error('unsupported','Zero-size packets in an MP4 output with mov_text tracks are not implemented');
  // mov_write_packet: the raw dts of any packet is compared with each mov_text track duration, whatever their time bases.
  for(const [text,state] of states)if(state.trackDuration<sample.dts&&(state.samples.length===0||!state.lastEnd))endSample(text);
  if(states.has(streamIndex))writeText(streamIndex,sample.dts,BigInt(sample.duration),sample.size,sample.flags,index);
  else{moved[streamIndex]!.push({...sample,position});writes.push({streamIndex,sample:index});position+=BigInt(sample.size);}
 }
 // mov_write_trailer: every mov_text track gets a final end sample unless its last sample is one.
 for(const [text,state] of states)if(!state.lastEnd)endSample(text);
 const rewritten=plan.map((track,streamIndex):Mp4MuxTrack=>{
  const state=states.get(streamIndex);if(!state)return {...track,samples:moved[streamIndex]!};
  // get_cluster_duration: the next sample's dts, the last one ending at start_dts + track_duration.
  const samples=state.samples.map((sample,i)=>{const next=i+1<state.samples.length?state.samples[i+1]!.dts:state.startDts!+state.trackDuration,delta=next-sample.dts;if(delta<0n||delta>INT_MAX)throw new Mp4Error('unsupported','mov_text sample duration exceeds supported range');return {...sample,duration:Number(delta)};});
  return {...(track.sourceTimeBase?{sourceTimeBase:track.sourceTimeBase}:{}),info:{...track.info,duration:state.trackDuration},samples,presentationEnd:state.endPts??0n,editEnd:state.elstEndPts??0n};
 });
 return {plan:rewritten,writes};
}

/** The packets of `source` (planned samples, in plan order) interleaved with the synthesized end samples of `layout`. */
export async function* movTextPackets(layout:MovTextLayout,source:AsyncIterable<MediaPacket>):AsyncGenerator<MediaPacket>{
 const iterator=source[Symbol.asyncIterator]();
 for(const write of layout.writes){
  if(write.sample===null){yield {streamIndex:write.streamIndex,data:MOV_TEXT_END_SAMPLE,pts:0n,dts:0n,duration:0n,timeBase:{num:1n,den:1n},flags:0};continue;}
  const next=await iterator.next();if(next.done)throw new Mp4Error('invalid-data','Missing mov_text mux packets');
  if(next.value.streamIndex!==write.streamIndex)throw new Mp4Error('invalid-data','mov_text mux packet does not match the sample plan');
  yield next.value;
 }
 if(!(await iterator.next()).done)throw new Mp4Error('invalid-data','Excess mov_text mux packets');
}
