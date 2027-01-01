// SPDX-License-Identifier: LGPL-2.1-or-later
// Raw WavPack input (libavformat/wvdec.c + apetag.c) decoded by the PCM paths of libavcodec/wavpack.c to raw PCM,
// WAV and framemd5 outputs through the libswresample conversions Native inserts (audioconvert.c, the NEON fltp->s16
// path on arm64), or stream-copied into the wv muxer (wvenc.c + ff_ape_write_tag) and the matroska muxer
// (A_WAVPACK4, mkv_reformat_wavpack, put_wv_codecpriv). Metadata follows fftools/ffmpeg_mux_init.c copy_meta and
// mux.c's muxer identification. See docs/contributing/wavpack.md.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {WavpackDecoder} from '@edge-ffmpeg/avcodec';
import type {WavpackDecodedFrame} from '@edge-ffmpeg/avcodec';
import {OggDict,WvContainerError,createMatroskaClock,frameHashListing,matroskaWavpackBlock,muxFrameCrc,muxMatroska,muxRawPcm,muxWav,muxWv,openWvDemux,validateMatroskaTags,validateWavOutput,MatroskaMuxError} from '@edge-ffmpeg/containers';
import type {MatroskaTrack,WvDemux,WvPacket} from '@edge-ffmpeg/containers';
import {channelLayoutName} from '@edge-ffmpeg/avutil';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {convertFltpToS16Neon} from '@edge-ffmpeg/swresample';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup} from './output-group.js';
import {addMetadata,copyMeta,identifyMuxer,takeMetadataOptions} from './metadata-mapping.js';
import type {MetadataInput,MetadataMapOption,MetadataOption,MetadataOutput} from './metadata-mapping.js';
import {matroskaOutputBytes} from './matroska-output.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
const bitexactOption=(option:{name:string;value:string|null})=>option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'');
const AUDIO_MAPS=['0','0:0','0:a','0:a:0','0:a?','0:a:0?'];
type PcmCodec='pcm_u8'|'pcm_s16le'|'pcm_s24le'|'pcm_s32le'|'pcm_f32le';
type OutputFormat='u8'|'s16le'|'s24le'|'s32le'|'f32le'|'wav'|'framemd5'|'wv'|'matroska';
const RAW:Readonly<Record<string,PcmCodec>>={u8:'pcm_u8',s16le:'pcm_s16le',s24le:'pcm_s24le',s32le:'pcm_s32le',f32le:'pcm_f32le'};
const WIDTH:Readonly<Record<PcmCodec,number>>={pcm_u8:1,pcm_s16le:2,pcm_s24le:3,pcm_s32le:4,pcm_f32le:4};
export interface WavpackPlan {
 readonly format:OutputFormat;readonly codec:PcmCodec|'copy';readonly overwrite:boolean;readonly noOverwrite:boolean;readonly bitexact:boolean;
 readonly input:string;readonly output:string;
 readonly metadataMaps:readonly MetadataMapOption[];readonly metadataOptions:readonly MetadataOption[];readonly chaptersInputFile:number;
}
/** -f wv declared on the (single) input. */
export function wavpackInputDeclared(command:ParsedCommand):boolean{
 return command.inputs.length===1&&command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value==='wv';
}
/** Parses and refuses every option before the input is read. */
export function planWavpackCommand(command:ParsedCommand):WavpackPlan{
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('WavPack currently requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/'||file.url.split('/').includes('..'))unsupported('WavPack requires absolute normalized virtual paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('WavPack input/output paths must differ');
 let overwrite=false,noOverwrite=false,bitexact=false,format:string|null=null,codec:string|null=null;
 const meta={maps:[] as MetadataMapOption[],metadata:[] as MetadataOption[],chaptersInputFile:2147483647};
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name!=='-hide_banner')unsupported('Unsupported WavPack global option: '+option.name);
 }
 for(const option of input.options){
  if(option.name==='-f'){if(option.value!=='wv')unsupported('Unsupported WavPack input format: '+option.value);}
  else if(codecOption(option.name)){if(option.value!=='wavpack')unsupported('Unsupported WavPack input decoder: '+option.value);}
  else if(bitexactOption(option))continue;
  else unsupported('Unsupported WavPack input option: '+option.name);
 }
 for(const option of output.options){
  if(codecOption(option.name))codec=option.value;
  else if(option.name==='-f')format=option.value;
  else if(option.name==='-map'){if(!AUDIO_MAPS.includes(option.value??''))unsupported('WavPack requires exactly one mapping of the audio stream');}
  else if(bitexactOption(option))bitexact=true;
  else if(['-vn','-sn','-dn'].includes(option.name))continue;
  else if(takeMetadataOptions(option,meta))continue;
  else if(option.name==='-an')unsupported('WavPack output without its audio stream is not implemented');
  else if(['-ac','-ac:a','-ac:a:0','-ar','-ar:a','-ar:a:0','-sample_fmt'].includes(option.name))unsupported('WavPack channel, rate or sample format conversion ('+option.name+') is not implemented');
  else unsupported('Unsupported WavPack output option: '+option.name);
 }
 if(format===null){
  const url=output.url.toLowerCase();
  format=url.endsWith('.wav')?'wav':url.endsWith('.wv')?'wv':url.endsWith('.mkv')||url.endsWith('.mka')?(url.endsWith('.mka')?'matroska-audio':'matroska'):null;
  if(format===null)unsupported('WavPack output requires -f u8, s16le, s24le, s32le, f32le, wav, framemd5, wv or matroska');
 }
 if(format==='matroska-audio'||format==='webm')unsupported('WavPack stream copy is implemented into the matroska muxer (-f matroska, .mkv) only');
 if(!['u8','s16le','s24le','s32le','f32le','wav','framemd5','wv','matroska'].includes(format!))unsupported('Unsupported WavPack output format: '+format);
 const defaults:Record<OutputFormat,string>={u8:'pcm_u8',s16le:'pcm_s16le',s24le:'pcm_s24le',s32le:'pcm_s32le',f32le:'pcm_f32le',wav:'pcm_s16le',framemd5:'pcm_s16le',wv:'wavpack',matroska:'vorbis'};
 const selected=codec??defaults[format as OutputFormat];
 if(selected==='wavpack')unsupported('The wavpack encoder is not implemented; WavPack output requires -c:a copy');
 if(format==='wv'||format==='matroska'){
  if(selected!=='copy')unsupported(`${format==='wv'?'The wv muxer':'Matroska output'} of WavPack input requires -c:a copy (encoding to ${selected} is not implemented here)`);
  if(format==='matroska'&&!bitexact)unsupported('Matroska output requires -bitexact or -fflags +bitexact: native SegmentUID and TrackUID values are random otherwise');
 }else{
  if(selected==='copy')unsupported(`WavPack stream copy is implemented only into the wv and matroska muxers (not ${format})`);
  if(!['pcm_u8','pcm_s16le','pcm_s24le','pcm_s32le','pcm_f32le'].includes(selected))unsupported('Unsupported WavPack output codec: '+selected);
  if(RAW[format!]&&RAW[format!]!==selected)unsupported('Raw PCM mux format must match the selected codec');
 }
 if(meta.chaptersInputFile!==2147483647&&meta.chaptersInputFile>=0)unsupported('WavPack input has no chapters; -map_chapters other than -1 is not implemented');
 return Object.freeze({format:format as OutputFormat,codec:selected as PcmCodec|'copy',overwrite,noOverwrite,bitexact,input:input.url,output:output.url,metadataMaps:meta.maps,metadataOptions:meta.metadata,chaptersInputFile:meta.chaptersInputFile});
}
const containerError=(error:unknown):never=>{
 if(error instanceof WvContainerError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);
 throw error;
};
interface Source {readonly reader:ReadHandle;readonly budget:BackendContext['budget'];readonly signal:AbortSignal}
async function open(source:Source):Promise<WvDemux>{
 try{return await openWvDemux(source.reader,{maxReadBytes:Math.min(65536,source.budget.maxBufferBytes),maxPacketBytes:Math.max(source.budget.maxBufferBytes,Math.floor(source.budget.maxResidentBytes/4)),signal:source.signal});}
 catch(error){return containerError(error);}
}
/** Every packet; a demuxer error ends the stream as Native's "Error during demuxing" does (reported when asked). */
async function* readPackets(source:Source,report:((message:string)=>void)|null):AsyncGenerator<WvPacket>{
 const demux=await open(source),iterator=demux.packets();
 try{
  for(;;){
   const step=await iterator.next();
   if(step.done){
    const end=step.value;
    if(end.kind==='error'&&report){for(const message of end.messages)report(message);report('Error during demuxing: '+(end.code==='patch-welcome'?'Not yet implemented in FFmpeg, patches welcome':'Invalid data found when processing input'));}
    return;
   }
   source.signal.throwIfAborted();
   yield step.value;
  }
 }catch(error){return containerError(error);}
}
/** The block-level properties the route refuses anywhere in the stream: correction (.wvc) and DSD blocks. */
function refuseBlocks(packet:Uint8Array){
 for(let at=0;at+32<=packet.length;){
  const size=(packet[at+4]!|packet[at+5]!<<8|packet[at+6]!<<16|packet[at+7]!<<24)>>>0,flags=(packet[at+24]!|packet[at+25]!<<8|packet[at+26]!<<16|packet[at+27]!<<24)>>>0,end=Math.min(packet.length,at+8+size);
  if(flags&0x80000000)unsupported('WavPack DSD (ID_DSD_BLOCK) streams are not implemented');
  for(let sub=at+32;sub+2<=end;){
   const id=packet[sub]!;let words=packet[sub+1]!,head=2;
   if(id&0x80){words|=(packet[sub+2]??0)<<8|(packet[sub+3]??0)<<16;head=4;}
   if((id&0x3f)===0x0b)unsupported('WavPack correction data (ID_WVC_BITSTREAM, .wvc files) is not implemented');
   if((id&0x3f)===0x0e)unsupported('WavPack DSD (ID_DSD_BLOCK) streams are not implemented');
   sub+=head+words*2;
  }
  at+=8+size;
 }
}
interface DecodedPacket {readonly frame:WavpackDecodedFrame|null;readonly messages:readonly string[];readonly packet:WvPacket}
async function* decodeAll(source:Source,report:((message:string)=>void)|null):AsyncGenerator<DecodedPacket>{
 const decoder=new WavpackDecoder();
 for await(const packet of readPackets(source,report)){
  const result=decoder.decode(packet.data);
  if(result.error==='unsupported-dsd')unsupported('WavPack DSD (ID_DSD_BLOCK) streams are not implemented');
  if(result.error==='unsupported-layout')unsupported(result.messages.at(-1)??'WavPack channel layouts without a native channel order are not implemented');
  yield {frame:result.frame,messages:result.messages,packet};
 }
}
/** Interleaved little-endian output of one decoded frame in the target codec, as swri_audio_convert and the PCM encoder store it. */
export function wavpackFrameToPcm(frame:WavpackDecodedFrame,codec:PcmCodec):Uint8Array{
 const {samples,channels,planes}=frame,width=WIDTH[codec],out=new Uint8Array(samples*channels*width),view=new DataView(out.buffer);
 if(frame.sampleFormat==='fltp'&&codec==='pcm_s16le')return convertFltpToS16Neon(planes as Float32Array[],samples);
 for(let c=0;c<channels;c++){
  const plane=planes[c]!,bits=frame.sampleFormat==='fltp'?new Uint32Array(plane.buffer,plane.byteOffset,plane.length):null;
  for(let i=0;i<samples;i++){
   const at=(i*channels+c)*width,v=plane[i]!;
   if(codec==='pcm_f32le'){
    if(bits){view.setUint32(at,bits[i]!,true);continue;}
    view.setFloat32(at,frame.sampleFormat==='s16p'?v/32768:Math.fround(v)/2147483648,true);continue;
   }
   // The s32 intermediate of the pcm_s24le/pcm_s32le encoders, or u8/s16 directly.
   let s32:number;
   if(frame.sampleFormat==='s16p')s32=v<<16;
   else if(frame.sampleFormat==='s32p')s32=v;
   else{
    // av_clip_uint8(lrintf(x * 128) + 0x80): the long sum is narrowed to the int parameter.
    if(codec==='pcm_u8'){view.setUint8(at,clamp(Number(BigInt.asIntN(32,BigInt.asIntN(64,lrintf(Math.fround(v*128))+0x80n))),0,255));continue;}
    // av_clipl_int32(llrintf(x * 2^31)).
    s32=Number(clampBig(lrintf(Math.fround(v*2147483648)),-2147483648n,2147483647n));
   }
   if(codec==='pcm_u8')view.setUint8(at,((frame.sampleFormat==='s16p'?v>>8:v>>24)+0x80)&255);
   else if(codec==='pcm_s16le')view.setInt16(at,s32>>16,true);
   else if(codec==='pcm_s24le'){const t=s32>>8;out[at]=t&255;out[at+1]=t>>8&255;out[at+2]=t>>16&255;}
   else view.setInt32(at,s32,true);
  }
 }
 return out;
}
const clamp=(v:number,lo:number,hi:number)=>v<lo?lo:v>hi?hi:v;
const clampBig=(v:bigint,lo:bigint,hi:bigint)=>v<lo?lo:v>hi?hi:v;
/** lrintf/llrintf on arm64 (fcvtns): round half to even into int64, saturating; NaN converts to 0. */
function lrintf(x:number):bigint{
 if(Number.isNaN(x))return 0n;
 if(x>=2**63)return (1n<<63n)-1n;
 if(x< -(2**63))return -(1n<<63n);
 const low=Math.floor(x),fraction=x-low;
 return BigInt(fraction<0.5?low:fraction>0.5?low+1:low%2===0?low:low+1);
}
interface StreamInfo {sampleRate:number;channels:number;channelMask:bigint;sampleFormat:string;bits:number;samples:bigint;frames:number;minPts:bigint|null;maxPts:bigint;lastDuration:bigint}
export async function executeWavpack(command:ParsedCommand,context:BackendContext,probed:ReadHandle):Promise<readonly string[]>{
 const plan=planWavpackCommand(command),signal=context.signal,budget=Object.freeze({...context.budget});
 const reader:ReadHandle=Object.freeze({size:probed.size,readAt:probed.readAt.bind(probed)}),source:Source={reader,budget,signal};
 const demux=await open(source);
 // av_channel_layout_from_mask(0) leaves the stream without channels (no channel info in the first block).
 if(!demux.stream.channelMask)unsupported('WavPack streams whose first block carries no channel mask are not implemented');
 // copy_meta: the APE tag text items are the input's global metadata (no stream metadata, no chapters).
 const metadataInput:MetadataInput={url:plan.input,metadata:demux.metadata,streams:[{type:'audio',attachedPic:false,metadata:new OggDict()}],chapters:[],startTimeUs:0n};
 const out:MetadataOutput={metadata:new OggDict(),streams:[{source:{file:0,stream:0},type:'audio',attachedPic:false,metadata:new OggDict()}],chapters:[]};
 copyMeta([metadataInput],out,plan.metadataMaps,plan.chaptersInputFile);
 addMetadata(out,plan.metadataOptions,false);
 if(out.metadata.get('creation_time')!==null)unsupported('creation_time metadata (ff_standardize_creation_time) is not implemented for WavPack outputs');
 // Validate the whole stream before any output exists.
 let packets=0;
 try{for await(const packet of readPackets(source,null)){refuseBlocks(packet.data);packets++;}}catch(error){containerError(error);}
 if(plan.codec==='copy'){
  if(!packets)throw new ExecutionError('invalid-data','No WavPack packets');
  identifyMuxer(out.metadata,plan.bitexact);
  if(plan.format==='wv'){
   await assertOutputPolicy(context,plan.output,plan.overwrite,plan.noOverwrite);
   const group=await openOutputGroup(context.filesystem,[plan.output],plan.overwrite,signal),writer=group.writers[0]!;
   const report=(message:string)=>context.reportDiagnostic?.({code:'invalid-data',message});
   // muxWv reads the packets twice (the sample total, then the bytes); demuxer errors are reported once.
   let pass=0;
   try{
    await muxWv(writer,async function*(){const counting=pass++===0;for await(const packet of readPackets(source,counting?null:report))yield packet.data;},{maxWriteBytes:budget.maxBufferBytes,signal,metadata:out.metadata.entries.map(entry=>[entry.key,entry.value] as const)});
    await group.commit();
   }catch(error){try{await group.abort(error);}catch{}containerError(error);}
   return [plan.output];
  }
  return copyToMatroska(plan,context,source,demux,out);
 }
 if(plan.format==='wav'&&out.metadata.entries.some(entry=>entry.key.toLowerCase()!=='encoder'))unsupported('WavPack metadata other than encoder (the RIFF INFO tags of WAV output) is not implemented');
 // Pass 1: stream parameters and the exact sample count, before any output.
 let info:StreamInfo|null=null,errors=0,frames=0;
 try{
  for await(const {frame,packet} of decodeAll(source,null)){
   if(!frame){errors++;continue;}
   frames++;
   if(frame.samples*frame.channels*4>budget.maxResidentBytes)throw new ExecutionError('resource-budget','WavPack frame exceeds the resident budget');
   if(!info)info={sampleRate:frame.sampleRate,channels:frame.channels,channelMask:frame.channelMask,sampleFormat:frame.sampleFormat,bits:frame.bitsPerRawSample,samples:0n,frames:0,minPts:null,maxPts:0n,lastDuration:0n};
   else if(frame.sampleRate!==info.sampleRate||frame.channels!==info.channels||frame.channelMask!==info.channelMask||frame.sampleFormat!==info.sampleFormat)unsupported('WavPack channel layout, sample rate or sample format changes mid-stream are not implemented');
   info.frames++;info.samples+=BigInt(frame.samples);
   if(info.minPts===null||packet.pts<info.minPts)info.minPts=packet.pts;
   if(packet.pts>=info.maxPts){info.maxPts=packet.pts;info.lastDuration=BigInt(frame.samples);}
  }
 }catch(error){containerError(error);}
 // ffmpeg_dec.c: a decode error rate above -max_error_rate (2/3, binary32) ends Native with status 69 after its output.
 if((frames||errors)&&Math.fround(Math.fround(errors)/Math.fround(frames+errors))>Math.fround(2/3))unsupported(`WavPack decode error rate ${errors}/${frames+errors} exceeds -max_error_rate (Native writes its output and exits with status 69); not implemented`);
 if(!info)throw new ExecutionError('invalid-data','No decodable WavPack frame');
 const stream:StreamInfo=info,pcmCodec=plan.codec as PcmCodec;
 if(plan.format==='wav')try{validateWavOutput({codec:pcmCodec,channels:stream.channels,sampleRate:stream.sampleRate,channelMask:stream.channelMask},stream.samples,{metadataProfile:'ffmpeg-9.0.2',bitexact:plan.bitexact});}catch(error){throw new ExecutionError('unsupported-command',error instanceof Error?error.message:String(error));}
 const timeBase={num:1n,den:BigInt(stream.sampleRate)};
 await assertOutputPolicy(context,plan.output,plan.overwrite,plan.noOverwrite);
 const group=await openOutputGroup(context.filesystem,[plan.output],plan.overwrite,signal),writer=group.writers[0]!;
 const report=(message:string)=>context.reportDiagnostic?.({code:'invalid-data',message});
 async function* mediaPackets():AsyncGenerator<MediaPacket>{
  let position=0n;
  for await(const {frame,messages,packet} of decodeAll(source,report)){
   for(const message of messages)report(message);
   if(!frame){report('Error submitting packet to decoder: Invalid data found when processing input');continue;}
   if(frame.sampleRate!==stream.sampleRate||frame.channels!==stream.channels||frame.channelMask!==stream.channelMask||frame.sampleFormat!==stream.sampleFormat)throw new ExecutionError('invalid-data','WavPack stream changed between passes');
   // framemd5 rows carry the packet timestamps; the raw and WAV muxers write the frames back to back.
   const data=wavpackFrameToPcm(frame,pcmCodec),pts=plan.format==='framemd5'?packet.pts:position;
   position+=BigInt(frame.samples);
   yield {streamIndex:0,data,pts,dts:pts,duration:BigInt(frame.samples),timeBase,flags:1};
  }
 }
 const factSamples=stream.minPts===null?stream.samples:stream.maxPts-stream.minPts+stream.lastDuration;
 try{
  if(plan.format==='framemd5')await muxFrameCrc(writer,{codec:pcmCodec,sampleRate:stream.sampleRate,channelLayout:channelLayoutName(stream.channelMask)},mediaPackets(),{maxWriteBytes:budget.maxBufferBytes,signal,bitexact:plan.bitexact,metadataProfile:'ffmpeg-9.0.2',listing:frameHashListing('md5')});
  else if(plan.format==='wav')await muxWav(writer,{codec:pcmCodec,channels:stream.channels,sampleRate:stream.sampleRate,channelMask:stream.channelMask},mediaPackets(),{sampleCount:stream.samples,maxWriteBytes:budget.maxBufferBytes,signal,metadataProfile:'ffmpeg-9.0.2',bitexact:plan.bitexact,...(factSamples>=0n&&factSamples<=0xffffffffn?{factSamples}:{})});
  else await muxRawPcm(writer,{codec:pcmCodec,channels:stream.channels,sampleRate:stream.sampleRate,channelMask:stream.channelMask<=0xffffffffn?Number(stream.channelMask):null},mediaPackets(),{sampleCount:stream.samples,maxWriteBytes:budget.maxBufferBytes,signal});
  await group.commit();
 }catch(error){try{await group.abort(error);}catch{}containerError(error);}
 return [plan.output];
}
/**
 * Stream copy into the matroska muxer: A_WAVPACK4 with the 2-byte version extradata as CodecPrivate, Channels and
 * BitDepth from the parameters avformat_find_stream_info takes from the first decoded frame (bits_per_raw_sample),
 * blocks reformatted by mkv_reformat_wavpack, timestamps from the demuxer (1/sample_rate).
 */
