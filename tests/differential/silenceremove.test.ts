import {afterAll,beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {referenceRemixArithmetic} from '../helpers/remix-profile.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
// silenceremove (packages/avfilter/src/audio/silenceremove.ts) through the PCM CLI path and the library chain API against the pinned
// Native build. Inputs are speech-like sine bursts separated by silence or a low noise floor, built by the pinned build from
// sine, anullsrc, anoisesrc and concat.
const native=resolve('.build/reference/ffmpeg'),module=new WebAssembly.Module(readFileSync('.build/codecs/flac/edge-flac.wasm')),remixArithmetic=referenceRemixArithmetic();
let root='';const inputs=new Map<string,Uint8Array>();
/** Bursts of tone separated by digital silence, as concat of sine and anullsrc segments. */
const bursts=(rate:number,layout:string,segments:readonly (readonly [number,number])[])=>{
 const args:string[]=[];
 for(const [frequency,duration]of segments)args.push('-f','lavfi','-i',frequency?`sine=f=${frequency}:r=${rate}:d=${duration}${layout==='mono'?'':`,aformat=cl=${layout}`}`:`anullsrc=r=${rate}:cl=${layout}:d=${duration}`);
 return [...args,'-filter_complex',`${segments.map((_,index)=>`[${index}]`).join('')}concat=n=${segments.length}:v=0:a=1`];
};
const speech:readonly (readonly [number,number])[]=[[0,0.3],[440,0.4],[0,0.5],[660,0.3],[0,0.05],[550,0.2],[0,0.6],[330,0.25],[0,0.4]];
const sources:readonly (readonly [string,string,readonly string[]])[]=[
 // Mono s16 16 kHz: leading, inner (one short) and trailing digital silence.
 ['bursts','wav',[...bursts(16000,'mono',speech),'-c:a','pcm_s16le']],
 // The same bursts over a -62 dB noise floor (podcast-like): the noise stays below -50 dB.
 ['podcast','wav',[...bursts(48000,'mono',speech).slice(0,-2),'-f','lavfi','-i','anoisesrc=r=48000:d=3:a=0.0008:seed=5','-filter_complex',`${speech.map((_,index)=>`[${index}]`).join('')}concat=n=${speech.length}:v=0:a=1[s];[s][${speech.length}]amix=normalize=0:duration=first`,'-c:a','pcm_s16le']],
 // Stereo f32 44.1 kHz: left and right bursts at different times, so any/all differ.
 ['stereo','wav',['-f','lavfi','-i',`sine=f=300:r=44100:d=0.5,apad=pad_dur=0.4,volume=0.6`,'-f','lavfi','-i','anullsrc=r=44100:cl=mono:d=0.3','-f','lavfi','-i','sine=f=500:r=44100:d=0.3,apad=pad_dur=0.6','-filter_complex','[1][2]concat=n=2:v=0:a=1[r];[0][r]amerge=inputs=2','-c:a','pcm_f32le']],
 // f64 8 kHz mono with a noise floor near 0.01: the dbl path.
 ['f64','wav',['-f','lavfi','-i','anoisesrc=r=8000:d=0.3:a=0.008:seed=6','-f','lavfi','-i','sine=f=700:r=8000:d=0.4','-f','lavfi','-i','anoisesrc=r=8000:d=0.5:a=0.012:seed=7','-f','lavfi','-i','sine=f=900:r=8000:d=0.2','-f','lavfi','-i','anullsrc=r=8000:cl=mono:d=0.3','-filter_complex','[0][1][2][3][4]concat=n=5:v=0:a=1','-c:a','pcm_f64le']],
 // Raw s16 stereo 22.05 kHz.
 ['raw','s16le',[...bursts(22050,'stereo',[[0,0.2],[800,0.3],[0,0.3],[400,0.2],[0,0.2]]),'-c:a','pcm_s16le']],
 ['flac','flac',[...bursts(16000,'mono',speech),'-c:a','flac']]
];
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-silenceremove-'));
 for(const [name,format,args]of sources){execFileSync(native,['-v','error','-y',...args,'-bitexact','-f',format,join(root,`input.${name}`)]);inputs.set(name,readFileSync(join(root,`input.${name}`)));}
},60000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const budget={maxResidentBytes:1<<27,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:120000};
async function run(input:Uint8Array,args:readonly string[],limits:typeof budget=budget){
 const chunks:Uint8Array[]=[];let opens=0;
 const frontend=new FFmpeg({backend:createMediaBackend({remixArithmetic,flac:{module}}),budget:limits,filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(offset,length){return input.subarray(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){},async abort(){chunks.length=0;}};}}});
 const result=await frontend.exec(args);
 return {result,bytes:Buffer.concat(chunks),opens};
}
function reference(name:string,args:readonly string[]){
 const out=join(root,'reference.out'),mapped=args.map(arg=>arg==='/in'?join(root,`input.${name}`):arg==='/out'?out:arg);rmSync(out,{force:true});
 const status=spawnSync(native,['-v','error','-y',...mapped],{encoding:'utf8',timeout:60000,killSignal:'SIGKILL'});
 return {status:status.status,bytes:status.status===0?readFileSync(out):null,stderr:status.stderr};
}
const declared=(name:string)=>name==='raw'?['-f','s16le','-ar','22050','-ac','2']:[];
type Row=readonly [string,readonly string[]];
async function compare(rows:readonly Row[]){
 const failures:string[]=[];
 for(const [name,args]of rows){
  const full=[...args.slice(0,args.indexOf('-i')),...declared(name),...args.slice(args.indexOf('-i'))],expected=reference(name,full),actual=await run(inputs.get(name)!,full),id=`${name} ${full.join(' ')}`;
  if(expected.status!==0){failures.push(`${id}: native failed ${expected.stderr}`);continue;}
  if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);continue;}
  if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs (${expected.bytes!.length} vs ${actual.bytes.length})\n${expected.bytes!.toString().slice(0,400)}\n--\n${actual.bytes.toString().slice(0,400)}`);
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 return rows.length;
}
const podcast='silenceremove=start_periods=1:start_threshold=-50dB:stop_periods=-1:stop_threshold=-50dB';
const wav=(chain:string,name='bursts',extra:readonly string[]=[]):Row=>[name,['-cpuflags','0','-i','/in','-af',chain,...extra,'-bitexact','-f','wav','/out']];
const md5=(chain:string,name='bursts',extra:readonly string[]=[]):Row=>[name,['-cpuflags','0','-i','/in','-af',chain,...extra,'-bitexact','-f','framemd5','/out']];
it('matches Native on the podcast invocation, start/stop periods, durations, kept silence and stop_periods=-1, as WAV and framemd5',async()=>{
 const chains=[podcast,
  'silenceremove=start_periods=1','silenceremove=start_periods=1:start_threshold=0.02','silenceremove=start_periods=1:start_duration=0.05:start_threshold=0.01',
  'silenceremove=start_periods=2:start_threshold=0.01','silenceremove=start_periods=3:start_threshold=0.01:start_silence=0.1',
  'silenceremove=start_periods=1:start_silence=0.05:start_threshold=0.005','silenceremove=stop_periods=1:stop_threshold=0.01',
  'silenceremove=stop_periods=-1:stop_threshold=0.01','silenceremove=stop_periods=-1:stop_duration=0.2:stop_threshold=0.01',
  'silenceremove=stop_periods=-2:stop_duration=0.1:stop_threshold=-40dB:stop_silence=0.05','silenceremove=stop_periods=2:stop_duration=0.1:stop_threshold=0.01',
  'silenceremove=stop_periods=-1:stop_threshold=0.01:stop_silence=0.3','silenceremove=1:0:-50dB:0:any:-1:0.1:-50dB:0.02',
  'silenceremove=start_periods=1:start_threshold=0.01:stop_periods=-1:stop_threshold=0.01:stop_duration=0.15:start_silence=0.02',
  'silenceremove','silenceremove=start_periods=0:stop_periods=0','silenceremove=window=0.001:start_periods=1:start_threshold=0.1','silenceremove=window=0:stop_periods=-1:stop_threshold=0.2'];
 const rows:Row[]=[];
 for(const chain of chains){rows.push(wav(chain));rows.push(md5(chain));rows.push(wav(chain,'podcast'));}
 expect(await compare(rows)).toBe(chains.length*3);
},900000);
it('matches Native for every detection mode, any/all modes, thresholds in dB and linear form, and the window on flt and dbl',async()=>{
 const rows:Row[]=[];
 for(const detection of ['avg','rms','peak','median','ptp','dev'])for(const window of ['0.02','0.005','0.1']){
  rows.push(wav(`silenceremove=start_periods=1:start_threshold=0.05:stop_periods=-1:stop_threshold=0.05:stop_duration=0.05:detection=${detection}:window=${window}`));
  rows.push(['f64',['-i','/in','-af',`silenceremove=start_periods=1:start_threshold=-40dB:stop_periods=-1:stop_threshold=0.015:detection=${detection}:window=${window}`,'-bitexact','-c:a','pcm_f64le','-f','wav','/out']]);
 }
 for(const modes of ['start_mode=any:stop_mode=any','start_mode=all:stop_mode=all','start_mode=all:stop_mode=any','start_mode=1:stop_mode=0'])for(const detection of ['rms','peak'])
  rows.push(['stereo',['-i','/in','-af',`silenceremove=start_periods=1:start_threshold=0.01:stop_periods=-1:stop_threshold=0.01:${modes}:detection=${detection}`,'-bitexact','-c:a','pcm_f32le','-f','wav','/out']]);
 for(const threshold of ['-30dB','-60dB','0.001','0.1','1e-3','-45.5dB','0'])rows.push(md5(`silenceremove=start_periods=1:start_threshold=${threshold}:stop_periods=-1:stop_threshold=${threshold}`,'podcast'));
 rows.push(['stereo',['-i','/in','-af',podcast,'-bitexact','-c:a','pcm_f64le','-f','wav','/out']]);
 rows.push(['f64',['-i','/in','-af',podcast,'-bitexact','-c:a','pcm_f32le','-f','wav','/out']]);
 expect(await compare(rows)).toBe(18*2+8+7+2);
},900000);
it('matches Native on raw input, timestamp=copy, neighbours, time options and several muxers',async()=>{
 const rows:Row[]=[
  ['raw',['-cpuflags','0','-i','/in','-af',podcast,'-bitexact','-c:a','pcm_s16le','-f','s16le','/out']],
  ['raw',['-cpuflags','0','-i','/in','-af','silenceremove=stop_periods=-1:stop_threshold=0.01:detection=peak','-bitexact','-f','wav','/out']],
  md5('silenceremove=stop_periods=-1:stop_threshold=0.01:timestamp=copy'),md5('silenceremove=start_periods=1:timestamp=copy'),
  wav('silenceremove=stop_periods=-1:stop_threshold=0.01:timestamp=copy'),
  md5(podcast,'bursts',['-t','0.5']),md5(podcast,'bursts',['-ss','0.3']),wav(podcast,'bursts',['-t','0.4']),
  ['bursts',['-cpuflags','0','-ss','0.2','-t','1.5','-i','/in','-af',podcast,'-bitexact','-f','wav','/out']],
  md5(`${podcast},volume=0.5`),md5(`volume=2,${podcast}`),md5(`aformat=f=fltp,${podcast}`),md5(`${podcast},aformat=f=dbl`),
  wav(podcast,'bursts',['-c:a','pcm_s32le']),wav(podcast,'bursts',['-c:a','pcm_u8']),
  ['bursts',['-cpuflags','0','-i','/in','-af',podcast,'-bitexact','-f','aiff','/out']],
  ['bursts',['-cpuflags','0','-i','/in','-af',podcast,'-bitexact','-f','md5','/out']],
  ['bursts',['-cpuflags','0','-i','/in','-af',podcast,'-bitexact','-f','framecrc','/out']],
  // FLAC input (native decoder frames).
  wav(podcast,'flac'),wav('silenceremove=stop_periods=-1:stop_threshold=0.01:detection=peak','flac'),['flac',['-i','/in','-af',podcast,'-bitexact','-c:a','pcm_f32le','-f','wav','/out']],
  ['flac',['-cpuflags','0','-i','/in','-af','silenceremove=start_periods=1:start_threshold=0.01:timestamp=copy','-bitexact','-f','s16le','/out']]
 ];
 expect(await compare(rows)).toBe(rows.length);
},900000);
it('refuses option errors with Native status and text, and unimplemented forms, before opening output',async()=>{
 // [chain, Native status, message]: Native fails on these too.
 const errors:readonly (readonly [string,number,string])[]=[
  ['silenceremove=start_periods=9001',222,"Value 9001.000000 for parameter 'start_periods' out of range [0 - 9000]"],
  ['silenceremove=stop_periods=-9001',222,"Value -9001.000000 for parameter 'stop_periods' out of range [-9000 - 9000]"],
  ['silenceremove=start_threshold=-1',222,"Value -1.000000 for parameter 'start_threshold' out of range [0 - 1.79769e+308]"],
  ['silenceremove=detection=foo',234,"Error applying option 'detection' to filter 'silenceremove': Invalid argument"],
  ['silenceremove=detection=6',222,"Value 6.000000 for parameter 'detection' out of range [0 - 5]"],
  ['silenceremove=detection=all',222,"Value -1.000000 for parameter 'detection' out of range [0 - 5]"],
  ['silenceremove=window=101',222,"Value 101.000000 for parameter 'window' out of range [0 - 100]"],
  ['silenceremove=start_duration=abc',234,'Unable to parse "start_duration" option value "abc" as duration'],
  ['silenceremove=foo=1',8,"Error applying option 'foo' to filter 'silenceremove': Option not found"],
  ['silenceremove=1:2:3:4:5:6:7:8:9:10:11:12:13:14',234,"No option name near '14'"],
  ['silenceremove=start_mode=2',222,"Value 2.000000 for parameter 'start_mode' out of range [0 - 1]"],
  ['silenceremove=timestamp=copy+1',222,"Value 2.000000 for parameter 'timestamp' out of range [0 - 1]"],
  ['silenceremove=start_threshold=nan',234,"Error applying option 'start_threshold' to filter 'silenceremove': Invalid argument"],
  ['silenceremove=start_periods=all',222,"Value -1.000000 for parameter 'start_periods' out of range [0 - 9000]"]
 ];
 for(const [chain,status,message]of errors){
  const args=['-cpuflags','0','-i','/in','-af',chain,'-f','wav','/out'],expected=reference('bursts',args),actual=await run(inputs.get('bursts')!,args);
  expect(expected.status,chain).toBe(status);
  expect(actual.result.exitCode,chain).not.toBe(0);expect(actual.opens,chain).toBe(0);
  expect(actual.result.diagnostics.at(-1)?.message,chain).toContain(message);
 }
 // Native runs these; the candidate refuses explicitly.
 const refusals:readonly (readonly [string,readonly string[],string])[]=[
  ['bursts',['-cpuflags','0','-i','/in','-af','silenceremove=enable=1:start_periods=1','-f','wav','/out'],'silenceremove timeline enable is not implemented'],
  ['bursts',['-cpuflags','0','-i','/in','-af','silenceremove=threads=1','-f','wav','/out'],'silenceremove generic option threads is not implemented'],
  ['bursts',['-cpuflags','0','-i','/in','-af','silenceremove=start_threshold=exp(-5)','-f','wav','/out'],'with function calls are not implemented'],
  ['bursts',['-cpuflags','0','-i','/in','-af',"silenceremove='start_periods=1'",'-f','wav','/out'],'Quoted or escaped silenceremove options are not implemented'],
  ['bursts',['-i','/in','-af',podcast,'-f','wav','/out'],'requires -cpuflags 0'],
  ['bursts',['-cpuflags','0','-i','/in','-af',podcast,'-ar','8000','-f','wav','/out'],'silenceremove with sample rate conversion is not implemented'],
  ['bursts',['-cpuflags','0','-i','/in','-af',`${podcast},apad=pad_len=10`,'-f','wav','/out'],'silenceremove with the apad filter is not implemented'],
  ['bursts',['-cpuflags','0','-i','/in','-af',`${podcast},volumedetect`,'-f','wav','/out'],'silenceremove with the volumedetect filter is not implemented'],
  ['bursts',['-cpuflags','0','-i','/in','-af','silenceremove=window=100:stop_periods=1:detection=peak','-f','wav','/out'],'Audio filter state exceeds the configured buffer budget'],
  ['flac',['-cpuflags','0','-i','/in','-af',podcast,'-f','framemd5','/out'],'Unsupported FLAC decoded output format: framemd5'],
  ['flac',['-cpuflags','0','-ss','0.2','-i','/in','-af',podcast,'-f','wav','/out'],'Combined FLAC time selection and filters/rate conversion require additional Native packet scheduling'],
  // FLAC encoding after any -af chain is outside the FLAC encoder's scope (docs/contributing/flac-encoder.md).
  ['bursts',['-cpuflags','0','-i','/in','-af',podcast,'-c:a','flac','-f','flac','/out'],'FLAC encoding with -af is not implemented']
 ];
 for(const [name,args,message]of refusals){
  const full=[...args.slice(0,args.indexOf('-i')),...declared(name),...args.slice(args.indexOf('-i'))],expected=reference(name,full),actual=await run(inputs.get(name)!,full);
  expect(expected.status,full.join(' ')).toBe(0);
  expect(actual.result.exitCode,full.join(' ')).not.toBe(0);expect(actual.opens,full.join(' ')).toBe(0);
  expect(actual.result.diagnostics.map(entry=>entry.message).join('\n'),full.join(' ')).toContain(message);
 }
},300000);
it('matches Native framemd5 rows (pts, size, md5) through the library chain API on Native frame boundaries',async()=>{
 const {createHash}=await import('node:crypto');
 const bytes=Buffer.from(inputs.get('bursts')!),data=bytes.subarray(bytes.indexOf('data')+8),rate=16000;
 let runs=0;
 for(const chain of [podcast,'silenceremove=stop_periods=-1:stop_threshold=0.01:detection=peak:timestamp=copy','silenceremove=start_periods=2:start_threshold=0.01:start_silence=0.1:detection=median']){
  const compiled=compileAudioFilterChain(chain,{outputSampleFormat:'flt'});
  // The WAV demuxer's 1024-sample packets.
  async function* frames():AsyncIterable<AudioFrameData>{for(let at=0;at*2<data.length;at+=1024){const n=Math.min(1024,data.length/2-at);yield {sampleRate:rate,channels:1,channelLayout:'mono',sampleFormat:'s16',samples:n,planes:[new Uint8Array(data.subarray(at*2,(at+n)*2))],pts:{value:BigInt(at),timeBase:{num:1n,den:BigInt(rate)}}};}}
  const rows:string[]=[];
  for await(const frame of compiled.process(frames(),{maxFrameBytes:1<<22}))rows.push(`${frame.pts!.value} ${frame.planes[0]!.length} ${createHash('md5').update(frame.planes[0]!).digest('hex')}`);
  const expected=execFileSync(native,['-v','error','-i',join(root,'input.bursts'),'-af',chain,'-c:a','pcm_f32le','-f','framemd5','-']).toString().split('\n').filter(line=>/^0,/.test(line)).map(line=>{const parts=line.split(',').map(part=>part.trim());return `${parts[2]} ${parts[4]} ${parts[5]}`;});
  expect(rows.length,chain).toBeGreaterThan(0);
  expect(rows,chain).toEqual(expected);runs++;
 }
 expect(runs).toBe(3);
},300000);
