import {pngDynamicCases,pngDynamicPairs,pngDynamicOptions} from '../helpers/png-dynamic-cases.js';
import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {hasPngSeekReference,verifyPngSeekReference} from '../../tools/png-reference/seek.mjs';
const available=hasPngSeekReference(),binary=available?verifyPngSeekReference():'',wasm=Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64');let moduleRoot:string,modulePath:string;
beforeAll(()=>{moduleRoot=mkdtempSync(join(tmpdir(),'edge-png-filter-module-'));modulePath=join(moduleRoot,'zlib.wasm');writeFileSync(modulePath,wasm);});afterAll(()=>{rmSync(moduleRoot,{recursive:true,force:true});});
const pairs=pngDynamicPairs.filter((_,i)=>i%15===(Math.floor(i/15)+7)%15),groups=pairs.flatMap(pair=>pngDynamicOptions.map((options,index)=>({name:`${pair.name} option${index}`,rows:['image2pipe','png_pipe','auto'].flatMap(route=>pngDynamicCases(pair,options,route).filter(row=>{const p=JSON.parse(row.name).base;return ['png','rawvideo'].includes(p.codec)&&p.format==='framecrc'&&p.limit===null;}))})));
it.skipIf(!available).each(groups)('runs six real Node changing-format PNG commands against Native file bytes $name',({rows})=>{
 expect(rows).toHaveLength(6);for(const row of rows){const root=mkdtempSync(join(tmpdir(),'edge-png-filter-'));try{writeFileSync(join(root,'input'),row.bytes);const native=spawnSync(binary,['-v','error',...row.nativeBefore,'-i',join(root,'input'),...row.nativeAfter,'pipe:1'],{timeout:5000,maxBuffer:2097152}),edge=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',root,'--png-zlib-wasm',modulePath,'--',...row.before,'-i','/input',...row.after,'/output'],{timeout:10000,maxBuffer:2097152});expect(native.status,row.name+String(native.stderr)).toBe(0);expect(edge.status,row.name+String(edge.stderr)).toBe(0);expect(JSON.parse(String(edge.stdout))).toMatchObject({exitCode:0,outputs:['/output']});expect(readFileSync(join(root,'output')),row.name).toEqual(native.stdout);}finally{rmSync(root,{recursive:true,force:true});}}
},30000);
