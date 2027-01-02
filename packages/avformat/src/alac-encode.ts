// SPDX-License-Identifier: LGPL-2.1-or-later
// ALAC encoding of WAV input (-c:a alac): the pcm_s16le/pcm_s24le WAV decoders feed the encoder as s16p/s32p through
// the buffersink frame size of fftools (4096-sample frames, AV_CODEC_CAP_SMALL_LAST_FRAME for the tail), and the
// encoded packets are muxed by the MOV-family writer (libavformat/movenc.c: mp4, mov, ipod), the Matroska writer
// (libavformat/matroskaenc.c: A_ALAC with the cookie minus its 12-byte atom header as CodecPrivate) or the framecrc and
// framemd5 listings. The compression_level, min_prediction_order and max_prediction_order options are parsed like
// libavutil/opt.c set_string_number/write_number. See ../NOTICE-ALAC.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {compileExpression} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,MediaPacket} from '@edge-ffmpeg/avutil';
import {AlacEncoder,AlacEncodeError,ALAC_CHANNEL_LAYOUTS,ALAC_COMPRESSION_DEFAULT,ALAC_DEFAULT_FRAME_SIZE,ALAC_DEFAULT_MAX_PREDICTION_ORDER,ALAC_DEFAULT_MIN_PREDICTION_ORDER,ALAC_MAX_LPC_ORDER} from '@edge-ffmpeg/avcodec';
import {createMatroskaClock,frameCrcListing,frameHashListing,muxCaf,muxMatroska,muxMovVariant,openWav,WavError} from '@edge-ffmpeg/containers';
import type {MovVariantStream,MovWriterMode,Mp4MuxTrack,PacketListing} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
const streamOption=(base:string)=>new RegExp(`^-${base}(?::(?:a(?::0)?|0))?$`);
const COMPRESSION_LEVEL=streamOption('compression_level'),MIN_ORDER=streamOption('min_prediction_order'),MAX_ORDER=streamOption('max_prediction_order');
const INT_MIN=-2147483648,INT_MAX=2147483647;
/** The ALAC bit rate left in AVCodecContext.bit_rate: the "ab" default of the audio encoding options (128000). */
const ALAC_CODECPAR_BIT_RATE=128000n;

type AlacOutputFormat='ipod'|'mp4'|'mov'|'matroska'|'framecrc'|'framemd5'|'caf';
/** The single output asks for the alac encoder (the last audio codec option of the output). */
export function alacEncodeRequested(command:ParsedCommand):boolean{
 if(command.outputs.length!==1)return false;
 return command.outputs[0]!.options.filter(option=>codecOption(option.name)).at(-1)?.value==='alac';
}
/** llrint in the default round-to-nearest-even mode. */
function roundHalfEven(value:number):number{const lower=Math.floor(value),fraction=value-lower;return (fraction<0.5?lower:fraction>0.5?lower+1:lower%2===0?lower:lower+1)||0;}
/** %g of the option bounds in av_opt_set's range message. */
function formatG(value:number):string{if(Math.abs(value)<1e6)return String(value);const [mantissa,exponent]=value.toExponential(5).split('e');return `${String(Number(mantissa))}e${exponent!.startsWith('-')?'-':'+'}${exponent!.replace(/^[-+]/,'').padStart(2,'0')}`;}
/**
 * An AV_OPT_TYPE_INT codec option as av_opt_set applies it when the encoder opens: an av_expr expression with the
 * constants default, max, min, none and all; a parse failure (or NaN) is AVERROR(EINVAL) (exit 234), a value out of range
 * AVERROR(ERANGE) (exit 222); the value is llrint'ed.
 */
