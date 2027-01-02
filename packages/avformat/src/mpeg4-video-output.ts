// SPDX-License-Identifier: LGPL-2.1-or-later
// MPEG-4 Part 2 video output for the lavfi video-source and declared rawvideo backends: encoder selection (-c:v mpeg4, or
// the mpeg4 default video codec of the m4v, avi, mp4, mov and matroska muxers of the reference build, which has no
// libx264), the mpeg4 encoder AVOptions of fftools/ffmpeg_mux_init.c, libavcodec/options_table.h and
// libavcodec/mpeg4videoenc.c (data_partitioning, alternate_scan, mpeg_quant), the ff_mpv_encode_init refusals with their
// messages, the framerate_clip of fftools/ffmpeg_filter.c, the AV_CODEC_FLAG_GLOBAL_HEADER ffmpeg sets for muxers with
// AVFMT_GLOBALHEADER, and the outputs: the raw m4v muxer of libavformat/rawenc.c (FF_OFMT_FLAG_ONLY_DEFAULT_CODECS), the
// avi muxer (FMP4, avienc.c/riffenc.c), the MOV family (mp4v sample entry with esds, movenc.c) and the matroska muxer
// (V_MPEG4/ISO/ASP with the VOL headers as CodecPrivate). See ../NOTICE-MPEG4-ENCODER.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {ExpressionNumericProfile,MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {rescaleQRounding,AV_ROUND_NEAR_INF,reduceBoundedRational} from '@edge-ffmpeg/avutil';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {Mpeg4EncoderError,Mpeg4VideoEncoder} from '@edge-ffmpeg/avcodec';
import type {Mpeg4Packet} from '@edge-ffmpeg/avcodec';
import {AviError,aviFourcc,createMatroskaClock,ffmpegReferenceMuxerSoftware,muxAviVideoPackets,muxMatroska,muxMovVariant,buildMovVariant,Mp4Error} from '@edge-ffmpeg/containers';
import type {AviVideoStream,MovVariantStream,Mp4MuxSample,Mp4MuxTrack,Mp4TrackInfo} from '@edge-ffmpeg/containers';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {parseAvOptionFlags,parseAvOptionInt,parseVideoThreadCount,parseVideoThreadType} from './video-codec-options.js';
import {parseVideoDisplayAspect,videoSampleAspect} from './video-output/aspect.js';
import {videoOptionMatches} from './video-output/stream-option.js';
import {parseBoolean} from './image2-output.js';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {requireMatroskaBitexact} from './matroska-output.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const invalid=(message:string,exitCode=234):never=>{throw new ExecutionError('invalid-arguments',message,{exitCode});};
const formatOf=(file:{readonly options:readonly Option[]})=>file.options.filter(option=>option.name==='-f').at(-1)?.value??null;
/** The muxers this route writes MPEG-4 video into. */
export type Mpeg4Muxer='m4v'|'avi'|'mp4'|'mov'|'ipod'|'matroska';
/** What an MPEG-4 video output carries past the rawvideo rewrite. */
export interface Mpeg4VideoRequest {
 /** The raw MPEG-1/2 muxers are carried so that their codec refusal follows the encoder open, as in ffmpeg. */
 readonly url:string;readonly codec:'mpeg4';readonly muxer:Mpeg4Muxer|'mpeg1video'|'mpeg2video'|'h263';
 /** global_quality (FF_QP2LAMBDA * -q:v, truncated), or null for the default rate control. */
 readonly globalQuality:number|null;
 readonly bitRate:number;readonly qmin:number;readonly qmax:number;readonly gopSize:number;readonly maxBFrames:0;
 /** -threads (0 is auto) and -thread_type. */
 readonly threads:number;readonly threadType:number;
 /** AV_CODEC_FLAG_AC_PRED (-flags +aic). */
 readonly acPred:boolean;
 /** AV_CODEC_FLAG_GLOBAL_HEADER, explicit or set by ffmpeg for the AVFMT_GLOBALHEADER muxers (mp4, mov, ipod, matroska). */
 readonly globalHeader:boolean;
 /** AV_CODEC_FLAG_BITEXACT (-bitexact or -flags +bitexact) and AVFMT_FLAG_BITEXACT (-bitexact or -fflags +bitexact). */
 readonly codecBitexact:boolean;readonly formatBitexact:boolean;
 /** -aspect as the reduced display ratio. */
 readonly displayAspect:Rational|null;
 readonly overwrite:boolean;readonly noOverwrite:boolean;
 readonly warnings:readonly string[];
}
const codecOptionNames=new Set(['-c','-codec','-c:v','-codec:v','-c:v:0','-codec:v:0','-c:0','-codec:0','-vcodec']);
const videoSpecifiers=['',':v',':v:0',':0'];
/**
 * The muxer av_guess_format resolves for -f or the file name. A .m4v name selects the ipod muxer (registered before m4v, same
 * score), whose default video codec is h264; only -f m4v selects the raw muxer.
 */
