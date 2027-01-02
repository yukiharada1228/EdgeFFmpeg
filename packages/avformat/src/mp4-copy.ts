import {openMp4Input as openMp4} from './open-mp4-input.js';
import {assertOutputPolicy} from './output-policy.js';
// SPDX-License-Identifier: LGPL-2.1-or-later
// Selection semantics follow pinned fftools/ffmpeg_mux_init.c and ffmpeg_opt.c; see NOTICE-MP4-COPY.
import{prepareMp4CopyClock}from'./mp4-copy-clock.js';
import{rescale}from'@edge-ffmpeg/avutil';
import type{Rational}from'@edge-ffmpeg/avutil';
import{selectMp4Tracks,validMp4Map,matchesMp4Track}from'./mp4-selection.js';
import{ExecutionError}from'@edge-ffmpeg/core';import type{BackendContext}from'@edge-ffmpeg/core';import type{ParsedCommand,Option}from'@edge-ffmpeg/cli';import{planMp4Copy,muxMp4,muxMovVariant,muxMovFragments,planMovFragments,resolveMovFragmentFlags,MOV_FLAGS,inspectMovVariantSource,describeMovVariantStreams,checkMovVariantCodecs,MovVariantRefusal,applyMovTextSamples,movTextPackets,Mp4Error}from'@edge-ffmpeg/containers';import type{Mp4Input,Mp4TrackInfo,Mp4PacketHeader,Mp4Packet,MovVariantMode,MovWriterMode,MovFragmentMode,MovFragmentPacketRef}from'@edge-ffmpeg/containers';import{openOutputGroup,OutputGroupError}from'./output-group.js';
import{encodeMovTextInput}from'./subtitle-output.js';
import{parseMp4FragmentOptions,MP4_FRAGMENT_OPTIONS}from'./mp4-fragment-options.js';
import type{Mp4FragmentOptions}from'./mp4-fragment-options.js';
import{isTextSubtitleInput,mergeEncodedText,mergedPackets}from'./mp4-copy-text.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** The FF_MOV_FLAG_* bits movenc.h defines (1<<0 .. 1<<24). */
const MOVENC_FLAG_BITS=(1<<25)-1;
/** Native av_guess_format by extension for the MOV family (mp4 precedes psp for ".mp4"). */
export type Mp4CopyMode='mp4'|'ismv'|MovVariantMode;
/** Names of the single pinned mov,mp4,m4a,3gp,3g2,mj2 demuxer accepted by the copy path. */
const MOV_DEMUXER_ALIASES:readonly string[]=['mp4','mov','m4a','3gp','3g2','mj2'];
const MODES=new Set<string>(['mp4','mov','ipod','3gp','3g2','psp','ismv']);
export function mp4CopyOutputMode(file:{readonly url:string;readonly options:readonly Option[]}):Mp4CopyMode|null{const format=file.options.filter(option=>option.name==='-f').at(-1)?.value;if(format!==undefined)return format!==null&&MODES.has(format)?format as Mp4CopyMode:null;const extension=/\.([^./]+)$/.exec(file.url)?.[1]?.toLowerCase();return extension==='mp4'?'mp4':extension==='mov'?'mov':extension==='m4a'||extension==='m4v'||extension==='m4b'?'ipod':extension==='3gp'?'3gp':extension==='3g2'?'3g2':extension==='psp'?'psp':extension==='ismv'||extension==='isma'?'ismv':null;}
/**
 * An MP4/MOV input stream-copied into the MOV family (mp4, mov, ipod) with a second, SRT/ASS/WebVTT input encoded to
 * mov_text: `-i in.mp4 -i in.srt -map 0 -map 1 -c copy -c:s mov_text out.mp4`.
 */
