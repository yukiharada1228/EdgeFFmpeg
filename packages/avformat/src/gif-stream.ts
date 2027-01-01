// SPDX-License-Identifier: LGPL-2.1-or-later
// Finite GIF (gif / gif_pipe) decoding through the pinned ffmpeg CLI model:
// demuxer AVOptions (libavformat/gifdec.c, libavutil/opt.c ranges), the gif
// decoder's trans_color, decoder error/EOF policy (fftools/ffmpeg_dec.c,
// libavcodec/decode.c), av_guess_frame_rate and the rawvideo/framecrc/framemd5/
// image2pipe output clocks already modelled for other image inputs. See NOTICE-GIF.
import type {ExpressionNumericProfile,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout,parseVideoFrameRate,reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ExecutionBackend} from '@edge-ffmpeg/core';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import type {Option} from '@edge-ffmpeg/cli';
import {createGifDecoder,GifDecodeError,GifResourceError,encodeRawVideo,encodeBmp,encodeQoi,isGifSignature} from '@edge-ffmpeg/avcodec';
import {frameCrcChecksum,ffmpegReferenceMuxerSoftware,createDigest,digestHex} from '@edge-ffmpeg/containers';
import {canConvertPixelFormat,createPixelResizeContext,pixelConversionStateBytes} from '@edge-ffmpeg/swscale';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {probeGifStreamInfo,gifDemuxPackets} from './gif-probe.js';
import type {GifDemuxerOptions,GifInputFormat,GifStreamInfo} from './gif-probe.js';
import {parseNativeFloatOption} from './native-float-option.js';
import {videoFilterThreads} from './video-filter-thread-options.js';
import {rawVideoOutputClock} from './video-output/output-clock.js';
import {createVideoEncoderSync} from './video-output/sync.js';
import {videoPacketDuration} from './video-output/packet-duration.js';
import {bmpEncoderPixelFormat} from './bmp-frame.js';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** AVERROR values as ffmpeg's exit status (ret & 255) and strerror text. */
const EXIT={EPERM:255,EINVAL:234,ERANGE:222,EOF:187,INVALIDDATA:183} as const;
export class GifDecodeFailure extends ExecutionError {constructor(code:string,message:string,exitCode:number,readonly publishedOutputs:readonly string[]=[]){super(code,message,{exitCode});}}
export const gifCodecOption=(name:string)=>/^-((c|codec)(:v(:0)?|:0)?|vcodec)$/.test(name);
const frameOption=(name:string)=>['-frames','-frames:v','-frames:v:0','-frames:0','-vframes'].includes(name);
/** libavutil/opt.c integer AVOption: decimal (or 0x hex for trans_color) within [min,max]; ERANGE otherwise. */
function integerOption(value:string|null,name:string,min:number,max:number,context:string,hex=false):number{
 const text=value??'';
 if(!(hex?/^(0[xX][0-9a-fA-F]+|[+-]?\d+)$/:/^[+-]?\d+$/).test(text))unsupported(`Unsupported ${context} option value for ${name}: only integer literals are connected`);
 const parsed=Number(text);
 if(!Number.isSafeInteger(parsed)||parsed<min||parsed>max)throw new ExecutionError('invalid-arguments',`Value ${parsed.toFixed(6)} for parameter '${name}' out of range [${min} - ${max===0xffffffff?'4.29497e+09':max}]`,{exitCode:EXIT.ERANGE});
 return parsed;
}
/** set_string_bool: named forms or 0/1; other integers are not booleans. */
function booleanOption(value:string|null,name:string):boolean{
 const text=value??'';
 if(['1','true','y','yes','enable','on'].includes(text))return true;
 if(['0','false','n','no','disable','off'].includes(text))return false;
 if(/^[+-]?\d+$/.test(text))throw new ExecutionError('invalid-arguments',`Unable to parse "${name}" option value "${text}" as boolean`,{exitCode:EXIT.EINVAL});
 return unsupported(`Unsupported boolean value for ${name}`);
}
/** av_guess_frame_rate without field-based codecs: prefer avg when r is implausibly high. */
export function guessGifFrameRate(info:Pick<GifStreamInfo,'rFrameRate'|'avgFrameRate'>):Rational{
 const r=info.rFrameRate,avg=info.avgFrameRate;
 if(avg.num>0n&&avg.den>0n&&r.num>0n&&r.den>0n&&Number(avg.num)/Number(avg.den)<70&&Number(r.num)/Number(r.den)>210)return {...avg};
 return {...r};
}
interface GifCommand {
 input:string;output:string;demuxer:GifDemuxerOptions;transColor:number|undefined;
 format:'rawvideo'|'framecrc'|'framemd5'|'image2pipe';codec:'rawvideo'|'bmp'|'qoi';pixel:string|null;
 maxFrames:bigint|null;bitexact:boolean;overwrite:boolean;noOverwrite:boolean;exitOnError:boolean;maxErrorRate:number;
 arithmetic:PixelArithmetic;filterThreads:number;
}
function parseCommand(command:Parameters<ExecutionBackend['execute']>[0],arithmetic:PixelArithmetic,numericProfile:ExpressionNumericProfile,autoProbed:boolean,budget:BackendContext['budget']):GifCommand{
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('GIF input requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/'||/[\\\0]/.test(file.url)||file.url.split('/').some(part=>part==='.'||part==='..'))unsupported('GIF requires absolute virtual paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('GIF input and output paths must differ');
 let overwrite=false,noOverwrite=false,exitOnError=false,maxErrorRate=Math.fround(2/3),scalar=false;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name==='-xerror'||option.name==='-noxerror')exitOnError=option.name==='-xerror';
  else if(option.name==='-max_error_rate')maxErrorRate=parseNativeFloatOption(option.value??'',option.name,numericProfile);
  else if(option.name==='-cpuflags'&&option.value==='0')scalar=true;
  else if(!['-hide_banner','-filter_threads','-v','-loglevel'].includes(option.name))unsupported('Unsupported GIF global option: '+option.name);
 }
 const filterThreads=videoFilterThreads(command.global,numericProfile);
 let format:string|null=autoProbed?'gif':null,codec:string|null=null,defaultDelay=10,ignoreLoop=true,frameRateText:string|null=null,transColor:number|undefined;
 const demuxerOptions:Option[]=[];
 for(const option of input.options){
  if(option.name==='-f')format=option.value;
  else if(gifCodecOption(option.name))codec=option.value;
  else if(['-default_delay','-min_delay','-max_gif_delay','-ignore_loop','-framerate'].includes(option.name))demuxerOptions.push(option);
  else if(option.name==='-trans_color')transColor=integerOption(option.value,'trans_color',0,0xffffffff,'GIF decoder',true);
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))continue;
  else unsupported('Unsupported GIF input option: '+option.name);
 }
 if(format!=='gif'&&format!=='gif_pipe')return unsupported('GIF requires the gif or gif_pipe demuxer');
 if(codec!==null&&codec!=='gif')unsupported('GIF input supports only the native gif decoder');
 for(const option of demuxerOptions){
  // Demuxer private options exist only on their own AVClass.
  if(format==='gif'){
   if(option.name==='-framerate')unsupported('The gif demuxer has no framerate option');
   if(option.name==='-default_delay')defaultDelay=integerOption(option.value,'default_delay',0,6000,'GIF demuxer');
   else if(option.name==='-min_delay')integerOption(option.value,'min_delay',0,6000,'GIF demuxer');
   else if(option.name==='-max_gif_delay')integerOption(option.value,'max_gif_delay',0,65535,'GIF demuxer');
   else if(option.name==='-ignore_loop')ignoreLoop=booleanOption(option.value,'ignore_loop');
  }else if(option.name==='-framerate')frameRateText=option.value??'';
  else unsupported(`The gif_pipe demuxer has no ${option.name.slice(1)} option`);
 }
 let frameRate:Rational={num:25n,den:1n};
 if(frameRateText!==null){try{frameRate=parseVideoFrameRate(frameRateText,numericProfile);}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error),{exitCode:EXIT.EINVAL});}}
 let outputFormat:string|null=null,outputCodec:string|null=null,pixel:string|null=null,maxFrames:bigint|null=null,bitexact=false,maps=0;
 for(const option of output.options){
  if(option.name==='-f')outputFormat=option.value;
  else if(gifCodecOption(option.name))outputCodec=option.value;
  else if(option.name==='-pix_fmt')pixel=option.value;
  else if(frameOption(option.name)){try{maxFrames=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error),{exitCode:EXIT.EINVAL});}}
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(option.name==='-map'){if(++maps>1||!['0','0:0','0:v','0:v:0','0:v:0?','0:v?'].includes(option.value??''))unsupported('Unsupported GIF map');}
  else if(!['-an','-sn','-dn'].includes(option.name))unsupported('Unsupported GIF output option: '+option.name);
 }
 if(outputFormat!=='rawvideo'&&outputFormat!=='framecrc'&&outputFormat!=='framemd5'&&outputFormat!=='image2pipe')return unsupported('GIF output requires -f rawvideo, framecrc, framemd5 or image2pipe');
 const selectedCodec=outputCodec??(outputFormat==='image2pipe'?'mjpeg':'rawvideo');
 if(selectedCodec!=='rawvideo'&&selectedCodec!=='bmp'&&selectedCodec!=='qoi')return unsupported('Unsupported GIF output codec: '+selectedCodec);
 if(pixel!==null){
  if(selectedCodec==='bmp')pixel=bmpEncoderPixelFormat(pixel);
  else if(selectedCodec==='qoi'&&pixel!=='rgba'&&pixel!=='rgb24')unsupported('GIF to QOI supports -pix_fmt rgba or rgb24');
  try{pixelLayout(pixel,1,1);}catch{unsupported('Unsupported GIF output pixel format: '+pixel);}
  if(pixel!=='bgra'&&!canConvertPixelFormat('bgra',pixel))unsupported('GIF pixel conversion is not implemented: bgra to '+pixel);
 }else if(selectedCodec==='qoi')pixel='rgba';
 const maxPacketBytes=Math.max(1,Math.min(budget.maxBufferBytes,Math.floor(budget.maxResidentBytes/8)));
 return {input:input.url,output:output.url,demuxer:{format,defaultDelay,ignoreLoop,frameRate,numericProfile,maxPacketBytes,maxReadBytes:budget.maxBufferBytes},transColor,format:outputFormat,codec:selectedCodec,pixel,maxFrames,bitexact,overwrite,noOverwrite,exitOnError,maxErrorRate,arithmetic:scalar?'scalar':arithmetic,filterThreads};
}
/** Declared/probed GIF input decoded to bounded transactional output. No native fallback. */
export function createGifBackend(arithmetic:PixelArithmetic='aarch64',numericProfile:ExpressionNumericProfile=arithmetic==='x86_64'?'linux-x64':'darwin-arm64',autoProbed=false):ExecutionBackend{return {async execute(command,context){
 const options=parseCommand(command,arithmetic,numericProfile,autoProbed,context.budget),{signal}=context;
 signal.throwIfAborted();const opened=await context.filesystem.openRead(options.input),source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)});
 const demuxer={...options.demuxer,signal};
 const probed=await probeGifStreamInfo(source,demuxer);
 if(probed==='EOF')throw new ExecutionError('invalid-data','Error opening input: End of file',{exitCode:EXIT.EOF});
 if(probed==='INVALIDDATA')throw new ExecutionError('invalid-data','Error opening input: Invalid data found when processing input',{exitCode:EXIT.INVALIDDATA});
 const info=probed;
 // A NETSCAPE loop count of 0 replays forever under -ignore_loop 0; Native never terminates without a frame limit.
 if(options.demuxer.format==='gif'&&!options.demuxer.ignoreLoop&&info.loopCount<0&&options.maxFrames===null)unsupported('Endless -ignore_loop 0 GIF input requires -frames:v');
 // Planning pass over one play: the canvas size must not change mid-stream.
 let canvas:{width:number;height:number}|null=info.width&&info.height?{width:info.width,height:info.height}:null,packetCount=0;
 for await(const packet of gifDemuxPackets(source,{...demuxer,ignoreLoop:true},info)){
  if(++packetCount>1048576)throw new ExecutionError('resource-budget','GIF packet count exceeds the supported bound');
  if(isGifSignature(packet.data,0)&&packet.data.length>=13){const size={width:packet.data[6]!|(packet.data[7]!<<8),height:packet.data[8]!|(packet.data[9]!<<8)};if(!size.width||!size.height)continue;if(!canvas)canvas=size;else if(canvas.width!==size.width||canvas.height!==size.height)unsupported('GIF streams whose screen size changes are not supported');}
 }
 const width=canvas?.width??info.width,height=canvas?.height??info.height;
 const maxFrameBytes=Math.min(context.budget.maxBufferBytes,Math.floor(context.budget.maxResidentBytes/6));
 if(width*height*4>maxFrameBytes)throw new ExecutionError('resource-budget','GIF canvas exceeds the frame budget');
 const target=options.pixel??'bgra';
 if(width&&height){const bytes=pixelLayout(target,width,height).bytes;if(bytes>maxFrameBytes||target!=='bgra'&&pixelConversionStateBytes('bgra',target,width,height,options.arithmetic)>maxFrameBytes)throw new ExecutionError('resource-budget','GIF output conversion exceeds the frame budget');}
 const streamTimeBase=info.timeBase,frameRate=guessGifFrameRate(info);
 const clock=rawVideoOutputClock({mode:options.format==='framecrc'||options.format==='framemd5'?'vfr':'vscfr',sinkFrameRate:frameRate,filterTimeBase:streamTimeBase});
 const decoder=createGifDecoder({...(options.transColor!==undefined?{transColor:options.transColor}:{}),maxFrameBytes,signal});
 const limits={maxFrameBytes,maxPacketBytes:maxFrameBytes+65536,signal};
 await assertOutputPolicy(context,options.output,options.overwrite,options.noOverwrite);
 const sync=createVideoEncoderSync<Uint8Array>({mode:clock.mode,timeBase:clock.timeBase});
 const resize=createPixelResizeContext();const packets=gifDemuxPackets(source,demuxer,info)[Symbol.asyncIterator]();
 try{
  const group=await openOutputGroup(context.filesystem,[options.output],options.overwrite,signal),writer=group.writers[0]!;
  const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=context.budget.maxBufferBytes){signal.throwIfAborted();await writer.write(data.subarray(at,at+context.budget.maxBufferBytes));}};
  try{
   const text=new TextEncoder();let headerWritten=false,decoded=0,errors=0,failedOnError=false,fatal:GifDecodeError|null=null,count=0n,frameEnded=false;
   const hashHeader=options.format==='framemd5';
   const header=async(timeBase:Rational)=>{
    if(headerWritten||options.format==='rawvideo'||options.format==='image2pipe')return;headerWritten=true;
    const raw=decoder.sampleAspectRatio??info.sampleAspectRatio??{num:0n,den:1n};
    // An auto-inserted scale filter stores av_mul_q's reduced ratio; passthrough keeps the decoder's n+15/64.
    const sar=target!=='bgra'&&raw.num?reduceBoundedRational(raw.num,raw.den):raw;
    let lines=hashHeader?'#format: frame checksums\n#version: 2\n#hash: MD5\n':'';
    if(!options.bitexact)lines+='#software: '+ffmpegReferenceMuxerSoftware+'\n';
    lines+=`#tb 0: ${timeBase.num}/${timeBase.den}\n#media_type 0: video\n#codec_id 0: ${options.codec}\n#dimensions 0: ${width}x${height}\n#sar 0: ${sar.num}/${sar.den}\n`;
    if(hashHeader)lines+='#stream#, dts,        pts, duration,     size, hash\n';
    await write(text.encode(lines));
   };
   const emit=async(runs:ReturnType<typeof sync.push>)=>{
    for(const run of runs)for(let i=0n;i<run.count;i++){
     if(frameEnded)return;await header(clock.timeBase);const data=run.payload,stamp=run.firstPts+i,duration=videoPacketDuration(run.duration,clock.frameRate,clock.timeBase);
     if(options.format==='framecrc')await write(text.encode(`0, ${String(stamp).padStart(10)}, ${String(stamp).padStart(10)}, ${String(duration).padStart(8)}, ${String(data.length).padStart(8)}, 0x${frameCrcChecksum(data,signal).toString(16).padStart(8,'0')}\n`));
     else if(options.format==='framemd5'){const digest=createDigest('md5')!;digest.update(data,signal);await write(text.encode(`0, ${String(stamp).padStart(10)}, ${String(stamp).padStart(10)}, ${String(duration).padStart(8)}, ${String(data.length).padStart(8)}, ${digestHex(digest)}\n`));}
     else await write(data);
     count++;if(options.maxFrames!==null&&count>=options.maxFrames){frameEnded=true;return;}
    }
   };
   const encode=(frame:VideoFrameData)=>{
    const converted=target==='bgra'?frame:resize(frame,frame.width,frame.height,{outputPixelFormat:target,maxFrameBytes,maxStateBytes:maxFrameBytes,arithmetic:options.arithmetic,filterThreads:options.filterThreads,signal});
    if(options.codec==='bmp')return encodeBmp(converted,limits).data;
    if(options.codec==='qoi')return encodeQoi(converted,{...limits,maxResidentBytes:context.budget.maxResidentBytes}).data;
    return encodeRawVideo(converted,frameRate.num>0n?frameRate:{num:25n,den:1n},limits).data;
   };
   if(options.maxFrames===0n)frameEnded=true;
   for(;;){
    if(frameEnded&&decoded>0)break;
    const next=await packets.next();if(next.done)break;const packet=next.value;
    let frame:VideoFrameData;
    try{frame=decoder.decode(packet);}
    catch(error){
     if(error instanceof GifResourceError)throw new ExecutionError('resource-budget',error.message);
     if(!(error instanceof GifDecodeError))throw error;
     // AVERROR_EOF from the decode callback ends decoding without a reported error.
     if(error.code==='EOF')break;
     errors++;context.reportDiagnostic?.({code:'decode-error',message:'Error submitting packet to decoder: '+error.nativeMessage});
     if(options.exitOnError){failedOnError=true;fatal=error;break;}
     continue;
    }
    decoded++;
    if(frameEnded)continue;
    await emit(sync.push({payload:encode(frame),pts:frame.pts!,duration:packet.duration!}));
   }
   if(!frameEnded)await emit(sync.finish());
   // Without a decoded frame the encoder opens from stream parameters, unless the size is unknown or -xerror stopped the decoder first.
   if(decoded||width&&height&&!failedOnError)await header(decoded?clock.timeBase:streamTimeBase);
   const errorRate=Math.fround(errors/(decoded+errors||1)),excessive=errorRate>options.maxErrorRate,exit=fatal?EXIT[fatal.code=='EPERM'?'EPERM':fatal.code=='EINVAL'?'EINVAL':'INVALIDDATA']:excessive?69:0;
   await writer.commit();await group.commit();
   if(exit)throw new GifDecodeFailure(failedOnError?'invalid-data':'decode-error-rate',fatal?'Error processing packet in decoder: '+fatal.nativeMessage:`Decode error rate ${errorRate} exceeds maximum ${options.maxErrorRate}`,exit,[options.output]);
   return [options.output];
  }catch(error){if(error instanceof GifDecodeFailure&&error.publishedOutputs.length)throw error;if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('GIF decode cleanup failed',group.effects(),error,[cleanup]);}throw error;}
 }finally{try{sync.dispose();resize.dispose();}finally{await packets.return?.();}}
}};}
export type {GifInputFormat};
