import {expect} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecResult} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
export const native=resolve('.build/reference/ffmpeg');
/** The pinned Native reference is macOS arm64: the ported kernels reproduce its fmadd contractions and libm results. */
export const referencePlatform=process.platform==='darwin'&&process.arch==='arm64'&&existsSync(native);
/** Deterministic interleaved PCM: integer formats use every byte pattern, floating formats stay finite in [-1,1], include -0 and
 * a few loud transients. */
export function pcm(width:number,floating:boolean,count:number,seed=0):Uint8Array{
  const data=new Uint8Array(count*width),view=new DataView(data.buffer);
  for(let i=0;i<count;i++){
    if(!floating)for(let b=0;b<width;b++)view.setUint8(i*width+b,(i*73+b*151+37+seed*11)&255);
    else{const value=i===0?-0:Math.sin(i*(0.731+seed*0.01))*((i%13)/12)*(i%97===0?1:0.6)+(i%29===0?0.3*Math.cos(i*7.1):0);if(width===4)view.setFloat32(i*4,value,true);else view.setFloat64(i*8,value,true);}
  }
  return data;
}
export async function harness(prefix:string,budget=1<<20){
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
  return {root,frontend:new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<24,maxBufferBytes:budget,maxPendingPackets:2,maxCpuTimeMs:60000}})};
}
const place=(root:string,arg:string)=>arg.startsWith('/')?join(root,arg.slice(1)):arg;
/** Runs Native and ours on the same arguments (virtual paths start with '/'); returns both outputs and our result. */
export async function compare(root:string,frontend:FFmpeg,args:readonly string[],out:string,nativeLog='error'):Promise<{ours:Buffer;theirs:Buffer;result:ExecResult;stderr:string}>{
  const run=spawnSync(native,['-hide_banner','-v',nativeLog,'-y',...args.map(arg=>place(root,arg)),join(root,`native-${out}`)],{maxBuffer:1<<26,encoding:'buffer'});
  expect(run.status,run.stderr.toString()).toBe(0);
  const result=await frontend.exec(['-y',...args,`/${out}`]);
  expect(result.exitCode,JSON.stringify({args,diagnostics:result.diagnostics})).toBe(0);
  return {ours:readFileSync(join(root,out)),theirs:readFileSync(join(root,`native-${out}`)),result,stderr:run.stderr.toString()};
}
/** Native's exit status and ours for a refused request: ours must fail without writing the output, with `message` first. */
export async function refusal(root:string,frontend:FFmpeg,args:readonly string[],out:string):Promise<{status:number|null;stderr:string;result:ExecResult;written:boolean}>{
  const run=spawnSync(native,['-hide_banner','-v','error','-y',...args.map(arg=>place(root,arg)),join(root,`native-${out}`)],{encoding:'utf8'});
  const result=await frontend.exec(['-y',...args,`/${out}`]);
  return {status:run.status,stderr:run.stderr,result,written:existsSync(join(root,out))};
}
/** Native info lines of one filter instance, without the '[name @ address] ' prefix. */
/** Native lines of one filter as our 'filter-log' diagnostics carry them: '[instance] message', without the ' @ address'. */
export const filterLog=(stderr:string,filter:string):string[]=>stderr.split('\n').filter(line=>new RegExp(`^\\[(?:Parsed_${filter}_\\d+|${filter}@\\S+) @ 0x[0-9a-f]+\\] `).test(line)).map(line=>line.replace(/^\[(\S+) @ 0x[0-9a-f]+\] /,'[$1] '));
export const ourLog=(result:ExecResult):string[]=>result.diagnostics.filter(diagnostic=>diagnostic.code==='filter-log').map(diagnostic=>diagnostic.message);
export function writeNative(args:readonly string[]):void{execFileSync(native,['-hide_banner','-v','error','-y',...args]);}