export function wantsMp4TextMux(command:ParsedCommand):boolean{if(command.inputs.length!==2||command.outputs.length!==1)return false;const mode=mp4CopyOutputMode(command.outputs[0]!);return (mode==='mp4'||mode==='mov'||mode==='ipod')&&!isTextSubtitleInput(command.inputs[0]!)&&isTextSubtitleInput(command.inputs[1]!);}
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
export interface Mp4CopyPreflight{readonly input:Mp4CopyFile;/** The text subtitle input encoded to mov_text, and its map (absent: map_auto_subtitle). */readonly textInput?:{readonly file:Mp4CopyFile;readonly mapped:boolean};readonly output:Mp4CopyFile;readonly overwrite:boolean;readonly noOverwrite:boolean;readonly maps:readonly string[];readonly codecs:readonly Option[];readonly video:boolean;readonly audio:boolean;/** -sn absent: mov_text tracks may be mapped (by -map or a -c:s/-scodec name). */readonly subtitle:boolean;readonly maxIndexBytes:number;readonly maxSamples:number;readonly maxMetadataBytes:number;readonly mode:Mp4CopyMode;readonly bitexact:boolean;/** movenc.c fragmentation options (-movflags, -frag_duration, -frag_size, -min_frag_duration, -fragment_index). */readonly fragment:Mp4FragmentOptions}
/** Every MP4 copy check that needs no I/O. Dispatch runs it before an input magic probe opens the source, so a refused request opens nothing. */
export function preflightMp4Copy(command:ParsedCommand,context:BackendContext):Mp4CopyPreflight{
 if(!(command.inputs.length===1||wantsMp4TextMux(command))||command.outputs.length!==1)unsupported('MP4 copy currently requires one input and one output (or an MP4/MOV input and a text subtitle input encoded to mov_text)');const input=command.inputs[0]!,output=command.outputs[0]!;for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/')unsupported('MP4 copy requires absolute virtual paths');if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('MP4 input/output paths must differ');let overwrite=false,noOverwrite=false;
 for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(['-xerror','-noxerror'].includes(option.name))continue;else if(option.name!=='-hide_banner'&&!(option.name==='-cpuflags'&&option.value==='0'))unsupported('Unsupported MP4 global option: '+option.name);}
 for(const option of input.options)if(!(option.name==='-f'&&MOV_DEMUXER_ALIASES.includes(option.value??''))&&option.name!=='-bitexact'&&!(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported('Unsupported MP4 input option: '+option.name);
 const maps:string[]=[],codecs:Option[]=[];let video=true,audio=true,subtitle=true,bitexact=false;for(const option of output.options){const codec=/^-(c|codec)(?::(.+))?$/.exec(option.name);if(codec){if(codec[2]!==undefined&&!/^(\d+|[vas](?::\d+)?)$/.test(codec[2]))unsupported('Unsupported MP4 codec stream specifier');codecs.push({name:codec[2]??'',value:option.value});}else if(option.name==='-vcodec')codecs.push({name:'v',value:option.value});else if(option.name==='-scodec')codecs.push({name:'s',value:option.value});else if(option.name==='-sn')subtitle=false;else if(option.name==='-map')maps.push(option.value??'');else if(option.name==='-vn')video=false;else if(option.name==='-an')audio=false;else if(option.name==='-f')continue;else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;else if(MP4_FRAGMENT_OPTIONS.includes(option.name))continue;else if(option.name!=='-dn')unsupported('Unsupported MP4 output option: '+option.name);}
 let textInput:Mp4CopyPreflight['textInput'];
 if(command.inputs.length===2){
  // The text input's one subtitle stream: -map 1, 1:s, 1:0 or 1:s:0, as the last map (or map_auto_subtitle without maps).
  const textMaps=maps.filter(map=>/^-?1(?::|$)/.test(map));
  if(textMaps.length>1||textMaps.some(map=>!/^1(?::s)?(?::0)?$/.test(map))||textMaps.length&&maps.at(-1)!==textMaps[0])unsupported('The text subtitle input of an MP4 copy is implemented for one last -map 1, 1:s, 1:0 or 1:s:0');
  if(maps.length&&!textMaps.length)unsupported('An unmapped text subtitle input of an MP4 copy is not implemented');
  if(textMaps.length)maps.pop();
  textInput={file:command.inputs[1]!,mapped:textMaps.length>0};
 }
 const mode=mp4CopyOutputMode(output);if(mode===null)unsupported('MP4 copy output requires MP4 format');for(const map of maps)if(!validMp4Map(map))unsupported('Unsupported MP4 mapping: '+map);
 const maxIndexBytes=Math.floor(context.budget.maxResidentBytes/8),maxSamples=Math.min(1048576,Math.floor(maxIndexBytes/128)),maxMetadataBytes=maxIndexBytes;if(maxSamples<1||maxIndexBytes<1024)throw new ExecutionError('resource-budget','MP4 indexing budget is too small');
 const fragment=parseMp4FragmentOptions(output.options);
 if(fragment.given&&mode!=='mp4'&&mode!=='mov'&&mode!=='ismv')unsupported('-movflags and the fragmentation options are implemented for the mp4, mov and ismv muxers');
 if(mode==='ismv'&&textInput)unsupported('mov_text subtitles in the ismv muxer are not implemented');
 return {input,...(textInput?{textInput}:{}),output,overwrite,noOverwrite,maps,codecs,video,audio,subtitle,maxIndexBytes,maxSamples,maxMetadataBytes,mode:mode!,bitexact,fragment};
}
export async function executeMp4Copy(command:ParsedCommand,context:BackendContext):Promise<readonly string[]>{
 const {input,textInput,output,overwrite,noOverwrite,maps,codecs,video,audio,subtitle,maxIndexBytes,maxSamples,maxMetadataBytes,mode,bitexact,fragment}=preflightMp4Copy(command,context);
 const handle=await context.filesystem.openRead(input.url),source=await openMp4(handle,{maxReadBytes:context.budget.maxBufferBytes,maxMoovBytes:maxMetadataBytes,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxSamples,maxTracks:64,maxBoxes:Math.max(64,maxSamples*8),maxDepth:32,signal:context.signal,subtitles:true}),tracks=source.info.tracks;
 if(command.global.some(option=>['-xerror','-noxerror'].includes(option.name)))unsupported('MP4 midstream read error policy is not connected yet');
 // map_auto_subtitle: the MOV family has no default subtitle encoder, so only a -c:s/-scodec name (or -map) maps mov_text.
 const subtitleNamed=codecs.some(option=>option.name==='s');
 if(textInput&&!textInput.mapped&&tracks.some(track=>track.type==='subtitle'))unsupported('Automatic subtitle selection between an MP4 mov_text track and a text subtitle input is not implemented (use -map)');
 // With a text input and no maps, map_auto_subtitle picks the text input's stream (when a subtitle codec is named).
 const textSelected=!!textInput&&subtitle&&(textInput.mapped||!maps.length&&subtitleNamed);
 const selected=selectMp4Tracks(tracks,maps,maxSamples,video,audio,subtitle,!textInput&&subtitleNamed);if(selected.length>64)throw new ExecutionError('resource-budget','MP4 output stream budget exceeded');if(!selected.length&&!textSelected)throw new ExecutionError('invalid-arguments','MP4 output has no selected streams');if(!selected.length)unsupported('A text subtitle input without copied MP4 streams is not implemented (encode the text input alone)');const selectedInfo=selected.map((track,index)=>({...track,index}));for(const track of selectedInfo){let codec:string|null=null;for(const option of codecs)if(matchesMp4Track(track,option.name,selectedInfo))codec=option.value;if(codec!=='copy')unsupported('MP4 encoding is not implemented; selected streams require copy');}
 // HEVC sample entries: movenc.c writes its own hvcC/sdtp/chunk layout for them, which this copy path does not model.
 for(const track of selected)if(track.type==='video'&&['hvc1','hev1','dvh1','dvhe'].includes(track.codecTag))unsupported(`MP4 copy of HEVC (${track.codecTag}) tracks is not implemented; only the raw hevc muxer (-f hevc) takes MP4 HEVC input`);
 // The text input's encoder: -c:s mov_text (or an index/ordinal specifier of the last output stream).
 let textCodec:string|null=null;if(textSelected){const textIndex=selectedInfo.length,ordinal=selectedInfo.filter(track=>track.type==='subtitle').length;for(const option of codecs)if(['','s','s:'+ordinal,String(textIndex)].includes(option.name))textCodec=option.value;
  if(textCodec!=='mov_text'&&textCodec!=='copy')unsupported('The text subtitle input of an MP4 copy is implemented for -c:s mov_text only');}
 await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
 // avformat_write_header: av_opt_set_dict on the muxer options, then mov_init's flag checks (Native leaves an empty output).
 const headerFailure=(logged:readonly string[],reason:string,exitCode:number):never=>{for(const line of logged)context.reportDiagnostic?.({code:'muxer-error',message:line});throw new ExecutionError('invalid-arguments',`Could not write header (incorrect codec parameters ?): ${reason}`,{exitCode});};
 if(fragment.failure)headerFailure(fragment.failure.logged,fragment.failure.reason,fragment.failure.exitCode);
 const fragmentMode=mode==='mp4'||mode==='mov'||mode==='ismv'?mode as MovFragmentMode:null,fragmentFlags=fragmentMode?resolveMovFragmentFlags(fragmentMode,fragment.settings):0;
 if(fragment.settings.movflags&MOV_FLAGS.hybrid_fragmented&&fragment.settings.movflags&MOV_FLAGS.faststart)headerFailure(['Setting both hybrid_fragmented and faststart is not supported.'],'Invalid argument',234);
 // Bits 25..31 name no FF_MOV_FLAG_* and change nothing in movenc.c (Native writes the plain mp4 for -movflags 2147483648).
 if(fragment.given&&!fragmentFlags&&fragment.settings.movflags&MOVENC_FLAG_BITS)unsupported('-movflags without fragmentation (faststart, rtphint, metadata and colour flags) is not implemented');
 if(fragmentFlags){
  if(textSelected||selected.some(track=>track.type==='subtitle'))unsupported('Fragmented output of mov_text subtitles is not implemented');
  return executeMp4Fragments(context,{handle,clockSource:await prepareMp4CopyClock(source,{selectedTracks:selected.map(track=>track.index),maxSamples,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxFrameBytes:Math.floor(context.budget.maxResidentBytes/2),signal:context.signal}),selected,mode:fragmentMode!,bitexact,maxIndexBytes,maxSamples,maxMetadataBytes,fragment,output:output.url,overwrite});
 }
 for(const track of selectedInfo){
 // Native mux.c returns AVERROR(EINVAL) for an unset audio rate; ffmpeg.c
 // returns that signed status, observed as 234 by the process/CLI.
 if(track.type==='audio'&&(track.sampleRate===undefined||track.sampleRate<=0))throw new ExecutionError('invalid-arguments','sample rate not set',{exitCode:234});}
 const clockSource=await prepareMp4CopyClock(source,{selectedTracks:selected.map(track=>track.index),maxSamples,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxFrameBytes:Math.floor(context.budget.maxResidentBytes/2),signal:context.signal});const view=mapped(clockSource,selected,maxSamples),plan=planMp4Copy(view,{maxIndexBytes,maxSamples,signal:context.signal});
 // MOV family: every movenc.c refusal and unported source property is checked before the output opens.
 // mov_text tracks go through the MOV-family writer in every mode (MP4 included), with movenc.c's subtitle end samples.
 let encoded:Awaited<ReturnType<typeof encodeMovTextInput>>|undefined;
 if(textSelected){
  const report=(message:string)=>context.reportDiagnostic?.({code:'subtitle',message});
  // Stream copy of the subrip/ass/webvtt codec: mov_init finds no tag for it.
  if(textCodec==='copy'){const codec=/\.(ass|ssa)$/i.test(textInput!.file.url)||textInput!.file.options.some(option=>option.name==='-f'&&option.value==='ass')?'ass':/\.vtt$/i.test(textInput!.file.url)||textInput!.file.options.some(option=>option.name==='-f'&&option.value==='webvtt')?'webvtt':'subrip';report('Could not find tag for codec '+codec+' in stream #'+selectedInfo.length+', codec not currently supported in container');throw new ExecutionError('invalid-arguments','Could not write header (incorrect codec parameters ?): Invalid argument',{exitCode:234});}
  encoded=await encodeMovTextInput(textInput!.file,context,report);
  // check_pkt: a duration outside 0..INT_MAX fails the packet with AVERROR(EINVAL).
  for(const packet of encoded.packets)if(packet.duration<0n||packet.duration>0x7fffffffn){report('Application provided duration: '+packet.duration+' in stream '+selectedInfo.length+' is invalid');throw new ExecutionError('invalid-arguments','Error muxing a packet',{exitCode:234});}
 }
 const merged=encoded?mergeEncodedText(plan,encoded,0,0):undefined,muxPlan=merged?merged.plan:plan;
 const text=muxPlan.map(track=>track.info.type==='subtitle'),hasText=text.some(Boolean);
 if(hasText&&mode!=='mp4'&&mode!=='mov'&&mode!=='ipod')unsupported('mov_text subtitles in the 3gp, 3g2 and psp muxers (3GPP timed text profiles) are not implemented (mp4, mov and ipod are)');
 const copiedStreams=mode==='mp4'&&!hasText?undefined:await describeMovVariantCopy(handle,view,selected,mode,plan,maxMetadataBytes,context);
 const streams=copiedStreams&&encoded?[...copiedStreams,Object.freeze({codec:'mov_text' as const,tag:mode==='mov'?'text':'tx3g',extradata:encoded.extradata,bitRate:0n,width:0,height:0,compressorName:new Uint8Array(0)})]:copiedStreams;
 let layout:ReturnType<typeof applyMovTextSamples>|undefined;if(hasText){try{layout=applyMovTextSamples(muxPlan,text);}catch(error){if(error instanceof Mp4Error)unsupported(error.message);throw error;}}
 const group=await openOutputGroup(context.filesystem,[output.url],overwrite,context.signal);try{if(streams)await muxMovVariant(group.writers[0]!,layout?layout.plan:plan,streams,layout?movTextPackets(layout,merged?mergedPackets(merged,encoded!,plan.length,view.interleavedPackets()):view.interleavedPackets()):view.interleavedPackets(),{mode:mode as MovWriterMode,bitexact,maxMetadataBytes,maxPacketBytes:context.budget.maxBufferBytes,maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});else await muxMp4(group.writers[0]!,plan,view.interleavedPackets(),{maxMetadataBytes,maxIndexBytes,maxSamples,maxPacketBytes:context.budget.maxBufferBytes,maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});await group.commit();return[output.url];}catch(error){if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('MP4 output cleanup failed',group.effects(),error,[cleanup]);}throw error;}
}

