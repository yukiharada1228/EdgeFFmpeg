// SPDX-License-Identifier: LGPL-2.1-or-later
// DV encoding on the ffmpeg CLI, adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: declared rawvideo
// input (and an optional declared s16le PCM input, read in ff_pcm_default_packet_size packets of libavformat/pcm.c and
// passed unchanged through the pcm_s16le decoder and encoder) encoded by the dvvideo encoder
// (../../avcodec/src/dv/encoder.ts: dvvideo_encode_init's profile choice and failure, the dct/ildct/quant_deadzone options)
// into the dv muxer (../../containers/src/dv/mux.ts, libavformat/dvenc.c) or the framemd5/framecrc/rawvideo muxers, with
// the packets ordered like ff_interleave_packet_per_dts (smallest dts first, ties to the lower stream index). The muxer run
// is simulated before the output opens, so Native's mid-file sync failures are refused instead of producing a partial
// file. Anything outside that is refused before any output is opened. See ../NOTICE-DV.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {parseVideoFrameRate,parseVideoSize} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {DvEncodeError,DvVideoEncoder,dvCodecProfile} from '@edge-ffmpeg/avcodec';
import type {DvFdct,DvProfile} from '@edge-ffmpeg/avcodec';
import {DvMuxError,DvMuxer,muxFrameHashStreams} from '@edge-ffmpeg/containers';
import type {FrameHashStream} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {parseAvOptionFlags,parseAvOptionInt,parseVideoThreadCount,parseVideoThreadType} from './video-codec-options.js';
import {rawVideoDecodedRate} from './raw-video-rate.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const invalid=(message:string,exitCode=234):never=>{throw new ExecutionError('invalid-arguments',message,{exitCode});};
const declaredFormat=(options:readonly Option[])=>options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
const videoCodecOption=(name:string)=>name==='-vcodec'||/^-(c|codec)(?::v(?::0)?|:0)?$/.test(name);
const audioCodecOption=(name:string)=>name==='-acodec'||/^-(c|codec):a(?::0)?$/.test(name)||/^-(c|codec):1$/.test(name);
const bitexactOption=(option:Option)=>option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'');
const videoSpecifier=(name:string,base:string)=>['',':v',':v:0',':0'].includes(name.slice(base.length));
type OutputFormat='dv'|'framemd5'|'framecrc'|'rawvideo';
/** The cmp_func unit of libavcodec/options_table.h (w53/w97 are compiled in with the snow encoder). */
const CMP_FUNC={sad:0,sse:1,satd:2,dct:3,psnr:4,bit:5,rd:6,zero:7,vsad:8,vsse:9,nsse:10,w53:11,w97:12,dctmax:13,chroma:256,msad:15,default:8,max:2147483647,min:-2147483648,none:0,all:-1};
/** The AVCodecContext flags unit of libavcodec/options_table.h. */
const CODEC_FLAGS={unaligned:1,mv4:4,qpel:16,loop:2048,qscale:2,recon_frame:64,copy_opaque:128,frame_duration:256,pass1:512,pass2:1024,gray:8192,psnr:32768,ildct:262144,low_delay:524288,global_header:4194304,bitexact:8388608,aic:16777216,ilme:536870912,cgop:2147483648,output_corrupt:8,default:0,max:4294967295,min:0,none:0,all:-1};

/** The output's video encoder name (the last -c/-c:v/-vcodec), or null. */
function outputVideoCodec(options:readonly Option[]):string|null{
 let codec:string|null=null;
 for(const option of options)if(videoCodecOption(option.name))codec=option.value??'';
 return codec;
}
const outputFormat=(output:ParsedCommand['outputs'][number])=>declaredFormat(output.options)??(/\.dv$/i.test(output.url)?'dv':undefined);

/**
 * Routing predicate: one output that encodes dvvideo (-c:v dvvideo, or the dv muxer, whose only video codec it is) from
 * one or two declared inputs. Every other command falls through.
 */
