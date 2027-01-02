// SPDX-License-Identifier: LGPL-2.1-or-later
// Baseline H.263 video output for the lavfi video-source and declared rawvideo backends: encoder selection (-c:v h263, or
// the h263 default video codec of the h263, 3gp and 3g2 muxers), the h263 encoder AVOptions of fftools/ffmpeg_mux_init.c,
// libavcodec/options_table.h and libavcodec/ituh263enc.c (obmc, mb_info), the ff_mpv_encode_init refusals in their order
// with their messages, and the outputs: the raw h263 muxer of libavformat/rawenc.c (ff_h263_muxer,
// FF_OFMT_FLAG_ONLY_DEFAULT_CODECS), the MOV, 3GP and 3G2 muxers of libavformat/movenc.c ('h263'/'s263' sample entries
// with 'd263'), and the codec-tag failure of the mp4, ipod and psp muxers. The Sorenson Spark encoder (-c:v flv, or the
// flv default video codec of the flv muxer) takes the same options (ff_mpv_enc_class, without the h263 obmc/mb_info
// AVOptions) into the flv muxer of libavformat/flvenc.c (FLV_CODECID_H263 tags through ../containers' FlvMuxer). See
// ../NOTICE-H263-ENCODER and ../NOTICE-FLV-ENCODER.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {ExpressionNumericProfile,MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {rescaleQRounding,AV_ROUND_NEAR_INF,reduceBoundedRational} from '@edge-ffmpeg/avutil';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {FlvVideoEncoder,H263EncoderError,H263VideoEncoder,flvSizeError,h263SizeError} from '@edge-ffmpeg/avcodec';
import type {H263Packet} from '@edge-ffmpeg/avcodec';
import {buildMovVariant,muxMovVariant,Mp4Error} from '@edge-ffmpeg/containers';
import type {FlvMuxStream,MovVariantStream,Mp4MuxSample,Mp4MuxTrack,Mp4TrackInfo} from '@edge-ffmpeg/containers';
import {FLV_LAVF_IDENT,writeFlv} from './flv-output.js';
import type {FlvOrderedPacket} from './flv-output.js';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {parseAvOptionFlags,parseAvOptionInt,parseVideoThreadCount,parseVideoThreadType} from './video-codec-options.js';
import {parseVideoDisplayAspect,videoSampleAspect} from './video-output/aspect.js';
import {videoOptionMatches} from './video-output/stream-option.js';
import {parseBoolean} from './image2-output.js';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const invalid=(message:string,exitCode=234):never=>{throw new ExecutionError('invalid-arguments',message,{exitCode});};
const formatOf=(file:{readonly options:readonly Option[]})=>file.options.filter(option=>option.name==='-f').at(-1)?.value??null;
/** The muxers this route writes H.263 video into (and flv, for FLV1 video). */
export type H263Muxer='h263'|'mov'|'3gp'|'3g2'|'flv';
/** Muxers that fail in avformat_write_header (after the encoder opened) for an H.263 stream, with their message. */
type FailingMuxer='mp4'|'ipod'|'psp'|'m4v'|'mpeg1video'|'mpeg2video';
/** What an H.263 video output carries past the rawvideo rewrite. */
export interface H263VideoRequest {
 readonly url:string;readonly codec:'h263'|'flv';readonly muxer:H263Muxer|FailingMuxer;
 /** global_quality (FF_QP2LAMBDA * -q:v, truncated), or null for the default rate control. */
 readonly globalQuality:number|null;
 readonly bitRate:number;readonly qmin:number;readonly qmax:number;readonly gopSize:number;
 /** The AV_CODEC_FLAG_* value of -flags (the ff_mpv_encode_init checks that follow the size checks read it). */
 readonly flags:number;
 /** A feature Native implements but this port does not: refused after the Native encoder-open checks, before any output. */
 readonly refusal:string|null;
 /** AV_CODEC_FLAG_BITEXACT (-bitexact or -flags +bitexact) and AVFMT_FLAG_BITEXACT (-bitexact or -fflags +bitexact). */
 readonly codecBitexact:boolean;readonly formatBitexact:boolean;
 /** -aspect as the reduced display ratio. */
 readonly displayAspect:Rational|null;
 readonly overwrite:boolean;readonly noOverwrite:boolean;
 readonly warnings:readonly string[];
}
const codecOptionNames=new Set(['-c','-codec','-c:v','-codec:v','-c:v:0','-codec:v:0','-c:0','-codec:0','-vcodec']);
const videoSpecifiers=['',':v',':v:0',':0'];
/** The muxer av_guess_format resolves for -f or the file name, for the muxers this route knows. */
export function h263OutputMuxer(file:ParsedCommand['outputs'][number]):H263Muxer|FailingMuxer|'other'{
 const format=formatOf(file);
 if(format!==null)return (['h263','mov','3gp','3g2','flv','mp4','ipod','psp','m4v','mpeg1video','mpeg2video'] as const).find(name=>name===format)??'other';
 const extension=/\.([^./]+)$/.exec(file.url)?.[1]?.toLowerCase()??'';
 const byExtension:Record<string,H263Muxer|FailingMuxer>={h263:'h263','3gp':'3gp','3g2':'3g2',mov:'mov',flv:'flv',mp4:'mp4',m4v:'ipod',m4a:'ipod',psp:'psp',m1v:'mpeg1video',m2v:'mpeg2video'};
 return byExtension[extension]??'other';
}
/** The output's explicit video encoder name, if any. */
export function outputVideoCodec(command:ParsedCommand):string|null{
 return command.outputs[0]?.options.filter(option=>codecOptionNames.has(option.name)).at(-1)?.value??null;
}
/** Whether this output is an H.263 encode: -c:v h263, or no video codec and a muxer whose default video codec is h263. */
export function wantsH263Video(command:ParsedCommand):boolean{
 if(command.outputs.length!==1)return false;
 const codec=outputVideoCodec(command),muxer=h263OutputMuxer(command.outputs[0]!);
 return codec==='h263'||codec===null&&(muxer==='h263'||muxer==='3gp'||muxer==='3g2');
}
/** Whether this output is an FLV1 encode: -c:v flv, or no video codec and the flv muxer (whose default video codec is flv). */
export function wantsFlvVideo(command:ParsedCommand):boolean{
 if(command.outputs.length!==1)return false;
 const codec=outputVideoCodec(command),muxer=h263OutputMuxer(command.outputs[0]!);
 return codec==='flv'||codec===null&&muxer==='flv';
}
/** Options that are passed to the rawvideo backends unchanged. */
const passthrough=/^-(?:t|to|ss|frames|vframes|frames:v|frames:v:0|frames:0|r|fpsmax|fps_mode|vsync|enc_time_base|s|s:v|s:v:0|s:0|vf|filter|filter:v|filter:v:0|filter:0|pix_fmt|pix_fmt:v|pix_fmt:v:0|pix_fmt:0|map|an|sn|dn|vn)$/;
/** mpegvideo, rate-control and muxer options whose non-default values are not implemented. */
const refusedOptions=new Set(['-maxrate','-minrate','-bufsize','-rc_init_occupancy','-bt','-pass','-passlogfile','-profile','-level','-slices','-sc_threshold','-me_method','-motion_est','-me_range','-dia_size','-pre_dia_size','-subq','-me_cmp','-me_sub_cmp','-mb_cmp','-ildct_cmp','-precmp','-mepc','-mepre','-preme','-b_strategy','-b_sensitivity','-brd_scale','-bidir_refine','-mv0_threshold','-last_pred','-lmin','-lmax','-mblmin','-mblmax','-qcomp','-qblur','-qdiff','-i_qfactor','-i_qoffset','-b_qfactor','-b_qoffset','-rc_eq','-rc_init_cplx','-rc_buf_aggressivity','-rc_qmod_amp','-rc_qmod_freq','-qsquish','-border_mask','-lumi_mask','-dark_mask','-tcplx_mask','-scplx_mask','-p_mask','-nr','-noise_reduction','-skip_threshold','-skip_factor','-skip_exp','-skip_cmp','-mpv_flags','-luma_elim_threshold','-chroma_elim_threshold','-quantizer_noise_shaping','-error_rate','-ps','-intra_penalty','-color_primaries','-color_trc','-colorspace','-color_range','-chroma_sample_location','-intra_matrix','-inter_matrix','-dct','-idct','-strict','-field_order','-top','-metadata','-force_key_frames','-bits_per_raw_sample','-flags2','-dark_masking','-lumi_masking','-movflags','-brand','-video_track_timescale','-write_btrt','-tag','-tag:v','-vtag','-mpeg_quant']);
/** AV_CODEC_FLAG_* of the "flags" AVOption unit. */
const codecFlags={unaligned:1,mv4:4,qpel:16,loop:2048,qscale:2,recon_frame:64,copy_opaque:128,frame_duration:256,pass1:512,pass2:1024,gray:8192,psnr:32768,ildct:262144,low_delay:524288,global_header:4194304,bitexact:8388608,aic:16777216,ilme:536870912,cgop:2147483648,output_corrupt:8,default:0,max:4294967295,min:0,none:0,all:-1};
/** parse_number(OPT_TYPE_DOUBLE) for -q: plain decimal numbers; other av_strtod spellings are refused. */
function parseQscale(name:string,text:string):number{
 if(/^[ \t\n\v\f\r]*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text))return Number(text.trim());
 if(/^[ \t\n\v\f\r]*[+-]?(?:\d|\.\d|0[xX]|inf|nan)/i.test(text))return unsupported(`-${name} values with av_strtod suffixes, hexadecimal or non-finite spellings are not implemented`);
 return invalid(`Expected number for ${name} but found: ${text}`);
}
/**
 * Validates the h263 encoder options of a one-output command that wantsH263Video selected (with a lavfi or rawvideo input)
 * and rewrites the output to the rawvideo muxer the backends understand. The ff_mpv_encode_init checks that precede the
 * picture-size checks fail here; the others wait for the frame size (writeH263Video).
 */
