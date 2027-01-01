// SPDX-License-Identifier: LGPL-2.1-or-later
// Complex audio graph CLI path. Input pad binding (first unused stream of the type), output pad mapping (-map
// "[label]", unlabeled outputs to the first output file) and the per-output encoder format follow pinned
// fftools/ffmpeg_filter.c and ffmpeg_mux_init.c (946fcce07b6dcd0331c8cc609192aeff5e1924f8). See
// packages/avfilter/NOTICE-AUDIO-GRAPH.
import {compileAudioFilterComplex,AudioGraphError,defaultAudioGraphLayout,audioGraphMaskLayout} from '@edge-ffmpeg/avfilter';
import type {AudioFilterComplex,AudioGraphFrame,AudioGraphInput,AudioGraphLayout,AudioGraphPlan,AudioGraphSampleFormat,AudioGraphSource} from '@edge-ffmpeg/avfilter';
import {decodePcm,encodePcm,getPcmFormat,isPcmCodec} from '@edge-ffmpeg/avcodec';
import type {MediaPacket,PcmCodec} from '@edge-ffmpeg/avutil';
import {containerFormat,containerOutputListing,detectAudioContainer,muxFrameMd5,outputContainerFor} from '@edge-ffmpeg/containers';
import type {ContainerDemuxer,ContainerMuxer,ContainerOutputStream,ContainerStreamInfo} from '@edge-ffmpeg/containers';
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {assertOutputPolicy} from './output-policy.js';
import {decodeFlacAudioFrames} from './flac-wave-frames.js';
import type {FlacBackendConfiguration} from './flac-decode.js';
import {probeRawRead} from './raw-read-probe.js';
import {pcmPacketSpan} from './time-range.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
/** True when a -filter_complex/-lavfi graph names an audio graph filter (amix, amerge, join, asplit): this path owns the command and refuses every other filter. */
export function wantsComplexAudio(command:ParsedCommand,isAudioGraph:(description:string)=>boolean):boolean{
  return command.global.some(option=>(option.name==='-filter_complex'||option.name==='-lavfi')&&option.value!==null&&isAudioGraph(option.value));
}
export interface InputFile {readonly url:string;readonly declared:string|null;readonly rate:number|null;readonly channels:number|null;readonly guessLayoutMax:number}
export interface PcmInput {readonly kind:'pcm';readonly file:InputFile;readonly reader:ReadHandle;readonly demuxer:ContainerDemuxer;readonly info:ContainerStreamInfo;readonly codec:PcmCodec;readonly stream:AudioGraphInput;readonly span:bigint;readonly samples:bigint}
export interface FlacInput {readonly kind:'flac';readonly file:InputFile;readonly reader:ReadHandle;readonly module:WebAssembly.Module;readonly maxReadBytes:number;readonly stream:AudioGraphInput;readonly span:bigint;readonly samples:bigint}
export type OpenedInput=PcmInput|FlacInput;
interface OutputFile {readonly url:string;readonly codec:string|null;readonly format:string;readonly bitexact:boolean;readonly maps:readonly string[]}
function positiveInteger(value:string|null,name:string):number{
  if(value===null||!/^\d+$/.test(value)||Number(value)<1||Number(value)>2147483647)throw new ExecutionError('invalid-arguments',`Invalid ${name}`);
  return Number(value);
}
const graphError=(error:unknown):never=>{if(error instanceof AudioGraphError)throw new ExecutionError('unsupported-filter',error.message);throw error;};
/** Binds open input pads to input files: labels name a file's single audio stream, unlabeled pads take the first unused one. */
function bindInputs(graph:AudioFilterComplex,files:number):number[]{
  const used=new Set<number>();
  return graph.inputs.map(({label})=>{
    if(label===null){
      for(let index=0;index<files;index++)if(!used.has(index)){used.add(index);return index;}
      return unsupported('Cannot find a matching stream for an unlabeled input pad of the audio filter graph');
    }
    const match=/^(\d+)(?::(?:a(?::0)?|0))?$/.exec(label);
    if(!match)return unsupported(`Unsupported audio filter graph input label: [${label}]`);
    const index=Number(match[1]);
    if(index>=files)unsupported(`Invalid input file index in audio filter graph label: [${label}]`);
    used.add(index);return index;
  });
}
/** Maps open output pads to output files: -map "[label]" per file and unlabeled pads to the first file. */
function bindOutputs(graph:AudioFilterComplex,outputs:readonly OutputFile[]):number[]{
  const bound=Array<number>(outputs.length).fill(-1),pads=graph.outputs.map(()=>-1);
  for(const [file,output]of outputs.entries())for(const map of output.maps){
    const match=/^\[([^\]]+)\]$/.exec(map);
    if(!match)unsupported('Only filter graph outputs can be mapped with an audio filter graph');
    const pad=graph.outputs.findIndex((output,index)=>output.label===match![1]&&pads[index]!<0);
    if(pad<0)unsupported(`Output with label '${match![1]}' does not exist in the audio filter graph`);
    if(bound[file]!>=0)unsupported('Only one audio stream per output file is implemented');
    pads[pad]=file;bound[file]=pad;
  }
  for(const [pad,output]of graph.outputs.entries()){
    if(pads[pad]!>=0)continue;
    if(output.label!==null)unsupported(`Filter graph output [${output.label}] is not mapped to any output file`);
    if(bound[0]!>=0)unsupported('Only one audio stream per output file is implemented');
    pads[pad]=0;bound[0]=pad;
  }
  if(bound.some(pad=>pad<0))unsupported('Every output file needs exactly one audio filter graph output');
  return bound;
}
/** The native input layout: a container mask, else the default layout when guessed, else unordered. */
function inputLayout(info:ContainerStreamInfo,guessLayoutMax:number):AudioGraphLayout{
  if(info.channelMask){
    const layout=audioGraphMaskLayout(BigInt(info.channelMask));
    if(layout.channels!==info.channels)unsupported('Input channel masks that disagree with the channel count are not implemented');
    return layout;
  }
  return info.channels<=guessLayoutMax?defaultAudioGraphLayout(info.channels):{channels:info.channels,mask:null};
}
/** Regroups demuxed PCM into Native packet spans and decodes each packet to one graph frame. */
export function frameSource(input:OpenedInput,context:BackendContext):AudioGraphSource{
  if(input.kind==='flac')return flacSource(input,context);
  let iterator:AsyncIterator<MediaPacket>|null=null,pending:Uint8Array[]=[],pendingBytes=0,position=0n,done=false;
  const {info,codec,stream,span}=input,block=info.blockAlign,spanBytes=Number(span)*block;
  const decode=(data:Uint8Array):AudioGraphFrame=>{
    const frame=decodePcm({streamIndex:0,data,pts:position,dts:position,duration:BigInt(data.length/block),timeBase:{num:1n,den:BigInt(info.sampleRate)},flags:1},{codec,channels:info.channels,sampleRate:info.sampleRate},{maxFrameBytes:context.budget.maxBufferBytes,signal:context.signal});
    const result:AudioGraphFrame={format:stream.format,channels:info.channels,sampleRate:info.sampleRate,samples:frame.samples,planes:frame.planes,pts:position};
    position+=BigInt(frame.samples);return result;
  };
  const take=(bytes:number)=>{const data=new Uint8Array(bytes);let offset=0;while(offset<bytes){const head=pending[0]!,count=Math.min(head.length,bytes-offset);data.set(head.subarray(0,count),offset);offset+=count;if(count===head.length)pending.shift();else pending[0]=head.subarray(count);}pendingBytes-=bytes;return data;};
  return {
    async next(){
      if(!iterator){const opened=await input.demuxer.open(input.reader,{maxReadBytes:context.budget.maxBufferBytes,signal:context.signal,declared:{channels:input.file.channels??1,sampleRate:input.file.rate??44100,guessLayout:(input.file.channels??1)<=input.file.guessLayoutMax},seek:0n});iterator=opened.packets(0n,Math.max(block,Math.min(spanBytes,Math.floor(context.budget.maxBufferBytes/block)*block)))[Symbol.asyncIterator]();}
      while(!done&&pendingBytes<spanBytes){
        context.signal.throwIfAborted();
        const next=await iterator.next();
        if(next.done){done=true;break;}
        if(next.value.data.length%block)throw new ExecutionError('invalid-data','Misaligned PCM packet');
        pending.push(next.value.data);pendingBytes+=next.value.data.length;
      }
      if(pendingBytes>=spanBytes)return decode(take(spanBytes));
      if(pendingBytes>0)return decode(take(pendingBytes-pendingBytes%block));
      return null;
    },
    async close(){pending=[];pendingBytes=0;if(iterator&&!done){done=true;await iterator.return?.();}}
  };
}
/** Decoded FLAC blocks (one graph frame per decoder frame), copied out of the decoder's borrowed planes. */
function flacSource(input:FlacInput,context:BackendContext):AudioGraphSource{
  const frames=decodeFlacAudioFrames(input.module,input.reader,{resources:new ResourceContext(context.budget,context.signal),signal:context.signal,maxFrameBytes:context.budget.maxBufferBytes,maxReadBytes:input.maxReadBytes});
  return {
    async next(){
      const next=await frames.next();
      if(next.done)return null;
      const frame=next.value;
      return {format:input.stream.format,channels:frame.channels,sampleRate:frame.sampleRate,samples:frame.samples,planes:frame.planes.map(plane=>plane.slice()),pts:frame.pts?.value??null};
    },
    async close(){await frames.close();}
  };
}
/** The input options of one audio file of an audio graph: -f, -ar, -ac, -guess_layout_max and bitexact flags. */
export function parseAudioGraphInputFile(file:ParsedCommand['inputs'][number]):InputFile{
    let declared:string|null=null,rate:number|null=null,channels:number|null=null,guessLayoutMax=2147483647;
    for(const option of file.options){
      if(option.name==='-f')declared=option.value;
      else if(option.name==='-ar')rate=positiveInteger(option.value,'input sample rate');
      else if(option.name==='-ac')channels=positiveInteger(option.value,'input channel count');
      else if(option.name==='-guess_layout_max'){if(!/^\d+$/.test(option.value??'')||Number(option.value)>2147483647)throw new ExecutionError('invalid-arguments','Invalid layout guessing threshold');guessLayoutMax=Number(option.value);}
      else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))continue;
      else unsupported(`Unsupported input option with an audio filter graph: ${option.name}`);
    }
    if(!file.url.startsWith('/')||file.url==='/')unsupported('Audio filter graphs require absolute virtual file paths');
    const format=declared===null?undefined:containerFormat(declared);
    if(declared!==null&&declared!=='wav'&&declared!=='flac'&&!format?.headerless)unsupported(`Only WAV, FLAC and raw PCM inputs are implemented with an audio filter graph: ${declared}`);
    if(!format?.headerless&&(rate!==null||channels!==null))unsupported('Input rate/channel declarations currently require a raw PCM format');
    return {url:file.url,declared,rate,channels,guessLayoutMax};
  }
