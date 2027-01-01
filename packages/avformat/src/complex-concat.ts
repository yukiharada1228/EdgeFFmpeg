// SPDX-License-Identifier: LGPL-2.1-or-later
// -filter_complex graphs of one concat filter (libavfilter/avf_concat.c) over declared rawvideo and WAV/raw PCM/FLAC inputs.
// Input pad binding, output stream creation (unlabeled outputs into the first file, then -map in order), the per-output
// encoder clocks (choose_out_timebase, video_sync_process, fg_output_frame's audio restamping) and the muxing-layer
// interleaving (ff_interleave_packet_per_dts: dts in the stream time base, ties by stream index) follow pinned
// fftools/ffmpeg_filter.c, ffmpeg_mux_init.c and libavformat/mux.c (946fcce07b6dcd0331c8cc609192aeff5e1924f8).
// See packages/avfilter/NOTICE-CONCAT.
import {convertAudioGraphFrame,CONCAT_TIME_BASE,ConcatError,ConcatTimeline,concatFilterPads,concatPads,configureConcatVideoOutput,describeAudioGraphLayout,audioGraphBytesPerSample,isPlanarAudioGraphFormat,parseFilterTopology,FilterTopologyError} from '@edge-ffmpeg/avfilter';
import type {AudioGraphFrame,AudioGraphLayout,AudioGraphSampleFormat,ConcatSettings,ConcatSilence,ConcatVideoOutput,FilterTopology} from '@edge-ffmpeg/avfilter';
import {AV_ROUND_NEAR_INF,parseVideoFrameRate,parseVideoSize,pixelLayout,rescaleQRounding} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,MediaPacket,PcmCodec,Rational} from '@edge-ffmpeg/avutil';
import {encodePcm,getPcmFormat,isPcmCodec} from '@edge-ffmpeg/avcodec';
import {containerFormat,createMatroskaClock,matroskaPcmTrack,muxFrameHashStreams,muxMatroska,openMp3,openRawVideo,outputContainerFor,Mp3DemuxError} from '@edge-ffmpeg/containers';
import type {Mp3Info} from '@edge-ffmpeg/containers';
import type {ContainerMuxer,ContainerOutputStream,FrameHashStream,MatroskaTrack} from '@edge-ffmpeg/containers';
import {ExecutionError,ExecutionExit,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {filterTopologyNames} from '@edge-ffmpeg/avfilter';
import {frameSource,openAudioGraphInput,parseAudioGraphInputFile} from './complex-audio.js';
import type {OpenedInput} from './complex-audio.js';
import {decodeMp3AudioFrames} from './mp3-frames.js';
import {defaultMpegAudioDecoder} from './mp3-decode.js';
import type {FlacBackendConfiguration} from './flac-decode.js';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {probeRawRead} from './raw-read-probe.js';
import {matroskaOutputBytes,matroskaOutputFormat,matroskaRawVideoTrack,requireMatroskaBitexact} from './matroska-output.js';
import {rawVideoOutputClock} from './video-output/output-clock.js';
import {synchronizeVideoOutput} from './video-output/output-stream.js';
import type {SyncFrame,VideoSyncMode} from './video-output/sync.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const invalid=(message:string,exitCode=234):never=>{throw new ExecutionError('invalid-arguments',message,{exitCode});};
const bitexactFlag=(option:{readonly name:string;readonly value:string|null})=>option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'');
const rescaleQ=(value:bigint,from:Rational,to:Rational)=>rescaleQRounding(value,from,to,AV_ROUND_NEAR_INF);
/** The Native interleaving delay (AVFormatContext max_interleave_delta): beyond it the muxer forces output in arrival order. */
const MAX_INTERLEAVE_DELTA_US=10000000n;

/** True when a -filter_complex/-lavfi graph names concat: this path owns the command and refuses any other filter beside it. */
export function wantsConcat(command:ParsedCommand):boolean{
 return command.global.some(option=>(option.name==='-filter_complex'||option.name==='-lavfi')&&option.value!==null&&(()=>{try{return filterTopologyNames(option.value!).includes('concat');}catch{return false;}})());
}
interface VideoInput {readonly kind:'video';readonly url:string;readonly width:number;readonly height:number;readonly pixelFormat:string;readonly frameRate:Rational;readonly timeBase:Rational;readonly frameBytes:number;readonly reader:ReadHandle;readonly frameCount:bigint}
/** opened: a WAV, raw PCM or FLAC input of the audio graph path; mp3: an MPEG audio input decoded by the default decoder. */
interface AudioInput {readonly kind:'audio';readonly url:string;readonly opened:OpenedInput|null;readonly mp3:{readonly reader:ReadHandle;readonly info:Mp3Info;readonly scalar:boolean}|null;readonly format:AudioGraphSampleFormat;readonly sampleRate:number;readonly layout:AudioGraphLayout;readonly samples:bigint}
type ConcatInput=VideoInput|AudioInput;
type OutputFormat='framecrc'|'framemd5'|'matroska'|'rawvideo'|'audio';
interface OutputStream {readonly pad:number;readonly type:'video'|'audio';codec:string}
interface OutputFile {readonly url:string;readonly format:OutputFormat;readonly muxer:ContainerMuxer|null;readonly muxerName:string;readonly bitexact:boolean;readonly streams:OutputStream[]}

