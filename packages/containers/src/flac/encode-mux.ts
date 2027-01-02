// SPDX-License-Identifier: LGPL-2.1-or-later
/* Encoding FLAC muxer: pinned FFmpeg 946fcce07b6dcd0331c8cc609192aeff5e1924f8 libavformat/flacenc.c (flac_init's
 * WAVEFORMATEXTENSIBLE_CHANNEL_MASK tag, flac_write_header, flac_finish_header, flac_write_audio_packet and the
 * seekable flac_write_trailer STREAMINFO rewrite), flacenc_header.c, vorbiscomment.c and the flac encoder AVOptions of
 * libavcodec/flacenc.c. See ../../NOTICE-FLAC-ENCODER.
 *
 * Native writes the encoder's initial STREAMINFO, the frames, then seeks back to byte 8 to store the flushed
 * STREAMINFO (MD5, frame size bounds, sample count). Outputs here are sequential, so the samples are encoded twice:
 * the first pass only computes the flushed STREAMINFO, the second writes the file and must reproduce it.
 */
import type {WriteHandle} from '@edge-ffmpeg/core';
import type {AudioOutputCodec,MediaPacket,PcmCodec} from '@edge-ffmpeg/avutil';
import {FlacEncoder,FlacEncoderError,getPcmFormat} from '@edge-ffmpeg/avcodec';
import type {FlacLpcType,FlacOrderMethod} from '@edge-ffmpeg/avcodec';
import {containerRefusal,defineContainer} from '../registry-descriptor.js';
import type {ContainerEncoding,ContainerOption,ContainerOutputStream} from '../registry-descriptor.js';
/** The flac encoder AVOptions accepted on the output; every other codec option stays an unsupported output option. */
export const flacEncoderOptions=['-compression_level','-lpc_type','-prediction_order_method','-ch_mode','-exact_rice_parameters','-multi_dim_quant','-lpc_passes'] as const;
export interface FlacEncoderSettings {readonly compressionLevel:number;readonly lpcType?:FlacLpcType;readonly predictionOrderMethod?:FlacOrderMethod}
const software='Lavf63.1.102';
const EINVAL=234,ERANGE=222;
const invalid=(message:string)=>containerRefusal(message,EINVAL);
/** printf("%g") for the integer bounds av_opt_set prints. */
const printG=(value:number):string=>{if(Math.abs(value)<1e6)return String(value);const [mantissa,exponent]=value.toExponential(5).split('e') as [string,string];return `${mantissa.replace(/\.?0+$/,'')}e${exponent[0]}${exponent.slice(1).padStart(2,'0')}`;};
/** AVOption integers: decimal literals only (expressions and fractions are refused); write_number's range error is ERANGE (exit 222). */
const integer=(option:ContainerOption,min:number,max:number):number=>{
 const value=option.value??'';
 if(!/^[+-]?\d{1,10}$/.test(value))throw containerRefusal(`Unsupported value for ${option.name}: ${value}`);
 const parsed=Number(value);
 if(parsed<min||parsed>max)throw containerRefusal(`Value ${parsed.toFixed(6)} for parameter '${option.name.slice(1)}' out of range [${printG(min)} - ${printG(max)}]`,ERANGE);
 return parsed;
};
const named=(option:ContainerOption,constants:Readonly<Record<string,number>>,min:number,max:number):number=>Object.hasOwn(constants,option.value??'')?constants[option.value!]!:integer(option,min,max);
const booleanValue=(option:ContainerOption):boolean=>{const value=option.value??'';if(value==='true')return true;if(value==='false')return false;return integer(option,0,1)===1;};
const lpcTypeNames=['none','fixed','levinson'] as const,orderMethodNames=['estimation','2level','4level','8level','search','log'] as const;
/** Parse the output's flac encoder options (last occurrence wins, as AVOptions do) and refuse what is not ported. */
export function parseFlacEncoderOptions(options:readonly ContainerOption[]):FlacEncoderSettings{
 let level=-1,lpcType=-1,orderMethod=-1;
 for(const option of options){
  switch(option.name){
   case '-compression_level':level=integer(option,-2147483648,2147483647);break;
   case '-lpc_type':lpcType=named(option,{none:0,fixed:1,levinson:2,cholesky:3},-1,3);break;
   case '-prediction_order_method':orderMethod=named(option,{estimation:0,'2level':1,'4level':2,'8level':3,search:4,log:5},-1,5);break;
   case '-ch_mode':if(named(option,{auto:-1,indep:0,left_side:1,right_side:2,mid_side:3},-1,3)!==-1)throw containerRefusal('FLAC encoder ch_mode other than auto is not implemented');break;
   case '-exact_rice_parameters':if(booleanValue(option))throw containerRefusal('FLAC encoder exact_rice_parameters is not implemented');break;
   case '-multi_dim_quant':if(booleanValue(option))throw containerRefusal('FLAC encoder multi_dim_quant is not implemented');break;
   case '-lpc_passes':if(integer(option,1,2147483647)>1)throw containerRefusal('FLAC encoder lpc_passes above 1 is not implemented (only Cholesky analysis uses it)');break;
   default:throw containerRefusal(`Unsupported output option: ${option.name}`);
  }
 }
 const effective=level<0?5:level;
 if(effective>12)throw invalid(`invalid compression level: ${effective}`);
 if(lpcType===3)throw containerRefusal('FLAC encoder Cholesky LPC analysis is not implemented');
 // Levels 1 and 2 have min_prediction_order 0: Levinson LPC then indexes order -1 (undefined behaviour upstream).
 if((lpcType===2)&&effective>=1&&effective<=2)throw containerRefusal('FLAC encoder Levinson LPC with minimum prediction order 0 (compression levels 1 and 2) is not implemented');
 return Object.freeze({compressionLevel:effective,...(lpcType>=0?{lpcType:lpcTypeNames[lpcType]!}:{}),...(orderMethod>=0?{predictionOrderMethod:orderMethodNames[orderMethod]!}:{})});
}
/** Whether flac_encode_init selects Levinson LPC (explicitly, or by default from compression level 3 up). */
export function usesLevinson(settings:FlacEncoderSettings):boolean{return settings.lpcType===undefined?settings.compressionLevel>=3:settings.lpcType==='levinson';}
/** ff_flac_is_native_layout. */
const nativeLayouts=new Set([0x4n,0x3n,0x7n,0x33n,0x607n,0x60fn,0x70fn,0x63fn]);
/** flac_init: a native-order mask within the WAVEFORMATEXTENSIBLE bits that FLAC's channel order cannot express is tagged. */
export function flacChannelMaskTag(mask:number|bigint|null):string|null{
 if(mask===null)return null;const value=BigInt(mask);
 if(value===0n||(value&~0x3ffffn)!==0n||nativeLayouts.has(value))return null;
 return '0x'+value.toString(16);
}
function utf8(text:string):Uint8Array{return new TextEncoder().encode(text);}
/**
 * fLaC, STREAMINFO, VORBIS_COMMENT and the default 8192-byte padding, as flac_write_header/flac_finish_header write them.
 * `comments` replaces the default comment list (the encoder tag unless bitexact, then the mask tag) with the muxer's
 * final global metadata after ff_metadata_conv, in dictionary order, as byte strings (one code unit per byte).
 */
