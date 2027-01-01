import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {copyFileSync,existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {execFileSync,spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,MpegTsInput,mpegTsFormatSection,mpegTsStreamSections,probeMpegTsInput} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {loadH264Module} from '../helpers/h264-corpus.js';
import {pinnedReference} from '../helpers/reference-identity.js';
// @ts-expect-error untyped fixture generator
import {build,largeCases} from '../fixtures/mpegts/generate.mjs';

const ffmpeg=resolve('.build/reference/ffmpeg'),ffprobe=resolve('.build/reference/ffprobe'),fixtures=resolve('tests/fixtures/mpegts');
const committed=readdirSync(fixtures).filter(name=>name.endsWith('.m2t')).map(name=>name.slice(0,-4)).sort();
const handle=(data:Uint8Array)=>Object.freeze({size:BigInt(data.length),async readAt(offset:bigint,length:number){return data.slice(Number(offset),Number(offset)+length);}});
let directory='',frontend:FFmpeg;const names:string[]=[];
const native=(args:string[])=>spawnSync(ffmpeg,['-v','error','-nostdin','-y',...args],{maxBuffer:1<<28,timeout:120000});
async function edge(args:string[]){const result=await frontend.exec(args);return (result.error??null) as (Error&{code?:string})|null;}
async function info(name:string){const bytes=new Uint8Array(readFileSync(join(directory,name+'.ts'))),signal=new AbortController().signal;return (await MpegTsInput.open(handle(bytes),{maxReadBytes:65536,signal,probeScore:await probeMpegTsInput(handle(bytes),signal)})).info;}
beforeAll(async()=>{
 pinnedReference();
 directory=mkdtempSync(join(tmpdir(),'edge-mpegts-'));
 for(const name of committed){copyFileSync(join(fixtures,name+'.m2t'),join(directory,name+'.ts'));names.push(name);}
 for(const entry of largeCases as [string,unknown,unknown,string[]][]){build(entry,directory,join(directory,entry[0]+'.ts'));names.push(entry[0]);}
 // Derived inputs: a file cut inside a packet (partial final PES) and one with leading junk (resync, probe score).
 const cut=readFileSync(join(fixtures,'h264-b2-mp3-44k.m2t')).subarray(0,30001);writeFileSync(join(directory,'cut-b2-mp3-44k.ts'),cut);names.push('cut-b2-mp3-44k');
 const long=readFileSync(join(fixtures,'h264-long-mp3-vbr.m2t')),junk=Buffer.alloc(77+long.length);for(let i=0;i<77;i++)junk[i]=(i*37+11)&255;long.copy(junk,77);writeFileSync(join(directory,'junk-long-mp3-vbr.ts'),junk);names.push('junk-long-mp3-vbr');
 const module=new WebAssembly.Module(loadH264Module());
 const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:1<<20});
 frontend=new FFmpeg({filesystem,backend:createMediaBackend({h264:{module,maxMemoryBytes:67108864,maxPacketBytes:8388608,maxFrameBytes:8388608,maxDisplayBytes:50331648,maxNalUnits:16384}}),budget:{maxResidentBytes:1<<28,maxBufferBytes:1<<20,maxPendingPackets:64,maxCpuTimeMs:600000}});
},300000);
afterAll(()=>{if(directory)rmSync(directory,{recursive:true,force:true});});
/** Every command runs on both sides; byte-identical output, or a refusal with no output where native succeeds. */
let commandCount=0;
async function compare(name:string,outputArgs:string[],extension:string,inputArgs:string[]=[]){
 const input=join(directory,name+'.ts'),base=`${name}-${[...inputArgs,...outputArgs].join('_').replace(/[^a-z0-9]+/gi,'_')}`,nativeFile=join(directory,base+'.native.'+extension),edgeFile='/'+base+'.edge.'+extension;
 const result=native([...inputArgs,'-i',input,...outputArgs,nativeFile]);expect(result.status,name+' native '+outputArgs.join(' ')+String(result.stderr)).toBe(0);
 const error=await edge(['-y',...inputArgs,'-i','/'+name+'.ts',...outputArgs,edgeFile]);commandCount++;
 expect(error,name+' '+outputArgs.join(' ')).toBeNull();
 expect(readFileSync(join(directory,edgeFile.slice(1))).equals(readFileSync(nativeFile)),`${name} ${outputArgs.join(' ')}`).toBe(true);
}
const audioNames=(n:string)=>!n.startsWith('h264-main')&&n!=='h264-notiming'&&n!=='hd-main';
describe('MPEG-TS demuxer against the pinned reference',()=>{
 afterAll(()=>{console.log(`mpegts differential: ${commandCount} CLI commands compared byte for byte`);});
 it('reproduces ffprobe -show_streams -show_format for every analyzed fixture',async()=>{
  let compared=0;
  for(const name of names){
   if(name==='h264-aac')continue;
   const text=execFileSync(ffprobe,['-v','error','-show_streams','-show_format',join(directory,name+'.ts')]).toString().replace(/^filename=.*$/m,`filename=${name}.ts`);
   const parsed=await info(name);
   expect(mpegTsStreamSections(parsed)+mpegTsFormatSection(parsed,name+'.ts'),name).toBe(text);compared++;
  }
  expect(compared).toBe(names.length-1);
 },300000);
 it('copies packets to framecrc and framemd5 byte for byte (default selection, -map 0, single streams)',async()=>{
  let commands=0;
  for(const name of names){
   if(name==='h264-aac')continue;
   for(const format of ['framecrc','framemd5']){await compare(name,['-c','copy','-f',format],format);commands++;}
   await compare(name,['-map','0','-c','copy','-f','framecrc'],'crc');commands++;
   if(!name.startsWith('mp')){await compare(name,['-map','0:v','-c:v','copy','-f','framecrc'],'crc');commands++;}
   if(audioNames(name)){await compare(name,['-map','0:a','-c:a','copy','-f','framemd5'],'md5');commands++;}
  }
  expect(commands).toBeGreaterThan(40);
 },600000);
 it('decodes H.264 to framemd5 and framecrc and MP3 to WAV byte for byte',async()=>{
  let commands=0;
  for(const name of names){
   if(name.startsWith('cut-')){
    // The last access unit is cut short: native conceals it, the OpenH264 module reports an error and no output remains.
    const error=await edge(['-y','-i','/'+name+'.ts','-map','0:v','-f','framemd5','/cut.md5']);expect(error?.code).toBe('invalid-data');expect(existsSync(join(directory,'cut.md5'))).toBe(false);
   }else if(!name.startsWith('mp')){await compare(name,['-map','0:v','-f','framemd5'],'md5');await compare(name,['-an','-f','framecrc'],'crc');commands+=2;}
   if(audioNames(name)&&name!=='mp2-44k'&&name!=='h264-aac'){await compare(name,['-map','0:a','-f','wav'],'wav');await compare(name,['-vn','-c:a','pcm_f32le','-f','wav'],'wav');await compare(name,['-map','0:a','-f','s16le'],'raw');commands+=3;}
  }
  expect(commands).toBeGreaterThan(30);
 },600000);
 it('copies the video of a TS carrying AAC while refusing to select the AAC stream',async()=>{
  await compare('h264-aac',['-map','0:v','-c','copy','-f','framecrc'],'crc');
  await compare('h264-aac',['-an','-f','framemd5'],'md5');
  for(const args of [['-c','copy','-f','framecrc'],['-map','0:a','-f','wav'],['-map','0','-c','copy','-f','framemd5']]){
   const file='/aac-refused-'+args.length+'.out',error=await edge(['-y','-i','/h264-aac.ts',...args,file]);
   expect(error?.code,args.join(' ')).toBe('unsupported-command');expect(existsSync(join(directory,file.slice(1)))).toBe(false);
  }
 },120000);
 it('covers declared input, codec and stream-specifier spellings, -bitexact and the Node launcher',async()=>{
  const variants:[string,string[],string,string[]?][]=[
   ['h264-b2-mp3-44k',['-c','copy','-f','framecrc'],'crc',['-f','mpegts']],
   ['h264-m2ts-mp3-48k',['-codec','copy','-bitexact','-f','framemd5'],'md5'],
   ['h264-long-mp3-vbr',['-map','0:1','-map','0:0','-c','copy','-f','framecrc'],'crc'],
   ['h264-wrap-mp3-32k',['-vcodec','copy','-acodec','copy','-f','framecrc'],'crc'],
   ['h264-main-b1-fec204',['-an','-map','0:v:0','-c:v','copy','-f','framecrc'],'crc'],
   ['mp3-16k-probe',['-vn','-c:a','pcm_s24le','-f','wav'],'wav'],
   ['h264-wrap-mp3-32k',['-map','0:v','-c:v','rawvideo','-bitexact','-f','framemd5'],'md5']
  ];
  for(const [name,args,extension,input] of variants)await compare(name,args,extension,input??[]);
  let launched=0;
  for(const [name,args,extension] of [['h264-b2-mp3-44k',['-c','copy','-f','framecrc'],'crc'],['h264-b2-mp3-44k',['-map','0:v','-f','framemd5'],'md5'],['mp3-22k-probe',['-f','wav'],'wav']] as const){
   const output=`launcher-${launched}.${extension}`;rmSync(join(directory,output),{force:true});
   const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',directory,'--h264-wasm','.build/codecs/openh264/openh264.wasm','--','-i',`/${name}.ts`,...args,`/${output}`],{encoding:'utf8',timeout:120000});
   expect(run.status,run.stderr).toBe(0);
   const reference=native(['-i',join(directory,`${name}.ts`),...args,join(directory,`native-${output}`)]);expect(reference.status).toBe(0);
   expect(readFileSync(join(directory,output)).equals(readFileSync(join(directory,`native-${output}`))),`${name} ${args.join(' ')}`).toBe(true);launched++;
  }
  expect(launched).toBe(3);
 },300000);
 it('fails like native when every mapped stream is disabled',async()=>{
  const result=native(['-i',join(directory,'h264-main-b1.ts'),'-vn','-map','0:v','-c','copy','-f','framecrc',join(directory,'none.crc')]);expect(result.status).toBe(234);
  const error=await edge(['-y','-i','/h264-main-b1.ts','-vn','-map','0:v','-c','copy','-f','framecrc','/none.crc']);
  expect(error?.message).toBe('Output file does not contain any stream');expect((error as {exitCode?:number}|null)?.exitCode).toBe(234);expect(existsSync(join(directory,'none.crc'))).toBe(false);
 });
 it('refuses layer II decoding and seeking before any output exists, while native proceeds',async()=>{
  for(const [name,args] of [['mp2-44k',['-f','wav']],['h264-b2-mp3-44k',['-ss','0.1','-c','copy','-f','framecrc']],['h264-m2ts-mp3-48k',['-ss','0.2','-f','framemd5']]] as const){
   const seek=args[0]==='-ss',input=join(directory,name+'.ts');
   const result=native(seek?['-ss',args[1]!,'-i',input,...args.slice(2),join(directory,'native-refused.out')]:['-i',input,...args,join(directory,'native-refused.out')]);expect(result.status,name).toBe(0);
   const file='/refused-'+name+'.out',error=await edge(seek?['-y','-ss',args[1]!,'-i','/'+name+'.ts',...args.slice(2),file]:['-y','-i','/'+name+'.ts',...args,file]);
   expect(error?.code,name).toBe('unsupported-command');expect(existsSync(join(directory,file.slice(1)))).toBe(false);
  }
 },120000);
});
