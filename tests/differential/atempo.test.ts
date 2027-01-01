import {afterAll,beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {referenceRemixArithmetic} from '../helpers/remix-profile.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
// atempo (packages/avfilter/src/audio/atempo.ts, atempo-rdft.ts) through the PCM CLI path against the pinned Native build, in the
// default profile (fft_sr_float_neon) and under -cpuflags 0 (the C av_tx codelets).
const native=resolve('.build/reference/ffmpeg'),module=new WebAssembly.Module(readFileSync('.build/codecs/flac/edge-flac.wasm')),remixArithmetic=referenceRemixArithmetic();
let root='';const inputs=new Map<string,Uint8Array>();
/** Sparse clicks (an LCG with seed 4, one click per ~500 samples, silence between): correlation peaks nearly tie, so the NEON and the C
 * RDFT pick different alignments and the two Native profiles write different samples. */
function clicks():Buffer {
 let s=4;const rnd=()=>{s=(s*1103515245+12345)>>>0;return s/4294967296;};
 const x=new Int16Array(44100);for(let i=0;i<x.length;i++)x[i]=rnd()<0.002?Math.round((rnd()-0.5)*20000):0;
 return Buffer.from(x.buffer);
}
/** Sources made by the pinned build. The four scoped inputs (mono and stereo s16 WAV at 44100 and 48000 Hz) mix noise and a tone. */
const sources:readonly (readonly [string,string,readonly string[]])[]=[
 ['mono44','wav',['-f','lavfi','-i','anoisesrc=sample_rate=44100:duration=1.3:amplitude=0.3:seed=11','-f','lavfi','-i','sine=frequency=440:sample_rate=44100:duration=1.3','-filter_complex','[0][1]amix=normalize=0','-c:a','pcm_s16le']],
 ['stereo44','wav',['-f','lavfi','-i','anoisesrc=sample_rate=44100:duration=1.2:amplitude=0.3:seed=12:color=pink','-af','pan=stereo|c0=c0|c1=0.4*c0','-c:a','pcm_s16le']],
 ['mono48','wav',['-f','lavfi','-i','anoisesrc=sample_rate=48000:duration=1.4:amplitude=0.2:seed=13:color=brown','-c:a','pcm_s16le']],
 ['stereo48','wav',['-f','lavfi','-i','sine=frequency=300:sample_rate=48000:duration=1.5','-f','lavfi','-i','anoisesrc=sample_rate=48000:duration=1.5:amplitude=0.2:seed=14','-filter_complex','[0][1]amerge','-c:a','pcm_s16le']],
 ['u8','wav',['-f','lavfi','-i','anoisesrc=sample_rate=22050:duration=0.9:seed=15','-ac','2','-c:a','pcm_u8']],
 ['s32','wav',['-f','lavfi','-i','anoisesrc=sample_rate=22050:duration=0.9:seed=16','-ac','2','-c:a','pcm_s32le']],
 ['f32','wav',['-f','lavfi','-i','anoisesrc=sample_rate=22050:duration=0.9:seed=17','-ac','2','-c:a','pcm_f32le']],
 ['f64','wav',['-f','lavfi','-i','anoisesrc=sample_rate=8000:duration=1.1:seed=18','-ac','2','-c:a','pcm_f64le']],
 ['six','wav',['-f','lavfi','-i','anoisesrc=sample_rate=96000:duration=0.6:seed=19','-ac','6','-c:a','pcm_s16le']],
 ['raw','s16le',['-f','lavfi','-i','anoisesrc=sample_rate=16000:duration=0.8:seed=20','-ac','2','-c:a','pcm_s16le']],
 ['tiny','wav',['-f','lavfi','-i','anoisesrc=sample_rate=8000:duration=0.0125:seed=21','-ac','2','-c:a','pcm_s16le']],
 ['short','wav',['-f','lavfi','-i','anoisesrc=sample_rate=44100:duration=3:seed=22','-af','atrim=end_sample=110612','-c:a','pcm_s16le']],
 ['low','wav',['-f','lavfi','-i','sine=frequency=100:sample_rate=700:duration=1','-c:a','pcm_s16le']],
 ['flac','flac',['-f','lavfi','-i','sine=frequency=440:sample_rate=44100:duration=0.3','-c:a','flac']]
];
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-atempo-'));
 for(const [name,format,args]of sources){execFileSync(native,['-v','error','-y',...args,'-bitexact','-f',format,join(root,`input.${name}`)]);inputs.set(name,readFileSync(join(root,`input.${name}`)));}
 writeFileSync(join(root,'clicks.raw'),clicks());
 execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','1','-i',join(root,'clicks.raw'),'-c:a','pcm_s16le','-bitexact','-f','wav',join(root,'input.clicks')]);
 inputs.set('clicks',readFileSync(join(root,'input.clicks')));
},60000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const budget={maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:60000};
async function run(input:Uint8Array,args:readonly string[],limits:typeof budget=budget){
 const chunks:Uint8Array[]=[];let opens=0;
 const frontend=new FFmpeg({backend:createMediaBackend({remixArithmetic,flac:{module}}),budget:limits,filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(offset,length){return input.subarray(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){},async abort(){chunks.length=0;}};}}});
 const result=await frontend.exec(args);
 return {result,bytes:Buffer.concat(chunks),opens};
}
function reference(name:string,args:readonly string[]){
 const out=join(root,'reference.out'),mapped=args.map(arg=>arg==='/in'?join(root,`input.${name}`):arg==='/out'?out:arg);rmSync(out,{force:true});
 const status=spawnSync(native,['-v','error','-y',...mapped],{encoding:'utf8',timeout:30000,killSignal:'SIGKILL'});
 return {status:status.status,bytes:status.status===0?readFileSync(out):null,stderr:status.stderr};
}
const declared=(name:string)=>name==='raw'?['-f','s16le','-ar','16000','-ac','2']:[];
async function compare(rows:readonly (readonly [string,readonly string[]])[]){
 const failures:string[]=[];
 for(const [name,args]of rows){
  const full=[...args.slice(0,args.indexOf('-i')),...declared(name),...args.slice(args.indexOf('-i'))],expected=reference(name,full),actual=await run(inputs.get(name)!,full),id=`${name} ${full.join(' ')}`;
  if(expected.status!==0){failures.push(`${id}: native failed ${expected.stderr}`);continue;}
  if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);continue;}
  if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString().slice(0,600)}\n--\n${actual.bytes.toString().slice(0,600)}`);
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 return rows.length;
}
const profiles=[[],['-cpuflags','0']] as const;
it('matches Native atempo 0.5, 1.25, 2, 4 and atempo=2,atempo=2 on mono and stereo 44100 and 48000 Hz WAV, as WAV and framemd5, in both codelet profiles',async()=>{
 const rows:(readonly [string,readonly string[]])[]=[];
 for(const name of ['mono44','stereo44','mono48','stereo48'])for(const chain of ['atempo=0.5','atempo=1.25','atempo=2','atempo=4','atempo=2,atempo=2'])for(const output of [['-f','wav'],['-f','framemd5']])for(const profile of profiles)
  rows.push([name,[...profile,'-i','/in','-af',chain,'-bitexact',...output,'/out']]);
 expect(await compare(rows)).toBe(80);
},900000);
it('follows the codelet profile: the clicks input separates the NEON and C RDFTs in Native, and the candidate matches each',async()=>{
 for(const chain of ['atempo=0.5','atempo=2,atempo=0.5']){
  const args=(profile:readonly string[])=>[...profile,'-i','/in','-af',chain,'-bitexact','-f','framemd5','/out'];
  const neon=reference('clicks',args([])),scalar=reference('clicks',args(['-cpuflags','0']));
  expect(neon.status).toBe(0);expect(scalar.status).toBe(0);
  expect(neon.bytes!.equals(scalar.bytes!),chain).toBe(false);
 }
 expect(await compare(['atempo=0.5','atempo=2,atempo=0.5','atempo=1.25'].flatMap(chain=>profiles.map(profile=>['clicks',[...profile,'-i','/in','-af',chain,'-bitexact','-f','framemd5','/out']] as const)))).toBe(6);
},300000);
it('matches Native on every sample format, six channels at 96 kHz, raw input, time options, neighbours, muxers and option forms',async()=>{
 const rows:(readonly [string,readonly string[]])[]=[];
 const add=(name:string,options:readonly string[],output:readonly string[],before:readonly string[]=[])=>rows.push([name,[...before,'-i','/in',...options,'-bitexact',...output,'/out']]);
 for(const [name,codec]of [['u8','pcm_u8'],['s32','pcm_s32le'],['f32','pcm_f32le'],['f64','pcm_f64le']] as const)for(const chain of ['atempo=0.75','atempo=3.3','atempo=1.6,atempo=0.6'])add(name,['-af',chain],['-c:a',codec,'-f','framemd5']);
 for(const chain of ['atempo=0.5','atempo=2.5'])add('six',['-af',chain],['-f','framemd5']);
 for(const chain of ['atempo=0.8','atempo=1.9'])add('raw',['-af',chain],['-c:a','pcm_s16le','-f','s16le']);
 for(const chain of ['atempo','atempo=0.5','atempo=2'])for(const output of [['-f','framemd5'],['-f','wav']])add('tiny',['-af',chain],output);
 for(const chain of ['atempo=100','atempo=90','atempo=50','atempo=99.9'])add('short',['-af',chain],['-f','framemd5']);
 for(const [after,before]of [[['-t','0.4'],[]],[['-ss','0.3'],[]],[['-frames:a','3'],[]],[['-to','0.9'],[]],[[],['-ss','0.2','-t','0.7']]] as const)for(const chain of ['atempo=0.5','atempo=2'])add('stereo44',['-af',chain,...after],['-f','framemd5'],before);
 for(const chain of ['atrim=start=0.1:end=0.8,atempo=2','atempo=2,atrim=end=0.3','asetpts=PTS+1000,atempo=0.5','atempo=2,asetpts=PTS-STARTPTS','aformat=f=s16p,atempo','aloop=loop=1:size=1000,atempo=2','areverse,atempo=2','atempo=2,areverse'])add('stereo44',['-af',chain],['-f','framemd5']);
 for(const chain of ['volume=0.5,atempo=1.25','aformat=sample_fmts=fltp,atempo=2','atempo,aformat=f=dblp','afade=t=in:d=0.3,atempo=2'])add('stereo44',['-af',chain],['-f','framemd5'],['-cpuflags','0']);
 for(const output of [['-f','aiff'],['-f','au'],['-c:a','pcm_f32le','-f','wav'],['-f','md5'],['-f','framecrc'],['-c:a','pcm_alaw','-f','wav'],['-f','w64']])add('mono48',['-af','atempo=1.25,atempo=1.6'],output);
 for(const chain of ['atempo=1+1','atempo=tempo=max/50','atempo=tempo=0.6','atempo= 1.5 ','atempo=','atempo=1.0001','atempo=100'])add('mono44',['-af',chain],['-f','framemd5']);
 expect(await compare(rows)).toBe(62);
},900000);
it('refuses out-of-range and invalid tempo values with the upstream text, and unimplemented forms, before opening output',async()=>{
 // [chain, Native status, message]: option errors fail in both builds.
 for(const [chain,status,message]of [['atempo=0.4',222,"Value 0.400000 for parameter 'tempo' out of range [0.5 - 100]"],['atempo=101',222,"Value 101.000000 for parameter 'tempo' out of range [0.5 - 100]"],
  ['atempo=0.49999',222,"Value 0.499990 for parameter 'tempo' out of range [0.5 - 100]"],['atempo=tempo=abc',234,"Error applying option 'tempo' to filter 'atempo': Invalid argument"],['atempo=nan',234,'Invalid argument'],
  ['atempo=foo=1',8,"Error applying option 'foo' to filter 'atempo': Option not found"],['atempo=1:2',234,"No option name near '2'"],['atempo=enable=1',null,"Timeline ('enable' option) not supported with filter 'atempo'"]] as const){
  const args=['-i','/in','-af',chain,'-f','framemd5','/out'],expected=reference('mono44',args),actual=await run(inputs.get('mono44')!,args);
  if(status===null)expect(expected.status,chain).not.toBe(0);else expect(expected.status,chain).toBe(status);
  expect(actual.result.exitCode,chain).not.toBe(0);expect(actual.opens,chain).toBe(0);
  expect(actual.result.diagnostics.at(-1)?.message,chain).toContain(message);
  if(status===222)expect(actual.result.diagnostics.at(-1)?.message,chain).toContain("Error applying option 'tempo' to filter 'atempo': Result too large");
 }
 // Native runs these; the candidate refuses explicitly.
 const refusals:readonly [string,readonly string[],string,readonly string[]][]=[
  ['flac',['-af','atempo=2'],'FLAC input to atempo requires additional Native evidence',[]],
  ['mono44',['-af','atempo=2','-ar','22050'],'atempo with sample rate conversion is not implemented',[]],
  ['mono44',['-af','atempo=2,apad=pad_len=100'],'atempo with the apad filter is not implemented',[]],
  ['mono44',['-af','atempo=threads=1'],'atempo generic option threads is not implemented',[]],
  ['mono44',['-af','atempo=exp(0)'],'with function calls is not implemented',[]],
  ['low',['-af','atempo=2'],'atempo at 700 Hz (a 32-sample window outside the verified 64 to 16384) is not implemented',[]],
  ['stereo44',['-af','atempo=1.25,volume=2'],'atempo with s16 input requires unimplemented format negotiation',['-cpuflags','0']]
 ];
 for(const [name,options,message,before]of refusals){
  const args=[...before,'-i','/in',...options,...(name==='flac'?['-f','wav']:['-f','framemd5']),'/out'],expected=reference(name,args),actual=await run(inputs.get(name)!,args),id=`${name} ${args.join(' ')}`;
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);
  expect(actual.result.exitCode,id).not.toBe(0);expect(actual.opens,id).toBe(0);
  expect(JSON.stringify(actual.result.diagnostics),id).toContain(message);
 }
},300000);
it('refuses atempo state beyond the resident budget before opening output, and runs within a modest one',async()=>{
 // stereo s16 at 44100 Hz: a 2048-sample window, a 24 KiB ring and about 110 KiB of float workspace.
 const tight={...budget,maxResidentBytes:96*1024,maxBufferBytes:32768};
 const args=['-i','/in','-af','atempo=2','-f','framemd5','/out'],refused=await run(inputs.get('stereo44')!,args,tight);
 expect(refused.result.exitCode).not.toBe(0);expect(refused.opens).toBe(0);expect(refused.result.diagnostics[0]?.code).toBe('resource-budget');
 const fits=await run(inputs.get('stereo44')!,args,{...budget,maxResidentBytes:1<<22,maxBufferBytes:1<<17}),expected=reference('stereo44',args);
 expect(fits.result.diagnostics,JSON.stringify(fits.result.diagnostics)).toEqual([]);expect(fits.bytes.equals(expected.bytes!)).toBe(true);
},120000);
