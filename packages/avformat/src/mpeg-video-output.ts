// SPDX-License-Identifier: LGPL-2.1-or-later
// MPEG-1/2 video output for the lavfi video-source and declared rawvideo backends: encoder selection and the
// mpeg1video/mpeg2video encoder AVOptions of fftools/ffmpeg_mux_init.c (-q/-qscale as AV_CODEC_FLAG_QSCALE with
// global_quality = FF_QP2LAMBDA * qscale, -b, -aspect), libavcodec/options_table.h (b, g, bf, qmin, qmax, flags, trellis,
// mbd, threads, thread_type) and libavcodec/mpeg12enc.c (intra_vlc, alternate_scan, non_linear_quant), the ff_mpv_encode_init
// and encode_init refusals with their messages, the slice thread count of libavcodec/pthread.c and pthread_slice.c (auto is
// modelled as the reviewed 16-CPU profile), the encoder pixel-format choice of fftools/ffmpeg_filter.c over CODEC_PIXFMTS,
// and the outputs: the raw mpeg1video/mpeg2video muxers of libavformat/rawenc.c (ff_raw_write_packet,
// FF_OFMT_FLAG_ONLY_DEFAULT_CODECS), the mpegts muxer and the matroska muxer (V_MPEG1/V_MPEG2 without CodecPrivate), with
// fftools/ffmpeg_mux.c mux_fixup_ts rescaling the encoder timestamps. See ../NOTICE-MPEG12-ENCODER.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,VirtualFileSystem,WriteHandle,WriteOptions} from '@edge-ffmpeg/core';
import type {ExpressionNumericProfile,MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {rescaleQRounding,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {Mpeg12EncoderError,Mpeg12VideoEncoder,mpeg12FrameRates,mpeg2FrameRates} from '@edge-ffmpeg/avcodec';
import type {Mpeg12Codec,Mpeg12Packet} from '@edge-ffmpeg/avcodec';
import {chooseVideoPixelFormat} from '@edge-ffmpeg/avfilter';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {createMatroskaClock,muxMatroska} from '@edge-ffmpeg/containers';
import {parseAvOptionFlags,parseAvOptionInt,parseVideoThreadCount,parseVideoThreadType} from './video-codec-options.js';
import {parseVideoDisplayAspect,videoSampleAspect} from './video-output/aspect.js';
import {videoOptionMatches} from './video-output/stream-option.js';
import {parseBoolean} from './image2-output.js';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {writeMpegTs} from './mpegts-output.js';
import type {MpegTsOrderedPacket,MpegTsPlan} from './mpegts-output.js';
import {requireMatroskaBitexact} from './matroska-output.js';
import {wantsVideoSourceGraph} from './video-source-output.js';
import {mpegPsAudioRequest,mpegPsWavInput,openMpegPsAudio} from './mpegps-audio.js';
import type {MpegPsAudioRequest} from './mpegps-audio.js';
import {applyMpegPsMuxerOption,defaultMpegPsMuxerSettings,MPEG_PS_MUXER_OPTIONS,mpegPsDefaultVideoCodec,mpegPsOutputFormat,writeMpegPs} from './mpegps-output.js';
import type {MpegPsMuxerSettings} from './mpegps-output.js';
import type {MpegPsFormat,MpegPsMuxStream} from './mpegps-mux.js';
import type {MpegPsOrderedPacket} from './mpegps-output.js';
import type {MpegPsAudioSource} from './mpegps-audio.js';
import {mpeg4OutputMuxer,prepareMpeg4VideoOutput,wantsMpeg4Video,writeMpeg4Video} from './mpeg4-video-output.js';
import type {Mpeg4Muxer,Mpeg4VideoRequest} from './mpeg4-video-output.js';
import {outputVideoCodec,prepareH263VideoOutput,wantsFlvVideo,wantsH263Video,writeH263Video} from './h263-video-output.js';
import type {H263VideoRequest} from './h263-video-output.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const invalid=(message:string,exitCode=234):never=>{throw new ExecutionError('invalid-arguments',message,{exitCode});};
const formatOf=(file:{readonly options:readonly Option[]})=>file.options.filter(option=>option.name==='-f').at(-1)?.value??null;
export type MpegVideoMuxer='mpeg1video'|'mpeg2video'|'mpegts'|'matroska'|MpegPsFormat|Mpeg4Muxer;
/** What an MPEG-1/2, MPEG-4 or H.263 video output carries past the rawvideo rewrite. */
export type MpegVideoRequest=Mpeg12VideoRequest|Mpeg4VideoRequest|H263VideoRequest;
/** The h263 and flv encoder requests (./h263-video-output.ts). */
const isH263Request=(request:MpegVideoRequest):request is H263VideoRequest=>request.codec==='h263'||request.codec==='flv';
/** What an MPEG-1/2 video output carries past the rawvideo rewrite. */
export interface Mpeg12VideoRequest {
 readonly url:string;readonly codec:Mpeg12Codec;readonly muxer:Exclude<MpegVideoMuxer,Mpeg4Muxer>|'matroska';
 /** global_quality (FF_QP2LAMBDA * -q:v, truncated), or null for the default rate control. */
 readonly globalQuality:number|null;
 readonly bitRate:number;readonly qmin:number;readonly qmax:number;readonly gopSize:number;readonly maxBFrames:number;
 /** -threads (0 is auto) and -thread_type. */
 readonly threads:number;readonly threadType:number;
 readonly intraVlc:boolean;readonly closedGop:boolean;
 /** AV_CODEC_FLAG_BITEXACT (-bitexact or -flags +bitexact) and AVFMT_FLAG_BITEXACT (-bitexact or -fflags +bitexact). */
 readonly codecBitexact:boolean;readonly formatBitexact:boolean;
 /** -aspect as the reduced display ratio. */
 readonly displayAspect:Rational|null;
 readonly overwrite:boolean;readonly noOverwrite:boolean;
 readonly warnings:readonly string[];
 /** A second, WAV input encoded by mp2/mp2fixed into the same program stream output, and its output stream index. */
 readonly audio?:{readonly request:MpegPsAudioRequest;readonly streamIndex:0|1}|null;
 /** The program stream muxer settings (-packetsize, -muxrate, -preload). */
 readonly muxerSettings?:MpegPsMuxerSettings;
}
const codecOptionNames=new Set(['-c','-codec','-c:v','-codec:v','-c:v:0','-codec:v:0','-c:0','-codec:0','-vcodec']);
const videoSpecifiers=['',':v',':v:0',':0'];
const isMpegCodec=(value:string|null):value is Mpeg12Codec=>value==='mpeg1video'||value==='mpeg2video';
/** The output muxer av_guess_format resolves for -f or the file name, for the muxers this module recognises. */
function outputMuxer(file:ParsedCommand['outputs'][number]):MpegVideoMuxer|'m2ts'|'other'{
 const format=formatOf(file),programStream=mpegPsOutputFormat(file);
 if(programStream)return programStream;
 if(format!==null){
  if(format==='mpeg1video'||format==='mpeg2video'||format==='mpegts'||format==='matroska')return /\.m2ts$/i.test(file.url)&&format==='mpegts'?'m2ts':format;
  return 'other';
 }
 if(/\.m2v$/i.test(file.url))return 'mpeg2video';
 if(/\.m1v$/i.test(file.url))return 'mpeg1video';
 if(/\.m2ts$/i.test(file.url))return 'm2ts';
 if(/\.(?:ts|m2t|mts)$/i.test(file.url))return 'mpegts';
 if(/\.mkv$/i.test(file.url))return 'matroska';
 return 'other';
}
/** The input is one the encoder route serves: a video source graph (-f lavfi or a zero-input -filter_complex) or a declared rawvideo file. */
function videoInput(command:ParsedCommand):boolean{
 if(command.inputs.length===1&&formatOf(command.inputs[0]!)==='rawvideo')return true;
 return wantsVideoSourceGraph(command);
}
/** Options that are passed to the rawvideo backends unchanged. */
const passthrough=/^-(?:t|to|ss|frames|vframes|frames:v|frames:v:0|frames:0|r|fpsmax|fps_mode|vsync|enc_time_base|s|s:v|s:v:0|s:0|vf|filter|filter:v|filter:v:0|filter:0|pix_fmt|pix_fmt:v|pix_fmt:v:0|pix_fmt:0|map|an|sn|dn|vn)$/;
/** mpegvideo, mpeg12enc and rate-control options whose non-default values are not implemented. */
const refusedOptions=new Set(['-maxrate','-minrate','-bufsize','-rc_init_occupancy','-bt','-pass','-passlogfile','-profile','-level','-slices','-sc_threshold','-me_method','-motion_est','-me_range','-dia_size','-pre_dia_size','-subq','-me_cmp','-me_sub_cmp','-mb_cmp','-ildct_cmp','-precmp','-mepc','-mepre','-b_strategy','-b_sensitivity','-brd_scale','-bidir_refine','-mv0_threshold','-last_pred','-lmin','-lmax','-mblmin','-mblmax','-qcomp','-qblur','-qdiff','-i_qfactor','-i_qoffset','-b_qfactor','-b_qoffset','-rc_eq','-rc_init_cplx','-rc_buf_aggressivity','-rc_qmod_amp','-rc_qmod_freq','-qsquish','-border_mask','-lumi_mask','-dark_mask','-tcplx_mask','-scplx_mask','-p_mask','-nr','-noise_reduction','-skip_threshold','-skip_factor','-skip_exp','-skip_cmp','-mpv_flags','-luma_elim_threshold','-chroma_elim_threshold','-quantizer_noise_shaping','-error_rate','-ps','-intra_penalty','-intra_dc_precision','-dc','-gop_timecode','-timecode','-drop_frame_timecode','-timecode_frame_start','-scan_offset','-seq_disp_ext','-video_format','-a53cc','-color_primaries','-color_trc','-colorspace','-color_range','-chroma_sample_location','-intra_matrix','-inter_matrix','-dct','-idct','-strict','-field_order','-top','-metadata','-force_key_frames','-bits_per_raw_sample','-mpeg_quant','-flags2','-dark_masking','-lumi_masking']);
/** AV_CODEC_FLAG_* of the "flags" AVOption unit. */
const codecFlags={unaligned:1,mv4:4,qpel:16,loop:2048,qscale:2,recon_frame:64,copy_opaque:128,frame_duration:256,pass1:512,pass2:1024,gray:8192,psnr:32768,ildct:262144,low_delay:524288,global_header:4194304,bitexact:8388608,aic:16777216,ilme:536870912,cgop:2147483648,output_corrupt:8,default:0,max:4294967295,min:0,none:0,all:-1};
/** parse_number(OPT_TYPE_DOUBLE) for -q: plain decimal numbers; other av_strtod spellings are refused. */
function parseQscale(name:string,text:string):number{
 if(/^[ \t\n\v\f\r]*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text))return Number(text.trim());
 if(/^[ \t\n\v\f\r]*[+-]?(?:\d|\.\d|0[xX]|inf|nan)/i.test(text))return unsupported(`-${name} values with av_strtod suffixes, hexadecimal or non-finite spellings are not implemented`);
 return invalid(`Expected number for ${name} but found: ${text}`);
}
/**
 * Selects the MPEG-1/2 video output of a one-output command (an explicit -c:v mpeg1video/mpeg2video, or the default video
 * codec of the m1v/m2v/mpegts muxers for a lavfi or rawvideo input), validates the encoder options, and rewrites the
 * output to the rawvideo muxer the backends understand. Returns null for every other request.
 */
export function prepareMpegVideoOutput(command:ParsedCommand,profile:ExpressionNumericProfile):{readonly command:ParsedCommand;readonly request:MpegVideoRequest}|null{
 if(command.outputs.length!==1)return null;
 const output=command.outputs[0]!;
 const codecOption=output.options.filter(option=>codecOptionNames.has(option.name)).at(-1)?.value??null;
 // H.263: -c:v h263, or the h263 default video codec of the h263, 3gp and 3g2 muxers.
 if(wantsH263Video(command))return videoInput(command)?prepareH263VideoOutput(command,profile):null;
 // FLV1 (Sorenson Spark): -c:v flv, or the flv default video codec of the flv muxer.
 if(wantsFlvVideo(command)&&videoInput(command))return prepareH263VideoOutput(command,profile,'flv');
 if(outputVideoCodec(command)==='h263p'&&videoInput(command))unsupported('The h263p encoder (H.263+) is not implemented; only the baseline h263 and flv encoders are');
 // MPEG-4 Part 2: -c:v mpeg4, or the mpeg4 default video codec of the m4v, avi, mp4, mov and matroska muxers.
 if(wantsMpeg4Video(command))return videoInput(command)?prepareMpeg4VideoOutput(command,profile):null;
 // FF_OFMT_FLAG_ONLY_DEFAULT_CODECS of the raw m4v muxer.
 if(isMpegCodec(codecOption)&&mpeg4OutputMuxer(output)==='m4v'&&videoInput(command))invalid(`m4v muxer supports only codec mpeg4 for type video`);
 // FF_OFMT_FLAG_ONLY_DEFAULT_CODECS of the raw h263 muxer.
 if(isMpegCodec(codecOption)&&mpeg4OutputMuxer(output)==='h263'&&videoInput(command))invalid(`h263 muxer supports only codec h263 for type video`);
 const muxer=outputMuxer(output);
 // A program stream output of a video input and a WAV input: the video route with the encoded audio stream beside it.
 const withAudio=command.inputs.length===2&&mpegPsWavInput(command.inputs[1]!)&&(muxer==='mpeg'||muxer==='vcd'||muxer==='vob'||muxer==='svcd'||muxer==='dvd');
 const originalAudioInput=command.inputs[1]?.url??'';
 if(withAudio){
  const wav=command.inputs[1]!;
  if(!wav.url.startsWith('/')||wav.url==='/'||wav.url.split('/').includes('..'))unsupported('The WAV input of an MPEG program stream output requires an absolute normalized virtual path');
  for(const option of wav.options)if(option.name!=='-f')unsupported('Unsupported WAV input option for MPEG program stream encoding: '+option.name);
  command={...command,inputs:[command.inputs[0]!]};
 }
 const video=videoInput(command);
 const explicit=isMpegCodec(codecOption);
 const programStream=muxer==='mpeg'||muxer==='vcd'||muxer==='vob'||muxer==='svcd'||muxer==='dvd';
 if(!explicit&&!(codecOption===null&&(muxer==='mpeg1video'||muxer==='mpeg2video'||muxer==='mpegts'||programStream)))return null;
 // Other inputs keep their routes (and those routes' refusals of encoding).
 if(!video)return null;
 if(muxer==='m2ts')unsupported('M2TS output (m2ts_mode, selected by the .m2ts extension) is not implemented; use a .ts name');
 if(muxer==='other')unsupported('MPEG-1/2 video output is implemented for the raw mpeg1video/mpeg2video muxers (.m1v/.m2v), MPEG-TS (.ts), Matroska (.mkv) and the MPEG program stream muxers (.mpg/.vob/.dvd)');
 const codec:Mpeg12Codec=explicit?codecOption:muxer==='mpeg1video'?'mpeg1video':programStream?mpegPsDefaultVideoCodec(muxer):'mpeg2video';
 // FF_OFMT_FLAG_ONLY_DEFAULT_CODECS: the raw muxers take their own codec only (avformat_write_header, EINVAL).
 if((muxer==='mpeg1video'||muxer==='mpeg2video')&&codec!==muxer)invalid(`${muxer} muxer supports only codec ${muxer} for type video`);
 let overwrite=false,noOverwrite=false;
 for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;}
 const maps:string[]=[],muxerSettings=defaultMpegPsMuxerSettings();
 let qscale:number|null=null,bitRate=200000,qmin=2,qmax=31,gopSize=12,maxBFrames=0,threads=0,threadType=3,intraVlc=false,flags=0,codecBitexact=false,formatBitexact=false,displayAspect:Rational|null=null,trellis=0,mbd=0,alternateScan=false,nonLinear=false;
 const retained:Option[]=[],warnings:string[]=[];
 const specifierOf=(name:string)=>{const colon=name.indexOf(':');return colon<0?'':name.slice(colon);};
 const baseOf=(name:string)=>{const colon=name.indexOf(':');return colon<0?name:name.slice(0,colon);};
 for(const option of output.options){
  const base=baseOf(option.name),text=option.value??'';
  if(codecOptionNames.has(option.name)||option.name==='-f')continue;
  if(withAudio){
   if(/^-(?:c|codec):a(?::0)?$/.test(option.name)||option.name==='-acodec'||/^-(?:b:a(?::0)?|ab)$/.test(option.name))continue;
   if(option.name==='-c'||option.name==='-codec')unsupported(`${option.name} without a stream specifier would select one encoder for both the video and the audio stream; use -c:v and -c:a`);
   if(option.name==='-map'){maps.push(option.value??'');continue;}
   if(['-an','-vn','-t','-to','-ss','-shortest'].includes(option.name)||/^-(?:frames|vframes|aframes)(?::|$)/.test(option.name))unsupported(`${option.name} with an MPEG program stream output of a video and a WAV input is not implemented (the audio stream would be cut or dropped too)`);
  }
  if(/^-(?:c|codec):[asdt]/.test(option.name)||['-acodec','-scodec'].includes(option.name))unsupported(`${option.name}: MPEG-1/2 video outputs carry one video stream; audio, subtitle and data encoding are not implemented here`);
  if(option.name==='-bitexact'){codecBitexact=true;formatBitexact=true;continue;}
  if(option.name==='-fflags'){const value=parseAvOptionFlags(text,{flush_packets:1,ignidx:2,genpts:4,nofillin:16,noparse:32,igndts:8,discardcorrupt:256,sortdts:65536,fastseek:524288,bitexact:1024,shortest:1048576,autobsf:2097152,default:2097152,max:2147483647,min:-2147483648,none:0,all:-1},2097152,profile,{syntax:'Invalid fflags expression',range:'Invalid fflags value'});if(value&~(1024|2097152))unsupported('Only the bitexact and autobsf format flags are implemented for MPEG-1/2 video outputs');formatBitexact=(value&1024)!==0;continue;}
  if(option.name==='-aspect'){displayAspect=parseVideoDisplayAspect(text,profile);continue;}
  if(option.name==='-b'||option.name==='-vb'){bitRate=parseAvOptionInt(text,{default:200000,max:9223372036854775807,min:0,none:0,all:-1},0,9223372036854775807,profile,'b');continue;}
  const codecLevel=['-q','-qscale','-b','-g','-bf','-qmin','-qmax','-flags','-trellis','-mbd','-intra_vlc','-alternate_scan','-non_linear_quant','-threads','-thread_type'].includes(base);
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
    case '-intra_vlc':if(codec!=='mpeg2video')unsupported('intra_vlc is an mpeg2video encoder option');intraVlc=parseBoolean('intra_vlc',text);break;
    case '-alternate_scan':if(codec!=='mpeg2video')unsupported('alternate_scan is an mpeg2video encoder option');alternateScan=parseBoolean('alternate_scan',text);break;
    case '-non_linear_quant':if(codec!=='mpeg2video')unsupported('non_linear_quant is an mpeg2video encoder option');nonLinear=parseBoolean('non_linear_quant',text);break;
    case '-threads':threads=parseVideoThreadCount(text,profile,'encoder');break;
    case '-thread_type':threadType=parseVideoThreadType(text,profile);break;
   }
   continue;
  }
  if(programStream&&MPEG_PS_MUXER_OPTIONS.test(option.name)){applyMpegPsMuxerOption(muxerSettings,option.name,option.value);continue;}
  if(refusedOptions.has(base))unsupported(`${option.name} is not implemented for the ${codec} encoder (the default rate control, GOP and motion estimation settings are)`);
  if(passthrough.test(option.name)){
   if(baseOf(option.name)==='-pix_fmt'){
    if(option.name!=='-pix_fmt'&&!videoSpecifiers.includes(specifierOf(option.name)))unsupported(`Unsupported stream specifier in ${option.name}`);
    if(text!=='yuv420p')unsupported(`The ${codec} encoder with -pix_fmt ${text} is not implemented (only 8-bit 4:2:0 yuv420p; the MPEG-2 4:2:2 profile and automatic format substitution are not ported)`);
   }
   retained.push({...option});continue;
  }
  unsupported(`Unsupported output option for ${codec} encoding: ${option.name}`);
 }
 // encode_init, then ff_mpv_encode_init refusals in their order (avcodec_open2 fails: EINVAL exits 234, AVERROR_PATCHWELCOME 176).
 if(nonLinear&&qmax>28)invalid('non linear quant only supports qmax <= 28 currently',176);
 if(maxBFrames>16){warnings.push('Too many B-frames requested, maximum is 16.');maxBFrames=16;}
 else if(maxBFrames<0)invalid('max b frames must be 0 or positive for mpegvideo based encoders');
 if(flags&codecFlags.mv4)invalid('4MV not supported by codec');
 if(flags&codecFlags.qpel)invalid('qpel not supported by codec');
 if(flags&(codecFlags.ildct|codecFlags.ilme)&&codec==='mpeg1video')invalid('interlacing not supported by codec');
 // scenechange_threshold stays 0 (sc_threshold is not implemented), so a closed GOP always fails.
 if(flags&codecFlags.cgop)invalid('closed gop with scene change detection are not supported yet, set threshold to 1000000000',176);
 if(flags&codecFlags.low_delay&&codec==='mpeg1video')invalid("low delay forcing is only available for mpeg2, set strict_std_compliance to 'unofficial' or lower in order to allow it");
 if(qmin>qmax||qmin<=0)invalid('qmin and or qmax are invalid, they must be 0 < min <= max');
 if(gopSize>600){warnings.push(`keyframe interval too large!, reducing it from ${gopSize} to 600`);gopSize=600;}
 // Features the encoder implements natively but this port does not.
 if(flags&(codecFlags.ildct|codecFlags.ilme))unsupported('Interlaced (field) MPEG-2 encoding (-flags +ildct/+ilme) is not implemented');
 if(flags&(codecFlags.pass1|codecFlags.pass2))unsupported('Two-pass MPEG-1/2 encoding (-flags +pass1/+pass2, -pass) is not implemented');
 if(flags&codecFlags.low_delay)unsupported('MPEG-2 low delay forcing (-flags +low_delay) is not implemented');
 if(flags&~(codecFlags.bitexact|codecFlags.qscale))unsupported('Only the bitexact codec flag is implemented for MPEG-1/2 video encoding');
 if(flags&codecFlags.bitexact)codecBitexact=true;
 const closedGop=false;
 if(trellis!==0)unsupported('Trellis quantization (-trellis) is not implemented for MPEG-1/2 video encoding');
 if(mbd!==0)unsupported('Macroblock decisions other than simple (-mbd bits/rd) are not implemented for MPEG-1/2 video encoding');
 if(alternateScan)unsupported('The MPEG-2 alternate scan (-alternate_scan 1, which also makes the sequence non-progressive) is not implemented');
 if(nonLinear)unsupported('The MPEG-2 non-linear quantizer (-non_linear_quant 1) is not implemented');
 if(qmax>31)unsupported('-qmax above 31 is not implemented for MPEG-1/2 video encoding (the quantizer tables stop at qscale 31)');
 let globalQuality:number|null=null;
 if(qscale!==null){
  if(qscale<0)unsupported('Negative -q:v values (which leave AV_CODEC_FLAG_QSCALE set with a negative global_quality) are not implemented');
  globalQuality=Math.trunc(118*qscale);
  if(!Number.isSafeInteger(globalQuality)||globalQuality>2147483647)unsupported('-q:v values beyond the int range are not implemented');
 }else if(flags&codecFlags.qscale){
  // ff_mpv_encode_init takes fixed_qscale from AV_CODEC_FLAG_QSCALE alone: -flags +qscale without -q:v encodes every
  // picture at frame->quality = global_quality = 0 (qscale clipped to qmin) instead of running rate control.
  globalQuality=0;
 }
 if(muxer==='matroska')requireMatroskaBitexact(formatBitexact);
 retained.push({name:'-f',value:'rawvideo'},{name:'-c:v',value:'rawvideo'});
 let audio:Mpeg12VideoRequest['audio']=null;
 if(withAudio){
  // map_auto_video then map_auto_audio (video first), or one explicit map of each input in map order.
  let streamIndex:0|1=1;
  if(maps.length){
   const videoMap=/^0(?::v(?::0)?|:0)?\??$/,audioMap=/^1(?::a(?::0)?|:0)?\??$/;
   if(maps.length!==2||!(videoMap.test(maps[0]!)&&audioMap.test(maps[1]!)||audioMap.test(maps[0]!)&&videoMap.test(maps[1]!)))unsupported('An MPEG program stream output of a video and a WAV input supports one map of the video input (0, 0:v) and one of the WAV input (1, 1:a)');
   streamIndex=audioMap.test(maps[0]!)?0:1;
  }
  audio={request:mpegPsAudioRequest(originalAudioInput,output,profile),streamIndex};
 }
 const request:Mpeg12VideoRequest=Object.freeze({url:output.url,codec,muxer:muxer as Mpeg12VideoRequest['muxer'],globalQuality,bitRate,qmin,qmax,gopSize,maxBFrames,threads,threadType,intraVlc,closedGop,codecBitexact,formatBitexact,displayAspect,overwrite,noOverwrite,warnings:Object.freeze(warnings),audio,muxerSettings});
 return Object.freeze({command:{global:command.global,inputs:command.inputs,outputs:[{url:output.url,options:retained}]},request});
}
interface Session {readonly request:MpegVideoRequest;claimed:boolean}
const sessions=new WeakMap<VirtualFileSystem['openWrite'],Session>();
/** Context whose filesystem refuses the output until a backend claims the MPEG video session. */
export function attachMpegVideoOutput(context:BackendContext,request:MpegVideoRequest):BackendContext{
 const filesystem=context.filesystem,session:Session={request,claimed:false};
 const openWrite=(path:string,options?:WriteOptions):Promise<WriteHandle>=>{
  if(path!==request.url)return filesystem.openWrite(path,options);
  if(!session.claimed)return Promise.reject(new ExecutionError('unsupported-command','MPEG-1/2 video encoding is not implemented for this input or execution path'));
  return filesystem.openWrite(path,options);
 };
 sessions.set(openWrite,session);
 return {...context,filesystem:Object.freeze({...filesystem,openWrite})};
}
/** The MPEG video session of this output, claimed by the backend that hands its frames to writeMpegVideo. */
export function claimMpegVideoOutput(context:BackendContext,url:string):MpegVideoRequest|null{
 const session=sessions.get(context.filesystem.openWrite);if(!session||session.request.url!==url)return null;
 session.claimed=true;return session.request;
}
/**
 * The encoder's input format: pick_format over CODEC_PIXFMTS (yuv420p for MPEG-1; yuv420p or yuv422p for MPEG-2, whichever
 * av_find_best_pix_fmt_of_2 prefers for the natural format). Only yuv420p is implemented; a yuvj (full range) natural
 * format would need the limited-range conversion the encoder's color_ranges force, which is not ported.
 */
