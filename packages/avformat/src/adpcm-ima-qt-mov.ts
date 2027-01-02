// SPDX-License-Identifier: LGPL-2.1-or-later
// adpcm_ima_qt encoding of WAV input into the mov muxer (-c:a adpcm_ima_qt with -f mov or a .mov output): the pcm_s16le
// WAV decoder feeds the encoder through fftools' 64-sample buffersink frames, the last one padded by encode.c
// pad_last_frame (no AV_CODEC_CAP_SMALL_LAST_FRAME) and keeping its real duration, and libavformat/movenc.c writes the
// 'ima4' track (mov_init's audio_vbr rule, SoundDescription v1, chan). Every other MOV-family muxer has no ima4 tag
// ("Could not find tag", exit 234). See ../../avcodec/NOTICE-ADPCM-QT-SWF-YAMAHA and ../../containers/NOTICE-MOVENC.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import type {ExpressionNumericProfile,MediaPacket} from '@edge-ffmpeg/avutil';
import {ADPCM_IMA_QT_FRAME_SIZE,AdpcmCodecError,createAdpcmEncoder} from '@edge-ffmpeg/avcodec';
import {muxMovVariant,openWav,WavError} from '@edge-ffmpeg/containers';
import type {MovVariantStream,Mp4MuxTrack} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {parseAvOptionInt} from './video-codec-options.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
const MOV_FAMILY_UNTAGGED=['mp4','ipod','3gp','3g2','psp','ismv','f4v'],UNTAGGED_EXTENSIONS=['mp4','m4a','m4b','m4v','3gp','3g2','psp','ismv','f4v'];
/** The muxer av_guess_format picks for the single output: 'mov', an untagged MOV-family muxer, or null (another route). */
function movFormat(command:ParsedCommand):'mov'|'untagged'|null{
 const output=command.outputs[0]!,format=output.options.filter(option=>option.name==='-f').at(-1)?.value??null;
 if(format!==null)return format==='mov'?'mov':MOV_FAMILY_UNTAGGED.includes(format)?'untagged':null;
 const extension=/\.([^./]+)$/.exec(output.url)?.[1]?.toLowerCase()??'';
 return extension==='mov'?'mov':UNTAGGED_EXTENSIONS.includes(extension)?'untagged':null;
}
const ROUTED=['adpcm_ima_qt','adpcm_swf','adpcm_yamaha'];
/** The single output asks for the adpcm_ima_qt (or adpcm_swf / adpcm_yamaha) encoder in a MOV-family muxer. */
export function adpcmImaQtMovRequested(command:ParsedCommand):boolean{
 if(command.outputs.length!==1)return false;
 if(!ROUTED.includes(command.outputs[0]!.options.filter(option=>codecOption(option.name)).at(-1)?.value??''))return false;
 return movFormat(command)!==null;
}
function waitIo<T>(pending:PromiseLike<T>,signal:AbortSignal):Promise<T>{return new Promise((resolve,reject)=>{const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});void Promise.resolve(pending).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});if(signal.aborted){signal.removeEventListener('abort',abort);abort();}});}

