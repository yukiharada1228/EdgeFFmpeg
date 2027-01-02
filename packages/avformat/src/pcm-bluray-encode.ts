// SPDX-License-Identifier: LGPL-2.1-or-later
// pcm_bluray encoding of a PCM WAV input into the mpegts muxer as the pinned FFmpeg 9.0.2 CLI drives it
// (946fcce07b6dcd0331c8cc609192aeff5e1924f8): -c:a pcm_bluray with -f mpegts or a .ts/.m2t/.mts/.m2ts name, m2ts_mode
// from the .m2ts extension (av_match_ext) or -mpegts_m2ts_mode, the s16 (16-bit) or s32 (24-bit) encoder input the
// filter graph negotiates from the WAV sample format, the 240/360-sample buffersink frames with encode.c's padded last
// frame (./lpcm-encode-packets.ts), rescaled to the muxer's 1/90000 as the other WAV encode routes do. In m2ts mode
// every packet is its own PES packet with stream type 0x80 (STREAM_TYPE_BLURAY_AUDIO_PCM_BLURAY); outside it the muxer
// writes the stream as private data (stream type 0x06) with its warning. See ../../avcodec/NOTICE-PCM-DVD-BLURAY and
// ../NOTICE-MPEGTS-MUXER.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {AV_ROUND_NEAR_INF,defaultChannelLayout,rescaleQRounding} from '@edge-ffmpeg/avutil';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {openWav,WavError} from '@edge-ffmpeg/containers';
import {lpcmPackets,lpcmSampleFormat,planLpcmEncoder} from './lpcm-encode-packets.js';
import {mpegTsOutputFormat,writeMpegTs} from './mpegts-output.js';
import type {MpegTsOrderedPacket,MpegTsPlan} from './mpegts-output.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const formatOf=(file:{readonly options:readonly {readonly name:string;readonly value:string|null}[]})=>file.options.filter(option=>option.name==='-f').at(-1)?.value??null;
const audioCodecOption=(name:string)=>/^-(?:c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
/** A WAV input and an mpegts output whose audio codec is pcm_bluray. */
export function pcmBlurayEncodeRequested(command:ParsedCommand):boolean{
 if(command.inputs.length!==1||command.outputs.length!==1)return false;
 const input=command.inputs[0]!,output=command.outputs[0]!;
 const wav=formatOf(input)==='wav'||formatOf(input)===null&&/\.wav$/i.test(input.url);
 return wav&&mpegTsOutputFormat(output)!==null&&output.options.filter(option=>audioCodecOption(option.name)).at(-1)?.value==='pcm_bluray';
}
/**
 * The mpegts_m2ts_mode AVOption (AV_OPT_TYPE_BOOL, range -1..1) through libavutil/opt.c set_string_bool: "auto" matched
 * case-sensitively (strcmp), av_match_name's case-insensitive true,y,yes,enable,enabled,on / false,n,no,disable,disabled,off
 * lists, else a complete base-10 strtol (leading whitespace and a sign, "" converts to 0) whose long result is stored in an
 * int, then the range check. A failure is mpegts_init's EINVAL: "Could not write header", exit 234.
 */
export function parseM2tsMode(value:string|null):-1|0|1{
 const text=value??'';
 const fail=():never=>{throw new ExecutionError('invalid-arguments',`Unable to parse "mpegts_m2ts_mode" option value "${text}" as boolean`,{exitCode:234});};
 const match=(names:string)=>names.split(',').some(name=>name.toLowerCase()===text.toLowerCase());
 let n:bigint;
 if(text==='auto')n=-1n;
 else if(match('true,y,yes,enable,enabled,on'))n=1n;
 else if(match('false,n,no,disable,disabled,off'))n=0n;
 else if(text==='')n=0n;
 else{
  const scanned=/^[ \t\n\v\f\r]*([+-]?)(\d+)$/.exec(text);
  if(!scanned)return fail();
  let long=BigInt(scanned[2]!);if(scanned[1]==='-')long=-long;
  // strtol saturates at LONG_MIN / LONG_MAX (64-bit), then the int conversion keeps the low 32 bits.
  const max=(1n<<63n)-1n;long=long>max?max:long<-max-1n?-max-1n:long;
  n=BigInt.asIntN(32,long);
 }
 if(n<-1n||n>1n)return fail();
 return Number(n) as -1|0|1;
}
/** WAV -> pcm_bluray -> mpegts/m2ts. Every option is validated before the input is opened. */
export async function executePcmBlurayEncode(command:ParsedCommand,context:BackendContext):Promise<readonly string[]>{
 const input=command.inputs[0]!,output=command.outputs[0]!,kind=mpegTsOutputFormat(output)!;
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/'||file.url.split('/').includes('..'))unsupported('pcm_bluray encoding into MPEG-TS requires absolute normalized virtual paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
 let overwrite=false,noOverwrite=false,m2tsMode:-1|0|1=-1;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name!=='-hide_banner')unsupported('Unsupported global option for pcm_bluray MPEG-TS encoding: '+option.name);
 }
 for(const option of input.options)if(option.name!=='-f')unsupported('Unsupported input option for pcm_bluray MPEG-TS encoding: '+option.name);
 for(const option of output.options){
  if(audioCodecOption(option.name)||option.name==='-f'||['-vn','-sn','-dn','-bitexact'].includes(option.name))continue;
  if(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))continue;
  if(option.name==='-map'&&['0','0:0','0:a','0:a:0','0:a?','0:a:0?'].includes(option.value??''))continue;
  if(option.name==='-mpegts_m2ts_mode'){m2tsMode=parseM2tsMode(option.value);continue;}
  if(option.name==='-an')unsupported('-an leaves the MPEG-TS output without a stream');
  unsupported('Unsupported output option for pcm_bluray MPEG-TS encoding: '+option.name);
 }
 // mpegts_init: m2ts_mode -1 follows av_match_ext(s->url, "m2ts").
 const m2ts=m2tsMode===-1?kind==='m2ts':m2tsMode===1;
 context.signal.throwIfAborted();
 const handle=await context.filesystem.openRead(input.url);
 const reader:ReadHandle=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)});
 const head=reader.size>=12n?await reader.readAt(0n,12,context.signal):new Uint8Array(0);
 if(String.fromCharCode(...head.subarray(0,4))!=='RIFF'||String.fromCharCode(...head.subarray(8,12))!=='WAVE')unsupported('pcm_bluray encoding into MPEG-TS is implemented for WAV (RIFF/WAVE) input only');
 const maxReadBytes=Math.min(65536,context.budget.maxBufferBytes);
 let wav:Awaited<ReturnType<typeof openWav>>;
 try{wav=await openWav(reader,{maxReadBytes,signal:context.signal});}
 catch(error){if(error instanceof WavError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':error.code==='unsupported'?'unsupported-command':'invalid-data',error.message);throw error;}
 const info=wav.info;
 const width=info.codec==='pcm_s16le'?2:info.codec==='pcm_s24le'?3:info.codec==='pcm_s32le'?4:0;
 if(!width)unsupported(`pcm_bluray encoding of ${info.codec} WAV input is not implemented (pcm_s16le, pcm_s24le and pcm_s32le are; Native converts other sample formats first)`);
 if(info.blockAlign!==width*info.channels)unsupported('WAV block alignment other than the sample size is not implemented');
 if(info.durationSamples===0n)unsupported('pcm_bluray encoding of an empty WAV input is not implemented');
 const mask=info.channelMask?info.channelMask:Number(defaultChannelLayout(info.channels)?.mask??-1);
 const plan=planLpcmEncoder('pcm_bluray',lpcmSampleFormat(width===2?'s16':'s32'),info.channels,mask<0?null:mask,info.sampleRate,{source:info.codec});
 const channels=info.channels,sampleRate=info.sampleRate,timeBase={num:1n,den:BigInt(sampleRate)},tb90k={num:1n,den:90000n};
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
 const tsPlan={input,output,declared:null,overwrite,noOverwrite,maps:[],codecs:[],video:false,audio:true,subtitle:false,data:false,autoBsf:true} satisfies MpegTsPlan;
 const prepare=async()=>(async function*():AsyncGenerator<MpegTsOrderedPacket>{
  for await(const packet of lpcmPackets(intermediate(),{plan,channels,sampleRate,startPts:0n,samples:info.durationSamples,signal:context.signal})){
   const pts=rescaleQRounding(packet.pts!,timeBase,tb90k,AV_ROUND_NEAR_INF),data=packet.data;
   yield {stream:0,pts,dts:pts,key:true,duration:rescaleQRounding(packet.duration!,timeBase,tb90k,AV_ROUND_NEAR_INF),read:()=>data};
  }
 })();
 // av_get_audio_frame_duration2(par, 0) is 0 for pcm_bluray: enable_pcr_generation_for_stream logs "frame size not set"
 // and takes 512 samples for the PCR period.
 return writeMpegTs(context,tsPlan,[{kind:'audio',codec:'pcm_bluray',extradata:null,sampleRate,language:null}],prepare,{m2ts});
}
