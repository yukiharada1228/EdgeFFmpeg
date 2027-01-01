import {afterAll,beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {referenceRemixArithmetic} from '../helpers/remix-profile.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
// Audio areverse and aloop (packages/avfilter/src/audio/areverse.ts, aloop.ts) through the PCM CLI path against the pinned Native build.
const native=resolve('.build/reference/ffmpeg'),module=new WebAssembly.Module(readFileSync('.build/codecs/flac/edge-flac.wasm')),remixArithmetic=referenceRemixArithmetic();
let root='';const inputs=new Map<string,Uint8Array>();
/** sine sources made by the pinned build: mono s16 WAV at 8000 Hz (512-sample packets, 0.53 s so the last packet is short), stereo s16
 * WAV at 44100 Hz (4096-sample packets), packed u8, s32 and f32 WAV, stereo f64 WAV, raw s16le, and a FLAC file for the refusal. */
export const sources=[
 ['mono','wav',['-f','lavfi','-i','sine=frequency=440:sample_rate=8000:duration=0.53','-c:a','pcm_s16le']],
 ['stereo','wav',['-f','lavfi','-i','sine=frequency=300:sample_rate=44100:duration=0.3','-af','pan=stereo|c0=c0|c1=0.5*c0','-c:a','pcm_s16le']],
 ['u8','wav',['-f','lavfi','-i','sine=frequency=500:sample_rate=8000:duration=0.4','-c:a','pcm_u8']],
 ['s32','wav',['-f','lavfi','-i','sine=frequency=700:sample_rate=16000:duration=0.2','-c:a','pcm_s32le']],
 ['f32','wav',['-f','lavfi','-i','sine=frequency=900:sample_rate=11025:duration=0.25','-c:a','pcm_f32le']],
 ['f64','wav',['-f','lavfi','-i','sine=frequency=200:sample_rate=8000:duration=0.3','-af','pan=stereo|c0=c0|c1=-1*c0','-c:a','pcm_f64le']],
 ['raw','s16le',['-f','lavfi','-i','sine=frequency=350:sample_rate=8000:duration=0.31','-ac','2','-c:a','pcm_s16le']],
 ['flac','flac',['-f','lavfi','-i','sine=frequency=440:sample_rate=8000:duration=0.2','-c:a','flac']]
] as const;
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-areverse-aloop-'));
 for(const [name,format,args]of sources){execFileSync(native,['-v','error','-y',...args,'-bitexact','-f',format,join(root,`input.${name}`)]);inputs.set(name,readFileSync(join(root,`input.${name}`)));}
},60000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const budget={maxResidentBytes:1<<26,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:30000};
export async function run(input:Uint8Array,args:readonly string[],limits:typeof budget=budget){
 const chunks:Uint8Array[]=[];let opens=0,commits=0;
 const frontend=new FFmpeg({backend:createMediaBackend({remixArithmetic,flac:{module}}),budget:limits,filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(offset,length){return input.subarray(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}}});
 const result=await frontend.exec(args);
 return {result,bytes:Buffer.concat(chunks),opens,commits};
}
function reference(name:string,args:readonly string[]){
 const out=join(root,'reference.out'),mapped=args.map(arg=>arg==='/in'?join(root,`input.${name}`):arg==='/out'?out:arg);rmSync(out,{force:true});
 const status=spawnSync(native,['-v','error','-y',...mapped],{encoding:'utf8',timeout:20000,killSignal:'SIGKILL'});
 return {status:status.status,bytes:status.status===0?readFileSync(out):null,stderr:status.stderr};
}
const declared=(name:string)=>name==='raw'?['-f','s16le','-ar','8000','-ac','2']:[];
/** areverse alone and twice; aloop with counts, start samples inside and at frame boundaries, start=-1 with time thresholds, a size beyond the input
 * (EOF replay), size 0 and loop 0 pass-through (restamped from 0), and both filters beside atrim, asetpts, volume, aformat and each other. */
