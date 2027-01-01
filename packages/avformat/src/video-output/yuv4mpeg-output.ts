// SPDX-License-Identifier: LGPL-2.1-or-later
// yuv4mpegpipe output for the linear video backends: the yuv4mpegenc.c header,
// init checks and per-packet FRAME framing, the wrapped_avframe default codec,
// fftools/ffmpeg_enc.c enc_open field order/chroma location and the
// avfiltergraph.c pick_format JPEG range of non-YUV links. See ../../NOTICE-YUV4MPEG.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,Rational} from '@edge-ffmpeg/avutil';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,VirtualFileSystem,WriteHandle,WriteOptions} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {yuv4mpegFrameHeader,yuv4mpegHeader,yuv4mpegInit} from '@edge-ffmpeg/containers';
import type {Yuv4mpegStream} from '@edge-ffmpeg/containers';
import {parseAvOptionFlags,parseAvOptionInt,resolveVideoCodecOptions} from '../video-codec-options.js';
import {videoOptionMatches} from './stream-option.js';
/**
 * Stream properties of a decoded input whose frames carry them (yuv4mpegdec.c codecpar through rawdec.c and
 * ff_decode_frame_props): AVFieldOrder (2 TT, 3 BB set AV_FRAME_FLAG_INTERLACED, TT/TB also TOP_FIELD_FIRST),
 * AVChromaLocation, AVColorRange, and whether the input pixel format is gray (not a regular YUV link).
 */
export interface Yuv4mpegInputProperties {readonly fieldOrder:0|1|2|3;readonly chromaLocation:number;readonly colorRange:0|1|2;readonly gray:boolean}
/** The request a yuv4mpegpipe output carries past the rawvideo rewrite. */
export interface Yuv4mpegRequest {
 readonly url:string;readonly codec:'wrapped_avframe'|'rawvideo';
 /** AVFormatContext strict_std_compliance (FF_COMPLIANCE_NORMAL is 0). */
 readonly strict:number;
 /** AV_CODEC_FLAG_INTERLACED_DCT or _ME: enc_open sets AV_FIELD_BT for frames without TOP_FIELD_FIRST. */
 readonly interlacedFlags:boolean;
 /** AVCodecContext chroma_sample_location preset; decoded frames carry one only with `input`. */
 readonly chromaLocation:number;
 /** Frame properties of a YUV4MPEG input; absent for inputs whose frames carry none. */
 readonly input?:Yuv4mpegInputProperties;
}
/** What a backend knows when its muxer header would be written. */
export interface VideoOutputDescription {readonly width:number;readonly height:number;readonly pixelFormat:string;readonly timeBase:Rational;readonly sampleAspectRatio:Rational;
 /** Negotiated YUV range when the backend forwards an output -color_range (1 MPEG, 2 JPEG); otherwise unspecified. */
 readonly colorRange?:number;
 /** False when no decoded frame ever configured the filter graph: the encoder then opens from the
  * output filter's requested parameters, so pick_format's JPEG default never applies. */
 readonly configured?:boolean;
 /** AV_FRAME_FLAG_INTERLACED of the frame enc_open configures from (pngdec.c sets it for Adam7 images);
  * no decoder here sets TOP_FIELD_FIRST, so either this or ildct/ilme yields AV_FIELD_BT. */
 readonly interlaced?:boolean}
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** ffmpeg_mux_init.c create_streams: yuv4mpegpipe has no audio codec, so an input
 * without a video stream maps nothing and of_open fails with AVERROR(EINVAL). */
export const yuv4mpegNoStreamError=()=>new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
const codecName=(name:string)=>name==='-vcodec'||/^-(c|codec)(?::v(?::0)?|:0)?$/.test(name);
const formatName='yuv4mpegpipe';
/** Implemented image encoders the reference links; probed: yuv4_init answers them with "Codec not supported". */
const nativeVideoEncoders=new Set(['bmp','pbm','qoi','pgm','ppm','pgmyuv','pam']);
const flagConstants=Object.freeze({unaligned:1,qscale:2,mv4:4,output_corrupt:8,qpel:16,recon_frame:64,copy_opaque:128,frame_duration:256,pass1:512,pass2:1024,loop:2048,gray:8192,psnr:32768,ildct:262144,low_delay:524288,global_header:4194304,bitexact:8388608,aic:16777216,ilme:536870912,cgop:2147483648,default:0,max:4294967295,min:0,none:0,all:-1});
const ildct=262144,ilme=536870912,bitexact=8388608;
const strictConstants=Object.freeze({very:2,strict:1,normal:0,unofficial:-1,experimental:-2});
const chromaConstants=Object.freeze({unknown:0,left:1,center:2,topleft:3,top:4,bottomleft:5,bottom:6,unspecified:0});
const optionBase=(option:Option)=>option.name.split(':')[0]!;
/** Selects the yuv4mpegpipe output of a one-output command and rewrites it to
 * the rawvideo muxer and encoder the backends share: both yuv4mpegpipe codecs
 * carry the frame planes tightly packed, so only the framing differs. */
