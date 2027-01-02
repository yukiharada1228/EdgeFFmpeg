import {expect} from 'vitest';
import {execFile} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {executableFormat} from '../../packages/avfilter/src/video-ops/formats.js';
import {runBoundedCases} from './native-oracle.js';
import {collectingOutput} from './output.js';
const native=resolve('.build/reference/ffmpeg');
const run=(args:readonly string[],signal:AbortSignal)=>new Promise<{stdout:Buffer;stderr:string}>((done,fail)=>{execFile(native,['-hide_banner','-nostats','-cpuflags','0',...args],{encoding:'buffer',maxBuffer:1<<22,signal},(error,stdout,stderr)=>{if(error)fail(new Error(`${args.join(' ')}: ${stderr.toString()}`));else done({stdout,stderr:stderr.toString()});});});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
/** The sources the timed backend accepts (the legacy yuvj names exist only on linear chains). */
export const timedNegotiationSources=['yuv420p','rgb24','bgr24','yuv422p','yuv444p','gray','nv12','nv21','argb','rgba','abgr','bgra','yuva420p','gbrp'] as const;
export interface TimedNegotiationOutcome {readonly matched:Readonly<Record<string,string>>;readonly refused:Readonly<Record<string,string>>;readonly checks:number}
/**
 * For operators flagged only on the actor and timed paths: reads the format native negotiates after `vf` (showinfo stands
 * after it), then runs the timed CLI backend with the producer (actor) and pull (timed) schedulers. An executable pick must give
 * native's rawvideo bytes; any other pick must fail with the plan-time refusal naming exactly that format, no output opened.
 */
export async function nativeTimedNegotiationOutcome(vf:string,sources:readonly string[],signal:AbortSignal,frames=6,width=8,height=6):Promise<TimedNegotiationOutcome>{
 const root=mkdtempSync(join(tmpdir(),'edge-timed-negotiation-')),matched:Record<string,string>={},refused:Record<string,string>={};let checks=0;
 try{
  await runBoundedCases(sources,4,signal,async(source,caseSignal)=>{
   let seed=source.length*131+vf.length;const data=Uint8Array.from({length:pixelLayout(source,width,height).bytes*frames},()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;});
   const file=join(root,`${source}.raw`),before=['-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-framerate','25'];writeFileSync(file,data);
   const log=(await run(['-v','info',...before,'-i',file,'-vf',`${vf},showinfo`,'-f','null','-'],caseSignal)).stderr,shown=/ fmt:(\S+) /.exec(log)?.[1];if(!shown)throw new Error(`showinfo printed no format for ${source}`);
   const after=['-vf',vf,'-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f','rawvideo'];
   const expected=executableFormat(shown)?(await run(['-v','error',...before,'-i',file,...after,'-'],caseSignal)).stdout:null;
   for(const scheduler of ['producer','pull'] as TimedVideoScheduler[]){
    let opened=0;const sink=collectingOutput();
    const api=new FFmpeg({filesystem:{async openRead(){return {size:BigInt(data.length),async readAt(offset,length){return data.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(){opened++;return sink.output;}},
     backend:createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'linux-x64',maxEvents:256,scheduler}}),budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:20000}});
    const result=await api.exec(['-y',...before,'-i','/in',...after,'/out']),label=`${source}/${vf}/${scheduler}`;
    if(expected){expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(expected);}
    else{expect(result.exitCode,label).not.toBe(0);expect(opened,label).toBe(0);expect(result.diagnostics.at(-1)?.message,label).toContain(`negotiates ${shown}, which is not implemented`);}
    checks++;
   }
   (expected?matched:refused)[source]=shown;
  });
  const sorted=(value:Record<string,string>)=>Object.fromEntries(sources.filter(source=>source in value).map(source=>[source,value[source]!]));
  return {matched:sorted(matched),refused:sorted(refused),checks};
 }finally{rmSync(root,{recursive:true,force:true});}
}
