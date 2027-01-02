// SPDX-License-Identifier: LGPL-2.1-or-later
// MP2 encoding of a WAV input into the MPEG program stream muxers as the pinned FFmpeg 9.0.2 CLI drives it: the mp2 default
// audio codec of the mpeg/vcd/vob/svcd/dvd muxers (or -c:a mp2/mp2fixed), the "b" option, the pcm_s16le samples the encoder
// takes unchanged (AV_SAMPLE_FMT_S16), the 1152-sample buffersink frames with encode.c's padded last frame and
// mpa_encode_frame's pts - initial_padding (./mp2-encode-packets.ts), rescaled to the muxer's 1/90000 by mux_fixup_ts. The
// encoder exports no CPB properties, so mpeg_mux_init estimates the mux rate from avctx->bit_rate. The same encoded stream
// is the audio side of the MPEG-1/2 video encoding route (./mpeg-video-output.ts). See ../NOTICE-MPEGPS.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {rescaleQRounding,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {MP2_ENCODER_SAMPLE_RATES} from '@edge-ffmpeg/avcodec';
import {openWav,WavError} from '@edge-ffmpeg/containers';
import {defaultChannelLayout} from '@edge-ffmpeg/avutil';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {encodeMp2Packets,mp2EncoderArithmetic,parseMp2BitRate,planMp2Output} from './mp2-encode-packets.js';
import {lpcmPackets,lpcmSampleFormat,planLpcmEncoder} from './lpcm-encode-packets.js';
import {applyMpegPsMuxerOption,defaultMpegPsMuxerSettings,MPEG_PS_MUXER_OPTIONS,mpegPsOutputFormat,writeMpegPs} from './mpegps-output.js';
import type {MpegPsMuxStream} from './mpegps-mux.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const formatOf=(file:{readonly options:readonly {readonly name:string;readonly value:string|null}[]})=>file.options.filter(option=>option.name==='-f').at(-1)?.value??null;
const audioCodecOption=(name:string)=>/^-(?:c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
const bitRateOption=(name:string)=>/^-(?:b:(?:a(?::0)?|0)|ab)$/.test(name);
/** An input the WAV demuxer reads: -f wav, or an undeclared .wav name (the RIFF/WAVE header is checked when opened). */
export const mpegPsWavInput=(file:ParsedCommand['inputs'][number])=>formatOf(file)==='wav'||formatOf(file)===null&&/\.wav$/i.test(file.url);
/** The encoder the audio stream of a program stream output uses: the last audio codec option, or the muxers' mp2 default. */
export function mpegPsAudioCodec(output:ParsedCommand['outputs'][number]):string{return output.options.filter(option=>audioCodecOption(option.name)).at(-1)?.value??'mp2';}
export interface MpegPsAudioRequest {
 readonly inputPath:string;readonly codec:'mp2'|'mp2fixed'|'pcm_s16le'|'pcm_dvd';
 /** The "b" option as parsed when the encoder opens, or null for the encoder's own default. */
 readonly bitRate:bigint|null;
}
/** Parses the audio encoder options of an output (codec and -b:a); everything else is the caller's. */
export function mpegPsAudioRequest(inputPath:string,output:ParsedCommand['outputs'][number],numericProfile:ExpressionNumericProfile):MpegPsAudioRequest{
 const codec=mpegPsAudioCodec(output);
 // Stream copy (or the pcm_s16le encoder) of 16-bit WAV: mpeg_mux_init refuses the codec, as Native does.
 if(codec==='copy'||codec==='pcm_s16le')return {inputPath,codec:'pcm_s16le',bitRate:null};
 // pcm_dvd (the DVD LPCM private stream 1 substreams): the encoder sets its own bit_rate, so -b:a is refused rather than ignored.
 if(codec==='pcm_dvd'){
  if(output.options.some(option=>bitRateOption(option.name)))unsupported('-b:a with the pcm_dvd encoder is not implemented (the encoder derives its bit rate)');
  return {inputPath,codec:'pcm_dvd',bitRate:null};
 }
 if(!mp2EncoderArithmetic(codec))unsupported(`MPEG program stream audio encoding of WAV input is implemented for the mp2 and mp2fixed encoders (and for ac3/ac3_fixed when the WAV file is the only input), not ${JSON.stringify(codec)}`);
 const value=output.options.filter(option=>bitRateOption(option.name)).at(-1)?.value??null;
 return {inputPath,codec:codec as 'mp2'|'mp2fixed',bitRate:value===null?null:parseMp2BitRate(value,numericProfile)};
}
/** One encoded audio packet with its muxer timestamp (pts = dts, 1/90000, before handle_avoid_negative_ts). */
export interface MpegPsAudioPacket {readonly pts:bigint;readonly data:Uint8Array}
export interface MpegPsAudioSource {readonly stream:MpegPsMuxStream;packets():AsyncIterable<MpegPsAudioPacket>}
/**
 * Opens the WAV input and plans the encoder: 16-bit PCM in a mono or stereo default layout at a rate the encoder lists
 * (the converters Native would insert otherwise are not ported). Encoder-open failures keep Native's message and status.
 */
export async function openMpegPsAudio(context:BackendContext,request:MpegPsAudioRequest):Promise<MpegPsAudioSource>{
 context.signal.throwIfAborted();
 const handle=await context.filesystem.openRead(request.inputPath);
 const reader:ReadHandle=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)});
 const head=reader.size>=12n?await reader.readAt(0n,12,context.signal):new Uint8Array(0);
 if(String.fromCharCode(...head.subarray(0,4))!=='RIFF'||String.fromCharCode(...head.subarray(8,12))!=='WAVE')unsupported('MP2 encoding into an MPEG program stream is implemented for WAV (RIFF/WAVE) input only');
 const maxReadBytes=Math.min(65536,context.budget.maxBufferBytes);
 let wav;
 try{wav=await openWav(reader,{maxReadBytes,signal:context.signal});}
 catch(error){if(error instanceof WavError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}
 const info=wav.info;
 if(request.codec==='pcm_dvd')return openPcmDvdAudio(context,wav,maxReadBytes);
 if(info.codec!=='pcm_s16le')unsupported(`MP2 encoding of ${info.codec} WAV input is not implemented (pcm_s16le is; Native converts other sample formats first)`);
 if(request.codec==='pcm_s16le')return {stream:{kind:'audio',codec:'pcm_s16le',bitRate:0,cpb:null},async *packets(){/* mpeg_mux_init fails first */}};
 if(info.channels!==1&&info.channels!==2)unsupported(`MP2 encoding of ${info.channels} channels is not implemented (Native downmixes to stereo first)`);
 const mask=info.channelMask??0;
 if(mask!==0&&mask!==(info.channels===1?4:3))unsupported(`MP2 encoding of WAV channel mask 0x${mask.toString(16)} is not implemented (only the default mono and stereo layouts)`);
 if(info.blockAlign!==2*info.channels)unsupported('WAV block alignment other than the sample size is not implemented');
 if(!MP2_ENCODER_SAMPLE_RATES.includes(info.sampleRate))unsupported(`${request.codec} encodes ${MP2_ENCODER_SAMPLE_RATES.join(', ')} Hz; Native's automatic conversion from ${info.sampleRate} Hz is not implemented`);
 if(info.durationSamples===0n)unsupported('MP2 encoding of an empty WAV input is not implemented');
 const codec=request.codec,plan=planMp2Output(codec,info.channels,info.sampleRate,request.bitRate);
 const sampleRate=info.sampleRate,timeBase={num:1n,den:BigInt(sampleRate)},tb90k={num:1n,den:90000n};
 const chunk=Math.max(info.blockAlign,Math.floor(maxReadBytes/info.blockAlign)*info.blockAlign);
 return {
  stream:{kind:'audio',codec:'mp2',bitRate:Number(plan.bitRate),cpb:null},
  async *packets(){
   const pcm=wav.packets(0n,chunk);
   for await(const packet of encodeMp2Packets(pcm,{arithmetic:mp2EncoderArithmetic(codec)!,channels:info.channels,sampleRate,bitRate:request.bitRate,startPts:0n,samples:info.durationSamples,signal:context.signal})){
    yield {pts:rescaleQRounding(packet.pts!,timeBase,tb90k,AV_ROUND_NEAR_INF),data:packet.data};
   }
  },
 };
}
/** A WAV input into a program stream output with the mp2 encoder (explicit or the muxers' default audio codec). */
export function mpegPsAudioEncodeRequested(command:ParsedCommand):boolean{
 if(command.inputs.length!==1||command.outputs.length!==1)return false;
 const output=command.outputs[0]!;
 const codec=mpegPsAudioCodec(output);
 return mpegPsOutputFormat(output)!==null&&mpegPsWavInput(command.inputs[0]!)&&(mp2EncoderArithmetic(codec)!==null||codec==='copy'||codec==='pcm_s16le'||codec==='pcm_dvd');
}
/** WAV -> mp2 -> mpeg/vcd/vob/svcd/dvd. Every option is validated before the input is opened. */
export async function executeMpegPsAudioEncode(command:ParsedCommand,context:BackendContext,numericProfile:ExpressionNumericProfile):Promise<readonly string[]>{
 const input=command.inputs[0]!,output=command.outputs[0]!,format=mpegPsOutputFormat(output)!;
 // The route serves the mp2 encoders and pcm_dvd; refusals name the encoder actually requested.
 const route=mpegPsAudioCodec(output)==='pcm_dvd'?'pcm_dvd':'MP2';
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/'||file.url.split('/').includes('..'))unsupported(`${route} encoding into an MPEG program stream requires absolute normalized virtual paths`);
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
 let overwrite=false,noOverwrite=false;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name!=='-hide_banner')unsupported(`Unsupported global option for ${route} program stream encoding: `+option.name);
 }
 for(const option of input.options)if(option.name!=='-f')unsupported(`Unsupported input option for ${route} program stream encoding: `+option.name);
 const settings=defaultMpegPsMuxerSettings();
 for(const option of output.options){
  if(audioCodecOption(option.name)||bitRateOption(option.name)||option.name==='-f'||['-vn','-sn','-dn','-bitexact'].includes(option.name))continue;
  if(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))continue;
  if(option.name==='-map'&&['0','0:0','0:a','0:a:0','0:a?','0:a:0?'].includes(option.value??''))continue;
  if(MPEG_PS_MUXER_OPTIONS.test(option.name)){applyMpegPsMuxerOption(settings,option.name,option.value);continue;}
  if(option.name==='-an')unsupported('-an leaves the program stream output without a stream');
  unsupported(`Unsupported output option for ${route} program stream encoding: `+option.name);
 }
 const request=mpegPsAudioRequest(input.url,output,numericProfile);
 const audio=await openMpegPsAudio(context,request);
 const prepare=async()=>(async function*(){for await(const packet of audio.packets())yield {stream:0,pts:packet.pts,dts:packet.pts,key:true,read:()=>packet.data};})();
 return writeMpegPs(context,{url:output.url,format,overwrite,noOverwrite,settings},[audio.stream],prepare);
}
/**
 * pcm_dvd encoding of a 16-bit (s16 encoder input), 24-bit or 32-bit (s32) PCM WAV input: 48/96 kHz and the mono, stereo,
 * 5.1 or 7.1 layout (the WAV mask, or the default layout for the channel count), frame_size regrouping with the short
 * last frame kept (lpcmPackets), the packets rescaled to 1/90000 as the mp2 route does. mpeg_mux_init reads
 * codecpar->bit_rate (block_align * 8 * rate), sample_rate, channels and bits_per_coded_sample.
 */