export function prepareYuv4mpegOutput(command:ParsedCommand,profile:ExpressionNumericProfile):{readonly command:ParsedCommand;readonly request:Yuv4mpegRequest}|null{
 const selected=(file:ParsedCommand['outputs'][number])=>{const declared=file.options.filter(option=>option.name==='-f').at(-1)?.value;return declared===formatName||declared===undefined&&/\.y4m$/i.test(file.url);};
 const index=command.outputs.findIndex(selected);if(index<0)return null;
 if(command.outputs.length!==1||command.inputs.length!==1)unsupported('yuv4mpegpipe output currently requires one input and one output');
 if(command.global.some(option=>['-filter_complex','-lavfi'].includes(option.name)))unsupported('yuv4mpegpipe output from -filter_complex graphs is not implemented');
 const output=command.outputs[0]!;let codec:string|null=null,strict=0,chromaLocation=0;const retained:Option[]=[],flags:Option[]=[];
 for(const option of output.options){
  const base=optionBase(option),specifier=option.name.slice(base.length);
  if(codecName(option.name)){codec=option.value??'';continue;}
  if(base==='-strict'||base==='-chroma_sample_location'){
   // Codec options with a non-matching stream specifier are dropped unparsed; only bare -strict reaches the muxer.
   let matches=false;try{matches=videoOptionMatches(option.name);}catch{unsupported(`Unsupported yuv4mpegpipe stream specifier: ${option.name}`);}
   if(!matches)continue;
   if(base==='-strict'){const value=parseAvOptionInt(option.value??'',{...strictConstants,default:0,max:2147483647,min:-2147483648,none:0,all:-1},-2147483648,2147483647,profile,'strict');if(specifier==='')strict=value;}
   else chromaLocation=parseAvOptionInt(option.value??'',{...chromaConstants,default:0,max:2147483647,min:0,none:0,all:-1},0,2147483647,profile,'chroma sample location');
   continue;
  }
  if(base==='-flags'){flags.push(option);continue;}
  retained.push(option.name==='-f'?{name:'-f',value:'rawvideo'}:{...option});
 }
 codec??='wrapped_avframe';
 if(codec==='copy')unsupported('yuv4mpegpipe stream copy is not implemented');
 if(codec!=='wrapped_avframe'&&codec!=='rawvideo'){if(nativeVideoEncoders.has(codec))throw new ExecutionError('invalid-data','ERROR: Codec not supported.',{exitCode:183});unsupported(`Unsupported yuv4mpegpipe video codec: ${codec}`);}
 let codecFlags=0;
 for(const option of resolveVideoCodecOptions(flags,true))codecFlags=parseAvOptionFlags(option.value??'',flagConstants,0,profile,{syntax:'Invalid codec flags expression',range:'Invalid 32bit codec flags'});
 if((codecFlags&~(ildct|ilme|bitexact))!==0)unsupported('Only the ildct, ilme and bitexact codec flags are implemented for yuv4mpegpipe');
 if(!retained.some(option=>option.name==='-f'))retained.push({name:'-f',value:'rawvideo'});
 retained.push({name:'-c:v',value:'rawvideo'});
 const request:Yuv4mpegRequest=Object.freeze({url:output.url,codec:codec as 'wrapped_avframe'|'rawvideo',strict,interlacedFlags:(codecFlags&(ildct|ilme))!==0,chromaLocation});
 return Object.freeze({command:{global:command.global,inputs:command.inputs,outputs:[{url:output.url,options:retained}]},request});
}
interface Session {readonly request:Yuv4mpegRequest;stream:Yuv4mpegStream|null;frameBytes:number;headerWritten:boolean}
const sessions=new WeakMap<VirtualFileSystem['openWrite'],Session>();
/** ff_fmt_is_regular_yuv: only planar/semiplanar YUV keeps a negotiated range; other links are JPEG. */
const regularYuv=(pixelFormat:string)=>/^yuva?(4[0-4][0-4]|411)p/.test(pixelFormat);
/** Records the muxer-visible stream once the backend's header would be written.
 * yuv4_init runs first, so unsupported formats fail before the output opens. */
