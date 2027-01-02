// SPDX-License-Identifier: LGPL-2.1-or-later
// Raw DV input on the ffmpeg CLI, adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: the dv demuxer
// (libavformat/dv.c through ../../containers/src/dv/demux.ts: dv_probe, the DIF header search, one video packet per DV
// frame and the pcm_s16le packets of the embedded audio), the dvvideo decoder (../../avcodec/src/dv/decoder.ts), the
// pcm_s16le decoder/encoder pair (the demuxed bytes unchanged), and the CLI pieces the frames go through:
// fftools/ffmpeg_demux.c (ts_offset of the zero start time), fftools/ffmpeg_dec.c (the stream sample aspect ratio override,
// audio_ts_process), av_guess_frame_rate (the profile rate), fftools/ffmpeg_filter.c/ffmpeg_enc.c video sync (cfr/vscfr for
// rawvideo, vfr for framecrc/framemd5), ffmpeg_mux_init.c's default stream selection, the fftools/sync_queue.c frame limits
// and ff_interleave_packet_per_dts in front of the rawvideo/framecrc/framemd5 muxers. Anything outside that is refused
// before the output is opened. See ../NOTICE-DV.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {DvDecodeError,DvVideoDecoder,DV_TIMESCALE_AUDIO,DV_TIMESCALE_VIDEO,dvFrameProfile} from '@edge-ffmpeg/avcodec';
import type {DvDecodedFrame,DvIdct,DvProfile,DvRational} from '@edge-ffmpeg/avcodec';
import {DvDemuxError,DvDemuxer,dvProbe,muxFrameHashStreams,readDvHeader} from '@edge-ffmpeg/containers';
import type {DvHeader,FrameHashStream} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {rawVideoOutputClock} from './video-output/output-clock.js';
import {createVideoEncoderSync} from './video-output/sync.js';
import {videoPacketDuration} from './video-output/packet-duration.js';
import {AudioFrameClock} from './vorbis-frames.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const declaredFormat=(options:readonly Option[])=>options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
const videoCodecOption=(name:string)=>name==='-vcodec'||/^-(c|codec):v(?::0)?$/.test(name);
const audioCodecOption=(name:string)=>name==='-acodec'||/^-(c|codec):a(?::\d+)?$/.test(name);
const bitexactOption=(option:Option)=>option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'');
const threadOption=(name:string)=>/^-threads(?::[va0-9](?::\d+)?)?$/.test(name)||/^-thread_type(?::[va0-9](?::\d+)?)?$/.test(name);
const DECODE_FORMATS=['rawvideo','framecrc','framemd5'] as const;
type OutputFormat=typeof DECODE_FORMATS[number];
const AUDIO_TB:Rational={num:1n,den:BigInt(DV_TIMESCALE_AUDIO)},VIDEO_TB:Rational={num:1n,den:BigInt(DV_TIMESCALE_VIDEO)};
const DV_NAME=/\.(dv|dif)$/i;

export interface DvInputOptions {readonly pixelArithmetic:PixelArithmetic}

const outputFormatOf=(output:ParsedCommand['outputs'][number])=>declaredFormat(output.options)??(/\.yuv$/i.test(output.url)?'rawvideo':undefined);

/** A decoded output: rawvideo/framecrc/framemd5 (or an undeclared .yuv name) without a codec other than rawvideo/pcm_s16le. */
function decodeOutput(output:ParsedCommand['outputs'][number]):boolean{
 const format=outputFormatOf(output);
 if(format===undefined||!(DECODE_FORMATS as readonly string[]).includes(format))return false;
 return output.options.every(option=>!/^-(c|codec|vcodec|acodec)(?::.*)?$/.test(option.name)||option.value==='rawvideo'||option.value==='pcm_s16le');
}

/**
 * -f dv, or one undeclared input whose head dv_probe scores 75 (AVPROBE_SCORE_MAX * 3 / 4), decoded to rawvideo, framecrc or
 * framemd5. Returns null for every other command and file.
 */
