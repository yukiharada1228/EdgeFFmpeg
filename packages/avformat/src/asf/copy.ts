// SPDX-License-Identifier: LGPL-2.1-or-later
// ASF stream copy to framecrc: fftools/ffmpeg_demux.c (ts_fixup, ts_discontinuity_detect), fftools/ffmpeg_mux_init.c
// (map_auto_video/map_auto_audio, streamcopy_init), fftools/ffmpeg_mux.c (of_streamcopy, mux_fixup_ts),
// libavformat/mux.c (guess_pkt_duration, ff_interleave_packet_per_dts) and libavformat/framecrcenc.c/framehash.c
// (pinned FFmpeg 946fcce0). See NOTICE-ASF.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand,Option} from '@edge-ffmpeg/cli';
import {AsfError,asfAudioFrameDuration,frameCrcChecksum,ffmpegReferenceMuxerSoftware} from '@edge-ffmpeg/containers';
import type {AsfAudioCodec} from '@edge-ffmpeg/containers';
import {channelLayoutName,defaultChannelLayout,rescaleQRounding,AV_ROUND_NEAR_INF,AV_ROUND_PASS_MINMAX} from '@edge-ffmpeg/avutil';
import {assertOutputPolicy} from '../output-policy.js';
import {openOutputGroup,OutputGroupError} from '../output-group.js';
import {openAsfDemux} from './demux.js';
import type {AsfDemux,AsfDemuxStream} from './demux.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const TB={num:1n,den:1000n},US={num:1n,den:1000000n},AV_TIME_BASE=1000000n;
/** dts_error_threshold: 3600*30 seconds. */
const DTS_ERROR_THRESHOLD=3600n*30n*AV_TIME_BASE;
export function wantsAsfInput(command:ParsedCommand):boolean{return command.inputs.some(file=>file.options.filter(option=>option.name==='-f').at(-1)?.value==='asf');}
/** The AsfError and demux budgets as ExecutionError, with native's exit status where native refuses the input too. */
export function asfExecutionError(error:unknown):unknown{
  if(!(error instanceof AsfError))return error;
  if(error.code==='unsupported')return new ExecutionError('unsupported-command',error.message);
  if(error.code==='resource-limit')return new ExecutionError('resource-limit',error.message);
  return new ExecutionError('invalid-data',error.message,error.native===undefined?{}:{exitCode:error.native});
}
export interface AsfRequestBudget {readonly maxReadBytes:number;readonly maxHeaderBytes:number;readonly maxPacketBytes:number;readonly maxBufferedBytes:number}
export function asfBudget(context:BackendContext):AsfRequestBudget{
  const budget=context.budget;
  return {maxReadBytes:Math.max(1,Math.min(65536,budget.maxBufferBytes)),maxHeaderBytes:Math.max(1,Math.min(16777216,budget.maxResidentBytes)),maxPacketBytes:Math.max(1,Math.min(1<<24,budget.maxResidentBytes)),maxBufferedBytes:Math.max(1,budget.maxResidentBytes)};
}
interface Selection {readonly input:number}
/** Stream selection: explicit -map specifiers in order, or map_auto_video then map_auto_audio. */
function selectStreams(demux:AsfDemux,maps:readonly string[],video:boolean,audio:boolean):Selection[]{
  const streams=demux.streams;
  if(maps.length){
    const out:Selection[]=[];
    for(const map of maps){
      const match=/^0(?::(v|a))?(?::(\d+))?$/.exec(map);
      if(!match)unsupported('Unsupported ASF stream map: '+map);
      const type=match![1]==='v'?'video':match![1]==='a'?'audio':null,number=match![2]===undefined?null:Number(match![2]);
      const candidates=streams.filter(st=>type===null||st.header.type===type);
      const chosen=number===null?candidates:candidates[number]?[candidates[number]!]:[];
      if(!chosen.length)throw new ExecutionError('invalid-arguments',`Stream map '${map}' matches no streams.`,{exitCode:234});
      for(const st of chosen)out.push({input:st.index});
    }
    return out;
  }
  const out:Selection[]=[];
  if(video){
    let best:AsfDemuxStream|null=null,bestScore=0n;
    for(const st of streams){if(st.header.type!=='video')continue;const score=BigInt(st.header.width)*BigInt(st.header.height)+(st.newPackets?100000000n:0n);if(score>bestScore){bestScore=score;best=st;}}
    if(best)out.push({input:best.index});
  }
  if(audio){
    let best:AsfDemuxStream|null=null,bestScore=0;
    for(const st of streams){if(st.header.type!=='audio')continue;const score=st.header.channels+(st.newPackets?100000000:0);if(score>bestScore){bestScore=score;best=st;}}
    if(best)out.push({input:best.index});
  }
  return out;
}
function codecFor(codecs:readonly Option[],outputs:readonly AsfDemuxStream[],index:number):string|null{
  const st=outputs[index]!;let codec:string|null=null;
  const typeIndex=outputs.slice(0,index).filter(other=>other.header.type===st.header.type).length,letter=st.header.type==='video'?'v':'a';
  for(const option of codecs){
    const spec=option.name;
    if(spec===''||spec===letter||spec===`${letter}:${typeIndex}`||spec===String(index))codec=option.value;
  }
  return codec;
}
interface Row {readonly out:number;readonly dts:bigint;readonly pts:bigint;readonly duration:bigint;readonly size:number;readonly crc:number;readonly key:boolean}
/** `ffmpeg -i in.asf -c copy -f framecrc out`: the native framecrc text for the scoped streams and options. */
/** fusedRfps selects the darwin-arm64 FMA contraction of the frame-rate estimate (the linux-x64 numeric profile passes false). */
export async function executeAsfCopy(command:ParsedCommand,context:BackendContext,probed?:ReadHandle,fusedRfps=true):Promise<readonly string[]>{
  if(command.inputs.length!==1||command.outputs.length!==1)unsupported('ASF input currently requires one input and one output');
  const input=command.inputs[0]!,output=command.outputs[0]!;
  for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/')unsupported('ASF input requires absolute virtual paths');
  if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('ASF input/output paths must differ');
  let overwrite=false,noOverwrite=false,bitexact=false,video=true,audio=true,format:string|null=null;
  const maps:string[]=[],codecs:Option[]=[];
  for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name!=='-hide_banner')unsupported('Unsupported ASF global option: '+option.name);}
  for(const option of input.options){
    if(option.name==='-f'&&option.value==='asf')continue;
    if(option.name==='-ss')unsupported('ASF input seeking (-ss) is not implemented; native seeks through the simple index object or asf_read_pts');
    unsupported('Unsupported ASF input option: '+option.name);
  }
  for(const option of output.options){
    const codec=/^-(?:c|codec)(?::(.+))?$/.exec(option.name);
    if(codec){const spec=codec[1]??'';if(!/^(?:[va](?::\d+)?|\d+)?$/.test(spec))unsupported('Unsupported ASF codec stream specifier: '+spec);codecs.push({name:spec,value:option.value});}
    else if(option.name==='-vcodec')codecs.push({name:'v',value:option.value});
    else if(option.name==='-acodec')codecs.push({name:'a',value:option.value});
    else if(option.name==='-map'){if(maps.length>=64)unsupported('ASF map limit exceeded');maps.push(option.value??'');}
    else if(option.name==='-vn')video=false;
    else if(option.name==='-an')audio=false;
    else if(option.name==='-f')format=option.value;
    else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
    else unsupported('Unsupported ASF output option: '+option.name);
  }
  if(format!=='framecrc')unsupported('ASF input currently requires explicit -f framecrc output');
  if(maps.length&&(!video||!audio))unsupported('ASF -vn/-an together with -map is not implemented');
  if(codecs.some(option=>option.value!=='copy'))unsupported('ASF input currently requires stream copy (-c copy); no ASF decoder is implemented');
  context.signal.throwIfAborted();
  const source=probed??await context.filesystem.openRead(input.url),budget={...asfBudget(context),fusedRfps};
  const open=async()=>{try{return await openAsfDemux(source,{...budget,signal:context.signal});}catch(error){throw asfExecutionError(error);}};
  const probe=await open();
  const selected=selectStreams(probe,maps,video,audio);
  if(!selected.length)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
  const outputs=selected.map(s=>probe.streams[s.input]!);
  for(let i=0;i<outputs.length;i++)if(codecFor(codecs,outputs,i)!=='copy')unsupported('ASF input currently requires stream copy (-c copy) for every selected stream; no ASF decoder is implemented');
  const header:string[]=[];
  outputs.forEach((st,i)=>{const extradata=st.header.extradata;if(extradata)header.push(`#extradata ${i}: ${String(extradata.length).padStart(8)}, 0x${frameCrcChecksum(extradata).toString(16).padStart(8,'0')}\n`);});
  if(!bitexact)header.push(`#software: ${ffmpegReferenceMuxerSoftware}\n`);
  outputs.forEach((st,i)=>{
    const h=st.header;
    header.push(`#tb ${i}: 1/1000\n#media_type ${i}: ${h.type}\n#codec_id ${i}: ${h.codec}\n`);
    if(h.type==='audio'){
      // guess_input_channel_layout: an unspecified order becomes av_channel_layout_default when one exists.
      const name=h.channelMask!==null?channelLayoutName(h.channelMask):defaultChannelLayout(h.channels)?.name??`${h.channels} channels`;
      header.push(`#sample_rate ${i}: ${h.sampleRate}\n#channel_layout_name ${i}: ${name}\n`);
    }else header.push(`#dimensions ${i}: ${h.width}x${h.height}\n#sar ${i}: ${h.sampleAspectRatio.num}/${h.sampleAspectRatio.den}\n`);
  });
  const maxRows=Math.max(1024,Math.floor(context.budget.maxResidentBytes/64));
  // The first pass validates every packet without an output; the second writes the same rows.
  await copyRows(probe,selected.map(s=>s.input),maxRows,context.signal,async()=>{});
  await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
  const group=await openOutputGroup(context.filesystem,[output.url],overwrite,context.signal);
  try{
    const text=new TextEncoder(),writer=group.writers[0]!,maxWrite=Math.max(1,context.budget.maxBufferBytes);
    let pending='';
    const flush=async()=>{const bytes=text.encode(pending);pending='';for(let offset=0;offset<bytes.length;offset+=maxWrite){context.signal.throwIfAborted();await writer.write(bytes.subarray(offset,offset+maxWrite));}};
    pending=header.join('');
    await copyRows(await open(),selected.map(s=>s.input),maxRows,context.signal,async chunk=>{pending+=chunk;if(pending.length>=maxWrite)await flush();});
    if(pending)await flush();
    await writer.commit();await group.commit();return [output.url];
  }catch(error){
    const mapped=asfExecutionError(error);
    if(mapped instanceof OutputGroupError)throw mapped;
    try{await group.abort(mapped);}catch(cleanup){throw new OutputGroupError('ASF output cleanup failed',group.effects(),mapped,[cleanup]);}
    throw mapped;
  }
}
/** Demux and the ffmpeg CLI timestamp pipeline for the selected input streams; only framecrc fields are kept. */
async function copyRows(demux:AsfDemux,selected:readonly number[],maxRows:number,signal:AbortSignal,write:(text:string)=>Promise<void>):Promise<void>{
  let batch='';const sink=(line:string)=>{batch+=line;};
  for(const st of demux.streams)if(!selected.includes(st.index))demux.discard(st.index);
  const startTime=demux.startTime,tsOffset=startTime===null?0n:-startTime,offset=rescaleQRounding(tsOffset,US,TB,AV_ROUND_NEAR_INF);
  const perInput=new Map<number,number[]>();selected.forEach((input,i)=>{const list=perInput.get(input)??[];list.push(i);perInput.set(input,list);});
  const wrapDone=new Map<number,boolean>(),nextDts=new Map<number,bigint>(),started=selected.map(()=>false),lastMuxDts:(bigint|null)[]=selected.map(()=>null);
  const queues:Row[][]=selected.map(()=>[]);let rows=0;
  const emit=(flush:boolean)=>{
    for(;;){
      if(!flush&&queues.some(q=>!q.length))return;
      let best=-1;
      for(let i=0;i<queues.length;i++){const head=queues[i]![0];if(!head)continue;if(best<0||head.dts<queues[best]![0]!.dts)best=i;}
      if(best<0)return;
      const row=queues[best]!.shift()!;rows--;
      sink(`${row.out}, ${String(row.dts).padStart(10)}, ${String(row.pts).padStart(10)}, ${String(row.duration).padStart(8)}, ${String(row.size).padStart(8)}, 0x${row.crc.toString(16).padStart(8,'0')}${row.key?'':', F=0x0'}\n`);
    }
  };
  try{
    for(let pkt=await demux.next();pkt;pkt=await demux.next()){
      signal.throwIfAborted();
      const targets=perInput.get(pkt.streamIndex);if(!targets)continue;
      const st=demux.streams[pkt.streamIndex]!;
      let dts=pkt.dts,pts=pkt.pts;
      // ts_fixup: wrap correction against the effective start time, then the input ts_offset.
      if(!wrapDone.get(pkt.streamIndex)&&startTime!==null){
        const stime=rescaleQRounding(startTime,US,TB,AV_ROUND_NEAR_INF),stime2=stime+(1n<<32n);let done=true;
        if(stime2>stime&&dts!==null&&dts>stime+(1n<<31n)){dts-=1n<<32n;done=false;}
        if(stime2>stime&&pts!==null&&pts>stime+(1n<<31n)){pts-=1n<<32n;done=false;}
        wrapDone.set(pkt.streamIndex,done);
      }
      if(dts===null||pts===null)return unsupported('ASF packets without timestamps are not implemented');
      dts+=offset;pts+=offset;
      // ts_discontinuity_detect (not AVFMT_TS_DISCONT): a DTS or PTS beyond dts_error_threshold would be dropped natively.
      const next=nextDts.get(pkt.streamIndex);
      if(next!==undefined){
        const pktDts=rescaleQRounding(dts,TB,US,AV_ROUND_NEAR_INF|AV_ROUND_PASS_MINMAX),pktPts=rescaleQRounding(pts,TB,US,AV_ROUND_NEAR_INF);
        for(const delta of [pktDts-next,pktPts-next])if((delta<0n?-delta:delta)>DTS_ERROR_THRESHOLD)unsupported('ASF timestamp jumps beyond the 30-hour dts_error_threshold are not implemented');
      }
      // ist_dts_update: next_dts follows the packet DTS (+ duration for video; audio frame_size is 0 for the scoped codecs).
      let advanced=rescaleQRounding(dts,TB,US,AV_ROUND_NEAR_INF);
      if(st.header.type==='video'&&pkt.duration)advanced+=rescaleQRounding(pkt.duration,TB,US,AV_ROUND_NEAR_INF);
      nextDts.set(pkt.streamIndex,advanced);
      const crc=frameCrcChecksum(pkt.data,signal);
      for(const out of targets){
        // of_streamcopy: drop leading non-key packets; PTS follows DTS for audio.
        if(!started[out]&&!pkt.key)continue;
        started[out]=true;
        let outDts=dts,outPts=st.header.type==='audio'?dts:pts;
        // mux_fixup_ts: framecrc is AVFMT_TS_NONSTRICT, so a DTS below the previous one is raised to it.
        const last=lastMuxDts[out]!;
        if(last!==null&&outDts<last){if(outPts>=outDts)outPts=outPts>last?outPts:last;outDts=last;}
        lastMuxDts[out]=outDts;
        // guess_pkt_duration
        let duration=pkt.duration;
        if(!duration){
          if(st.header.type==='video'){if(st.avgFrameRate.num>0&&st.avgFrameRate.den>0)duration=rescaleQRounding(1n,{num:BigInt(st.avgFrameRate.den),den:BigInt(st.avgFrameRate.num)},TB,AV_ROUND_NEAR_INF);}
          else{const h=st.header,frame=asfAudioFrameDuration({codec:h.codec as AsfAudioCodec,sampleRate:h.sampleRate,channels:h.channels,blockAlign:h.blockAlign,bitRate:h.bitRate,frameSize:0},pkt.data.length);if(frame&&h.sampleRate)duration=rescaleQRounding(BigInt(frame),{num:1n,den:BigInt(h.sampleRate)},TB,AV_ROUND_NEAR_INF);}
        }
        queues[out]!.push({out,dts:outDts,pts:outPts,duration,size:pkt.data.length,crc,key:pkt.key});
        if(++rows>maxRows)unsupported('ASF interleaving queue exceeds the memory budget');
      }
      emit(false);
      if(batch){const text=batch;batch='';await write(text);}
    }
    emit(true);
    if(batch)await write(batch);
  }catch(error){throw asfExecutionError(error);}
}
