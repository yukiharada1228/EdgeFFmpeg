import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';

// MP3 output (libavformat/mp3enc.c with id3v2enc.c) by MPEG audio layer III stream copy from MP3 files and MPEG-TS inputs:
// complete files (ID3v2, the Xing/Info frame with its TOC and LAME tag as mp3_update_xing rewrites it, the packets and the
// optional ID3v1 tail) byte-identical to the pinned Native reference on the backend API and the Node CLI launcher;
// Native's failures with the same message and status (and no output here); refusals before any output.
const native=resolve('.build/reference/ffmpeg');
let root='';
let commands=0;
beforeAll(()=>{
 pinnedReference();root=mkdtempSync(join(tmpdir(),'edgeffmpeg-mp3-mux-'));
 for(const directory of ['mp3','mp2'])for(const name of readdirSync(`tests/fixtures/${directory}`).filter(file=>/\.(mp[123])$/.test(file)))copyFileSync(join(`tests/fixtures/${directory}`,name),join(root,name));
 for(const name of readdirSync('tests/fixtures/mpegts').filter(file=>file.endsWith('.m2t')))copyFileSync(join('tests/fixtures/mpegts',name),join(root,name));
});
afterAll(()=>{console.log(`mp3 muxer differential: ${commands} commands compared byte for byte`);if(root)rmSync(root,{recursive:true,force:true});});
function run(args:readonly string[]){return spawnSync(native,['-hide_banner','-v','error','-nostdin',...args],{cwd:root,encoding:'utf8',timeout:120000,maxBuffer:64*1024*1024});}
function generate(args:readonly string[]){const result=run(['-y',...args]);if(result.status!==0)throw new Error(`Native failed: ${args.join(' ')}\n${result.stderr}`);}
const budget={maxResidentBytes:64*1024*1024,maxBufferBytes:4*1024*1024,maxPendingPackets:64,maxCpuTimeMs:120000};
async function edge(args:readonly string[],overrides:Partial<typeof budget>={}){const filesystem=await createNodeFileSystem({root,maxReadBytes:4*1024*1024,maxWriteBytes:4*1024*1024});return new FFmpeg({filesystem,backend:createMediaBackend(),budget:{...budget,...overrides}}).exec(args);}
const file=(name:string)=>existsSync(join(root,name))?readFileSync(join(root,name)):null;
function clear(...names:string[]){for(const name of names)rmSync(join(root,name),{force:true});}
/** Native writes <name>.native<ext> from a relative argv; Edge writes /<name>.edge<ext> from the same argv with VFS paths. */
async function compare(name:string,input:string,outputArgs:readonly string[],options:{inputArgs?:readonly string[];extension?:string;overrides?:Partial<typeof budget>}={}):Promise<Buffer>{
 const extension=options.extension??'.mp3',inputArgs=options.inputArgs??[],nativeFile=`${name}.native${extension}`,edgeFile=`${name}.edge${extension}`;
 clear(nativeFile,edgeFile);
 const reference=run([...inputArgs,'-i',input,...outputArgs,'-y',nativeFile]);
 expect(reference.status,`${name} native: ${reference.stderr}`).toBe(0);
 const result=await edge(['-y',...inputArgs,'-i','/'+input,...outputArgs,'/'+edgeFile],options.overrides);
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).toBe(0);
 const expected=file(nativeFile)!,actual=file(edgeFile)!;
 expect(actual.length,name).toBe(expected.length);expect(Buffer.compare(actual,expected),name).toBe(0);commands++;
 return expected;
}
/** Native fails with `message` (its last error line) and `exitCode`; Edge reports the same and leaves no output file. */
async function failsLikeNative(name:string,input:string,outputArgs:readonly string[],message:string,exitCode:number,options:{inputArgs?:readonly string[];logged?:string}={}):Promise<void>{
 const inputArgs=options.inputArgs??[],nativeFile=`${name}.native.mp3`,edgeFile=`${name}.edge.mp3`;clear(nativeFile,edgeFile);
 const reference=run([...inputArgs,'-i',input,...outputArgs,'-y',nativeFile]);
 expect(reference.status,name+' native status: '+reference.stderr).toBe(exitCode);expect(reference.stderr,name).toContain(message);
 if(options.logged)expect(reference.stderr,name).toContain(options.logged);
 const result=await edge(['-y',...inputArgs,'-i','/'+input,...outputArgs,'/'+edgeFile]);
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).toBe(exitCode);
 expect(result.diagnostics.at(-1)?.message,name).toBe(message);
 if(options.logged)expect(result.diagnostics.map(entry=>entry.message),name).toContain(options.logged);
 expect(existsSync(join(root,edgeFile)),name).toBe(false);
}
/** Edge refuses before any output (Native accepts or behaves in a way this port does not model). */
async function refused(name:string,args:readonly string[],pattern:RegExp):Promise<void>{
 const result=await edge(args);
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).not.toBe(0);
 expect(result.diagnostics.at(-1)?.message,name).toMatch(pattern);
 expect(existsSync(join(root,args.at(-1)!.slice(1))),name).toBe(false);
}
function launcher(args:readonly string[]){return spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--',...args],{encoding:'utf8',timeout:120000});}
const mp3Fixtures=()=>readdirSync(root).filter(name=>/\.mp3$/.test(name)&&!name.includes('.native')&&!name.includes('.edge')).sort();

it('matches Native for every MP3 fixture with the default ID3v2.4 tag and Xing/Info frame',async()=>{
 const names=mp3Fixtures();expect(names.length).toBe(29);
 for(const name of names)await compare('copy-'+name.replace(/\W/g,'-'),name,['-c','copy']);
},300000);

it('matches Native for the mp3 muxer AVOptions, bitexact, ID3v1 and the metadata mapping options',async()=>{
 const tagged='s44-tags-cbr96.mp3',vbr='s44-joint-vbr2.mp3',mono='s22-mono-vbr4.mp3',id3v1='s44-id3v1-cbr96.mp3';
 for(const input of [tagged,vbr,mono,id3v1,'s44-joint-cbr128.mp3']){
  const base=input.replace(/\W/g,'-');
  await compare(`v3-${base}`,input,['-c','copy','-id3v2_version','3']);
  await compare(`v0-${base}`,input,['-c','copy','-id3v2_version','0']);
  await compare(`id3v1-${base}`,input,['-c','copy','-write_id3v1','1']);
  await compare(`id3v1-v3-${base}`,input,['-c','copy','-write_id3v1','1','-id3v2_version','3']);
  await compare(`id3v1-v0-${base}`,input,['-c','copy','-write_id3v1','true','-id3v2_version','0']);
  await compare(`noxing-${base}`,input,['-c','copy','-write_xing','0']);
  await compare(`bitexact-${base}`,input,['-c','copy','-bitexact']);
  await compare(`fflags-${base}`,input,['-c:a','copy','-fflags','+bitexact']);
  await compare(`nometa-${base}`,input,['-c','copy','-map_metadata','-1']);
  await compare(`map0-${base}`,input,['-c','copy','-map_metadata','0']);
 }
 // AVOption expressions and repeated keys (av_dict_set moves the last entry into the replaced slot).
 await compare('expr-version',tagged,['-c','copy','-id3v2_version','1+2']);
 await compare('expr-default',tagged,['-c','copy','-id3v2_version','default']);
 await compare('expr-min',tagged,['-c','copy','-id3v2_version','min']);
 await compare('expr-round',tagged,['-c','copy','-id3v2_version','3.4']);
 await compare('repeat',tagged,['-c','copy','-id3v2_version','0','-write_xing','0','-id3v2_version','3']);
 for(const value of ['yes','off','enable',' 1','4294967297'])await compare(`bool-${value.trim().replace(/\W/g,'')}`,tagged,['-c','copy','-write_id3v1',value]);
},300000);

it('matches Native for -metadata, UTF-8/UTF-16 text frames, TXXX, PRIV, dates and ID3v1 fields',async()=>{
 const input='s44-joint-cbr128-notag.mp3';
 const sets:[string,string[]][]=[
  ['plain',['title=Song','artist=Artist','album=Album','date=2024-05-17','track=7/12','genre=Rock','comment=hello','custom=value']],
  ['unicode',['title=日本語のタイトル','artist=Ünïcödé','album=😀 emoji','custom key=välue','composer=Bach']],
  ['dates',['date=1999','TYER=2001','TDAT=0101','creation_time=']],
  ['date-time',['date=2020-12-31 10:00']],
  ['date-odd',['date=20x']],
  ['generic',['album_artist=AA','performer=P','disc=1/2','publisher=Pub','encoded_by=E','copyright=C','language=eng','compilation=1','grouping=G','album-sort=AS','artist-sort=ARS','title-sort=TS','disc_subtitle=DS','lyrics=L','TBPM=120','TKEY=Am','TSRC=ISRC1','TIPL=x','TORY=1990']],
  ['long',[`title=${'T'.repeat(40)}`,`artist=${'A'.repeat(31)}`,`album=${'B'.repeat(30)}`,`comment=${'C'.repeat(40)}`,'date=123456','track=300','genre=blues']],
  ['genre-unknown',['genre=Not A Genre','track=-1']],
  ['genre-number',['genre=17','track=  42abc']],
  ['priv',['id3v2_priv.owner=\\x00\\x01abc\\xff','id3v2_priv.other=plain']],
  ['encoder',['encoder=custom','encoder-extra=x','Encoder-Two=y']],
  ['encoder-skip',['encoder-a=1','encoder-b=2','z=3','encoder-c=4']],
  ['dup-case',['Title=first','TITLE=second','title=third']],
  ['delete',['title=x','title=']],
 ];
 for(const [name,entries] of sets)for(const version of ['4','3']){
  const args=['-c','copy',...entries.flatMap(entry=>['-metadata',entry]),'-id3v2_version',version];
  await compare(`meta-${name}-v${version}`,input,args);
  await compare(`meta-${name}-v${version}-id3v1`,input,[...args,'-write_id3v1','1']);
 }
 await compare('meta-g-spec',input,['-c','copy','-metadata:g','title=G']);
 // Stream metadata feeds only the LAME tag encoder string (9 bytes; "Lavc libmp3lame" becomes "Lavf lame").
 for(const [name,value] of [['short','LAME3.100'],['long','0123456789abc'],['libmp3lame','Lavc libmp3lame'],['lavc','Lavc61'],['empty','']] as const)
  await compare(`stream-encoder-${name}`,'s44-tags-cbr96.mp3',['-c','copy','-metadata:s:a:0',`encoder=${value}`]);
 await compare('stream-encoder-s','s44-tags-cbr96.mp3',['-c','copy','-metadata:s','encoder=X']);
 // Input tags merged with output tags and the metadata map interplay.
 await compare('merge','s44-tags-cbr96.mp3',['-c','copy','-metadata','title=New','-metadata','TLEN=','-metadata','extra=1']);
 await compare('merge-map-none','s44-tags-cbr96.mp3',['-c','copy','-map_metadata','-1','-metadata','title=Only']);
},300000);

it('matches Native for output -ss/-t/-frames packet selection and the LAME delay/padding from skip side data',async()=>{
 for(const input of ['s44-joint-cbr128.mp3','s44-joint-vbr2.mp3','s22-mono-vbr4.mp3','s11-mono-cbr16.mp3']){
  const base=input.replace(/\W/g,'-');
  await compare(`t-${base}`,input,['-c','copy','-t','0.2']);
  await compare(`t0-${base}`,input,['-c','copy','-t','0']);
  await compare(`ss-${base}`,input,['-c','copy','-ss','0.1']);
  await compare(`ss-t-${base}`,input,['-c','copy','-ss','0.05','-t','0.1']);
  await compare(`frames-${base}`,input,['-c','copy','-frames:a','3']);
  await compare(`frames0-${base}`,input,['-c','copy','-aframes','0']);
  await compare(`long-t-${base}`,input,['-c','copy','-t','100']);
 }
},300000);

it('matches Native for MPEG-TS inputs with MP3 audio',async()=>{
 for(const name of ['h264-b2-mp3-44k.m2t','h264-long-mp3-vbr.m2t','h264-wrap-mp3-32k.m2t','h264-m2ts-mp3-48k.m2t','mp3-16k-probe.m2t','mp3-22k-probe.m2t']){
  const base=name.replace(/\W/g,'-');
  await compare(`ts-${base}`,name,['-vn','-c:a','copy']);
  await compare(`ts-map-${base}`,name,['-map','0:a','-c','copy']);
  // map_auto_video only takes attached pictures for the mp3 muxer (query_codec APIC), so -c copy selects just the audio.
  await compare(`ts-auto-${base}`,name,['-c','copy']);
 }
 await compare('ts-declared','h264-b2-mp3-44k.m2t',['-vn','-c','copy'],{inputArgs:['-f','mpegts']});
 await compare('ts-t','h264-long-mp3-vbr.m2t',['-vn','-c:a','copy','-t','1']);
 await compare('ts-meta','mp3-22k-probe.m2t',['-c','copy','-metadata','title=From TS','-write_id3v1','1']);
 await compare('ts-ss','h264-long-mp3-vbr.m2t',['-vn','-c:a','copy','-ss','0.5','-t','1']);
 await compare('ts-frames','h264-b2-mp3-44k.m2t',['-map','0:a:0','-c:a:0','copy','-frames:a','5']);
},300000);

it('matches Native for long streams (the Xing bag table halving), small budgets and command spellings',async()=>{
 // Native's own mp3 muxer output of a looped input is a long MP3 with an Info/Xing frame and LAME tag to copy again.
 for(const [name,input,loops] of [['long-vbr','s44-joint-vbr2.mp3',150],['long-cbr','s44-joint-cbr128.mp3',120],['long-lsf','s22-mono-vbr4.mp3',200],['long-mpeg25','s11-mono-cbr16.mp3',300]] as const){
  generate(['-stream_loop',String(loops),'-i',input,'-c','copy',`${name}.mp3`]);
  const expected=await compare(`copy-${name}`,`${name}.mp3`,['-c','copy']);
  expect(expected.length).toBeGreaterThan(100000);
  await compare(`copy-${name}-small`,`${name}.mp3`,['-c','copy','-id3v2_version','3'],{overrides:{maxBufferBytes:4096}});
  await compare(`copy-${name}-t`,`${name}.mp3`,['-c','copy','-t','7.3']);
 }
 const input='s44-tags-cbr96.mp3';
 for(const [name,inputArgs,outputArgs,extension] of [
  ['spell-declared',['-f','mp3'],['-c:a','copy'],'.mp3'],['spell-acodec',[],['-acodec','copy'],'.mp3'],['spell-codec-index',[],['-codec:a:0','copy'],'.mp3'],
  ['spell-c0',[],['-map','0:0','-c:0','copy'],'.mp3'],['spell-map-optional',[],['-map','0:a?','-map','0:v?','-c','copy'],'.mp3'],['spell-map-all',[],['-map','0','-c','copy'],'.mp3'],
  ['spell-format',[],['-c','copy','-f','mp3'],'.bin'],['spell-upper',[],['-c','copy'],'.MP3'],['spell-vn',[],['-vn','-sn','-dn','-c','copy'],'.mp3'],
  ['spell-input-bitexact',['-fflags','+bitexact'],['-c','copy'],'.mp3'],['spell-fflags-reset',[],['-c','copy','-fflags','+bitexact','-fflags','autobsf'],'.mp3'],
 ] as const)await compare(name,input,outputArgs,{inputArgs,extension});
},300000);

it('fails like Native for encoding, non-MP3 audio, muxer option values and stream counts',async()=>{
 const input='s44-joint-cbr128.mp3';
 await failsLikeNative('auto-encoder',input,[],'Automatic encoder selection failed Default encoder for format mp3 (codec mp3) is probably disabled. Please choose an encoder manually.',8);
 for(const encoder of ['libmp3lame','mp3','libshine'])await failsLikeNative(`encoder-${encoder}`,input,['-c:a',encoder],`Unknown encoder '${encoder}'`,8);
 for(const name of ['s44-layer2.mp2','l2-s44-joint-192.mp2','l1-s44-stereo-384.mp1'])
  await failsLikeNative(`mpa-${name.replace(/\W/g,'-')}`,name,['-c','copy'],'Could not write header (incorrect codec parameters ?): Invalid argument',234,{logged:'Invalid audio stream. Exactly one MP3 audio stream is required.'});
 await failsLikeNative('ts-mp2','mp2-44k.m2t',['-c','copy'],'Could not write header (incorrect codec parameters ?): Invalid argument',234,{logged:'Invalid audio stream. Exactly one MP3 audio stream is required.'});
 await failsLikeNative('two-audio',input,['-map','0:a','-map','0:a','-c','copy'],'Could not write header (incorrect codec parameters ?): Invalid argument',234,{logged:'Invalid audio stream. Exactly one MP3 audio stream is required.'});
 for(const version of ['1','2'])await failsLikeNative(`version-${version}`,input,['-c','copy','-id3v2_version',version],'Could not write header (incorrect codec parameters ?): Invalid argument',234,{logged:`Invalid ID3v2 version requested: ${version}. Only 3, 4 or 0 (disabled) are allowed.`});
 for(const version of ['5','-1','all'])await failsLikeNative(`version-range-${version}`,input,['-c','copy','-id3v2_version',version],'Could not write header (incorrect codec parameters ?): Result too large',222);
 await failsLikeNative('version-parse',input,['-c','copy','-id3v2_version','four'],'Could not write header (incorrect codec parameters ?): Invalid argument',234,{logged:'Error setting option id3v2_version to value four.'});
 for(const [option,value] of [['-write_xing','2'],['-write_id3v1','maybe'],['-write_xing','-1'],['-write_id3v1','0x1']] as const)
  await failsLikeNative(`bool-${option.slice(1)}-${value}`,input,['-c','copy',option,value],'Could not write header (incorrect codec parameters ?): Invalid argument',234,{logged:`Unable to parse "${option.slice(1)}" option value "${value}" as boolean`});
 await failsLikeNative('no-stream',input,['-an','-c','copy'],'Output file does not contain any stream',234);
 await failsLikeNative('metadata-equals',input,['-c','copy','-metadata','novalue'],"No '=' character in metadata string novalue.",234);
},300000);

it('refuses unported shapes before any output',async()=>{
 const input='/s44-joint-cbr128.mp3';
 await refused('encode-aac',['-y','-i',input,'-c:a','aac','/r1.mp3'],/Encoding for MP3 output is not implemented/);
 await refused('input-ss',['-y','-ss','1','-i',input,'-c','copy','/r2.mp3'],/Input seeking/);
 await refused('to',['-y','-i',input,'-c','copy','-to','1','/r3.mp3'],/-to is not implemented/);
 await refused('padding',['-y','-i',input,'-c','copy','-metadata_header_padding','20','/r4.mp3'],/Unsupported MP3 stream copy output option/);
 await refused('ts-video',['-y','-i','/h264-b2-mp3-44k.m2t','-map','0','-c','copy','/r5.mp3'],/Attached pictures/);
 await refused('ts-video-encode',['-y','-i','/h264-b2-mp3-44k.m2t','-map','0:v','-map','0:a','-c:a','copy','/r9.mp3'],/Attached pictures/);
 await refused('creation-time',['-y','-i',input,'-c','copy','-metadata','creation_time=2020-01-01','/r6.mp3'],/creation_time/);
 await refused('pipe',['-y','-i',input,'-c','copy','-f','mp3','pipe:1'],/absolute normalized virtual paths/);
 await refused('wav-input',['-y','-i','/s44-joint-cbr128.mp3','-c','copy','-f','mp3','-map_metadata','1','/r7.mp3'],/metadata mapping/);
 generate(['-f','lavfi','-i','sine=duration=0.2','-c:a','pcm_s16le','tone.wav']);
 await refused('wav',['-y','-i','/tone.wav','-c','copy','/r8.mp3'],/MP3 and MPEG-TS inputs only/);
},120000);

it('writes the same files through the Node CLI launcher',async()=>{
 for(const [name,input,args] of [['cli-tags','s44-tags-cbr96.mp3',['-c','copy','-write_id3v1','1']],['cli-vbr','s44-joint-vbr2.mp3',['-c:a','copy','-id3v2_version','3','-metadata','title=CLI']],['cli-ts','mp3-16k-probe.m2t',['-c','copy']]] as const){
  const reference=await compare(name,input,args);
  clear(`${name}.cli.mp3`);
  const result=launcher(['-y','-i','/'+input,...args,`/${name}.cli.mp3`]);
  expect(result.status,result.stderr).toBe(0);
  expect(Buffer.compare(file(`${name}.cli.mp3`)!,reference),name).toBe(0);
 }
 const failure=launcher(['-y','-i','/s44-layer2.mp2','-c','copy','/cli-fail.mp3']);
 expect(failure.status).toBe(234);expect(failure.stderr).toContain('Invalid audio stream. Exactly one MP3 audio stream is required.');
 expect(existsSync(join(root,'cli-fail.mp3'))).toBe(false);
},120000);