interface Request {readonly inputPath:string;readonly outputPath:string;readonly overwrite:boolean;readonly noOverwrite:boolean;readonly bitexact:boolean;readonly stripMetadata:boolean;readonly untagged:boolean;readonly blockSizeGiven:boolean}
/** Option validation; every refusal happens before the input or any output is opened. */
function compileRequest(command:ParsedCommand,numericProfile:ExpressionNumericProfile):Request{
 if(command.inputs.length!==1)unsupported('adpcm_ima_qt MOV encoding requires exactly one input');
 const input=command.inputs[0]!,output=command.outputs[0]!,inputPath=input.url,outputPath=output.url;
 if([inputPath,outputPath].some(path=>!path.startsWith('/')||path==='/'||path.split('/').includes('..')))unsupported('adpcm_ima_qt MOV encoding requires absolute normalized virtual paths');
 if(inputPath.replace(/\/{2,}/g,'/')===outputPath.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
 for(const option of [...command.global,...input.options,...output.options]){
  const flag=['-y','-n','-hide_banner','-bitexact','-vn','-sn','-dn','-an'].includes(option.name);
  if(flag?option.value!==null:typeof option.value!=='string'||option.value.length===0)throw new ExecutionError('invalid-arguments','Invalid adpcm_ima_qt option value: '+option.name);
 }
 let overwrite=false,noOverwrite=false,bitexact=false,stripMetadata=false,blockSizeGiven=false;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name!=='-hide_banner')unsupported('Unsupported adpcm_ima_qt MOV encoding global option: '+option.name);
 }
 for(const option of input.options){
  if(option.name==='-f'){if(option.value!=='wav')unsupported(`adpcm_ima_qt MOV encoding is implemented for WAV input only (-f ${option.value})`);}
  else unsupported('Unsupported adpcm_ima_qt MOV encoding input option: '+option.name);
 }
 for(const option of output.options){
  if(codecOption(option.name)){if(option.value!=='adpcm_ima_qt')unsupported('adpcm_ima_qt MOV encoding requires every output codec option to name adpcm_ima_qt');}
  else if(option.name==='-f')continue;
  else if(option.name==='-map'){if(!['0','0:0','0:a','0:a:0','0:a?','0:a:0?'].includes(option.value??''))unsupported('Only one mapping of the WAV audio stream is supported');}
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(option.name==='-map_metadata'){if(!['0','-1'].includes(option.value??''))unsupported('Unsupported adpcm_ima_qt metadata mapping');stripMetadata=option.value==='-1';}
  // adpcm_ima_qt has no AVClass: -block_size is never applied (avcodec_open2 leaves it unused, a warning only).
  else if(/^-block_size(?::(?:a(?::0)?|0))?$/.test(option.name))blockSizeGiven=true;
  else if(option.name==='-an')unsupported('adpcm_ima_qt encoding requires the audio stream to be selected (-an leaves no stream)');
  else if(/^-trellis(?::(?:a(?::0)?|0))?$/.test(option.name)){
   // adpcm_encode_init: (unsigned)trellis > 16 is "invalid trellis size" (AVERROR(EINVAL)); 1..16 runs the trellis search.
   const trellis=parseAvOptionInt(option.value??'',{default:0,max:2147483647,min:-2147483648,none:0,all:-1},-2147483648,2147483647,numericProfile,'trellis');
   if(trellis<0||trellis>16)throw new ExecutionError('invalid-arguments','invalid trellis size',{exitCode:234});
   if(trellis>0)unsupported('The adpcm_ima_qt trellis search (-trellis 1 to 16) is not implemented');
  }
  else if(/^-(sample_fmt|ac|ar)(?::|$)/.test(option.name))unsupported(`${option.name} with adpcm_ima_qt MOV output is not implemented (native converts the samples before encoding)`);
  else if(/^-(af|filter)(?::|$)/.test(option.name))throw new ExecutionError('unsupported-filter','Audio filters before adpcm_ima_qt MOV encoding are not implemented');
  else if(/^-(ss|t|to|frames|aframes)(?::|$)/.test(option.name))unsupported(`${option.name} with adpcm_ima_qt MOV output is not implemented`);
  else if(option.name==='-movflags')unsupported('-movflags is not implemented');
  else if(!['-vn','-sn','-dn'].includes(option.name))unsupported('Unsupported adpcm_ima_qt MOV encoding output option: '+option.name);
 }
 return {inputPath,outputPath,overwrite,noOverwrite,bitexact,stripMetadata,untagged:movFormat(command)==='untagged',blockSizeGiven};
}

