// SPDX-License-Identifier: LGPL-2.1-or-later
// The raw hevc muxer of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8): libavformat/rawenc.c ff_hevc_muxer
// (ff_raw_write_packet, hevc_check_bitstream, extensions hevc/h265/265), the muxer stream checks of libavformat/mux.c
// init_muxer (FF_OFMT_FLAG_MAX_ONE_OF_EACH, FF_OFMT_FLAG_ONLY_DEFAULT_CODECS), the auto-inserted hevc_mp4toannexb of mux.c
// check_bitstream/write_packets_from_bsfs (AVFMT_FLAG_AUTO_BSF with the -fflags AVOption flag syntax), and the encoder
// selection errors of fftools/ffmpeg_mux_init.c. See ../NOTICE-HEVC-RAW-MUXER.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {HevcBitstreamFilterError,HevcMp4ToAnnexB,hevcNeedsMp4ToAnnexB} from '@edge-ffmpeg/avcodec';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {outputFormatFlags} from './h264-raw-output.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
type File=ParsedCommand['outputs'][number];
const declaredFormat=(file:File)=>file.options.filter(option=>option.name==='-f').at(-1)?.value??undefined;

/** av_guess_format for the output: -f hevc, or no -f and a .hevc/.h265/.265 name (av_match_ext is case-insensitive). */
export function isHevcRawOutput(file:File):boolean{
  const format=declaredFormat(file);
  return format===undefined?/\.(hevc|h265|265)$/i.test(file.url):format==='hevc';
}
export function hevcRawOutputRequested(command:ParsedCommand):boolean{return command.outputs.some(isHevcRawOutput);}
const AVFMT_FLAG_AUTO_BSF=0x200000;

/** A selected output stream as the route sees it, in output order. */
export interface HevcRawStream {readonly kind:'video'|'audio'|'subtitle'|'data';readonly codec:string;readonly codecOption:string|null}
/** Accepted raw hevc request; every field comes from the command. */
export interface HevcRawPlan {
  readonly output:File;readonly overwrite:boolean;readonly noOverwrite:boolean;readonly maps:readonly string[];
  /** -c/-codec/-vcodec/-acodec in command order; `spec` is the stream specifier ('' for none). */
  readonly codecs:readonly {readonly spec:string;readonly value:string}[];
  readonly video:boolean;readonly audio:boolean;
  /** -frames/-frames:v/-vframes: the last value, null for none or negative. */
  readonly frames:bigint|null;
  /** AVFMT_FLAG_AUTO_BSF after -fflags. */
  readonly autoBsf:boolean;
}