export const chains=[
 'areverse','areverse=','areverse,areverse','aloop','aloop=loop=1:size=64','aloop=loop=2:size=1500:start=100','aloop=loop=2:size=1500:start=700','aloop=loop=3:size=512:start=512',
 'aloop=2:300:0','aloop=loop=1:size=5000','aloop=loop=2:size=100000','aloop=loop=1:size=200:start=-1:time=0.1','aloop=loop=2:size=64:start=-1:time=0','aloop=loop=1:size=3000:start=-1:time=-1',
 'aloop=loop=0:size=500','aloop=loop=-1:size=0','aloop=loop=1:size=100:start=100000','aloop=loop=1.5:size=2000.4:start=3','aloop=loop=1:size=1024:start=1023',
 'atrim=start=0.05:end=0.2,areverse','areverse,atrim=start_sample=100:end_sample=1900','asetpts=PTS-STARTPTS,areverse','areverse,asetpts=PTS+100','volume=0.5,areverse','areverse,volume=2:precision=fixed',
 'aformat=sample_fmts=fltp,areverse','areverse,aformat=sample_fmts=s16p','atrim=start_sample=30,aloop=loop=2:size=700','aloop=loop=1:size=600,atrim=end_sample=3000','asetpts=PTS+999,aloop=loop=1:size=256:start=10',
 'aloop=loop=2:size=256,asetpts=N/SR/TB','volume=0.25,aloop=loop=1:size=900','aloop=loop=1:size=900,volume=3','aformat=sample_fmts=dblp,aloop=loop=2:size=333:start=40','aloop=loop=1:size=400:start=200,areverse',
 'areverse,aloop=loop=2:size=300','aloop=loop=1:size=100:start=300'
] as const;
export const times:readonly (readonly [readonly string[],readonly string[]])[]=[[[],[]],[['-ss','0.03'],[]],[['-t','0.2'],[]],[[],['-ss','0.12']],[[],['-t','0.07']],[[],['-to','0.2']],[[],['-frames:a','3']],[['-ss','0.02'],['-ss','0.05','-t','0.1']]];
const outputs=[['-c:a','pcm_s16le','-f','framecrc'],['-c:a','pcm_s16le','-f','s16le'],['-c:a','pcm_s16le','-f','wav'],['-f','md5'],['-ac','1','-c:a','pcm_s16le','-f','framecrc'],['-c:a','pcm_f32le','-f','framecrc']] as const;
/** Per input: rows where Native itself fails (a time-threshold loop whose size is below half a frame, with the input ending before the
 * loop fills up), which the candidate refuses before output, and rows with the same refused state where Native succeeds because an
 * output time limit closes the graph before the EOF reaches aloop. */
