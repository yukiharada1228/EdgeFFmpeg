// SPDX-License-Identifier: LGPL-2.1-or-later
// FLAC stream copy into the scoped pinned FFmpeg 9.0.2 libavformat/matroskaenc.c (A_FLAC, CodecPrivate from
// put_flac_codecpriv and flacenc_header.c ff_flac_write_header). Demuxing, selection and copy timing reuse the FLAC copy
// route (libavformat/flacdec.c, fftools/ffmpeg_mux_init.c); see packages/containers/NOTICE-MATROSKA.
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {openFlacDemux,createMatroskaClock,muxMatroska} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {snapshotFlacSelection,selectFlacStreams} from './flac-selection.js';
import {flacStreamIdentities} from './flac-stream-identities.js';
import {compileFlacCopyTiming,timeFlacCopyPackets} from './flac-copy-duration.js';
import {fenceFlacSource} from './flac-source-fence.js';
import {matroskaOutputBytes,requireMatroskaBitexact} from './matroska-output.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const bitexactFlag=(option:{name:string;value:string|null})=>option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'');
/** -c copy (any audio-matching codec option) selected for the FLAC audio stream. */
export function matroskaFlacCopyRequested(command:ParsedCommand):boolean{
 const codecs=command.outputs[0]?.options.filter(option=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(option.name)||option.name==='-acodec')??[];
 return codecs.at(-1)?.value==='copy';
}
export async function executeMatroskaFlacCopy(command:ParsedCommand,context:BackendContext,probed:ReadHandle):Promise<readonly string[]>{
 context={...context,budget:Object.freeze({...context.budget})};
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('Matroska FLAC copy requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/')unsupported('Matroska FLAC copy requires absolute virtual paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('Matroska input/output paths must differ');
 const timingPolicy=compileFlacCopyTiming(command);
 let overwrite=false,noOverwrite=false,bitexact=false,video=true,audio=true;const maps:string[]=[];
 for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name!=='-hide_banner')unsupported('Unsupported Matroska FLAC copy global option: '+option.name);}
 for(const option of input.options)if(!['-ss','-t','-to'].includes(option.name)&&!(option.name==='-f'&&option.value==='flac')&&!bitexactFlag(option))unsupported('Unsupported Matroska FLAC copy input option: '+option.name);
 for(const option of output.options){
  if(/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(option.name)||option.name==='-acodec'){if(option.value!=='copy')unsupported('Matroska output of FLAC input requires stream copy: FLAC encoding for Matroska is not implemented');}
  else if(option.name==='-map'){if(maps.length>=64)unsupported('FLAC map limit exceeded');maps.push(option.value??'');}
  else if(option.name==='-vn')video=false;else if(option.name==='-an')audio=false;
  else if(option.name==='-f'){if(option.value!=='matroska')unsupported('Matroska FLAC copy requires -f matroska');}
  else if(bitexactFlag(option))bitexact=true;
  else if(!['-sn','-dn','-ss','-t','-to'].includes(option.name))unsupported('Unsupported Matroska FLAC copy output option: '+option.name);
 }
 requireMatroskaBitexact(bitexact);
 const selectionPolicy=snapshotFlacSelection({maps,audio,video,defaults:{audio:true,picture:'first'}});
 context.signal.throwIfAborted();
 const source=Object.freeze({size:probed.size,readAt:probed.readAt.bind(probed)}),resources=new ResourceContext(context.budget,context.signal);
 const demux=await openFlacDemux(source,{probeStartTime:true,resources,signal:context.signal,maxScanBytes:source.size,maxPacketBytes:source.size,...(timingPolicy.inputSeekUs===null?{}:{inputSeekUs:timingPolicy.inputSeekUs}),maxReadBytes:Math.min(65536,context.budget.maxBufferBytes),maxMetadataBytes:BigInt(context.budget.maxResidentBytes),maxPictureBytes:Math.min(1048576,context.budget.maxResidentBytes),maxPendingPackets:Math.min(4096,context.budget.maxPendingPackets)});
 try{
  const metadata=demux.metadata,info=metadata.kind==='flac-streaminfo'?metadata.streamInfo:null;
  if(!info||!info.sampleRate||metadata.kind!=='flac-streaminfo')unsupported('Matroska FLAC copy requires STREAMINFO and a sample rate');
  if(demux.attachedPictures.length)unsupported('FLAC attached pictures are not implemented for Matroska output');
  const selection=selectFlacStreams(selectionPolicy,flacStreamIdentities(demux));
  if(selection.pictureStreamIds.length||selection.audioStreamIds.length!==1)unsupported('Matroska FLAC copy requires exactly one selected audio stream');
  const full=metadata;
  if(full.chapters.length)unsupported('FLAC chapters are not implemented for Matroska output');
  if(full.declaredChannelMask!==null)unsupported('FLAC WAVEFORMATEXTENSIBLE_CHANNEL_MASK layouts are not implemented for Matroska output');
  // Vorbis comments become output "metadata"; only the encoder tag, which AVFMT_FLAG_BITEXACT removes, is modeled.
  if(full.tagEntries.some(entry=>!/^encoder$/i.test(entry.key)))unsupported('FLAC Vorbis comments other than ENCODER are not implemented for Matroska output');
  if(info!.channels<1||info!.channels>2)unsupported('Matroska FLAC copy is implemented for mono and stereo');
  if(info!.sampleRate<1000)unsupported('Matroska FLAC copy below 1000 Hz is not implemented');
  const block=metadata.kind==='flac-streaminfo'?metadata.blocks.find(b=>b.type===0&&b.validation==='streaminfo'):undefined;
  if(!block)unsupported('Matroska FLAC copy requires validated STREAMINFO');
  const extradata=new Uint8Array(42);extradata.set([0x66,0x4C,0x61,0x43,0x80,0x00,0x00,0x22]);
  for(let at=0;at<34;){context.signal.throwIfAborted();const requested=Math.min(34-at,context.budget.maxBufferBytes),bytes=await source.readAt(block!.payloadOffset+BigInt(at),requested,context.signal);context.signal.throwIfAborted();if(!bytes.length||bytes.length>requested)throw new Error('Truncated FLAC extradata');extradata.set(bytes,8+at);at+=bytes.length;}
  await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
  const clock=createMatroskaClock(1),timed=timeFlacCopyPackets(demux.packets,{...timingPolicy,sourceStartUs:demux.startTimeUs},context.signal);
  async function* packets(){
   for await(const packet of timed){
    const parts:Uint8Array[]=[];let size=0;
    for await(const chunk of packet.chunks)try{parts.push(chunk.data.slice());size+=chunk.data.length;}finally{chunk.release();}
    const data=new Uint8Array(size);let at=0;for(const part of parts){data.set(part,at);at+=part.length;}
    yield clock.packet(0,{pts:packet.pts,dts:packet.dts,duration:packet.duration,timeBase:packet.timeBase??{num:1n,den:BigInt(info!.sampleRate)},keyframe:true,data},'audio',true);
   }
  }
  const group=await openOutputGroup(context.filesystem,[output.url],overwrite,context.signal);
  try{
   // The FLAC demuxer stream: no stream metadata, disposition 0, bits_per_raw_sample from STREAMINFO, no frame_size.
   await muxMatroska(group.writers[0]!,[{type:'audio',codecId:'A_FLAC',codecPrivate:extradata,language:'und',isDefault:false,defaultDuration:null,audio:{channels:info!.channels,sampleRate:info!.sampleRate,bitDepth:info!.bitsPerSample},tags:[]}],packets(),{globalTags:[],maxOutputBytes:matroskaOutputBytes(context.budget.maxResidentBytes),maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});
   await fenceFlacSource(source,context.signal);await group.commit();return [output.url];
  }catch(error){if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('Matroska output cleanup failed',group.effects(),error,[cleanup]);}throw error;}
 }finally{await demux.close();}
}