function graphError(error:unknown):never{
 if(error instanceof ConcatError)throw new ExecutionError(error.diagnostic,error.message,{exitCode:error.exitCode});
 if(error instanceof FilterTopologyError)throw new ExecutionError('invalid-arguments',error.message,{exitCode:234});
 throw error;
}
function parseGraph(description:string):FilterTopology<ConcatSettings>{
 try{
  const graph=parseFilterTopology<ConcatSettings>(description,token=>{if(token.name!=='concat')throw new ConcatError(`Only a lone concat filter is implemented in a concat filter graph: ${token.name}`,1,'unsupported-filter');return concatFilterPads(token);});
  if(graph.nodes.length!==1)throw new ConcatError('Only a lone concat filter is implemented in a concat filter graph',1,'unsupported-filter');
  return graph;
 }catch(error){return graphError(error);}
}
function parseVideoInput(file:ParsedCommand['inputs'][number],numericProfile:ExpressionNumericProfile){
 let width=0,height=0,pixelFormat='yuv420p',frameRate:Rational={num:25n,den:1n};
 for(const option of file.options){
  if(option.name==='-f')continue;
  else if(option.name==='-video_size'||option.name==='-s')({width,height}=parseVideoSize(option.value??''));
  else if(option.name==='-pixel_format'||option.name==='-pix_fmt')pixelFormat=option.value??'';
  else if(option.name==='-framerate')frameRate=parseVideoFrameRate(option.value??'',numericProfile);
  else if(!bitexactFlag(option))unsupported(`Unsupported rawvideo input option with a concat filter graph: ${option.name}`);
 }
 const layout=pixelLayout(pixelFormat,width,height);
 return {width:layout.width,height:layout.height,pixelFormat:layout.pixelFormat,frameRate,frameBytes:layout.bytes};
}
/** Binds the graph's open input pads, in pad order, to input files like ffmpeg_filter.c: a label names a file (and stream), an
 * unlabeled pad takes the first input stream of its media type not yet bound (ist_find_unused skips every stream whose discard flag
 * an earlier binding cleared, labeled or not). Every input file here has one stream. */
function bindInputs(graph:FilterTopology<ConcatSettings>,types:readonly ('video'|'audio')[]):number[]{
 const used=new Set<number>(),node=graph.nodes[0]!;
 return graph.inputs.map(pad=>{
  const type=node.inputTypes[pad.pad]!;
  if(pad.label===null){
   const index=types.findIndex((candidate,index)=>candidate===type&&!used.has(index));
   if(index<0)return invalid(`Cannot find an unused ${type} input stream to feed the unlabeled input pad concat.`);
   used.add(index);return index;
  }
  const match=/^(0|[1-9][0-9]*)(?::(v|a|0)(?::0)?)?$/.exec(pad.label);
  if(!match||match[2]==='0'&&pad.label.endsWith(':0:0'))return unsupported(`Unsupported concat filter graph input label: [${pad.label}]`);
  const index=Number(match[1]);
  if(index>=types.length)invalid(`Invalid file index ${index} in filtergraph description ${JSON.stringify(pad.label)}.`);
  const wanted=match[2]==='v'?'video':match[2]==='a'?'audio':null;
  if(wanted!==null&&wanted!==types[index]||types[index]!==type)unsupported(`Concat input pad ${pad.pad} (${type}) cannot take [${pad.label}]: the stream is ${types[index]} or does not match the label`);
  used.add(index);return index;
 });
}
const codecName=(name:string)=>/^-(?:c|codec)(?::(.+))?$/.exec(name)??(name==='-vcodec'?[name,'v']:name==='-acodec'?[name,'a']:null);
function streamMatches(specifier:string|undefined,stream:OutputStream,index:number,streams:readonly OutputStream[]):boolean{
 if(specifier===undefined)return true;
 if(/^\d+$/.test(specifier))return Number(specifier)===index;
 const match=/^([va])(?::(\d+))?$/.exec(specifier);if(!match)return unsupported(`Unsupported codec stream specifier with a concat filter graph: ${specifier}`);
 const type=match[1]==='v'?'video':'audio';if(stream.type!==type)return false;
 return match[2]===undefined||streams.filter(candidate=>candidate.type===type).indexOf(stream)===Number(match[2]);
}
/** -filter_complex graphs of one concat filter. Inputs: declared rawvideo, WAV, raw PCM and FLAC. Outputs: framecrc, framemd5 and
 * Matroska with any mix of rawvideo and PCM streams, rawvideo with one video stream and the PCM muxers with one audio stream. */
