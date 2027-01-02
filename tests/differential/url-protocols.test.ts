import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend,DATA_URI_MAX_BYTES} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';

// The data:, md5:, concat: and subfile URL protocols (libavformat/data_uri.c, md5proto.c, concat.c, subfile.c) over the
// virtual filesystem: decoded, remuxed and digest output byte-identical to the pinned Native reference for WAV, MP3 and
// MP4 inputs read through each protocol, md5: digest text identical for every seek-independent muxer, Native's open
// failures with the same log lines and statuses, on the media backend API, the timed video backend and the Node CLI
// launcher; refusals before any output for the shapes that are not ported.
const native=resolve('.build/reference/ffmpeg');
let root='';
let commands=0,failures=0,refusals=0;
/** Native file name -> itself; Edge file name -> absolute virtual path. */
type Path=(name:string)=>string;
const N:Path=name=>name,E:Path=name=>'/'+name;
beforeAll(()=>{
 pinnedReference();root=mkdtempSync(join(tmpdir(),'edgeffmpeg-protocols-'));mkdirSync(join(root,'dir'));
 const sine=(name:string,spec:string,args:readonly string[])=>generate(['-f','lavfi','-i',`sine=${spec}`,...args,name]);
 sine('a.wav','frequency=440:sample_rate=8000:duration=0.5',['-c:a','pcm_s16le']);
 sine('b.wav','frequency=660:sample_rate=8000:duration=0.3',['-c:a','pcm_s16le']);
 sine('c.wav','frequency=330:sample_rate=44100:duration=0.27',['-ac','2','-c:a','pcm_s24le']);
 sine('d.wav','frequency=550:sample_rate=22050:duration=0.2',['-ac','2','-c:a','pcm_u8']);
 sine('f.wav','frequency=770:sample_rate=16000:duration=0.1',['-ac','2','-c:a','pcm_f32le']);
 sine('big.wav','frequency=440:sample_rate=44100:duration=3',['-ac','2','-c:a','pcm_s16le']);
 // A WAV of exactly DATA_URI_MAX_BYTES bytes and one two bytes longer (44-byte -bitexact header, 16-bit mono samples).
 generate(['-f','lavfi','-i','sine=frequency=440:sample_rate=8000','-af',`atrim=end_sample=${(DATA_URI_MAX_BYTES-44)/2}`,'-c:a','pcm_s16le','-bitexact','edge.wav']);
 generate(['-f','lavfi','-i','sine=frequency=440:sample_rate=8000','-af',`atrim=end_sample=${(DATA_URI_MAX_BYTES-44)/2+1}`,'-c:a','pcm_s16le','-bitexact','over.wav']);
 sine('m.mp4','frequency=440:sample_rate=44100:duration=0.5',['-c:a','aac']);
 sine('fast.mp4','frequency=523:sample_rate=48000:duration=0.4',['-ac','2','-c:a','aac','-movflags','+faststart']);
 sine('mid.mp4','frequency=440:sample_rate=44100:duration=3',['-c:a','aac']);
 sine('long.mp4','frequency=440:sample_rate=44100:duration=10',['-c:a','aac']);
 for(const name of readdirSync('tests/fixtures/mp3').filter(name=>name.endsWith('.mp3')))copyFileSync(join('tests/fixtures/mp3',name),join(root,name));
 generate(['-f','lavfi','-i','testsrc=size=8x6:rate=25','-frames:v','3','-pix_fmt','gray','-f','rawvideo','v1.raw']);
 generate(['-f','lavfi','-i','testsrc=size=8x6:rate=25','-frames:v','2','-pix_fmt','gray','-vf','negate','-f','rawvideo','v2.raw']);
 // pack.bin: 777 junk bytes, a.wav, an MP3, an MP4, 333 junk bytes; tail.bin ends with the MP4.
 const junk=(length:number,salt:number)=>Buffer.from(Array.from({length},(_,i)=>(i*131+salt)&255));
 writeFileSync(join(root,'pack.bin'),Buffer.concat([junk(777,1),file('a.wav'),file('s44-joint-cbr128.mp3'),file('m.mp4'),junk(333,2)]));
 writeFileSync(join(root,'tail.bin'),Buffer.concat([junk(100,3),file('b.wav'),file('fast.mp4')]));
 writeFileSync(join(root,'empty.bin'),Buffer.alloc(0));
});
afterAll(()=>{console.log(`url protocols differential: ${commands} outputs compared, ${failures} Native failures reproduced, ${refusals} refusals`);if(root)rmSync(root,{recursive:true,force:true});});
function run(args:readonly string[],level='error'){return spawnSync(native,['-hide_banner','-v',level,'-nostdin',...args],{cwd:root,encoding:'buffer',timeout:120000,maxBuffer:256*1024*1024});}
function generate(args:readonly string[]){const result=run(['-y',...args]);if(result.status!==0)throw new Error(`Native failed: ${args.join(' ')}\n${result.stderr.toString()}`);}
const file=(name:string)=>readFileSync(join(root,name));
const size=(name:string)=>file(name).length;
const offsets={a:777,mp3:777+8078};
const budget={maxResidentBytes:256*1024*1024,maxBufferBytes:1024*1024,maxPendingPackets:64,maxCpuTimeMs:120000};
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
const timed=()=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'darwin-arm64',maxEvents:256,scheduler:'producer'}});
async function edge(args:readonly string[],backend:ExecutionBackend=createMediaBackend()){const filesystem=await createNodeFileSystem({root,maxReadBytes:budget.maxBufferBytes,maxWriteBytes:budget.maxBufferBytes});return new FFmpeg({filesystem,backend,budget}).exec(args);}
function clear(...names:string[]){for(const name of names)rmSync(join(root,name),{force:true});}
const base64=(name:string)=>file(name).toString('base64');
/** Native writes <name>.native.<ext> and Edge <name>.edge.<ext> from the same argv (Edge with virtual paths). */
async function compare(name:string,args:(p:Path,out:string)=>readonly string[],options:{extension?:string;backend?:()=>ExecutionBackend}={}):Promise<void>{
 const extension=options.extension??'out',nativeFile=`${name}.native.${extension}`,edgeFile=`${name}.edge.${extension}`;
 clear(nativeFile,edgeFile);
 const reference=run(['-y',...args(N,nativeFile)]);
 expect(reference.status,`${name} native: ${reference.stderr.toString()}`).toBe(0);
 const result=await edge(['-y',...args(E,E(edgeFile))],options.backend?.());
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).toBe(0);
 expect(result.outputs,name).toEqual([E(edgeFile)]);
 const expected=file(nativeFile),actual=file(edgeFile);
 expect(actual.length,name).toBe(expected.length);expect(Buffer.compare(actual,expected),name).toBe(0);commands++;
}
/** Native fails with `status`, printing the `log` lines (context prefixes stripped) and `final`; Edge reports the same
 * lines as diagnostics, the same final message and status, and writes nothing. */
