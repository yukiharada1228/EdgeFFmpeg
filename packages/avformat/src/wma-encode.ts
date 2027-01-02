// SPDX-License-Identifier: LGPL-2.1-or-later
// WMA v1/v2 encoding of PCM WAV input (-c:a wmav1/wmav2, or the wmav2 default of the asf muxer for .asf/.wma/.wmv and
// -f asf) into the asf muxer or the framecrc/framemd5 listings. Besides the codec this models what the pinned FFmpeg 9.0.2
// CLI does around it: the WAV PCM decoders and the auto-inserted swresample conversion to fltp (exact for the integer
// formats), the buffersink frame size of frame_len with encode.c's silence padding of the last frame, encode_superframe's
// pts (frame pts - initial_padding), ffmpeg_mux's av_packet_rescale_ts to the asf 1/1000 time base (AV_ROUND_NEAR_INF),
// mux.c's avoid_negative_ts (asf_write_header sets AVFMT_AVOID_NEG_TS_MAKE_NON_NEGATIVE) and mux.c's encoder tag, which
// ff_asf_metadata_conv writes as WM/EncodingSettings. asf_write_trailer's header rewrite is produced by a first encoding
// pass, before any output exists. See ../NOTICE-WMA-ENCODER and docs/contributing/wma-encoder-asf-muxer.md.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {WmaEncoder,WmaEncodeError} from '@edge-ffmpeg/avcodec';
import {AsfMuxError,AsfPacketWriter,WavError,WMA_FAMILY_TAGS,asfHeader,frameCrcListing,frameHashListing,openWav,probeWavFormatTag} from '@edge-ffmpeg/containers';
import type {AsfMuxAudioStream,AsfMuxSummary,PacketListing} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {parseAlacIntOption} from './alac-encode.js';
import {parseMp2BitRate} from './mp2-encode-packets.js';
import {executeWma,planWmaCommand} from './wma-decode.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
const bitRateOption=(name:string)=>/^-(?:b:(?:a(?::0)?|0)|ab)$/.test(name);
const AUDIO_MAPS=['0','0:0','0:a','0:a:0','0:a?','0:a:0?'];
const ASF_EXTENSIONS=['asf','wmv','wma'];
/** The "ab" default of the audio encoder options, which the ffmpeg CLI leaves in AVCodecContext.bit_rate. */
const DEFAULT_BIT_RATE=128000;
/** LIBAVFORMAT_IDENT, which mux.c stores as the encoder tag unless bitexact. */
const LAVF_IDENT='Lavf63.1.102';

type WmaOutputFormat='asf'|'framecrc'|'framemd5';
const lastCodec=(command:ParsedCommand)=>command.outputs[0]?.options.filter(option=>codecOption(option.name)).at(-1)?.value;
const declaredFormat=(command:ParsedCommand)=>command.outputs[0]?.options.filter(option=>option.name==='-f').at(-1)?.value;
const extension=(path:string)=>/\.([^./]+)$/.exec(path)?.[1]?.toLowerCase()??'';

/**
 * The single output asks for a WMA encoder, or for the asf muxer (whose default audio codec is wmav2) from an undeclared
 * or -f wav input. Other declared inputs keep their own routes' refusals.
 */
export function wmaEncodeRequested(command:ParsedCommand):boolean{
 if(command.outputs.length!==1||command.inputs.length!==1)return false;
 const codec=lastCodec(command);
 if(codec==='wmav1'||codec==='wmav2')return true;
 const inputFormat=command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value;
 if(inputFormat!==undefined&&inputFormat!=='wav')return false;
 const format=declaredFormat(command);
 if(format==='asf'||format==='asf_stream')return true;
 return format===undefined&&ASF_EXTENSIONS.includes(extension(command.outputs[0]!.url));
}

