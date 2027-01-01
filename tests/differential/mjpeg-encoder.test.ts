import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {afterAll,expect,it} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecResult} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {writeJpeg,noiseLevels,standardLuminanceQuant} from '../helpers/jpeg-writer.js';
pinnedReference();
const native=resolve('.build/reference/ffmpeg');
const root=mkdtempSync(join(tmpdir(),'edge-mjpeg-encoder-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:60000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<20,maxWriteBytes:1<<20});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
const storage=(format:string)=>format.replace(/^yuvj/,'yuv');
/** LCG noise, flat areas, hard edges and ramps, so every quantizer, table and edge-replication branch is reached. */
function picture(format:string,width:number,height:number,frames:number,salt:number):Uint8Array{
 const bytes=pixelLayout(storage(format),width,height).bytes;let seed=salt*7919+width*131+height;
 return Uint8Array.from({length:bytes*frames},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;const k=i%bytes;return k%5===0?seed>>>24:k%11<3?(k&1?255:0):k%17<5?16:(k*7+salt)&255;});
}
const inputs=new Map<string,string>();
function input(format:string,width:number,height:number,frames=2,salt=1):string[]{
 const name=`in-${format}-${width}x${height}-${frames}-${salt}.yuv`;
 if(!inputs.has(name)){writeFileSync(join(root,name),picture(format,width,height,frames,salt));inputs.set(name,name);}
 return ['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`,'-i',name];
}
let serial=0;
interface Outcome {readonly status:number;readonly files:readonly string[]}
/**
 * Runs the command through the pinned Native ffmpeg (into native/<n>/) and the port (into port/<n>/) with the same
 * output name. The exit status, the written file set and every byte must match, and ExecResult.outputs lists them.
 */
async function compare(args:readonly string[],output:string,options:{readonly cpuflags?:boolean;readonly label?:string}={}):Promise<Outcome>{
 const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id)),label=options.label??`${args.join(' ')} ${output}`;
 mkdirSync(nativeDirectory,{recursive:true});mkdirSync(portDirectory,{recursive:true});
 const flags=options.cpuflags?['-cpuflags','0']:[],resolveArg=(arg:string)=>inputs.has(arg)?join(root,arg):arg;
 const run=spawnSync(native,['-v','error','-nostdin','-y',...flags,...args.map(resolveArg),join(nativeDirectory,output)],{encoding:'utf8',timeout:30000});
 const result:ExecResult=await api.exec(['-y',...flags,...args.map(arg=>inputs.has(arg)?'/'+arg:arg),`/port/${id}/${output}`]);
 const listing=(directory:string)=>existsSync(directory)?readdirSync(directory).sort():[];
 const nativeFiles=listing(nativeDirectory),portFiles=listing(portDirectory);
 expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics.at(-1))} ${run.stderr}`).toBe(run.status);
 expect(portFiles,label).toEqual(nativeFiles);
 for(const file of nativeFiles)expect(readFileSync(join(portDirectory,file)).equals(readFileSync(join(nativeDirectory,file))),`${label} ${file}`).toBe(true);
 expect([...result.outputs].map(path=>path.slice(`/port/${id}/`.length)).sort(),label).toEqual(nativeFiles);
 return {status:run.status??-1,files:nativeFiles};
}
/** Native succeeds; the port refuses before writing anything, with an explicit message. */
async function refused(args:readonly string[],output:string,message:RegExp):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});
 const run=spawnSync(native,['-v','error','-nostdin','-y',...args.map(arg=>inputs.has(arg)?join(root,arg):arg),join(nativeDirectory,output)],{encoding:'utf8',timeout:30000});
 expect(run.status,`${args.join(' ')} native`).toBe(0);
 const result=await api.exec(['-y',...args.map(arg=>inputs.has(arg)?'/'+arg:arg),`/port/${id}/${output}`]);
 expect(result.exitCode,args.join(' ')).toBe(1);expect(result.outputs).toEqual([]);
 expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
 expect(existsSync(join(root,'port',String(id),output))).toBe(false);
}
const formats=['yuv420p','yuv422p','yuv444p','yuvj420p','yuvj422p','yuvj444p'] as const;
const sizes=[[16,16],[17,9],[33,31],[1,1],[97,61],[8,40]] as const;
it('encodes every pixel format, MCU padding case and quantizer byte for byte through the raw mjpeg muxer',async()=>{
 let checked=0;
 for(const format of formats)for(const [width,height] of sizes)for(const q of ['2','5','31'])for(const cpuflags of [false,true]){
  await compare([...input(format,width,height),'-q:v',q,'-f','mjpeg'],'out.mjpeg',{cpuflags});checked++;
 }
 expect(checked).toBe(216);
},600000);
it('follows the Huffman, DCT, quantizer range, matrix, bitexact and aspect options',async()=>{
 const cases:readonly (readonly string[])[]=[
  ['-q:v','3','-huffman','default'],['-q:v','3','-huffman','optimal'],['-q:v','3','-huffman','0'],['-q:v','9','-huffman','default','-force_duplicated_matrix','1'],['-q:v','4','-force_duplicated_matrix','true'],
  ['-q:v','3','-dct','int'],['-q:v','3','-dct','neon'],['-q:v','3','-dct','mmx'],['-q:v','3','-dct','altivec'],['-q:v','3','-dct','auto'],
  ['-q:v','1','-qmin','1'],['-q:v','1'],['-q:v','0.5','-qmin','1'],['-q:v','0'],['-q:v','2.6'],['-q:v','3.99'],['-q:v','40','-qmax','40'],['-q:v','69','-qmax','69','-qmin','69'],['-q:v','200'],['-qscale:v','7'],['-q','7'],['-qscale','8','-q:v','4'],['-q:0','6'],['-q:v:0','6'],['-q:a','3','-q:v','12'],
  ['-q:v','5','-bitexact'],['-q:v','5','-fflags','+bitexact'],['-q:v','5','-aspect','4:3'],['-q:v','5','-aspect','16:9'],['-q:v','5','-aspect','1'],['-q:v','5','-aspect','100000:1'],
  ['-q:v','5','-threads','1'],['-q:v','5','-threads','4'],['-q:v','5','-thread_type','frame'],['-q:v','5','-thread_type','slice','-threads','1'],
  ['-q:v','5','-pix_fmt','yuvj420p'],['-q:v','6','-frames:v','1'],['-q:v','6','-r','50'],['-q:v','6','-r','10'],['-q:v','6','-ss','0.04'],['-q:v','6','-t','0.04'],['-q:v','6','-frames:v','0'],
 ];
 let checked=0;
 for(const options of cases)for(const cpuflags of [false,true]){await compare([...input('yuv420p',37,23,3,2),...options,'-f','mjpeg'],'out.mjpeg',{cpuflags});checked++;}
 for(const [format,pix] of [['yuvj420p','yuv420p'],['yuv422p','yuvj422p'],['yuvj444p','yuv444p'],['yuv444p','yuvj444p']] as const){await compare([...input(format,21,19),'-q:v','4','-pix_fmt',pix,'-f','mjpeg'],'out.mjpeg');checked++;}
 expect(checked).toBe(88);
},600000);
it('writes image2 files, image2pipe and .mjpg/.mjpeg names like Native',async()=>{
 const cases:readonly (readonly [readonly string[],string])[]=[
  [['-q:v','2','-frames:v','1'],'thumb.jpg'],[['-q:v','5','-update','1'],'thumb.jpg'],[['-q:v','5'],'f%03d.jpg'],[['-q:v','31'],'f%d.jpeg'],[['-q:v','5'],'UPPER%d.JPG'],
  [['-q:v','5','-f','image2','-frames:v','1'],'noext'],[['-q:v','5','-c:v','mjpeg','-frames:v','1'],'forced.jpg'],[['-q:v','4','-start_number','0'],'s%02d.jpg'],[['-q:v','4','-frame_pts','1'],'p%d.jpg'],
  [['-q:v','5'],'two.jpg'],[['-q:v','5','-f','image2pipe'],'out.pipe'],[['-q:v','5','-f','image2pipe','-c:v','mjpeg'],'out.pipe'],[['-q:v','5'],'out.mjpg'],[['-q:v','5'],'out.MJPEG'],[['-q:v','5','-c:v','mjpeg'],'out.mjpeg'],
 ];
 let checked=0,files=0;
 for(const [options,name] of cases)for(const format of ['yuv420p','yuvj422p']){const outcome=await compare([...input(format,45,27,3,3),...options],name);files+=outcome.files.length;checked++;}
 expect([checked,files]).toEqual([30,50]);
},600000);
it('reports option errors with the Native exit status before writing output',async()=>{
 // Native fails these in avcodec_open2 or option parsing; the port refuses the same commands with the same status (and leaves no empty file).
 for(const [options,status] of [[['-q:v','2','-qmin','5','-qmax','3'],234],[['-q:v','2','-qmin','0'],234],[['-q:v','2','-qmin','-1'],234],[['-q:v','2','-qmin','70'],222],[['-q:v','abc'],234],[['-q:v','2','-huffman','foo'],234],[['-q:v','2','-huffman','2'],222],[['-q:v','2','-force_duplicated_matrix','maybe'],234],[['-q:v','2','-threads','65'],234]] as const){
  const id=serial++,directory=join(root,'errors',String(id));mkdirSync(directory,{recursive:true});
  const run=spawnSync(native,['-v','error','-nostdin','-y',...input('yuv420p',16,16),...options,'-f','mjpeg',join(directory,'out.mjpeg')].map(arg=>inputs.has(arg)?join(root,arg):arg),{encoding:'utf8'});
  expect(run.status,options.join(' ')).toBe(status);
  const result=await api.exec(['-y',...input('yuv420p',16,16).map(arg=>inputs.has(arg)?'/'+arg:arg),...options,'-f','mjpeg',`/errors/${id}.mjpeg`]);
  expect(result.exitCode,`${options.join(' ')} ${JSON.stringify(result.diagnostics)}`).toBe(status);expect(result.outputs).toEqual([]);
 }
},120000);
it('refuses the unported encoder modes, inputs and muxers before any output',async()=>{
 const yuv=input('yuv420p',32,16);
 await refused([...yuv,'-frames:v','1'],'default.jpg',/without a fixed quantizer.*pass -q:v/);
 await refused([...yuv,'-q:v','-1','-f','mjpeg'],'out.mjpeg',/without a fixed quantizer/);
 await refused([...yuv,'-f','mjpeg'],'out.mjpeg',/without a fixed quantizer/);
 await refused([...yuv,'-q:v','3','-dct','fastint','-f','mjpeg'],'out.mjpeg',/fastint/);
 await refused([...yuv,'-q:v','3','-dct','faan','-f','mjpeg'],'out.mjpeg',/faan/);
 await refused([...yuv,'-q:v','3','-thread_type','slice','-f','mjpeg'],'out.mjpeg',/slice threading/);
 await refused([...yuv,'-q:v','3','-vf','hflip','-f','mjpeg'],'out.mjpeg',/after -vf filters/);
 await refused([...yuv,'-q:v','3','-s','16x8','-f','mjpeg'],'out.mjpeg',/-s resizing/);
 await refused([...yuv,'-q:v','3','-pix_fmt','yuvj444p','-f','mjpeg'],'out.mjpeg',/chroma conversion/);
 await refused([...input('rgb24',8,8),'-q:v','3','-f','mjpeg'],'out.mjpeg',/rgb24 input/);
 await refused([...input('gray',8,8),'-q:v','3','-f','mjpeg'],'out.mjpeg',/gray input/);
 await refused([...yuv,'-q:v','3','-c:v','mjpeg','-f','framecrc'],'out.crc',/image2 .*raw mjpeg muxer/);
 await refused([...yuv,'-q:v','3','-c:v','mjpeg'],'out.mkv',/image2 .*raw mjpeg muxer/);
 await refused([...yuv,'-q:v','3','-c:v','mjpeg'],'out.avi',/AVI output with the mjpeg video codec/);
},120000);
it('decodes its own output through the ported MJPEG decoder like Native decodes it',async()=>{
 let checked=0;
 for(const format of formats)for(const [width,height] of [[17,9],[97,61]] as const)for(const huffman of ['optimal','default']){
  const id=serial++,name=`rt-${id}.jpg`;
  const encoded=await api.exec(['-y',...input(format,width,height,1,4).map(arg=>inputs.has(arg)?'/'+arg:arg),'-q:v','3','-huffman',huffman,'-frames:v','1','-update','1',`/${name}`]);
  expect(encoded.exitCode).toBe(0);
  const reference=spawnSync(native,['-v','error','-i',join(root,name),'-f','framemd5','pipe:1'],{encoding:'utf8'});expect(reference.status).toBe(0);
  const decoded=await api.exec(['-y','-i',`/${name}`,'-f','framemd5',`/rt-${id}.md5`]);
  expect(decoded.exitCode,JSON.stringify(decoded.diagnostics)).toBe(0);
  expect(readFileSync(join(root,`rt-${id}.md5`),'utf8'),`${format} ${width}x${height} ${huffman}`).toBe(reference.stdout);checked++;
 }
 expect(checked).toBe(24);
},300000);
it('runs through the Node CLI launcher like Native',()=>{
 const cli=mkdtempSync(join(root,'cli-'));
 writeFileSync(join(cli,'in.yuv'),picture('yuv420p',40,30,2,9));
 const commands:readonly (readonly string[])[]=[
  ['-f','rawvideo','-pixel_format','yuv420p','-video_size','40x30','-i','in.yuv','-q:v','4','-frames:v','1','thumb.jpg'],
  ['-f','rawvideo','-pixel_format','yuv420p','-video_size','40x30','-i','in.yuv','-q:v','2','-huffman','default','-f','mjpeg','out.mjpeg'],
  ['-f','rawvideo','-pixel_format','yuv420p','-video_size','40x30','-i','in.yuv','-q:v','7','-pix_fmt','yuvj420p','-f','image2pipe','out.pipe'],
 ];
 let index=0;
 for(const command of commands){
  const name=command.at(-1)!,id=index++,nativeName=`native-${id}-${name}`,edgeName=`edge-${id}-${name}`;
  const reference=spawnSync(native,['-v','error','-y',...command.slice(0,-1).map(arg=>arg==='in.yuv'?join(cli,arg):arg),join(cli,nativeName)]);
  expect(reference.status).toBe(0);
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--','-y',...command.slice(0,-1).map(arg=>arg==='in.yuv'?'/in.yuv':arg),`/${edgeName}`],{encoding:'utf8',timeout:60000});
  expect(run.status,run.stderr+run.stdout).toBe(0);
  expect(readFileSync(join(cli,edgeName)).equals(readFileSync(join(cli,nativeName))),command.join(' ')).toBe(true);
 }
},120000);
const fixtureNames=readdirSync('tests/fixtures/mjpeg').filter(name=>name.endsWith('.jpg')).sort();
function fixture(name:string):string{if(!inputs.has(name)){writeFileSync(join(root,name),readFileSync(join('tests/fixtures/mjpeg',name)));inputs.set(name,name);}return name;}
it('re-encodes decoded JPEG input (thumbnails through the linear chain, CS=ITU601 range conversion, JFIF aspect) byte for byte',async()=>{
 expect(fixtureNames.length).toBe(11);
 let checked=0;
 for(const name of fixtureNames)for(const [q,cpuflags] of [['2',false],['5',true],['31',false]] as const){await compare(['-i',fixture(name),'-q:v',q,'-frames:v','1'],'thumb.jpg',{cpuflags});checked++;}
 const filtered:readonly (readonly [string,readonly string[],string])[]=[
  ['yuvj420p-320x240.jpg',['-vf','scale=160:120','-q:v','4'],'thumb.jpg'],['yuvj420p-320x240.jpg',['-vf','scale=32:24','-q:v','2'],'thumb.jpg'],['yuvj420p-320x240.jpg',['-s','100x75','-q:v','6'],'thumb.jpg'],
  ['yuvj422p-97x61-noise.jpg',['-vf','scale=48:30','-q:v','3'],'thumb.jpg'],['yuvj444p-45x27.jpg',['-vf','hflip,crop=32:16','-q:v','3','-huffman','default'],'thumb.jpg'],['yuvj422p-restart-160x120.jpg',['-vf','vflip','-q:v','8'],'thumb.jpg'],
  ['yuvj420p-sar-3x2-40x30.jpg',['-q:v','2'],'sar.jpg'],['yuvj420p-sar-3x2-40x30.jpg',['-vf','scale=30:30','-q:v','2'],'sar.jpg'],['yuvj420p-sar-3x2-40x30.jpg',['-q:v','2','-bitexact'],'sar.jpg'],
  ['yuv420p-itu601-45x27.jpg',['-q:v','3'],'itu.jpg'],['yuv420p-itu601-45x27.jpg',['-q:v','3','-pix_fmt','yuvj420p'],'itu.jpg'],['yuvj420p-67x43.jpg',['-q:v','3','-pix_fmt','yuv420p'],'rename.jpg'],
  ['yuvj444p-q31-17x33.jpg',['-q:v','2','-f','mjpeg'],'out.mjpeg'],['yuvj420p-67x43.jpg',['-q:v','2'],'out.mjpg'],['yuvj420p-67x43.jpg',['-q:v','2','-f','image2pipe'],'out.pipe'],['yuvj420p-67x43.jpg',['-q:v','2','-f','image2','-frames:v','1'],'noext'],
  ['yuvj420p-67x43.jpg',['-q:v','2','-dct','int'],'dct.jpg'],['yuvj420p-67x43.jpg',['-q:v','2','-update','1'],'update.jpg'],
 ];
 for(const [name,options,output] of filtered)for(const cpuflags of [false,true]){await compare(['-i',fixture(name),...options],output,{cpuflags});checked++;}
 const small=readFileSync(join('tests/fixtures/mjpeg','yuvj420p-67x43.jpg')),pair=new Uint8Array(small.length*2);pair.set(small);pair.set(small,small.length);writeFileSync(join(root,'pair.jpg'),pair);inputs.set('pair.jpg','pair.jpg');
 for(const [options,output] of [[['-q:v','4'],'pair%d.jpg'],[['-q:v','4','-f','mjpeg'],'pair.mjpeg'],[['-q:v','4','-vf','scale=20:12'],'pair%02d.jpeg']] as const){await compare(['-f','image2pipe','-i','pair.jpg',...options],output);checked++;}
 expect(checked).toBe(72);
},600000);
it('refuses decoded JPEG encodes whose negotiation is not modelled',async()=>{
 const q=standardLuminanceQuant,gray=writeJpeg({width:21,height:13,components:[{id:1,h:1,v:1,tq:0}],quant:[{index:0,values:q}],levels:noiseLevels(1)});
 writeFileSync(join(root,'gray.jpg'),gray);inputs.set('gray.jpg','gray.jpg');
 await refused(['-i','gray.jpg','-q:v','3'],'gray.jpg',/decoded gray JPEG/);
 await refused(['-i',fixture('yuv420p-itu601-45x27.jpg'),'-q:v','3','-vf','scale=20:12'],'itu.jpg',/decoded yuv420p JPEG/);
 await refused(['-i',fixture('yuvj420p-67x43.jpg'),'-q:v','3','-pix_fmt','yuvj444p'],'conv.jpg',/keep yuvj420p/);
 await refused(['-i',fixture('yuvj420p-67x43.jpg'),'-frames:v','1'],'default.jpg',/without a fixed quantizer/);
 await refused(['-i',fixture('yuvj420p-67x43.jpg'),'-q:v','3','-f','mjpeg','-thread_type','slice'],'slice.mjpeg',/Unsupported JPEG output option: -thread_type/);
},120000);
