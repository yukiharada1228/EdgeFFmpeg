// SPDX-License-Identifier: LGPL-2.1-or-later
// HuffYUV/FFVHuff CLI routes: declared rawvideo -> huffyuv/ffvhuff -> AVI,
// framecrc or rawvideo packets, and AVI (HFYU/FFVH) -> decoded rawvideo or
// framecrc. Option semantics follow pinned huffyuvenc.c AVOptions and
// libavutil/opt.c set_string_number/set_string_bool. See ../../avcodec/NOTICE-HUFFYUV.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {compileExpression,parseVideoFrameRate,parseVideoSize,pixelLayout} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {createHuffyuvDecoder,createHuffyuvEncoder,huffyuvEncoderFormat,HuffyuvError} from '@edge-ffmpeg/avcodec';
import type {HuffyuvCodec,HuffyuvPredictor} from '@edge-ffmpeg/avcodec';
import {AviDemuxError,AviMuxError,aviFourcc,muxAviVideo,muxEncodedVideo,muxRawVideo,muxRawVideoFrameCrc,openAviFile,openAviVideo,planAviVideo} from '@edge-ffmpeg/containers';
import type {AviCodedVideoStream} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {resolveVideoCodecOptions,parseVideoDecoderThreads,parseVideoThreadCount,parseVideoThreadType} from './video-codec-options.js';
import {videoOptionMatches} from './video-output/stream-option.js';
import {rawVideoDecodedRate} from './raw-video-rate.js';

const huffyuvCodecs=new Set(['huffyuv','ffvhuff']);
const codecNames=['-c','-codec','-vcodec'];
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const invalid=(message:string,exitCode=234):never=>{throw new ExecutionError('invalid-arguments',message,{exitCode});};
const isCodecOption=(name:string)=>codecNames.includes(name.split(':')[0]!);
function selectedCodec(options:readonly Option[]):string|undefined{
 let codec:string|undefined;
 for(const option of options)if(isCodecOption(option.name)){let matches:boolean;try{matches=option.name==='-vcodec'||videoOptionMatches(option.name);}catch{matches=false;}if(matches)codec=option.value??undefined;}
 return codec;
}
const declaredFormat=(options:readonly Option[])=>options.filter(option=>option.name==='-f').at(-1)?.value;
/** Routing predicate for the encode route: one declared-rawvideo input encoded with huffyuv/ffvhuff. AVI inputs are routed by aviInputIsHuffyuv. */
export function wantsHuffyuv(command:ParsedCommand):boolean{
 if(command.inputs.length!==1||command.outputs.length!==1)return false;
 const input=command.inputs[0]!,output=command.outputs[0]!;
 return declaredFormat(input.options)==='rawvideo'&&huffyuvCodecs.has(selectedCodec(output.options)??'');
}
const huffyuvTags=new Set([aviFourcc('HFYU'),aviFourcc('FFVH')]);
/**
 * Routing predicate for an AVI input (declared or probed): true when it carries an HFYU/FFVH video stream
 * (BITMAPINFOHEADER compression, as avidec.c picks the decoder). Headers the shared AVI reader cannot parse stay
 * on the rawvideo/PCM AVI route, which reports the failure; aborts propagate.
 */
export async function aviInputIsHuffyuv(command:ParsedCommand,context:BackendContext):Promise<boolean>{
 const input=command.inputs[0];
 if(command.inputs.length!==1||command.outputs.length!==1||!input||!input.url.startsWith('/')||input.url==='/')return false;
 try{
  const opened=await context.filesystem.openRead(input.url);
  const file=await openAviFile(Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)}),{maxReadBytes:context.budget.maxBufferBytes,signal:context.signal,maxChunks:Math.max(1,Math.floor(context.budget.maxResidentBytes/64))});
  return file.streams.some(stream=>stream.type==='video'&&huffyuvTags.has(stream.codecTag));
 }catch(error){context.signal.throwIfAborted();void error;return false;}
}

function mapCodecError(error:unknown):never{
 if(error instanceof HuffyuvError){
  if(error.code==='invalid-arguments')throw new ExecutionError('invalid-arguments',error.message,{exitCode:234});
  if(error.code==='resource-budget')throw new ExecutionError('resource-budget',error.message);
  if(error.code==='invalid-data')throw new ExecutionError('invalid-data',error.message,{exitCode:183});
  throw new ExecutionError('unsupported-command',error.message);
 }
 if(error instanceof AviMuxError||error instanceof AviDemuxError){
  if(error.code==='resource-budget')throw new ExecutionError('resource-budget',error.message);
  if(error.code==='invalid-data')throw new ExecutionError('invalid-data',error.message,{exitCode:183});
  throw new ExecutionError('unsupported-command',error.message);
 }
 throw error;
}

