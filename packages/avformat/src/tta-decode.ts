// SPDX-License-Identifier: LGPL-2.1-or-later
// Decoded TTA input through the shared decoded-audio transform. See NOTICE-TTA.
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {rawPcmCodec} from '@edge-ffmpeg/containers';
import type {TtaDemuxInfo} from '@edge-ffmpeg/containers';
import {resolveFlacOutput} from './flac-output.js';
import {compileFlacTransform,executeDecodedAudioTransform,bindDecodedAudioTransform} from './flac-transform.js';
import type {FlacTransformPlan} from './flac-transform.js';
import {decodeTtaAudioFrames,ttaExecutionError} from './tta-frames.js';
import {parseTtaExtradata} from '@edge-ffmpeg/avcodec';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** Whether the input's tags would reach the output. An APE "encoder" item alone never does: the muxer always
 * replaces or deletes that key (mux.c init_muxer). */
export function ttaCarriesMetadata(info:TtaDemuxInfo):boolean{
 return info.tags.id3v1||info.tags.apeBinary||(info.tags.ape??[]).some(item=>item.key.toLowerCase()!=='encoder');
}
/** Finite bounded TTA decoding to WAV, AIFF, AU, raw PCM and framecrc. */
export async function executeTtaDecode(command:ParsedCommand,context:BackendContext,probed:ReadHandle,accepted:TtaDemuxInfo):Promise<readonly string[]>{
 const maxReadBytes=65536,maxFrameBytes=Math.max(4194304,context.budget.maxBufferBytes);
 const signal=context.signal,budget=Object.freeze({...context.budget}),filesystem=context.filesystem;
 const openRead=filesystem.openRead.bind(filesystem),openWrite=filesystem.openWrite.bind(filesystem),exists=filesystem.outputExists?.bind(filesystem);
 const stableFs={openRead,openWrite,...(exists?{outputExists:exists}:{})},stableContext={...context,filesystem:stableFs,budget,signal};
 signal.throwIfAborted();
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('TTA decode currently requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 const inputPath=input.url,outputPath=output.url;
 if([inputPath,outputPath].some(path=>!path.startsWith('/')||path==='/'||path.split('/').includes('..')))unsupported('TTA decode requires absolute normalized virtual paths');
 if(inputPath.replace(/\/{2,}/g,'/')===outputPath.replace(/\/{2,}/g,'/'))unsupported('TTA input/output paths must differ');
 for(const option of [...command.global,...input.options,...output.options]){
  const flag=['-y','-n','-hide_banner','-copyts','-nocopyts','-start_at_zero','-nostart_at_zero','-bitexact','-vn','-an','-sn','-dn'].includes(option.name);
  if(flag?option.value!==null:typeof option.value!=='string'||option.value.length===0)throw new ExecutionError('invalid-arguments','Invalid TTA option value: '+option.name);
 }
 let overwrite=false,noOverwrite=false,bitexact=false,format:string|null=null,codec:string|null=null,frames:bigint|null=null,audio=true,stripMetadata=false;
 const maps:string[]=[];
 for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-cpuflags'&&option.value==='0')continue;else if(!['-hide_banner','-copyts','-nocopyts','-start_at_zero','-nostart_at_zero'].includes(option.name))unsupported('Unsupported TTA global option: '+option.name);}
 for(const option of input.options){
  if(option.name==='-password')unsupported('TTA password decoding is not supported');
  if(!(option.name==='-f'&&option.value==='tta')&&option.name!=='-bitexact'&&!['-ss','-t','-to'].includes(option.name)&&!(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported('Unsupported TTA input option: '+option.name);
 }
 for(const option of output.options){
  if(/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(option.name)||option.name==='-acodec')codec=option.value;
  else if(option.name==='-f')format=option.value;
  else if(option.name==='-map')maps.push(option.value??'');
  else if(option.name==='-an')audio=false;else if(option.name==='-vn')continue;
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(['-frames','-frames:a','-frames:a:0','-frames:0','-aframes'].includes(option.name)){try{frames=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
  else if(option.name==='-map_metadata'){if(!['0','-1'].includes(option.value??''))unsupported('Unsupported TTA metadata mapping');stripMetadata=option.value==='-1';}
  else if(['-ss','-t','-to','-ac','-ac:a','-ac:a:0','-ar','-ar:a','-ar:a:0','-af','-filter:a','-filter:a:0'].includes(option.name))continue;
  else if(!['-sn','-dn'].includes(option.name))unsupported('Unsupported TTA output option: '+option.name);
 }
 // tta_decode_init runs when the CLI opens the decoder, before output format negotiation.
 try{parseTtaExtradata(accepted.extradata);}catch(error){throw ttaExecutionError(error);}
 const outputConfiguration=resolveFlacOutput(format,codec,outputPath,'TTA');
 let transform:FlacTransformPlan;
 try{transform=bindDecodedAudioTransform(compileFlacTransform(command,outputConfiguration,true,'TTA')!,outputConfiguration,accepted.channels);}catch(error){if(error instanceof ExecutionError)throw error;throw new ExecutionError('unsupported-filter',error instanceof Error?error.message:String(error));}
 if(!audio||maps.length>1||maps.some(map=>!['0','0:0','0:a','0:a:0','0:a?','0:a:0?'].includes(map)))unsupported('TTA decoding requires exactly one selected audio stream');
 const dropsMetadata=outputConfiguration.format==='framecrc'||rawPcmCodec(outputConfiguration.format)!==null;
 if(ttaCarriesMetadata(accepted)&&!stripMetadata&&!dropsMetadata)unsupported('TTA tag metadata cannot yet be preserved; use -map_metadata -1');
 if(accepted.channels<1||accepted.channels>8)unsupported('TTA decoding supports one to eight channels');
 const size=probed.size,readAt=probed.readAt.bind(probed),reader:ReadHandle=Object.freeze({size,readAt});
 const resources=new ResourceContext(budget,signal);
 return executeDecodedAudioTransform(reader,stableContext,resources,{label:'TTA',maxReadBytes,maxFrameBytes,createSource:limits=>decodeTtaAudioFrames(reader,accepted,limits)},transform,outputConfiguration,{input:inputPath,output:outputPath},{frameLimit:frames,overwrite,noOverwrite,bitexact});
}
