import {pngOutputClocks,pngClockCases} from '../helpers/png-output-clock-cases.js';
import {it,expect} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {hasPngCliReferencePin,pinnedPngCliReference} from '../helpers/png-reference.js';
const binary=hasPngCliReferencePin?pinnedPngCliReference():'';
const rows=pngOutputClocks.flatMap(options=>['image2pipe','png_pipe','auto'].flatMap(route=>[false,true].flatMap(forced=>pngClockCases(options,6,8,route,forced).filter(row=>{const p=JSON.parse(row.name);return p.codec!=='png'&&p.format==='framecrc'&&p.limit===2;}))));
for(const row of rows)it.skipIf(!hasPngCliReferencePin)('runs real Node synchronized PNG launcher against Native-equivalent bytes '+row.name,()=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-png-clock-'));try{
  writeFileSync(join(directory,'input.bin'),row.bytes);
  const native=spawnSync(binary,['-v','error',...row.nativeBefore,'-i','pipe:0',...row.nativeAfter,'pipe:1'],{input:row.bytes,timeout:5000});
  const edge=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--',...row.before,'-i','/input.bin',...row.after,'/output'],{timeout:10000});
  expect(native.status,String(native.stderr)).toBe(0);expect(edge.status,String(edge.stderr)).toBe(0);expect(JSON.parse(String(edge.stdout))).toMatchObject({exitCode:0,outputs:['/output']});expect(readFileSync(join(directory,'output'))).toEqual(native.stdout);
 }finally{rmSync(directory,{recursive:true,force:true});}
});