export function parseAlacIntOption(value:string,name:string,min:number,max:number,defaultValue:number,numericProfile:ExpressionNumericProfile):number{
 const constants={default:defaultValue,max,min,none:0,all:-1};
 const unparsable=()=>new ExecutionError('invalid-arguments',`Unable to parse "${name}" option value "${value}"`,{exitCode:234});
 let parsed:number;
 try{parsed=compileExpression(value,{numericProfile,constants:Object.keys(constants)})(Float64Array.from(Object.values(constants)));}
 catch{throw unparsable();}
 if(Number.isNaN(parsed))throw unparsable();
 if(parsed>max||parsed<min)throw new ExecutionError('invalid-arguments',`Value ${parsed.toFixed(6)} for parameter '${name}' out of range [${formatG(min)} - ${formatG(max)}]`,{exitCode:222});
 return roundHalfEven(parsed);
}
/**
 * The muxer av_guess_format picks for an -f name or the output file extension. 'untagged' is a MOV-family muxer
 * (3gp, 3g2, psp) without an alac tag: Native fails only in avformat_write_header ("Could not find tag", exit 234),
 * after the encoder options were applied and the encoder opened, so the caller raises it at that point.
 */
function resolveFormat(format:string|null,path:string):AlacOutputFormat|'untagged'{
 if(format!==null){
  if(['ipod','mp4','mov','matroska','framecrc','framemd5','caf'].includes(format))return format as AlacOutputFormat;
  if(['3gp','3g2','psp'].includes(format))return 'untagged';
  return unsupported(`ALAC output to the ${format} muxer is not implemented (mp4, mov, ipod, matroska, caf, framecrc and framemd5 are)`);
 }
 const extension=/\.([^./]+)$/.exec(path)?.[1]?.toLowerCase()??'';
 if(['m4a','m4b','m4v'].includes(extension))return 'ipod';
 if(extension==='mp4')return 'mp4';
 if(extension==='mov')return 'mov';
 if(extension==='mkv')return 'matroska';
 if(['3gp','3g2','psp'].includes(extension))return 'untagged';
 if(extension==='caf')return 'caf';
 return unsupported(`ALAC output for ${JSON.stringify(path)} is not implemented (use .m4a, .mp4, .mov, .mkv or .caf, or -f framecrc/framemd5)`);
}

