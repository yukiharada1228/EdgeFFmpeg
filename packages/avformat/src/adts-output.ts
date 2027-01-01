// SPDX-License-Identifier: LGPL-2.1-or-later
// AAC stream copy from ISO BMFF/QuickTime inputs into the pinned FFmpeg 9.0.2 adts muxer (libavformat/adtsenc.c). The
// stream codec and extradata follow libavformat/mov.c, mov_esds.c and isom.c (ff_mp4_read_dec_config_descr); the
// output-stream checks follow libavformat/mux.c init_muxer (FF_OFMT_FLAG_MAX_ONE_OF_EACH, FF_OFMT_FLAG_ONLY_DEFAULT_CODECS)
// and fftools/ffmpeg_mux_init.c (stream selection, streamcopy). See packages/containers/NOTICE-ADTS.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {mpeg4audioGetConfig,Mpeg4AudioConfigError} from '@edge-ffmpeg/avcodec';
import {adtsConfigFromExtradata,adtsFrameHeader,AdtsMuxError,muxAdts,mp4AudioDecoderConfig} from '@edge-ffmpeg/containers';
import type {AacConfiguration,AdtsConfig,Mp4Input,Mp4TrackInfo} from '@edge-ffmpeg/containers';
import {openMp4Input} from './open-mp4-input.js';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {selectMp4Tracks,validMp4Map,matchesMp4Track} from './mp4-selection.js';
import {avMatchName} from './image2-output.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** AVERROR(EINVAL) and AVERROR_INVALIDDATA as ffmpeg exit statuses. */
const EINVAL_EXIT=234,INVALIDDATA_EXIT=183;
const einval=(message:string)=>new ExecutionError('invalid-arguments',message,{exitCode:EINVAL_EXIT});
const bitexactFlag=(option:{name:string;value:string|null})=>option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'');
const formatOf=(file:{readonly options:readonly {readonly name:string;readonly value:string|null}[]})=>file.options.filter(option=>option.name==='-f').at(-1)?.value??null;
/** -f adts, or no -f and an .aac/.adts name (av_guess_format: the adts muxer's extensions, av_match_ext is case-insensitive). */
export function adtsOutputFormat(format:string|null,url:string):boolean{return format==='adts'||format===null&&/\.(aac|adts)$/i.test(url);}
/** Some output resolves to the adts muxer. */
export function adtsOutputRequested(command:ParsedCommand):boolean{return command.outputs.some(file=>adtsOutputFormat(formatOf(file),file.url));}
/** The demuxers this route reads: declared mov/mp4/m4a, or an undeclared input whose first box is ftyp (probed by the caller). */
export function adtsDeclaredMp4Input(command:ParsedCommand):boolean{return ['mp4','mov','m4a'].includes(formatOf(command.inputs[0]!)??'');}

/** The adts AVOptions (all AV_OPT_TYPE_BOOL, [0, 1], default 0). */
const MUXER_OPTIONS=['-write_id3v2','-write_apetag','-write_mpeg2'] as const;
/** set_string_bool (libavutil/opt.c) for a [0, 1] option: strtol's long narrowed to int, EINVAL outside the range. */
export function parseAdtsBoolean(name:string,text:string):boolean{
 const fail=()=>einval(`Unable to parse "${name}" option value "${text}" as boolean`);
 let value:number;
 if(text==='auto')value=-1;
 else if(avMatchName(text,'true,y,yes,enable,enabled,on'))value=1;
 else if(avMatchName(text,'false,n,no,disable,disabled,off'))value=0;
 else if(text==='')value=0;
 else{
  const match=/^[ \t\n\v\f\r]*([+-]?)(\d+)$/.exec(text);if(!match)throw fail();
  let parsed=BigInt(match[1]+match[2]!);const max=(1n<<63n)-1n;parsed=parsed>max?max:parsed< -max-1n?-max-1n:parsed;
  value=Number(BigInt.asIntN(32,parsed));
 }
 if(value<0||value>1)throw fail();
 return value===1;
}