export interface WmaEncodeRequest {
 readonly inputPath:string;readonly outputPath:string;readonly overwrite:boolean;readonly noOverwrite:boolean;readonly bitexact:boolean;
 readonly codec:'wmav1'|'wmav2';readonly format:WmaOutputFormat;readonly bitRate:number;readonly stripMetadata:boolean;
 /** The raw packet_size muxer option, parsed when the muxer header is written (after the encoder opened). */
 readonly packetSize:string|null;
}
/** Option validation; every refusal happens before the input or any output is opened. */
export function planWmaEncode(command:ParsedCommand,numericProfile:ExpressionNumericProfile):WmaEncodeRequest{
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('WMA encoding requires exactly one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!,inputPath=input.url,outputPath=output.url;
 if([inputPath,outputPath].some(path=>!path.startsWith('/')||path==='/'||path.split('/').includes('..')))unsupported('WMA encoding requires absolute normalized virtual paths');
 if(inputPath.replace(/\/{2,}/g,'/')===outputPath.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
 for(const option of [...command.global,...input.options,...output.options]){
  const flag=['-y','-n','-hide_banner','-bitexact','-vn','-sn','-dn','-an'].includes(option.name);
  if(flag?option.value!==null:typeof option.value!=='string'||option.value.length===0)throw new ExecutionError('invalid-arguments','Invalid WMA encoding option value: '+option.name);
 }
 let overwrite=false,noOverwrite=false,bitexact=false,format:string|null=null,codec:string|null=null,bitRate:string|null=null,stripMetadata=false,packetSize:string|null=null;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(!['-hide_banner','-loglevel','-v'].includes(option.name))unsupported('Unsupported WMA encoding global option: '+option.name);
 }
 for(const option of input.options){
  if(option.name==='-f'){if(option.value!=='wav')unsupported(`WMA encoding is implemented for WAV input only (-f ${option.value})`);}
  else unsupported('Unsupported WMA encoding input option: '+option.name);
 }
 for(const option of output.options){
  if(codecOption(option.name))codec=option.value;
  else if(option.name==='-f')format=option.value;
  else if(bitRateOption(option.name))bitRate=option.value;
  else if(option.name==='-b')unsupported('-b without a stream specifier sets the video bit rate; use -b:a for the WMA encoders');
  else if(option.name==='-packet_size')packetSize=option.value;
  else if(option.name==='-map'){if(!AUDIO_MAPS.includes(option.value??''))unsupported('WMA encoding requires exactly one mapping of the WAV audio stream');}
  else if(option.name==='-map_metadata'){if(!['0','-1'].includes(option.value??''))unsupported('Unsupported WMA encoding metadata mapping');stripMetadata=option.value==='-1';}
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(['-vn','-sn','-dn'].includes(option.name))continue;
  else if(option.name==='-an')unsupported('WMA encoding requires the audio stream to be selected (-an leaves no stream)');
  else if(/^-(sample_fmt|ac|ar)(?::|$)/.test(option.name))unsupported(`${option.name} before the WMA encoders is not implemented (native converts the samples before encoding)`);
  else if(/^-(af|filter)(?::|$)/.test(option.name))throw new ExecutionError('unsupported-filter','Audio filters before WMA encoding are not implemented');
  else if(/^-(ss|t|to|frames|aframes)(?::|$)/.test(option.name))unsupported(`WMA encoding with ${option.name} is not implemented`);
  else if(/^-metadata(?::|$)/.test(option.name))unsupported('Output metadata (-metadata) for the asf muxer is not implemented');
  else unsupported('Unsupported WMA encoding output option: '+option.name);
 }
 let resolved:WmaOutputFormat;
 if(format!==null){
  if(format==='asf'||format==='framecrc'||format==='framemd5')resolved=format;
  else if(format==='asf_stream')return unsupported('The asf_stream muxer is not implemented (the asf muxer is)');
  else return unsupported(`WMA output to the ${format} muxer is not implemented (asf, framecrc and framemd5 are)`);
 }else if(ASF_EXTENSIONS.includes(extension(outputPath)))resolved='asf';
 else return unsupported(`WMA output for ${JSON.stringify(outputPath)} is not implemented (use .asf, .wma or .wmv, or -f asf/framecrc/framemd5)`);
 const selected=codec??(resolved==='asf'?'wmav2':null);
 if(selected===null)return unsupported('framecrc/framemd5 WMA encoding requires -c:a wmav1 or wmav2');
 if(selected==='copy')return unsupported('Stream copy into the asf muxer is not implemented (WAV PCM is encoded with wmav1/wmav2)');
 if(selected!=='wmav1'&&selected!=='wmav2')return unsupported(`The asf muxer is implemented here for the wmav1 and wmav2 encoders only, not ${selected}`);
 if(packetSize!==null&&resolved!=='asf')unsupported('-packet_size is an asf muxer option');
 const b=bitRate===null?BigInt(DEFAULT_BIT_RATE):parseMp2BitRate(bitRate,numericProfile);
 // The encoder refuses below 24000 itself (exit 234); bit rates beyond int range need Native's float saturation.
 if(b>2147483647n)unsupported('WMA bit rates above 2147483647 are not implemented');
 return Object.freeze({inputPath,outputPath,overwrite,noOverwrite,bitexact,codec:selected,format:resolved,bitRate:Number(b),stripMetadata,packetSize});
}

function waitIo<T>(pending:PromiseLike<T>,signal:AbortSignal):Promise<T>{return new Promise((resolve,reject)=>{const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});void Promise.resolve(pending).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});if(signal.aborted){signal.removeEventListener('abort',abort);abort();}});}

