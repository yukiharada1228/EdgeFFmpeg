/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavfilter/af_join.c
 * (no individual copyright line), parse_maps, join_config_output (guess_map_matching/guess_map_any),
 * try_push_frame and activate. See packages/avfilter/NOTICE-JOIN.
 */
import {EOF,GraphFilter,acknowledgeStatus,consumeFrame,consumeSamples,filterFrame,forwardStatusBackAll,inlinkQueuedSamples,inlinkRequestFrame,outlinkFrameWanted,setInStatus} from './engine.js';
import {AudioGraphError} from './frame.js';
import {isPlanar} from './formats.js';
import type {GraphFrame} from './frame.js';
import type {GraphLayout} from './layout.js';
import {channelAt,describeLayout,indexOfChannel,parseChannelName} from './layout.js';
/** One parsed map: output channel index <- input stream and either a channel index or a channel id. */
export interface JoinMap {readonly output:number;readonly input:number;readonly index:number|null;readonly channel:number|null}
/** parse_maps: '|' separated 'input.channel-outchannel' entries. */
export function parseJoinMaps(text:string|null,layout:GraphLayout,inputs:number):JoinMap[]{
  const maps:JoinMap[]=[],used=new Set<number>();
  if(!text)return maps;
  for(const entry of text.split('|')){
    if(!entry)break;
    const dash=entry.indexOf('-');
    if(dash<0)throw new AudioGraphError(`join: missing separator '-' in channel map '${entry}'`);
    const source=entry.slice(0,dash),outName=entry.slice(dash+1);
    const outId=parseChannelName(outName,'join map output channel'),output=indexOfChannel(layout,outId);
    if(output<0)throw new AudioGraphError(`join: invalid output channel: ${outName}`);
    if(used.has(output))throw new AudioGraphError(`join: multiple maps for output channel '${outName}'`);
    const stream=/^(\d+)(?:\.(.*))?$/.exec(source);
    if(!stream)throw new AudioGraphError(`Only decimal join input stream indices are implemented: ${source}`);
    const input=Number(stream[1]);
    if(input>=inputs)throw new AudioGraphError(`join: invalid input stream index: ${input}`);
    const channel=stream[2]??'';
    let map:JoinMap;
    if(/^\d+$/.test(channel))map={output,input,index:Number(channel),channel:null};
    else if(/^[+-]?\d|^0[xX]|^\s/.test(channel))throw new AudioGraphError(`Only decimal join input channel indices are implemented: ${channel}`);
    else map={output,input,index:null,channel:parseChannelName(channel,'join map input channel')};
    used.add(output);maps.push(map);
  }
  return maps;
}
/** join_config_output: the input stream and channel index for every output channel. */
export function joinRouting(layout:GraphLayout,maps:readonly JoinMap[],inputLayouts:readonly GraphLayout[]):{input:number;index:number}[]{
  const unused=inputLayouts.map(input=>{const list:number[]=[];for(let index=0;index<input.channels;index++){const id=channelAt(input,index);if(id===null)return [];list.push(id);}return list;});
  const channels=Array.from({length:layout.channels},(_,index)=>({out:channelAt(layout,index)!,input:-1,index:-1,channel:null as number|null}));
  const pop=(list:number[],id:number|null)=>{const at=id===null?-1:list.indexOf(id);if(at>=0)list.splice(at,1);return at>=0;};
  for(const map of maps){const channel=channels[map.output]!;channel.input=map.input;channel.index=map.index??-1;channel.channel=map.channel;}
  for(const channel of channels){
    if(channel.input<0)continue;
    const inputLayout=inputLayouts[channel.input]!;
    if(channel.channel!==null){
      channel.index=indexOfChannel(inputLayout,channel.channel);
      if(channel.index<0)throw new AudioGraphError(`join: requested channel ${describeLayout({channels:1,mask:1n<<BigInt(channel.channel)})} is not present in input stream #${channel.input}`);
    }
    if(channel.index>=inputLayout.channels)throw new AudioGraphError(`join: requested channel with index ${channel.index} is not present in input stream #${channel.input}`);
    pop(unused[channel.input]!,channelAt(inputLayout,channel.index));
  }
  for(const channel of channels){
    if(channel.input>=0)continue;
    for(let input=0;input<unused.length;input++)if(pop(unused[input]!,channel.out)){channel.input=input;channel.channel=channel.out;break;}
  }
  for(const channel of channels){
    if(channel.input<0)for(let input=0;input<unused.length;input++)if(unused[input]!.length){channel.input=input;channel.channel=unused[input]!.shift()!;break;}
    if(channel.input<0)throw new AudioGraphError(`join: could not find input channel for output channel '${describeLayout({channels:1,mask:1n<<BigInt(channel.out)})}'`);
    if(channel.channel!==null)channel.index=indexOfChannel(inputLayouts[channel.input]!,channel.channel);
    if(channel.index<0)throw new AudioGraphError('join: unresolved channel map');
  }
  return channels.map(({input,index})=>({input,index}));
}
/** JoinContext with the join activate callback: planar output referencing the input planes. */
export class JoinFilter extends GraphFilter {
  private readonly frames:(GraphFrame|null)[];private eof=false;private eofPts:bigint|null=null;
  constructor(name:string,private readonly routing:readonly {input:number;index:number}[],inputs:number,private readonly format:{format:GraphFrame['format'];channels:number;sampleRate:number}){
    super(name);if(!isPlanar(format.format))throw new AudioGraphError('join requires a planar sample format');
    this.frames=Array<GraphFrame|null>(inputs).fill(null);
  }
  /** try_push_frame, including its eof tail. */
  private tryPushFrame():number{
    let samples=Infinity;
    for(const frame of this.frames){if(!frame){samples=0;break;}samples=Math.min(samples,frame.samples);}
    if(!samples){
      for(let i=0;i<this.inputs.length;i++)if(this.eof&&inlinkQueuedSamples(this.inputs[i]!)<=0&&!this.frames[i]){setInStatus(this.outputs[0]!,EOF,this.eofPts);break;}
      return 0;
    }
    const {format,channels,sampleRate}=this.format,width=samples*(format==='u8p'?1:format==='s16p'?2:format==='s32p'||format==='fltp'?4:8);
    const planes=this.routing.map(({input,index})=>this.frames[input]!.planes[index]!.subarray(0,width));
    const frame:GraphFrame=Object.freeze({format,channels,sampleRate,samples,planes:Object.freeze(planes),pts:this.frames[0]!.pts});
    this.eofPts=frame.pts===null?null:frame.pts+BigInt(samples);
    const ret=filterFrame(this.outputs[0]!,frame);
    this.frames.fill(null);
    return ret;
  }
  activate():number{
    if(forwardStatusBackAll(this.outputs[0]!,this))return 0;
    const budget=this.graph.budget;let samples=0;
    if(!this.frames[0]){
      this.frames[0]=consumeFrame(this.inputs[0]!,budget);
      if(!this.frames[0]){const [status]=acknowledgeStatus(this.inputs[0]!);if(status)this.eof||=status===EOF;}
      if(!this.eof&&!this.frames[0]&&outlinkFrameWanted(this.outputs[0]!)){inlinkRequestFrame(this.inputs[0]!);return 0;}
    }
    if(this.frames[0])samples=this.frames[0].samples;
    for(let i=1;i<this.inputs.length&&samples>0;i++){
      if(this.frames[i])continue;
      this.frames[i]=consumeSamples(this.inputs[i]!,samples,samples,budget);
      const [status]=acknowledgeStatus(this.inputs[i]!);if(status)this.eof||=status===EOF;
      if(!this.eof&&!this.frames[i]){inlinkRequestFrame(this.inputs[i]!);return 0;}
    }
    return this.tryPushFrame();
  }
}
