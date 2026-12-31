import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import type {WavInfo} from '@edge-ffmpeg/containers';
import {resolveFlacOutput} from './flac-output.js';
import {decodeImaWavAudioFrames} from './ima-wav-frames.js';
import {compileFlacTransform,executeDecodedAudioTransform,bindDecodedAudioTransform} from './flac-transform.js';
import type {FlacTransformPlan} from './flac-transform.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** Finite, bounded IMA WAV or Microsoft ADPCM (adpcm_ms) WAV decoding. No runtime filesystem or Native codec dependency. */
export async function executeImaWavDecode(command:ParsedCommand,context:BackendContext,probed:ReadHandle,accepted:WavInfo):Promise<readonly string[]>{
 const maxReadBytes=65536,maxFrameBytes=4194304;
 const signal=context.signal,budget=Object.freeze({...context.budget}),filesystem=context.filesystem;
 const openRead=filesystem.openRead.bind(filesystem),openWrite=filesystem.openWrite.bind(filesystem),exists=filesystem.outputExists?.bind(filesystem);
 const stableFs={openRead,openWrite,...(exists?{outputExists:exists}:{})},stableContext={...context,filesystem:stableFs,budget,signal};
 signal.throwIfAborted();
 const label=accepted.adpcmMs?'ADPCM MS':'IMA WAV';
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported(`${label} decode currently requires one input and one output`);
 const input=command.inputs[0]!,output=command.outputs[0]!;
 const inputPath=input.url,outputPath=output.url;
 if([inputPath,outputPath].some(path=>!path.startsWith('/')||path==='/'||path.split('/').includes('..')))unsupported(`${label} decode requires absolute normalized virtual paths`);
 if(inputPath.replace(/\/{2,}/g,'/')===outputPath.replace(/\/{2,}/g,'/'))unsupported(`${label} input/output paths must differ`);
 // ParsedCommand is also accepted directly by backends: do not let a missing
 // argument turn an explicit codec/format into an inferred default.
 for(const option of [...command.global,...input.options,...output.options]){
  const flag=['-y','-n','-hide_banner','-copyts','-nocopyts','-start_at_zero','-nostart_at_zero','-bitexact','-vn','-an','-sn','-dn'].includes(option.name);
  if(flag?option.value!==null:typeof option.value!=='string'||option.value.length===0)throw new ExecutionError('invalid-arguments',`Invalid ${label} option value: `+option.name);
 }
 let overwrite=false,noOverwrite=false,bitexact=false,format:string|null=null,codec:string|null=null,frames:bigint|null=null,audio=true,video=true,stripMetadata=false;
 const maps:string[]=[];
 for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-bitexact')bitexact=true;else if(option.name==='-cpuflags'&&option.value==='0')continue;else if(!['-hide_banner','-copyts','-nocopyts','-start_at_zero','-nostart_at_zero'].includes(option.name))unsupported(`Unsupported ${label} global option: `+option.name);}
 for(const option of input.options)if(!(option.name==='-f'&&option.value==='wav')&&option.name!=='-bitexact'&&!['-ss','-t','-to'].includes(option.name)&&!(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported(`Unsupported ${label} input option: `+option.name);
 for(const option of output.options){
  if(/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(option.name)||option.name==='-acodec')codec=option.value;
  else if(option.name==='-f')format=option.value;
  else if(option.name==='-map')maps.push(option.value??'');
  else if(option.name==='-vn')video=false;else if(option.name==='-an')audio=false;
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(['-frames','-frames:a','-frames:a:0','-frames:0','-aframes'].includes(option.name))frames=parseFrameLimit(option.value??'');
  else if(option.name==='-map_metadata'){if(!['0','-1'].includes(option.value??''))unsupported(`Unsupported ${label} metadata mapping`);stripMetadata=option.value==='-1';}
  else if(['-ss','-t','-to','-ac','-ac:a','-ac:a:0','-ar','-ar:a','-ar:a:0','-af','-filter:a','-filter:a:0'].includes(option.name))continue;
  else if(!['-sn','-dn'].includes(option.name))unsupported(`Unsupported ${label} output option: `+option.name);
 }
 const outputConfiguration=resolveFlacOutput(format,codec,outputPath,label,{frameMd5:true});
 let transform:FlacTransformPlan;
 try{transform=bindDecodedAudioTransform(compileFlacTransform(command,outputConfiguration,true,label)!,outputConfiguration,accepted.channels);}catch(error){if(error instanceof ExecutionError)throw error;throw new ExecutionError('unsupported-filter',error instanceof Error?error.message:String(error));}
 if(!audio||maps.length>1||maps.some(map=>!['0','0:0','0:a','0:a:0','0:a?','0:a:0?'].includes(map)))unsupported(`${label} decoding requires exactly one selected audio stream`);
 if((accepted.imaWav??accepted.adpcmMs)?.hasMetadata&&!stripMetadata)unsupported(`${label} ancillary metadata cannot yet be preserved; use -map_metadata -1`);
 void video;
 const size=probed.size,readAt=probed.readAt.bind(probed),reader:ReadHandle=Object.freeze({size,readAt});
 const resources=new ResourceContext(budget,signal);
 return executeDecodedAudioTransform(reader,stableContext,resources,{label:label,maxReadBytes,maxFrameBytes,createSource:limits=>decodeImaWavAudioFrames(reader,accepted,limits)},transform,outputConfiguration,{input:inputPath,output:outputPath},{frameLimit:frames,overwrite,noOverwrite,bitexact});
}
