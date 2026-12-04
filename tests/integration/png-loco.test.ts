import {it,expect,beforeAll,afterAll} from 'vitest';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {pngFormats} from '../helpers/png-cases.js';
import {pngLocoCase} from '../helpers/png-loco-cases.js';
import {hasPngSeekReference,verifyPngSeekReference} from '../../tools/png-reference/seek.mjs';
const available=hasPngSeekReference(),binary=available?verifyPngSeekReference():'';let moduleRoot:string,modulePath:string;
beforeAll(()=>{moduleRoot=mkdtempSync(join(tmpdir(),'edge-png-loco-module-'));modulePath=join(moduleRoot,'zlib.wasm');writeFileSync(modulePath,Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));});
afterAll(()=>{rmSync(moduleRoot,{recursive:true,force:true});});
it.skipIf(!available).each(pngFormats)('runs real Node LOCO PNG c%i depth%i with direct Native file transports', (type,depth)=>{
 const root=mkdtempSync(join(tmpdir(),'edge-png-loco-'));try{const rows=[pngLocoCase(3,5,depth,type,0,5),pngLocoCase(7,9,depth,type,1,4)];writeFileSync(join(root,'input'),Buffer.concat(rows.map(r=>r.data)));let count=0;
 for(const route of ['image2pipe','png_pipe','auto'])for(const codec of ['rawvideo','png','copy']){const before=route==='auto'?[]:route==='png_pipe'?['-f','png_pipe']:['-f','image2pipe','-c:v','png'],after=['-c:v',codec,...(codec==='png'?['-compression_level','0']:[]),'-bitexact','-f','framecrc'],native=spawnSync(binary,['-v','error','-y',...before,'-i',join(root,'input'),...after,'pipe:1'],{timeout:5000,maxBuffer:2097152}),edge=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',root,'--png-zlib-wasm',modulePath,'--','-y',...before,'-i','/input',...after,'/output'],{timeout:10000,maxBuffer:2097152});expect(native.status,route+codec+String(native.stderr)).toBe(0);expect(edge.status,route+codec+String(edge.stderr)).toBe(0);expect(JSON.parse(String(edge.stdout))).toMatchObject({exitCode:0,outputs:['/output']});expect(readFileSync(join(root,'output')).toString(),route+codec).toEqual(native.stdout.toString());count++;}
 expect(count).toBe(9);
 }finally{rmSync(root,{recursive:true,force:true});}
},30000);
