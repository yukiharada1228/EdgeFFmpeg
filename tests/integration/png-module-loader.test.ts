import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,readdirSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {pngEncoderCommandFormats,pngEncoderRawCliCases,pngEncoderPngCliCases} from '../helpers/png-encode-cli-cases.js';
import {pngOutputClocks,pngClockCases} from '../helpers/png-output-clock-cases.js';
import {pngTimeOptions,pngTimeCases} from '../helpers/png-time-cases.js';
import {hasPngEncoderReferencePin,pinnedPngEncoderReference} from '../helpers/png-reference.js';
const binary=hasPngEncoderReferencePin?pinnedPngEncoderReference():'',launcher=resolve('tools/cli/run.mjs'),bytes=Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64');
let moduleRoot:string,modulePath:string;
beforeAll(()=>{moduleRoot=mkdtempSync(join(tmpdir(),'edge-png-module-'));modulePath=join(moduleRoot,'edge-zlib.wasm');writeFileSync(modulePath,bytes);});
afterAll(()=>{rmSync(moduleRoot,{recursive:true,force:true});});
function run(root:string,path:string,argv:string[]){return spawnSync(process.execPath,[launcher,'--root',root,'--png-zlib-wasm',path,'--',...argv],{timeout:10000,maxBuffer:2097152});}
const groups=[
 ...pngEncoderCommandFormats.map(pixel=>({name:'raw '+pixel,rows:pngEncoderRawCliCases(pixel).filter(row=>row.name.includes('framecrc null true')).map(row=>({...row,nativeBefore:row.before,nativeAfter:row.after}))})),
 ...Array.from({length:10},(_,index)=>({name:'decoded PNG wire group '+index,rows:pngEncoderPngCliCases().slice(index*4,index*4+4).map(row=>({...row,nativeBefore:row.before,nativeAfter:row.after}))})),
 ...pngOutputClocks.map((options,index)=>({name:'clock '+index,rows:['image2pipe','png_pipe','auto'].flatMap(route=>pngClockCases(options,6,8,route,true).filter(row=>{const p=JSON.parse(row.name);return p.codec==='png'&&p.format==='framecrc'&&p.limit===2;}))})),
 ...pngTimeOptions.map((options,index)=>({name:'time '+index,rows:['image2pipe','png_pipe','auto'].flatMap(route=>pngTimeCases(options,6,8,route).filter(row=>{const p=JSON.parse(row.name).base;return p.codec==='png'&&p.format==='framecrc'&&p.limit===2;}))})),
];
it.skipIf(!hasPngEncoderReferencePin).each(groups)('encodes complete Native PNG bytes through the real trusted-module launcher $name',({rows})=>{
 expect(rows.length).toBeGreaterThan(0);
 for(const row of rows){const root=mkdtempSync(join(tmpdir(),'edge-png-launch-'));try{writeFileSync(join(root,'input'),row.bytes);const native=spawnSync(binary,['-v','error',...row.nativeBefore,'-i','pipe:0',...row.nativeAfter,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152}),edge=run(root,modulePath,[...row.before,'-i','/input',...row.after,'/output']);expect(native.status,row.name+String(native.stderr)).toBe(0);expect(edge.status,row.name+String(edge.stderr)).toBe(0);expect(JSON.parse(String(edge.stdout))).toMatchObject({exitCode:0,outputs:['/output']});expect(readFileSync(join(root,'output')),row.name).toEqual(native.stdout);}finally{rmSync(root,{recursive:true,force:true});}}
});
it('rejects invalid PNG module sizes contents and directories before media I/O',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-png-pin-'));try{
  const changed=Buffer.from(bytes);changed[changed.length-1]=changed[changed.length-1]!^1;
  for(const data of [Buffer.alloc(0),Buffer.from([0,97,115,109,1,0,0,0]),changed,Buffer.alloc(1048577)]){const path=join(root,'module.wasm');writeFileSync(path,data);const edge=run(root,path,['-i','/missing','-c:v','png','-f','image2pipe','/output']);expect(edge.status).toBe(1);expect(String(edge.stderr)).toMatch(/PNG zlib module (differs from pinned verified codec|file size)/);expect(readdirSync(root)).toEqual(['module.wasm']);}
  const path=join(root,'directory');mkdirSync(path);const edge=run(root,path,['-i','/missing','-c:v','png','-f','image2pipe','/output']);expect(edge.status).toBe(1);expect(String(edge.stderr)).toContain('Invalid PNG zlib module file size');expect(readdirSync(root).sort()).toEqual(['directory','module.wasm']);
 }finally{rmSync(root,{recursive:true,force:true});}
});
it.skipIf(!hasPngEncoderReferencePin)('rechecks PNG module bytes when the Node launcher bundle is cached',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-png-cache-pin-'));try{const path=join(root,'module.wasm'),row=pngEncoderRawCliCases('rgba')[0]!;writeFileSync(path,bytes);writeFileSync(join(root,'input'),row.bytes);const argv=[...row.before,'-i','/input',...row.after,'/output'];expect(run(root,path,argv).status).toBe(0);rmSync(join(root,'output'));const changed=Buffer.from(bytes);changed[changed.length-1]=changed[changed.length-1]!^1;writeFileSync(path,changed);const edge=run(root,path,argv);expect(edge.status).toBe(1);expect(String(edge.stderr)).toContain('PNG zlib module differs from pinned verified codec');expect(readdirSync(root).sort()).toEqual(['input','module.wasm']);}finally{rmSync(root,{recursive:true,force:true});}
});
