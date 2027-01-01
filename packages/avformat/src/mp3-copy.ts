/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped FFmpeg 9.0.2 946fcce07b6dcd0331c8cc609192aeff5e1924f8
 * fftools/ffmpeg_mux_init.c stream copy of the mp3 demuxer's single MPEG audio
 * stream (mp1, mp2 or mp3 packets from the mpegaudio parser) into the
 * framecrc and framemd5 listings. Without -copyts the timestamps are offset by
 * the input start time (fftools ts_offset).
 */
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {frameCrcListing,frameHashListing,muxMpegAudioCopyListing,openMp3,Mp3DemuxError} from '@edge-ffmpeg/containers';
import type {Mp3Info} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
const rescale=(a:bigint,b:bigint,c:bigint)=>{const r=c/2n;return a<0n?-((-a*b+r)/c):(a*b+r)/c;};
function waitIo<T>(pending:PromiseLike<T>,signal:AbortSignal):Promise<T>{return new Promise((resolve,reject)=>{const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});void Promise.resolve(pending).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});if(signal.aborted){signal.removeEventListener('abort',abort);abort();}});}
/** True when the single output asks for stream copy of the audio stream. */
export function wantsMpegAudioCopy(command:ParsedCommand):boolean{
 return command.outputs.length===1&&command.outputs[0]!.options.filter(option=>codecOption(option.name)).at(-1)?.value==='copy';
}
/** -c copy of the accepted MPEG audio input to -f framecrc or -f framemd5. Every
 * other option and output format is refused before any output is opened. */
export async function executeMpegAudioCopy(command:ParsedCommand,context:BackendContext,probed:ReadHandle,accepted:Mp3Info):Promise<readonly string[]>{
 const signal=context.signal,budget=Object.freeze({...context.budget});
 signal.throwIfAborted();
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('MPEG audio stream copy requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!,inputPath=input.url,outputPath=output.url;
 if([inputPath,outputPath].some(path=>!path.startsWith('/')||path==='/'||path.split('/').includes('..')))unsupported('MPEG audio stream copy requires absolute normalized virtual paths');
 if(inputPath.replace(/\/{2,}/g,'/')===outputPath.replace(/\/{2,}/g,'/'))unsupported('MPEG audio input/output paths must differ');
 for(const option of [...command.global,...input.options,...output.options]){
  const flag=['-y','-n','-hide_banner','-bitexact','-vn','-an','-sn','-dn'].includes(option.name);
  if(flag?option.value!==null:typeof option.value!=='string'||option.value.length===0)throw new ExecutionError('invalid-arguments','Invalid MPEG audio option value: '+option.name);
 }
 let overwrite=false,noOverwrite=false,bitexact=false,format:string|null=null,frames:bigint|null=null,audio=true;
 const maps:string[]=[];
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name==='-bitexact')bitexact=true;
  else if(option.name!=='-hide_banner')unsupported('Unsupported MPEG audio stream copy global option: '+option.name);
 }
 for(const option of input.options){
  if(option.name==='-f'){if(option.value!=='mp3')unsupported('Unsupported MPEG audio input format: '+option.value);}
  else if(option.name==='-ss'||option.name==='-t'||option.name==='-to')unsupported('MPEG audio input time selection and seeking are not supported');
  else if(!(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported('Unsupported MPEG audio stream copy input option: '+option.name);
 }
 for(const option of output.options){
  if(codecOption(option.name)){if(option.value!=='copy')unsupported('MPEG audio stream copy cannot be combined with an encoder');}
  else if(option.name==='-f')format=option.value;
  else if(option.name==='-map')maps.push(option.value??'');
  else if(option.name==='-an')audio=false;
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(['-frames','-frames:a','-frames:a:0','-frames:0','-aframes'].includes(option.name))frames=parseFrameLimit(option.value??'');
  else if(option.name==='-map_metadata'){if(!['0','-1'].includes(option.value??''))unsupported('Unsupported MPEG audio metadata mapping');}
  else if(['-ss','-t','-to'].includes(option.name))unsupported('MPEG audio output time selection is not supported');
  else if(!['-vn','-sn','-dn'].includes(option.name))unsupported('Unsupported MPEG audio stream copy output option: '+option.name);
 }
 if(format!=='framecrc'&&format!=='framemd5')unsupported('MPEG audio stream copy currently requires -f framecrc or -f framemd5 (stream copy into the mp2 muxer is not implemented; .mp3 and -f mp3 outputs take the mp3 muxer route)');
 if(!audio||maps.length>1||maps.some(map=>!['0','0:0','0:a','0:a:0','0:a?','0:a:0?'].includes(map)))unsupported('MPEG audio stream copy requires exactly one selected audio stream');
 const size=probed.size,readAt=probed.readAt.bind(probed),reader:ReadHandle=Object.freeze({size,readAt});
 let opened;
 try{opened=await openMp3(reader,{maxReadBytes:Math.min(65536,budget.maxBufferBytes),signal,url:inputPath,maxTagBytes:Math.min(16<<20,budget.maxResidentBytes)});}
 catch(error){if(error instanceof Mp3DemuxError)throw new ExecutionError(error.code==='unsupported'?'unsupported-command':error.code==='resource-limit'?'resource-budget':'invalid-data',error.message);throw error;}
 const info=opened.info;
 if(info.dataOffset!==accepted.dataOffset||info.codec!==accepted.codec||info.sampleRate!==accepted.sampleRate||info.channels!==accepted.channels)throw new ExecutionError('invalid-data','MPEG audio metadata changed between probe and copy');
 const timestampOffset=-rescale(info.formatStartTimeUs,14112000n,1000000n);
 await waitIo(assertOutputPolicy(context,outputPath,overwrite,noOverwrite),signal);
 const group=await waitIo(openOutputGroup(context.filesystem,[outputPath],overwrite,signal),signal);
 try{
  const packets=async function*(){try{for await(const packet of opened.packets()){if(packet.data.length>budget.maxBufferBytes)throw new ExecutionError('resource-budget','MPEG audio packet exceeds the buffer budget');yield packet;}}catch(error){if(error instanceof Mp3DemuxError)throw new ExecutionError(error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}};
  await muxMpegAudioCopyListing(group.writers[0]!,{codec:info.codec,sampleRate:info.sampleRate,channelLayout:info.channels===1?'mono':'stereo',timestampOffset},packets(),{listing:format==='framemd5'?frameHashListing('md5'):frameCrcListing,maxWriteBytes:budget.maxBufferBytes,signal,bitexact,...(frames===null?{}:{maxPackets:frames})});
  await waitIo(group.commit(),signal);
  return [outputPath];
 }catch(error){
  if(error instanceof OutputGroupError)throw error;
  try{await waitIo(group.abort(error),signal);}catch(cleanup){if(signal.aborted&&cleanup===signal.reason)throw error;throw new OutputGroupError('MPEG audio output cleanup failed',group.effects(),error,[cleanup]);}
  throw error;
 }
}