export function prepareH263VideoOutput(command:ParsedCommand,profile:ExpressionNumericProfile,codec:'h263'|'flv'='h263'):{readonly command:ParsedCommand;readonly request:H263VideoRequest}{
 const output=command.outputs[0]!,muxer=h263OutputMuxer(output),flv=codec==='flv',label=flv?'FLV1':'H.263';
 if(flv&&muxer!=='flv')unsupported('FLV1 (Sorenson H.263) video output is implemented for the flv muxer (.flv, -f flv) only');
 if(!flv&&(muxer==='other'||muxer==='flv'))unsupported('H.263 video output is implemented for the raw h263 muxer (.h263, -f h263), MOV (.mov), 3GP (.3gp) and 3G2 (.3g2)');
 let overwrite=false,noOverwrite=false;
 for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;}
 let qscale:number|null=null,bitRate=200000,qmin=2,qmax=31,gopSize=12,maxBFrames=0,flags=0,codecBitexact=false,formatBitexact=false,displayAspect:Rational|null=null,trellis=0,mbd=0,obmc=false,mbInfo=0;
 const retained:Option[]=[],warnings:string[]=[];
 const specifierOf=(name:string)=>{const colon=name.indexOf(':');return colon<0?'':name.slice(colon);};
 const baseOf=(name:string)=>{const colon=name.indexOf(':');return colon<0?name:name.slice(0,colon);};
 for(const option of output.options){
  const base=baseOf(option.name),text=option.value??'';
  if(codecOptionNames.has(option.name)||option.name==='-f')continue;
  if(/^-(?:c|codec):[asdt]/.test(option.name)||['-acodec','-scodec'].includes(option.name))unsupported(`${option.name}: ${label} video outputs carry one video stream here; audio, subtitle and data encoding are not implemented`);
  if(flv&&['-obmc','-mb_info','-flvflags'].includes(baseOf(option.name)))unsupported(`${option.name} is not implemented for FLV1 video outputs (obmc and mb_info are h263 encoder options; the default flvflags are implemented)`);
  if(option.name==='-bitexact'){codecBitexact=true;formatBitexact=true;continue;}
  if(option.name==='-fflags'){const value=parseAvOptionFlags(text,{flush_packets:1,ignidx:2,genpts:4,nofillin:16,noparse:32,igndts:8,discardcorrupt:256,sortdts:65536,fastseek:524288,bitexact:1024,shortest:1048576,autobsf:2097152,default:2097152,max:2147483647,min:-2147483648,none:0,all:-1},2097152,profile,{syntax:'Invalid fflags expression',range:'Invalid fflags value'});if(value&~(1024|2097152))unsupported(`Only the bitexact and autobsf format flags are implemented for ${label} video outputs`);formatBitexact=(value&1024)!==0;continue;}
  if(option.name==='-aspect'){displayAspect=parseVideoDisplayAspect(text,profile);continue;}
  if(option.name==='-b'||option.name==='-vb'){bitRate=parseAvOptionInt(text,{default:200000,max:9223372036854775807,min:0,none:0,all:-1},0,9223372036854775807,profile,'b');continue;}
  const codecLevel=['-q','-qscale','-b','-g','-bf','-qmin','-qmax','-flags','-trellis','-mbd','-obmc','-mb_info','-threads','-thread_type'].includes(base);
  if(codecLevel){
   const spec=specifierOf(option.name);
   if(!videoSpecifiers.includes(spec)){
    let applies=false;try{applies=videoOptionMatches(option.name);}catch{unsupported(`Unsupported stream specifier in ${option.name}`);}
    if(applies)unsupported(`Unsupported stream specifier in ${option.name}`);
    continue;
   }
   switch(base){
    case '-q':case '-qscale':qscale=parseQscale(option.name.slice(1),text);break;
    case '-b':bitRate=parseAvOptionInt(text,{default:200000,max:9223372036854775807,min:0,none:0,all:-1},0,9223372036854775807,profile,'b');break;
    case '-g':gopSize=parseAvOptionInt(text,{default:12,max:2147483647,min:-2147483648,none:0,all:-1},-2147483648,2147483647,profile,'g');break;
    case '-bf':maxBFrames=parseAvOptionInt(text,{default:0,max:2147483647,min:-1,none:0,all:-1},-1,2147483647,profile,'bf');break;
    case '-qmin':qmin=parseAvOptionInt(text,{default:2,max:69,min:-1,none:0,all:-1},-1,69,profile,'qmin');break;
    case '-qmax':qmax=parseAvOptionInt(text,{default:31,max:1024,min:-1,none:0,all:-1},-1,1024,profile,'qmax');break;
    case '-flags':flags=parseAvOptionFlags(text,codecFlags,flags,profile,{syntax:`Unable to parse "flags" option value "${text}"`,range:'Invalid flags value'});break;
    case '-trellis':trellis=parseAvOptionInt(text,{default:0,max:2147483647,min:-2147483648,none:0,all:-1},-2147483648,2147483647,profile,'trellis');break;
    case '-mbd':mbd=parseAvOptionInt(text,{simple:0,bits:1,rd:2,default:0,max:2,min:0,none:0,all:-1},0,2,profile,'mbd');break;
    case '-obmc':obmc=parseBoolean('obmc',text);break;
    case '-mb_info':mbInfo=parseAvOptionInt(text,{default:0,max:2147483647,min:0,none:0,all:-1},0,2147483647,profile,'mb_info');break;
    // The h263 encoder has no threading capability: the thread options are validated and have no effect.
    case '-threads':parseVideoThreadCount(text,profile,'encoder');break;
    case '-thread_type':parseVideoThreadType(text,profile);break;
   }
   continue;
  }
  if(refusedOptions.has(base))unsupported(`${option.name} is not implemented for the ${codec} encoder and its outputs (the default rate control, GOP, motion estimation and muxer settings are)`);
  if(passthrough.test(option.name)){
   if(baseOf(option.name)==='-pix_fmt'){
    if(option.name!=='-pix_fmt'&&!videoSpecifiers.includes(specifierOf(option.name)))unsupported(`Unsupported stream specifier in ${option.name}`);
    if(text!=='yuv420p')unsupported(`The ${codec} encoder with -pix_fmt ${text} is not implemented (it takes yuv420p only)`);
   }
   retained.push({...option});continue;
  }
  unsupported(`Unsupported output option for ${codec} encoding: ${option.name}`);
 }
 // ff_mpv_encode_init checks that precede the picture-size checks, in their order (avcodec_open2 fails with EINVAL, 234).
 if(maxBFrames>16){warnings.push('Too many B-frames requested, maximum is 16.');maxBFrames=16;}
 else if(maxBFrames<0)invalid('max b frames must be 0 or positive for mpegvideo based encoders');
 if(maxBFrames>0)invalid('B-frames not supported by codec');
 if(obmc&&mbd!==0)invalid('OBMC is only supported with simple mb decision');
 if(flags&codecFlags.qpel)invalid('qpel not supported by codec');
 if(gopSize>600){warnings.push(`keyframe interval too large!, reducing it from ${gopSize} to 600`);gopSize=600;}
 // Features the encoder implements natively but this port does not (refused once the Native checks passed).
 let refusal:string|null=null;
 const refuse=(condition:boolean,message:string)=>{if(condition&&refusal===null)refusal=message;};
 refuse(obmc,'H.263 overlapped block motion compensation (-obmc 1, Annex F advanced prediction) is not implemented');
 refuse(mbInfo!==0,'H.263 macroblock info side data (-mb_info) is not implemented');
 refuse((flags&codecFlags.mv4)!==0,`${label} four-vector macroblocks (-flags +mv4) are not implemented`);
 refuse((flags&(codecFlags.pass1|codecFlags.pass2))!==0,`Two-pass ${label} encoding (-flags +pass1/+pass2, -pass) is not implemented`);
 refuse((flags&~(codecFlags.bitexact|codecFlags.qscale|codecFlags.aic|codecFlags.global_header|codecFlags.mv4|codecFlags.pass1|codecFlags.pass2|codecFlags.ildct|codecFlags.ilme|codecFlags.cgop|codecFlags.low_delay))!==0,`Only the bitexact, aic (no effect on ${codec}) and global_header codec flags are implemented for ${label} video encoding`);
 refuse(trellis!==0,`Trellis quantization (-trellis) is not implemented for ${label} video encoding`);
 refuse(mbd!==0,`Macroblock decisions other than simple (-mbd bits/rd) are not implemented for ${label} video encoding`);
 refuse(qmax>31,`-qmax above 31 is not implemented for ${label} video encoding (the quantizer tables stop at qscale 31)`);
 if(flags&codecFlags.bitexact)codecBitexact=true;
 let globalQuality:number|null=null;
 if(qscale!==null&&qscale>=0){
  // ffmpeg_mux_init.c sets AV_CODEC_FLAG_QSCALE and global_quality only for qscale >= 0; a negative value is ignored.
  globalQuality=Math.trunc(118*qscale);
  if(!Number.isSafeInteger(globalQuality)||globalQuality>2147483647)unsupported('-q:v values beyond the int range are not implemented');
 }else if(flags&codecFlags.qscale){
  // ff_mpv_encode_init takes fixed_qscale from AV_CODEC_FLAG_QSCALE alone: with -flags +qscale and no usable -q:v every
  // picture uses frame->quality = global_quality = 0 (qscale clipped to qmin) and encode_picture skips its I-picture qscale 3 lift.
  globalQuality=0;
 }
 retained.push({name:'-f',value:'rawvideo'},{name:'-c:v',value:'rawvideo'});
 const request:H263VideoRequest=Object.freeze({url:output.url,codec,muxer:muxer as H263Muxer|FailingMuxer,globalQuality,bitRate,qmin,qmax,gopSize,flags,refusal,codecBitexact,formatBitexact,displayAspect,overwrite,noOverwrite,warnings:Object.freeze(warnings)});
 return Object.freeze({command:{global:command.global,inputs:command.inputs,outputs:[{url:output.url,options:retained}]},request});
}
/**
 * The ff_mpv_encode_init failures that follow the flag checks prepareH263VideoOutput made, in their order: the size limits,
 * interlacing, closed GOP (AVERROR_PATCHWELCOME, 176), low delay, qmin/qmax and the H.263 picture size.
 */
