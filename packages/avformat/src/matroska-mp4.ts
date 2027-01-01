// SPDX-License-Identifier: LGPL-2.1-or-later
// H.264 stream copy from ISO BMFF inputs into the scoped pinned FFmpeg 9.0.2 libavformat/matroskaenc.c. Stream parameters
// follow libavformat/mov.c, libavcodec/h2645_vui.c and h264_parser.c and fftools/ffmpeg_mux_init.c; see
// packages/containers/NOTICE-MATROSKA.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {inspectH264Sps} from '@edge-ffmpeg/avcodec';
import {createMatroskaClock,muxMatroska} from '@edge-ffmpeg/containers';
import type {MatroskaTrack,Mp4Input,Mp4TrackInfo} from '@edge-ffmpeg/containers';
import {MatroskaMuxError,OggDict,validateMatroskaTags} from '@edge-ffmpeg/containers';
import {addMetadata,copyMeta,identifyMuxer,takeMetadataOptions} from './metadata-mapping.js';
import type {MetadataInput,MetadataMapOption,MetadataOption,MetadataOutput} from './metadata-mapping.js';
import {mp4MetadataInput,openFfmetadataInput} from './metadata-sources.js';
import {openMp4Input} from './open-mp4-input.js';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {prepareMp4CopyClock} from './mp4-copy-clock.js';
import {mapped} from './mp4-copy.js';
import {readMp4AvcDescription} from './mp4-avc.js';
import {selectMp4Tracks,validMp4Map,matchesMp4Track} from './mp4-selection.js';
import {matroskaOutputBytes,requireMatroskaBitexact} from './matroska-output.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const bitexactFlag=(option:{name:string;value:string|null})=>option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'');
/** ISO BMFF whose first box is ftyp: the inputs this route accepts without -f. */
export async function probeMp4Ftyp(reader:Pick<ReadHandle,'size'|'readAt'>,signal:AbortSignal):Promise<boolean>{
 if(reader.size<12n)return false;const head=await reader.readAt(4n,4,signal);signal.throwIfAborted();
 return head.length===4&&head[0]===0x66&&head[1]===0x74&&head[2]===0x79&&head[3]===0x70;
}
interface Mp4MatroskaPlan {readonly input:ParsedCommand['inputs'][number];readonly output:ParsedCommand['outputs'][number];readonly overwrite:boolean;readonly noOverwrite:boolean;readonly maps:readonly string[];readonly codecs:readonly {name:string;value:string|null}[];readonly video:boolean;readonly audio:boolean;
 /** -map_metadata, -map_chapters and -metadata in command order (copy_meta/of_add_metadata). */
 readonly metadataMaps:readonly MetadataMapOption[];readonly metadataOptions:readonly MetadataOption[];readonly chaptersInputFile:number}
