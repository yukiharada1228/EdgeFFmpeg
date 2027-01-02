// SPDX-License-Identifier: LGPL-2.1-or-later
// Stream copy into the MPEG program stream muxers (./mpegps-mux.ts) from the MPEG-TS and MP3/MP2 readers of
// ./mpegts-output.ts, which already carry the pinned FFmpeg 9.0.2 CLI copy path (fftools/ffmpeg_mux_init.c stream
// selection, fftools/ffmpeg_demux.c ts_offset, fftools/ffmpeg_mux.c of_streamcopy and mux_fixup_ts, libavformat/mux.c
// ff_interleave_packet_per_dts). The program stream muxers have neither AVFMT_TS_NONSTRICT nor AVFMT_NOTIMESTAMPS, so
// the strict DTS repair of mux_fixup_ts applies as for mpegts; they have no check_bitstream, default subtitle or data
// codec. codecpar->bit_rate (the mux rate estimate) is the probed value avformat_find_stream_info left. See ../NOTICE-MPEGPS.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import type {MpegTsMuxStream} from './mpegts-mux.js';
import type {MpegTsPlan,MpegTsRoute,MpegTsWriter} from './mpegts-output.js';
import type {MpegPsMuxStream} from './mpegps-mux.js';
import {applyMpegPsMuxerOption,defaultMpegPsMuxerSettings,MPEG_PS_MUXER_OPTIONS,mpegPsOutputFormat,writeMpegPs} from './mpegps-output.js';
import type {MpegPsMuxerSettings} from './mpegps-output.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const formatOf=(file:{readonly options:readonly {readonly name:string;readonly value:string|null}[]})=>file.options.filter(option=>option.name==='-f').at(-1)?.value??null;
/** The single output resolves to a program stream muxer. */
export function mpegPsOutputRequested(command:ParsedCommand):boolean{return command.outputs.length>=1&&command.outputs.some(file=>mpegPsOutputFormat(file)!==null);}
export type MpegPsCopyInput='mpegts'|'mp3'|'mpegps';
export interface MpegPsCopyPlan {readonly mpegts:MpegTsPlan;readonly declared:MpegPsCopyInput|null;readonly settings:MpegPsMuxerSettings}
/** Every refusal that needs no I/O, before the input is opened or probed. */
export function preflightMpegPsCopy(command:ParsedCommand):MpegPsCopyPlan{
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('MPEG program stream stream copy requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!,format=mpegPsOutputFormat(output);
 if(format===null)unsupported('MPEG program stream output requires -f mpeg/vob/dvd/svcd/vcd or a .mpg/.mpeg/.vob/.dvd output');
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/')unsupported('MPEG program stream copy requires absolute virtual paths (pipe output is not a virtual file)');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('MPEG program stream input/output paths must differ');
 let overwrite=false,noOverwrite=false,video=true,audio=true,subtitle=true,data=true;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name!=='-hide_banner')unsupported('Unsupported MPEG program stream copy global option: '+option.name);
 }
 const declaredFormat=formatOf(input);let declared:MpegPsCopyInput|null=null;
 if(declaredFormat!==null){
  if(declaredFormat==='mpegts')declared='mpegts';
  else if(declaredFormat==='mp3')declared='mp3';
  else if(declaredFormat==='mpeg')declared='mpegps';
  else unsupported(`MPEG program stream output is implemented for stream copy from MPEG-TS, MPEG program stream and MP3/MP2 inputs and for the MPEG-1/2 video, MP2 and AC-3 encoders, not for -f ${declaredFormat} input`);
 }
 for(const option of input.options){
  if(option.name==='-f'||option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))continue;
  if(['-ss','-sseof','-t','-to','-itsoffset'].includes(option.name))unsupported('Input time selection and offsets are not implemented for MPEG program stream copy');
  unsupported('Unsupported MPEG program stream copy input option: '+option.name);
 }
 const maps:string[]=[],codecs:{spec:string;value:string}[]=[],settings=defaultMpegPsMuxerSettings();
 for(const option of output.options){
  const codec=/^-(?:c|codec)(?::(.+))?$/.exec(option.name);
  if(codec){if(codec[1]!==undefined&&!/^(\d+|[vas](?::\d+)?)$/.test(codec[1]))unsupported(`Unsupported codec stream specifier for MPEG program stream output: ${codec[1]}`);codecs.push({spec:codec[1]??'',value:option.value??''});}
  else if(option.name==='-vcodec')codecs.push({spec:'v',value:option.value??''});
  else if(option.name==='-acodec')codecs.push({spec:'a',value:option.value??''});
  else if(option.name==='-map'){if(maps.length>=64)unsupported('MPEG program stream map limit exceeded');maps.push(option.value??'');}
  else if(option.name==='-vn')video=false;else if(option.name==='-an')audio=false;
  else if(option.name==='-sn')subtitle=false;else if(option.name==='-dn')data=false;
  else if(option.name==='-f')continue;
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))continue;
  else if(MPEG_PS_MUXER_OPTIONS.test(option.name))applyMpegPsMuxerOption(settings,option.name,option.value);
  else unsupported('Unsupported MPEG program stream copy output option: '+option.name);
 }
 return {declared,settings,mpegts:{input,output,declared:declared==='mpegts'?'mpegts':declared==='mp3'?'mp3':null,overwrite,noOverwrite,maps,codecs,video,audio,subtitle,data,autoBsf:false,muxerLabel:'MPEG program stream'}};
}
/** The program stream muxer's view of a stream the copy readers describe (codecpar->bit_rate, no CPB properties). */
function psStream(stream:MpegTsMuxStream):MpegPsMuxStream{
 if(stream.codec==='aac'||stream.codec==='mpeg1video'||stream.codec==='mpeg2video'||stream.codec==='hevc'||stream.codec==='pcm_bluray')return unsupported(`MPEG program stream copy of ${stream.codec} from this input is not implemented`);
 if(stream.bitRate===null||stream.bitRate===undefined)return unsupported('MPEG program stream copy of a stream whose codec bit rate the parser averages over its probing window is not implemented (the mux rate depends on it)');
 return {kind:stream.kind,codec:stream.codec,bitRate:stream.bitRate,cpb:null};
}
/** The route handed to the MPEG-TS and MP3 readers: their packet plan goes to the program stream muxer. */
export function mpegPsCopyRoute(plan:MpegPsCopyPlan):MpegTsRoute{
 const format=mpegPsOutputFormat(plan.mpegts.output)!;
 const write:MpegTsWriter=async(context:BackendContext,tsPlan,streams,prepare)=>writeMpegPs(context,{url:tsPlan.output.url,format,overwrite:tsPlan.overwrite,noOverwrite:tsPlan.noOverwrite,settings:plan.settings},streams.map(psStream),prepare);
 return {plan:plan.mpegts,write};
}
