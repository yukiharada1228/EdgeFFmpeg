// SPDX-License-Identifier: LGPL-2.1-or-later
// YUV4MPEG2 input (libavformat/yuv4mpegdec.c) on the ffmpeg CLI: yuv4_read_header's stream, yuv4_read_packet's
// rawvideo packets (pts from the byte position, duration 1, parameters of FRAME lines skipped) and yuv4_read_seek
// under fftools/ffmpeg_demux.c's input -ss (avformat_seek_file with AVSEEK_FLAG_BACKWARD, ts_offset) and
// ffmpeg_mux.c of_streamcopy (copy_prior_start keeps the packet before the start). Stream copy is written here;
// decoding rides the declared rawvideo backend over a virtual file of the frame payloads, with the stream's frame
// rate, sample aspect ratio, field order, chroma location and colour range carried as rawdec.c frames carry them.
// See ../NOTICE-YUV4MPEG-DEMUX.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import type {ExpressionNumericProfile,Rational} from '@edge-ffmpeg/avutil';
import {AV_ROUND_NEAR_INF,rescaleRounding} from '@edge-ffmpeg/avutil';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {MAX_YUV4_HEADER,Yuv4mpegScanLimit,ffmpegReferenceMuxerSoftware,frameCrcListing,frameHashListing,parseYuv4mpegHeader,resolveHashAlgorithm,scanYuv4mpegFrames,yuv4mpegFrameHeader,yuv4mpegHeader,yuv4mpegInit,yuv4mpegProbe,yuv4mpegSeekPosition} from '@edge-ffmpeg/containers';
import type {PacketListing,Yuv4mpegFrame,Yuv4mpegHeader,Yuv4mpegHeaderStatus} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {executeRawVideo} from './raw-video.js';
import {yuv4mpegStreamRates} from './raw-video-rate.js';
import {setTimeOption,timeOptions} from './time-range.js';
import {attachYuv4mpegOutput,prepareYuv4mpegOutput} from './video-output/yuv4mpeg-output.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const declaredFormat=(options:readonly Option[])=>options.filter(option=>option.name==='-f').at(-1)?.value;
/** Pixel formats yuv4_read_header selects that have a frame pipeline in this repository. */
const SUPPORTED_PIXEL_FORMATS=['yuv420p','yuv422p','yuv444p','gray','yuv420p10le','yuv422p10le','yuv444p10le','yuv420p16le','gray10le','gray16le'];
/** The 10/16-bit members: their unscaled conversions model limited-range YUV only. */
const HIGH_DEPTH=['yuv420p10le','yuv422p10le','yuv444p10le','yuv420p16le','gray10le','gray16le','p010le'];
const REGULAR_YUV=['yuv420p','yuv422p','yuv444p'];
const COPY_FORMATS=['framemd5','framecrc','rawvideo','yuv4mpegpipe'];
/** -f yuv4mpegpipe on the one input. */
export function yuv4mpegInputDeclared(command:ParsedCommand):boolean{return command.inputs.length===1&&declaredFormat(command.inputs[0]!.options)==='yuv4mpegpipe';}
/**
 * An undeclared input named like the demuxer's "y4m" extension, whose head the content probe decides (yuv4_probe's
 * AVPROBE_SCORE_MAX wins every other probe). Other undeclared names are not content-probed here (use -f yuv4mpegpipe).
 */
