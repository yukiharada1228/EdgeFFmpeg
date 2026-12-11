import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import type {TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {collectingOutput} from '../helpers/output.js';
// Inputs stay in negate's certified layouts, so no path converts and every byte comes from the kernel.
const groups:[format:string,descriptions:readonly string[]][]=[
 ['yuv420p',['negate','negate=components=y+u','negate=components=v:negate_alpha=0','hflip,negate','negate=y+u+v:0,vflip']],
 ['yuv422p',['negate','negate=components=y+u+v','hflip,negate=components=u,vflip']],
 ['yuv444p',['negate','negate=components=y','negate,scale=6:4,negate=components=v+u']],
 ['yuva420p',['negate','negate=negate_alpha=1','negate=components=y,vflip,negate=components=a+v']],
 ['gray',['negate','negate=components=y','hflip,negate=components=y,vflip']],
 ['rgb24',['negate','negate=components=r+g','negate=b+r:0,hflip']],
 ['bgr24',['negate','negate=components=b+g+r','vflip,negate=components=r']],
 ['argb',['negate','negate=components=a','negate=r+g+b:1']],
 ['rgba',['negate','negate=components=a+r','hflip,negate=components=b']],
 ['gbrp',['negate','negate=components=r+g+b','negate=components=g,vflip']],
];
const sizes=[[8,6],[5,3],[7,9],[3,2]] as const;
const pattern=(format:string,width:number,height:number,frames:number)=>{const bytes=pixelLayout(format,width,height).bytes;return Uint8Array.from({length:bytes*frames},(_,i)=>{const n=i%bytes,f=Math.floor(i/bytes);return (n*23+Math.floor(n/width)*41+f*17+(i>>5)*11)&255;});};
const native=(args:readonly string[])=>spawnSync(resolve('.build/reference/ffmpeg'),['-v','error','-cpuflags','0',...args],{timeout:20000,maxBuffer:1<<24});
const memoryStore=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index:number,value:TimedVideoOutputEvent){values.set(index,value);},async read(index:number){const value=values.get(index);if(!value)throw new Error('Missing spool event');return value;},async discardBefore(index:number){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const media=()=>createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'linux-x64',maxEvents:64,scheduler}});
const frontend=(input:Uint8Array,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:32*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:20000}});
type CliPath='linear'|'graph'|'stream'|'actor'|'activation'|'timed';
/** CLI argv shared by native and every frontend path; stream uses a second input drained into nullsink. */
const argv=(path:CliPath,format:string,width:number,height:number,description:string,muxer:string,input:(index:number)=>string,output:string)=>{
 const source=(index:number)=>['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`,'-framerate','25','-i',input(index)];
 const filter=path==='linear'?['-vf',description]:path==='stream'?['-filter_complex',`[0:v]${description}[x];[1:v]nullsink`,'-map','[x]']:['-filter_complex',`[0:v]${description}[x]`,'-map','[x]'];
 const timing=path==='actor'||path==='activation'||path==='timed'?['-fps_mode','passthrough','-enc_time_base','filter']:[];
 return [...source(0),...(path==='stream'?source(1):[]),...filter,...timing,'-c:v','rawvideo','-bitexact','-f',muxer,output];
};
const backendFor=(path:CliPath)=>path==='actor'?timed('producer'):path==='activation'?timed('activation'):path==='timed'?timed('pull'):media();
const cliPaths:readonly CliPath[]=['linear','graph','stream','actor','activation','timed'];
it('matches native negate bytes on every flagged CLI path and scheduler across layouts options sizes and frame counts',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-negate-timed-'));let matched=0,turn=0;
 try{
  for(const [format,descriptions]of groups)for(const [width,height]of sizes)for(const description of descriptions){
   const frames=[0,1,4][turn++%3]!,input=pattern(format,width,height,frames),file=join(root,'input.raw');writeFileSync(file,input);
   for(const muxer of ['rawvideo','framecrc']){
    // Every path prints the same -vf bytes; the timed paths carry Native's passthrough timing flags.
    const expected=native(['-y',...argv('linear',format,width,height,description,muxer,()=>file,'-')]);expect(expected.status,`${format} ${description}: ${expected.stderr}`).toBe(0);
    for(const path of cliPaths){
     const label=`${path}/${format}/${width}x${height}/${frames}/${description}/${muxer}`,sink=collectingOutput();
     const result=await frontend(input,backendFor(path),()=>sink.output).exec(['-y',...argv(path,format,width,height,description,muxer,()=>'/in','/out')]);
     expect(result.exitCode,JSON.stringify({label,diagnostics:result.diagnostics})).toBe(0);expect(sink.committed,label).toBe(true);expect(Buffer.from(sink.bytes()),label).toEqual(expected.stdout);matched++;
    }
   }
  }
  expect(matched).toBe(1536);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('fails like native for unavailable components and unknown options before opening outputs on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-negate-timed-reject-'));let count=0;
 try{
  const rows:[format:string,description:string,message:string][]=[
   ['gray','negate=components=r','Requested components not available'],['yuv420p','negate=components=a','Requested components not available'],
   ['rgb24','negate=components=y','Requested components not available'],['gbrp','negate=components=u','Requested components not available'],
   ['yuva420p','negate=components=r','Requested components not available'],['gray','negate=foo=1','Unsupported negate option']];
  for(const [format,description,message]of rows){
   const input=pattern(format,5,3,1),file=join(root,'input.raw');writeFileSync(file,input);
   const expected=native(['-y',...argv('linear',format,5,3,description,'rawvideo',()=>file,'-')]);expect(expected.status,description).not.toBe(0);expect(expected.stdout.length,description).toBe(0);expect(expected.stderr.toString(),description).toContain('negate');
   for(const path of cliPaths){
    const label=`${path} ${format} ${description}`;let opened=0;
    const result=await frontend(input,backendFor(path),()=>{opened++;return collectingOutput().output;}).exec(['-y',...argv(path,format,5,3,description,'rawvideo',()=>'/in','/out')]);
    expect(result.exitCode,label).not.toBe(0);expect(opened,label).toBe(0);expect(result.outputs,label).toEqual([]);expect(JSON.stringify(result.diagnostics),label).toContain(message);count++;
   }
  }
  expect(count).toBe(36);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