interface WavSource {readonly channels:number;readonly sampleRate:number;readonly samples:bigint;frames(signal:AbortSignal):AsyncGenerator<{planes:Int16Array[];samples:number}>}
/** The accepted WAV input: pcm_s16le, mono or stereo with the default layout. */
async function openWavSource(reader:ReadHandle,request:Request,context:BackendContext):Promise<WavSource>{
 const maxReadBytes=Math.min(65536,context.budget.maxBufferBytes);
 let wav;
 try{wav=await openWav(reader,{maxReadBytes,signal:context.signal});}
 catch(error){if(error instanceof WavError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}
 const info=wav.info;
 if(info.codec!=='pcm_s16le')unsupported(`adpcm_ima_qt MOV encoding of ${info.codec} input is not implemented (pcm_s16le WAV input is)`);
 const channels=info.channels;
 // adpcm_ima_qt encodes mono or stereo (ch_layouts_mono_stereo); native downmixes anything else through swresample.
 if(channels!==1&&channels!==2)unsupported(`adpcm_ima_qt encodes mono or stereo; native's automatic ${channels}-channel downmix is not implemented`);
 const mask=info.channelMask;
 if(mask!==null&&mask!==0&&mask!==(channels===1?4:3))unsupported('adpcm_ima_qt MOV encoding requires a canonical mono or stereo channel layout');
 if(info.tags&&!request.stripMetadata)unsupported('WAV input metadata (LIST/INFO tags) cannot yet be written with adpcm_ima_qt MOV output; use -map_metadata -1');
 if(info.sampleRate>65535)unsupported('MOV output of adpcm_ima_qt above 65535 Hz (SoundDescription version 2) is not implemented');
 const block=2*channels;
 if(info.blockAlign!==block)unsupported('WAV block alignment other than the sample size is not implemented');
 const samples=info.durationSamples,frameSize=ADPCM_IMA_QT_FRAME_SIZE;
 return {channels,sampleRate:info.sampleRate,samples,
  async *frames(signal){
   let planes=Array.from({length:channels},()=>new Int16Array(frameSize)),fill=0,pending=new Uint8Array(0);
   for await(const packet of wav.packets(0n,Math.max(block,Math.floor(maxReadBytes/block)*block))){
    signal.throwIfAborted();
    let data=packet.data;
    if(pending.length){const joined=new Uint8Array(pending.length+data.length);joined.set(pending);joined.set(data,pending.length);data=joined;pending=new Uint8Array(0);}
    const whole=Math.floor(data.length/block);
    for(let s=0;s<whole;s++){
     for(let ch=0;ch<channels;ch++){const at=s*block+ch*2;planes[ch]![fill]=((data[at]!|(data[at+1]!<<8))<<16)>>16;}
     if(++fill===frameSize){yield {planes,samples:fill};planes=Array.from({length:channels},()=>new Int16Array(frameSize));fill=0;}
    }
    if(whole*block<data.length)pending=data.slice(whole*block);
   }
   if(pending.length)throw new ExecutionError('invalid-data','Truncated WAV sample frame');
   // pad_last_frame: silence up to frame_size; the packet keeps the real duration.
   if(fill)yield {planes,samples:fill};
  }};
}
/** Encoded packets: pts/dts at index * 64, duration 64 except the padded last frame's real sample count. */
async function* encodePackets(source:WavSource,signal:AbortSignal):AsyncGenerator<MediaPacket>{
 const encoder=createAdpcmEncoder({codec:'adpcm_ima_qt',channels:source.channels}),timeBase={num:1n,den:BigInt(source.sampleRate)};let pts=0n;
 for await(const frame of source.frames(signal)){
  let data:Uint8Array;
  try{data=encoder.encodeFrame(frame.planes,signal);}
  catch(error){if(error instanceof AdpcmCodecError)throw new ExecutionError('execution-failed',error.message);throw error;}
  yield {streamIndex:0,data,pts,dts:pts,duration:BigInt(frame.samples),timeBase,flags:1};
  pts+=BigInt(frame.samples);
 }
 if(pts!==source.samples)throw new ExecutionError('invalid-data','WAV input changed between encoding passes');
}

/** -c:a adpcm_ima_qt from a WAV input into -f mov or a .mov output. */
export async function executeAdpcmImaQtMov(command:ParsedCommand,context:BackendContext,numericProfile:ExpressionNumericProfile):Promise<readonly string[]>{
 const codec=command.outputs[0]!.options.filter(option=>codecOption(option.name)).at(-1)?.value??'';
 if(codec!=='adpcm_ima_qt'){
  // mov_codec_ids lists adpcm_swf ('SF' via the RIFF tags) and adpcm_yamaha; the MP4-family muxers have no tag for them.
  if(movFormat(command)==='untagged')throw new ExecutionError('invalid-arguments',`Could not find tag for codec ${codec} in stream #0, codec not currently supported in container`,{exitCode:234});
  unsupported(`MOV output of ${codec} is not implemented (adpcm_ima_qt is)`);
 }
 const request=compileRequest(command,numericProfile),signal=context.signal,budget=context.budget;
 signal.throwIfAborted();
 const handle=await waitIo(context.filesystem.openRead(request.inputPath),signal);
 const reader:ReadHandle=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)});
 if(!command.inputs[0]!.options.some(option=>option.name==='-f')){
  const head=reader.size>=12n?await waitIo(reader.readAt(0n,12,signal),signal):new Uint8Array(0);
  if(String.fromCharCode(...head.subarray(0,4))!=='RIFF'||String.fromCharCode(...head.subarray(8,12))!=='WAVE')unsupported('adpcm_ima_qt MOV encoding is implemented for WAV (pcm_s16le) input only');
 }
 const source=await openWavSource(reader,request,context);
 if(source.samples===0n)unsupported('adpcm_ima_qt MOV encoding of an empty WAV input is not implemented');
 // mov_init's codec tag lookup (after the encoder opened): only the mov muxer's mov_codec_ids list ima4.
 if(request.untagged)throw new ExecutionError('invalid-arguments','Could not find tag for codec adpcm_ima_qt in stream #0, codec not currently supported in container',{exitCode:234});
 if(request.blockSizeGiven)context.reportDiagnostic?.({code:'unused-option',message:'Codec AVOption block_size (set the block size) has not been used for any stream'});
 const channels=source.channels,blockAlign=34*channels,frames=(source.samples+63n)/64n;
 const maxSamples=Math.max(1,Math.floor(budget.maxResidentBytes/64));
 if(frames>BigInt(maxSamples))throw new ExecutionError('resource-budget','adpcm_ima_qt sample table exceeds the resident budget');
 let position=44n;
 const samples=Array.from({length:Number(frames)},(_,i)=>{
  const pts=BigInt(i)*64n,remaining=source.samples-pts,duration=Number(remaining<64n?remaining:64n);
  const sample={size:blockAlign,position,pts,dts:pts,duration,flags:1};position+=BigInt(blockAlign);return sample;
 });
 const plan:Mp4MuxTrack[]=[{info:{index:0,id:1,type:'audio',codecTag:'ima4',width:0,height:0,timeBase:{num:1n,den:BigInt(source.sampleRate)},duration:source.samples,sampleCount:frames,sampleEntry:new Uint8Array([0,0,0,8,0x69,0x6d,0x61,0x34])},samples}];
 const stream:MovVariantStream={codec:'adpcm_ima_qt',tag:'ima4',extradata:new Uint8Array(0),bitRate:0n,width:0,height:0,compressorName:new Uint8Array(0),channels,sampleRate:source.sampleRate,frameSize:ADPCM_IMA_QT_FRAME_SIZE};
 await assertOutputPolicy(context,request.outputPath,request.overwrite,request.noOverwrite);
 const group=await openOutputGroup(context.filesystem,[request.outputPath],request.overwrite,signal);
 try{
  await muxMovVariant(group.writers[0]!,plan,[stream],encodePackets(source,signal),{mode:'mov',bitexact:request.bitexact,maxMetadataBytes:Math.max(65536,Math.min(0x7fffffff,Math.floor(budget.maxResidentBytes/4))),maxPacketBytes:blockAlign,maxWriteBytes:budget.maxBufferBytes,signal});
  await group.commit();return [request.outputPath];
 }catch(error){
  if(error instanceof OutputGroupError)throw error;
  try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('adpcm_ima_qt MOV output cleanup failed',group.effects(),error,[cleanup]);}
  throw error;
 }
}