export function mpegVideoPixelFormat(request:MpegVideoRequest,natural:string):string{
 if(request.codec==='mpeg4'||request.codec==='h263'||request.codec==='flv'){
  // CODEC_PIXFMTS(yuv420p) with color_ranges MPEG: a yuvj natural format would need the forced limited-range conversion.
  if(/^yuvj/.test(natural))unsupported(`The ${request.codec} encoder with full-range ${natural} input is not implemented (the forced limited-range conversion is not ported)`);
  const format=natural==='yuv420p'?natural:chooseVideoPixelFormat(natural,['yuv420p']);
  if(format!=='yuv420p')unsupported(`The ${request.codec} encoder would encode ${natural} input as ${format}; only yuv420p is implemented`);
  return format;
 }
 if(/^yuvj/.test(natural))unsupported(`The ${request.codec} encoder with full-range ${natural} input is not implemented (the forced limited-range conversion is not ported)`);
 const list=request.codec==='mpeg1video'?['yuv420p']:['yuv420p','yuv422p'];
 const format=list.includes(natural)?natural:chooseVideoPixelFormat(natural,list);
 if(format!=='yuv420p')unsupported(`The ${request.codec} encoder would encode ${natural} input as ${format}; only 4:2:0 (yuv420p) is implemented`);
 return format;
}
/** avcodec thread_count for the slice-threaded encoder: explicit counts, or auto on the reviewed 16-CPU profile. */
export function mpegVideoSliceThreads(request:MpegVideoRequest,height:number):number{
 // The h263 and flv encoders have no AV_CODEC_CAP_SLICE_THREADS.
 if(isH263Request(request))return 1;
 let count=request.threads;
 if(count===1||(request.threadType&2)===0)return 1;
 if(count===0){const cpus=Math.min(16,Math.floor((height+15)/16));count=cpus>1?Math.min(cpus+1,16):1;}
 return count;
}
/** The stream the backend describes when it starts writing. */
export interface MpegVideoStream {
 readonly width:number;readonly height:number;readonly pixelFormat:string;
 /** The encoder frame rate (the output filter's rate); the encoder time base is its inverse. */
 readonly frameRate:Rational;
 /** The frame sample aspect ratio (0/1 when unknown). */
 readonly sampleAspectRatio:Rational;
 readonly arithmetic:PixelArithmetic;
 /** The frames' AVColorSpace (2 unspecified; the bars sources negotiate bt470bg, 5). */
 readonly colorspace?:number;
}
const tsTimeBase:Rational={num:1n,den:90000n};
/** The frame rates the encoder lists (CODEC_FRAMERATES_ARRAY): other rates would make ffmpeg insert an fps conversion. */
function listedRate(codec:Mpeg12Codec,rate:Rational):boolean{
 const list=codec==='mpeg1video'?mpeg12FrameRates.slice(1,14):mpeg2FrameRates;
 return list.some(([num,den])=>BigInt(num)*rate.den===rate.num*BigInt(den));
}
/**
 * Encodes the backend's tightly packed yuv420p frames (pts in packet.timeBase) and writes the claimed output. The encoder is
 * created, and every refusal found, before the output is opened.
 */
