import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';

// The concat demuxer (libavformat/concatdec.c) over PCM WAV inner files: -c copy and PCM decoding into WAV, W64, AIFF,
// AU, raw PCM, framecrc/framemd5/framehash and the digest muxers, byte-identical to the pinned Native reference on the
// backend API and the Node CLI launcher, for every directive of the ffconcat grammar the port implements (file with
// av_get_token quoting, duration, inpoint, outpoint, file_packet_meta, file_packet_metadata, stream, exact_stream_id,
// stream_meta, chapter, comments, the version line), -safe, -segment_time_metadata, -auto_convert, -recursion_depth;
// Native's failures (parse errors, unsafe names, protocols off the whitelist, missing files, option values) with the same
// messages and statuses; and refusals before any output for the shapes that are not ported.
const native=resolve('.build/reference/ffmpeg');
let root='';
let commands=0;
beforeAll(()=>{pinnedReference();root=mkdtempSync(join(tmpdir(),'edgeffmpeg-concat-'));mkdirSync(join(root,'sub'));mkdirSync(join(root,'media'));});
afterAll(()=>{console.log(`concat demuxer differential: ${commands} commands compared`);if(root)rmSync(root,{recursive:true,force:true});});
function run(args:readonly string[],level='error'){return spawnSync(native,['-hide_banner','-v',level,'-nostdin',...args],{cwd:root,encoding:'utf8',timeout:120000,maxBuffer:256*1024*1024});}
function generate(args:readonly string[]){const result=run(['-y',...args]);if(result.status!==0)throw new Error(`Native failed: ${args.join(' ')}\n${result.stderr}`);}
const budget={maxResidentBytes:256*1024*1024,maxBufferBytes:8*1024*1024,maxPendingPackets:64,maxCpuTimeMs:120000};
async function edge(args:readonly string[]){const filesystem=await createNodeFileSystem({root,maxReadBytes:8*1024*1024,maxWriteBytes:8*1024*1024});return new FFmpeg({filesystem,backend:createMediaBackend(),budget}).exec(args);}
const file=(name:string)=>existsSync(join(root,name))?readFileSync(join(root,name)):null;
function clear(...names:string[]){for(const name of names)rmSync(join(root,name),{force:true});}
/** A Native-generated WAV: a sine of the given rate, channel count, codec and duration. */
function wav(name:string,rate:number,channels:number,codec:string,seconds:number,frequency=440):string{
 const target=`${name}.wav`;
 if(!existsSync(join(root,target)))generate(['-f','lavfi','-i',`sine=frequency=${frequency}:sample_rate=${rate}:duration=${seconds}`,'-ac',String(channels),'-c:a',codec,target]);
 return target;
}
function list(name:string,text:string):string{writeFileSync(join(root,name),text);return name;}
const lines=(...files:string[])=>files.map(entry=>`file ${entry}\n`).join('');
interface Compared {readonly stderr:string;readonly diagnostics:readonly string[]}
/** Native writes <name>.native.<ext> from `-f concat <inputArgs> -i <script>`; Edge the same argv with VFS paths. */
async function compare(name:string,script:string,outputArgs:readonly string[],options:{inputArgs?:readonly string[];extension?:string;level?:string;edgeScript?:string}={}):Promise<Compared>{
 const extension=options.extension??'wav',inputArgs=options.inputArgs??[],nativeFile=`${name}.native.${extension}`,edgeFile=`${name}.edge.${extension}`;
 clear(nativeFile,edgeFile);
 const reference=run(['-f','concat',...inputArgs,'-i',script,...outputArgs,'-y',nativeFile],options.level);
 expect(reference.status,`${name} native: ${reference.stderr}`).toBe(0);
 const result=await edge(['-y','-f','concat',...inputArgs,'-i','/'+(options.edgeScript??script),...outputArgs,'/'+edgeFile]);
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).toBe(0);
 const expected=file(nativeFile)!,actual=file(edgeFile)!;
 expect(actual?.length,name).toBe(expected.length);expect(Buffer.compare(actual!,expected),name).toBe(0);commands++;
 return {stderr:reference.stderr,diagnostics:result.diagnostics.map(entry=>entry.message)};
}
/** Native fails with `message` and `status`; Edge reports the same lines (paths mapped into the VFS) and leaves no output. */
async function failsLikeNative(name:string,script:string,message:string,status:number,logged:readonly string[]=[],options:{inputArgs?:readonly string[];edge?:(line:string)=>string}={}):Promise<void>{
 const nativeFile=`${name}.native.wav`,edgeFile=`${name}.edge.wav`,inputArgs=options.inputArgs??[],map=options.edge??(line=>line);clear(nativeFile,edgeFile);
 const reference=run(['-f','concat',...inputArgs,'-i',script,'-c','copy','-y',nativeFile]);
 expect(reference.status,name+' native status '+reference.stderr).toBe(status);expect(reference.stderr,name).toContain(message);
 for(const line of logged)expect(reference.stderr,name).toContain(line);
 const result=await edge(['-y','-f','concat',...inputArgs,'-i','/'+script,'-c','copy','/'+edgeFile]);
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).toBe(status);
 expect(result.diagnostics.at(-1)?.message,name).toBe(map(message));
 for(const line of logged)expect(result.diagnostics.map(entry=>entry.message),name).toContain(map(line));
 expect(existsSync(join(root,edgeFile)),name).toBe(false);commands++;
}
/** Edge refuses before any output; Native would write a file. */
async function refused(name:string,args:readonly string[],pattern:RegExp):Promise<void>{
 const output=args.at(-1)!;clear(output.slice(1));
 const result=await edge(['-y',...args]);
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).not.toBe(0);
 expect(result.diagnostics.at(-1)?.message,name).toMatch(pattern);
 expect(existsSync(join(root,output.slice(1))),name).toBe(false);
}
function launcher(args:readonly string[]){return spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--',...args],{encoding:'utf8',timeout:120000});}
/** Deterministic pseudo-random numbers for the directive sweep. */
function random(seed:number){let state=seed>>>0;return ()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state/4294967296;};}