export interface AdtsCopyPlan {
 readonly input:ParsedCommand['inputs'][number];readonly output:ParsedCommand['outputs'][number];
 readonly overwrite:boolean;readonly noOverwrite:boolean;readonly maps:readonly string[];readonly codecs:readonly {name:string;value:string|null}[];
 readonly video:boolean;readonly audio:boolean;readonly mpeg2:boolean;
 /** An invalid muxer AVOption value: Native fails in avformat_write_header (after the overwrite check) with EINVAL. */
 readonly optionFailure:ExecutionError|null;
}
/** Every refusal that needs no I/O, before the input is opened or probed. */
export function preflightAdtsCopy(command:ParsedCommand):AdtsCopyPlan{
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('ADTS output requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 if(!adtsOutputFormat(formatOf(output),output.url))unsupported('ADTS output requires one input and one output');
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/')unsupported('ADTS stream copy requires absolute virtual paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('ADTS input/output paths must differ');
 const declared=formatOf(input);
 if(declared!==null&&!['mp4','mov','m4a'].includes(declared))unsupported(`ADTS output is implemented for AAC stream copy from MP4/MOV inputs only, not -f ${declared}`);
 let overwrite=false,noOverwrite=false,video=true,audio=true;
 for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name!=='-hide_banner')unsupported('Unsupported ADTS stream copy global option: '+option.name);}
 for(const option of input.options)if(option.name!=='-f'&&!bitexactFlag(option))unsupported('Unsupported ADTS stream copy input option: '+option.name);
 const maps:string[]=[],codecs:{name:string;value:string|null}[]=[];
 // The format options dictionary (av_dict_set): a repeated key moves the last entry into its slot and appends.
 const dictionary:{name:string;value:string}[]=[];
 for(const option of output.options){
  const codec=/^-(c|codec)(?::(.+))?$/.exec(option.name);
  if(codec){if(codec[2]!==undefined&&!/^(\d+|[va](?::\d+)?)$/.test(codec[2]))unsupported('Unsupported ADTS codec stream specifier');codecs.push({name:codec[2]??'',value:option.value});}
  else if(option.name==='-acodec')codecs.push({name:'a',value:option.value});
  else if(option.name==='-vcodec')codecs.push({name:'v',value:option.value});
  else if(option.name==='-map'){if(maps.length>=64)unsupported('ADTS map limit exceeded');maps.push(option.value??'');}
  else if(option.name==='-vn')video=false;else if(option.name==='-an')audio=false;
  else if(option.name==='-f'){if(option.value!=='adts')unsupported('ADTS stream copy requires -f adts');}
  else if(bitexactFlag(option))continue;
  else if((MUXER_OPTIONS as readonly string[]).includes(option.name)){
   const at=dictionary.findIndex(entry=>entry.name===option.name);
   if(at>=0){dictionary[at]=dictionary.at(-1)!;dictionary.pop();}
   dictionary.push({name:option.name,value:option.value??''});
  }
  else if(!['-sn','-dn'].includes(option.name))unsupported('Unsupported ADTS stream copy output option: '+option.name);
 }
 for(const map of maps)if(!validMp4Map(map))unsupported('Unsupported MP4 mapping: '+map);
 // av_opt_set_dict2 stops at the first invalid entry; valid entries before it are already applied.
 const values=new Map<string,boolean>();let optionFailure:ExecutionError|null=null;
 for(const entry of dictionary){try{values.set(entry.name,parseAdtsBoolean(entry.name.slice(1),entry.value));}catch(error){if(!(error instanceof ExecutionError))throw error;optionFailure=error;break;}}
 if(!optionFailure){
  if(values.get('-write_id3v2'))unsupported('ADTS -write_id3v2 1 is not implemented: the ID3v2 header carries the input and muxer metadata');
  if(values.get('-write_apetag'))unsupported('ADTS -write_apetag 1 is not implemented: the APE tag carries the input and muxer metadata');
 }
 return {input,output,overwrite,noOverwrite,maps,codecs,video,audio,mpeg2:values.get('-write_mpeg2')??false,optionFailure};
}

