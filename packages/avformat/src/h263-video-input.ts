// SPDX-License-Identifier: LGPL-2.1-or-later
// H.263 and Sorenson Spark (FLV1) video input on the ffmpeg CLI, adapted from FFmpeg 9.0.2 at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavformat/h263dec.c (h263_probe and the raw h263 demuxer of rawdec.c:
// AVSTREAM_PARSE_FULL_RAW with the h263 parser's frame split, AVFMT_NOTIMESTAMPS, the 25 fps default), the format probe
// loop of libavformat/format.c (av_probe_input_buffer2), the FLV_CODECID_H263 streams of libavformat/flvdec.c
// (@edge-ffmpeg/containers flv/demux.ts through ./flv-input.ts) with the r_frame_rate libavformat/demux.c
// (ff_rfps_calculate and get_std_framerate) gives a constant-rate stream, decoded by ../../avcodec/src/h263/decoder.ts and
// carried through the CLI frame clock of ./mpeg4-video-input.ts (decode.c guess_correct_pts, ffmpeg_dec.c
// video_duration_estimate, av_guess_frame_rate, ffmpeg_filter.c video_sync_process) into rawvideo, framecrc and framemd5.
// Anything whose output these do not reproduce is refused before the output is opened. See ../NOTICE-H263-DECODER.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import type {Rational} from '@edge-ffmpeg/avutil';
import {splitH263Frames} from '@edge-ffmpeg/avcodec';
import {detectAudioContainer,flvProbeScore} from '@edge-ffmpeg/containers';
import {decodeOutput,decodeStream,readHead} from './mpeg4-video-input.js';
import type {Mpeg4Stream,Mpeg4VideoInputOptions} from './mpeg4-video-input.js';
import {openFlvInput} from './flv-input.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const declaredFormat=(options:readonly Option[])=>options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
const PROBE_BUF_MIN=2048,PROBE_BUF_MAX=1<<20,AVPROBE_SCORE_RETRY=25,AVPROBE_SCORE_EXTENSION=50;

/** h263_probe (libavformat/h263dec.c) over the 48-bit code window, with 64-bit-free arithmetic. */
export function h263Probe(buf:Uint8Array):number{
 let code=2**48-1,validPsc=0,invalidPsc=0,resChange=0,lastSrcFmt=-1,lastGn=0,lastTr=-1;
 for(let i=0;i<buf.length;i++){
  code=(code%2**40)*256+buf[i]!;
  const low=code%4294967296;
  if(Math.floor(code/2**26)===32){
   // (code & 0xfffffc000000) == 0x80000000: a picture start code followed by the temporal reference and PTYPE.
   const tr=Math.floor(code/2**18)&0xff,srcFmt=(low>>>10)&7;
   if(srcFmt!==lastSrcFmt&&lastSrcFmt>0&&lastSrcFmt<6&&srcFmt<6)resChange++;
   if(tr===lastTr){invalidPsc++;continue;}
   if(srcFmt!==7&&!(low&(1<<9))&&(low&(1<<5))){invalidPsc++;continue;}
   if((low&0x30000)===0x20000&&srcFmt){validPsc++;lastGn=0;}
   else invalidPsc++;
   lastSrcFmt=srcFmt;lastTr=tr;
  }else if(Math.floor(code/2**31)===1){
   // (code & 0xffff80000000) == 0x80000000: a GOB start code.
   const gn=Math.floor(code/2**26)&0x1f;
   if(gn<lastGn)invalidPsc++;
   else lastGn=gn;
  }
 }
 if(validPsc>2*invalidPsc+2*resChange+3)return AVPROBE_SCORE_EXTENSION;
 if(validPsc>2*invalidPsc)return AVPROBE_SCORE_EXTENSION/2;
 return 0;
}
/**
 * av_probe_input_buffer2 for h263_probe alone: growing probe buffers from 2048 bytes, a score above AVPROBE_SCORE_RETRY
 * below the 1 MiB maximum, any positive score at the maximum or once the whole file was read.
 */