it('matches Native for -c copy and decoding of PCM WAV files across codecs, rates and layouts',async()=>{
 const shapes:readonly (readonly [number,number,string])[]=[[8000,1,'pcm_s16le'],[11025,2,'pcm_s16le'],[22050,1,'pcm_u8'],[44100,2,'pcm_s24le'],[48000,1,'pcm_s32le'],[32000,2,'pcm_f32le'],[16000,1,'pcm_f64le'],[8000,1,'pcm_alaw'],[8000,2,'pcm_mulaw'],[96000,2,'pcm_s16le'],[44100,6,'pcm_s16le'],[48000,4,'pcm_s24le']];
 for(const [rate,channels,codec] of shapes){
  const tag=`${codec}-${rate}-${channels}`;
  const a=wav(`a-${tag}`,rate,channels,codec,0.37,330),b=wav(`b-${tag}`,rate,channels,codec,0.21,550),c=wav(`c-${tag}`,rate,channels,codec,0.05,770);
  const script=list(`basic-${tag}.txt`,lines(a,b,c));
  await compare(`copy-wav-${tag}`,script,['-c','copy']);
  await compare(`copy-crc-${tag}`,script,['-c','copy','-f','framecrc'],{extension:'crc'});
  await compare(`copy-md5-${tag}`,script,['-c','copy','-f','framemd5'],{extension:'md5'});
  await compare(`copy-hash-${tag}`,script,['-c','copy','-f','framehash','-hash','sha256'],{extension:'hash'});
  await compare(`copy-digest-${tag}`,script,['-c','copy','-f','md5'],{extension:'digest'});
  await compare(`copy-w64-${tag}`,script,['-c','copy'],{extension:'w64'});
  // Float sources decode to integer codecs with the scalar conversion the PCM path pins (-cpuflags 0).
  const scalar=codec.startsWith('pcm_f')?['-cpuflags','0']:[];
  await compare(`decode-wav-${tag}`,script,scalar);
  await compare(`decode-crc-${tag}`,script,[...scalar,'-f','framecrc'],{extension:'crc'});
  await compare(`decode-s24-${tag}`,script,[...scalar,'-c:a','pcm_s24le'],{extension:'wav'});
  await compare(`decode-f32-${tag}`,script,['-c:a','pcm_f32le','-f','framemd5'],{extension:'md5'});
  if(channels<=2)await compare(`decode-aiff-${tag}`,script,scalar,{extension:'aiff'});
  else await refused(`aiff-${tag}`,['-f','concat','-i','/'+script,'/refused.aiff'],/AIFF output of more than two channels/);
  await compare(`decode-au-${tag}`,script,scalar,{extension:'au'});
  await compare(`decode-raw-${tag}`,script,[...scalar,'-f','s16le'],{extension:'raw'});
  await compare(`bitexact-${tag}`,script,['-c','copy','-bitexact']);
 }
},900000);