/** Every refusal that needs no I/O, before the input opens. */
export function preflightMatroskaMp4Copy(command:ParsedCommand,options:{readonly metadataInput?:boolean}={}):Mp4MatroskaPlan{
 if(command.inputs.length!==(options.metadataInput?2:1)||command.outputs.length!==1)unsupported(options.metadataInput?'Matroska stream copy with an ffmetadata input requires two inputs and one output':'Matroska stream copy requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 for(const file of [...command.inputs,output])if(!file.url.startsWith('/')||file.url==='/')unsupported('Matroska stream copy requires absolute virtual paths');
 for(const file of command.inputs)if(file.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('Matroska input/output paths must differ');
 for(const option of command.inputs[1]?.options??[])if(!(option.name==='-f'&&option.value==='ffmetadata'))unsupported('Unsupported ffmetadata input option: '+option.name);
 const metadataCli={maps:[] as MetadataMapOption[],metadata:[] as MetadataOption[],chaptersInputFile:2147483647};
 let overwrite=false,noOverwrite=false,bitexact=false,video=true,audio=true;
 for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name!=='-hide_banner')unsupported('Unsupported Matroska stream copy global option: '+option.name);}
 for(const option of input.options)if(!(option.name==='-f'&&['mp4','mov','m4a'].includes(option.value??''))&&!bitexactFlag(option))unsupported('Unsupported Matroska stream copy input option: '+option.name);
 const maps:string[]=[],codecs:{name:string;value:string|null}[]=[];
 for(const option of output.options){
  const codec=/^-(c|codec)(?::(.+))?$/.exec(option.name);
  if(codec){if(codec[2]!==undefined&&!/^(\d+|[va](?::\d+)?)$/.test(codec[2]))unsupported('Unsupported Matroska codec stream specifier');codecs.push({name:codec[2]??'',value:option.value});}
  else if(option.name==='-vcodec')codecs.push({name:'v',value:option.value});
  else if(option.name==='-map'){if(maps.length>=64)unsupported('Matroska map limit exceeded');maps.push(option.value??'');}
  else if(option.name==='-vn')video=false;else if(option.name==='-an')audio=false;
  else if(option.name==='-f'){if(option.value!=='matroska')unsupported('Matroska stream copy requires -f matroska');}
  else if(bitexactFlag(option))bitexact=true;
  else if(takeMetadataOptions(option,metadataCli))continue;
  else if(!['-sn','-dn'].includes(option.name))unsupported('Unsupported Matroska stream copy output option: '+option.name);
 }
 requireMatroskaBitexact(bitexact);
 if(metadataCli.maps.length+metadataCli.metadata.length>4096)unsupported('Matroska metadata option limit exceeded');
 for(const map of maps)if(!validMp4Map(map))unsupported('Unsupported MP4 mapping: '+map);
 return {input,output,overwrite,noOverwrite,maps,codecs,video,audio,metadataMaps:metadataCli.maps,metadataOptions:metadataCli.metadata,chaptersInputFile:metadataCli.chaptersInputFile};
}
/** Bytes up to the first NUL, as av_dict_set stores a C string. */
const cBytes=(bytes:Uint8Array)=>{const end=bytes.indexOf(0);return end<0?bytes:bytes.subarray(0,end);};
const cText=(bytes:Uint8Array)=>String.fromCharCode(...cBytes(bytes));
/** avcC plus optional btrt and pasp only: colr, fiel and clap change native codec parameters this route does not model. */
function assertPlainAvcEntry(track:Mp4TrackInfo):void{
 const entry=track.sampleEntry,view=new DataView(entry.buffer,entry.byteOffset,entry.byteLength);
 for(let at=86;at<entry.length;){if(at+8>entry.length)unsupported('Invalid MP4 AVC sample entry child');const size=view.getUint32(at),type=String.fromCharCode(...entry.subarray(at+4,at+8));if(size<8||at+size>entry.length)unsupported('Invalid MP4 AVC sample entry child');if(type!=='avcC'&&type!=='btrt'&&type!=='pasp')unsupported(`MP4 AVC sample entry box ${JSON.stringify(type)} is not implemented for Matroska output`);at+=size;}
}
/** Codec parameters avformat_find_stream_info exports for copied H.264: cropped SPS size and VUI color/chroma siting. */
export function matroskaH264Parameters(configuration:Uint8Array,maxFrameBytes:number){
 if(configuration.length<=6||configuration[0]!==1)unsupported('Matroska H.264 copy requires an avcC configuration record');
 const count=configuration[5]!&31;if(count<1||configuration.length<8)unsupported('Matroska H.264 copy requires an SPS in avcC');
 const length=configuration[6]!*256+configuration[7]!;if(8+length>configuration.length)unsupported('Truncated avcC SPS');
 const sps=inspectH264Sps(configuration.subarray(8,8+length),maxFrameBytes);
 if(!sps.frameOnly)unsupported('Matroska H.264 copy of field-coded streams is not implemented');
 // h2645_vui.c maps reserved or unnamed colour values to unspecified (2).
 const named=(value:number|undefined,valid:(value:number)=>boolean)=>value===undefined||valid(value)?value:2;
 const colour:{range?:number;primaries?:number;transfer?:number;matrix?:number;chromaLocation?:number}={};
 if(sps.signalPresent)colour.range=sps.fullRange?2:1;
 if(sps.colourPrimaries!==undefined){colour.primaries=named(sps.colourPrimaries,value=>value>=1&&value<=12&&value!==3||value===22)!;colour.transfer=named(sps.transferCharacteristics,value=>value>=1&&value<=18&&value!==3)!;colour.matrix=named(sps.matrixCoefficients,value=>value<=17&&value!==3)!;}
 // LEFT without chroma_loc_info, top-field type + 1 when it is <= 5, unspecified without VUI.
 if(sps.vuiPresent)colour.chromaLocation=sps.chromaLocTop===undefined?1:sps.chromaLocTop<=5?sps.chromaLocTop+1:0;
 return {width:sps.width,height:sps.height,colour,...(sps.sarNum?{sampleAspectRatio:{num:BigInt(sps.sarNum),den:BigInt(sps.sarDen)}}:{})};
}
export async function executeMatroskaMp4Copy(command:ParsedCommand,context:BackendContext,accepted?:ReadHandle,metadataInput?:{readonly url:string;readonly source?:ReadHandle}):Promise<readonly string[]>{
 const plan=preflightMatroskaMp4Copy(command,{metadataInput:metadataInput!==undefined}),{input,output}=plan;
 const maxIndexBytes=Math.floor(context.budget.maxResidentBytes/8),maxSamples=Math.min(1048576,Math.floor(maxIndexBytes/128));if(maxSamples<1||maxIndexBytes<1024)throw new ExecutionError('resource-budget','MP4 indexing budget is too small');
 context.signal.throwIfAborted();
 const handle=accepted??await context.filesystem.openRead(input.url);
 const source:Mp4Input=await openMp4Input(handle,{maxReadBytes:context.budget.maxBufferBytes,maxMoovBytes:maxIndexBytes,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxSamples,maxTracks:64,maxBoxes:Math.max(64,maxSamples*8),maxDepth:32,signal:context.signal});
 const selected=selectMp4Tracks(source.info.tracks,plan.maps,maxSamples,plan.video,plan.audio);
 if(!selected.length)throw new ExecutionError('invalid-arguments','Matroska output has no selected streams');
 const selectedInfo=selected.map((track,index)=>({...track,index}));
 for(const track of selectedInfo){let codec:string|null=null;for(const option of plan.codecs)if(matchesMp4Track(track,option.name,selectedInfo))codec=option.value;if(codec!=='copy')unsupported('Matroska output from MP4 requires stream copy of every selected stream');}
 for(const track of selected)if(track.type!=='video'||track.codecTag!=='avc1')unsupported(`Matroska copy of MP4 ${track.type} ${JSON.stringify(track.codecTag)} is not implemented; only avc1 H.264 video is`);
 const metadata=source.info.metadata;
 if(!metadata?.ftyp)return unsupported('Matroska copy requires an ISO BMFF input with ftyp: QuickTime metadata rules are not implemented');
 if(cText(metadata.ftyp.majorBrand)==='qt  ')unsupported('Matroska copy requires an ISO BMFF (ftyp, non-QuickTime) input: QuickTime metadata rules are not implemented');
 // copy_meta (the mov_read_ftyp brands, the udta encoder item and the track language/handler_name/encoder by default,
 // or -map_metadata/-map_chapters from either input), of_add_metadata, then mux.c's "encoder" removal under
 // AVFMT_FLAG_BITEXACT. Matroska output requires -bitexact.
 const inputs:MetadataInput[]=[mp4MetadataInput(input.url,source)];
 if(metadataInput){
  context.signal.throwIfAborted();
  const opened=metadataInput.source??await context.filesystem.openRead(metadataInput.url);
  inputs.push(await openFfmetadataInput(metadataInput.url,Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)}),context));
 }
 const out:MetadataOutput={metadata:new OggDict(),streams:selected.map(track=>({source:{file:0,stream:track.index},type:track.type,attachedPic:false,metadata:new OggDict()})),chapters:[]};
 copyMeta(inputs,out,plan.metadataMaps,plan.chaptersInputFile);
 if(out.chapters.length)unsupported('The Matroska muxer port does not write chapters yet; use -map_chapters -1');
 addMetadata(out,plan.metadataOptions,false);
 identifyMuxer(out.metadata,true);
 const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
 const text=(dict:OggDict,label:string):[string,string][]=>dict.entries.map(entry=>{try{return [decoder.decode(Uint8Array.from(entry.key,c=>c.charCodeAt(0))),decoder.decode(Uint8Array.from(entry.value,c=>c.charCodeAt(0)))];}catch{return unsupported(`Non-UTF-8 ${label} metadata is not implemented for Matroska output`);}});
 const globalTags=text(out.metadata,'global');
 const streamTags=out.streams.map(stream=>text(stream.metadata,'stream'));
 try{validateMatroskaTags(globalTags,'global');for(const tags of streamTags)validateMatroskaTags(tags,'stream');}catch(error){if(error instanceof MatroskaMuxError)unsupported(error.message);throw error;}
 if(globalTags.some(([key])=>key.toLowerCase()==='creation_time'))unsupported('Matroska DateUTC from creation_time metadata is not implemented');
 const tracks:MatroskaTrack[]=[],maxFrameBytes=Math.floor(context.budget.maxResidentBytes/2),defaults=selected.some(track=>track.defaultDisposition);
 for(const [index,track] of selected.entries()){
  assertPlainAvcEntry(track);
  const description=readMp4AvcDescription(track,context.budget.maxBufferBytes,64,context.signal),configuration=description.configuration,parameters=matroskaH264Parameters(configuration,maxFrameBytes);
  // streamcopy_init: the stream sample aspect ratio (mov pasp) wins over the decoder's (SPS VUI).
  const sampleAspectRatio=description.sampleAspectRatio??parameters.sampleAspectRatio;
  if(!track.sttsDuration||track.sampleCount<1n)unsupported('Matroska copy needs the MP4 stts frame rate (avg_frame_rate)');
  // mov.c: av_reduce(time_scale * nb_frames_for_fps, duration_for_fps, INT_MAX).
  const rate=reduceBoundedRational(track.timeBase.den*track.sampleCount,track.sttsDuration!);
  // matroskaenc.c: TrackLanguage from the "language" tag (und when absent or empty); mkv_write_tag skips it.
  const tags=streamTags[index]!,language=tags.find(([key])=>key.toLowerCase()==='language')?.[1]||'und';
  // set_dispositions: one stream of a type keeps its input disposition; with several and none default the first becomes default.
  tracks.push({type:'video',codecId:'V_MPEG4/ISO/AVC',codecPrivate:configuration,language,isDefault:!!track.defaultDisposition||selected.length>1&&!defaults&&index===0,defaultDuration:rate.num>0n&&rate.den>0n?{num:rate.den,den:rate.num}:null,
   video:{width:parameters.width,height:parameters.height,fieldOrder:'progressive',colour:parameters.colour,...(sampleAspectRatio?{sampleAspectRatio}:{})},tags});
 }
 const clockSource=await prepareMp4CopyClock(source,{selectedTracks:selected.map(track=>track.index),maxSamples,maxIndexBytes,maxPacketBytes:context.budget.maxBufferBytes,maxFrameBytes,signal:context.signal});
 const view=mapped(clockSource,selected,maxSamples),planClock=createMatroskaClock(tracks.length);
 // Interleave on the 1/1000 DTS the muxer sees (ff_interleave_packet_per_dts), ties by stream index.
 const perTrack=tracks.map(()=>[] as {track:number;sample:bigint;dts:bigint}[]);
 for(const header of view.interleavedPacketHeaders()){
  if(header.flags&~1)unsupported('Matroska copy of discarded or flagged MP4 samples is not implemented');
  if(header.pts===null||header.dts===null)unsupported('Matroska copy of MP4 samples without timestamps is not implemented');
  const stamp=planClock.packet(header.streamIndex,{pts:header.pts,dts:header.dts,duration:header.duration,timeBase:header.timeBase,keyframe:(header.flags&1)!==0,data:new Uint8Array(0)},'video',true);
  perTrack[header.streamIndex]!.push({track:header.streamIndex,sample:header.sampleIndex,dts:stamp.dts});
 }
 const order:{track:number;sample:bigint}[]=[],cursors=perTrack.map(()=>0);
 for(;;){let best=-1;for(let i=0;i<perTrack.length;i++){const a=perTrack[i]![cursors[i]!];if(!a)continue;if(best<0||a.dts<perTrack[best]![cursors[best]!]!.dts)best=i;}if(best<0)break;order.push(perTrack[best]![cursors[best]!]!);cursors[best]=cursors[best]!+1;}
 await assertOutputPolicy(context,output.url,plan.overwrite,plan.noOverwrite);
 const timing=createMatroskaClock(tracks.length);
 async function* packets(){
  for(const entry of order)for await(const packet of view.packets(entry.track,entry.sample,1n))yield timing.packet(entry.track,{pts:packet.pts,dts:packet.dts,duration:packet.duration,timeBase:packet.timeBase,keyframe:(packet.flags&1)!==0,data:packet.data},'video',true);
 }
 const group=await openOutputGroup(context.filesystem,[output.url],plan.overwrite,context.signal);
 try{await muxMatroska(group.writers[0]!,tracks,packets(),{globalTags,maxOutputBytes:matroskaOutputBytes(context.budget.maxResidentBytes),maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});await group.commit();return [output.url];}
 catch(error){if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('Matroska output cleanup failed',group.effects(),error,[cleanup]);}throw error;}
}