export async function routeDvInput(command:ParsedCommand,context:BackendContext,options:DvInputOptions):Promise<readonly string[]|null>{
 if(command.inputs.length!==1||command.outputs.length!==1)return null;
 const input=command.inputs[0]!,format=declaredFormat(input.options);
 if(format!==undefined&&format!=='dv')return null;
 if(!input.url.startsWith('/')||input.url==='/')return null;
 // Undeclared inputs are only opened for the outputs this route decodes to, or for .dv/.dif names (refused explicitly
 // for other outputs); every other command leaves the input untouched for the other routes.
 if(format===undefined&&!decodeOutput(command.outputs[0]!)&&!DV_NAME.test(input.url))return null;
 context.signal.throwIfAborted();
 let opened:ReadHandle;
 try{opened=await context.filesystem.openRead(input.url);}catch(error){if(format==='dv')throw error;return null;}
 const probeRead=opened.probeRead?.bind(opened),source:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
 if(format===undefined){
  // av_probe_input_buffer2's first 2048-byte window: a DV frame start scores 75, above every retry threshold.
  const head=await readHead(source,Math.min(Number(source.size),2048),context);
  const score=dvProbe(head);
  if(score<75){
   if(score>0&&DV_NAME.test(input.url))unsupported(`Probing a DV input whose first 2048 bytes score ${score} in dv_probe is not implemented (the other Native probes and the larger probe windows are not ported; declare -f dv)`);
   return null;
  }
 }
 return decodeDv(command,context,options,source);
}

async function readHead(source:ReadHandle,length:number,context:BackendContext):Promise<Uint8Array>{
 const out=new Uint8Array(length);let filled=0;
 while(filled<length){
  context.signal.throwIfAborted();
  const chunk=await source.readAt(BigInt(filled),Math.min(context.budget.maxBufferBytes,length-filled),context.signal);
  if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>length-filled)throw new ExecutionError('invalid-data','Unexpected DV read length');
  out.set(chunk,filled);filled+=chunk.length;
 }
 return out;
}

/** An output stream: the video stream, or audio stream `index` (input stream 1 + index). */
type Selected={readonly type:'video'}|{readonly type:'audio';readonly index:number};
interface Plan {
 readonly overwrite:boolean;readonly noOverwrite:boolean;readonly format:OutputFormat;readonly bitexact:boolean;readonly idct:DvIdct;
 readonly maps:readonly string[]|null;readonly audioDisabled:boolean;readonly videoDisabled:boolean;
 readonly limits:{readonly all:bigint|null;readonly video:bigint|null;readonly audio:bigint|null};
 readonly pixelFormat:string|null;
}

/** The ffmpeg_dec.c / idctdsp choice of -idct and -cpuflags for the profile. */
function chooseIdct(command:ParsedCommand,arithmetic:PixelArithmetic):DvIdct{
 let name='auto';
 for(const option of command.inputs[0]!.options)if(option.name==='-idct')name=option.value??'';
 const cpuflagsOff=command.global.some(option=>option.name==='-cpuflags'&&option.value==='0');
 if(['int','faani','xvid','xvidmmx'].includes(name))unsupported(`The ${name} IDCT is not implemented for DV decoding (auto and the simple IDCTs are)`);
 if(!['auto','simple','simplemmx','simpleauto','simplearm','simplearmv5te','simplearmv6','simpleneon','arm','altivec'].includes(name)){
  if(/^[A-Za-z_]+$/.test(name))throw new ExecutionError('invalid-arguments',`Unable to parse "idct" option value "${name}"`,{exitCode:234});
  unsupported(`-idct value ${name} is not implemented (use a named IDCT)`);
 }
 const auto=name==='auto'||name==='simpleauto';
 if(arithmetic==='x86_64'&&!cpuflagsOff&&(auto||name==='simplemmx'))unsupported('DV decoding on the linux-x64 profile is not implemented: its SSE2 IDCT is not ported (use -cpuflags 0 for the C path)');
 return arithmetic==='aarch64'&&!cpuflagsOff&&(auto||name==='simpleneon')?'neon':'c';
}

