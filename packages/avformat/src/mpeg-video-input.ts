// SPDX-License-Identifier: LGPL-2.1-or-later
// MPEG-1/MPEG-2 video input on the ffmpeg CLI, adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8:
// libavformat/mpegvideodec.c (mpegvideo_probe and the raw mpegvideo demuxer of rawdec.c, AVSTREAM_PARSE_FULL with the
// mpegvideo parser's frame split), the mpeg2video streams of the mpegts demuxer (stream types 0x01/0x02) and the
// V_MPEG1/V_MPEG2 tracks of the matroska demuxer, decoded by ../../avcodec/src/mpeg12/decoder.ts. The decoded pictures
// form a constant-rate yuv420p stream (the decoder's frame rate and sample aspect ratio), which rides the declared
// rawvideo backend to rawvideo, framecrc and framemd5 outputs like rawdec.c frames. Streams whose container timestamps,
// repeat_first_field flags or skipped pictures would make Native's output clock differ are refused before any output.
// See ../NOTICE-MPEG12-DECODER.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,Rational} from '@edge-ffmpeg/avutil';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {Mpeg12DecodeError,Mpeg12UnsupportedError,Mpeg12VideoDecoder,findMpeg12StartCode,splitMpeg12Frames} from '@edge-ffmpeg/avcodec';
import type {Mpeg12DecodedFrame,Mpeg12Idct,Mpeg12StreamInfo} from '@edge-ffmpeg/avcodec';
import {MatroskaDemuxError,openMatroskaFile} from '@edge-ffmpeg/containers';
import {executeRawVideo} from './raw-video.js';
import {MpegTsDemuxer,MpegTsError,NOPTS_VALUE} from './mpegts-input-ts.js';
import {probeMpegTsInput} from './mpegts-input-cli.js';
import {readMatroskaFrame} from './matroska-input.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const declaredFormat=(options:readonly Option[])=>options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
const codecOption=(name:string)=>name==='-vcodec'||/^-(c|codec)(?::v(?::0)?|:0)?$/.test(name);
const MPEG_VIDEO_EXTENSIONS=/\.(m1v|m2v|mpv)$/i;
const DECODE_FORMATS=['rawvideo','framecrc','framemd5'];
const SEQ_START_CODE=0x1b3,PICTURE_START_CODE=0x100,SLICE_START_CODE=0x101,PACK_START_CODE=0x1ba,VIDEO_ID=0x1e0,AUDIO_ID=0x1c0;

/** mpegvideo_probe (libavformat/mpegvideodec.c) on a zero-padded probe buffer. */
export function mpegVideoProbe(buf:Uint8Array):number{
 let code=0xffffffff,pic=0,seq=0,slice=0,pspack=0,vpes=0,apes=0,res=0,sicle=0,last=0,ptr=0;
 const end=buf.length,at=(i:number)=>i<buf.length?buf[i]!:0;
 while(ptr<end){
  [ptr,code]=findMpeg12StartCode(buf,ptr,end,code);
  if((code&0xffffff00)>>>0===0x100){
   switch(code){
    case SEQ_START_CODE:{
     if(!(at(ptr+3+1+2)&0x20))break;
     let j=-1;
     if(at(ptr+j+8)&2)j+=64;
     if(j>=end-ptr)break;
     if(at(ptr+j+8)&1)j+=64;
     if(j>=end-ptr)break;
     if(((at(ptr+j+9)<<16)|(at(ptr+j+10)<<8)|at(ptr+j+11))&0xfffffe)break;
     seq++;break;
    }
    case PICTURE_START_CODE:pic++;break;
    case PACK_START_CODE:pspack++;break;
    case 0x1b6:res++;break;
   }
   if(code>=SLICE_START_CODE&&code<=0x1af){
    if(last>=SLICE_START_CODE&&last<=0x1af){if(code>=last)slice++;else sicle++;}
    else if(code===SLICE_START_CODE)slice++;else sicle++;
   }
   if((code&0x1f0)===VIDEO_ID)vpes++;
   else if((code&0x1e0)===AUDIO_ID)apes++;
   last=code;
  }
 }
 if(seq&&seq*9<=pic*10&&pic*9<=slice*10&&!pspack&&!apes&&!res&&slice>sicle){
  if(vpes)return 50>>2;
  return pic>1?51:25;
 }
 return 0;
}

