// SPDX-License-Identifier: LGPL-2.1-or-later
// The webm muxer of the pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavformat/matroskaenc.c as the
// CLI reaches it: av_guess_format (-f webm or the webm extension), the matroska/webm muxer's private options as
// avformat_write_header applies them (libavutil/opt.c av_opt_set ranges and bool names), the ff_webm_codec_tags check of
// mkv_write_track and the track parameters of the Ogg and WebVTT stream copy routes. See ../NOTICE-WEBM.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {matroskaXiphCodecPrivate} from '@edge-ffmpeg/containers';
import type {MatroskaTrack} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** mkv_write_track's refusal of a codec outside ff_webm_codec_tags (and not WebVTT). */
export const WEBM_CODEC_ERROR='Only VP8 or VP9 or AV1 video and Vorbis or Opus audio and WebVTT subtitles are supported for WebM.';
const EINVAL=234,ERANGE=222;

/** -f webm, or no -f and a .webm path (av_guess_format; av_match_ext is case-insensitive). */
export function webmOutputFormat(format:string|null|undefined,url:string):boolean{
 return format==='webm'||(format===null||format===undefined)&&/\.webm$/i.test(url);
}
/** One output that resolves to the webm muxer. */
export function webmOutputRequested(command:{readonly outputs:readonly {readonly url:string;readonly options:readonly {readonly name:string;readonly value:string|null}[]}[]}):boolean{
 const output=command.outputs[0];if(command.outputs.length!==1||!output)return false;
 return webmOutputFormat(output.options.filter(option=>option.name==='-f').at(-1)?.value??null,output.url);
}

/** The matroska/webm muxer options the CLI parser accepts; every route that does not write Matroska or WebM refuses them. */
export const MATROSKA_MUXER_OPTIONS:readonly string[]=['-cluster_size_limit','-cluster_time_limit','-live','-dash'];
export interface WebmMuxerSettings {readonly clusterSizeLimit:number;readonly clusterTimeLimit:bigint}

const report=(context:BackendContext,message:string)=>context.reportDiagnostic?.({code:'webm',message});
/** "%g" for the two option bounds printed by Native (INT_MAX and INT64_MAX). */
const BOUNDS:Readonly<Record<string,{readonly max:number;readonly text:string}>>={'-cluster_size_limit':{max:2147483647,text:'2.14748e+09'},'-cluster_time_limit':{max:9223372036854775807,text:'9.22337e+18'}};
const FALSE_NAMES=['0','false','n','no','disable','disabled','off'],TRUE_NAMES=['1','true','y','yes','enable','enabled','on'];
/**
 * av_opt_set of the muxer's private options, as avformat_write_header's init_muxer applies them before the codec check:
 * cluster_size_limit (int, -1..INT_MAX) and cluster_time_limit (int64, -1..INT64_MAX) as decimal integers with Native's
 * out-of-range failure, live and dash as the bool names for 0. live=1 (unseekable layout) and dash=1 are refused.
 */
export function parseWebmMuxerOptions(options:readonly Option[],context:BackendContext):WebmMuxerSettings{
 let clusterSizeLimit=-1,clusterTimeLimit=-1n;
 for(const option of options){
  if(!MATROSKA_MUXER_OPTIONS.includes(option.name))continue;
  const value=option.value??'',name=option.name.slice(1);
  if(option.name==='-live'||option.name==='-dash'){
   const lower=value.toLowerCase();
   if(FALSE_NAMES.includes(lower))continue;
   if(TRUE_NAMES.includes(lower))unsupported(option.name==='-live'?'-live 1 (the unseekable live WebM layout) is not implemented':'-dash 1 (WebM DASH clusters and track numbers) is not implemented');
   unsupported(`Unsupported ${option.name} value ${JSON.stringify(value)}: only 0 and its boolean names are implemented`);
  }
  if(!/^[+-]?\d+$/.test(value))unsupported(`Unsupported ${option.name} value ${JSON.stringify(value)}: only decimal integers are implemented (not av_expr expressions or suffixes)`);
  const number=Number(value),bound=BOUNDS[option.name]!;
  if(number<-1||number>bound.max){
   if(Math.abs(number)>=1e21)unsupported(`Unsupported ${option.name} value ${JSON.stringify(value)}`);
   report(context,`Value ${number.toFixed(6)} for parameter '${name}' out of range [-1 - ${bound.text}]`);
   report(context,`Error setting option ${name} to value ${value}.`);
   throw new ExecutionError('invalid-arguments','Could not write header (incorrect codec parameters ?): Result too large',{exitCode:ERANGE});
  }
  if(!Number.isSafeInteger(number))unsupported(`Unsupported ${option.name} value ${JSON.stringify(value)}: values beyond 2^53 are not implemented`);
  if(option.name==='-cluster_size_limit')clusterSizeLimit=number;else clusterTimeLimit=BigInt(number);
 }
 return {clusterSizeLimit,clusterTimeLimit};
}
/** A codec option of the output (-c/-codec with or without a stream specifier, -vcodec, -acodec, -scodec). */
export const isOutputCodecOption=(name:string):boolean=>/^-(c|codec)(?::[vas](?::\d+)?|:\d+)?$/.test(name)||['-vcodec','-acodec','-scodec'].includes(name);
/**
 * The codec option that applies to one output stream (fftools/ffmpeg_opt.c opt_match_per_stream: the last option whose
 * stream specifier matches the output stream, by type, type:ordinal or output index), null when none does and Native
 * would pick the muxer's default encoder.
 */