/** AV_OPT_TYPE_INT through av_expr_parse_and_eval with the option's named constants, then range check and llrint. */
function parseIntOption(text:string,name:string,min:number,max:number,constants:Record<string,number>,numericProfile:ExpressionNumericProfile):number{
 // Both options default to 0.
 const names={...constants,default:0,max,min,none:0,all:-1};
 let value:number;
 if(Object.hasOwn(constants,text))value=constants[text]!;
 else{try{value=compileExpression(text,{numericProfile,constants:Object.keys(names)})(Float64Array.from(Object.values(names)));}catch{return invalid(`Unable to parse "${name}" option value "${text}"`);}}
 if(Number.isNaN(value))return unsupported(`NaN ${name} option values are not supported`);
 if(value<min||value>max)return invalid(`Value ${value} for parameter '${name}' out of range [${min} - ${max}]`,222);
 const low=Math.floor(value),fraction=value-low;return fraction<.5?low:fraction>.5?low+1:low%2===0?low:low+1;
}
/** AV_OPT_TYPE_BOOL: auto, named truth values or a whole strtol decimal. */
function parseBoolOption(text:string,name:string):number{
 let value:number;
 if(text==='auto')value=-1;
 else if(['true','y','yes','enable','enabled','on'].includes(text.toLowerCase()))value=1;
 else if(['false','n','no','disable','disabled','off'].includes(text.toLowerCase()))value=0;
 else if(/^\s*[+-]?\d+$/.test(text))value=Number(text);
 else return invalid(`Unable to parse "${name}" option value "${text}" as boolean`);
 if(value<0||value>1)return invalid(`Unable to parse "${name}" option value "${text}" as boolean`);
 return value;
}

interface GlobalPolicy {overwrite:boolean;noOverwrite:boolean}
function globals(command:ParsedCommand):GlobalPolicy{
 let overwrite=false,noOverwrite=false;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name!=='-hide_banner')unsupported(`Unsupported HuffYUV global option: ${option.name}`);
 }
 return {overwrite,noOverwrite};
}
const bitexactOption=(option:Option)=>option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'');
function frameLimit(value:string|null):bigint|null{try{return parseFrameLimit(value??'');}catch(error){return invalid(error instanceof Error?error.message:String(error));}}
const isFrameOption=(name:string)=>['-frames','-frames:v','-frames:v:0','-frames:0','-vframes'].includes(name);
const isMapOption=(option:Option)=>option.name==='-map'&&['0','0:0','0:v','0:v:0'].includes(option.value??'');
function absolutePaths(command:ParsedCommand){
 const input=command.inputs[0]!,output=command.outputs[0]!;
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/')unsupported('HuffYUV routes require absolute virtual file paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
}
async function readExact(source:{readAt(offset:bigint,length:number,signal?:AbortSignal):Promise<Uint8Array>},offset:bigint,length:number,maxRead:number,signal:AbortSignal):Promise<Uint8Array>{
 const out=new Uint8Array(length);let filled=0;
 while(filled<length){signal.throwIfAborted();const want=Math.min(maxRead,length-filled),chunk=await source.readAt(offset+BigInt(filled),want,signal);signal.throwIfAborted();if(!(chunk instanceof Uint8Array)||chunk.length<1||chunk.length>want)throw new ExecutionError('invalid-data','Unexpected rawvideo read length',{exitCode:183});out.set(chunk,filled);filled+=chunk.length;}
 return out;
}

export async function executeHuffyuv(command:ParsedCommand,context:BackendContext,numericProfile:ExpressionNumericProfile):Promise<readonly string[]>{
 try{
  return declaredFormat(command.inputs[0]!.options)==='avi'?await decodeRoute(command,context):await encodeRoute(command,context,numericProfile);
 }catch(error){return mapCodecError(error);}
}

