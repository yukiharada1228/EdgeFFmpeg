// SPDX-License-Identifier: LGPL-2.1-or-later
// Monkey's Audio input (libavformat/ape.c + apetag.c) decoded by libavcodec/apedec.c (through @edge-ffmpeg/avcodec) to
// raw PCM, WAV/AIFF/AU and framemd5 outputs through the shared decoded-audio passes (the fftools accurate-seek trim, the
// recording limits and the audioconvert.c conversions the PCM encoders' auto-inserted aresample performs), or to FLAC
// through the flacenc.c port with the muxer's VORBIS_COMMENT of the APEv2 tags. The decoder's u8p/s16p/s32p planes are
// repacked exactly (u8 to s16 is the (x - 0x80) << 8 conversion swresample itself applies first, and every later
// conversion of those values matches Native's u8 path). Metadata follows fftools/ffmpeg_mux_init.c copy_meta and
// mux.c's muxer identification. See docs/contributing/ape.md and ../NOTICE-APE.
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {ApeDecodeError,ApeDecoder,APE_BLOCKS_PER_LOOP} from '@edge-ffmpeg/avcodec';
import type {ApeDecodedFrame} from '@edge-ffmpeg/avcodec';
import {ApeContainerError,OggDict,apeProbeScore,muxFlacEncoded,openApeDemux,parseFlacEncoderOptions,usesLevinson,vorbisMetadataConv} from '@edge-ffmpeg/containers';
import type {ApeDemux,ApePacket,ApeReadEnd,ApeStreamInfo,ContainerOutputStream} from '@edge-ffmpeg/containers';
import type {AudioFrameData,ExpressionNumericProfile,MediaPacket} from '@edge-ffmpeg/avutil';
import {resolveFlacOutput} from './flac-output.js';
import type {FlacOutputConfiguration} from './flac-output.js';
import {compileFlacTransform,executeDecodedAudioTransform} from './flac-transform.js';
import type {DecodedAudioMetadata,DecodedAudioSource,DecodedAudioSourceOptions} from './decoded-audio-source.js';
import {compileFlacTimePolicy,resolveFlacTimePolicy} from './flac-wave-time.js';
import {prependFlacFrame,selectFlacSeekFrames} from './flac-seek-frames.js';
import {trimFlacAudio} from './flac-wave-trim.js';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup} from './output-group.js';
import {addMetadata,copyMeta,identifyMuxer,takeMetadataOptions} from './metadata-mapping.js';
import type {MetadataInput,MetadataMapOption,MetadataOption,MetadataOutput} from './metadata-mapping.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
const bitexactOption=(option:{name:string;value:string|null})=>option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'');
const AUDIO_MAPS=['0','0:0','0:a','0:a:0','0:a?','0:a:0?'];
const FLAC_OPTIONS=['-compression_level','-lpc_type','-prediction_order_method','-ch_mode','-exact_rice_parameters','-multi_dim_quant','-lpc_passes'];
const FRAME_OPTIONS=['-frames','-frames:a','-frames:a:0','-frames:0','-aframes'];
const littleEndian=new Uint8Array(Uint16Array.of(1).buffer)[0]===1;

/** -f ape declared on the (single) input. */
export function apeInputDeclared(command:ParsedCommand):boolean{
 return command.inputs.length===1&&command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value==='ape';
}
/** ape_probe on the first bytes of an undeclared input: 'MAC ' (any file name). */
export async function detectApeInput(reader:ReadHandle,signal:AbortSignal):Promise<boolean>{
 const read=async(offset:bigint,length:number)=>{if(reader.size<offset+BigInt(length))return null;signal.throwIfAborted();const bytes=await reader.readAt(offset,length,signal);signal.throwIfAborted();return bytes.length===length?bytes:null;};
 const head=await read(0n,10);
 if(head&&apeProbeScore(head)>0)return true;
 // av_probe_input_buffer2 skips a leading ID3v2 tag before ape_probe: such inputs are routed here and refused.
 if(!head||head[0]!==0x49||head[1]!==0x44||head[2]!==0x33||head[3]===0xff||head[4]===0xff||(head[6]!|head[7]!|head[8]!|head[9]!)&0x80)return false;
 const size=BigInt(((head[6]!<<21)|(head[7]!<<14)|(head[8]!<<7)|head[9]!)+10+(head[5]!&0x10?10:0));
 const after=await read(size,6);
 return after!==null&&apeProbeScore(after)>0;
}