async function copyToMatroska(plan:WavpackPlan,context:BackendContext,source:Source,demux:WvDemux,out:MetadataOutput):Promise<readonly string[]>{
 let first:WavpackDecodedFrame|null=null;
 try{for await(const {frame} of decodeAll(source,null))if(frame){first=frame;break;}}catch(error){containerError(error);}
 if(!first)unsupported('Matroska copy of a WavPack stream without a decodable packet (no codec parameters) is not implemented');
 const decoded=first!;
 if(decoded.sampleRate!==demux.stream.sampleRate)unsupported('Matroska copy of a WavPack stream whose decoder and demuxer sample rates differ is not implemented');
 const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
 const globalTags=out.metadata.entries.map(entry=>{try{return [decoder.decode(Uint8Array.from(entry.key,c=>c.charCodeAt(0))),decoder.decode(Uint8Array.from(entry.value,c=>c.charCodeAt(0)))] as [string,string];}catch{return unsupported('Non-UTF-8 metadata is not implemented for Matroska output');}});
 try{validateMatroskaTags(globalTags,'global');}catch(error){if(error instanceof MatroskaMuxError)unsupported(error.message);throw error;}
 const track:MatroskaTrack={type:'audio',codecId:'A_WAVPACK4',codecPrivate:Uint8Array.of(demux.stream.version&255,demux.stream.version>>8&255),language:'und',isDefault:false,defaultDuration:null,
  audio:{channels:decoded.channels,sampleRate:demux.stream.sampleRate,bitDepth:decoded.bitsPerRawSample},tags:[]};
 await assertOutputPolicy(context,plan.output,plan.overwrite,plan.noOverwrite);
 const clock=createMatroskaClock(1),timeBase={num:1n,den:BigInt(demux.stream.sampleRate)};
 const report=(message:string)=>context.reportDiagnostic?.({code:'invalid-data',message});
 async function* packets(){
  for await(const packet of readPackets(source,report)){
   const data=matroskaWavpackBlock(packet.data);
   if(!data)throw new ExecutionError('invalid-data','Invalid WavPack packet for Matroska');
   yield clock.packet(0,{pts:packet.pts,dts:packet.pts,duration:packet.duration,timeBase,keyframe:true,data},'audio',true);
  }
 }
 const group=await openOutputGroup(context.filesystem,[plan.output],plan.overwrite,context.signal);
 try{
  await muxMatroska(group.writers[0]!,[track],packets(),{globalTags,maxOutputBytes:matroskaOutputBytes(context.budget.maxResidentBytes),maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});
  await group.commit();
 }catch(error){try{await group.abort(error);}catch{}containerError(error);}
 return [plan.output];
}
