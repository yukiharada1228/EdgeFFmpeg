// SPDX-License-Identifier: LGPL-2.1-or-later
// AC-3 encoding of WAV input (-c:a ac3 / ac3_fixed, or the ac3 default codec of the ac3 and matroska muxers) as the pinned
// FFmpeg 9.0.2 CLI drives it: the WAV PCM decoders and libswresample's sample format conversion to the encoders' fltp /
// s32p input (libswresample/audioconvert.c: exact integer and float widenings, llrintf/llrint with av_clipl_int32 for
// float to s32), the buffersink frame size (1536 samples; encode.c pad_last_frame silence-pads the short last frame),
// ff_ac3_encode_frame's pts = frame pts - initial_padding (256), encode_set_packet_props (the padded last frame lasts
// min(n + 256, 1536) with AV_PKT_DATA_SKIP_SAMPLES for the rest), and libavutil/opt.c set_string_number / write_number /
// set_string_bool for the b, dialnorm, dsur_mode, center_mixlev, surround_mixlev, stereo_rematrixing, channel_coupling and
// cpl_start_band options. Outputs: the raw ac3 muxer (ff_raw_write_packet), Matroska (A_AC3 with the encoder's
// initial_padding as CodecDelay and the last packet's DiscardPadding), the MOV family (movenc.c 'ac-3' with the dac3 box
// of mov_write_ac3_tag from the first packet and the priming edit) and MPEG-TS (stream type 0x81, the AC-3 registration
// descriptor, private_stream_1 PES). The eac3 encoder (-c:a eac3, or the default codec of the eac3 muxer) shares the pipeline
// with 256 * num_blocks sample frames: the raw eac3 muxer, Matroska (A_EAC3) and MP4 ('ec-3' with the dec3 box
// mov_write_eac3_tag builds from handle_eac3's packet headers, frames of fewer than six blocks concatenated into six-block
// samples). See ../../avcodec/NOTICE-AC3-ENCODER and ../../avcodec/NOTICE-EAC3-ENCODER.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {compileExpression,rescaleQRounding,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,MediaPacket} from '@edge-ffmpeg/avutil';
import {Ac3Encoder,Ac3EncodeError,ac3BitAllocationMayFail,ac3FrameSizer,planAc3Encoder,AC3_DEFAULT_CENTER_MIXLEV,AC3_DEFAULT_SURROUND_MIXLEV,AC3_ENCODER_CHANNEL_LAYOUTS,AC3_ENCODER_FRAME_SIZE,AC3_ENCODER_INITIAL_PADDING,AC3_ENCODER_SAMPLE_RATES} from '@edge-ffmpeg/avcodec';
import type {Ac3EncoderArithmetic,Ac3EncoderOptions,Ac3EncoderPlan} from '@edge-ffmpeg/avcodec';
import {createMatroskaClock,muxMatroska,muxMovVariant,muxRawAc3,openWav,WavError} from '@edge-ffmpeg/containers';
import type {MovVariantStream,MovWriterMode,Mp4MuxTrack} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {parseMp2BitRate} from './mp2-encode-packets.js';
import {parseAdtsBoolean} from './adts-output.js';
import {writeMpegTs} from './mpegts-output.js';
import type {MpegTsOrderedPacket,MpegTsPlan} from './mpegts-output.js';
import {mpegPsOutputFormat,writeMpegPs} from './mpegps-output.js';
import {MPEG_PS_FORMATS} from './mpegps-mux.js';
import type {MpegPsFormat} from './mpegps-mux.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
const audioCodecSpec=(name:string)=>/^-(c|codec)(?::.*)?$/.test(name)||name==='-acodec';
const streamOption=(base:string)=>new RegExp(`^-${base}(?::(?:a(?::0)?|0))?$`);
const ARITHMETIC:Readonly<Record<string,Ac3EncoderArithmetic>>={ac3:'float',ac3_fixed:'fixed',eac3:'float'};
export type Ac3EncoderName='ac3'|'ac3_fixed'|'eac3';
/** AC-3 encoder private options that change the bitstream syntax (xbsi, audio production info) or metadata: not ported. */
const REFUSED_OPTIONS=['mixing_level','room_type','per_frame_metadata','copyright','original','dmix_mode','ltrt_cmixlev','ltrt_surmixlev','loro_cmixlev','loro_surmixlev','dsurex_mode','dheadphone_mode','ad_conv_type','cutoff','audio_service_type'];
export type Ac3OutputFormat='ac3'|'eac3'|'matroska'|'mp4'|'mov'|'ipod'|'mpegts'|MpegPsFormat;
const formatOf=(file:{readonly options:readonly {readonly name:string;readonly value:string|null}[]})=>file.options.filter(option=>option.name==='-f').at(-1)?.value??null;
/** The muxer av_guess_format picks for an -f name or the output file extension (null for another muxer). */
function resolveFormat(format:string|null,path:string):Ac3OutputFormat|string|null{
 const programStream=mpegPsOutputFormat({url:path,options:format===null?[]:[{name:'-f',value:format}]});
 if(programStream)return programStream;
 if(format!==null)return format;
 const extension=/\.([^./]+)$/.exec(path)?.[1]?.toLowerCase()??'';
 if(extension==='ac3')return 'ac3';
 if(extension==='eac3'||extension==='ec3')return 'eac3';
 if(extension==='mka'||extension==='mkv')return 'matroska';
 if(extension==='mp4')return 'mp4';
 if(extension==='mov')return 'mov';
 if(['m4a','m4b'].includes(extension))return 'ipod';
 if(['ts','m2t','mts'].includes(extension))return 'mpegts';
 if(extension==='m2ts')return 'm2ts';
 return extension?`.${extension}`:null;
}
const wavInput=(file:ParsedCommand['inputs'][number])=>formatOf(file)==='wav'||formatOf(file)===null&&/\.wav$/i.test(file.url);
/**
 * The single output encodes AC-3: its last audio codec option names ac3, ac3_fixed or (for a WAV input) eac3, or it has
 * none and the muxer's default audio codec is ac3 (the ac3 and matroska muxers) or eac3 (the eac3 muxer) for a WAV input.
 */
