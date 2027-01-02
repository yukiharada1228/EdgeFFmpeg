import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import type {ExecutionBackend} from '@edge-ffmpeg/core';

export interface ApiRun {readonly exitCode:number;readonly output:Uint8Array;readonly commits:number;readonly aborts:number;readonly opens:number;readonly diagnostics:unknown}
export const huffyuvBudget={maxResidentBytes:1<<26,maxBufferBytes:1<<23,maxCpuTimeMs:60000,maxPendingPackets:8};
/** Run argv (with /input and /output placeholders) against an in-memory filesystem. */
export async function apiRun(input:Uint8Array,before:readonly string[],after:readonly string[],backend:ExecutionBackend=createMediaBackend(),budget=huffyuvBudget,outputUrl='/output'):Promise<ApiRun>{
 const chunks:Uint8Array[]=[];let commits=0,aborts=0,opens=0;
 const api=new FFmpeg({backend,budget,filesystem:{
  async openRead(){return {size:BigInt(input.length),async readAt(at:bigint,length:number){return input.slice(Number(at),Number(at)+length);}};},
  async openWrite(){opens++;return {async write(bytes:Uint8Array){chunks.push(new Uint8Array(bytes));},async commit(){commits++;},async abort(){aborts++;chunks.length=0;}};}
 }});
 const result=await api.exec([...before,'-i','/input',...after,outputUrl]);
 return {exitCode:result.exitCode,output:Buffer.concat(chunks),commits,aborts,opens,diagnostics:result.diagnostics};
}
