// SPDX-License-Identifier: LGPL-2.1-or-later
// Zero-input -filter_complex graphs fed by one audio source filter (sine, anullsrc, aevalsrc), with the fftools output stages adapted from
// pinned FFmpeg fftools/ffmpeg_filter.c (configure_output_audio_filter: the encoder aformat, insert_trim, ts_offset),
// fftools/ffmpeg_enc.c (check_recording_time) and fftools/ffmpeg_mux_init.c (map_manual, -t/-to). See ../../avfilter/NOTICE-AUDIO-SOURCES.
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {AudioSourceError,FilterTopologyError,filterTopologyNames,isAudioSource,parseAudioSource,parseFilterTopology,unportedAudioSourceNames,videoSourceNames} from '@edge-ffmpeg/avfilter';
import type {AudioSourceDefinition} from '@edge-ffmpeg/avfilter';
import {channelLayoutName,defaultChannelLayout} from '@edge-ffmpeg/avutil';
import type {AudioFrameData,ExpressionNumericProfile,MediaPacket,PcmCodec} from '@edge-ffmpeg/avutil';
import {encodePcm,getPcmFormat,isPcmCodec} from '@edge-ffmpeg/avcodec';
import {containerFormat,containerOutputListing,containerOutputOptions,outputContainerFor} from '@edge-ffmpeg/containers';
import type {ContainerOption,ContainerOutputStream} from '@edge-ffmpeg/containers';
import {selectClockedOutput} from './clocked-output.js';
import {limitAudioFrames} from './retimed-output.js';
import {assertOutputPolicy} from './output-policy.js';
import {timeOptions,setTimeOption,resolveDuration} from './time-range.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const graphOption=(name:string)=>name==='-filter_complex'||name==='-lavfi';
/** True when a command has no input file and its -filter_complex graph names an audio source filter: the request belongs to this path. */
export function wantsAudioSourceGraph(command:ParsedCommand):boolean {
 if(command.inputs.length!==0)return false;
 const description=command.global.find(option=>graphOption(option.name))?.value;
 if(description===undefined||description===null)return false;
 let names:readonly string[];
 try{names=filterTopologyNames(description);}catch{return false;}
 return names.some(name=>isAudioSource(name)||videoSourceNames.includes(name)||unportedAudioSourceNames.includes(name));
}
function sourceFailure(error:unknown):never {
 if(error instanceof AudioSourceError)throw new ExecutionError(error.status===null?'unsupported-filter':'invalid-arguments',error.message,error.status===null?{}:{exitCode:error.status});
 throw error;
}
const codecOptions=new Set(['-c','-codec','-c:a','-codec:a','-c:a:0','-codec:a:0','-c:0','-codec:0','-acodec']);
const frameOptions=new Set(['-frames','-frames:a','-frames:a:0','-frames:0','-aframes']);
/** The planned output: frame count, sample count and the frames' shared layout. */
interface Plan {readonly frames:bigint;readonly samples:bigint}
/**
 * One audio source chain in -filter_complex with no input file, written to one PCM output. Native links the source to the encoder's
 * aformat (sine's s16 and aevalsrc's dblp convert to the codec's sample format, anullsrc negotiates it directly), inserts atrim for output -ss/-t/-to,
 * shifts by -ss and stops at the recording time and -frames. A planning pass over the same frame sizes fixes the output sample count
 * and every refusal before the output opens.
 */