async function failsLikeNative(name:string,args:(p:Path,out:string)=>readonly string[],status:number,log:(p:Path)=>readonly string[],final:(p:Path)=>string):Promise<void>{
 const nativeFile=`${name}.native.out`,edgeFile=`${name}.edge.out`;clear(nativeFile,edgeFile);
 const reference=run(['-y',...args(N,nativeFile)]),stderr=reference.stderr.toString().split('\n').map(line=>line.replace(/^\[[^\]]+ @ 0x[0-9a-f]+\] /,''));
 expect(reference.status,`${name} native status ${stderr.join('\n')}`).toBe(status);
 const expectedLog=[...log(N),final(N)];
 expect(stderr.filter(line=>expectedLog.includes(line)),name).toEqual(expectedLog);
 expect(existsSync(join(root,nativeFile)),name).toBe(false);
 const result=await edge(['-y',...args(E,E(edgeFile))]);
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).toBe(status);
 expect(result.diagnostics.map(entry=>entry.message),name).toEqual([...log(E),final(E)]);
 expect(existsSync(join(root,edgeFile)),name).toBe(false);failures++;
}
/** Edge refuses before any output; `native` tells whether Native succeeds on the same argv. */
async function refused(name:string,args:(p:Path,out:string)=>readonly string[],pattern:RegExp,nativeStatus?:number):Promise<void>{
 const edgeFile=`${name}.edge.out`;clear(edgeFile);
 if(nativeStatus!==undefined){const nativeFile=`${name}.native.out`;clear(nativeFile);expect(run(['-y',...args(N,nativeFile)]).status,name).toBe(nativeStatus);}
 const result=await edge(['-y',...args(E,E(edgeFile))]);
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).toBe(1);
 expect(result.diagnostics.at(-1)?.code,name).toBe('unsupported-command');
 expect(result.diagnostics.at(-1)?.message,name).toMatch(pattern);
 expect(existsSync(join(root,edgeFile)),name).toBe(false);refusals++;
}
/** Outputs whose bytes Edge matches Native on plain MP4 (AAC) files. */
const mp4Outputs:readonly (readonly [string,readonly string[],string])[]=[['copy-mov',['-c','copy','-f','mov'],'mov'],['copy-adts',['-c','copy','-f','adts'],'aac'],['s16le',['-f','s16le'],'raw'],['wav',['-c:a','pcm_s16le','-f','wav'],'wav']];
const wavOutputs:readonly (readonly [string,readonly string[],string])[]=[['copy-wav',['-c','copy'],'wav'],['s16le',['-cpuflags','0','-f','s16le'],'raw'],['framecrc',['-cpuflags','0','-f','framecrc'],'crc'],['framemd5',['-cpuflags','0','-c:a','pcm_s24le','-f','framemd5'],'txt'],['wav-f32',['-cpuflags','0','-c:a','pcm_f32le','-bitexact'],'wav']];

