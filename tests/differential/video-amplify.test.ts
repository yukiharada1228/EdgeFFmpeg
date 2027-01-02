import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {collectingOutput} from '../helpers/output.js';
import {nativeTimedNegotiationOutcome,timedNegotiationSources} from '../helpers/timed-negotiation-cases.js';
// Video amplify (packages/avfilter/src/video-ops/amplify.ts) on the actor (producer) and timed (pull) paths against the pinned
// Native build. Native slices amplify by rows; every sample is independent, and -filter_threads 1 and 4 give the same bytes.
const ffmpeg=resolve('.build/reference/ffmpeg');
/** Samples that wander around a per-position level from frame to frame (small and large differences, both signs), with
 * saturated 0/255 runs so the clip is exercised. */
const pattern=(bytes:number,frames:number,salt:number)=>{const frameBytes=bytes/frames;let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;const n=Math.floor(i/frameBytes),k=i%frameBytes;if(k%13===0)return n%2?255:0;return Math.max(0,Math.min(255,((k*41)%256)+((seed>>>24)%(8+n*6))-(4+n*3)));});};
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:30000}});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
const timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'linux-x64',maxEvents:256,scheduler}});
const options=[
 'amplify','amplify=radius=1','amplify=radius=3:factor=10:threshold=40:tolerance=1','amplify=radius=1:factor=100:threshold=300:low=3:high=7','amplify=radius=2:planes=1+8:factor=3.3:threshold=12.5',
 'amplify=radius=1:factor=0:threshold=65535','amplify=1:7:20:0.5:0.9:1.9','amplify=radius=1:planes=0','amplify=radius=1:planes=-1:factor=65535:threshold=255','amplify=radius=4:threshold=2:tolerance=1.5:factor=9',
] as const;
const native=(args:readonly string[])=>execFileSync(ffmpeg,['-v','error',...args]);
it('matches native amplify on every executable format and option form on the actor and timed paths in rawvideo and framecrc',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-amplify-timed-'));let count=0;
 try{
  for(const [source,width,height]of [['gray',7,5],['yuv420p',7,5],['yuv422p',6,4],['yuv444p',5,3],['gbrp',4,4],['yuva420p',6,2]] as const){
   const frames=13,input=pattern(pixelLayout(source,width,height).bytes*frames,frames,width*31+source.length),files=new Map([['/in',input]]);writeFileSync(join(root,'input.raw'),input);
   for(const description of options)for(const format of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
    const before=['-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-framerate','25'],after=['-vf',description,'-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',format];
    const expected=native([...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...before,'-i','/in',...after,'/out']);const label=`${source}/${description}/${format}/${scheduler}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(expected);expect(sink.committed,label).toBe(true);count++;
   }
  }
  expect(count).toBe(6*options.length*4);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('keeps native output counts and stamps for short inputs, chains, rates, frame limits and filter threads',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-amplify-chain-'));let count=0;
 try{
  // 0..2r+2 input frames around the window size: 2r+1 or fewer frames give no output at all.
  for(const frames of [1,3,4,5,6]){
   const input=pattern(pixelLayout('yuv420p',6,4).bytes*frames,frames,frames),files=new Map([['/in',input]]);writeFileSync(join(root,'input.raw'),input);
   for(const scheduler of ['producer','pull'] as const){
    const before=['-f','rawvideo','-pixel_format','yuv420p','-video_size','6x4','-framerate','25'],after=['-vf','amplify=radius=1:factor=5','-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f','framecrc'];
    const expected=native([...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...before,'-i','/in',...after,'/out']);const label=`${frames}/${scheduler}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()).toString(),label).toBe(expected.toString());
    expect(Buffer.from(sink.bytes()).toString().split('\n').filter(line=>/^0,/.test(line)),label).toHaveLength(Math.max(0,frames-3));count++;
   }
  }
  for(const [source,width,height]of [['yuv420p',8,6],['rgb24',5,3],['nv12',6,4],['gray',6,4]] as const){
   const frames=11,input=pattern(pixelLayout(source,width,height).bytes*frames,frames,width+height),files=new Map([['/in',input]]);writeFileSync(join(root,'input.raw'),input);
   const before=['-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-framerate','25'];
   const cases:readonly (readonly string[])[]=[
    ['-vf','amplify=radius=1,hflip'],['-vf','format=yuv444p,amplify=radius=2:factor=4'],['-vf','tpad=stop=3:stop_mode=clone,amplify=radius=1:factor=9'],['-vf','amplify=radius=1,fps=50'],
    ['-vf','fps=50,amplify=radius=2'],['-vf','amplify=radius=1','-frames:v','3'],['-vf','trim=start_frame=2,amplify=radius=1,setpts=PTS-STARTPTS'],['-filter_threads','4','-vf','amplify=radius=2:factor=6'],
   ];
   for(const filter of cases)for(const format of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
    const after=[...filter,'-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',format];
    const expected=native([...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    if(filter[0]==='-filter_threads')expect(native([...before,'-i',join(root,'input.raw'),'-filter_threads','1',...after.slice(2),'-'])).toEqual(expected);
    // The timed backend takes no -filter_threads; it runs one slice, which Native's four-thread bytes must equal.
    const result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...before,'-i','/in',...(filter[0]==='-filter_threads'?after.slice(2):after),'/out']);const label=`${source}/${filter.join(' ')}/${format}/${scheduler}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(expected);count++;
   }
  }
  expect(count).toBe(5*2+4*8*4);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('fails with native\'s option error before opening any output, and refuses graphs, the media backend and timelines',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-amplify-reject-'));let count=0;
 try{
  const input=pattern(pixelLayout('gray',5,3).bytes*6,6,1),files=new Map([['/in',input]]);writeFileSync(join(root,'input.raw'),input);
  const source=(path:string)=>['-f','rawvideo','-pixel_format','gray','-video_size','5x3','-framerate','25','-i',path];
  for(const [filter,scheduler]of [['amplify=radius=0','producer'],['amplify=radius=64','pull'],['amplify=factor=65536','producer'],['amplify=threshold=-1','pull'],['amplify=tolerance=q','producer'],['amplify=planes=0x100000000','pull'],['amplify=planes=y','producer'],['amplify=bogus=1','pull']] as const){
   const after=['-vf',filter,'-c:v','rawvideo','-f','framecrc','OUT0'];
   const run=spawnSync(ffmpeg,['-y','-v','error',...source(join(root,'input.raw')),...after.map(value=>value==='OUT0'?join(root,value):value)],{timeout:10000,encoding:'utf8'});expect(run.status,filter).not.toBe(0);expect(existsSync(join(root,'OUT0'))?readFileSync(join(root,'OUT0')).length:0,filter).toBe(0);
   const nativeLine=/Error applying option [^\n]*/.exec(run.stderr)![0];
   let opened=0;const result=await frontend(files,timed(scheduler),()=>{opened++;return collectingOutput().output;}).exec(['-y',...source('/in'),...after.map(value=>value==='OUT0'?'/out':value)]);
   expect(result.exitCode,filter).not.toBe(0);expect(opened,filter).toBe(0);expect(result.diagnostics.map(diagnostic=>diagnostic.message),filter).toContain(nativeLine);count++;
  }
  const refusals:readonly (readonly [ExecutionBackend,readonly string[],RegExp])[]=[
   [createMediaBackend({pixelArithmetic:'scalar'}),['-vf','amplify'],/amplify|Unsupported/],
   [timed('pull'),['-filter_complex','[0:v]split[a][b];[a]amplify[x];[b]null[y]','-map','[x]','-map','[y]'],/amplify/],
   [timed('producer'),['-vf','amplify=enable=1'],/Amplify timeline expressions are not implemented/],
  ];
  for(const [backend,args,message]of refusals){
   let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...source('/in'),...args,'-c:v','rawvideo','-f','rawvideo','/out']);
   expect(result.exitCode,args.join(' ')).not.toBe(0);expect(opened,args.join(' ')).toBe(0);expect(JSON.stringify(result.diagnostics),args.join(' ')).toMatch(message);count++;
  }
  expect(count).toBe(11);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('negotiates every accepted source as native does on the actor and timed paths, refusing the packed-alpha picks by name',async({signal})=>{
 const outcome=await nativeTimedNegotiationOutcome('amplify=radius=1:factor=4',timedNegotiationSources,signal);
 expect(outcome.matched).toEqual({yuv420p:'yuv420p',rgb24:'gbrp',bgr24:'gbrp',yuv422p:'yuv422p',yuv444p:'yuv444p',gray:'gray',nv12:'yuv420p',nv21:'yuv420p',yuva420p:'yuva420p',gbrp:'gbrp'});
 expect(outcome.refused).toEqual({argb:'gbrap',rgba:'gbrap',abgr:'gbrap',bgra:'gbrap'});expect(outcome.checks).toBe(28);
},240000);