function parseLimit(value:string|null):bigint{
 let limit:bigint|null;
 try{limit=parseFrameLimit(value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}
 if(limit===null||limit<1n)unsupported('DV input with an output frame limit below 1 is not implemented');
 return limit!;
}

function planDecode(command:ParsedCommand,arithmetic:PixelArithmetic):Plan{
 let overwrite=false,noOverwrite=false;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;
  else if(option.name==='-n')noOverwrite=true;
  else if(option.name==='-hide_banner'||option.name==='-nostdin'||option.name==='-filter_threads'||option.name==='-cpuflags'&&option.value==='0')continue;
  else if(option.name==='-filter_complex'||option.name==='-lavfi'||option.name==='-filter_complex_script')unsupported('DV input with -filter_complex graphs is not implemented');
  else unsupported(`Unsupported global option for DV input: ${option.name}`);
 }
 for(const option of command.inputs[0]!.options){
  if(option.name==='-f'||option.name==='-idct'||threadOption(option.name))continue;
  if(videoCodecOption(option.name)){if(option.value==='dvvideo')continue;unsupported(`The ${option.value} decoder is not implemented for DV input (the native dvvideo decoder is)`);}
  if(audioCodecOption(option.name)){if(option.value==='pcm_s16le')continue;unsupported(`The ${option.value} decoder is not implemented for DV audio (the pcm_s16le decoder is)`);}
  if(/^-(lowres|flags|flags2|skip_frame|skip_idct|skip_loop_filter|gray|bug|err_detect|ec|strict|hwaccel|hwaccel_device|hwaccel_output_format|codec_tag|tag)(?::.*)?$/.test(option.name))unsupported(`${option.name} on DV input is not implemented (the default dvvideo decoder settings are)`);
  if(['-ss','-t','-to','-sseof','-itsoffset'].includes(option.name))unsupported(`${option.name} on DV input is not implemented`);
  if(option.name==='-r'||option.name==='-framerate')unsupported(`${option.name} on DV input is not implemented (the profile's own clock is)`);
  unsupported(`Unsupported DV input option: ${option.name}`);
 }
 const output=command.outputs[0]!,format=outputFormatOf(output);
 if(format===undefined||!(DECODE_FORMATS as readonly string[]).includes(format))unsupported(`DV input is implemented for ${DECODE_FORMATS.join(', ')} outputs only`);
 let bitexact=false,audioDisabled=false,videoDisabled=false,pixelFormat:string|null=null;
 const maps:string[]=[],limits:{all:bigint|null;video:bigint|null;audio:bigint|null}={all:null,video:null,audio:null};
 for(const option of output.options){
  const base=option.name.split(':')[0]!;
  if(option.name==='-f'||threadOption(option.name))continue;
  if(videoCodecOption(option.name)){if(option.value==='rawvideo')continue;unsupported(option.value==='copy'?'Stream copy of DV video is not implemented (decoding to rawvideo, framecrc and framemd5 is)':`Decoded DV video is implemented for the rawvideo encoder only, not ${option.value}`);}
  if(audioCodecOption(option.name)){if(option.value==='pcm_s16le')continue;unsupported(option.value==='copy'?'Stream copy of DV audio is not implemented (the pcm_s16le encoder is)':`DV audio is implemented for the pcm_s16le encoder only, not ${option.value}`);}
  if(base==='-c'||base==='-codec'||base==='-scodec')unsupported(`${option.name} ${option.value} on DV input is not implemented (use -c:v rawvideo or -c:a pcm_s16le)`);
  if(bitexactOption(option)){bitexact=true;continue;}
  if(option.name==='-map'){maps.push(option.value??'');continue;}
  if(option.name==='-an'){audioDisabled=true;continue;}
  if(option.name==='-vn'){videoDisabled=true;continue;}
  if(option.name==='-sn'||option.name==='-dn')continue;
  if(option.name==='-frames'){limits.all=parseLimit(option.value);continue;}
  if(['-frames:v','-frames:v:0','-vframes'].includes(option.name)){limits.video=parseLimit(option.value);continue;}
  if(['-frames:a','-frames:a:0','-aframes'].includes(option.name)){limits.audio=parseLimit(option.value);continue;}
  if(base==='-frames')unsupported(`${option.name} on DV input is not implemented (use -frames, -frames:v or -frames:a)`);
  if(base==='-pix_fmt'){pixelFormat=option.value?.replace(/^\+/,'')??'';continue;}
  if(['-vf','-filter','-af','-s','-r','-aspect','-ar','-ac','-sample_fmt','-enc_time_base','-channel_layout','-ch_layout'].includes(base))unsupported(`${option.name} on decoded DV input is not implemented (the decoded pictures and samples are output unchanged)`);
  if(['-ss','-t','-to','-shortest'].includes(base))unsupported(`${option.name} on decoded DV input is not implemented`);
  if(base==='-fps_mode'||base==='-vsync')unsupported(`${option.name} on decoded DV input is not implemented (the default video sync method is)`);
  unsupported(`Unsupported output option for decoded DV input: ${option.name}`);
 }
 if(maps.length&&(audioDisabled||videoDisabled))unsupported('-map together with -an or -vn on DV input is not implemented');
 return {overwrite,noOverwrite,format:format as OutputFormat,bitexact,idct:chooseIdct(command,arithmetic),maps:maps.length?maps:null,audioDisabled,videoDisabled,limits,pixelFormat};
}

