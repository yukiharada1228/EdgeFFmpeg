import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import type {RemixArithmetic} from '@edge-ffmpeg/swresample';
import {openFlacDemux} from '@edge-ffmpeg/containers';
import {resolveFlacOutput} from './flac-output.js';
import {snapshotFlacSelection,selectFlacStreams} from './flac-selection.js';
import {flacStreamIdentities} from './flac-stream-identities.js';
import {compileFlacTransform,executeFlacTransform,bindDecodedAudioTransform} from './flac-transform.js';
export interface FlacBackendConfiguration {
 readonly module:WebAssembly.Module;
 readonly maxReadBytes?:number;
 readonly maxFrameBytes?:number;
 readonly remixArithmetic?:RemixArithmetic;
}
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** Detach on cancellation, but always observe late provider rejection. */
function wait<T>(pending:Promise<T>,signal:AbortSignal):Promise<T>{
 return new Promise((resolve,reject)=>{const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});void pending.then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});if(signal.aborted){signal.removeEventListener('abort',abort);abort();}});
}
/** Finite, bounded FLAC decoding. No runtime filesystem or Native codec dependency. */
export async function executeFlacDecode(command:ParsedCommand,context:BackendContext,configuration:FlacBackendConfiguration,probed?:ReadHandle):Promise<readonly string[]>{
 const {module,maxReadBytes=65536,maxFrameBytes=4194304,remixArithmetic='separate'}=configuration;
 const signal=context.signal,budget=Object.freeze({...context.budget}),filesystem=context.filesystem;
 const openRead=filesystem.openRead.bind(filesystem),openWrite=filesystem.openWrite.bind(filesystem),exists=filesystem.outputExists?.bind(filesystem);
 const stableFs={openRead,openWrite,...(exists?{outputExists:exists}:{})},stableContext={...context,filesystem:stableFs,budget,signal};
 signal.throwIfAborted();
 if(!(module instanceof WebAssembly.Module))unsupported('FLAC decoding requires a trusted precompiled module');
 if(remixArithmetic!=='separate'&&remixArithmetic!=='fused')unsupported('Invalid FLAC remix arithmetic profile');
 if(!Number.isInteger(maxReadBytes)||maxReadBytes<1||maxReadBytes>1048576||!Number.isInteger(maxFrameBytes)||maxFrameBytes<1||maxFrameBytes>0xffffffff)throw new ExecutionError('invalid-arguments','Invalid FLAC decoder bounds');
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('FLAC decode currently requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 const inputPath=input.url,outputPath=output.url;
 if([inputPath,outputPath].some(path=>!path.startsWith('/')||path==='/'||path.split('/').includes('..')))unsupported('FLAC decode requires absolute normalized virtual paths');
 if(inputPath.replace(/\/{2,}/g,'/')===outputPath.replace(/\/{2,}/g,'/'))unsupported('FLAC input/output paths must differ');
 // ParsedCommand is also accepted directly by backends: do not let a missing
 // argument turn an explicit codec/format into an inferred default.
 for(const option of [...command.global,...input.options,...output.options]){
  const flag=['-y','-n','-hide_banner','-copyts','-nocopyts','-start_at_zero','-nostart_at_zero','-bitexact','-vn','-an','-sn','-dn'].includes(option.name);
  if(flag?option.value!==null:typeof option.value!=='string'||option.value.length===0)throw new ExecutionError('invalid-arguments','Invalid FLAC option value: '+option.name);
 }
 let overwrite=false,noOverwrite=false,bitexact=false,format:string|null=null,codec:string|null=null,frames:bigint|null=null,audio=true,video=true,stripMetadata=false;
 const maps:string[]=[];
 for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-bitexact')bitexact=true;else if(option.name==='-cpuflags'&&option.value==='0')continue;else if(!['-hide_banner','-copyts','-nocopyts','-start_at_zero','-nostart_at_zero'].includes(option.name))unsupported('Unsupported FLAC global option: '+option.name);}
 for(const option of input.options)if(!(option.name==='-f'&&option.value==='flac')&&option.name!=='-bitexact'&&!['-ss','-t','-to'].includes(option.name)&&!(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported('Unsupported FLAC input option: '+option.name);
 for(const option of output.options){
  if(/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(option.name)||option.name==='-acodec')codec=option.value;
  else if(option.name==='-f')format=option.value;
  else if(option.name==='-map')maps.push(option.value??'');
  else if(option.name==='-vn')video=false;else if(option.name==='-an')audio=false;
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(['-frames','-frames:a','-frames:a:0','-frames:0','-aframes'].includes(option.name))frames=parseFrameLimit(option.value??'');
  else if(option.name==='-map_metadata'){if(!['0','-1'].includes(option.value??''))unsupported('Unsupported FLAC metadata mapping');stripMetadata=option.value==='-1';}
  else if(['-ss','-t','-to','-ac','-ac:a','-ac:a:0','-ar','-ar:a','-ar:a:0','-af','-filter:a','-filter:a:0'].includes(option.name))continue;
  else if(!['-sn','-dn'].includes(option.name))unsupported('Unsupported FLAC output option: '+option.name);
 }
 const outputConfiguration=resolveFlacOutput(format,codec,outputPath);
 // Filter syntax and unproven filter combinations are unsupported-filter refusals, as on the IMA WAV path.
 const filterRefusal=<T,>(compile:()=>T):T=>{try{return compile();}catch(error){if(error instanceof ExecutionError)throw error;throw new ExecutionError('unsupported-filter',error instanceof Error?error.message:String(error));}};
 let transform=filterRefusal(()=>compileFlacTransform(command,outputConfiguration)??compileFlacTransform(command,outputConfiguration,true)!);
 format=outputConfiguration.format;
 const selectionPolicy=snapshotFlacSelection({maps,audio,video,defaults:{audio:true,picture:format==='framecrc'||format==='aiff'?'first':'none'}});
 const source=probed??await wait(openRead(inputPath),signal),size=source.size,readAt=source.readAt.bind(source);
 const reader:ReadHandle=Object.freeze({size,readAt});
 const resources=new ResourceContext(budget,signal),readBound=Math.min(maxReadBytes,65536,budget.maxBufferBytes);
 // Parse metadata before opening outputs. The existing muxers cannot carry arbitrary tags/chapters.
 const demuxOpening=openFlacDemux(reader,{resources,signal,maxScanBytes:size,maxPacketBytes:size,maxReadBytes:readBound,maxMetadataBytes:BigInt(budget.maxResidentBytes),maxPictureBytes:Math.min(1048576,budget.maxBufferBytes),maxPendingPackets:Math.min(4096,budget.maxPendingPackets)});
 void demuxOpening.then(value=>{if(signal.aborted)void value.close().catch(()=>{});},()=>{});
 const demux=await wait(demuxOpening,signal);
 try{
  const metadata=demux.metadata;
  if(metadata.kind!=='flac-streaminfo'||!metadata.channelLayout)unsupported('FLAC decoding requires validated STREAMINFO');
  const unbound=transform;transform=filterRefusal(()=>bindDecodedAudioTransform(unbound,outputConfiguration,metadata.channelLayout!.channels));
  const selection=selectFlacStreams(selectionPolicy,flacStreamIdentities(demux));
  if(selection.pictureStreamIds.length)unsupported('Selected FLAC attached pictures cannot be preserved; select audio or use -vn');
  if(selection.audioStreamIds.length!==1)unsupported('FLAC decode requires exactly one selected audio stream');
  if(metadata.chapters.length)unsupported('FLAC chapter preservation is not implemented');
  if(!stripMetadata&&Object.keys(metadata.tags).some(key=>key.toLowerCase()!=='encoder'))unsupported('FLAC tags/chapters cannot yet be preserved; use -map_metadata -1');
 }finally{await demux.close();}
 return executeFlacTransform(reader,stableContext,resources,{module,maxReadBytes,maxFrameBytes,remixArithmetic},transform,outputConfiguration,{input:inputPath,output:outputPath},{frameLimit:frames,overwrite,noOverwrite,bitexact});
}