export function mpeg4OutputMuxer(file:ParsedCommand['outputs'][number]):Mpeg4Muxer|'mpeg1video'|'mpeg2video'|'h263'|'other'{
 const format=formatOf(file);
 if(format!==null)return format==='m4v'||format==='avi'||format==='mp4'||format==='mov'||format==='ipod'||format==='matroska'||format==='mpeg1video'||format==='mpeg2video'||format==='h263'?format:'other';
 if(/\.m4v$/i.test(file.url))return 'ipod';
 if(/\.avi$/i.test(file.url))return 'avi';
 if(/\.mp4$/i.test(file.url))return 'mp4';
 if(/\.mov$/i.test(file.url))return 'mov';
 if(/\.mkv$/i.test(file.url))return 'matroska';
 if(/\.m1v$/i.test(file.url))return 'mpeg1video';
 if(/\.m2v$/i.test(file.url))return 'mpeg2video';
 if(/\.h263$/i.test(file.url))return 'h263';
 return 'other';
}
/** Whether this output is an MPEG-4 encode: -c:v mpeg4, or no video codec and a muxer whose default video codec is mpeg4. */
export function wantsMpeg4Video(command:ParsedCommand):boolean{
 if(command.outputs.length!==1)return false;
 const output=command.outputs[0]!,codec=output.options.filter(option=>codecOptionNames.has(option.name)).at(-1)?.value??null,muxer=mpeg4OutputMuxer(output);
 return codec==='mpeg4'||codec===null&&(muxer==='m4v'||muxer==='avi'||muxer==='mp4'||muxer==='mov'||muxer==='matroska');
}
/** Options that are passed to the rawvideo backends unchanged. */
const passthrough=/^-(?:t|to|ss|frames|vframes|frames:v|frames:v:0|frames:0|r|fpsmax|fps_mode|vsync|enc_time_base|s|s:v|s:v:0|s:0|vf|filter|filter:v|filter:v:0|filter:0|pix_fmt|pix_fmt:v|pix_fmt:v:0|pix_fmt:0|map|an|sn|dn|vn)$/;
/** mpegvideo and rate-control options whose non-default values are not implemented. */
const refusedOptions=new Set(['-maxrate','-minrate','-bufsize','-rc_init_occupancy','-bt','-pass','-passlogfile','-profile','-level','-slices','-sc_threshold','-me_method','-motion_est','-me_range','-dia_size','-pre_dia_size','-subq','-me_cmp','-me_sub_cmp','-mb_cmp','-ildct_cmp','-precmp','-mepc','-mepre','-preme','-b_strategy','-b_sensitivity','-brd_scale','-bidir_refine','-mv0_threshold','-last_pred','-lmin','-lmax','-mblmin','-mblmax','-qcomp','-qblur','-qdiff','-i_qfactor','-i_qoffset','-b_qfactor','-b_qoffset','-rc_eq','-rc_init_cplx','-rc_buf_aggressivity','-rc_qmod_amp','-rc_qmod_freq','-qsquish','-border_mask','-lumi_mask','-dark_mask','-tcplx_mask','-scplx_mask','-p_mask','-nr','-noise_reduction','-skip_threshold','-skip_factor','-skip_exp','-skip_cmp','-mpv_flags','-luma_elim_threshold','-chroma_elim_threshold','-quantizer_noise_shaping','-error_rate','-ps','-intra_penalty','-color_primaries','-color_trc','-colorspace','-color_range','-chroma_sample_location','-intra_matrix','-inter_matrix','-dct','-idct','-strict','-field_order','-top','-metadata','-force_key_frames','-bits_per_raw_sample','-flags2','-dark_masking','-lumi_masking','-mb_info','-movflags','-brand','-video_track_timescale','-write_btrt','-tag','-tag:v','-vtag','-reserve_index_space','-cluster_size_limit','-cluster_time_limit','-write_crc32','-dash','-live','-default_mode']);
/** AV_CODEC_FLAG_* of the "flags" AVOption unit. */
const codecFlags={unaligned:1,mv4:4,qpel:16,loop:2048,qscale:2,recon_frame:64,copy_opaque:128,frame_duration:256,pass1:512,pass2:1024,gray:8192,psnr:32768,ildct:262144,low_delay:524288,global_header:4194304,bitexact:8388608,aic:16777216,ilme:536870912,cgop:2147483648,output_corrupt:8,default:0,max:4294967295,min:0,none:0,all:-1};
/** parse_number(OPT_TYPE_DOUBLE) for -q: plain decimal numbers; other av_strtod spellings are refused. */
function parseQscale(name:string,text:string):number{
 if(/^[ \t\n\v\f\r]*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text))return Number(text.trim());
 if(/^[ \t\n\v\f\r]*[+-]?(?:\d|\.\d|0[xX]|inf|nan)/i.test(text))return unsupported(`-${name} values with av_strtod suffixes, hexadecimal or non-finite spellings are not implemented`);
 return invalid(`Expected number for ${name} but found: ${text}`);
}
/**
 * Validates the mpeg4 encoder options of a one-output command that wantsMpeg4Video selected (with a lavfi or rawvideo input)
 * and rewrites the output to the rawvideo muxer the backends understand.
 */
