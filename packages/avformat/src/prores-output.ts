// SPDX-License-Identifier: LGPL-2.1-or-later
// Declared rawvideo -> ProRes (prores / prores_aw) -> MOV or framecrc CLI path.
// Option order and error placement follow pinned fftools/ffmpeg_demux.c,
// ffmpeg_mux_init.c and ffmpeg_enc.c; AVOption integer parsing follows
// libavutil/opt.c set_string_number. See packages/avcodec/NOTICE-PRORES.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {parseVideoFrameRate,parseVideoSize} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,MediaPacket,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {createProresEncoder,ProresError,PRORES_PROFILE_UNKNOWN} from '@edge-ffmpeg/avcodec';
import type {ProresEncoder,ProresEncoderPixelFormat} from '@edge-ffmpeg/avcodec';
import {muxMovVideo,buildMovVideoMoov,MovMuxError,frameCrcChecksum,ffmpegReferenceMuxerSoftware} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {needsRawVideoRateProbe} from './raw-video-rate.js';

/** Encoder identity strings of the pinned reference (LIBAVCODEC_IDENT). */
export const proresReferenceCodecIdent='Lavc63.1.102';
const codecOption=(name:string)=>/^-((c|codec)(:v(:0)?|:0)?|vcodec)$/.test(name);
const streamOption=(name:string,base:string)=>[base,base+':v',base+':v:0',base+':0'].includes(name);
const proresCodecs=new Set(['prores','prores_aw','prores_ks']);
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const invalid=(message:string):never=>{throw new ExecutionError('invalid-arguments',message,{exitCode:234});};

/** True when the backend should route this command to the ProRes encoder path. */
export function wantsProresOutput(command:ParsedCommand):boolean{
  const input=command.inputs[0],output=command.outputs[0];
  if(!input||!output||input.options.filter(option=>option.name==='-f').at(-1)?.value!=='rawvideo')return false;
  return proresCodecs.has(output.options.filter(option=>codecOption(option.name)).at(-1)?.value??'');
}

/**
 * AVCodecContext "profile" (AV_OPT_TYPE_INT, unit avctx.profile) through set_string_number:
 * decimal literals and the option's named constants. Other identifiers fail to
 * evaluate natively (exit 234); other expression syntax is refused explicitly.
 */
export function parseProresProfileOption(text:string):number{
  const constants:Record<string,number>={unknown:PRORES_PROFILE_UNKNOWN,main10:2,default:PRORES_PROFILE_UNKNOWN,max:2147483647,min:-2147483648,none:0,all:-1};
  if(Object.hasOwn(constants,text))return constants[text]!;
  if(text.length<=64&&/^[+-]?\d+$/.test(text)){const value=Number(text);if(value>=-2147483648&&value<=2147483647)return value;invalid(`Value ${text} for parameter 'profile' out of range`);}
  // av_expr constants (E, PI, PHI, QP2LAMBDA) and function names would evaluate; keep them out of scope.
  if(/^[A-Za-z_][A-Za-z0-9_]*$/.test(text)&&!['E','PI','PHI','QP2LAMBDA'].includes(text))invalid(`Unable to parse "profile" option value "${text}"`);
  return unsupported('Unsupported ProRes profile expression syntax: '+text);
}

interface CodecFlags {bitexact:boolean;interlaced:boolean}
/** AV_OPT_TYPE_FLAGS through set_string_number, for the flags this path implements. */
export function parseProresCodecFlags(text:string):CodecFlags{
  const tokens=text.match(/[+-]?[^+-]+/g);
  if(!tokens||tokens.join('')!==text)unsupported('Unsupported codec flags syntax: '+text);
  const state={bitexact:false,interlaced:false};
  for(const token of tokens!){
    const sign=token[0]==='+'||token[0]==='-'?token[0]:'',name=token.slice(sign.length);
    if(name!=='bitexact'&&name!=='ildct')unsupported('Unsupported ProRes codec flag: '+name);
    const key=name==='bitexact'?'bitexact':'interlaced';state[key]=sign!=='-';
  }
  return state;
}

const pixelFormats:readonly ProresEncoderPixelFormat[]=['yuv422p10le','yuv444p10le','yuva444p10le'];
function frameGeometry(pixelFormat:ProresEncoderPixelFormat,width:number,height:number){
  const chromaWidth=pixelFormat==='yuv422p10le'?(width+1)>>1:width,widths=[width,chromaWidth,chromaWidth,...(pixelFormat==='yuva444p10le'?[width]:[])];
  const rowBytes=widths.map(value=>value*2),planeBytes=rowBytes.map(value=>value*height);
  return {rowBytes,planeBytes,frameBytes:planeBytes.reduce((sum,value)=>sum+value,0)};
}