export async function executeConcat(command:ParsedCommand,context:BackendContext,flac:FlacBackendConfiguration|null=null,numericProfile:ExpressionNumericProfile='darwin-arm64'):Promise<readonly string[]>{
 let overwrite=false,noOverwrite=false,scalar=false,description:string|null=null;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name==='-hide_banner'||option.name==='-filter_complex_threads'||option.name==='-filter_threads')continue;
  else if(option.name==='-cpuflags'&&option.value==='0')scalar=true;
  else if(option.name==='-filter_complex'||option.name==='-lavfi'){if(description!==null)unsupported('Only one -filter_complex graph is implemented with concat');description=option.value;}
  else unsupported(`Unsupported global option with a concat filter graph: ${option.name}`);
 }
 const graph=parseGraph(description??''),settings=graph.nodes[0]!.configuration,pads=concatPads(settings);
 if(!command.inputs.length)unsupported('A concat filter graph needs input files');
 if(!command.outputs.length)invalid('At least one output file must be specified');
 for(const file of [...command.inputs,...command.outputs])if(!file.url.startsWith('/')||file.url==='/')unsupported('Concat filter graphs require absolute virtual file paths');
 const normalize=(url:string)=>url.replace(/\/{2,}/g,'/');
 // Decoded video other than declared rawvideo (PNG, H.264, containers) is not implemented: refused before any input opens.
 for(const file of command.inputs){
  const declared=file.options.filter(option=>option.name==='-f').at(-1)?.value??null;
  if(declared!==null&&declared!=='rawvideo'&&declared!=='wav'&&declared!=='flac'&&declared!=='mp3'&&!containerFormat(declared)?.headerless||declared===null&&!/\.(wav|flac|mp3)$/i.test(file.url))unsupported(`Concat inputs other than declared rawvideo, WAV, raw PCM, FLAC and MP3 are not implemented (PNG, H.264 and other decoded video or container inputs included): ${file.url}`);
 }
 const types=command.inputs.map(file=>file.options.filter(option=>option.name==='-f').at(-1)?.value==='rawvideo'?'video' as const:'audio' as const);
 const videoSpecs=command.inputs.map((file,index)=>types[index]==='video'?parseVideoInput(file,numericProfile):null);
 // MPEG audio: -f mp3, or an undeclared input with an MPEG audio extension (the mp3 probe is not run here).
 const mp3Files=command.inputs.map((file,index)=>{if(types[index]!=='audio')return false;const declared=file.options.filter(option=>option.name==='-f').at(-1)?.value;return declared==='mp3'||declared===undefined&&/\.mp3$/i.test(file.url);});
 for(const [index,file]of command.inputs.entries())if(mp3Files[index])for(const option of file.options)if(!(option.name==='-f'||bitexactFlag(option)))unsupported(`Unsupported MP3 input option with a concat filter graph: ${option.name}`);
 const audioFiles=command.inputs.map((file,index)=>types[index]==='audio'&&!mp3Files[index]?parseAudioGraphInputFile(file):null);
 const binding=bindInputs(graph,types);
 // The graph's input pads are in pad order (in0:v0, in0:a0, in1:v0, ...): each pad is bound to one input file.
 const padInput=graph.inputs.map(pad=>pad.pad),fileOfPad:number[]=[];for(const [index,pad]of padInput.entries())fileOfPad[pad]=binding[index]!;
 // Outputs: unlabeled graph outputs are created in the first output file, then each -map '[label]' in order.
 let autoSelection=false;
 const bound=new Set<number>(),outputs:OutputFile[]=command.outputs.map((file,fileIndex)=>{
  if(command.inputs.some(input=>normalize(input.url)===normalize(file.url)))unsupported('Input and output paths must differ');
  let format:string|null=null,bitexact=false;const maps:string[]=[],codecs:{specifier:string|undefined;value:string}[]=[];
  for(const option of file.options){
   const codec=codecName(option.name);
   if(codec){codecs.push({specifier:codec[1],value:option.value??''});continue;}
   if(option.name==='-f')format=option.value;else if(option.name==='-map')maps.push(option.value??'');
   else if(bitexactFlag(option))bitexact=true;
   else if(!['-sn','-dn'].includes(option.name))unsupported(`Unsupported output option with a concat filter graph: ${option.name}`);
  }
  const streams:OutputStream[]=[];
  if(fileIndex===0)for(const [index,pad]of graph.outputs.entries())if(pad.label===null){bound.add(index);streams.push({pad:pad.pad,type:pads.outputs[pad.pad]!.type,codec:''});}
  for(const map of maps){
   const match=/^\[([^\]]+)\]$/.exec(map);if(!match)unsupported('Only concat filter graph outputs can be mapped with a concat filter graph');
   const index=graph.outputs.findIndex((pad,index)=>pad.label===match![1]&&!bound.has(index));
   if(index<0)invalid(`Output with label '${match![1]}' does not exist in any defined filter graph, or was already used elsewhere.`);
   bound.add(index);streams.push({pad:graph.outputs[index]!.pad,type:pads.outputs[graph.outputs[index]!.pad]!.type,codec:''});
  }
  // Without -map, automatic selection picks an input stream of each type the unlabeled outputs do not cover.
  if(!maps.length&&(fileIndex!==0||types.some(type=>!streams.some(stream=>stream.type===type))))autoSelection=true;
  if(!streams.length)invalid('Output file does not contain any stream');
  let kind:OutputFormat,muxer:ContainerMuxer|null=null,muxerName:string;
  if(format==='framecrc'||format==='framemd5'){kind=format;muxerName=format;}
  else if(matroskaOutputFormat(format,file.url)){kind='matroska';muxerName='matroska';requireMatroskaBitexact(bitexact);}
  else if(format==='rawvideo'){kind='rawvideo';muxerName='rawvideo';if(streams.length!==1||streams[0]!.type!=='video')unsupported('rawvideo output from a concat filter graph takes exactly one video stream');}
  else{
   const name=format??outputContainerFor(file.url)?.name??null;if(name===null)return unsupported('Concat output requires framecrc, framemd5, matroska, rawvideo or a PCM muxer');
   muxer=containerFormat(name)?.mux??null;if(!muxer)return unsupported(`Unsupported output format with a concat filter graph: ${name}`);
   if(streams.length!==1||streams[0]!.type!=='audio')unsupported(`${muxer.label} output from a concat filter graph takes exactly one audio stream`);
   kind='audio';muxerName=name;
  }
  for(const [index,stream]of streams.entries()){
   let codec:string|null=null;for(const option of codecs)if(streamMatches(option.specifier,stream,index,streams))codec=option.value;
   if(codec===null){
    if(kind==='matroska')unsupported(`Matroska output from a concat filter graph requires an explicit ${stream.type==='video'?'-c:v rawvideo':'PCM -c:a'} (the native default encoders are not implemented)`);
    codec=stream.type==='video'?'rawvideo':muxer?muxer.defaultCodec:'pcm_s16le';
    if(muxer?.nativeDefaultCodec)unsupported(`${muxer.label} default audio codec ${muxer.nativeDefaultCodec} is not implemented`);
   }
   if(codec==='copy')unsupported('Filtering and stream copy cannot be combined');
   if(stream.type==='video'&&codec!=='rawvideo')unsupported(`Concat video output requires rawvideo encoding: ${codec}`);
   if(stream.type==='audio'&&!isPcmCodec(codec))unsupported(`Unsupported PCM codec: ${codec}`);
   if(stream.type==='audio'&&muxer&&!muxer.supports(codec as PcmCodec))throw muxer.refuse?.(codec as PcmCodec)??new ExecutionError('unsupported-command',`${muxer.label} muxer does not support ${codec}`);
   stream.codec=codec;
  }
  return {url:file.url,format:kind,muxer,muxerName,bitexact,streams};
 });
 if(new Set(outputs.map(output=>normalize(output.url))).size!==outputs.length)unsupported('Output paths must differ');
 // fg_finalise_bindings: a labeled output no -map consumed.
 for(const [index,pad]of graph.outputs.entries())if(!bound.has(index))invalid(`Filter 'concat' has output ${pad.pad} (${pad.label}) unconnected`);
 if(autoSelection)unsupported('Automatic stream selection beside a concat filter graph is not implemented; map every output stream from the graph');

 // Open and probe every input before any output exists.
 const opened:ConcatInput[]=[];
 for(const [index,file]of command.inputs.entries()){
  context.signal.throwIfAborted();
  if(types[index]==='video'){
   const spec=videoSpecs[index]!,probe=await probeRawRead(await context.filesystem.openRead(file.url),context.signal);if(probe.failure)throw probe.failure;
   // rawvideo_read_packet returns the short last packet; the rawvideo decoder refuses it ("Invalid buffer size") and decoding goes
   // on, so only whole frames enter the graph. One complete frame or more keeps the decode error rate under the default 2/3.
   const video=await openRawVideo(probe.input,{partialFrames:'discard',width:spec.width,height:spec.height,pixelFormat:spec.pixelFormat,frameRate:spec.frameRate,maxReadBytes:context.budget.maxBufferBytes,maxFrameBytes:context.budget.maxBufferBytes,signal:context.signal});
   if(video.info.dataBytes%BigInt(video.info.frameBytes)!==0n&&video.info.frameCount)context.reportDiagnostic?.({code:'corrupt-input-packet',message:`Incomplete rawvideo packet at end of input ${file.url}: packet size ${video.info.dataBytes%BigInt(video.info.frameBytes)} < expected frame_size ${video.info.frameBytes}`});
   opened.push({kind:'video',url:file.url,...spec,timeBase:video.info.timeBase,reader:probe.input,frameCount:video.info.frameCount});
  }else if(mp3Files[index]){
   const handle=await context.filesystem.openRead(file.url),reader:ReadHandle=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)});let info:Mp3Info;
   try{info=(await openMp3(reader,{maxReadBytes:Math.min(65536,context.budget.maxBufferBytes),signal:context.signal,url:file.url,maxTagBytes:Math.min(16<<20,context.budget.maxResidentBytes)})).info;}
   catch(error){if(error instanceof Mp3DemuxError)throw new ExecutionError(error.code==='unsupported'?'unsupported-command':error.code==='resource-limit'?'resource-budget':'invalid-data',error.message);throw error;}
   // Native copies the first input's global metadata into every muxer that writes tags.
   if(info.tags.length&&outputs.some(output=>output.format!=='framecrc'&&output.format!=='framemd5'))unsupported('MP3 ID3 metadata cannot yet be written with a concat filter graph; only framecrc and framemd5 outputs take tagged MP3 inputs');
   if(info.channels<1||info.channels>2)unsupported('MP3 concat inputs must be mono or stereo');
   if(defaultMpegAudioDecoder(info.codec)!=='mp3float')unsupported(`MPEG audio ${info.codec} concat inputs are not implemented (only Layer III with the mp3float decoder)`);
   opened.push({kind:'audio',url:file.url,opened:null,mp3:{reader,info,scalar},format:'fltp',sampleRate:info.sampleRate,layout:{channels:info.channels,mask:info.channels===1?4n:3n},samples:info.durationTs===null?1n:info.durationTs});
  }else{
   const input=await openAudioGraphInput(audioFiles[index]!,context,flac,outputs.some(output=>output.muxer!==null&&!output.muxer.dropsMetadata||output.format==='matroska'));
   if(input.stream.layout.mask===null)unsupported('Concat audio inputs need a native channel layout; unordered layouts are not implemented');
   opened.push({kind:'audio',url:file.url,opened:input,mp3:null,format:input.stream.format,sampleRate:input.stream.sampleRate,layout:input.stream.layout,samples:input.samples});
  }
 }
 const outputCount=pads.outputs.length,sourceOf=(input:number)=>opened[fileOfPad[input]!]!;
 for(let input=0;input<pads.inputs.length;input++){const source=sourceOf(input);if(source.kind==='video'&&!source.frameCount||source.kind==='audio'&&!source.samples)unsupported(`Concat input ${source.url} decodes no frame; configuring the graph at EOF is not implemented`);}
 // Negotiation: query_formats shares one list per output across its segments, so differing formats would get a converter.
 const videoOutputs:(ConcatVideoOutput|null)[]=[],audioOutputs:({format:AudioGraphSampleFormat;sampleRate:number;layout:AudioGraphLayout;layoutName:string}|null)[]=[];
 for(const pad of pads.outputs){
  const sources=Array.from({length:settings.segments},(_,segment)=>sourceOf(segment*outputCount+pad.output));
  if(pad.type==='video'){
   const videos=sources as VideoInput[];
   try{videoOutputs.push(configureConcatVideoOutput(settings,pad.output,videos.map(source=>({width:source.width,height:source.height,sampleAspectRatio:{num:0n,den:1n},frameRate:source.frameRate}))));}catch(error){graphError(error);}
   if(videos.some(source=>source.pixelFormat!==videos[0]!.pixelFormat))unsupported('Concat video segments with different pixel formats are not implemented (Native inserts a scale converter)');
   audioOutputs.push(null);
  }else{
   const audios=sources as AudioInput[],first=audios[0]!;
   if(audios.some(source=>source.format!==first.format||source.sampleRate!==first.sampleRate||source.layout.channels!==first.layout.channels||source.layout.mask!==first.layout.mask))unsupported('Concat audio segments with different sample formats, rates or channel layouts are not implemented (Native inserts an aresample converter)');
   audioOutputs.push({format:first.format,sampleRate:first.sampleRate,layout:first.layout,layoutName:describeAudioGraphLayout(first.layout)});videoOutputs.push(null);
  }
 }
 for(const output of outputs)for(const stream of output.streams){
  if(stream.type==='video'){
   const video=videoOutputs[stream.pad]!,format=sourceOf(stream.pad).kind==='video'?(sourceOf(stream.pad) as VideoInput).pixelFormat:'';
   if(output.format==='matroska')matroskaRawVideoTrack({pixelFormat:format,width:video.width,height:video.height,frameRate:null});
  }else{
   const audio=audioOutputs[stream.pad]!;
   // The sink takes the encoder's format: Native converts with an auto-inserted aresample (format only, equal rate and layout).
   const target=getPcmFormat(stream.codec as PcmCodec).sampleFormat as AudioGraphSampleFormat;
   if(target!==audio.format&&/^(flt|dbl)p?$/.test(audio.format)&&!/^(flt|dbl)p?$/.test(target)&&!scalar)unsupported('This conversion currently requires -cpuflags 0 to pin scalar rounding arithmetic');
   if(output.format==='matroska'&&!matroskaPcmTrack(stream.codec as PcmCodec,audio.layout.channels,audio.sampleRate))unsupported(`Matroska muxer does not support ${stream.codec}`);
  }
 }

 // Planning pass: the segment deltas and silence frames of the whole graph, and each output's frame and sample counts.
 const links=pads.inputs.map((_,input)=>{const source=sourceOf(input);return source.kind==='video'?{timeBase:source.timeBase,sampleRate:0}:{timeBase:{num:1n,den:BigInt(source.sampleRate)},sampleRate:source.sampleRate};});
 const timeline=new ConcatTimeline(settings,links),deltas:bigint[]=[],silences:(readonly ConcatSilence[])[]=[],samples=pads.outputs.map(()=>0n),ends=pads.outputs.map(()=>0n);
 try{
  for(let segment=0;segment<settings.segments;segment++){
   deltas.push(timeline.delta);let silence:readonly ConcatSilence[]=[];
   for(let output=0;output<outputCount;output++){
    const input=segment*outputCount+output,source=sourceOf(input);
    if(source.kind==='video'){for(let frame=0n;frame<source.frameCount;frame++){context.signal.throwIfAborted();const out=timeline.frame(input,{pts:frame,duration:1n});ends[output]=out.pts+out.duration;}}
    else{let decoded=0;for await(const frame of audioFrames(source,context)){decoded++;const out=timeline.frame(input,{pts:frame.pts,duration:BigInt(frame.samples),samples:frame.samples});samples[output]=samples[output]!+BigInt(frame.samples);ends[output]=out.pts+rescaleQ(BigInt(frame.samples),{num:1n,den:BigInt(source.sampleRate)},CONCAT_TIME_BASE);}if(!decoded)unsupported(`Concat input ${source.url} decodes no frame; configuring the graph at EOF is not implemented`);}
   }
   for(let output=0;output<outputCount;output++)silence=timeline.end(segment*outputCount+output);
   silences.push(silence);for(const entry of silence)samples[entry.output]=samples[entry.output]!+BigInt(entry.samples);
  }
 }catch(error){return graphError(error);}
 for(const output of outputs)if(output.streams.length>1&&ends.some(end=>end>MAX_INTERLEAVE_DELTA_US))unsupported('Concat outputs with several streams longer than the 10 s muxer interleaving delta are not implemented (Native then interleaves in arrival order)');

 // Packet generators: one per output stream, independent of each other (per-output frame sequences of concat).
 const videoMode=(format:OutputFormat):VideoSyncMode=>format==='rawvideo'?'cfr':'vfr';
 async function* videoPackets(stream:OutputStream,streamIndex:number,mode:VideoSyncMode,signal:AbortSignal):AsyncGenerator<MediaPacket>{
  const video=videoOutputs[stream.pad]!,clock=rawVideoOutputClock({mode,sinkFrameRate:video.frameRate,filterTimeBase:CONCAT_TIME_BASE});
  async function* frames():AsyncGenerator<SyncFrame<Uint8Array>>{
   for(let segment=0;segment<settings.segments;segment++){
    const source=sourceOf(segment*outputCount+stream.pad) as VideoInput,raw=await openRawVideo(source.reader,{partialFrames:'discard',width:source.width,height:source.height,pixelFormat:source.pixelFormat,frameRate:source.frameRate,maxReadBytes:context.budget.maxBufferBytes,maxFrameBytes:context.budget.maxBufferBytes,signal});
    for await(const packet of raw.packets()){signal.throwIfAborted();yield {payload:packet.data,pts:{value:rescaleQ(packet.pts!,source.timeBase,CONCAT_TIME_BASE)+deltas[segment]!,timeBase:CONCAT_TIME_BASE},duration:rescaleQ(packet.duration??0n,source.timeBase,CONCAT_TIME_BASE)};}
   }
  }
  for await(const run of synchronizeVideoOutput(frames(),{mode,filterTimeBase:CONCAT_TIME_BASE,encoderTimeBase:clock.timeBase,sinkFrameRate:video.frameRate,signal}))
   for(let copy=0n;copy<run.count;copy++){signal.throwIfAborted();const pts=run.firstPts+copy;yield {streamIndex,data:run.payload,pts,dts:pts,duration:run.duration,timeBase:clock.timeBase,flags:1};}
 }
 async function* audioPackets(stream:OutputStream,streamIndex:number,signal:AbortSignal):AsyncGenerator<MediaPacket>{
  const audio=audioOutputs[stream.pad]!,rate:Rational={num:1n,den:BigInt(audio.sampleRate)},codec=stream.codec as PcmCodec,target=getPcmFormat(codec).sampleFormat as AudioGraphSampleFormat;
  const encode=(frame:{readonly samples:number;readonly planes:readonly Uint8Array[]},pts:bigint):MediaPacket=>{
   // fg_output_frame: pts rescaled from the filter time base to 1/sample_rate, duration nb_samples.
   const converted=target===audio.format?frame:convertAudioGraphFrame({format:audio.format,channels:audio.layout.channels,sampleRate:audio.sampleRate,samples:frame.samples,planes:frame.planes,pts:null},target,context.budget.maxBufferBytes,signal);
   const encoderPts=rescaleQ(pts,CONCAT_TIME_BASE,rate),packet=encodePcm({sampleRate:audio.sampleRate,channels:audio.layout.channels,channelLayout:audio.layoutName,sampleFormat:target,samples:frame.samples,planes:[...converted.planes],pts:{value:encoderPts,timeBase:rate}},codec,{maxFrameBytes:context.budget.maxBufferBytes,signal});
   return {...packet,streamIndex,pts:encoderPts,dts:encoderPts,duration:BigInt(frame.samples),timeBase:rate,flags:1};
  };
  for(let segment=0;segment<settings.segments;segment++){
   const source=sourceOf(segment*outputCount+stream.pad) as AudioInput;
   for await(const frame of audioFrames(source,context))yield encode(frame,rescaleQ(frame.pts,{num:1n,den:BigInt(source.sampleRate)},CONCAT_TIME_BASE)+deltas[segment]!);
   for(const entry of silences[segment]!)if(entry.output===stream.pad)yield encode({samples:entry.samples,planes:silentPlanes(audio.format,audio.layout.channels,entry.samples,context.budget.maxBufferBytes)},entry.pts);
  }
 }
 const streamPackets=(output:OutputFile,stream:OutputStream,index:number,signal:AbortSignal)=>stream.type==='video'?videoPackets(stream,index,videoMode(output.format),signal):audioPackets(stream,index,signal);

 for(const output of outputs)await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
 context.signal.throwIfAborted();
 const controller=new AbortController(),onAbort=()=>controller.abort(context.signal.reason);context.signal.addEventListener('abort',onAbort,{once:true});if(context.signal.aborted)onAbort();
 const signal=controller.signal;let group:Awaited<ReturnType<typeof openOutputGroup>>|undefined;
 try{
  group=await openOutputGroup(context.filesystem,outputs.map(output=>output.url),overwrite,signal);
  for(const [fileIndex,output]of outputs.entries()){
   const writer=group.writers[fileIndex]!,maxWriteBytes=context.budget.maxBufferBytes;
   if(output.format==='framecrc'||output.format==='framemd5'){
    const streams:FrameHashStream[]=output.streams.map(stream=>{
     if(stream.type==='video'){const video=videoOutputs[stream.pad]!,clock=rawVideoOutputClock({mode:'vfr',sinkFrameRate:video.frameRate,filterTimeBase:CONCAT_TIME_BASE});return {type:'video',timeBase:clock.timeBase,codec:'rawvideo',width:video.width,height:video.height,sampleAspectRatio:video.sampleAspectRatio};}
     const audio=audioOutputs[stream.pad]!;return {type:'audio',timeBase:{num:1n,den:BigInt(audio.sampleRate)},codec:stream.codec,sampleRate:audio.sampleRate,channelLayout:audio.layoutName};
    });
    await muxFrameHashStreams(writer,output.format,streams,interleave(output.streams.map((stream,index)=>keyed(streamPackets(output,stream,index,signal),packet=>packet.dts!,packet=>packet.timeBase))),{maxWriteBytes,bitexact:output.bitexact,metadataProfile:'ffmpeg-9.0.2',signal});
   }else if(output.format==='matroska'){
    const tracks:MatroskaTrack[]=output.streams.map(stream=>{
     if(stream.type==='video'){const video=videoOutputs[stream.pad]!;return matroskaRawVideoTrack({pixelFormat:(sourceOf(stream.pad) as VideoInput).pixelFormat,width:video.width,height:video.height,frameRate:video.variableRate?null:video.frameRate});}
     const audio=audioOutputs[stream.pad]!;return matroskaPcmTrack(stream.codec as PcmCodec,audio.layout.channels,audio.sampleRate)!;
    });
    // set_dispositions: without input dispositions, the first stream of each type that has several becomes the default.
    for(const type of ['video','audio'] as const){const first=output.streams.findIndex(stream=>stream.type===type);if(first>=0&&output.streams.filter(stream=>stream.type===type).length>1)tracks[first]={...tracks[first]!,isDefault:true};}
    const clock=createMatroskaClock(tracks.length),millisecond={num:1n,den:1000n};
    // mux_fixup_ts and the 1/1000 stream clock run per stream before ff_interleave_packet_per_dts compares the rescaled dts.
    const timed=output.streams.map((stream,index)=>(async function*(){for await(const packet of streamPackets(output,stream,index,signal)){const stamp=clock.packet(index,{pts:packet.pts,dts:packet.dts,duration:packet.duration,timeBase:packet.timeBase,keyframe:true,data:packet.data},stream.type,false);yield {packet:stamp,key:stamp.dts,timeBase:millisecond,streamIndex:index};}})());
    await muxMatroska(writer,tracks,interleave(timed),{globalTags:[],maxOutputBytes:matroskaOutputBytes(context.budget.maxResidentBytes),maxWriteBytes,signal});
   }else if(output.format==='rawvideo'){
    try{for await(const packet of streamPackets(output,output.streams[0]!,0,signal))for(let at=0;at<packet.data.length;at+=maxWriteBytes){signal.throwIfAborted();await writer.write(packet.data.subarray(at,at+maxWriteBytes));}await writer.commit();}
    catch(error){try{await writer.abort(error);}catch{}throw error;}
   }else{
    const stream=output.streams[0]!,audio=audioOutputs[stream.pad]!,mask=audio.layout.mask;
    const container:ContainerOutputStream={codec:stream.codec as PcmCodec,channels:audio.layout.channels,sampleRate:audio.sampleRate,channelMask:mask===null?null:Number(mask),layoutMask:mask,channelLayout:audio.layoutName,samples:samples[stream.pad]!,bitexact:output.bitexact,options:[]};
    output.muxer!.validate?.(container);
    // WAV and raw PCM carry no timestamps: packets are restamped from zero.
    let position=0n;async function* restamped(){for await(const packet of streamPackets(output,stream,0,signal)){const samplesIn=packet.duration??0n;yield {...packet,pts:position,dts:position};position+=samplesIn;}}
    await output.muxer!.write(writer,container,restamped(),{maxWriteBytes,signal});
   }
  }
  signal.throwIfAborted();await group.commit();return outputs.map(output=>output.url);
 }catch(error){
  if(!signal.aborted)controller.abort(error);
  if(error instanceof OutputGroupError||error instanceof ExecutionExit)throw error;
  if(group)try{await group.abort(error);}catch(cleanup){if(cleanup instanceof OutputGroupError)throw cleanup;}
  throw error;
 }finally{context.signal.removeEventListener('abort',onAbort);}
}
/** Decoded frames of one audio input with their pts in 1/sample_rate (frames without timestamps are refused). */
async function* audioFrames(source:AudioInput,context:BackendContext):AsyncGenerator<AudioGraphFrame&{pts:bigint}>{
 if(source.mp3){
  // decode.c skip_samples/discard_padding applied; frames are borrowed until the next read, so they are copied.
  const {reader,info,scalar}=source.mp3,frames=decodeMp3AudioFrames(reader,info,{decoder:'mp3float',scalar,s16:false,url:source.url},{resources:new ResourceContext(context.budget,context.signal),signal:context.signal,maxFrameBytes:context.budget.maxBufferBytes});
  try{for(;;){const next=await frames.next();if(next.done)return;const frame=next.value;if(frame.pts===null)unsupported('Concat audio frames without timestamps are not implemented');
   yield {format:'fltp',channels:frame.channels,sampleRate:frame.sampleRate,samples:frame.samples,planes:frame.planes.map(plane=>plane.slice()),pts:frame.pts!.value};}}
  finally{await frames.close();}
  return;
 }
 const frames=frameSource(source.opened!,context);
 try{for(;;){context.signal.throwIfAborted();const frame=await frames.next();if(!frame)return;if(frame.pts===null)unsupported('Concat audio frames without timestamps are not implemented');yield frame as AudioGraphFrame&{pts:bigint};}}
 finally{await frames.close?.();}
}
/** av_samples_set_silence: zero, or 0x80 for unsigned 8-bit samples. */
function silentPlanes(format:AudioGraphSampleFormat,channels:number,samples:number,maxFrameBytes:number):Uint8Array[]{
 const planar=isPlanarAudioGraphFormat(format),bytes=samples*audioGraphBytesPerSample(format)*(planar?1:channels);
 if(!Number.isSafeInteger(bytes)||bytes*(planar?channels:1)>maxFrameBytes)throw new ExecutionError('resource-budget','Concat silence frame exceeds the buffer budget');
 return Array.from({length:planar?channels:1},()=>new Uint8Array(bytes).fill(format==='u8'||format==='u8p'?0x80:0));
}
interface Keyed<T> {readonly packet:T;readonly key:bigint;readonly timeBase:Rational;readonly streamIndex:number}
function keyed(packets:AsyncIterable<MediaPacket>,key:(packet:MediaPacket)=>bigint,timeBase:(packet:MediaPacket)=>Rational):AsyncIterable<Keyed<MediaPacket>>{
 return (async function*(){for await(const packet of packets)yield {packet,key:key(packet),timeBase:timeBase(packet),streamIndex:packet.streamIndex};})();
}
/** ff_interleave_packet_per_dts with every stream's next packet known: the smallest dts (av_compare_ts in the stream time bases)
 * first, ties to the lower stream index. Packets of one stream keep their order. */
async function* interleave<T>(streams:readonly AsyncIterable<Keyed<T>>[]):AsyncGenerator<T>{
 const iterators=streams.map(stream=>stream[Symbol.asyncIterator]()),heads:(Keyed<T>|null)[]=[];
 try{
  for(const iterator of iterators){const next=await iterator.next();heads.push(next.done?null:next.value);}
  for(;;){
   let best=-1;
   for(let index=0;index<heads.length;index++){const head=heads[index];if(!head)continue;if(best<0){best=index;continue;}const other=heads[best]!;
    // av_compare_ts: a * tb_a versus b * tb_b, exactly.
    const left=head.key*head.timeBase.num*other.timeBase.den,right=other.key*other.timeBase.num*head.timeBase.den;
    if(left<right||left===right&&head.streamIndex<other.streamIndex)best=index;}
   if(best<0)return;
   const head=heads[best]!;const next=await iterators[best]!.next();heads[best]=next.done?null:next.value;
   yield head.packet;
  }
 }finally{for(const [index,iterator]of iterators.entries())if(heads[index]!==null&&iterator.return)try{await iterator.return();}catch{}}
}