/** The demuxer of the one input: -f mpegvideo, or an undeclared .m1v/.m2v/.mpv name. */
export function mpegVideoInputCandidate(command:ParsedCommand):'declared'|'named'|null{
 if(command.inputs.length!==1||command.outputs.length!==1)return null;
 const input=command.inputs[0]!,format=declaredFormat(input.options);
 if(format==='mpegvideo')return 'declared';
 if(format===undefined&&input.url.startsWith('/')&&input.url!=='/'&&MPEG_VIDEO_EXTENSIONS.test(input.url))return 'named';
 return null;
}
/** A decoded-video output (rawvideo/framecrc/framemd5 with the default or rawvideo encoder): the container route may claim MPEG video tracks. */
export function mpegVideoDecodeOutput(command:ParsedCommand):boolean{
 if(command.inputs.length!==1||command.outputs.length!==1)return false;
 const output=command.outputs[0]!,format=declaredFormat(output.options)??(/\.yuv$/i.test(output.url)?'rawvideo':undefined);
 const codec=output.options.filter(option=>codecOption(option.name)).at(-1)?.value??null;
 return format!==undefined&&DECODE_FORMATS.includes(format)&&(codec===null||codec==='rawvideo');
}

async function readAll(source:ReadHandle,context:BackendContext):Promise<Uint8Array>{
 const limit=Math.floor(context.budget.maxResidentBytes/2);
 if(source.size>BigInt(limit))throw new ExecutionError('resource-budget','MPEG video elementary stream exceeds the configured resident budget');
 const length=Number(source.size),data=new Uint8Array(length);let filled=0;
 while(filled<length){
  context.signal.throwIfAborted();
  const chunk=await source.readAt(BigInt(filled),Math.min(context.budget.maxBufferBytes,length-filled),context.signal);
  if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>length-filled)throw new ExecutionError('invalid-data','Unexpected MPEG video read length');
  data.set(chunk,filled);filled+=chunk.length;
 }
 return data;
}

interface Elementary {readonly data:Uint8Array;readonly ranges:ReadonlyArray<readonly [number,number]>;readonly label:string;
 /** Container presentation timestamps of the coded pictures and their time base, when the container has them. */
 readonly timestamps:{readonly values:readonly bigint[];readonly timeBase:Rational}|null;
 /** The container's stream sample aspect ratio, which ffmpeg_dec.c's sar_override puts on every decoded frame when nonzero. */
 readonly sarOverride?:Rational}

/** The ffmpeg_dec.c / idctdsp choice of -idct and -cpuflags for the profile. */
function chooseIdct(command:ParsedCommand,arithmetic:PixelArithmetic):Mpeg12Idct{
 let name='auto';
 for(const option of command.inputs[0]!.options)if(option.name==='-idct')name=option.value??'';
 const cpuflagsOff=command.global.some(option=>option.name==='-cpuflags'&&option.value==='0');
 if(['int','faani','xvid','xvidmmx'].includes(name))unsupported(`The ${name} IDCT is not implemented (auto and the simple IDCTs are)`);
 if(!['auto','simple','simplemmx','simpleauto','simplearm','simplearmv5te','simplearmv6','simpleneon','arm','altivec'].includes(name)){
  if(/^[A-Za-z_]+$/.test(name))throw new ExecutionError('invalid-arguments',`Unable to parse "idct" option value "${name}"`,{exitCode:234});
  unsupported(`-idct value ${name} is not implemented (use a named IDCT)`);
 }
 const auto=['auto','simpleauto'].includes(name);
 if(arithmetic==='x86_64'&&!cpuflagsOff&&(auto||name==='simplemmx'))unsupported('MPEG-1/2 decoding on the linux-x64 profile is not implemented: its SSE2 simple IDCT is not ported (use -cpuflags 0 or -idct simple for the C path)');
 return arithmetic==='aarch64'&&!cpuflagsOff&&(auto||name==='simpleneon')?'neon':'c';
}