const containerError=(error:unknown):never=>{
 if(error instanceof ApeContainerError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);
 if(error instanceof ApeDecodeError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);
 throw error;
};
interface ApeSourceContext {readonly reader:ReadHandle;readonly budget:BackendContext['budget'];readonly signal:AbortSignal}
async function openDemux(source:ApeSourceContext):Promise<ApeDemux>{
 const {budget}=source;
 try{return await openApeDemux(source.reader,{maxReadBytes:Math.min(65536,budget.maxBufferBytes),maxPacketBytes:Math.max(budget.maxBufferBytes,Math.floor(budget.maxResidentBytes/4)),maxFrames:Math.max(1,Math.floor(budget.maxResidentBytes/64)),signal:source.signal});}
 catch(error){return containerError(error);}
}
/** The stream parameters the decoder accepts, refused before any output when ape_decode_init would fail. */
function checkStream(stream:ApeStreamInfo):void{
 try{new ApeDecoder({extradata:stream.extradata,channels:stream.channels,bitsPerCodedSample:stream.bitsPerCodedSample});}
 catch(error){
  if(error instanceof ApeDecodeError){
   // Native fails avcodec_open2 (EINVAL / AVERROR_INVALIDDATA / AVERROR_PATCHWELCOME) after writing nothing.
   throw new ExecutionError(error.code==='unsupported'?'unsupported-command':'invalid-data',`APE decoder initialisation fails: ${error.message}`);
  }
  throw error;
 }
 if(!(stream.sampleRate>0))unsupported('APE streams without a sample rate are not implemented');
 // Before 3930 the fast (filter_fast_3320) and high (16-tap long filter) paths have no Native-verified sample: no
 // encoder writes those versions any more and the FATE suite holds only normal and extra high files.
 if(stream.fileVersion<3930&&(stream.compressionType===1000||stream.compressionType===3000))unsupported(`APE file version ${stream.fileVersion} at compression level ${stream.compressionType} is not implemented (levels 2000 and 4000 are verified before version 3930)`);
}

/** Native's decode error limit: ffmpeg_dec.c fails with status 69 when errors/(frames+errors) exceeds -max_error_rate (2/3, binary32). */
function errorRateExceeded(errors:number,frames:number):boolean{
 return (frames||errors)>0&&Math.fround(Math.fround(errors)/Math.fround(frames+errors))>Math.fround(2/3);
}

/**
 * Decoded APE audio for the shared decoded-audio passes: one frame per ape_decode_frame call (max_samples = 4608, or a
 * whole frame before file version 3930), interleaved into s16 (8- and 16-bit) or s32 (24-bit) exactly. An input seek
 * starts at ape_read_seek's frame (the last index entry at or before the target) and reports the target for the
 * accurate-seek trim. Packets whose decoding fails are dropped as libavcodec drops them; a dropped packet that would
 * leave a timestamp gap, and an error rate above -max_error_rate, are refused.
 */