interface AlacEncodeRequest {
 readonly inputPath:string;readonly outputPath:string;readonly overwrite:boolean;readonly noOverwrite:boolean;readonly bitexact:boolean;
 readonly format:AlacOutputFormat|'untagged';readonly bitBufferBits:32|64;readonly compressionLevel:number;readonly minPredictionOrder:number;readonly maxPredictionOrder:number;readonly stripMetadata:boolean;
}
/** Option validation; every refusal happens before the input or any output is opened. */
function compileRequest(command:ParsedCommand,numericProfile:ExpressionNumericProfile):AlacEncodeRequest{
 if(command.inputs.length!==1)unsupported('ALAC encoding requires exactly one input');
 const input=command.inputs[0]!,output=command.outputs[0]!,inputPath=input.url,outputPath=output.url;
 if([inputPath,outputPath].some(path=>!path.startsWith('/')||path==='/'||path.split('/').includes('..')))unsupported('ALAC encoding requires absolute normalized virtual paths');
 if(inputPath.replace(/\/{2,}/g,'/')===outputPath.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
 for(const option of [...command.global,...input.options,...output.options]){
  const flag=['-y','-n','-hide_banner','-bitexact','-vn','-sn','-dn','-an'].includes(option.name);
  if(flag?option.value!==null:typeof option.value!=='string'||option.value.length===0)throw new ExecutionError('invalid-arguments','Invalid ALAC option value: '+option.name);
 }
 let overwrite=false,noOverwrite=false,bitexact=false,format:string|null=null,stripMetadata=false;
 let level:string|null=null,minOrder:string|null=null,maxOrder:string|null=null;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name!=='-hide_banner')unsupported('Unsupported ALAC encoding global option: '+option.name);
 }
 for(const option of input.options){
  if(option.name==='-f'){if(option.value!=='wav')unsupported(`ALAC encoding is implemented for WAV input only (-f ${option.value})`);}
  else unsupported('Unsupported ALAC encoding input option: '+option.name);
 }
 for(const option of output.options){
  if(codecOption(option.name)){if(option.value!=='alac')unsupported('ALAC encoding requires every output codec option to name alac');}
  else if(option.name==='-f')format=option.value;
  else if(COMPRESSION_LEVEL.test(option.name))level=option.value;
  else if(MIN_ORDER.test(option.name))minOrder=option.value;
  else if(MAX_ORDER.test(option.name))maxOrder=option.value;
  else if(option.name==='-map'){if(!['0','0:0','0:a','0:a:0','0:a?','0:a:0?'].includes(option.value??''))unsupported('Only one mapping of the WAV audio stream is supported');}
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(option.name==='-map_metadata'){if(!['0','-1'].includes(option.value??''))unsupported('Unsupported ALAC metadata mapping');stripMetadata=option.value==='-1';}
  else if(option.name==='-an')unsupported('ALAC encoding requires the audio stream to be selected (-an leaves no stream)');
  else if(/^-(sample_fmt|ac|ar)(?::|$)/.test(option.name))unsupported(`${option.name} with the ALAC encoder is not implemented (native converts the samples before encoding)`);
  else if(/^-(af|filter)(?::|$)/.test(option.name))throw new ExecutionError('unsupported-filter','Audio filters before ALAC encoding are not implemented');
  else if(/^-(b|ab)(?::|$)/.test(option.name))unsupported('The bit_rate option (-b:a) with the ALAC encoder is not implemented');
  else if(option.name==='-frame_size'||option.name.startsWith('-frame_size:'))unsupported('-frame_size with the ALAC encoder is not implemented');
  else if(option.name==='-movflags')unsupported('-movflags is not implemented');
  else if(!['-vn','-sn','-dn'].includes(option.name))unsupported('Unsupported ALAC encoding output option: '+option.name);
 }
 const resolved=resolveFormat(format,outputPath);
 // Encoder options apply when the encoder opens, before the muxer checks, so their refusals come first.
 const compressionLevel=level===null?ALAC_COMPRESSION_DEFAULT:parseAlacIntOption(level,'compression_level',INT_MIN,INT_MAX,ALAC_COMPRESSION_DEFAULT,numericProfile);
 const minPredictionOrder=minOrder===null?ALAC_DEFAULT_MIN_PREDICTION_ORDER:parseAlacIntOption(minOrder,'min_prediction_order',1,ALAC_MAX_LPC_ORDER,ALAC_DEFAULT_MIN_PREDICTION_ORDER,numericProfile);
 const maxPredictionOrder=maxOrder===null?ALAC_DEFAULT_MAX_PREDICTION_ORDER:parseAlacIntOption(maxOrder,'max_prediction_order',1,ALAC_MAX_LPC_ORDER,ALAC_DEFAULT_MAX_PREDICTION_ORDER,numericProfile);
 if(resolved==='matroska'&&!bitexact)unsupported('Matroska output requires -bitexact or -fflags +bitexact: native SegmentUID and TrackUID values are random otherwise');
 return {inputPath,outputPath,overwrite,noOverwrite,bitexact,format:resolved,bitBufferBits:numericProfile==='linux-x64'?64:32,compressionLevel,minPredictionOrder,maxPredictionOrder,stripMetadata};
}
function waitIo<T>(pending:PromiseLike<T>,signal:AbortSignal):Promise<T>{return new Promise((resolve,reject)=>{const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});void Promise.resolve(pending).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});if(signal.aborted){signal.removeEventListener('abort',abort);abort();}});}

