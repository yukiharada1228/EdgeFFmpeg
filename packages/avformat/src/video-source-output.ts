// SPDX-License-Identifier: LGPL-2.1-or-later
// Video source filters (color, nullsrc, testsrc, rgbtestsrc, smptebars, smptehdbars, pal75bars, pal100bars) read through the lavfi input device (libavdevice/lavfi.c:
// a buffersink accepting every format, WRAPPED_AVFRAME packets) or a zero-input -filter_complex graph, with the fftools
// output stages adapted from pinned FFmpeg fftools/ffmpeg_filter.c (configure_output_video_filter: the encoder format
// negotiation and insert_trim), fftools/ffmpeg_enc.c (check_recording_time) and fftools/ffmpeg_mux_init.c (map_manual,
// -t/-to), and the framecrc/framemd5/framehash headers of libavformat/framehash.c. See ../../avfilter/NOTICE-VIDEO-SOURCES.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {FilterTopologyError,filterTopologyNames,isVideoSource,parseFilterTopology,parseVideoSource,resolveVideoFilter,unportedVideoSourceNames,videoSourceFilterNames,videoSourceNames,videoSourcePictureBytes,VideoSourceError} from '@edge-ffmpeg/avfilter';
import type {FilterToken,VideoSourceDefinition} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,MediaPacket,PixelLayout,VideoFrameData} from '@edge-ffmpeg/avutil';
import {canConvertPixelFormat,convertVideoFrame,createPixelDitherState,pixelConversionStateBytes,UnstablePixelReferenceError} from '@edge-ffmpeg/swscale';
import type {PixelDitherState} from '@edge-ffmpeg/swscale';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {frameCrcChecksum,frameHashListing,muxHash,muxerSoftware,resolveHashAlgorithm} from '@edge-ffmpeg/containers';
import type {ContainerOption} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {timeOptions,setTimeOption,resolveDuration} from './time-range.js';
import {parseVideoOutputPixelFormat} from './video-output/pixel-format.js';
import {videoFilterThreads,complexFilterThreadCount} from './video-filter-thread-options.js';
import {videoSampleAspect} from './video-output/aspect.js';
import {claimGifOutput,gifDitheredFormats,gifEncoderPixelFormat,GifOutputWriter} from './gif-output.js';
import {claimMpegVideoOutput,mpegVideoPixelFormat,writeMpegVideo} from './mpeg-video-output.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const graphOption=(name:string)=>name==='-filter_complex'||name==='-lavfi';
const lastFormat=(options:readonly {readonly name:string;readonly value:string|null}[])=>options.filter(option=>option.name==='-f').at(-1)?.value;
const namesVideoSource=(description:string)=>{
 let names:readonly string[];
 try{names=filterTopologyNames(description);}catch{return false;}
 return names.some(name=>isVideoSource(name)||unportedVideoSourceNames.includes(name)||videoSourceNames.includes(name));
};
/**
 * True when the request belongs to this path: one -f lavfi input whose graph names a video source filter, or no input file and
 * a -filter_complex graph naming one.
 */
