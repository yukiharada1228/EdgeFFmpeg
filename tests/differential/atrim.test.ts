import {afterAll,beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {referenceRemixArithmetic} from '../helpers/remix-profile.js';
const native=resolve('.build/reference/ffmpeg'),module=new WebAssembly.Module(readFileSync('.build/codecs/flac/edge-flac.wasm')),remixArithmetic=referenceRemixArithmetic();
let root:string;const inputs=new Map<string,Uint8Array>();
/** Deterministic stereo 8000 Hz sources made by the pinned build: PCM WAV, FLAC and IMA ADPCM WAV. */
beforeAll(()=>{
  root=mkdtempSync(join(tmpdir(),'edgeffmpeg-atrim-'));
  const pcm=Buffer.alloc(3001*4);for(let i=0;i<3001;i++){pcm.writeInt16LE((i*173%65536)-32768,i*4);pcm.writeInt16LE((i*79%65536)-32768,i*4+2);}
  writeFileSync(join(root,'source.raw'),pcm);
  for(const [name,codec,format]of [['wav','pcm_s16le','wav'],['flac','flac','flac'],['ima','adpcm_ima_wav','wav']] as const){
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','8000','-ac','2','-i',join(root,'source.raw'),'-c:a',codec,'-bitexact','-f',format,join(root,`input.${name}`)]);
    inputs.set(name,readFileSync(join(root,`input.${name}`)));
  }
});
afterAll(()=>{if(root)rmSync(root,{recursive:true,force:true});});
async function run(input:Uint8Array,args:readonly string[]){
  const chunks:Uint8Array[]=[];let opens=0,commits=0;
  const frontend=new FFmpeg({backend:createMediaBackend({remixArithmetic,flac:{module}}),budget:{maxResidentBytes:1<<26,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:30000},filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(offset,length){return input.subarray(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}}});
  const result=await frontend.exec(args);
  return {result,bytes:Buffer.concat(chunks),opens,commits};
}
function reference(name:string,args:readonly string[]){
  const out=join(root,'reference.out'),mapped=args.map(arg=>arg==='/in'?join(root,`input.${name}`):arg==='/out'?out:arg);rmSync(out,{force:true});
  const status=spawnSync(native,['-v','error','-y',...mapped],{encoding:'utf8'});
  return {status:status.status,bytes:status.status===0?readFileSync(out):null,stderr:status.stderr};
}
export const chains=['atrim','atrim=start=0.1:end=0.25','atrim=0.05:0.2','atrim=duration=0.1','atrim=start_sample=123:end_sample=1500','atrim=start_pts=400:end_pts=1700','atrim=starti=0.07:durationi=0.05','atrim=start=-0.1:end_pts=600','atrim=end=0.3:end_sample=100','atrim=start=0.1:start_sample=50','atrim=start_sample=200:duration=0.03','atrim=end_sample=0','atrim=start=0.2:end=0.1','atrim=start=1','volume=0.5,atrim=start=0.1:end=0.2','atrim=start=0.05,volume=0.5:precision=fixed','aformat=sample_fmts=flt,atrim=start_pts=300','atrim=start=0.1,atrim=duration=0.05','atrim=end=0.12,aformat=sample_fmts=s32p','atrim=start=0.0625:end=0.1875,volume=2:precision=double'];
export const times:readonly (readonly [readonly string[],readonly string[]])[]=[[[],[]],[['-ss','0.03'],[]],[['-t','0.2'],[]],[['-ss','0.03','-t','0.15'],[]],[[],['-ss','0.12']],[[],['-t','0.07']],[[],['-ss','0.12','-t','0.05']],[[],['-to','0.2']],[[],['-frames:a','2']],[[],['-t','0.0001']],[[],['-ss','0.02','-t','0']],[['-ss','0.03'],['-ss','0.1','-t','0.06']]];
it.each(['wav','flac','ima'])('matches Native atrim output, timestamps and frame boundaries on %s input',async name=>{
  const input=inputs.get(name)!,failures:string[]=[];let checked=0,nativeFailures=0;
  const copyts=name==='wav'?[false]:[false,true];
  for(const chain of chains)for(const [before,after]of times)for(const flag of copyts)for(const output of [['-c:a','pcm_s16le','-f','framecrc'],['-c:a','pcm_s16le','-f','s16le'],...(name==='wav'?[['-ac','1','-c:a','pcm_s16le','-f','framecrc']]:[])]){
    if(flag&&!before.includes('-ss'))continue;
    const args=['-cpuflags','0',...(flag?['-copyts']:[]),...before,'-i','/in','-af',chain,...after,'-bitexact',...output,'/out'],expected=reference(name,args),actual=await run(input,args),id=`${name} ${args.join(' ')}`;
    checked++;
    if(expected.status!==0){nativeFailures++;if(actual.result.exitCode===0)failures.push(`${id}: native failed, candidate succeeded`);continue;}
    if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);continue;}
    if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString().slice(0,600)}\n--\n${actual.bytes.toString().slice(0,600)}`);
  }
  expect(failures.slice(0,10).join('\n'),String(failures.length)).toBe('');
  expect([checked,nativeFailures]).toEqual([name==='wav'?720:600,0]);
},900000);
it.each(['wav','flac','ima'])('refuses unproven atrim combinations on %s input before opening output',async name=>{
  const input=inputs.get(name)!,refusals:[readonly string[],string][]=[
    [['-af','atrim=start=0.1','-ar','16000'],'atrim with sample rate conversion is not implemented'],
    [['-af','atrim=start=0.1,asetnsamples=64'],'atrim with the asetnsamples filter is not implemented'],
    [['-af','apad=pad_len=5,atrim=end_sample=9'],'atrim with the apad filter is not implemented'],
    [['-af','atrim=duration=0.1,adelay=5S|5S'],'atrim with the adelay filter is not implemented'],
    [['-af','asetrate=16000,atrim=start=0.1'],'atrim with the asetrate filter is not implemented'],
    [['-af','atrim=start_pts=1.5'],'Only integer atrim start_pts values are implemented'],
    [['-af','atrim=end_sample=9007199254740993'],'atrim end_sample beyond 2^53 is not implemented'],
    [['-af','atrim=start=\\\'0.1\\\''],'Quoted or escaped atrim options are not implemented'],
    [['-af','atrim=start_sample=3,asetpts=RTCTIME'],'The nondeterministic asetpts variable RTCTIME is not implemented']
  ];
  for(const [options,message]of refusals){
    const args=['-cpuflags','0','-i','/in',...options,'-c:a','pcm_s16le','-f','s16le','/out'],expected=reference(name,args),actual=await run(input,args),id=`${name} ${args.join(' ')}`;
    expect(expected.status,id).toBe(0);
    expect(actual.result.exitCode,id).not.toBe(0);expect(actual.opens,id).toBe(0);
    expect(JSON.stringify(actual.result.diagnostics),id).toContain(message);
  }
  // Invalid syntax fails in both builds.
  for(const chain of ['atrim=start_sample=-2','atrim=duration=-1','atrim=foo=1','atrim=start=','atrim=0.1::0.2','atrim=0.1:end=0.2:0.3']){
    const args=['-cpuflags','0','-i','/in','-af',chain,'-c:a','pcm_s16le','-f','s16le','/out'],expected=reference(name,args),actual=await run(input,args);
    expect(expected.status,chain).not.toBe(0);expect(actual.result.exitCode,chain).not.toBe(0);expect(actual.opens,chain).toBe(0);
  }
},120000);
/** Native ff_filter_opt_parse ends at a trailing ':' and av_opt_get_key_value/av_get_token trim whitespace around keys and values. */
export const syntax=['atrim=0.1:','atrim=start=0.1:','atrim=0.1:0.3:,volume=0.5','atrim=0.1 :0.2','atrim=start=0.1:end =0.2','atrim=start_sample= 500','atrim= 0.05 : 0.2 :end_sample = 900 ','atrim=start=- 0.1:end=0.2','atrim=start=--1.95:end=0.2','atrim=start=- -0.1:end=-+0.3','atrim=end_sample = 900 :start = 0.05'];
it.each(['wav','flac','ima'])('matches Native trailing separators and option whitespace on %s input',async name=>{
  const input=inputs.get(name)!;
  for(const chain of syntax){
    const args=['-cpuflags','0','-i','/in','-af',chain,'-bitexact','-c:a','pcm_s16le','-f','framecrc','/out'],expected=reference(name,args),actual=await run(input,args),id=`${name} ${chain}`;
    expect(expected.status,id).toBe(0);
    expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(0);
    expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());
  }
},120000);
it.each(['wav','flac','ima'])('refuses atrim with rate conversion as an unsupported filter on %s input',async name=>{
  const args=['-cpuflags','0','-i','/in','-af','atrim=start=0.03:end=0.09','-ar','22050','-bitexact','-c:a','pcm_s16le','-f','s16le','/out'];
  expect(reference(name,args).status).toBe(0);
  const actual=await run(inputs.get(name)!,args);
  expect(actual.result.exitCode).not.toBe(0);expect(actual.opens).toBe(0);
  expect(actual.result.diagnostics.at(-1)).toMatchObject({code:'unsupported-filter',message:'atrim with sample rate conversion is not implemented'});
},120000);