/** Opens and probes one WAV, raw PCM or FLAC input of an audio graph; refuseMetadata refuses WAV metadata a muxer would copy. */
export async function openAudioGraphInput(file:InputFile,context:BackendContext,flac:FlacBackendConfiguration|null,refuseMetadata:boolean):Promise<OpenedInput>{
    context.signal.throwIfAborted();
    const handle=await context.filesystem.openRead(file.url),accepted:ReadHandle=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle),...(handle.probeRead?{probeRead:handle.probeRead.bind(handle)}:{})});
    const declared=file.declared===null||file.declared==='flac'?undefined:containerFormat(file.declared);
    let reader=accepted;
    if(declared?.headerless){const probe=await probeRawRead(accepted,context.signal);if(probe.failure)throw probe.failure;reader=probe.input;}
    else if(file.declared==='flac'||accepted.size>=4n&&String.fromCharCode(...await accepted.readAt(0n,4,context.signal))==='fLaC'){
      if(!flac)return unsupported('FLAC codec module is not configured; provide a trusted precompiled module');
      const maxReadBytes=flac.maxReadBytes??65536,frames=decodeFlacAudioFrames(flac.module,reader,{resources:new ResourceContext(context.budget,context.signal),signal:context.signal,maxFrameBytes:context.budget.maxBufferBytes,maxReadBytes});
      let metadata;try{metadata=await frames.prepare();}finally{await frames.close();}
      if(metadata.sourceStartUs!==undefined&&metadata.sourceStartUs!==0n)unsupported('FLAC inputs with a nonzero start time are not implemented with an audio filter graph');
      if(metadata.maxBlockSamples*metadata.channels*(metadata.sampleFormat==='s16'?2:4)>context.budget.maxBufferBytes)throw new ExecutionError('resource-budget','FLAC blocks exceed the buffer budget of the audio filter graph');
      if(metadata.totalSamples===0n)unsupported('FLAC inputs without a total sample count are not implemented with an audio filter graph');
      const layout=metadata.channelMask?audioGraphMaskLayout(metadata.channelMask):defaultAudioGraphLayout(metadata.channels);
      return {kind:'flac',file,reader,module:flac.module,maxReadBytes,stream:{format:metadata.sampleFormat,sampleRate:metadata.sampleRate,layout},span:BigInt(Math.max(1,metadata.maxBlockSamples)),samples:metadata.totalSamples};
    }
    let name:string;
    if(declared)name=declared.name;
    else{try{name=await detectAudioContainer(reader,context.budget.maxBufferBytes,context.signal,file.url);}catch{return unsupported(`Only WAV and raw PCM inputs are implemented with an audio filter graph: ${file.url}`);}}
    const format=containerFormat(name);
    if(!format?.demux||(name!=='wav'&&!format.headerless))return unsupported(`Only WAV and raw PCM inputs are implemented with an audio filter graph: ${name}`);
    const demuxer=format.demux,audio=await demuxer.open(reader,{maxReadBytes:context.budget.maxBufferBytes,signal:context.signal,declared:{channels:file.channels??1,sampleRate:file.rate??44100,guessLayout:(file.channels??1)<=file.guessLayoutMax},seek:0n});
    const info=audio.info;
    if(!isPcmCodec(info.codec))return unsupported(`Unsupported PCM codec: ${info.codec}`);
    const codec=info.codec,sampleFormat=getPcmFormat(codec).sampleFormat as AudioGraphSampleFormat;
    if(info.metadata&&refuseMetadata)unsupported('Input metadata is not implemented with an audio filter graph');
    return {kind:'pcm',file,reader,demuxer,info,codec,stream:{format:sampleFormat,sampleRate:info.sampleRate,layout:inputLayout(info,file.guessLayoutMax)},span:demuxer.packetSpan?.(info)??pcmPacketSpan(info.sampleRate),samples:info.durationSamples};
  }