async function encodeRoute(command:ParsedCommand,context:BackendContext,numericProfile:ExpressionNumericProfile):Promise<readonly string[]>{
 const policy=globals(command);absolutePaths(command);
 const input=command.inputs[0]!,output={...command.outputs[0]!,options:resolveVideoCodecOptions(command.outputs[0]!.options,true)};
 let width=0,height=0,pixelFormat='yuv420p',frameRate:Rational={num:25n,den:1n};
 for(const option of input.options){
  if(option.name==='-f'||bitexactOption(option))continue;
  if(option.name==='-video_size'||option.name==='-s'){try{({width,height}=parseVideoSize(option.value??''));}catch{invalid('Invalid raw video input size');}}
  else if(option.name==='-pixel_format'||option.name==='-pix_fmt')pixelFormat=option.value??'';
  else if(option.name==='-framerate'){try{frameRate=parseVideoFrameRate(option.value??'',numericProfile);}catch(error){invalid(error instanceof Error?error.message:String(error));}}
  else if(isCodecOption(option.name)){if(selectedCodec([option])!==undefined&&option.value!=='rawvideo')unsupported('Declared rawvideo requires the rawvideo decoder');}
  else if(option.name.split(':')[0]==='-threads')parseVideoDecoderThreads(option.value??'',numericProfile);
  else if(option.name.split(':')[0]==='-thread_type')parseVideoThreadType(option.value??'',numericProfile);
  else unsupported(`Unsupported raw video input option: ${option.name}`);
 }
 if(!width||!height)invalid('Raw video input requires -video_size');
 if(pixelFormat==='gray8')pixelFormat='gray';
 const codec=selectedCodec(output.options) as HuffyuvCodec;
 let format:string|undefined,outputPixel:string|null=null,maxFrames:bigint|null=null,bitexact=false,interlaced=false,predictor:HuffyuvPredictor=0,contextTables=false,nonDeterministic=0,maps=0;
 let threads=0,threadType=3;
 for(const option of output.options){
  const base=option.name.split(':')[0]!,specifier=option.name.slice(base.length);
  if(option.name==='-f'){format=option.value??'';continue;}
  if(isCodecOption(option.name))continue;
  if(bitexactOption(option)){bitexact=true;continue;}
  if(base==='-pred'){predictor=parseIntOption(option.value??'','pred',0,2,{left:0,plane:1,median:2},numericProfile) as HuffyuvPredictor;continue;}
  if(base==='-context'||base==='-non_deterministic'){
   if(!['',':v',':v:0',':0'].includes(specifier))unsupported('Unsupported HuffYUV option stream specifier');
   // huffyuv's AVClass skips the ffvhuff-only context option: native leaves it unused.
   if(base==='-context'){if(codec==='ffvhuff')contextTables=parseIntOption(option.value??'','context',0,1,{},numericProfile)===1;}
   else nonDeterministic=parseBoolOption(option.value??'','non_deterministic');
   continue;
  }
  if(base==='-flags'){
   const text=option.value??'',tokens=text.match(/[+-]?[^+-]+/g);
   if(!tokens||tokens.join('')!==text)unsupported('Unsupported HuffYUV codec flags');
   let ilme:boolean=/^[+-]/.test(text)?interlaced:false;
   for(const token of tokens!){const flag=token.replace(/^[+-]/,'');if(flag==='ilme')ilme=!token.startsWith('-');else if(flag!=='bitexact')unsupported(`Unsupported HuffYUV codec flag: ${flag}`);}
   interlaced=ilme;continue;
  }
  if(option.name==='-pix_fmt'){outputPixel=(option.value??'').replace(/^\+/,'');continue;}
  if(isFrameOption(option.name)){maxFrames=frameLimit(option.value);continue;}
  if(base==='-threads'){threads=parseVideoThreadCount(option.value??'',numericProfile,'encoder');continue;}
  if(base==='-thread_type'){threadType=parseVideoThreadType(option.value??'',numericProfile);continue;}
  if(option.name==='-map'){if(!isMapOption(option)||++maps>1)unsupported('Only one raw video stream mapping is supported');continue;}
  if(['-an','-sn','-dn'].includes(option.name))continue;
  unsupported(`Unsupported HuffYUV output option: ${option.name}`);
 }
 if(format===undefined&&/\.avi$/i.test(output.url))format='avi';
 if(format!=='avi'&&format!=='framecrc'&&format!=='rawvideo')unsupported('HuffYUV output requires the avi, framecrc or rawvideo format');
 if(outputPixel==='gray8')outputPixel='gray';
 if(outputPixel!==null&&outputPixel!==pixelFormat)unsupported('HuffYUV output pixel-format conversion is not implemented');
 // frame_thread_encoder.c keeps frame threads for context=1 only when non_deterministic is set; output then depends on scheduling.
 // ff_frame_thread_encoder_init: context=1 without non_deterministic forces one thread; otherwise more than 64 frame threads fail.
 if((threadType&1)&&threads>64&&!(contextTables&&nonDeterministic===0))invalid('Encoder frame thread count exceeds 64');
 if(contextTables&&nonDeterministic===1)unsupported('Non-deterministic multi-threaded context=1 HuffYUV encoding is not reproducible; refused');
 let layout:ReturnType<typeof pixelLayout>;try{layout=pixelLayout(pixelFormat,width,height);}catch{return unsupported(`Unsupported raw video pixel format: ${pixelFormat}`);}
 huffyuvEncoderFormat(codec,layout.pixelFormat);
 const budget=context.budget;
 if(layout.bytes>budget.maxBufferBytes||3*layout.bytes+3*(4*width+16)>budget.maxResidentBytes)throw new ExecutionError('resource-budget','HuffYUV frame buffers exceed the configured payload budget');
 const encoderOptions={codec,width,height,pixelFormat:layout.pixelFormat,predictor,context:contextTables,interlaced,maxPacketBytes:budget.maxBufferBytes,signal:context.signal};
 let encoder=createHuffyuvEncoder(encoderOptions);
 context.signal.throwIfAborted();
 const source=await context.filesystem.openRead(input.url),available=source.size/BigInt(layout.bytes);
 if(source.size%BigInt(layout.bytes)!==0n)unsupported('Partial trailing rawvideo frames are not supported for HuffYUV encoding');
 const frameCount=Number(maxFrames!==null&&maxFrames<available?maxFrames:available);
 if(!Number.isSafeInteger(frameCount)||frameCount<1)unsupported('HuffYUV encoding requires at least one complete input frame');
 // Native uses the rawvideo stream-info rate for the encoder clock; a differing rate retimes frames.
 const encoderRate=rawVideoDecodedRate(frameRate,available,layout.bytes);
 if(encoderRate.num!==frameRate.num||encoderRate.den!==frameRate.den)unsupported('This input frame rate is retimed by native stream probing; not supported for HuffYUV encoding');
 const timeBase={num:frameRate.den,den:frameRate.num};
 async function* frames(){
  for(let index=0;index<frameCount;index++){
   const data=await readExact(source,BigInt(index)*BigInt(layout.bytes),layout.bytes,budget.maxBufferBytes,context.signal);
   yield {width,height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:null,metadata:{}};
  }
 }
 async function* packets(){for await(const frame of frames())yield encoder.encode(frame);}
 const writeOptions={bitexact,metadataProfile:'ffmpeg-9.0.2' as const,maxWriteBytes:budget.maxBufferBytes,signal:context.signal};
 if(format==='avi'){
  // Planning pass: packet sizes determine the header counters and index before any output opens.
  const sizes:number[]=[];for await(const packet of packets())sizes.push(packet.length);
  const stream:AviCodedVideoStream={width,height,codecTag:codec==='huffyuv'?'HFYU':'FFVH',bitsPerCodedSample:encoder.bitsPerCodedSample,extradata:encoder.extradata,timeBase,bitRate:200000};
  planAviVideo(stream,sizes,writeOptions);
  encoder=createHuffyuvEncoder(encoderOptions);
  await assertOutputPolicy(context,output.url,policy.overwrite,policy.noOverwrite);
  context.signal.throwIfAborted();const opened=await context.filesystem.openWrite(output.url,{overwrite:policy.overwrite});
  await muxAviVideo(opened,stream,sizes,packets(),writeOptions);
 }else{
  await assertOutputPolicy(context,output.url,policy.overwrite,policy.noOverwrite);
  context.signal.throwIfAborted();const opened=await context.filesystem.openWrite(output.url,{overwrite:policy.overwrite});
  await muxEncodedVideo(opened,{codecName:codec,width,height,extradata:encoder.extradata,timeBase},packets(),{...writeOptions,format:format as 'framecrc'|'rawvideo'});
 }
 return [output.url];
}

