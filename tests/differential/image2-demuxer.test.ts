import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {FFmpeg,InputNotFoundError} from '@edge-ffmpeg/core';
import type {ReadHandle} from '@edge-ffmpeg/core';
import {createMediaBackend,FFprobe} from '@edge-ffmpeg/avformat';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {collectingOutput} from '../helpers/output.js';
import {image2Sequences} from '../helpers/image2-demuxer-cases.js';
import type {Image2Sequence} from '../helpers/image2-demuxer-cases.js';
pinnedReference();
const ffmpeg=resolve('.build/reference/ffmpeg'),ffprobe=resolve('.build/reference/ffprobe');
let root:string,sequences:Image2Sequence[];
/** Every file both sides can see: Native under root, Edge under the virtual root. */
const files=new Map<string,Uint8Array>();
const put=(name:string,data:Uint8Array)=>{files.set(name,data);mkdirSync(dirname(join(root,name)),{recursive:true});writeFileSync(join(root,name),data);};
beforeAll(()=>{
 root=mkdtempSync(join(tmpdir(),'edge-image2-demux-'));
 sequences=image2Sequences();
 for(const sequence of sequences)for(const [name,data] of sequence.files)put(name,data);
},180000);
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const arithmetic=referencePixelArithmetic();
interface Run {readonly exitCode:number;readonly stdout:Uint8Array;readonly committed:boolean;readonly diagnostics:unknown}
async function edge(argv:readonly string[]):Promise<Run>{
 const sink=collectingOutput();let opens=0;
 const engine=new FFmpeg({filesystem:{
  async openRead(path){const data=files.get(path.replace(/^\/+/,''));if(!data)throw new InputNotFoundError(path);opens++;const handle:ReadHandle={size:BigInt(data.length),async readAt(offset,length){return data.slice(Number(offset),Number(offset)+Math.min(length,4093));}};return handle;},
  async openWrite(){return sink.output;}},
 backend:createMediaBackend({pixelArithmetic:arithmetic}),budget:{maxResidentBytes:64<<20,maxBufferBytes:1<<20,maxCpuTimeMs:60000,maxPendingPackets:8}});
 const result=await engine.exec(argv.map(value=>value==='OUT'?'/out':value));
 expect(opens).toBeGreaterThanOrEqual(0);
 return {exitCode:result.exitCode,stdout:sink.committed?sink.bytes():new Uint8Array(),committed:sink.committed,diagnostics:result.diagnostics};
}
/** Native runs in the fixture root with relative names; OUT is its stdout. */
function native(argv:readonly string[]){
 const result=spawnSync(ffmpeg,['-nostdin','-v','error',...argv.map(value=>value==='OUT'?'pipe:1':value)],{cwd:root,timeout:30000,maxBuffer:1<<26});
 expect(result.error).toBeUndefined();return result;
}
/** Edge sees the same argv with every input name made absolute. */
const virtual=(argv:readonly string[])=>argv.map((value,i)=>argv[i-1]==='-i'?'/'+value:value);
async function compare(argv:readonly string[],label=argv.join(' ')):Promise<{status:number|null}>{
 const reference=native(argv),actual=await edge(virtual(argv));
 expect(actual.exitCode,label+'\n'+String(reference.stderr)+JSON.stringify(actual.diagnostics)).toBe(reference.status);
 expect(Buffer.from(actual.stdout).equals(reference.stdout),label).toBe(true);
 return {status:reference.status};
}
describe('image2 demuxer against the pinned Native ffmpeg',()=>{
 it('decodes every sequence to framemd5, framecrc and rawvideo at the default and explicit frame rates',async()=>{
  let count=0;
  for(const sequence of sequences)for(const output of [['-f','framemd5'],['-bitexact','-f','framecrc'],['-f','rawvideo'],['-frames:v','2','-f','framecrc']])for(const rate of [[],['-framerate','7'],['-framerate','30000/1001']]){
   expect((await compare([...sequence.before,...rate,'-i',sequence.pattern,...output,'OUT'])).status).toBe(0);count++;
  }
  expect(count).toBe(sequences.length*12);
 },600000);
 it('stream copies every sequence to framecrc, framemd5, rawvideo and image2pipe (whole files as packets)',async()=>{
  let count=0;
  for(const sequence of sequences)for(const output of [['-c','copy','-f','framecrc'],['-c:v','copy','-bitexact','-f','framemd5'],['-c','copy','-f','rawvideo'],['-c','copy','-f','image2pipe'],['-framerate','12','-c','copy','-f','framecrc']]){
   if(sequence.codec==='gif'&&output.includes('image2pipe'))continue;
   const rate=output[0]==='-framerate'?output.slice(0,2):[],rest=output[0]==='-framerate'?output.slice(2):output;
   expect((await compare([...sequence.before,...rate,'-i',sequence.pattern,...rest,'OUT'])).status).toBe(0);count++;
  }
  expect(count).toBe(sequences.length*5-1);
 },600000);
 it('follows start_number, start_number_range, the -f image2 single-file fallback, pattern_type and -loop',async()=>{
  const bmp='b%d.bmp',ppm='pp%d.ppm';
  const cases:readonly (readonly string[])[]=[
   ['-start_number','2','-i',ppm,'-c','copy','-f','framecrc','OUT'],
   ['-start_number','3','-start_number_range','2','-i',bmp,'-f','framemd5','OUT'],
   ['-start_number','0','-start_number_range','1','-i',bmp,'-f','framecrc','OUT'],
   ['-start_number','5','-i',bmp,'-f','framecrc','OUT'],
   ['-start_number','-3','-i',bmp,'-f','framecrc','OUT'],
   ['-start_number','1e0','-start_number_range','max','-i',ppm,'-f','framecrc','OUT'],
   ['-start_number','99999999999','-i',ppm,'-f','framecrc','OUT'],
   ['-start_number_range','0','-i',ppm,'-f','framecrc','OUT'],
   ['-start_number','abc','-i',ppm,'-f','framecrc','OUT'],
   ['-f','image2','-i','b1.bmp','-f','framecrc','OUT'],
   ['-f','image2','-i','pp3.ppm','-c','copy','-f','framecrc','OUT'],
   ['-f','image2','-i','missing.ppm','-f','framecrc','OUT'],
   ['-i','nothing%d.ppm','-f','framecrc','OUT'],
   ['-i','b*.bmp','-f','framecrc','OUT'],
   ['-f','image2','-pattern_type','none','-i','pp2.ppm','-f','framecrc','OUT'],
   ['-pattern_type','none','-i',ppm,'-f','framecrc','OUT'],
   ['-pattern_type','sequence','-i',ppm,'-f','framecrc','OUT'],
   ['-f','image2','-pattern_type','glob','-i','pp4.ppm','-c','copy','-f','framecrc','OUT'],
   ['-pattern_type','0','-i',ppm,'-f','framecrc','OUT'],
   ['-pattern_type','5','-i',ppm,'-f','framecrc','OUT'],
   ['-pattern_type','default','-i',ppm,'-f','framecrc','OUT'],
   ['-loop','1','-i',ppm,'-frames:v','11','-c','copy','-f','framecrc','OUT'],
   ['-loop','true','-framerate','3','-i',bmp,'-frames:v','9','-f','framemd5','OUT'],
   ['-loop','1','-f','image2','-i','b2.bmp','-frames:v','3','-f','rawvideo','OUT'],
   ['-loop','0','-i',bmp,'-f','framecrc','OUT'],
   ['-loop','2','-i',bmp,'-f','framecrc','OUT'],
   ['-framerate','0','-i',bmp,'-f','framecrc','OUT'],
   ['-framerate','ntsc','-i',bmp,'-f','framecrc','OUT'],
   ['-framerate','1/2','-i',bmp,'-c','copy','-f','framecrc','OUT'],
   ['-i',bmp,'-frames:v','0','-f','framecrc','OUT'],
   ['-i',bmp,'-c','copy','-frames:v','0','-f','framemd5','OUT'],
   ['-c:v','ppm','-i',bmp,'-f','framecrc','OUT'],
   ['-c:v','bmp','-f','image2','-i','jg%d.gif','-f','framecrc','OUT'],
  ];
  const statuses=new Set<number|null>();for(const argv of cases)statuses.add((await compare(argv)).status);
  expect([...statuses].sort()).toEqual([0,222,234,254,69]);
 },300000);
 it('ends demuxing at a missing or empty image and applies the decoder error policy like Native',async()=>{
  const b=sequences[0]!.files,p=sequences.find(sequence=>sequence.pattern==='pp%d.ppm')!.files,q=sequences.find(sequence=>sequence.pattern==='q3%d.qoi')!.files;
  // A gap: 1, 2, 3 and 5 exist; the exponential search finds 5, reading stops at 4.
  put('gap/a1.ppm',p.get('pp1.ppm')!);put('gap/a2.ppm',p.get('pp2.ppm')!);put('gap/a3.ppm',p.get('pp3.ppm')!);put('gap/a5.ppm',p.get('pp4.ppm')!);
  put('empty/e1.bmp',b.get('b1.bmp')!);put('empty/e2.bmp',new Uint8Array(0));put('empty/e3.bmp',b.get('b3.bmp')!);
  put('empty0/e1.bmp',new Uint8Array(0));put('empty0/e2.bmp',b.get('b2.bmp')!);
  put('bad/x1.bmp',b.get('b1.bmp')!);put('bad/x2.bmp',b.get('b2.bmp')!.subarray(0,100));put('bad/x3.bmp',b.get('b3.bmp')!);put('bad/x4.bmp',b.get('b4.bmp')!);
  put('bad0/x1.bmp',b.get('b1.bmp')!.subarray(0,100));put('bad0/x2.bmp',b.get('b2.bmp')!.subarray(0,60));put('bad0/x3.bmp',b.get('b3.bmp')!);
  put('badp/y1.ppm',p.get('pp1.ppm')!);put('badp/y2.ppm',Uint8Array.from([80,54,10,49,50,32]));put('badp/y3.ppm',p.get('pp3.ppm')!);
  const badChannels=q.get('q32.qoi')!.slice();badChannels[12]=5;const zeroWidth=q.get('q32.qoi')!.slice();zeroWidth.fill(0,4,8);
  put('badq/z1.qoi',q.get('q31.qoi')!);put('badq/z2.qoi',badChannels);put('badq/z3.qoi',q.get('q33.qoi')!);
  put('badw/z1.qoi',q.get('q31.qoi')!);put('badw/z2.qoi',zeroWidth);put('badw/z3.qoi',q.get('q33.qoi')!);
  const cases:readonly (readonly string[])[]=[
   ['-i','gap/a%d.ppm','-c','copy','-f','framecrc','OUT'],['-i','gap/a%d.ppm','-f','framemd5','OUT'],
   ['-xerror','-i','gap/a%d.ppm','-c','copy','-f','framecrc','OUT'],['-xerror','-i','gap/a%d.ppm','-f','rawvideo','OUT'],
   ['-i','empty/e%d.bmp','-c','copy','-f','framecrc','OUT'],['-i','empty/e%d.bmp','-f','framecrc','OUT'],
   ['-i','empty0/e%d.bmp','-f','framecrc','OUT'],['-i','empty0/e%d.bmp','-c','copy','-f','framecrc','OUT'],
   ['-pattern_type','none','-i','pp%d.ppm','-c','copy','-f','framecrc','OUT'],
   ['-i','bad/x%d.bmp','-f','framecrc','OUT'],['-i','bad/x%d.bmp','-f','rawvideo','OUT'],['-xerror','-i','bad/x%d.bmp','-f','framecrc','OUT'],
   ['-max_error_rate','0.1','-i','bad/x%d.bmp','-f','framecrc','OUT'],['-i','bad/x%d.bmp','-c','copy','-f','framecrc','OUT'],
   ['-i','bad0/x%d.bmp','-f','framecrc','OUT'],['-xerror','-i','bad0/x%d.bmp','-f','framecrc','OUT'],
   ['-i','badp/y%d.ppm','-f','framemd5','OUT'],['-i','badq/z%d.qoi','-f','framecrc','OUT'],['-xerror','-i','badq/z%d.qoi','-f','framecrc','OUT'],
   ['-i','badw/z%d.qoi','-f','framecrc','OUT'],['-xerror','-i','badw/z%d.qoi','-f','framecrc','OUT'],['-xerror','-i','badp/y%d.ppm','-f','framecrc','OUT'],
  ];
  const statuses=new Set<number|null>();for(const argv of cases)statuses.add((await compare(argv)).status);
  expect([...statuses].sort()).toEqual([0,183,234,254,69]);
 },300000);
 it('refuses unported requests before any output is opened',async()=>{
  put('r/q1.qoi',sequences.find(sequence=>sequence.pattern==='q3%d.qoi')!.files.get('q31.qoi')!.subarray(0,30));put('r/x1.png',Uint8Array.from([137,80,78,71]));put('r/t1.tif',Uint8Array.from([73,73,42,0]));put('r/w1.webp',Uint8Array.from([82,73,70,70]));put('r/d1.dat',sequences[0]!.files.get('b1.bmp')!);
  const cases:readonly [readonly string[],RegExp][]=[
   [['-i','/r/x%d.png','-f','framecrc','OUT'],/png decoder/],
   [['-i','/r/q%d.qoi','-f','framecrc','OUT'],/truncated QOI/],
   [['-f','image2','-i','/r/d%d.dat','-f','framecrc','OUT'],/per-packet format probing/],
   [['-ts_from_file','1','-i','/b%d.bmp','-f','framecrc','OUT'],/ts_from_file/],
   [['-frame_size','100','-i','/b%d.bmp','-f','framecrc','OUT'],/frame_size/],
   [['-f','image2','-pattern_type','glob','-i','/b*.bmp','-f','framecrc','OUT'],/glob/],
   [['-loop','1','-i','/b%d.bmp','-f','framecrc','OUT'],/loop/],
   [['-i','/b%d.bmp','-vf','hflip','-f','framecrc','OUT'],/-vf/],
   [['-i','/b%d.bmp','-pix_fmt','rgb24','-f','rawvideo','OUT'],/pix_fmt/],
   [['-i','/b%d.bmp','OUT'],/explicit -f/],
   [['-i','/b%d.bmp','-c:v','bmp','-f','image2pipe','OUT'],/image2pipe/],
   [['-c:v','gif','-f','image2','-i','/jg%d.gif','-c','copy','-f','image2pipe','OUT'],/gif muxer/],
   [['-i','/b%d.bmp','-i','/pp%d.ppm','-f','framecrc','OUT'],/single-input/],
   [['-export_path_metadata','1','-i','/b%d.bmp','-c','copy','-f','framecrc','OUT'],/export_path_metadata/],
  ];
  // The webp decoder is ported (tests/differential/webp-decoder.test.ts): a broken picture follows Native's statuses.
  await compare(['-i','r/w%d.webp','-f','framecrc','OUT']);
  // So is the tiff decoder (tests/differential/tiff-decoder.test.ts): a 4-byte header is a decoding error.
  await compare(['-i','r/t%d.tif','-f','framecrc','OUT']);
  for(const [argv,message] of cases){
   const actual=await edge(argv);
   expect(actual.exitCode,argv.join(' ')).toBe(1);expect(actual.committed).toBe(false);expect(JSON.stringify(actual.diagnostics),argv.join(' ')).toMatch(message);
  }
 },60000);
});
describe('ffprobe of image2 sequences against the pinned Native ffprobe',()=>{
 const virtualFs={async openRead(path:string){const data=files.get(path.replace(/^\/+/,''));if(!data)throw new InputNotFoundError(path);const handle:ReadHandle={size:BigInt(data.length),async readAt(offset,length){return data.slice(Number(offset),Number(offset)+Math.min(length,4093));}};return handle;},async openWrite():Promise<never>{throw new Error('ffprobe writes nothing');}};
 async function compareProbe(argv:readonly string[]):Promise<number|null>{
  const reference=spawnSync(ffprobe,['-v','error',...argv],{cwd:root,timeout:30000});
  const input=argv.at(-1)!,actual=await new FFprobe({filesystem:virtualFs}).exec(['-v','error',...argv.slice(0,-1),'/'+input]);
  const label=argv.join(' ');
  expect(actual.exitCode,label+'\n'+String(reference.stderr)+actual.stderr).toBe(reference.status);
  // The format section prints the filename as given: Native's relative name, Edge's absolute virtual path.
  expect(Buffer.from(actual.stdout).toString().replace('filename=/'+input,'filename='+input).replace('"filename": "/'+input,'"filename": "'+input),label).toBe(reference.stdout.toString());
  return reference.status;
 }
 it('prints stream and format fields for every decoder sequence, rate, forced demuxer and formatter',async()=>{
  let count=0;
  for(const sequence of sequences){
   if(sequence.codec==='gif')continue;
   for(const before of [[],['-framerate','30000/1001'],['-f','image2'],['-start_number','2']])for(const formatter of [[],['-of','json']]){
    expect(await compareProbe([...before,'-show_streams','-show_format',...formatter,sequence.pattern])).toBe(0);count++;
   }
  }
  expect(count).toBe((sequences.length-1)*8);
 },300000);
 it('follows the single-file fallback, loop, start_number_range and missing sequences like Native',async()=>{
  const cases:readonly (readonly string[])[]=[
   ['-f','image2','-show_streams','-show_format','b2.bmp'],
   ['-loop','1','-show_streams','b%d.bmp'],
   ['-start_number','3','-start_number_range','1','-show_format','pp%d.ppm'],
   ['-show_streams','-show_format','nothing%d.bmp'],
   ['-f','image2','-pattern_type','none','-show_streams','pp1.ppm'],
   ['-f','image2','-pattern_type','glob','-show_format','pp2.ppm'],
   ['-select_streams','v','-show_streams','j%d.jpg'],
  ];
  const statuses=new Set<number|null>();for(const argv of cases)statuses.add(await compareProbe(argv));
  expect([...statuses].sort()).toEqual([0,1]);
 },120000);
});
describe('bmp_pipe: concatenated BMP streams framed by the bmp parser against the pinned Native ffmpeg',()=>{
 const concat=(parts:readonly Uint8Array[])=>{const out=new Uint8Array(parts.reduce((sum,part)=>sum+part.length,0));let at=0;for(const part of parts){out.set(part,at);at+=part.length;}return out;};
 it('decodes and copies concatenated BMP files declared as bmp_pipe or probed by bmp_probe',async()=>{
  let count=0;
  for(const sequence of sequences.filter(entry=>entry.codec==='bmp')){
   const stem=sequence.pattern.replace('%d.bmp','');
   put(`pipe/${stem}.bmp`,concat([...sequence.files.values()]));
   for(const before of [['-f','bmp_pipe'],[],['-f','bmp_pipe','-framerate','10']])for(const output of [['-f','framecrc'],['-bitexact','-f','framecrc'],['-c','copy','-f','framecrc'],['-f','rawvideo'],['-c','copy','-f','image2pipe'],['-frames:v','2','-c:v','copy','-f','framecrc']]){
    expect((await compare([...before,'-i',`pipe/${stem}.bmp`,...output,'OUT'])).status).toBe(0);count++;
   }
  }
  expect(count).toBe(5*18);
 },300000);
 it('splits by the declared file size even when the reserved field is set and when junk follows a picture',async()=>{
  const b=sequences[0]!.files,first=b.get('b1.bmp')!.slice(),second=b.get('b2.bmp')!;
  first[6]=1;// bmp_probe: a nonzero reserved field drops the score to AVPROBE_SCORE_EXTENSION / 4
  put('pipe/reserved.bmp',concat([first,second]));put('pipe/junk.bmp',concat([b.get('b1.bmp')!,Uint8Array.from([1,2,3,4,5,6,7]),second,b.get('b3.bmp')!]));
  const statuses=new Set<number|null>();
  for(const name of ['pipe/reserved.bmp','pipe/junk.bmp'])for(const output of [['-f','framecrc'],['-c','copy','-f','framecrc']])for(const before of [['-f','bmp_pipe'],[]])statuses.add((await compare([...before,'-i',name,...output,'OUT'])).status);
  expect([...statuses]).toEqual([0]);
 },120000);
});