export function decodeApeAudioFrames(source:ApeSourceContext,options:DecodedAudioSourceOptions,report:((message:string)=>void)|null,onDecodedFrame?:(pts:bigint,samples:number)=>void):DecodedAudioSource{
 const {resources,signal,maxBytesPerSample=1,inputSeekUs}=options;
 const maxFrameBytes=Math.min(options.maxFrameBytes,resources.budget.maxBufferBytes);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||!Number.isSafeInteger(maxBytesPerSample)||maxBytesPerSample<1||maxBytesPerSample>8)throw new ExecutionError('resource-budget','Invalid APE frame bounds');
 if(inputSeekUs!==undefined&&(typeof inputSeekUs!=='bigint'||inputSeekUs<0n))unsupported('Negative APE input seeks (ape_read_seek before the first index entry) are not implemented');
 if(!littleEndian)unsupported('APE decoding requires a little-endian host');
 const controller=new AbortController(),active=controller.signal,returned=Symbol('APE returned');
 let metadata:DecodedAudioMetadata|null=null,preparing:Promise<DecodedAudioMetadata>|undefined,pending:Promise<IteratorResult<AudioFrameData>>|undefined;
 let closed=false,busy=false,position=0n,at=0,held:{data:Uint8Array;samples:number}|undefined,releaseHeld:(()=>void)|undefined;
 let packets:AsyncGenerator<ApePacket,ApeReadEnd>|undefined,decoder:ApeDecoder|undefined;
 let current:{data:Uint8Array;pts:bigint;first:boolean}|undefined,ended=false,frames=0,errors=0;
 const release=()=>{releaseHeld?.();releaseHeld=undefined;held=undefined;at=0;};
 const stop=(reason:unknown)=>{if(!closed){closed=true;release();signal.removeEventListener('abort',abort);resources.signal.removeEventListener('abort',resourceAbort);controller.abort(reason);void packets?.return?.({kind:'eof'});}};
 const abort=()=>stop(signal.reason),resourceAbort=()=>stop(resources.signal.reason);
 signal.addEventListener('abort',abort,{once:true});resources.signal.addEventListener('abort',resourceAbort,{once:true});if(signal.aborted)abort();else if(resources.signal.aborted)resourceAbort();
 const translate=(error:unknown):unknown=>{try{return containerError(error);}catch(translated){return translated;}};
 async function prepare():Promise<DecodedAudioMetadata>{
  if(active.aborted)throw active.reason;
  if(!preparing){preparing=(async()=>{
   const demux=await openDemux({...source,signal:active});
   const stream=demux.stream;checkStream(stream);
   const rate=BigInt(stream.sampleRate);
   let inputSeekTarget:bigint|undefined,startFrame=0;
   if(inputSeekUs!==undefined){
    // avformat_seek_file -> av_rescale(ts, sample_rate, AV_TIME_BASE) (round half away from zero), read_seek backward.
    const value=inputSeekUs*rate;inputSeekTarget=(value+500000n)/1000000n;
    startFrame=demux.seekFrame(inputSeekTarget);
    if(startFrame<0)startFrame=0;
   }
   packets=demux.packets(startFrame);
   position=demux.frames[startFrame]!.pts;
   decoder=new ApeDecoder({extradata:stream.extradata,channels:stream.channels,bitsPerCodedSample:stream.bitsPerCodedSample,maxDecodeSamples:Math.max(APE_BLOCKS_PER_LOOP,Math.floor(resources.budget.maxResidentBytes/(stream.channels*4*6)))});
   const channels=stream.channels,mask=channels===1?4n:3n,maxBlockSamples=stream.fileVersion<3930?Math.max(stream.blocksPerFrame,stream.finalFrameBlocks):APE_BLOCKS_PER_LOOP;
   metadata=Object.freeze({channels,sampleRate:stream.sampleRate,bitsPerSample:stream.bitsPerCodedSample,totalSamples:stream.durationSamples,maxBlockSamples,channelMask:mask,channelLayout:channels===1?'mono':'stereo',sampleFormat:stream.bitsPerCodedSample===24?'s32' as const:'s16' as const,timeBase:Object.freeze({num:1n,den:rate}),sourceStartUs:0n,...(inputSeekTarget===undefined?{}:{inputSeekTarget})});
   return metadata;
  })().catch(error=>{const translated=translate(error);stop(translated);throw translated;});void preparing.catch(()=>{});}
  return preparing;
 }
 /** The next decoded frame with its timestamp, or null at the end of the stream. */
 async function decodeOne():Promise<{frame:ApeDecodedFrame;pts:bigint}|null>{
  for(;;){
   if(!current){
    if(ended)return null;
    const next=await packets!.next();active.throwIfAborted();
    if(next.done){
     ended=true;
     if(next.value.kind==='error')report?.(`Error during demuxing: Invalid data found when processing input (${next.value.message})`);
     if(errorRateExceeded(errors,frames))unsupported(`APE decode error rate ${errors}/${frames+errors} exceeds -max_error_rate (Native writes its output and exits with status 69); not implemented`);
     return null;
    }
    if(next.value.data.length>resources.budget.maxBufferBytes)throw new ExecutionError('resource-budget','APE packet exceeds the buffer budget');
    current={data:next.value.data,pts:next.value.pts,first:true};
   }
   const step=decoder!.decode(current.data);
   for(const message of step.messages)report?.(message);
   if(step.error){
    errors++;report?.('Decoding error: Invalid data found when processing input');
    current=undefined;continue;
   }
   const packetPts=current.pts,first=current.first;current.first=false;
   if(step.done)current=undefined;
   if(!step.frame)continue;
   frames++;
   // The first frame of a packet carries the packet pts; later ones continue from the previous frame.
   if(first&&packetPts!==position)unsupported('APE decode errors that leave a timestamp gap are not implemented');
   onDecodedFrame?.(position,step.frame.samples);
   return {frame:step.frame,pts:position};
  }
 }
 async function decodeNext(meta:DecodedAudioMetadata):Promise<boolean>{
  const decoded=await decodeOne();
  if(!decoded)return false;
  const {frame}=decoded,channels=meta.channels,count=frame.samples,width=meta.sampleFormat==='s16'?2:4,bytes=count*channels*width;
  // A whole frame before file version 3930 is one decoder frame: it is held against the resident budget and handed on in buffer-sized chunks.
  if(bytes>Math.floor(resources.budget.maxResidentBytes/4))throw new ExecutionError('resource-budget','APE decoded frame exceeds the resident budget');
  releaseHeld=resources.reserveExternalMemory(bytes);
  const packed=width===2?new Int16Array(count*channels):new Int32Array(count*channels);
  for(let ch=0;ch<channels;ch++){
   const plane=frame.planes[ch]!;
   if(frame.sampleFormat==='u8p')for(let i=0;i<count;i++)packed[i*channels+ch]=(plane[i]!-0x80)<<8;
   else for(let i=0;i<count;i++)packed[i*channels+ch]=plane[i]!;
  }
  held={data:new Uint8Array(packed.buffer),samples:count};
  return true;
 }
 async function next():Promise<IteratorResult<AudioFrameData>>{
  if(busy)throw new ExecutionError('invalid-arguments','Concurrent APE frame reads');
  if(active.aborted){if(active.reason===returned)return {done:true,value:undefined};throw active.reason;}
  busy=true;
  pending=(async()=>{try{
   const meta=await prepare();active.throwIfAborted();
   if(held&&at===held.samples)release();
   if(!held&&!await decodeNext(meta)){stop(returned);return {done:true,value:undefined};}
   const frame=held!,width=meta.sampleFormat==='s16'?2:4,stride=width*meta.channels;
   const count=Math.min(frame.samples-at,Math.floor(resources.budget.maxBufferBytes/(meta.channels*Math.max(width,maxBytesPerSample))));
   if(count<1)throw new ExecutionError('resource-budget','APE converted sample exceeds the buffer budget');
   const out:AudioFrameData={sampleRate:meta.sampleRate,channels:meta.channels,channelLayout:meta.channelLayout,sampleFormat:meta.sampleFormat,samples:count,planes:[frame.data.subarray(at*stride,(at+count)*stride)],pts:{value:position,timeBase:meta.timeBase}};
   at+=count;position+=BigInt(count);return {done:false,value:out};
  }catch(error){const translated=translate(error);stop(translated);throw translated;}finally{busy=false;}})();return pending;
 }
 async function close(){stop(returned);await Promise.allSettled([preparing,pending]);}
 return {[Symbol.asyncIterator](){return this;},get metadata(){return metadata;},prepare,next,close,async return(){await close();return {done:true,value:undefined};},async throw(reason?:unknown){await close();throw reason;}};
}