/**
 * Decodes every packet once before any output exists: refusals and damaged data surface here, and the count, the stream
 * parameters and the output clock are fixed.
 */
function validate(es:Elementary,idct:Mpeg12Idct,maxPixels:number,signal:AbortSignal):{readonly count:number;readonly info:Mpeg12StreamInfo}{
 const decoder=new Mpeg12VideoDecoder({idct,maxPixels});let count=0,info:Mpeg12StreamInfo|null=null;
 const check=(frames:readonly Mpeg12DecodedFrame[])=>{
  for(const frame of frames){
   if(frame.repeatPict!==0)unsupported(`${es.label} with repeat_first_field pictures (soft telecine) is not implemented: Native retimes them`);
   if(info&&(frame.info.width!==info.width||frame.info.height!==info.height))unsupported('MPEG-1/2 streams that change size are not implemented');
   if(info&&(frame.info.sampleAspectRatio.num!==info.sampleAspectRatio.num||frame.info.sampleAspectRatio.den!==info.sampleAspectRatio.den))unsupported('MPEG-1/2 streams that change the sample aspect ratio are not implemented');
   info??=frame.info;count++;
  }
 };
 try{
  for(const [start,end] of es.ranges){signal.throwIfAborted();check(decoder.decode(es.data.subarray(start,end)));}
  check(decoder.flush());
 }catch(error){throw translate(error);}
 if(decoder.skippedPictures)unsupported(`${es.label} starting with an open GOP (B-frames without their forward reference) or P-frames before the first I-frame is not implemented: Native drops them and retimes the stream`);
 if(!info)unsupported(`${es.label} contains no decodable picture`);
 if(info!.frameRate.num<=0||info!.frameRate.den<=0)unsupported('MPEG-1/2 stream without a valid frame rate');
 // The decoder substitutes 23.976 fps like mpeg1_decode_sequence, but for MPEG-2 the mpegvideo parser's 0/0 frame rate
 // leaves Native's output clock to avformat's frame rate guess (a 4/99 time base for the raw demuxer).
 if(decoder.invalidFrameRateIndex&&info!.codec==='mpeg2video')unsupported(`${es.label} with an invalid MPEG-2 frame_rate_index (0, 14 or 15) is not implemented: Native derives the output frame rate from avformat's guess, not the decoder`);
 if(es.timestamps)checkTimestamps(es,count,info!);
 return {count,info:info!};
}
function translate(error:unknown):unknown{
 if(error instanceof Mpeg12UnsupportedError)return new ExecutionError('unsupported-command',error.message);
 if(error instanceof Mpeg12DecodeError)return new ExecutionError('unsupported-command',`Damaged MPEG-1/2 video data (${error.message}): error concealment is not implemented`);
 return error;
}
/** The container timestamps must be the constant-rate sequence the rawvideo clock reproduces. */
function checkTimestamps(es:Elementary,count:number,info:Mpeg12StreamInfo):void{
 const values=[...es.timestamps!.values].sort((a,b)=>a<b?-1:a>b?1:0),tb=es.timestamps!.timeBase;
 if(values.length!==count)unsupported(`${es.label} whose packets are not one coded picture each with a timestamp is not implemented`);
 const first=values[0]!,num=BigInt(info.frameRate.num),den=BigInt(info.frameRate.den);
 for(let k=0;k<values.length;k++){
  // k frames at the decoder rate in the container time base, rounded to nearest like the muxers' av_rescale_q.
  const scale=BigInt(k)*den*tb.den,div=num*tb.num,expected=(2n*scale+div)/(2n*div);
  if(values[k]!-first!==expected)unsupported(`${es.label} whose timestamps are not the constant frame rate of the stream is not implemented`);
 }
}