export async function writeMpegVideo(context:BackendContext,request:MpegVideoRequest,stream:MpegVideoStream,frames:AsyncIterable<MediaPacket>):Promise<readonly string[]>{
 if(request.codec==='mpeg4')return writeMpeg4Video(context,request,stream,frames);
 if(isH263Request(request))return writeH263Video(context,request,stream,frames);
 const {signal,budget}=context;
 if(stream.pixelFormat!=='yuv420p')unsupported(`The ${request.codec} encoder received ${stream.pixelFormat} frames; only yuv420p is implemented`);
 if(stream.arithmetic==='x86_64')unsupported(`The ${request.codec} encoder on the linux-x64 profile is not implemented: its SSE2 forward DCT, quantizer and IDCT are not ported (use -cpuflags 0 for the C path)`);
 const rate=stream.frameRate;
 if(rate.num<=0n||rate.den<=0n)unsupported(`The ${request.codec} encoder needs a known frame rate`);
 if(!listedRate(request.codec,rate))unsupported(`${rate.num}/${rate.den} fps is not a rate the ${request.codec} encoder lists; the frame rate conversion ffmpeg inserts (to the nearest listed rate) is not implemented`);
 const sar=request.displayAspect?videoSampleAspect(request.displayAspect,stream.width,stream.height):videoSampleAspect(undefined,stream.width,stream.height,false,stream.sampleAspectRatio);
 const timeBase={num:Number(rate.den),den:Number(rate.num)};
 const bitRateTolerance=request.globalQuality===null&&request.bitRate*timeBase.num/timeBase.den>4000000?Math.min(2147483647,Math.floor(request.bitRate*timeBase.num/timeBase.den*5)):4000000;
 const maxPacketBytes=Math.min(budget.maxBufferBytes*64,2147483647);
 let encoder:Mpeg12VideoEncoder;
 try{
  encoder=new Mpeg12VideoEncoder({codec:request.codec,width:stream.width,height:stream.height,timeBase,frameRate:{num:Number(rate.num),den:Number(rate.den)},sampleAspectRatio:{num:Number(sar.num),den:Number(sar.den)},
   bitRate:request.bitRate,bitRateTolerance,globalQuality:request.globalQuality,qmin:request.qmin,qmax:request.qmax,gopSize:request.gopSize,maxBFrames:request.maxBFrames,
   threads:mpegVideoSliceThreads(request,stream.height),intraVlc:request.intraVlc,closedGop:request.closedGop,bitexact:request.codecBitexact,dsp:stream.arithmetic==='scalar'?'c':'neon',colorspace:stream.colorspace??2},{maxPacketBytes});
 }catch(error){if(error instanceof Mpeg12EncoderError)invalid(error.message,error.exitCode);throw error;}
 // Resident pictures: the B-frame queue, the two references with their reconstructions and the current picture.
 const picture=Mpeg12VideoEncoder.pictureBytes(stream.width,stream.height),resident=picture*(request.maxBFrames+6)+maxPacketBytes/16;
 if(resident>budget.maxResidentBytes)throw new ExecutionError('resource-budget',`${request.codec} encoder pictures exceed the configured payload budget`);
 for(const warning of request.warnings)context.reportDiagnostic?.({code:'encoder-warning',message:warning});
 const width=stream.width,height=stream.height,cw=(width+1)>>1,ch=(height+1)>>1,frameBytes=width*height+2*cw*ch;
 async function* packets():AsyncGenerator<Mpeg12Packet>{
  try{
   for await(const frame of frames){
    signal.throwIfAborted();
    if(frame.data.length!==frameBytes)throw new ExecutionError('invalid-data',`Unexpected ${request.codec} input frame size`);
    const pts=Number(rescaleQRounding(frame.pts!,frame.timeBase,{num:BigInt(timeBase.num),den:BigInt(timeBase.den)},AV_ROUND_NEAR_INF));
    const data=frame.data,planes:[Uint8Array,Uint8Array,Uint8Array]=[data.subarray(0,width*height),data.subarray(width*height,width*height+cw*ch),data.subarray(width*height+cw*ch)];
    const packet=encoder.encode({planes,linesizes:[width,cw,cw],pts},signal);
    if(packet)yield packet;
   }
   for(;;){signal.throwIfAborted();const packet=encoder.encode(null,signal);if(!packet)break;yield packet;}
  }catch(error){if(error instanceof Mpeg12EncoderError)invalid(error.message,error.exitCode);throw error;}
 }
 const encoderBase={num:BigInt(timeBase.num),den:BigInt(timeBase.den)};
 if(request.muxer==='mpegts'){
  const plan={input:{url:'',options:[]},output:{url:request.url,options:[]},declared:null,overwrite:request.overwrite,noOverwrite:request.noOverwrite,maps:[],codecs:[],video:true,audio:false,subtitle:false,data:false,autoBsf:true} satisfies MpegTsPlan;
  const prepare=async()=>(async function*():AsyncGenerator<MpegTsOrderedPacket>{
   for await(const packet of packets()){
    const pts=rescaleQRounding(BigInt(packet.pts),encoderBase,tsTimeBase,AV_ROUND_NEAR_INF),dts=rescaleQRounding(BigInt(packet.dts),encoderBase,tsTimeBase,AV_ROUND_NEAR_INF),data=packet.data;
    yield {stream:0,pts,dts,key:packet.key,duration:rescaleQRounding(1n,encoderBase,tsTimeBase,AV_ROUND_NEAR_INF),read:()=>data};
   }
  })();
  return writeMpegTs(context,plan,[{kind:'video',codec:request.codec,extradata:null,avgFrameRate:{num:rate.num,den:rate.den},language:null}],prepare);
 }
 if(request.muxer==='mpeg'||request.muxer==='vcd'||request.muxer==='vob'||request.muxer==='svcd'||request.muxer==='dvd'){
  // The encoder exports AV_PKT_DATA_CPB_PROPERTIES with max_bitrate rc_max_rate (0) and buffer_size rc_buffer_size (0).
  const videoStream:MpegPsMuxStream={kind:'video',codec:request.codec,bitRate:request.bitRate,cpb:{maxBitrate:0,bufferSize:0}};
  const audio=request.audio?await openMpegPsAudio(context,request.audio.request):null;
  const videoIndex=request.audio?.streamIndex===0?1:0;
  async function* video():AsyncGenerator<MpegPsOrderedPacket>{
   for await(const packet of packets()){
    const pts=rescaleQRounding(BigInt(packet.pts),encoderBase,tsTimeBase,AV_ROUND_NEAR_INF),dts=rescaleQRounding(BigInt(packet.dts),encoderBase,tsTimeBase,AV_ROUND_NEAR_INF),data=packet.data;
    yield {stream:videoIndex,pts,dts,key:packet.key,read:()=>data};
   }
  }
  async function* sound(source:MpegPsAudioSource,stream:number):AsyncGenerator<MpegPsOrderedPacket>{for await(const packet of source.packets())yield {stream,pts:packet.pts,dts:packet.pts,key:true,read:()=>packet.data};}
  const prepare=async()=>audio?interleaveSorted(video(),sound(audio,request.audio!.streamIndex)):video();
  const streams=audio?(request.audio!.streamIndex===0?[audio.stream,videoStream]:[videoStream,audio.stream]):[videoStream];
  return writeMpegPs(context,{url:request.url,format:request.muxer,overwrite:request.overwrite,noOverwrite:request.noOverwrite,...(request.muxerSettings?{settings:request.muxerSettings}:{})},streams,prepare);
 }
 await assertOutputPolicy(context,request.url,request.overwrite,request.noOverwrite);
 const group=await openOutputGroup(context.filesystem,[request.url],request.overwrite,signal),writer=group.writers[0]!;
 const maxWriteBytes=Math.max(4096,budget.maxBufferBytes);
 try{
  if(request.muxer==='matroska'){
   const clock=createMatroskaClock(1);
   const timed=async function*(){for await(const packet of packets())yield clock.packet(0,{pts:BigInt(packet.pts),dts:BigInt(packet.dts),duration:1n,timeBase:encoderBase,keyframe:packet.key,data:packet.data},'video',false);};
   await muxMatroska(writer,[{type:'video',codecId:request.codec==='mpeg1video'?'V_MPEG1':'V_MPEG2',codecPrivate:new Uint8Array(0),language:'und',isDefault:false,defaultDuration:{num:rate.den,den:rate.num},
    video:{width,height,fieldOrder:'progressive',colour:{range:1,...(stream.colorspace!==undefined&&stream.colorspace!==2?{matrix:stream.colorspace}:{})},...(sar.num>0n?{sampleAspectRatio:sar}:{})},tags:[['encoder',`Lavc ${request.codec}`]]}],timed(),{globalTags:[],maxOutputBytes:Math.max(1024,Math.floor(budget.maxResidentBytes/4)),maxWriteBytes,signal});
  }else{
   for await(const packet of packets()){
    for(let at=0;at<packet.data.length;at+=maxWriteBytes){signal.throwIfAborted();await writer.write(packet.data.subarray(at,at+maxWriteBytes));}
   }
   signal.throwIfAborted();await writer.commit();
  }
  await group.commit();return [request.url];
 }catch(error){
  if(error instanceof OutputGroupError)throw error;
  try{await group.abort(error);}catch(cleanup){throw new OutputGroupError(`${request.codec} output cleanup failed`,group.effects(),error,[cleanup]);}
  throw error;
 }
}
/**
 * ff_interleave_packet_per_dts over two encoders whose packets reach the muxer in roughly presentation order (the scheduler
 * keeps its inputs within its tolerance, far below max_interleave_delta): every stream has a buffered packet until one
 * ends, so the packets leave sorted by DTS, then the lower stream index, and the trailer writes the rest in that order.
 */
export async function* interleaveSorted<T extends {readonly stream:number;readonly dts:bigint}>(a:AsyncIterable<T>,b:AsyncIterable<T>):AsyncGenerator<T>{
 const left=a[Symbol.asyncIterator](),right=b[Symbol.asyncIterator]();
 let x=await left.next(),y=await right.next();
 while(!x.done||!y.done){
  if(y.done||!x.done&&(x.value.dts<y.value.dts||x.value.dts===y.value.dts&&x.value.stream<y.value.stream)){yield x.value as T;x=await left.next();}
  else{yield y.value;y=await right.next();}
 }
}
