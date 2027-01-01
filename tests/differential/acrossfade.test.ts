import {afterAll,beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {compileAudioFilterComplex} from '@edge-ffmpeg/avfilter';
import type {AudioGraphFrame,AudioGraphSampleFormat} from '@edge-ffmpeg/avfilter';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
// acrossfade (packages/avfilter/src/audio-graph/acrossfade.ts) through the -filter_complex CLI path and the programmatic graph API against
// the pinned Native build. Inputs are speech-like sine bursts with silence gaps (sine, anullsrc and concat), loud tones, noise, and
// FLAC and raw renditions, all rendered by the pinned build.
const native=resolve('.build/reference/ffmpeg'),module=new WebAssembly.Module(readFileSync('.build/codecs/flac/edge-flac.wasm'));
const concat=(rate:number,segments:readonly (readonly [number,number])[],extra='')=>[...segments.flatMap(([frequency,duration])=>['-f','lavfi','-i',frequency?`sine=f=${frequency}:r=${rate}:d=${duration}`:`anullsrc=r=${rate}:cl=mono:d=${duration}`]),'-filter_complex',`${segments.map((_,index)=>`[${index}]`).join('')}concat=n=${segments.length}:v=0:a=1${extra}`];
const fixtures:readonly (readonly [string,readonly string[]])[]=[
 // Speech-like bursts with gaps, mono s16 16 kHz; b ends where a starts, so the crossfade joins a burst to a gap and back.
 ['a.wav',[...concat(16000,[[440,0.3],[0,0.2],[550,0.35],[0,0.15],[660,0.3]]),'-c:a','pcm_s16le']],
 ['b.wav',[...concat(16000,[[0,0.1],[330,0.4],[0,0.25],[880,0.3]]),'-c:a','pcm_s16le']],
 ['c.wav',[...concat(16000,[[700,0.2],[0,0.3],[500,0.5]]),'-c:a','pcm_s16le']],
 // Full-scale tones: curve pairs whose gains sum above one wrap s16 as the reference's fcvtzs + strh does.
 ['loud1.wav',['-f','lavfi','-i','sine=f=200:r=16000:d=0.6,volume=7.9','-c:a','pcm_s16le']],
 ['loud2.wav',['-f','lavfi','-i','sine=f=200:r=16000:d=0.5,volume=7.9','-c:a','pcm_s16le']],
 // Stereo f32 and f64 44.1 kHz.
 ['f1.wav',['-f','lavfi','-i','anoisesrc=r=44100:d=0.8:seed=7:a=0.5','-ac','2','-c:a','pcm_f32le']],
 ['f2.wav',['-f','lavfi','-i','sine=f=300:r=44100:d=0.7','-ac','2','-c:a','pcm_f32le']],
 ['d1.wav',['-f','lavfi','-i','anoisesrc=r=44100:d=0.6:seed=8:c=pink','-c:a','pcm_f64le']],
 ['d2.wav',['-f','lavfi','-i','sine=f=1000:r=44100:d=0.5','-c:a','pcm_f64le']],
 ['i1.wav',['-f','lavfi','-i','anoisesrc=r=16000:d=0.5:seed=9:a=0.3','-c:a','pcm_s32le']],
 ['i2.wav',['-f','lavfi','-i','sine=f=250:r=16000:d=0.4','-c:a','pcm_s32le']],
 ['iloud1.wav',['-f','lavfi','-i','sine=f=200:r=16000:d=0.5,volume=7.9','-c:a','pcm_s32le']],
 ['iloud2.wav',['-f','lavfi','-i','sine=f=200:r=16000:d=0.5,volume=7.9','-c:a','pcm_s32le']],
 ['u8.wav',['-f','lavfi','-i','sine=f=400:r=16000:d=0.5','-c:a','pcm_u8']],
 // A short clip (below the crossfade length) and a stereo burst pair for layouts.
 ['short.wav',['-f','lavfi','-i','sine=f=900:r=16000:d=0.05','-c:a','pcm_s16le']],
 ['s1.wav',[...concat(16000,[[440,0.4],[0,0.2]],',aformat=cl=stereo'),'-c:a','pcm_s16le']],
 ['s2.wav',[...concat(16000,[[0,0.2],[660,0.4]],',aformat=cl=stereo'),'-c:a','pcm_s16le']],
 ['r48.wav',['-f','lavfi','-i','sine=f=440:r=48000:d=0.5','-c:a','pcm_s16le']]
];
let root='',frontend:FFmpeg;let index=0;
beforeAll(async()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-acrossfade-'));
 for(const [name,args]of fixtures)execFileSync(native,['-v','error','-y',...args,'-bitexact',join(root,name)]);
 execFileSync(native,['-v','error','-y','-i',join(root,'a.wav'),'-bitexact',join(root,'a.flac')]);
 execFileSync(native,['-v','error','-y','-i',join(root,'b.wav'),'-bitexact',join(root,'b.flac')]);
 execFileSync(native,['-v','error','-y','-i',join(root,'b.wav'),'-f','s16le',join(root,'b.raw')]);
 const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
 frontend=new FFmpeg({filesystem,backend:createMediaBackend({flac:{module}}),budget:{maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:60000}});
},60000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
/** Runs one command through Native and Edge, writing each to a file, and compares the outputs byte for byte. */
async function compare(inputs:readonly (string|readonly string[])[],graph:string,output:readonly string[],ext:string,globals:readonly string[]=[]):Promise<string|null>{
 const id=index++,files=inputs.map(input=>typeof input==='string'?['-i',input]:[...input.slice(0,-1),'-i',input.at(-1)!]);
 const nativeStatus=spawnSync(native,['-v','error','-y',...globals,...files.flatMap(file=>[...file.slice(0,-1),join(root,file.at(-1)!)]),'-filter_complex',graph,...output,'-bitexact',join(root,`native-${id}.${ext}`)],{encoding:'utf8'});
 const label=`${JSON.stringify(inputs)} ${graph} ${output.join(' ')}`;
 if(nativeStatus.status!==0)return `${label}: native failed ${nativeStatus.stderr}`;
 const result=await frontend.exec(['-y',...globals,...files.flatMap(file=>[...file.slice(0,-1),'/'+file.at(-1)!]),'-filter_complex',graph,...output,'-bitexact',`/edge-${id}.${ext}`]);
 if(result.exitCode!==0)return `${label}: ${JSON.stringify(result.diagnostics)}`;
 const expected=readFileSync(join(root,`native-${id}.${ext}`)),actual=readFileSync(join(root,`edge-${id}.${ext}`));
 return actual.equals(expected)?null:`${label}: output differs (${expected.length} vs ${actual.length} bytes)`;
}
type Row=readonly [readonly (string|readonly string[])[],string,readonly string[],string,(readonly string[])?];
async function all(rows:readonly Row[]):Promise<number>{
 const failures:string[]=[];
 for(const [inputs,graph,output,ext,globals]of rows){const failure=await compare(inputs,graph,output,ext,globals??[]);if(failure)failures.push(failure);}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 return rows.length;
}
const wav=['-f','wav'],md5=['-f','framemd5'];
const pairs:readonly (readonly [string,string])[]=[['tri','tri'],['qua','cub'],['squ','par'],['ipar','ipar'],['desi','quat'],['nofade','tri'],['par','nofade'],['cub','squ'],['quat','ipar'],['nofade','nofade']];
it('matches Native on speech-like bursts for curve pairs, nb_samples and duration spellings, overlap and overlap=0, as WAV and framemd5',async()=>{
 const rows:Row[]=[];
 for(const [c1,c2]of pairs)for(const length of ['ns=2000','d=0.31','nb_samples=7001'])for(const overlap of ['','overlap=0:'])
  rows.push([['a.wav','b.wav'],`acrossfade=${overlap}${length}:c1=${c1}:c2=${c2}`,wav,'wav']);
 for(const graph of ['acrossfade','acrossfade=d=0.5','acrossfade=2:1000','acrossfade=n=2:ns=3333:d=0:o=1:c1=ipar:c2=desi','acrossfade=2:5000:0:0:squ:cub','acrossfade=curve1=-1:curve2=5','acrossfade=c1=15:c2=19:ns=1234','acrossfade=d=250ms:o=false','acrossfade=ns=1','acrossfade=ns=17:c1=ipar:c2=ipar','acrossfade=ns=301:c1=ipar:c2=par'])
  for(const output of [wav,md5])rows.push([['a.wav','b.wav'],graph,output,output===wav?'wav':'md5']);
 expect(await all(rows)).toBe(pairs.length*6+22);
},900000);
it('matches Native for every sample format, stereo, short and long crossfades, three inputs, FLAC and raw input and several outputs',async()=>{
 const rows:Row[]=[];
 for(const [c1,c2]of [['tri','tri'],['squ','par'],['ipar','desi'],['qua','quat']]){
  for(const overlap of ['','o=0:']){
   rows.push([['f1.wav','f2.wav'],`acrossfade=${overlap}ns=9000:c1=${c1}:c2=${c2}`,['-c:a','pcm_f32le',...md5],'md5']);
   rows.push([['d1.wav','d2.wav'],`acrossfade=${overlap}ns=9000:c1=${c1}:c2=${c2}`,['-c:a','pcm_f64le',...md5],'md5']);
   rows.push([['i1.wav','i2.wav'],`acrossfade=${overlap}ns=3000:c1=${c1}:c2=${c2}`,['-c:a','pcm_s32le',...wav],'wav']);
   rows.push([['loud1.wav','loud2.wav'],`acrossfade=${overlap}ns=4000:c1=${c1}:c2=${c2}`,wav,'wav']);
   rows.push([['s1.wav','s2.wav'],`acrossfade=${overlap}d=0.2:c1=${c1}:c2=${c2}`,wav,'wav']);
  }
 }
 rows.push([['u8.wav','b.wav'],'acrossfade=ns=2000',['-c:a','pcm_u8',...wav],'wav',['-cpuflags','0']]);
 // Gains summing above one on aligned full-scale tones: s16 stores keep the low 16 bits.
 rows.push([['loud1.wav','loud2.wav'],'acrossfade=ns=4000:c1=nofade:c2=nofade',wav,'wav'],[['loud1.wav','loud2.wav'],'acrossfade=ns=4000:c1=ipar:c2=ipar',['-c:a','pcm_s16le','-f','framemd5'],'md5']);
 rows.push([['a.wav','i2.wav'],'acrossfade=ns=2000',wav,'wav']);
 rows.push([['a.wav','short.wav'],'acrossfade=ns=4000',wav,'wav'],[['short.wav','b.wav'],'acrossfade=ns=4000',md5,'md5'],[['a.wav','short.wav'],'acrossfade=ns=4000:o=0',md5,'md5'],[['short.wav','b.wav'],'acrossfade=ns=4000:o=0',wav,'wav']);
 rows.push([['a.wav','b.wav'],'acrossfade=ns=30000',wav,'wav'],[['a.wav','b.wav'],'acrossfade=d=5',md5,'md5'],[['a.wav','b.wav'],'acrossfade=d=5:o=0',wav,'wav']);
 rows.push([['a.wav','b.wav','c.wav'],'acrossfade=inputs=3:ns=2000',wav,'wav'],[['a.wav','b.wav','c.wav'],'acrossfade=n=3:d=0.1:c1=squ:c2=ipar',md5,'md5'],[['a.wav','b.wav','c.wav'],'acrossfade=n=3:ns=2500:o=0',wav,'wav'],[['a.wav','short.wav','c.wav'],'acrossfade=n=3:ns=2000',md5,'md5']);
 rows.push([['a.wav'],'acrossfade=inputs=1',wav,'wav']);
 rows.push([['a.flac','b.flac'],'acrossfade=ns=3000:c1=par:c2=squ',wav,'wav'],[['a.wav','b.flac'],'acrossfade=d=0.2',md5,'md5'],[['a.wav',['-f','s16le','-ar','16000','-ac','1','b.raw']],'acrossfade=ns=2500',wav,'wav']);
 rows.push([['a.wav','b.wav'],'[0][1]acrossfade=ns=2000[out]',['-map','[out]',...wav],'wav'],[['a.wav','b.wav'],'[1][0]acrossfade=ns=2000[x]',['-map','[x]',...wav],'wav']);
 for(const output of [['-f','s16le'],['-c:a','pcm_f32le','-f','wav'],['-f','framecrc'],['-c:a','pcm_s24le','-f','wav']])rows.push([['a.wav','b.wav'],'acrossfade=ns=2000:c1=cub',output,'out']);
 rows.push([['a.wav','b.wav'],'[0]asplit[p][q];[p][q]acrossfade=ns=500',wav,'wav']);
 expect(await all(rows)).toBe(4*2*5+2+2+4+3+4+1+3+2+4+1);
},900000);
it('matches Native framemd5 rows through the programmatic graph API',async()=>{
 const graph=compileAudioFilterComplex('acrossfade=ns=3000:c1=squ:c2=ipar');
 const read=(name:string,format:AudioGraphSampleFormat)=>{const bytes=readFileSync(join(root,name)),data=bytes.subarray(44);const frames:AudioGraphFrame[]=[];const unit=format==='s16'?2:4;for(let at=0,pts=0n;at<data.length;at+=1024*unit){const chunk=data.slice(at,Math.min(data.length,at+1024*unit));frames.push({format,channels:1,sampleRate:16000,samples:chunk.length/unit,planes:[chunk],pts});pts+=BigInt(chunk.length/unit);}return frames;};
 const inputs=[read('a.wav','s16'),read('b.wav','s16')];
 const plan=graph.plan(inputs.map(()=>({format:'s16' as const,sampleRate:16000,layout:{channels:1,mask:4n}})),[{format:'s16'}]);
 expect(plan.outputs[0]).toMatchObject({format:'s16',sampleRate:16000});
 const frames:AudioGraphFrame[]=[];
 await plan.run(inputs.map(list=>{let i=0;return {async next(){return list[i++]??null;}};}),(_output,frame)=>{if(frame)frames.push(frame);},{maxFrameBytes:1<<20,maxResidentBytes:1<<24,maxSteps:1<<20});
 const expected=execFileSync(native,['-v','error','-i',join(root,'a.wav'),'-i',join(root,'b.wav'),'-filter_complex','acrossfade=ns=3000:c1=squ:c2=ipar','-f','framemd5','-']).toString().split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',').map(part=>part.trim()));
 const {createHash}=await import('node:crypto');
 const actual=frames.map(frame=>[String(frame.pts),String(frame.planes[0]!.length),createHash('md5').update(frame.planes[0]!).digest('hex')]);
 expect(actual.map(row=>row.join(' '))).toEqual(expected.map(row=>[row[2],row[4],row[5]].join(' ')));
},120000);
it('refuses mismatched rates and layouts, libm curves, unimplemented syntax and out-of-range options before creating any output',async()=>{
 const refuse=async(label:string,inputs:readonly string[],graph:string,message:RegExp,nativeStatus:number|null,globals:readonly string[]=[],output:readonly string[]=[])=>{
  const out=`/refused-${index++}.wav`,result=await frontend.exec(['-y',...globals,...inputs.flatMap(name=>['-i','/'+name]),'-filter_complex',graph,...output,out]);
  expect(result.exitCode,label).not.toBe(0);expect(result.diagnostics.map(entry=>entry.message).join('\n'),label).toMatch(message);
  expect(existsSync(join(root,out.slice(1))),label).toBe(false);
  const status=spawnSync(native,['-v','error','-y',...globals,...inputs.flatMap(name=>['-i',join(root,name)]),'-filter_complex',graph,...output,join(root,`native-refused-${index}.wav`)]).status;
  if(nativeStatus===null)expect(status,label).not.toBe(0);else expect(status,label).toBe(nativeStatus);
 };
 // Native inserts aresample for these and runs; the candidate refuses before output.
 await refuse('rate mismatch',['a.wav','r48.wav'],'acrossfade',/different sample rates.*aresample/,0);
 await refuse('layout mismatch',['a.wav','s2.wav'],'acrossfade',/different channel layouts.*remix/,0);
 for(const curve of ['qsin','esin','hsin','log','cbr','exp','iqsin','ihsin','dese','losi','sinc','isinc','quatr','qsin2','hsin2'])await refuse(`curve ${curve}`,['a.wav','b.wav'],`acrossfade=c2=${curve}`,new RegExp(`acrossfade curve ${curve} requires unimplemented libm functions`),0);
 await refuse('numeric libm curve',['a.wav','b.wav'],'acrossfade=c1=1',/acrossfade curve qsin requires unimplemented libm functions/,0);
 await refuse('expression',['a.wav','b.wav'],'acrossfade=ns=1000+1',/Only integer constants/,0);
 await refuse('duration rounding to zero',['a.wav','b.wav'],'acrossfade=d=10us',/rounds to zero samples at 16000 Hz/,null);
 await refuse('s32 overflow',['iloud1.wav','iloud2.wav'],'acrossfade=ns=3040:c1=nofade:c2=nofade',/outside the int32 range/,0,[],['-c:a','pcm_s32le']);
 // Native rejects these too.
 await refuse('nb_samples range',['a.wav','b.wav'],'acrossfade=ns=0',/out of range/,222);
 await refuse('nb_samples maximum',['a.wav','b.wav'],'acrossfade=ns=214748365',/out of range/,222);
 await refuse('duration range',['a.wav','b.wav'],'acrossfade=d=61',/out of range/,222);
 await refuse('curve range',['a.wav','b.wav'],'acrossfade=c1=23',/out of range/,222);
 await refuse('unknown curve',['a.wav','b.wav'],'acrossfade=c1=foo',/Only integer constants/,234);
 await refuse('overlap bool',['a.wav','b.wav'],'acrossfade=o=maybe',/boolean/,234);
 await refuse('unknown option',['a.wav','b.wav'],'acrossfade=foo=1',/not found/,8);
 await refuse('timeline',['a.wav','b.wav'],'acrossfade=enable=1',/timeline/,null);
 await refuse('unconnected input',['a.wav'],'acrossfade',/.+/,null);
},300000);