it('matches Native for inpoint, outpoint and duration, including gaps, overlaps and the NONSTRICT repair',async()=>{
 const a=wav('ta',8000,1,'pcm_s16le',0.3,440),b=wav('tb',8000,1,'pcm_s16le',0.25,660),c=wav('tc',44100,2,'pcm_s16le',0.41,500),d=wav('td',44100,2,'pcm_s16le',0.17,900);
 const fixed:readonly (readonly [string,string])[]=[
  ['in',`file ${a}\ninpoint 0.1\nfile ${b}\n`],['out',`file ${a}\noutpoint 0.1\nfile ${b}\n`],['overlap',`file ${a}\nduration 0.2\nfile ${b}\n`],
  ['gap',`file ${a}\nduration 0.5\nfile ${b}\n`],['inout',`file ${a}\ninpoint 0.1003\noutpoint 0.2001\nfile ${b}\ninpoint 0.05\n`],
  ['negative-in',`file ${a}\ninpoint -0.1\nfile ${b}\n`],['zero-out',`file ${a}\noutpoint 0\nfile ${b}\n`],
  ['negative-duration',`file ${a}\nduration 0.2\nfile ${b}\nduration -0.05\nfile ${a}\n`],['late-negative',`file ${a}\nfile ${b}\nduration -0.05\nfile ${a}\n`],['last-trim',`file ${a}\nfile ${b}\ninpoint 0.02\noutpoint 0.2\n`],
  ['ms',`file ${a}\ninpoint 30ms\nduration 100000us\nfile ${b}\noutpoint 00:00:00.125\n`]];
 for(const [name,text] of fixed){
  const script=list(`t-${name}.txt`,text);
  const copied=await compare(`t-${name}-crc`,script,['-c','copy','-f','framecrc'],{extension:'crc',level:'warning'});
  const warnings=copied.stderr.split('\n').filter(line=>line.includes('Non-monotonic DTS')).map(line=>line.slice(line.indexOf('Non-monotonic')));
  expect(copied.diagnostics.filter(line=>line.startsWith('Non-monotonic')),name).toEqual(warnings);
  await compare(`t-${name}-wav`,script,['-c','copy']);
  await compare(`t-${name}-decode`,script,['-f','framemd5'],{extension:'md5'});
  await compare(`t-${name}-raw`,script,['-c','copy','-f','s16le'],{extension:'raw'});
 }
 // A sweep of random in/out/duration directives over files of two shapes.
 const next=random(20270101);let refusedSweeps=0;
 for(let trial=0;trial<40;trial++){
  const stereo=trial%2===1,names=stereo?[c,d]:[a,b],count=1+Math.floor(next()*4);
  let text=trial%3===0?'ffconcat version 1.0\n':'';
  for(let i=0;i<count;i++){
   text+=`file ${names[Math.floor(next()*2)]}\n`;
   const time=()=>(next()*0.45-0.05).toFixed(1+Math.floor(next()*5));
   if(next()<0.4)text+=`inpoint ${time()}\n`;
   if(next()<0.4)text+=`outpoint ${(0.05+next()*0.4).toFixed(4)}\n`;
   if(next()<0.3)text+=`duration ${time()}\n`;
  }
  // The last file's inpoint may not exceed its outpoint (Native fails; checked separately).
  const script=list(`sweep-${trial}.txt`,text);
  const probe=run(['-f','concat','-i',script,'-c','copy','-f','framecrc','-y',`sweep-${trial}.probe`]);
  if(probe.status!==0){expect(probe.stderr).toContain('Error opening input: Invalid data found when processing input');continue;}
  const refusal=await edge(['-y','-f','concat','-i','/'+script,'-c','copy','-f','framecrc','/sweep.probe']);
  if(refusal.exitCode!==0){expect(refusal.diagnostics.at(-1)?.message).toMatch(/inpoint at or past the end/);refusedSweeps++;continue;}
  await compare(`sweep-${trial}-crc`,script,['-c','copy','-f','framecrc'],{extension:'crc'});
  await compare(`sweep-${trial}-wav`,script,['-c','copy']);
  await compare(`sweep-${trial}-dec`,script,['-c:a','pcm_s24le','-f','framecrc'],{extension:'crc'});
 }
 expect(refusedSweeps).toBeLessThan(20);
},900000);