interface WavSource {readonly channels:number;readonly sampleRate:number;readonly bytesPerSample:2|3;readonly samples:bigint;frames(signal:AbortSignal):AsyncGenerator<{planes:Int32Array[];samples:number}>}
/** The accepted WAV input: pcm_s16le or pcm_s24le in an ALAC channel layout. */
async function openWavSource(reader:ReadHandle,request:AlacEncodeRequest,context:BackendContext):Promise<WavSource>{
 const maxReadBytes=Math.min(65536,context.budget.maxBufferBytes);
 const open=async(signal:AbortSignal)=>{try{return await openWav(reader,{maxReadBytes,signal});}catch(error){if(error instanceof WavError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}};
 const wav=await open(context.signal),info=wav.info;
 if(info.codec!=='pcm_s16le'&&info.codec!=='pcm_s24le'){
  if(info.codec==='pcm_s32le')unsupported('ALAC encoding of 32-bit PCM is not implemented (native truncates it to 24 bits with a warning)');
  unsupported(`ALAC encoding of ${info.codec} input is not implemented (pcm_s16le and pcm_s24le WAV inputs are)`);
 }
 const channels=info.channels;
 if(channels<1||channels>8)unsupported('ALAC encodes 1 to 8 channels');
 const layout=ALAC_CHANNEL_LAYOUTS[channels-1]!,mask=info.channelMask;
 // Native converts any other input layout to the encoder's through swresample (ff_alac_ch_layouts); not ported.
 if(mask===null||mask===0?channels>2:mask!==layout.mask)unsupported(`ALAC encoding requires the ${layout.name} channel layout for ${channels} channels (native's channel layout conversion is not implemented)`);
 if(info.tags&&!request.stripMetadata&&!['framecrc','framemd5'].includes(request.format))unsupported('WAV input metadata (LIST/INFO tags) cannot yet be written with ALAC output; use -map_metadata -1');
 const bytesPerSample=info.codec==='pcm_s16le'?2:3,block=bytesPerSample*channels;
 if(info.blockAlign!==block)unsupported('WAV block alignment other than the sample size is not implemented');
 const samples=info.durationSamples;
 return {channels,sampleRate:info.sampleRate,bytesPerSample,samples,
  async *frames(signal){
   const again=wav;
   if(again.info.durationSamples!==samples||again.info.dataOffset!==info.dataOffset)throw new ExecutionError('invalid-data','WAV input changed between encoding passes');
   let planes=Array.from({length:channels},()=>new Int32Array(ALAC_DEFAULT_FRAME_SIZE)),fill=0,pending=new Uint8Array(0);
   for await(const packet of again.packets(0n,Math.max(block,Math.floor(maxReadBytes/block)*block))){
    signal.throwIfAborted();
    let data=packet.data;
    if(pending.length){const joined=new Uint8Array(pending.length+data.length);joined.set(pending);joined.set(data,pending.length);data=joined;pending=new Uint8Array(0);}
    const whole=Math.floor(data.length/block);
    for(let s=0;s<whole;s++){
     const base=s*block;
     for(let ch=0;ch<channels;ch++){
      const at=base+ch*bytesPerSample;
      planes[ch]![fill]=bytesPerSample===2?((data[at]!|(data[at+1]!<<8))<<16)>>16:(data[at]!<<8)|(data[at+1]!<<16)|(data[at+2]!<<24);
     }
     if(++fill===ALAC_DEFAULT_FRAME_SIZE){yield {planes,samples:fill};planes=Array.from({length:channels},()=>new Int32Array(ALAC_DEFAULT_FRAME_SIZE));fill=0;}
    }
    if(whole*block<data.length)pending=data.slice(whole*block);
   }
   if(fill)yield {planes,samples:fill};
  }};
}

/** Encoded packets: pts/dts are the frame's first sample, duration its sample count. */
async function* encodePackets(source:WavSource,request:AlacEncodeRequest,signal:AbortSignal):AsyncGenerator<MediaPacket>{
 const encoder=createEncoder(source,request),timeBase={num:1n,den:BigInt(source.sampleRate)};let pts=0n;
 for await(const frame of source.frames(signal)){
  signal.throwIfAborted();
  let data:Uint8Array;
  try{data=encoder.encode(frame.planes,frame.samples);}
  catch(error){throw new ExecutionError('unsupported-command',error instanceof Error?error.message:String(error));}
  yield {streamIndex:0,data,pts,dts:pts,duration:BigInt(frame.samples),timeBase,flags:1};
  pts+=BigInt(frame.samples);
 }
}
function createEncoder(source:Pick<WavSource,'channels'|'sampleRate'|'bytesPerSample'>,request:AlacEncodeRequest):AlacEncoder{
 try{return new AlacEncoder({channels:source.channels,sampleRate:source.sampleRate,sampleFormat:source.bytesPerSample===2?'s16p':'s32p',compressionLevel:request.compressionLevel,minPredictionOrder:request.minPredictionOrder,maxPredictionOrder:request.maxPredictionOrder,bitBufferBits:request.bitBufferBits});}
 catch(error){
  // alac_encode_init's AVERROR(EINVAL): Native reports "Error while opening encoder" and exits 234.
  if(error instanceof AlacEncodeError&&error.code==='invalid-argument')throw new ExecutionError('invalid-arguments',error.message,{exitCode:234});
  throw new ExecutionError('unsupported-command',error instanceof Error?error.message:String(error));
 }
}
const te=new TextEncoder();
/** framecrc/framemd5 of the single encoded stream: the extradata line, then ff_framehash_write_header and one row per packet. */
async function writeHashListing(output:WriteHandle,listing:PacketListing,extradata:Uint8Array,source:WavSource,layout:string,packets:AsyncIterable<MediaPacket>,bitexact:boolean,maxWriteBytes:number,signal:AbortSignal):Promise<void>{
 try{
  const write=async(text:string)=>{const bytes=te.encode(text);for(let at=0;at<bytes.length;at+=maxWriteBytes){signal.throwIfAborted();await output.write(bytes.subarray(at,at+maxWriteBytes));}};
  await write(listing.preamble+listing.extradata(extradata)+(bitexact?'':'#software: Lavf63.1.102\n')+`#tb 0: 1/${source.sampleRate}\n#media_type 0: audio\n#codec_id 0: alac\n#sample_rate 0: ${source.sampleRate}\n#channel_layout_name 0: ${layout}\n`+listing.columns);
  for await(const packet of packets){
   const row=listing.row();row.update(packet.data,signal);
   await write(`0, ${String(packet.dts).padStart(10)}, ${String(packet.pts).padStart(10)}, ${String(packet.duration).padStart(8)}, ${String(packet.data.length).padStart(8)}, ${row.finish(packet.flags)}\n`);
  }
  signal.throwIfAborted();await output.commit();
 }catch(error){try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'ALAC frame hash output failed and output abort failed');}throw error;}
}