export function wantsDvEncode(command:ParsedCommand):boolean{
 if(command.outputs.length!==1||command.inputs.length<1||command.inputs.length>2)return false;
 const output=command.outputs[0]!,codec=outputVideoCodec(output.options);
 if(codec==='dvvideo')return true;
 // A dv output without an explicit video encoder (stream copy from DV input is refused here too).
 return outputFormat(output)==='dv'&&(codec===null||codec==='copy')&&declaredFormat(command.inputs[0]!.options)!=='dv'&&!/\.(dv|dif)$/i.test(command.inputs[0]!.url);
}

interface RawVideoInput {readonly url:string;readonly width:number;readonly height:number;readonly pixelFormat:string;readonly frameRate:Rational}
interface PcmInput {readonly url:string;readonly sampleRate:number;readonly channels:number}
interface Plan {
 readonly overwrite:boolean;readonly noOverwrite:boolean;readonly format:OutputFormat;readonly bitexact:boolean;
 readonly video:RawVideoInput;readonly audio:PcmInput|null;
 readonly fdct:DvFdct;readonly interlacedDct:boolean;readonly quantDeadzone:number;readonly maxFrames:bigint|null;
}

function parseRawVideoInput(file:ParsedCommand['inputs'][number],profile:ExpressionNumericProfile):RawVideoInput{
 let width=0,height=0,pixelFormat='yuv420p',frameRate:Rational={num:25n,den:1n};
 for(const option of file.options){
  if(option.name==='-f'||bitexactOption(option))continue;
  if(option.name==='-video_size'||option.name==='-s'){try{({width,height}=parseVideoSize(option.value??''));}catch{invalid('Invalid raw video input size');}}
  else if(option.name==='-pixel_format'||option.name==='-pix_fmt')pixelFormat=option.value??'';
  else if(option.name==='-framerate'){try{frameRate=parseVideoFrameRate(option.value??'',profile);}catch(error){invalid(error instanceof Error?error.message:String(error));}}
  else if(videoCodecOption(option.name)){if(option.value!=='rawvideo')unsupported('Declared rawvideo input requires the rawvideo decoder');}
  else if(/^-threads(?::.*)?$/.test(option.name))parseVideoThreadCount(option.value??'',profile,'decoder');
  else if(/^-thread_type(?::.*)?$/.test(option.name))parseVideoThreadType(option.value??'',profile);
  else unsupported(`Unsupported raw video input option for DV encoding: ${option.name}`);
 }
 if(!width||!height)invalid('Raw video input requires -video_size');
 return {url:file.url,width,height,pixelFormat,frameRate};
}
function parsePcmInput(file:ParsedCommand['inputs'][number]):PcmInput{
 // The s16le demuxer's defaults (libavformat/pcmdec.c): 44100 Hz mono.
 let sampleRate=44100,channels=1;
 for(const option of file.options){
  if(option.name==='-f'||bitexactOption(option))continue;
  const value=option.value??'';
  if(option.name==='-ar'||option.name==='-ar:a'||option.name==='-sample_rate'){
   if(!/^\d+$/.test(value)||Number(value)<1||Number(value)>2147483647)unsupported(`Unsupported s16le input sample rate spelling: ${value}`);
   sampleRate=Number(value);
  }else if(option.name==='-ac'||option.name==='-ac:a'){
   if(!/^\d+$/.test(value)||Number(value)<1||Number(value)>64)unsupported(`Unsupported s16le input channel count spelling: ${value}`);
   channels=Number(value);
  }else if(audioCodecOption(option.name)||option.name==='-c'||option.name==='-codec'){if(value!=='pcm_s16le')unsupported('Declared s16le input requires the pcm_s16le decoder');}
  else unsupported(`Unsupported s16le input option for DV encoding: ${option.name}`);
 }
 return {url:file.url,sampleRate,channels};
}

