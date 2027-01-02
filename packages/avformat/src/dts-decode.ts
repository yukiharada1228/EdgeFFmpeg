// SPDX-License-Identifier: LGPL-2.1-or-later
// Raw DTS input (libavformat/dtsdec.c dts demuxer + the DCA parser) decoded by the dca decoder's core path to
// s16le/s32le/f32le/WAV/framemd5/framecrc, or stream-copied to the raw dts muxer. The float decoder (FLTP) follows
// Native arm64 default (NEON) arithmetic; -bitexact/-flags +bitexact selects the fixed-point S32P path. See
// docs/contributing/dts.md.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {DcaDecoder,DcaUnsupportedError,dcaPacketParams} from '@edge-ffmpeg/avcodec';
import type {DcaCoreFrame} from '@edge-ffmpeg/avcodec';
import {DtsContainerError,MatroskaDemuxError,frameHashListing,muxFrameCrc,muxRawDts,muxRawPcm,muxWav,openMatroskaFile,readRawDtsPackets,validateWavOutput} from '@edge-ffmpeg/containers';
import type {MatroskaFile} from '@edge-ffmpeg/containers';
import {channelLayoutName,reduceBoundedRational} from '@edge-ffmpeg/avutil';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {convertFltpToS16Neon,interleaveFltp} from '@edge-ffmpeg/swresample';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup} from './output-group.js';
import {readMatroskaFrame} from './matroska-input.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
class DtsFailure extends ExecutionError {constructor(message:string,exitCode:number,readonly publishedOutputs:readonly string[]){super('invalid-data',message,{exitCode});}}
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
const AUDIO_MAPS=['0','0:0','0:a','0:a:0','0:a?','0:a:0?'];
type OutputFormat='s16le'|'s32le'|'f32le'|'wav'|'framemd5'|'framecrc'|'dts';
type PcmCodec='pcm_s16le'|'pcm_s32le'|'pcm_f32le';
type OutputCodec=PcmCodec|'copy';
export interface DtsPlan {
 readonly format:OutputFormat;readonly codec:OutputCodec;readonly coreOnly:boolean;readonly decoderBitexact:boolean;
 readonly overwrite:boolean;readonly noOverwrite:boolean;readonly bitexact:boolean;readonly input:string;readonly output:string;
}
/** AV_OPT_TYPE_BOOL values (av_opt_set's set_string_bool), or null. */
function parseBool(value:string):0|1|null{
 const v=value.toLowerCase();
 if(['true','y','yes','enable','on'].includes(v))return 1;
 if(['false','n','no','disable','off'].includes(v))return 0;
 if(/^[+-]?\d+$/.test(value)){const n=Number(value);return n===0?0:n===1?1:null;}
 return null;
}
/** -flags values this route accepts: [+]bitexact (the decoder's AV_CODEC_FLAG_BITEXACT). */
function bitexactFlags(value:string):boolean{
 const parts=value.split(/(?=[+-])/).filter(Boolean);
 let bitexact=false;
 for(const part of parts){
  const name=part.replace(/^[+-]/,'');
  if(name!=='bitexact')unsupported('Unsupported DTS decoder flags: '+value);
  bitexact=!part.startsWith('-');
 }
 return bitexact;
}
/** The demuxer in front of the decoder: the raw dts demuxer, or an A_DTS track of the matroska demuxer. */
export type DtsContainer='dts'|'matroska';
/** Parses and refuses every option before the input is read any further. */
export function planDtsCommand(command:ParsedCommand,container:DtsContainer='dts'):DtsPlan{
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('DTS currently requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/'||file.url.split('/').includes('..'))unsupported('DTS requires absolute normalized virtual paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('DTS input/output paths must differ');
 let overwrite=false,noOverwrite=false,bitexact=false,cpuflags=false,coreOnly=false,decoderBitexact=false,format:string|null=null,codec:string|null=null;
 for(const option of command.global){
  if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name==='-cpuflags')cpuflags=true;
  else if(option.name!=='-hide_banner')unsupported('Unsupported DTS global option: '+option.name);
 }
 for(const option of input.options){
  if(option.name==='-f'){if(option.value!==container)unsupported('Unsupported DTS input format: '+option.value);}
  else if(codecOption(option.name)){if(option.value!=='dca')unsupported('Unsupported DTS input codec: '+option.value+' (the dca decoder is)');}
  else if(option.name==='-core_only'){const v=parseBool(option.value??'');if(v===null)throw new ExecutionError('invalid-arguments','Invalid DTS core_only value: '+option.value);coreOnly=v===1;}
  else if(option.name==='-bitexact')decoderBitexact=true;
  else if(option.name==='-flags')decoderBitexact=bitexactFlags(option.value??'');
  else if(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))continue;
  else if(option.name==='-channel_order'){if(option.value!=='default')unsupported('DTS channel_order other than default (the coded order) is not implemented');}
  else if(option.name==='-downmix')unsupported('DTS decoder downmix (embedded stereo/5.x downmix coefficients) is not implemented');
  else unsupported('Unsupported DTS input option: '+option.name);
 }
 for(const option of output.options){
  if(codecOption(option.name))codec=option.value;
  else if(option.name==='-f')format=option.value;
  else if(option.name==='-map'){if(!AUDIO_MAPS.includes(option.value??''))unsupported('DTS requires exactly one mapping of the audio stream');}
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(['-vn','-sn','-dn'].includes(option.name))continue;
  else if(option.name==='-an')unsupported('DTS output without its audio stream is not implemented');
  else if(['-ac','-ac:a','-ac:a:0','-ar','-ar:a','-ar:a:0'].includes(option.name))unsupported('DTS channel downmix/rate conversion ('+option.name+') is not implemented');
  else unsupported('Unsupported DTS output option: '+option.name);
 }
 if(format===null){
  const url=output.url.toLowerCase();
  format=url.endsWith('.wav')?'wav':url.endsWith('.dts')?'dts':null;
  if(format===null)unsupported('DTS output requires -f s16le, s32le, f32le, wav, framemd5, framecrc or dts');
 }
 if(!['s16le','s32le','f32le','wav','framemd5','framecrc','dts'].includes(format!))unsupported('Unsupported DTS output format: '+format);
 const defaults:Record<OutputFormat,string>={s16le:'pcm_s16le',s32le:'pcm_s32le',f32le:'pcm_f32le',wav:'pcm_s16le',framemd5:'pcm_s16le',framecrc:'pcm_s16le',dts:'dca'};
 const selected=codec??defaults[format as OutputFormat];
 if(selected==='dca')unsupported('The dca (DTS) encoder is not implemented; DTS output requires -c:a copy');
 if(selected==='copy'&&format!=='dts')unsupported('DTS stream copy is implemented only into the raw dts muxer');
 if(selected!=='copy'&&format==='dts')unsupported('The dts muxer requires DTS packets (-c:a copy)');
 if(selected!=='copy'&&!['pcm_s16le','pcm_s32le','pcm_f32le'].includes(selected))unsupported('Unsupported DTS output codec: '+selected);
 if((format==='s16le'||format==='s32le'||format==='f32le')&&selected!=='pcm_'+format)unsupported('Raw PCM mux format must match the selected codec');
 if(cpuflags&&selected!=='copy')unsupported('DTS decoding reproduces Native default arm64 NEON arithmetic; -cpuflags is not implemented');
 if(selected==='copy'&&(coreOnly||decoderBitexact))unsupported('Decoder options (core_only, bitexact) have no effect on stream copy and are refused');
 // A WAV output carries the Matroska input's metadata (INFO tags) in Native; that mapping is not ported here.
 if(container==='matroska'&&format==='wav')unsupported('WAV output of Matroska DTS input (input metadata mapping) is not implemented; use -f s16le/s32le/f32le/framemd5/framecrc');
 return Object.freeze({format:format as OutputFormat,codec:selected as OutputCodec,coreOnly,decoderBitexact,overwrite,noOverwrite,bitexact,input:input.url,output:output.url});
}
const containerError=(error:unknown):never=>{
 if(error instanceof DtsContainerError)throw new ExecutionError(error.code==='resource-limit'?'resource-budget':'invalid-data',error.message);
 if(error instanceof DcaUnsupportedError)throw new ExecutionError('unsupported-command',error.message);
 throw error;
};
const readOptions=(context:BackendContext)=>({maxReadBytes:Math.min(65536,context.budget.maxBufferBytes),maxFrameBytes:context.budget.maxBufferBytes,signal:context.signal});
/** The packets the decoder receives and the timestamps of their decoded frames. */
interface DtsSource {
 readonly label:string;
 packets():AsyncGenerator<Uint8Array>;
 /** Each decoded frame's pts in 1/rate, or null when the source's timestamps are not modeled. */
 framePts(decoded:readonly {readonly packet:number;readonly samples:number}[],rate:number):Promise<bigint[]|null>;
}
/** Every decoded frame in order with its packet index; failed packets are reported (output pass) and skipped, as Native continues. */
async function* decodeAll(source:DtsSource,plan:DtsPlan,context:BackendContext,report:boolean):AsyncGenerator<{frame:DcaCoreFrame;packet:number}|{error:string;packet:number}>{
 const decoder=new DcaDecoder({coreOnly:plan.coreOnly,bitexact:plan.decoderBitexact});let index=-1;
 for await(const packet of source.packets()){
  context.signal.throwIfAborted();index++;
  const result=decoder.decode(packet);
  if(result.frame===null){
   if(report)context.reportDiagnostic?.({code:'invalid-data',message:'Error submitting packet to decoder: '+result.message});
   yield {error:result.message,packet:index};continue;
  }
  yield {frame:result.frame,packet:index};
 }
}
interface StreamInfo {sampleRate:number;channels:number;channelMask:number;fixed:boolean;frames:number;samples:bigint;packets:number[];frameSamples:number[];lastSamples:number;maxSamples:number}
/** The frame's planes converted to the packed output codec (swresample's conversion for the decoder's sample format). */
function convert(frame:DcaCoreFrame,codec:PcmCodec):Uint8Array{
 const n=frame.samples;
 if(frame.float){
  if(codec==='pcm_s16le')return convertFltpToS16Neon(frame.float,n);
  if(codec==='pcm_f32le')return interleaveFltp(frame.float,n);
  // av_clipl_int32(llrintf(x * (1U << 31))): the product is exact, rounded to nearest even.
  const planes=frame.float,out=new Uint8Array(n*planes.length*4),view=new DataView(out.buffer);
  for(let c=0;c<planes.length;c++){const plane=planes[c]!;for(let i=0;i<n;i++){
   const y=plane[i]!*2147483648,low=Math.floor(y),f=y-low,r=Number.isNaN(y)?-2147483648:f<0.5?low:f>0.5?low+1:low%2===0?low:low+1;
   view.setInt32((i*planes.length+c)*4,r>2147483647?2147483647:r< -2147483648?-2147483648:r,true);
  }}
  return out;
 }
 const planes=frame.fixed!,width=codec==='pcm_s16le'?2:4,out=new Uint8Array(n*planes.length*width),view=new DataView(out.buffer);
 for(let c=0;c<planes.length;c++){const plane=planes[c]!;for(let i=0;i<n;i++){
  const at=(i*planes.length+c)*width,v=plane[i]!;
  if(codec==='pcm_s16le')view.setInt16(at,v>>16,true);
  else if(codec==='pcm_s32le')view.setInt32(at,v,true);
  else view.setFloat32(at,Math.fround(v)*(1/2147483648),true);
 }}
 return out;
}
/**
 * Packet pts (1/90000) of the raw dts demuxer for every packet up to the last wanted one: the DCA parser times each
 * packet from its core header (npcmblocks * 32 samples, av_rescale'd to the sample rate the first parsed packet
 * exported), compute_pkt_fields advances cur_dts by av_rescale_q_rnd(duration, 1/rate, 1/90000, AV_ROUND_DOWN) from
 * start_time 0. Null when a packet the model needs has no parser timing (Native then falls back to other timestamp
 * sources this port does not model).
 */
