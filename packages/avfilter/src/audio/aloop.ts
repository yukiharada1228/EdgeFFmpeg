// SPDX-License-Identifier: LGPL-2.1-or-later
// Audio sample looping adapted from pinned FFmpeg libavfilter/f_loop.c (aloop_options, aconfig_input, update_time,
// push_samples, afilter_frame, arequest_frame, aactivate) and libavutil/audio_fifo.c. Copyright (c) 2016 Paul B Mahol.
// See ../../NOTICE-LOOP.
import {rescaleQRounding,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {parseLoopOptions} from '../loop-options.js';
import type {LoopOptionValues} from '../loop-options.js';
import {AudioTimestampRefusal} from './asetpts.js';
import {AudioFilterError,defineAudioFilter,widths} from './descriptor.js';
export interface AudioLoopStep {readonly name:'aloop';readonly settings:LoopOptionValues}
const INT64_MAX=(1n<<63n)-1n,NOPTS=-(1n<<63n);
const int64=(value:bigint)=>BigInt.asIntN(64,value);
const failure=(message:string)=>new AudioFilterError(message);
export function parseAudioLoop(text:string):AudioLoopStep {
  if(text!=='aloop'&&!text.startsWith('aloop='))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  const args=text==='aloop'?null:text.slice(6);
  if(args!==null&&args.includes('"'))throw new AudioFilterError('Quoted or escaped aloop options are not implemented');
  const settings=parseLoopOptions('aloop',args,{
    noName:rest=>failure(`No aloop option name near '${rest}'`),notFound:name=>failure(`Unsupported aloop option: ${name}`),
    invalid:name=>failure(`Invalid aloop ${name} value`),range:name=>failure(`aloop ${name} is out of range`),refusal:failure,
    timeline:()=>failure("Timeline ('enable' option) not supported with filter 'aloop'")
  });
  return Object.freeze({name:'aloop',settings});
}
/** The refusal of an input that ends while the loop holds a negative sample count. */
export const aloopNegativeEnd='aloop whose input ends while the loop holds a negative sample count (a start sample more than size samples into its frame) is not implemented';
/** loop=-1 with a nonzero size can loop without end. */
export const audioLoopUnbounded=(settings:LoopOptionValues)=>settings.loop===-1&&settings.size>0;
/** An upper bound of the output samples of a finite loop: the input plus loop passes over at most min(size, input) samples. */
export function audioLoopSamples(settings:LoopOptionValues,samples:bigint):bigint {
  if(settings.loop<=0||settings.size===0)return samples;
  const held=BigInt(settings.size)<samples?BigInt(settings.size):samples;
  return samples+BigInt(settings.loop)*held;
}
/**
 * One AVAudioFifo of whole samples: planar formats keep one byte queue per channel, packed formats one interleaved queue.
 * write, peek_at, read and drain follow libavutil/audio_fifo.c, including the clamping of drain and read to the size.
 */
class SampleFifo {
  private readonly queues:Uint8Array[][];private readonly offsets:number[];size=0;
  constructor(private readonly planes:number,private readonly sampleBytes:number){this.queues=Array.from({length:planes},()=>[]);this.offsets=Array(planes).fill(0);}
  get bytes(){return this.size*this.sampleBytes*this.planes;}
  write(planes:readonly Uint8Array[],count:number){if(count<=0)return 0;for(let p=0;p<this.planes;p++)this.queues[p]!.push(planes[p]!.slice(0,count*this.sampleBytes));this.size+=count;return count;}
  /** The bytes of samples [offset, offset+count) of one plane. */
  private gather(p:number,offset:number,count:number):Uint8Array{
    const out=new Uint8Array(count*this.sampleBytes);let skip=offset*this.sampleBytes+this.offsets[p]!,filled=0;
    for(const chunk of this.queues[p]!){if(filled===out.length)break;if(skip>=chunk.length){skip-=chunk.length;continue;}const part=chunk.subarray(skip,Math.min(chunk.length,skip+out.length-filled));out.set(part,filled);filled+=part.length;skip=0;}
    return out;
  }
  /** av_audio_fifo_peek_at: EINVAL (null) for an offset outside the queued samples. */
  peekAt(count:number,offset:number):Uint8Array[]|null{
    if(offset<0||offset>=this.size||count<0)return null;
    count=Math.min(count,this.size);if(!count)return [];
    if(offset>this.size-count)return null;
    return Array.from({length:this.planes},(_,p)=>this.gather(p,offset,count));
  }
  drain(count:number){
    count=Math.min(count,this.size);if(count<=0)return;
    for(let p=0;p<this.planes;p++){let left=count*this.sampleBytes+this.offsets[p]!;const queue=this.queues[p]!;while(queue.length&&left>=queue[0]!.length){left-=queue[0]!.length;queue.shift();}this.offsets[p]=left;}
    this.size-=count;
  }
  read(count:number):Uint8Array[]{count=Math.min(count,this.size);const out=Array.from({length:this.planes},(_,p)=>this.gather(p,0,count));this.drain(count);return out;}
}
/**
 * aloop on the link time base 1/sample_rate, activate ported as written. Frames before the start sample (or before the
 * time threshold when start is -1) pass restamped on a running pts that begins at 0. From the start, frames fill the FIFO up
 * to size samples: each passes with its own pts, truncated to the samples written, and the rest of the frame that completes
 * the FIFO waits in a second FIFO. While loops remain, frames of at most 1024 FIFO samples follow on the running pts; then
 * the waiting samples leave as one frame and later input frames pass restamped. The input EOF sets size to the samples held
 * and replays them. A start sample more than size samples into its frame leaves nb_samples below zero: the input that follows
 * may fill it up; an input that ends first is refused (decided one frame ahead). maxStateBytes bounds the two FIFOs.
 */
export function loopAudio(settings:LoopOptionValues,frames:AsyncIterable<AudioFrameData>,options:{readonly signal?:AbortSignal|undefined;readonly maxStateBytes?:number|undefined}={}):AsyncIterable<AudioFrameData> {
  const signal=options.signal;
  return (async function*(){
    let loop=settings.loop,size=BigInt(settings.size),start=settings.start,nbSamples=0n,currentSample=0n,ignored=0n,pts=0n,eof=false,timePts=NOPTS,sampleCountOut=0n;
    let fifo:SampleFifo|undefined,left:SampleFifo|undefined,template:AudioFrameData|undefined;
    const budget=()=>{if(options.maxStateBytes!==undefined&&(fifo?.bytes??0)+(left?.bytes??0)>options.maxStateBytes)throw new AudioFilterError(`aloop buffering ${fifo?.size??0} samples exceeds the ${options.maxStateBytes}-byte state budget`);};
    const make=(planes:Uint8Array[],count:number,stamp:bigint):AudioFrameData=>({...template!,samples:count,planes,pts:{value:stamp,timeBase:{num:1n,den:BigInt(template!.sampleRate)}}});
    /** push_samples(ctx, 1024, &frame): one FIFO frame on the running pts. */
    const pushSamples=():AudioFrameData|null=>{
      if(loop===0)return null;
      const want=nbSamples-currentSample<1024n?nbSamples-currentSample:1024n;
      if(want<=0n)throw new AudioFilterError('aloop failed as in Native: ff_get_audio_buffer of a non-positive sample count (ENOMEM)');
      const planes=fifo!.peekAt(Number(want),Number(currentSample));
      if(planes===null)throw new AudioFilterError('aloop failed as in Native: av_audio_fifo_peek_at outside the held samples (EINVAL)');
      const count=planes.length?planes[0]!.length/sampleBytes():0,out=make(planes,count,pts);
      pts=int64(pts+BigInt(count));currentSample+=BigInt(count);
      if(currentSample>=nbSamples){currentSample=0n;if(loop>0)loop--;}
      return out;
    };
    const sampleBytes=()=>{const planar=template!.sampleFormat.endsWith('p'),width=widths[planar?template!.sampleFormat.slice(0,-1):template!.sampleFormat]!;return planar?width:width*template!.channels;};
    /** arequest_frame: a FIFO frame while loops remain, else the waiting samples once the loops are done. */
    const request=():AudioFrameData|null=>{
      if(!size||nbSamples<size||nbSamples>=size&&loop===0){
        const waiting=left?.size??0;
        if(loop===0&&waiting>0){const out=make(left!.read(waiting),waiting,pts);pts=int64(pts+BigInt(waiting));return out;}
        return null;
      }
      return pushSamples();
    };
    const filterFrame=(frame:AudioFrameData):AudioFrameData=>{
      const count=BigInt(frame.samples),framePts=frame.pts!.value;
      if(((start>=0n&&ignored+count>start)||(timePts!==NOPTS&&framePts>=timePts))&&size>0n&&loop!==0){
        if(nbSamples>=size)throw new AudioFilterError('aloop failed as in Native: av_assert0 in afilter_frame');
        const written=count<size-nbSamples?count:size-nbSamples;let drain=0n;
        if(start<0n)start=int64(sampleCountOut-written);
        const ret=BigInt(fifo!.write(frame.planes,Number(written)));
        if(!nbSamples){drain=start-ignored>0n?start-ignored:0n;pts=framePts;fifo!.drain(Number(drain));pts=int64(pts+start-ignored);}
        nbSamples+=ret-drain;
        if(nbSamples===size&&count>written){left!.write(frame.planes,frame.samples);left!.drain(Number(written));}
        budget();
        pts=int64(pts+ret);
        const bytes=sampleBytes()*Number(ret);
        return {...frame,samples:Number(ret),planes:frame.planes.map(plane=>plane.subarray(0,bytes))};
      }
      ignored+=count;
      const out={...frame,pts:{value:pts,timeBase:frame.pts!.timeBase}};pts=int64(pts+count);
      return out;
    };
    const iterator=frames[Symbol.asyncIterator]();let done=false,pending:IteratorResult<AudioFrameData>|null=null;
    try{
      for(;;){
        signal?.throwIfAborted();
        if(template&&timePts===NOPTS&&settings.time!==INT64_MAX)timePts=rescaleQRounding(settings.time,{num:1n,den:1000000n},{num:1n,den:BigInt(template.sampleRate)},AV_ROUND_NEAR_INF);
        if(template){const out=request();if(out){yield out;continue;}}
        if(done)return;
        const next=pending??await iterator.next();pending=null;
        if(!next.done){
          const frame=next.value;
          if(!Number.isSafeInteger(frame.sampleRate)||frame.sampleRate<1||!Number.isSafeInteger(frame.samples)||frame.samples<1)throw new AudioFilterError('Invalid aloop frame');
          if(!frame.pts)throw new AudioTimestampRefusal('aloop of frames without timestamps is not implemented');
          if(template===undefined){
            template={...frame,planes:[],samples:0,pts:null};
            const planar=frame.sampleFormat.endsWith('p');
            if(widths[planar?frame.sampleFormat.slice(0,-1):frame.sampleFormat]===undefined)throw new AudioFilterError('Invalid aloop sample format');
            fifo=new SampleFifo(planar?frame.channels:1,sampleBytes());left=new SampleFifo(planar?frame.channels:1,sampleBytes());
            if(settings.time!==INT64_MAX)timePts=rescaleQRounding(settings.time,{num:1n,den:1000000n},{num:1n,den:BigInt(frame.sampleRate)},AV_ROUND_NEAR_INF);
          }else if(frame.sampleRate!==template.sampleRate||frame.sampleFormat!==template.sampleFormat||frame.channels!==template.channels)throw new AudioFilterError('Changing aloop input format');
          const {num,den}=frame.pts.timeBase;
          if(num!==1n||den!==BigInt(frame.sampleRate))throw new AudioTimestampRefusal('aloop on a time base other than 1/sample_rate is not implemented');
          sampleCountOut+=BigInt(frame.samples);
          const out=filterFrame(frame);
          // A start sample more than size samples into its frame drains more than was written and leaves nb_samples below zero.
          // Later frames may fill it up again. If the input ends first, Native's EOF replay asks ff_get_audio_buffer for a
          // negative count and fails (ENOMEM), unless an output time limit closed the graph before the EOF reached aloop, and
          // its filter thread runs ahead of -frames limits: that outcome is refused, decided one input frame ahead.
          if(nbSamples<0n){pending=await iterator.next();if(pending.done)throw new AudioTimestampRefusal(aloopNegativeEnd);}
          yield out;
          continue;
        }
        done=true;
        // ff_inlink_acknowledge_status: the first EOF sets size to the held samples and retries the request.
        if(!eof){size=nbSamples;eof=true;continue;}
        return;
      }
    }finally{if(!done)await iterator.return?.();}
  })();
}
/** aloop: loops a span of samples a number of times, on Native frame boundaries and timestamps. */
export const aloop=defineAudioFilter<AudioLoopStep>({
  name:'aloop',
  examples:['aloop=loop=1:size=64','aloop=2:100:10','aloop'],
  clock:true,
  retime:true,
  unbounded:step=>audioLoopUnbounded(step.settings),
  parse:parseAudioLoop,
  // Looped samples are new frames; frames before the start are restamped and the fill frame is truncated.
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false,flacInput:false}),
  count:(step,samples)=>({samples:audioLoopSamples(step.settings,samples),buffers:[]}),
  stream:(step,frames,options)=>loopAudio(step.settings,frames,options),
  // The FIFO holds at most min(size, input) samples and the waiting FIFO at most one frame, declared as 1024-sample buffers.
  reserve(step,{samples}){
    const limit=BigInt(step.settings.size),held=samples===undefined||limit<samples?limit:samples,unit=1024n;
    if(held===0n)return {frames:1,buffers:[],stateBytes:96n};
    const whole=held/unit,rest=held%unit;
    return {frames:1,buffers:[...(whole?[{samples:1024,copies:Number(whole)}]:[]),...(rest?[{samples:Number(rest),copies:1}]:[])],stateBytes:96n};
  }
});