/** ff_codec_movaudio_tags entries other than mp4a: audio streams the mov demuxer gives a non-AAC codec. */
const NON_AAC_AUDIO_TAGS=new Set(['apac','ac-3','sac3','ac-4','ima4','alac','samr','sawb','dtsc','dtsh','dtsl','dtse','DTS ','ec-3','vdva','dvca','agsm','ilbc','MAC3','MAC6','.mp1','.mp2','.mp3','mp3 ','nmos','NELL','alaw','fl32','fl64','ulaw','twos','sowt','lpcm','in24','42ni','in32','23ni','raw ','NONE','Qclp','Qclq','sqcp','QDM2','QDMC','spex','SPXN','sevc','ssmv','fLaC','mlpa','Opus','mhm1']);
/** ff_mp4_obj_type audio entries (other than AAC) verified against Native: MPEG-1/2 audio. */
const NON_AAC_OBJECT_TYPES=new Set([0x69,0x6b]);
/** AAC object type indications (ff_mp4_obj_type): MPEG-4 audio and MPEG-2 AAC Main/LC/SSR. */
const AAC_OBJECT_TYPES=new Set([0x40,0x66,0x67,0x68]);
/** The mov demuxer's view of one audio track: its codec and, for AAC, the extradata and stream sample rate. */
export type AdtsAudioStream={readonly codec:'aac';readonly extradata:Uint8Array|null;readonly sampleRate:number}|{readonly codec:'other';readonly sampleRate:number};
/** mp4_audio_types (isom.c): AOTs that switch an AAC object type indication to another codec. */
const NON_AAC_AOT=new Set([29,32,33,34,36]);
/** ff_mpa_freq_tab for the old mp3on4 draft (AOT 29 with sampling index < 3). */
const MPA_FREQUENCIES=[44100,48000,32000];
/**
 * isom.c's AudioSpecificConfig read of an AAC DecSpecificInfo: a zero length or a failing avpriv_mpeg4audio_get_config2
 * fails mov_read_header, so ffmpeg exits with AVERROR_INVALIDDATA before any output exists.
 */
function movAacConfig(extradata:Uint8Array){
 if(!extradata.length)throw new ExecutionError('invalid-data','error reading header',{exitCode:INVALIDDATA_EXIT});
 try{return mpeg4audioGetConfig(extradata,true).config;}
 catch(error){if(error instanceof Mpeg4AudioConfigError)throw new ExecutionError('invalid-data',error.logged??'error reading header',{exitCode:INVALIDDATA_EXIT});throw error;}
}
/** AOTs whose frame_length isom.c copies into codecpar->frame_size. */
const FRAME_SIZE_OBJECT_TYPES=new Set([1,2,3,4,17,23,39,42]);
/**
 * The mp4a configuration hook of openMp4 for this route: every AAC AudioSpecificConfig (not only AAC-LC with 1 to 7
 * channels) reaches the demuxer's AAC edit-list path, as every AAC stream reaches mov_fix_index natively. The frame size
 * only fills zero packet durations, which the adts muxer ignores (AVFMT_NOTIMESTAMPS), so AOTs without an isom.c
 * frame_size use 1024. The channel count is 0 for a PCE configuration. Failing configurations fail the open here.
 */