it('matches Native for packet metadata, segment_time_metadata, streams, chapters and script syntax',async()=>{
 const a=wav('ma',8000,1,'pcm_s16le',0.3,440),b=wav('mb',8000,1,'pcm_s16le',0.25,660);
 const cases:readonly (readonly [string,string,readonly string[]])[]=[
  ['meta',`file ${a}\nfile_packet_meta foo bar\nfile ${b}\nfile_packet_meta key 'with spaces'\nfile_packet_meta KEY replaced\nfile_packet_meta other x\n`,[]],
  ['metas',`file ${a}\nfile_packet_metadata title=a:b=c\nfile ${b}\nfile_packet_meta k v\nfile_packet_metadata 'x=y z'\n`,[]],
  ['segment',lines(a,b,a),['-segment_time_metadata','1']],
  ['segment-meta',`file ${a}\nfile_packet_meta lavf.concatdec.start_time 9\nfile_packet_meta z 1\nfile ${b}\nduration 0.1\n`,['-segment_time_metadata','true']],
  ['stream',`stream\nexact_stream_id 0\nstream_meta title t\nfile ${a}\nfile ${b}\n`,[]],
  ['stream-hex',`stream\nexact_stream_id 0x0\nfile ${a}\n`,[]],
  ['chapters',`chapter 0 0 0.2\nchapter 1 0.2 0.5\nfile ${a}\nfile ${b}\n`,[]],
  ['chapter-stop',`file ${a}\nchapter 3 2 1\nfile ${b}\n`,[]],
  ['syntax',`# comment\n\n  \tffconcat   version 1.0  \r\nfile   '${a}'\r\n#x\rfile ${b} trailing words\n`,[]],
  ['crlf',`ffconcat version 1.0\r\nfile ${a}\r\nfile ${b}`,[]],
  ['nul',`file ${a}\0file ${b}\n`,[]],
  ['options',lines(a,b),['-safe','1','-auto_convert','0','-recursion_depth','1']],
  ['safe-names',`file sub/../${a}\n`,['-safe','no']],
 ];
 for(const [name,text,inputArgs] of cases){
  const script=list(`m-${name}.txt`,text);
  await compare(`m-${name}-crc`,script,['-c','copy','-f','framecrc'],{extension:'crc',inputArgs});
  await compare(`m-${name}-md5`,script,['-c','copy','-f','framemd5'],{extension:'md5',inputArgs});
  await compare(`m-${name}-wav`,script,['-c','copy'],{inputArgs});
  await compare(`m-${name}-dec`,script,['-c:a','pcm_s16le','-f','framemd5'],{extension:'md5',inputArgs});
 }
 // Names needing -safe 0: quotes, escapes, spaces, a relative parent, the list in a subdirectory, absolute paths.
 copyFileSync(join(root,a),join(root,"it's a.wav"));copyFileSync(join(root,b),join(root,'media','b b.wav'));copyFileSync(join(root,a),join(root,'sub','x.wav'));
 await compare('q-quoted',list('q-quoted.txt',`file 'it'\\''s a.wav'\nfile media/b\\ b.wav\nfile ${a[0]}\\${a.slice(1)}\nfile '${a.slice(0,2)}''${a.slice(2)}'\n`),['-c','copy','-f','framecrc'],{extension:'crc',inputArgs:['-safe','0']});
 await compare('q-sub',list('sub/q.txt',`file x.wav\nfile ../media/b\\ b.wav\n`),['-c','copy'],{inputArgs:['-safe','0']});
 await compare('q-sub-safe',list('sub/q2.txt',`file x.wav\nfile x.wav\n`),['-c','copy','-f','framecrc'],{extension:'crc'});
 writeFileSync(join(root,'abs-native.txt'),`file ${join(root,a)}\nfile 'file:${join(root,b)}'\n`);writeFileSync(join(root,'abs-edge.txt'),`file /${a}\nfile file:/${b}\n`);
 await compare('q-absolute','abs-native.txt',['-c','copy'],{inputArgs:['-safe','0'],edgeScript:'abs-edge.txt'});
},900000);