/** The fdctdsp choice of -dct and -cpuflags for the profile (ff_fdctdsp_init and its aarch64/x86 overrides). */
function chooseFdct(dct:number,arithmetic:PixelArithmetic,cpuflagsOff:boolean):DvFdct{
 // FF_DCT_FASTINT (1) and FF_DCT_FAAN (6) install ff_fdct_ifast/ff_faandct (and their 2-4-8 variants), which are not ported.
 if(dct===1||dct===6)unsupported(`-dct ${dct===1?'fastint':'faan'} is not implemented for DV encoding (auto, int and neon are)`);
 const auto=dct===0;
 if(arithmetic==='x86_64'&&!cpuflagsOff&&(auto||dct===3))unsupported('DV encoding on the linux-x64 profile is not implemented: its SSE2 forward DCT is not ported (use -cpuflags 0 or -dct int for the C path)');
 return arithmetic==='aarch64'&&!cpuflagsOff&&(auto||dct===7)?'neon':'islow';
}

function plan(command:ParsedCommand,arithmetic:PixelArithmetic,profile:ExpressionNumericProfile):Plan{
 let overwrite=false,noOverwrite=false,cpuflagsOff=false;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;
  else if(option.name==='-n')noOverwrite=true;
  else if(option.name==='-cpuflags'&&option.value==='0')cpuflagsOff=true;
  else if(option.name==='-hide_banner'||option.name==='-nostdin')continue;
  else if(option.name==='-filter_complex'||option.name==='-lavfi'||option.name==='-filter_complex_script')unsupported('DV encoding with -filter_complex graphs is not implemented');
  else unsupported(`Unsupported global option for DV encoding: ${option.name}`);
 }
 const [first,second]=command.inputs;
 if(declaredFormat(first!.options)!=='rawvideo')unsupported('DV encoding is implemented for declared rawvideo input (-f rawvideo) only');
 if(second&&declaredFormat(second.options)!=='s16le')unsupported('DV encoding takes its audio from a declared s16le input (-f s16le) only');
 for(const file of command.inputs)if(!file.url.startsWith('/')||file.url==='/')unsupported('DV encoding requires absolute virtual file paths');
 const video=parseRawVideoInput(first!,profile);
 let audio=second?parsePcmInput(second):null;
 const output=command.outputs[0]!;
 if(!output.url.startsWith('/')||output.url==='/')unsupported('DV encoding requires an absolute virtual output path');
 for(const file of command.inputs)if(file.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
 const format=outputFormat(output);
 if(format!=='dv'&&format!=='framemd5'&&format!=='framecrc'&&format!=='rawvideo')unsupported(`DV video encoding is implemented for the dv, framemd5, framecrc and rawvideo muxers only${format?` (not ${format})`:''}`);
 let ildctCmp=8,ildctCmpText='vsad',bitexact=false,dct=0,flags=0,quantDeadzone=7,maxFrames:bigint|null=null,outputPixel:string|null=null,audioDisabled=false;
 for(const option of output.options){
  const base=option.name.split(':')[0]!;
  if(option.name==='-f')continue;
  if(videoCodecOption(option.name)){if(option.value==='dvvideo')continue;unsupported(option.value==='copy'?'Stream copy into the dv muxer is not implemented (encode with dvvideo)':`The ${option.value} encoder is not implemented for the DV route (dvvideo is)`);}
  if(audioCodecOption(option.name)){if(option.value==='pcm_s16le')continue;unsupported(`The ${option.value} audio encoder is not implemented for DV encoding (the dv muxer takes pcm_s16le)`);}
  if(bitexactOption(option)){bitexact=true;continue;}
  if(option.name==='-an'){audioDisabled=true;continue;}
  if(option.name==='-sn'||option.name==='-dn')continue;
  if(base==='-dct'&&videoSpecifier(option.name,base)){dct=parseAvOptionInt(option.value??'',{auto:0,fastint:1,int:2,mmx:3,altivec:5,faan:6,neon:7,default:0,max:2147483647,min:0,none:0,all:-1},0,2147483647,profile,'dct');continue;}
  if(base==='-flags'&&videoSpecifier(option.name,base)){
   flags=parseAvOptionFlags(option.value??'',CODEC_FLAGS,flags,profile,{syntax:`Unable to parse "flags" option value "${option.value??''}"`,range:'Invalid flags value'});
   if(((flags|0)&~(0x40000|0x800000))!==0)unsupported('-flags other than +ildct and +bitexact are not implemented for DV encoding');
   continue;
  }
  if(base==='-quant_deadzone'&&videoSpecifier(option.name,base)){quantDeadzone=parseAvOptionInt(option.value??'',{default:7,max:1024,min:0,none:0,all:-1},0,1024,profile,'quant_deadzone');continue;}
  if(base==='-threads'){parseVideoThreadCount(option.value??'',profile,'encoder');continue;}
  if(base==='-thread_type'){parseVideoThreadType(option.value??'',profile);continue;}
  if(option.name==='-pix_fmt'||option.name==='-pix_fmt:v'||option.name==='-pix_fmt:v:0'){outputPixel=(option.value??'').replace(/^\+/,'');continue;}
  if(['-frames:v','-frames:v:0','-vframes','-frames','-frames:0'].includes(option.name)){
   let limit:bigint|null;
   try{limit=parseFrameLimit(option.value??'');}catch(error){return invalid(error instanceof Error?error.message:String(error));}
   if(limit===null||limit<1n)unsupported('DV encoding with a frame limit below 1 is not implemented');
   maxFrames=limit;continue;
  }
  // Applied with the encoder options whether or not +ildct is set, so an unparsable value fails (exit 234) either way.
  if(base==='-ildctcmp'&&videoSpecifier(option.name,base)){ildctCmpText=option.value??'';ildctCmp=parseAvOptionInt(option.value??'',CMP_FUNC,-2147483648,2147483647,profile,'ildctcmp');continue;}
  if(base==='-strict'||base==='-aspect'||base==='-r'||base==='-s'||base==='-vf'||base==='-filter'||base==='-af'||base==='-ar'||base==='-ac'||base==='-t'||base==='-to'||base==='-ss'||base==='-map'||base==='-metadata'||base==='-timecode'||base==='-shortest')unsupported(`${option.name} is not implemented for DV encoding`);
  unsupported(`Unsupported output option for DV encoding: ${option.name}`);
 }
 // ildct_cmp is read only under AV_CODEC_FLAG_INTERLACED_DCT; its default FF_CMP_VSAD installs vsad_intra8.
 if((flags&0x40000)!==0&&ildctCmp!==8)unsupported(`-ildctcmp ${ildctCmpText} is not implemented for DV encoding (the default vsad compare is)`);
 if(audioDisabled)audio=null;
 if(audio&&maxFrames!==null)unsupported('DV encoding with audio and a frame limit is not implemented (the sync queue cut of the audio is not ported)');
 if(audio&&audio.channels>2&&(format==='framemd5'||format==='framecrc'))unsupported('framemd5/framecrc listings of s16le input with more than two channels are not implemented for DV encoding');
 if(audio&&format==='rawvideo')unsupported('DV encoding with audio into the rawvideo muxer is not implemented (use -an)');
 if(outputPixel!==null&&outputPixel!==video.pixelFormat)unsupported('Pixel format conversion in front of the dvvideo encoder is not implemented (declare the input in the DV profile format)');
 return {overwrite,noOverwrite,format:format as OutputFormat,bitexact,video,audio,fdct:chooseFdct(dct,arithmetic,cpuflagsOff),interlacedDct:(flags&0x40000)!==0,quantDeadzone,maxFrames};
}