export function describeVideoOutput(context:BackendContext,url:string,description:VideoOutputDescription):void{
 const session=sessions.get(context.filesystem.openWrite);if(!session||session.request.url!==url)return;
 if(session.headerWritten)return;
 const pixelFormat=description.pixelFormat==='gray8'?'gray':description.pixelFormat,init=yuv4mpegInit(session.request.codec,pixelFormat,session.request.strict);
 if(!init.ok)throw new ExecutionError(init.exitCode===183?'invalid-data':'invalid-arguments',init.message,{exitCode:init.exitCode});
 if(init.warning)context.reportDiagnostic?.({code:'yuv4mpeg-warning',message:init.warning});
 const configured=description.configured!==false,input=configured?session.request.input:undefined;
 let colorRange=configured&&!regularYuv(pixelFormat)?2:description.colorRange??0;
 // Frames keep the input range on YUV links (a gray input converted to YUV leaves it unspecified); a gray link keeps a
 // specified gray input range and is JPEG otherwise. Without a configuring frame the encoder sees none of them.
 if(input)colorRange=regularYuv(pixelFormat)?(input.gray?0:input.colorRange):input.gray&&input.colorRange!==0?input.colorRange:2;
 // enc_open: TOP_FIELD_FIRST selects AV_FIELD_TB, otherwise AV_FIELD_BT, for interlaced frames or ildct/ilme.
 const interlacedInput=input!==undefined&&(input.fieldOrder===2||input.fieldOrder===3);
 const fieldOrder=interlacedInput&&input!.fieldOrder===2?4:session.request.interlacedFlags||description.interlaced===true||interlacedInput?5:1;
 // The chroma_sample_location preset wins; otherwise the frame's location.
 const chromaLocation=session.request.chromaLocation!==0?session.request.chromaLocation:input?.chromaLocation??0;
 session.stream=Object.freeze({width:description.width,height:description.height,pixelFormat,timeBase:Object.freeze({...description.timeBase}),sampleAspectRatio:Object.freeze({...description.sampleAspectRatio}),fieldOrder,colorRange,chromaLocation});
 session.frameBytes=pixelLayout(pixelFormat,description.width,description.height).bytes;
}
/** Output handle that opens the destination only once the stream is described,
 * writes the YUV4MPEG2 header and prefixes every rawvideo packet with FRAME. */
function framedOutput(session:Session,open:()=>Promise<WriteHandle>):WriteHandle{
 let target:WriteHandle|null=null,offset=0;
 const ready=async()=>{
  const stream=session.stream;if(!stream)unsupported('yuv4mpegpipe output is not implemented for this input or execution path');
  if(!target)target=await open();
  if(!session.headerWritten){session.headerWritten=true;await target.write(new TextEncoder().encode(yuv4mpegHeader(stream!)));}
  return target;
 };
 return Object.freeze({
  async write(chunk:Uint8Array){const handle=await ready();for(let at=0;at<chunk.length;){if(offset===0)await handle.write(yuv4mpegFrameHeader.slice());const length=Math.min(chunk.length-at,session.frameBytes-offset);await handle.write(chunk.subarray(at,at+length));at+=length;offset=(offset+length)%session.frameBytes;}},
  async commit(){const handle=await ready();if(offset!==0)throw new Error('Partial yuv4mpegpipe frame payload');await handle.commit();},
  async abort(reason?:unknown){if(target)await target.abort(reason);}
 });
}
/** Context whose filesystem frames the yuv4mpegpipe output; other paths pass through. */
export function attachYuv4mpegOutput(context:BackendContext,request:Yuv4mpegRequest):BackendContext{
 const filesystem=context.filesystem,session:Session={request,stream:null,frameBytes:0,headerWritten:false};
 const openWrite=(path:string,options?:WriteOptions):Promise<WriteHandle>=>path===request.url?Promise.resolve(framedOutput(session,()=>filesystem.openWrite(path,options))):filesystem.openWrite(path,options);
 const attached:BackendContext={...context,filesystem:Object.freeze({...filesystem,openWrite})};
 sessions.set(openWrite,session);return attached;
}
