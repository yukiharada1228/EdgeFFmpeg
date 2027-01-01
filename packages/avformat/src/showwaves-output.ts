// SPDX-License-Identifier: LGPL-2.1-or-later
// showwaves/showwavespic in a -filter_complex (or -lavfi) graph fed by one WAV, raw PCM or FLAC input. The fftools stages
// follow pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8): fftools/ffmpeg_filter.c input binding
// ("Cannot find an unused audio input stream"), the auto-inserted s16 conversion in front of the filter,
// the encoder format negotiation (rgba unless the target is gray alone, then the auto-inserted scaler), choose_out_timebase,
// video_sync_process (cfr for rawvideo and image2, vfr for framecrc/framemd5, from ffmpeg_mux_init.c's fps_mode selection),
// -frames:v, and the rawvideo/framecrc/framemd5/image2/image2pipe muxers. See ../../avfilter/NOTICE-SHOWWAVES.
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {configureShowWaves,createShowWaves,createShowWavesPicture,FilterTopologyError,filterTopologyNames,isShowWavesFilter,parseFilterTopology,parseShowWaves,VideoSourceError} from '@edge-ffmpeg/avfilter';
import type {FilterToken,ShowWavesConfiguration,ShowWavesFrame,ShowWavesPixelFormat} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {AudioFrameData,ExpressionNumericProfile,VideoFrameData} from '@edge-ffmpeg/avutil';
import {encodeBmp,encodePng} from '@edge-ffmpeg/avcodec';
import {resolveHashAlgorithm} from '@edge-ffmpeg/containers';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import {canConvertPixelFormat,convertVideoFrame,createPixelDitherState,pixelConversionStateBytes,UnstablePixelReferenceError} from '@edge-ffmpeg/swscale';
import type {PixelArithmetic,PixelDitherState} from '@edge-ffmpeg/swscale';
import {assertOutputPolicy} from './output-policy.js';
import {parseVideoOutputPixelFormat} from './video-output/pixel-format.js';
import {videoFilterThreads,complexFilterThreadCount} from './video-filter-thread-options.js';
import {rawVideoOutputClock} from './video-output/output-clock.js';
import {createVideoEncoderSync} from './video-output/sync.js';
import type {VideoSyncMode} from './video-output/sync.js';
import {writeVideoListing} from './video-source-output.js';
import {gifDitheredFormats} from './gif-output.js';
import type {Destination} from './video-source-output.js';
import {frameSource,openAudioGraphInput,parseAudioGraphInputFile} from './complex-audio.js';
import type {OpenedInput} from './complex-audio.js';
import type {FlacBackendConfiguration} from './flac-decode.js';
import type {PngBackendConfiguration} from './png-options.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const invalid=(message:string):never=>{throw new ExecutionError('invalid-arguments',message,{exitCode:234});};
const graphOption=(name:string)=>name==='-filter_complex'||name==='-lavfi';
const namesShowWaves=(description:string|null)=>{if(description===null)return false;try{return filterTopologyNames(description).some(isShowWavesFilter);}catch{return false;}};
/** True when a -filter_complex/-lavfi graph names showwaves or showwavespic: this path owns the command and refuses everything else. */
export function wantsShowWavesGraph(command:ParsedCommand):boolean {
 return command.global.some(option=>graphOption(option.name)&&namesShowWaves(option.value));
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
/** The encoder format Native converts the rgba picture to when rgba is not accepted (bmp picks bgra). */
const rgbaFallback:Readonly<Record<Exclude<Codec,'rawvideo'>,string>>={png:'rgba',bmp:'bgra'};
export interface ShowWavesBackendOptions {
 readonly pixelArithmetic:PixelArithmetic;readonly numericProfile:ExpressionNumericProfile;
 readonly png?:PngBackendConfiguration|undefined;readonly flac:FlacBackendConfiguration|null;
}
/** Interleaved s16 samples of one decoded frame: s16 as is, integer formats exactly, floats through the scalar conversion. */
function s16Samples(frame:{readonly format:string;readonly channels:number;readonly sampleRate:number;readonly samples:number;readonly planes:readonly Uint8Array[]},maxFrameBytes:number,signal:AbortSignal):Int16Array {
 let planes=frame.planes;
 if(frame.format!=='s16'){
  const data:AudioFrameData={sampleRate:frame.sampleRate,channels:frame.channels,channelLayout:'',sampleFormat:frame.format,samples:frame.samples,planes:[...frame.planes],pts:null};
  planes=convertAudioFrame(data,'s16',{maxFrameBytes,signal}).planes;
 }
 const plane=planes[0]!,view=new DataView(plane.buffer,plane.byteOffset,plane.byteLength),out=new Int16Array(frame.samples*frame.channels);
 for(let i=0;i<out.length;i++)out[i]=view.getInt16(i*2,true);
 return out;
}
/**
 * One showwaves or showwavespic node in -filter_complex, fed by the single audio stream of one WAV/raw PCM/FLAC input, encoded
 * with rawvideo (rawvideo, framecrc, framemd5), png or bmp (image2, image2pipe). A planning pass runs the whole graph before any
 * output is opened, so every refusal and the output frame count are known first.
 */
export async function executeShowWavesGraph(command:ParsedCommand,context:BackendContext,options:ShowWavesBackendOptions):Promise<readonly string[]> {
 let description:string|null=null,overwrite=false,noOverwrite=false,scalar=false,arithmetic=options.pixelArithmetic;
 const numericProfile=options.numericProfile;
 for(const option of command.global){
  if(graphOption(option.name)){if(description!==null)unsupported('Only one -filter_complex graph is implemented with showwaves');description=option.value;}
  else if(option.name==='-y')overwrite=true;
  else if(option.name==='-n')noOverwrite=true;
  else if(option.name==='-cpuflags'){if(option.value!=='0')unsupported('Only -cpuflags 0 is implemented with showwaves');scalar=true;arithmetic='scalar';}
  else if(option.name==='-filter_threads')videoFilterThreads(command.global,numericProfile);
  else if(option.name==='-filter_complex_threads')complexFilterThreadCount(command.global,numericProfile);
  else if(!['-hide_banner','-xerror','-noxerror'].includes(option.name))unsupported(`Unsupported global option with showwaves: ${option.name}`);
 }
 for(const file of [...command.inputs,...command.outputs])for(const option of file.options)if(['-af','-vf','-filter','-filter:a','-filter:v'].includes(option.name))unsupported('Simple filtergraphs beside a showwaves -filter_complex graph are not implemented');
 // Graph: one showwaves/showwavespic node, one audio input pad, one video output pad.
 let graph;
 try{
  graph=parseFilterTopology<FilterToken>(description??'',token=>{
   if(isShowWavesFilter(token.name))return {inputs:1,outputs:1,inputTypes:['audio'],outputTypes:['video'],configuration:token};
   throw new ExecutionError('unsupported-filter',`Filters before, after or beside showwaves/showwavespic are not implemented: ${token.name}`);
  });
 }catch(error){
  if(error instanceof FilterTopologyError)throw new ExecutionError('unsupported-filter',`Unsupported showwaves graph: ${error.message}`);
  throw error;
 }
 if(graph.nodes.length!==1)unsupported('Exactly one showwaves or showwavespic filter per graph is implemented');
 const node=graph.nodes[0]!,name=node.name as 'showwaves'|'showwavespic';
 if(node.instanceName!==null)unsupported('Filter instance names on showwaves are not implemented');
 // fg_create parses the filter (its option errors fail before binding).
 let definition;
 try{definition=parseShowWaves(name,node.configuration.options,numericProfile);}catch(error){return filterFailure(error);}
 if(command.inputs.length!==1)unsupported('showwaves graphs need exactly one input file');
 if(command.outputs.length!==1)unsupported('showwaves graphs need exactly one output file');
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
  else if(option.name==='-update'){if(!['0','1'].includes(option.value??''))unsupported('Only -update 0 or 1 is implemented with showwaves');update=option.value==='1';}
  else if(!['-sn','-dn'].includes(option.name))unsupported(`Unsupported output option with showwaves: ${option.name}`);
 }
 if(!output.url.startsWith('/')||output.url==='/')unsupported('showwaves graphs require absolute virtual output paths');
 if(output.url.replace(/\/{2,}/g,'/')===inputFile.url.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
 const extension=/\.([A-Za-z0-9]+)$/.exec(output.url)?.[1]?.toLowerCase()??null;
 let muxer:Muxer;
 if(format===null){
  if(extension==='png'||extension==='bmp')muxer='image2';
  else return unsupported('showwaves output requires -f rawvideo, framecrc, framemd5, image2 or image2pipe, or a .png/.bmp output name');
 }else if(['rawvideo','framecrc','framemd5','image2','image2pipe'].includes(format))muxer=format as Muxer;
 else return unsupported(`Unsupported showwaves output format: ${format} (implemented: rawvideo, framecrc, framemd5, image2, image2pipe)`);
 if(update&&muxer!=='image2')unsupported('-update is an image2 muxer option');
 if(muxer==='image2'&&/%/.test(output.url))unsupported('image2 filename patterns are not implemented with showwaves; write one image');
 // Output streams: create_streams makes every unlabeled graph output a stream; map_manual binds -map [label]; without -map the
 // muxer's default audio codec also maps the input's audio stream (framecrc/framemd5), which an unlabeled input pad then cannot take.
 const outputPad=graph.outputs[0],inputPad=graph.inputs[0];
 if(graph.outputs.length!==1||!outputPad||graph.inputs.length!==1||!inputPad)unsupported('showwaves graphs need one open input and one open output pad');
 let streams=outputPad!.label===null?1:0;
 for(const value of maps){
  const label=/^\[([^\]]+)\]$/.exec(value);
  if(!label)unsupported(`Only the showwaves graph output can be mapped: ${value}`);
  if(outputPad!.label===null||label![1]!==outputPad!.label||streams>0)invalid(`Output with label '${label![1]}' does not exist in any defined filter graph, or was already used elsewhere.`);
  streams++;
 }
 if(streams===0)invalid('Output file does not contain any stream');
 const inputLabel=inputPad!.label;
 if(inputLabel!==null&&!audioLabel.test(inputLabel)){
  if(/^0:v(?::0)?$/.test(inputLabel))invalid(`Stream specifier ':v' in filtergraph description ${description} matches no streams.`);
  unsupported(`Unsupported showwaves input pad label: [${inputLabel}]`);
 }
 const autoAudio=!maps.length&&!audioDisabled&&(muxer==='framecrc'||muxer==='framemd5');
 if(autoAudio&&inputLabel===null)invalid(`Cannot find an unused audio input stream to feed the unlabeled input pad ${name}:default.`);
 if(autoAudio)unsupported(`The input audio stream that ${muxer} also maps without -map or -an is not implemented with showwaves; add -an or -map`);
 // Encoder.
 let codec:Codec;
 if(codecText==='copy')return invalid('Streamcopy requested for output stream fed from a complex filtergraph. Filtering and streamcopy cannot be used together.');
 if(muxer==='rawvideo'||muxer==='framecrc'||muxer==='framemd5'){if(codecText!==null&&codecText!=='rawvideo')unsupported(`Unsupported showwaves video encoder for ${muxer}: ${codecText}`);codec='rawvideo';}
 else{
  const requested=codecText??(muxer==='image2'?extension:null);
  if(requested!=='png'&&requested!=='bmp')return unsupported(`showwaves ${muxer} output is implemented for the png and bmp encoders (set -c:v)`);
  codec=requested;
 }
 if(codec==='png'&&!options.png?.module)unsupported('PNG codec module is not configured; provide a trusted precompiled module');
 // Pixel format: showwaves offers rgba then gray8. Native keeps rgba whenever the target accepts it, draws gray8 only for a gray
 // target, and otherwise converts the rgba picture with the auto-inserted scaler.
 const request=parseVideoOutputPixelFormat(pixelText);
 const targets=codec==='rawvideo'?null:encoderFormats[codec];
 if(request.pixelFormat!==null&&targets&&!targets.includes(request.pixelFormat))unsupported(`The ${codec} encoder does not take ${request.pixelFormat}; Native picks another format (not implemented)`);
 const target=request.pixelFormat??(codec==='rawvideo'?'rgba':targets!.includes('rgba')?'rgba':rgbaFallback[codec as 'png'|'bmp']);
 const drawn:ShowWavesPixelFormat=target==='gray'?'gray':'rgba';
 const conversion=target!==drawn;
 if(conversion&&request.disableAutoConvert)invalid(`The filters '${name}' and 'format' do not have a common format and automatic conversion is disabled.`);
 // Input and filter configuration.
 const opened:OpenedInput=await openAudioGraphInput(inputFile,context,options.flac,false);
 const stream=opened.stream;
 if(['flt','fltp','dbl','dblp'].includes(stream.format)&&!scalar)unsupported('Floating-point input to showwaves (auto-converted to s16) currently requires -cpuflags 0 to pin scalar rounding arithmetic');
 if(!['u8','u8p','s16','s16p','s32','s32p','flt','fltp','dbl','dblp'].includes(stream.format))unsupported(`showwaves input sample format ${stream.format} is not implemented`);
 let configuration:ShowWavesConfiguration;
 try{configuration=configureShowWaves(definition,{channels:stream.layout.channels,sampleRate:stream.sampleRate},drawn);}catch(error){return filterFailure(error);}
 const budget=context.budget,limits={maxFrameBytes:budget.maxBufferBytes,maxResidentBytes:budget.maxResidentBytes,signal:context.signal};
 const {width,height}=configuration;
 let outputLayout;
 try{outputLayout=pixelLayout(target,width,height);}catch(error){return unsupported(error instanceof Error?error.message:String(error));}
 let stateBytes=0;
 if(conversion){
  if(!canConvertPixelFormat('rgba',target))unsupported(`Conversion of showwaves output from rgba to ${target} is not implemented`);
  try{stateBytes=pixelConversionStateBytes('rgba',target,width,height,arithmetic);}
  catch(error){if(error instanceof UnstablePixelReferenceError)unsupported(error.message);throw error;}
 }
 if(outputLayout.bytes>budget.maxBufferBytes||configuration.frameBytes>budget.maxBufferBytes)throw new ExecutionError('resource-budget',`showwaves pictures of ${width}x${height} exceed the configured buffer budget`);
 const clock=rawVideoOutputClock({mode:muxer==='framecrc'||muxer==='framemd5'?'vfr':'cfr' as VideoSyncMode,sinkFrameRate:configuration.frameRate,filterTimeBase:configuration.timeBase});
 const signal=context.signal;
 /** Runs the decoder, the s16 conversion, the filter, the optional scaler and the encoder sync; emits output pictures in order.
  * The scaler runs on every filter output picture ahead of the sync, as Native's auto-inserted scale filter does, so a carried
  * dither state advances once per filtered picture (not per duplicated or dropped output picture). */
 const run=async(emit:(picture:Uint8Array,pts:bigint,duration:bigint)=>Promise<void>|void,totalSamples:bigint|null,scale?:(picture:Uint8Array,pts:bigint)=>Uint8Array):Promise<bigint>=>{
  const source=frameSource(opened,context),sync=createVideoEncoderSync<Uint8Array>({mode:clock.mode,timeBase:clock.timeBase});
  let samples=0n,written=0n,stop=false;
  const picture=totalSamples!==null&&name==='showwavespic'?createShowWavesPicture(configuration,totalSamples,limits):null;
  const waves=name==='showwaves'?createShowWaves(configuration,limits):null;
  const deliver=async(frames:readonly ShowWavesFrame[])=>{
   for(const frame of frames){
    for(const runOut of sync.push({payload:scale?scale(frame.data,frame.pts):frame.data,pts:{value:frame.pts,timeBase:configuration.timeBase},duration:frame.duration})){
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
    samples+=BigInt(frame.samples);
    if(totalSamples===null&&name==='showwavespic')continue;
    const data=s16Samples(frame,budget.maxBufferBytes,signal);
    if(picture)picture.push(data);
    else if(waves){await deliver(waves.push(data));if(stop)break;}
   }
   if(!stop){
    if(picture){const frame=picture.finish();if(frame)await deliver([frame]);}
    else if(waves)await deliver(waves.finish());
    if(!stop&&(totalSamples!==null||name==='showwaves'))for(const runOut of sync.finish())for(let copy=0n;copy<runOut.count;copy++){if(maxFrames!==null&&written>=maxFrames)break;await emit(runOut.payload,runOut.firstPts+copy,runOut.duration);written++;}
   }
  }finally{await source.close?.();sync.dispose();}
  return samples;
 };
 // Planning pass: the sample count (showwavespic draws columns of total/w samples) and the output picture count.
 let totalSamples:bigint|null=null,plannedFrames=0n;
 try{
  if(name==='showwavespic')totalSamples=await run(()=>undefined,null);
  await run(()=>{plannedFrames++;},totalSamples);
 }catch(error){return filterFailure(error);}
 if(muxer==='image2'&&plannedFrames>1n&&!update)unsupported(`image2 output of ${plannedFrames} pictures to one file name is not implemented (Native fails after the first image); use -frames:v 1 or -update 1`);
 // Output.
 const sampleAspectRatio={num:1n,den:1n};
 const reserve=new ResourceContext(budget,signal);
 // libswscale keeps the error-diffusion state of the dithered low-colour targets across pictures (one SwsContext per run), as
 // raw-video.ts and video-source-output.ts do; a fresh state per picture diverges from Native from the second picture on.
 let ditherState:PixelDitherState|undefined;
 const toTarget=(data:Uint8Array,pts:bigint):VideoFrameData=>{
  const layout=pixelLayout(drawn,width,height);
  const view:VideoFrameData={width,height,pixelFormat:drawn,planes:[data],linesizes:[layout.planes[0]!.rowBytes],pts:{value:pts,timeBase:configuration.timeBase},metadata:{}};
  if(!conversion)return view;
  if(gifDitheredFormats.includes(target))ditherState??=createPixelDitherState(width,{maxStateBytes:Math.max(1,stateBytes)});
  return convertVideoFrame(view,target,{maxFrameBytes:budget.maxBufferBytes,maxStateBytes:Math.max(1,stateBytes),arithmetic,signal,...(ditherState?{ditherState}:{})});
 };
 const tight=(frame:VideoFrameData):Uint8Array=>{
  if(frame.planes.length===1&&frame.linesizes[0]===outputLayout.planes[0]!.rowBytes&&frame.planes[0]!.length===outputLayout.bytes)return frame.planes[0]!;
  const data=new Uint8Array(outputLayout.bytes);
  for(const [index,plane]of outputLayout.planes.entries()){const storage=frame.planes[index]!,stride=frame.linesizes[index]!;for(let row=0;row<plane.height;row++)data.set(storage.subarray(row*stride,row*stride+plane.rowBytes),plane.offset+row*plane.rowBytes);}
  return data;
 };
 const scale=(data:Uint8Array,pts:bigint):Uint8Array=>tight(toTarget(data,pts));
 /** Encodes one picture already in the target format and tightly packed (outputLayout). */
 const encodeImage=async(packed:Uint8Array,pts:bigint):Promise<Uint8Array>=>{
  // One plane per layout plane (pal8 carries its palette as a second plane).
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
   },totalSamples,scale);
   if(last){const image:{data:Uint8Array;pts:bigint}=last;await write(await encodeImage(image.data,image.pts));}
   signal.throwIfAborted();await destination.commit();
   return [output.url];
  }
 }catch(error){
  try{await destination.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'showwaves output and abort failed');}
  if(error instanceof VideoSourceError)filterFailure(error);
  throw error;
 }
 // rawvideo, framecrc, framemd5: one rawvideo packet per output picture.
 const packets=async function*(){
  const queue:{data:Uint8Array;pts:bigint;duration:bigint}[]=[];let done=false,failure:unknown=null;const signals:{wake:(()=>void)|null;drained:(()=>void)|null}={wake:null,drained:null};
  const limit=Math.max(2,budget.maxPendingPackets);
  const producer=run(async(data,pts,duration)=>{
   if(failure!==null)throw failure;
   queue.push({data,pts,duration});signals.wake?.();signals.wake=null;
   while(queue.length>=limit&&failure===null)await new Promise<void>(resolve=>{signals.drained=resolve;});
  },totalSamples,scale).then(()=>{done=true;signals.wake?.();signals.wake=null;},error=>{failure=error;done=true;signals.wake?.();signals.wake=null;});
  try{
   for(;;){
    const item=queue.shift();
    if(item){signals.drained?.();signals.drained=null;yield {streamIndex:0,data:item.data,pts:item.pts,dts:item.pts,duration:item.duration,timeBase:clock.timeBase,flags:1};continue;}
    if(failure!==null)throw failure;
    if(done)break;
    await new Promise<void>(resolve=>{signals.wake=resolve;});
   }
  }finally{if(failure===null&&!done){failure=new Error('showwaves output stopped');signals.drained?.();}await producer;}
 };
 try{
  await writeVideoListing(destination,muxer as 'rawvideo'|'framecrc'|'framemd5',packets(),{width,height,timeBase:{num:Number(clock.timeBase.num),den:Number(clock.timeBase.den)},sampleAspectRatio:{num:1,den:1},bitexact,algorithm:muxer==='framemd5'?resolveHashAlgorithm('framemd5',[]):null,maxWriteBytes:budget.maxBufferBytes,signal});
 }catch(error){if(error instanceof VideoSourceError)filterFailure(error);throw error;}
 return [output.url];
}