/** -c:a alac from a WAV input. */
export async function executeAlacEncode(command:ParsedCommand,context:BackendContext,numericProfile:ExpressionNumericProfile):Promise<readonly string[]>{
 const request=compileRequest(command,numericProfile);
 const {bitexact}=request,signal=context.signal,budget=context.budget;
 signal.throwIfAborted();
 const handle=await waitIo(context.filesystem.openRead(request.inputPath),signal);
 const reader:ReadHandle=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)});
 const declared=command.inputs[0]!.options.some(option=>option.name==='-f');
 if(!declared){
  const head=reader.size>=12n?await waitIo(reader.readAt(0n,12,signal),signal):new Uint8Array(0);
  if(String.fromCharCode(...head.subarray(0,4))!=='RIFF'||String.fromCharCode(...head.subarray(8,12))!=='WAVE')unsupported('ALAC encoding is implemented for WAV (pcm_s16le, pcm_s24le) input only');
 }
 const source=await openWavSource(reader,request,context);
 if(source.samples===0n)unsupported('ALAC encoding of an empty WAV input is not implemented');
 const encoder=createEncoder(source,request),layout=ALAC_CHANNEL_LAYOUTS[source.channels-1]!.name;
 // mov_init's missing codec tag: after the option refusals (222/234) and alac_encode_init's EINVAL (234), as in Native.
 if(request.format==='untagged')throw new ExecutionError('invalid-arguments','Could not find tag for codec alac in stream #0, codec not currently supported in container',{exitCode:234});
 const format=request.format;
 if(format==='mov'&&(source.sampleRate>65535||source.channels>2))unsupported('MOV output of ALAC with more than two channels or rates above 65535 (SoundDescription version 2) is not implemented');
 if(numericProfile!=='darwin-arm64'&&encoder.compressionLevel===2)unsupported('ALAC LPC analysis (compression_level 2) models the darwin-arm64 reference floating point only');
 const maxWriteBytes=budget.maxBufferBytes;
 // A first encoding pass runs before any output opens: it sizes every packet for the MOV family (mdat size first, moov
 // last) and finds the frames Native's put_bits cannot hold (tiny frames whose headers exceed 4 * max_frame_size abort).
 let plan:Mp4MuxTrack[]|null=null;
 const mov=format==='ipod'||format==='mp4'||format==='mov',sizes:number[]=[],durations:number[]=[];
 const maxSamples=Math.max(1,Math.floor(budget.maxResidentBytes/64));
 for await(const packet of encodePackets(source,request,signal)){if(!mov&&format!=='caf')continue;if(sizes.length>=maxSamples)throw new ExecutionError('resource-budget','ALAC sample table exceeds the resident budget');sizes.push(packet.data.length);durations.push(Number(packet.duration));}
 if(mov){
  let position=44n,pts=0n;
  const samples=sizes.map((size,i)=>{const sample={size,position,pts,dts:pts,duration:durations[i]!,flags:1};position+=BigInt(size);pts+=BigInt(durations[i]!);return sample;});
  plan=[{info:{index:0,id:1,type:'audio',codecTag:'alac',width:0,height:0,timeBase:{num:1n,den:BigInt(source.sampleRate)},duration:pts,sampleCount:BigInt(sizes.length),sampleEntry:new Uint8Array([0,0,0,8,0x61,0x6c,0x61,0x63])},samples}];
 }
 await assertOutputPolicy(context,request.outputPath,request.overwrite,request.noOverwrite);
 const group=await openOutputGroup(context.filesystem,[request.outputPath],request.overwrite,signal);
 try{
  const writer=group.writers[0]!,packets=encodePackets(source,request,signal);
  if(plan){
   const stream:MovVariantStream={codec:'alac',tag:'alac',extradata:encoder.extradata,bitRate:ALAC_CODECPAR_BIT_RATE,width:0,height:0,compressorName:new Uint8Array(0),channels:source.channels,sampleRate:source.sampleRate,frameSize:ALAC_DEFAULT_FRAME_SIZE,bitsPerRawSample:encoder.bitsPerSample};
   await muxMovVariant(writer,plan,[stream],packets,{mode:format as MovWriterMode,bitexact,maxMetadataBytes:Math.max(65536,Math.min(0x7fffffff,Math.floor(budget.maxResidentBytes/4))),maxPacketBytes:encoder.packetBytes(ALAC_DEFAULT_FRAME_SIZE),maxWriteBytes,signal});
  }else if(format==='caf'){
   // cafenc.c: desc (block_align 0, frames per packet 4096), chan for the encoder's native layout, the frmaalac kuki with
   // the 36-byte cookie, the info chunk with mux.c's encoder tag, data, and the pakt chunk of packet sizes the trailer writes.
   await muxCaf(writer,{codec:'alac',channels:source.channels,sampleRate:source.sampleRate,blockAlign:0,frameSize:ALAC_DEFAULT_FRAME_SIZE,layoutMask:BigInt(ALAC_CHANNEL_LAYOUTS[source.channels-1]!.mask),extradata:encoder.extradata,metadata:bitexact?[]:[['encoder','Lavf63.1.102']]},packets,{dataBytes:sizes.reduce((sum,size)=>sum+BigInt(size),0n),maxWriteBytes,maxTableEntries:maxSamples,signal});
  }else if(format==='matroska'){
   const clock=createMatroskaClock(1);
   const timed=async function*(){for await(const packet of packets)yield clock.packet(0,{pts:packet.pts,dts:packet.dts,duration:packet.duration,timeBase:packet.timeBase,keyframe:true,data:packet.data},'audio',false);};
   await muxMatroska(writer,[{type:'audio',codecId:'A_ALAC',codecPrivate:encoder.extradata.slice(12),language:'und',isDefault:false,defaultDuration:{num:BigInt(ALAC_DEFAULT_FRAME_SIZE),den:BigInt(source.sampleRate)},audio:{channels:source.channels,sampleRate:source.sampleRate,bitDepth:encoder.bitsPerSample},tags:[['encoder','Lavc alac']]}],timed(),{globalTags:[],maxOutputBytes:Math.max(1024,Math.floor(budget.maxResidentBytes/4)),maxWriteBytes,signal});
  }else await writeHashListing(writer,format==='framemd5'?frameHashListing('md5'):frameCrcListing,encoder.extradata,source,layout,packets,bitexact,maxWriteBytes,signal);
  await group.commit();return [request.outputPath];
 }catch(error){
  if(error instanceof OutputGroupError)throw error;
  try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('ALAC output cleanup failed',group.effects(),error,[cleanup]);}
  throw error;
 }
}
