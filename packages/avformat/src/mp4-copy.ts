import {openMp4Input as openMp4} from './open-mp4-input.js';
import {assertOutputPolicy} from './output-policy.js';
// SPDX-License-Identifier: LGPL-2.1-or-later
// Selection semantics follow pinned fftools/ffmpeg_mux_init.c and ffmpeg_opt.c; see NOTICE-MP4-COPY.
import{prepareMp4CopyClock}from'./mp4-copy-clock.js';
import{rescale}from'@edge-ffmpeg/avutil';
import type{Rational}from'@edge-ffmpeg/avutil';
import{selectMp4Tracks,validMp4Map,matchesMp4Track}from'./mp4-selection.js';
import{ExecutionError}from'@edge-ffmpeg/core';import type{BackendContext}from'@edge-ffmpeg/core';import type{ParsedCommand,Option}from'@edge-ffmpeg/cli';import{planMp4Copy,muxMp4,muxMovVariant,inspectMovVariantSource,describeMovVariantStreams,checkMovVariantCodecs,MovVariantRefusal}from'@edge-ffmpeg/containers';import type{Mp4Input,Mp4TrackInfo,Mp4PacketHeader,Mp4Packet,MovVariantMode}from'@edge-ffmpeg/containers';import{openOutputGroup,OutputGroupError}from'./output-group.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** Native av_guess_format by extension for the MOV family (mp4 precedes psp for ".mp4"). */
export type Mp4CopyMode='mp4'|MovVariantMode;
/** Names of the single pinned mov,mp4,m4a,3gp,3g2,mj2 demuxer accepted by the copy path. */
const MOV_DEMUXER_ALIASES:readonly string[]=['mp4','mov','m4a','3gp','3g2'];
const MODES=new Set<string>(['mp4','mov','ipod','3gp','3g2','psp']);
export function mp4CopyOutputMode(file:{readonly url:string;readonly options:readonly Option[]}):Mp4CopyMode|null{const format=file.options.filter(option=>option.name==='-f').at(-1)?.value;if(format!==undefined)return format!==null&&MODES.has(format)?format as Mp4CopyMode:null;const extension=/\.([^./]+)$/.exec(file.url)?.[1]?.toLowerCase();return extension==='mp4'?'mp4':extension==='mov'?'mov':extension==='m4a'||extension==='m4v'||extension==='m4b'?'ipod':extension==='3gp'?'3gp':extension==='3g2'?'3g2':extension==='psp'?'psp':null;}
export function wantsMp4Copy(command:ParsedCommand):boolean{return command.inputs.some(file=>MOV_DEMUXER_ALIASES.includes(file.options.filter(option=>option.name==='-f').at(-1)?.value??''))||command.outputs.some(file=>mp4CopyOutputMode(file)!==null);}