async function decodeRoute(command:ParsedCommand,context:BackendContext):Promise<readonly string[]>{
 const policy=globals(command);absolutePaths(command);
 const input=command.inputs[0]!,output=command.outputs[0]!;
 let declaredCodec:string|undefined;
 for(const option of input.options){
  if(option.name==='-f'||bitexactOption(option))continue;
  if(isCodecOption(option.name)){const value=selectedCodec([option]);if(value!==undefined)declaredCodec=value;continue;}
  if(option.name.split(':')[0]==='-threads'||option.name.split(':')[0]==='-thread_type')continue;
  unsupported(`Unsupported AVI input option: ${option.name}`);
 }
 let format:string|undefined,outputPixel:string|null=null,maxFrames:bigint|null=null,bitexact=false,maps=0;
 for(const option of output.options){
  if(option.name==='-f'){format=option.value??'';continue;}
  if(isCodecOption(option.name)){const value=selectedCodec([option]);if(value!==undefined&&value!=='rawvideo')unsupported('Decoded AVI output supports only the rawvideo encoder');continue;}
  if(bitexactOption(option)){bitexact=true;continue;}
  if(option.name==='-pix_fmt'){outputPixel=(option.value??'').replace(/^\+/,'');continue;}
  if(isFrameOption(option.name)){maxFrames=frameLimit(option.value);continue;}
  if(option.name==='-map'){if(!isMapOption(option)||++maps>1)unsupported('Only one AVI video stream mapping is supported');continue;}
  if(['-an','-sn','-dn'].includes(option.name))continue;
  unsupported(`Unsupported decoded AVI output option: ${option.name}`);
 }
 if(format!=='rawvideo'&&format!=='framecrc')unsupported('Decoded AVI output requires the rawvideo or framecrc format');
 const budget=context.budget;
 context.signal.throwIfAborted();
 const source=await context.filesystem.openRead(input.url);
 const avi=await openAviVideo(source,{maxHeaderBytes:Math.min(budget.maxBufferBytes,1<<20),maxPacketBytes:budget.maxBufferBytes,maxReadBytes:budget.maxBufferBytes,signal:context.signal}),info=avi.info;
 if(declaredCodec!==undefined&&declaredCodec!==info.codec)unsupported(`Declared decoder ${declaredCodec} does not match the AVI ${info.codec} stream`);
 const decoder=createHuffyuvDecoder({codec:info.codec,width:info.width,height:info.height,extradata:info.extradata,bitsPerCodedSample:info.bitsPerCodedSample,maxFrameBytes:budget.maxBufferBytes,signal:context.signal});
 const pixelFormat=decoder.info.pixelFormat,layout=pixelLayout(pixelFormat,info.width,info.height);
 if(outputPixel!==null&&outputPixel!==pixelFormat)unsupported('Decoded HuffYUV pixel-format conversion is not implemented');
 if(2*layout.bytes+budget.maxBufferBytes>budget.maxResidentBytes)throw new ExecutionError('resource-budget','HuffYUV decode buffers exceed the configured payload budget');
 const frameCount=maxFrames!==null&&maxFrames<BigInt(info.frameCount)?Number(maxFrames):info.frameCount;
 if(frameCount<1)unsupported('Decoding requires at least one AVI video frame');
 const timeBase=info.timeBase,frameRate={num:timeBase.den,den:timeBase.num};
 async function* packets():AsyncIterable<MediaPacket>{
  for await(const packet of avi.packets(frameCount)){
   const frame=decoder.decode(packet.data),data=new Uint8Array(layout.bytes);
   for(const [index,plane]of layout.planes.entries())data.set(frame.planes[index]!.subarray(0,plane.bytes),plane.offset);
   yield {streamIndex:0,data,pts:BigInt(packet.index),dts:BigInt(packet.index),duration:1n,timeBase:{num:timeBase.num,den:timeBase.den},flags:1};
  }
 }
 await assertOutputPolicy(context,output.url,policy.overwrite,policy.noOverwrite);
 context.signal.throwIfAborted();const opened=await context.filesystem.openWrite(output.url,{overwrite:policy.overwrite});
 const parameters={width:info.width,height:info.height,pixelFormat,frameRate},options={metadataProfile:'ffmpeg-9.0.2' as const,frameCount:BigInt(frameCount),maxWriteBytes:budget.maxBufferBytes,bitexact,signal:context.signal};
 if(format==='framecrc')await muxRawVideoFrameCrc(opened,parameters,packets(),options);else await muxRawVideo(opened,parameters,packets(),options);
 return [output.url];
}
