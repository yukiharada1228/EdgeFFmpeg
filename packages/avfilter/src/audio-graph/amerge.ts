/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavfilter/af_amerge.c
 * (Copyright (c) 2011 Nicolas George), query_formats (LM_LEGACY layout and routes), copy_samples,
 * try_push_frame and activate. See packages/avfilter/NOTICE-AMERGE.
 */
import {GraphFilter,acknowledgeStatus,consumeSamples,filterFrame,forwardStatusBackAll,inlinkQueuedSamples,inlinkRequestFrame,outlinkFrameWanted,setInStatus} from './engine.js';
import {AudioGraphError,silentFrame} from './frame.js';
import {bytesPerSample,isPlanar} from './formats.js';
import type {GraphFrame} from './frame.js';
import type {GraphLayout} from './layout.js';
import {channelAt,defaultGraphLayout,popcount} from './layout.js';
export const amergeMaxChannels=64;
/** query_formats with layout_mode=legacy: the output layout and route[]. */
export function amergeLayout(inputs:readonly GraphLayout[]):{layout:GraphLayout;route:number[]}{
  const channels=inputs.reduce((sum,layout)=>sum+layout.channels,0);
  if(channels>amergeMaxChannels)throw new AudioGraphError(`amerge: too many channels (max ${amergeMaxChannels})`);
  const route=Array.from({length:channels},(_,index)=>index),nativeRoutes=new Map<number,number>();let mask=0n,index=0;
  for(const layout of inputs)for(let channel=0;channel<layout.channels;channel++,index++){
    const id=channelAt(layout,channel);
    if(id!==null&&id>=0&&id<64){mask|=1n<<BigInt(id);nativeRoutes.set(id,index);}
  }
  if(popcount(mask)!==channels){
    const layout=defaultGraphLayout(channels);
    if(layout.mask===null&&channels)return {layout:{channels,mask:(1n<<BigInt(channels))-1n},route};
    return {layout,route};
  }
  let out=0;for(let id=0;id<64;id++)if(mask>>BigInt(id)&1n)route[nativeRoutes.get(id)!]=out++;
  return {layout:{channels,mask},route};
}
/** AMergeContext with the amerge activate callback: packed output, inputs consumed in equal sample runs. */
export class AmergeFilter extends GraphFilter {
  constructor(name:string,private readonly inputChannels:readonly number[],private readonly route:readonly number[],private readonly format:{format:GraphFrame['format'];channels:number;sampleRate:number}){
    super(name);if(isPlanar(format.format))throw new AudioGraphError('amerge requires a packed sample format');
  }
  /** try_push_frame with copy_samples. */
  private pushFrame(samples:number):number{
    const budget=this.graph.budget,frames:GraphFrame[]=[];
    for(const link of this.inputs){const frame=consumeSamples(link,samples,samples,budget);if(!frame)throw new AudioGraphError('amerge input underflow');frames.push(frame);}
    const {format,channels,sampleRate}=this.format,bps=bytesPerSample(format),out=silentFrame(format,channels,sampleRate,samples,frames[0]!.pts,budget),target=out.planes[0]!;
    for(let sample=0;sample<samples;sample++){
      if((sample&1023)===0)budget.signal?.throwIfAborted();
      let routed=0;
      for(let input=0;input<frames.length;input++){
        const source=frames[input]!.planes[0]!,count=this.inputChannels[input]!;
        for(let channel=0;channel<count;channel++){const from=(sample*count+channel)*bps,to=(sample*channels+this.route[routed++]!)*bps;target.set(source.subarray(from,from+bps),to);}
      }
    }
    return filterFrame(this.outputs[0]!,out);
  }
  activate():number{
    const outlink=this.outputs[0]!;
    if(forwardStatusBackAll(outlink,this))return 0;
    let samples=inlinkQueuedSamples(this.inputs[0]!);
    for(let i=1;i<this.inputs.length&&samples>0;i++)samples=Math.min(inlinkQueuedSamples(this.inputs[i]!),samples);
    if(samples){const ret=this.pushFrame(samples);if(ret<0)return ret;}
    for(const link of this.inputs){
      if(inlinkQueuedSamples(link))continue;
      const [status,pts]=acknowledgeStatus(link);
      if(status){setInStatus(outlink,status,pts);return 0;}
      if(outlinkFrameWanted(outlink)){inlinkRequestFrame(link);return 0;}
    }
    return 0;
  }
}
