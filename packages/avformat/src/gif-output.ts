// SPDX-License-Identifier: LGPL-2.1-or-later
// GIF output for the linear video backends: the gif muxer selection and AVOptions of
// libavformat/gif.c, the gif encoder AVOptions of libavcodec/gif.c, the encoder
// pixel-format choice of fftools/ffmpeg_filter.c (pick_format over CODEC_PIXFMTS), and
// the fftools/ffmpeg_mux.c mux_fixup_ts timestamp rescale into the muxer's 1/100 clock.
// See ../NOTICE-GIF.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,VirtualFileSystem,WriteHandle,WriteOptions} from '@edge-ffmpeg/core';
import type {ExpressionNumericProfile,Rational} from '@edge-ffmpeg/avutil';
import {rescale} from '@edge-ffmpeg/avutil';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {GifEncoder,GifEncoderError,gifEncoderPixelFormats} from '@edge-ffmpeg/avcodec';
import {GifMuxer,GifMuxError,gifMuxerTimeBase} from '@edge-ffmpeg/containers';
import {chooseVideoPixelFormat} from '@edge-ffmpeg/avfilter';
import {parseAvOptionFlags,parseAvOptionInt} from './video-codec-options.js';
import {videoOptionMatches} from './video-output/stream-option.js';
import {videoPacketDuration} from './video-output/packet-duration.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const invalid=(message:string,exitCode=234):never=>{throw new ExecutionError('invalid-arguments',message,{exitCode});};
const formatOf=(file:ParsedCommand['outputs'][number])=>file.options.filter(option=>option.name==='-f').at(-1)?.value;
/** -f gif, or a .gif path without -f (av_guess_format by the muxer's "gif" extension). */
export function isGifOutput(file:ParsedCommand['outputs'][number]):boolean{const declared=formatOf(file);return declared==='gif'||declared===undefined&&/\.gif$/i.test(file.url);}
const codecName=(name:string)=>name==='-vcodec'||/^-(c|codec)(?::v(?::0)?|:0)?$/.test(name);
/** Encoders the reference links that the gif muxer's FF_OFMT_FLAG_ONLY_DEFAULT_CODECS rejects at header time. */
const otherNativeEncoders=new Set(['copy','rawvideo','wrapped_avframe','bmp','qoi','pbm','pgm','ppm','pgmyuv','pam']);
const encoderOptions=new Set(['-gifflags','-gifimage','-global_palette']);
const muxerOptions=new Set(['-loop','-final_delay']);
/** An undeclared input the media backend probes for the GIF signature first: a .gif name or input -c:v gif. */
export function gifInputCandidate(input:ParsedCommand['inputs'][number]):boolean{
 const decoder=input.options.filter(option=>codecName(option.name)).at(-1)?.value;
 return decoder==='gif'||/\.gif$/i.test(input.url);
}
/**
 * GIF input refusals left once the gif demuxer routes have run (declared -f gif/gif_pipe, image2pipe with the gif
 * decoder and inputs carrying the GIF signature): a declared gif format, input -c:v gif or a .gif name reaching this
 * point (image2pipe keeps its own gif decoder route) is extension-only detection or non-GIF data, which is not ported. palettegen and paletteuse are registry operators.
 */
export function refuseUnportedGif(command:ParsedCommand):void{
 for(const input of command.inputs){
  const format=input.options.filter(option=>option.name==='-f').at(-1)?.value,decoder=input.options.filter(option=>codecName(option.name)).at(-1)?.value;
  if(format==='gif'||format===undefined&&(decoder==='gif'||/\.gif$/i.test(input.url)))unsupported('GIF input without the GIF signature (extension-only detection or input -c:v gif on non-GIF data) is not implemented; GIF input is decoded only by the gif and gif_pipe demuxers');
 }
}
/** What a GIF output carries past the rawvideo rewrite. */
export interface GifOutputRequest {
 readonly url:string;
 /** gifflags after AVOption parsing (bit 0 offsetting, bit 1 transdiff). */
 readonly flags:number;readonly image:boolean;readonly globalPalette:boolean;
 readonly loop:number;readonly finalDelay:number;
 /** -pix_fmt when it names an encoder format; other requests are refused in prepareGifOutput. */
 readonly pixelFormat:string|null;
 /** -xerror: mux_fixup_ts fails a non-monotonic DTS instead of bumping it. */
 readonly exitOnError:boolean;
}
/** AV_OPT_TYPE_BOOL (set_string_bool): auto (-1) and other values outside [0, 1] fail with EINVAL. */
function parseBool(name:string,value:string):boolean{
 const lower=value.toLowerCase(),names=(list:string)=>list.split(',').includes(lower);
 let n:number;
 if(value==='auto')n=-1;
 else if(names('true,y,yes,enable,enabled,on'))n=1;
 else if(names('false,n,no,disable,disabled,off'))n=0;
 else{
  // strtol(val, &end, 10) must consume the whole string; LP64 long, then narrowed to int.
  const match=/^[ \t\n\v\f\r]*([+-]?)(\d+)$/.exec(value);
  if(!match)return invalid(`Unable to parse "${name}" option value "${value}" as boolean`);
  let parsed=BigInt(match[1]+match[2]!);const max=(1n<<63n)-1n;parsed=parsed>max?max:parsed< -max-1n?-max-1n:parsed;
  n=Number(BigInt.asIntN(32,parsed));
 }
 if(n<0||n>1)invalid(`Unable to parse "${name}" option value "${value}" as boolean`);
 return n===1;
}
/**
 * cmdutils dictionary semantics for the encoder AVOptions: an exact key replaces its entry by moving the last entry
 * into its slot, a FLAGS value starting with + or - appends to the previous text, and filter_codec_opts keeps the
 * entries whose stream specifier matches the one video stream (non-matching ones are never parsed).
 */
