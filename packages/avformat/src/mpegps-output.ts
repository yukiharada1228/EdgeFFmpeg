// SPDX-License-Identifier: LGPL-2.1-or-later
// The muxing layer around the MPEG program stream muxers (./mpegps-mux.ts) as the pinned FFmpeg 9.0.2 CLI drives them
// (946fcce07b6dcd0331c8cc609192aeff5e1924f8): av_guess_format for -f mpeg/vcd/vob/svcd/dvd and the mpg/mpeg, vob (the
// svcd muxer, which precedes vob in muxer_list and shares its extension) and dvd extensions, the -muxdelay default
// max_delay of 0.7 s, the muxers' default preload of 0.5 s, libavformat/mux.c (init_muxer's avoid_negative_ts resolution
// to make_non_negative, handle_avoid_negative_ts on the first written packet, ff_interleave_packet_per_dts in the callers)
// and fftools/ffmpeg_mux.c's "Could not write header" failure. See ../NOTICE-MPEGPS.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {MpegPsMuxer,MpegPsMuxError,MPEG_PS_FORMATS,MPEG_PS_NOPTS} from './mpegps-mux.js';
import type {MpegPsFormat,MpegPsMuxStream} from './mpegps-mux.js';

const formatOf=(file:{readonly options:readonly {readonly name:string;readonly value:string|null}[]})=>file.options.filter(option=>option.name==='-f').at(-1)?.value??null;
/**
 * The program stream muxer av_guess_format picks: -f mpeg/vcd/vob/svcd/dvd, or an output named .mpg/.mpeg (mpeg), .vob
 * (svcd: both svcd and vob list the extension and svcd is registered first) or .dvd (dvd). null for other muxers.
 */
export function mpegPsOutputFormat(file:{readonly url:string;readonly options:readonly {readonly name:string;readonly value:string|null}[]}):MpegPsFormat|null{
 const format=formatOf(file);
 if(format!==null)return (MPEG_PS_FORMATS as readonly string[]).includes(format)?format as MpegPsFormat:null;
 const extension=/\.([^./]+)$/.exec(file.url)?.[1]?.toLowerCase()??'';
 if(extension==='mpg'||extension==='mpeg')return 'mpeg';
 if(extension==='vob')return 'svcd';
 if(extension==='dvd')return 'dvd';
 return null;
}
/** The default video codec of a program stream muxer (audio is mp2 for all of them). */
export const mpegPsDefaultVideoCodec=(format:MpegPsFormat):'mpeg1video'|'mpeg2video'=>format==='mpeg'||format==='vcd'?'mpeg1video':'mpeg2video';
/** -muxdelay 0.7 (ffmpeg_mux_init.c: oc->max_delay = (int)(mux_max_delay * AV_TIME_BASE)). */
export const MPEG_PS_CLI_MAX_DELAY=700000;
/** The muxer AVOptions and the muxing options that change program stream output (see applyMpegPsMuxerOption). */
export const MPEG_PS_MUXER_OPTIONS=/^-(muxrate|preload|packetsize|muxdelay|muxpreload|max_interleave_delta|avoid_negative_ts|output_ts_offset|flush_packets|max_delay|target)$/;
/** The muxer settings a command may change: AVFormatContext packet_size and the muxrate/preload AVOptions. */
export interface MpegPsMuxerSettings {packetSize:number;muxRate:number;preload:number}
export const defaultMpegPsMuxerSettings=():MpegPsMuxerSettings=>({packetSize:0,muxRate:0,preload:500000});
const SETTING_RANGES:Readonly<Record<string,readonly [keyof MpegPsMuxerSettings,number]>>={'-packetsize':['packetSize',2147483647],'-muxrate':['muxRate',((1<<22)-1)*(8*50)],'-preload':['preload',2147483647]};
/**
 * One of MPEG_PS_MUXER_OPTIONS: -packetsize, -muxrate and -preload as plain decimal integers within their AVOption
 * ranges are applied; expressions, suffixes, out-of-range values and the other muxing options are refused.
 */