export function ac3EncodeRequested(command:ParsedCommand):boolean{
 if(command.outputs.length!==1||command.inputs.length!==1)return false;
 const output=command.outputs[0]!,codec=output.options.filter(option=>codecOption(option.name)).at(-1)?.value??null;
 if(codec==='ac3'||codec==='ac3_fixed')return true;
 if(!wavInput(command.inputs[0]!))return false;
 if(codec==='eac3')return true;
 if(output.options.some(option=>audioCodecSpec(option.name)))return false;
 const format=resolveFormat(formatOf(output),output.url);
 return format==='ac3'||format==='eac3'||format==='matroska';
}

/** %g of the option bounds in av_opt_set's range message. */
const formatG=(value:number)=>String(value);
/** %f of a double (inf, -inf, nan as printf prints them). */
const formatF=(value:number)=>Number.isNaN(value)?'nan':value===Infinity?'inf':value===-Infinity?'-inf':value.toFixed(6);
/** llrint in the default round-to-nearest-even mode. */
function llrint(value:number):number{const lower=Math.floor(value),fraction=value-lower;return (fraction<0.5?lower:fraction>0.5?lower+1:lower%2===0?lower:lower+1)||0;}
interface NumberOption {readonly name:string;readonly min:number;readonly max:number;readonly defaultValue:number;readonly constants?:Readonly<Record<string,number>>}
/**
 * set_string_number + write_number for an AV_OPT_TYPE_INT / AV_OPT_TYPE_FLOAT option: a named constant of the option's
 * unit, else av_expr_parse_and_eval with the unit constants and default/max/min/none/all (EINVAL, exit 234, on a parse
 * failure or NaN), then the range check (ERANGE, exit 222) before llrint (INT) or the binary32 store (FLOAT).
 */
function parseNumberOption(value:string,option:NumberOption,kind:'int'|'float',numericProfile:ExpressionNumericProfile):number{
 let parsed:number|undefined=option.constants?.[value];
 if(parsed===undefined){
  const constants:Record<string,number>={...option.constants,default:option.defaultValue,max:option.max,min:option.min,none:0,all:-1};
  parsed=Number.NaN;
  try{parsed=compileExpression(value,{numericProfile,constants:Object.keys(constants)})(Float64Array.from(Object.values(constants)));}
  catch{/* reported below */}
  if(Number.isNaN(parsed))throw new ExecutionError('invalid-arguments',`Unable to parse "${option.name}" option value "${value}"`,{exitCode:234});
 }
 if(option.max<parsed||option.min>parsed)throw new ExecutionError('invalid-arguments',`Value ${formatF(parsed)} for parameter '${option.name}' out of range [${formatG(option.min)} - ${formatG(option.max)}]`,{exitCode:222});
 return kind==='int'?llrint(parsed):Math.fround(parsed);
}
const OPTIONS={
 dialnorm:{name:'dialnorm',min:-31,max:-1,defaultValue:-31},
 dsur_mode:{name:'dsur_mode',min:-1,max:2,defaultValue:-1,constants:{notindicated:0,on:2,off:1}},
 center_mixlev:{name:'center_mixlev',min:0,max:1,defaultValue:0.5946035575013605},
 surround_mixlev:{name:'surround_mixlev',min:0,max:1,defaultValue:0.5},
 channel_coupling:{name:'channel_coupling',min:-1,max:1,defaultValue:-1,constants:{auto:-1}},
 cpl_start_band:{name:'cpl_start_band',min:-1,max:15,defaultValue:-1,constants:{auto:-1}},
} as const satisfies Record<string,NumberOption>;