export function adtsAacConfiguration(entry:Uint8Array):AacConfiguration|undefined{
 const descriptor=mp4AudioDecoderConfig(entry);
 // MPEG-1/2 audio in an mp4a entry (object type 0x69/0x6B) always ends in init_muxer's codec refusal before a packet is
 // read; the sample entry's own rate and channels let the demuxer take the same edit-list path so that refusal is reached.
 if(descriptor.kind==='config'&&NON_AAC_OBJECT_TYPES.has(descriptor.objectTypeIndication)&&entry.length>=36){
  const view=new DataView(entry.buffer,entry.byteOffset,entry.byteLength);
  return {frameSamples:1152,channels:view.getUint16(24),sampleRate:Math.floor(view.getUint32(32)/65536)};
 }
 if(descriptor.kind!=='config'||!AAC_OBJECT_TYPES.has(descriptor.objectTypeIndication)||descriptor.decoderSpecificInfo===null)return undefined;
 const config=movAacConfig(descriptor.decoderSpecificInfo);
 return {frameSamples:FRAME_SIZE_OBJECT_TYPES.has(config.objectType)?config.frameLength:1024,channels:config.channels,sampleRate:config.objectType===29&&config.samplingIndex<3?MPA_FREQUENCIES[config.samplingIndex]!:config.extSampleRate||config.sampleRate};
}
/**
 * The codec parameters mov.c exports for an audio track: ff_mov_read_esds + ff_mp4_read_dec_config_descr (codec id, the
 * DecSpecificInfo extradata and the AudioSpecificConfig-derived sample rate) and mov_finalize_stsd_codec's time-scale
 * fallback. A failing AudioSpecificConfig or an empty DecSpecificInfo fails the input open (AVERROR_INVALIDDATA).
 */
export function adtsAudioStream(track:Mp4TrackInfo):AdtsAudioStream{
 const entryRate=track.sampleRate??0;
 if(track.codecTag!=='mp4a'){
  if(NON_AAC_AUDIO_TAGS.has(track.codecTag))return {codec:'other',sampleRate:entryRate};
  return unsupported(`ADTS copy of MP4 audio ${JSON.stringify(track.codecTag)} is not implemented`);
 }
 const descriptor=mp4AudioDecoderConfig(track.sampleEntry);
 if(descriptor.kind!=='config')return {codec:'aac',extradata:null,sampleRate:entryRate};
 const oti=descriptor.objectTypeIndication;
 if(NON_AAC_OBJECT_TYPES.has(oti))return {codec:'other',sampleRate:entryRate};
 if(!AAC_OBJECT_TYPES.has(oti))return unsupported(`ADTS copy of MP4 audio object type 0x${oti.toString(16).padStart(2,'0')} is not implemented`);
 const extradata=descriptor.decoderSpecificInfo;
 if(extradata===null)return {codec:'aac',extradata:null,sampleRate:entryRate};
 const config=movAacConfig(extradata);
 let rate=config.objectType===29&&config.samplingIndex<3?MPA_FREQUENCIES[config.samplingIndex]!:config.extSampleRate?config.extSampleRate:config.sampleRate;
 // mov_finalize_stsd_codec: an unset audio rate falls back to a media time scale above 1.
 if(!rate&&track.timeBase.den>1n&&track.timeBase.num===1n)rate=Number(track.timeBase.den);
 // A zero rate stays unset: the AAC decoder rejects sampling indices 13 to 15, so find_stream_info cannot supply one and
 // init_muxer fails with "sample rate not set".
 if(NON_AAC_AOT.has(config.objectType))return {codec:'other',sampleRate:rate};
 return {codec:'aac',extradata,sampleRate:rate};
}

/** init_muxer's per-stream checks in stream order, then adts_init. */
function checkAdtsStreams(selected:readonly Mp4TrackInfo[],streams:ReadonlyMap<number,AdtsAudioStream>):{readonly config:AdtsConfig|null}{
 let audioCount=0;
 for(const track of selected){
  if(track.type==='video')throw einval('adts muxer does not support any stream of type video');
  const stream=streams.get(track.index)!;
  if(stream.sampleRate<=0)throw einval('sample rate not set');
  audioCount++;
  if(stream.codec!=='aac')throw einval('adts muxer supports only codec aac for type audio');
  if(audioCount>1)throw einval('adts muxer does not support more than one stream of type audio');
 }
 const stream=streams.get(selected[0]!.index)!;
 if(stream.codec!=='aac'||!stream.extradata)return {config:null};
 try{return {config:adtsConfigFromExtradata(stream.extradata)};}
 catch(error){if(error instanceof AdtsMuxError)throw new ExecutionError('invalid-data',error.message,{exitCode:error.exitCode});throw error;}
}