async function probesAsH263(source:ReadHandle,context:BackendContext):Promise<boolean>{
 const size=Number(source.size);
 for(let probe=PROBE_BUF_MIN;;probe=Math.min(probe<<1,Math.max(PROBE_BUF_MAX,probe+1))){
  const length=Math.min(probe,size),score=h263Probe(await readHead(source,length,context));
  if(score>AVPROBE_SCORE_RETRY)return true;
  if(probe>=PROBE_BUF_MAX||length>=size)return score>0;
 }
}

/** The raw h263 demuxer: the stream split into h263 parser frames; no usable timestamps. */
async function rawH263Stream(source:ReadHandle,context:BackendContext):Promise<Mpeg4Stream>{
 const limit=Math.floor(context.budget.maxResidentBytes/2);
 if(source.size>BigInt(limit))throw new ExecutionError('resource-budget','H.263 elementary stream exceeds the configured resident budget');
 const data=await readHead(source,Number(source.size),context);
 const packets=splitH263Frames(data).map(([start,end])=>({read:()=>Promise.resolve(data.subarray(start,end)),pts:null,dts:null,duration:0n}));
 // The decoder's 30000/1001 (set by every H.263v1 picture header) gives the packets their compute_pkt_fields durations,
 // ff_rfps_calculate takes r_frame_rate from them, and av_guess_frame_rate keeps it (the demuxer's avg_frame_rate is 25).
 return {label:'Raw H.263 video',decoder:'h263',packets,timeBase:{num:1n,den:1200000n},tsUnreliable:true,startUs:null,avgFrameRate:{num:25n,den:1n},sarOverride:null,codecTag:0,extradata:null,others:[],
  frameRate:info=>({num:BigInt(info.frameRate.num),den:BigInt(info.frameRate.den)})};
}

/** get_std_framerate(i) / (12 * 1001) for every MAX_STD_TIMEBASES entry, as exact rationals. */
const STD_RATES:readonly Rational[]=(()=>{
 const out:Rational[]=[];
 for(let i=0;i<30*12;i++)out.push({num:BigInt(i+1),den:12n});
 for(let i=0;i<30;i++)out.push({num:BigInt(i+31),den:1n});
 for(const rate of [80,120,240])out.push({num:BigInt(rate),den:1n});
 for(const rate of [24,30,60,12,15,48])out.push({num:BigInt(rate)*1000n,den:1001n});
 // av_reduce(num, 12 * 1001) as ff_rfps_calculate stores it.
 const gcd=(a:bigint,b:bigint):bigint=>b?gcd(b,a%b):a;
 return out.map(rate=>{const g=gcd(rate.num,rate.den);return {num:rate.num/g,den:rate.den/g};});
})();
/** av_rescale_q(k, 1/rate, 1/1000) with AV_ROUND_NEAR_INF for k >= 0. */
const msOf=(k:bigint,rate:Rational)=>(2n*k*1000n*rate.den+rate.num)/(2n*rate.num);
/**
 * The r_frame_rate find_stream_info gives an FLV1 stream, for the constant-rate streams this route accepts: the standard
 * rate nearest the onMetaData framerate (st->avg_frame_rate), when every packet timestamp is that rate's frame time
 * rounded to milliseconds. Both ff_rfps_calculate paths then agree on it: duration_gcd (1000 / the common difference)
 * and the least-error standard rate.
 */
export function flvFrameRate(avgFrameRate:{readonly num:bigint;readonly den:bigint},dts:readonly bigint[]):Rational|null{
 if(avgFrameRate.num<=0n||avgFrameRate.den<=0n||dts.length<4)return null;
 const average=Number(avgFrameRate.num)/Number(avgFrameRate.den);
 let best:Rational|null=null,bestError=Infinity;
 for(const rate of STD_RATES){const error=Math.abs(Number(rate.num)/Number(rate.den)-average);if(error<bestError){best=rate;bestError=error;}}
 if(!best||bestError>average*1e-3)return null;
 for(let k=0;k<dts.length;k++)if(dts[k]!-dts[0]!!==msOf(BigInt(k),best))return null;
 return best;
}

