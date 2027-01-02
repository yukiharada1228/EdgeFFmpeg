import {afterAll,beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {compileAudioFilterComplex} from '@edge-ffmpeg/avfilter';
import type {AudioGraphFrame} from '@edge-ffmpeg/avfilter';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
// sidechaincompress and sidechaingate (packages/avfilter/src/audio-graph/sidechain.ts) and asendcmd runtime commands
// (asendcmd.ts) through the -filter_complex CLI path and the programmatic graph API against the pinned Native build.
// Native delivers frames of separate input files to the filter thread in thread arrival order, and both filters consume
// whatever is queued, so byte-exact rows feed both pads from one input file: asplit branches, join-extracted channels of a
// voice+kick stereo file, amix/amerge/acrossfade compositions (acrossfade also makes the sidechain or the main input longer,
// so either pad can reach EOF first). Two-file rows check every Native run against Edge over Native's length.
const native=resolve('.build/reference/ffmpeg'),module=new WebAssembly.Module(readFileSync('.build/codecs/flac/edge-flac.wasm'));
/** Speech-like bursts: tones at varying levels separated by silence, concatenated by the pinned build. */
const bursts=(rate:number,segments:readonly (readonly [number,number,number])[],extra='')=>[...segments.flatMap(([frequency,level,duration])=>['-f','lavfi','-i',frequency?`sine=f=${frequency}:r=${rate}:d=${duration},volume=${level}`:`anullsrc=r=${rate}:cl=mono:d=${duration}`]),'-filter_complex',`${segments.map((_,index)=>`[${index}]`).join('')}concat=n=${segments.length}:v=0:a=1${extra}`];
const voice16=[[440,0.9,0.25],[0,0,0.1],[523,0.3,0.3],[0,0,0.15],[660,0.05,0.25],[330,0.7,0.2],[0,0,0.1],[587,0.15,0.3]] as const;
const kick16=[[60,0.95,0.08],[0,0,0.3],[60,0.6,0.08],[0,0,0.22],[60,0.9,0.1],[0,0,0.4],[55,0.8,0.12],[0,0,0.35]] as const;
const fixtures:readonly (readonly [string,readonly string[]])[]=[
 ['voice.wav',[...bursts(16000,voice16),'-c:a','pcm_s16le']],
 ['kick.wav',[...bursts(16000,kick16),'-c:a','pcm_s16le']],
 ['noise.wav',['-f','lavfi','-i','anoisesrc=r=16000:d=1.4:seed=11:a=0.6:c=pink','-c:a','pcm_s16le']],
 ['music44.wav',['-f','lavfi','-i','anoisesrc=r=44100:d=0.9:seed=5:a=0.4','-f','lavfi','-i','sine=f=220:r=44100:d=0.9','-filter_complex','[0][1]amerge','-c:a','pcm_f64le']],
 ['short.wav',['-f','lavfi','-i','sine=f=700:r=16000:d=0.55','-c:a','pcm_s16le']]
];
let root='',frontend:FFmpeg;let index=0;
beforeAll(async()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-sidechain-'));
 for(const [name,args]of fixtures)execFileSync(native,['-v','error','-y',...args,'-bitexact',join(root,name)]);
 const at=(name:string)=>join(root,name);
 // voice (FL) + kick (FR) in one file, and its f32/f64 renditions; a voice + kick + noise 3.0 file for wider layouts.
 execFileSync(native,['-v','error','-y','-i',at('voice.wav'),'-i',at('kick.wav'),'-filter_complex','[0][1]amerge','-c:a','pcm_s16le','-bitexact',at('vk.wav')]);
 execFileSync(native,['-v','error','-y','-i',at('vk.wav'),'-c:a','pcm_f32le','-bitexact',at('vk-flt.wav')]);
 execFileSync(native,['-v','error','-y','-i',at('vk.wav'),'-c:a','pcm_f64le','-bitexact',at('vk-dbl.wav')]);
 execFileSync(native,['-v','error','-y','-i',at('voice.wav'),'-i',at('kick.wav'),'-i',at('noise.wav'),'-filter_complex','[0][1][2]amerge=inputs=3','-c:a','pcm_s16le','-bitexact',at('vkn.wav')]);
 execFileSync(native,['-v','error','-y','-i',at('vk.wav'),'-bitexact',at('vk.flac')]);
 execFileSync(native,['-v','error','-y','-i',at('vk.wav'),'-f','s16le',at('vk.raw')]);
 const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
 frontend=new FFmpeg({filesystem,backend:createMediaBackend({flac:{module}}),budget:{maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:60000}});
},60000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
type Input=string|readonly string[];
const inputArgs=(inputs:readonly Input[],at:(name:string)=>string)=>inputs.flatMap(input=>typeof input==='string'?['-i',at(input)]:[...input.slice(0,-1),'-i',at(input.at(-1)!)]);
/** Runs one command through Native and Edge, writing each to a file, and compares the outputs byte for byte. */
async function compare(inputs:readonly Input[],graph:string,output:readonly string[],ext:string,globals:readonly string[]=[]):Promise<string|null>{
 const id=index++,label=`${JSON.stringify(inputs)} ${graph} ${output.join(' ')}`;
 const nativeStatus=spawnSync(native,['-v','error','-y',...globals,...inputArgs(inputs,name=>join(root,name)),'-filter_complex',graph,...output,'-bitexact',join(root,`native-${id}.${ext}`)],{encoding:'utf8'});
 if(nativeStatus.status!==0)return `${label}: native failed ${nativeStatus.stderr}`;
 const result=await frontend.exec(['-y',...globals,...inputArgs(inputs,name=>'/'+name),'-filter_complex',graph,...output,'-bitexact',`/edge-${id}.${ext}`]);
 if(result.exitCode!==0)return `${label}: ${JSON.stringify(result.diagnostics)}`;
 const expected=readFileSync(join(root,`native-${id}.${ext}`)),actual=readFileSync(join(root,`edge-${id}.${ext}`));
 return actual.equals(expected)?null:`${label}: output differs (${expected.length} vs ${actual.length} bytes)`;
}
type Row=readonly [readonly Input[],string,readonly string[],string,(readonly string[])?];
async function all(rows:readonly Row[]):Promise<number>{
 const failures:string[]=[];
 for(const [inputs,graph,output,ext,globals]of rows){const failure=await compare(inputs,graph,output,ext,globals??[]);if(failure)failures.push(failure);}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 return rows.length;
}
const md5=['-c:a','pcm_f64le','-f','framemd5'],wav16=['-c:a','pcm_s16le','-f','wav'],scalar=['-cpuflags','0'];
/** voice and kick as mono graph branches of vk*.wav: join extracts one channel of an asplit branch. */
const split=(main:string,sidechain:string,filter:string)=>`[0]asplit[a][b];[a]join=inputs=1:channel_layout=mono:map=${main}-FC[m];[b]join=inputs=1:channel_layout=mono:map=${sidechain}-FC[s];[m][s]${filter}`;
const compressOptions=['sidechaincompress','sidechaincompress=threshold=0.02:ratio=6','sidechaincompress=threshold=0.05:ratio=20:attack=0.01:release=9000','sidechaincompress=threshold=0.001:ratio=4:attack=2000:release=0.01',
 'sidechaincompress=threshold=0.1:makeup=4:knee=8','sidechaincompress=threshold=0.1:knee=1','sidechaincompress=mode=upward:threshold=0.3:ratio=3','sidechaincompress=mode=1:threshold=0.5:knee=1:detection=peak',
 'sidechaincompress=detection=peak:threshold=0.03:ratio=10','sidechaincompress=link=maximum:threshold=0.04','sidechaincompress=level_in=2:level_sc=8:threshold=0.2','sidechaincompress=level_in=0.015625:level_sc=64:threshold=0.5',
 'sidechaincompress=mix=0.5:threshold=0.02:ratio=8','sidechaincompress=mix=0:threshold=0.02','sidechaincompress=threshold=1:ratio=20','sidechaincompress=threshold=0.000976563:ratio=20:makeup=64',
 'sidechaincompress=1.5:upward:0.2:5:3:120:2:4:maximum:rms:0.5:0.7','sidechaincompress=1:downward:0.01:9:1:80'];
const gateOptions=['sidechaingate','sidechaingate=threshold=0.2:range=0.01','sidechaingate=threshold=0.05:ratio=9000:attack=0.01:release=9000','sidechaingate=threshold=0.3:range=0:attack=9000:release=0.01',
 'sidechaingate=threshold=0.1:makeup=4:knee=8','sidechaingate=threshold=0.1:knee=1','sidechaingate=mode=upward:threshold=0.2:ratio=3','sidechaingate=mode=1:threshold=0.5:knee=1:detection=peak',
 'sidechaingate=detection=peak:threshold=0.15:range=0.2','sidechaingate=link=maximum:threshold=0.25','sidechaingate=level_in=2:level_sc=8:threshold=0.6','sidechaingate=level_in=0.015625:level_sc=64:threshold=0.9',
 'sidechaingate=threshold=0:range=0.5','sidechaingate=threshold=1:range=1','sidechaingate=range=0.001:ratio=20:threshold=0.08','sidechaingate=2:upward:0.3:0.2:4:5:100:1.5:2:peak:maximum:0.5'];
it('matches Native for every sidechaincompress and sidechaingate option on voice ducked by a kick, as f64 framemd5 and scalar s16 WAV',async()=>{
 const rows:Row[]=[];
 for(const filter of [...compressOptions,...gateOptions]){
  rows.push([['vk.wav'],split('0.0','0.1',filter),md5,'md5']);
  rows.push([['vk.wav'],split('0.1','0.0',filter),wav16,'wav',scalar]);
 }
 expect(await all(rows)).toBe(2*(compressOptions.length+gateOptions.length));
},900000);
it('matches Native with differing channel counts, asplit/amix/amerge-fed sidechains, either pad ending first, and s16/f32/f64/FLAC/raw inputs',async()=>{
 const rows:Row[]=[];
 for(const filter of ['sidechaincompress=threshold=0.03:ratio=5','sidechaingate=threshold=0.2:range=0.02','sidechaincompress=link=maximum:detection=peak:threshold=0.05','sidechaingate=link=maximum:mode=upward:threshold=0.3']){
  // Stereo main with a mono or 3.0 sidechain, mono main with a stereo sidechain.
  rows.push([['vk.wav'],`[0]asplit[a][b];[b]join=inputs=1:channel_layout=mono:map=0.1-FC[s];[a][s]${filter}`,md5,'md5']);
  rows.push([['vk.wav'],`[0]asplit[a][b];[a]join=inputs=1:channel_layout=mono:map=0.0-FC[m];[m][b]${filter}`,md5,'md5']);
  rows.push([['vkn.wav'],`[0]asplit[a][b];[a]join=inputs=1:channel_layout=mono:map=0.0-FC[m];[m][b]${filter}`,md5,'md5']);
  rows.push([['vkn.wav'],`[0]asplit[a][b];[b]join=inputs=1:channel_layout=stereo:map=0.1-FL|0.2-FR[s];[a][s]${filter}`,wav16,'wav',scalar]);
  // The sidechain is the main signal itself (asplit), an amix of voice and kick, or a stereo amerge of them.
  rows.push([['voice.wav'],`[0]asplit[a][b];[a][b]${filter}`,md5,'md5']);
  rows.push([['vk.wav'],`[0]asplit=3[a][b][c];[a]join=inputs=1:channel_layout=mono:map=0.0-FC[m];[b]join=inputs=1:channel_layout=mono:map=0.0-FC[v];[c]join=inputs=1:channel_layout=mono:map=0.1-FC[k];[v][k]amix=weights=0.3 1[s];[m][s]${filter}`,md5,'md5']);
  rows.push([['vk.wav'],`[0]asplit=3[a][b][c];[a]join=inputs=1:channel_layout=mono:map=0.0-FC[m];[b]join=inputs=1:channel_layout=mono:map=0.0-FC[v];[c]join=inputs=1:channel_layout=mono:map=0.1-FC[k];[k][v]amerge[s];[m][s]${filter}`,md5,'md5']);
  // acrossfade makes the sidechain (main reaches EOF first) or the main input (the sidechain reaches EOF first) longer.
  rows.push([['vk.wav'],`[0]asplit=3[a][b][c];[a]join=inputs=1:channel_layout=mono:map=0.0-FC[m];[b][c]acrossfade=ns=4000:o=0[s];[m][s]${filter}`,md5,'md5']);
  rows.push([['vk.wav'],`[0]asplit=3[a][b][c];[a][b]acrossfade=ns=3000[m];[c]join=inputs=1:channel_layout=mono:map=0.1-FC[s];[m][s]${filter}`,md5,'md5']);
  // Input sample formats (auto-inserted conversion to dbl), FLAC and raw PCM input, a 44.1 kHz f64 stereo file.
  rows.push([['vk-flt.wav'],split('0.0','0.1',filter),['-c:a','pcm_f32le','-f','framemd5'],'md5']);
  rows.push([['vk-dbl.wav'],split('0.0','0.1',filter),md5,'md5',scalar]);
  rows.push([['vk.flac'],split('0.0','0.1',filter),wav16,'wav',scalar]);
  rows.push([[['-f','s16le','-ar','16000','-ac','2','vk.raw']],split('0.0','0.1',filter),md5,'md5']);
  rows.push([['music44.wav'],`[0]asplit[a][b];[b]join=inputs=1:channel_layout=mono:map=0.1-FC[s];[a][s]${filter}`,['-c:a','pcm_f64le','-f','wav'],'wav',scalar]);
  // Packed s16/f32/f64 stereo straight into both pads, and a 4-channel amerge sidechain (no planar join in between).
  for(const file of ['vk.wav','vk-flt.wav','vk-dbl.wav']){
   rows.push([[file],`[0]asplit[a][b];[a][b]${filter}`,md5,'md5']);
   rows.push([[file],`[0]asplit=3[a][b][c];[b][c]amerge[s];[a][s]${filter}`,md5,'md5']);
  }
 }
 // Labelled output, several outputs, and a sidechain filter feeding another one.
 rows.push([['vk.wav'],`${split('0.0','0.1','sidechaincompress=threshold=0.02')}[out]`,['-map','[out]',...md5],'md5']);
 for(const output of [['-f','f64le'],['-c:a','pcm_f32le','-f','wav'],['-f','framecrc'],['-c:a','pcm_s32le','-f','wav']])rows.push([['vk.wav'],split('0.0','0.1','sidechaingate=threshold=0.3'),output,'out',scalar]);
 rows.push([['vk.wav'],`[0]asplit=3[a][b][c];[a]join=inputs=1:channel_layout=mono:map=0.0-FC[m];[b]join=inputs=1:channel_layout=mono:map=0.1-FC[k];[c]join=inputs=1:channel_layout=mono:map=0.1-FC[k2];[m][k]sidechaincompress=threshold=0.02:ratio=4[d];[d][k2]sidechaingate=threshold=0.1`,md5,'md5']);
 expect(await all(rows)).toBe(4*(14+6)+1+4+1);
},900000);
it('applies asendcmd runtime commands like Native: compressor options re-run config_output, gate options keep agate_config_input values',async()=>{
 const rows:Row[]=[];
 const compress=(commands:string,filter='sidechaincompress=threshold=0.05:ratio=3')=>split('0.0','0.1',`${filter}`).replace('[a]join',`[a]asendcmd=c='${commands}',join`);
 for(const commands of ['0.3 sidechaincompress threshold 0.01','0.3 sidechaincompress ratio 20;0.9 sidechaincompress ratio 1.5','0.2-0.8 [enter] sidechaincompress mix 0.4, [leave] sidechaincompress mix 1',
  '0.5 sidechaincompress attack 0.01,sidechaincompress release 5000','0.4 sidechaincompress mode upward;1.0 sidechaincompress mode 0','0.25 sidechaincompress detection peak, sidechaincompress link maximum',
  '0.1 sidechaincompress knee 8;0.6 sidechaincompress knee 1','0.3 sidechaincompress makeup 8, sidechaincompress level_in 0.5, sidechaincompress level_sc 16','0.3 all threshold 0.2',
  '0.3 Parsed_sidechaincompress_4 threshold 0.2','0.3 sidechaincompress threshold 2','0.3 sidechaincompress threshold','0.3 sidechaincompress ratio 0.5, sidechaincompress makeup 3',
  '0.3 sidechaincompress nosuch 1;0.5 sidechaincompress ping','0.3 sidechaincompress enable 0','0.2 sidechaincompress threshold 0.01;0.2 sidechaincompress ratio 9;0.2-0.6 [leave] sidechaincompress threshold 0.5',
  '# comment\n0.3 sidechaincompress upward 1;0.4 [enter+leave] sidechaincompress mix 0.2'])
  rows.push([['vk.wav'],compress(commands),md5,'md5']);
 // An instance name, a command placed after the filter, and the commanded filter in the sidechain branch.
 rows.push([['vk.wav'],split('0.0','0.1','sidechaincompress@duck=threshold=0.05').replace('[a]join',`[a]asendcmd=c='0.3 duck ratio 12',join`),md5,'md5']);
 rows.push([['vk.wav'],`${split('0.0','0.1','sidechaincompress=threshold=0.05')},asendcmd=c='0.4 sidechaincompress threshold 0.005'`,md5,'md5']);
 rows.push([['vk.wav'],split('0.0','0.1','sidechaincompress=threshold=0.05').replace('[b]join',`[b]asendcmd=c='0.5 sidechaincompress ratio 20',join`),md5,'md5']);
 const gate=(commands:string)=>split('0.0','0.1','sidechaingate=threshold=0.2').replace('[a]join',`[a]asendcmd=c='${commands}',join`);
 for(const commands of ['0.3 sidechaingate threshold 0.9','0.3 sidechaingate range 0.5;0.7 sidechaingate range 0','0.3 sidechaingate ratio 50, sidechaingate makeup 3','0.4 sidechaingate attack 0.01, sidechaingate release 0.01',
  '0.3 sidechaingate detection peak','0.3 sidechaingate mode upward','0.3 sidechaingate knee 1, sidechaingate link maximum','0.2-0.7 [enter] sidechaingate level_in 3, [leave] sidechaingate level_sc 0.1','0.3 all range 0.3','0.3 sidechaingate range 2'])
  rows.push([['vk.wav'],gate(commands),md5,'md5']);
 expect(await all(rows)).toBe(17+3+10);
 // The commands change the output (they are not silently ignored).
 const run=async(graph:string)=>{const out=`/cmd-${index++}.md5`;const result=await frontend.exec(['-y','-i','/vk.wav','-filter_complex',graph,...md5,out]);expect(result.exitCode).toBe(0);return readFileSync(join(root,out.slice(1)));};
 expect((await run(compress('0.3 sidechaincompress threshold 0.01'))).equals(await run(split('0.0','0.1','sidechaincompress=threshold=0.05:ratio=3')))).toBe(false);
 expect((await run(gate('0.3 sidechaingate range 0.5'))).equals(await run(split('0.0','0.1','sidechaingate=threshold=0.2')))).toBe(false);
},900000);
it('matches Native framemd5 rows through the programmatic graph API',async()=>{
 const graphText=split('0.0','0.1','sidechaincompress=threshold=0.03:ratio=6:attack=3');
 const graph=compileAudioFilterComplex(graphText);
 const bytes=readFileSync(join(root,'vk.wav')).subarray(44),frames:AudioGraphFrame[]=[];
 for(let at=0,pts=0n;at<bytes.length;at+=1024*4){const chunk=bytes.slice(at,Math.min(bytes.length,at+1024*4));frames.push({format:'s16',channels:2,sampleRate:16000,samples:chunk.length/4,planes:[chunk],pts});pts+=BigInt(chunk.length/4);}
 const plan=graph.plan([{format:'s16',sampleRate:16000,layout:{channels:2,mask:3n}}],[{format:'dbl'}]);
 expect(plan.outputs[0]).toMatchObject({format:'dbl',sampleRate:16000,layoutName:'mono'});
 const output:AudioGraphFrame[]=[];let i=0;
 await plan.run([{async next(){return frames[i++]??null;}}],(_pad,frame)=>{if(frame)output.push(frame);},{maxFrameBytes:1<<20,maxResidentBytes:1<<24,maxSteps:1<<20});
 const expected=execFileSync(native,['-v','error','-i',join(root,'vk.wav'),'-filter_complex',graphText,...md5,'-']).toString().split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',').map(part=>part.trim()));
 expect(output.map(frame=>[String(frame.pts),String(frame.planes[0]!.length),createHash('md5').update(frame.planes[0]!).digest('hex')].join(' '))).toEqual(expected.map(row=>[row[2],row[4],row[5]].join(' ')));
},120000);
it('matches every Native run over its length when the two pads come from separate files (arrival-order dependent tails)',async()=>{
 // Native's filter thread sees the two demuxers' frames in arrival order, and the filters drop FIFO samples the other pad never
 // matched once either pad reaches EOF, so Native's output length varies between runs (compat/known-differences/
 // sidechain-arrival-order.json). Edge requests like choose_input and processes min(main, sidechain) samples.
 const cases:readonly (readonly [string,string,string])[]=[['voice.wav','kick.wav','sidechaincompress=threshold=0.02:ratio=8'],['voice.wav','short.wav','sidechaingate=threshold=0.2'],['short.wav','noise.wav','sidechaincompress'],['vk.wav','noise.wav','sidechaingate=link=maximum']];
 for(const [main,sidechain,filter]of cases){
  const out=`/two-${index++}.raw`,result=await frontend.exec(['-y','-i','/'+main,'-i','/'+sidechain,'-filter_complex',filter,'-f','f64le',out]);
  expect(result.exitCode,filter).toBe(0);
  const actual=readFileSync(join(root,out.slice(1))),channels=main==='vk.wav'?2:1;
  const lengths=[main,sidechain].map(name=>{const data=readFileSync(join(root,name));return (data.length-44)/2/(name==='vk.wav'?2:1);});
  expect(actual.length,filter).toBe(Math.min(...lengths)*channels*8);
  for(let run=0;run<6;run++){
   const expected=execFileSync(native,['-v','error','-i',join(root,main),'-i',join(root,sidechain),'-filter_complex',filter,'-f','f64le','-']);
   expect(expected.length<=actual.length,filter).toBe(true);
   expect(actual.subarray(0,expected.length).equals(expected),filter).toBe(true);
  }
 }
},300000);
it('refuses unsupported forms and matches Native option errors before creating any output',async()=>{
 const refuse=async(label:string,inputs:readonly string[],graph:string,message:RegExp,nativeStatus:number|null,globals:readonly string[]=[],output:readonly string[]=[])=>{
  const out=`/refused-${index++}.wav`,result=await frontend.exec(['-y',...globals,...inputs.flatMap(name=>['-i','/'+name]),'-filter_complex',graph,...output,out]);
  expect(result.exitCode,label).not.toBe(0);expect(result.diagnostics.map(entry=>entry.message).join('\n'),label).toMatch(message);
  expect(existsSync(join(root,out.slice(1))),label).toBe(false);
  const status=spawnSync(native,['-v','error','-y',...globals,...inputs.flatMap(name=>['-i',join(root,name)]),'-filter_complex',graph,...output,join(root,`native-refused-${index}.wav`)]).status;
  if(nativeStatus===null)expect(status,label).not.toBe(0);else expect(status,label).toBe(nativeStatus);
 };
 const s=(filter:string)=>`[0]asplit[a][b];[a][b]${filter}`;
 // Native runs these; Edge refuses them before output.
 await refuse('rate mismatch',['voice.wav','music44.wav'],'sidechaincompress',/different sample rates.*aresample/,0,[],['-c:a','pcm_f64le']);
 await refuse('expression',['voice.wav'],s('sidechaincompress=threshold=0.1+0.1'),/Only plain decimal sidechaincompress threshold/,0,[],['-c:a','pcm_f64le']);
 await refuse('dB suffix',['voice.wav'],s('sidechaingate=threshold=-20dB'),/Only plain decimal sidechaingate threshold/,0,[],['-c:a','pcm_f64le']);
 await refuse('constant',['voice.wav'],s('sidechaincompress=ratio=max'),/Only plain decimal sidechaincompress ratio/,0,[],['-c:a','pcm_f64le']);
 await refuse('quoting',['voice.wav'],s("sidechaincompress=threshold=\\'0.1\\'"),/Quoted or escaped sidechaincompress options/,0,[],['-c:a','pcm_f64le']);
 await refuse('gate timeline',['voice.wav'],s('sidechaingate=enable=1'),/timeline enable is not implemented/,0,[],['-c:a','pcm_f64le']);
 await refuse('upward gate threshold 0',['voice.wav'],s('sidechaingate=mode=upward:threshold=0'),/NaN gain/,0,[],['-c:a','pcm_f64le']);
 await refuse('command expression',['voice.wav'],`[0]asplit[a][b];[a]asendcmd=c='0.2 sidechaincompress threshold 0.1*2'[m];[m][b]sidechaincompress`,/Only plain decimal/,0,[],['-c:a','pcm_f64le']);
 await refuse('expr flag',['voice.wav'],`[0]asplit[a][b];[a]asendcmd=c='0.2 [expr] sidechaincompress threshold T'[m];[m][b]sidechaincompress`,/\[expr\] commands are not implemented/,0,[],['-c:a','pcm_f64le']);
 await refuse('gate enable command',['voice.wav'],`[0]asplit[a][b];[a]asendcmd=c='0.2 sidechaingate enable 0'[m];[m][b]sidechaingate`,/timeline enable commands/,0,[],['-c:a','pcm_f64le']);
 await refuse('amix command',['voice.wav'],`[0]asplit=3[a][b][c];[b][c]amix[s];[a]asendcmd=c='0.2 all normalize 0'[m];[m][s]sidechaincompress`,/amix runtime commands/,0,[],['-c:a','pcm_f64le']);
 await refuse('command file',['voice.wav'],`[0]asplit[a][b];[a]asendcmd=f=cmds.txt[m];[m][b]sidechaincompress`,/command files are not implemented/,null,[],['-c:a','pcm_f64le']);
 await refuse('float to s16 without -cpuflags 0',['voice.wav'],s('sidechaincompress'),/-cpuflags 0/,0);
 // Native rejects these too.
 await refuse('threshold range',['voice.wav'],s('sidechaincompress=threshold=0.0009'),/out of range/,222);
 await refuse('ratio range',['voice.wav'],s('sidechaincompress=ratio=21'),/out of range/,222);
 await refuse('gate ratio range',['voice.wav'],s('sidechaingate=ratio=9001'),/out of range/,222);
 await refuse('mode range',['voice.wav'],s('sidechaingate=mode=2'),/out of range/,222);
 await refuse('unknown option',['voice.wav'],s('sidechaincompress=range=0.1'),/Unsupported sidechaincompress option/,null);
 await refuse('too many positionals',['voice.wav'],s('sidechaingate=1:0:0.1:0.1:2:20:250:1:2:1:0:1:9'),/option name near/,null);
 await refuse('compress timeline',['voice.wav'],s('sidechaincompress=enable=1'),/timeline enable is not implemented/,176,[],['-c:a','pcm_f64le']);
 await refuse('unconnected sidechain',['voice.wav'],'sidechaincompress',/.+/,null);
 await refuse('no commands',['voice.wav'],`[0]asplit[a][b];[a]asendcmd=c=[m];[m][b]sidechaincompress`,/No commands were specified/,234,[],['-c:a','pcm_f64le']);
 await refuse('commands and file',['voice.wav'],`[0]asplit[a][b];[a]asendcmd=c=0 all ping:f=x[m];[m][b]sidechaincompress`,/One and only one/,234,[],['-c:a','pcm_f64le']);
 await refuse('bad flag',['voice.wav'],`[0]asplit[a][b];[a]asendcmd=c='0 [foo] all ping'[m];[m][b]sidechaincompress`,/Unknown flag/,234,[],['-c:a','pcm_f64le']);
 await refuse('missing command',['voice.wav'],`[0]asplit[a][b];[a]asendcmd=c='0 sidechaincompress'[m];[m][b]sidechaincompress`,/No command specified/,234,[],['-c:a','pcm_f64le']);
 await refuse('bad interval',['voice.wav'],`[0]asplit[a][b];[a]asendcmd=c='2-1 all ping'[m];[m][b]sidechaincompress`,/cannot be lesser than start time/,234,[],['-c:a','pcm_f64le']);
 await refuse('bad time',['voice.wav'],`[0]asplit[a][b];[a]asendcmd=c='x all ping'[m];[m][b]sidechaincompress`,/Invalid start time/,234,[],['-c:a','pcm_f64le']);
 // A simple filtergraph cannot host a two-input filter.
 const out='/refused-linear.wav',result=await frontend.exec(['-y','-i','/voice.wav','-af','sidechaincompress',out]);
 expect(result.exitCode).not.toBe(0);expect(result.diagnostics.map(entry=>entry.message).join('\n')).toMatch(/main and a sidechain input.*-filter_complex/);
 expect(existsSync(join(root,out.slice(1)))).toBe(false);
 expect(spawnSync(native,['-v','error','-y','-i',join(root,'voice.wav'),'-af','sidechaincompress',join(root,'native-linear.wav')]).status).toBe(234);
},300000);