export function prepareMpeg4VideoOutput(command:ParsedCommand,profile:ExpressionNumericProfile):{readonly command:ParsedCommand;readonly request:Mpeg4VideoRequest}{
 const output=command.outputs[0]!,muxer=mpeg4OutputMuxer(output);
 if(muxer==='other')unsupported('MPEG-4 video output is implemented for the raw m4v muxer (-f m4v), AVI (.avi), MP4 (.mp4), MOV (.mov), the ipod muxer (.m4v) and Matroska (.mkv)');
 let overwrite=false,noOverwrite=false;
 for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;}
 let qscale:number|null=null,bitRate=200000,qmin=2,qmax=31,gopSize=12,maxBFrames=0,threads=0,threadType=3,flags=0,codecBitexact=false,formatBitexact=false,displayAspect:Rational|null=null,trellis=0,mbd=0,mpegQuant=0,dataPartitioning=false,alternateScan=false;
 const retained:Option[]=[],warnings:string[]=[];
 const specifierOf=(name:string)=>{const colon=name.indexOf(':');return colon<0?'':name.slice(colon);};
 const baseOf=(name:string)=>{const colon=name.indexOf(':');return colon<0?name:name.slice(0,colon);};
 for(const option of output.options){
  const base=baseOf(option.name),text=option.value??'';
  if(codecOptionNames.has(option.name)||option.name==='-f')continue;
  if(/^-(?:c|codec):[asdt]/.test(option.name)||['-acodec','-scodec'].includes(option.name))unsupported(`${option.name}: MPEG-4 video outputs carry one video stream here; audio, subtitle and data encoding are not implemented`);
  if(option.name==='-bitexact'){codecBitexact=true;formatBitexact=true;continue;}
  if(option.name==='-fflags'){const value=parseAvOptionFlags(text,{flush_packets:1,ignidx:2,genpts:4,nofillin:16,noparse:32,igndts:8,discardcorrupt:256,sortdts:65536,fastseek:524288,bitexact:1024,shortest:1048576,autobsf:2097152,default:2097152,max:2147483647,min:-2147483648,none:0,all:-1},2097152,profile,{syntax:'Invalid fflags expression',range:'Invalid fflags value'});if(value&~(1024|2097152))unsupported('Only the bitexact and autobsf format flags are implemented for MPEG-4 video outputs');formatBitexact=(value&1024)!==0;continue;}
  if(option.name==='-aspect'){displayAspect=parseVideoDisplayAspect(text,profile);continue;}
  if(option.name==='-b'||option.name==='-vb'){bitRate=parseAvOptionInt(text,{default:200000,max:9223372036854775807,min:0,none:0,all:-1},0,9223372036854775807,profile,'b');continue;}
  const codecLevel=['-q','-qscale','-b','-g','-bf','-qmin','-qmax','-flags','-trellis','-mbd','-mpeg_quant','-data_partitioning','-alternate_scan','-threads','-thread_type'].includes(base);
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
    case '-mpeg_quant':mpegQuant=parseAvOptionInt(text,{default:0,max:1,min:0,none:0,all:-1},0,1,profile,'mpeg_quant');break;
    case '-data_partitioning':dataPartitioning=parseBoolean('data_partitioning',text);break;
    case '-alternate_scan':alternateScan=parseBoolean('alternate_scan',text);break;
    case '-threads':threads=parseVideoThreadCount(text,profile,'encoder');break;
    case '-thread_type':threadType=parseVideoThreadType(text,profile);break;
   }
   continue;
  }
  if(refusedOptions.has(base))unsupported(`${option.name} is not implemented for the mpeg4 encoder and its outputs (the default rate control, GOP, motion estimation and muxer settings are)`);
  if(passthrough.test(option.name)){
   if(baseOf(option.name)==='-pix_fmt'){
    if(option.name!=='-pix_fmt'&&!videoSpecifiers.includes(specifierOf(option.name)))unsupported(`Unsupported stream specifier in ${option.name}`);
    if(text!=='yuv420p')unsupported(`The mpeg4 encoder with -pix_fmt ${text} is not implemented (it takes yuv420p only)`);
   }
   retained.push({...option});continue;
  }
  unsupported(`Unsupported output option for mpeg4 encoding: ${option.name}`);
 }
 // ff_mpv_encode_init refusals in their order (avcodec_open2 fails: EINVAL exits 234, AVERROR_PATCHWELCOME 176).
 if(maxBFrames>16){warnings.push('Too many B-frames requested, maximum is 16.');maxBFrames=16;}
 else if(maxBFrames<0)invalid('max b frames must be 0 or positive for mpegvideo based encoders');
 // scenechange_threshold stays 0 (sc_threshold is not implemented), so a closed GOP always fails.
 if(flags&codecFlags.cgop)invalid('closed gop with scene change detection are not supported yet, set threshold to 1000000000',176);
 if(flags&codecFlags.low_delay)invalid("low delay forcing is only available for mpeg2, set strict_std_compliance to 'unofficial' or lower in order to allow it");
 if(qmin>qmax||qmin<=0)invalid('qmin and or qmax are invalid, they must be 0 < min <= max');
 if(gopSize>600){warnings.push(`keyframe interval too large!, reducing it from ${gopSize} to 600`);gopSize=600;}
 // Features the encoder implements natively but this port does not.
 if(maxBFrames>0)unsupported('MPEG-4 B-frames (-bf above 0) are not implemented (only I and P frames)');
 if(flags&codecFlags.mv4)unsupported('MPEG-4 four-vector macroblocks (-flags +mv4) are not implemented');
 if(flags&codecFlags.qpel)unsupported('MPEG-4 quarter-pel motion compensation (-flags +qpel) is not implemented');
 if(flags&(codecFlags.ildct|codecFlags.ilme))unsupported('Interlaced MPEG-4 encoding (-flags +ildct/+ilme) is not implemented');
 if(flags&(codecFlags.pass1|codecFlags.pass2))unsupported('Two-pass MPEG-4 encoding (-flags +pass1/+pass2, -pass) is not implemented');
 if(flags&~(codecFlags.bitexact|codecFlags.qscale|codecFlags.aic|codecFlags.global_header))unsupported('Only the bitexact, aic and global_header codec flags are implemented for MPEG-4 video encoding');
 if(flags&codecFlags.bitexact)codecBitexact=true;
 if(trellis!==0)unsupported('Trellis quantization (-trellis) is not implemented for MPEG-4 video encoding');
 if(mbd!==0)unsupported('Macroblock decisions other than simple (-mbd bits/rd) are not implemented for MPEG-4 video encoding');
 if(mpegQuant)unsupported('The MPEG quantizer (-mpeg_quant 1) is not implemented for MPEG-4 video encoding (only the H.263 quantizer)');
 if(dataPartitioning)unsupported('MPEG-4 data partitioning (-data_partitioning 1) is not implemented');
 if(alternateScan)unsupported('The MPEG-4 alternate scan (-alternate_scan 1, which also makes the sequence interlaced) is not implemented');
 if(qmax>31)unsupported('-qmax above 31 is not implemented for MPEG-4 video encoding (the quantizer tables stop at qscale 31)');
 const explicitGlobalHeader=(flags&codecFlags.global_header)!==0;
 if(explicitGlobalHeader&&muxer==='avi')unsupported('-flags +global_header with AVI output (the VOL headers in the strf extradata) is not implemented');
 let globalQuality:number|null=null;
 if(qscale!==null){
  // ffmpeg_mux_init.c sets AV_CODEC_FLAG_QSCALE and global_quality only for qscale >= 0; a negative value is ignored.
  if(qscale>=0){
   globalQuality=Math.trunc(118*qscale);
   if(!Number.isSafeInteger(globalQuality)||globalQuality>2147483647)unsupported('-q:v values beyond the int range are not implemented');
  }
 }
 // ff_mpv_encode_init takes fixed_qscale from AV_CODEC_FLAG_QSCALE alone: with -flags +qscale and no usable -q:v every
 // picture uses frame->quality = global_quality = 0 (qscale clipped to qmin) and encode_picture skips its I-picture qscale 3 lift.
 if(globalQuality===null&&(flags&codecFlags.qscale))globalQuality=0;
 if(muxer==='matroska')requireMatroskaBitexact(formatBitexact);
 retained.push({name:'-f',value:'rawvideo'},{name:'-c:v',value:'rawvideo'});
 const globalHeader=explicitGlobalHeader||muxer==='mp4'||muxer==='mov'||muxer==='ipod'||muxer==='matroska';
 const request:Mpeg4VideoRequest=Object.freeze({url:output.url,codec:'mpeg4',muxer:muxer as Mpeg4Muxer|'mpeg1video'|'mpeg2video'|'h263',globalQuality,bitRate,qmin,qmax,gopSize,maxBFrames:0,threads,threadType,acPred:(flags&codecFlags.aic)!==0,globalHeader,codecBitexact,formatBitexact,displayAspect,overwrite,noOverwrite,warnings:Object.freeze(warnings)});
 return Object.freeze({command:{global:command.global,inputs:command.inputs,outputs:[{url:output.url,options:retained}]},request});
}
/** The stream the backend describes when it starts writing. */
export interface Mpeg4VideoStream {
 readonly width:number;readonly height:number;readonly pixelFormat:string;
 /** The encoder frame rate (the output filter's rate); the encoder time base is its inverse. */
 readonly frameRate:Rational;
 /** The frame sample aspect ratio (0/1 when unknown). */
 readonly sampleAspectRatio:Rational;
 readonly arithmetic:PixelArithmetic;
 /** The frames' AVColorSpace (2 unspecified; the bars sources negotiate bt470bg, 5). */
 readonly colorspace?:number;
}
/** avcodec thread_count for the slice-threaded encoder: explicit counts, or auto on the reviewed 16-CPU profile. */
function sliceThreads(request:Mpeg4VideoRequest,height:number):number{
 let count=request.threads;
 if(count===1||(request.threadType&2)===0)return 1;
 if(count===0){const cpus=Math.min(16,Math.floor((height+15)/16));count=cpus>1?Math.min(cpus+1,16):1;}
 return count;
}
/**
 * Encodes the backend's tightly packed yuv420p frames (pts in packet.timeBase) and writes the claimed output. The encoder is
 * created, and every refusal found, before the output is opened.
 */