it('fails like Native for script errors, unsafe names, protocols, option values and missing files',async()=>{
 const a=wav('ea',8000,1,'pcm_s16le',0.3,440),b=wav('eb',8000,1,'pcm_s16le',0.25,660);
 const invalid='Error opening input: Invalid data found when processing input';
 const parse:readonly (readonly [string,string,string,number,readonly string[]])[]=[
  ['unknown','foo bar\n',invalid,183,["Line 1: unknown keyword 'foo'"]],
  ['without-file',`duration 1\nfile ${a}\n`,invalid,183,['Line 1: duration without file']],
  ['inpoint-without-file',`inpoint 1\n`,invalid,183,['Line 1: inpoint without file']],
  ['meta-without-file',`file_packet_meta a b\n`,invalid,183,['Line 1: file_packet_meta without file']],
  ['bad-duration',`file ${a}\nduration x\n`,'Error opening input: Invalid argument',234,["Line 2: invalid duration 'x'"]],
  ['empty-duration',`file ${a}\noutpoint\n`,'Error opening input: Invalid argument',234,["Line 2: invalid duration ''"]],
  ['range-duration',`file ${a}\ninpoint 9999999999999999999\n`,'Error opening input: Result too large',222,["Line 2: invalid duration '9999999999999999999'"]],
  ['version','ffconcat version 2.0\n',invalid,183,['Line 1: invalid version']],
  ['version-word','ffconcat release 1.0\n',invalid,183,['Line 1: invalid version']],
  ['comments','# only\n\n',invalid,183,[]],
  ['empty','',invalid,183,[]],
  ['string','file \'\'\n',invalid,183,['Line 1: string required']],
  ['unsafe-abs',`file /${a}\n`,'Error opening input: Operation not permitted',255,[`Unsafe file name '/${a}'`]],
  ['unsafe-dot',`file ./${a}\n`,'Error opening input: Operation not permitted',255,[`Unsafe file name './${a}'`]],
  ['unsafe-proto','file http://x/a.wav\n','Error opening input: Operation not permitted',255,["Unsafe file name 'http://x/a.wav'"]],
  ['option-safe',`file ${a}\noption x y\n`,invalid,183,['Line 2: option not allowed if safe']],
  ['last-in-after-out',`file ${a}\nfile ${b}\ninpoint 0.2\noutpoint 0.1\n`,invalid,183,[]],
  ['exact-without-stream','exact_stream_id 1\n',invalid,183,['Line 1: exact_stream_id without stream']],
  ['stream-only','stream\n',invalid,183,[]],
  ['chapter-only','chapter 1 2 1\n',invalid,183,['Chapter end time 1000000 before start 2000000','No files to concat']],
  ['negative-first',`file ${a}\nduration -0.05\nfile ${b}\n`,invalid,183,[]],
  ['overflow',`file ${a}\nduration 9223372036854\nfile ${b}\nduration 9223372036854\n`,invalid,183,[]],
 ];
 for(const [name,text,message,status,logged] of parse){
  await failsLikeNative(`p-${name}`,list(`p-${name}.txt`,text),message,status,logged);
 }
 // A file name with a space and -safe 1 is unsafe.
 await failsLikeNative('p-space',list('p-space.txt','file \'a b.wav\'\n'),'Error opening input: Operation not permitted',255,["Unsafe file name 'a b.wav'"]);
 const ok=list('ok.txt',lines(a,b));
 for(const [value,message] of [['abc','Unable to parse "safe" option value "abc" as boolean'],['2','Unable to parse "safe" option value "2" as boolean'],['auto','Unable to parse "safe" option value "auto" as boolean']] as const)
  await failsLikeNative(`o-safe-${value}`,ok,'Error opening input: Invalid argument',234,[message,`Error setting option safe to value ${value}.`],{inputArgs:['-safe',value]});
 await failsLikeNative('o-stm','ok.txt','Error opening input: Invalid argument',234,['Unable to parse "segment_time_metadata" option value "maybe" as boolean'],{inputArgs:['-segment_time_metadata','maybe']});
 await failsLikeNative('o-depth-0',ok,invalid,183,['Too deep recursion'],{inputArgs:['-recursion_depth','0']});
 await failsLikeNative('o-depth-neg',ok,'Error opening input: Result too large',222,["Value -1.000000 for parameter 'recursion_depth' out of range [0 - 2.14748e+09]"],{inputArgs:['-recursion_depth','-1']});
 // Inner files the first open_file cannot open; Native resolves against the relative script name, Edge against /.
 const vfs=(line:string)=>line.replace(/'(nope|sub)/,"'/$1");
 await failsLikeNative('f-missing',list('f-missing.txt','file nope.wav\n'),'Error opening input: No such file or directory',254,["Impossible to open 'nope.wav'"],{edge:vfs});
 await failsLikeNative('f-missing-sub',list('f-missing-sub.txt','file sub/nope.wav\n'),'Error opening input: No such file or directory',254,["Impossible to open 'sub/nope.wav'"],{edge:vfs});
 for(const protocol of ['http','https','concat','pipe','tcp','subfile','md5','tee','udp','rtmp','ftp','unix','cache','async']){
  const name=protocol==='https'?'https:x.wav':protocol==='http'?'http://x/a.wav':`${protocol}:${a}`;
  const reference=run(['-f','concat','-safe','0','-i',list(`pr-${protocol}.txt`,`file ${name}\n`),'-c','copy','-y','pr.wav']);
  const last=reference.stderr.split('\n').filter(line=>line.includes('Error opening input:')).at(-1)!;
  const message=last.slice(last.indexOf('Error opening input:'));
  const logged=reference.stderr.split('\n').filter(line=>/not on whitelist|protocol for reading|Impossible to open/.test(line)).map(line=>line.replace(/^\[[^\]]*\] /,''));
  await failsLikeNative(`pr-${protocol}`,`pr-${protocol}.txt`,message,reference.status!,logged,{inputArgs:['-safe','0']});
 }
 // A declared stream no inner stream matches: no stream is selected.
 const unmatched=list('unmatched.txt',`stream\nexact_stream_id 5\nfile ${a}\n`);
 clear('unmatched.native.wav','unmatched.edge.wav');
 const reference=run(['-f','concat','-i',unmatched,'-c','copy','-y','unmatched.native.wav']);
 expect(reference.status).toBe(234);expect(reference.stderr).toContain('Output file does not contain any stream');
 const result=await edge(['-y','-f','concat','-i','/'+unmatched,'-c','copy','/unmatched.edge.wav']);
 expect(result.exitCode).toBe(234);expect(result.diagnostics.at(-1)?.message).toBe('Output file does not contain any stream');
 expect(existsSync(join(root,'unmatched.edge.wav'))).toBe(false);commands++;
},900000);

