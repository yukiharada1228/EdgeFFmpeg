// SPDX-License-Identifier: LGPL-2.1-or-later
// AVI output for the rawvideo paths: selection and refusals of the avienc.c video stream (ffmpeg_mux_init.c
// picks the muxer's mpeg4 default codec and VSYNC_VFR for avi), and the lazy destination the rawvideo backend
// writes through. See ../NOTICE-AVI.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,VirtualFileSystem,WriteHandle,WriteOptions} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {pixelLayout,rescale} from '@edge-ffmpeg/avutil';
import {AviError,aviRawVideoPixelFormats,aviRawVideoTag,ffmpegReferenceMuxerSoftware,muxAviVideoPackets,muxAviVideoPlanned} from '@edge-ffmpeg/containers';
import type {AviVideoPacket,AviVideoStream} from '@edge-ffmpeg/containers';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const formatOf=(file:ParsedCommand['outputs'][number])=>file.options.filter(option=>option.name==='-f').at(-1)?.value;
/** -f avi, or a .avi path without -f (av_guess_format by extension). */
export function isAviOutput(file:ParsedCommand['outputs'][number]):boolean{const declared=formatOf(file);return declared==='avi'||declared===undefined&&/\.avi$/i.test(file.url);}
const codecName=(name:string)=>name==='-vcodec'||/^-(c|codec)(?::v(?::0)?|:0)?$/.test(name);
export interface AviVideoRequest {readonly url:string;readonly copy:boolean}
/**
 * Selects the AVI output of a one-input, one-output video command and rewrites it to the rawvideo muxer the
 * rawvideo backend understands; the attached session turns that backend's packets into the AVI file.
 */