/** The profile the encoder opens with, or Native's failures and this port's refusals. */
function openProfile(video:RawVideoInput):DvProfile{
 // Any other input format gets a scale filter to the encoder's best pix_fmt in Native, and the profile is chosen for the
 // converted frames; that conversion is not ported.
 if(!['yuv420p','yuv422p','yuv411p'].includes(video.pixelFormat))unsupported(`Pixel format conversion of ${video.pixelFormat} input in front of the dvvideo encoder is not implemented (declare yuv420p or yuv422p input)`);
 if(video.pixelFormat==='yuv411p')unsupported('DV encoding of the 4:1:1 profiles (yuv411p: NTSC DV25 and DVCPRO25 PAL) is not implemented');
 const timeBase={num:Number(video.frameRate.den),den:Number(video.frameRate.num)};
 const profile=dvCodecProfile(video.width,video.height,video.pixelFormat,timeBase);
 if(!profile)return invalid(`Found no DV profile for ${video.width}x${video.height} ${video.pixelFormat} video`);
 if((profile.videoStype&0x10)!==0)unsupported('DVCPRO HD (1080i/720p) DV encoding is not implemented');
 // av_dv_codec_profile2 falls back to the first profile of the size and format; Native then encodes at the wrong rate.
 if(profile.timeBase.num!==timeBase.num||profile.timeBase.den!==timeBase.den)unsupported(`DV encoding at ${video.frameRate.num}/${video.frameRate.den} fps is not implemented: the ${video.width}x${video.height} ${video.pixelFormat} profile runs at ${profile.timeBase.den}/${profile.timeBase.num}`);
 return profile;
}