export function outputStreamCodec(options:readonly {readonly name:string;readonly value:string|null}[],kind:'video'|'audio'|'subtitle',ordinal:number,index:number):string|null{
 const letter=kind==='video'?'v':kind==='audio'?'a':'s';let codec:string|null=null;
 for(const option of options){
  if(!isOutputCodecOption(option.name))continue;
  const spec=option.name==='-vcodec'?'v':option.name==='-acodec'?'a':option.name==='-scodec'?'s':option.name.replace(/^-(codec|c):?/,'');
  const typed=/^([vas])(?::(\d+))?$/.exec(spec);
  if(spec===''||typed&&typed[1]===letter&&(typed[2]===undefined||Number(typed[2])===ordinal)||/^\d+$/.test(spec)&&Number(spec)===index)codec=option.value??'';
 }
 return codec;
}
/** The header failure Native reports for a stream outside the WebM codec list (after the output file is opened). */
export function failWebmCodecs(context:BackendContext):never{
 report(context,WEBM_CODEC_ERROR);
 throw new ExecutionError('invalid-arguments','Could not write header (incorrect codec parameters ?): Invalid argument',{exitCode:EINVAL});
}

/**
 * WebM output of an input none of the WebM routes (Ogg and Matroska stream copy, text subtitles) owns. Native stream
 * copy of FLAC, MP4 (H.264/AAC) and PCM, and explicit PCM/FLAC/ALAC encoding, fail in mkv_write_track: those are
 * answered with the same diagnostic and status once the output policy passed. Everything else is refused.
 */
export async function refuseWebmOutput(command:ParsedCommand,context:BackendContext,input:{readonly kind:'flac'|'mp4'|'pcm'|'other'}):Promise<never>{
 const output=command.outputs[0]!;
 let overwrite=false,noOverwrite=false;
 for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;}
 const codecs=output.options.filter(option=>isOutputCodecOption(option.name));
 const encoders=['pcm_s16le','pcm_s24le','pcm_s32le','pcm_f32le','pcm_s16be','pcm_u8','flac','alac'];
 const audioOnly=input.kind==='flac'||input.kind==='pcm';
 const plain=output.options.every(option=>['-c','-codec','-c:a','-acodec','-c:a:0','-f','-bitexact','-fflags','-map','-cluster_size_limit','-cluster_time_limit','-live','-dash','-c:v','-vcodec'].includes(option.name))&&command.inputs.length===1&&command.inputs[0]!.options.every(option=>option.name==='-f');
 // Each output stream takes the last matching codec option; a stream none matches goes to the default vorbis/vp8
 // encoder instead (-c:v copy on FLAC fails in the vorbis encoder, not in mkv_write_track). The one stream of an
 // audio-only input is audio stream 0 at output index 0; for MP4 only an unscoped -c copy is known to cover every stream.
 const audioCodec=outputStreamCodec(output.options,'audio',0,0);
 const known=plain&&codecs.every(option=>option.value==='copy'||audioOnly&&encoders.includes(option.value??''))&&(audioOnly?audioCodec!==null:input.kind==='mp4'&&codecs.some(option=>option.name==='-c'||option.name==='-codec'));
 if(!known){
  if(!codecs.length)unsupported('WebM output needs an encoder here: the webm muxer defaults to the vorbis and vp8 encoders, which are not implemented (WebM is written by stream copy from Ogg and Matroska/WebM inputs and from WebVTT/SRT/ASS subtitles)');
  unsupported('WebM output of this input is not implemented (WebM is written by stream copy of VP8/VP9/Opus/Vorbis from Ogg and Matroska/WebM inputs and from WebVTT/SRT/ASS subtitles)');
 }
 await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
 parseWebmMuxerOptions(output.options,context);
 return failWebmCodecs(context);
}

/** Track language from the stream "language" metadata (av_dict_get is case-insensitive), "und" when absent or empty. */
export function matroskaTrackLanguage(tags:readonly (readonly [string,string])[]):string{
 return tags.find(([key])=>key.toLowerCase()==='language')?.[1]??'';
}
/**
 * The A_VORBIS or A_OPUS track of an Ogg stream copied into Matroska or WebM: the CodecPrivate mkv_assemble_codecprivate
 * builds (Xiph-laced headers, OpusHead as is), CodecDelay from the initial padding, no DefaultDuration (no frame size),
 * and BitDepth 32 from the fltp sample format the decoders give the stream during find_stream_info.
 */
export function oggAudioTrack(stream:{readonly codec:'vorbis'|'opus';readonly extradata:Uint8Array;readonly sampleRate:number;readonly channels:number;readonly initialPadding:number},tags:readonly (readonly [string,string])[]):MatroskaTrack{
 let codecPrivate:Uint8Array|null=stream.extradata;
 if(stream.codec==='vorbis')codecPrivate=matroskaXiphCodecPrivate(stream.extradata,30);
 if(!codecPrivate)return unsupported('Vorbis extradata that avpriv_split_xiph_headers rejects ("Extradata corrupt.") is not implemented');
 return {type:'audio',codecId:stream.codec==='vorbis'?'A_VORBIS':'A_OPUS',codecPrivate,language:matroskaTrackLanguage(tags),isDefault:false,defaultDuration:null,
  audio:{channels:stream.channels,sampleRate:stream.sampleRate,bitDepth:32},...(stream.initialPadding?{initialPadding:stream.initialPadding}:{}),tags};
}
