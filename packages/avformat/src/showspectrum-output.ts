// SPDX-License-Identifier: LGPL-2.1-or-later
// showspectrum/showspectrumpic in a -filter_complex (or -lavfi) graph fed by one WAV, raw PCM or FLAC input. The fftools stages
// follow pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8): fftools/ffmpeg_filter.c input binding
// ("Cannot find an unused audio input stream"), the auto-inserted fltp conversion in front of the filter, the encoder format
// negotiation (yuv444p, yuvj444p or yuva444p when the target takes one, else the yuv444p picture through the auto-inserted
// scaler), choose_out_timebase, video_sync_process (cfr for rawvideo and image2, vfr for framecrc/framemd5), -frames:v, and the
// rawvideo/framecrc/framemd5/image2/image2pipe muxers. See ../../avfilter/NOTICE-SHOWSPECTRUM.
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {configureShowSpectrum,createShowSpectrum,createShowSpectrumPicture,FilterTopologyError,filterTopologyNames,isShowSpectrumFilter,parseFilterTopology,parseShowSpectrum,showSpectrumPixelFormats,VideoSourceError} from '@edge-ffmpeg/avfilter';
import type {FilterToken,ShowSpectrumConfiguration,ShowSpectrumFrame,ShowSpectrumPixelFormat} from '@edge-ffmpeg/avfilter';
import {channelLayoutName,pixelLayout} from '@edge-ffmpeg/avutil';
import type {AudioFrameData,ExpressionNumericProfile,VideoFrameData} from '@edge-ffmpeg/avutil';
import {encodeBmp,encodePng} from '@edge-ffmpeg/avcodec';
import {resolveHashAlgorithm} from '@edge-ffmpeg/containers';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import {convertVideoFrame,pixelConversionStateBytes,UnstablePixelReferenceError} from '@edge-ffmpeg/swscale';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {assertOutputPolicy} from './output-policy.js';
import {parseVideoOutputPixelFormat} from './video-output/pixel-format.js';
import {videoFilterThreads,complexFilterThreadCount} from './video-filter-thread-options.js';
import {rawVideoOutputClock} from './video-output/output-clock.js';
import {createVideoEncoderSync} from './video-output/sync.js';
import type {VideoSyncMode} from './video-output/sync.js';
import {writeVideoListing} from './video-source-output.js';
import type {Destination} from './video-source-output.js';
import {frameSource,openAudioGraphInput,parseAudioGraphInputFile} from './complex-audio.js';
import type {OpenedInput} from './complex-audio.js';
import type {FlacBackendConfiguration} from './flac-decode.js';
import type {PngBackendConfiguration} from './png-options.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const invalid=(message:string):never=>{throw new ExecutionError('invalid-arguments',message,{exitCode:234});};
const graphOption=(name:string)=>name==='-filter_complex'||name==='-lavfi';
const namesShowSpectrum=(description:string|null)=>{if(description===null)return false;try{return filterTopologyNames(description).some(isShowSpectrumFilter);}catch{return false;}};
/** True when a -filter_complex/-lavfi graph names showspectrum or showspectrumpic: this path owns the command and refuses everything else. */
export function wantsShowSpectrumGraph(command:ParsedCommand):boolean {
 return command.global.some(option=>graphOption(option.name)&&namesShowSpectrum(option.value));
}
function filterFailure(error:unknown):never {
 if(error instanceof VideoSourceError)throw new ExecutionError(error.status===null?'unsupported-filter':'invalid-arguments',error.message,error.status===null?{}:{exitCode:error.status});
 throw error;
}
type Muxer='rawvideo'|'framecrc'|'framemd5'|'image2'|'image2pipe';
type Codec='rawvideo'|'png'|'bmp';
const codecOptions=new Set(['-c','-codec','-c:v','-codec:v','-c:v:0','-codec:v:0','-c:0','-codec:0','-vcodec']);
const frameOptions=new Set(['-frames','-frames:v','-frames:v:0','-frames:0','-vframes']);
const pixelOptions=new Set(['-pix_fmt','-pix_fmt:v','-pix_fmt:v:0','-pix_fmt:0']);
/** Input pad labels that name the single audio stream of input 0. */
const audioLabel=/^0(?::a(?::0)?|:0)?$/;
/** Encoder pixel formats in the pinned encoders' pix_fmts order (pngenc.c, bmpenc.c); rawvideo takes every format. */
const encoderFormats:Readonly<Record<Exclude<Codec,'rawvideo'>,readonly string[]>>={
 png:['rgb24','rgba','rgb48be','rgba64be','pal8','gray','ya8','gray16be','ya16be','monob'],
 bmp:['bgra','bgr24','rgb565le','rgb555le','rgb444le','rgb8','bgr8','rgb4_byte','bgr4_byte','gray','pal8','monob']
};
/** The encoder format Native converts the yuv444p picture to without -pix_fmt (the loss-free pick of the encoder list). */
const defaultTarget:Readonly<Record<Exclude<Codec,'rawvideo'>,string>>={png:'rgb24',bmp:'bgr24'};
/**
 * Targets reached through the auto-inserted scaler from the full-range yuv444p picture that are checked against Native: the
 * RGB layouts and gray keep the full range. The YUV targets (yuv420p, nv12, yuv422p ...) are refused: Native also converts the
 * picture to limited range there, which swscale's range conversion here does not do.
 */