export interface Ac3EncodeRequest {
 readonly inputPath:string;readonly outputPath:string;readonly overwrite:boolean;readonly noOverwrite:boolean;readonly bitexact:boolean;
 readonly codec:Ac3EncoderName;readonly format:Ac3OutputFormat;readonly stripMetadata:boolean;
 readonly encoder:Omit<Ac3EncoderOptions,'channelMask'|'sampleRate'>;
}
/** Option validation; every refusal and option error happens before the input or any output is opened. */
export function compileAc3Request(command:ParsedCommand,numericProfile:ExpressionNumericProfile):Ac3EncodeRequest{
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('AC-3 encoding requires exactly one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!,inputPath=input.url,outputPath=output.url;
 if([inputPath,outputPath].some(path=>!path.startsWith('/')||path==='/'||path.split('/').includes('..')))unsupported('AC-3 encoding requires absolute normalized virtual paths');
 if(inputPath.replace(/\/{2,}/g,'/')===outputPath.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
 for(const option of [...command.global,...input.options,...output.options]){
  const flag=['-y','-n','-hide_banner','-bitexact','-vn','-sn','-dn','-an'].includes(option.name);
  if(flag?option.value!==null:typeof option.value!=='string')throw new ExecutionError('invalid-arguments','Invalid AC-3 encoding option value: '+option.name);
 }
 let overwrite=false,noOverwrite=false,bitexact=false,stripMetadata=false;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name!=='-hide_banner')unsupported('Unsupported AC-3 encoding global option: '+option.name);
 }
 for(const option of input.options){
  if(option.name==='-f'){if(option.value!=='wav')unsupported(`AC-3 encoding is implemented for WAV input only (-f ${option.value})`);}
  else unsupported('Unsupported AC-3 encoding input option: '+option.name);
 }
 let codec:string|null=null,bitRate:string|null=null;
 const values:Partial<Record<keyof typeof OPTIONS|'stereo_rematrixing',string>>={};
 const named=Object.fromEntries([...Object.keys(OPTIONS).filter(name=>name!=='center_mixlev'&&name!=='surround_mixlev'),'stereo_rematrixing'].map(name=>[name,streamOption(name)])) as Record<keyof typeof OPTIONS|'stereo_rematrixing',RegExp>;
 const mixLevels:{readonly name:string;readonly value:string|null}[]=[];
 outer:for(const option of output.options){
  if(codecOption(option.name)){codec=option.value;continue;}
  if(audioCodecSpec(option.name))unsupported(`Unsupported codec option for AC-3 encoding: ${option.name}`);
  for(const [name,pattern] of Object.entries(named))if(pattern.test(option.name)){values[name as keyof typeof values]=option.value!;continue outer;}
  // center_mixlev and surround_mixlev are AC-3-only private options: with the eac3 encoder Native leaves them unused
  // (not even parsed); they are checked below once the codec is known.
  if(/^-(center_mixlev|surround_mixlev)(?::(?:a(?::0)?|0))?$/.test(option.name)){mixLevels.push(option);continue;}
  const base=option.name.slice(1).split(':')[0]!;
  if(option.name==='-f')continue;
  if(/^-(?:b:(?:a(?::0)?|0)|ab)$/.test(option.name))bitRate=option.value;
  else if(option.name==='-b')unsupported('-b without a stream specifier sets the video bit rate; use -b:a for the AC-3 encoder');
  else if(REFUSED_OPTIONS.includes(base))unsupported(`The AC-3 encoder option ${option.name} is not implemented (it changes the bitstream information or the encoder's bandwidth/metadata syntax)`);
  else if(option.name==='-map'){if(!['0','0:0','0:a','0:a:0','0:a?','0:a:0?'].includes(option.value??''))unsupported('Only one mapping of the WAV audio stream is supported');}
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(option.name==='-map_metadata'){if(!['0','-1'].includes(option.value??''))unsupported('Unsupported AC-3 metadata mapping');stripMetadata=option.value==='-1';}
  else if(option.name==='-an')unsupported('AC-3 encoding requires the audio stream to be selected (-an leaves no stream)');
  else if(/^-(sample_fmt|ac|ar|channel_layout|ch_layout)(?::|$)/.test(option.name))unsupported(`${option.name} with the AC-3 encoder is not implemented (native converts the samples before encoding)`);
  else if(/^-(af|filter)(?::|$)/.test(option.name))throw new ExecutionError('unsupported-filter','Audio filters before AC-3 encoding are not implemented');
  else if(['-ss','-t','-to','-frames','-aframes','-frames:a'].includes(option.name))unsupported(`${option.name} with the AC-3 encoder is not implemented`);
  else if(!['-vn','-sn','-dn'].includes(option.name))unsupported('Unsupported AC-3 encoding output option: '+option.name);
 }
 if(codec===null){
  const format=resolveFormat(formatOf(output),outputPath);
  if(format!=='ac3'&&format!=='eac3'&&format!=='matroska')unsupported('AC-3 encoding requires -c:a ac3, ac3_fixed or eac3 for this output');
  codec=format==='eac3'?'eac3':'ac3';
 }
 if(codec!=='ac3'&&codec!=='ac3_fixed'&&codec!=='eac3')unsupported(`AC-3 encoding requires every audio codec option to name ac3, ac3_fixed or eac3, not ${JSON.stringify(codec)}`);
 const eac3=codec==='eac3';
 for(const option of mixLevels)values[option.name.slice(1).split(':')[0] as 'center_mixlev'|'surround_mixlev']=option.value!;
 if(eac3){delete values.center_mixlev;delete values.surround_mixlev;}
 const resolved=resolveFormat(formatOf(output),outputPath);
 // Encoder options apply when the encoder opens (EINVAL/ERANGE), before any muxer checks: they are refused first.
 const b=bitRate===null?0n:parseMp2BitRate(bitRate,numericProfile);
 const int=(key:keyof typeof OPTIONS)=>values[key]===undefined?undefined:parseNumberOption(values[key]!,OPTIONS[key],'int',numericProfile);
 const float=(key:'center_mixlev'|'surround_mixlev')=>values[key]===undefined?undefined:parseNumberOption(values[key]!,OPTIONS[key],'float',numericProfile);
 const encoder:Ac3EncodeRequest['encoder']={
  arithmetic:ARITHMETIC[codec]!,...(eac3?{eac3:true}:{}),bitRate:b,
  dialogueLevel:int('dialnorm')??-31,dolbySurroundMode:int('dsur_mode')??-1,
  centerMixLevel:float('center_mixlev')??AC3_DEFAULT_CENTER_MIXLEV,surroundMixLevel:float('surround_mixlev')??AC3_DEFAULT_SURROUND_MIXLEV,
  stereoRematrixing:values.stereo_rematrixing===undefined?true:parseAdtsBoolean('stereo_rematrixing',values.stereo_rematrixing),
  channelCoupling:int('channel_coupling')??-1,cplStartBand:int('cpl_start_band')??-1,
 };
 // The ac3 muxer with eac3 packets and the eac3 muxer with ac3 packets fail when the header is written (after the encoder
 // opened): executeAc3Encode refuses them once the encoder plan exists.
 if(eac3){
  if(resolved===null||!['ac3','eac3','matroska','mp4'].includes(resolved))unsupported(`E-AC-3 output to ${resolved===null?'this output':JSON.stringify(resolved)} is not implemented (raw .eac3/.ec3, .mka/.mkv and .mp4 are)`);
 }else{
  if(resolved==='m2ts')unsupported('M2TS output (m2ts_mode, selected by the .m2ts extension) is not implemented; use a .ts name');
  if(resolved===null||!['ac3','eac3','matroska','mp4','mov','ipod','mpegts',...MPEG_PS_FORMATS].includes(resolved))unsupported(`AC-3 output to ${resolved===null?'this output':JSON.stringify(resolved)} is not implemented (raw .ac3, .mka/.mkv, .mp4, .mov, .m4a, .ts and the MPEG program streams .mpg/.vob/.dvd are)`);
 }
 const format=resolved as Ac3OutputFormat;
 if(format==='matroska'&&!bitexact)unsupported('Matroska output requires -bitexact or -fflags +bitexact: native SegmentUID and TrackUID values are random otherwise');
 return {inputPath,outputPath,overwrite,noOverwrite,bitexact,codec:codec as Ac3EncoderName,format,stripMetadata,encoder};
}
function waitIo<T>(pending:PromiseLike<T>,signal:AbortSignal):Promise<T>{return new Promise((resolve,reject)=>{const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});void Promise.resolve(pending).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});if(signal.aborted){signal.removeEventListener('abort',abort);abort();}});}