/** ff_pcm_default_packet_size for pcm_s16le. */
export function pcmS16lePacketSamples(sampleRate:number,channels:number):number{
 const blockAlign=2*channels,maxSamples=Math.floor(2147483647/blockAlign),bitrate=16*sampleRate*channels;
 const samples=Math.min(Math.max(Math.floor(bitrate/8/10/blockAlign),1),maxSamples);
 return 2**Math.floor(Math.log2(samples));
}

interface Timeline {
 /** Video frames and audio packets in muxer order: -1 for video frame `index`, 0 for audio packet `index`. */
 readonly order:readonly {readonly stream:-1|0;readonly index:number}[];
 readonly audioPackets:readonly {readonly offset:number;readonly samples:number}[];
}
/** ff_interleave_packet_per_dts over complete streams: video dts i (1/fps), audio dts in samples (1/rate), ties to video. */
function timeline(frames:number,profile:DvProfile,audio:{readonly samples:number;readonly sampleRate:number;readonly packetSamples:number}|null):Timeline{
 const audioPackets:{offset:number;samples:number}[]=[];
 if(audio)for(let offset=0;offset<audio.samples;offset+=audio.packetSamples)audioPackets.push({offset,samples:Math.min(audio.packetSamples,audio.samples-offset)});
 const order:{stream:-1|0;index:number}[]=[];
 let v=0,a=0;
 const tb=profile.timeBase;
 while(v<frames||a<audioPackets.length){
  if(a>=audioPackets.length){order.push({stream:-1,index:v++});continue;}
  if(v>=frames){order.push({stream:0,index:a++});continue;}
  // v * tb.num / tb.den <= offset / rate
  const left=BigInt(v)*BigInt(tb.num)*BigInt(audio!.sampleRate),right=BigInt(audioPackets[a]!.offset)*BigInt(tb.den);
  if(left<=right)order.push({stream:-1,index:v++});else order.push({stream:0,index:a++});
 }
 return {order,audioPackets};
}

async function readExact(source:ReadHandle,offset:bigint,length:number,maxRead:number,signal:AbortSignal):Promise<Uint8Array>{
 const out=new Uint8Array(length);let filled=0;
 while(filled<length){
  signal.throwIfAborted();
  const want=Math.min(maxRead,length-filled),chunk=await source.readAt(offset+BigInt(filled),want,signal);
  signal.throwIfAborted();
  if(!(chunk instanceof Uint8Array)||chunk.length<1||chunk.length>want)throw new ExecutionError('invalid-data','Unexpected input read length',{exitCode:183});
  out.set(chunk,filled);filled+=chunk.length;
 }
 return out;
}

function translate(error:unknown):never{
 if(error instanceof DvEncodeError){if(error.code==='invalid-arguments')invalid(error.message);unsupported(error.message);}
 if(error instanceof DvMuxError)invalid(error.message,183);
 throw error;
}