const nativeFailureCounts:Readonly<Record<string,readonly [number,number]>>={mono:[6,0],stereo:[19,1],u8:[6,0],s32:[21,0],f32:[9,1],f64:[6,0],raw:[6,0]};
it.each(['mono','stereo','u8','s32','f32','f64','raw'])('matches Native areverse and aloop output, timestamps and frame boundaries on %s input',async name=>{
 const input=inputs.get(name)!,failures:string[]=[];let checked=0,nativeFailures=0,negativeRefusals=0;
 for(const [c,chain]of chains.entries())for(const [t,[before,after]]of times.entries())for(const [o,output]of outputs.entries()){
  // Every output for the first three time profiles, one rotating output for the others.
  if(t>=3&&(c+t)%outputs.length!==o)continue;
  const args=['-cpuflags','0',...before,...declared(name),'-i','/in','-af',chain,...after,'-bitexact',...output,'/out'],expected=reference(name,args),actual=await run(input,args),id=`${name} ${args.join(' ')}`;
  checked++;
  // A loop state Native cannot allocate a frame for (a start sample far into a frame with a small size) fails in both builds without output.
  const negative=actual.result.exitCode===1&&actual.opens===0&&actual.result.diagnostics.at(-1)?.message==='aloop whose input ends while the loop holds a negative sample count (a start sample more than size samples into its frame) is not implemented';
  if(negative&&expected.status===0){negativeRefusals++;continue;}
  if(expected.status!==0){nativeFailures++;if(!/Cannot allocate memory/.test(expected.stderr)||!negative)failures.push(`${id}: native failed ${expected.status} ${expected.stderr}, candidate ${actual.result.exitCode} ${JSON.stringify(actual.result.diagnostics)}`);continue;}
  if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);continue;}
  if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString().slice(0,900)}\n--\n${actual.bytes.toString().slice(0,900)}`);
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(checked).toBe(chains.length*(3*outputs.length+5));
 expect([nativeFailures,negativeRefusals]).toEqual(nativeFailureCounts[name]);
},1800000);
it('matches Native endless aloop under -frames:a, -t and -to',async()=>{
 const failures:string[]=[];let checked=0;
 for(const name of ['mono','stereo','raw'])for(const [chain,after]of [['aloop=loop=-1:size=700',['-t','1.5']],['aloop=loop=-1:size=100:start=50',['-frames:a','12']],['aloop=-1:2000:0',['-to','0.9']],['aloop=loop=-1:size=300,volume=0.5',['-t','0.8']],['aloop=loop=-1:size=800,atrim=end_sample=5000',['-t','10']]] as const)for(const output of [['-c:a','pcm_s16le','-f','framecrc'],['-c:a','pcm_s16le','-f','s16le']]){
  const args=['-cpuflags','0',...declared(name),'-i','/in','-af',chain,...after,'-bitexact',...output,'/out'],expected=reference(name,args),actual=await run(inputs.get(name)!,args),id=`${name} ${args.join(' ')}`;
  checked++;
  if(expected.status!==0){failures.push(`${id}: native failed ${expected.stderr}`);continue;}
  if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);continue;}
  if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString().slice(0,600)}\n--\n${actual.bytes.toString().slice(0,600)}`);
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');expect(checked).toBe(30);
},600000);
it('matches Native gapless areverse on timestamp-writing containers',async()=>{
 let checked=0;
 for(const name of ['mono','stereo','raw'])for(const chain of ['areverse','atrim=start=0.05:end=0.2,areverse','aloop=loop=0:size=10,areverse'])for(const output of [['-c:a','pcm_f32le','-f','wav'],['-c:a','pcm_alaw','-f','wav'],['-f','aiff'],['-f','au']]){
  const args=['-cpuflags','0',...declared(name),'-i','/in','-af',chain,'-bitexact',...output,'/out'],expected=reference(name,args),actual=await run(inputs.get(name)!,args),id=`${name} ${args.join(' ')}`;
  expect(expected.status,id).toBe(0);expect(actual.result.diagnostics,id).toEqual([]);expect(actual.bytes.equals(expected.bytes!),id).toBe(true);checked++;
 }
 expect(checked).toBe(36);
},300000);
it('refuses unproven areverse and aloop combinations before opening output while Native succeeds',async()=>{
 const refusals:readonly [string,readonly string[],string][]=[
  ['mono',['-af','areverse,apad=pad_len=5'],'areverse with the apad filter is not implemented'],
  ['mono',['-af','aloop=loop=1:size=10,asetnsamples=64'],'aloop with the asetnsamples filter is not implemented'],
  ['mono',['-af','areverse','-ar','16000'],'areverse with sample rate conversion is not implemented'],
  ['mono',['-af','aloop=loop=1:size=1000:start=100','-c:a','pcm_f32le','-f','wav'],'aloop timestamps with gaps, overlaps or reordering are not implemented for wav output'],
  ['mono',['-af','aloop=loop=1:size=1000:start=100','-f','aiff'],'aloop timestamps with gaps, overlaps or reordering are not implemented for aiff output'],
  ['mono',['-af','areverse=threads=2'],'areverse generic option threads is not implemented'],
  ['mono',['-af','aloop=loop=1:size=1+1'],'Only numeric aloop size values are implemented'],
  ['flac',['-af','areverse'],'FLAC input to areverse requires additional Native evidence'],
  ['flac',['-af','aloop=loop=1:size=10'],'FLAC input to aloop requires additional Native evidence']
 ];
 for(const [name,options,message]of refusals){
  const tail=options.includes('-f')?[]:['-c:a','pcm_s16le','-f','s16le'];
  const args=['-cpuflags','0',...declared(name),'-i','/in',...options,...tail,'/out'],expected=reference(name,args),actual=await run(inputs.get(name)!,args),id=`${name} ${args.join(' ')}`;
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);
  expect(actual.result.exitCode,id).not.toBe(0);expect(actual.opens,id).toBe(0);
  expect(JSON.stringify(actual.result.diagnostics),id).toContain(message);
  // The FLAC path reports its pre-decode refusals as unsupported-command.
  expect(actual.result.diagnostics[0]?.code,id).toBe(name==='flac'?'unsupported-command':'unsupported-filter');
 }
 // Endless loops without an output bound, and areverse after one, would run until killed in Native: not run there.
 for(const [options,message]of [[['-af','aloop=loop=-1:size=10'],'aloop without end (loop=-1) is implemented only with an output -frames:a, -t or -to bound'],[['-af','aloop=loop=-1:size=10,areverse','-t','1'],'areverse after the endless aloop is not implemented']] as const){
  const args=['-cpuflags','0','-i','/in',...options,'-c:a','pcm_s16le','-f','s16le','/out'],actual=await run(inputs.get('mono')!,args),id=options.join(' ');
  expect(actual.result.exitCode,id).not.toBe(0);expect(actual.opens,id).toBe(0);expect(actual.result.diagnostics[0],id).toEqual({code:'unsupported-filter',message});
 }
 // Invalid options fail in both builds before output.
 for(const chain of ['areverse=1','areverse=foo=1','areverse=enable=1','aloop=foo=1','aloop=loop=-2','aloop=size=2147483648','aloop=start=-2','aloop=time=abc','aloop=1:2:3:4:5','aloop=enable=1']){
  const args=['-cpuflags','0','-i','/in','-af',chain,'-c:a','pcm_s16le','-f','s16le','/out'],expected=reference('mono',args),actual=await run(inputs.get('mono')!,args);
  expect(expected.status,chain).not.toBe(0);expect(actual.result.exitCode,chain).not.toBe(0);expect(actual.opens,chain).toBe(0);
 }
},300000);
it('refuses areverse and aloop buffers beyond the resident budget before opening output',async()=>{
 // mono: 4240 s16 samples; a 16 KiB resident budget leaves no room for the whole input beside one payload buffer.
 const tight={...budget,maxResidentBytes:16384,maxBufferBytes:4096};
 for(const chain of ['areverse','aloop=loop=1:size=100000']){
  const args=['-cpuflags','0','-i','/in','-af',chain,'-c:a','pcm_s16le','-f','s16le','/out'],actual=await run(inputs.get('mono')!,args,tight);
  expect(actual.result.exitCode,chain).not.toBe(0);expect(actual.opens,chain).toBe(0);expect(actual.result.diagnostics[0]?.code,chain).toBe('resource-budget');
 }
 // The same budget runs a loop of a few hundred samples.
 const args=['-cpuflags','0','-i','/in','-af','aloop=loop=1:size=300','-c:a','pcm_s16le','-f','framecrc','/out'],expected=reference('mono',args),actual=await run(inputs.get('mono')!,args,tight);
 expect(actual.result.diagnostics).toEqual([]);expect(actual.bytes.equals(expected.bytes!)).toBe(true);
},120000);