/** The selected tracks renumbered from zero, start-time normalized and interleaved as the copy CLI feeds its muxer. */
export function mapped(source:Mp4Input,selected:readonly Mp4TrackInfo[],maxSamples:number):Mp4Input{
 const startUs=source.info.startTimeUs??0n,base={num:1n,den:1000000n};const info={...source.info,startTimeUs:0n,tracks:selected.map((track,index)=>({...track,...(track.startTime===undefined?{}:{startTime:track.startTime-rescale(startUs,base,track.timeBase)}),index,id:index+1}))};
 const normalize=<T extends {pts:bigint|null;dts:bigint|null;timeBase:Rational}>(packet:T):T=>{if(startUs===0n)return packet;const offset=rescale(startUs,base,packet.timeBase),pts=packet.pts===null?null:packet.pts-offset,dts=packet.dts===null?null:packet.dts-offset;for(const value of [pts,dts])if(value!==null&&(value<-(1n<<63n)+1n||value>(1n<<63n)-1n))throw new ExecutionError('invalid-arguments','MP4 copy start-time normalization overflow');return {...packet,pts,dts};};
 function* headers():Iterable<Mp4PacketHeader>{const entries:Mp4PacketHeader[]=[];for(const packet of source.interleavedPacketHeaders())for(const[streamIndex,track]of selected.entries())if(packet.streamIndex===track.index){if(entries.length>=maxSamples)unsupported('MP4 selected sample budget exceeded');entries.push(normalize({...packet,streamIndex}));}const queues=selected.map((_,index)=>entries.filter(packet=>packet.streamIndex===index)),cursors=new Uint32Array(selected.length);for(;;){let best=-1;for(let i=0;i<queues.length;i++){const a=queues[i]![cursors[i]!];if(!a)continue;if(best<0){best=i;continue;}const b=queues[best]![cursors[best]!]!,left=a.dts!*a.timeBase.num*b.timeBase.den,right=b.dts!*b.timeBase.num*a.timeBase.den;if(left<right||left===right&&i<best)best=i;}if(best<0)break;yield queues[best]![cursors[best]!]!;cursors[best]=cursors[best]!+1;}}
 return{info,interleavedPacketHeaders:headers,async *interleavedPackets():AsyncIterable<Mp4Packet>{for(const header of headers())for await(const packet of source.packets(selected[header.streamIndex]!.index,header.sampleIndex,1n))yield normalize({...packet,streamIndex:header.streamIndex});},async *packets(track,start=0n,count?:bigint):AsyncIterable<Mp4Packet>{const original=selected[track];if(!original)return unsupported('Invalid mapped MP4 stream');for await(const packet of source.packets(original.index,start,count))yield normalize({...packet,streamIndex:track});}};
}
type Mp4CopyFile=ParsedCommand['inputs'][number];
/** Accepted MP4 copy request; every field comes from the command and budget, never from the input. */
export interface Mp4CopyPreflight{readonly input:Mp4CopyFile;readonly output:Mp4CopyFile;readonly overwrite:boolean;readonly noOverwrite:boolean;readonly maps:readonly string[];readonly codecs:readonly Option[];readonly video:boolean;readonly audio:boolean;readonly maxIndexBytes:number;readonly maxSamples:number;readonly maxMetadataBytes:number;readonly mode:Mp4CopyMode;readonly bitexact:boolean}
/** Every MP4 copy check that needs no I/O. Dispatch runs it before an input magic probe opens the source, so a refused request opens nothing. */
export function preflightMp4Copy(command:ParsedCommand,context:BackendContext):Mp4CopyPreflight{
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('MP4 copy currently requires one input and one output');const input=command.inputs[0]!,output=command.outputs[0]!;for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/')unsupported('MP4 copy requires absolute virtual paths');if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('MP4 input/output paths must differ');let overwrite=false,noOverwrite=false;
 for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(['-xerror','-noxerror'].includes(option.name))continue;else if(option.name!=='-hide_banner'&&!(option.name==='-cpuflags'&&option.value==='0'))unsupported('Unsupported MP4 global option: '+option.name);}
 for(const option of input.options)if(!(option.name==='-f'&&MOV_DEMUXER_ALIASES.includes(option.value??''))&&option.name!=='-bitexact'&&!(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported('Unsupported MP4 input option: '+option.name);
 const maps:string[]=[],codecs:Option[]=[];let video=true,audio=true,bitexact=false;for(const option of output.options){const codec=/^-(c|codec)(?::(.+))?$/.exec(option.name);if(codec){if(codec[2]!==undefined&&!/^(\d+|[va](?::\d+)?)$/.test(codec[2]))unsupported('Unsupported MP4 codec stream specifier');codecs.push({name:codec[2]??'',value:option.value});}else if(option.name==='-vcodec')codecs.push({name:'v',value:option.value});else if(option.name==='-map')maps.push(option.value??'');else if(option.name==='-vn')video=false;else if(option.name==='-an')audio=false;else if(option.name==='-f')continue;else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;else if(!['-sn','-dn'].includes(option.name))unsupported('Unsupported MP4 output option: '+option.name);}
 const mode=mp4CopyOutputMode(output);if(mode===null)unsupported('MP4 copy output requires MP4 format');for(const map of maps)if(!validMp4Map(map))unsupported('Unsupported MP4 mapping: '+map);
 const maxIndexBytes=Math.floor(context.budget.maxResidentBytes/8),maxSamples=Math.min(1048576,Math.floor(maxIndexBytes/128)),maxMetadataBytes=maxIndexBytes;if(maxSamples<1||maxIndexBytes<1024)throw new ExecutionError('resource-budget','MP4 indexing budget is too small');
 return {input,output,overwrite,noOverwrite,maps,codecs,video,audio,maxIndexBytes,maxSamples,maxMetadataBytes,mode:mode!,bitexact};
}
export async function executeMp4Copy(command:ParsedCommand,context:BackendContext):Promise<readonly string[]>{
 const {input,output,overwrite,noOverwrite,maps,codecs,video,audio,maxIndexBytes,maxSamples,maxMetadataBytes,mode,bitexact}=preflightMp4Copy(command,context);
 const handle=await context.filesystem.openRead(input.url),source=await openMp4(handle,{maxReadBytes:context.budget.maxBufferBytes,maxMoovBytes:maxMetadataBytes,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxSamples,maxTracks:64,maxBoxes:Math.max(64,maxSamples*8),maxDepth:32,signal:context.signal}),tracks=source.info.tracks;
 if(command.global.some(option=>['-xerror','-noxerror'].includes(option.name)))unsupported('MP4 midstream read error policy is not connected yet');
 const selected=selectMp4Tracks(tracks,maps,maxSamples,video,audio);if(selected.length>64)throw new ExecutionError('resource-budget','MP4 output stream budget exceeded');if(!selected.length)throw new ExecutionError('invalid-arguments','MP4 output has no selected streams');const selectedInfo=selected.map((track,index)=>({...track,index}));for(const track of selectedInfo){let codec:string|null=null;for(const option of codecs)if(matchesMp4Track(track,option.name,selectedInfo))codec=option.value;if(codec!=='copy')unsupported('MP4 encoding is not implemented; selected streams require copy');}
 await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
 for(const track of selectedInfo){
 // Native mux.c returns AVERROR(EINVAL) for an unset audio rate; ffmpeg.c
 // returns that signed status, observed as 234 by the process/CLI.
 if(track.type==='audio'&&(track.sampleRate===undefined||track.sampleRate<=0))throw new ExecutionError('invalid-arguments','sample rate not set',{exitCode:234});}
 const clockSource=await prepareMp4CopyClock(source,{selectedTracks:selected.map(track=>track.index),maxSamples,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxFrameBytes:Math.floor(context.budget.maxResidentBytes/2),signal:context.signal});const view=mapped(clockSource,selected,maxSamples),plan=planMp4Copy(view,{maxIndexBytes,maxSamples,signal:context.signal});
 // MOV family: every movenc.c refusal and unported source property is checked before the output opens.
 const streams=mode==='mp4'?undefined:await describeMovVariantCopy(handle,view,selected,mode,plan,maxMetadataBytes,context);
 const group=await openOutputGroup(context.filesystem,[output.url],overwrite,context.signal);try{if(streams)await muxMovVariant(group.writers[0]!,plan,streams,view.interleavedPackets(),{mode:mode as MovVariantMode,bitexact,maxMetadataBytes,maxPacketBytes:context.budget.maxBufferBytes,maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});else await muxMp4(group.writers[0]!,plan,view.interleavedPackets(),{maxMetadataBytes,maxIndexBytes,maxSamples,maxPacketBytes:context.budget.maxBufferBytes,maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});await group.commit();return[output.url];}catch(error){if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('MP4 output cleanup failed',group.effects(),error,[cleanup]);}throw error;}
}

