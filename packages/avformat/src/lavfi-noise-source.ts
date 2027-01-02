import {NoiseGenerator,parseAnoisesrc,anoisesrcTotalSamples,randomNoiseSeed} from '@edge-ffmpeg/avfilter';
import type {AudioNoiseSourceStep} from '@edge-ffmpeg/avfilter';
import {parseTimeDuration} from '@edge-ffmpeg/avutil';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
/** The rewritten request for a `-f lavfi -i anoisesrc=...` input: the source's samples served as a virtual raw f64le mono file
 * (the lavfi device's pcm_f64le stream), read in packets of nb_samples as the device delivers the source's frames. */
export interface LavfiNoiseSource {readonly command:ParsedCommand;readonly url:string;readonly handle:ReadHandle;readonly packetSpan:bigint;readonly step:AudioNoiseSourceStep}
const refuse=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** Deterministic byte source over the noise generator: sequential reads continue the generator, an earlier offset restarts it. */
function noiseHandle(step:AudioNoiseSourceStep,seed:number,samples:bigint):ReadHandle{
  let generator=new NoiseGenerator(step,seed),position=0n;
  const advance=(count:number,sink:Float64Array|null)=>{
    const chunk=sink??new Float64Array(Math.min(count,65536));let done=0;
    while(done<count){const part=sink?sink.subarray(done,done+Math.min(count-done,65536)):chunk.subarray(0,Math.min(count-done,chunk.length));generator.fill(part);done+=part.length;}
    position+=BigInt(count);
  };
  return Object.freeze({
    size:samples*8n,
    async readAt(offset:bigint,length:number,signal?:AbortSignal):Promise<Uint8Array>{
      signal?.throwIfAborted();
      if(offset<0n||!Number.isSafeInteger(length)||length<0)throw new RangeError('Invalid noise source read');
      const end=offset+BigInt(length)>samples*8n?samples*8n:offset+BigInt(length);
      if(end<=offset)return new Uint8Array(0);
      const first=offset/8n,last=(end+7n)/8n;
      if(first<position){generator=new NoiseGenerator(step,seed);position=0n;}
      if(first>position)advance(Number(first-position),null);
      const data=new Float64Array(Number(last-first));advance(data.length,data);
      const bytes=new Uint8Array(data.buffer),skip=Number(offset-first*8n);
      return bytes.slice(skip,skip+Number(end-offset));
    }
  });
}
/** Recognizes a single `-f lavfi` input whose graph is one anoisesrc filter and rewrites it; null for any other request (other lavfi
 * graphs, such as the video sources, keep their own routes). A finite source (d > 0) is served whole. An infinite source (d = 0) needs
 * an input -t, which bounds what the request reads. Input -ss/-to are refused. */
export function lavfiNoiseSource(command:ParsedCommand):LavfiNoiseSource|null{
  const index=command.inputs.findIndex(input=>input.options.filter(option=>option.name==='-f').at(-1)?.value==='lavfi'&&(input.url==='anoisesrc'||input.url.startsWith('anoisesrc=')));
  if(index<0)return null;
  if(command.inputs.length!==1)refuse('lavfi anoisesrc is only implemented as the single input');
  const input=command.inputs[0]!;
  let step:AudioNoiseSourceStep;
  try{step=parseAnoisesrc(input.url);}catch(error){throw new ExecutionError('unsupported-filter',error instanceof Error?error.message:String(error));}
  const options=input.options.filter(option=>option.name!=='-f');
  // Native cannot seek the lavfi device: an input -ss/-to trims decoded frames and keeps the source's frame boundaries, which the
  // raw input path (a demuxer seek) does not reproduce.
  for(const option of options)if(option.name!=='-t')refuse(`Unsupported lavfi input option: ${option.name}`);
  let samples=anoisesrcTotalSamples(step);
  if(samples===null){
    const duration=options.filter(option=>option.name==='-t').at(-1)?.value??undefined;
    if(duration===undefined)return refuse('anoisesrc without a duration requires an input -t');
    let end:bigint;
    try{end=parseTimeDuration(duration);}catch{return refuse('Invalid input time for anoisesrc');}
    if(end<=0n)refuse('anoisesrc without a duration requires a positive input -t');
    // Whole frames beyond the selected end: the source keeps producing until the input trim ends it.
    samples=(end*BigInt(step.sampleRate)+999999n)/1000000n+BigInt(step.samples);
  }
  if(samples*8n>BigInt(Number.MAX_SAFE_INTEGER))refuse('anoisesrc duration exceeds the supported size');
  const url='/@lavfi/anoisesrc',seed=step.seed===-1?randomNoiseSeed():step.seed;
  return {step,url,packetSpan:BigInt(step.samples),handle:noiseHandle(step,seed,samples),
    command:{global:command.global,outputs:command.outputs,inputs:[{url,options:[...options,{name:'-f',value:'f64le'},{name:'-ar',value:String(step.sampleRate)},{name:'-ac',value:'1'}]}]}};
}