/** Runs a dvvideo encode: rawvideo (+ s16le) in, dv/framemd5/framecrc/rawvideo out. */
export async function executeDvEncode(command:ParsedCommand,context:BackendContext,profile:ExpressionNumericProfile,arithmetic:PixelArithmetic):Promise<readonly string[]>{
 try{return await encode(command,context,profile,arithmetic);}catch(error){return translate(error);}
}

async function encode(command:ParsedCommand,context:BackendContext,numericProfile:ExpressionNumericProfile,arithmetic:PixelArithmetic):Promise<readonly string[]>{
 const settings=plan(command,arithmetic,numericProfile),{video,audio}=settings;
 const sys=openProfile(video);
 const encoder=new DvVideoEncoder({width:video.width,height:video.height,pixelFormat:video.pixelFormat,timeBase:sys.timeBase,fdct:settings.fdct,interlacedDct:settings.interlacedDct,quantDeadzone:settings.quantDeadzone});
 const chromaWidth=video.width>>1,chromaHeight=sys.pixelFormat==='yuv420p'?video.height>>1:video.height;
 const lumaBytes=video.width*video.height,chromaBytes=chromaWidth*chromaHeight,frameBytes=lumaBytes+2*chromaBytes;
 const budget=context.budget,output=command.outputs[0]!;
 if(frameBytes>budget.maxBufferBytes||2*frameBytes+2*sys.frameSize>budget.maxResidentBytes)throw new ExecutionError('resource-budget','DV encoding buffers exceed the configured payload budget');
 context.signal.throwIfAborted();
 const videoSource=await context.filesystem.openRead(video.url);
 if(videoSource.size%BigInt(frameBytes)!==0n)unsupported('Partial trailing rawvideo frames are not supported for DV encoding');
 const available=videoSource.size/BigInt(frameBytes);
 const frames=Number(settings.maxFrames!==null&&settings.maxFrames<available?settings.maxFrames:available);
 if(!Number.isSafeInteger(frames)||frames<1)unsupported('DV encoding requires at least one complete input frame');
 const decodedRate=rawVideoDecodedRate(video.frameRate,available,frameBytes);
 if(decodedRate.num!==video.frameRate.num||decodedRate.den!==video.frameRate.den)unsupported('This input frame rate is retimed by native stream probing; not supported for DV encoding');
 let audioSource:ReadHandle|null=null,audioInfo:{samples:number;sampleRate:number;packetSamples:number;channels:number}|null=null;
 if(audio){
  audioSource=await context.filesystem.openRead(audio.url);
  const blockAlign=2*audio.channels;
  if(audioSource.size%BigInt(blockAlign)!==0n)unsupported('Partial trailing s16le sample frames are not supported for DV encoding');
  const samples=Number(audioSource.size/BigInt(blockAlign));
  if(!Number.isSafeInteger(samples)||samples<1)unsupported('DV encoding requires at least one audio sample frame in the s16le input');
  audioInfo={samples,sampleRate:audio.sampleRate,packetSamples:pcmS16lePacketSamples(audio.sampleRate,audio.channels),channels:audio.channels};
  if(audioInfo.packetSamples*blockAlign>budget.maxBufferBytes)throw new ExecutionError('resource-budget','DV audio packets exceed the configured payload budget');
 }
 const plan2=timeline(frames,sys,audioInfo);
 const zeroFrame=new Uint8Array(sys.frameSize);
 let muxedFrames=frames;
 if(settings.format==='dv'){
  // Simulated dv_write_header and dv_write_packet run: Native's header failures exit 183 before any packet; sync
  // failures in the middle of the file (audio ending before the video, or too much audio queued) are refused.
  const streams=audioInfo?[{codec:'pcm_s16le',channels:audioInfo.channels,sampleRate:audioInfo.sampleRate}]:[];
  const simulation=new DvMuxer(sys,{codec:'dvvideo'},streams);
  try{
   for(const event of plan2.order)simulation.write(event.stream,event.stream<0?zeroFrame:new Uint8Array(4*plan2.audioPackets[event.index]!.samples*audioInfo!.channels/2));
  }catch(error){
   if(error instanceof DvMuxError)unsupported(`DV muxing of these inputs fails mid-file in Native (${error.message}); refused before writing a partial file`);
   throw error;
  }
  muxedFrames=simulation.frameCount;
 }
 const readFrame=async(index:number)=>{
  const data=await readExact(videoSource,BigInt(index)*BigInt(frameBytes),frameBytes,budget.maxBufferBytes,context.signal);
  return encoder.encode({planes:[data.subarray(0,lumaBytes),data.subarray(lumaBytes,lumaBytes+chromaBytes),data.subarray(lumaBytes+chromaBytes)],linesizes:[video.width,chromaWidth,chromaWidth]});
 };
 const readAudio=async(index:number)=>{
  const packet=plan2.audioPackets[index]!,blockAlign=2*audioInfo!.channels;
  return readExact(audioSource!,BigInt(packet.offset)*BigInt(blockAlign),packet.samples*blockAlign,budget.maxBufferBytes,context.signal);
 };
 await assertOutputPolicy(context,output.url,settings.overwrite,settings.noOverwrite);
 context.signal.throwIfAborted();
 const opened:WriteHandle=await context.filesystem.openWrite(output.url,{overwrite:settings.overwrite});
 if(settings.format==='framemd5'||settings.format==='framecrc'){
  const videoTb:Rational={num:BigInt(sys.timeBase.num),den:BigInt(sys.timeBase.den)};
  const streams:FrameHashStream[]=[{type:'video',timeBase:videoTb,codec:'dvvideo',width:video.width,height:video.height,sampleAspectRatio:{num:0n,den:1n}}];
  if(audioInfo)streams.push({type:'audio',timeBase:{num:1n,den:BigInt(audioInfo.sampleRate)},codec:'pcm_s16le',sampleRate:audioInfo.sampleRate,channelLayout:audioInfo.channels===1?'mono':audioInfo.channels===2?'stereo':`${audioInfo.channels} channels`});
  async function* packets():AsyncGenerator<MediaPacket>{
   for(const event of plan2.order){
    if(event.stream<0)yield {streamIndex:0,data:await readFrame(event.index),pts:BigInt(event.index),dts:BigInt(event.index),duration:1n,timeBase:videoTb,flags:1};
    else{const packet=plan2.audioPackets[event.index]!;yield {streamIndex:1,data:await readAudio(event.index),pts:BigInt(packet.offset),dts:BigInt(packet.offset),duration:BigInt(packet.samples),timeBase:{num:1n,den:BigInt(audioInfo!.sampleRate)},flags:1};}
   }
  }
  await muxFrameHashStreams(opened,settings.format,streams,packets(),{maxWriteBytes:budget.maxBufferBytes,bitexact:settings.bitexact,metadataProfile:'ffmpeg-9.0.2',signal:context.signal});
  return [output.url];
 }
 try{
  const write=async(bytes:Uint8Array)=>{for(let at=0;at<bytes.length;at+=budget.maxBufferBytes){context.signal.throwIfAborted();await opened.write(bytes.subarray(at,Math.min(bytes.length,at+budget.maxBufferBytes)));}};
  if(settings.format==='rawvideo'){
   for(let index=0;index<frames;index++)await write(await readFrame(index));
  }else{
   const muxer=new DvMuxer(sys,{codec:'dvvideo'},audioInfo?[{codec:'pcm_s16le',channels:audioInfo.channels,sampleRate:audioInfo.sampleRate}]:[]);
   let written=0;
   for(const event of plan2.order){
    // Video frames past the last complete DV frame are dropped by the muxer; they are still encoded by Native.
    const frame=muxer.write(event.stream,event.stream<0?await readFrame(event.index):await readAudio(event.index));
    if(frame){await write(frame);written++;}
   }
   if(written!==muxedFrames)throw new ExecutionError('internal-error','DV muxer run differs from its simulation');
  }
  context.signal.throwIfAborted();
  await opened.commit();
 }catch(error){
  await opened.abort().catch(()=>undefined);
  throw error;
 }
 return [output.url];
}