export function flacEncodedHeader(streamInfo:Uint8Array,options:{readonly bitexact:boolean;readonly channelMask:number|bigint|null;readonly comments?:readonly (readonly [string,string])[]}):Uint8Array{
 if(streamInfo.length!==34)throw new RangeError('Invalid FLAC STREAMINFO');
 const vendor=utf8(options.bitexact?'ffmpeg':software),entries:Uint8Array[]=[];
 if(options.comments){
  for(const [key,value] of options.comments)entries.push(Uint8Array.from(key+'='+value,character=>{const code=character.charCodeAt(0);if(code>255)throw new RangeError('FLAC comments must be byte strings');return code;}));
 }else{
  // ffmpeg sets the format-level encoder tag before avformat_init_output; flac_init appends the mask tag after it.
  if(!options.bitexact)entries.push(utf8('encoder='+software));
  const tag=flacChannelMaskTag(options.channelMask);if(tag)entries.push(utf8('WAVEFORMATEXTENSIBLE_CHANNEL_MASK='+tag));
 }
 const commentBytes=8+vendor.length+entries.reduce((sum,entry)=>sum+4+entry.length,0),padding=8192;
 const out=new Uint8Array(8+34+4+commentBytes+4+padding),view=new DataView(out.buffer);
 out.set([0x66,0x4c,0x61,0x43,0,0,0,34]);out.set(streamInfo,8);
 let at=42;out[at]=padding?0x04:0x84;out[at+1]=commentBytes>>16;out[at+2]=(commentBytes>>8)&255;out[at+3]=commentBytes&255;at+=4;
 view.setUint32(at,vendor.length,true);at+=4;out.set(vendor,at);at+=vendor.length;view.setUint32(at,entries.length,true);at+=4;
 for(const entry of entries){view.setUint32(at,entry.length,true);at+=4;out.set(entry,at);at+=entry.length;}
 out[at]=0x81;out[at+1]=padding>>16;out[at+2]=(padding>>8)&255;out[at+3]=padding&255;
 return out;
}
const sampleFormat=(codec:PcmCodec):'s16'|'s32'=>codec==='pcm_s16le'?'s16':'s32';
/** The encoder's intermediate stream is always the PCM encoder input chosen by `encoder.input`; a coded codec is a wiring error. */
const pcmInput=(codec:AudioOutputCodec):PcmCodec=>{if(codec==='adpcm_ima_wav'||codec==='adpcm_ms'||codec==='mp2'||codec==='pcm_dvd'||codec==='pcm_bluray'||codec.endsWith('_planar'))throw new FlacEncoderError('invalid-arguments',`FLAC encoder input cannot be ${codec}`);return codec as PcmCodec;};
/** Regroup intermediate PCM packets into encoder frames of frameSize samples (the last may be shorter), as the
 * buffersink frame size does in ffmpeg; frames alias one reusable buffer and are consumed before the next. */