type PcmCodec='pcm_u8'|'pcm_s16le'|'pcm_s24le'|'pcm_s32le'|'pcm_f32le'|'pcm_f64le';
const BYTES:Readonly<Record<PcmCodec,number>>={pcm_u8:1,pcm_s16le:2,pcm_s24le:3,pcm_s32le:4,pcm_f32le:4,pcm_f64le:8};
/** llrint(x) with av_clipl_int32 (the swresample float to s32 conversion); x is already scaled. */
function clipInt32(x:number):number{if(Number.isNaN(x))return -2147483648;const r=llrint(x);return r>2147483647?2147483647:r< -2147483648?-2147483648:r;}
/**
 * One sample of the WAV stream converted to the encoder input: fltp for ac3 (s16/s24/s32/u8 scaled exactly as
 * audioconvert.c does, f64 narrowed), s32p for ac3_fixed (integer widenings; llrintf(x * 2^31) / llrint for float input,
 * clipped to int32).
 */
export function ac3InputSample(data:DataView,at:number,codec:PcmCodec,arithmetic:Ac3EncoderArithmetic):number{
 const float=arithmetic==='float';
 switch(codec){
  case 'pcm_s16le':{const v=data.getInt16(at,true);return float?v/32768:v*65536;}
  case 'pcm_s24le':{const v=((data.getUint8(at)|data.getUint8(at+1)<<8|data.getUint8(at+2)<<16)<<8);return float?v/2147483648:v;}
  case 'pcm_s32le':{const v=data.getInt32(at,true);return float?Math.fround(v)/2147483648:v;}
  case 'pcm_u8':{const v=data.getUint8(at)-128;return float?v/128:v*16777216;}
  case 'pcm_f32le':{const v=data.getFloat32(at,true);return float?v:clipInt32(Math.fround(v*2147483648));}
  case 'pcm_f64le':{const v=data.getFloat64(at,true);return float?Math.fround(v):clipInt32(v*2147483648);}
 }
}
interface WavSource {readonly codec:PcmCodec;readonly channels:number;readonly channelMask:number;readonly sampleRate:number;readonly samples:bigint;frames(arithmetic:Ac3EncoderArithmetic,frameSamples:number,signal:AbortSignal):AsyncGenerator<{planes:(Float32Array|Int32Array)[];samples:number}>}
/** The accepted WAV input: a PCM codec in one of the encoders' channel layouts and sample rates. */
async function openWavSource(reader:ReadHandle,request:Ac3EncodeRequest,context:BackendContext):Promise<WavSource>{
 const maxReadBytes=Math.min(65536,context.budget.maxBufferBytes);
 let wav;
 try{wav=await openWav(reader,{maxReadBytes,signal:context.signal});}
 catch(error){if(error instanceof WavError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}
 const info=wav.info;
 if(!Object.hasOwn(BYTES,info.codec))unsupported(`AC-3 encoding of ${info.codec} WAV input is not implemented (pcm_u8, pcm_s16le, pcm_s24le, pcm_s32le, pcm_f32le and pcm_f64le are)`);
 const codec=info.codec as PcmCodec,channels=info.channels,bytes=BYTES[codec],block=bytes*channels;
 if(info.blockAlign!==block)unsupported('WAV block alignment other than the sample size is not implemented');
 // guess_layout_max 2: a WAVE_FORMAT_PCM file (or a zero mask) gets the default mono/stereo layout, nothing above two channels.
 const mask=info.channelMask!==null&&info.channelMask!==0?info.channelMask:channels===1?0x4:channels===2?0x3:null;
 if(mask===null)unsupported(`AC-3 encoding of ${channels} channels without a WAVE_FORMAT_EXTENSIBLE channel mask is not implemented (native negotiates an AC-3 layout for the unknown layout)`);
 if(!AC3_ENCODER_CHANNEL_LAYOUTS.includes(mask!)||popcount(mask!)!==channels)unsupported(`AC-3 encoding of channel layout 0x${mask!.toString(16)} is not implemented: native remixes it to an AC-3 layout through swresample (mono, stereo, 2.1, 3.0, 2/1, quad, 2/2, 4.0, 5.0, 5.1 and their LFE variants are accepted)`);
 if(!AC3_ENCODER_SAMPLE_RATES.includes(info.sampleRate))unsupported(`The AC-3 encoders take ${AC3_ENCODER_SAMPLE_RATES.join(', ')} Hz; native's automatic resampling from ${info.sampleRate} Hz is not implemented`);
 if(info.tags&&!request.stripMetadata&&request.format!=='ac3'&&!(MPEG_PS_FORMATS as readonly string[]).includes(request.format))unsupported('WAV input metadata (LIST/INFO tags) cannot yet be written with AC-3 output; use -map_metadata -1');
 const samples=info.durationSamples,chunk=Math.max(block,Math.floor(maxReadBytes/block)*block);
 return {codec,channels,channelMask:mask!,sampleRate:info.sampleRate,samples,
  async *frames(arithmetic,frameSamples,signal){
   const make=()=>Array.from({length:channels},()=>arithmetic==='float'?new Float32Array(frameSamples):new Int32Array(frameSamples));
   let planes=make(),fill=0,pending=new Uint8Array(0),total=0n;
   for await(const packet of wav.packets(0n,chunk)){
    signal.throwIfAborted();
    let data=packet.data;
    if(pending.length){const joined=new Uint8Array(pending.length+data.length);joined.set(pending);joined.set(data,pending.length);data=joined;pending=new Uint8Array(0);}
    const view=new DataView(data.buffer,data.byteOffset,data.byteLength),whole=Math.floor(data.length/block);
    for(let s=0;s<whole;s++){
     for(let ch=0;ch<channels;ch++)planes[ch]![fill]=ac3InputSample(view,s*block+ch*bytes,codec,arithmetic);
     if(++fill===frameSamples){yield {planes,samples:fill};planes=make();fill=0;}
    }
    total+=BigInt(whole);
    if(whole*block<data.length)pending=data.slice(whole*block);
   }
   if(fill)yield {planes,samples:fill};
   if(total!==samples)throw new ExecutionError('invalid-data','WAV input changed between encoding passes');
  }};
}
const popcount=(v:number)=>{let n=0;for(;v;v&=v-1)n++;return n;};
/** encode_set_packet_props for the padded last frame: duration += initial_padding, capped at frame_size. */
export const ac3LastDuration=(samples:number)=>lastFrameDuration(samples,AC3_ENCODER_FRAME_SIZE);
/** The same for any frame_size (256 * num_blocks for E-AC-3). */
export const lastFrameDuration=(samples:number,frameSamples:number)=>Math.min(samples+AC3_ENCODER_INITIAL_PADDING,frameSamples);
interface EncodedPacket {readonly data:Uint8Array;readonly pts:bigint;readonly duration:number;readonly discardPadding:number}
function createEncoder(source:Pick<WavSource,'channelMask'|'sampleRate'>,request:Ac3EncodeRequest):Ac3Encoder{
 try{return new Ac3Encoder({...request.encoder,channelMask:source.channelMask,sampleRate:source.sampleRate});}
 catch(error){throw new ExecutionError('unsupported-command',error instanceof Error?error.message:String(error));}
}
/**
 * Encoded packets: pts = frame pts - 256, duration frame_size (1536, or 256 * num_blocks for E-AC-3; the padded last frame:
 * min(n + 256, frame_size) and its discard).
 */
async function* encodePackets(source:WavSource,request:Ac3EncodeRequest,signal:AbortSignal):AsyncGenerator<EncodedPacket>{
 const encoder=createEncoder(source,request),frameSamples=encoder.plan.frameSamples;let pts=0n;
 for await(const frame of source.frames(request.encoder.arithmetic,frameSamples,signal)){
  signal.throwIfAborted();
  let data:Uint8Array;
  try{data=encoder.encodeFrame(frame.planes).slice();}
  catch(error){
   // ff_ac3_encode_frame's AVERROR(EINVAL): "Error encoding a frame: Invalid argument", exit 234.
   if(error instanceof Ac3EncodeError&&error.code==='bit-allocation')throw new ExecutionError('invalid-arguments',error.message,{exitCode:234});
   throw error;
  }
  const duration=frame.samples===frameSamples?frameSamples:lastFrameDuration(frame.samples,frameSamples);
  yield {data,pts:pts-BigInt(AC3_ENCODER_INITIAL_PADDING),duration,discardPadding:frameSamples-duration};
  pts+=BigInt(frame.samples);
 }
}
/** Packet sizes and durations of the whole stream, known before encoding (CBR; 44.1 kHz alternates two sizes). */
function streamLayout(plan:Ac3EncoderPlan,samples:bigint):{sizes:number[];durations:number[]}{
 const unit=BigInt(plan.frameSamples),frames=Number((samples+unit-1n)/unit),next=ac3FrameSizer(plan),sizes:number[]=[],durations:number[]=[];
 const tail=Number(samples-BigInt(Math.max(0,frames-1))*unit);
 for(let i=0;i<frames;i++){sizes.push(next());durations.push(i<frames-1||tail===plan.frameSamples?plan.frameSamples:lastFrameDuration(tail,plan.frameSamples));}
 return {sizes,durations};
}
/** mov_write_ac3_tag's dac3 payload from the first frame: fscod, bsid, bsmod, acmod, lfeon, bit_rate_code, 5 reserved bits. */
function dac3(plan:Ac3EncoderPlan):Uint8Array{
 const bits=(plan.srCode<<22)|(8<<17)|(0<<14)|(plan.channelMode<<11)|((plan.lfeOn?1:0)<<10)|((plan.frameSizeCode>>1)<<5);
 return Uint8Array.of(0,0,0,11,0x64,0x61,0x63,0x33,(bits>>16)&0xff,(bits>>8)&0xff,bits&0xff);
}
/**
 * mov_write_eac3_tag's dec3 box for the encoder's independent substream 0: data_rate is the largest bit_rate / 1000 the
 * AC-3 parser derives from any packet (8 * frame_size * sample_rate / (num_blocks * 256)); bsmod 0, no dependent
 * substreams and no complexity index.
 */
export function eac3Dec3(plan:Ac3EncoderPlan,frameSizes:readonly number[]):Uint8Array{
 let dataRate=0;
 for(const size of frameSizes)dataRate=Math.max(dataRate,Math.floor(Math.floor(8*size*plan.sampleRate/plan.frameSamples)/1000));
 const bits=[[13,dataRate&0xffff],[3,0],[2,plan.srCode],[5,plan.bitstreamId],[1,0],[1,0],[3,0],[3,plan.channelMode],[1,plan.lfeOn?1:0],[3,0],[4,0],[1,0]] as const;
 const payload=new Uint8Array(5);let at=0;
 for(const [n,value] of bits)for(let i=n-1;i>=0;i--){if((value>>i)&1)payload[at>>3]=payload[at>>3]!|(0x80>>(at&7));at++;}
 return Uint8Array.of(0,0,0,13,0x64,0x65,0x63,0x33,...payload);
}
/**
 * handle_eac3's concatenation: E-AC-3 frames of fewer than six blocks are joined into six-block samples (pts of the first,
 * the summed duration); a trailing incomplete sample is never written.
 */
function movSampleGroups(plan:Ac3EncoderPlan):number{return plan.eac3&&plan.numBlocks!==6?6/plan.numBlocks:1;}

/** -c:a ac3 / ac3_fixed / eac3 (or the default ac3 or eac3 codec) from a WAV input. */
export async function executeAc3Encode(command:ParsedCommand,context:BackendContext,numericProfile:ExpressionNumericProfile):Promise<readonly string[]>{
 const request=compileAc3Request(command,numericProfile);
 const {bitexact}=request,signal=context.signal,budget=context.budget;
 if(numericProfile!=='darwin-arm64'&&request.encoder.arithmetic==='float')unsupported(request.codec==='eac3'?'The eac3 encoder (float only) models the darwin-arm64 reference floating point (NEON FFT and fused multiply-adds) only':'The ac3 (float) encoder models the darwin-arm64 reference floating point (NEON FFT and fused multiply-adds) only; use ac3_fixed');
 signal.throwIfAborted();
 const handle=await waitIo(context.filesystem.openRead(request.inputPath),signal);
 const reader:ReadHandle=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)});
 const head=reader.size>=12n?await waitIo(reader.readAt(0n,12,signal),signal):new Uint8Array(0);
 if(String.fromCharCode(...head.subarray(0,4))!=='RIFF'||String.fromCharCode(...head.subarray(8,12))!=='WAVE')unsupported('AC-3 encoding is implemented for WAV (PCM) input only');
 const source=await openWavSource(reader,request,context);
 if(source.samples===0n)unsupported('AC-3 encoding of an empty WAV input is not implemented');
 let plan:Ac3EncoderPlan;
 try{plan=planAc3Encoder({...request.encoder,channelMask:source.channelMask,sampleRate:source.sampleRate});}
 catch(error){
  // validate_options' "invalid bit rate" (E-AC-3): avcodec_open2 fails with EINVAL, exit 234.
  if(error instanceof Ac3EncodeError&&error.message.startsWith('invalid bit rate'))throw new ExecutionError('invalid-arguments',error.message,{exitCode:234});
  throw new ExecutionError('unsupported-command',error instanceof Error?error.message:String(error));
 }
 for(const warning of plan.warnings)context.reportDiagnostic?.({code:'encoder-warning',message:warning});
 const format=request.format;
 // FF_OFMT_FLAG_ONLY_DEFAULT_CODECS: init_muxer fails with EINVAL (exit 234) after the encoder opened; Native leaves an
 // empty file, the port writes nothing.
 if(format==='ac3'&&plan.eac3||format==='eac3'&&!plan.eac3)throw new ExecutionError('invalid-arguments',`${format} muxer supports only codec ${format} for type audio`,{exitCode:234});
 if(format==='mov'&&source.channels>2)unsupported('MOV output of AC-3 with more than two channels (SoundDescription version 2) is not implemented; use .mp4');
 // A bit rate too low for the channel layout can make ff_ac3_encode_frame fail; a first pass finds such a frame before
 // any output exists (Native fails mid-stream, exit 234).
 if(ac3BitAllocationMayFail(plan))for await(const packet of encodePackets(source,request,signal))void packet;
 const maxWriteBytes=budget.maxBufferBytes,sampleRate=source.sampleRate,timeBase={num:1n,den:BigInt(sampleRate)};
 const layout=streamLayout(plan,source.samples);
 if(format==='mpegts'){
  const tsPlan={input:command.inputs[0]!,output:command.outputs[0]!,declared:null,overwrite:request.overwrite,noOverwrite:request.noOverwrite,maps:[],codecs:[],video:false,audio:true,subtitle:false,data:false,autoBsf:true} satisfies MpegTsPlan;
  const tb90k={num:1n,den:90000n};
  const prepare=async()=>(async function*():AsyncGenerator<MpegTsOrderedPacket>{
   for await(const packet of encodePackets(source,request,signal)){
    const pts=rescaleQRounding(packet.pts,timeBase,tb90k,AV_ROUND_NEAR_INF),data=packet.data;
    yield {stream:0,pts,dts:pts,key:true,duration:rescaleQRounding(BigInt(packet.duration),timeBase,tb90k,AV_ROUND_NEAR_INF),read:()=>data};
   }
  })();
  return writeMpegTs(context,tsPlan,[{kind:'audio',codec:'ac3',extradata:null,sampleRate,frameSize:AC3_ENCODER_FRAME_SIZE,language:null}],prepare);
 }
 if((MPEG_PS_FORMATS as readonly string[]).includes(format)){
  // The encoder exports no CPB properties: mpeg_mux_init estimates the mux rate from codecpar->bit_rate.
  const tb90k={num:1n,den:90000n};
  const prepare=async()=>(async function*(){
   for await(const packet of encodePackets(source,request,signal)){
    const pts=rescaleQRounding(packet.pts,timeBase,tb90k,AV_ROUND_NEAR_INF),data=packet.data;
    yield {stream:0,pts,dts:pts,key:true,read:()=>data};
   }
  })();
  return writeMpegPs(context,{url:request.outputPath,format:format as MpegPsFormat,overwrite:request.overwrite,noOverwrite:request.noOverwrite},[{kind:'audio',codec:'ac3',bitRate:plan.bitRate,cpb:null}],prepare);
 }
 let movPlan:Mp4MuxTrack[]|null=null;
 if(format==='mp4'||format==='mov'||format==='ipod'){
  let position=44n,pts=-BigInt(AC3_ENCODER_INITIAL_PADDING);
  const maxSamples=Math.max(1,Math.floor(budget.maxResidentBytes/64)),group=movSampleGroups(plan);
  if(layout.sizes.length>maxSamples)throw new ExecutionError('resource-budget','AC-3 sample table exceeds the resident budget');
  const samples=[];let presentationEnd=0n;
  for(let i=0;i+group<=layout.sizes.length;i+=group){
   let size=0,duration=0;for(let j=i;j<i+group;j++){size+=layout.sizes[j]!;duration+=layout.durations[j]!;}
   // ff_mov_write_packet takes end_pts from the duration of the packet that completed the sample (the last frame joined),
   // and stts from the summed duration of the joined packet.
   presentationEnd=pts+BigInt(layout.durations[i+group-1]!);
   samples.push({size,position,pts,dts:pts,duration,flags:1,sourceSkipSamples:null});position+=BigInt(size);pts+=BigInt(duration);
  }
  if(!samples.length)unsupported('MP4 output of an E-AC-3 stream shorter than one six-block sample is not implemented (Native writes no sample)');
  movPlan=[{info:{index:0,id:1,type:'audio',codecTag:plan.eac3?'ec-3':'ac-3',width:0,height:0,timeBase,duration:pts,sampleCount:BigInt(samples.length),sampleEntry:plan.eac3?new Uint8Array([0,0,0,8,0x65,0x63,0x2d,0x33]):new Uint8Array([0,0,0,8,0x61,0x63,0x2d,0x33])},samples,...(group>1?{presentationEnd,editEnd:presentationEnd}:{})}];
 }
 await assertOutputPolicy(context,request.outputPath,request.overwrite,request.noOverwrite);
 const group=await openOutputGroup(context.filesystem,[request.outputPath],request.overwrite,signal);
 try{
  const writer=group.writers[0]!,packets=encodePackets(source,request,signal);
  if(format==='ac3'||format==='eac3'){
   await muxRawAc3(writer,(async function*(){for await(const packet of packets)yield packet.data;})(),{maxWriteBytes,signal});
  }else if(movPlan){
   const stream:MovVariantStream=plan.eac3
    ?{codec:'eac3',tag:'ec-3',extradata:eac3Dec3(plan,layout.sizes),bitRate:BigInt(plan.bitRate),width:0,height:0,compressorName:new Uint8Array(0),channels:source.channels,sampleRate,frameSize:plan.frameSamples}
    :{codec:'ac3',tag:'ac-3',extradata:dac3(plan),bitRate:BigInt(plan.bitRate),width:0,height:0,compressorName:new Uint8Array(0),channels:source.channels,sampleRate,frameSize:AC3_ENCODER_FRAME_SIZE};
   const group=movSampleGroups(plan),planned=movPlan[0]!.samples.length;
   const media=(async function*():AsyncGenerator<MediaPacket>{
    let pending:EncodedPacket[]=[],written=0;
    for await(const packet of packets){
     pending.push(packet);if(pending.length<group)continue;
     const data=new Uint8Array(pending.reduce((sum,p)=>sum+p.data.length,0));let at=0;for(const p of pending){data.set(p.data,at);at+=p.data.length;}
     const duration=pending.reduce((sum,p)=>sum+p.duration,0),first=pending[0]!;pending=[];
     if(++written>planned)throw new Error('E-AC-3 MP4 samples differ from the planned layout');
     yield {streamIndex:0,data,pts:first.pts,dts:first.pts,duration:BigInt(duration),timeBase,flags:1};
    }
   })();
   await muxMovVariant(writer,movPlan,[stream],media,{mode:format as MovWriterMode,bitexact,maxMetadataBytes:Math.max(65536,Math.min(0x7fffffff,Math.floor(budget.maxResidentBytes/4))),maxPacketBytes:movPlan[0]!.samples.reduce((max,sample)=>Math.max(max,sample.size),3840),maxWriteBytes,signal});
  }else{
   const clock=createMatroskaClock(1);
   const timed=async function*(){for await(const packet of packets){const muxed=clock.packet(0,{pts:packet.pts,dts:packet.pts,duration:BigInt(packet.duration),timeBase,keyframe:true,data:packet.data},'audio',false);yield packet.discardPadding?{...muxed,discardPadding:packet.discardPadding}:muxed;}};
   await muxMatroska(writer,[{type:'audio',codecId:plan.eac3?'A_EAC3':'A_AC3',codecPrivate:new Uint8Array(0),language:'und',isDefault:false,defaultDuration:{num:BigInt(plan.frameSamples),den:BigInt(sampleRate)},audio:{channels:source.channels,sampleRate,bitDepth:32},initialPadding:AC3_ENCODER_INITIAL_PADDING,tags:[['encoder',`Lavc ${request.codec}`]]}],timed(),{globalTags:[],maxOutputBytes:Math.max(1024,Math.floor(budget.maxResidentBytes/4)),maxWriteBytes,signal});
  }
  await group.commit();return [request.outputPath];
 }catch(error){
  if(error instanceof OutputGroupError)throw error;
  try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('AC-3 output cleanup failed',group.effects(),error,[cleanup]);}
  throw error;
 }
}
