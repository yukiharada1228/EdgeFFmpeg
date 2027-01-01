import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {getPcmFormat} from '@edge-ffmpeg/avcodec';
import {detectAudioContainer,openMp3,probeMp3,Mp3DemuxError} from '@edge-ffmpeg/containers';import type {Mp3Info} from '@edge-ffmpeg/containers';
import {resolveFlacOutput} from './flac-output.js';
import {decodeMp3AudioFrames} from './mp3-frames.js';
import {compileFlacTransform,executeDecodedAudioTransform} from './flac-transform.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
/** Decoder names of the mpegaudiodec template. Every one decodes Layer I, II
 * and III alike; only the float/fixed instantiation matters for the output. */
export type MpegAudioDecoderName='mp1'|'mp1float'|'mp2'|'mp2float'|'mp3'|'mp3float';
const decoderNames:readonly string[]=['mp1','mp1float','mp2','mp2float','mp3','mp3float'];
/** avcodec_find_decoder order: mp1 and mp2 come before their float variants
 * in allcodecs.c, while mp3float comes before mp3. */
export const defaultMpegAudioDecoder=(codec:Mp3Info['codec']):MpegAudioDecoderName=>codec==='mp3'?'mp3float':codec;
/** Finite MPEG audio (Layer I/II/III) decoding through the shared
 * decoded-audio passes. The default decoder follows the stream's codec id
 * (mp3float for Layer III, the fixed-point mp1/mp2 for Layer I/II); an input
 * -c:a picks any mpegaudio decoder. Time selection, filters, channel/rate
 * conversion and seeking are refused before any output is opened. */
export async function executeMp3Decode(command:ParsedCommand,context:BackendContext,probed:ReadHandle,accepted:Mp3Info):Promise<readonly string[]>{
 const maxReadBytes=65536,maxFrameBytes=4194304;
 const signal=context.signal,budget=Object.freeze({...context.budget}),filesystem=context.filesystem;
 const openRead=filesystem.openRead.bind(filesystem),openWrite=filesystem.openWrite.bind(filesystem),exists=filesystem.outputExists?.bind(filesystem);
 const stableFs={openRead,openWrite,...(exists?{outputExists:exists}:{})},stableContext={...context,filesystem:stableFs,budget,signal};
 signal.throwIfAborted();
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('MP3 decode currently requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 const inputPath=input.url,outputPath=output.url;
 if([inputPath,outputPath].some(path=>!path.startsWith('/')||path==='/'||path.split('/').includes('..')))unsupported('MP3 decode requires absolute normalized virtual paths');
 if(inputPath.replace(/\/{2,}/g,'/')===outputPath.replace(/\/{2,}/g,'/'))unsupported('MP3 input/output paths must differ');
 for(const option of [...command.global,...input.options,...output.options]){
  const flag=['-y','-n','-hide_banner','-bitexact','-vn','-an','-sn','-dn'].includes(option.name);
  if(flag?option.value!==null:typeof option.value!=='string'||option.value.length===0)throw new ExecutionError('invalid-arguments','Invalid MP3 option value: '+option.name);
 }
 let overwrite=false,noOverwrite=false,bitexact=false,scalar=false,format:string|null=null,codec:string|null=null,decoder=defaultMpegAudioDecoder(accepted.codec),frames:bigint|null=null,audio=true,stripMetadata=false;
 const maps:string[]=[];
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-bitexact')bitexact=true;
  else if(option.name==='-cpuflags'){if(option.value!=='0')unsupported('MP3 decoding supports only -cpuflags 0 (scalar) or the default profile');scalar=true;}
  else if(option.name!=='-hide_banner')unsupported('Unsupported MP3 global option: '+option.name);
 }
 for(const option of input.options){
  if(option.name==='-f'){if(option.value!=='mp3')unsupported('Unsupported MP3 input format: '+option.value);}
  else if(codecOption(option.name)){
   if(decoderNames.includes(option.value??''))decoder=option.value as MpegAudioDecoderName;
   else unsupported(`Unsupported MP3 decoder: ${option.value} (the MPEG audio decoders mp1, mp1float, mp2, mp2float, mp3 and mp3float are implemented)`);
  }else if(option.name==='-ss'||option.name==='-t'||option.name==='-to')unsupported('MP3 input time selection and seeking are not supported');
  else if(!(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported('Unsupported MP3 input option: '+option.name);
 }
 for(const option of output.options){
  if(codecOption(option.name))codec=option.value;
  else if(option.name==='-f')format=option.value;
  else if(option.name==='-map')maps.push(option.value??'');
  else if(option.name==='-an')audio=false;
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(['-frames','-frames:a','-frames:a:0','-frames:0','-aframes'].includes(option.name))frames=parseFrameLimit(option.value??'');
  else if(option.name==='-map_metadata'){if(!['0','-1'].includes(option.value??''))unsupported('Unsupported MP3 metadata mapping');stripMetadata=option.value==='-1';}
  else if(['-ss','-t','-to'].includes(option.name))unsupported('MP3 output time selection is not supported');
  else if(['-ac','-ac:a','-ac:a:0','-ar','-ar:a','-ar:a:0'].includes(option.name))unsupported('MP3 channel and sample-rate conversion are not supported');
  else if(['-af','-filter:a','-filter:a:0','-filter','-filter:0'].includes(option.name))throw new ExecutionError('unsupported-filter','MP3 audio filters are not supported');
  else if(!['-vn','-sn','-dn'].includes(option.name))unsupported('Unsupported MP3 output option: '+option.name);
 }
 const outputConfiguration=resolveFlacOutput(format,codec,outputPath,'MP3',{frameMd5:true});
 if(!audio||maps.length>1||maps.some(map=>!['0','0:0','0:a','0:a:0','0:a?','0:a:0?'].includes(map)))unsupported('MP3 decoding requires exactly one selected audio stream');
 const metadataFormats=['wav','aiff','au'];
 if(accepted.tags.length&&!stripMetadata&&metadataFormats.includes(outputConfiguration.format))unsupported('MP3 ID3 metadata cannot yet be written to '+outputConfiguration.format+'; use -map_metadata -1');
 const s16=decoder.endsWith('float')&&getPcmFormat(outputConfiguration.codec).sampleFormat==='s16';
 const transform=compileFlacTransform(command,outputConfiguration,true,'MP3')!;
 const size=probed.size,readAt=probed.readAt.bind(probed),reader:ReadHandle=Object.freeze({size,readAt});
 const resources=new ResourceContext(budget,signal);
 return executeDecodedAudioTransform(reader,stableContext,resources,{label:'MP3',maxReadBytes,maxFrameBytes,createSource:limits=>decodeMp3AudioFrames(reader,accepted,{decoder,scalar,s16,url:inputPath},limits)},transform,outputConfiguration,{input:inputPath,output:outputPath},{frameLimit:frames,overwrite,noOverwrite,bitexact});
}
function waitIo<T>(pending:PromiseLike<T>,signal:AbortSignal):Promise<T>{return new Promise((resolve,reject)=>{const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});void Promise.resolve(pending).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});if(signal.aborted){signal.removeEventListener('abort',abort);abort();}});}
async function claimedByContainerProbe(reader:ReadHandle,maxReadBytes:number,signal:AbortSignal):Promise<boolean>{
 try{await detectAudioContainer(reader,maxReadBytes,signal);return true;}catch{signal.throwIfAborted();return false;}
}
/** Native format selection for one input: -f mp3, or an undeclared input the
 * mp3 probe scores above AVPROBE_SCORE_RETRY. Only inputs that look like MPEG
 * audio (ID3v2, a frame sync at the start, or an mp3 extension) are probed;
 * weaker candidates are refused rather than guessed, unless a registered
 * container probe claims the bytes by content (Native picks its higher score). */