async function* encoderFrames(packets:AsyncIterable<MediaPacket>,blockAlign:number,frameSize:number,signal:AbortSignal):AsyncIterable<{readonly data:Uint8Array;readonly samples:number}>{
 const buffer=new Uint8Array(frameSize*blockAlign);let used=0;
 for await(const packet of packets){
  signal.throwIfAborted();
  const data=packet.data;if(data.length%blockAlign)throw new FlacEncoderError('invalid-arguments','Invalid FLAC encoder PCM packet');
  for(let at=0;at<data.length;){const count=Math.min(buffer.length-used,data.length-at);buffer.set(data.subarray(at,at+count),used);used+=count;at+=count;if(used===buffer.length){yield {data:buffer,samples:frameSize};used=0;}}
 }
 if(used)yield {data:buffer.subarray(0,used),samples:used/blockAlign};
}
export interface FlacEncodeMuxOptions {readonly maxWriteBytes:number;readonly signal:AbortSignal;readonly encoding:ContainerEncoding;
 /** The VORBIS_COMMENT entries (see flacEncodedHeader); absent, the default encoder and mask tags. */
 readonly comments?:readonly (readonly [string,string])[]}
/** Encode intermediate PCM packets to a complete native-layout .flac file, then commit; abort once on any failure. */
export async function muxFlacEncoded(output:WriteHandle,stream:ContainerOutputStream,packets:AsyncIterable<MediaPacket>,options:FlacEncodeMuxOptions):Promise<void>{
 const {maxWriteBytes,signal,encoding}=options;
 try{
  signal.throwIfAborted();
  if(!Number.isSafeInteger(maxWriteBytes)||maxWriteBytes<1)throw new RangeError('Invalid FLAC write budget');
  const settings=parseFlacEncoderOptions(stream.options),format=sampleFormat(pcmInput(stream.codec)),blockAlign=stream.channels*getPcmFormat(pcmInput(stream.codec)).bytesPerSample;
  const create=()=>new FlacEncoder({sampleRate:stream.sampleRate,channels:stream.channels,sampleFormat:format,frameSize:encoding.frameSize,...settings});
  // Pass 1: the flushed STREAMINFO native rewrites at offset 8 once its trailer runs.
  const planned=create();let samples=0n;
  for await(const frame of encoderFrames(encoding.replay(),blockAlign,planned.frameSize,signal)){planned.encode(frame.data,frame.samples);samples+=BigInt(frame.samples);}
  const streamInfo=planned.finish();
  if(samples!==stream.samples)throw new FlacEncoderError('invalid-arguments','FLAC encoder input differs from the planned sample count');
  const write=async(bytes:Uint8Array)=>{for(let at=0;at<bytes.length;at+=maxWriteBytes){signal.throwIfAborted();await output.write(bytes.slice(at,Math.min(bytes.length,at+maxWriteBytes)));}};
  await write(flacEncodedHeader(streamInfo,{bitexact:stream.bitexact,channelMask:stream.layoutMask,...(options.comments?{comments:options.comments}:{})}));
  // Pass 2: the frames, from an encoder in the same initial state.
  const encoder=create();
  for await(const frame of encoderFrames(packets,blockAlign,encoder.frameSize,signal))await write(encoder.encode(frame.data,frame.samples));
  const final=encoder.finish();
  if(final.some((byte,index)=>byte!==streamInfo[index]))throw new FlacEncoderError('invalid-arguments','FLAC encoder passes produced different streams');
  signal.throwIfAborted();await output.commit();
 }catch(error){
  try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'FLAC output and abort failed');}
  throw error;
 }
}
/** Decoded sample formats the encoder takes without conversion: s16 stays 16-bit, s32 (24/32-bit PCM) is coded as 24 bits. */
function intermediate(source:PcmCodec):PcmCodec|null{
 const format=getPcmFormat(source).sampleFormat;
 return format==='s16'?'pcm_s16le':format==='s32'?'pcm_s32le':null;
}
/** Registered by `export {flac} from './flac/encode-mux.js';` in registry.ts. FLAC input never reaches the PCM
 * backend (the dispatcher routes it to the FLAC backends), so this descriptor only muxes. */