async function describeMovVariantCopy(handle:Parameters<typeof inspectMovVariantSource>[0],view:Mp4Input,selected:readonly Mp4TrackInfo[],mode:MovWriterMode,plan:ReturnType<typeof planMp4Copy>,maxMetadataBytes:number,context:BackendContext){
 try{
  checkMovVariantCodecs(view.info.tracks,mode);
  const facts=await inspectMovVariantSource(handle,{maxReadBytes:context.budget.maxBufferBytes,maxMoovBytes:maxMetadataBytes,maxBoxes:Math.max(64,Math.floor(maxMetadataBytes/8)),signal:context.signal});
  const streams=await describeMovVariantStreams(view.info.tracks,selected.map(track=>track.id),facts,mode,async index=>{for await(const packet of view.packets(index,0n,1n))return packet.data;return undefined;});
  // movenc.c mov_init doubles a video track timescale until it reaches 10000; the copy plan keeps the source clock.
  for(const track of plan)if(track.info.type==='video'&&track.info.timeBase.den<10000n)unsupported('MOV-family copy of a video timescale below 10000 is not implemented');
  return streams;
 }catch(error){if(error instanceof MovVariantRefusal)throw new ExecutionError('invalid-arguments',error.message,{exitCode:error.exitCode});throw error;}
}

