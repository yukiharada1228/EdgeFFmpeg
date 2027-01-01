/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: the activation and link status
 * machinery of libavfilter/avfilter.c (ff_filter_frame, ff_request_frame, ff_inlink_*, ff_outlink_*,
 * filter_activate_default, request_frame_to_filter, forward_status_change, filter_frame_to_filter, take_samples),
 * libavfilter/framequeue.c (ff_framequeue_skip_samples), libavfilter/avfiltergraph.c (ff_filter_graph_run_once,
 * avfilter_graph_request_oldest and the sink-link age heap), libavfilter/buffersrc.c and libavfilter/buffersink.c.
 * See packages/avfilter/NOTICE-AUDIO-GRAPH.
 */
import {rescaleQRounding,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';
import {AudioGraphError,copySamples,silentFrame,sliceFrame} from './frame.js';
import type {FrameBudget,GraphFrame} from './frame.js';
import type {GraphSampleFormat} from './formats.js';
/** AVERROR_EOF, AVERROR(EAGAIN), FFERROR_NOT_READY and FFERROR_BUFFERSRC_EMPTY as distinct negative codes. */
export const EOF=-541478725,EAGAIN=-35,NOT_READY=-1381258232,BUFFERSRC_EMPTY=-1397118274;
const minInt64=-(1n<<63n);
export interface LinkFormat {readonly format:GraphSampleFormat;readonly channels:number;readonly sampleRate:number}
/** FilterLinkInternal: the frame queue, statuses and request flags of one link. */
export class GraphLink {
  readonly fifo:GraphFrame[]=[];queuedSamples=0;samplesSkipped=false;
  statusIn=0;statusInPts:bigint|null=null;statusOut=0;
  frameWantedOut=false;frameBlockedIn=false;
  currentPts:bigint|null=null;currentPtsUs=minInt64;ageIndex=-1;
  frameCountIn=0;frameCountOut=0;sampleCountIn=0n;sampleCountOut=0n;
  minSamples=0;maxSamples=0;
  constructor(readonly src:GraphFilter,readonly srcPad:number,readonly dst:GraphFilter,readonly dstPad:number,readonly format:LinkFormat){}
}
/** AVFilterContext with its activate callback; ready is FFFilterContext.ready. */
export abstract class GraphFilter {
  ready=0;readonly inputs:GraphLink[]=[];readonly outputs:GraphLink[]=[];graph!:AudioFilterGraph;
  constructor(readonly name:string){}
  abstract activate():number;
}
/** A legacy filter without activate: filter_activate_default with filter_frame and optional request_frame. */
export abstract class LegacyFilter extends GraphFilter {
  abstract filterFrame(link:GraphLink,frame:GraphFrame):number;
  requestFrame?(link:GraphLink):number;
  activate():number{return filterActivateDefault(this);}
}
export function setReady(filter:GraphFilter,priority:number){filter.ready=Math.max(filter.ready,priority);}
function filterUnblock(filter:GraphFilter){for(const link of filter.outputs)link.frameBlockedIn=false;}
function updateLinkCurrentPts(link:GraphLink,pts:bigint|null){
  if(pts===null)return;
  link.currentPts=pts;link.currentPtsUs=rescaleQRounding(pts,{num:1n,den:BigInt(link.format.sampleRate)},{num:1n,den:1000000n},AV_ROUND_NEAR_INF);
  if(link.ageIndex>=0)link.dst.graph.updateHeap(link);
}
/** ff_filter_frame. */
export function filterFrame(link:GraphLink,frame:GraphFrame):number{
  if(frame.format!==link.format.format||frame.channels!==link.format.channels||frame.sampleRate!==link.format.sampleRate)throw new AudioGraphError('Audio graph format change is not supported');
  link.frameBlockedIn=link.frameWantedOut=false;link.frameCountIn++;link.sampleCountIn+=BigInt(frame.samples);
  filterUnblock(link.dst);link.fifo.push(frame);link.queuedSamples+=frame.samples;setReady(link.dst,300);
  return 0;
}
/** ff_avfilter_link_set_in_status (ff_outlink_set_status). */
export function setInStatus(link:GraphLink,status:number,pts:bigint|null){
  if(link.statusIn===status)return;
  if(link.statusIn)throw new AudioGraphError('Audio graph link status set twice');
  link.statusIn=status;link.statusInPts=pts;link.frameWantedOut=false;link.frameBlockedIn=false;
  filterUnblock(link.dst);setReady(link.dst,200);
}
/** link_set_out_status. */
function setOutStatus(link:GraphLink,status:number,pts:bigint|null){
  if(link.frameWantedOut||link.statusOut)throw new AudioGraphError('Invalid audio graph output status transition');
  link.statusOut=status;updateLinkCurrentPts(link,pts);filterUnblock(link.dst);setReady(link.src,200);
}
/** ff_inlink_set_status. */
export function inlinkSetStatus(link:GraphLink,status:number){
  if(link.statusOut)return;
  link.frameWantedOut=false;link.frameBlockedIn=false;setOutStatus(link,status,null);
  link.fifo.length=0;link.queuedSamples=0;link.samplesSkipped=false;
  if(!link.statusIn)link.statusIn=status;
}
/** ff_request_frame. */
export function requestFrame(link:GraphLink):number{
  if(link.statusOut)return link.statusOut;
  if(link.statusIn){
    if(link.fifo.length)return 0;
    setOutStatus(link,link.statusIn,link.statusInPts);return link.statusOut;
  }
  link.frameWantedOut=true;setReady(link.src,100);return 0;
}
/** ff_inlink_request_frame (its av_assert1 status checks are compiled out of the reference build). */
export function inlinkRequestFrame(link:GraphLink){link.frameWantedOut=true;setReady(link.src,100);}
export const outlinkGetStatus=(link:GraphLink)=>link.statusIn;
export const outlinkFrameWanted=(link:GraphLink)=>link.frameWantedOut;
export const inlinkQueuedSamples=(link:GraphLink)=>link.queuedSamples;
/** ff_inlink_acknowledge_status: [status, pts]; status 0 while frames are queued or nothing changed. */
export function acknowledgeStatus(link:GraphLink):[number,bigint|null]{
  if(link.fifo.length)return [0,link.currentPts];
  if(link.statusOut)return [link.statusOut,link.currentPts];
  if(!link.statusIn)return [0,link.currentPts];
  link.statusOut=link.statusIn;updateLinkCurrentPts(link,link.statusInPts);
  return [link.statusOut,link.currentPts];
}
function consumeUpdate(link:GraphLink,frame:GraphFrame){updateLinkCurrentPts(link,frame.pts);link.frameCountOut++;link.sampleCountOut+=BigInt(frame.samples);}
/** ff_framequeue_take: clears samples_skipped. */
function takeFirst(link:GraphLink):GraphFrame{const frame=link.fifo.shift()!;link.queuedSamples-=frame.samples;link.samplesSkipped=false;return frame;}
/** ff_inlink_consume_frame. */
export function consumeFrame(link:GraphLink,budget:FrameBudget):GraphFrame|null{
  if(!link.fifo.length)return null;
  if(link.samplesSkipped){const samples=link.fifo[0]!.samples;return consumeSamples(link,samples,samples,budget);}
  const frame=takeFirst(link);consumeUpdate(link,frame);return frame;
}
const samplesAvailable=(link:GraphLink,min:number)=>link.queuedSamples>=min||(link.statusIn!==0&&link.queuedSamples>0);
/** ff_inlink_consume_samples with take_samples. */
export function consumeSamples(link:GraphLink,min:number,max:number,budget:FrameBudget):GraphFrame|null{
  if(!samplesAvailable(link,min))return null;
  if(link.statusIn)min=Math.min(min,link.queuedSamples);
  const first=link.fifo[0]!;let frame:GraphFrame;
  if(!link.samplesSkipped&&first.samples>=min&&first.samples<=max)frame=takeFirst(link);
  else{
    let frames=0,samples=0,next=first;
    for(;;){
      if(samples+next.samples>max){if(samples<min)samples=max;break;}
      samples+=next.samples;frames++;
      if(frames===link.fifo.length)break;
      next=link.fifo[frames]!;
    }
    const buffer=silentFrame(first.format,first.channels,first.sampleRate,samples,first.pts,budget);let position=0;
    for(let index=0;index<frames;index++){const taken=takeFirst(link);copySamples(buffer,position,taken,0,taken.samples);position+=taken.samples;}
    if(position<samples){
      const rest=samples-position,head=link.fifo[0]!;copySamples(buffer,position,head,0,rest);
      // ff_framequeue_skip_samples: the time base is 1/sample_rate, so pts advances by the skipped samples.
      link.fifo[0]=sliceFrame(head,rest,head.samples-rest,head.pts===null?null:head.pts+BigInt(rest));link.queuedSamples-=rest;link.samplesSkipped=true;
    }
    frame=buffer;
  }
  consumeUpdate(link,frame);return frame;
}
const samplesReady=(link:GraphLink,min:number)=>link.fifo.length>0&&(link.queuedSamples>=min||link.statusIn!==0);
function guessStatusPts(filter:GraphFilter,status:number):bigint|null{
  let best:bigint|null=null;
  for(const link of filter.inputs)if(link.statusOut===status&&link.currentPts!==null)best=best===null||link.currentPts<best?link.currentPts:best;
  if(best!==null)return best;
  for(const link of filter.inputs)if(link.statusInPts!==null)best=best===null||link.statusInPts<best?link.statusInPts:best;
  return best;
}
/** request_frame_to_filter. */
function requestFrameToFilter(link:GraphLink):number{
  link.frameBlockedIn=true;
  const src=link.src as LegacyFilter;let ret=-1;
  if(src.requestFrame)ret=src.requestFrame(link);else if(src.inputs[0])ret=requestFrame(src.inputs[0]);
  if(ret<0){if(ret!==EAGAIN&&ret!==link.statusIn)setInStatus(link,ret,guessStatusPts(link.src,ret));if(ret===EOF)ret=0;}
  return ret;
}
/** forward_status_change. */
function forwardStatusChange(filter:GraphFilter,input:GraphLink):number{
  if(!filter.outputs.length)return 0;
  let out=0,progress=0;
  while(!input.statusOut){
    const output=filter.outputs[out]!;
    if(!output.statusIn){progress++;const ret=requestFrameToFilter(output);if(ret<0)return ret;}
    if(++out===filter.outputs.length){if(!progress){setOutStatus(input,input.statusIn,input.statusInPts);return 0;}progress=0;out=0;}
  }
  setReady(filter,200);return 0;
}
/** filter_frame_to_filter (legacy filters consume whole frames: min_samples is zero here). */
function filterFrameToFilter(link:GraphLink):number{
  const dst=link.dst as LegacyFilter,frame=consumeFrame(link,dst.graph.budget);
  if(!frame)throw new AudioGraphError('Audio graph queue underflow');
  filterUnblock(dst);link.frameCountOut--;
  const ret=dst.filterFrame(link,frame);link.frameCountOut++;
  if(ret<0&&ret!==link.statusOut)setOutStatus(link,ret,null);else setReady(dst,300);
  return ret;
}
/** filter_activate_default. */
export function filterActivateDefault(filter:LegacyFilter):number{
  let eofs=0;for(const link of filter.outputs)if(outlinkGetStatus(link)===EOF)eofs++;
  if(filter.outputs.length&&eofs===filter.outputs.length){for(const link of filter.inputs)inlinkSetStatus(link,EOF);return 0;}
  for(const link of filter.inputs)if(samplesReady(link,link.minSamples))return filterFrameToFilter(link);
  for(const link of filter.inputs)if(link.statusIn&&!link.statusOut)return forwardStatusChange(filter,link);
  for(const link of filter.outputs)if(link.frameWantedOut&&!link.frameBlockedIn)return requestFrameToFilter(link);
  for(const link of filter.outputs)if(link.frameWantedOut)return requestFrameToFilter(link);
  if(!filter.outputs.length){inlinkRequestFrame(filter.inputs[0]!);return 0;}
  return NOT_READY;
}
/** FF_FILTER_FORWARD_STATUS_BACK_ALL: true when the filter must return 0. */
export function forwardStatusBackAll(outlink:GraphLink,filter:GraphFilter):boolean{
  const status=outlinkGetStatus(outlink);if(!status)return false;
  for(const link of filter.inputs)inlinkSetStatus(link,status);return true;
}
/** abuffer: frames arrive through addFrame/close; activate reports failed requests. */
export class BufferSource extends GraphFilter {
  eof=false;failedRequests=0;lastPts:bigint|null=null;
  activate():number{
    const outlink=this.outputs[0]!;
    if(!this.eof&&outlinkGetStatus(outlink)){this.eof=true;return 0;}
    if(this.eof){setInStatus(outlink,EOF,this.lastPts);return 0;}
    this.failedRequests++;return BUFFERSRC_EMPTY;
  }
}
/** abuffersink with the peeked frame of av_buffersink_get_frame_flags. */
export class BufferSink extends GraphFilter {
  peeked:GraphFrame|null=null;
  activate():number{return 0;}
}
/** anull-like metadata-only pass-through (aformat format_out_* with a single negotiated format). */
export class PassThrough extends LegacyFilter {
  filterFrame(_link:GraphLink,frame:GraphFrame):number{return filterFrame(this.outputs[0]!,frame);}
}
/** AVFilterGraph: filters in creation order plus the sink-link age heap. */
export class AudioFilterGraph {
  readonly filters:GraphFilter[]=[];sinkLinks:GraphLink[]=[];steps=0;
  constructor(readonly budget:FrameBudget&{readonly maxSteps:number}){}
  add<F extends GraphFilter>(filter:F):F{filter.graph=this;this.filters.push(filter);return filter;}
  link(src:GraphFilter,srcPad:number,dst:GraphFilter,dstPad:number,format:LinkFormat):GraphLink{
    const link=new GraphLink(src,srcPad,dst,dstPad,format);src.outputs[srcPad]=link;dst.inputs[dstPad]=link;return link;
  }
  /** graph_config_pointers: sinks in filter order. */
  configurePointers(){this.sinkLinks=this.filters.filter(filter=>filter.outputs.length===0&&filter.inputs.length===1).map((filter,index)=>{const link=filter.inputs[0]!;link.ageIndex=index;return link;});}
  /** heap_bubble_up then heap_bubble_down, literally (including the max/min asymmetry of the pinned source). */
  updateHeap(link:GraphLink){
    const links=this.sinkLinks;let index=link.ageIndex;
    while(index){const parent=(index-1)>>1;if(links[parent]!.currentPtsUs>=link.currentPtsUs)break;links[index]=links[parent]!;links[index]!.ageIndex=index;index=parent;}
    links[index]=link;link.ageIndex=index;
    for(;;){let child=2*index+1;if(child>=links.length)break;if(child+1<links.length&&links[child+1]!.currentPtsUs<links[child]!.currentPtsUs)child++;if(link.currentPtsUs<links[child]!.currentPtsUs)break;links[index]=links[child]!;links[index]!.ageIndex=index;index=child;}
    links[index]=link;link.ageIndex=index;
  }
  /** ff_filter_graph_run_once. */
  runOnce():number{
    this.budget.signal?.throwIfAborted();
    let selected=this.filters[0]!;for(const filter of this.filters)if(filter.ready>selected.ready)selected=filter;
    if(!selected.ready)return EAGAIN;
    if(++this.steps>this.budget.maxSteps)throw new AudioGraphError('Audio graph activation budget exceeded');
    selected.ready=0;const ret=selected.activate();
    return ret===NOT_READY?0:ret;
  }
  /** push_frame of AV_BUFFERSRC_FLAG_PUSH. */
  pushFrame():number{for(;;){const ret=this.runOnce();if(ret===EAGAIN)return 0;if(ret<0&&ret!==BUFFERSRC_EMPTY)return ret;}}
  /** av_buffersrc_add_frame_flags (frame) and av_buffersrc_close (null). */
  addFrame(source:BufferSource,frame:GraphFrame|null,push:boolean):number{
    source.failedRequests=0;
    if(frame===null){source.eof=true;setInStatus(source.outputs[0]!,EOF,source.lastPts);return push?this.pushFrame():0;}
    if(source.eof)return EOF;
    source.lastPts=frame.pts===null?null:frame.pts+BigInt(frame.samples);
    const ret=filterFrame(source.outputs[0]!,frame);if(ret<0)return ret;
    return push?this.pushFrame():0;
  }
  /** av_buffersink_get_frame_flags (get_frame_internal): a frame, or EOF/EAGAIN. */
  sinkGetFrame(sink:BufferSink,peek:boolean,noRequest:boolean):GraphFrame|number{
    const keep=(frame:GraphFrame)=>{sink.peeked=peek?frame:null;return frame;};
    if(sink.peeked)return keep(sink.peeked);
    const link=sink.inputs[0]!;let buffersrcEmpty=false;
    for(;;){
      const frame=consumeFrame(link,this.budget);
      if(frame)return keep(frame);
      const [status]=acknowledgeStatus(link);
      if(status)return status;
      if(noRequest)return EAGAIN;
      if(link.frameWantedOut){
        const ret=this.runOnce();
        if(ret===BUFFERSRC_EMPTY)buffersrcEmpty=true;
        else if(ret===EAGAIN){if(buffersrcEmpty)return ret;inlinkRequestFrame(link);}
        else if(ret<0)return ret;
      }else inlinkRequestFrame(link);
    }
  }
  /** avfilter_graph_request_oldest (every sink here has activate). */
  requestOldest():number{
    while(this.sinkLinks.length){
      const oldest=this.sinkLinks[0]!,result=this.sinkGetFrame(oldest.dst as BufferSink,true,false);
      const code=typeof result==='number'?result:0;
      if(code!==EOF)return code;
      const last=this.sinkLinks.pop()!;
      if(oldest.ageIndex<this.sinkLinks.length){this.sinkLinks[oldest.ageIndex]=last;last.ageIndex=oldest.ageIndex;this.bubbleDown(last);}
      oldest.ageIndex=-1;
    }
    return EOF;
  }
  private bubbleDown(link:GraphLink){
    const links=this.sinkLinks;let index=link.ageIndex;
    for(;;){let child=2*index+1;if(child>=links.length)break;if(child+1<links.length&&links[child+1]!.currentPtsUs<links[child]!.currentPtsUs)child++;if(link.currentPtsUs<links[child]!.currentPtsUs)break;links[index]=links[child]!;links[index]!.ageIndex=index;index=child;}
    links[index]=link;link.ageIndex=index;
  }
}