export function h263OpenError(request:Pick<H263VideoRequest,'flags'|'qmin'|'qmax'>&{readonly codec?:'h263'|'flv'},width:number,height:number):{readonly message:string;readonly status:number}|null{
 const flv=request.codec==='flv',sizeError=flv?null:h263SizeError(width,height);
 // The flv encoder's 16-bit limit sits where the H.263 size limits are; FLV1 has no picture size codes to check.
 const flvError=flv?flvSizeError(width,height):null;
 if(flvError)return {message:flvError,status:234};
 if(sizeError&&(width>2048||height>1152||(width&3)||(height&3)))return {message:sizeError,status:234};
 if(request.flags&(codecFlags.ildct|codecFlags.ilme))return {message:'interlacing not supported by codec',status:234};
 // scenechange_threshold stays 0 (sc_threshold is not implemented), so a closed GOP always fails.
 if(request.flags&codecFlags.cgop)return {message:'closed gop with scene change detection are not supported yet, set threshold to 1000000000',status:176};
 if(request.flags&codecFlags.low_delay)return {message:"low delay forcing is only available for mpeg2, set strict_std_compliance to 'unofficial' or lower in order to allow it",status:234};
 if(request.qmin>request.qmax||request.qmin<=0)return {message:'qmin and or qmax are invalid, they must be 0 < min <= max',status:234};
 if(sizeError)return {message:sizeError,status:234};
 return null;
}
/** The stream the backend describes when it starts writing. */
export interface H263VideoStream {
 readonly width:number;readonly height:number;readonly pixelFormat:string;
 /** The encoder frame rate (the output filter's rate); the encoder time base is its inverse. */
 readonly frameRate:Rational;
 /** The frame sample aspect ratio (0/1 when unknown). */
 readonly sampleAspectRatio:Rational;
 readonly arithmetic:PixelArithmetic;
}
/** avformat_write_header's refusal of an H.263 stream by the muxers that have no tag for it, or take only their own codec. */
function muxerFailure(muxer:H263VideoRequest['muxer']):string|null{
 if(muxer==='mp4'||muxer==='ipod'||muxer==='psp')return 'Could not find tag for codec h263 in stream #0, codec not currently supported in container';
 if(muxer==='m4v')return 'm4v muxer supports only codec mpeg4 for type video';
 if(muxer==='mpeg1video'||muxer==='mpeg2video')return `${muxer} muxer supports only codec ${muxer} for type video`;
 return null;
}
/**
 * Encodes the backend's tightly packed yuv420p frames (pts in packet.timeBase) and writes the claimed output. The encoder is
 * created, and every refusal found, before the output is opened.
 */
