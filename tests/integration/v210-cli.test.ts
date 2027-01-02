import {it,expect} from 'vitest';
import {existsSync,mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
pinnedReference();const arithmetic=referencePixelArithmetic();
const bytes=(length:number,seed:number)=>Uint8Array.from({length},(_,i)=>(i*seed+(i>>>3)*7+seed)&255);
const rows:readonly {name:string;input:Uint8Array;before:string[];after:string[]}[]=[
 {name:'yuv422p10le to v210 rawvideo',input:bytes(50*5*4*3,13),before:['-f','rawvideo','-pix_fmt','yuv422p10le','-s','50x5'],after:['-c:v','v210','-f','rawvideo']},
 {name:'rgb24 to v210 through yuv422p',input:bytes(18*4*3*2,29),before:['-f','rawvideo','-pix_fmt','rgb24','-s','18x4'],after:['-c:v','v210','-f','framecrc','-bitexact']},
 {name:'raw v210 to framecrc',input:bytes(256*6*2,31),before:['-f','v210','-s','49x6','-framerate','30000/1001'],after:['-f','framecrc']},
 {name:'raw v210x to rawvideo',input:bytes(128*4*2,37),before:['-f','v210x','-s','10x4'],after:['-f','rawvideo']},
 {name:'gbrp10le to r10k',input:bytes(7*3*6*2,41),before:['-f','rawvideo','-pix_fmt','gbrp10le','-s','7x3'],after:['-c:v','r10k','-f','rawvideo']},
 {name:'r210 decoder override to gbrp10le',input:bytes(64*2*4*2,43),before:['-f','rawvideo','-pix_fmt','rgba','-s','64x2','-c:v','r210'],after:['-c:v','rawvideo','-f','rawvideo']},
];
for(const row of rows)it('runs the real Node launcher for packed 10-bit video with Native bytes: '+row.name,()=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-v210-'));
 try{
  writeFileSync(join(directory,'input'),row.input);
  const native=spawnSync(resolve('.build/reference/ffmpeg'),['-v','error','-nostdin',...row.before,'-i',join(directory,'input'),...row.after,'-'],{timeout:10000,maxBuffer:1<<22});
  const actual=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--',...row.before,'-i','/input',...row.after,'/output'],{timeout:20000,maxBuffer:1<<22,env:{...process.env,EDGEFFMPEG_PIXEL_ARITHMETIC:arithmetic}});
  expect(native.status,String(native.stderr)).toBe(0);expect(actual.status,String(actual.stderr)).toBe(0);
  expect(JSON.parse(String(actual.stdout))).toMatchObject({exitCode:0,outputs:['/output']});
  expect(readFileSync(join(directory,'output')).equals(native.stdout)).toBe(true);
 }finally{rmSync(directory,{recursive:true,force:true});}
});
it('refuses a frame-limited decisive corrupt tail and mirrors the custom_stride range exit through the real Node launcher',()=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-v210-'));
 try{
  writeFileSync(join(directory,'input'),bytes(240*20+100,47));
  for(const [args,status,pattern]of [
   [['-max_error_rate','0.01','-f','rawvideo','-pix_fmt','gbrp10le','-s','10x4','-i','/input','-c:v','r210','-frames:v','1','-bitexact','-f','framecrc','/output'],1,/depend on read-ahead timing/],
   [['-f','v210','-s','10x4','-custom_stride','-2','-i','/input','-f','framecrc','/output'],222,/for parameter 'custom_stride' out of range \[-1 - 2\.14748e\+09\]/],
  ] as const){
   const actual=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--',...args],{timeout:20000,maxBuffer:1<<22,env:{...process.env,EDGEFFMPEG_PIXEL_ARITHMETIC:arithmetic}});
   expect(actual.status,String(actual.stderr)).toBe(status);expect(String(actual.stdout)+String(actual.stderr)).toMatch(pattern);expect(existsSync(join(directory,'output'))).toBe(false);
  }
  const native=spawnSync(resolve('.build/reference/ffmpeg'),['-v','error','-nostdin','-f','v210','-s','10x4','-custom_stride','-2','-i',join(directory,'input'),'-f','framecrc','-'],{timeout:10000});
  expect(native.status).toBe(222);
 }finally{rmSync(directory,{recursive:true,force:true});}
});