export function yuv4mpegInputNamed(command:ParsedCommand):boolean{
  if(command.inputs.length!==1)return false;
  const input=command.inputs[0]!;
  return declaredFormat(input.options)===undefined&&/\.y4m$/i.test(input.url)&&input.url.startsWith('/')&&input.url!=='/';
}
async function readHead(source:ReadHandle,length:number,signal:AbortSignal):Promise<Uint8Array>{
  const available=Number(source.size<BigInt(length)?source.size:BigInt(length)),bytes=new Uint8Array(available);let filled=0;
  while(filled<available){signal.throwIfAborted();const chunk=await source.readAt(BigInt(filled),available-filled,signal);signal.throwIfAborted();if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>available-filled)throw new ExecutionError('invalid-data','Unexpected YUV4MPEG read length');bytes.set(chunk,filled);filled+=chunk.length;}
  return bytes;
}
/** yuv4_probe on the zero-padded head of an input. */
export async function probeYuv4mpegInput(source:ReadHandle,signal:AbortSignal):Promise<boolean>{return yuv4mpegProbe(await readHead(source,9,signal))===100;}
/** av_err2str texts and the ffmpeg exit statuses (AVERROR & 0xff) of yuv4_read_header's failures. */
function headerStatus(status:Yuv4mpegHeaderStatus,profile:ExpressionNumericProfile):{readonly text:string;readonly exitCode:number;readonly code:'invalid-data'|'invalid-arguments'|'unsupported-command'}{
  switch(status){
    case 'INVALIDDATA':return {text:'Invalid data found when processing input',exitCode:183,code:'invalid-data'};
    case 'EINVAL':return {text:'Invalid argument',exitCode:234,code:'invalid-arguments'};
    // ENOTSUP is 45 on Darwin and 95 on Linux; EBUSY is 16 on both.
    case 'ENOTSUP':return {text:'Operation not supported',exitCode:profile==='linux-x64'?161:211,code:'invalid-data'};
    case 'EBUSY':return {text:'Resource busy',exitCode:240,code:'invalid-data'};
  }
}
/** The opened demuxer: header, the packets yuv4_read_packet returns from data_offset, and how reading ended. */
export interface Yuv4mpegInput {readonly header:Yuv4mpegHeader;readonly frames:readonly Yuv4mpegFrame[];readonly end:'eof'|'invalid';readonly size:bigint}
/** avformat_open_input with yuv4_read_header, then every packet position (FRAME lines only are read). */
export async function openYuv4mpegInput(source:ReadHandle,context:BackendContext,profile:ExpressionNumericProfile):Promise<Yuv4mpegInput>{
  const parsed=parseYuv4mpegHeader(await readHead(source,MAX_YUV4_HEADER,context.signal));
  if(!parsed.ok){
    const status=headerStatus(parsed.status,profile);
    context.reportDiagnostic?.({code:'yuv4mpeg-demuxer',message:parsed.log});
    throw new ExecutionError(status.code,`Error opening input: ${status.text}`,{exitCode:status.exitCode});
  }
  const header=parsed.header;
  if(!SUPPORTED_PIXEL_FORMATS.includes(header.pixelFormat))unsupported(`YUV4MPEG input with the ${header.pixelFormat} pixel format is not implemented (implemented: ${SUPPORTED_PIXEL_FORMATS.join(', ')})`);
  if(header.frameBytes>context.budget.maxBufferBytes)throw new ExecutionError('resource-budget','YUV4MPEG frame exceeds the configured buffer budget');
  let scan;
  try{scan=await scanYuv4mpegFrames(source,header,{maxFrames:Math.max(1,Math.floor(context.budget.maxResidentBytes/64)),signal:context.signal});}
  catch(error){if(error instanceof Yuv4mpegScanLimit)throw new ExecutionError('resource-budget',error.message);throw error;}
  return Object.freeze({header,frames:scan.frames,end:scan.end,size:source.size});
}
/** A virtual rawvideo file of the packet payloads, in packet order. */
function payloadFile(source:ReadHandle,input:Yuv4mpegInput):ReadHandle{
  const frameBytes=input.header.frameBytes;
  return Object.freeze({size:BigInt(frameBytes)*BigInt(input.frames.length),async readAt(offset:bigint,length:number,signal?:AbortSignal){
    const position=Number(offset),index=Math.floor(position/frameBytes),within=position-index*frameBytes,frame=input.frames[index];
    if(!frame||length<1)return new Uint8Array(0);
    return source.readAt(BigInt(frame.offset+within),Math.min(length,frameBytes-within),signal);
  }});
}
const optionBase=(option:Option)=>option.name.split(':')[0]!;
const codecOption=(name:string)=>name==='-vcodec'||/^-(c|codec)(?::v(?::0)?|:0)?$/.test(name);
/** The output muxer: -f, else av_guess_format's ".y4m" extension; other extensions need -f here. */
function outputFormat(output:ParsedCommand['outputs'][number]):string|null{return declaredFormat(output.options)??(/\.y4m$/i.test(output.url)?'yuv4mpegpipe':null);}
/**
 * Routes a one-input YUV4MPEG2 command: stream copy to framemd5/framecrc/rawvideo/yuv4mpegpipe, or decoding through the
 * rawvideo backend to rawvideo/framecrc/framemd5/yuv4mpegpipe. Everything else is refused before any output exists.
 */