export function wantsVideoSourceGraph(command:ParsedCommand):boolean {
 const lavfi=command.inputs.filter(file=>lastFormat(file.options)==='lavfi');
 if(lavfi.length)return lavfi.some(file=>namesVideoSource(file.url));
 if(command.inputs.length!==0)return false;
 const description=command.global.find(option=>graphOption(option.name))?.value;
 return typeof description==='string'&&namesVideoSource(description);
}
function sourceFailure(error:unknown):never {
 if(error instanceof VideoSourceError)throw new ExecutionError(error.status===null?'unsupported-filter':'invalid-arguments',error.message,error.status===null?{}:{exitCode:error.status});
 throw error;
}
const codecOptions=new Set(['-c','-codec','-c:v','-codec:v','-c:v:0','-codec:v:0','-c:0','-codec:0','-vcodec']);
const frameOptions=new Set(['-frames','-frames:v','-frames:v:0','-frames:0','-vframes']);
const pixelOptions=new Set(['-pix_fmt','-pix_fmt:v','-pix_fmt:v:0','-pix_fmt:0']);
const lavfiMaps=new Set(['0','0:0','0:v','0:v:0']);
/** Stream specifiers of input 0 that match nothing in a one-video-stream lavfi input (opt_map: "matches no streams", EINVAL). */
const emptyLavfiMap=/^0:(?:[asdt](?::\d+)?|[1-9]\d*|v:[1-9]\d*)$/;
const invalid=(message:string):never=>{throw new ExecutionError('invalid-arguments',message,{exitCode:234});};
type OutputFormat='rawvideo'|'framecrc'|'framemd5'|'framehash'|'md5'|'null';
const outputFormats:readonly OutputFormat[]=['rawvideo','framecrc','framemd5','framehash','md5','null'];
/**
 * Frames the fftools output stages keep from a constant-rate source with pts = 0, 1, 2, ... in timeBase: insert_trim's trim
 * (durationi rescaled to the link time base with rounding; a zero result disables it), check_recording_time
 * (av_compare_ts(pts, tb, recording_time, AV_TIME_BASE_Q) >= 0 stops) and -frames.
 */
export function videoSourceOutputFrames(sourceFrames:bigint|null,timeBase:{readonly num:number;readonly den:number},recordingUs:bigint|null,maxFrames:bigint|null):bigint|null {
 let frames=sourceFrames;
 const limit=(value:bigint)=>{if(frames===null||value<frames)frames=value;};
 if(recordingUs!==null){
  const num=BigInt(timeBase.num),den=BigInt(timeBase.den),scale=num*1000000n;
  // trim: av_rescale_q(duration, AV_TIME_BASE_Q, tb), AV_ROUND_NEAR_INF on a non-negative value.
  const durationTb=(recordingUs*den+scale/2n)/scale;
  if(durationTb>0n)limit(durationTb);
  // check_recording_time: the first pts with pts*num/den >= recording/1e6 ends the stream.
  limit(recordingUs<=0n?0n:(recordingUs*den+scale-1n)/scale);
 }
 if(maxFrames!==null)limit(maxFrames);
 return frames;
}
export interface Destination {write(data:Uint8Array):Promise<void>;commit():Promise<void>;abort(error?:unknown):Promise<void>}
/**
 * One video source filter, read through -f lavfi or a zero-input -filter_complex graph, encoded with rawvideo and written to one
 * rawvideo, framecrc, framemd5, framehash, md5 or null output. A planning pass fixes the frame count and every refusal before the
 * output opens.
 */
