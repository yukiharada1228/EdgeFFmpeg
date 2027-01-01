import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {loadH264Mp4Corpus} from '../helpers/h264-mp4-corpus.js';

// The ffmetadata muxer and demuxer (libavformat/ffmetaenc.c, ffmetadec.c) with the ffmpeg CLI metadata semantics
// (fftools/ffmpeg_mux_init.c copy_meta, copy_chapters, of_add_metadata, parse_meta_type; mux.c's "encoder"): -f ffmetadata
// output from the ffmetadata, MP4, Matroska, MP3, FLAC and Ogg demuxers (global, [STREAM] and [CHAPTER] sections),
// -map_metadata (g, s:spec, c:N, p:N, -1 and output specifiers), -map_chapters, -metadata[:g|s|c], -bitexact, and
// -map_metadata/-map_chapters/-metadata from an ffmetadata second input into MP4 to Matroska H.264 stream copy. Every
// command is byte-identical to the pinned Native reference on the backend API (and a sample on the Node CLI launcher);
// Native's failures give the same messages and statuses without leaving an Edge output; unported shapes are refused
// before any output.
const native=resolve('.build/reference/ffmpeg');
let root='';
let commands=0;
beforeAll(()=>{pinnedReference();root=mkdtempSync(join(tmpdir(),'edgeffmpeg-ffmetadata-'));});
afterAll(()=>{console.log(`ffmetadata differential: ${commands} commands compared`);if(root)rmSync(root,{recursive:true,force:true});});
function run(args:readonly string[]){return spawnSync(native,['-hide_banner','-v','error','-nostdin',...args],{cwd:root,encoding:'utf8',timeout:120000,maxBuffer:64*1024*1024});}
function generate(args:readonly string[]){const result=run(['-y',...args]);if(result.status!==0)throw new Error(`Native failed: ${args.join(' ')}\n${result.stderr}`);}
function launcher(args:readonly string[]){return spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--',...args],{encoding:'utf8',timeout:120000});}
const budget={maxResidentBytes:128*1024*1024,maxBufferBytes:1024*1024,maxPendingPackets:64,maxCpuTimeMs:120000};
async function edge(args:readonly string[]){const filesystem=await createNodeFileSystem({root,maxReadBytes:1024*1024,maxWriteBytes:1024*1024});return new FFmpeg({filesystem,backend:createMediaBackend(),budget}).exec(args);}
const file=(name:string)=>existsSync(join(root,name))?readFileSync(join(root,name)):null;
const write=(name:string,text:string|Uint8Array)=>{writeFileSync(join(root,name),text);return name;};
const fixture=(path:string,name:string)=>{copyFileSync(resolve('tests/fixtures',path),join(root,name));return name;};
/** Native args use bare names; Edge gets the same argv with "/" before every input and the output. */
const edgeArgs=(args:readonly string[])=>args.map((arg,i)=>args[i-1]==='-i'?'/'+arg:arg);
let serial=0;
async function compare(args:readonly string[],extension='txt'):Promise<string>{
 const name=`c${serial++}`,nativeFile=`${name}.native.${extension}`,edgeFile=`${name}.edge.${extension}`;
 const reference=run([...args,'-y',nativeFile]);
 expect(reference.status,`${args.join(' ')} native: ${reference.stderr}`).toBe(0);
 const result=await edge(['-y',...edgeArgs(args),'/'+edgeFile]);
 expect(result.exitCode,args.join(' ')+' '+JSON.stringify(result.diagnostics)).toBe(0);
 const expected=file(nativeFile)!,actual=file(edgeFile);
 expect(actual?.toString('latin1'),args.join(' ')).toBe(expected.toString('latin1'));commands++;
 return expected.toString('latin1');
}
/** Native fails with status and message; Edge reports the message last with the same status and writes nothing. */
async function failsLikeNative(args:readonly string[],status:number,message:string,extension='txt'):Promise<void>{
 const name=`f${serial++}`;
 const reference=run([...args,'-y',`${name}.native.${extension}`]);
 expect(reference.status,args.join(' ')+' '+reference.stderr).toBe(status);expect(reference.stderr,args.join(' ')).toContain(message);
 const result=await edge(['-y',...edgeArgs(args),`/${name}.edge.${extension}`]);
 expect(result.exitCode,args.join(' ')+' '+JSON.stringify(result.diagnostics)).toBe(status);
 expect(result.diagnostics.at(-1)?.message,args.join(' ')).toBe(message);
 expect(existsSync(join(root,`${name}.edge.${extension}`)),args.join(' ')).toBe(false);commands++;
}
async function refused(args:readonly string[],pattern:RegExp,extension='txt'):Promise<void>{
 const name=`r${serial++}`;
 const result=await edge(['-y',...edgeArgs(args),`/${name}.edge.${extension}`]);
 expect(result.exitCode,args.join(' ')).toBe(1);
 expect(result.diagnostics.at(-1)?.message,args.join(' ')).toMatch(pattern);
 expect(existsSync(join(root,`${name}.edge.${extension}`)),args.join(' ')).toBe(false);
}
const META=';FFMETADATA1\ntitle=Meta\\=Title\nartist=A\\;B \\#c\ncomment=line\\\none\\\\two\n[STREAM]\ntitle=s0\n[STREAM]\nlanguage=eng\nhandler_name=From meta\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=500\ntitle=Ch1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=500\nEND=1250\ntitle=Ch2\nextra=x\n';

it('round-trips ffmetadata files through the demuxer and muxer: escapes, comments, line ends, sections and chapter fallbacks',async()=>{
 const files:[string,string|Uint8Array][]=[
  ['meta.txt',META],
  ['crlf.txt',';FFMETADATA1\r\ntitle=CR\r\n#comment\r\n;comment\r\n\r\nkey=value\\\r\nmore\r\n[CHAPTER]\r\nTIMEBASE=1/10\r\nSTART=1\r\nEND=2\r\n'],
  ['cr.txt',';FFMETADATA1\rtitle=old mac\rb=2\r'],
  ['dup.txt',';FFMETADATA1\na=1\nb=2\nA=3\nc=4\nnoequals\n=empty key\nempty=\nk\\=ey=v\\=al\ntrail=back\\\\\n'],
  ['noheader.txt','title=no header\n[STREAM]\nx=y\n'],
  ['odd.txt',';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nEND=5\ntitle=x\n[CHAPTER]\nSTART=3\nfoo=bar\n[CHAPTER]\nTIMEBASE=1/4294967297\nSTART=1\nEND=9\n[CHAPTER]\nTIMEBASE=7\nSTART=1\nEND=99999999999999999999999\n'],
  ['ends.txt',';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nfoo\n[CHAPTER]\nTIMEBASE=1/100\nSTART=50\nEND=90\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=200\nbar\n'],
  ['lastopen.txt',';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=10\nEND=20\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=30\nx\n'],
  ['unsorted.txt',';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=900\nEND=1000\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=100\nq\n[CHAPTER]\nTIMEBASE=1/1\nSTART=0\nEND=2\n'],
  ['spaces.txt',';FFMETADATA1\n[CHAPTER]\nTIMEBASE= 1/ 25\nSTART= -5\nEND=+7\n  key = spaced value  \n'],
  ['long.txt',';FFMETADATA1\n'+'k'+'x'.repeat(3000)+'=v'+'y'.repeat(2500)+'\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1\ntitle='+'t'.repeat(400)+'\n'],
  ['binary.txt',Uint8Array.from([...Buffer.from(';FFMETADATA1\nutf8=\u00e9\u00e8\u4e2d\nlatin=',),0xe9,0xff,0x0a,...Buffer.from('nul=a'),0x5c,0x00,...Buffer.from('b\n')])],
  ['empty.txt',''],
  ['sections.txt',';FFMETADATA1\n[STREAM]\n[STREAM]\na=1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=0\n[STREAM]\nafter=chapter\n'],
  ['stream-esc.txt',';FFMETADATA1\n[STREAM]x\n [STREAM]\n[STREAM]\n[CHAPTER] \n[CHAPTER]\nEND=4\n'],
 ];
 for(const [name,text] of files)write(name,text);
 for(const [name] of files){
  const declared=name==='noheader.txt'||name==='empty.txt'?['-f','ffmetadata']:[];
  await compare([...declared,'-i',name,'-f','ffmetadata']);
  await compare([...declared,'-i',name,'-bitexact','-f','ffmetadata']);
 }
 // [STREAM] sections are data streams: -map copies them with their metadata.
 await compare(['-i','meta.txt','-map','0','-c','copy','-f','ffmetadata']);
 await compare(['-i','sections.txt','-map','0:d:1','-c:d','copy','-f','ffmetadata']);
 await compare(['-i','meta.txt','-map','0:1','-codec','copy','-f','ffmetadata']);
 await compare(['-i','meta.txt','-map','0','-map','0:0','-c','copy','-dn','-f','ffmetadata']);
 // The .ffmeta extension selects the muxer without -f.
 const reference=run(['-i','meta.txt','-y','ext.native.ffmeta']);expect(reference.status).toBe(0);
 const result=await edge(['-y','-i','/meta.txt','/ext.edge.ffmeta']);expect(result.exitCode).toBe(0);
 expect(file('ext.edge.ffmeta')).toEqual(file('ext.native.ffmeta'));commands++;
 // avpriv_new_chapter's end-before-start failure is read_header's ENOMEM.
 write('bad.txt',';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=10\nEND=5\n');
 await failsLikeNative(['-i','bad.txt','-f','ffmetadata'],244,'Error opening input: Cannot allocate memory');
 write('zero-tb.txt',';FFMETADATA1\n[CHAPTER]\nTIMEBASE=0/1\nSTART=0\nEND=1\n');
 await refused(['-i','zero-tb.txt','-f','ffmetadata'],/only positive time bases/);
},300000);

it('writes the global, stream and chapter metadata of the MP4, Matroska, MP3, FLAC and Ogg demuxers like Native',async()=>{
 write('meta.txt',META);
 // flacenc.c writes no chapters: Vorbis CHAPTERxxx comments carry them (oggparsevorbis.c ff_vorbis_comment).
 generate(['-f','lavfi','-i','sine=d=2:r=8000','-metadata','title=Chaptered','-metadata','CHAPTER000=00:00:00.000','-metadata','CHAPTER000NAME=Intro','-metadata','CHAPTER001=00:00:00.750','-metadata','CHAPTER001NAME=Next part','-metadata','CHAPTER002=00:00:01.5','-c:a','flac','chap.flac']);
 generate(['-f','lavfi','-i','sine=d=1:r=11025','-metadata','title=Flac \u00e4 title','-metadata','ALBUM=Alb','-metadata','comment=multi\nline','-metadata','key=a=b','-c:a','flac','tags.flac']);
 generate(['-f','lavfi','-i','sine=d=1:r=8000','-map_metadata','-1','-fflags','+bitexact','-c:a','flac','plain.flac']);
 fixture('mp3/s11-mono-cbr16.mp3','plain.mp3');fixture('mp3/s44-apetag-cbr128.mp3','ape.mp3');fixture('mp3/s44-id3v1-cbr96.mp3','id3v1.mp3');
 generate(['-i','plain.mp3','-c','copy','-metadata','title=Mp3 Title','-metadata','artist=Art=ist;#','-metadata','custom_key=val','-metadata','track=4/9','tags.mp3']);
 generate(['-i','plain.mp3','-c','copy','-id3v2_version','3','-metadata','title=v2.3','-metadata','date=2019','-write_id3v1','1','v23.mp3']);
 generate(['-f','lavfi','-i','sine=d=1:r=8000','-c:a','flac','-metadata','title=Ogg title','-metadata:s:a','artist=OA','tags.ogg']);
 fixture('ogg/vorbis-short.oga','v.oga');fixture('ogg/opus-short.opus','o.opus');fixture('ogg/flac-short.ogg','f.ogg');
 for(const name of ['pcm-tagged-8k','h264-flac-pcm','flac-51-48k','pcm-lavf-8k','rawvideo-gray'])fixture(`matroska/${name}.mkv`,`${name}.mkv`);
 generate(['-f','lavfi','-i','sine=d=1:r=8000','-c:a','pcm_s16le','-metadata','title=T','-metadata','ALBUM ARTIST=x','-metadata:s:a:0','title=StreamT','-metadata:s:a:0','language=ger','gen.mkv']);
 fixture('aac/s44-stereo-with-video.mp4','av.mp4');
 generate(['-i','av.mp4','-c','copy','-metadata','title=MP4 Title','-metadata','artist=Art','-metadata','track=3/10','-metadata','disc=1','-metadata','comment=c=1;#','-metadata','album_artist=AA','-metadata','genre=Rock','-metadata','date=2020','-metadata','foo=bar','tags.mp4']);
 generate(['-i','av.mp4','-c','copy','-metadata','creation_time=2020-01-02T03:04:05Z','-metadata','title=T','created.mp4']);
 generate(['-i','av.mp4','-c','copy','-metadata:s:v','handler_name=My Handler','-metadata:s:a','language=fra','-metadata','encoder=custom','stream.mp4']);
 const corpus=loadH264Mp4Corpus();for(const id of ['manual','multi'])write(`h264-${id}.mp4`,Buffer.from(corpus.inputs.find(row=>row.id===id)!.data,'base64'));
 const inputs=['chap.flac','tags.flac','plain.flac','plain.mp3','ape.mp3','id3v1.mp3','tags.mp3','v23.mp3','tags.ogg','v.oga','o.opus','f.ogg','pcm-tagged-8k.mkv','h264-flac-pcm.mkv','flac-51-48k.mkv','pcm-lavf-8k.mkv','rawvideo-gray.mkv','gen.mkv','av.mp4','tags.mp4','created.mp4','stream.mp4','h264-manual.mp4','h264-multi.mp4'];
 for(const name of inputs){
  await compare(['-i',name,'-f','ffmetadata']);
  await compare(['-i',name,'-bitexact','-f','ffmetadata']);
  await compare(['-i',name,'-map','0','-c','copy','-f','ffmetadata']);
 }
 // Declared input formats.
 for(const [format,name] of [['flac','chap.flac'],['mp3','tags.mp3'],['ogg','tags.ogg'],['matroska','gen.mkv'],['mp4','tags.mp4'],['mov','av.mp4']] as const)await compare(['-f',format,'-i',name,'-f','ffmetadata']);
 // A FLAC file's chapters shift by nothing (start_time 0) and keep the 1/1000 Vorbis time base.
 // -map_metadata -1 also makes chapter metadata manual (copy_chapters without metadata).
 expect(await compare(['-i','chap.flac','-map_metadata','-1','-f','ffmetadata'])).toContain('[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=750\n[CHAPTER]');
 expect(await compare(['-i','chap.flac','-f','ffmetadata'])).toContain('[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=750\ntitle=Intro\n');
},600000);

it('matches Native on every committed MP3, Matroska, WebM, MP4/M4A and Ogg fixture or refuses it before any output',async()=>{
 const directories:[string,RegExp][]=[['mp3',/\.mp3$/],['matroska',/\.mkv$/],['aac',/\.(m4a|mp4|mkv)$/],['alac',/\.m4a$/],['ogg',/\.(ogg|oga|opus)$/],['webm',/\.webm$/],['vorbis',/\.(ogg|mkv|webm)$/]];
 const refusedNames:string[]=[],failedNames:string[]=[];let matched=0;
 for(const [directory,pattern] of directories)for(const entry of readdirSync(resolve('tests/fixtures',directory)).filter(name=>pattern.test(name)).sort()){
  const name=fixture(`${directory}/${entry}`,`sweep-${directory}-${entry}`),args=['-i',name,'-map','0','-c','copy','-f','ffmetadata'],out=`sweep${serial++}`;
  const reference=run([...args,'-y',`${out}.native.txt`]),result=await edge(['-y',...edgeArgs(args),`/${out}.edge.txt`]);
  if(reference.status!==0){expect(result.exitCode,name).toBe(reference.status);expect(existsSync(join(root,`${out}.edge.txt`))).toBe(false);failedNames.push(`${directory}/${entry}`);commands++;continue;}
  if(result.exitCode===0){expect(file(`${out}.edge.txt`)?.toString('latin1'),name).toBe(file(`${out}.native.txt`)!.toString('latin1'));matched++;commands++;continue;}
  expect(result.exitCode,name+JSON.stringify(result.diagnostics)).toBe(1);expect(existsSync(join(root,`${out}.edge.txt`))).toBe(false);refusedNames.push(`${directory}/${entry}`);
 }
 // Refused: MP4 edit lists the demuxer does not trim, and Apple iTunes files with custom "----" items (iTunSMPB).
 expect(refusedNames).toEqual(['aac/s44-stereo-pce-96.m4a','aac/s48-51-pce-256.m4a','aac/s48-5ch-side-224.m4a','aac/s48-71-320.m4a','alac/apple-s16-mono.m4a','alac/apple-s16-stereo.m4a','alac/apple-s24-51.m4a','alac/apple-s24-stereo.m4a']);
 expect(failedNames).toEqual(['vorbis/r-nosetup.ogg']);
 expect(matched).toBeGreaterThanOrEqual(80);
},600000);

it('applies -map_metadata, -map_chapters and -metadata like the ffmpeg CLI, including its failures',async()=>{
 write('meta.txt',META);
 write('other.txt',';FFMETADATA1\ntitle=Other\nencoder=theirs\ncreation_time=now\ncompany_name=c\nproduct_name=p\nproduct_version=v\nkeep=1\n[CHAPTER]\nTIMEBASE=1/90000\nSTART=900\nEND=180000\ntitle=O1\n');
 const av='av.mp4';
 const cases:string[][]=[
  [],['-map_metadata','1'],['-map_metadata','1:g'],['-map_metadata','1g'],['-map_metadata','-1'],['-map_metadata','-1','-map_chapters','-1'],
  ['-map_metadata','1:s:0'],['-map_metadata','1:s:d:1'],['-map_metadata','1:c:1'],['-map_metadata','1:c'],['-map_metadata','1:c1'],
  ['-map_metadata','1','-map_metadata','0'],['-map_metadata','0','-map_metadata','1'],['-map_metadata','2'],['-map_metadata','2:c:0','-map_chapters','1'],
  ['-map_chapters','1'],['-map_chapters','2'],['-map_chapters','-1'],['-map_chapters','-5'],['-map_chapters','0'],
  ['-map_chapters','1','-map_metadata','-1:c'],['-map_metadata:g','-1'],['-map_metadata:s:a','-1','-map','0','-c','copy'],
  ['-map','0','-c','copy','-map_metadata:s:a','1:s:1'],['-map','0','-map','1','-c','copy','-map_metadata:s','1:s:0'],['-map','0:a','-map','1:1','-c','copy','-map_metadata:s:d','2:g'],
  ['-metadata','title=CLI','-metadata','artist=','-metadata','new=1'],['-metadata:g','x=y'],['-metadata','encoder=mine','-metadata','encoder-extra=1'],
  ['-map','0','-c','copy','-metadata:s:a','language=spa','-metadata:s','all=1','-metadata:s:v:0','handler_name='],
  ['-map_chapters','1','-metadata:c:1','title=New','-metadata:c:0','title=','-metadata:c','added=1'],
  ['-map_chapters','2','-metadata:c:0','x=1'],['-metadata','key=\u00e9\u00e8=\n;#\\'],['-map_metadata','1','-bitexact'],
  ['-map','1','-c','copy'],['-map','1:d','-c:d','copy'],['-map','1:1?','-map','0:s?','-c','copy'],['-map','2?','-c','copy','-an','-vn'],['-map','0','-c:v','copy','-c:a','copy'],
  ['-map','0','-acodec','copy','-vcodec','copy'],['-map','0','-c','copy','-c:0','copy'],
 ];
 for(const extra of cases)await compare(['-i',av,'-i','meta.txt','-i','other.txt',...extra,'-f','ffmetadata']);
 // The chapters of the first input that has any are copied by default; -map_chapters picks another.
 await compare(['-i','chap.flac','-i','other.txt','-f','ffmetadata']);
 await compare(['-i','chap.flac','-i','other.txt','-map_chapters','1','-map_metadata','1','-f','ffmetadata']);
 const failures:[string[],string][]=[
  [['-map_metadata','5'],'Invalid input file index 5 while processing metadata maps'],
  [['-map_metadata','1:s:a'],'Stream specifier a does not match  any streams.'],
  [['-map_metadata','0:c:0'],'Invalid chapter index 0 while processing metadata maps.'],
  [['-map_metadata','1:c:9'],'Invalid chapter index 9 while processing metadata maps.'],
  [['-map_metadata','1:p:0'],'Invalid program index 0 while processing metadata maps.'],
  [['-map_metadata:p:1','1'],'Invalid program index 1 while processing metadata maps.'],
  [['-map_metadata:c:0','1'],'Invalid chapter index 0 while processing metadata maps.'],
  [['-map_metadata','1:x'],'Invalid metadata type x.'],
  [['-map_metadata','1:sx'],'Invalid metadata specifier x.'],
  [['-map_metadata:q','1'],'Invalid metadata type q.'],
  [['-map_chapters','3'],'Invalid input file index 3 in chapter mapping.'],
  [['-map_chapters','2','-map_metadata:c','1:g'],'Invalid chapter index 0 while processing metadata maps.'],
  [['-metadata','novalue'],"No '=' character in metadata string novalue."],
  [['-metadata:c:5','a=b'],'Invalid chapter index 5 in metadata specifier.'],
  [['-metadata:p:0','a=b'],'Invalid program index 0 in metadata specifier.'],
  [['-metadata:t','a=b'],'Invalid metadata type t.'],
  [['-map','3'],'Invalid input file index: 3.'],
  [['-map','0:s'],"Stream map '' matches no streams."],
  [['-map','2','-c','copy'],"Stream map '' matches no streams."],
 ];
 for(const [extra,message] of failures)await failsLikeNative(['-i',av,'-i','meta.txt','-i','other.txt',...extra,'-f','ffmetadata'],234,message);
},600000);

it('maps ffmetadata metadata into MP4 to Matroska H.264 stream copy and refuses what the muxers do not write',async()=>{
 write('meta.txt',META);
 write('nochap.txt',';FFMETADATA1\ntitle=Meta Title\nartist=Someone\nencoder-x=drop\n[STREAM]\ntitle=Video track\nlanguage=eng\nhandler_name=Meta handler\n');
 write('utf8.txt',';FFMETADATA1\ntitle=\u65e5\u672c\u8a9e \u00e9\n[STREAM]\nlanguage=jpn\n');
 const corpus=loadH264Mp4Corpus();for(const id of ['manual','multi','cabac-0'])write(`h264-${id}.mp4`,Buffer.from(corpus.inputs.find(row=>row.id===id)!.data,'base64'));
 generate(['-i','h264-manual.mp4','-c','copy','-metadata','title=T\u00e9e','-metadata','artist=A','-metadata','track=2/5','-metadata:s:v','handler_name=H\u00e9 \u65e5\u672c','h264-itunes.mp4']);
 await compare(['-i','h264-itunes.mp4','-map','0','-c','copy','-f','ffmetadata']);
 const cases:string[][]=[
  ['-i','h264-manual.mp4','-i','nochap.txt','-map_metadata','1'],
  ['-i','h264-manual.mp4','-i','nochap.txt'],
  ['-i','h264-manual.mp4','-i','nochap.txt','-map_metadata','1','-map_metadata:s:0','1:s:0'],
  ['-i','h264-manual.mp4','-i','nochap.txt','-map_metadata:s:v','1:s:0'],
  ['-i','h264-manual.mp4','-i','nochap.txt','-map_metadata','-1'],
  ['-i','h264-manual.mp4','-i','nochap.txt','-map_metadata','1','-metadata','comment=hello','-metadata:s:v:0','title=X'],
  ['-i','h264-manual.mp4','-i','meta.txt','-map_metadata','1','-map_chapters','-1'],
  ['-i','h264-manual.mp4','-i','meta.txt','-map_metadata','1:s:1','-map_chapters','-1'],
  ['-i','h264-multi.mp4','-i','nochap.txt','-map','0','-map_metadata','1','-map_metadata:s:1','1:s:0'],
  ['-i','h264-cabac-0.mp4','-i','utf8.txt','-map_metadata','1','-map_metadata:s','1:s:0'],
  ['-f','mp4','-i','h264-manual.mp4','-f','ffmetadata','-i','nochap.txt','-map_metadata','1'],
  ['-i','h264-manual.mp4','-metadata','title=single input','-metadata:s:v','language=deu'],
  ['-i','h264-manual.mp4','-map_metadata','-1'],
  ['-i','h264-itunes.mp4'],['-i','h264-itunes.mp4','-map_metadata','0'],['-i','h264-itunes.mp4','-i','utf8.txt','-map_metadata:s:0','1:g'],
 ];
 for(const args of cases)await compare([...args,'-c','copy','-bitexact','-f','matroska'],'mkv');
 await failsLikeNative(['-i','h264-manual.mp4','-i','nochap.txt','-map_metadata','1:s:a','-c','copy','-bitexact','-f','matroska'],234,'Stream specifier a does not match  any streams.','mkv');
 // The port's Matroska and MP4 muxers write no chapters (and the MP4 muxer no udta tags): refused before any output.
 await refused(['-i','h264-manual.mp4','-i','meta.txt','-map_metadata','1','-c','copy','-bitexact','-f','matroska'],/does not write chapters/,'mkv');
 await refused(['-i','h264-manual.mp4','-i','meta.txt','-map_chapters','1','-c','copy','-bitexact','-f','matroska'],/does not write chapters/,'mkv');
 await refused(['-i','h264-manual.mp4','-i','nochap.txt','-map_metadata','1','-c','copy','-bitexact','-f','mp4'],/mp4\/mov muxer port writes no udta/,'mp4');
 await refused(['-i','h264-manual.mp4','-i','nochap.txt','-map_metadata','1','-c','copy','-bitexact','-f','mov'],/mp4\/mov muxer port writes no udta/,'mov');
 await failsLikeNative(['-i','h264-manual.mp4','-i','nochap.txt','-metadata:c:0','a=b','-map_chapters','1','-c','copy','-bitexact','-f','matroska'],234,'Invalid chapter index 0 in metadata specifier.','mkv');
 write('creation.txt',';FFMETADATA1\ncreation_time=2020-01-01T00:00:00Z\n');
 await refused(['-i','h264-manual.mp4','-i','creation.txt','-map_metadata','1','-c','copy','-bitexact','-f','matroska'],/DateUTC/,'mkv');
 write('dash.txt',';FFMETADATA1\nbad-key=1\n');
 await refused(['-i','h264-manual.mp4','-i','dash.txt','-map_metadata','1','-c','copy','-bitexact','-f','matroska'],/metadata key for Matroska output/,'mkv');
},600000);

it('refuses unported shapes before any output, matches through the Node CLI launcher and refuses the timed backend',async()=>{
 write('meta.txt',META);
 fixture('aac/s44-stereo-with-video.mp4','av.mp4');
 write('tone.wav',Buffer.alloc(0));generate(['-f','lavfi','-i','sine=d=0.2:r=8000','-c:a','pcm_s16le','tone.wav']);
 await refused(['-i','tone.wav','-f','ffmetadata'],/not an implemented metadata source/);
 await refused(['-f','wav','-i','tone.wav','-f','ffmetadata'],/Input format "wav" is not implemented/);
 await refused(['-i','av.mp4','-map','0','-f','ffmetadata'],/must be stream copied/);
 await refused(['-i','av.mp4','-c:s','copy','-f','ffmetadata'],/Automatic subtitle stream selection/);
 await refused(['-i','av.mp4','-ss','1','-f','ffmetadata'],/Unsupported output option for ffmetadata output: -ss/);
 await refused(['-i','av.mp4','-map_metadata','0x1','-f','ffmetadata'],/Unsupported -map_metadata value/);
 await refused(['-i','av.mp4','-map','0:m:language:eng','-c','copy','-f','ffmetadata'],/Unsupported stream specifier/);
 await refused(['-i','av.mp4','-map','-0:a','-f','ffmetadata'],/negative maps/);
 await refused(['-f','ffmetadata','-i','meta.txt','-c:a','pcm_s16le','-f','wav'],/ffmetadata demuxer is implemented for -f ffmetadata output/,'wav');
 await refused(['-i','meta.txt','-i','av.mp4','-map','1','-c','copy','-bitexact','-f','matroska'],/as the second input/,'mkv');
 // The same bytes through the Node CLI launcher.
 for(const args of [['-i','meta.txt','-f','ffmetadata'],['-i','av.mp4','-i','meta.txt','-map','0','-c','copy','-map_metadata','1','-map_chapters','1','-metadata:c:0','title=cli','-f','ffmetadata']]){
  const name=`cli${serial++}`;
  const reference=run([...args,'-y',`${name}.native.txt`]);expect(reference.status,reference.stderr).toBe(0);
  const result=launcher(['-y',...edgeArgs(args),`/${name}.edge.txt`]);
  expect(result.status,result.stdout+result.stderr).toBe(0);
  expect(file(`${name}.edge.txt`)).toEqual(file(`${name}.native.txt`));commands++;
 }
 const failure=launcher(['-y','-i','/meta.txt','-metadata','oops','-f','ffmetadata','/clifail.txt']);
 expect(failure.status).toBe(234);expect(existsSync(join(root,'clifail.txt'))).toBe(false);
 const filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
 const storage=()=>({async append(){throw new Error('unused');},async read(){throw new Error('unused');},async close(){}});
 const timed=new FFmpeg({filesystem,backend:createTimedVideoBackend({storage:storage as never,limits:{numericProfile:'darwin-arm64',maxEvents:64}}),budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:4,maxCpuTimeMs:10000}});
 const result=await timed.exec(['-i','/meta.txt','-f','ffmetadata','/timed.txt']);
 expect(result.exitCode).not.toBe(0);expect(existsSync(join(root,'timed.txt'))).toBe(false);
 expect(readdirSync(root).filter(name=>name.startsWith('r')&&name.includes('.edge.'))).toEqual([]);
},300000);