it('reads WAV, MP3 and MP4 inputs through concat: like Native (stream copy, decoding and packet listings)',async()=>{
 const urls:readonly (readonly [string,(p:Path)=>string])[]=[
  ['single',p=>`concat:${p('a.wav')}`],['pair',p=>`concat:${p('a.wav')}|${p('b.wav')}`],['runs',p=>`concat:${p('c.wav')}||${p('a.wav')}|`],
  ['file-prefix',p=>`concat:file:${p('d.wav')}|${p('f.wav')}`],['nested-subfile',p=>`concat:subfile,,start,${offsets.a},end,${offsets.a+size('a.wav')},,:${p('pack.bin')}|${p('b.wav')}`],
  ['empty-node',p=>`concat:${p('empty.bin')}|${p('c.wav')}|${p('empty.bin')}`],['big',p=>`concat:${p('big.wav')}|${p('a.wav')}`]];
 for(const [label,url] of urls)for(const [output,args,extension] of wavOutputs)await compare(`concat-${label}-${output}`,(p,out)=>['-i',url(p),...args,out],{extension});
 const mp3s=readdirSync(root).filter(name=>/^s\d+-.*\.mp3$/.test(name)).sort();
 expect(mp3s.length).toBeGreaterThanOrEqual(25);
 // Every fixture through a one-node concat: reads it like the plain file.
 for(const mp3 of mp3s){
  await compare(`concat-one-${mp3}-copy`,(p,out)=>['-i',`concat:${p(mp3)}`,'-c','copy','-f','mp3',out],{extension:'mp3'});
  await compare(`concat-one-${mp3}-s16le`,(p,out)=>['-i',`concat:${p(mp3)}`,'-f','s16le',out],{extension:'raw'});
 }
 // Joined files Native demuxes as one stream (the second file's ID3v2/Xing frames are resynced past by the parser).
 const pairs:readonly (readonly [string,string,readonly ('copy'|'s16le')[]])[]=[
  ['s44-joint-cbr128.mp3','s44-joint-cbr128.mp3',['copy','s16le']],['s44-joint-cbr128.mp3','s44-joint-cbr128-notag.mp3',['copy','s16le']],
  ['s44-joint-cbr128-notag.mp3','s44-joint-cbr128.mp3',['copy','s16le']],['s44-joint-cbr128.mp3','s44-apetag-cbr128.mp3',['copy','s16le']],
  ['s44-click-joint-vbr0.mp3','s44-joint-vbr2.mp3',['s16le']],['s44-joint-vbr2.mp3','s44-apetag-cbr128.mp3',['s16le']],['s22-mono-vbr4.mp3','s22-mono-vbr4.mp3',['s16le']],
  ['s48-stereo-cbr192.mp3','s48-stereo-cbr192.mp3',['copy','s16le']],['s8-mono-cbr8.mp3','s8-mono-cbr8.mp3',['copy','s16le']],['s32-mono-cbr64.mp3','s32-mono-cbr64.mp3',['copy','s16le']],['s16-click-stereo-cbr32.mp3','s16-click-stereo-cbr32.mp3',['copy','s16le']]];
 for(const [first,second,outputs] of pairs)for(const output of outputs)
  await compare(`concat-two-${first}-${second}-${output}`,(p,out)=>['-i',`concat:${p(first)}|${p(second)}`,...(output==='copy'?['-c','copy','-f','mp3']:['-f','s16le']),out],{extension:output==='copy'?'mp3':'raw'});
 // Every ordered pair of a tag-rich subset: byte-identical to Native or refused by the MP3 demuxer, never different bytes.
 const sweep=['s44-joint-cbr128.mp3','s44-tags-cbr96.mp3','s44-id3v1-cbr96.mp3','s44-apetag-cbr128.mp3','s22-mono-vbr4.mp3','s8-mono-cbr8.mp3'];let identical=0,demuxerRefusals=0;
 for(const first of sweep)for(const second of sweep)for(const output of [['-c','copy','-f','mp3'],['-f','s16le']]){
  const name=`sweep-${first}-${second}-${output.length}`;clear(`${name}.native.out`,`${name}.edge.out`);
  expect(run(['-y','-i',`concat:${first}|${second}`,...output,`${name}.native.out`]).status,name).toBe(0);
  const result=await edge(['-y','-i',`concat:/${first}|/${second}`,...output,`/${name}.edge.out`]);
  if(result.exitCode!==0){expect(result.diagnostics.at(-1)?.code,name).toBe('unsupported-command');expect(existsSync(join(root,`${name}.edge.out`)),name).toBe(false);demuxerRefusals++;continue;}
  expect(Buffer.compare(file(`${name}.edge.out`),file(`${name}.native.out`)),name).toBe(0);identical++;commands++;
 }
 expect(identical+demuxerRefusals).toBe(72);expect(identical).toBeGreaterThanOrEqual(6);
 for(const mp4 of ['m.mp4','fast.mp4','long.mp4'])for(const [output,args,extension] of mp4Outputs)await compare(`concat-${mp4}-${output}`,(p,out)=>['-i',`concat:${p(mp4)}`,...args,out],{extension});
},600000);