const convertedTargets=new Set(['rgb24','bgr24','rgba','bgra','argb','abgr','rgb0','bgr0','0rgb','0bgr','gbrp','gray']);
/** The packed layout of a picture drawn directly: three or four full-resolution planes of width bytes per row. */
function directLayout(format:ShowSpectrumPixelFormat,width:number,height:number){
 const count=format==='yuva444p'?4:3,bytes=width*height;
 return {pixelFormat:format,width,height,bytes:bytes*count,planes:Array.from({length:count},(_,index)=>({width,height,rowBytes:width,offset:index*bytes,bytes}))};
}
export interface ShowSpectrumBackendOptions {
 readonly pixelArithmetic:PixelArithmetic;readonly numericProfile:ExpressionNumericProfile;
 readonly png?:PngBackendConfiguration|undefined;readonly flac:FlacBackendConfiguration|null;
}
/** Planar float samples of one decoded frame: fltp as is, everything else through swresample's C conversion (exact to float). */
function floatPlanes(frame:{readonly format:string;readonly channels:number;readonly sampleRate:number;readonly samples:number;readonly planes:readonly Uint8Array[]},maxFrameBytes:number,signal:AbortSignal):Float32Array[] {
 let planes=frame.planes;
 if(frame.format!=='fltp'){
  const data:AudioFrameData={sampleRate:frame.sampleRate,channels:frame.channels,channelLayout:'',sampleFormat:frame.format,samples:frame.samples,planes:[...frame.planes],pts:null};
  planes=convertAudioFrame(data,'fltp',{maxFrameBytes,signal}).planes;
 }
 return planes.map(plane=>{const view=new DataView(plane.buffer,plane.byteOffset,plane.byteLength),out=new Float32Array(frame.samples);for(let i=0;i<out.length;i++)out[i]=view.getFloat32(i*4,true);return out;});
}
/**
 * One showspectrum or showspectrumpic node in -filter_complex, fed by the single audio stream of one WAV/raw PCM/FLAC input,
 * encoded with rawvideo (rawvideo, framecrc, framemd5), png or bmp (image2, image2pipe). A planning pass runs the whole graph
 * before any output is opened, so every refusal and the output frame count are known first.
 */