function resolveEncoderOptions(options:readonly Option[]):Map<string,string>{
 const dictionary:Option[]=[];
 for(const option of options){
  const base=option.name.split(':')[0]!,previous=dictionary.findIndex(entry=>entry.name===option.name),old=previous<0?null:dictionary[previous]!;
  const value=base==='-gifflags'&&/^[+-]/.test(option.value??'')?(old?.value??'')+(option.value??''):option.value??'';
  if(previous>=0){dictionary[previous]=dictionary[dictionary.length-1]!;dictionary.pop();}
  dictionary.push({name:option.name,value});
 }
 const result=new Map<string,string>();
 for(const option of dictionary){
  let matches=false;try{matches=videoOptionMatches(option.name);}catch{unsupported(`Unsupported GIF encoder option stream specifier: ${option.name}`);}
  if(matches){const base=option.name.split(':')[0]!;result.delete(base);result.set(base,option.value??'');}
 }
 return result;
}
/**
 * Selects the GIF output of a one-output command and rewrites it to the rawvideo muxer the linear video backends
 * understand; the attached session turns the backend's tightly packed frames into the GIF file.
 */
export function prepareGifOutput(command:ParsedCommand,profile:ExpressionNumericProfile):{readonly command:ParsedCommand;readonly request:GifOutputRequest}|null{
 const index=command.outputs.findIndex(isGifOutput);if(index<0)return null;
 const complex=command.global.some(option=>['-filter_complex','-lavfi'].includes(option.name));
 // Several declared rawvideo inputs with one -filter_complex graph ride the multi-input replay path (paletteuse).
 if(command.outputs.length!==1||command.inputs.length>1&&!complex)unsupported('GIF output currently requires at most one input and exactly one output');
 if(command.inputs.length===1&&complex)unsupported('GIF output from -filter_complex graphs over one input file is not implemented');
 const output=command.outputs[0]!;let codec:string|null=null,loop=0,finalDelay=-1,pixelFormat:string|null=null;
 const retained:Option[]=[],encoder:Option[]=[],muxer:Option[]=[];
 for(const option of output.options){
  const base=option.name.split(':')[0]!;
  if(codecName(option.name)){codec=option.value??'';continue;}
  if(encoderOptions.has(base)){encoder.push(option);continue;}
  if(muxerOptions.has(base)){if(base!==option.name)unsupported(`${option.name}: the gif muxer options take no stream specifier (native: Unrecognized option)`);muxer.push(option);continue;}
  if(['-acodec','-ar','-ac','-af','-aframes'].includes(base)||/^-(c|codec|filter|frames):a/.test(option.name))unsupported('GIF output has no audio stream; audio options are not implemented for it');
  if(['-flags','-strict','-metadata','-map_metadata','-map_chapters','-metadata_header_padding','-chroma_sample_location','-threads','-thread_type'].includes(base))unsupported(`${base} is not implemented for GIF output`);
  if(option.name==='-pix_fmt'||base==='-pix_fmt'){
   if(option.name!=='-pix_fmt')unsupported('Stream-specified -pix_fmt is not implemented for GIF output');
   const value=option.value??'';
   if(value.startsWith('+'))unsupported('GIF output with automatic conversion disabled (-pix_fmt +) is not implemented');
   pixelFormat=value==='gray8'?'gray':value;
  }
  retained.push(option.name==='-f'?{name:'-f',value:'rawvideo'}:{...option});
 }
 // choose_pixel_fmt answers an incompatible -pix_fmt with avcodec_find_best_pix_fmt_of_list (rgb24 -> rgb8), which is not ported.
 if(pixelFormat!==null&&!(gifEncoderPixelFormats as readonly string[]).includes(pixelFormat))unsupported(`GIF output with -pix_fmt ${pixelFormat} is not implemented (choose_pixel_fmt's substitution is not ported); select one of ${gifEncoderPixelFormats.join(', ')} or omit -pix_fmt`);
 codec??='gif';
 if(codec!=='gif'){
  if(otherNativeEncoders.has(codec))invalid('gif muxer supports only codec gif for type video');
  unsupported(`Unsupported GIF video codec: ${codec}`);
 }
 // The encoder opens (and parses its options) before the muxer writes its header.
 const values=resolveEncoderOptions(encoder);let flags=3,image=false,globalPalette=true;
 if(values.has('-gifflags')){
  const text=values.get('-gifflags')!;
  flags=parseAvOptionFlags(text,{offsetting:1,transdiff:2,default:3,max:2147483647,min:0,none:0,all:-1},3,profile,{syntax:`Unable to parse "gifflags" option value "${text}"`,range:'Invalid 32bit gifflags value'});
 }
 if(values.has('-gifimage'))image=parseBool('gifimage',values.get('-gifimage')!);
 if(values.has('-global_palette'))globalPalette=parseBool('global_palette',values.get('-global_palette')!);
 // Format options: the last value of each key, parsed by avformat_write_header.
 for(const option of muxer){
  const constants=option.name==='-loop'?{default:0,max:65535,min:-1,none:0,all:-1}:{default:-1,max:65535,min:-1,none:0,all:-1};
  const value=parseAvOptionInt(option.value??'',constants,-1,65535,profile,option.name.slice(1));
  if(option.name==='-loop')loop=value;else finalDelay=value;
 }
 if(!retained.some(option=>option.name==='-f'))retained.push({name:'-f',value:'rawvideo'});
 retained.push({name:'-c:v',value:'rawvideo'});
 const exitOnError=command.global.filter(option=>option.name==='-xerror'||option.name==='-noxerror').at(-1)?.name==='-xerror';
 const request:GifOutputRequest=Object.freeze({url:output.url,flags,image,globalPalette,loop,finalDelay,pixelFormat,exitOnError});
 return Object.freeze({command:{global:command.global,inputs:command.inputs,outputs:[{url:output.url,options:retained}]},request});
}
interface Session {readonly request:GifOutputRequest;claimed:boolean}
const sessions=new WeakMap<VirtualFileSystem['openWrite'],Session>();
/** Destination that opens on the first byte, so every GIF refusal (including the empty-stream trailer error) precedes the output. */
function lazyOutput(open:()=>Promise<WriteHandle>):WriteHandle{
 let target:WriteHandle|null=null;
 return Object.freeze({
  async write(chunk:Uint8Array){target??=await open();await target.write(chunk);},
  async commit(){target??=await open();await target.commit();},
  async abort(reason?:unknown){if(target)await target.abort(reason);}
 });
}
/** Context whose filesystem defers opening the GIF destination and refuses backends that never claimed it. */
export function attachGifOutput(context:BackendContext,request:GifOutputRequest):BackendContext{
 const filesystem=context.filesystem,session:Session={request,claimed:false};
 const openWrite=(path:string,options?:WriteOptions):Promise<WriteHandle>=>{
  if(path!==request.url)return filesystem.openWrite(path,options);
  if(!session.claimed)return Promise.reject(new ExecutionError('unsupported-command','GIF output is not implemented for this input or execution path'));
  return Promise.resolve(lazyOutput(()=>filesystem.openWrite(path,options)));
 };
 sessions.set(openWrite,session);
 return {...context,filesystem:Object.freeze({...filesystem,openWrite})};
}
/** The GIF session of this output, claimed by a backend that writes it through a GifOutputWriter. */
export function claimGifOutput(context:BackendContext,url:string):GifOutputRequest|null{
 const session=sessions.get(context.filesystem.openWrite);if(!session||session.request.url!==url)return null;
 session.claimed=true;return session.request;
}
/**
 * The gif encoder's input format: -pix_fmt when given (already one of CODEC_PIXFMTS), the natural format when the
 * encoder takes it, else pick_format's av_find_best_pix_fmt_of_2 choice over CODEC_PIXFMTS (rgb24/yuv420p -> bgr8,
 * gray16be -> gray, monow -> bgr4_byte).
 */