interface Mp4FragmentRequest{readonly handle:Parameters<typeof inspectMovVariantSource>[0];readonly clockSource:Mp4Input;readonly selected:readonly Mp4TrackInfo[];readonly mode:MovFragmentMode;readonly bitexact:boolean;readonly maxIndexBytes:number;readonly maxSamples:number;readonly maxMetadataBytes:number;readonly fragment:Mp4FragmentOptions;readonly output:string;readonly overwrite:boolean}
/**
 * Fragmented mp4/mov/ismv stream copy (movenc.c FF_MOV_FLAG_FRAGMENT): the copy plan in the muxer clocks (ismv: 10 MHz for every
 * track), the MOV-family stream descriptions and the demuxer's packet order, which mux.c's interleaver turns into fragments.
 */
async function executeMp4Fragments(context:BackendContext,request:Mp4FragmentRequest):Promise<readonly string[]>{
 const {handle,clockSource,selected,mode,bitexact,maxIndexBytes,maxSamples,maxMetadataBytes,fragment}=request;
 for(const track of selected){
  // Native mux.c returns AVERROR(EINVAL) for an unset audio rate; ffmpeg.c returns that signed status (234).
  if(track.type==='audio'&&(track.sampleRate===undefined||track.sampleRate<=0))throw new ExecutionError('invalid-arguments','sample rate not set',{exitCode:234});
 }
 const view=mapped(clockSource,selected,maxSamples);
 let plan;try{plan=planMp4Copy(view,{maxIndexBytes,maxSamples,signal:context.signal,...(mode==='ismv'?{timeBase:{num:1n,den:10000000n}}:{})});}catch(error){if(error instanceof Mp4Error&&error.code==='unsupported')unsupported(error.message);throw error;}
 const streams=await describeMovVariantCopy(handle,view,selected,mode,plan,maxMetadataBytes,context);
 // mov_find_next_sample order of the selected tracks: what av_interleaved_write_frame receives.
 const indexOf=new Map(selected.map((track,index)=>[track.index,index]));const demuxOrder:MovFragmentPacketRef[]=[];
 for(const header of clockSource.interleavedPacketHeaders()){const stream=indexOf.get(header.streamIndex);if(stream!==undefined)demuxOrder.push({stream,sample:Number(header.sampleIndex)});}
 // The whole fragment layout (and every unported flag or stream refusal) is decided before the output opens.
 const options={mode,bitexact,maxMetadataBytes,settings:fragment.settings};
 let layout;try{layout=planMovFragments(plan,demuxOrder,streams,options);}catch(error){if(error instanceof Mp4Error&&error.code==='unsupported')unsupported(error.message);throw error;}
 const group=await openOutputGroup(context.filesystem,[request.output],request.overwrite,context.signal);
 try{
  await muxMovFragments(group.writers[0]!,plan,demuxOrder,streams,view.interleavedPackets(),{...options,layout,maxPacketBytes:context.budget.maxBufferBytes,maxWriteBytes:context.budget.maxBufferBytes,maxBufferedBytes:Math.max(1,Math.min(0x7fffffff,Math.floor(context.budget.maxResidentBytes/2))),signal:context.signal});
  await group.commit();return[request.output];
 }catch(error){if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('MP4 output cleanup failed',group.effects(),error,[cleanup]);}throw error;}
}