export function prepareAviVideoOutput(command:ParsedCommand):{readonly command:ParsedCommand;readonly request:AviVideoRequest}|null{
  const index=command.outputs.findIndex(isAviOutput);if(index<0)return null;
  if(command.outputs.length!==1||command.inputs.length!==1)unsupported('AVI output currently requires one input and one output');
  if(command.global.some(option=>['-filter_complex','-lavfi'].includes(option.name)))unsupported('AVI output from -filter_complex graphs is not implemented');
  const output=command.outputs[0]!;let codec:string|null=null;const retained:Option[]=[];
  for(const option of output.options){
    const base=option.name.split(':')[0]!;
    if(codecName(option.name)){codec=option.value??'';continue;}
    if(['-acodec','-ar','-ac','-af','-filter:a','-aframes'].includes(base)||/^-(c|codec|filter|frames):a/.test(option.name))unsupported('AVI output with an audio stream next to video is not implemented');
    if(['-enc_time_base','-flags','-metadata','-metadata_header_padding','-map_metadata','-map_chapters','-strict','-chroma_sample_location'].includes(base))unsupported(`${base} is not implemented for AVI output`);
    if(base==='-fps_mode'&&!['vfr','auto'].includes((option.value??'').toLowerCase()))unsupported('AVI output with -fps_mode other than auto or vfr is not implemented');
    retained.push(option.name==='-f'?{name:'-f',value:'rawvideo'}:{...option});
  }
  // avformat's default video codec for avi is mpeg4, which is not ported.
  if(codec===null)unsupported('AVI default video codec mpeg4 is not implemented; select -c:v rawvideo');
  if(codec!=='rawvideo'&&codec!=='copy')unsupported(`AVI output with the ${codec} video codec is not implemented`);
  if(!retained.some(option=>option.name==='-f'))retained.push({name:'-f',value:'rawvideo'});
  retained.push({name:'-c:v',value:codec!});
  return Object.freeze({command:{global:command.global,inputs:command.inputs,outputs:[{url:output.url,options:retained}]},request:Object.freeze({url:output.url,copy:codec==='copy'})});
}
interface Session {readonly request:AviVideoRequest;claimed:boolean}
const sessions=new WeakMap<VirtualFileSystem['openWrite'],Session>();
/** Destination that opens only when the first byte is written, so every AVI refusal precedes the output. */
function lazyOutput(open:()=>Promise<WriteHandle>):WriteHandle{
  let target:WriteHandle|null=null;
  return Object.freeze({
    async write(chunk:Uint8Array){target??=await open();await target.write(chunk);},
    async commit(){target??=await open();await target.commit();},
    async abort(reason?:unknown){if(target)await target.abort(reason);}
  });
}
/** Context whose filesystem defers opening the AVI destination; other paths pass through. */
export function attachAviVideoOutput(context:BackendContext,request:AviVideoRequest):BackendContext{
  const filesystem=context.filesystem,session:Session={request,claimed:false};
  const openWrite=(path:string,options?:WriteOptions):Promise<WriteHandle>=>{
    if(path!==request.url)return filesystem.openWrite(path,options);
    if(!session.claimed)unsupported('AVI output is not implemented for this input or execution path');
    return Promise.resolve(lazyOutput(()=>filesystem.openWrite(path,options)));
  };
  sessions.set(openWrite,session);
  return {...context,filesystem:Object.freeze({...filesystem,openWrite})};
}
/** The AVI session of this output, claimed by the rawvideo backend (the only backend that writes AVI video). */
export function claimAviVideoOutput(context:BackendContext,url:string):AviVideoRequest|null{
  const session=sessions.get(context.filesystem.openWrite);if(!session||session.request.url!==url)return null;
  session.claimed=true;return session.request;
}
export interface AviVideoDescription {
  readonly width:number;readonly height:number;readonly pixelFormat:string;
  /** The stream time base the muxer receives (encoder time base, or the copied demuxer time base). */
  readonly timeBase:Rational;readonly sampleAspectRatio:Rational;
  /** AVCodecContext framerate of the rawvideo encoder (the buffersink rate, -r, -fpsmax): ff_guess_coded_bitrate's rate. */
  readonly frameRate:Rational;
  /** Stream copy: the demuxer's bit rate and bits per coded sample; absent for the rawvideo encoder. */
  readonly copy?:{readonly bitRate:bigint;readonly bitsPerCodedSample:number};
  readonly bitexact:boolean;
  /** Output -t, else the input stream duration, in microseconds (avi_write_header's master index estimate). */
  readonly durationUs:bigint|null;
}
/** The avienc.c video stream for a rawvideo encoder (or copy) output, refusing pixel formats native writes unreadably. */
export function aviVideoStream(description:AviVideoDescription):AviVideoStream{
  const pixelFormat=description.pixelFormat==='gray8'?'gray':description.pixelFormat,entry=aviRawVideoTag(pixelFormat);
  if(!entry)unsupported(`${pixelFormat} rawvideo AVI output is not implemented (native writes it unreadably or with a palette); implemented: ${aviRawVideoPixelFormats.join(', ')}`);
  const {num,den}=description.timeBase;
  if(num<=0n||den<=0n)throw new AviError('invalid-data','Invalid AVI video time base');
  // avi_write_header switches streams above 1000 fps to a 1/600 clock, which reorders native's timestamps.
  if(den>1000n*num)unsupported('AVI video above 1000 frames per second is not implemented');
  const bitsPerCodedSample=description.copy?description.copy.bitsPerCodedSample:entry!.bpp===15?16:entry!.bpp;
  // ff_guess_coded_bitrate: bits_per_coded_sample (before the rgb555le bump) * width * height * framerate, or 1/time base without a framerate.
  const rate=description.frameRate.num>0n&&description.frameRate.den>0n?description.frameRate:{num:den,den:num};
  const bitRate=description.copy?description.copy.bitRate:BigInt(entry!.bpp)*BigInt(description.width)*BigInt(description.height)*rate.num/rate.den;
  return Object.freeze({type:'video',width:description.width,height:description.height,codecTag:entry!.tag,bitsPerCodedSample,bitRate,timeBase:Object.freeze({num,den}),sampleAspectRatio:Object.freeze({...description.sampleAspectRatio})});
}
const writeOptions=(description:AviVideoDescription,context:BackendContext)=>({bitexact:description.bitexact,software:ffmpegReferenceMuxerSoftware,durationUs:description.durationUs,maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal});
/** Planned AVI output: every frame's timestamp is known before the first packet (the unsynchronized rawvideo path). */
export async function muxAviVideoTimed(output:WriteHandle,description:AviVideoDescription,frames:{readonly count:bigint;readonly timestamp:(frame:bigint)=>bigint;readonly duration:(frame:bigint)=>bigint;readonly timeBase:Rational},packets:AsyncIterable<MediaPacket>,context:BackendContext):Promise<void>{
  let stream:AviVideoStream;const timing:{dts:bigint;duration:bigint}[]=[];
  try{
    stream=aviVideoStream(description);
    if(frames.count>BigInt(context.budget.maxResidentBytes/16))throw new ExecutionError('resource-budget','AVI index plan exceeds the configured resident budget');
    for(let frame=0n;frame<frames.count;frame++){
      const pts=frames.timestamp(frame),duration=frames.duration(frame),dts=rescale(pts,frames.timeBase,stream.timeBase),length=rescale(duration,frames.timeBase,stream.timeBase);
      if(rescale(dts,stream.timeBase,frames.timeBase)!==pts)unsupported('AVI output whose frame clock differs from the stream time base is not implemented');
      timing.push({dts,duration:length});
    }
  }catch(error){try{await output.abort(error);}catch{/* lazy output never opened */}throw error;}
  await muxAviVideoPlanned(output,stream,pixelLayout(description.pixelFormat,description.width,description.height).bytes,timing,packets,writeOptions(description,context));
}
/** Synchronized AVI output (VFR/CFR frame selection): the frame count is known only at the end, so packets are held in memory within the resident budget. */
export async function muxAviVideoBuffered(output:WriteHandle,description:AviVideoDescription,packets:AsyncIterable<MediaPacket>,context:BackendContext):Promise<void>{
  let stream:AviVideoStream;const held:AviVideoPacket[]=[];
  try{
    stream=aviVideoStream(description);let bytes=0;
    for await(const packet of packets){
      context.signal.throwIfAborted();
      bytes+=packet.data.length+64;if(bytes>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','Synchronized AVI video output exceeds the configured resident budget (the frame count is known only after the last frame)');
      const scale=(value:bigint|null)=>value===null?null:rescale(value,packet.timeBase,stream.timeBase);
      held.push({data:packet.data,dts:scale(packet.dts),duration:scale(packet.duration)??0n,key:(packet.flags&1)===1});
    }
  }catch(error){try{await output.abort(error);}catch{/* lazy output never opened */}throw error;}
  await muxAviVideoPackets(output,stream,pixelLayout(description.pixelFormat,description.width,description.height).bytes,held,writeOptions(description,context));
}