it('ends demuxing where Native does when a later file cannot be opened',async()=>{
 const a=wav('la',8000,1,'pcm_s16le',0.3,440),b=wav('lb',8000,1,'pcm_s16le',0.25,660),tiny=wav('ltiny',8000,1,'pcm_s16le',0.01,500);
 for(const [name,text,status] of [['missing',`file ${a}\nfile ${b}\nfile nope.wav\nfile ${a}\n`,'No such file or directory'],['tiny',`file ${tiny}\nfile nope.wav\n`,'No such file or directory'],['protocol',`file ${a}\nfile http://x/b.wav\n`,'Invalid argument'],['write-only',`file ${a}\nfile md5:x\n`,'Input/output error']] as const){
  const script=list(`late-${name}.txt`,text);
  const inputArgs=name==='protocol'||name==='write-only'?['-safe','0']:[];
  for(const [suffix,args,extension] of [['wav',['-c','copy'],'wav'],['crc',['-c','copy','-f','framecrc'],'crc'],['dec',['-c:a','pcm_s24le'],'wav']] as const){
   const compared=await compare(`late-${name}-${suffix}`,script,args,{extension,inputArgs});
   expect(compared.stderr).toContain(`Error during demuxing: ${status}`);
   expect(compared.diagnostics.at(-1)).toBe(`Error during demuxing: ${status}`);
  }
 }
},600000);