async function rawDtsPacketPts(reader:ReadHandle,context:BackendContext,last:number):Promise<{pts:bigint[];rate:number}|null>{
 const pts:bigint[]=[];let rate=0,cur=0n,index=-1;
 for await(const packet of readRawDtsPackets(reader,readOptions(context))){
  index++;
  const params=dcaPacketParams(packet);
  if(params===null||params==='exss')return null;
  if(!rate)rate=params.sampleRate;
  // s->duration = av_rescale(duration, avctx->sample_rate, sample_rate) (round to nearest, ties away from zero).
  const duration=(BigInt(params.duration)*BigInt(rate)+BigInt(params.sampleRate>>1))/BigInt(params.sampleRate);
  pts.push(cur);
  if(index>=last)break;
  cur+=duration*90000n/BigInt(rate);
 }
 return pts.length>last?{pts,rate}:null;
}
/** The raw dts demuxer: parser packets with the parser timestamp model. */
function rawSource(reader:ReadHandle,context:BackendContext):DtsSource{
 return {label:'raw DTS',packets:()=>readRawDtsPackets(reader,readOptions(context)),
  async framePts(decoded,rate){
   // av_rescale_delta's simple round (the 1/90000 packet time base is finer than 1/rate for rate <= 90000).
   if(rate>90000)unsupported('DTS timestamps at sample rates above 90 kHz are not implemented');
   let model:{pts:bigint[];rate:number}|null=null;
   try{model=await rawDtsPacketPts(reader,context,decoded.at(-1)!.packet);}catch(error){containerError(error);}
   if(!model||model.rate!==rate)return null;
   const r=BigInt(rate);return decoded.map(({packet})=>(model!.pts[packet]!*r+45000n)/90000n);
  }};
}
const floorDiv=(a:bigint,b:bigint)=>a>=0n?a/b:-((-a+b-1n)/b),ceilDiv=(a:bigint,b:bigint)=>-floorDiv(-a,b);
/** av_rescale_rnd(a, b, c, AV_ROUND_NEAR_INF) for any sign. */
const rescaleNear=(a:bigint,b:bigint,c:bigint)=>a>=0n?(a*b+c/2n)/c:-((-a*b+c/2n)/c);
/**
 * ffmpeg_dec.c audio_ts_process for packet timestamps in tb (the demuxer's, after the -start_time ts_offset): each
 * frame's pts goes through av_rescale_delta(tb, pts, 1/rate, nb_samples, &last, 1/rate), whose non-simple branch keeps
 * the running sample count while it stays within half a tick of the packet timestamp; a timestamp beyond the
 * predicted one resets the state.
 */
