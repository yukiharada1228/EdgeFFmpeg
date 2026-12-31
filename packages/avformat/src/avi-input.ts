// SPDX-License-Identifier: LGPL-2.1-or-later
// AVI input for one rawvideo stream: libavformat/avidec.c packets (dts = frame number, every packet a keyframe,
// "BottomUp" extradata for positive-height BI_RGB) copied to framemd5/framecrc/rawvideo/avi, or decoded through
// the rawvideo backend with libavcodec/rawdec.c's row stride and flip. See ../NOTICE-AVI.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import type {ExpressionNumericProfile,MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {pixelLayout,reduceBoundedRational} from '@edge-ffmpeg/avutil';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {AviError,aviStreamBitRate,createDigest,digestHex,ffmpegReferenceMuxerSoftware,frameCrcChecksum,fourccText,isAviHead,muxAviVideoPlanned,openAviFile} from '@edge-ffmpeg/containers';
import type {AviFile,AviVideoInfo,AviVideoStream} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {executeRawVideo} from './raw-video.js';
import {attachAviVideoOutput,isAviOutput,prepareAviVideoOutput} from './avi-output.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const declaredFormat=(options:readonly Option[])=>options.filter(option=>option.name==='-f').at(-1)?.value;
/** avi_probe's form type check on the first 12 bytes of an undeclared input. */
export async function probeAviInput(input:ReadHandle,signal:AbortSignal):Promise<boolean>{
  if(input.size<12n)return false;
  const bytes=new Uint8Array(12);let filled=0;
  while(filled<12){signal.throwIfAborted();const chunk=await input.readAt(BigInt(filled),12-filled,signal);signal.throwIfAborted();if(!chunk.length||chunk.length>12-filled)return false;bytes.set(chunk,filled);filled+=chunk.length;}
  return isAviHead(bytes);
}
/** Reads every chunk header of an AVI input within the context budget. */
async function readAvi(source:ReadHandle,context:BackendContext):Promise<AviFile>{
  try{return await openAviFile(source,{maxReadBytes:context.budget.maxBufferBytes,signal:context.signal,maxChunks:Math.max(1,Math.floor(context.budget.maxResidentBytes/64))});}
  catch(error){if(error instanceof AviError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}
}
/** rawdec.c's row layout of a stored packet: row stride (aligned for bgr24/rgb555le when the packet holds it) and orientation. */
export function aviVideoRows(stream:AviVideoInfo,storedBytes:number):{readonly rowBytes:number;readonly stride:number;readonly flip:boolean}{
  const pixelFormat=stream.pixelFormat!,layout=pixelLayout(pixelFormat,stream.width,stream.height);
  if(stream.codecTag!==0)return {rowBytes:layout.bytes,stride:layout.bytes,flip:false};
  const rowBytes=layout.planes[0]!.rowBytes,aligned=(rowBytes+3)&~3;
  // FFALIGN(linesize, 4) * height <= buf_size (bgr24, rgb555le); bgra rows are already 4-byte multiples.
  const stride=aligned*stream.height<=storedBytes?aligned:rowBytes;
  return {rowBytes,stride,flip:stream.storedHeight>0};
}
/** The scoped video stream of an AVI input; everything else is refused before any output exists. */
export function aviVideoInput(file:AviFile):AviVideoInfo|null{
  if(!file.streams.some(stream=>stream.type==='video'))return null;
  if(file.streams.length!==1)unsupported('AVI inputs with more than one stream are not implemented');
  const stream=file.streams[0] as AviVideoInfo;
  if(file.odml)unsupported('OpenDML AVI files (AVIX segments, indx or ix## indexes) are not implemented');
  if(!stream.pixelFormat)unsupported(`AVI video codec ${stream.codecTag?JSON.stringify(fourccText(stream.codecTag)):`BI_RGB ${stream.bitsPerCodedSample}-bit`} is not implemented (only rawvideo ${'I420, Y42B, Y800, NV12, NV21, RGBA and 15/24/32-bit BI_RGB'})`);
  if(stream.extradata>0)unsupported('AVI video with extradata or a palette is not implemented');
  if(stream.start)unsupported('AVI streams with a nonzero start are not implemented');
  if(stream.width<1||stream.height<1)throw new ExecutionError('invalid-data','Invalid AVI video dimensions');
  if(stream.chunks.some(chunk=>chunk.size===0))unsupported('AVI video with skipped (empty) frames is not implemented');
  const frameBytes=pixelLayout(stream.pixelFormat!,stream.width,stream.height).bytes,size=stream.chunks[0]?.size??frameBytes;
  if(stream.chunks.some(chunk=>chunk.size!==size)||size<frameBytes)unsupported('AVI rawvideo frames of varying or short sizes are not implemented');
  return stream;
}
/**
 * One packet per movi chunk, payload read with bounded reads. Every packet is a keyframe whatever idx1 says:
 * demux.c compute_pkt_fields sets AV_PKT_FLAG_KEY when ff_is_intra_only(codec_id), and rawvideo is intra-only.
 */
async function* aviPackets(source:ReadHandle,stream:AviVideoInfo,limit:bigint|null,context:BackendContext):AsyncIterable<MediaPacket>{
  let index=0n;
  for(const chunk of stream.chunks){
    if(limit!==null&&index>=limit)return;
    context.signal.throwIfAborted();
    const data=new Uint8Array(chunk.size);let filled=0;
    while(filled<data.length){const length=Math.min(context.budget.maxBufferBytes,data.length-filled),bytes=await source.readAt(BigInt(chunk.offset+filled),length,context.signal);context.signal.throwIfAborted();if(!bytes.length||bytes.length>length)throw new ExecutionError('invalid-data','Unexpected AVI read length');data.set(bytes,filled);filled+=bytes.length;}
    yield {streamIndex:0,data,pts:index,dts:index,duration:1n,timeBase:stream.timeBase,flags:1};
    index++;
  }
}
const bottomUp=(stream:AviVideoInfo)=>stream.codecTag===0&&stream.storedHeight>0;
const sarOf=(stream:AviVideoInfo):Rational=>stream.sampleAspectRatio.num>0n&&stream.sampleAspectRatio.den>0n?stream.sampleAspectRatio:{num:0n,den:1n};
/** -c copy of the video stream to framemd5, framecrc, rawvideo or avi. */
async function executeAviVideoCopy(command:ParsedCommand,context:BackendContext,source:ReadHandle,file:AviFile,stream:AviVideoInfo):Promise<readonly string[]>{
  const output=command.outputs[0]!;let overwrite=false,noOverwrite=false,bitexact=false,format:string|null=null,limit:bigint|null=null,maps=0;
  for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name!=='-hide_banner'&&option.name!=='-cpuflags')unsupported(`Unsupported global option for AVI stream copy: ${option.name}`);}
  for(const option of command.inputs[0]!.options)if(option.name!=='-f')unsupported(`Unsupported AVI input option for stream copy: ${option.name}`);
  for(const option of output.options){
    if(/^-(c|codec)(?::v(?::0)?|:0)?$/.test(option.name)||option.name==='-vcodec'){if(option.value!=='copy')unsupported('Mixed AVI stream copy options');continue;}
    if(option.name==='-f')format=option.value;
    else if(['-frames','-frames:v','-frames:v:0','-frames:0','-vframes'].includes(option.name)){try{limit=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
    else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
    else if(option.name==='-map'){if(++maps>1||!['0','0:0','0:v','0:v:0'].includes(option.value??''))unsupported('Only one mapping of the AVI video stream is supported');}
    else if(!['-an','-sn','-dn'].includes(option.name))unsupported(`Unsupported output option for AVI stream copy: ${option.name}`);
  }
  format??=isAviOutput(output)?'avi':null;
  if(!format||!['framemd5','framecrc','rawvideo','avi'].includes(format))unsupported('AVI video stream copy requires -f framemd5, framecrc, rawvideo or avi');
  if(!output.url.startsWith('/')||output.url==='/'||output.url.replace(/\/{2,}/g,'/')===command.inputs[0]!.url.replace(/\/{2,}/g,'/'))unsupported('AVI stream copy requires distinct absolute virtual file paths');
  const extradata=bottomUp(stream)?new TextEncoder().encode('BottomUp\0'):null,sar=sarOf(stream),tb=stream.timeBase;
  let avi:AviVideoStream|null=null;const frames=BigInt(stream.chunks.length),count=limit!==null&&limit<frames?limit:frames;
  if(format==='avi'){
    // streamcopy keeps the AVI codec tag, bits_per_coded_sample and time base; calculate_bitrate supplies bit_rate; "BottomUp" keeps the height positive.
    avi=Object.freeze({type:'video',width:stream.width,height:stream.height,codecTag:stream.codecTag,bitsPerCodedSample:stream.bitsPerCodedSample,bitRate:aviStreamBitRate(file,stream),timeBase:tb,sampleAspectRatio:sar,...(bottomUp(stream)?{bottomUp:true}:{})}) as AviVideoStream;
  }
  await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
  context.signal.throwIfAborted();
  const destination=await context.filesystem.openWrite(output.url,{overwrite});
  const packets=aviPackets(source,stream,limit,context);
  if(avi){
    const lengthUs=BigInt(stream.length)*BigInt(stream.scale)*1000000n/BigInt(stream.rate);
    await muxAviVideoPlanned(destination,avi,stream.chunks[0]?.size??0,Array.from({length:Number(count)},(_,index)=>({dts:BigInt(index),duration:1n,key:true})),packets,{bitexact,software:ffmpegReferenceMuxerSoftware,durationUs:lengthUs>0n?lengthUs:null,maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});
    return [output.url];
  }
  await writeListing(destination,format as 'framemd5'|'framecrc'|'rawvideo',{stream,tb,sar,extradata,bitexact},packets,context);
  return [output.url];
}
async function writeListing(output:WriteHandle,format:'framemd5'|'framecrc'|'rawvideo',header:{readonly stream:AviVideoInfo;readonly tb:Rational;readonly sar:Rational;readonly extradata:Uint8Array|null;readonly bitexact:boolean},packets:AsyncIterable<MediaPacket>,context:BackendContext):Promise<void>{
  const encoder=new TextEncoder(),max=context.budget.maxBufferBytes;
  const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=max){context.signal.throwIfAborted();await output.write(data.subarray(at,at+max));}};
  const md5=(data:Uint8Array)=>{const digest=createDigest('md5')!;digest.update(data,context.signal);return digestHex(digest);};
  try{
    if(format!=='rawvideo'){
      const {stream,tb,sar,extradata}=header;let text='';
      if(format==='framecrc'&&extradata)text+=`#extradata 0: ${String(extradata.length).padStart(8)}, 0x${frameCrcChecksum(extradata).toString(16).padStart(8,'0')}\n`;
      if(format==='framemd5'){text+='#format: frame checksums\n#version: 2\n#hash: MD5\n';if(extradata)text+=`#extradata 0, ${String(extradata.length).padStart(31)}, ${md5(extradata)}\n`;}
      if(!header.bitexact)text+=`#software: ${ffmpegReferenceMuxerSoftware}\n`;
      text+=`#tb 0: ${tb.num}/${tb.den}\n#media_type 0: video\n#codec_id 0: rawvideo\n#dimensions 0: ${stream.width}x${stream.height}\n#sar 0: ${sar.num}/${sar.den}\n`;
      if(format==='framemd5')text+='#stream#, dts,        pts, duration,     size, hash\n';
      await write(encoder.encode(text));
    }
    for await(const packet of packets){
      if(format==='rawvideo'){await write(packet.data);continue;}
      const columns=`0, ${String(packet.dts).padStart(10)}, ${String(packet.pts).padStart(10)}, ${String(packet.duration).padStart(8)}, ${String(packet.data.length).padStart(8)}, `;
      const line=format==='framemd5'?columns+md5(packet.data):columns+`0x${frameCrcChecksum(packet.data,context.signal).toString(16).padStart(8,'0')}${packet.flags===1?'':`, F=0x${packet.flags.toString(16).toUpperCase()}`}`;
      await write(encoder.encode(line+'\n'));
    }
    context.signal.throwIfAborted();await output.commit();
  }catch(error){try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'AVI stream copy output and abort failed');}throw error;}
}
/** A virtual rawvideo file of tight, top-down frames over the AVI chunks (rawdec.c's stride and BottomUp flip). */
function rawFrames(source:ReadHandle,stream:AviVideoInfo):ReadHandle{
  const frameBytes=pixelLayout(stream.pixelFormat!,stream.width,stream.height).bytes,stored=stream.chunks[0]?.size??frameBytes,rows=aviVideoRows(stream,stored);
  return {size:BigInt(frameBytes)*BigInt(stream.chunks.length),async readAt(offset,length,signal){
    const position=Number(offset),frame=Math.floor(position/frameBytes),within=position-frame*frameBytes,chunk=stream.chunks[frame];
    if(!chunk||length<1)return new Uint8Array(0);
    if(stream.codecTag!==0)return source.readAt(BigInt(chunk.offset+within),Math.min(length,frameBytes-within),signal);
    const row=Math.floor(within/rows.rowBytes),column=within-row*rows.rowBytes,storedRow=rows.flip?stream.height-1-row:row;
    return source.readAt(BigInt(chunk.offset+storedRow*rows.stride+column),Math.min(length,rows.rowBytes-column),signal);
  }};
}
/** Rate text for -framerate: strh rate/scale, reduced. */
const rateText=(stream:AviVideoInfo)=>{const value=reduceBoundedRational(BigInt(stream.rate),BigInt(stream.scale));return `${value.num}/${value.den}`;};
/**
 * Routes a one-input AVI command. Returns null for an audio-only AVI (the PCM backend's avi demuxer takes it);
 * a video AVI is copied here or decoded through the rawvideo backend.
 */