type OutputKind={readonly kind:'pcm';readonly configuration:FlacOutputConfiguration}|{readonly kind:'flac';readonly options:readonly {readonly name:string;readonly value:string|null}[]};
export interface ApePlan {
 readonly output:OutputKind;readonly overwrite:boolean;readonly noOverwrite:boolean;readonly bitexact:boolean;readonly frames:bigint|null;
 readonly input:string;readonly outputPath:string;
 readonly metadataMaps:readonly MetadataMapOption[];readonly metadataOptions:readonly MetadataOption[];readonly chaptersInputFile:number;
}
/** Parses and refuses every option before the input is read. */
export function planApeCommand(command:ParsedCommand):ApePlan{
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('APE decoding currently requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/'||file.url.split('/').includes('..'))unsupported('APE decoding requires absolute normalized virtual paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('APE input/output paths must differ');
 for(const option of [...command.global,...input.options,...output.options]){
  const flag=['-y','-n','-hide_banner','-bitexact','-vn','-an','-sn','-dn'].includes(option.name);
  if(flag?option.value!==null:typeof option.value!=='string'||option.value.length===0)throw new ExecutionError('invalid-arguments','Invalid APE option value: '+option.name);
 }
 let overwrite=false,noOverwrite=false,bitexact=false,format:string|null=null,codec:string|null=null,frames:bigint|null=null;
 const meta={maps:[] as MetadataMapOption[],metadata:[] as MetadataOption[],chaptersInputFile:2147483647},flacOptions:{name:string;value:string|null}[]=[];
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name!=='-hide_banner')unsupported('Unsupported APE global option: '+option.name);
 }
 for(const option of input.options){
  if(option.name==='-f'){if(option.value!=='ape')unsupported('Unsupported APE input format: '+option.value);}
  else if(codecOption(option.name)){if(option.value!=='ape')unsupported(`Unsupported APE decoder: ${option.value} (the ape decoder is implemented)`);}
  else if(['-ss','-t','-to'].includes(option.name))continue;
  else if(option.name==='-max_samples')unsupported('The APE decoder max_samples option is not implemented (the default 4608 is)');
  else if(bitexactOption(option))continue;
  else unsupported('Unsupported APE input option: '+option.name);
 }
 for(const option of output.options){
  if(codecOption(option.name))codec=option.value;
  else if(option.name==='-f')format=option.value;
  else if(option.name==='-map'){if(!AUDIO_MAPS.includes(option.value??''))unsupported('APE decoding requires exactly one mapping of the audio stream');}
  else if(bitexactOption(option))bitexact=true;
  else if(['-vn','-sn','-dn'].includes(option.name))continue;
  else if(FRAME_OPTIONS.includes(option.name)){try{frames=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
  else if(option.name==='-t')continue;
  else if(FLAC_OPTIONS.includes(option.name))flacOptions.push(option);
  else if(takeMetadataOptions(option,meta))continue;
  else if(option.name==='-an')unsupported('APE output without its audio stream is not implemented');
  else if(['-ss','-to'].includes(option.name))unsupported(`APE output ${option.name} is not implemented (input -ss/-t/-to and output -t are)`);
  else if(['-ac','-ac:a','-ac:a:0','-ar','-ar:a','-ar:a:0','-sample_fmt','-sample_fmt:a'].includes(option.name))unsupported('Channel, rate or sample format conversion after APE decoding ('+option.name+') is not implemented');
  else if(['-af','-filter:a','-filter:a:0','-filter','-filter:0','-filter_complex','-lavfi'].includes(option.name))throw new ExecutionError('unsupported-filter','Audio filters after APE decoding are not implemented');
  else unsupported('Unsupported APE output option: '+option.name);
 }
 if(meta.chaptersInputFile!==2147483647&&meta.chaptersInputFile>=0)unsupported('APE input has no chapters; -map_chapters other than -1 is not implemented');
 const flac=format==='flac'||format===null&&/\.flac$/i.test(output.url);
 let kind:OutputKind;
 if(flac){
  if(codec!==null&&codec!=='flac')unsupported(`APE decoding into the flac muxer requires the flac encoder (not ${codec})`);
  kind={kind:'flac',options:flacOptions};
 }else{
  if(codec==='copy')unsupported('APE stream copy is not implemented (no APE muxer exists in FFmpeg)');
  if(codec==='flac')unsupported('The flac encoder is implemented into the flac muxer only (-f flac or a .flac output)');
  if(flacOptions.length)unsupported(`FLAC encoder option ${flacOptions[0]!.name} requires FLAC output`);
  kind={kind:'pcm',configuration:resolveFlacOutput(format,codec,output.url,'APE',{frameMd5:true})};
 }
 return Object.freeze({output:kind,overwrite,noOverwrite,bitexact,frames,input:input.url,outputPath:output.url,metadataMaps:meta.maps,metadataOptions:meta.metadata,chaptersInputFile:meta.chaptersInputFile});
}

export interface ApeExecuteOptions {readonly numericProfile:ExpressionNumericProfile}
export async function executeApeDecode(command:ParsedCommand,context:BackendContext,probed:ReadHandle,options:ApeExecuteOptions):Promise<readonly string[]>{
 const plan=planApeCommand(command),signal=context.signal,budget=Object.freeze({...context.budget});
 const filesystem=context.filesystem,openRead=filesystem.openRead.bind(filesystem),openWrite=filesystem.openWrite.bind(filesystem),exists=filesystem.outputExists?.bind(filesystem);
 const stableContext={...context,filesystem:{openRead,openWrite,...(exists?{outputExists:exists}:{})},budget,signal};
 const reader:ReadHandle=Object.freeze({size:probed.size,readAt:probed.readAt.bind(probed)}),source:ApeSourceContext={reader,budget,signal};
 const flacSettings=plan.output.kind==='flac'?parseFlacEncoderOptions(plan.output.options):null;
 if(flacSettings&&options.numericProfile!=='darwin-arm64'&&usesLevinson(flacSettings))unsupported(`FLAC Levinson LPC arithmetic is only verified against the darwin-arm64 reference, not ${options.numericProfile}; use -compression_level 0-2 or -lpc_type fixed`);
 const demux=await openDemux(source);
 checkStream(demux.stream);
 // copy_meta: the APEv2 text items are the input's global metadata (no stream metadata, no chapters).
 const metadataInput:MetadataInput={url:plan.input,metadata:demux.metadata,streams:[{type:'audio',attachedPic:false,metadata:new OggDict()}],chapters:[],startTimeUs:0n};
 const out:MetadataOutput={metadata:new OggDict(),streams:[{source:{file:0,stream:0},type:'audio',attachedPic:false,metadata:new OggDict()}],chapters:[]};
 copyMeta([metadataInput],out,plan.metadataMaps,plan.chaptersInputFile);
 addMetadata(out,plan.metadataOptions,false);
 if(out.metadata.get('creation_time')!==null)unsupported('creation_time metadata (ff_standardize_creation_time) is not implemented for APE outputs');
 let opens=0;
 const report=(message:string)=>context.reportDiagnostic?.({code:'invalid-data',message});
 const createSource=(limits:DecodedAudioSourceOptions,onDecodedFrame?:(pts:bigint,samples:number)=>void)=>decodeApeAudioFrames(source,limits,opens++?report:null,onDecodedFrame);
 const resources=new ResourceContext(budget,signal);
 if(plan.output.kind==='pcm'){
  const configuration=plan.output.configuration;
  // wav/aiff/au write the metadata (RIFF INFO, AIFF text chunks) beyond their software tag; raw and framemd5 drop it.
  if(['wav','aiff','au'].includes(configuration.format)&&out.metadata.entries.some(entry=>entry.key.toLowerCase()!=='encoder'))unsupported(`APE metadata for the ${configuration.format} muxer is not implemented; use -map_metadata -1`);
  const transform=compileFlacTransform(command,configuration,true,'APE')!;
  return executeDecodedAudioTransform(reader,stableContext,resources,{label:'APE',maxReadBytes:65536,maxFrameBytes:4194304,createSource},transform,configuration,{input:plan.input,output:plan.outputPath},{frameLimit:plan.frames,overwrite:plan.overwrite,noOverwrite:plan.noOverwrite,bitexact:plan.bitexact});
 }
 if(plan.frames!==null)unsupported('Frame limits with FLAC output of APE input are not implemented');
 identifyMuxer(out.metadata,plan.bitexact);
 return encodeFlac(command,stableContext,resources,plan,demux.stream,vorbisMetadataConv(out.metadata,'mux'),createSource);
}

/**
 * FLAC output: the decoded frames after the accurate-seek and recording-time trims (as the shared passes select them),
 * regrouped into the encoder frame size ffmpeg gives flacenc (the first filtered frame's sample count), encoded by the
 * flacenc.c port with the muxer's VORBIS_COMMENT holding the final global metadata.
 */
async function encodeFlac(command:ParsedCommand,context:BackendContext,resources:ResourceContext,plan:ApePlan,stream:ApeStreamInfo,metadata:OggDict,createSource:(limits:DecodedAudioSourceOptions,onDecodedFrame?:(pts:bigint,samples:number)=>void)=>DecodedAudioSource):Promise<readonly string[]>{
 const {signal,budget}=context;
 const time=compileFlacTimePolicy(command),inputSeek=command.inputs[0]!.options.some(option=>option.name==='-ss')?time.input.seek:null;
 const preparedTime={input:{...time.input,seek:0n},output:time.output};
 const limits={resources,signal,maxFrameBytes:budget.maxBufferBytes};
 /** The selected samples in buffer-sized chunks; `shape` receives the seek target, trim range and decoder frame boundaries. */
 async function* selected(shape?:{target:bigint;range:ReturnType<typeof resolveFlacTimePolicy>|null;frames:{pts:bigint;samples:number}[]}):AsyncGenerator<AudioFrameData>{
  const sourceFrames=createSource({resources,signal,maxFrameBytes:4194304,maxReadBytes:65536,maxBytesPerSample:4,...(inputSeek===null?{}:{inputSeekUs:inputSeek})},shape?(pts,count)=>{if(shape.frames.length<65536)shape.frames.push({pts,samples:count});}:undefined);
  let iterator:AsyncIterator<AudioFrameData>|undefined;
  try{
   const info=await sourceFrames.prepare();
   const target=info.inputSeekTarget??0n;
   if(shape)shape.target=target;
   iterator=selectFlacSeekFrames(sourceFrames,target,limits,target)[Symbol.asyncIterator]();
   const first=await iterator.next();
   if(first.done)return;
   const origin=first.value.pts!.value,range=resolveFlacTimePolicy(preparedTime,info.sampleRate,null,origin);
   if(shape)shape.range=range;
   yield*trimFlacAudio(prependFlacFrame(first.value,iterator),range,limits);
  }finally{await iterator?.return?.();await sourceFrames.close();}
 }
 // Pass 1: the exact sample count and the encoder frame size, before any output. The chunks follow the buffer budget;
 // ffmpeg's frame size is the first filtered frame, the first decoder frame as the seek and recording trims cut it.
 const shape={target:0n,range:null as ReturnType<typeof resolveFlacTimePolicy>|null,frames:[] as {pts:bigint;samples:number}[]};
 let samples=0n;
 for await(const frame of selected(shape))samples+=BigInt(frame.samples);
 const frameSize=firstFilteredFrame(shape.frames,shape.target,shape.range,stream.sampleRate);
 // Nothing selected: close_output opens the encoder with a 0-sample dummy frame, so flac_encode_init picks
 // select_blocksize(rate, block_time_ms[level]). A recording limit that selects nothing opens it with the first
 // decoded frame instead, which is not reproduced.
 if(!samples&&(time.input.duration!==null||time.output.duration!==null))unsupported('FLAC output of an APE input whose recording limit selects no samples is not implemented');
 // flac_encode_init: an explicit frame size outside FLAC_MIN_BLOCKSIZE..FLAC_MAX_BLOCKSIZE fails with EINVAL.
 if(samples&&(frameSize<16||frameSize>65535))throw new ExecutionError('invalid-arguments',`invalid block size: ${frameSize}`,{exitCode:234});
 const channels=stream.channels,mask=channels===1?4:3,codec=stream.bitsPerCodedSample===24?'pcm_s32le' as const:'pcm_s16le' as const,timeBase={num:1n,den:BigInt(stream.sampleRate)};
 const outputStream:ContainerOutputStream={codec,channels,sampleRate:stream.sampleRate,channelMask:mask,layoutMask:mask,channelLayout:channels===1?'mono':'stereo',samples,bitexact:plan.bitexact,options:plan.output.kind==='flac'?plan.output.options:[]};
 async function* packets():AsyncGenerator<MediaPacket>{
  let pts=0n;
  for await(const frame of selected()){
   const data=frame.planes[0]!;
   yield {streamIndex:0,data,pts,dts:pts,duration:BigInt(frame.samples),timeBase,flags:1};
   pts+=BigInt(frame.samples);
  }
 }
 await assertOutputPolicy(context,plan.outputPath,plan.overwrite,plan.noOverwrite);
 const group=await openOutputGroup(context.filesystem,[plan.outputPath],plan.overwrite,signal);
 try{
  await muxFlacEncoded(group.writers[0]!,outputStream,packets(),{maxWriteBytes:budget.maxBufferBytes,signal,encoding:{frameSize,replay:packets},comments:metadata.entries.map(entry=>[entry.key,entry.value] as const)});
  await group.commit();
 }catch(error){try{await group.abort(error);}catch{/* the original failure is reported */}return containerError(error);}
 return [plan.outputPath];
}
/**
 * The sample count of the first frame the encoder receives: the accurate-seek trim keeps the part of each decoder frame
 * at or after the target (restamped from 0), then the recording trim keeps [startSample, endSampleExclusive) of that
 * run, as trimFlacAudio applies both to whole decoder frames.
 */
export function firstFilteredFrame(frames:readonly {readonly pts:bigint;readonly samples:number}[],target:bigint,range:{readonly startSample:bigint;readonly endSampleExclusive:bigint|null;readonly outputPtsSamples:bigint;readonly maxFrames?:1;readonly recordingTimeUs?:bigint}|null,sampleRate:number):number{
 if(!range)return 0;
 let position=0n;
 for(const frame of frames){
  const keptStart=frame.pts>target?frame.pts:target,keptEnd=frame.pts+BigInt(frame.samples);
  if(keptEnd<=keptStart)continue;
  const frameStart=position,frameEnd=position+(keptEnd-keptStart);position=frameEnd;
  if(range.endSampleExclusive!==null&&(range.startSample===range.endSampleExclusive||frameStart>=range.endSampleExclusive))return 0;
  const first=range.startSample>frameStart?range.startSample:frameStart,last=range.endSampleExclusive!==null&&range.endSampleExclusive<frameEnd?range.endSampleExclusive:frameEnd;
  if(last<=first)continue;
  if(range.recordingTimeUs!==undefined&&range.outputPtsSamples*1000000n>=range.recordingTimeUs*BigInt(sampleRate))return 0;
  return Number(last-first);
 }
 return 0;
}