export function rescaleDeltaPts(pts:readonly bigint[],tb:{readonly num:bigint;readonly den:bigint},rate:number,samples:readonly number[]):bigint[]{
 const r=BigInt(rate),num=tb.num*r,den=tb.den,simpleBase=tb.num*r<=tb.den,NOPTS=null as bigint|null;
 let last:bigint|null=NOPTS,lastPts:bigint|null=NOPTS,lastDuration=0n;const out:bigint[]=[];
 for(let i=0;i<pts.length;i++){
  const inTs=pts[i]!,duration=BigInt(samples[i]!);
  // A gap: the frame starts after the predicted pts (rounded up into tb).
  if(lastPts!==null&&inTs>ceilDiv((lastPts+lastDuration)*den,num))last=NOPTS;
  let value:bigint|null=null;
  if(last!==null&&duration&&!simpleBase){
   const a=floorDiv((2n*inTs-1n)*num,den)>>1n,b=(ceilDiv((2n*inTs+1n)*num,den)+1n)>>1n;
   if(!(last<2n*a-b||last>2n*b-a)){const here=last<a?a:last>b?b:last;last=here+duration;value=here;}
  }
  if(value===null){value=rescaleNear(inTs,num,den);last=value+duration;}
  out.push(value);lastPts=value;lastDuration=duration;
 }
 return out;
}
export async function executeDts(command:ParsedCommand,context:BackendContext,probed:ReadHandle):Promise<readonly string[]>{
 const plan=planDtsCommand(command);
 const size=probed.size,readAt=probed.readAt.bind(probed),reader:ReadHandle=Object.freeze({size,readAt});
 return runDts(plan,context,rawSource(reader,context));
}
/**
 * Matroska input whose only track is A_DTS (matroskadec.c: AVSTREAM_PARSE_HEADERS, so the blocks reach the decoder
 * unchanged): decoded to s16le/s32le/f32le/framemd5/framecrc or copied into the raw dts muxer. Null leaves other
 * files to the Matroska route (which refuses A_DTS next to other tracks).
 */