it('resolves inner paths component by component like open(2): trailing slashes, dot components, missing parents, directories',async()=>{
 const a=wav('pa',8000,1,'pcm_s16le',0.3,440),b=wav('pb',8000,1,'pcm_s16le',0.2,660);
 // Native resolves against the relative script name, Edge against /: the first quoted name gains a leading slash.
 const vfs=(line:string)=>line.replace("'","'/");
 const first:readonly (readonly [string,string,string,number,readonly string[]])[]=[
  ['file-slash',`file ${a}/\n`,'Not a directory',236,[]],
  ['directory','file sub\n','Is a directory',235,[]],
  ['directory-slash','file sub/\n','Is a directory',235,[]],
  ['file-dot',`file ${a}/.\n`,'Not a directory',236,['-safe','0']],
  ['directory-dot','file sub/.\n','Is a directory',235,['-safe','0']],
  ['missing-parent',`file nodir/../${a}\n`,'No such file or directory',254,['-safe','0']],
  ['file-parent',`file ${a}/../${a}\n`,'Not a directory',236,['-safe','0']],
  ['later-missing-parent',`file sub/../nodir/../${a}\n`,'No such file or directory',254,['-safe','0']],
 ];
 for(const [name,text,errno,status,inputArgs] of first){
  const script=list(`pp-${name}.txt`,text),shown=text.slice(5,-1);
  await failsLikeNative(`pp-${name}`,script,`Error opening input: ${errno}`,status,[`Impossible to open '${shown}'`],{inputArgs,edge:vfs});
 }
 // Components the kernel resolves through existing directories.
 for(const [name,text] of [['dot-parent',`file sub/./../${a}\nfile ${b}\n`],['doubled',`file sub//..//${a}\nfile .//${b}\n`],['repeated-parent',`file sub/../sub/../${a}\nfile sub/../${b}\n`]] as const){
  await compare(`pp-${name}`,list(`pp-${name}.txt`,text),['-c','copy','-f','framecrc'],{extension:'crc',inputArgs:['-safe','0']});
 }
 // The same failures on a later file end demuxing with status 0 and the packets read so far.
 const later:readonly (readonly [string,string,string,readonly string[]])[]=[
  ['file-slash',`file ${a}\nfile ${b}/\nfile ${a}\n`,'Not a directory',[]],
  ['directory',`file ${a}\nfile sub\nfile ${b}\n`,'Is a directory',[]],
  ['missing-parent',`file ${a}\nfile nodir/../${b}\n`,'No such file or directory',['-safe','0']],
  ['file-parent',`file ${a}\nfile ${a}/../${b}\n`,'Not a directory',['-safe','0']],
 ];
 for(const [name,text,errno,inputArgs] of later){
  const script=list(`pl-${name}.txt`,text),shown=text.split('\n')[1]!.slice(5);
  for(const [suffix,args,extension] of [['crc',['-c','copy','-f','framecrc'],'crc'],['wav',['-c','copy'],'wav']] as const){
   const compared=await compare(`pl-${name}-${suffix}`,script,args,{extension,inputArgs});
   expect(compared.stderr).toContain(`Impossible to open '${shown}'`);expect(compared.stderr).toContain(`Error during demuxing: ${errno}`);
   expect(compared.diagnostics.slice(-2)).toEqual([vfs(`Impossible to open '${shown}'`),`Error during demuxing: ${errno}`]);
  }
 }
},600000);

it('parses -safe like set_string_bool and prints out-of-range recursion_depth doubles like %f',async()=>{
 const a=wav('oa',8000,1,'pcm_s16le',0.2,440),b=wav('ob',8000,1,'pcm_s16le',0.1,660);
 const ok=list('o2.txt',lines(a,b));
 // strtol consumes nothing from '' (end == val + strlen), saturates at LONG_MAX/LONG_MIN, then the long is stored in an int.
 for(const value of ['','4294967297','4294967296','-4294967295','-9223372036854775809',' 1','-0','TRUE','On'])
  await compare(`ob-${value.trim()||'empty'}`,ok,['-c','copy','-f','framecrc'],{extension:'crc',inputArgs:['-safe',value]});
 for(const value of ['  ','+','1 ','0x1','9223372036854775808','4294967298'])
  await failsLikeNative(`ob-bad-${value.trim()||'spaces'}`,ok,'Error opening input: Invalid argument',234,[`Unable to parse "safe" option value "${value}" as boolean`,`Error setting option safe to value ${value}.`],{inputArgs:['-safe',value]});
 for(const value of ['1000000000000000000000000','-1000000000000000000000000','123456789012345678901','99999999999999999999','9'.repeat(400)]){
  const reference=run(['-f','concat','-recursion_depth',value,'-i',ok,'-c','copy','-f','md5','-']);
  const line=reference.stderr.split('\n').find(entry=>entry.includes("for parameter 'recursion_depth'"))!;
  const message=line.slice(line.indexOf('Value '));
  expect(message).toMatch(/^Value (-?\d+\.000000|inf) for parameter 'recursion_depth' out of range \[0 - 2\.14748e\+09\]$/);
  await failsLikeNative(`od-${value.length}-${value[0]}`,ok,'Error opening input: Result too large',222,[message],{inputArgs:['-recursion_depth',value]});
 }
},600000);