/**
 * The channel counts map_auto_audio may score for an MP4 audio track: codecpar ch_layout.nb_channels after
 * find_stream_info, which opens the AAC decoder (AV_CODEC_CAP_CHANNEL_CONF) and decodes the first packet. isom.c exports
 * the AudioSpecificConfig channel count, but for a mono configuration the decoder outputs stereo when PS is signalled
 * (explicit AOT 29 or a 0x548 sync extension: ps 1) or when SBR is signalled without a PS flag on an AAC-LC core
 * (decode_ga_specific_config turns sbr 1, ps -1 into ps 1). An AAC-LC mono configuration with unknown SBR (sbr -1, ps -1)
 * turns stereo only if the first packet carries implicit SBR data (decode_extension_payload), which is unknown here
 * without decoding: both counts are possible. Other tracks keep the demuxer's count.
 */
export function adtsScoredChannels(track:Mp4TrackInfo):{readonly low:number|undefined;readonly high:number|undefined}{
 const fixed={low:track.codecChannels,high:track.codecChannels};
 if(track.type!=='audio'||track.codecChannels!==1)return fixed;
 const descriptor=mp4AudioDecoderConfig(track.sampleEntry);
 if(descriptor.kind!=='config'||!AAC_OBJECT_TYPES.has(descriptor.objectTypeIndication)||!descriptor.decoderSpecificInfo?.length)return fixed;
 const config=movAacConfig(descriptor.decoderSpecificInfo);
 if(NON_AAC_AOT.has(config.objectType)||config.channels!==1)return fixed;
 if(config.ps===1||config.ps===-1&&config.sbr===1)return {low:2,high:2};
 if(config.ps===-1&&config.sbr===-1)return {low:1,high:2};
 return fixed;
}
/**
 * map_auto_audio over the decoder-reported channel counts of adtsScoredChannels. A track is chosen only when it wins for
 * every possible count (its lowest count against every other track's highest); otherwise the choice depends on packet
 * data that is not decoded here and the request is refused before any output.
 */
export function selectAdtsAudioAutomatically(tracks:readonly Mp4TrackInfo[],maxSamples:number):Mp4TrackInfo[]{
 const ranges=new Map(tracks.map(track=>[track.index,adtsScoredChannels(track)]));
 const withChannels=(pick:(track:Mp4TrackInfo)=>number|undefined)=>tracks.map(track=>{const codecChannels=pick(track);return codecChannels===undefined||codecChannels===track.codecChannels?track:{...track,codecChannels};});
 const original=(chosen:readonly Mp4TrackInfo[])=>chosen.map(choice=>tracks.find(track=>track.index===choice.index)!);
 if([...ranges.values()].every(range=>range.low===range.high))return original(selectMp4Tracks(withChannels(track=>ranges.get(track.index)!.low),[],maxSamples,false,true));
 for(const candidate of tracks){
  if(candidate.type!=='audio')continue;
  const chosen=selectMp4Tracks(withChannels(track=>track===candidate?ranges.get(track.index)!.low:ranges.get(track.index)!.high),[],maxSamples,false,true);
  if(chosen.length===1&&chosen[0]!.index===candidate.index)return original(chosen);
 }
 return unsupported('Automatic ADTS audio selection depends on whether a mono AAC-LC track carries implicit SBR data, which is not decoded here; use -map');
}