export async function executeProresOutput(command:ParsedCommand,context:BackendContext,numericProfile:ExpressionNumericProfile='darwin-arm64'):Promise<readonly string[]>{
  if(command.inputs.length!==1||command.outputs.length!==1)unsupported('ProRes encoding supports exactly one rawvideo input and one output');
  const input=command.inputs[0]!,output=command.outputs[0]!;
  let overwrite=false,noOverwrite=false;
  for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name!=='-hide_banner')unsupported('Unsupported ProRes global option: '+option.name);}
  // Input: declared rawvideo stream.
  let pixelFormat:string|null=null,size:string|null=null,rateText:string|null=null,rateOptions=0;
  for(const option of input.options){
    const value=option.value??'';
    if(option.name==='-f'){if(value!=='rawvideo')unsupported('ProRes encoding requires declared rawvideo input');}
    else if(option.name==='-pix_fmt'||option.name==='-pixel_format')pixelFormat=value;
    else if(option.name==='-s'||option.name==='-video_size')size=value;
    else if(option.name==='-framerate'||option.name==='-r'){rateText=value;rateOptions++;}
    else unsupported('Unsupported ProRes rawvideo input option: '+option.name);
  }
  if(rateOptions>1)unsupported('Combining rawvideo -framerate and input -r is not implemented for ProRes encoding');
  if(size===null)unsupported('ProRes rawvideo input requires -video_size');
  if(pixelFormat===null||!pixelFormats.includes(pixelFormat as ProresEncoderPixelFormat))unsupported('ProRes encoding requires yuv422p10le, yuv444p10le or yuva444p10le rawvideo input; pixel-format conversion is not implemented');
  let dimensions:{width:number;height:number};
  try{dimensions=parseVideoSize(size!);}catch{return unsupported('Invalid rawvideo -video_size');}
  let rate:Rational={num:25n,den:1n};
  if(rateText!==null)try{rate=parseVideoFrameRate(rateText,numericProfile);}catch{unsupported('Invalid rawvideo frame rate');}
  // Outside [5, 101) fps the native stream-info probe changes the encoder clock.
  if(needsRawVideoRateProbe(rate))unsupported('ProRes encoding supports rawvideo rates from 5 to below 101 frames per second');
  // Output options.
  let codec='',profileText:string|null=null,vendor:string|undefined,flags:CodecFlags={bitexact:false,interlaced:false},formatBitexact=false,format:string|null=null,maxFrames:bigint|null=null,maps=0;const ignored:Option[]=[];
  for(const option of output.options){
    const value=option.value??'';
    if(codecOption(option.name))codec=value;
    else if(streamOption(option.name,'-profile'))profileText=value;
    else if(streamOption(option.name,'-vendor'))vendor=value;
    else if(streamOption(option.name,'-flags'))flags=parseProresCodecFlags(value);
    else if(option.name==='-fflags'){if(value!=='bitexact'&&value!=='+bitexact')unsupported('Unsupported ProRes output format flags: '+value);formatBitexact=true;}
    else if(option.name==='-bitexact')formatBitexact=true;
    else if(option.name==='-f')format=value;
    else if(['-frames','-frames:v','-frames:v:0','-frames:0','-vframes'].includes(option.name)){try{maxFrames=parseFrameLimit(value);}catch(error){invalid(error instanceof Error?error.message:String(error));}}
    else if(option.name==='-map'){if(++maps>1||!['0','0:0','0:v','0:v:0'].includes(value))unsupported('Only one rawvideo stream mapping is supported for ProRes encoding');}
    // prores_ks private options are accepted by the CLI and left unused by prores/prores_aw.
    else if(streamOption(option.name,'-bits_per_mb')||streamOption(option.name,'-quant_mat'))ignored.push(option);
    else if(!['-an','-sn','-dn'].includes(option.name))unsupported('Unsupported ProRes output option: '+option.name);
  }
  if(codec==='prores_ks')unsupported('The prores_ks encoder is not implemented; use prores or prores_aw');
  if(codec!=='prores'&&codec!=='prores_aw')unsupported('ProRes output requires -c:v prores or prores_aw');
  if(format===null&&/\.mov$/i.test(output.url))format='mov';
  if(format!=='mov'&&format!=='framecrc')unsupported('ProRes output supports the mov and framecrc muxers only');
  if(maxFrames!==null&&maxFrames<0n)maxFrames=null;
  const bitexactIdent=flags.bitexact||formatBitexact,{width,height}=dimensions!,geometry=frameGeometry(pixelFormat as ProresEncoderPixelFormat,width,height);
  if(geometry.frameBytes>context.budget.maxBufferBytes||3*geometry.frameBytes>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','ProRes rawvideo frame exceeds the configured payload budget');
  // Native order: open the input, apply encoder options, check overwrite policy, open the encoder.
  context.signal.throwIfAborted();
  const source=await context.filesystem.openRead(input.url);
  const profile=profileText===null?PRORES_PROFILE_UNKNOWN:parseProresProfileOption(profileText);
  await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
  let encoder:ProresEncoder;
  const maxPacketBytes=Math.min(context.budget.maxBufferBytes,0x7fffffff);
  try{encoder=createProresEncoder({width,height,pixelFormat:pixelFormat as ProresEncoderPixelFormat,profile,...(vendor===undefined?{}:{vendor}),interlaced:flags.interlaced,maxPacketBytes,signal:context.signal});}
  catch(error){if(error instanceof ProresError){if(error.code==='invalid-argument')invalid(error.message);if(error.code==='resource-budget')throw new ExecutionError('resource-budget',error.message);unsupported(error.message);}throw error;}
  if(source.size%BigInt(geometry.frameBytes)!==0n)unsupported('Incomplete trailing rawvideo frames are not implemented for ProRes encoding');
  for(const option of ignored)context.reportDiagnostic?.({code:'unused-codec-option',message:`Codec AVOption ${option.name.slice(1).split(':')[0]} has not been used for any stream.`});
  const available=source.size/BigInt(geometry.frameBytes),frames=maxFrames!==null&&maxFrames<available?maxFrames:available;
  if(frames>0x7fffffffn)throw new ExecutionError('resource-budget','ProRes output frame count exceeds the supported range');
  const frameCount=Number(frames),timeBase:Rational={num:rate.den,den:rate.num};
  async function frameAt(index:number):Promise<VideoFrameData>{
    const bytes=await source.readAt(BigInt(index)*BigInt(geometry.frameBytes),geometry.frameBytes,context.signal);
    if(bytes.length!==geometry.frameBytes)throw new ExecutionError('input-read-error','Short rawvideo read');
    const planes:Uint8Array[]=[];let at=0;for(const planeBytes of geometry.planeBytes){planes.push(bytes.subarray(at,at+planeBytes));at+=planeBytes;}
    return {width,height,pixelFormat:pixelFormat!,planes,linesizes:[...geometry.rowBytes],pts:{value:BigInt(index),timeBase},metadata:{}};
  }
  async function* packets():AsyncIterable<MediaPacket>{
    for(let index=0;index<frameCount;index++){context.signal.throwIfAborted();const data=encoder.encode(await frameAt(index)),at=BigInt(index);yield {streamIndex:0,data,pts:at,dts:at,duration:1n,timeBase,flags:1};}
  }
  const abortWith=async(opened:{abort(reason?:unknown):Promise<void>},error:unknown):Promise<never>=>{try{await opened.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'ProRes output failed and output abort failed');}throw error;};
  if(format==='framecrc'){
    context.signal.throwIfAborted();
    const opened=await context.filesystem.openWrite(output.url,{overwrite});
    try{
      const text=new TextEncoder(),lines=[...(formatBitexact?[]:[`#software: ${ffmpegReferenceMuxerSoftware}`]),`#tb 0: ${timeBase.num}/${timeBase.den}`,'#media_type 0: video','#codec_id 0: prores',`#dimensions 0: ${width}x${height}`,'#sar 0: 0/1'];
      await opened.write(text.encode(lines.map(line=>line+'\n').join('')));
      for await(const packet of packets()){const pts=String(packet.pts);await opened.write(text.encode(`0, ${pts.padStart(10)}, ${pts.padStart(10)}, ${'1'.padStart(8)}, ${String(packet.data.length).padStart(8)}, 0x${frameCrcChecksum(packet.data,context.signal).toString(16).padStart(8,'0')}\n`));}
      await opened.commit();
    }catch(error){await abortWith(opened,error);}
    return [output.url];
  }
  // MOV: the mdat size precedes the payload on a sequential handle, so a first
  // bounded pass records packet sizes (and validates the box layout before the
  // output is opened); the second pass re-encodes the identical payload.
  const sizes:number[]=[];
  for await(const packet of packets())sizes.push(packet.data.length);
  const stream={codecTag:encoder.info.codecTag,width,height,timeBase,compressorName:`${bitexactIdent?'Lavc':proresReferenceCodecIdent} ${codec}`,bitsPerCodedSample:encoder.info.bitsPerCodedSample,
    // ffmpeg_enc.c: interlaced DCT on progressive rawvideo frames (no top-field-first flag) reports AV_FIELD_BT.
    fieldOrder:flags.interlaced?5 as const:1 as const};
  const muxOptions={bitexact:formatBitexact,software:ffmpegReferenceMuxerSoftware,maxWriteBytes:context.budget.maxBufferBytes,maxSamples:0x7fffffff,signal:context.signal};
  try{
    if(sizes.reduce((sum,value)=>sum+value,0)+8>0xffffffff)throw new MovMuxError('unsupported','64-bit MOV mdat sizes are not implemented');
    buildMovVideoMoov(stream,sizes,36n,muxOptions);
  }catch(error){if(error instanceof MovMuxError)throw new ExecutionError(error.code==='resource-budget'?'resource-budget':'unsupported-command',error.message);throw error;}
  context.signal.throwIfAborted();
  const opened=await context.filesystem.openWrite(output.url,{overwrite});
  await muxMovVideo(opened,stream,sizes,packets(),muxOptions);
  return [output.url];
}