/** A virtual rawvideo file of the decoded pictures, decoding lazily in order (restarting for a backward read). */
function decodedFile(es:Elementary,idct:Mpeg12Idct,maxPixels:number,count:number,frameBytes:number):ReadHandle{
 let decoder:Mpeg12VideoDecoder|null=null,next=0,packet=0,queue:Mpeg12DecodedFrame[]=[],flushed=false,current:{index:number;data:Uint8Array}|null=null;
 const frameAt=(index:number):Uint8Array=>{
  if(current&&current.index===index)return current.data;
  if(!decoder||index<next){decoder=new Mpeg12VideoDecoder({idct,maxPixels});next=0;packet=0;queue=[];flushed=false;}
  for(;;){
   while(queue.length){
    const frame=queue.shift()!,at=next++;
    if(at===index){const data=new Uint8Array(frameBytes);let o=0;for(const plane of frame.planes){data.set(plane,o);o+=plane.length;}current={index,data};return data;}
   }
   if(packet<es.ranges.length){const [start,end]=es.ranges[packet++]!;queue=decoder.decode(es.data.subarray(start,end));}
   else if(!flushed){flushed=true;queue=decoder.flush();}
   else throw new ExecutionError('invalid-data','MPEG-1/2 decoded picture count changed between passes');
  }
 };
 return Object.freeze({size:BigInt(frameBytes)*BigInt(count),async readAt(offset:bigint,length:number,signal?:AbortSignal){
  signal?.throwIfAborted();
  const position=Number(offset),index=Math.floor(position/frameBytes),within=position-index*frameBytes;
  if(index>=count||length<1)return new Uint8Array(0);
  return frameAt(index).slice(within,within+Math.min(length,frameBytes-within));
 }});
}

export interface MpegVideoInputOptions {readonly accepted?:ReadHandle;readonly pixelArithmetic:PixelArithmetic;readonly numericProfile:ExpressionNumericProfile}

/** Raw mpegvideo input (-f mpegvideo or a probed .m1v/.m2v/.mpv name); null when the probe rejects an undeclared input. */
export async function executeMpegVideoInput(command:ParsedCommand,context:BackendContext,options:MpegVideoInputOptions):Promise<readonly string[]|null>{
 const input=command.inputs[0]!;
 context.signal.throwIfAborted();
 const opened=options.accepted??await context.filesystem.openRead(input.url),source:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)});
 const declared=declaredFormat(input.options)==='mpegvideo';
 if(!declared){
  // av_probe_input_buffer2 over the first 2048..1 MiB bytes; mpegts scores above 51 win.
  const head=await source.readAt(0n,Number(source.size<2048n?source.size:2048n),context.signal);
  let score=mpegVideoProbe(head);
  if(score<=25&&source.size>2048n){const more=await source.readAt(0n,Number(source.size<1048576n?source.size:1048576n),context.signal);score=mpegVideoProbe(more);}
  if(score<=0)return null;
  if(await probeMpegTsInput(source,context.signal,Math.min(65536,context.budget.maxBufferBytes))>score)return null;
 }
 const data=await readAll(source,context);
 return decode(command,context,options,{data,ranges:splitMpeg12Frames(data),label:'Raw MPEG video',timestamps:null});
}

/**
 * MPEG-TS and Matroska inputs whose only (selected) stream is MPEG-1/2 video, decoded to a rawvideo/framecrc/framemd5 output.
 * Returns null when the input has no MPEG video stream.
 */