/** The output streams: ffmpeg_mux_init.c's automatic selection, or the -map list. */
function selectStreams(plan:Plan,audioStreams:number):readonly Selected[]{
 const video:Selected={type:'video'},audio=(index:number):Selected=>({type:'audio',index});
 if(!plan.maps){
  const out:Selected[]=[];
  if(!plan.videoDisabled)out.push(video);
  // The framecrc/framemd5 muxers default to pcm_s16le audio; the best audio stream is the first of the (stereo) streams.
  // rawvideo has no default audio codec.
  if(!plan.audioDisabled&&plan.format!=='rawvideo'&&audioStreams)out.push(audio(0));
  if(!out.length)unsupported('A DV decoding command without any output stream is not implemented');
  return out;
 }
 const out:Selected[]=[];
 for(const spec of plan.maps){
  const optional=spec.endsWith('?'),body=optional?spec.slice(0,-1):spec;
  let matched:Selected[];
  if(body==='0')matched=[video,...Array.from({length:audioStreams},(_,i)=>audio(i))];
  else if(body==='0:v'||body==='0:v:0')matched=[video];
  else if(body==='0:a')matched=Array.from({length:audioStreams},(_,i)=>audio(i));
  else if(/^0:a:\d+$/.test(body)){const n=Number(body.slice(4));matched=n<audioStreams?[audio(n)]:[];}
  else if(/^0:\d+$/.test(body)){const n=Number(body.slice(2));matched=n===0?[video]:n<=audioStreams?[audio(n-1)]:[];}
  else return unsupported(`Unsupported stream mapping for DV input: ${spec}`);
  if(!matched.length&&!optional)unsupported(`The DV stream mapping ${spec} matches no stream (Native fails)`);
  out.push(...matched);
 }
 if(!out.length)unsupported('A DV decoding command without any output stream is not implemented');
 if(plan.format==='rawvideo'&&(out.length!==1||out[0]!.type!=='video'))unsupported('rawvideo output of DV input is implemented for the video stream alone');
 return out;
}

function translate(error:unknown):unknown{
 if(error instanceof DvDemuxError)return new ExecutionError(error.code==='resource-limit'?'resource-budget':'invalid-data',error.message);
 if(error instanceof DvDecodeError)return new ExecutionError('unsupported-command',`DV video packet the decoder rejects (${error.message}): decoding after a rejected packet is not implemented`);
 if(error instanceof RangeError)return new ExecutionError('resource-budget',error.message);
 return error;
}
const pack=(frame:DvDecodedFrame)=>{let total=0;for(const plane of frame.planes)total+=plane.length;const out=new Uint8Array(total);let at=0;for(const plane of frame.planes){out.set(plane,at);at+=plane.length;}return out;};
const sameRational=(a:DvRational,b:DvRational)=>a.num===b.num&&a.den===b.den;

interface VideoEntry {readonly pts:bigint;readonly duration:bigint}
interface AudioEntry {readonly pts:bigint;readonly samples:number}
interface Scan {readonly profile:DvProfile;readonly sar:DvRational;readonly video:readonly VideoEntry[];readonly audio:readonly (readonly AudioEntry[])[];readonly sampleRates:readonly number[]}