export function applyMpegPsMuxerOption(settings:MpegPsMuxerSettings,name:string,value:string|null):void{
 const range=SETTING_RANGES[name];
 if(!range)throw new ExecutionError('unsupported-command',`MPEG program stream muxer option ${name} is not implemented: only -packetsize, -muxrate and -preload are`);
 if(value===null||!/^\d{1,10}$/.test(value)||Number(value)>range[1])throw new ExecutionError('unsupported-command',`${name} ${JSON.stringify(value)} is not implemented: only plain decimal integers within the option's range (0 to ${range[1]}) are`);
 settings[range[0]]=Number(value);
}
/** A packet in muxer order with its timestamps in 1/90000 (pts null for none) before handle_avoid_negative_ts. */
export interface MpegPsOrderedPacket {readonly stream:number;readonly pts:bigint|null;readonly dts:bigint;readonly key:boolean;read():Promise<Uint8Array>|Uint8Array}
export interface MpegPsTarget {readonly url:string;readonly format:MpegPsFormat;readonly overwrite:boolean;readonly noOverwrite:boolean;readonly settings?:MpegPsMuxerSettings}
/**
 * mpeg_mux_init (its failures as of_write_header reports them), then the packets in muxer order through
 * handle_avoid_negative_ts and mpeg_mux_write_packet, and mpeg_mux_end. The output is opened after the muxer accepted its
 * streams and `prepare` found every packet, and published only when every packet was written.
 */
export async function writeMpegPs(context:BackendContext,target:MpegPsTarget,streams:readonly MpegPsMuxStream[],prepare:()=>Promise<AsyncIterable<MpegPsOrderedPacket>|Iterable<MpegPsOrderedPacket>>):Promise<readonly string[]>{
 const maxWriteBytes=Math.max(4096,context.budget.maxBufferBytes);
 await assertOutputPolicy(context,target.url,target.overwrite,target.noOverwrite);
 let muxer:MpegPsMuxer;
 try{muxer=new MpegPsMuxer(target.format,streams,{maxDelay:MPEG_PS_CLI_MAX_DELAY,packetSize:target.settings?.packetSize??0,muxRate:target.settings?.muxRate??0,preload:target.settings?.preload??500000,maxPendingBytes:Math.max(1<<16,maxWriteBytes*4),maxFifoBytes:Math.max(1<<20,Math.floor(context.budget.maxResidentBytes/4))});}
 catch(error){
  if(error instanceof MpegPsMuxError){
   context.reportDiagnostic?.({code:'muxer-error',message:error.message});
   throw new ExecutionError('invalid-arguments',`Could not write header (incorrect codec parameters ?): ${error.exitCode===234?'Invalid argument':'Not yet implemented in FFmpeg, patches welcome'}`,{exitCode:error.exitCode});
  }
  throw error;
 }
 let reported=0;const report=()=>{for(;reported<muxer.warnings.length;reported++)context.reportDiagnostic?.({code:'muxer-warning',message:muxer.warnings[reported]!});};
 report();
 const packets=await prepare();
 const group=await openOutputGroup(context.filesystem,[target.url],target.overwrite,context.signal),writer=group.writers[0]!;
 const drain=async(force:boolean)=>{
  if(!force&&muxer.pendingBytes<maxWriteBytes)return;
  const bytes=muxer.take();
  for(let offset=0;offset<bytes.length;offset+=maxWriteBytes){context.signal.throwIfAborted();await writer.write(bytes.subarray(offset,offset+maxWriteBytes));}
 };
 try{
  let offset:bigint|null=null;
  for await(const packet of packets){
   context.signal.throwIfAborted();
   const data=await packet.read();
   // handle_avoid_negative_ts (MAKE_NON_NEGATIVE): the first written packet has the smallest DTS of the buffered packets.
   if(offset===null)offset=packet.dts<0n?-packet.dts:0n;
   muxer.writePacket(packet.stream,data,packet.pts===null?MPEG_PS_NOPTS:packet.pts+offset,packet.dts+offset,packet.key);
   report();
   await drain(false);
  }
  muxer.end();report();
  await drain(true);
  context.signal.throwIfAborted();await writer.commit();await group.commit();return [target.url];
 }catch(error){
  if(error instanceof OutputGroupError)throw error;
  try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('MPEG program stream output cleanup failed',group.effects(),error,[cleanup]);}
  if(error instanceof RangeError&&/budget/.test(error.message))throw new ExecutionError('resource-budget',error.message);
  throw error;
 }
}
