/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavfilter/af_amix.c
 * (Copyright (c) 2012 Justin Ruggles), the FrameList, calculate_scales, config_output, output_frame,
 * request_samples, calc_active_inputs, activate and parse_weights. See packages/avfilter/NOTICE-AMIX.
 */
import {EOF,GraphFilter,acknowledgeStatus,consumeFrame,forwardStatusBackAll,inlinkRequestFrame,outlinkFrameWanted,filterFrame,setInStatus} from './engine.js';
import {SampleFifo} from './fifo.js';
import {AudioGraphError,silentFrame} from './frame.js';
import {fmaDouble,fmaFloat} from './fma.js';
import {isPlanar,packedOf} from './formats.js';
import type {GraphFrame} from './frame.js';
export type AmixDuration='longest'|'shortest'|'first';
export interface AmixSettings {
  readonly inputs:number;readonly duration:AmixDuration;
  /** AV_OPT_TYPE_FLOAT: already float32-rounded. */
  readonly dropoutTransition:number;
  /** parse_weights result, float32-rounded per input. */
  readonly weights:readonly number[];
  readonly normalize:boolean;
}
const ON=1,INPUT_EOF=2;
const f=Math.fround;
/** parse_weights: av_strtod tokens separated by any one character; the last weight repeats. */
export function parseAmixWeights(text:string,inputs:number):{weights:number[];sum:number}{
  const weights:number[]=[];let sum=0,last=1,position=0,index=0;
  for(;index<inputs;index++){
    const parsed=strtod(text,position);last=f(parsed.value);position=parsed.next;weights.push(last);sum=f(sum+Math.abs(last));
    if(position<text.length)position++;else{index++;break;}
  }
  for(;index<inputs;index++){weights.push(last);sum=f(sum+Math.abs(last));}
  return {weights,sum};
}
/** av_strtod for decimal numbers. Hexadecimal, inf/nan and SI, dB or B postfixes are refused as unimplemented. */
function strtod(text:string,start:number):{value:number;next:number}{
  let position=start;while(position<text.length&&' \t\n\v\f\r'.includes(text[position]!))position++;
  if(/^[+-]?(?:0[xX]|inf|nan)/i.test(text.slice(position)))throw new AudioGraphError('Only decimal amix weights are implemented');
  const match=/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(text.slice(position));
  if(!match)return {value:0,next:start};
  let number=match[0];const next=position+number.length,after=text[next];
  // strtod consumes an exponent only when digits follow it; the regexp already requires them.
  if(after!==undefined&&(after==='B'||(after>='E'&&after<='z'&&'yzafpnumcdhkKMGTPEZY'.includes(after))))throw new AudioGraphError('SI, dB and B postfixes in amix weights are not implemented');
  if(/^[+-]?\./.test(number))number=number.replace('.','0.');
  return {value:Number(number),next};
}
interface FrameInfo {samples:number;pts:bigint|null}
/** MixContext with the amix activate callback. */
export class AmixFilter extends GraphFilter {
  private readonly fifos:SampleFifo[];private readonly state:number[];private readonly scale:number[];private readonly scaleNorm:number[];
  private readonly weights:number[];private readonly weightSum:number;private nextPts:bigint|null=null;
  private readonly frameList:FrameInfo[]=[];private frameListSamples=0;
  constructor(name:string,private readonly settings:AmixSettings,weightSum:number,private readonly format:{format:GraphFrame['format'];channels:number;sampleRate:number}){
    super(name);
    if(!['flt','dbl'].includes(packedOf(format.format)))throw new AudioGraphError('amix requires a float or double sample format');
    const n=settings.inputs;this.weights=[...settings.weights];this.weightSum=weightSum;
    this.fifos=Array.from({length:n},()=>new SampleFifo());this.state=Array<number>(n).fill(ON);
    this.scale=Array<number>(n).fill(0);this.scaleNorm=this.weights.map(weight=>f(this.weightSum/Math.abs(weight)));
    this.calculateScales(0);
  }
  /** calculate_scales, every operation in float32. */
  private calculateScales(samples:number){
    const {inputs,dropoutTransition,normalize}=this.settings,rate=f(this.format.sampleRate);let weightSum=0;
    for(let i=0;i<inputs;i++)if(this.state[i]!&ON)weightSum=f(weightSum+Math.abs(this.weights[i]!));
    for(let i=0;i<inputs;i++){
      if(!(this.state[i]!&ON))continue;
      const target=f(weightSum/Math.abs(this.weights[i]!));
      if(this.scaleNorm[i]!>target){
        const step=f(f(f(f(this.weightSum/Math.abs(this.weights[i]!))/inputs)*samples)/f(dropoutTransition*rate));
        this.scaleNorm[i]=f(this.scaleNorm[i]!-step);
        // FFMAX(a, b): a > b ? a : b (a NaN selects b).
        this.scaleNorm[i]=this.scaleNorm[i]!>target?this.scaleNorm[i]!:target;
      }
    }
    for(let i=0;i<inputs;i++){
      if(this.state[i]!&ON)this.scale[i]=normalize?f(f(1/this.scaleNorm[i]!)*(this.weights[i]!>0?1:-1)):Math.abs(this.weights[i]!);
      else this.scale[i]=0;
    }
  }
  /** output_frame. */
  private outputFrame():number{
    const n=this.settings.inputs;let samples:number;
    if(this.state[0]!&ON){
      samples=this.frameList[0]?.samples??0;
      for(let i=1;i<n;i++){
        if(!(this.state[i]!&ON))continue;
        const available=this.fifos[i]!.size;
        if(available<samples){if(!(this.state[i]!&INPUT_EOF))return 0;samples=available;}
      }
      this.nextPts=this.frameList[0]?.pts??null;
    }else{
      samples=Infinity;
      for(let i=1;i<n;i++)if(this.state[i]!&ON)samples=Math.min(samples,this.fifos[i]!.size);
      if(samples===Infinity){setInStatus(this.outputs[0]!,EOF,this.nextPts);return 0;}
    }
    this.removeSamples(samples);this.calculateScales(samples);
    if(samples===0)return 0;
    const {format,channels,sampleRate}=this.format,budget=this.graph.budget;
    const out=silentFrame(format,channels,sampleRate,samples,this.nextPts,budget),input=silentFrame(format,channels,sampleRate,samples,null,budget);
    const double=packedOf(format)==='dbl',count=samples*(isPlanar(format)?1:channels);
    const outViews=out.planes.map(plane=>new DataView(plane.buffer,plane.byteOffset,plane.byteLength));
    for(let i=0;i<n;i++){
      if(!(this.state[i]!&ON))continue;
      this.fifos[i]!.read(input,samples);
      const scale=this.scale[i]!;
      for(let plane=0;plane<out.planes.length;plane++){
        budget.signal?.throwIfAborted();
        const source=input.planes[plane]!,view=new DataView(source.buffer,source.byteOffset,source.byteLength),target=outViews[plane]!;
        if(double)for(let k=0;k<count;k++)target.setFloat64(k*8,fmaDouble(view.getFloat64(k*8,true),scale,target.getFloat64(k*8,true)),true);
        else for(let k=0;k<count;k++)target.setFloat32(k*4,fmaFloat(view.getFloat32(k*4,true),scale,target.getFloat32(k*4,true)),true);
      }
    }
    if(this.nextPts!==null)this.nextPts+=BigInt(samples);
    return filterFrame(this.outputs[0]!,out);
  }
  /** frame_list_remove_samples. */
  private removeSamples(samples:number){
    if(samples>=this.frameListSamples){this.frameList.length=0;this.frameListSamples=0;return;}
    let rest=samples;
    while(rest>0){
      const info=this.frameList[0]!;
      if(info.samples<=rest){rest-=info.samples;this.frameList.shift();this.frameListSamples-=info.samples;}
      else{info.samples-=rest;if(info.pts!==null)info.pts+=BigInt(rest);this.frameListSamples-=rest;rest=0;}
    }
  }
  /** request_samples. */
  private requestSamples(min:number):number{
    const n=this.settings.inputs;
    if(n<=1)throw new AudioGraphError('amix request_samples needs more than one input');
    if(min===1&&this.settings.duration==='first')min=this.fifos[0]!.size;
    for(let i=1;i<n;i++){
      if(!(this.state[i]!&ON)||(this.state[i]!&INPUT_EOF))continue;
      if(this.fifos[i]!.size>=min)continue;
      inlinkRequestFrame(this.inputs[i]!);return 0;
    }
    return this.outputFrame();
  }
  /** calc_active_inputs: nonzero when mixing must stop. */
  private calcActiveInputs():boolean{
    const n=this.settings.inputs;let active=0;for(let i=0;i<n;i++)if(this.state[i]!&ON)active++;
    return !active||(this.settings.duration==='first'&&!(this.state[0]!&ON))||(this.settings.duration==='shortest'&&active!==n);
  }
  activate():number{
    const outlink=this.outputs[0]!,n=this.settings.inputs;
    if(forwardStatusBackAll(outlink,this))return 0;
    for(let i=0;i<n;i++){
      const frame=consumeFrame(this.inputs[i]!,this.graph.budget);
      if(!frame)continue;
      if(i===0){this.frameList.push({samples:frame.samples,pts:frame.pts});this.frameListSamples+=frame.samples;}
      this.fifos[i]!.write(frame);
      const ret=this.outputFrame();if(ret<0)return ret;
    }
    for(let i=0;i<n;i++){
      const [status,pts]=acknowledgeStatus(this.inputs[i]!);
      if(status===EOF){
        this.state[i]=this.state[i]!|INPUT_EOF;
        if(this.fifos[i]!.size===0){this.state[i]=this.state[i]!&~ON;if(n===1){setInStatus(outlink,status,pts);return 0;}}
      }
    }
    if(this.calcActiveInputs()){setInStatus(outlink,EOF,this.nextPts);return 0;}
    if(outlinkFrameWanted(outlink)){
      if(!(this.state[0]!&ON))return this.requestSamples(1);
      if(!this.frameList.length){inlinkRequestFrame(this.inputs[0]!);return 0;}
      return this.requestSamples(this.frameList[0]!.samples);
    }
    return 0;
  }
  /** Bytes held in the per-input FIFOs. */
  heldBytes():number{const unit=(packedOf(this.format.format)==='dbl'?8:4)*this.format.channels;return this.fifos.reduce((sum,fifo)=>sum+fifo.size*unit,0);}
}