it('reads embedded WAV, MP3 and MP4 files through subfile URL options and -start/-end like Native',async()=>{
 const a=[offsets.a,offsets.a+size('a.wav')] as const,mp3=[offsets.mp3,offsets.mp3+size('s44-joint-cbr128.mp3')] as const,mp4=[mp3[1],mp3[1]+size('m.mp4')] as const,tailMp4=100+size('b.wav');
 const cases:readonly (readonly [string,readonly string[],(p:Path)=>string,readonly (readonly [string,readonly string[],string])[]])[]=[
  ['wav-url',[],p=>`subfile,,start,${a[0]},end,${a[1]},,:${p('pack.bin')}`,[...wavOutputs]],
  ['wav-dict',['-start',String(a[0]),'-end',String(a[1])],p=>`subfile:${p('pack.bin')}`,[...wavOutputs]],
  ['wav-dict-overrides-url',['-start',String(a[0]),'-end',String(a[1])],p=>`subfile,,start,0,end,10,,:${p('pack.bin')}`,[...wavOutputs]],
  // fftools collapses repeated -start/-end into one dictionary entry per key: only the last value is ever checked.
  ['wav-dict-repeated-fixes-negative',['-start','-1','-end','-5','-start',String(a[0]),'-end',String(a[1])],p=>`subfile:${p('pack.bin')}`,[...wavOutputs]],
  ['wav-dict-repeated-zero',['-start','-1','-start','0'],p=>`subfile:${p('a.wav')}`,[...wavOutputs]],
  ['wav-repeated-key',[],p=>`subfile,,start,1,end,${a[1]},start,${a[0]},,:${p('pack.bin')}`,[...wavOutputs]],
  ['wav-signed',[],p=>`subfile,,start,+${a[0]},end,${a[1]},,:file:${p('pack.bin')}`,[...wavOutputs]],
  ['wav-whole',[],p=>`subfile:${p('c.wav')}`,[...wavOutputs]],
  ['wav-zero-end',['-end','0'],p=>`subfile,,start,0,,:${p('d.wav')}`,[...wavOutputs]],
  ['wav-trailing-junk',[],p=>`subfile,,start,${a[0]},,:${p('pack.bin')}`,[...wavOutputs]],
  ['mp3',[],p=>`subfile,,start,${mp3[0]},end,${mp3[1]},,:${p('pack.bin')}`,[['copy',['-c','copy','-f','mp3'],'mp3'],['s16le',['-f','s16le'],'raw']]],
  ['mp4',[],p=>`subfile,,start,${mp4[0]},end,${mp4[1]},,:${p('pack.bin')}`,[...mp4Outputs]],
  ['mp4-to-eof',['-start',String(tailMp4)],p=>`subfile:${p('tail.bin')}`,[...mp4Outputs]],
  ['in-concat',[],p=>`concat:${p('b.wav')}|subfile,,start,${a[0]},end,${a[1]},,:${p('pack.bin')}`,[...wavOutputs]],
  // Inside concat the subfile inherits concat's whitelist, so it may read a concat URL itself.
  ['concat-inside',[],p=>`concat:subfile,,start,${a[0]},end,${a[1]},,:concat:${p('pack.bin')}`,[...wavOutputs]]];
 for(const [label,before,url,outputs] of cases)for(const [output,args,extension] of outputs)await compare(`subfile-${label}-${output}`,(p,out)=>[...before,'-i',url(p),...args,out],{extension});
},600000);