export async function acceptMp3Input(command:ParsedCommand,context:BackendContext,accepted?:ReadHandle):Promise<{reader:ReadHandle;info:Mp3Info}|null>{
 const input=command.inputs[0]!,declared=input.options.filter(option=>option.name==='-f').at(-1)?.value;
 if(declared!==undefined&&declared!=='mp3')return null;
 if(!input.url.startsWith('/')||input.url==='/')return null;
 const signal=context.signal,maxReadBytes=Math.min(65536,context.budget.maxBufferBytes);
 let reader=accepted;
 if(!reader){if(declared!=='mp3')return null;signal.throwIfAborted();const handle=await waitIo(context.filesystem.openRead(input.url),signal);reader=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)});}
 const stable:ReadHandle=Object.freeze({size:reader.size,readAt:reader.readAt.bind(reader)});
 if(declared===undefined){
  if(stable.size<4n)return null;
  const head=await waitIo(stable.readAt(0n,Math.min(4,maxReadBytes),signal),signal);
  const id3=head[0]===0x49&&head[1]===0x44&&head[2]===0x33,sync=head[0]===0xff&&((head[1]??0)&0xe0)===0xe0,extension=/\.(mp2|mp3|m2a|mpa)$/i.test(input.url);
  if(!id3&&!sync&&!extension)return null;
  let probe;
  try{probe=await probeMp3(stable,{maxReadBytes,signal,url:input.url});}catch(error){if(error instanceof Mp3DemuxError)return null;throw error;}
  if(!probe.strong){
   // A weak MP3 score loses to any container the later dispatch claims by
   // content (wav scores 99 natively), so only refuse when none does. The
   // extension fallback is excluded: it is what made this input a candidate.
   if(probe.score>0&&!await claimedByContainerProbe(stable,maxReadBytes,signal))unsupported(`MP3 detected only with the low probe score ${probe.score}; specify -f mp3`);
   return null;
  }
 }
 try{
  const opened=await openMp3(stable,{maxReadBytes,signal,url:input.url,maxTagBytes:Math.min(16<<20,context.budget.maxResidentBytes)});
  return {reader:stable,info:opened.info};
 }catch(error){
  if(error instanceof Mp3DemuxError)throw new ExecutionError(error.code==='unsupported'?'unsupported-command':error.code==='resource-limit'?'resource-budget':'invalid-data',error.message);
  throw error;
 }
}