export function gifEncoderPixelFormat(request:GifOutputRequest,natural:string):string{
 if(request.pixelFormat!==null)return request.pixelFormat;
 const format=natural==='gray8'?'gray':natural,list=gifEncoderPixelFormats as readonly string[];
 return list.includes(format)?format:chooseVideoPixelFormat(format,list);
}
/** Low-color formats whose swscale output carries error-diffusion state from frame to frame. */
export const gifDitheredFormats:readonly string[]=Object.freeze(['rgb8','bgr8','rgb4_byte','bgr4_byte','pal8']);
export interface GifStreamDescription {readonly width:number;readonly height:number;readonly pixelFormat:string;readonly sampleAspectRatio:Rational}
/**
 * One GIF stream: the gif encoder over tightly packed frames, mux_fixup_ts into the muxer's 1/100 time base and the
 * gif muxer. push and finish return the bytes to write, in order.
 */
export class GifOutputWriter {
 private readonly encoder:GifEncoder;private readonly muxer:GifMuxer;private lastDts:bigint|null=null;private packets=0n;
 constructor(private readonly request:GifOutputRequest,description:GifStreamDescription){
  try{
   this.encoder=new GifEncoder({width:description.width,height:description.height,pixelFormat:description.pixelFormat==='gray8'?'gray':description.pixelFormat,flags:request.flags,image:request.image,globalPalette:request.globalPalette,sampleAspectRatio:description.sampleAspectRatio});
   this.muxer=new GifMuxer({loop:request.loop,finalDelay:request.finalDelay});
  }catch(error){if(error instanceof GifEncoderError)unsupported(error.message);if(error instanceof GifMuxError)invalid(error.message,error.exitCode);throw error;}
 }
 /** Bytes of one tightly packed input frame. */
 get frameBytes():number{return this.encoder.frameBytes;}
 /** Largest packet the encoder can return. */
 get maxPacketBytes():number{return this.encoder.packetBytes;}
 /** Resident bytes of the encoder (LZW output buffer, packet, previous frame, remapped frame, line) and the muxer's held packet. */
 get residentBytes():number{const pixels=this.encoder.width*this.encoder.height;return 2*pixels+1000+3*this.encoder.packetBytes+2*pixels+this.encoder.width+this.encoder.frameBytes;}
 /** Refuses streams whose encoder buffers exceed the budget before any output opens. */
 assertBudget(budget:{readonly maxBufferBytes:number;readonly maxResidentBytes:number},otherResidentBytes:number):void{
  const pixels=this.encoder.width*this.encoder.height;
  if(2*pixels+1000>budget.maxBufferBytes||this.encoder.packetBytes>budget.maxBufferBytes)throw new ExecutionError('resource-budget','GIF encoder buffers exceed the configured buffer budget');
  if(this.residentBytes+otherResidentBytes>budget.maxResidentBytes)throw new ExecutionError('resource-budget','GIF encoder state exceeds the configured payload budget');
 }
 /**
  * Encodes one frame with pts/duration in timeBase (the encoder time base) and muxes it. frameRate is the encoder
  * framerate (the output filter's fps.framerate), which of_stream_init copies to the stream's avg_frame_rate.
  */
 push(frame:Uint8Array,pts:bigint,duration:bigint,timeBase:Rational,frameRate:Rational,signal?:AbortSignal):Uint8Array{
  let packet;
  try{packet=this.encoder.encode(frame,signal);}catch(error){if(error instanceof GifEncoderError)unsupported(error.message);throw error;}
  // av_packet_rescale_ts (durations only when positive), then the monotonic DTS repair; pts == dts for gif packets.
  let dts=rescale(pts,timeBase,gifMuxerTimeBase),muxPts=dts;const muxDuration=duration>0n?rescale(duration,timeBase,gifMuxerTimeBase):duration;
  if(this.lastDts!==null){
   const max=this.lastDts+1n;
   if(dts<max){
    if(this.request.exitOnError)invalid(`Non-monotonic DTS; previous: ${this.lastDts}, current: ${dts}; Error submitting a packet to the muxer: Invalid argument`);
    if(muxPts>=dts)muxPts=muxPts>max?muxPts:max;
    dts=max;
   }
  }
  this.lastDts=dts;this.packets++;
  // write_packet_common's guess_pkt_duration: a negative duration becomes 0, and 0 becomes one avg_frame_rate period
  // in the stream's 1/100 time base, or 1 tick without a known rate (1/100 is coarser than 1 ms).
  const guessed=videoPacketDuration(muxDuration<0n?0n:muxDuration,frameRate,gifMuxerTimeBase);
  try{return this.muxer.write({data:packet.data,pts:muxPts,duration:guessed});}catch(error){if(error instanceof GifMuxError)invalid(error.message,error.exitCode);throw error;}
 }
 /** gif_write_trailer; with no packet native fails with AVERROR(EINVAL) (and leaves an empty file, which is not created here). */
 finish():Uint8Array{
  if(this.packets===0n)invalid('Error writing trailer: Invalid argument (no frame reached the gif muxer)');
  try{return this.muxer.finish();}catch(error){if(error instanceof GifMuxError)invalid(error.message,error.exitCode);throw error;}
 }
}