it('reads base64 data: URLs of WAV and MP4 payloads within the I/O buffer like Native',async()=>{
 const payloads=['a.wav','b.wav','d.wav','f.wav','edge.wav','m.mp4','fast.mp4','mid.mp4'];
 for(const name of payloads){
  expect(size(name),name).toBeLessThanOrEqual(DATA_URI_MAX_BYTES);
  const outputs:readonly (readonly [string,readonly string[],string])[]=name.endsWith('.wav')?wavOutputs:mp4Outputs;
  const urls:readonly (readonly [string,string,readonly string[]])[]=[
   ['plain',`data:audio/x-test;base64,${base64(name)}`,[]],['upper',`data:a/b;BASE64,${base64(name)}`,[]],
   ['prefix-option',`data:a/b;charset=x;b,${base64(name)}`,[]],['empty-option',`data:a/b;;q,${base64(name)}`,[]],
   ['after-padding',`data:a/b;base64,${base64(name)}==!!`,[]],
   ['declared',`data:a/b;base64,${base64(name)}`,['-f',name.endsWith('.wav')?'wav':'mp4']]];
  for(const [label,url,before] of urls)for(const [output,args,extension] of outputs)await compare(`data-${name}-${label}-${output}`,(_p,out)=>[...before,'-i',url,...args,out],{extension});
 }
},600000);

it('writes md5: digests of every seek-independent muxer like Native, to a file or standard output',async()=>{
 const muxers:readonly (readonly [string,readonly string[]])[]=[['s16le',[]],['f32le',['-c:a','pcm_f32le']],['u8',['-c:a','pcm_u8']],['s24be',['-c:a','pcm_s24be']],['mulaw',['-c:a','pcm_mulaw']],['framecrc',[]],['framemd5',[]],['framehash',['-hash','sha256']],['crc',[]],['md5',[]],['hash',['-hash','adler32']],['streamhash',[]]];
 for(const [input,label] of [[(p:Path)=>p('c.wav'),'file'],[(p:Path)=>`concat:${p('a.wav')}|${p('b.wav')}`,'concat'],[()=>`data:a/b;base64,${base64('d.wav')}`,'data'],[(p:Path)=>`subfile,,start,${offsets.a},end,${offsets.a+size('a.wav')},,:${p('pack.bin')}`,'subfile']] as const)
  for(const [muxer,extra] of muxers){
   await compare(`md5-${label}-${muxer}`,(p,out)=>['-i',input(p),...extra,'-f',muxer,`md5:${out}`],{extension:'txt'});
   const nativeRun=run(['-i',input(N),...extra,'-f',muxer,'md5:']);expect(nativeRun.status).toBe(0);
   const result=await edge(['-i',input(E),...extra,'-f',muxer,'md5:']);
   expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(result.outputs).toEqual([]);
   expect(result.diagnostics).toEqual([{code:'protocol-stdout',message:nativeRun.stdout.toString().trimEnd()}]);
   expect(nativeRun.stdout.toString()).toMatch(/^[0-9a-f]{32}\n$/);commands++;
  }
 await compare('md5-rawvideo',(p,out)=>['-f','rawvideo','-pixel_format','gray','-video_size','8x6','-i',`concat:${p('v1.raw')}|${p('v2.raw')}`,'-vf','hflip','-f','rawvideo',`md5:${out}`],{extension:'txt'});
 await compare('md5-file-prefix',(p,out)=>['-i',p('a.wav'),'-f','s16le',`md5:file:${out}`],{extension:'txt'});
 // md5_close opens the digest file without fftools' overwrite check: -n still replaces it.
 writeFileSync(join(root,'kept.native.txt'),'old\n');writeFileSync(join(root,'kept.edge.txt'),'old\n');
 expect(run(['-n','-i','a.wav','-f','s16le','md5:kept.native.txt']).status).toBe(0);
 const kept=await edge(['-n','-i','/a.wav','-f','s16le','md5:/kept.edge.txt']);
 expect(kept.exitCode).toBe(0);expect(file('kept.edge.txt').toString()).toBe(file('kept.native.txt').toString());commands++;
 // The null muxer opens no file: the md5 protocol never runs and nothing is written.
 clear('null.native.txt','null.edge.txt');
 expect(run(['-i','a.wav','-f','null','md5:null.native.txt']).status).toBe(0);expect(existsSync(join(root,'null.native.txt'))).toBe(false);
 const nothing=await edge(['-i','/a.wav','-f','null','md5:/null.edge.txt']);
 expect(nothing).toMatchObject({exitCode:0,outputs:[]});expect(existsSync(join(root,'null.edge.txt'))).toBe(false);
},600000);