type PcmCodec='pcm_u8'|'pcm_s16le'|'pcm_s24le'|'pcm_s32le';
const BYTES:Record<PcmCodec,number>={pcm_u8:1,pcm_s16le:2,pcm_s24le:3,pcm_s32le:4};
interface WavSource {readonly channels:number;readonly sampleRate:number;readonly samples:bigint;frames(frameLen:number,signal:AbortSignal):AsyncGenerator<Float32Array[]>}
/**
 * The accepted WAV input: integer PCM, mono or stereo, converted to binary32 as swresample's conv functions do
 * (u8: (x - 0x80) * 2^-7, s16: x * 2^-15, s24 decoded to s32 and s32: (float)x * 2^-31), framed into frame_len frames
 * with the silence padding of encode.c's pad_last_frame.
 */
async function openWavSource(reader:ReadHandle,request:WmaEncodeRequest,context:BackendContext):Promise<WavSource>{
 const maxReadBytes=Math.min(65536,context.budget.maxBufferBytes);
 let wav;
 try{wav=await openWav(reader,{maxReadBytes,signal:context.signal});}
 catch(error){if(error instanceof WavError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}
 const info=wav.info;
 if(!(info.codec in BYTES))unsupported(`WMA encoding of ${info.codec} input is not implemented (pcm_u8, pcm_s16le, pcm_s24le and pcm_s32le WAV inputs are)`);
 const codec=info.codec as PcmCodec,channels=info.channels,bytes=BYTES[codec],block=bytes*channels;
 if(info.blockAlign!==block)unsupported('WAV block alignment other than the sample size is not implemented');
 // A layout other than mono/stereo changes ff_put_wav_header (WAVEFORMATEXTENSIBLE); three or more channels fail in
 // encode_init, which the encoder reports.
 const mask=info.channelMask;
 if(channels<=2&&mask!==null&&mask!==0&&mask!==(channels===1?4:3))unsupported('WMA encoding is implemented for the mono and stereo channel layouts only');
 if(info.tags&&!request.stripMetadata&&request.format==='asf')unsupported('WAV input metadata (LIST/INFO tags) cannot yet be written by the asf muxer; use -map_metadata -1');
 const samples=info.durationSamples;
 const convert=(data:Uint8Array,at:number):number=>{
  switch(codec){
   case 'pcm_u8':return (data[at]!-0x80)*(1/128);
   case 'pcm_s16le':return ((data[at]!|data[at+1]!<<8)<<16>>16)*(1/32768);
   case 'pcm_s24le':return Math.fround(((data[at]!<<8)|(data[at+1]!<<16)|(data[at+2]!<<24)))*(1/2147483648);
   default:return Math.fround(data[at]!|data[at+1]!<<8|data[at+2]!<<16|data[at+3]!<<24)*(1/2147483648);
  }
 };
 return {channels,sampleRate:info.sampleRate,samples,
  async *frames(frameLen,signal){
   let planes=Array.from({length:channels},()=>new Float32Array(frameLen)),fill=0,pending=new Uint8Array(0);
   for await(const packet of wav.packets(0n,Math.max(block,Math.floor(maxReadBytes/block)*block))){
    signal.throwIfAborted();
    let data=packet.data;
    if(pending.length){const joined=new Uint8Array(pending.length+data.length);joined.set(pending);joined.set(data,pending.length);data=joined;pending=new Uint8Array(0);}
    const whole=Math.floor(data.length/block);
    for(let s=0;s<whole;s++){
     for(let ch=0;ch<channels;ch++)planes[ch]![fill]=convert(data,s*block+ch*bytes);
     if(++fill===frameLen){yield planes;planes=Array.from({length:channels},()=>new Float32Array(frameLen));fill=0;}
    }
    if(whole*block<data.length)pending=data.slice(whole*block);
   }
   // pad_last_frame: the rest of the last frame is silence.
   if(fill)yield planes;
  }};
}

interface EncodedPacket {readonly data:Uint8Array;readonly pts:bigint;readonly duration:bigint}
function openEncoder(request:WmaEncodeRequest,source:WavSource):WmaEncoder{
 try{return new WmaEncoder({version:request.codec==='wmav1'?1:2,sampleRate:source.sampleRate,channels:source.channels,bitRate:request.bitRate});}
 catch(error){
  // encode_init's AVERROR(EINVAL) and ff_wma_init's -1 / AVERROR_PATCHWELCOME: "Error while opening encoder".
  if(error instanceof WmaEncodeError&&error.exitCode!==undefined)throw new ExecutionError('invalid-arguments',error.message,{exitCode:error.exitCode});
  throw new ExecutionError('unsupported-command',error instanceof Error?error.message:String(error));
 }
}
/** Encoder packets in 1/sample_rate: pts = frame pts - initial_padding, duration frame_size. */
async function* encodePackets(request:WmaEncodeRequest,source:WavSource,signal:AbortSignal):AsyncGenerator<EncodedPacket>{
 const encoder=openEncoder(request,source),frameLen=BigInt(encoder.frameLen);let pts=-frameLen;
 for await(const planes of source.frames(encoder.frameLen,signal)){
  let data:Uint8Array;
  try{data=encoder.encode(planes);}
  catch(error){
   if(error instanceof WmaEncodeError&&error.exitCode!==undefined)throw new ExecutionError('invalid-arguments',error.message,{exitCode:error.exitCode});
   throw error;
  }
  yield {data,pts,duration:frameLen};
  pts+=frameLen;
 }
}
/** av_rescale_rnd(a, 1000, sampleRate, AV_ROUND_NEAR_INF): halves away from zero, symmetric for negative values. */
export function rescaleToMilliseconds(a:bigint,sampleRate:number):bigint{
 const c=BigInt(sampleRate),r=c/2n;
 return a<0n?-((-a*1000n+r)/c):(a*1000n+r)/c;
}

/** The asf muxer packets: rescaled to 1/1000, then shifted by mux.c's avoid_negative_ts offset from the first dts. */
async function* asfPackets(packets:AsyncIterable<EncodedPacket>,sampleRate:number){
 let offset:bigint|null=null;
 for await(const packet of packets){
  const ms=rescaleToMilliseconds(packet.pts,sampleRate),duration=rescaleToMilliseconds(packet.duration,sampleRate);
  // av_rescale_q_rnd(-ts, tb, tb, AV_ROUND_UP) is -ts for the single stream.
  if(offset===null)offset=ms<0n?-ms:0n;
  yield {streamIndex:0,data:packet.data,pts:ms+offset,dts:ms+offset,duration,key:false};
 }
}

const te=new TextEncoder();
async function writeHashListing(output:WriteHandle,listing:PacketListing,encoder:{extradata:Uint8Array},request:WmaEncodeRequest,source:WavSource,packets:AsyncIterable<EncodedPacket>,maxWriteBytes:number,signal:AbortSignal):Promise<void>{
 const write=async(text:string)=>{const bytes=te.encode(text);for(let at=0;at<bytes.length;at+=maxWriteBytes){signal.throwIfAborted();await output.write(bytes.subarray(at,at+maxWriteBytes));}};
 const layout=source.channels===1?'mono':'stereo';
 await write(listing.preamble+listing.extradata(encoder.extradata)+(request.bitexact?'':`#software: ${LAVF_IDENT}\n`)+`#tb 0: 1/${source.sampleRate}\n#media_type 0: audio\n#codec_id 0: ${request.codec}\n#sample_rate 0: ${source.sampleRate}\n#channel_layout_name 0: ${layout}\n`+listing.columns);
 for await(const packet of packets){
  const row=listing.row();row.update(packet.data,signal);
  await write(`0, ${String(packet.pts).padStart(10)}, ${String(packet.pts).padStart(10)}, ${String(packet.duration).padStart(8)}, ${String(packet.data.length).padStart(8)}, ${row.finish(1)}\n`);
 }
}

/** -c:a wmav1/wmav2 (or the asf muxer default) from a PCM WAV input. */
export async function executeWmaEncode(command:ParsedCommand,context:BackendContext,numericProfile:ExpressionNumericProfile):Promise<readonly string[]>{
 const signal=context.signal,budget=context.budget,maxWriteBytes=budget.maxBufferBytes;
 const inputPath=command.inputs[0]?.url??'';
 if(command.inputs.length!==1||!inputPath.startsWith('/')||inputPath==='/'||inputPath.split('/').includes('..')){planWmaEncode(command,numericProfile);return unsupported('WMA encoding requires absolute normalized virtual paths');}
 signal.throwIfAborted();
 const handle=await waitIo(context.filesystem.openRead(inputPath),signal);
 const reader:ReadHandle=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)});
 // A WAV carrying WMA itself is the WMA decoder's input: its own route plans (and refuses) the command.
 const tag=await probeWavFormatTag(reader,{maxReadBytes:Math.min(65536,budget.maxBufferBytes),signal});
 const family=tag===null?undefined:WMA_FAMILY_TAGS[tag];
 if(family!==undefined){
  if(family!=='wmav1'&&family!=='wmav2')unsupported(`The ${family} decoder is not implemented; only wmav1 and wmav2 are`);
  planWmaCommand(command);signal.throwIfAborted();
  return executeWma(command,context,reader);
 }
 const request=planWmaEncode(command,numericProfile);
 const declared=command.inputs[0]!.options.some(option=>option.name==='-f');
 if(!declared){
  const head=reader.size>=12n?await waitIo(reader.readAt(0n,12,signal),signal):new Uint8Array(0);
  if(String.fromCharCode(...head.subarray(0,4))!=='RIFF'||String.fromCharCode(...head.subarray(8,12))!=='WAVE')unsupported('WMA encoding is implemented for PCM WAV input only');
 }
 const source=await openWavSource(reader,request,context);
 if(source.samples===0n)unsupported('WMA encoding of an empty WAV input is not implemented');
 const encoder=openEncoder(request,source);
 const stream:AsfMuxAudioStream={codecTag:request.codec==='wmav1'?0x160:0x161,codecName:request.codec,channels:source.channels,sampleRate:source.sampleRate,bitRate:request.bitRate,blockAlign:encoder.blockAlign,extradata:encoder.extradata};
 let packetSize=3200;
 if(request.packetSize!==null){
  // asf_write_header applies the muxer options after the encoder opened: ERANGE (222) or EINVAL (234).
  try{packetSize=parseAlacIntOption(request.packetSize,'packet_size',100,65536,3200,numericProfile);}
  catch(error){
   if(error instanceof ExecutionError&&error.message.startsWith('Unable to parse'))throw new ExecutionError('invalid-arguments',`Error setting option packet_size to value ${request.packetSize}.`,{exitCode:234});
   throw error;
  }
 }
 const metadata:[string,string][]=request.bitexact?[]:[['WM/EncodingSettings',LAVF_IDENT]];
 const muxOptions={packetSize,metadata};
 // Pass 1: every packet is encoded once before any output opens (encoder failures and the trailer's header values).
 let summary:AsfMuxSummary|null=null;
 try{
  if(request.format==='asf'){
   const headerBytes=asfHeader([stream],muxOptions,null).length;
   const counter=new AsfPacketWriter([stream],muxOptions,()=>{});
   for await(const packet of asfPackets(encodePackets(request,source,signal),source.sampleRate))counter.write(packet);
   summary=counter.finish(headerBytes);
  }else for await(const packet of encodePackets(request,source,signal))void packet;
 }catch(error){
  if(error instanceof AsfMuxError)throw new ExecutionError(error.exitCode===undefined?'unsupported-command':'invalid-arguments',error.message,error.exitCode===undefined?{}:{exitCode:error.exitCode});
  throw error;
 }
 await assertOutputPolicy(context,request.outputPath,request.overwrite,request.noOverwrite);
 const group=await openOutputGroup(context.filesystem,[request.outputPath],request.overwrite,signal);
 try{
  const writer=group.writers[0]!;
  if(request.format==='asf'){
   const write=async(bytes:Uint8Array)=>{for(let at=0;at<bytes.length;at+=maxWriteBytes){signal.throwIfAborted();await writer.write(bytes.subarray(at,at+maxWriteBytes));}};
   await write(asfHeader([stream],muxOptions,summary));
   const pending:Uint8Array[]=[];
   const muxer=new AsfPacketWriter([stream],muxOptions,packet=>pending.push(packet));
   for await(const packet of asfPackets(encodePackets(request,source,signal),source.sampleRate)){
    muxer.write(packet);
    while(pending.length)await write(pending.shift()!);
   }
   const final=muxer.finish(0);
   while(pending.length)await write(pending.shift()!);
   if(final.nbPackets!==summary!.nbPackets||final.duration!==summary!.duration)throw new ExecutionError('invalid-data','WMA input changed between encoding passes');
  }else await writeHashListing(writer,request.format==='framemd5'?frameHashListing('md5'):frameCrcListing,encoder,request,source,encodePackets(request,source,signal),maxWriteBytes,signal);
  signal.throwIfAborted();
  await writer.commit();await group.commit();return [request.outputPath];
 }catch(error){
  if(error instanceof OutputGroupError)throw error;
  try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('WMA output cleanup failed',group.effects(),error,[cleanup]);}
  throw error;
 }
}