async function openPcmDvdAudio(context:BackendContext,wav:Awaited<ReturnType<typeof openWav>>,maxReadBytes:number):Promise<MpegPsAudioSource>{
 const info=wav.info;
 const width=info.codec==='pcm_s16le'?2:info.codec==='pcm_s24le'?3:info.codec==='pcm_s32le'?4:0;
 if(!width)unsupported(`pcm_dvd encoding of ${info.codec} WAV input is not implemented (pcm_s16le, pcm_s24le and pcm_s32le are; Native converts other sample formats first)`);
 if(info.blockAlign!==width*info.channels)unsupported('WAV block alignment other than the sample size is not implemented');
 const format=lpcmSampleFormat(width===2?'s16':'s32');
 const mask=info.channelMask?info.channelMask:Number(defaultChannelLayout(info.channels)?.mask??-1);
 const plan=planLpcmEncoder('pcm_dvd',format,info.channels,mask<0?null:mask,info.sampleRate,{source:info.codec});
 if(plan.codec!=='pcm_dvd')throw new Error('unreachable');
 const geometry=plan.geometry,channels=info.channels,sampleRate=info.sampleRate,timeBase={num:1n,den:BigInt(sampleRate)},tb90k={num:1n,den:90000n};
 const chunk=Math.max(info.blockAlign,Math.floor(maxReadBytes/info.blockAlign)*info.blockAlign);
 // The packed pcm_s16le / pcm_s32le bytes of the decoded frames (pcm_s24le decodes to s32 as sample << 8).
 async function* intermediate():AsyncIterable<MediaPacket>{
  for await(const packet of wav.packets(0n,chunk)){
   if(width!==3){yield packet;continue;}
   const samples=packet.data.length/3,out=new Uint8Array(samples*4);
   for(let i=0;i<samples;i++){out[i*4+1]=packet.data[i*3]!;out[i*4+2]=packet.data[i*3+1]!;out[i*4+3]=packet.data[i*3+2]!;}
   yield {...packet,data:out};
  }
 }
 return {
  stream:{kind:'audio',codec:'pcm_dvd',bitRate:geometry.bitRate,cpb:null,sampleRate,channels,bitsPerCodedSample:geometry.bitsPerCodedSample},
  async *packets(){
   for await(const packet of lpcmPackets(intermediate(),{plan,channels,sampleRate,startPts:0n,samples:info.durationSamples,signal:context.signal})){
    yield {pts:rescaleQRounding(packet.pts!,timeBase,tb90k,AV_ROUND_NEAR_INF),data:packet.data};
   }
  },
 };
}