it('reproduces Native protocol open failures with the same log lines and statuses',async()=>{
 const input=(url:(p:Path)=>string,status:number,log:(p:Path)=>readonly string[],text:string,before:readonly string[]=[])=>[(p:Path,out:string)=>[...before,'-i',url(p),'-f','s16le',out],status,log,()=>`Error opening input: ${text}`] as const;
 const EINVAL='Invalid argument',ENOENT='No such file or directory',INVALIDDATA='Invalid data found when processing input',EIO='Input/output error';
 const cases:readonly (readonly [string,ReturnType<typeof input>])[]=[
  ['data-no-comma',input(()=>'data:abc',234,()=>["No ',' delimiter in URI"],EINVAL)],
  ['data-content-type',input(()=>'data:abc,xyz',234,()=>["Invalid content-type 'abc'"],EINVAL)],
  ['data-empty-content-type',input(()=>'data:;base64,UklG',234,()=>["Invalid content-type ''"],EINVAL)],
  ['data-bad-base64',input(()=>'data:a/b;base64,@@@@',183,()=>['Invalid base64 in URI'],INVALIDDATA)],
  ['data-bad-base64-late',input(()=>`data:a/b;base64,${base64('a.wav').slice(0,40)}*`,183,()=>['Invalid base64 in URI'],INVALIDDATA)],
  ['concat-empty',input(()=>'concat:',254,()=>[],ENOENT)],
  ['concat-leading-separator',input(p=>`concat:|${p('a.wav')}`,254,()=>[],ENOENT)],
  ['concat-missing',input(p=>`concat:${p('a.wav')}|${p('missing.wav')}`,254,()=>[],ENOENT)],
  ['concat-data',input(()=>'concat:data:a/b,xx',234,()=>["Protocol 'data' not on whitelist 'concat,file,subfile'!"],EINVAL)],
  ['concat-pipe',input(()=>'concat:pipe:0',234,()=>["Protocol 'pipe' not on whitelist 'concat,file,subfile'!"],EINVAL)],
  ['concat-unknown',input(p=>`concat:${p('a.wav')}|weird:x`,8,()=>[],'Protocol not found')],
  ['concat-md5',input(p=>`concat:md5:${p('a.wav')}`,251,()=>["Impossible to open the 'md5' protocol for reading"],EIO)],
  ['concat-file-options',input(p=>`concat:file,,x,1,,:${p('a.wav')}`,234,p=>[`Error parsing options string ,,x,1,,:${p('a.wav')}`],EINVAL)],
  ['subfile-concat',input(p=>`subfile:concat:${p('a.wav')}`,234,()=>["Protocol 'concat' not on whitelist 'file'!"],EINVAL)],
  ['subfile-missing',input(p=>`subfile:${p('missing.wav')}`,254,()=>[],ENOENT)],
  ['subfile-end-before-start',input(p=>`subfile,,start,10,end,5,,:${p('a.wav')}`,234,()=>['end before start'],EINVAL)],
  ['subfile-dict-end-before-start',input(p=>`subfile:${p('a.wav')}`,234,()=>['end before start'],EINVAL,['-start','20','-end','10'])],
  ['subfile-key',input(p=>`subfile,,foo,10,,:${p('a.wav')}`,234,p=>["Key 'foo' not found.",`Error parsing options string ,,foo,10,,:${p('a.wav')}`],EINVAL)],
  ['subfile-negative',input(p=>`subfile,,start,-1,,:${p('a.wav')}`,234,p=>["Value -1.000000 for parameter 'start' out of range [0 - 9.22337e+18]",`Error parsing options string ,,start,-1,,:${p('a.wav')}`],EINVAL)],
  ['subfile-dict-negative',input(p=>`subfile:${p('a.wav')}`,222,()=>["Value -7.000000 for parameter 'end' out of range [0 - 9.22337e+18]",'Error setting option end to value -7.'],'Result too large',['-end','-7'])],
  // The last value per key, in dictionary order: the key set last is applied last, so start's error is the one reported.
  ['subfile-dict-order-start',input(p=>`subfile:${p('a.wav')}`,222,()=>["Value -2.000000 for parameter 'start' out of range [0 - 9.22337e+18]",'Error setting option start to value -2.'],'Result too large',['-end','-3','-start','-2','-end','3'])],
  ['subfile-dict-order-end',input(p=>`subfile:${p('a.wav')}`,222,()=>["Value -3.000000 for parameter 'end' out of range [0 - 9.22337e+18]",'Error setting option end to value -3.'],'Result too large',['-start','-2','-end','-3','-start','-4'])],
  ['subfile-dict-last-negative',input(p=>`subfile:${p('a.wav')}`,222,()=>["Value -4.000000 for parameter 'start' out of range [0 - 9.22337e+18]",'Error setting option start to value -4.'],'Result too large',['-start','0','-start','-4'])],
  // %f of the double strtod makes of the text, not the exact integer.
  ['subfile-negative-beyond-2-53',input(p=>`subfile,,start,-9007199254740993,,:${p('a.wav')}`,234,p=>["Value -9007199254740992.000000 for parameter 'start' out of range [0 - 9.22337e+18]",`Error parsing options string ,,start,-9007199254740993,,:${p('a.wav')}`],EINVAL)],
  ['subfile-negative-20-digits',input(p=>`subfile,,start,-12345678901234567890,,:${p('a.wav')}`,234,p=>["Value -12345678901234567168.000000 for parameter 'start' out of range [0 - 9.22337e+18]",`Error parsing options string ,,start,-12345678901234567890,,:${p('a.wav')}`],EINVAL)],
  ['subfile-dict-negative-20-digits',input(p=>`subfile:${p('a.wav')}`,222,()=>["Value -12345678901234567168.000000 for parameter 'end' out of range [0 - 9.22337e+18]",'Error setting option end to value -12345678901234567890.'],'Result too large',['-end','-12345678901234567890'])],
  ['subfile-unterminated',input(p=>`subfile,,start,10,:${p('a.wav')}`,234,p=>[`Error parsing options string ,,start,10,:${p('a.wav')}`],EINVAL)],
  ['subfile-no-pairs',input(p=>`subfile,,:${p('a.wav')}`,234,p=>[`Error parsing options string ,,:${p('a.wav')}`],EINVAL)],
  ['subfile-nested-options',input(p=>`subfile,,,,:${p('a.wav')}`,234,p=>[`Error parsing options string ,:${p('a.wav')}`],EINVAL)],
  ['subfile-lost-colon',input(p=>`subfile,,start,${offsets.a},end,${offsets.a+size('a.wav')},,file:${p('pack.bin')}`,8,()=>[],'Protocol not found')],
  ['md5-input',input(p=>`md5:${p('a.wav')}`,251,()=>["Impossible to open the 'md5' protocol for reading"],EIO)],
  ['tee-input',input(p=>`tee:${p('a.wav')}`,251,()=>["Impossible to open the 'tee' protocol for reading"],EIO)]];
 for(const [name,[args,status,log,final]] of cases)await failsLikeNative(name,args,status,log,final);
 for(const protocol of ['data','concat','subfile'] as const){
  const url=(p:Path)=>protocol==='data'?'data:a/b,x':protocol==='concat'?`concat:${p('x.raw')}`:`subfile,,start,1,,:${p('x.raw')}`;
  await failsLikeNative(`output-${protocol}`,p=>['-i',p('a.wav'),'-f','s16le',url(p)],251,()=>[`Impossible to open the '${protocol}' protocol for writing`],p=>`Error opening output ${url(p)}: ${EIO}`);
 }
},600000);