export async function executeVideoSourceGraph(command:ParsedCommand,context:BackendContext,pixelArithmetic:PixelArithmetic,numericProfile:ExpressionNumericProfile):Promise<readonly string[]> {
 let description:string|null=null,overwrite=false,noOverwrite=false;
 const lavfi=command.inputs.length>0;
 if(lavfi){
  if(command.inputs.length!==1)unsupported('Exactly one -f lavfi input is implemented for video source filters');
  const input=command.inputs[0]!;
  for(const option of input.options)if(!(option.name==='-f'&&option.value==='lavfi'))unsupported(`Unsupported input option for lavfi video sources: ${option.name}`);
  description=input.url;
 }
 for(const option of command.global){
  if(graphOption(option.name)){
   if(lavfi)unsupported('-filter_complex beside a -f lavfi video source input is not implemented');
   if(description!==null)unsupported('Multiple complex graphs are not implemented');
   description=option.value;
  }
  else if(option.name==='-y')overwrite=true;
  else if(option.name==='-n')noOverwrite=true;
  else if(option.name==='-cpuflags'&&option.value==='0')pixelArithmetic='scalar';
  else if(option.name==='-filter_threads')videoFilterThreads(command.global,numericProfile);
  else if(option.name==='-filter_complex_threads')complexFilterThreadCount(command.global,numericProfile);
  else if(!['-hide_banner','-xerror','-noxerror'].includes(option.name))unsupported(`Unsupported global option for video source graphs: ${option.name}`);
 }
 const where=lavfi?'the lavfi input graph':'-filter_complex';
 // Graph: exactly one node, a ported video source, with one external output.
 let graph;
 try{
  graph=parseFilterTopology<FilterToken>(description!,token=>{
   if(isVideoSource(token.name))return {inputs:0,outputs:1,outputTypes:['video'],configuration:token};
   if(unportedVideoSourceNames.includes(token.name)||videoSourceNames.includes(token.name))throw new ExecutionError('unsupported-filter',`Video source filter ${token.name} is not implemented (implemented: ${videoSourceFilterNames.join(', ')})`);
   // In -filter_complex a known filter's pad count is resolved so that Native's binding errors (EINVAL) are reported with its
   // status; running the chained filter is still refused below.
   if(!lavfi){let pads;try{pads=resolveVideoFilter(token);}catch{pads=null;}if(pads)return {inputs:pads.inputs,outputs:pads.outputs,...(pads.inputTypes?{inputTypes:pads.inputTypes}:{}),...(pads.outputTypes?{outputTypes:pads.outputTypes}:{}),configuration:token};}
   throw new ExecutionError('unsupported-filter',`Filters after or beside a video source in ${where} are not implemented: ${token.name}`);
  });
 }catch(error){
  if(error instanceof FilterTopologyError)throw new ExecutionError('unsupported-filter',`Unsupported video source graph: ${error.message}`);
  throw error;
 }
 if(lavfi&&(graph.nodes.length!==1||graph.outputs.length!==1))unsupported(`Exactly one video source filter in ${where} is implemented`);
 if(graph.inputs.length)unsupported(`Filters with unconnected inputs in ${where} are not implemented`);
 // fg_create parses every filter of the graph before any output is opened.
 const sources:VideoSourceDefinition[]=[];
 for(const node of graph.nodes)if(isVideoSource(node.name)){try{sources.push(parseVideoSource(node.configuration.name,node.configuration.options,numericProfile));}catch(error){sourceFailure(error);}}
 const node=graph.nodes[0]!,label=graph.outputs[0]?.label??null;
 if(lavfi&&label!==null&&label!=='out0')unsupported(`lavfi output pad labels other than out0 are not implemented: ${label}`);
 if(command.outputs.length!==1)unsupported('Video source graphs require exactly one output file');
 const output=command.outputs[0]!;
 const time=timeOptions();
 let codec='rawvideo',format:string|null=null,maxFrames:bigint|null=null,bitexact=false,videoDisabled=false,pixelText:string|null=null;
 const maps:string[]=[];
 const hashOptions:ContainerOption[]=[];
 for(const option of output.options){
  if(setTimeOption(time,option.name,option.value))continue;
  if(codecOptions.has(option.name))codec=option.value??'';
  else if(frameOptions.has(option.name)){try{maxFrames=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
  else if(option.name==='-f')format=option.value;
  else if(pixelOptions.has(option.name))pixelText=option.value;
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(option.name==='-map')maps.push(option.value??'');
  else if(option.name==='-hash')hashOptions.push({name:option.name,value:option.value});
  else if(option.name==='-vn')videoDisabled=true;
  else if(!['-an','-sn','-dn'].includes(option.name))unsupported(`Unsupported output option for video source graphs: ${option.name}`);
 }
 const gif=claimGifOutput(context,output.url),mpeg=gif?null:claimMpegVideoOutput(context,output.url);
 if(lavfi){
  // opt_map rejects a file index or specifier matching nothing while parsing options; map_manual and map_auto_video then skip
  // the video stream under -vn, leaving no stream (EINVAL).
  for(const value of maps){
   const index=/^(\d+)(?::|$)/.exec(value);
   if(index&&index[1]!=='0')invalid(`Invalid input file index: ${index[1]}.`);
   if(emptyLavfiMap.test(value))invalid("Stream map '' matches no streams.");
  }
  if(videoDisabled)invalid('Output file does not contain any stream');
  for(const value of maps)if(!lavfiMaps.has(value))unsupported(`Unsupported -map value for a lavfi video source: ${value}`);
  if(maps.length>1)unsupported('One mapped video source stream per output is implemented');
 }else{
  // create_streams: every unlabeled graph output becomes a stream (-vn does not apply to filter outputs); map_manual then binds
  // each [label] to an unused labeled output; fg_finalise_bindings rejects labeled outputs left unbound.
  for(const value of maps)if(!/^\[[^\]]+\]$/.test(value))invalid(`Invalid -map value for a video source graph without input files: ${value}`);
  const bound=new Set<number>();let streams=graph.outputs.filter(pad=>pad.label===null).length;
  for(const value of maps){
   const wanted=value.slice(1,-1),at=graph.outputs.findIndex((pad,index)=>pad.label===wanted&&!bound.has(index));
   if(at<0)invalid(`Output with label '${wanted}' does not exist in any defined filter graph, or was already used elsewhere.`);
   bound.add(at);streams++;
  }
  if(streams===0)invalid('Output file does not contain any stream');
  for(const [index,pad]of graph.outputs.entries())if(pad.label!==null&&!bound.has(index)){
   const owner=graph.nodes[pad.node]!;
   invalid(`Filter '${owner.outputs>1?owner.name:`${owner.name}:default`}' has output ${index} (${pad.label}) unconnected`);
  }
  if(graph.nodes.length!==1)unsupported(`Filters after or beside a video source in ${where} are not implemented: ${graph.nodes.filter(node=>!isVideoSource(node.name)).map(node=>node.name).join(', ')||'multiple sources'}`);
  if(streams>1)unsupported('One mapped video source stream per output is implemented');
 }
 if(node.instanceName!==null)unsupported('Filter instance names on video sources are not implemented');
 const source=sources[0]!;
 // -filter_complex negotiates the source against the encoder's formats; only testsrc (rgb24 only) reaches the same
 // auto-inserted scaler as the lavfi output graph. Other sources pick a different format there (gray for color).
 if(gif&&!lavfi&&source.name!=='testsrc')unsupported(`GIF output from ${source.name} in -filter_complex is not implemented (native negotiates the source directly against the gif formats); use -f lavfi`);
 if(mpeg&&!lavfi&&source.name!=='testsrc')unsupported(`${mpeg.codec} output from ${source.name} in -filter_complex is not implemented (native negotiates the source directly against the encoder formats); use -f lavfi`);
 if(format===null||!outputFormats.includes(format as OutputFormat))return unsupported(`Video source output requires -f ${outputFormats.join(', ')}`);
 const muxer=format as OutputFormat;
 if(hashOptions.length&&!['framemd5','framehash','md5'].includes(muxer))unsupported('Unsupported output option: -hash');
 const algorithm=muxer==='framemd5'||muxer==='framehash'||muxer==='md5'?resolveHashAlgorithm(muxer,hashOptions):null;
 if(codec==='copy'){
  if(lavfi)unsupported('Stream copy of lavfi wrapped_avframe packets is not implemented');
  throw new ExecutionError('invalid-arguments','Streamcopy requested for output stream fed from a complex filtergraph. Filtering and streamcopy cannot be used together.',{exitCode:234});
 }
 if(codec!=='rawvideo')unsupported(`Unsupported video encoder for video source graphs: ${codec}`);
 if(muxer!=='null'&&(!output.url.startsWith('/')||output.url==='/'))unsupported('Video source graphs require an absolute virtual output path');
 // ffmpeg_mux_init.c: -t wins over -to; -to at or before -ss aborts with EINVAL.
 if(time.duration===null&&time.stop!==null&&time.stop<=time.seek)throw new ExecutionError('invalid-arguments','-to value smaller than -ss; aborting.',{exitCode:234});
 if(output.options.some(option=>option.name==='-ss'))unsupported('Output -ss on video source graphs is not implemented');
 const recording=resolveDuration(time);
 // Pixel format: the source negotiates directly against the encoder's (or -pix_fmt's) formats in -filter_complex; through lavfi
 // the device sink takes the source's first format and the output graph converts to -pix_fmt with swscale.
 const request=parseVideoOutputPixelFormat(pixelText);
 const requested=request.pixelFormat;
 let sourceFormat=source.defaultFormat;
 // A leading + disables the inserted converters: the format must be the one the source link negotiates (Native EINVAL otherwise).
 if(request.disableAutoConvert&&requested!==null&&(lavfi?requested!==sourceFormat:source.nativeFormats!==null&&!source.nativeFormats.includes(requested)))
  throw new ExecutionError('invalid-arguments',`The filters '${source.name}' and 'format' do not have a common format and automatic conversion is disabled.`,{exitCode:234});
 if(!lavfi&&requested!==null&&!gif&&!mpeg){
  if(source.nativeFormats!==null&&!source.nativeFormats.includes(requested))unsupported(`${source.name} does not offer ${requested}; the scale filter Native inserts after the source in -filter_complex is not implemented`);
  if(!source.formats.includes(requested))unsupported(`${source.name} output in pixel format ${requested} is not implemented (implemented: ${source.formats.join(', ')})`);
  sourceFormat=requested;
 }
 const outputFormat=gif?gifEncoderPixelFormat(gif,sourceFormat):mpeg?mpegVideoPixelFormat(mpeg,requested??sourceFormat):requested??sourceFormat,conversion=outputFormat!==sourceFormat;
 let sourceLayout:PixelLayout|null=null,outputLayout:PixelLayout|null=null,sourceBytes:number;
 try{
  // Formats only the bar sources draw (yuv440p, yuv410p, yuv411p) have no shared wire layout; they are only ever written as drawn.
  const drawnBytes=conversion?null:videoSourcePictureBytes(sourceFormat,source.width,source.height);
  if(drawnBytes!==null)sourceBytes=drawnBytes;
  else{sourceLayout=pixelLayout(sourceFormat,source.width,source.height);outputLayout=pixelLayout(outputFormat,source.width,source.height);sourceBytes=sourceLayout.bytes;}
 }
 catch(error){return unsupported(error instanceof Error?error.message:String(error));}
 const outputBytes=conversion?outputLayout!.bytes:sourceBytes;
 let stateBytes=0;
 if(conversion){
  if(!canConvertPixelFormat(sourceFormat,outputFormat))unsupported(`Conversion of ${source.name} output from ${sourceFormat} to ${outputFormat} is not implemented`);
  try{stateBytes=pixelConversionStateBytes(sourceFormat,outputFormat,source.width,source.height,pixelArithmetic);}
  catch(error){if(error instanceof UnstablePixelReferenceError)unsupported(error.message);throw error;}
 }
 const frames=videoSourceOutputFrames(source.frameCount,source.timeBase,recording,maxFrames);
 if(frames===null)unsupported(`${source.name} without a duration needs an output -t, -to or -frames limit: Native would run without end`);
 const budget=context.budget;
 if(sourceBytes>budget.maxBufferBytes||outputBytes>budget.maxBufferBytes)throw new ExecutionError('resource-budget',`${source.name} frames of ${source.width}x${source.height} exceed the configured buffer budget`);
 const resident=BigInt(stateBytes)+3n*BigInt(sourceBytes)+(conversion?2n*BigInt(outputBytes):0n)+1024n;
 if(resident>BigInt(budget.maxResidentBytes))throw new ExecutionError('resource-budget',`${source.name} frame buffers exceed the configured payload budget`);
 // Draw-once sources draw here, so a refused geometry fails before the output opens.
 const render=(()=>{try{return source.renderer(sourceFormat);}catch(error){return sourceFailure(error);}})();
 // avcodec_open2's av_image_check_sar: the rawvideo encoder resets a SAR whose scaled dimension truncates to zero to 0/1.
 const checkedSar=videoSampleAspect(undefined,source.width,source.height,false,{num:BigInt(source.sampleAspectRatio.num),den:BigInt(source.sampleAspectRatio.den)});
 const sampleAspectRatio={num:Number(checkedSar.num),den:Number(checkedSar.den)};
 const gifWriter=gif?new GifOutputWriter(gif,{width:source.width,height:source.height,pixelFormat:outputFormat,sampleAspectRatio:checkedSar}):null;
 if(gifWriter){gifWriter.assertBudget(budget,Number(resident));if(frames===0n)gifWriter.finish();}
 if(muxer!=='null')await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
 context.signal.throwIfAborted();
 const signal=context.signal,timeBase={num:BigInt(source.timeBase.num),den:BigInt(source.timeBase.den)};
 const layouts=conversion?{from:sourceLayout!,to:outputLayout!}:null;
 async function* packets():AsyncIterable<MediaPacket> {
  let picture:Uint8Array|null=null,encoded:Uint8Array|null=null;
  // One output scaler converts every frame: low-color error diffusion carries its rows from frame to frame.
  const ditherState:PixelDitherState|undefined=conversion&&gifDitheredFormats.includes(outputFormat)?createPixelDitherState(source.width,{maxStateBytes:Math.max(stateBytes,1)}):undefined;
  for(let index=0n;index<frames!;index++){
   signal.throwIfAborted();
   if(!source.drawOnce||!picture){picture=new Uint8Array(sourceBytes);render(index,picture);encoded=null;}
   if(!encoded||!source.drawOnce||ditherState){
    if(layouts){
     const sourceLayout=layouts.from,outputLayout=layouts.to;
     const view:VideoFrameData={width:source.width,height:source.height,pixelFormat:sourceLayout.pixelFormat,planes:sourceLayout.planes.map(plane=>picture!.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:sourceLayout.planes.map(plane=>plane.rowBytes),pts:{value:index,timeBase},metadata:{}};
     const converted=convertVideoFrame(view,outputFormat,{maxFrameBytes:budget.maxBufferBytes,maxStateBytes:stateBytes,arithmetic:pixelArithmetic,signal,...(ditherState?{ditherState}:{})});
     const data=new Uint8Array(outputLayout.bytes);
     for(const [planeIndex,plane]of outputLayout.planes.entries()){const storage=converted.planes[planeIndex]!,stride=converted.linesizes[planeIndex]!;for(let row=0;row<plane.height;row++)data.set(storage.subarray(row*stride,row*stride+plane.rowBytes),plane.offset+row*plane.rowBytes);}
     encoded=data;
    }else encoded=picture;
   }
   yield {streamIndex:0,data:encoded,pts:index,dts:index,duration:1n,timeBase,flags:1};
  }
 }
 // The bars sources negotiate AVCOL_SPC_BT470BG (see barsColorSpace), which the encoder inherits from the frames.
 if(mpeg)return writeMpegVideo(context,mpeg,{width:source.width,height:source.height,pixelFormat:outputFormat,frameRate:{num:BigInt(source.timeBase.den),den:BigInt(source.timeBase.num)},sampleAspectRatio:checkedSar,arithmetic:pixelArithmetic,colorspace:['smptebars','smptehdbars','pal75bars','pal100bars'].includes(source.name)?5:2},packets());
 if(muxer==='null'){for await(const packet of packets())void packet;return [];}
 const opened=await context.filesystem.openWrite(output.url,{overwrite});
 const destination:Destination={write:opened.write.bind(opened),commit:opened.commit.bind(opened),abort:opened.abort.bind(opened)};
 if(gifWriter){await writeGif(destination,gifWriter,packets(),budget.maxBufferBytes,signal);return [output.url];}
 if(muxer==='md5'){await muxHash(destination,'md5',packets(),{maxWriteBytes:budget.maxBufferBytes,signal,algorithm:algorithm!});return [output.url];}
 await writeVideoListing(destination,muxer,packets(),{width:source.width,height:source.height,timeBase:source.timeBase,sampleAspectRatio,bitexact,algorithm,maxWriteBytes:budget.maxBufferBytes,signal});
 return [output.url];
}
/**
 * rawvideo (packet payloads back to back), framecrc (crcenc.c) or framemd5/framehash (hashenc.c, format_version 2) for the one
 * rawvideo stream: ff_framehash_write_header's #software (unless bitexact), #tb, #media_type, #codec_id, #dimensions and #sar.
 */
export async function writeVideoListing(output:Destination,muxer:'rawvideo'|'framecrc'|'framemd5'|'framehash',packets:AsyncIterable<MediaPacket>,options:{readonly width:number;readonly height:number;readonly timeBase:{readonly num:number;readonly den:number};readonly sampleAspectRatio:{readonly num:number;readonly den:number};readonly bitexact:boolean;readonly algorithm:string|null;readonly maxWriteBytes:number;readonly signal:AbortSignal}):Promise<void> {
 const {signal,maxWriteBytes}=options,text=new TextEncoder();
 const write=async(data:Uint8Array)=>{for(let offset=0;offset<data.length;offset+=maxWriteBytes){signal.throwIfAborted();await output.write(data.subarray(offset,offset+maxWriteBytes));signal.throwIfAborted();}};
 try{
  const listing=muxer==='framemd5'||muxer==='framehash'?frameHashListing(options.algorithm!):null;
  if(muxer!=='rawvideo'){
   let header=listing?listing.preamble:'';
   if(!options.bitexact)header+=`#software: ${muxerSoftware('ffmpeg-9.0.2')}\n`;
   header+=`#tb 0: ${options.timeBase.num}/${options.timeBase.den}\n#media_type 0: video\n#codec_id 0: rawvideo\n#dimensions 0: ${options.width}x${options.height}\n#sar 0: ${options.sampleAspectRatio.num}/${options.sampleAspectRatio.den}\n`;
   if(listing)header+=listing.columns;
   await write(text.encode(header));
  }
  for await(const packet of packets){
   signal.throwIfAborted();
   if(muxer==='rawvideo'){await write(packet.data);continue;}
   const pts=String(packet.pts).padStart(10),prefix=`0, ${pts}, ${pts}, ${String(packet.duration).padStart(8)}, ${String(packet.data.length).padStart(8)}, `;
   let sum:string;
   if(listing){const row=listing.row();row.update(packet.data,signal);sum=row.finish(packet.flags);}
   else sum=`0x${frameCrcChecksum(packet.data,signal).toString(16).padStart(8,'0')}`;
   await write(text.encode(prefix+sum+'\n'));
  }
  signal.throwIfAborted();
  await output.commit();
 }catch(error){
  try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'Video source output and abort failed');}
  throw error;
 }
}
/** The gif encoder and muxer over the source's frames (pts/duration in the source time base, which is the encoder's). */
async function writeGif(output:Destination,writer:GifOutputWriter,packets:AsyncIterable<MediaPacket>,maxWriteBytes:number,signal:AbortSignal):Promise<void> {
 const write=async(data:Uint8Array)=>{for(let offset=0;offset<data.length;offset+=maxWriteBytes){signal.throwIfAborted();await output.write(data.subarray(offset,offset+maxWriteBytes));signal.throwIfAborted();}};
 try{
  for await(const packet of packets){signal.throwIfAborted();await write(writer.push(packet.data,packet.pts!,packet.duration!,packet.timeBase,{num:packet.timeBase.den,den:packet.timeBase.num},signal));}
  await write(writer.finish());
  signal.throwIfAborted();
  await output.commit();
 }catch(error){
  try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'GIF output and abort failed');}
  throw error;
 }
}