/** Pass 1: every packet demuxed once, before any output exists, for the refusals and the timestamps. */
async function scan(source:ReadHandle,header:DvHeader,context:BackendContext):Promise<Scan>{
 const demuxer=new DvDemuxer(source,header,{maxReadBytes:context.budget.maxBufferBytes,signal:context.signal});
 const video:VideoEntry[]=[],audio:AudioEntry[][]=[];
 let profile:DvProfile|null=null,sar:DvRational|null=null,decoderSys:DvProfile|null=null,streamsAtStart=-1;
 const maxEntries=Math.max(1,Math.floor(context.budget.maxResidentBytes/64));
 for(;;){
  context.signal.throwIfAborted();
  const packet=await demuxer.next();
  if(!packet)break;
  if(packet.kind==='video'){
   if(streamsAtStart<0)streamsAtStart=demuxer.audioStreams.length;
   if(profile&&profile!==packet.profile&&(profile.width!==packet.profile.width||profile.height!==packet.profile.height||profile.pixelFormat!==packet.profile.pixelFormat||profile.frameSize!==packet.profile.frameSize||!sameRational(profile.timeBase,packet.profile.timeBase)))unsupported('DV input whose profile changes between frames is not implemented');
   profile??=packet.profile;
   if(sar&&!sameRational(sar,packet.sampleAspectRatio))unsupported('DV input whose aspect ratio (4:3/16:9) changes between frames is not implemented (Native keeps the probed stream aspect ratio)');
   sar??=packet.sampleAspectRatio;
   // dvvideo_decode_frame's own profile choice on the same bytes.
   const decoded=dvFrameProfile(decoderSys,packet.data,packet.data.length);
   if(!decoded||packet.data.length<decoded.frameSize)throw new DvDecodeError('could not find dv frame profile');
   if(decoded.width!==profile.width||decoded.height!==profile.height||decoded.pixelFormat!==profile.pixelFormat)unsupported('DV input whose decoder profile differs from the demuxer profile is not implemented');
   decoderSys=decoded;
   video.push({pts:packet.pts,duration:packet.duration});
  }else{
   if(packet.rateChange)unsupported('DV input whose audio sample rate changes is not implemented');
   (audio[packet.stream]??=[]).push({pts:packet.pts,samples:packet.data.length>>2});
  }
  if(video.length+audio.reduce((sum,list)=>sum+list.length,0)>maxEntries)throw new ExecutionError('resource-budget','DV input has more packets than the configured resident budget allows');
 }
 if(demuxer.errors.length)unsupported(`DV input with audio the demuxer reports errors for (${demuxer.errors[0]}) is not implemented`);
 if(!profile||!video.length)unsupported('DV input contains no frame');
 if(demuxer.audioStreams.length!==streamsAtStart)unsupported('DV input whose audio streams appear after the first frame is not implemented');
 const rates=demuxer.audioStreams;
 if(rates.some(rate=>rate!==rates[0]))unsupported('DV input whose audio streams have different sample rates is not implemented');
 for(let i=0;i<rates.length;i++)audio[i]??=[];
 return {profile:profile!,sar:sar!,video,audio,sampleRates:rates};
}

/** av_compare_ts: a in tb a versus b in tb b, exactly. */
const compareTs=(a:bigint,ta:Rational,b:bigint,tb:Rational)=>{const l=a*ta.num*tb.den,r=b*tb.num*ta.den;return l<r?-1:l>r?1:0;};