export async function executeDtsMatroska(command:ParsedCommand,context:BackendContext,source:ReadHandle):Promise<readonly string[]|null>{
 let file:MatroskaFile;
 try{file=await openMatroskaFile(source,{maxReadBytes:context.budget.maxBufferBytes,signal:context.signal,maxHeaderBytes:Math.min(16777216,Math.max(65536,Math.floor(context.budget.maxResidentBytes/8))),maxFrames:Math.max(1,Math.floor(context.budget.maxResidentBytes/128))});}
 // Files this scoped open rejects are left to the Matroska route, which reports its own errors.
 catch(error){if(error instanceof MatroskaDemuxError)return null;throw error;}
 if(file.tracks.length!==1||file.tracks[0]!.codecId!=='A_DTS')return null;
 const plan=planDtsCommand(command,'matroska'),track=file.tracks[0]!;
 if(file.webm)unsupported('DTS in WebM input is not implemented');
 if(file.attachments)unsupported('Matroska attachments (attachment streams) are not implemented');
 if(file.blockAdditions||track.maxBlockAdditionId||track.blockAdditionMappings)unsupported('Matroska BlockAdditions are not implemented');
 if(file.discardPadding)unsupported('Matroska DiscardPadding (skip samples side data) is not implemented');
 if(file.unknownTrackBlocks)unsupported('Matroska blocks for unknown track numbers (demuxer resynchronisation) are not implemented');
 if(track.unsupportedEncoding)unsupported(`Matroska tracks with ${track.unsupportedEncoding} are not implemented`);
 if(track.codecDelay||track.seekPreRoll)unsupported('Matroska CodecDelay/SeekPreRoll (initial padding and skip samples) are not implemented');
 if(track.timeScale!==1)unsupported('Matroska TrackTimestampScale other than 1 is not implemented for DTS');
 const frames=file.frames.filter(frame=>frame.stream===track.index);
 if(!frames.length)throw new ExecutionError('invalid-data','No DTS blocks in the Matroska track');
 if(frames.some(frame=>frame.pts===null))unsupported('Matroska DTS blocks without timestamps (laced frames) are not implemented');
 for(let i=1;i<frames.length;i++)if(frames[i]!.pts!<frames[i-1]!.pts!)unsupported('Matroska DTS blocks out of timestamp order are not implemented');
 // ffmpeg's default ts_offset (-start_time) brings the first timestamp to zero.
 const start=frames[0]!.pts!,tb=reduceBoundedRational(file.timecodeScale,1000000000n),maxReadBytes=context.budget.maxBufferBytes;
 const dtsSource:DtsSource={label:'Matroska DTS',
  packets:async function*(){for(const frame of frames){context.signal.throwIfAborted();yield await readMatroskaFrame(source,frame,track.stripPrefix,maxReadBytes,context.signal);}},
  async framePts(decoded,rate){return rescaleDeltaPts(decoded.map(({packet})=>frames[packet]!.pts!-start),tb,rate,decoded.map(({samples})=>samples));}};
 return runDts(plan,context,dtsSource);
}
async function runDts(plan:DtsPlan,context:BackendContext,source:DtsSource):Promise<readonly string[]>{
 const signal=context.signal,budget=Object.freeze({...context.budget});
 if(plan.codec==='copy'){
  // The stream parameters (sample rate) come from the first packet's core header: refuse streams without one.
  let packets=0,first:ReturnType<typeof dcaPacketParams>=null;
  try{for await(const packet of source.packets()){if(!packets)first=dcaPacketParams(packet);packets++;}}catch(error){containerError(error);}
  if(!packets)throw new ExecutionError('invalid-data','No raw DTS packets');
  if(first===null||first==='exss')unsupported('DTS stream copy of a stream whose first packet has no core frame header (DTS-HD/Express extension substream only) is not implemented');
  await assertOutputPolicy(context,plan.output,plan.overwrite,plan.noOverwrite);
  const group=await openOutputGroup(context.filesystem,[plan.output],plan.overwrite,signal),writer=group.writers[0]!;
  try{await muxRawDts(writer,source.packets(),{maxWriteBytes:budget.maxBufferBytes,signal});await group.commit();}
  catch(error){try{await group.abort(error);}catch{}containerError(error);}
  return [plan.output];
 }
 // Pass 1: stream parameters, the exact sample count and every refusal, before any output.
 let info:StreamInfo|null=null,errors=0;
 try{
  for await(const item of decodeAll(source,plan,context,false)){
   if('error' in item){errors++;continue;}
   const {frame,packet}=item,fixed=frame.fixed!==null,channels=(frame.fixed??frame.float)!.length;
   if(!info)info={sampleRate:frame.sampleRate,channels,channelMask:frame.channelMask,fixed,frames:0,samples:0n,packets:[],frameSamples:[],lastSamples:0,maxSamples:0};
   else if(frame.sampleRate!==info.sampleRate||frame.channelMask!==info.channelMask)unsupported('DTS channel layout or sample rate changes mid-stream are not implemented');
   if(info.packets.length*8>budget.maxResidentBytes)throw new ExecutionError('resource-budget','DTS frame table exceeds the resident budget');
   info.packets.push(packet);info.frameSamples.push(frame.samples);info.frames++;info.samples+=BigInt(frame.samples);info.lastSamples=frame.samples;info.maxSamples=Math.max(info.maxSamples,frame.samples);
  }
 }catch(error){containerError(error);}
 if(!info){
  if(!errors)throw new ExecutionError('invalid-data','No decodable DTS frame');
  // Every packet failed: the filter graph and encoder never open, the muxer leaves its already opened output empty and
  // the decode error rate (1 > -max_error_rate 2/3) ends the run with status 69 (ffmpeg_dec.c).
  await assertOutputPolicy(context,plan.output,plan.overwrite,plan.noOverwrite);
  signal.throwIfAborted();
  const empty=await context.filesystem.openWrite(plan.output,{overwrite:plan.overwrite});
  await empty.commit();
  throw new DtsFailure('Decode error rate 1 exceeds maximum 0.666667 (every DTS packet failed to decode)',69,[plan.output]);
 }
 // ffmpeg_dec.c: a decode error rate above -max_error_rate (2/3) ends the run with status 69.
 if(Math.fround(errors/(info.frames+errors))>Math.fround(2/3))unsupported('DTS streams whose decode error rate exceeds 2/3 (Native exits with status 69) are not implemented');
 const stream:StreamInfo=info,pcmCodec=plan.codec as PcmCodec;
 // The decoded planes and their packed conversion are resident together.
 if(stream.maxSamples*stream.channels*8>budget.maxResidentBytes)throw new ExecutionError('resource-budget','DTS frame exceeds the resident budget');
 if(plan.format==='wav')try{validateWavOutput({codec:pcmCodec,channels:stream.channels,sampleRate:stream.sampleRate,channelMask:stream.channelMask},stream.samples,{metadataProfile:'ffmpeg-9.0.2',bitexact:plan.bitexact});}catch(error){throw new ExecutionError('unsupported-command',error instanceof Error?error.message:String(error));}
 const timeBase={num:1n,den:BigInt(stream.sampleRate)};
 let factSamples:bigint|undefined,framePts:bigint[]|null=null;
 const needsPts=plan.format==='framemd5'||plan.format==='framecrc'||plan.format==='wav'&&pcmCodec==='pcm_f32le';
 if(needsPts){
  const decoded=stream.packets.map((packet,i)=>({packet,samples:stream.frameSamples[i]!}));
  const stamps=await source.framePts(decoded,stream.sampleRate);
  if(!stamps)return unsupported(`DTS timestamps for ${source.label} streams with packets the parser cannot time (no core header) or a header rate other than the decoded rate are not implemented`);
  framePts=stamps;
  // wavenc's fact count: maxpts - minpts + last duration.
  if(plan.format==='wav')factSamples=stamps.at(-1)!-stamps[0]!+BigInt(stream.lastSamples);
 }
 await assertOutputPolicy(context,plan.output,plan.overwrite,plan.noOverwrite);
 const group=await openOutputGroup(context.filesystem,[plan.output],plan.overwrite,signal),writer=group.writers[0]!;
 async function* packets():AsyncGenerator<MediaPacket>{
  let position=0n,index=0;
  for await(const item of decodeAll(source,plan,context,true)){
   if('error' in item)continue;
   const {frame}=item;
   if(frame.sampleRate!==stream.sampleRate||frame.channelMask!==stream.channelMask)throw new ExecutionError('invalid-data','DTS stream changed between passes');
   const data=convert(frame,pcmCodec),pts=framePts&&plan.format!=='wav'?framePts[index]!:position;index++;
   yield {streamIndex:0,data,pts,dts:pts,duration:BigInt(frame.samples),timeBase,flags:1};position+=BigInt(frame.samples);
  }
 }
 const layout=channelLayoutName(BigInt(stream.channelMask));
 try{
  if(plan.format==='framemd5'||plan.format==='framecrc')await muxFrameCrc(writer,{codec:pcmCodec,sampleRate:stream.sampleRate,channelLayout:layout},packets(),{maxWriteBytes:budget.maxBufferBytes,signal,bitexact:plan.bitexact,metadataProfile:'ffmpeg-9.0.2',...(plan.format==='framemd5'?{listing:frameHashListing('md5')}:{})});
  else if(plan.format==='wav')await muxWav(writer,{codec:pcmCodec,channels:stream.channels,sampleRate:stream.sampleRate,channelMask:stream.channelMask},packets(),{sampleCount:stream.samples,maxWriteBytes:budget.maxBufferBytes,signal,metadataProfile:'ffmpeg-9.0.2',bitexact:plan.bitexact,...(factSamples===undefined?{}:{factSamples})});
  else await muxRawPcm(writer,{codec:pcmCodec,channels:stream.channels,sampleRate:stream.sampleRate,channelMask:stream.channelMask},packets(),{sampleCount:stream.samples,maxWriteBytes:budget.maxBufferBytes,signal});
  await group.commit();
 }catch(error){try{await group.abort(error);}catch{}containerError(error);}
 return [plan.output];
}