it('refuses unported protocols and shapes before any output',async()=>{
 const s16=(url:(p:Path)=>string,before:readonly string[]=[])=>(p:Path,out:string)=>[...before,'-i',url(p),'-f','s16le',out];
 await refused('concatf',s16(p=>`concatf:${p('list.txt')}`),/concatf protocol is not implemented/);
 await refused('crypto',s16(p=>`crypto:${p('a.wav')}`),/crypto protocol is not implemented/);
 await refused('cache',s16(p=>`cache:${p('a.wav')}`),/cache protocol is not implemented/,0);
 await refused('async',s16(p=>`async:${p('a.wav')}`),/async protocol is not implemented/,0);
 await refused('start-on-file',s16(p=>p('a.wav'),['-start','10']),/-start applies to subfile protocol inputs only/,8);
 await refused('end-on-concat',s16(p=>`concat:${p('a.wav')}`,['-end','10']),/-end applies to subfile protocol inputs only/,8);
 await refused('start-specifier',s16(p=>`subfile:${p('a.wav')}`,['-start:a','10']),/stream specifiers/);
 await refused('start-output',(p,out)=>['-i',p('a.wav'),'-start','10','-f','s16le',out],/not implemented for outputs/);
 await refused('data-over-buffer',s16(()=>`data:a/b;base64,${base64('over.wav')}`),/data: payloads over 32768 bytes/);
 await refused('data-big-mp4',s16(()=>`data:a/b;base64,${base64('long.mp4')}`),/data: payloads over 32768 bytes/);
 await refused('data-mp3',s16(()=>`data:a/b;base64,${base64('s44-joint-cbr128.mp3')}`),/other than RIFF\/WAVE and ISO BMFF/);
 await refused('data-text',s16(()=>'data:a/b,%41%zz'),/other than RIFF\/WAVE and ISO BMFF/,183);
 await refused('data-declared-mp3',s16(()=>`data:a/b;base64,${base64('a.wav')}`,['-f','mp3']),/-f mp3 over the data protocol/);
 await refused('subfile-end-past-eof',s16(p=>`subfile,,start,0,end,99999,,:${p('a.wav')}`),/past the end of the 8078-byte input/,0);
 await refused('subfile-start-past-eof',s16(p=>`subfile,,start,99999,,:${p('a.wav')}`),/at or past the end/,183);
 await refused('subfile-expression',s16(p=>`subfile,,start,0x10,,:${p('a.wav')}`),/not a plain decimal integer/);
 await refused('subfile-relative',s16(()=>'subfile:a.wav'),/must be absolute virtual paths/);
 // The option string leaves "subfile" glued to the path ("subfile/pack.bin"): a relative name.
 await refused('subfile-separator',s16(p=>`subfile,:start:${offsets.a}:end:${offsets.a+size('a.wav')}::${p('pack.bin')}`),/'subfile\/pack\.bin': protocol inner files must be absolute/,254);
 await refused('subfile-dot-dot',s16(()=>'subfile:/dir/../a.wav'),/'\.', '\.\.'/);
 await refused('subfile-directory',s16(()=>'subfile:/dir'),/directory/);
 await refused('concat-demuxer',(p,out)=>['-f','concat','-i',`concat:${p('list.txt')}`,'-f','s16le',out],/-f concat over the concat protocol/);
 for(const muxer of ['wav','mp4','mp3','flac','matroska','au','aiff'])await refused(`md5-${muxer}`,(p,out)=>['-i',p('a.wav'),'-f',muxer,`md5:${out}`],new RegExp(`md5: output with the ${muxer} muxer is not implemented`));
 await refused('md5-no-format',(p,out)=>['-i',p('a.wav'),`md5:${out}`],/needs -f/);
 await refused('md5-nested',(p,out)=>['-i',p('a.wav'),'-f','s16le',`md5:md5:${out}`],/absolute virtual file path/);
 await refused('md5-relative',()=>['-i','/a.wav','-f','s16le','md5:x.txt'],/absolute virtual file path/);
},300000);