export async function executeYuv4mpegInput(command:ParsedCommand,context:BackendContext,options:{readonly accepted?:ReadHandle;readonly pixelArithmetic:PixelArithmetic;readonly numericProfile:ExpressionNumericProfile}):Promise<readonly string[]>{
  if(command.inputs.length!==1||command.outputs.length!==1)unsupported('YUV4MPEG input currently requires one input and one output');
  const input=command.inputs[0]!,output=command.outputs[0]!;
  if(!input.url.startsWith('/')||input.url==='/')unsupported('YUV4MPEG input requires an absolute virtual file path');
  if(!output.url.startsWith('/')||output.url==='/'||output.url.replace(/\/{2,}/g,'/')===input.url.replace(/\/{2,}/g,'/'))unsupported('YUV4MPEG input requires distinct absolute virtual input and output paths');
  if(command.global.some(option=>['-filter_complex','-lavfi','-filter_complex_script'].includes(option.name)))unsupported('YUV4MPEG input with -filter_complex graphs is not implemented');
  const codec=output.options.filter(option=>codecOption(option.name)).at(-1)?.value??null,format=outputFormat(output);
  // Input options: the demuxer has no private options here; -ss/-t/-to are the ffmpeg_demux.c ones.
  for(const option of input.options){
    if(option.name==='-f')continue;
    if(['-ss','-t','-to'].includes(option.name))continue;
    if(codecOption(option.name)&&option.value==='rawvideo'&&codec!=='copy')continue;
    unsupported(`Unsupported YUV4MPEG input option: ${option.name}`);
  }
  if(format===null||!COPY_FORMATS.includes(format))unsupported(`YUV4MPEG input is implemented for ${COPY_FORMATS.join(', ')} outputs only`);
  context.signal.throwIfAborted();
  const opened=options.accepted??await context.filesystem.openRead(input.url),source:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)});
  const demuxed=await openYuv4mpegInput(source,context,options.numericProfile);
  // yuv4_read_packet's pts is (position - data_offset) / packet_size: FRAME parameters shift it once they add up.
  if(demuxed.frames.some((frame,index)=>frame.pts!==BigInt(index)))unsupported('YUV4MPEG input whose FRAME parameters shift the packet timestamps is not implemented');
  // yuv4_read_seek assumes packet_size bytes per packet: with FRAME parameters the seek lands inside a packet.
  if(input.options.some(option=>option.name==='-ss')&&demuxed.frames.some(frame=>frame.headerBytes!==6))unsupported('Seeking YUV4MPEG input with FRAME parameters is not implemented');
  if(demuxed.end==='invalid'){
    if(command.global.some(option=>option.name==='-xerror'))unsupported('YUV4MPEG input that ends with invalid data is not implemented with -xerror');
    context.reportDiagnostic?.({code:'yuv4mpeg-demux-error',message:'Error during demuxing: Invalid data found when processing input'});
  }
  if(codec==='copy')return executeYuv4mpegCopy(command,context,source,demuxed,format!);
  return executeYuv4mpegDecode(command,context,source,demuxed,format!,codec,options);
}
/**
 * The stream sample aspect ratio when its numerator is nonzero (any sign, not reduced), else 0/1: streamcopy_init copies
 * it that way, and rawdec.c frames carry it to the encoder, whose SAR check drops invalid values.
 */