export async function executeAudioSourceGraph(command:ParsedCommand,context:BackendContext,numericProfile:ExpressionNumericProfile):Promise<readonly string[]> {
 let description:string|null=null,overwrite=false,noOverwrite=false;
 for(const option of command.global){
  if(graphOption(option.name)){if(description!==null)unsupported('Multiple complex graphs are not implemented');description=option.value;}
  else if(option.name==='-y')overwrite=true;
  else if(option.name==='-n')noOverwrite=true;
  else if(option.name==='-cpuflags'&&option.value==='0')continue;
  else if(!['-hide_banner','-xerror','-noxerror'].includes(option.name))unsupported(`Unsupported global option for audio source graphs: ${option.name}`);
 }
 // Graph: exactly one node, a ported audio source, with one external output.
 let graph;
 try{
  graph=parseFilterTopology(description!,token=>{
   if(isAudioSource(token.name))return {inputs:0,outputs:1,outputTypes:['audio'],configuration:token};
   if(videoSourceNames.includes(token.name))throw new ExecutionError('unsupported-filter',`Video source filters in -filter_complex are not implemented: ${token.name}`);
   if(unportedAudioSourceNames.includes(token.name))throw new ExecutionError('unsupported-filter',`Audio source filter ${token.name} is not implemented (implemented: sine, anullsrc, aevalsrc)`);
   throw new ExecutionError('unsupported-filter',`Filters after or beside an audio source in -filter_complex are not implemented: ${token.name}`);
  });
 }catch(error){
  if(error instanceof FilterTopologyError)throw new ExecutionError('unsupported-filter',`Unsupported audio source graph: ${error.message}`);
  throw error;
 }
 if(graph.nodes.length!==1||graph.outputs.length!==1)unsupported('Exactly one audio source filter per -filter_complex graph is implemented');
 const node=graph.nodes[0]!,label=graph.outputs[0]!.label;
 if(node.instanceName!==null)unsupported('Filter instance names on audio sources are not implemented');
 let source:AudioSourceDefinition;
 try{source=parseAudioSource(node.configuration.name,node.configuration.options,numericProfile);}catch(error){sourceFailure(error);}
 if(command.outputs.length!==1)unsupported('Audio source graphs require exactly one output file');
 const output=command.outputs[0]!;
 const time=timeOptions();
 let codec:string|null=null,format:string|null=null,maxFrames:bigint|null=null,bitexact=false,map:string|null=null,maps=0,rate:number|null=null,channels:number|null=null,outputSeek=false;
 const formatOptions:ContainerOption[]=[];
 for(const option of output.options){
  if(setTimeOption(time,option.name,option.value)){if(option.name==='-ss')outputSeek=true;continue;}
  if(codecOptions.has(option.name))codec=option.value;
  else if(frameOptions.has(option.name)){try{maxFrames=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
  else if(option.name==='-f')format=option.value;
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(option.name==='-map'){maps++;map=option.value;}
  else if(option.name==='-ar'||option.name==='-ar:a'||option.name==='-ar:a:0'){if(!/^[1-9]\d{0,9}$/.test(option.value??'')||Number(option.value)>2147483647)unsupported(`Unsupported -ar value for audio source graphs: ${option.value}`);rate=Number(option.value);}
  else if(option.name==='-ac'||option.name==='-ac:a'||option.name==='-ac:a:0'){if(!/^[1-9]\d{0,2}$/.test(option.value??''))unsupported(`Unsupported -ac value for audio source graphs: ${option.value}`);channels=Number(option.value);}
  else if(containerOutputOptions.has(option.name))formatOptions.push({name:option.name,value:option.value});
  else if(!['-vn','-sn','-dn'].includes(option.name))unsupported(`Unsupported output option for audio source graphs: ${option.name}`);
 }
 // map_manual: a labeled graph output needs a matching -map; an unlabeled one is mapped automatically to the only output.
 if(maps>1)unsupported('One mapped audio source stream per output is implemented');
 if(map!==null){
  if(!/^\[[^\]]+\]$/.test(map))throw new ExecutionError('invalid-arguments',`Invalid -map value for an audio source graph without input files: ${map}`,{exitCode:234});
  if(label===null)unsupported('Mapping an unlabeled audio source output is not implemented');
  if(map.slice(1,-1)!==label)throw new ExecutionError('invalid-arguments',`Output with label '${map.slice(1,-1)}' does not exist in any defined filter graph, or was already used elsewhere.`,{exitCode:234});
 }else if(label!==null)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
 // Automatic conversions (resampling, remixing) are not implemented: the requested rate and layout must be the source's own.
 if(rate!==null&&rate!==source.sampleRate)unsupported(`Sample rate conversion of ${source.name} output (${source.sampleRate} Hz to ${rate} Hz) is not implemented`);
 if(channels!==null&&defaultChannelLayout(channels)?.mask!==source.channelMask)unsupported(`Channel conversion of ${source.name} output to ${channels} channels is not implemented`);
 const noFile=format!==null&&containerFormat(format)?.mux?.noFile===true;
 if(!noFile&&(!output.url.startsWith('/')||output.url==='/'))unsupported('Audio source graphs require an absolute virtual output path');
 if(format===null)format=outputContainerFor(output.url)?.name??null;
 const muxer=format===null?undefined:containerFormat(format)?.mux;
 if(!muxer)return unsupported(`Output requires ${containerOutputListing} or an explicit raw PCM format`);
 const foreign=formatOptions.find(option=>!muxer.options?.includes(option.name));
 if(foreign)unsupported(`Unsupported output option: ${foreign.name}`);
 if(codec===null)codec=muxer.defaultCodec;
 if(codec==='copy')throw new ExecutionError('invalid-arguments','Streamcopy requested for output stream fed from a complex filtergraph. Filtering and streamcopy cannot be used together.',{exitCode:234});
 if(!isPcmCodec(codec))unsupported(`Unsupported PCM codec: ${codec}`);
 const outputCodec=codec as PcmCodec;
 if(!muxer.supports(outputCodec))throw muxer.refuse?.(outputCodec)??new ExecutionError('unsupported-command',`${muxer.label} muxer does not support ${outputCodec}`);
 // ffmpeg_mux_init.c: -t wins over -to; -to at or before -ss aborts with EINVAL.
 if(time.duration===null&&time.stop!==null&&time.stop<=time.seek)throw new ExecutionError('invalid-arguments','-to value smaller than -ss; aborting.',{exitCode:234});
 const recording=resolveDuration(time),seek=outputSeek?time.seek:null;
 if(source.durationSamples===null&&recording===null&&maxFrames===null)unsupported(`${source.name} without a duration needs an output -t, -to or -frames limit: Native would run without end`);
 const target=getPcmFormat(outputCodec),sourceFormat=source.sampleFormat??target.sampleFormat,sourceBytes=sourceFormat==='s16'?2:sourceFormat==='dblp'?8:target.frameBytesPerSample;
 const sampleBytes=Math.max(sourceBytes,target.frameBytesPerSample)*source.channels;
 const mask=source.channelMask,layoutName=channelLayoutName(mask);
 if(mask>0xffffffffn&&!['wav','w64','framecrc','framemd5','framehash','md5','hash','streamhash','crc','null'].includes(format!)&&!muxer.label.startsWith('raw'))unsupported(`Channel layouts beyond 32 mask bits are not implemented for ${muxer.label} output`);
 // The AIFF muxer here writes CHAN as a channel bitmap; Native writes a layout tag for named layouts, so only mono and stereo (no CHAN) are reproduced.
 if(muxer.label==='AIFF'&&mask!==4n&&mask!==3n)unsupported(`AIFF output of the ${layoutName} channel layout is not implemented`);
 const budget=context.budget,options={maxFrameBytes:budget.maxBufferBytes,signal:context.signal};
 const silenceByte=sourceFormat==='u8'?0x80:0;
 // AV_LOG_WARNING lines (sine's nb_samples fallback) are reported once, from the planning pass.
 const warn=(message:string)=>context.reportDiagnostic?.({code:'warning',message:`[Parsed_${source.name}_0] ${message}`});
 /** Source frames as AudioFrameData; `payload` false shares one zero-filled buffer (planning). */
 async function* sourceFrames(payload:boolean,onWarning?:(message:string)=>void):AsyncIterable<AudioFrameData> {
  const instance=source.create(onWarning);let shared=new Uint8Array(0);
  for(;;){
   context.signal.throwIfAborted();
   const size=instance.next();
   if(size===null)return;
   const bytes=size.samples*source.channels*sourceBytes;
   if(size.samples*sampleBytes>budget.maxBufferBytes)throw new ExecutionError('resource-budget',`${source.name} frames of ${size.samples} samples exceed the configured buffer budget`);
   let plane:Uint8Array;
   if(source.sampleFormat==='s16'){
    if(payload){const samples=new Int16Array(size.samples);instance.render(size.samples,samples);plane=new Uint8Array(samples.buffer);}
    else{instance.render(size.samples,new Int16Array(size.samples));if(shared.length<bytes)shared=new Uint8Array(bytes);plane=shared.subarray(0,bytes);}
   }else if(source.sampleFormat==='dblp'){
    // Planar doubles, one plane per channel; the planning pass only sizes frames (the values never change a frame size).
    const planes:Uint8Array[]=[];
    if(payload){const outputs=Array.from({length:source.channels},()=>new Float64Array(size.samples));instance.renderPlanar!(size.samples,size.pts,outputs);for(const output of outputs)planes.push(new Uint8Array(output.buffer));}
    else{const planeBytes=size.samples*8;if(shared.length<planeBytes)shared=new Uint8Array(planeBytes);for(let channel=0;channel<source.channels;channel++)planes.push(shared.subarray(0,planeBytes));}
    yield {sampleRate:source.sampleRate,channels:source.channels,channelLayout:layoutName,sampleFormat:'dblp',samples:size.samples,planes,pts:{value:size.pts,timeBase:{num:1n,den:BigInt(source.sampleRate)}}};
    continue;
   }else if(payload){plane=new Uint8Array(bytes);if(silenceByte)plane.fill(silenceByte);}
   else{if(shared.length<bytes){shared=new Uint8Array(bytes);if(silenceByte)shared.fill(silenceByte);}plane=shared.subarray(0,bytes);}
   yield {sampleRate:source.sampleRate,channels:source.channels,channelLayout:layoutName,sampleFormat:sourceFormat,samples:size.samples,planes:[plane],pts:{value:size.pts,timeBase:{num:1n,den:BigInt(source.sampleRate)}}};
  }
 }
 const selected=(frames:AsyncIterable<AudioFrameData>)=>limitAudioFrames(selectClockedOutput(frames,{seek,duration:recording},{...options,resources:new ResourceContext(budget,context.signal)}),maxFrames);
 // Planning pass: sizes and timestamps only (sine still advances its phase so a later frame size never depends on rendering order).
 let plan:Plan={frames:0n,samples:0n};
 for await(const frame of selected(sourceFrames(false,warn)))plan={frames:plan.frames+1n,samples:plan.samples+BigInt(frame.samples)};
 const stream:ContainerOutputStream={codec:outputCodec,channels:source.channels,sampleRate:source.sampleRate,channelMask:mask<=0xffffffffn?Number(mask):null,layoutMask:mask<=0xffffffffn?Number(mask):mask,channelLayout:layoutName,samples:plan.samples,bitexact,options:formatOptions};
 muxer.validate?.(stream);
 if(!muxer.noFile)await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
 context.signal.throwIfAborted();
 const destination=muxer.noFile?discarded():await context.filesystem.openWrite(output.url,{overwrite});
 async function* packets():AsyncIterable<MediaPacket> {
  let frames=0n,samples=0n;
  for await(const frame of selected(sourceFrames(true))){frames++;samples+=BigInt(frame.samples);yield encodePcm(frame,outputCodec,options);}
  if(frames!==plan.frames||samples!==plan.samples)throw new ExecutionError('execution-failed','Audio source output differs from its planning pass');
 }
 await muxer.write(destination,stream,packets(),{maxWriteBytes:budget.maxBufferBytes,signal:context.signal});
 return muxer.noFile?[]:[output.url];
}
function discarded(){
 return Object.freeze({
  async write():Promise<void>{throw new ExecutionError('execution-failed','AVFMT_NOFILE muxer attempted to write output bytes');},
  async commit():Promise<void>{},
  async abort():Promise<void>{}
 });
}