/** Bounded hand-off from the graph thread to one muxer. */
class PacketChannel implements AsyncIterable<MediaPacket> {
  private readonly items:MediaPacket[]=[];private ended=false;private failure:unknown=null;private failed=false;
  private wake:(()=>void)|null=null;private drained:(()=>void)|null=null;
  constructor(private readonly limit:number){}
  async push(packet:MediaPacket){
    if(this.failed)throw this.failure;
    this.items.push(packet);this.wake?.();this.wake=null;
    while(this.items.length>=this.limit&&!this.failed)await new Promise<void>(resolve=>{this.drained=resolve;});
    if(this.failed)throw this.failure;
  }
  end(){this.ended=true;this.wake?.();this.wake=null;}
  fail(error:unknown){if(!this.failed){this.failed=true;this.failure=error;}this.wake?.();this.wake=null;this.drained?.();this.drained=null;}
  async *[Symbol.asyncIterator](){
    for(;;){
      if(this.failed)throw this.failure;
      const item=this.items.shift();
      if(item){this.drained?.();this.drained=null;yield item;continue;}
      if(this.ended)return;
      await new Promise<void>(resolve=>{this.wake=resolve;});
    }
  }
}
/** -filter_complex graphs of amix, amerge, join and asplit over finite WAV, FLAC and raw PCM inputs. */
export async function executeComplexAudio(command:ParsedCommand,context:BackendContext,flac:FlacBackendConfiguration|null=null):Promise<readonly string[]>{
  let overwrite=false,noOverwrite=false,scalar=false,description:string|null=null;
  for(const option of command.global){
    if(option.name==='-y')overwrite=true;
    else if(option.name==='-n')noOverwrite=true;
    else if(option.name==='-hide_banner')continue;
    else if(option.name==='-cpuflags'){if(option.value!=='0')unsupported('Only -cpuflags 0 is implemented with an audio filter graph');scalar=true;}
    else if(option.name==='-filter_complex'||option.name==='-lavfi'){if(description!==null)unsupported('Only one audio -filter_complex graph is implemented');description=option.value;}
    else unsupported(`Unsupported global option with an audio filter graph: ${option.name}`);
  }
  let graph:AudioFilterComplex;
  try{graph=compileAudioFilterComplex(description??'');}catch(error){return graphError(error);}
  if(!command.inputs.length)unsupported('An audio filter graph needs at least one input file');
  if(!command.outputs.length)unsupported('An audio filter graph needs at least one output file');
  const inputs:InputFile[]=command.inputs.map(parseAudioGraphInputFile);
  const outputs:OutputFile[]=command.outputs.map(file=>{
    let codec:string|null=null,format:string|null=null,bitexact=false;const maps:string[]=[];
    for(const option of file.options){
      if(codecOption(option.name))codec=option.value;
      else if(option.name==='-f')format=option.value;
      else if(option.name==='-map')maps.push(option.value??'');
      else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
      else if(!['-vn','-sn','-dn'].includes(option.name))unsupported(`Unsupported output option with an audio filter graph: ${option.name}`);
    }
    if(!file.url.startsWith('/')||file.url==='/')unsupported('Audio filter graphs require absolute virtual file paths');
    if(inputs.some(input=>input.url.replace(/\/{2,}/g,'/')===file.url.replace(/\/{2,}/g,'/')))unsupported('Input and output paths must differ');
    format??=outputContainerFor(file.url)?.name??null;
    if(format===null)return unsupported(`Output requires ${containerOutputListing}, framemd5 or an explicit raw PCM format`);
    if(codec==='copy')unsupported('Filtering and stream copy cannot be combined');
    if(codec!==null&&!isPcmCodec(codec))unsupported(`Unsupported PCM codec: ${codec}`);
    return {url:file.url,codec,format,bitexact,maps};
  });
  if(new Set(outputs.map(output=>output.url.replace(/\/{2,}/g,'/'))).size!==outputs.length)unsupported('Output paths must differ');
  const padFiles=bindInputs(graph,inputs.length),padOutputs=bindOutputs(graph,outputs);
  const muxers=outputs.map(output=>{
    if(output.format==='framemd5')return {name:'framemd5',codec:(output.codec??'pcm_s16le') as PcmCodec,muxer:null};
    const muxer:ContainerMuxer|undefined=containerFormat(output.format)?.mux;
    if(!muxer)return unsupported(`Output requires ${containerOutputListing}, framemd5 or an explicit raw PCM format`);
    const requested=output.codec??muxer.defaultCodec;
    if(!isPcmCodec(requested))return unsupported(`Unsupported PCM codec: ${requested}`);
    const codec:PcmCodec=requested;
    if(!muxer.supports(codec))throw muxer.refuse?.(codec)??new ExecutionError('unsupported-command',`${muxer.label} muxer does not support ${codec}`);
    return {name:output.format,codec,muxer};
  });
  // Open and probe every input before any output exists.
  const opened:OpenedInput[]=[];
  for(const file of inputs)opened.push(await openAudioGraphInput(file,context,flac,muxers.some(entry=>entry.muxer!==null&&!entry.muxer.dropsMetadata)));
  // padOutputs[file] is the graph output pad of each file; plan inputs and outputs follow graph pad order.
  const fileOfPad=(pad:number)=>padOutputs.indexOf(pad);
  let plan:AudioGraphPlan;
  try{plan=graph.plan(padFiles.map(file=>opened[file]!.stream),graph.outputs.map((_,pad)=>({format:getPcmFormat(muxers[fileOfPad(pad)]!.codec).sampleFormat as AudioGraphSampleFormat})));}catch(error){return graphError(error);}
  if(plan.floatToInteger&&!scalar)unsupported('This conversion currently requires -cpuflags 0 to pin scalar rounding arithmetic');
  const totalSamples=padFiles.reduce((sum,file)=>sum+opened[file]!.samples,0n),totalPackets=padFiles.reduce((sum,file)=>sum+opened[file]!.samples/opened[file]!.span+1n,0n);
  const limits={maxFrameBytes:context.budget.maxBufferBytes,maxResidentBytes:context.budget.maxResidentBytes,maxSteps:Number(BigInt(plan.filterNames.length+4)*64n*(totalPackets+BigInt(outputs.length)+8n)),signal:context.signal};
  if(!Number.isSafeInteger(limits.maxSteps)||totalSamples<0n)unsupported('Audio filter graph input is too large');
  const sources=()=>padFiles.map(file=>frameSource(opened[file]!,context));
  // Planning pass: exact output sample counts for size-prefixed headers, before any output is created.
  const counts=outputs.map(()=>0n);
  try{await plan.run(sources(),(pad,frame)=>{if(frame)counts[fileOfPad(pad)]!+=BigInt(frame.samples);},limits);}catch(error){return graphError(error);}
  const streams:ContainerOutputStream[]=outputs.map((output,file)=>{
    const stream=plan.outputs[padOutputs[file]!]!,codec=muxers[file]!.codec;
    return {codec,channels:stream.layout.channels,sampleRate:stream.sampleRate,channelMask:stream.layout.mask===null?null:Number(stream.layout.mask),layoutMask:stream.layout.mask,channelLayout:stream.layoutName,samples:counts[file]!,bitexact:output.bitexact,options:[]};
  });
  for(const [file,entry]of muxers.entries())entry.muxer?.validate?.(streams[file]!);
  for(const output of outputs)await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
  context.signal.throwIfAborted();
  const channels=outputs.map(()=>new PacketChannel(Math.max(2,context.budget.maxPendingPackets)));
  const positions=outputs.map(()=>0n),frameRows=muxers.map(entry=>entry.name==='framemd5'||entry.name==='framecrc');
  const writers:Promise<void>[]=[];
  try{
    for(const [file,output]of outputs.entries()){
      const handle=await context.filesystem.openWrite(output.url,{overwrite}),entry=muxers[file]!,stream=streams[file]!,channel=channels[file]!;
      const written=entry.muxer
        ?entry.muxer.write(handle,stream,channel,{maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal})
        :muxFrameMd5(handle,{codec:entry.codec,sampleRate:stream.sampleRate,channelLayout:stream.channelLayout},channel,{maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal,bitexact:output.bitexact,metadataProfile:'ffmpeg-9.0.2'});
      writers.push(written.catch(error=>{channel.fail(error);throw error;}));
    }
  }catch(error){for(const channel of channels)channel.fail(error);await Promise.allSettled(writers);throw error;}
  const run=plan.run(sources(),async(pad,frame)=>{
    const file=fileOfPad(pad),channel=channels[file]!;
    if(!frame){channel.end();return;}
    const stream=streams[file]!,codec=muxers[file]!.codec,packet=encodePcm({sampleRate:frame.sampleRate,channels:frame.channels,channelLayout:stream.channelLayout,sampleFormat:frame.format,samples:frame.samples,planes:[...frame.planes],pts:frame.pts===null?null:{value:frame.pts,timeBase:{num:1n,den:BigInt(frame.sampleRate)}}},codec,{maxFrameBytes:context.budget.maxBufferBytes,signal:context.signal});
    const position=positions[file]!;positions[file]=position+BigInt(frame.samples);
    await channel.push(frameRows[file]?packet:{...packet,pts:position,dts:position});
  },limits).then(()=>{if(positions.some((position,file)=>position!==counts[file]))throw new ExecutionError('execution-failed','Audio filter graph output differs from its planning pass');},error=>{for(const channel of channels)channel.fail(error);throw error;});
  const results=await Promise.allSettled([run,...writers]);
  const failure=results.find(result=>result.status==='rejected');
  if(failure){for(const channel of channels)channel.fail((failure as PromiseRejectedResult).reason);const reason=(failure as PromiseRejectedResult).reason;if(reason instanceof AudioGraphError)graphError(reason);throw reason;}
  return outputs.map(output=>output.url);
}