const streamAspect=(header:Yuv4mpegHeader):Rational=>header.sampleAspectRatio.num!==0?{num:BigInt(header.sampleAspectRatio.num),den:BigInt(header.sampleAspectRatio.den)}:{num:0n,den:1n};
async function executeYuv4mpegDecode(command:ParsedCommand,context:BackendContext,source:ReadHandle,demuxed:Yuv4mpegInput,format:string,codec:string|null,options:{readonly pixelArithmetic:PixelArithmetic;readonly numericProfile:ExpressionNumericProfile}):Promise<readonly string[]>{
  const input=command.inputs[0]!,output=command.outputs[0]!,header=demuxed.header,y4m=format==='yuv4mpegpipe';
  if(!y4m&&codec!==null&&codec!=='rawvideo')unsupported(`Decoded YUV4MPEG input is implemented for the rawvideo encoder only, not ${codec}`);
  const filtered=output.options.some(option=>['-vf','-filter'].includes(optionBase(option))),resized=output.options.some(option=>optionBase(option)==='-s');
  const requestedPixel=output.options.filter(option=>optionBase(option)==='-pix_fmt').at(-1)?.value?.replace(/^\+/,'')??null;
  const gray=['gray','gray10le','gray16le'].includes(header.pixelFormat);
  // A FULL range YUV input converts differently to non-YUV formats, and filters may read the range; neither is modelled.
  if(header.colorRange===2&&!gray&&(filtered||requestedPixel!==null&&(!REGULAR_YUV.includes(requestedPixel)||HIGH_DEPTH.includes(requestedPixel)||HIGH_DEPTH.includes(header.pixelFormat))))unsupported('Filtering or converting a full range (XCOLORRANGE=FULL) YUV4MPEG input to a non-YUV format is not implemented');
  // The scaler resets a left/topleft chroma location that the yuv4mpegpipe header would print.
  if(y4m&&(header.chromaLocation===1||header.chromaLocation===3)&&(filtered||resized))unsupported('Filtering or resizing a YUV4MPEG input with a C420mpeg2/C420paldv chroma location to yuv4mpegpipe is not implemented');
  const inputOptions:Option[]=[{name:'-f',value:'rawvideo'},{name:'-pixel_format',value:header.pixelFormat},{name:'-video_size',value:`${header.width}x${header.height}`}];
  for(const option of input.options)if(['-ss','-t','-to'].includes(option.name))inputOptions.push({...option});
  let rewritten:ParsedCommand={global:command.global,inputs:[{url:input.url,options:inputOptions}],outputs:[{url:output.url,options:output.options.map(option=>({...option}))}]};
  const frames=payloadFile(source,demuxed),filesystem=context.filesystem;
  let routed:BackendContext={...context,filesystem:Object.freeze({...filesystem,openRead:(url:string)=>url===input.url?Promise.resolve(frames):filesystem.openRead(url)})};
  if(y4m){
    // prepareYuv4mpegOutput selects by -f or a .y4m name; make the selection explicit for the rewrite.
    if(declaredFormat(output.options)===undefined)rewritten={...rewritten,outputs:[{url:output.url,options:[...rewritten.outputs[0]!.options,{name:'-f',value:'yuv4mpegpipe'}]}]};
    const prepared=prepareYuv4mpegOutput(rewritten,options.numericProfile);
    if(!prepared)return unsupported('yuv4mpegpipe output selection failed');
    rewritten=prepared.command;
    routed=attachYuv4mpegOutput(routed,{...prepared.request,input:Object.freeze({fieldOrder:header.fieldOrder,chromaLocation:header.chromaLocation,colorRange:header.colorRange,gray})});
  }
  const sar=streamAspect(header);
  const {decodedRate}=yuv4mpegStreamRates(header.frameRate,demuxed.frames.slice(0,42).map(frame=>frame.pts),header.frameBytes);
  return executeRawVideo(rewritten,routed,options.pixelArithmetic,options.numericProfile,{frameRate:header.frameRate,decodedRate,...(sar.num!==0n?{sampleAspectRatio:sar}:{}),frameMd5:true});
}
/** -c copy: the packets from the seek position, ts_offset applied, written by the framecrc/framemd5/rawvideo/yuv4mpegpipe muxers. */
async function executeYuv4mpegCopy(command:ParsedCommand,context:BackendContext,source:ReadHandle,demuxed:Yuv4mpegInput,format:string):Promise<readonly string[]>{
  const input=command.inputs[0]!,output=command.outputs[0]!,header=demuxed.header;
  let overwrite=false,noOverwrite=false,bitexact=false,limit:bigint|null=null,maps=0;
  for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(!['-hide_banner','-cpuflags','-xerror','-noxerror'].includes(option.name))unsupported(`Unsupported global option for YUV4MPEG stream copy: ${option.name}`);}
  const inputTime=timeOptions();
  for(const option of input.options){if(option.name==='-f')continue;if(option.name==='-ss'){setTimeOption(inputTime,option.name,option.value);continue;}unsupported(`Unsupported YUV4MPEG input option for stream copy: ${option.name}`);}
  for(const option of output.options){
    if(codecOption(option.name)){if(option.value!=='copy')unsupported('Mixed YUV4MPEG stream copy options');continue;}
    if(option.name==='-f')continue;
    if(['-frames','-frames:v','-frames:v:0','-frames:0','-vframes'].includes(option.name)){try{limit=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
    else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
    else if(option.name==='-map'){if(++maps>1||!['0','0:0','0:v','0:v:0'].includes(option.value??''))unsupported('Only one mapping of the YUV4MPEG video stream is supported');}
    else if(!['-an','-sn','-dn'].includes(option.name))unsupported(`Unsupported output option for YUV4MPEG stream copy: ${option.name}`);
  }
  const tb=header.timeBase,seekSet=input.options.some(option=>option.name==='-ss');
  let first=0,offset=0n;
  if(seekSet){
    // avformat_seek_file(ic, -1, INT64_MIN, ts, ts, 0) takes AVSEEK_FLAG_BACKWARD; seek_frame_internal rescales with
    // av_rescale (round to nearest) to the stream time base; yuv4_read_seek steps one frame back.
    const pts=rescaleRounding(inputTime.seek,tb.den,1000000n*tb.num,AV_ROUND_NEAR_INF),position=yuv4mpegSeekPosition(header,pts,true)!;
    first=Number((position-BigInt(header.dataOffset))/BigInt(header.packetSize));
    // ts_offset = -start_time, rescaled by av_rescale_q (round to nearest) onto every packet.
    offset=rescaleRounding(-inputTime.seek,tb.den,1000000n*tb.num,AV_ROUND_NEAR_INF);
  }
  const selected=demuxed.frames.slice(Math.min(first,demuxed.frames.length));
  const count=limit!==null&&limit<BigInt(selected.length)?Number(limit):selected.length;
  const sar=streamAspect(header);
  if(format==='yuv4mpegpipe'){
    const init=yuv4mpegInit('rawvideo',header.pixelFormat,0);
    if(!init.ok)throw new ExecutionError(init.exitCode===183?'invalid-data':'invalid-arguments',init.message,{exitCode:init.exitCode});
  }
  await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
  context.signal.throwIfAborted();
  const destination=await context.filesystem.openWrite(output.url,{overwrite});
  const encoder=new TextEncoder(),max=context.budget.maxBufferBytes;
  const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=max){context.signal.throwIfAborted();await destination.write(data.subarray(at,at+max));}};
  try{
    let listing:PacketListing|null=null;
    if(format==='framecrc'||format==='framemd5'){
      listing=format==='framemd5'?frameHashListing(resolveHashAlgorithm('framemd5',[])):frameCrcListing;
      let text=listing.preamble;
      if(!bitexact)text+=`#software: ${ffmpegReferenceMuxerSoftware}\n`;
      text+=`#tb 0: ${tb.num}/${tb.den}\n#media_type 0: video\n#codec_id 0: rawvideo\n#dimensions 0: ${header.width}x${header.height}\n#sar 0: ${sar.num}/${sar.den}\n`+listing.columns;
      await write(encoder.encode(text));
    }else if(format==='yuv4mpegpipe'){
      await write(encoder.encode(yuv4mpegHeader({width:header.width,height:header.height,pixelFormat:header.pixelFormat,timeBase:tb,sampleAspectRatio:sar,fieldOrder:header.fieldOrder,colorRange:header.colorRange,chromaLocation:header.chromaLocation})));
    }
    for(let index=0;index<count;index++){
      context.signal.throwIfAborted();
      const frame=selected[index]!,data=await readPayload(source,frame.offset,header.frameBytes,context);
      if(listing){
        const stamp=String(frame.pts+offset).padStart(10),row=listing.row();row.update(data,context.signal);
        await write(encoder.encode(`0, ${stamp}, ${stamp}, ${String(1).padStart(8)}, ${String(data.length).padStart(8)}, ${row.finish(1)}\n`));
      }else{if(format==='yuv4mpegpipe')await write(yuv4mpegFrameHeader.slice());await write(data);}
    }
    context.signal.throwIfAborted();await destination.commit();
  }catch(error){try{await destination.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'YUV4MPEG stream copy output and abort failed');}throw error;}
  return [output.url];
}
async function readPayload(source:ReadHandle,offset:number,length:number,context:BackendContext):Promise<Uint8Array>{
  const data=new Uint8Array(length);let filled=0;
  while(filled<length){const chunk=await source.readAt(BigInt(offset+filled),Math.min(context.budget.maxBufferBytes,length-filled),context.signal);context.signal.throwIfAborted();if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>length-filled)throw new ExecutionError('invalid-data','Unexpected YUV4MPEG read length');data.set(chunk,filled);filled+=chunk.length;}
  return data;
}