/** Every output option the raw hevc route accepts; anything else is refused before the input opens. */
export function preflightHevcRawOutput(command:ParsedCommand,label:string):HevcRawPlan{
  if(command.inputs.length!==1||command.outputs.length!==1)unsupported(`The hevc muxer from ${label} input requires one input and one output`);
  const input=command.inputs[0]!,output=command.outputs[0]!;
  if(!isHevcRawOutput(output))unsupported(`The hevc muxer from ${label} input requires -f hevc or a .hevc/.h265/.265 output`);
  for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/')unsupported('The hevc muxer requires absolute virtual paths (pipe output is not a virtual file)');
  if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
  let overwrite=false,noOverwrite=false,video=true,audio=true,frames:bigint|null=null,flags=AVFMT_FLAG_AUTO_BSF;
  for(const option of command.global){if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;else if(option.name!=='-hide_banner')unsupported(`Unsupported global option for the hevc muxer: ${option.name}`);}
  const maps:string[]=[],codecs:{spec:string;value:string}[]=[];
  for(const option of output.options){
    const codec=/^-(?:c|codec)(?::(.+))?$/.exec(option.name);
    if(codec){if(codec[1]!==undefined&&!/^(\d+|[vas](?::\d+)?)$/.test(codec[1]))unsupported(`Unsupported codec stream specifier for the hevc muxer: ${codec[1]}`);codecs.push({spec:codec[1]??'',value:option.value??''});}
    else if(option.name==='-vcodec')codecs.push({spec:'v',value:option.value??''});
    else if(option.name==='-acodec')codecs.push({spec:'a',value:option.value??''});
    else if(option.name==='-map'){if(maps.length>=64)unsupported('hevc muxer map limit exceeded');maps.push(option.value??'');}
    else if(option.name==='-vn')video=false;else if(option.name==='-an')audio=false;
    else if(option.name==='-sn'||option.name==='-dn')continue;
    else if(option.name==='-f'){if(option.value!=='hevc')unsupported('The hevc muxer route requires -f hevc');}
    else if(option.name==='-bitexact')continue;
    else if(option.name==='-fflags')flags=outputFormatFlags(option.value??'','hevc');
    else if(['-frames','-frames:v','-vframes'].includes(option.name)){try{frames=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
    else unsupported(`Unsupported output option for the hevc muxer: ${option.name}`);
  }
  return {output,overwrite,noOverwrite,maps,codecs,video,audio,frames,autoBsf:(flags&AVFMT_FLAG_AUTO_BSF)!==0};
}

/** The codec option that applies to a stream: the last -c whose specifier matches (type, type:ordinal or input index). */
export function hevcRawCodecOption(plan:HevcRawPlan,kind:HevcRawStream['kind'],ordinal:number,index:number):string|null{
  const letter=kind==='video'?'v':kind==='audio'?'a':kind==='subtitle'?'s':'d';let codec:string|null=null;
  for(const option of plan.codecs){
    const match=/^([vas])(?::(\d+))?$/.exec(option.spec);
    if(option.spec===''||match&&match[1]===letter&&(match[2]===undefined||Number(match[2])===ordinal)||/^\d+$/.test(option.spec)&&Number(option.spec)===index)codec=option.value;
  }
  return codec;
}

/**
 * Encoder selection (ffmpeg_mux_init.c), then init_muxer's stream checks, in output stream order, with Native's messages
 * and statuses. Only stream copy of one HEVC video stream passes.
 */
export function assertHevcRawStreams(streams:readonly HevcRawStream[]):void{
  if(!streams.length)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
  for(const stream of streams){
    const codec=stream.codecOption;
    // The reference build has no HEVC encoder (Native: AVERROR_ENCODER_NOT_FOUND, status 8).
    if(codec===null)throw new ExecutionError('encoder-not-found',`Automatic encoder selection failed Default encoder for format hevc (codec ${stream.kind==='video'?'hevc':'none'}) is probably disabled. Please choose an encoder manually.`,{exitCode:8});
    if(codec!=='copy'){
      if(/265|hevc/.test(codec))throw new ExecutionError('encoder-not-found',`Unknown encoder '${codec}'`,{exitCode:8});
      unsupported(`Encoding for the hevc muxer is not implemented: only stream copy (-c:v copy) of HEVC is supported, not ${JSON.stringify(codec)}`);
    }
  }
  let videos=0;
  for(const stream of streams){
    if(stream.kind==='video'){
      if(stream.codec!=='hevc')throw new ExecutionError('invalid-arguments','hevc muxer supports only codec hevc for type video',{exitCode:234});
      if(++videos>1)throw new ExecutionError('invalid-arguments','hevc muxer does not support more than one stream of type video',{exitCode:234});
    }else throw new ExecutionError('invalid-arguments',`hevc muxer does not support any stream of type ${stream.kind}`,{exitCode:234});
  }
}

/** One copied packet as it reaches the muxer (after of_streamcopy and the frame limit). */
export interface HevcRawPacket {readonly data:Uint8Array}

/**
 * Writes the copied packets: the first packet decides whether hevc_mp4toannexb is inserted (when autobsf is on); each filtered
 * packet is written as is (ff_raw_write_packet). A packet the filter rejects fails the command with Native's status. The output
 * is opened only after the output policy check.
 */
export async function writeHevcRaw(context:BackendContext,plan:HevcRawPlan,extradata:Uint8Array|null,packets:AsyncIterable<HevcRawPacket>):Promise<readonly string[]>{
  const maxOutputBytes=Math.max(1,Math.floor(context.budget.maxResidentBytes/4));
  await assertOutputPolicy(context,plan.output.url,plan.overwrite,plan.noOverwrite);
  const group=await openOutputGroup(context.filesystem,[plan.output.url],plan.overwrite,context.signal),writer=group.writers[0]!;
  const write=async(data:Uint8Array)=>{for(let offset=0;offset<data.length;offset+=context.budget.maxBufferBytes){context.signal.throwIfAborted();await writer.write(data.subarray(offset,offset+context.budget.maxBufferBytes));}};
  try{
    let checked=false,filter:HevcMp4ToAnnexB|null=null,reported=0;
    const report=()=>{if(filter)for(;reported<filter.warnings.length;reported++)context.reportDiagnostic?.({code:'bitstream-filter-warning',message:filter.warnings[reported]!});};
    for await(const packet of packets){
      context.signal.throwIfAborted();
      if(!checked){
        checked=true;
        // check_bitstream on the first packet: ff_stream_add_bitstream_filter initialises the filter from the stream
        // extradata only now, so a stream whose packets are all dropped never reaches it. An init failure is returned by
        // av_write_frame to of_streamcopy (status 183).
        if(plan.autoBsf&&hevcNeedsMp4ToAnnexB(packet.data)){
          try{filter=new HevcMp4ToAnnexB(extradata,{maxOutputBytes});}
          catch(error){
            if(error instanceof HevcBitstreamFilterError&&error.code==='invalid-data'){
              context.reportDiagnostic?.({code:'bitstream-filter-error',message:error.message});
              throw new ExecutionError('invalid-data','Error submitting a packet to the muxer: Invalid data found when processing input',{exitCode:183});
            }
            throw filterError(error);
          }
          report();
        }
      }
      if(!filter){await write(packet.data);continue;}
      // av_bsf_send_packet treats an empty packet as the drain request; later packets would then be refused.
      if(!packet.data.length)unsupported('Empty packets through hevc_mp4toannexb (a bitstream filter drain) are not implemented');
      let data:Uint8Array;
      try{data=filter.filter(packet.data);}
      catch(error){
        // write_packets_from_bsfs: the error ends the do/while loop and reaches the muxer (status 183). Native keeps the
        // packets written so far; this port aborts the output instead, as every failed command does.
        if(error instanceof HevcBitstreamFilterError&&error.code==='invalid-data')throw new ExecutionError('invalid-data','Error applying bitstream filters to an output packet for stream #0: Invalid data found when processing input',{exitCode:183});
        throw filterError(error);
      }
      report();
      await write(data);
    }
    context.signal.throwIfAborted();await writer.commit();await group.commit();return [plan.output.url];
  }catch(error){
    if(error instanceof OutputGroupError)throw error;
    try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('hevc output cleanup failed',group.effects(),error,[cleanup]);}
    throw error;
  }
}
function filterError(error:unknown):unknown{
  if(error instanceof HevcBitstreamFilterError)return new ExecutionError(error.code==='resource-limit'?'resource-budget':'invalid-data',error.message);
  return error;
}

/** Applies the copy frame limit (-frames) to a packet sequence. */
export async function* limitHevcRawPackets(packets:AsyncIterable<HevcRawPacket>,limit:bigint|null):AsyncIterable<HevcRawPacket>{
  if(limit===0n)return;
  let written=0n;
  for await(const packet of packets){yield packet;if(limit!==null&&++written>=limit)return;}
}