export async function executeMpegVideoContainer(command:ParsedCommand,context:BackendContext,source:ReadHandle,kind:'mpegts'|'matroska',options:MpegVideoInputOptions):Promise<readonly string[]|null>{
 const output=command.outputs[0]!,audioDisabled=output.options.some(option=>option.name==='-an');
 const maxRead=Math.min(65536,context.budget.maxBufferBytes);
 if(kind==='mpegts'){
  let demux:MpegTsDemuxer;
  try{demux=new MpegTsDemuxer(source,{maxReadBytes:maxRead,signal:context.signal});await demux.readHeader();}
  catch(error){if(error instanceof MpegTsError)return null;throw error;}
  const video=demux.streams.filter(stream=>stream.codec==='mpeg2video');
  if(!video.length)return null;
  if(video.length>1)unsupported('MPEG-TS input with several MPEG video streams is not implemented for decoding');
  const others=demux.streams.filter(stream=>stream.codec!=='mpeg2video'&&!(audioDisabled&&stream.codecType==='audio'));
  if(others.length)unsupported('Decoding MPEG-TS input whose MPEG video stream is accompanied by other streams is not implemented (use -an for audio)');
  const index=video[0]!.index,payloads:Uint8Array[]=[],values:bigint[]=[];let total=0;
  const limit=Math.floor(context.budget.maxResidentBytes/2);
  try{
   for(;;){
    const packet=await demux.readPacket();if(!packet)break;
    if(packet.streamIndex!==index)continue;
    payloads.push(packet.data);total+=packet.data.length;
    if(total>limit)throw new ExecutionError('resource-budget','MPEG video elementary stream exceeds the configured resident budget');
    if(packet.pts!==NOPTS_VALUE)values.push(packet.pts);
   }
  }catch(error){if(error instanceof MpegTsError)throw new ExecutionError(error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}
  const data=new Uint8Array(total);let at=0;for(const p of payloads){data.set(p,at);at+=p.length;}
  return decode(command,context,options,{data,ranges:splitMpeg12Frames(data),label:'MPEG-TS MPEG video',timestamps:{values,timeBase:{num:1n,den:90000n}}});
 }
 let file;
 try{file=await openMatroskaFile(source,{maxReadBytes:maxRead,signal:context.signal});}
 // Files the Matroska demuxer refuses keep the Matroska route's own handling.
 catch(error){if(error instanceof MatroskaDemuxError)return null;throw error;}
 const video=file.tracks.filter(track=>track.codecId==='V_MPEG1'||track.codecId==='V_MPEG2');
 if(!video.length)return null;
 if(video.length>1)unsupported('Matroska input with several MPEG video tracks is not implemented for decoding');
 const track=video[0]!;
 const others=file.tracks.filter(other=>other!==track&&!(audioDisabled&&other.type==='audio'));
 if(others.length)unsupported('Decoding Matroska input whose MPEG video track is accompanied by other tracks is not implemented (use -an for audio)');
 if(track.unsupportedEncoding)unsupported(`Matroska ContentEncoding ${track.unsupportedEncoding} is not supported`);
 const video2=track.video;
 if(!video2||video2.pixelWidth<1||video2.pixelHeight<1)unsupported('Matroska MPEG video without PixelWidth/PixelHeight is not implemented');
 if(video2!.crop)unsupported('Matroska video pixel cropping (frame cropping side data) is not implemented');
 if(video2!.stereoMode!==15n)unsupported('Matroska StereoMode (stereo3d side data) is not implemented');
 if(video2!.projection)unsupported('Matroska video Projection (spherical side data) is not implemented');
 // mkv_parse_video: the display size gives the stream sample aspect ratio for display units below 4 (unknown).
 let sarOverride:Rational={num:0n,den:1n};
 if(video2!.displayUnit<4n&&video2!.displayWidth&&video2!.displayHeight&&video2!.displayWidth!==-1n&&video2!.displayHeight!==-1n){
  const reduced=reduceBoundedRational(BigInt(video2!.pixelHeight)*video2!.displayWidth,BigInt(video2!.pixelWidth)*video2!.displayHeight);sarOverride={num:reduced.num,den:reduced.den};
 }
 const frames=file.frames.filter(frame=>frame.stream===track.index);
 const limit=Math.floor(context.budget.maxResidentBytes/2);
 let total=track.codecPrivate.length;
 for(const frame of frames)total+=frame.size+(track.stripPrefix?.length??0);
 if(total>limit)throw new ExecutionError('resource-budget','MPEG video elementary stream exceeds the configured resident budget');
 // The CodecPrivate sequence header is the decoder's extradata, decoded before the first packet.
 const data=new Uint8Array(total);data.set(track.codecPrivate);let at=track.codecPrivate.length;const values:bigint[]=[];
 for(const frame of frames){
  const bytes=await readMatroskaFrame(source,frame,track.stripPrefix,maxRead,context.signal);
  data.set(bytes,at);at+=bytes.length;
  if(frame.pts===null)return unsupported("Matroska MPEG video blocks without timestamps are not implemented");values.push(frame.pts);

 }
 const scale=file.timecodeScale;
 return decode(command,context,options,{data,ranges:splitMpeg12Frames(data),label:'Matroska MPEG video',timestamps:{values,timeBase:{num:scale,den:1000000000n}},sarOverride});
}

async function decode(command:ParsedCommand,context:BackendContext,options:MpegVideoInputOptions,es:Elementary):Promise<readonly string[]>{
 const input=command.inputs[0]!,output=command.outputs[0]!;
 if(!input.url.startsWith('/')||input.url==='/'||!output.url.startsWith('/')||output.url==='/'||output.url.replace(/\/{2,}/g,'/')===input.url.replace(/\/{2,}/g,'/'))unsupported('MPEG video input requires distinct absolute virtual input and output paths');
 if(command.global.some(option=>['-filter_complex','-lavfi','-filter_complex_script'].includes(option.name)))unsupported('MPEG video input with -filter_complex graphs is not implemented');
 for(const option of input.options){
  if(option.name==='-f'||option.name==='-idct')continue;
  if(codecOption(option.name)&&['mpeg1video','mpeg2video','mpegvideo'].includes(option.value??''))continue;
  if(['-ss','-t','-to','-sseof'].includes(option.name))unsupported('Seeking and time selection on MPEG video input are not implemented');
  unsupported(`Unsupported MPEG video input option: ${option.name}`);
 }
 const format=declaredFormat(output.options)??(/\.yuv$/i.test(output.url)?'rawvideo':null);
 const codec=output.options.filter(option=>codecOption(option.name)).at(-1)?.value??null;
 if(codec==='copy')unsupported('Stream copy of MPEG video input is not implemented (decoding to rawvideo, framecrc and framemd5 is)');
 if(format===null||!DECODE_FORMATS.includes(format))unsupported(`MPEG video input is implemented for ${DECODE_FORMATS.join(', ')} outputs only`);
 if(codec!==null&&codec!=='rawvideo')unsupported(`Decoded MPEG video input is implemented for the rawvideo encoder only, not ${codec}`);
 const idct=chooseIdct(command,options.pixelArithmetic);
 const maxPixels=Math.max(1,Math.floor(context.budget.maxBufferBytes*2/3));
 const {count,info}=validate(es,idct,maxPixels,context.signal);
 const w=info.width,h=info.height,frameBytes=w*h+2*((w+1)>>1)*((h+1)>>1);
 if(frameBytes>context.budget.maxBufferBytes)throw new ExecutionError('resource-budget','MPEG video picture exceeds the configured buffer budget');
 // Filters and conversions could read the colour description and chroma siting the rawvideo stream does not carry.
 const filtered=output.options.some(option=>['-vf','-filter','-s'].includes(option.name.split(':')[0]!));
 const pixel=output.options.filter(option=>option.name.split(':')[0]==='-pix_fmt').at(-1)?.value?.replace(/^\+/,'')??null;
 if(filtered||pixel!==null&&pixel!=='yuv420p')unsupported('Filtering, scaling or converting decoded MPEG video is not implemented (the decoder\'s chroma location and colour description are not carried)');
 const inputOptions:Option[]=[{name:'-f',value:'rawvideo'},{name:'-pixel_format',value:'yuv420p'},{name:'-video_size',value:`${w}x${h}`}];
 const rewritten:ParsedCommand={global:command.global,inputs:[{url:input.url,options:inputOptions}],outputs:[{url:output.url,options:[...output.options.map(option=>({...option})),...(declaredFormat(output.options)===undefined?[{name:'-f',value:format}]:[])]}]};
 const frames=decodedFile(es,idct,maxPixels,count,frameBytes),filesystem=context.filesystem;
 const routed:BackendContext={...context,filesystem:Object.freeze({...filesystem,openRead:(url:string)=>url===input.url?Promise.resolve(frames):filesystem.openRead(url)})};
 const rate:Rational={num:BigInt(info.frameRate.num),den:BigInt(info.frameRate.den)},sar=es.sarOverride&&es.sarOverride.num!==0n?{num:Number(es.sarOverride.num),den:Number(es.sarOverride.den)}:info.sampleAspectRatio;
 return executeRawVideo(rewritten,routed,options.pixelArithmetic,options.numericProfile,{frameRate:rate,decodedRate:rate,...(sar.num!==0?{sampleAspectRatio:{num:BigInt(sar.num),den:BigInt(sar.den)}}:{}),frameMd5:true});
}