it('refuses unported shapes before any output',async()=>{
 const a=wav('ra',8000,1,'pcm_s16le',0.3,440),b=wav('rb',16000,1,'pcm_s16le',0.3,440),s=wav('rs',8000,2,'pcm_s16le',0.3,440),u=wav('ru',8000,1,'pcm_u8',0.3,440);
 copyFileSync('tests/fixtures/mp3/s11-mono-cbr16.mp3',join(root,'x.mp3'));
 const cases:readonly (readonly [string,string,readonly string[],RegExp])[]=[
  ['rate',lines(a,b),['-c','copy','/r.wav'],/differs from the first file/],
  ['channels',lines(a,s),['-c','copy','/r.wav'],/differs from the first file/],
  ['codec',lines(a,u),['-c','copy','/r.wav'],/differs from the first file/],
  ['mp3',lines(a,'x.mp3'),['-c','copy','/r.wav'],/is not a RIFF\/WAVE file/],
  ['nested',lines(a,'rnested.txt'),['-c','copy','/r.wav'],/nested concat script/],
  ['option',`file ${a}\noption x y\n`,['-c','copy','/r.wav'],/option directive/],
  ['stream-codec',`stream\nstream_codec pcm_s16le\nfile ${a}\n`,['-c','copy','/r.wav'],/stream_codec/],
  ['output-flac',lines(a),['-c','copy','/r.flac'],/not implemented for the concat demuxer/],
  ['output-mp3',lines(a),['-c','copy','/r.mp3'],/not implemented for the concat demuxer/],
  ['filter',lines(a),['-af','volume=2','/r.wav'],/Unsupported output option/],
  ['encoder',lines(a),['-c:a','mp2','/r.wav'],/Encoding concatenated audio with mp2/],
  ['backslash',`file ${a}\\\n`,['-c','copy','/r.wav'],/backslash/],
  ['inpoint-past-end',`file ${a}\ninpoint 5\nfile ${a}\n`,['-c','copy','/r.wav'],/inpoint at or past the end/],
  ['fact-gap',`file ${a}\nduration 0.5\nfile ${a}\n`,['-c:a','pcm_f32le','/r.wav'],/fact chunk/],
 ];
 list('rnested.txt','ffconcat version 1.0\n'+lines(a));
 for(const [name,text,outputArgs,pattern] of cases){
  const script=list(`r-${name}.txt`,text);
  await refused(name,['-f','concat',...(['option','backslash'].includes(name)?['-safe','0']:[]),'-i','/'+script,...outputArgs],pattern);
 }
 const f=wav('rf',8000,1,'pcm_f32le',0.3,440);
 await refused('float-to-int',['-f','concat','-i','/'+list('r-float.txt',lines(f)),'/r.wav'],/-cpuflags 0/);
 await refused('input-ss',['-f','concat','-ss','1','-i','/'+list('r-ss.txt',lines(a)),'/r.wav'],/Unsupported input option for the concat demuxer: -ss/);
 await refused('two-inputs',['-f','concat','-i','/r-ss.txt','-i','/'+a,'/r.wav'],/one input and one output/);
},300000);

it('produces the same bytes through the Node CLI launcher and refuses concat input on the timed backend',async()=>{
 const a=wav('ca',22050,2,'pcm_s16le',0.3,440),b=wav('cb',22050,2,'pcm_s16le',0.2,660);
 const script=list('cli.txt',`file ${a}\ninpoint 0.05\nfile ${b}\nfile_packet_meta k v\n`);
 for(const [name,args,extension] of [['cli-wav',['-c','copy'],'wav'],['cli-crc',['-c','copy','-f','framecrc'],'crc'],['cli-dec',['-c:a','pcm_s24le'],'wav']] as const){
  const reference=run(['-f','concat','-i',script,...args,'-y',`${name}.native.${extension}`]);expect(reference.status,reference.stderr).toBe(0);
  const result=launcher(['-y','-f','concat','-i','/'+script,...args,`/${name}.edge.${extension}`]);
  expect(result.status,result.stdout+result.stderr).toBe(0);
  expect(Buffer.compare(file(`${name}.edge.${extension}`)!,file(`${name}.native.${extension}`)!),name).toBe(0);commands++;
 }
 const filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
 const storage=()=>({async append(){throw new Error('unused');},async read(){throw new Error('unused');},async close(){}});
 const timed=new FFmpeg({filesystem,backend:createTimedVideoBackend({storage:storage as never,limits:{numericProfile:'darwin-arm64',maxEvents:64}}),budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:4,maxCpuTimeMs:10000}});
 const result=await timed.exec(['-f','concat','-i','/'+script,'-c','copy','/timed.wav']);
 expect(result.exitCode).not.toBe(0);expect(existsSync(join(root,'timed.wav'))).toBe(false);
},300000);