async function decodeDv(command:ParsedCommand,context:BackendContext,options:DvInputOptions,source:ReadHandle):Promise<readonly string[]>{
 const input=command.inputs[0]!,output=command.outputs[0]!;
 if(!output.url.startsWith('/')||output.url==='/'||output.url.replace(/\/{2,}/g,'/')===input.url.replace(/\/{2,}/g,'/'))unsupported('DV input requires distinct absolute virtual input and output paths');
 const plan=planDecode(command,options.pixelArithmetic);
 let header:DvHeader;
 try{header=await readDvHeader(source,{maxReadBytes:context.budget.maxBufferBytes,signal:context.signal});}
 catch(error){
  // avformat_open_input fails: no output is opened and ffmpeg exits with AVERROR_INVALIDDATA's status.
  if(error instanceof DvDemuxError&&error.code==='invalid-data')throw new ExecutionError('invalid-data',`${error.message} (Error opening input: Invalid data found when processing input)`,{exitCode:183});
  throw translate(error);
 }
 let info:Scan;
 try{info=await scan(source,header,context);}catch(error){throw translate(error);}
 const profile=info.profile,streams=selectStreams(plan,info.sampleRates.length);
 if(plan.pixelFormat!==null&&plan.pixelFormat!==profile.pixelFormat)unsupported(`Converting decoded DV video to ${plan.pixelFormat} is not implemented (the decoder's ${profile.pixelFormat} is)`);
 const hasVideo=streams.some(stream=>stream.type==='video'),hasAudio=streams.some(stream=>stream.type==='audio');
 if(plan.limits.video!==null&&!hasVideo||plan.limits.audio!==null&&!hasAudio)unsupported('A DV frame limit for a stream type the output does not carry is not implemented');
 const maxPixels=Math.max(1,Math.floor(context.budget.maxBufferBytes*2/3));
 if(profile.width*profile.height>maxPixels)throw new ExecutionError('resource-budget','DV picture exceeds the configured buffer budget');

 // Video: packet timestamps in 1/60000 (start time 0, so no ts_offset), the profile rate from av_guess_frame_rate.
 const rate:Rational={num:BigInt(profile.timeBase.den),den:BigInt(profile.timeBase.num)};
 const mode=plan.format==='rawvideo'?info.sampleRates.length?'cfr':'vscfr':'vfr';
 const clock=rawVideoOutputClock({mode,sinkFrameRate:rate,filterTimeBase:VIDEO_TB});
 const sync=createVideoEncoderSync<number>({mode,timeBase:clock.timeBase});
 const runs=[];
 for(let i=0;i<info.video.length;i++)runs.push(...sync.push({payload:i,pts:{value:info.video[i]!.pts,timeBase:VIDEO_TB},duration:info.video[i]!.duration}));
 runs.push(...sync.finish());
 let videoOut:{readonly index:number;readonly pts:bigint;readonly duration:bigint}[]=[];
 for(const run of runs)for(let k=0n;k<run.count;k++)videoOut.push({index:run.payload,pts:run.firstPts+k,duration:videoPacketDuration(run.duration,clock.frameRate,clock.timeBase)});
 // Audio: audio_ts_process from the packet timestamps in 1/14112000 to 1/sample_rate.
 const sampleRate=info.sampleRates[0]??48000,audioTb:Rational={num:1n,den:BigInt(sampleRate)};
 const audioOut=new Map<number,{readonly index:number;readonly pts:bigint;readonly samples:number}[]>();
 for(const stream of streams)if(stream.type==='audio'&&!audioOut.has(stream.index)){
  const frameClock=new AudioFrameClock(sampleRate);
  audioOut.set(stream.index,info.audio[stream.index]!.map((entry,index)=>({index,pts:frameClock.process(entry.pts,AUDIO_TB,entry.samples),samples:entry.samples})));
 }
 // fftools/sync_queue.c: streams with a frame limit are limiting; every stream keeps the frames that end no later than the
 // earliest end of a limiting stream (after its limit, or at its last frame).
 const limitOf=(stream:Selected)=>{const own=stream.type==='video'?plan.limits.video:plan.limits.audio;return own??plan.limits.all;};
 const frameEnds=(stream:Selected):{readonly end:bigint;readonly tb:Rational}[]=>stream.type==='video'?videoOut.map(frame=>({end:frame.pts+frame.duration,tb:clock.timeBase})):audioOut.get(stream.index)!.map(frame=>({end:frame.pts+BigInt(frame.samples),tb:audioTb}));
 let head:{end:bigint;tb:Rational}|null=null;
 for(const stream of streams){
  const limit=limitOf(stream);if(limit===null)continue;
  const ends=frameEnds(stream);if(!ends.length)continue;
  const last=ends[Number(limit<BigInt(ends.length)?limit:BigInt(ends.length))-1]!;
  if(!head||compareTs(last.end,last.tb,head.end,head.tb)<0)head=last;
 }
 const keep=(stream:Selected,count:number):number=>{
  if(!head)return count;
  const ends=frameEnds(stream),limit=limitOf(stream);let n=0;
  while(n<count&&(limit===null||BigInt(n)<limit)&&compareTs(ends[n]!.end,ends[n]!.tb,head.end,head.tb)<=0)n++;
  return n;
 };
 if(hasVideo)videoOut=videoOut.slice(0,keep({type:'video'},videoOut.length));
 for(const stream of streams)if(stream.type==='audio')audioOut.set(stream.index,audioOut.get(stream.index)!.slice(0,keep(stream,audioOut.get(stream.index)!.length)));
 if(hasVideo&&!videoOut.length||[...audioOut.values()].some(list=>!list.length))unsupported('DV decoding that leaves an output stream without frames is not implemented');

 const sar=info.sar;
 await assertOutputPolicy(context,output.url,plan.overwrite,plan.noOverwrite);
 context.signal.throwIfAborted();
 const destination=await context.filesystem.openWrite(output.url,{overwrite:plan.overwrite});
 const maxBufferBytes=context.budget.maxBufferBytes,signal=context.signal;
 const demuxOptions={maxReadBytes:maxBufferBytes,signal};

 // Pass 2: each output stream re-reads the input with its own demuxer; the pictures are decoded in order.
 async function* videoPackets(streamIndex:number):AsyncGenerator<MediaPacket>{
  const demuxer=new DvDemuxer(source,header,demuxOptions),decoder=new DvVideoDecoder({idct:plan.idct,maxPixels});
  let frame=-1,current:Uint8Array|null=null;
  const pictureAt=async(index:number):Promise<Uint8Array>=>{
   while(frame<index){
    const packet=await demuxer.next();
    if(!packet)throw new ExecutionError('invalid-data','DV frame count changed between passes');
    if(packet.kind!=='video')continue;
    frame++;
    if(frame===index)current=pack(decoder.decode(packet.data));
   }
   return current!;
  };
  for(const out of videoOut){
   signal.throwIfAborted();
   let data:Uint8Array;
   try{data=await pictureAt(out.index);}catch(error){throw translate(error);}
   yield {streamIndex,data,pts:out.pts,dts:out.pts,duration:out.duration,timeBase:clock.timeBase,flags:1};
  }
 }
 async function* audioPackets(streamIndex:number,audioIndex:number):AsyncGenerator<MediaPacket>{
  const demuxer=new DvDemuxer(source,header,demuxOptions),frames=audioOut.get(audioIndex)!;
  let next=0,seen=-1;
  while(next<frames.length){
   signal.throwIfAborted();
   let packet;
   try{packet=await demuxer.next();}catch(error){throw translate(error);}
   if(!packet)throw new ExecutionError('invalid-data','DV audio packet count changed between passes');
   if(packet.kind!=='audio'||packet.stream!==audioIndex)continue;
   seen++;
   const out=frames[next]!;
   if(seen!==out.index)continue;
   next++;
   yield {streamIndex,data:packet.data,pts:out.pts,dts:out.pts,duration:BigInt(out.samples),timeBase:audioTb,flags:1};
  }
 }
 const generators=streams.map((stream,index)=>stream.type==='video'?videoPackets(index):audioPackets(index,stream.index));
 try{
  if(plan.format==='rawvideo'){
   try{for await(const packet of generators[0]!)for(let at=0;at<packet.data.length;at+=maxBufferBytes){signal.throwIfAborted();await destination.write(packet.data.subarray(at,at+maxBufferBytes));}await destination.commit();}
   catch(error){try{await destination.abort(error);}catch{/* the original error wins */}throw error;}
  }else{
   const hashStreams:FrameHashStream[]=streams.map(stream=>stream.type==='video'
    ?{type:'video',timeBase:clock.timeBase,codec:'rawvideo',width:profile.width,height:profile.height,sampleAspectRatio:{num:BigInt(sar.num),den:BigInt(sar.den)}}
    :{type:'audio',timeBase:audioTb,codec:'pcm_s16le',sampleRate,channelLayout:'stereo'});
   await muxFrameHashStreams(destination,plan.format,hashStreams,interleave(generators),{maxWriteBytes:maxBufferBytes,bitexact:plan.bitexact,metadataProfile:'ffmpeg-9.0.2',signal});
  }
 }catch(error){throw translate(error);}
 return [output.url];
}

/** ff_interleave_packet_per_dts with every stream's next packet known: the smallest dts first, ties to the lower stream index. */
async function* interleave(streams:readonly AsyncGenerator<MediaPacket>[]):AsyncGenerator<MediaPacket>{
 const heads:(MediaPacket|null)[]=[];
 try{
  for(const stream of streams){const next=await stream.next();heads.push(next.done?null:next.value);}
  for(;;){
   let best=-1;
   for(let index=0;index<heads.length;index++){
    const head=heads[index];if(!head)continue;
    if(best<0||compareTs(head.dts!,head.timeBase,heads[best]!.dts!,heads[best]!.timeBase)<0)best=index;
   }
   if(best<0)return;
   yield heads[best]!;
   const next=await streams[best]!.next();heads[best]=next.done?null:next.value;
  }
 }finally{
  for(const stream of streams)await stream.return(undefined);
 }
}