async function flvStream(source:ReadHandle,context:BackendContext):Promise<Mpeg4Stream|null>{
 const flv=await openFlvInput(source,context);
 const video=flv.streams.find(stream=>stream.kind==='video');
 if(!video||video.codec!=='flv1')return null;
 const raw=flv.packets.filter(packet=>packet.streamIndex===video.index);
 const rate=flvFrameRate(video.avgFrameRate,raw.map(packet=>packet.dts));
 if(!rate)unsupported('FLV1 video is implemented for constant-rate streams of at least 4 frames with an onMetaData framerate at a standard rate (r_frame_rate from find_stream_info\'s estimate otherwise)');
 const packets=raw.map(packet=>({read:()=>Promise.resolve(packet.data),pts:packet.pts,dts:packet.dts,duration:0n}));
 return {label:'FLV1 video',decoder:'flv',packets,timeBase:{num:1n,den:1000n},tsUnreliable:false,startUs:flv.startTimeUs,avgFrameRate:video.avgFrameRate,sarOverride:null,codecTag:0,extradata:null,
  others:flv.streams.filter(stream=>stream!==video).map(stream=>stream.kind),frameRate:()=>rate!};
}

/**
 * Raw H.263 input (-f h263, or one undeclared .h263/.263/.h_263 input that starts with a picture start code, which
 * h263_probe claims and no container probe does), decoded to rawvideo/framecrc/framemd5 with the other outputs refused,
 * and FLV input (-f flv, or an undeclared .flv input flv_probe claims) whose video stream is FLV1, decoded to the same
 * outputs. Returns null for every other command and file.
 */
export async function routeH263Video(command:ParsedCommand,context:BackendContext,options:Mpeg4VideoInputOptions):Promise<readonly string[]|null>{
 if(command.inputs.length!==1||command.outputs.length!==1)return null;
 const input=command.inputs[0]!,format=declaredFormat(input.options);
 if(format!==undefined&&format!=='h263'&&format!=='flv')return null;
 if(!input.url.startsWith('/')||input.url==='/')return null;
 // -f h263 is always this route's (it refuses other outputs); FLV only when decoding (the FLV routes refuse FLV1 copies).
 const decoding=decodeOutput(command);
 if(format==='flv'&&!decoding)return null;
 // Undeclared inputs are opened and probed only under the names these streams carry (.h263/.263/.h_263 raw streams, .flv
 // files for decoding), like the named raw video routes: other names leave the input unopened for the routes below.
 const named=/\.(?:h263|263|h_263)$/i.test(input.url)?'h263':/\.flv$/i.test(input.url)&&decoding?'flv':null;
 if(format===undefined&&!named)return null;
 context.signal.throwIfAborted();
 let opened:ReadHandle;
 try{opened=await context.filesystem.openRead(input.url);}catch(error){if(format==='h263')throw error;return null;}
 const probeRead=opened.probeRead?.bind(opened),source:ReadHandle=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
 let stream:Mpeg4Stream|null=null;
 if(format==='h263')stream=await rawH263Stream(source,context);
 else if(source.size>=4n){
  const head=await readHead(source,Math.min(Number(source.size),PROBE_BUF_MIN),context);
  if(format==='flv'||flvProbeScore(head)===100){if(decoding)stream=await flvStream(source,context);}
  else if(format===undefined&&head[0]===0&&head[1]===0&&(head[2]!&0xfc)===0x80){
   // Only streams that start with a picture start code (as every raw stream the h263 muxer writes does) are probed:
   // the container and raw probes Native weighs against h263_probe are not all ported, and none of those formats starts
   // this way. Files a registered container probe claims score far above h263_probe in Native.
   const container=await detectAudioContainer(source,context.budget.maxBufferBytes,context.signal).then(()=>true,()=>false);
   if(!container&&await probesAsH263(source,context))stream=await rawH263Stream(source,context);
  }
 }
 if(!stream)return null;
 return decodeStream(command,context,options,stream);
}