export async function executeAviInput(command:ParsedCommand,context:BackendContext,options:{readonly accepted?:ReadHandle;readonly pixelArithmetic:PixelArithmetic;readonly numericProfile:ExpressionNumericProfile}):Promise<readonly string[]|null>{
  const input=command.inputs[0]!;
  if(command.inputs.length!==1||command.outputs.length!==1)unsupported('AVI input currently requires one input and one output');
  if(!input.url.startsWith('/')||input.url==='/')unsupported('AVI input requires an absolute virtual file path');
  context.signal.throwIfAborted();
  const opened=options.accepted??await context.filesystem.openRead(input.url),source:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)});
  const file=await readAvi(source,context),stream=aviVideoInput(file);
  if(!stream){
    // Audio AVI: the PCM backend reopens the same accepted source through the registry's avi demuxer.
    return null;
  }
  const output=command.outputs[0]!,codec=output.options.filter(option=>/^-(c|codec)(?::v(?::0)?|:0)?$/.test(option.name)||option.name==='-vcodec').at(-1)?.value;
  // Input tags (anything but ISFT) reach the output metadata: only the tag-writing AVI output would differ.
  if(file.metadata&&isAviOutput(output))unsupported('AVI video inputs carrying metadata tags are not implemented for AVI output');
  if(codec==='copy')return executeAviVideoCopy(command,context,source,file,stream);
  if(sarOf(stream).num!==0n)unsupported('Decoding AVI video with a vprp aspect ratio is not implemented');
  // Decode: the stream becomes declared rawvideo of tight frames; the rawvideo backend decodes, filters and encodes.
  const inputOptions:Option[]=[{name:'-f',value:'rawvideo'},{name:'-pixel_format',value:stream.pixelFormat!},{name:'-video_size',value:`${stream.width}x${stream.height}`},{name:'-framerate',value:rateText(stream)}];
  for(const option of input.options){
    if(option.name==='-f')continue;
    if(!['-ss','-t','-to'].includes(option.name))unsupported(`Unsupported AVI input option: ${option.name}`);
    inputOptions.push({...option});
  }
  let rewritten:ParsedCommand={global:command.global,inputs:[{url:input.url,options:inputOptions}],outputs:command.outputs};
  const frames=rawFrames(source,stream),filesystem=context.filesystem;
  let routed:BackendContext={...context,filesystem:Object.freeze({...filesystem,openRead:(url:string)=>url===input.url?Promise.resolve(frames):filesystem.openRead(url)})};
  const aviOutput=prepareAviVideoOutput(rewritten);
  if(aviOutput){rewritten=aviOutput.command;routed=attachAviVideoOutput(routed,aviOutput.request);}
  const format=declaredFormat(rewritten.outputs[0]!.options);
  if(format!=='rawvideo'&&format!=='framecrc')unsupported('Decoded AVI video requires -f rawvideo, framecrc, yuv4mpegpipe or avi output');
  return executeRawVideo(rewritten,routed,options.pixelArithmetic,options.numericProfile);
}