export const flac=defineContainer({
 name:'flac',
 mux:{label:'FLAC',extensions:['.flac'],defaultCodec:'pcm_s16le',options:[...flacEncoderOptions],scratchBytes:0,
  supports:codec=>codec==='pcm_s16le'||codec==='pcm_s32le',
  refuse:()=>invalid('Invalid audio stream. Exactly one FLAC audio stream is required.'),
  validate:stream=>{
   parseFlacEncoderOptions(stream.options);
   if(stream.channels<1||stream.channels>8)throw invalid(`${stream.channels} channels not supported (max 8)`);
   if(stream.sampleRate>=1048576)throw invalid(`${stream.sampleRate} Hz not supported`);
  },
  write:(output,stream,packets,{maxWriteBytes,signal,encoding})=>{
   if(!encoding)throw new FlacEncoderError('invalid-arguments','The FLAC muxer needs the encoder replay');
   return muxFlacEncoded(output,stream,packets,{maxWriteBytes,signal,encoding});
  },
  encoder:{codec:'flac',
   refuseCodec:()=>invalid('Invalid audio stream. Exactly one FLAC audio stream is required.'),
   input:intermediate,
   refuseInput:source=>containerRefusal(`FLAC encoding from ${source} needs a sample format conversion, which is not implemented`),
   // Native copies the input's global metadata into the VORBIS_COMMENT block. Only sources known to carry none beyond
   // the software tag (which the muxer's own encoder tag replaces, or -bitexact drops) are accepted.
   refuseSource:(input,info)=>input.headerless||input.name==='wav'&&!info.tags?null:containerRefusal(input.name==='wav'?'Input metadata for the FLAC muxer is not implemented':`FLAC encoding from ${input.name} input is not implemented (its metadata is not carried)`),
   // flac_encode_init: an explicit frame size outside FLAC_MIN_BLOCKSIZE..FLAC_MAX_BLOCKSIZE fails with EINVAL.
   validate:(stream,frameSize,numericProfile)=>{
    if(frameSize>0&&(frameSize<16||frameSize>65535))throw invalid(`invalid block size: ${frameSize}`);
    // Levinson analysis reproduces the darwin-arm64 object code (fmadd contraction, split vector reductions); other
    // references compile lpc.c differently. The constant/verbatim/fixed paths are integer-only and profile-free.
    if(numericProfile!=='darwin-arm64'&&usesLevinson(parseFlacEncoderOptions(stream.options)))throw containerRefusal(`FLAC Levinson LPC arithmetic is only verified against the darwin-arm64 reference, not ${numericProfile}; use -compression_level 0-2 or -lpc_type fixed`);
   },
   scratchBytes:(stream,frameSize)=>{
    const settings=parseFlacEncoderOptions(stream.options),blockAlign=stream.channels*getPcmFormat(pcmInput(stream.codec)).bytesPerSample;
    return 2*FlacEncoder.stateBytes({channels:stream.channels,sampleRate:stream.sampleRate,frameSize,compressionLevel:settings.compressionLevel})+frameSize*blockAlign+8192+512;
   }}
 }
});