export async function writeMpeg4Video(context:BackendContext,request:Mpeg4VideoRequest,stream:Mpeg4VideoStream,frames:AsyncIterable<MediaPacket>):Promise<readonly string[]>{
 const {signal,budget}=context;
 if(stream.pixelFormat!=='yuv420p')unsupported(`The mpeg4 encoder received ${stream.pixelFormat} frames; only yuv420p is implemented`);
 if(stream.arithmetic==='x86_64')unsupported('The mpeg4 encoder on the linux-x64 profile is not implemented: its SSE2 forward DCT, quantizer and IDCT are not ported (use -cpuflags 0 for the C path)');
 const rate=stream.frameRate;
 if(rate.num<=0n||rate.den<=0n)unsupported('The mpeg4 encoder needs a known frame rate');
 // fftools framerate_clip: the rate is reduced to terms of at most 65535; a changed rate would need the fps conversion.
 const clipped=reduceBoundedRational(rate.num,rate.den,65535n);
 if(clipped.num*rate.den!==rate.num*clipped.den)unsupported(`${rate.num}/${rate.den} fps needs the reduction to 65535 terms ffmpeg applies for mpeg4 (and the frame rate conversion it implies), which is not implemented`);
 const sar=request.displayAspect?videoSampleAspect(request.displayAspect,stream.width,stream.height):videoSampleAspect(undefined,stream.width,stream.height,false,stream.sampleAspectRatio);
 const timeBase={num:Number(clipped.den),den:Number(clipped.num)};
 const bitRateTolerance=request.globalQuality===null&&request.bitRate*timeBase.num/timeBase.den>4000000?Math.min(2147483647,Math.floor(request.bitRate*timeBase.num/timeBase.den*5)):4000000;
 const maxPacketBytes=Math.min(budget.maxBufferBytes*64,2147483647);
 if(request.muxer==='avi'&&(stream.width>65535||stream.height>65535))invalid(`${stream.width}x${stream.height} dimensions are too big`);
 let encoder:Mpeg4VideoEncoder;
 try{
  encoder=new Mpeg4VideoEncoder({width:stream.width,height:stream.height,timeBase,frameRate:{num:Number(clipped.num),den:Number(clipped.den)},sampleAspectRatio:{num:Number(sar.num),den:Number(sar.den)},
   bitRate:request.bitRate,bitRateTolerance,globalQuality:request.globalQuality,qmin:request.qmin,qmax:request.qmax,gopSize:request.gopSize,
   threads:sliceThreads(request,stream.height),bitexact:request.codecBitexact,acPred:request.acPred,globalHeader:request.globalHeader,dsp:stream.arithmetic==='scalar'?'c':'neon'},{maxPacketBytes});
 }catch(error){if(error instanceof Mpeg4EncoderError)invalid(error.message,error.exitCode);throw error;}
 // FF_OFMT_FLAG_ONLY_DEFAULT_CODECS of the raw MPEG-1/2 muxers: avformat_write_header (EINVAL) runs after the encoder opened.
 if(request.muxer==='mpeg1video'||request.muxer==='mpeg2video'||request.muxer==='h263')invalid(`${request.muxer} muxer supports only codec ${request.muxer} for type video`);
 // The muxers receive the encoder's sample aspect ratio, which ff_mpv_encode_init reduced to 255/255.
 const coded=encoder.sampleAspectRatio,streamSar:Rational={num:BigInt(coded.num),den:BigInt(coded.den)};
 // Resident pictures: the input copy, the reference and the current reconstruction.
 const picture=Mpeg4VideoEncoder.pictureBytes(stream.width,stream.height),resident=picture*4+maxPacketBytes/16;
 if(resident>budget.maxResidentBytes)throw new ExecutionError('resource-budget','mpeg4 encoder pictures exceed the configured payload budget');
 for(const warning of request.warnings)context.reportDiagnostic?.({code:'encoder-warning',message:warning});
 const width=stream.width,height=stream.height,cw=(width+1)>>1,ch=(height+1)>>1,frameBytes=width*height+2*cw*ch;
 const encoderBase={num:BigInt(timeBase.num),den:BigInt(timeBase.den)};
 async function* packets():AsyncGenerator<Mpeg4Packet>{
  try{
   for await(const frame of frames){
    signal.throwIfAborted();
    if(frame.data.length!==frameBytes)throw new ExecutionError('invalid-data','Unexpected mpeg4 input frame size');
    const pts=Number(rescaleQRounding(frame.pts!,frame.timeBase,encoderBase,AV_ROUND_NEAR_INF));
    const data=frame.data,planes:[Uint8Array,Uint8Array,Uint8Array]=[data.subarray(0,width*height),data.subarray(width*height,width*height+cw*ch),data.subarray(width*height+cw*ch)];
    const packet=encoder.encode({planes,linesizes:[width,cw,cw],pts},signal);
    if(packet)yield packet;
   }
   for(;;){signal.throwIfAborted();const packet=encoder.encode(null,signal);if(!packet)break;yield packet;}
  }catch(error){if(error instanceof Mpeg4EncoderError)invalid(error.message,error.exitCode);throw error;}
 }
 const encoderTag=request.codecBitexact||request.formatBitexact?'Lavc mpeg4':'Lavc63.1.102 mpeg4';
 const maxWriteBytes=Math.max(4096,budget.maxBufferBytes);
 // The MOV family and AVI plan their index from every packet: those are held within the resident budget first.
 const held:Mpeg4Packet[]=[];
 if(request.muxer==='avi'||request.muxer==='mp4'||request.muxer==='mov'||request.muxer==='ipod'){
  let bytes=0;
  for await(const packet of packets()){bytes+=packet.data.length+64;if(bytes>budget.maxResidentBytes)throw new ExecutionError('resource-budget',`MPEG-4 ${request.muxer} output exceeds the configured resident budget (its index needs every packet)`);held.push(packet);}
 }
 if(request.muxer==='avi'){
  const aviStream:AviVideoStream={type:'video',width,height,codecTag:aviFourcc('FMP4'),bitsPerCodedSample:0,bitRate:BigInt(request.bitRate),timeBase:encoderBase,sampleAspectRatio:streamSar};
  if(encoderBase.den>1000n*encoderBase.num)unsupported('AVI video above 1000 frames per second is not implemented');
  await assertOutputPolicy(context,request.url,request.overwrite,request.noOverwrite);
  const group=await openOutputGroup(context.filesystem,[request.url],request.overwrite,signal),writer=group.writers[0]!;
  try{
   await muxAviVideoPackets(writer,aviStream,null,held.map(packet=>({data:packet.data,dts:BigInt(packet.dts),duration:1n,key:packet.key})),{bitexact:request.formatBitexact,software:ffmpegReferenceMuxerSoftware,durationUs:null,maxWriteBytes,signal});
   await group.commit();return [request.url];
  }catch(error){
   if(error instanceof OutputGroupError)throw error;
   try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('mpeg4 output cleanup failed',group.effects(),error,[cleanup]);}
   if(error instanceof AviError)throw new ExecutionError(error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);
   throw error;
  }
 }
 if(request.muxer==='mp4'||request.muxer==='mov'||request.muxer==='ipod'){
  if(width>65535||height>65535)invalid(`Resolution ${width}x${height} too large for mov/mp4`);
  // mov_init: the track timescale is the stream time base doubled up to at least 10000.
  let timescale=encoderBase.den;while(timescale<10000n)timescale*=2n;
  const scale=timescale/encoderBase.den*encoderBase.num;
  if(!held.length)unsupported('MPEG-4 MOV-family output without any encoded packet is not implemented');
  let position=44n;
  const samples:Mp4MuxSample[]=held.map((packet,i)=>{
   const dts=BigInt(packet.dts)*scale,next=held[i+1],duration=next?BigInt(next.dts)*scale-dts:scale;
   const sample={size:packet.data.length,position,pts:BigInt(packet.pts)*scale,dts,duration:Number(duration),flags:packet.key?1:0};position+=BigInt(packet.data.length);return sample;
  });
  const last=samples.at(-1)!,end=last.dts+BigInt(last.duration);
  const info:Mp4TrackInfo={index:0,id:1,type:'video',codecTag:'mp4v',width,height,timeBase:{num:1n,den:timescale},duration:end,sampleCount:BigInt(samples.length),sampleEntry:new Uint8Array(0)};
  // mov_init: the movie timescale is the lcm of the streams' input time bases (the encoder's), at least MOV_TIMESCALE 1000.
  const track:Mp4MuxTrack={sourceTimeBase:encoderBase,info,samples,presentationEnd:end,editEnd:end};
  const compressor=Uint8Array.from(encoderTag,c=>c.charCodeAt(0)),reduced=streamSar.num>0n&&streamSar.den>0n?reduceBoundedRational(streamSar.num,streamSar.den):null;
  const muxStream:MovVariantStream={codec:'mpeg4',tag:'mp4v',extradata:encoder.extradata??new Uint8Array(0),bitRate:BigInt(request.bitRate),width,height,compressorName:compressor,...(reduced?{sampleAspectRatio:{num:Number(reduced.num),den:Number(reduced.den)},streamSampleAspectRatio:{num:Number(reduced.num),den:Number(reduced.den)}}:{})};
  const muxOptions={mode:request.muxer,bitexact:request.formatBitexact,maxMetadataBytes:Math.max(65536,Math.floor(budget.maxResidentBytes/8))};
  try{buildMovVariant([track],[muxStream],muxOptions);}catch(error){if(error instanceof Mp4Error)unsupported(error.message);throw error;}
  await assertOutputPolicy(context,request.url,request.overwrite,request.noOverwrite);
  const group=await openOutputGroup(context.filesystem,[request.url],request.overwrite,signal);
  async function* media():AsyncIterable<MediaPacket>{for(const packet of held)yield {streamIndex:0,data:packet.data,pts:BigInt(packet.pts),dts:BigInt(packet.dts),duration:1n,timeBase:encoderBase,flags:packet.key?1:0};}
  try{await muxMovVariant(group.writers[0]!,[track],[muxStream],media(),{...muxOptions,maxPacketBytes:Math.max(1,maxPacketBytes),maxWriteBytes,signal});await group.commit();return [request.url];}
  catch(error){if(error instanceof OutputGroupError)throw error;try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('mpeg4 output cleanup failed',group.effects(),error,[cleanup]);}throw error;}
 }
 await assertOutputPolicy(context,request.url,request.overwrite,request.noOverwrite);
 const group=await openOutputGroup(context.filesystem,[request.url],request.overwrite,signal),writer=group.writers[0]!;
 try{
  if(request.muxer==='matroska'){
   const clock=createMatroskaClock(1);
   const timed=async function*(){for await(const packet of packets())yield clock.packet(0,{pts:BigInt(packet.pts),dts:BigInt(packet.dts),duration:1n,timeBase:encoderBase,keyframe:packet.key,data:packet.data},'video',false);};
   await muxMatroska(writer,[{type:'video',codecId:'V_MPEG4/ISO/ASP',codecPrivate:encoder.extradata??new Uint8Array(0),language:'und',isDefault:false,defaultDuration:{num:encoderBase.num,den:encoderBase.den},
    video:{width,height,fieldOrder:'progressive',colour:{range:1,...(stream.colorspace!==undefined&&stream.colorspace!==2?{matrix:stream.colorspace}:{})},...(streamSar.num>0n?{sampleAspectRatio:streamSar}:{})},tags:[['encoder',encoderTag]]}],timed(),{globalTags:[],maxOutputBytes:Math.max(1024,Math.floor(budget.maxResidentBytes/4)),maxWriteBytes,signal});
  }else{
   for await(const packet of packets()){
    for(let at=0;at<packet.data.length;at+=maxWriteBytes){signal.throwIfAborted();await writer.write(packet.data.subarray(at,at+maxWriteBytes));}
   }
   signal.throwIfAborted();await writer.commit();
  }
  await group.commit();return [request.url];
 }catch(error){
  if(error instanceof OutputGroupError)throw error;
  try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('mpeg4 output cleanup failed',group.effects(),error,[cleanup]);}
  throw error;
 }
}
