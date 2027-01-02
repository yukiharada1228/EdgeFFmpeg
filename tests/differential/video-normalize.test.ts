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
// Video normalize (packages/avfilter/src/video-ops/normalize.ts) on the actor (producer) and timed (pull) paths against the
// pinned Native build.
const ffmpeg=resolve('.build/reference/ffmpeg');
/** Per-frame channel ranges that drift (so smoothing changes the tables), occasional flat frames (min == max) and LCG noise. */
const pattern=(bytes:number,frames:number,salt:number)=>{const frameBytes=bytes/frames;let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;const n=Math.floor(i/frameBytes);if(n%5===4)return 90+(i%3)*20;const low=10+(n*23)%60,span=60+(n*37)%150;return low+((seed>>>24)*span>>8)+(i%3);});};
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:30000}});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
const timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'linux-x64',maxEvents:256,scheduler}});
const options=[
 'normalize','normalize=smoothing=2','normalize=smoothing=7:independence=0.3:strength=0.8','normalize=blackpt=#203040:whitept=red:independence=0',
 'normalize=blackpt=white:whitept=black','normalize=0x102030:DarkOrange@0.5:1:0.5:0.5','normalize=independence=0.9999999:strength=1','normalize=strength=0:smoothing=3',
 'normalize=blackpt=#0x1234:whitept=#-12345','normalize=blackpt=red@nan:whitept=abcdef','normalize=smoothing=40:independence=0.75',
] as const;
it('matches native normalize on every executable format and option form on the actor and timed paths in rawvideo and framecrc',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-normalize-timed-'));let count=0;
 try{
  for(const [source,width,height]of [['rgb24',7,5],['bgr24',6,4],['rgba',5,3],['bgra',4,4],['argb',3,5],['abgr',5,2],['gbrp',7,5]] as const){
   const frames=12,input=pattern(pixelLayout(source,width,height).bytes*frames,frames,width*31+source.length),files=new Map([['/in',input]]);writeFileSync(join(root,'input.raw'),input);
   for(const description of options)for(const format of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
    const before=['-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-framerate','25'],after=['-vf',description,'-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',format];
    const native=execFileSync(ffmpeg,['-v','error',...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...before,'-i','/in',...after,'/out']);const label=`${source}/${description}/${format}/${scheduler}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed,label).toBe(true);count++;
   }
  }
  expect(count).toBe(7*options.length*4);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native normalize after implicit conversions, inside chains, behind split and with frame limits',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-normalize-chain-'));let count=0;
 try{
  for(const [source,width,height]of [['yuv420p',8,6],['yuv444p',5,3],['gray',6,4],['nv12',6,4],['yuva420p',4,4]] as const){
   const frames=9,input=pattern(pixelLayout(source,width,height).bytes*frames,frames,width+height),files=new Map([['/in',input]]);writeFileSync(join(root,'input.raw'),input);
   const before=['-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-framerate','25'];
   const cases:readonly (readonly string[])[]=[
    ['-vf','normalize=smoothing=3,hflip'],['-vf','format=gbrp,normalize=independence=0.5,vflip'],['-vf','hflip,normalize=blackpt=navy:whitept=gold:smoothing=1'],
    ['-vf','normalize=smoothing=2','-frames:v','4'],['-vf','trim=start_frame=2,normalize=smoothing=4'],
   ];
   for(const filter of cases)for(const format of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
    const after=[...filter,'-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',format];
    const native=execFileSync(ffmpeg,['-v','error',...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...before,'-i','/in',...after,'/out']);const label=`${source}/${filter.join(' ')}/${format}/${scheduler}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);count++;
   }
   // Two normalize instances behind split keep independent histories.
   for(const scheduler of ['producer','pull'] as const){
    const description='[0:v]split[a][b];[a]normalize=smoothing=3[left];[b]normalize=smoothing=1:strength=0.5,hflip[right]',outputs=(prefix:string)=>['left','right'].flatMap((label,index)=>['-map',`[${label}]`,'-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f','framecrc',prefix+index+'.out']);
    execFileSync(ffmpeg,['-y','-v','error',...before,'-i',join(root,'input.raw'),'-filter_complex',description,...outputs(root+'/')]);const sinks=new Map<string,ReturnType<typeof collectingOutput>>();
    const result=await frontend(files,timed(scheduler),path=>{const sink=collectingOutput();sinks.set(path,sink);return sink.output;}).exec(['-y',...before,'-i','/in','-filter_complex',description,...outputs('/')]);
    expect(result.exitCode,`${source}/split/${scheduler}`+JSON.stringify(result.diagnostics)).toBe(0);
    for(const index of [0,1])expect(Buffer.from(sinks.get(`/${index}.out`)!.bytes()),`${source}/split/${scheduler}/${index}`).toEqual(readFileSync(join(root,index+'.out')));count++;
   }
  }
  expect(count).toBe(5*(5*4+2));
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('fails with native\'s option error before opening any output, and refuses the media backend paths',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-normalize-reject-'));let count=0;
 try{
  const input=pattern(pixelLayout('rgb24',5,3).bytes*2,2,1),files=new Map([['/in',input]]);writeFileSync(join(root,'input.raw'),input);
  const source=(path:string)=>['-f','rawvideo','-pixel_format','rgb24','-video_size','5x3','-framerate','25','-i',path];
  for(const [filter,scheduler]of [['normalize=blackpt=xyz','producer'],['normalize=whitept=#12345','pull'],['normalize=smoothing=-1','producer'],['normalize=independence=2','pull'],['normalize=strength=x','producer'],['normalize=foo=1','pull'],['normalize=blackpt=red@1.5','pull'],['normalize=whitept=red@0x1p-1','producer']] as const){
   const after=['-vf',filter,'-c:v','rawvideo','-f','framecrc','OUT0'];
   const native=spawnSync(ffmpeg,['-y','-v','error',...source(join(root,'input.raw')),...after.map(value=>value==='OUT0'?join(root,value):value)],{timeout:10000,encoding:'utf8'});expect(native.status,filter).not.toBe(0);expect(existsSync(join(root,'OUT0'))?readFileSync(join(root,'OUT0')).length:0,filter).toBe(0);
   const nativeLine=/Error applying option [^\n]*/.exec(native.stderr)![0];
   let opened=0;const result=await frontend(files,timed(scheduler),()=>{opened++;return collectingOutput().output;}).exec(['-y',...source('/in'),...after.map(value=>value==='OUT0'?'/out':value)]);
   expect(result.exitCode,filter).not.toBe(0);expect(opened,filter).toBe(0);expect(result.diagnostics.map(diagnostic=>diagnostic.message),filter).toContain(nativeLine);count++;
  }
  for(const args of [['-vf','normalize'],['-filter_complex','[0:v]normalize[x]','-map','[x]'],['-vf','normalize=enable=1']] as const){
   let opened=0;const result=await frontend(files,createMediaBackend({pixelArithmetic:'scalar'}),()=>{opened++;return collectingOutput().output;}).exec(['-y',...source('/in'),...args,'-c:v','rawvideo','-f','rawvideo','/out']);
   expect(result.exitCode,args.join(' ')).not.toBe(0);expect(opened,args.join(' ')).toBe(0);count++;
  }
  let opened=0;const result=await frontend(files,timed('pull'),()=>{opened++;return collectingOutput().output;}).exec(['-y',...source('/in'),'-vf','normalize=enable=1','-c:v','rawvideo','-f','rawvideo','/out']);
  expect(result.exitCode).not.toBe(0);expect(opened).toBe(0);expect(JSON.stringify(result.diagnostics)).toContain('Normalize timeline expressions are not implemented');count++;
  expect(count).toBe(12);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('negotiates every accepted source as native does on the actor and timed paths, with zero refusals',async({signal})=>{
 const outcome=await nativeTimedNegotiationOutcome('normalize=smoothing=2',timedNegotiationSources,signal);
 expect(outcome.matched).toEqual({yuv420p:'rgb24',rgb24:'rgb24',bgr24:'bgr24',yuv422p:'rgb24',yuv444p:'rgb24',gray:'rgb24',nv12:'rgb24',nv21:'rgb24',argb:'argb',rgba:'rgba',abgr:'abgr',bgra:'bgra',yuva420p:'argb',gbrp:'gbrp'});
 expect(outcome.refused).toEqual({});expect(outcome.checks).toBe(28);
},240000);
