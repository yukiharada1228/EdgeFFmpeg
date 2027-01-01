/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavfilter/af_aresample.c
 * (Copyright (c) 2011 Stefano Sabatini, Copyright (c) 2011 Mina Nagy Zaki) activate/filter_frame/flush_frame, for the
 * auto-inserted instance that only converts the sample format (equal rates and layouts, no swr delay). Sample
 * conversion is the scalar swresample profile of @edge-ffmpeg/swresample. See packages/avfilter/NOTICE-AUDIO-GRAPH.
 */
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {GraphFilter,NOT_READY,acknowledgeStatus,consumeFrame,filterFrame,inlinkRequestFrame,inlinkSetStatus,outlinkFrameWanted,outlinkGetStatus,setInStatus} from './engine.js';
import {AudioGraphError,silentFrame} from './frame.js';
import {bytesPerSample,isPlanar,packedOf} from './formats.js';
import type {GraphFrame} from './frame.js';
import type {GraphSampleFormat} from './formats.js';
const int64Min=-(1n<<63n),int64Max=(1n<<63n)-1n;
/** llrint/llrintf of value*2^63 (exact scaling), nearest-even, saturating like AArch64 fcvtns. */
function toInt64(value:number):bigint{
  if(Number.isNaN(value))throw new AudioGraphError('NaN samples cannot be converted to 64-bit integers');
  const scaled=value*2**63;
  if(scaled>=2**63)return int64Max;if(scaled<-(2**63))return int64Min;
  const floor=Math.floor(scaled),fraction=scaled-floor;
  const rounded=fraction<0.5?floor:fraction>0.5?floor+1:floor%2===0?floor:floor+1;
  return BigInt(rounded);
}
/** (float)int64 with one nearest-even rounding. */
function int64ToFloat32(value:bigint):number{
  const negative=value<0n,magnitude=negative?-value:value;
  if(magnitude<(1n<<53n))return Math.fround(Number(value));
  const bits=magnitude.toString(2).length,shift=BigInt(bits-24),low=magnitude&((1n<<shift)-1n),half=1n<<(shift-1n);
  let top=magnitude>>shift;if(low>half||(low===half&&(top&1n)))top++;
  const result=Number(top)*2**Number(shift);return negative?-result:result;
}
const readSample=(view:DataView,format:GraphSampleFormat,offset:number):number|bigint=>{
  switch(packedOf(format)){
    case 'u8':return view.getUint8(offset);case 's16':return view.getInt16(offset,true);case 's32':return view.getInt32(offset,true);
    case 'flt':return view.getFloat32(offset,true);case 'dbl':return view.getFloat64(offset,true);default:return view.getBigInt64(offset,true);
  }
};
/** The swresample audioconvert.c CONV_FUNC formulas for every pair with a 64-bit integer side. */
function convertInt64(frame:GraphFrame,target:GraphSampleFormat,maxFrameBytes:number,signal?:AbortSignal):GraphFrame{
  const out=silentFrame(target,frame.channels,frame.sampleRate,frame.samples,frame.pts,{maxFrameBytes,signal});
  const from=packedOf(frame.format),to=packedOf(target),inBytes=bytesPerSample(frame.format),outBytes=bytesPerSample(target);
  const inViews=frame.planes.map(plane=>new DataView(plane.buffer,plane.byteOffset,plane.byteLength)),outViews=out.planes.map(plane=>new DataView(plane.buffer,plane.byteOffset,plane.byteLength));
  for(let sample=0;sample<frame.samples;sample++){
    if((sample&1023)===0)signal?.throwIfAborted();
    for(let channel=0;channel<frame.channels;channel++){
      const inView=inViews[isPlanar(frame.format)?channel:0]!,inOffset=(isPlanar(frame.format)?sample:sample*frame.channels+channel)*inBytes;
      const outView=outViews[isPlanar(target)?channel:0]!,outOffset=(isPlanar(target)?sample:sample*frame.channels+channel)*outBytes;
      const value=readSample(inView,frame.format,inOffset);
      let wide:bigint;
      if(from==='s64')wide=value as bigint;
      else if(from==='u8')wide=BigInt((value as number)-0x80)<<56n;
      else if(from==='s16')wide=BigInt(value as number)<<48n;
      else if(from==='s32')wide=BigInt(value as number)<<32n;
      else wide=toInt64(value as number);
      switch(to){
        case 's64':outView.setBigInt64(outOffset,wide,true);break;
        case 'u8':outView.setUint8(outOffset,Number(wide>>56n)+0x80);break;
        case 's16':outView.setInt16(outOffset,Number(wide>>48n),true);break;
        case 's32':outView.setInt32(outOffset,Number(wide>>32n),true);break;
        case 'flt':outView.setFloat32(outOffset,Math.fround(int64ToFloat32(wide)*Math.fround(2**-63)),true);break;
        case 'dbl':outView.setFloat64(outOffset,Number(wide)*2**-63,true);break;
      }
    }
  }
  return out;
}
/** Converts one graph frame with the scalar swresample conversion (the planes keep the frame's channel count). */
export function convertGraphFrame(frame:GraphFrame,target:GraphSampleFormat,maxFrameBytes:number,signal?:AbortSignal):GraphFrame{
  if(frame.format===target)return frame;
  if(frame.format.startsWith('s64')||target.startsWith('s64'))return convertInt64(frame,target,maxFrameBytes,signal);
  const converted=convertAudioFrame({sampleRate:frame.sampleRate,channels:frame.channels,channelLayout:'',sampleFormat:frame.format,samples:frame.samples,planes:[...frame.planes],pts:null},target as AudioSampleFormat,{maxFrameBytes,...(signal?{signal}:{})});
  return Object.freeze({format:target,channels:frame.channels,sampleRate:frame.sampleRate,samples:frame.samples,planes:Object.freeze([...converted.planes]),pts:frame.pts});
}
/** auto_aresample_N restricted to a sample format change. */
export class FormatConvertFilter extends GraphFilter {
  private nextPts:bigint|null=null;
  constructor(name:string,private readonly target:GraphSampleFormat){super(name);}
  activate():number{
    const input=this.inputs[0]!,output=this.outputs[0]!;
    // FF_FILTER_FORWARD_STATUS_BACK
    const back=outlinkGetStatus(output);if(back){inlinkSetStatus(input,back);return 0;}
    const frame=consumeFrame(input,this.graph.budget);
    if(frame){
      this.nextPts=frame.pts;
      return filterFrame(output,convertGraphFrame(frame,this.target,this.graph.budget.maxFrameBytes,this.graph.budget.signal));
    }
    const [status]=acknowledgeStatus(input);
    if(status){setInStatus(output,status,this.nextPts);return 0;}
    if(outlinkFrameWanted(output)){inlinkRequestFrame(input);return 0;}
    return NOT_READY;
  }
}