export async function writeH263Video(context:BackendContext,request:H263VideoRequest,stream:H263VideoStream,frames:AsyncIterable<MediaPacket>):Promise<readonly string[]>{
 const {signal,budget}=context;
 const flv=request.codec==='flv';
 if(stream.pixelFormat!=='yuv420p')unsupported(`The ${request.codec} encoder received ${stream.pixelFormat} frames; only yuv420p is implemented`);
 const openError=h263OpenError(request,stream.width,stream.height);
 if(openError)invalid(openError.message,openError.status);
 if(request.refusal)unsupported(request.refusal);
 if(stream.arithmetic==='x86_64')unsupported(`The ${request.codec} encoder on the linux-x64 profile is not implemented: its SSE2 forward DCT, quantizer and IDCT are not ported (use -cpuflags 0 for the C path)`);
 const rate=stream.frameRate;
 if(rate.num<=0n||rate.den<=0n)unsupported(`The ${request.codec} encoder needs a known frame rate`);
 if(rate.num>2147483647n||rate.den>2147483647n)unsupported(`${rate.num}/${rate.den} fps is beyond the int time base of the encoder`);
 const sar=request.displayAspect?videoSampleAspect(request.displayAspect,stream.width,stream.height):videoSampleAspect(undefined,stream.width,stream.height,false,stream.sampleAspectRatio);
 const timeBase={num:Number(rate.den),den:Number(rate.num)};
 const bitRateTolerance=request.globalQuality===null&&request.bitRate*timeBase.num/timeBase.den>4000000?Math.min(2147483647,Math.floor(request.bitRate*timeBase.num/timeBase.den*5)):4000000;
 const maxPacketBytes=Math.min(budget.maxBufferBytes*64,2147483647);
 let encoder:H263VideoEncoder;
 try{
  const encoderOptions={width:stream.width,height:stream.height,timeBase,frameRate:{num:Number(rate.num),den:Number(rate.den)},sampleAspectRatio:{num:Number(sar.num),den:Number(sar.den)},
   bitRate:request.bitRate,bitRateTolerance,globalQuality:request.globalQuality,qmin:request.qmin,qmax:request.qmax,gopSize:request.gopSize,dsp:stream.arithmetic==='scalar'?'c' as const:'neon' as const};
  encoder=flv?new FlvVideoEncoder(encoderOptions,{maxPacketBytes}):new H263VideoEncoder(encoderOptions,{maxPacketBytes});
 }catch(error){if(error instanceof H263EncoderError)invalid(error.message,error.exitCode);throw error;}
 const failure=muxerFailure(request.muxer);
 if(failure)invalid(failure);
 const coded=encoder.sampleAspectRatio,streamSar:Rational={num:BigInt(coded.num),den:BigInt(coded.den)};
 // Resident pictures: the input copy, the reference and the current reconstruction.
 const picture=H263VideoEncoder.pictureBytes(stream.width,stream.height),resident=picture*4+maxPacketBytes/16;
 if(resident>budget.maxResidentBytes)throw new ExecutionError('resource-budget',`${request.codec} encoder pictures exceed the configured payload budget`);
 for(const warning of request.warnings)context.reportDiagnostic?.({code:'encoder-warning',message:warning});
 const width=stream.width,height=stream.height,cw=(width+1)>>1,ch=(height+1)>>1,frameBytes=width*height+2*cw*ch;
 const encoderBase={num:BigInt(timeBase.num),den:BigInt(timeBase.den)};
 async function* packets():AsyncGenerator<H263Packet>{
  try{
   for await(const frame of frames){
    signal.throwIfAborted();
    if(frame.data.length!==frameBytes)throw new ExecutionError('invalid-data',`Unexpected ${request.codec} input frame size`);
    const pts=Number(rescaleQRounding(frame.pts!,frame.timeBase,encoderBase,AV_ROUND_NEAR_INF));
    const data=frame.data,planes:[Uint8Array,Uint8Array,Uint8Array]=[data.subarray(0,width*height),data.subarray(width*height,width*height+cw*ch),data.subarray(width*height+cw*ch)];
    const packet=encoder.encode({planes,linesizes:[width,cw,cw],pts},signal);
    if(packet)yield packet;
   }
   for(;;){signal.throwIfAborted();const packet=encoder.encode(null,signal);if(!packet)break;yield packet;}
  }catch(error){if(error instanceof H263EncoderError)invalid(error.message,error.exitCode);throw error;}
 }
 const maxWriteBytes=Math.max(4096,budget.maxBufferBytes);
 if(request.muxer==='flv'){
  // flvenc.c backfills duration and filesize in the trailer: the packets are held within the resident budget first.
  const held:H263Packet[]=[];let bytes=0;
  for await(const packet of packets()){bytes+=packet.data.length+64;if(bytes>budget.maxResidentBytes)throw new ExecutionError('resource-budget','FLV1 output exceeds the configured resident budget (flv_write_trailer backfills the header)');held.push(packet);}
  if(!held.length)unsupported('FLV1 output without any encoded packet is not implemented');
  // mux_fixup_ts: av_packet_rescale_ts from the encoder time base to the muxer's 1/1000 (each packet lasts one frame).
  const ms:Rational={num:1n,den:1000n},duration=rescaleQRounding(1n,encoderBase,ms,AV_ROUND_NEAR_INF);
  const ordered:FlvOrderedPacket[]=held.map(packet=>{const ts=rescaleQRounding(BigInt(packet.pts),encoderBase,ms,AV_ROUND_NEAR_INF);return {stream:0,pts:ts,dts:ts,duration,key:packet.key,size:packet.data.length,read:()=>packet.data};});
  for(let i=1;i<ordered.length;i++)if(ordered[i]!.dts<=ordered[i-1]!.dts)unsupported('FLV1 output whose millisecond timestamps collide (frame rates above 1000 fps) is not implemented');
  const muxStream:FlvMuxStream={kind:'video',codec:'flv1',extradata:null,bitRate:BigInt(request.bitRate),width,height,avgFrameRate:{num:rate.num,den:rate.den}};
  // The CLI's metadata copy leaves only mux.c's "encoder" tag, which AVFMT_FLAG_BITEXACT removes.
  const metadata=request.formatBitexact?[]:[{key:'encoder',value:FLV_LAVF_IDENT}];
  return writeFlv(context,{output:{url:request.url,options:[]},overwrite:request.overwrite,noOverwrite:request.noOverwrite,flags:{noSequenceEnd:false,noMetadata:false,noDurationFilesize:false}},[muxStream],metadata,()=>Promise.resolve(ordered));
 }
 if(request.muxer==='mov'||request.muxer==='3gp'||request.muxer==='3g2'){
  // The MOV family plans its index from every packet: those are held within the resident budget first.
  const held:H263Packet[]=[];let bytes=0;
  for await(const packet of packets()){bytes+=packet.data.length+64;if(bytes>budget.maxResidentBytes)throw new ExecutionError('resource-budget',`H.263 ${request.muxer} output exceeds the configured resident budget (its index needs every packet)`);held.push(packet);}
  if(!held.length)unsupported('H.263 MOV-family output without any encoded packet is not implemented');
  // mov_init: the track timescale is the stream time base doubled up to at least 10000.
  let timescale=encoderBase.den;while(timescale<10000n)timescale*=2n;
  const scale=timescale/encoderBase.den*encoderBase.num;
  let position=44n;
  const samples:Mp4MuxSample[]=held.map((packet,i)=>{
   const dts=BigInt(packet.dts)*scale,next=held[i+1],duration=next?BigInt(next.dts)*scale-dts:scale;
   const sample={size:packet.data.length,position,pts:BigInt(packet.pts)*scale,dts,duration:Number(duration),flags:packet.key?1:0};position+=BigInt(packet.data.length);return sample;
  });
  const last=samples.at(-1)!,end=last.dts+BigInt(last.duration);
  // mov_get_codec_tag: 'h263' in MOV (codec_movvideo_tags), 's263' in 3GP/3G2 (codec_3gp_tags).
  const tag=request.muxer==='mov'?'h263':'s263';
  const info:Mp4TrackInfo={index:0,id:1,type:'video',codecTag:tag,width,height,timeBase:{num:1n,den:timescale},duration:end,sampleCount:BigInt(samples.length),sampleEntry:new Uint8Array(0)};
  const track:Mp4MuxTrack={sourceTimeBase:encoderBase,info,samples,presentationEnd:end,editEnd:end};
  const encoderTag=request.codecBitexact||request.formatBitexact?'Lavc h263':'Lavc63.1.102 h263';
  const compressor=Uint8Array.from(encoderTag,c=>c.charCodeAt(0)),reduced=streamSar.num>0n&&streamSar.den>0n?reduceBoundedRational(streamSar.num,streamSar.den):null;
  // ffmpeg_enc.c marks the progressive frames' encoder AV_FIELD_PROGRESSIVE, which mov_write_fiel_tag writes for H.263.
  const muxStream:MovVariantStream={codec:'h263',tag,extradata:new Uint8Array(0),bitRate:BigInt(request.bitRate),width,height,compressorName:compressor,fieldOrder:1,...(reduced?{sampleAspectRatio:{num:Number(reduced.num),den:Number(reduced.den)},streamSampleAspectRatio:{num:Number(reduced.num),den:Number(reduced.den)}}:{})};
  const muxOptions={mode:request.muxer,bitexact:request.formatBitexact,maxMetadataBytes:Math.max(65536,Math.floor(budget.maxResidentBytes/8))};
  try{buildMovVariant([track],[muxStream],muxOptions);}catch(error){if(error instanceof Mp4Error)unsupported(error.message);throw error;}
  await assertOutputPolicy(context,request.url,request.overwrite,request.noOverwrite);
  const group=await openOutputGroup(context.filesystem,[request.url],request.overwrite,signal);
  async function* media():AsyncIterable<MediaPacket>{for(const packet of held)yield {streamIndex:0,data:packet.data,pts:BigInt(packet.pts),dts:BigInt(packet.dts),duration:1n,timeBase:encoderBase,flags:packet.key?1:0};}
  try{await muxMovVariant(group.writers[0]!,[track],[muxStream],media(),{...muxOptions,maxPacketBytes:Math.max(1,maxPacketBytes),maxWriteBytes,signal});await group.commit();return [request.url];}
  catch(error){if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('h263 output cleanup failed',group.effects(),error,[cleanup]);}throw error;}
 }
 await assertOutputPolicy(context,request.url,request.overwrite,request.noOverwrite);
 const group=await openOutputGroup(context.filesystem,[request.url],request.overwrite,signal),writer=group.writers[0]!;
 try{
  // ff_raw_write_packet: the packets back to back.
  for await(const packet of packets()){
   for(let at=0;at<packet.data.length;at+=maxWriteBytes){signal.throwIfAborted();await writer.write(packet.data.subarray(at,at+maxWriteBytes));}
  }
  signal.throwIfAborted();await writer.commit();
  await group.commit();return [request.url];
 }catch(error){
  if(error instanceof OutputGroupError)throw error;
  try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('h263 output cleanup failed',group.effects(),error,[cleanup]);}
  throw error;
 }
}