export async function executeShowSpectrumGraph(command:ParsedCommand,context:BackendContext,options:ShowSpectrumBackendOptions):Promise<readonly string[]> {
 let description:string|null=null,overwrite=false,noOverwrite=false,scalar=false,arithmetic=options.pixelArithmetic;
 const numericProfile=options.numericProfile;
 for(const option of command.global){
  if(graphOption(option.name)){if(description!==null)unsupported('Only one -filter_complex graph is implemented with showspectrum');description=option.value;}
  else if(option.name==='-y')overwrite=true;
  else if(option.name==='-n')noOverwrite=true;
  else if(option.name==='-cpuflags'){if(option.value!=='0')unsupported('Only -cpuflags 0 is implemented with showspectrum');scalar=true;arithmetic='scalar';}
  else if(option.name==='-filter_threads')videoFilterThreads(command.global,numericProfile);
  else if(option.name==='-filter_complex_threads')complexFilterThreadCount(command.global,numericProfile);
  else if(!['-hide_banner','-xerror','-noxerror'].includes(option.name))unsupported(`Unsupported global option with showspectrum: ${option.name}`);
 }
 for(const file of [...command.inputs,...command.outputs])for(const option of file.options)if(['-af','-vf','-filter','-filter:a','-filter:v'].includes(option.name))unsupported('Simple filtergraphs beside a showspectrum -filter_complex graph are not implemented');
 let graph;
 try{
  graph=parseFilterTopology<FilterToken>(description??'',token=>{
   if(isShowSpectrumFilter(token.name))return {inputs:1,outputs:1,inputTypes:['audio'],outputTypes:['video'],configuration:token};
   throw new ExecutionError('unsupported-filter',`Filters before, after or beside showspectrum/showspectrumpic are not implemented: ${token.name}`);
  });
 }catch(error){
  if(error instanceof FilterTopologyError)throw new ExecutionError('unsupported-filter',`Unsupported showspectrum graph: ${error.message}`);
  throw error;
 }
 if(graph.nodes.length!==1)unsupported('Exactly one showspectrum or showspectrumpic filter per graph is implemented');
 const node=graph.nodes[0]!,name=node.name as 'showspectrum'|'showspectrumpic';
 if(node.instanceName!==null)unsupported('Filter instance names on showspectrum are not implemented');
 let definition;
 try{definition=parseShowSpectrum(name,node.configuration.options,numericProfile);}catch(error){return filterFailure(error);}
 if(command.inputs.length!==1)unsupported('showspectrum graphs need exactly one input file');
 if(command.outputs.length!==1)unsupported('showspectrum graphs need exactly one output file');
 const inputFile=parseAudioGraphInputFile(command.inputs[0]!);
 const output=command.outputs[0]!;
 let codecText:string|null=null,format:string|null=null,maxFrames:bigint|null=null,bitexact=false,audioDisabled=false,pixelText:string|null=null,update=false;
 const maps:string[]=[];
 for(const option of output.options){
  if(codecOptions.has(option.name))codecText=option.value??'';
  else if(frameOptions.has(option.name)){try{maxFrames=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
  else if(option.name==='-f')format=option.value;
  else if(pixelOptions.has(option.name))pixelText=option.value;
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(option.name==='-map')maps.push(option.value??'');
  else if(option.name==='-an')audioDisabled=true;
  else if(option.name==='-update'){if(!['0','1'].includes(option.value??''))unsupported('Only -update 0 or 1 is implemented with showspectrum');update=option.value==='1';}
  else if(!['-sn','-dn'].includes(option.name))unsupported(`Unsupported output option with showspectrum: ${option.name}`);
 }
 if(!output.url.startsWith('/')||output.url==='/')unsupported('showspectrum graphs require absolute virtual output paths');
 if(output.url.replace(/\/{2,}/g,'/')===inputFile.url.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
 const extension=/\.([A-Za-z0-9]+)$/.exec(output.url)?.[1]?.toLowerCase()??null;
 let muxer:Muxer;
 if(format===null){
  if(extension==='png'||extension==='bmp')muxer='image2';
  else return unsupported('showspectrum output requires -f rawvideo, framecrc, framemd5, image2 or image2pipe, or a .png/.bmp output name');
 }else if(['rawvideo','framecrc','framemd5','image2','image2pipe'].includes(format))muxer=format as Muxer;
 else return unsupported(`Unsupported showspectrum output format: ${format} (implemented: rawvideo, framecrc, framemd5, image2, image2pipe)`);
 if(update&&muxer!=='image2')unsupported('-update is an image2 muxer option');
 if(muxer==='image2'&&/%/.test(output.url))unsupported('image2 filename patterns are not implemented with showspectrum; write one image');
 const outputPad=graph.outputs[0],inputPad=graph.inputs[0];
 if(graph.outputs.length!==1||!outputPad||graph.inputs.length!==1||!inputPad)unsupported('showspectrum graphs need one open input and one open output pad');
 let streams=outputPad!.label===null?1:0;
 for(const value of maps){
  const label=/^\[([^\]]+)\]$/.exec(value);
  if(!label)unsupported(`Only the showspectrum graph output can be mapped: ${value}`);
  if(outputPad!.label===null||label![1]!==outputPad!.label||streams>0)invalid(`Output with label '${label![1]}' does not exist in any defined filter graph, or was already used elsewhere.`);
  streams++;
 }
 if(streams===0)invalid('Output file does not contain any stream');
 const inputLabel=inputPad!.label;
 if(inputLabel!==null&&!audioLabel.test(inputLabel)){
  if(/^0:v(?::0)?$/.test(inputLabel))invalid(`Stream specifier ':v' in filtergraph description ${description} matches no streams.`);
  unsupported(`Unsupported showspectrum input pad label: [${inputLabel}]`);
 }
 const autoAudio=!maps.length&&!audioDisabled&&(muxer==='framecrc'||muxer==='framemd5');
 if(autoAudio&&inputLabel===null)invalid(`Cannot find an unused audio input stream to feed the unlabeled input pad ${name}:default.`);
 if(autoAudio)unsupported(`The input audio stream that ${muxer} also maps without -map or -an is not implemented with showspectrum; add -an or -map`);
 let codec:Codec;
 if(codecText==='copy')return invalid('Streamcopy requested for output stream fed from a complex filtergraph. Filtering and streamcopy cannot be used together.');
 if(muxer==='rawvideo'||muxer==='framecrc'||muxer==='framemd5'){if(codecText!==null&&codecText!=='rawvideo')unsupported(`Unsupported showspectrum video encoder for ${muxer}: ${codecText}`);codec='rawvideo';}
 else{
  const requested=codecText??(muxer==='image2'?extension:null);
  if(requested!=='png'&&requested!=='bmp')return unsupported(`showspectrum ${muxer} output is implemented for the png and bmp encoders (set -c:v)`);
  codec=requested;
 }
 if(codec==='png'&&!options.png?.module)unsupported('PNG codec module is not configured; provide a trusted precompiled module');
 // Pixel format: query_formats offers yuv444p, yuvj444p, yuva444p. A target among them is drawn directly; otherwise Native
 // converts the yuv444p picture (flagged full range by the filter) with the auto-inserted scaler.
 const request=parseVideoOutputPixelFormat(pixelText);
 const targets=codec==='rawvideo'?null:encoderFormats[codec];
 if(request.pixelFormat!==null&&targets&&!targets.includes(request.pixelFormat))unsupported(`The ${codec} encoder does not take ${request.pixelFormat}; Native picks another format (not implemented)`);
 const target=request.pixelFormat??(codec==='rawvideo'?'yuv444p':defaultTarget[codec as 'png'|'bmp']);
 const direct=(showSpectrumPixelFormats as readonly string[]).includes(target);
 const drawn:ShowSpectrumPixelFormat=direct?target as ShowSpectrumPixelFormat:'yuv444p';
 const conversion=!direct;
 if(conversion&&request.disableAutoConvert)invalid(`The filters '${name}' and 'format' do not have a common format and automatic conversion is disabled.`);
 if(conversion&&!convertedTargets.has(target))unsupported(`Conversion of showspectrum output from full-range yuv444p to ${target} is not implemented (implemented: ${[...convertedTargets].join(', ')})`);
 const opened:OpenedInput=await openAudioGraphInput(inputFile,context,options.flac,false);
 const stream=opened.stream;
 if(!['u8','u8p','s16','s16p','s32','s32p','flt','fltp','dbl','dblp'].includes(stream.format))unsupported(`showspectrum input sample format ${stream.format} is not implemented`);
 // A leading '+' disables automatic conversion for the whole graph: the fltp conversion in front of the filter fails too.
 if(request.disableAutoConvert&&stream.format!=='fltp')invalid(`The filters 'graph_0_in_0:0' and 'Parsed_${name}_0' do not have a common format and automatic conversion is disabled.`);
 const layoutName=stream.layout.mask===null?`${stream.layout.channels} channels`:channelLayoutName(stream.layout.mask);
 let configuration:ShowSpectrumConfiguration;
 try{configuration=configureShowSpectrum(definition,{channels:stream.layout.channels,sampleRate:stream.sampleRate,layoutName},drawn,numericProfile);}catch(error){return filterFailure(error);}
 const budget=context.budget,limits={maxFrameBytes:budget.maxBufferBytes,maxResidentBytes:budget.maxResidentBytes,signal:context.signal,scalar};
 const {width,height}=configuration;
 let outputLayout;
 try{outputLayout=direct?directLayout(drawn,width,height):pixelLayout(target,width,height);}catch(error){return unsupported(error instanceof Error?error.message:String(error));}
 let stateBytes=0;
 if(conversion){
  try{stateBytes=pixelConversionStateBytes('yuv444p',target,width,height,arithmetic);}
  catch(error){if(error instanceof UnstablePixelReferenceError)unsupported(error.message);throw error;}
 }
 if(outputLayout.bytes>budget.maxBufferBytes||configuration.frameBytes>budget.maxBufferBytes)throw new ExecutionError('resource-budget',`showspectrum pictures of ${width}x${height} exceed the configured buffer budget`);
 const clock=rawVideoOutputClock({mode:muxer==='framecrc'||muxer==='framemd5'?'vfr':'cfr' as VideoSyncMode,sinkFrameRate:configuration.frameRate,filterTimeBase:configuration.timeBase});
 const signal=context.signal;
 /** Runs the decoder, the fltp conversion, the filter, the optional scaler and the encoder sync; emits output pictures in order. */
 const run=async(emit:(picture:Uint8Array,pts:bigint,duration:bigint)=>Promise<void>|void,scale?:(picture:Uint8Array)=>Uint8Array):Promise<void>=>{
  const source=frameSource(opened,context),sync=createVideoEncoderSync<Uint8Array>({mode:clock.mode,timeBase:clock.timeBase});
  let written=0n,stop=false;
  const picture=name==='showspectrumpic'?createShowSpectrumPicture(configuration,limits):null;
  const spectrum=name==='showspectrum'?createShowSpectrum(configuration,limits):null;
  const deliver=async(frames:readonly ShowSpectrumFrame[])=>{
   for(const frame of frames){
    for(const runOut of sync.push({payload:scale?scale(frame.data):frame.data,pts:{value:frame.pts,timeBase:configuration.timeBase},duration:frame.duration})){
     for(let copy=0n;copy<runOut.count;copy++){
      if(maxFrames!==null&&written>=maxFrames){stop=true;return;}
      await emit(runOut.payload,runOut.firstPts+copy,runOut.duration);written++;
     }
    }
   }
  };
  try{
   for(;;){
    signal.throwIfAborted();
    const frame=await source.next();
    if(!frame)break;
    if(frame.samples===0)continue;
    const planes=floatPlanes(frame,budget.maxBufferBytes,signal);
    if(picture)picture.push(planes);
    else if(spectrum){await deliver(spectrum.push(planes));if(stop)break;}
   }
   if(!stop){
    if(picture){const frame=picture.finish();if(frame)await deliver([frame]);}
    else if(spectrum)await deliver(spectrum.finish());
    if(!stop)for(const runOut of sync.finish())for(let copy=0n;copy<runOut.count;copy++){if(maxFrames!==null&&written>=maxFrames)break;await emit(runOut.payload,runOut.firstPts+copy,runOut.duration);written++;}
   }
  }finally{await source.close?.();sync.dispose();}
 };
 let plannedFrames=0n;
 try{await run(()=>{plannedFrames++;});}catch(error){return filterFailure(error);}
 if(muxer==='image2'&&plannedFrames>1n&&!update)unsupported(`image2 output of ${plannedFrames} pictures to one file name is not implemented (Native fails after the first image); use -frames:v 1 or -update 1`);
 const sampleAspectRatio={num:1n,den:1n};
 const reserve=new ResourceContext(budget,signal);
 const planeBytes=width*height;
 /** The auto-inserted scaler on one filtered yuv444p picture (full range, as the filter flags its frames). */
 const scale=(data:Uint8Array):Uint8Array=>{
  if(!conversion)return data;
  const view:VideoFrameData={width,height,pixelFormat:'yuv444p',planes:[0,1,2].map(i=>data.subarray(i*planeBytes,(i+1)*planeBytes)),linesizes:[width,width,width],pts:null,metadata:{colorRange:2}};
  const frame=convertVideoFrame(view,target,{maxFrameBytes:budget.maxBufferBytes,maxStateBytes:Math.max(1,stateBytes),arithmetic,signal});
  const packed=new Uint8Array(outputLayout.bytes);
  for(const [index,plane]of outputLayout.planes.entries()){const storage=frame.planes[index]!,stride=frame.linesizes[index]!;for(let row=0;row<plane.height;row++)packed.set(storage.subarray(row*stride,row*stride+plane.rowBytes),plane.offset+row*plane.rowBytes);}
  return packed;
 };
 const encodeImage=async(packed:Uint8Array,pts:bigint):Promise<Uint8Array>=>{
  const frame:VideoFrameData={width,height,pixelFormat:target,planes:outputLayout.planes.map(plane=>packed.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:outputLayout.planes.map(plane=>plane.rowBytes),pts:{value:pts,timeBase:clock.timeBase},metadata:{}};
  if(codec==='bmp')return encodeBmp(frame,{maxFrameBytes:budget.maxBufferBytes,maxPacketBytes:budget.maxBufferBytes,signal}).data;
  const png=options.png!;
  return (await encodePng(frame,{module:png.module!,...(png.metadataModule?{metadataModule:png.metadataModule}:{}),reserveExternalMemory:reserve.reserveExternalMemory.bind(reserve),maxFrameBytes:budget.maxBufferBytes,maxPacketBytes:budget.maxBufferBytes,signal,sampleAspectRatio})).data;
 };
 if(muxer==='image2'&&plannedFrames===0n)return [];
 await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
 signal.throwIfAborted();
 const opened2=await context.filesystem.openWrite(output.url,{overwrite});
 const destination:Destination={write:opened2.write.bind(opened2),commit:opened2.commit.bind(opened2),abort:opened2.abort.bind(opened2)};
 const write=async(data:Uint8Array)=>{for(let offset=0;offset<data.length;offset+=budget.maxBufferBytes){signal.throwIfAborted();await destination.write(data.subarray(offset,offset+budget.maxBufferBytes));}};
 try{
  if(muxer==='image2'||muxer==='image2pipe'){
   let last:{data:Uint8Array;pts:bigint}|null=null;
   await run(async(data,pts)=>{
    if(muxer==='image2'){last={data,pts};return;}
    await write(await encodeImage(data,pts));
   },scale);
   if(last){const image:{data:Uint8Array;pts:bigint}=last;await write(await encodeImage(image.data,image.pts));}
   signal.throwIfAborted();await destination.commit();
   return [output.url];
  }
 }catch(error){
  try{await destination.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'showspectrum output and abort failed');}
  if(error instanceof VideoSourceError)filterFailure(error);
  throw error;
 }
 const packets=async function*(){
  const queue:{data:Uint8Array;pts:bigint;duration:bigint}[]=[];let done=false,failure:unknown=null;const signals:{wake:(()=>void)|null;drained:(()=>void)|null}={wake:null,drained:null};
  const limit=Math.max(2,budget.maxPendingPackets);
  const producer=run(async(data,pts,duration)=>{
   if(failure!==null)throw failure;
   queue.push({data,pts,duration});signals.wake?.();signals.wake=null;
   while(queue.length>=limit&&failure===null)await new Promise<void>(resolve=>{signals.drained=resolve;});
  },scale).then(()=>{done=true;signals.wake?.();signals.wake=null;},error=>{failure=error;done=true;signals.wake?.();signals.wake=null;});
  try{
   for(;;){
    const item=queue.shift();
    if(item){signals.drained?.();signals.drained=null;yield {streamIndex:0,data:item.data,pts:item.pts,dts:item.pts,duration:item.duration,timeBase:clock.timeBase,flags:1};continue;}
    if(failure!==null)throw failure;
    if(done)break;
    await new Promise<void>(resolve=>{signals.wake=resolve;});
   }
  }finally{if(failure===null&&!done){failure=new Error('showspectrum output stopped');signals.drained?.();}await producer;}
 };
 try{
  await writeVideoListing(destination,muxer as 'rawvideo'|'framecrc'|'framemd5',packets(),{width,height,timeBase:{num:Number(clock.timeBase.num),den:Number(clock.timeBase.den)},sampleAspectRatio:{num:1,den:1},bitexact,algorithm:muxer==='framemd5'?resolveHashAlgorithm('framemd5',[]):null,maxWriteBytes:budget.maxBufferBytes,signal});
 }catch(error){if(error instanceof VideoSourceError)filterFailure(error);throw error;}
 return [output.url];
}