async function describeMovVariantCopy(handle:Parameters<typeof inspectMovVariantSource>[0],view:Mp4Input,selected:readonly Mp4TrackInfo[],mode:MovVariantMode,plan:ReturnType<typeof planMp4Copy>,maxMetadataBytes:number,context:BackendContext){
 try{
  checkMovVariantCodecs(view.info.tracks,mode);
  const facts=await inspectMovVariantSource(handle,{maxReadBytes:context.budget.maxBufferBytes,maxMoovBytes:maxMetadataBytes,maxBoxes:Math.max(64,Math.floor(maxMetadataBytes/8)),signal:context.signal});
  const streams=await describeMovVariantStreams(view.info.tracks,selected.map(track=>track.id),facts,mode,async index=>{for await(const packet of view.packets(index,0n,1n))return packet.data;return undefined;});
  // movenc.c mov_init doubles a video track timescale until it reaches 10000; the copy plan keeps the source clock.
  for(const track of plan)if(track.info.type==='video'&&track.info.timeBase.den<10000n)unsupported('MOV-family copy of a video timescale below 10000 is not implemented');
  return streams;
 }catch(error){if(error instanceof MovVariantRefusal)throw new ExecutionError('invalid-arguments',error.message,{exitCode:error.exitCode});throw error;}
}