it('reads protocol inputs on the timed video backend and the Node CLI launcher like Native',async()=>{
 const video=(url:string)=>['-f','rawvideo','-pixel_format','gray','-video_size','8x6','-framerate','25','-i',url];
 const after=['-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact'];
 for(const [label,url] of [['concat',(p:Path)=>`concat:${p('v1.raw')}|${p('v2.raw')}`],['subfile',(p:Path)=>`subfile,,start,48,end,${48*3},,:${p('v1.raw')}`],['nested',(p:Path)=>`concat:subfile,,start,96,,:${p('v1.raw')}|${p('v2.raw')}`]] as const)
  for(const [backendName,backend] of [['media',()=>createMediaBackend({pixelArithmetic:'scalar'})],['timed',timed]] as const)
   for(const [description,format] of [['hflip','rawvideo'],['vflip,negate','framecrc']] as const)
    await compare(`video-${label}-${backendName}-${format}`,(p,out)=>['-cpuflags','0',...video(url(p)),'-vf',description,...after,'-f',format,out],{backend});
 // The Node CLI launcher: the same argv through tools/cli/run.mjs.
 const launcher=(args:readonly string[])=>spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--',...args],{encoding:'utf8',timeout:120000});
 for(const [name,args] of [
  ['concat',(p:Path,out:string)=>['-i',`concat:${p('a.wav')}|${p('b.wav')}`,'-c','copy','-f','wav',out]],
  ['subfile',(p:Path,out:string)=>['-start',String(offsets.mp3),'-end',String(offsets.mp3+size('s44-joint-cbr128.mp3')),'-i',`subfile:${p('pack.bin')}`,'-c','copy','-f','mp3',out]],
  ['data',(_p:Path,out:string)=>['-i',`data:a/b;base64,${base64('fast.mp4')}`,'-f','s16le',out]],
  ['md5',(p:Path,out:string)=>['-i',`concat:${p('c.wav')}`,'-f','framemd5',`md5:${out}`]]] as const){
  const nativeFile=`cli-${name}.native.out`,edgeFile=`cli-${name}.edge.out`;clear(nativeFile,edgeFile);
  expect(run(['-y',...args(N,nativeFile)]).status,name).toBe(0);
  const result=launcher(['-y',...args(E,E(edgeFile))]);
  expect(result.status,name+result.stderr).toBe(0);expect(JSON.parse(result.stdout).outputs,name).toEqual([E(edgeFile)]);
  expect(Buffer.compare(file(edgeFile),file(nativeFile)),name).toBe(0);commands++;
 }
 const failed=launcher(['-y','-i','concat:/a.wav|/missing.wav','-f','s16le','/cli-missing.out']);
 expect(failed.status).toBe(254);expect(JSON.parse(failed.stderr).diagnostics.at(-1).message).toBe('Error opening input: No such file or directory');
 const stdout=launcher(['-i','/a.wav','-f','s16le','md5:']);
 expect(stdout.status).toBe(0);expect(JSON.parse(stdout.stdout).diagnostics).toEqual([{code:'protocol-stdout',message:run(['-i','a.wav','-f','s16le','md5:']).stdout.toString().trimEnd()}]);
},600000);