export async function executeAdtsMp4Copy(command:ParsedCommand,context:BackendContext,accepted?:ReadHandle):Promise<readonly string[]>{
 const plan=preflightAdtsCopy(command),{input,output}=plan;
 const maxIndexBytes=Math.floor(context.budget.maxResidentBytes/8),maxSamples=Math.min(1048576,Math.floor(maxIndexBytes/128));
 if(maxSamples<1||maxIndexBytes<1024)throw new ExecutionError('resource-budget','MP4 indexing budget is too small');
 context.signal.throwIfAborted();
 const handle=accepted??await context.filesystem.openRead(input.url);
 const source:Mp4Input=await openMp4Input(handle,{maxReadBytes:context.budget.maxBufferBytes,maxMoovBytes:maxIndexBytes,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxSamples,maxTracks:64,maxBoxes:Math.max(64,maxSamples*8),maxDepth:32,signal:context.signal,aacConfiguration:adtsAacConfiguration});
 // mov_read_header reads every track's esds while opening the input.
 const streams=new Map<number,AdtsAudioStream>();
 for(const track of source.info.tracks)if(track.type==='audio')streams.set(track.index,adtsAudioStream(track));
 // Automatic audio selection scores channel counts; a PCE configuration (channelConfiguration 0) has none until Native's
 // find_stream_info decodes it.
 const audioTracks=source.info.tracks.filter(track=>track.type==='audio');
 if(!plan.maps.length&&plan.audio&&audioTracks.length>1&&audioTracks.some(track=>track.codecChannels===0))unsupported('Automatic ADTS audio selection among several tracks with a PCE channel configuration is not implemented; use -map');
 // No -map: the adts muxer has no default video codec, so only audio is chosen automatically (map_auto_video is skipped).
 const selected=plan.maps.length||!plan.audio||audioTracks.length<2?selectMp4Tracks(source.info.tracks,plan.maps,maxSamples,plan.maps.length?plan.video:false,plan.audio):selectAdtsAudioAutomatically(source.info.tracks,maxSamples);
 if(!selected.length)throw einval('Output file does not contain any stream');
 const selectedInfo=selected.map((track,index)=>({...track,index}));
 for(const track of selectedInfo){let codec:string|null=null;for(const option of plan.codecs)if(matchesMp4Track(track,option.name,selectedInfo))codec=option.value;if(codec!=='copy')unsupported('ADTS output requires stream copy of every selected stream (-c:a copy): AAC decoding and encoding are not implemented');}
 await assertOutputPolicy(context,output.url,plan.overwrite,plan.noOverwrite);
 if(plan.optionFailure)throw plan.optionFailure;
 const {config}=checkAdtsStreams(selected,streams),track=selected[0]!;
 // of_streamcopy: packets before the first keyframe are dropped (copy_initial_nonkeyframes = 0); adts_write_packet skips
 // empty packets. A frame above ADTS_MAX_FRAME_BYTES fails Native's adts_write_packet with AVERROR_INVALIDDATA after the
 // earlier frames were written; the same failure is raised here from the packet sizes, before the output exists.
 let started=false,pce=config?.pce.length??0;
 for(const header of source.interleavedPacketHeaders()){
  if(header.streamIndex!==track.index)continue;
  context.signal.throwIfAborted();
  if(!started&&!(header.flags&1))continue;
  started=true;
  if(!config||!header.size)continue;
  try{adtsFrameHeader(config,header.size,pce,0);}catch(error){if(error instanceof AdtsMuxError)throw new ExecutionError('invalid-data',error.message,{exitCode:error.exitCode});throw error;}
  pce=0;
 }
 async function* payloads(){
  let started=false;
  for await(const packet of source.packets(track.index)){
   if(!started&&!(packet.flags&1))continue;
   started=true;yield packet.data;
  }
 }
 const group=await openOutputGroup(context.filesystem,[output.url],plan.overwrite,context.signal);
 try{await muxAdts(group.writers[0]!,config,payloads(),{mpeg2:plan.mpeg2,maxWriteBytes:Math.max(1024,context.budget.maxBufferBytes),signal:context.signal});await group.commit();return [output.url];}
 catch(error){if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('ADTS output cleanup failed',group.effects(),error,[cleanup]);}throw error;}
}
